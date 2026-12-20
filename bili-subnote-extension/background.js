'use strict';

// 后台 service worker：
// 1) bgFetch：代理字幕文件（*.hdslb.com）与用户配置的 AI 接口，绕过 CORS
// 2) asrStart / asrEvent：管理 offscreen 页面（避免 service worker 空闲回收打断长转写任务），
//    把 offscreen 的进度/结果转发回视频页的 content script
// 3) api.bilibili.com 不经过这里，由 content script 在页面上下文携带 Cookie 直接请求

let offscreenPromise = null;
// 取消发生在 offscreen 尚未创建/任务尚未送达时：先记下来，等 handleAsrStart 启动时消费
const pendingCancelledJobs = new Set();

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

/* ============================================================
 * AI / 转写接口域名：默认只授权 B 站与 localhost；
 * 其它域名放在 optional_host_permissions 里，由用户点击时按需申请。
 * ============================================================ */
function originPatternOfUrl(raw) {
  try {
    const u = new URL(String(raw || '').trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    return u.origin + '/*';
  } catch (e) { return ''; }
}

// 与 manifest.host_permissions 对应的固定域名：安装即授权，不依赖 permissions.contains 的通配符判定
const FIXED_HTTPS_DOMAINS = [
  'hdslb.com', 'bilivideo.com', 'bilivideo.cn', 'akamaized.net',
  'mountaintoys.cn', 'solseed.cn', 'szbdyd.com', 'biliapi.net',
];

function isFixedAllowedUrl(raw) {
  try {
    const u = new URL(String(raw || '').trim());
    const host = u.hostname.toLowerCase();
    if (u.protocol === 'http:' && (host === 'localhost' || host === '127.0.0.1')) return true;
    if (u.protocol !== 'https:') return false;
    if (host === 'api.bilibili.com') return true;
    return FIXED_HTTPS_DOMAINS.some(function (d) { return host === d || host.endsWith('.' + d); });
  } catch (e) { return false; }
}

function isFixedHostPattern(pattern) {
  const base = String(pattern || '').replace(/\/\*$/, '');
  return !!base && isFixedAllowedUrl(base);
}

function fixedPatternsOnly(patterns) {
  return patterns.every(function (p) { return isFixedHostPattern(p); });
}

function nonFixedPatterns(patterns) {
  return patterns.filter(function (p) { return !isFixedHostPattern(p); });
}

function normalizeOriginPatterns(list) {
  const out = [];
  (Array.isArray(list) ? list : []).forEach(function (item) {
    const s = String(item || '').trim();
    if (!s) return;
    let pat = '';
    if (/^https?:\/\/[^/*]+\/\*$/i.test(s)) pat = s;
    else pat = originPatternOfUrl(s);
    if (!pat) return;
    try {
      const u = new URL(pat.replace(/\*$/, ''));
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return;
    } catch (e) { return; }
    if (out.indexOf(pat) === -1) out.push(pat);
  });
  return out;
}

function permissionsContains(patterns) {
  return new Promise(function (resolve) {
    try {
      if (!chrome.permissions || typeof chrome.permissions.contains !== 'function') { resolve(false); return; }
      chrome.permissions.contains({ origins: patterns }, function (res) {
        void chrome.runtime.lastError;
        resolve(!!res);
      });
    } catch (e) { resolve(false); }
  });
}

function permissionsRequest(patterns) {
  return new Promise(function (resolve) {
    try {
      if (!chrome.permissions || typeof chrome.permissions.request !== 'function') {
        resolve({ granted: false, error: '当前浏览器不支持可选权限申请' });
        return;
      }
      chrome.permissions.request({ origins: patterns }, function (granted) {
        const err = chrome.runtime.lastError;
        resolve({ granted: !!granted && !err, error: err ? (err.message || String(err)) : '' });
      });
    } catch (e) {
      resolve({ granted: false, error: String((e && e.message) || e) });
    }
  });
}

async function handleHostPermissionStatus(origins) {
  const patterns = normalizeOriginPatterns(origins);
  if (!patterns.length) return { granted: true, origins: [] };
  const need = nonFixedPatterns(patterns);
  if (!need.length) return { granted: true, origins: patterns };
  return { granted: await permissionsContains(need), origins: patterns };
}

async function handleEnsureHostPermission(origins) {
  const patterns = normalizeOriginPatterns(origins);
  if (!patterns.length) return { granted: true, origins: [] };
  const need = nonFixedPatterns(patterns);
  if (!need.length) return { granted: true, origins: patterns };
  if (await permissionsContains(need)) return { granted: true, origins: patterns };
  const r = await permissionsRequest(need);
  if (r.granted) return { granted: true, origins: patterns };
  return { granted: false, origins: patterns, error: r.error || '用户未授权', needOptions: true };
}

function openOptionsPageSafe() {
  try {
    if (chrome.runtime && typeof chrome.runtime.openOptionsPage === 'function') {
      chrome.runtime.openOptionsPage(function () { void chrome.runtime.lastError; });
      return true;
    }
  } catch (e) { /* ignore */ }
  return false;
}

try {
  if (chrome.action && chrome.action.onClicked && typeof chrome.action.onClicked.addListener === 'function') {
    chrome.action.onClicked.addListener(function () { openOptionsPageSafe(); });
  }
} catch (e) { /* ignore */ }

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
  if (msg.jobId && pendingCancelledJobs.has(msg.jobId)) {
    pendingCancelledJobs.delete(msg.jobId);
    return { ok: false, error: '已取消' };
  }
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
  // 创建 offscreen 期间被取消：不启动任务
  if (msg.jobId && pendingCancelledJobs.has(msg.jobId)) {
    pendingCancelledJobs.delete(msg.jobId);
    return { ok: false, error: '已取消' };
  }
  if (msg.jobId) pendingCancelledJobs.delete(msg.jobId);
  await sendToOffscreen({
    target: 'offscreen',
    type: 'asrRun',
    jobId: msg.jobId,
    resumeKey: msg.resumeKey || '',
    tabId: sender.tab.id,
    urls: msg.urls,
    duration: msg.duration || 0,
    cfg: msg.cfg,
  });
  // 发送期间又收到取消：补发一次取消并清理标记（offscreen 也会在启动/检查点自行停下）
  if (msg.jobId && pendingCancelledJobs.has(msg.jobId)) {
    pendingCancelledJobs.delete(msg.jobId);
    try {
      await sendToOffscreen({ target: 'offscreen', type: 'asrCancel', jobId: msg.jobId });
      return { ok: false, error: '已取消' };
    } catch (e) { /* offscreen 应已收到 asrRun，由其自身检查点处理 */ }
  }
  return { ok: true };
}

async function handleBgFetch(msg, sendResponse) {
  const url = String(msg.url || '');
  const pattern = originPatternOfUrl(url);
  if (pattern && !isFixedHostPattern(pattern) && !(await permissionsContains([pattern]))) {
    let host = '';
    try { host = new URL(url).host; } catch (e) { /* ignore */ }
    sendResponse({
      ok: false,
      status: 0,
      code: 'NO_HOST_PERMISSION',
      origin: pattern,
      error: '尚未授权访问 ' + (host || '该接口') + '：请到扩展的「授权与隐私设置」里授权后重试',
    });
    return;
  }
  const timeout = Math.min(Math.max(Number(msg.timeout) || 60000, 1000), 280000);
  const ctrl = new AbortController();
  const timer = setTimeout(function () { ctrl.abort(); }, timeout);
  const method = String(msg.method || 'GET').toUpperCase();
  try {
    const r = await fetch(url, {
      method: method,
      headers: msg.headers || {},
      body: method === 'GET' || method === 'HEAD' ? undefined : msg.data,
      credentials: msg.credentials ? 'include' : 'omit',
      signal: ctrl.signal,
      redirect: 'follow',
    });
    const text = await r.text();
    sendResponse({ ok: true, status: r.status, text: text });
  } catch (e) {
    const aborted = e && (e.name === 'AbortError' || String(e).indexOf('aborted') !== -1);
    sendResponse({
      ok: false,
      status: 0,
      error: aborted ? '请求超时' : String((e && e.message) || e || '网络请求失败'),
    });
  } finally {
    clearTimeout(timer);
  }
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
    handleBgFetch(msg, sendResponse);
    return true;
  }

  if (msg.type === 'hostPermissionStatus') {
    if (!sender || sender.id !== chrome.runtime.id) return;
    handleHostPermissionStatus(msg.origins).then(function (r) { sendResponse(r); }, function (e) {
      sendResponse({ granted: false, error: String((e && e.message) || e) });
    });
    return true;
  }

  if (msg.type === 'ensureHostPermission') {
    if (!sender || sender.id !== chrome.runtime.id) return;
    handleEnsureHostPermission(msg.origins).then(function (r) { sendResponse(r); }, function (e) {
      sendResponse({ granted: false, error: String((e && e.message) || e), needOptions: true });
    });
    return true;
  }

  if (msg.type === 'openOptionsPage') {
    if (!sender || sender.id !== chrome.runtime.id) return;
    sendResponse({ ok: openOptionsPageSafe() });
    return;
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
    if (msg.jobId) pendingCancelledJobs.add(msg.jobId);
    (async function () {
      try {
        await sendToOffscreen({ target: 'offscreen', type: 'asrCancel', jobId: msg.jobId });
        if (msg.jobId) pendingCancelledJobs.delete(msg.jobId);
        sendResponse({ ok: true });
      } catch (e) {
        // offscreen 可能尚未创建（取消发生在启动阶段）：保留 pending 标记，由 handleAsrStart 消费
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
