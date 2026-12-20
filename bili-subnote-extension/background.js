'use strict';

// 后台 service worker：
// 1) bgFetch：代理字幕文件（*.hdslb.com）与用户配置的 AI 接口，绕过 CORS
// 2) asrStart / asrEvent：管理 offscreen 页面（避免 service worker 空闲回收打断长转写任务），
//    把 offscreen 的进度/结果转发回视频页的 content script
// 3) api.bilibili.com 不经过这里，由 content script 在页面上下文携带 Cookie 直接请求

let offscreenPromise = null;

/* ============================================================
 * B 站音频 CDN 防盗链：为扩展自身发出的请求注入 Referer
 * B 站音频 CDN（*.bilivideo.com / *.mcdn.bilivideo.cn / PCDN 等）会校验 Referer，
 * 而扩展 fetch 默认不带；Referer 属 forbidden header，只能用 DNR 规则设置。
 * 不改 Origin（保留 chrome-extension:// 来源，CDN 返回 ACAO: *）。
 * ============================================================ */
const ASR_REFERER_RULE_ID = 1001;
const ASR_REFERER_VALUE = 'https://www.bilibili.com/';
const ASR_CDN_BASE_DOMAINS = [
  'bilivideo.com', 'bilivideo.cn', 'hdslb.com', 'akamaized.net',
  'mountaintoys.cn', 'solseed.cn', 'szbdyd.com', 'biliapi.net',
];
let refererRuleQueue = Promise.resolve();

function normalizeDomain(host) {
  let h = String(host || '').trim().toLowerCase().replace(/^\.+|\.+$/g, '');
  if (!h || !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(h)) return '';
  return h;
}

function extractAudioHosts(urls) {
  const out = [];
  (Array.isArray(urls) ? urls : []).forEach(function (raw) {
    try {
      const u = new URL(String(raw));
      if (u.protocol !== 'https:') return;
      const h = normalizeDomain(u.hostname);
      if (h && out.indexOf(h) === -1) out.push(h);
    } catch (e) { /* 非法 URL 忽略 */ }
  });
  return out;
}

function ensureAsrRefererRule(extraHosts) {
  const extras = (Array.isArray(extraHosts) ? extraHosts : []).map(normalizeDomain).filter(Boolean);
  refererRuleQueue = refererRuleQueue.catch(function () {}).then(async function () {
    const dnr = chrome.declarativeNetRequest;
    if (!dnr || typeof dnr.updateSessionRules !== 'function') {
      throw new Error('declarativeNetRequest 不可用');
    }
    let existing = [];
    try {
      const rules = await dnr.getSessionRules();
      const old = (rules || []).filter(function (r) { return r.id === ASR_REFERER_RULE_ID; })[0];
      if (old && old.condition && Array.isArray(old.condition.requestDomains)) {
        existing = old.condition.requestDomains;
      }
    } catch (e) { /* 读取旧规则失败时按基础域名重建 */ }

    const merged = [];
    function add(list) {
      (Array.isArray(list) ? list : []).forEach(function (d) {
        const nd = normalizeDomain(d);
        if (nd && merged.indexOf(nd) === -1) merged.push(nd);
      });
    }
    add(ASR_CDN_BASE_DOMAINS);
    add(existing);
    add(extras);

    const rule = {
      id: ASR_REFERER_RULE_ID,
      priority: 1,
      action: {
        type: 'modifyHeaders',
        requestHeaders: [
          { header: 'Referer', operation: 'set', value: ASR_REFERER_VALUE },
        ],
      },
      condition: {
        requestDomains: merged,
        initiatorDomains: [chrome.runtime.id],
        resourceTypes: ['xmlhttprequest', 'other'],
      },
    };
    await dnr.updateSessionRules({ removeRuleIds: [ASR_REFERER_RULE_ID], addRules: [rule] });
    return merged;
  });
  return refererRuleQueue;
}

try {
  if (chrome.runtime.onInstalled && typeof chrome.runtime.onInstalled.addListener === 'function') {
    chrome.runtime.onInstalled.addListener(function () {
      ensureAsrRefererRule().catch(function (e) {
        console.warn('[asr] 预注册 Referer 规则失败：', (e && e.message) || e);
      });
    });
  }
  if (chrome.runtime.onStartup && typeof chrome.runtime.onStartup.addListener === 'function') {
    chrome.runtime.onStartup.addListener(function () {
      ensureAsrRefererRule().catch(function (e) {
        console.warn('[asr] 启动注册 Referer 规则失败：', (e && e.message) || e);
      });
    });
  }
} catch (e) { /* ignore */ }

async function ensureOffscreen() {
  try {
    if (chrome.offscreen && typeof chrome.offscreen.hasDocument === 'function') {
      if (await chrome.offscreen.hasDocument()) return;
    }
  } catch (e) { /* ignore */ }
  try {
    if (chrome.runtime && chrome.runtime.getContexts) {
      const ctxs = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
      if (ctxs && ctxs.length) return;
    }
  } catch (e) { /* ignore */ }

  if (!chrome.offscreen || typeof chrome.offscreen.createDocument !== 'function') {
    throw new Error('当前浏览器不支持 offscreen 扩展 API，请升级 Edge 后重试');
  }
  if (!offscreenPromise) {
    offscreenPromise = chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['BLOBS'],
      justification: '下载 B 站音频分片并上传到用户配置的语音转写接口。',
    }).catch(function () { /* 已存在时忽略 */ }).finally(function () {
      offscreenPromise = null;
    });
  }
  await offscreenPromise;
}

async function sendToOffscreen(payload) {
  let lastErr = null;
  for (let i = 0; i < 10; i++) {
    try {
      await chrome.runtime.sendMessage(payload);
      return;
    } catch (e) {
      lastErr = e;
      await new Promise(function (r) { setTimeout(r, 150); });
    }
  }
  throw lastErr || new Error('无法连接转写后台页面');
}

async function handleAsrStart(msg, sender) {
  if (!sender || !sender.tab || !sender.tab.id) return { ok: false, error: '无法定位当前视频标签页' };
  if (!Array.isArray(msg.urls) || !msg.urls.length) return { ok: false, error: '缺少音频地址' };
  const isDs = !!(msg.cfg && String(msg.cfg.provider || '').toLowerCase() === 'deepseek');
  if (!msg.cfg || !msg.cfg.baseUrl || (!isDs && !msg.cfg.model)) return { ok: false, error: '缺少语音转写接口配置' };
  if (isDs && !msg.cfg.apiKey) return { ok: false, error: 'DeepSeek 语音识别需要 API Key' };
  // 先给音频 CDN 请求注入 Referer（失败不阻断：部分 mcdn 节点不校验 Referer）
  try {
    await ensureAsrRefererRule(extractAudioHosts(msg.urls));
  } catch (e) {
    console.warn('[asr] 注册 Referer 规则失败（继续尝试下载）：', (e && e.message) || e);
  }
  await ensureOffscreen();
  await sendToOffscreen({
    target: 'offscreen',
    type: 'asrRun',
    jobId: msg.jobId,
    tabId: sender.tab.id,
    urls: msg.urls,
    duration: msg.duration || 0,
    cfg: msg.cfg,
  });
  return { ok: true };
}

chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === 'bgFetch') {
    if (!sender || sender.id !== chrome.runtime.id) return;
    const url = String(msg.url || '');
    if (!/^https?:\/\//i.test(url)) {
      sendResponse({ ok: false, status: 0, error: '仅支持 http/https 地址' });
      return;
    }

    const timeout = Math.min(Math.max(Number(msg.timeout) || 60000, 1000), 280000);
    const ctrl = new AbortController();
    const timer = setTimeout(function () { ctrl.abort(); }, timeout);
    const method = String(msg.method || 'GET').toUpperCase();

    fetch(url, {
      method: method,
      headers: msg.headers || {},
      body: method === 'GET' || method === 'HEAD' ? undefined : msg.data,
      credentials: msg.credentials ? 'include' : 'omit',
      signal: ctrl.signal,
      redirect: 'follow',
    })
      .then(async function (r) {
        const text = await r.text();
        sendResponse({ ok: true, status: r.status, text: text });
      })
      .catch(function (e) {
        const aborted = e && (e.name === 'AbortError' || String(e).indexOf('aborted') !== -1);
        sendResponse({
          ok: false,
          status: 0,
          error: aborted ? '请求超时' : String((e && e.message) || e || '网络请求失败'),
        });
      })
      .finally(function () {
        clearTimeout(timer);
      });
    return true;
  }

  if (msg.type === 'asrStart') {
    if (!sender || sender.id !== chrome.runtime.id) return;
    handleAsrStart(msg, sender).then(function (r) { sendResponse(r); }, function (e) {
      sendResponse({ ok: false, error: String((e && e.message) || e) });
    });
    return true;
  }

  if (msg.type === 'asrCancel') {
    if (!sender || sender.id !== chrome.runtime.id) return;
    (async function () {
      try {
        await sendToOffscreen({ target: 'offscreen', type: 'asrCancel', jobId: msg.jobId });
        sendResponse({ ok: true });
      } catch (e) {
        sendResponse({ ok: false, error: String((e && e.message) || e) });
      }
    })();
    return true;
  }

  if (msg.type === 'asrEvent' && msg.target === 'background') {
    if (!sender || sender.id !== chrome.runtime.id) return;
    if (!msg.tabId) return;
    try {
      chrome.tabs.sendMessage(msg.tabId, {
        type: 'asrEvent',
        jobId: msg.jobId,
        kind: msg.kind,
        text: msg.text,
        cues: msg.cues,
        error: msg.error,
      }, function () { void chrome.runtime.lastError; });
    } catch (e) { /* 标签页可能已关闭 */ }
    return;
  }
});
