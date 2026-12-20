// B站字幕笔记 · content script（Edge / Chrome Manifest V3 扩展）
// 功能：右侧字幕列表（点击跳转 / 高亮跟随 / 搜索）、5 种格式导出、
//      截当前帧并加备注、接入 OpenAI 兼容大模型生成带截图的时间轴笔记、导出图文 HTML / Markdown。
// 网络：api.bilibili.com 在页面上下文 fetch（带登录 Cookie）；其余走 background.js 代理。

(function () {
  'use strict';

  if (window.__BILI_SUBNOTE__) return;
  window.__BILI_SUBNOTE__ = true;

  /* ============================================================
   * 常量
   * ============================================================ */
  const CFG_KEY = 'bili_subnote_ai_cfg_v1';
  const PANEL_KEY = 'bili_subnote_panel_open_v1';
  const PRIVACY_KEY = 'bili_subnote_privacy_consent_v1';
  const ASR_CONSENT_KEY = 'bili_subnote_asr_origins_v1';

  const MIXIN_KEY_ENC_TAB = [
    46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
    27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13,
    37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4,
    22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
  ];

  const DEFAULT_CFG = {
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: '',
    model: 'deepseek-chat',
    style: 'outline',
    customPrompt: '',
    useShots: true,
    noUploadShots: false,
    visionBaseUrl: '',
    visionApiKey: '',
    visionModel: '',
    asrType: 'whisper',
    asrBaseUrl: '',
    asrApiKey: '',
    asrModel: '',
    asrLang: 'zh',
  };

  const BASE_RULE = [
    '你是视频笔记助手。下面是一段哔哩哔哩视频的字幕文本，每行以 [mm:ss] 开头表示该句的开始时间（mm 为分钟，可超过 59；长视频可能出现 h:mm:ss）。',
    '请严格基于所给内容整理，不要编造字幕中没有出现的事实、数字或结论。',
    '所有时间点必须直接取自给定文本中出现的时间戳，不要自己计算或猜测时间。',
    '使用简体中文，输出 Markdown，不要输出任何开场白或结束语。',
  ].join('');

  const STYLE_INSTRUCTIONS = {
    outline: [
      '请输出一份 Markdown 学习笔记，包含以下部分：',
      '',
      '## 视频概览',
      '用 2-3 句话说明视频主题与核心内容。',
      '',
      '## 内容大纲',
      '按内容逻辑划分为 3-8 个章节。每个章节标题写成三级标题并在前面加时间戳，格式：### [mm:ss] 章节标题；',
      '每章下面用 2-5 条无序列表展开要点，关键结论或数字用 **加粗**。',
      '',
      '## 核心要点',
      '3-5 条全片最重要的结论。',
      '',
      '## 关键术语（可选）',
      '如果视频里有重要概念或术语，用一个两列的 Markdown 表格列出：术语 | 解释。没有就省略这一节。',
    ].join('\n'),
    timeline: [
      '请按时间顺序输出「时间轴速览」，必须覆盖视频开头到结尾，不要遗漏后半段。',
      '输出一个 Markdown 表格，三列：',
      '',
      '| 时间 | 这一分钟讲了什么 | 关键信息 |',
      '|---|---|---|',
      '| [mm:ss] | 概括这一分钟内讲解或演示的内容（1-2 句） | 关键句或要点 |',
      '',
      '要求：默认约每分钟一行；若连续几分钟在讲同一件事，可以合并成一行，但必须覆盖全片；',
      '时间一律使用给定文本中出现的时间戳。表格之后增加一节：',
      '',
      '## 总结',
      '列 3-5 条核心要点。',
    ].join('\n'),
    brief: [
      '请输出精简笔记：',
      '',
      '## 一句话总结',
      '一句话说清整个视频讲了什么。',
      '',
      '## 核心要点',
      '5-10 条无序列表，每条以 [mm:ss] 开头标出该要点出现的时间，关键词加粗。',
      '',
      '## 适合谁看',
      '1-2 句说明这个视频适合什么需求的人观看。',
    ].join('\n'),
    qa: [
      '请把视频整理成问答卡片，便于复习和自测。',
      '',
      '## 问答卡片',
      '按内容出现顺序输出 5-10 组问答；每组格式固定为：',
      '### [mm:ss] 问题：用一句话提出一个具体问题',
      '**答：** 用 1-3 句话回答（关键结论、数字、方法加粗）。',
      '',
      '## 一句话总结',
      '用一句话概括视频主题。',
    ].join('\n'),
    terms: [
      '请把视频整理成术语与考点笔记。',
      '',
      '## 核心术语',
      '用三列表格列出视频中最重要的概念：',
      '',
      '| 术语 | 解释 | 出现时间 |',
      '|---|---|---|',
      '| 术语名称 | 用通俗的话解释（保留定义、公式、单位等关键信息） | [mm:ss] |',
      '',
      '## 考点与易错点',
      '用无序列表列 3-6 条最容易混淆、容易错、实操或考试常考的结论，每条以 [mm:ss] 开头。',
      '',
      '## 一句话总结',
    ].join('\n'),
    custom: '',
  };

  const STYLE_HINTS = {
    outline: '按内容分章节展开要点，每条带 [mm:ss] 时间戳',
    timeline: '约每分钟一行的时间轴表格，适合快速回顾',
    brief: '一句话总结 + 5-10 条核心要点',
    qa: '按「问题 / 回答」整理成问答卡片，适合自测复习',
    terms: '核心术语表格 + 考点与易错点',
    custom: '使用下方自定义提示词生成（内容和风格一起保存在本机）',
  };

  const NOTE_REWRITE_MODES = {
    shorter: {
      verb: '精简',
      running: 'AI 正在精简笔记（保留时间戳与截图）…',
      prompt: '请把下面的视频笔记压缩得更精简：保留所有章节标题与 [mm:ss] 时间戳；每条要点压缩为一句话以内，删去重复与修饰；不新增任何信息；保留所有截图占位符 ![..](shot:..) 且每张恰好一次。只输出 Markdown 笔记本身，不要开场白或结束语。',
    },
    detail: {
      verb: '展开',
      running: 'AI 正在展开笔记（保留时间戳与截图）…',
      prompt: '请在不编造的前提下把下面的视频笔记展开得更具体：把每条要点补充为 2-3 句解释（只解释笔记中已有内容，不添加笔记之外的新事实、数字或结论）；保留所有章节结构、[mm:ss] 时间戳与截图占位符 ![..](shot:..)（每张恰好一次）。只输出 Markdown 笔记本身，不要开场白或结束语。',
    },
    cards: {
      verb: '改写为问答卡片',
      running: 'AI 正在把笔记改写成问答卡片…',
      prompt: '请把下面的视频笔记改写成问答卡片：按原笔记顺序输出 5-12 组问答，每组格式为 "### [mm:ss] 问题：……" 与 "**答：** ……"；时间戳取自原笔记，保留所有截图占位符 ![..](shot:..) 且每张恰好一次；不编造原笔记中没有的信息。只输出 Markdown 笔记本身，不要开场白或结束语。',
    },
  };

  /* ============================================================
   * 服务商预设（自动填接口地址与常用模型；API Key 仍由用户填写）
   * ============================================================ */
  const AI_PROVIDERS = [
    { id: 'deepseek', label: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', aliases: ['https://api.deepseek.com'], models: ['deepseek-chat', 'deepseek-reasoner'], keyHint: 'sk-...' },
    { id: 'qwen', label: '通义千问（阿里云百炼）', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', models: ['qwen-plus', 'qwen-turbo', 'qwen-max'], keyHint: 'sk-...' },
    { id: 'zhipu', label: '智谱 GLM', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', models: ['glm-4-flash', 'glm-4-plus', 'glm-4-air'], keyHint: 'API Key' },
    { id: 'groq', label: 'Groq', baseUrl: 'https://api.groq.com/openai/v1', models: ['llama-3.3-70b-versatile', 'llama-3.1-8b-instant', 'openai/gpt-oss-120b'], keyHint: 'gsk_...' },
    { id: 'openai', label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', models: ['gpt-4o-mini', 'gpt-4o', 'gpt-4.1-mini'], keyHint: 'sk-...' },
    { id: 'siliconflow', label: '硅基流动 SiliconFlow', baseUrl: 'https://api.siliconflow.cn/v1', models: ['deepseek-ai/DeepSeek-V3', 'Qwen/Qwen2.5-72B-Instruct', 'deepseek-ai/DeepSeek-R1'], keyHint: 'sk-...' },
    { id: 'ollama', label: 'Ollama（本机）', baseUrl: 'http://localhost:11434/v1', aliases: ['http://127.0.0.1:11434/v1'], models: ['qwen2.5:7b', 'llama3.1:8b', 'deepseek-r1:7b'], keyHint: '本地服务可留空' },
    { id: 'custom', label: '自定义接口（OpenAI 兼容）', baseUrl: '', models: [], keyHint: '按服务商提示填写' },
  ];

  const ASR_PRESETS = [
    { id: 'deepseek', label: 'DeepSeek 语音识别（自动识别语种，估算时间轴）', type: 'deepseek', baseUrl: 'https://api.deepseek.com', model: '', keyHint: 'DeepSeek API Key（sk-...）' },
    { id: 'groq', label: 'Groq Whisper（有免费额度，句级时间戳）', type: 'whisper', baseUrl: 'https://api.groq.com/openai/v1', model: 'whisper-large-v3-turbo', keyHint: 'gsk_...' },
    { id: 'openai', label: 'OpenAI Whisper（句级时间戳）', type: 'whisper', baseUrl: 'https://api.openai.com/v1', model: 'whisper-1', keyHint: 'sk-...' },
    { id: 'siliconflow', label: '硅基流动 SenseVoice（句级时间戳）', type: 'whisper', baseUrl: 'https://api.siliconflow.cn/v1', model: 'FunAudioLLM/SenseVoiceSmall', keyHint: 'sk-...' },
    { id: 'local', label: '本地 faster-whisper / whisper.cpp（无需 Key）', type: 'whisper', baseUrl: 'http://localhost:8000/v1', aliases: ['http://127.0.0.1:8080/v1'], model: 'whisper-large-v3-turbo', keyHint: '本地服务可留空' },
    { id: 'custom', label: '自定义接口', type: '', baseUrl: '', model: '', keyHint: '按服务商提示填写' },
  ];

  /* ============================================================
   * 小工具
   * ============================================================ */
  function pad2(n) { return String(n).padStart(2, '0'); }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function fmtClock(sec) {
    sec = Math.max(0, Number(sec) || 0);
    const total = Math.floor(sec);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    return h > 0 ? h + ':' + pad2(m) + ':' + pad2(s) : pad2(m) + ':' + pad2(s);
  }

  function srtTime(sec) {
    let ms = Math.round(Math.max(0, Number(sec) || 0) * 1000);
    const h = Math.floor(ms / 3600000); ms %= 3600000;
    const m = Math.floor(ms / 60000); ms %= 60000;
    const s = Math.floor(ms / 1000); ms %= 1000;
    return pad2(h) + ':' + pad2(m) + ':' + pad2(s) + ',' + String(ms).padStart(3, '0');
  }

  function vttTime(sec) {
    return srtTime(sec).replace(',', '.');
  }

  function parseTime(str) {
    const p = String(str).split(':').map(Number);
    if (p.length === 3) return (p[0] || 0) * 3600 + (p[1] || 0) * 60 + (p[2] || 0);
    if (p.length === 2) return (p[0] || 0) * 60 + (p[1] || 0);
    return p[0] || 0;
  }

  function safeName(s) {
    const t = String(s || '').replace(/[\\/:*?"<>|\r\n]+/g, '_').replace(/\s+/g, ' ').trim().slice(0, 60);
    return t || 'bilibili';
  }

  function md5(input) {
    const bytes = new TextEncoder().encode(input);
    const len = bytes.length;
    const bitLen = len * 8;
    const buf = new Uint8Array((((len + 8) >> 6) + 1) * 64);
    buf.set(bytes);
    buf[len] = 0x80;
    const dv = new DataView(buf.buffer);
    dv.setUint32(buf.length - 8, bitLen >>> 0, true);
    dv.setUint32(buf.length - 4, Math.floor(bitLen / 0x100000000), true);

    let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
    const S = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
    const K = new Uint32Array(64);
    for (let i = 0; i < 64; i++) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0;

    for (let off = 0; off < buf.length; off += 64) {
      const M = new Uint32Array(16);
      for (let i = 0; i < 16; i++) M[i] = dv.getUint32(off + i * 4, true);
      let A = a0, B = b0, C = c0, D = d0;
      for (let i = 0; i < 64; i++) {
        let F, g;
        if (i < 16) { F = (B & C) | (~B & D); g = i; }
        else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) % 16; }
        else if (i < 48) { F = B ^ C ^ D; g = (3 * i + 5) % 16; }
        else { F = C ^ (B | ~D); g = (7 * i) % 16; }
        F = (F + A + K[i] + M[g]) >>> 0;
        A = D; D = C; C = B;
        const sh = S[(i >> 4) * 4 + (i % 4)];
        B = (B + ((F << sh) | (F >>> (32 - sh)))) >>> 0;
      }
      a0 = (a0 + A) >>> 0; b0 = (b0 + B) >>> 0; c0 = (c0 + C) >>> 0; d0 = (d0 + D) >>> 0;
    }
    const out = new Uint8Array(16);
    const odv = new DataView(out.buffer);
    odv.setUint32(0, a0, true); odv.setUint32(4, b0, true);
    odv.setUint32(8, c0, true); odv.setUint32(12, d0, true);
    return Array.from(out).map(function (b) { return b.toString(16).padStart(2, '0'); }).join('');
  }

  /* ============================================================
   * 存储（chrome.storage.local）与网络请求
   * ============================================================ */
  function storageGet(keys) {
    return new Promise(function (resolve) {
      try {
        chrome.storage.local.get(keys, function (res) { resolve(res || {}); });
      } catch (e) { resolve({}); }
    });
  }

  function storageSet(obj) {
    return new Promise(function (resolve) {
      try {
        chrome.storage.local.set(obj, function () {
          const err = chrome.runtime && chrome.runtime.lastError;
          resolve(!err);
        });
      } catch (e) { resolve(false); }
    });
  }

  function storageRemove(keys) {
    return new Promise(function (resolve) {
      try {
        if (!chrome.storage.local || typeof chrome.storage.local.remove !== 'function') { resolve(false); return; }
        chrome.storage.local.remove(keys, function () {
          const err = chrome.runtime && chrome.runtime.lastError;
          resolve(!err);
        });
      } catch (e) { resolve(false); }
    });
  }

  function isBiliApiUrl(url) {
    return /^https?:\/\/api\.bilibili\.com\//i.test(String(url || ''));
  }

  function bgFetch(opts) {
    return new Promise(function (resolve, reject) {
      try {
        chrome.runtime.sendMessage({
          type: 'bgFetch',
          url: opts.url,
          method: opts.method || 'GET',
          headers: opts.headers || {},
          data: opts.data,
          timeout: opts.timeout || 30000,
          credentials: false,
        }, function (resp) {
          const err = chrome.runtime && chrome.runtime.lastError;
          if (err) { reject(new Error(err.message || '扩展后台通信失败')); return; }
          if (!resp) { reject(new Error('扩展后台没有响应')); return; }
          if (!resp.ok) { reject(new Error(resp.error || '网络请求失败')); return; }
          resolve({ status: resp.status, text: resp.text || '' });
        });
      } catch (e) {
        reject(new Error('扩展上下文已失效，请刷新页面后重试'));
      }
    });
  }

  // api.bilibili.com：在页面上下文直接 fetch（带页面登录 Cookie，走 B 站自己的 CORS）
  // 其它地址（*.hdslb.com 字幕 JSON、用户配置的 AI 接口）：交给 background service worker 代理，绕过 CORS
  function httpRequest(opts) {
    const method = String(opts.method || 'GET').toUpperCase();
    if (isBiliApiUrl(opts.url)) {
      const headers = Object.assign({}, opts.headers || {});
      delete headers.Referer;
      delete headers.referer;
      return fetch(opts.url, {
        method: method,
        headers: headers,
        body: method === 'GET' || method === 'HEAD' ? undefined : opts.data,
        credentials: 'include',
        mode: 'cors',
      }).then(function (r) {
        return r.text().then(function (t) { return { status: r.status, text: t }; });
      }).catch(function (e) {
        throw new Error((e && e.message) || '网络请求失败');
      });
    }
    return bgFetch(opts);
  }

  async function requestJson(url, opts) {
    opts = opts || {};
    const headers = Object.assign({ Referer: 'https://www.bilibili.com/' }, opts.headers || {});
    const r = await httpRequest({ url: url, headers: headers, credentials: opts.credentials, timeout: opts.timeout || 15000 });
    let j;
    try { j = JSON.parse(r.text); } catch (e) { throw new Error('接口返回异常（HTTP ' + r.status + '）'); }
    return j;
  }

  /* ============================================================
   * AI / 转写接口域名授权（optional_host_permissions 按域名申请）
   * 默认只授权 B 站与 localhost；其余接口域名需在点击时授权，
   * 若浏览器弹窗不可用（手势丢失或拒绝），引导到选项页手动授权。
   * ============================================================ */
  function originPatternOf(urlStr) {
    try {
      const u = new URL(String(urlStr || '').trim());
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
      return u.origin + '/*';
    } catch (e) { return ''; }
  }

  function hostOfUrl(urlStr) {
    try { return new URL(String(urlStr || '').trim()).host; } catch (e) { return String(urlStr || '').slice(0, 60); }
  }

  function collectCfgOrigins(cfg, scope) {
    const out = [];
    function add(u) {
      const p = originPatternOf(u);
      if (p && out.indexOf(p) === -1) out.push(p);
    }
    if (!cfg) return out;
    if (scope === 'asr') { add(cfg.asrBaseUrl); return out; }
    if (scope === 'all') {
      add(cfg.baseUrl);
      if (String(cfg.visionModel || '').trim()) add((cfg.visionBaseUrl || '').trim() || cfg.baseUrl);
      add(cfg.asrBaseUrl);
      return out;
    }
    add(cfg.baseUrl);
    if (scope === 'notes' && typeof hasVisionCfg === 'function' && hasVisionCfg(cfg)) {
      add((cfg.visionBaseUrl || '').trim() || cfg.baseUrl);
    }
    return out;
  }

  function ensureHostAccess(origins) {
    return new Promise(function (resolve) {
      const list = (origins || []).filter(Boolean);
      if (!list.length) { resolve({ granted: true, origins: [] }); return; }
      if (typeof chrome === 'undefined' || !chrome.runtime || typeof chrome.runtime.sendMessage !== 'function') {
        resolve({ granted: true, origins: list });
        return;
      }
      try {
        chrome.runtime.sendMessage({ type: 'hostPermissionStatus', origins: list }, function (st) {
          const err1 = chrome.runtime && chrome.runtime.lastError;
          if (!err1 && st && st.granted) { resolve({ granted: true, origins: list }); return; }
          try {
            chrome.runtime.sendMessage({ type: 'ensureHostPermission', origins: list }, function (r) {
              const err2 = chrome.runtime && chrome.runtime.lastError;
              if (!err2 && r && r.granted) { resolve({ granted: true, origins: list }); return; }
              resolve({ granted: false, origins: list, error: (r && r.error) || (err2 && err2.message) || '' });
            });
          } catch (e) { resolve({ granted: false, origins: list, error: String((e && e.message) || e) }); }
        });
      } catch (e) {
        resolve({ granted: false, origins: list, error: String((e && e.message) || e) });
      }
    });
  }

  function openOptionsPageFromPanel() {
    try {
      chrome.runtime.sendMessage({ type: 'openOptionsPage' }, function () { void (chrome.runtime && chrome.runtime.lastError); });
    } catch (e) { /* ignore */ }
  }

  function promptHostPermission(origins) {
    const patterns = (origins || []).filter(Boolean);
    const hosts = patterns.map(function (p) { return p.replace(/^https?:\/\//, '').replace(/\/\*$/, ''); });
    const html = '<p>扩展需要你授权访问下面的接口域名才能继续：</p>' +
      '<ul class="modal-list">' + hosts.map(function (h) { return '<li><code>' + esc(h) + '</code></li>'; }).join('') + '</ul>' +
      '<p>点「打开授权页」后，在授权页里点对应接口的「授权访问」并选择允许；完成后关闭授权页，回到这个视频页重新点击刚才的按钮即可。</p>';
    return openModal({
      title: '需要授权访问 AI 接口',
      html: html,
      confirmText: '打开授权页',
      cancelText: '稍后再说',
    }).then(function (ok) {
      if (ok) openOptionsPageFromPanel();
      return ok;
    });
  }

  /* ============================================================
   * B 站接口：WBI 签名 + 字幕轨
   * ============================================================ */
  async function getWbiKeys() {
    const j = await requestJson('https://api.bilibili.com/x/web-interface/nav', { credentials: true });
    const data = (j && j.data) || {};
    const imgUrl = (data.wbi_img && data.wbi_img.img_url) || '';
    const subUrl = (data.wbi_img && data.wbi_img.sub_url) || '';
    return {
      imgKey: imgUrl.slice(imgUrl.lastIndexOf('/') + 1).split('.')[0],
      subKey: subUrl.slice(subUrl.lastIndexOf('/') + 1).split('.')[0],
      isLogin: !!data.isLogin,
    };
  }

  function encWbi(params, imgKey, subKey) {
    const mixinKey = MIXIN_KEY_ENC_TAB.map(function (i) { return (imgKey + subKey)[i] || ''; }).join('').slice(0, 32);
    const wts = Math.round(Date.now() / 1000);
    const query = Object.assign({}, params, { wts: wts });
    const parts = [];
    Object.keys(query).sort().forEach(function (k) {
      const v = String(query[k]).replace(/[!'()*]/g, '');
      parts.push(encodeURIComponent(k) + '=' + encodeURIComponent(v));
    });
    const q = parts.join('&');
    return q + '&w_rid=' + md5(q + mixinKey);
  }

  async function fetchSubtitleTracks(bvid, cid) {
    let keys = null;
    try { keys = await getWbiKeys(); } catch (e) { /* 签名失败时走旧接口兜底 */ }
    const params = { bvid: bvid, cid: cid };
    let url;
    let res;
    if (keys && keys.imgKey && keys.subKey) {
      url = 'https://api.bilibili.com/x/player/wbi/v2?' + encWbi(params, keys.imgKey, keys.subKey);
      try {
        res = await requestJson(url, { credentials: true });
      } catch (e) { res = null; }
    }
    if (!res || res.code !== 0) {
      try {
        res = await requestJson('https://api.bilibili.com/x/player/v2?' + new URLSearchParams(params).toString(), { credentials: true });
      } catch (e) { res = null; }
    }
    if (!res) throw new Error('字幕接口请求失败（可能被风控或网络异常）');
    if (res.code !== 0) throw new Error('字幕接口返回错误：' + (res.message || res.code));
    const sub = (res.data && res.data.subtitle) || {};
    return {
      tracks: Array.isArray(sub.subtitles) ? sub.subtitles : [],
      aiStatus: sub.ai_status,
      needLogin: !!(res.data && res.data.need_login_subtitle),
      isLogin: keys ? keys.isLogin : null,
    };
  }

  async function fetchSubtitleBody(rawUrl) {
    let u = String(rawUrl || '').trim();
    if (!u) throw new Error('该字幕轨没有下载地址');
    if (u.startsWith('//')) u = 'https:' + u;
    else if (u.startsWith('http://')) u = 'https://' + u.slice(7);
    const r = await httpRequest({ url: u, headers: { Referer: 'https://www.bilibili.com/' }, timeout: 20000 });
    if (r.status < 200 || r.status >= 300) throw new Error('字幕文件下载失败（HTTP ' + r.status + '）');
    let j;
    try { j = JSON.parse(r.text); } catch (e) { throw new Error('字幕文件不是有效的 JSON'); }
    const body = Array.isArray(j.body) ? j.body : [];
    return body
      .map(function (it) { return { from: Number(it.from), to: Number(it.to), content: String(it.content || '').trim() }; })
      .filter(function (c) { return c.content && isFinite(c.from) && isFinite(c.to); })
      .sort(function (a, b) { return a.from - b.from; });
  }

  /* ============================================================
   * 状态
   * ============================================================ */
  function saveCfg(cfg) {
    const obj = {};
    obj[CFG_KEY] = cfg;
    return storageSet(obj);
  }

  // 截图相关数据模型：{ id, t, label, dataUrl, caption, include, createdAt }
  const state = {
    hrefKey: '',
    bvid: '',
    privacyAccepted: false,
    cid: 0,
    aid: 0,
    page: 1,
    title: '',
    part: '',
    duration: 0,
    isLogin: null,
    needLogin: false,
    tracks: [],
    trackIndex: -1,
    cues: [],
    activeIndex: -1,
    query: '',
    tab: 'subs',
    notes: '',
    notesLoading: false,
    noteEditing: false,
    notesKey: '',
    notesHist: [],
    notesHistIndex: -1,
    cueEdits: {},
    shotDescMap: {},
    shots: [],
    asrCues: null,
    asrRunning: false,
    asrJobId: '',
    asrProgress: '',
    asrError: '',
    cfg: Object.assign({}, DEFAULT_CFG),
  };

  let boundVideo = null;
  let cueEls = [];
  let flashTimer = null;
  let asrAttentionTimer = null;
  let toastTimer = null;
  let notesGenToken = 0;
  let cfgAutoSaveTimer = null;
  let panelPref = null; // '1' | '0' | null（未设置）

  /* ============================================================
   * 构建 UI（Shadow DOM 隔离页面样式）
   * ============================================================ */
  const host = document.createElement('div');
  host.id = 'bili-subnote-host';
  document.documentElement.appendChild(host);
  const shadow = host.attachShadow({ mode: 'open' });

  shadow.innerHTML = `
<style>
:host {
    all: initial;
    --brand: #00aeec;
    --brand-dark: #0786b8;
    --brand-soft: #e9f7fd;
    --text: #1f2329;
    --text-2: #646a73;
    --text-3: #9aa0a6;
    --line: #eceef1;
    --line-2: #e1e5ea;
    --bg-soft: #f7f8fa;
    --danger: #e5484d;
    font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", "Segoe UI", sans-serif;
  }
  *, *::before, *::after { box-sizing: border-box; }
  .hidden { display: none !important; }

  .sub-list::-webkit-scrollbar,
  .shot-list::-webkit-scrollbar,
  .notes-scroll::-webkit-scrollbar,
  .modal-card::-webkit-scrollbar,
  .md pre::-webkit-scrollbar,
  .tbl-wrap::-webkit-scrollbar,
  .note-edit textarea::-webkit-scrollbar { width: 8px; height: 8px; }
  .sub-list::-webkit-scrollbar-thumb,
  .shot-list::-webkit-scrollbar-thumb,
  .notes-scroll::-webkit-scrollbar-thumb,
  .modal-card::-webkit-scrollbar-thumb,
  .md pre::-webkit-scrollbar-thumb,
  .tbl-wrap::-webkit-scrollbar-thumb,
  .note-edit textarea::-webkit-scrollbar-thumb { background: #d9dee4; border-radius: 8px; border: 2px solid transparent; background-clip: padding-box; }
  .sub-list::-webkit-scrollbar-thumb:hover,
  .shot-list::-webkit-scrollbar-thumb:hover,
  .notes-scroll::-webkit-scrollbar-thumb:hover { background: #c3cad2; background-clip: padding-box; border: 2px solid transparent; }

  /* ---------- 按钮 ---------- */
  .btn {
    display: inline-flex; align-items: center; justify-content: center; gap: 4px;
    height: 30px; padding: 0 11px; margin: 0;
    border: 1px solid var(--line-2); border-radius: 8px; background: #fff;
    font-family: inherit; font-size: 12px; line-height: 1; color: var(--text);
    cursor: pointer; white-space: nowrap;
    transition: background .15s, border-color .15s, color .15s, box-shadow .15s;
  }
  .btn:hover:not(:disabled) { background: #f7f8fa; border-color: #cfd6dd; }
  .btn:active:not(:disabled) { background: #f1f3f5; }
  .btn:disabled { opacity: .45; cursor: not-allowed; }
  .btn:focus-visible, .tab:focus-visible, .icon-btn:focus-visible, .linkbtn:focus-visible, .cue-edit:focus-visible { outline: 2px solid rgba(0, 174, 236, .55); outline-offset: 1px; }
  .btn.primary { background: var(--brand); border-color: var(--brand); color: #fff; font-weight: 600; }
  .btn.primary:hover:not(:disabled) { background: #0aa2db; border-color: #0aa2db; }
  .btn.ghost { background: transparent; border-color: transparent; color: var(--text-2); font-weight: 500; padding: 0 8px; }
  .btn.ghost:hover:not(:disabled) { background: #f1f3f5; border-color: transparent; color: var(--text); }

  /* ---------- 悬浮入口 ---------- */
  .fab {
    position: fixed; right: 16px; bottom: 140px; z-index: 2147483000;
    display: inline-flex; align-items: center; gap: 7px; height: 38px; padding: 0 16px 0 13px;
    margin: 0; border: none; border-radius: 999px; background: var(--brand); color: #fff;
    font-family: inherit; font-size: 12.5px; font-weight: 600; line-height: 1; letter-spacing: .2px;
    cursor: pointer; box-shadow: 0 8px 22px rgba(0, 174, 236, .36);
    transition: background .15s, box-shadow .15s, transform .15s;
  }
  .fab::before {
    content: ''; flex: none; width: 6px; height: 6px; border-radius: 50%;
    background: rgba(255, 255, 255, .95); box-shadow: 0 0 0 3px rgba(255, 255, 255, .22);
  }
  .fab:hover { background: #0aa2db; box-shadow: 0 10px 26px rgba(0, 174, 236, .42); transform: translateY(-1px); }
  .fab.hidden, .panel.hidden { display: none !important; }

  /* ---------- 侧栏 ---------- */
  .panel {
    position: fixed; top: 0; right: 0; bottom: 0; width: 420px; max-width: 96vw; z-index: 2147483001;
    display: flex; flex-direction: column; background: #fff; color: var(--text);
    border-left: 1px solid var(--line); box-shadow: -14px 0 44px rgba(15, 22, 36, .12);
    font-family: inherit; font-size: 13px; line-height: 1.6; text-align: left;
  }
  .hd { display: flex; align-items: center; justify-content: space-between; padding: 13px 14px 8px 16px; flex: none; }
  .brand { display: flex; align-items: center; gap: 8px; font-size: 14px; font-weight: 700; color: var(--text); letter-spacing: .1px; }
  .brand-mark { width: 18px; height: 18px; border-radius: 6px; background: var(--brand); position: relative; flex: none; }
  .brand-mark::before {
    content: ''; position: absolute; left: 4px; right: 4px; top: 5px; height: 2px; border-radius: 2px;
    background: #fff; box-shadow: 0 4px 0 #fff, 0 8px 0 #fff;
  }
  .badge { font-size: 10px; font-weight: 600; color: var(--brand-dark); background: var(--brand-soft); padding: 1px 6px; border-radius: 999px; letter-spacing: .2px; }
  .icon-btn {
    width: 28px; height: 28px; display: inline-flex; align-items: center; justify-content: center;
    padding: 0; margin: 0; border: none; border-radius: 8px; background: transparent;
    color: var(--text-3); font-family: inherit; font-size: 20px; line-height: 1; cursor: pointer;
    transition: background .15s, color .15s;
  }
  .icon-btn:hover { background: #f1f3f5; color: var(--text); }
  .x { border: none; background: transparent; padding: 0 4px; margin: 0; font-size: 22px; line-height: 1; color: var(--text-3); cursor: pointer; }
  .x:hover { color: var(--text); }

  .vbox { margin: 0 12px 10px; padding: 9px 12px; border-radius: 10px; background: var(--bg-soft); flex: none; }
  .vtitle { font-size: 12.5px; font-weight: 600; color: var(--text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; line-height: 1.5; }
  .vmeta { margin-top: 2px; font-size: 11px; color: var(--text-3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

  /* ---------- 分段切换 ---------- */
  .tabs { display: flex; align-items: center; gap: 8px; padding: 0 12px 10px; flex: none; }
  .seg { display: flex; flex: 1; min-width: 0; padding: 3px; gap: 2px; border-radius: 10px; background: #f1f3f5; }
  .tab {
    flex: 1; min-width: 0; border: none; background: transparent; margin: 0; padding: 6px 4px;
    border-radius: 8px; font-family: inherit; font-size: 12px; font-weight: 500; color: var(--text-2);
    cursor: pointer; white-space: nowrap; transition: background .15s, color .15s, box-shadow .15s;
  }
  .tab:hover { color: var(--text); }
  .tab.active { background: #fff; color: var(--text); font-weight: 600; box-shadow: 0 1px 3px rgba(16, 24, 40, .1); }
  .btn.quick-shot { flex: none; height: 32px; padding: 0 11px; border: none; border-radius: 9px; background: var(--brand-soft); color: var(--brand-dark); font-size: 12px; font-weight: 600; }
  .btn.quick-shot:hover:not(:disabled) { background: #d9f1fc; border-color: transparent; color: var(--brand-dark); }

  .view { flex: 1; min-height: 0; display: flex; flex-direction: column; }
  .view.hidden { display: none; }

  /* ---------- 字幕工具栏 / 列表 ---------- */
  .subs-toolbar { display: flex; align-items: center; gap: 6px; padding: 2px 12px 8px; flex: none; }
  .subs-toolbar select {
    flex: 1; min-width: 0; height: 32px; padding: 0 6px; border: 1px solid var(--line-2); border-radius: 8px;
    background: #fff; color: var(--text); font-family: inherit; font-size: 12px; outline: none;
    transition: border-color .15s, box-shadow .15s;
  }
  .subs-toolbar input[type="text"] {
    width: 96px; height: 32px; padding: 0 9px; border: 1px solid var(--line-2); border-radius: 8px;
    background: #fff; font-family: inherit; font-size: 12px; color: var(--text); outline: none;
    transition: border-color .15s, box-shadow .15s;
  }
  .subs-toolbar select:focus, .subs-toolbar input[type="text"]:focus { border-color: var(--brand); box-shadow: 0 0 0 3px rgba(0, 174, 236, .12); }
  .follow { display: inline-flex; align-items: center; gap: 4px; font-size: 11.5px; color: var(--text-2); white-space: nowrap; cursor: pointer; user-select: none; }
  .follow input, .chk input { accent-color: var(--brand); margin: 0; }
  .subs-toolbar .btn { flex: none; height: 32px; padding: 0 10px; }
  #asrBtn { border-color: var(--line-2); background: #fff; color: var(--text-2); }
  #asrBtn:hover:not(:disabled) { border-color: var(--brand); color: var(--brand-dark); background: var(--brand-soft); }

  .status { font-size: 11.5px; color: var(--text-3); line-height: 1.5; }
  .status.err { color: var(--danger); }
  #subStatus { padding: 0 14px; flex: none; }
  #subStatus:not(:empty) { padding: 0 14px 8px; }

  .sub-list { flex: 1; min-height: 0; overflow-y: auto; position: relative; padding: 0 8px 12px; }
  .cue { display: flex; align-items: flex-start; gap: 8px; padding: 7px 8px 7px 12px; margin: 1px 0; border-radius: 10px; cursor: pointer; transition: background .12s; }
  .cue:hover { background: #f6fafd; }
  .cue .ts { flex: none; width: 44px; padding-top: 2px; font-size: 11px; color: var(--text-3); font-variant-numeric: tabular-nums; }
  .cue .tx { flex: 1; min-width: 0; font-size: 13px; line-height: 1.65; color: var(--text); }
  .cue.active { background: var(--brand-soft); box-shadow: inset 2px 0 0 var(--brand); }
  .cue.active .ts { color: var(--brand-dark); font-weight: 700; }
  .cue.active .tx { color: #0b6e9e; font-weight: 600; }
  .cue-shots { flex: none; display: flex; align-items: center; gap: 3px; margin-left: 4px; padding-top: 3px; }
  .cue-shot-thumb { display: block; width: 40px; height: 24px; object-fit: cover; border-radius: 5px; border: 1px solid var(--line); cursor: pointer; background: #f1f3f5; }
  .cue-shot-more { font-size: 10px; color: var(--text-3); }
  .cue .cue-edit {
    flex: none; margin-left: 2px; padding: 1px 4px; border: none; border-radius: 5px; background: none;
    font-family: inherit; font-size: 12px; line-height: 1.4; color: #b9bfc6; cursor: pointer; opacity: 0;
    transition: opacity .12s, color .12s, background .12s;
  }
  .cue:hover .cue-edit, .cue .cue-edit:focus { opacity: 1; color: var(--brand-dark); }
  .cue .cue-edit:hover { background: rgba(0, 174, 236, .1); }
  .cue[data-edited="1"] .cue-edit { opacity: .85; color: var(--brand-dark); }
  @media (hover: none) { .cue .cue-edit { opacity: .75; } }
  .cue .cue-edit-input {
    flex: 1; min-width: 0; width: 100%; min-height: 46px; padding: 4px 7px;
    border: 1px solid var(--brand); border-radius: 7px; background: #fff;
    font-family: inherit; font-size: 13px; line-height: 1.6; color: var(--text);
    resize: vertical; outline: none; box-shadow: 0 0 0 3px rgba(0, 174, 236, .12);
  }

  .empty {
    margin: 8px 4px; padding: 26px 18px; text-align: center; color: var(--text-2);
    font-size: 12.5px; line-height: 1.75; white-space: pre-line;
    border: 1px dashed var(--line-2); border-radius: 12px; background: var(--bg-soft);
  }
  .empty-ico {
    width: 36px; height: 36px; margin: 0 auto 10px; display: flex; align-items: center; justify-content: center;
    border-radius: 10px; background: var(--brand-soft); color: var(--brand-dark);
    font-size: 12px; font-weight: 700; letter-spacing: .2px;
  }
  .empty-title { font-size: 13px; font-weight: 600; color: var(--text); margin-bottom: 4px; }
  .empty-desc { color: var(--text-2); font-size: 12px; line-height: 1.75; white-space: pre-line; }
  .empty .asr-cta { margin-top: 12px; height: 32px; white-space: normal; }
  .empty .asr-tip { margin-top: 8px; font-size: 11px; color: var(--text-3); white-space: normal; line-height: 1.6; }
  .empty .asr-cta.asr-attention, .btn.asr-attention { outline: 2px solid var(--brand); outline-offset: 2px; box-shadow: 0 0 0 5px rgba(0, 174, 236, .16); }
  @media (prefers-reduced-motion: no-preference) {
    .asr-attention { animation: asrPulse .9s ease-in-out 2; }
    @keyframes asrPulse { 50% { box-shadow: 0 0 0 9px rgba(0, 174, 236, .06); } }
  }

  .subs-footer, .notes-footer { display: flex; flex-wrap: wrap; align-items: center; gap: 5px; padding: 8px 12px; border-top: 1px solid var(--line); background: #fff; flex: none; }
  .subs-footer .btn, .notes-footer .btn { height: 28px; padding: 0 9px; font-size: 11.5px; color: var(--text-2); border-color: var(--line); }
  .subs-footer .btn:hover:not(:disabled), .notes-footer .btn:hover:not(:disabled) { color: var(--text); border-color: #cfd6dd; background: #f7f8fa; }

  /* ---------- 设置 ---------- */
  .notes-scroll { flex: 1; min-height: 0; overflow-y: auto; padding: 2px 14px 16px; }
  .ai-settings { margin: 0 0 10px; padding: 0 12px; border: 1px solid var(--line); border-radius: 12px; background: var(--bg-soft); }
  .ai-settings summary { padding: 10px 0; font-size: 12px; font-weight: 600; color: var(--text-2); cursor: pointer; outline: none; user-select: none; }
  .ai-settings summary:hover { color: var(--text); }
  .ai-settings[open] summary { color: var(--text); }
  .fld { margin: 8px 0; }
  .fld label { display: block; margin-bottom: 4px; font-size: 11.5px; font-weight: 500; color: var(--text-2); }
  .fld input, .fld select, .fld textarea {
    width: 100%; height: 32px; padding: 0 9px; border: 1px solid var(--line-2); border-radius: 8px;
    background: #fff; color: var(--text); font-family: inherit; font-size: 12px; line-height: 1.4; outline: none;
    transition: border-color .15s, box-shadow .15s;
  }
  .fld textarea { height: auto; min-height: 64px; padding: 7px 9px; resize: vertical; line-height: 1.6; }
  .fld input:focus, .fld select:focus, .fld textarea:focus { border-color: var(--brand); box-shadow: 0 0 0 3px rgba(0, 174, 236, .12); }
  .fld input::placeholder, .fld textarea::placeholder { color: #b3b8bf; }
  .hint { margin-top: 4px; font-size: 11px; line-height: 1.55; color: var(--text-3); }
  .cfgrow { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; margin: 10px 0 8px; }
  .cfgrow .status { flex: 1; min-width: 120px; word-break: break-all; }
  .chk-line { margin: 8px 0; }
  .chk { display: flex !important; align-items: center; gap: 6px; margin: 0 !important; font-size: 12px !important; color: var(--text); cursor: pointer; }
  .chk input { width: auto !important; height: auto !important; padding: 0 !important; margin: 0 !important; }
  .linkbtn { display: inline-block; margin: 0 0 10px; padding: 0; border: none; background: none; color: var(--brand-dark); font-family: inherit; font-size: 11px; line-height: 1.6; cursor: pointer; text-align: left; }
  .linkbtn:hover { text-decoration: underline; }

  /* ---------- 笔记工作台 ---------- */
  .gen-panel { margin: 0 0 10px; padding: 10px 12px 9px; border: 1px solid var(--line); border-radius: 12px; background: var(--bg-soft); }
  .gen-panel .fld { margin: 0 0 8px; }
  .gen-panel .fld textarea { min-height: 72px; }
  .notes-bar { display: flex; align-items: center; gap: 8px; margin: 0; }
  .notes-bar .btn.primary { height: 32px; padding: 0 16px; flex: none; }
  #editNote { flex: none; height: 30px; }
  .note-status { margin: 8px 0 0; font-size: 11.5px; line-height: 1.55; color: var(--text-3); word-break: break-all; }
  .note-status:empty { display: none; }
  .note-status.err { color: var(--danger); }
  .note-hist { display: flex; align-items: center; gap: 8px; margin: 0 0 8px; font-size: 11px; color: var(--text-3); }
  .note-hist label { flex: none; }
  .note-hist select {
    flex: 1; min-width: 0; height: 28px; padding: 0 6px; border: 1px solid var(--line-2); border-radius: 8px;
    background: #fff; font-family: inherit; font-size: 11px; color: var(--text-2); outline: none;
  }
  .note-hist select:focus { border-color: var(--brand); box-shadow: 0 0 0 3px rgba(0, 174, 236, .12); }
  .note-meta { margin: 0 0 8px; padding: 6px 10px; border-radius: 8px; background: var(--bg-soft); color: var(--text-3); font-size: 11px; line-height: 1.55; }
  .note-rewrite { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin: 0 0 8px; }
  .note-rewrite.hidden { display: none; }
  .note-rewrite-label { font-size: 11px; color: var(--text-3); margin-right: 2px; }
  .note-rewrite .btn { height: 26px; padding: 0 9px; font-size: 11.5px; color: var(--text-2); border-color: var(--line); }
  .note-rewrite .btn:hover:not(:disabled) { color: var(--brand-dark); border-color: #bfe6f7; background: var(--brand-soft); }
  .note-edit { margin: 0 0 10px; }
  .note-edit-bar { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; margin-bottom: 6px; font-size: 11px; color: var(--text-2); }
  .note-edit-actions { display: flex; gap: 6px; }
  .note-edit textarea {
    display: block; width: 100%; min-height: 280px; padding: 10px 12px;
    border: 1px solid var(--line-2); border-radius: 10px; background: #fff;
    font-family: ui-monospace, SFMono-Regular, Consolas, Menlo, monospace; font-size: 12px; line-height: 1.7;
    color: var(--text); resize: vertical; outline: none; transition: border-color .15s, box-shadow .15s;
  }
  .note-edit textarea:focus { border-color: var(--brand); box-shadow: 0 0 0 3px rgba(0, 174, 236, .12); }
  .notes-result { padding-bottom: 4px; }
  .notes-result > .empty { padding: 22px 14px; text-align: left; }

  /* ---------- Markdown 渲染 ---------- */
  .md { font-size: 13px; line-height: 1.78; color: var(--text); word-break: break-word; }
  .md h2 { margin: 20px 0 10px; padding-bottom: 6px; border-bottom: 1px solid var(--line); font-size: 16px; font-weight: 700; letter-spacing: -.1px; }
  .md h3 { margin: 16px 0 6px; font-size: 14.5px; font-weight: 700; color: #0b6e9e; }
  .md h4, .md h5 { margin: 12px 0 4px; font-size: 13px; font-weight: 600; color: var(--text); }
  .md p { margin: 8px 0; }
  .md ul, .md ol { margin: 6px 0 10px; padding-left: 20px; }
  .md li { margin: 4px 0; }
  .md strong { font-weight: 700; color: var(--text); }
  .md code { padding: 1px 5px; border-radius: 5px; background: #f2f4f6; font-family: Consolas, Menlo, monospace; font-size: 12px; color: #374151; }
  .md pre { margin: 10px 0; padding: 12px; border: 1px solid var(--line); border-radius: 10px; background: #f8f9fb; overflow: auto; }
  .md pre code { padding: 0; background: none; border-radius: 0; }
  .md blockquote { margin: 10px 0; padding: 8px 12px; border-left: 3px solid var(--brand); border-radius: 0 8px 8px 0; background: var(--bg-soft); color: var(--text-2); }
  .md blockquote p { margin: 2px 0; }
  .md hr { margin: 16px 0; border: none; border-top: 1px solid var(--line); }
  .tbl-wrap { margin: 10px 0; overflow-x: auto; border: 1px solid var(--line); border-radius: 10px; }
  .md table { width: 100%; border-collapse: collapse; font-size: 12px; }
  .md th, .md td { padding: 7px 9px; border-bottom: 1px solid var(--line); border-right: 1px solid var(--line); text-align: left; vertical-align: top; }
  .md th:last-child, .md td:last-child { border-right: none; }
  .md tr:last-child td { border-bottom: none; }
  .md th { background: var(--bg-soft); font-weight: 600; white-space: nowrap; color: var(--text-2); }
  .tm { color: var(--brand-dark); cursor: pointer; font-variant-numeric: tabular-nums; text-decoration: none; border-bottom: 1px dashed rgba(0, 174, 236, .55); border-radius: 2px; padding: 0 1px; transition: background .12s; }
  .tm:hover { background: var(--brand-soft); color: var(--brand-dark); }
  .shot-fig, figure.shot { display: block; margin: 10px 0; }
  .shot-img { display: block; max-width: 100%; border-radius: 10px; border: 1px solid var(--line); background: var(--bg-soft); cursor: pointer; transition: border-color .15s, box-shadow .15s; }
  .shot-img:hover { border-color: var(--brand); box-shadow: 0 4px 16px rgba(0, 174, 236, .16); }
  .shot-cap { display: block; margin-top: 5px; font-size: 11.5px; line-height: 1.55; color: var(--text-2); }

  /* ---------- 截图页 ---------- */
  .shots-tip { flex: none; display: flex; align-items: flex-start; gap: 10px; padding: 4px 14px 10px; font-size: 11.5px; line-height: 1.65; color: var(--text-3); }
  .shots-tip span { flex: 1; min-width: 0; }
  .shots-tip .btn { flex: none; height: 26px; padding: 0 9px; font-size: 11px; color: var(--text-2); }
  .shot-list { flex: 1; min-height: 0; overflow-y: auto; padding: 0 12px 14px; }
  .shot-card { display: flex; gap: 12px; margin-bottom: 10px; padding: 10px; border: 1px solid var(--line); border-radius: 12px; background: #fff; transition: border-color .15s, box-shadow .15s; }
  .shot-card:hover { border-color: #d5e6f2; box-shadow: 0 3px 12px rgba(15, 23, 42, .05); }
  .shot-thumb { flex: none; width: 128px; height: auto; max-height: 96px; object-fit: cover; border-radius: 8px; border: 1px solid var(--line); background: var(--bg-soft); cursor: pointer; }
  .shot-body { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 6px; }
  .shot-head { display: flex; align-items: center; gap: 8px; font-size: 12px; color: var(--text-2); }
  .shot-head .shot-time { font-weight: 600; color: var(--brand-dark); cursor: pointer; font-size: 11.5px; }
  .shot-inc { display: flex; align-items: center; gap: 4px; font-size: 11px; color: var(--text-2); cursor: pointer; white-space: nowrap; }
  .shot-inc input { margin: 0; accent-color: var(--brand); }
  .shot-del { margin-left: auto; padding: 0 3px; border: none; background: transparent; font-family: inherit; font-size: 11px; color: var(--text-3); cursor: pointer; }
  .shot-del:hover { color: var(--danger); }
  .shot-caption { width: 100%; min-height: 48px; padding: 6px 8px; border: 1px solid var(--line-2); border-radius: 8px; background: #fff; font-family: inherit; font-size: 12px; line-height: 1.55; color: var(--text); resize: vertical; outline: none; transition: border-color .15s, box-shadow .15s; }
  .shot-caption:focus { border-color: var(--brand); box-shadow: 0 0 0 3px rgba(0, 174, 236, .12); }

  /* ---------- Toast / 弹窗 ---------- */
  .toast {
    position: fixed; right: 18px; bottom: 196px; z-index: 2147483002; max-width: 300px;
    padding: 10px 14px; border-radius: 10px; background: #1f2329; color: #fff;
    font-family: inherit; font-size: 12px; line-height: 1.55;
    box-shadow: 0 10px 30px rgba(15, 23, 42, .28); pointer-events: none;
  }
  .toast.hidden { display: none; }
  .toast.err { background: #d93a3f; }
  .modal-mask {
    position: fixed; inset: 0; z-index: 2147483010; display: flex; align-items: center; justify-content: center;
    padding: 18px; background: rgba(15, 23, 42, .45); backdrop-filter: blur(2px); font-family: inherit;
  }
  .modal-mask.hidden { display: none !important; }
  .modal-card {
    width: 380px; max-width: 92vw; max-height: 84vh; overflow-y: auto; padding: 20px;
    border-radius: 16px; background: #fff; color: var(--text); font-size: 12.5px; line-height: 1.7;
    box-shadow: 0 24px 64px rgba(15, 23, 42, .3); text-align: left; white-space: normal;
  }
  .modal-eyebrow { margin-bottom: 4px; font-size: 10.5px; font-weight: 600; letter-spacing: .6px; color: var(--brand-dark); }
  .modal-card h3 { margin: 0 0 10px; font-size: 16px; font-weight: 700; line-height: 1.4; color: var(--text); }
  .modal-list { margin: 8px 0 10px; padding-left: 18px; color: var(--text-2); }
  .modal-list li { margin: 5px 0; }
  .modal-list b { color: var(--text); font-weight: 600; }
  .modal-body p { margin: 7px 0; }
  .modal-body code { padding: 1px 5px; border-radius: 4px; background: #f2f4f6; font-family: Consolas, Menlo, monospace; font-size: 11.5px; word-break: break-all; color: #374151; }
  .modal-note { margin-top: 8px; padding: 8px 10px; border-radius: 8px; background: var(--bg-soft); font-size: 11px; line-height: 1.6; color: var(--text-3); }
  .modal-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; margin-top: 14px; }
  .modal-actions .btn { height: 32px; padding: 0 13px; }
</style>

<button id="fab" class="fab" type="button" title="打开字幕侧栏">字幕 · AI</button>

<aside id="panel" class="panel hidden">
  <div class="hd">
    <div class="brand"><span class="brand-mark" aria-hidden="true"></span>字幕笔记 <span class="badge">Bilibili</span></div>
    <button id="closeBtn" class="icon-btn" type="button" title="收起面板" aria-label="收起面板">×</button>
  </div>
  <div class="vbox">
    <div id="vtitle" class="vtitle">等待识别视频…</div>
    <div id="vmeta" class="vmeta"></div>
  </div>
  <div class="tabs">
    <div class="seg" role="tablist">
      <button class="tab active" data-tab="subs" type="button">字幕列表</button>
      <button class="tab" data-tab="shots" id="tabShots" type="button">截图</button>
      <button class="tab" data-tab="notes" type="button">AI 笔记</button>
    </div>
    <button class="btn quick-shot" id="quickShot" type="button" title="截取当前画面并挂到当前时间点（快捷键 Alt+S）">截当前帧</button>
  </div>

  <section id="viewSubs" class="view">
    <div class="subs-toolbar">
      <select id="trackSel" title="字幕轨道"></select>
      <input id="subSearch" type="text" placeholder="搜索字幕">
      <label class="follow" title="播放时自动滚动到当前字幕"><input id="followChk" type="checkbox" checked>跟随</label>
      <button class="btn" id="asrBtn" type="button" title="没有字幕时：下载本视频音频，用语音转写接口（Whisper 兼容）生成带时间戳的字幕">转写</button>
    </div>
    <div id="subStatus" class="status"></div>
    <div id="subList" class="sub-list"></div>
    <div class="subs-footer">
      <button class="btn" data-export="srt" disabled type="button">SRT</button>
      <button class="btn" data-export="vtt" disabled type="button">VTT</button>
      <button class="btn" data-export="txt" disabled type="button">TXT</button>
      <button class="btn" data-export="md" disabled type="button">Markdown</button>
      <button class="btn" data-export="json" disabled type="button">JSON</button>
      <span style="flex:1"></span>
      <button class="btn" id="copyAll" disabled type="button">复制全文</button>
    </div>
  </section>

  <section id="viewShots" class="view hidden">
    <div class="shots-tip"><span>边看边点「截当前帧」（Alt+S），画面会挂到当前播放时间点；写一句备注，生成笔记时会放到对应章节里，也可以直接导出图文稿。</span><button id="clearShotsBtn" class="btn" type="button">清空</button></div>
    <div id="shotList" class="shot-list"></div>
  </section>

  <section id="viewNotes" class="view hidden">
    <div class="notes-scroll">
      <details id="aiBox" class="ai-settings" open>
        <summary>AI 设置（OpenAI 兼容接口）</summary>
        <div class="fld">
          <label for="cfgProvider">AI 服务商</label>
          <select id="cfgProvider"></select>
          <div class="hint">选择后自动填好接口地址与常用模型；切换服务商后请确认 API Key 属于该服务商。</div>
        </div>
        <div class="fld">
          <label for="cfgBase">接口地址 Base URL</label>
          <input id="cfgBase" type="text" list="presetList" placeholder="https://api.deepseek.com/v1" autocomplete="off" spellcheck="false">
          <datalist id="presetList">
            <option value="https://api.deepseek.com/v1"></option>
            <option value="https://api.openai.com/v1"></option>
            <option value="https://dashscope.aliyuncs.com/compatible-mode/v1"></option>
            <option value="https://open.bigmodel.cn/api/paas/v4"></option>
            <option value="https://api.siliconflow.cn/v1"></option>
            <option value="http://localhost:11434/v1"></option>
          </datalist>
          <div class="hint">支持 DeepSeek、OpenAI、通义千问、智谱、硅基流动、Ollama 等 OpenAI 兼容接口。</div>
        </div>
        <div class="fld">
          <label for="cfgKey">API Key</label>
          <input id="cfgKey" type="password" placeholder="sk-..." autocomplete="off" spellcheck="false">
          <div class="hint">只保存在本机扩展存储，不会发送给扩展作者。</div>
        </div>
        <div class="fld">
          <label for="cfgModel">模型</label>
          <input id="cfgModel" type="text" list="modelList" placeholder="deepseek-chat" autocomplete="off" spellcheck="false">
          <datalist id="modelList">
            <option value="deepseek-chat"></option>
            <option value="deepseek-reasoner"></option>
            <option value="gpt-4o-mini"></option>
            <option value="qwen-plus"></option>
            <option value="glm-4-flash"></option>
            <option value="Qwen/Qwen2.5-7B-Instruct"></option>
          </datalist>
        </div>
        <div class="fld chk-line">
          <label class="chk"><input id="cfgUseShots" type="checkbox" checked> 生成笔记时包含我的截图</label>
        </div>
        <div class="fld">
          <label for="cfgVModel">视觉模型（可选，给没写备注的截图生成画面描述）</label>
          <input id="cfgVModel" type="text" list="vmodelList" placeholder="留空 = 不读图，仅用你写的备注" autocomplete="off" spellcheck="false">
          <datalist id="vmodelList">
            <option value="qwen-vl-plus"></option>
            <option value="qwen-vl-max"></option>
            <option value="glm-4v-flash"></option>
            <option value="gpt-4o-mini"></option>
            <option value="gemini-2.5-flash"></option>
          </datalist>
          <div class="hint">留空时不会上传截图，图注使用你写的备注；默认复用上面的接口地址与 Key。</div>
        </div>
        <div class="fld" id="vFieldsWrap" style="display:none">
          <label for="cfgVBase">视觉模型接口地址（留空复用上面的）</label>
          <input id="cfgVBase" type="text" placeholder="留空 = 复用主接口地址" autocomplete="off" spellcheck="false">
          <label for="cfgVKey" style="margin-top:5px">视觉模型 API Key（留空复用上面的）</label>
          <input id="cfgVKey" type="password" placeholder="留空 = 复用主 API Key" autocomplete="off" spellcheck="false">
        </div>
        <div class="fld chk-line">
          <label class="chk"><input id="cfgNoUpload" type="checkbox"> 绝不上传截图（即使配了视觉模型）</label>
        </div>
        <div class="cfgrow">
          <button class="btn primary" id="cfgSave" type="button">保存设置</button>
          <button class="btn" id="cfgTest" type="button">测试连接</button>
          <span id="cfgStatus" class="status"></span>
        </div>
        <button class="linkbtn" id="openOptions" type="button">授权与隐私设置（管理 AI 接口域名授权、查看数据说明）</button>
      </details>

      <details id="asrBox" class="ai-settings">
        <summary>语音转写设置（Whisper 兼容 / DeepSeek，无字幕视频用）</summary>
        <div class="fld">
          <label for="cfgAsrPreset">转写服务商预设</label>
          <select id="cfgAsrPreset"></select>
          <div class="hint">选预设会自动填入转写接口类型、地址和模型；仍需填写对应服务商的 API Key（本地服务可留空）。</div>
        </div>
        <div class="fld">
          <label for="cfgAsrType">转写接口类型</label>
          <select id="cfgAsrType">
            <option value="whisper">Whisper 兼容（/audio/transcriptions，句级时间戳）</option>
            <option value="deepseek">DeepSeek 语音识别（/v1/tools/asr，估算时间轴）</option>
          </select>
          <div class="hint">Whisper 兼容：Groq / OpenAI / 硅基流动 / 本地 faster-whisper-server、whisper.cpp server。DeepSeek：直接用 DeepSeek API Key 转写（自动识别语种），但返回整段文本、无句级时间戳，程序按句长在每 60 秒内估算时间。</div>
        </div>
        <div class="fld">
          <label for="cfgAsrBase">转写接口地址 Base URL</label>
          <input id="cfgAsrBase" type="text" list="asrPresetList" placeholder="https://api.groq.com/openai/v1" autocomplete="off" spellcheck="false">
          <datalist id="asrPresetList">
            <option value="https://api.deepseek.com"></option>
            <option value="https://api.groq.com/openai/v1"></option>
            <option value="https://api.openai.com/v1"></option>
            <option value="https://api.siliconflow.cn/v1"></option>
            <option value="http://localhost:8000/v1"></option>
            <option value="http://127.0.0.1:8080/v1"></option>
          </datalist>
          <div class="hint">DeepSeek 填 https://api.deepseek.com 即可（自动补 /v1/tools/asr）；Whisper 接口自动补 /audio/transcriptions。</div>
        </div>
        <div class="fld">
          <label for="cfgAsrKey">转写 API Key（本地服务可留空）</label>
          <input id="cfgAsrKey" type="password" placeholder="gsk_... / sk-..." autocomplete="off" spellcheck="false">
          <div class="hint">和上面的 AI 模型 Key 分开保存；DeepSeek 模式直接填 DeepSeek API Key</div>
        </div>
        <div class="fld" id="asrModelFld">
          <label for="cfgAsrModel">转写模型（Whisper 模式必填）</label>
          <input id="cfgAsrModel" type="text" list="asrModelList" placeholder="whisper-large-v3-turbo" autocomplete="off" spellcheck="false">
          <datalist id="asrModelList">
            <option value="whisper-large-v3-turbo"></option>
            <option value="whisper-large-v3"></option>
            <option value="whisper-1"></option>
            <option value="FunAudioLLM/SenseVoiceSmall"></option>
          </datalist>
        </div>
        <div class="fld" id="asrLangFld">
          <label for="cfgAsrLang">语音语言（Whisper 模式）</label>
          <select id="cfgAsrLang">
            <option value="zh">中文（zh）</option>
            <option value="en">英文（en）</option>
            <option value="auto">自动检测</option>
          </select>
          <div class="hint">DeepSeek 会自动识别语种，无需设置</div>
        </div>
        <div class="hint">Whisper：音频按 fMP4 分片重组（约 5 分钟/段）直接上传，保留句级时间戳。DeepSeek：音频在本机解码为 16k 单声道 WAV，每 60 秒一段上传（满足 ≤8MiB、≤120 秒限制），返回文本后按句长估算每句时间。结果会缓存，同一视频不重复扣费。</div>
      </details>

      <div id="genPanel" class="gen-panel">
        <div class="fld">
          <label for="cfgStyle">笔记风格</label>
          <select id="cfgStyle">
            <option value="outline">课程大纲</option>
            <option value="timeline">时间轴速览</option>
            <option value="brief">精简要点</option>
            <option value="qa">问答卡片</option>
            <option value="terms">术语与考点</option>
            <option value="custom">自定义提示词</option>
          </select>
          <div class="hint" id="styleHint"></div>
        </div>
        <div class="fld" id="customWrap" style="display:none">
          <label for="cfgPrompt">自定义提示词</label>
          <textarea id="cfgPrompt" placeholder="例如：按“问题-方法-结论”的结构整理，重点保留所有代码、公式、参数…"></textarea>
        </div>
        <div class="notes-bar">
          <button class="btn primary" id="genBtn" type="button">生成笔记</button>
          <button class="btn ghost hidden" id="editNote" type="button" title="手动修改当前笔记，保存为新版本">编辑</button>
        </div>
        <div id="noteStatus" class="note-status status"></div>
      </div>
      <div id="noteHistRow" class="note-hist hidden">
        <label for="noteHistory">历史版本</label>
        <select id="noteHistory" title="重新生成不会覆盖旧版本，可随时切回查看或导出"></select>
      </div>
      <div id="noteMeta" class="note-meta hidden"></div>
      <div id="noteRewriteRow" class="note-rewrite hidden">
        <span class="note-rewrite-label">AI 再整理</span>
        <button class="btn" id="rewriteShorter" type="button" title="保留时间戳与截图，把笔记压缩得更短">更精简</button>
        <button class="btn" id="rewriteDetail" type="button" title="在不编造的前提下把要点展开得更具体">更详细</button>
        <button class="btn" id="rewriteCards" type="button" title="把当前笔记改写成问答卡片">转问答卡片</button>
      </div>
      <div id="noteEditWrap" class="note-edit hidden">
        <div class="note-edit-bar">
          <span>编辑 Markdown · Ctrl/⌘+Enter 保存 · Esc 取消</span>
          <span class="note-edit-actions">
            <button class="btn" id="noteEditCancel" type="button">取消</button>
            <button class="btn primary" id="noteEditSave" type="button">保存为新版本</button>
          </span>
        </div>
        <textarea id="noteEditor" spellcheck="false" placeholder="修改笔记内容；保留 ![说明](shot:ID) 与 [mm:ss] 时间戳可继续显示截图和跳转。"></textarea>
      </div>
      <div id="notesResult" class="notes-result md"></div>
    </div>
    <div class="notes-footer">
      <button class="btn" id="copyMd" type="button" disabled title="复制纯 Markdown 文本（不含图片数据）">复制 MD</button>
      <button class="btn" id="dlMd" type="button" disabled title="下载 .md，截图以 base64 内嵌，可直接在 Typora / Obsidian 查看">下载 .md</button>
      <button class="btn" id="dlHtml" type="button" disabled title="下载自包含 HTML，离线可看，时间戳和截图可点击回到原视频">下载 HTML</button>
      <button class="btn" id="plainHtml" type="button" disabled title="不调用 AI，直接用当前字幕和截图生成图文稿">图文稿 HTML</button>
    </div>
  </section>

  <div id="onboard" class="modal-mask hidden">
    <div class="modal-card onboard-card">
      <div class="modal-eyebrow">开始之前</div>
      <h3>数据怎么用，一次说明</h3>
      <ul class="modal-list">
        <li><b>只保存在本机</b>：设置、API Key、截图与字幕缓存存在浏览器扩展存储里，卸载即清除；扩展没有自有服务器，不会把这些数据发给作者。</li>
        <li><b>获取字幕</b>：向 api.bilibili.com 请求，并带上你当前 bilibili.com 的登录状态（Cookie 只用在浏览器内）。</li>
        <li><b>AI 笔记与视觉读图</b>：字幕文本（以及你开启视觉模型后勾选的截图）会发送到你在设置里填写的 AI 接口地址。</li>
        <li><b>语音转写</b>：无字幕视频会把音频分段上传到你配置的转写接口，可能消耗该服务额度。</li>
        <li><b>不收集遥测</b>，不提供视频下载；不放心时可留空视觉模型，或勾选「绝不上传截图」。</li>
      </ul>
      <div class="modal-note">继续即表示你已了解以上说明；之后可在「授权与隐私设置」随时查看或收回域名授权。</div>
      <div class="modal-actions">
        <button class="btn" id="onboardPrivacy" type="button">授权与隐私说明</button>
        <button class="btn" id="onboardDecline" type="button">暂不使用</button>
        <button class="btn primary" id="onboardAgree" type="button">同意并开始使用</button>
      </div>
    </div>
  </div>

  <div id="modalMask" class="modal-mask hidden">
    <div class="modal-card">
      <h3 id="modalTitle"></h3>
      <div id="modalBody" class="modal-body"></div>
      <div class="modal-actions">
        <button class="btn" id="modalCancel" type="button">取消</button>
        <button class="btn primary" id="modalConfirm" type="button">确定</button>
      </div>
    </div>
  </div>
</aside>
<div id="toast" class="toast hidden"></div>
`;

  const qs = function (sel) { return shadow.querySelector(sel); };
  const fabEl = qs('#fab');
  const panelEl = qs('#panel');
  const closeBtn = qs('#closeBtn');
  const vtitleEl = qs('#vtitle');
  const vmetaEl = qs('#vmeta');
  const trackSelEl = qs('#trackSel');
  const subSearchEl = qs('#subSearch');
  const followChk = qs('#followChk');
  const asrBtn = qs('#asrBtn');
  const subStatusEl = qs('#subStatus');
  const subListEl = qs('#subList');
  const copyAllBtn = qs('#copyAll');
  const viewSubsEl = qs('#viewSubs');
  const viewShotsEl = qs('#viewShots');
  const viewNotesEl = qs('#viewNotes');
  const tabShotsBtn = qs('#tabShots');
  const quickShotBtn = qs('#quickShot');
  const shotListEl = qs('#shotList');
  const clearShotsBtn = qs('#clearShotsBtn');
  const toastEl = qs('#toast');
  const aiBoxEl = qs('#aiBox');
  const cfgProviderEl = qs('#cfgProvider');
  const modelListEl = qs('#modelList');
  const cfgBaseEl = qs('#cfgBase');
  const cfgKeyEl = qs('#cfgKey');
  const cfgModelEl = qs('#cfgModel');
  const cfgStyleEl = qs('#cfgStyle');
  const styleHintEl = qs('#styleHint');
  const cfgPromptEl = qs('#cfgPrompt');
  const customWrapEl = qs('#customWrap');
  const cfgUseShotsEl = qs('#cfgUseShots');
  const cfgVModelEl = qs('#cfgVModel');
  const cfgVBaseEl = qs('#cfgVBase');
  const cfgVKeyEl = qs('#cfgVKey');
  const cfgNoUploadEl = qs('#cfgNoUpload');
  const vFieldsWrapEl = qs('#vFieldsWrap');
  const asrBoxEl = qs('#asrBox');
  const cfgAsrPresetEl = qs('#cfgAsrPreset');
  const cfgAsrTypeEl = qs('#cfgAsrType');
  const cfgAsrBaseEl = qs('#cfgAsrBase');
  const cfgAsrKeyEl = qs('#cfgAsrKey');
  const cfgAsrModelEl = qs('#cfgAsrModel');
  const cfgAsrLangEl = qs('#cfgAsrLang');
  const asrModelFldEl = qs('#asrModelFld');
  const asrLangFldEl = qs('#asrLangFld');
  const cfgSaveBtn = qs('#cfgSave');
  const cfgTestBtn = qs('#cfgTest');
  const cfgStatusEl = qs('#cfgStatus');
  const genBtn = qs('#genBtn');
  const noteStatusEl = qs('#noteStatus');
  const notesResultEl = qs('#notesResult');
  const noteHistRowEl = qs('#noteHistRow');
  const noteHistoryEl = qs('#noteHistory');
  const copyMdBtn = qs('#copyMd');
  const dlMdBtn = qs('#dlMd');
  const dlHtmlBtn = qs('#dlHtml');
  const plainHtmlBtn = qs('#plainHtml');
  const editNoteBtn = qs('#editNote');
  const noteMetaEl = qs('#noteMeta');
  const noteEditWrapEl = qs('#noteEditWrap');
  const noteEditorEl = qs('#noteEditor');
  const noteEditSaveBtn = qs('#noteEditSave');
  const noteEditCancelBtn = qs('#noteEditCancel');
  const noteRewriteRowEl = qs('#noteRewriteRow');
  const rewriteShorterBtn = qs('#rewriteShorter');
  const rewriteDetailBtn = qs('#rewriteDetail');
  const rewriteCardsBtn = qs('#rewriteCards');
  const exportBtns = Array.from(shadow.querySelectorAll('[data-export]'));
  const tabBtns = Array.from(shadow.querySelectorAll('.tab'));
  const onboardEl = qs('#onboard');
  const onboardAgreeBtn = qs('#onboardAgree');
  const onboardDeclineBtn = qs('#onboardDecline');
  const onboardPrivacyBtn = qs('#onboardPrivacy');
  const modalMaskEl = qs('#modalMask');
  const modalTitleEl = qs('#modalTitle');
  const modalBodyEl = qs('#modalBody');
  const modalCancelEl = qs('#modalCancel');
  const modalConfirmEl = qs('#modalConfirm');
  const openOptionsBtn = qs('#openOptions');

  let modalResolver = null;

  function openModal(opts) {
    opts = opts || {};
    if (!modalMaskEl) return Promise.resolve(false);
    if (modalResolver) { const old = modalResolver; modalResolver = null; old(false); }
    modalTitleEl.textContent = opts.title || '';
    modalBodyEl.innerHTML = opts.html || '';
    modalCancelEl.textContent = opts.cancelText || '取消';
    modalConfirmEl.textContent = opts.confirmText || '确定';
    modalMaskEl.classList.remove('hidden');
    return new Promise(function (resolve) { modalResolver = resolve; });
  }

  function closeModal(result) {
    if (modalMaskEl) modalMaskEl.classList.add('hidden');
    const r = modalResolver;
    modalResolver = null;
    if (r) r(!!result);
  }

  function isModalOpen() {
    return !!(modalMaskEl && !modalMaskEl.classList.contains('hidden'));
  }

  /* ============================================================
   * 播放器 & 时间同步
   * ============================================================ */
  function getVideo() {
    return (
      document.querySelector('.bpx-player-video-wrap video') ||
      document.querySelector('#bilibili-player video') ||
      document.querySelector('video')
    );
  }

  function seek(t) {
    const v = getVideo();
    if (!v) { flashSubStatus('未找到播放器，请刷新页面重试', true); return; }
    try { v.currentTime = Math.max(0, Number(t) || 0); } catch (e) { /* ignore */ }
    onTimeUpdate();
  }

  function bindVideo(v) {
    if (!v) return;
    if (boundVideo === v) return;
    if (boundVideo) {
      boundVideo.removeEventListener('timeupdate', onTimeUpdate);
      boundVideo.removeEventListener('seeked', onTimeUpdate);
    }
    boundVideo = v;
    v.addEventListener('timeupdate', onTimeUpdate);
    v.addEventListener('seeked', onTimeUpdate);
  }

  function onTimeUpdate() {
    if (!state.cues.length) {
      if (state.activeIndex !== -1) setActive(-1);
      return;
    }
    const v = getVideo();
    if (!v) return;
    const t = v.currentTime;
    let lo = 0, hi = state.cues.length - 1, idx = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (state.cues[mid].from <= t) { idx = mid; lo = mid + 1; } else { hi = mid - 1; }
    }
    if (idx !== state.activeIndex) setActive(idx);
  }

  function keepVisible(el) {
    if (!el || !subListEl) return;
    const top = el.offsetTop;
    const bottom = top + el.offsetHeight;
    const viewTop = subListEl.scrollTop;
    const viewBottom = viewTop + subListEl.clientHeight;
    if (top < viewTop + 4) subListEl.scrollTop = Math.max(0, top - 10);
    else if (bottom > viewBottom - 4) subListEl.scrollTop = bottom - subListEl.clientHeight + 10;
  }

  function setActive(idx) {
    const prev = state.activeIndex;
    state.activeIndex = idx;
    if (prev >= 0 && cueEls[prev]) cueEls[prev].classList.remove('active');
    if (idx >= 0 && cueEls[idx]) {
      cueEls[idx].classList.add('active');
      if (followChk.checked && state.tab === 'subs' && !panelEl.classList.contains('hidden')) {
        keepVisible(cueEls[idx]);
      }
    }
  }

  /* ============================================================
   * 字幕列表渲染
   * ============================================================ */
  function setSubStatus(text, isErr) {
    subStatusEl.textContent = text || '';
    subStatusEl.classList.toggle('err', !!isErr);
  }

  function flashSubStatus(text, isErr) {
    setSubStatus(text, isErr);
    if (flashTimer) clearTimeout(flashTimer);
    flashTimer = setTimeout(function () {
      flashTimer = null;
      if (subStatusEl.textContent === text) subStatusEl.textContent = '';
    }, 2500);
  }

  function updateExportButtons() {
    const enabled = state.cues.length > 0;
    exportBtns.forEach(function (b) { b.disabled = !enabled; });
    copyAllBtn.disabled = !enabled;
  }

  function renderSubPlaceholder(text) {
    cueEls = [];
    state.activeIndex = -1;
    subListEl.innerHTML = '<div class="empty">' +
      '<div class="empty-ico">Aa</div>' +
      '<div class="empty-desc">' + esc(text) + '</div></div>';
  }

  // 无字幕时的占位：附带「语音转写生成字幕」按钮
  function renderNoSubtitlePlaceholder(text) {
    renderSubPlaceholder(text);
    const empty = subListEl.querySelector('.empty');
    if (!empty) return;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn primary asr-cta';
    btn.textContent = state.asrRunning ? '转写中…' : '语音转写生成字幕';
    btn.title = '下载本视频音频，用 Whisper 兼容接口转写为带时间戳的字幕';
    btn.disabled = !!state.asrRunning;
    empty.appendChild(btn);
    const tip = document.createElement('div');
    tip.className = 'asr-tip';
    tip.textContent = '也可以随时点击字幕栏上方的「转写」按钮。';
    empty.appendChild(tip);
  }

  function renderTrackSelect() {
    trackSelEl.innerHTML = '';
    state.tracks.forEach(function (tr, i) {
      const opt = document.createElement('option');
      const lan = String(tr.lan || '');
      const isAI = /^ai-/i.test(lan);
      let label = tr.lan_doc || lan || ('字幕 ' + (i + 1));
      if (isAI && label.indexOf('AI') === -1) label += '（AI）';
      opt.value = String(i);
      opt.textContent = label;
      trackSelEl.appendChild(opt);
    });
    if (state.trackIndex >= 0) trackSelEl.value = String(state.trackIndex);
    trackSelEl.disabled = !state.tracks.length;
  }

  function pickDefaultTrack(tracks) {
    if (!tracks.length) return -1;
    function lanOf(t) { return String(t.lan || '').toLowerCase(); }
    function isAI(t) { return /^ai-/.test(lanOf(t)); }
    function hasUrl(t) { return !!String(t.subtitle_url || '').trim(); }
    // 优先只在“有下载地址”的轨道里挑，避免选中 subtitle_url 为空的轨道
    let pool = [];
    tracks.forEach(function (t, i) { if (hasUrl(t)) pool.push(i); });
    if (!pool.length) {
      pool = tracks.map(function (_t, i) { return i; });
    }
    let i = pool.find(function (idx) { return /zh/.test(lanOf(tracks[idx])) && !isAI(tracks[idx]); });
    if (i === undefined) i = pool.find(function (idx) { return /zh/.test(lanOf(tracks[idx])); });
    if (i === undefined) i = pool.find(function (idx) { return !isAI(tracks[idx]); });
    if (i === undefined) i = pool[0];
    return i;
  }

  function renderSubList() {
    cueEls = [];
    state.activeIndex = -1;
    subListEl.innerHTML = '';
    if (!state.cues.length) {
      renderSubPlaceholder('这里会显示当前视频的全部字幕。\n\n如果一直没有字幕，请看上方的提示。');
      updateExportButtons();
      return;
    }
    const frag = document.createDocumentFragment();
    state.cues.forEach(function (c, i) {
      const row = document.createElement('div');
      row.className = 'cue';
      row.dataset.i = String(i);
      row.title = '点击跳转 · 双击编辑文字';
      if (state.cueEdits && state.cueEdits[String(i)]) row.dataset.edited = '1';
      const ts = document.createElement('span');
      ts.className = 'ts';
      ts.textContent = fmtClock(c.from);
      const tx = document.createElement('span');
      tx.className = 'tx';
      tx.textContent = c.content;
      const edit = document.createElement('button');
      edit.type = 'button';
      edit.className = 'cue-edit';
      edit.title = '编辑这一句文字（也可双击）';
      edit.setAttribute('aria-label', '编辑这一句文字');
      edit.textContent = '✎';
      row.appendChild(ts);
      row.appendChild(tx);
      row.appendChild(edit);
      frag.appendChild(row);
      cueEls[i] = row;
    });
    subListEl.appendChild(frag);
    updateExportButtons();
    subListEl.scrollTop = 0;
    applyFilter();
    decorateCueShots();
    onTimeUpdate();
  }

  function findCueIndexAt(t) {
    const cues = state.cues;
    let lo = 0, hi = cues.length - 1, idx = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (cues[mid].from <= t) { idx = mid; lo = mid + 1; } else { hi = mid - 1; }
    }
    return idx;
  }

  function applyFilter() {
    const q = state.query;
    for (let i = 0; i < cueEls.length; i++) {
      const c = state.cues[i];
      const el = cueEls[i];
      if (!el || !c) continue;
      const hit = !q || c.content.toLowerCase().indexOf(q) !== -1 || fmtClock(c.from).indexOf(q) !== -1;
      el.classList.toggle('hidden', !hit);
    }
  }

  /* ============================================================
   * 字幕文字行内编辑（纠错/术语）：按视频 + 字幕轨保存覆盖文本
   * ============================================================ */
  function cueEditsStorageKey(track, idx) {
    const tk = (track && track.asr) ? 'asr' : ('t' + (idx >= 0 ? idx : 0));
    return 'cue_edits_' + (state.bvid || 'na') + '_' + (state.cid || 0) + '_' + tk;
  }

  async function loadCueEditsFor(track, idx) {
    try {
      const key = cueEditsStorageKey(track, idx);
      const st = await storageGet([key]);
      const edits = st[key];
      return (edits && typeof edits === 'object' && !Array.isArray(edits)) ? edits : {};
    } catch (e) { return {}; }
  }

  function applyCueEdits(cues, edits) {
    if (!edits) return cues;
    return cues.map(function (c, i) {
      const t = edits[String(i)];
      if (typeof t === 'string' && t.trim()) {
        return { from: c.from, to: c.to, content: t.trim() };
      }
      return c;
    });
  }

  async function persistCueEdits() {
    if (!state.bvid || !state.cid) return;
    const track = state.tracks[state.trackIndex];
    const obj = {};
    obj[cueEditsStorageKey(track, state.trackIndex)] = state.cueEdits || {};
    const ok = await storageSet(obj);
    if (!ok) showToast('字幕修改保存失败：扩展存储不可用', true);
  }

  function startEditCue(i) {
    const row = cueEls[i];
    const c = state.cues[i];
    if (!row || !c || row.querySelector('.cue-edit-input')) return;
    const tx = row.querySelector('.tx');
    if (!tx) return;
    const ta = document.createElement('textarea');
    ta.className = 'cue-edit-input';
    ta.value = c.content;
    ta.rows = 2;
    ta.spellcheck = false;
    ta.title = 'Enter 保存 · Esc 取消 · Shift+Enter 换行';
    tx.style.display = 'none';
    tx.parentNode.insertBefore(ta, tx.nextSibling);
    const editBtn = row.querySelector('.cue-edit');
    if (editBtn) editBtn.style.visibility = 'hidden';
    let finished = false;
    function finish(save) {
      if (finished) return;
      finished = true;
      const val = ta.value.replace(/\s+/g, ' ').trim();
      if (save && val && val !== c.content) {
        c.content = val;
        tx.textContent = val;
        row.dataset.edited = '1';
        const edits = Object.assign({}, state.cueEdits || {});
        edits[String(i)] = val;
        state.cueEdits = edits;
        persistCueEdits();
        applyFilter();
        showToast('已保存修改；导出和后续生成笔记会使用新文字');
      }
      if (ta.parentNode) ta.parentNode.removeChild(ta);
      tx.style.display = '';
      if (editBtn) editBtn.style.visibility = '';
    }
    ta.addEventListener('keydown', function (ev) {
      // 中文输入法选词时按 Enter 只确认候选词，不触发保存/取消
      if (ev.isComposing || ev.keyCode === 229) return;
      if (ev.key === 'Enter' && !ev.shiftKey) { ev.preventDefault(); finish(true); }
      else if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); finish(false); }
    });
    ta.addEventListener('blur', function () { finish(true); });
    ta.addEventListener('click', function (ev) { ev.stopPropagation(); });
    ta.focus();
    try { ta.setSelectionRange(ta.value.length, ta.value.length); } catch (e) { /* ignore */ }
  }

  /* ============================================================
   * 解析当前视频 & 加载字幕
   * ============================================================ */
  function getHrefKey() {
    const u = new URL(location.href);
    if (/^\/video\/BV/.test(u.pathname)) {
      return u.pathname + '|p=' + (u.searchParams.get('p') || '1');
    }
    if (/^\/bangumi\/play\/ep/.test(u.pathname)) {
      return u.pathname;
    }
    if (/^\/(list|medialist)\//.test(u.pathname)) {
      const bvid = u.searchParams.get('bvid') || '';
      if (!bvid) return '';
      return u.pathname + '|' + bvid + '|p=' + (u.searchParams.get('p') || '1');
    }
    return '';
  }

  async function resolveVideo() {
    const u = new URL(location.href);
    let bvid = (u.pathname.match(/\/video\/(BV[0-9A-Za-z]+)/) || [])[1] || u.searchParams.get('bvid') || '';
    if (!/^BV[0-9A-Za-z]+$/.test(bvid)) bvid = '';
    const page = parseInt(u.searchParams.get('p') || '1', 10) || 1;

    // 番剧：尝试从页面初始状态取信息
    if (!bvid && /^\/bangumi\//.test(u.pathname)) {
      const st = window.__INITIAL_STATE__;
      const ep = st && st.epInfo;
      if (ep && ep.bvid) {
        bvid = ep.bvid;
        const infoRes = await requestJson('https://api.bilibili.com/x/web-interface/view?bvid=' + encodeURIComponent(bvid), { credentials: true });
        if (infoRes.code === 0 && infoRes.data) {
          const d = infoRes.data;
          return {
            bvid: bvid,
            aid: d.aid,
            cid: (ep.cid || d.cid),
            page: 1,
            title: ep.title ? (d.title + ' · ' + ep.title) : d.title,
            part: '',
            duration: ep.duration || d.duration || 0,
          };
        }
      }
      throw new Error('暂不支持这个番剧页面（未识别到 BV 号）');
    }
    if (!bvid) throw new Error('未识别到 BV 号，请打开普通视频播放页（/video/BV...）');

    const infoRes = await requestJson('https://api.bilibili.com/x/web-interface/view?bvid=' + encodeURIComponent(bvid), { credentials: true });
    if (!infoRes || infoRes.code !== 0 || !infoRes.data) {
      throw new Error('获取视频信息失败：' + ((infoRes && infoRes.message) || '接口异常'));
    }
    const d = infoRes.data;
    const pages = Array.isArray(d.pages) ? d.pages : [];
    const pg = pages[page - 1] || pages[0] || { cid: d.cid, part: '', duration: d.duration };
    return {
      bvid: bvid,
      aid: d.aid,
      cid: pg.cid || d.cid,
      page: page,
      title: d.title || '',
      part: pg.part || '',
      duration: pg.duration || d.duration || 0,
    };
  }

  function updateHeader() {
    vtitleEl.textContent = state.title || '未命名视频';
    vtitleEl.title = state.title || '';
    const bits = [];
    if (state.bvid) bits.push(state.bvid);
    if (state.page > 1 && state.part) bits.push('P' + state.page + ' ' + state.part);
    if (state.duration) {
      const s = Number(state.duration) || 0;
      bits.push(fmtClock(s));
    }
    vmetaEl.textContent = bits.join(' · ');
  }

  function resetForNewVideo() {
    state.bvid = ''; state.cid = 0; state.aid = 0; state.page = 1;
    state.title = ''; state.part = ''; state.duration = 0;
    state.isLogin = null; state.needLogin = false;
    if (state.asrRunning && state.asrJobId) {
      try {
        chrome.runtime.sendMessage({ type: 'asrCancel', jobId: state.asrJobId }, function () { void chrome.runtime.lastError; });
      } catch (e) { /* ignore */ }
    }
    state.tracks = []; state.trackIndex = -1; state.cues = [];
    state.activeIndex = -1; state.query = ''; state.notesLoading = false;
    state.notes = ''; state.notesKey = '';
    state.notesHist = []; state.notesHistIndex = -1; state.cueEdits = {};
    state.noteEditing = false;
    if (noteEditWrapEl) noteEditWrapEl.classList.add('hidden');
    if (notesResultEl) notesResultEl.classList.remove('hidden');
    state.shots = []; state.shotDescMap = {};
    state.asrCues = null; state.asrRunning = false; state.asrJobId = ''; state.asrProgress = ''; state.asrError = '';
    notesGenToken++;
    subSearchEl.value = '';
    trackSelEl.innerHTML = '';
    trackSelEl.disabled = true;
    vtitleEl.textContent = '加载中…';
    vmetaEl.textContent = '';
    setSubStatus('');
    renderSubPlaceholder('正在加载视频信息…');
    updateExportButtons();
    setNoteStatus('');
    renderNotesPlaceholder();
    setNotesButtons();
    refreshShotsViews();
    updateAsrUi();
    updateGenUI(false);
  }

  async function loadVideo() {
    const key = getHrefKey();
    if (!key) return;
    if (key === state.hrefKey) return;
    state.hrefKey = key;
    resetForNewVideo();
    try {
      const v = await resolveVideo();
      if (state.hrefKey !== key) return;
      state.bvid = v.bvid; state.cid = v.cid; state.aid = v.aid;
      state.page = v.page; state.title = v.title; state.part = v.part; state.duration = v.duration;
      updateHeader();

      // 读取当前视频已保存的截图、缓存的语音转写字幕与笔记历史
      const sk = shotsKey();
      const ak = asrKey();
      const nh = notesHistKey();
      const store = await storageGet([sk, ak, nh]);
      if (state.hrefKey !== key) return;
      state.shots = sanitizeShots(store[sk]);
      state.shotDescMap = {};
      refreshShotsViews();
      state.asrCues = sanitizeAsrCues(store[ak]);
      updateAsrUi();

      state.notesHist = sanitizeNotesHist(store[nh]);
      state.notesHistIndex = state.notesHist.length - 1;
      if (state.notesHist.length) {
        const lastNote = state.notesHist[state.notesHist.length - 1];
        state.notes = lastNote.md;
        state.shotDescMap = lastNote.shotDescMap || {};
        renderNotesContent();
        setNoteStatus('已恢复上次生成的笔记');
      } else {
        renderNotesPlaceholder();
      }

      renderSubPlaceholder('正在获取字幕轨…');
      const res = await fetchSubtitleTracks(v.bvid, v.cid);
      if (state.hrefKey !== key) return;
      state.isLogin = res.isLogin;
      state.needLogin = !!res.needLogin;
      const native = res.tracks || [];
      const hasCachedAsr = !!(state.asrCues && state.asrCues.length);
      if (hasCachedAsr) {
        state.tracks = native.concat([{ lan: 'asr', lan_doc: '语音转写（自动生成）', subtitle_url: '', asr: true }]);
      } else {
        state.tracks = native.slice();
      }
      const asrIdx = hasCachedAsr ? state.tracks.length - 1 : -1;
      const nativeHasUrl = native.some(function (t) { return !!String(t.subtitle_url || '').trim(); });

      if (!state.tracks.length) {
        renderTrackSelect();
        updateExportButtons();
        let tip = '这个视频没有可用的字幕轨（没有 CC 字幕，也没有 AI 字幕）。\n\n点下方「语音转写生成字幕」即可兜底：扩展会下载本视频音频，调用你配置的语音转写接口（Whisper 兼容接口，或 DeepSeek 语音识别），自动生成带时间戳的字幕（之后可导出、做笔记）。\n\n首次使用请先到「AI 笔记 → 语音转写设置」选好接口类型，填好地址、Key 和模型。';
        if (state.isLogin === false || state.needLogin) {
          tip += '\n\n提示：当前未登录或接口要求登录，平台字幕获取不到；语音转写直接从音频转写，不依赖登录。';
        }
        renderNoSubtitlePlaceholder(tip);
        return;
      }

      if (hasCachedAsr && !nativeHasUrl) {
        // 平台没有可用字幕地址（或本来就没字幕），直接展示缓存/刚生成的语音转写
        state.trackIndex = asrIdx;
        renderTrackSelect();
        await loadTrack(asrIdx);
        return;
      }

      state.trackIndex = pickDefaultTrack(nativeHasUrl ? state.tracks.slice(0, native.length) : state.tracks);
      renderTrackSelect();
      await loadTrack(state.trackIndex);
    } catch (err) {
      if (state.hrefKey !== key) return;
      renderSubPlaceholder('加载失败：' + (err && err.message ? err.message : String(err)));
    }
  }

  async function loadTrack(idx) {
    const key = state.hrefKey;
    const track = state.tracks[idx];
    if (!track) return;
    if (!state.asrRunning) state.asrError = '';
    state.trackIndex = idx;
    trackSelEl.value = String(idx);
    state.cues = [];
    state.activeIndex = -1;
    updateExportButtons();
    if (track.asr) {
      // 语音转写生成的合成字幕轨（不发网络请求）
      state.query = '';
      subSearchEl.value = '';
      applyFilter();
      const cues = state.asrCues || [];
      if (!cues.length) {
        renderNoSubtitlePlaceholder('语音转写字幕为空，可以点下方按钮重新转写。');
        return;
      }
      const edits = await loadCueEditsFor(track, idx);
      if (state.hrefKey !== key || state.trackIndex !== idx) return;
      state.cueEdits = edits;
      state.cues = applyCueEdits(cues.slice(), edits);
      state.activeIndex = -1;
      setSubStatus('');
      renderSubList();
      return;
    }
    renderSubPlaceholder('正在下载字幕…');
    setSubStatus('');
    try {
      const fetched = await fetchSubtitleBody(track.subtitle_url);
      if (state.hrefKey !== key || state.trackIndex !== idx) return;
      if (!fetched.length) {
        state.cueEdits = {};
        state.cues = [];
        renderSubPlaceholder('这条字幕轨是空的（可能是 AI 字幕尚未生成完成）。\n\n可以稍后刷新重试、切换上方其它字幕轨，或点「转写」用语音识别生成字幕。');
        return;
      }
      const edits = await loadCueEditsFor(track, idx);
      if (state.hrefKey !== key || state.trackIndex !== idx) return;
      state.cueEdits = edits;
      state.cues = applyCueEdits(fetched, edits);
      renderSubList();
    } catch (err) {
      if (state.hrefKey !== key || state.trackIndex !== idx) return;
      renderSubPlaceholder('字幕加载失败：' + (err && err.message ? err.message : String(err)) + '\n\n可尝试刷新页面、登录 B 站账号，或点「转写」用语音识别生成字幕。');
    }
  }

  /* ============================================================
   * 无字幕兜底：语音转写（下载音频 → offscreen 分段调用 Whisper 兼容接口）
   * ============================================================ */
  function asrKey() {
    return 'asr_cues_' + (state.bvid || 'na') + '_' + (state.cid || 0);
  }

  function sanitizeAsrCues(list) {
    if (!Array.isArray(list)) return [];
    return list.map(function (c) {
      return { from: Number(c && c.from), to: Number(c && c.to), content: String((c && c.content) || '').trim() };
    }).filter(function (c) {
      return c.content && isFinite(c.from) && isFinite(c.to) && c.to > c.from;
    }).sort(function (a, b) { return a.from - b.from; });
  }

  function rewriteButtons() {
    return [rewriteShorterBtn, rewriteDetailBtn, rewriteCardsBtn].filter(Boolean);
  }

  function updateAsrUi() {
    if (asrBtn) {
      asrBtn.disabled = false;
      asrBtn.textContent = state.asrRunning ? '取消转写' : '转写';
      asrBtn.title = state.asrRunning
        ? '取消当前转写（已完成的分段会保留，下次可继续）'
        : '没有字幕时：下载本视频音频，用语音转写接口生成带时间戳的字幕';
    }
    Array.prototype.slice.call(subListEl.querySelectorAll('.asr-cta')).forEach(function (b) {
      b.disabled = !!state.asrRunning;
      b.textContent = state.asrRunning ? '转写中…' : '语音转写生成字幕';
    });
  }

  function cancelAsr() {
    if (!state.asrRunning) return;
    const jobId = state.asrJobId;
    state.asrRunning = false;
    state.asrJobId = '';
    state.asrProgress = '';
    updateAsrUi();
    setSubStatus('已取消转写；已完成的分段已保留，下次点「转写」可继续', false);
    try {
      chrome.runtime.sendMessage({ type: 'asrCancel', jobId: jobId }, function () { void (chrome.runtime && chrome.runtime.lastError); });
    } catch (e) { /* ignore */ }
  }

  function focusAsrCta() {
    const el = subListEl.querySelector('.asr-cta') || asrBtn;
    if (!el) return;
    try { el.classList.add('asr-attention'); } catch (e) { /* ignore */ }
    try {
      if (!el.disabled && typeof el.focus === 'function') el.focus({ preventScroll: true });
    } catch (e) {
      try { el.focus(); } catch (e2) { /* ignore */ }
    }
    try { if (typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'nearest' }); } catch (e) { /* ignore */ }
    if (asrAttentionTimer) clearTimeout(asrAttentionTimer);
    asrAttentionTimer = setTimeout(function () {
      asrAttentionTimer = null;
      try { el.classList.remove('asr-attention'); } catch (e) { /* ignore */ }
    }, 2600);
  }

  // 无字幕时点「生成笔记」：切到字幕列表并引导用户去语音转写
  function guideToAsrFromNotes() {
    switchTab('subs');
    if (state.asrRunning) {
      const progress = state.asrProgress || '进行中';
      setNoteStatus('语音转写正在进行中（' + progress + '），完成后即可生成笔记。', false);
      if (!subStatusEl.textContent) setSubStatus(progress);
      focusAsrCta();
      return;
    }
    if (state.asrError) {
      setNoteStatus(state.asrError + '；请先解决后再生成笔记。', true);
      setSubStatus(state.asrError, true);
      focusAsrCta();
      return;
    }
    const cta = subListEl.querySelector('.asr-cta');
    if (cta) {
      setNoteStatus('当前没有可用字幕：请到「字幕列表」点击「语音转写生成字幕」，转写完成后即可生成笔记。', true);
      setSubStatus('这个视频没有可用字幕，请点击下方「语音转写生成字幕」。', false);
      focusAsrCta();
      return;
    }
    setNoteStatus('当前没有可用字幕：请重新选择字幕轨，或点击字幕栏上方的「转写」用语音识别生成字幕。', true);
    setSubStatus('当前没有可用字幕：请重新选择字幕轨，或点「转写」用语音识别生成字幕。', true);
    focusAsrCta();
  }

  // 首次上传音频前做一次数据说明与同意（全扩展只提示一次；旧版按域名记录的数组视为已同意）
  async function ensureAsrUploadConsent(cfg) {
    let accepted = null;
    try {
      const store = await storageGet([ASR_CONSENT_KEY]);
      accepted = store[ASR_CONSENT_KEY];
    } catch (e) { accepted = null; }
    if (accepted === '1' || accepted === true || (Array.isArray(accepted) && accepted.length)) return true;

    const host = hostOfUrl(cfg.asrBaseUrl);
    const ok = await openModal({
      title: '语音转写数据说明',
      html: '<p>开始转写会把当前视频的音频<strong>分段上传</strong>到你在「语音转写设置」里填写的接口：</p>' +
        '<p><code>' + esc(cfg.asrBaseUrl) + '</code></p>' +
        '<ul class="modal-list">' +
        '<li>音频会离开本机，由该服务商（<b>' + esc(host) + '</b>）按其服务条款处理，可能消耗你的额度或产生费用。</li>' +
        '<li>转写后的带时间戳字幕只保存在本机这个扩展的存储里，不会发给扩展作者。</li>' +
        '<li>此确认只出现一次；如不希望上传音频，可以取消，原生字幕、手截帧和图文稿导出仍可正常使用。</li>' +
        '</ul>',
      confirmText: '同意并开始转写',
      cancelText: '取消',
    });
    if (!ok) return false;
    const obj = {};
    obj[ASR_CONSENT_KEY] = '1';
    await storageSet(obj);
    return true;
  }

  async function startAsr() {
    if (state.asrRunning) return;
    state.asrError = '';
    if (!state.bvid || !state.cid) { setSubStatus('还未识别到视频，请稍等或刷新页面', true); return; }
    const cfg = readCfgFromForm();
    const bad = validateAsrCfg(cfg);
    if (bad) {
      setSubStatus(bad, true);
      switchTab('notes');
      if (asrBoxEl) asrBoxEl.open = true;
      if (aiBoxEl) aiBoxEl.open = false;
      try {
        let focusEl = cfgAsrBaseEl;
        if (cfgAsrTypeEl && cfgAsrTypeEl.value === 'deepseek') {
          if (cfg.asrBaseUrl) focusEl = cfgAsrKeyEl;
        } else if (cfg.asrBaseUrl) {
          focusEl = cfg.asrModel ? cfgAsrKeyEl : cfgAsrModelEl;
        }
        focusEl.focus();
      } catch (e) { /* ignore */ }
      return;
    }
    saveCfg(cfg);
    state.cfg = cfg;

    // 首次向某个转写接口上传音频：先说明并征得同意；再确认该接口域名已授权
    const consented = await ensureAsrUploadConsent(cfg);
    if (!consented) {
      setSubStatus('已取消语音转写（未上传任何音频）');
      return;
    }
    const asrOrigins = collectCfgOrigins(cfg, 'asr');
    const asrPerm = await ensureHostAccess(asrOrigins);
    if (!asrPerm.granted) {
      const permMsg = '尚未授权访问转写接口域名：' + hostOfUrl(cfg.asrBaseUrl) + '，请按提示授权后重试';
      state.asrError = permMsg;
      setSubStatus(permMsg, true);
      promptHostPermission(asrOrigins);
      return;
    }

    const jobId = 'j' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    state.asrRunning = true;
    state.asrJobId = jobId;
    state.asrProgress = '正在获取音频流…';
    updateAsrUi();
    setSubStatus(state.asrProgress);
    // 断点续传标识：同一视频 + 转写通道/接口/模型/语言共用分段缓存
    const resumeKey = md5([
      state.bvid || '', state.cid || 0,
      cfg.asrType || 'whisper', String(cfg.asrBaseUrl || '').trim(),
      cfg.asrModel || '', cfg.asrType === 'deepseek' ? '' : (cfg.asrLang || ''),
    ].join('|')).slice(0, 12);

    try {
      // 1) 获取 DASH 音频地址（content 上下文 fetch 才带 B 站登录 Cookie）
      const puUrl = 'https://api.bilibili.com/x/player/playurl?bvid=' + encodeURIComponent(state.bvid) +
        '&cid=' + encodeURIComponent(String(state.cid)) + '&fnval=16';
      const pu = await requestJson(puUrl, { credentials: true });
      if (state.asrJobId !== jobId) return;
      if (!pu || pu.code !== 0 || !pu.data) throw new Error('获取音频流失败：' + ((pu && pu.message) || '接口异常'));
      const dash = pu.data.dash || {};
      const audios = Array.isArray(dash.audio) ? dash.audio.slice() : [];
      if (!audios.length) throw new Error('这个视频没有可用的 DASH 音频流，无法转写');
      audios.sort(function (a, b) { return (Number(a.bandwidth) || 0) - (Number(b.bandwidth) || 0); });
      const pick = audios[0]; // 最低码率足够语音识别，文件最小
      const urls = [pick.baseUrl || pick.base_url].concat(pick.backupUrl || pick.backup_url || []).filter(Boolean);
      if (!urls.length) throw new Error('音频流地址为空');

      // 2) 交给 background + offscreen 执行，进度与结果通过 asrEvent 回传
      await new Promise(function (resolve, reject) {
        try {
          chrome.runtime.sendMessage({
            type: 'asrStart',
            jobId: jobId,
            resumeKey: resumeKey,
            urls: urls,
            duration: Number(state.duration) || 0,
            cfg: {
              provider: cfg.asrType || 'whisper',
              baseUrl: cfg.asrBaseUrl,
              apiKey: cfg.asrApiKey,
              model: cfg.asrModel,
              language: cfg.asrLang,
            },
          }, function (r) {
            const err = chrome.runtime && chrome.runtime.lastError;
            if (err) { reject(new Error(err.message || '扩展后台通信失败')); return; }
            if (!r || !r.ok) { reject(new Error((r && r.error) || '无法启动转写任务')); return; }
            resolve();
          });
        } catch (e) { reject(e); }
      });
    } catch (err) {
      if (state.asrJobId !== jobId) return;
      state.asrRunning = false;
      state.asrJobId = '';
      state.asrProgress = '';
      const errText = '语音转写失败：' + (err && err.message ? err.message : String(err));
      state.asrError = errText;
      updateAsrUi();
      setSubStatus(errText, true);
    }
  }

  async function finishAsr(rawCues) {
    const cues = sanitizeAsrCues(rawCues);
    state.asrRunning = false;
    state.asrJobId = '';
    state.asrProgress = '';
    state.asrError = '';
    updateAsrUi();
    if (!cues.length) {
      state.asrError = '语音转写没有识别到有效内容（可能是纯音乐或无人声）';
      setSubStatus(state.asrError, true);
      return;
    }
    state.asrCues = cues;
    // 新转写可能改变句子数量/顺序：清空该视频 ASR 轨的旧编辑覆盖
    state.cueEdits = {};
    storageRemove(cueEditsStorageKey({ asr: true }, 0));
    const obj = {};
    obj[asrKey()] = cues;
    storageSet(obj).then(function (ok) {
      if (!ok) showToast('语音转写字幕缓存失败（扩展存储不可用）', true);
    });

    let idx = -1;
    for (let i = 0; i < state.tracks.length; i++) {
      if (state.tracks[i] && state.tracks[i].asr) { idx = i; break; }
    }
    if (idx < 0) {
      state.tracks.push({ lan: 'asr', lan_doc: '语音转写（自动生成）', subtitle_url: '', asr: true });
      idx = state.tracks.length - 1;
    }
    state.trackIndex = idx;
    state.cues = cues.slice();
    state.activeIndex = -1;
    state.query = '';
    subSearchEl.value = '';
    renderTrackSelect();
    renderSubList();
    setSubStatus('已生成语音转写字幕（' + cues.length + ' 句），已自动缓存；可导出或直接生成笔记', false);
    showToast('语音转写完成：共 ' + cues.length + ' 句');
  }

  function handleAsrEvent(msg) {
    if (!msg || msg.type !== 'asrEvent') return;
    if (!state.asrJobId || msg.jobId !== state.asrJobId) return;
    if (msg.kind === 'progress') {
      state.asrProgress = msg.text || '转写中…';
      setSubStatus(state.asrProgress);
      updateAsrUi();
    } else if (msg.kind === 'done') {
      finishAsr(msg.cues || []);
    } else if (msg.kind === 'error') {
      state.asrRunning = false;
      state.asrJobId = '';
      state.asrProgress = '';
      const errText = '语音转写失败：' + (msg.error || '未知错误');
      state.asrError = errText;
      updateAsrUi();
      setSubStatus(errText, true);
      showToast('语音转写失败，详情见字幕栏提示', true);
    }
  }

  /* ============================================================
   * 用户截图：截当前帧、备注、本地持久化
   * ============================================================ */
  function shotsKey() {
    return 'shots_' + (state.bvid || 'na') + '_' + (state.cid || 0);
  }

  function sanitizeShots(arr) {
    if (!Array.isArray(arr)) return [];
    return arr.filter(function (s) {
      return s && typeof s === 'object' && typeof s.id === 'string' && typeof s.dataUrl === 'string' &&
        s.dataUrl.indexOf('data:image/') === 0 && isFinite(Number(s.t));
    }).map(function (s) {
      const t = Number(s.t) || 0;
      return {
        id: s.id,
        t: t,
        label: s.label || fmtClock(t),
        dataUrl: s.dataUrl,
        caption: typeof s.caption === 'string' ? s.caption : '',
        include: s.include !== false,
        createdAt: s.createdAt || '',
      };
    }).sort(function (a, b) { return a.t - b.t; });
  }

  function findShot(id) {
    for (let i = 0; i < state.shots.length; i++) {
      if (state.shots[i].id === id) return state.shots[i];
    }
    return null;
  }

  async function persistShots() {
    if (!state.bvid || !state.cid) return;
    const key = shotsKey();
    const obj = {};
    obj[key] = state.shots.map(function (s) {
      return {
        id: s.id, t: s.t, label: s.label, dataUrl: s.dataUrl,
        caption: s.caption || '', include: s.include !== false, createdAt: s.createdAt || '',
      };
    });
    const ok = await storageSet(obj);
    if (!ok) showToast('截图保存失败：浏览器扩展存储不可用或空间不足', true);
  }

  function showToast(text, isErr) {
    if (!toastEl) return;
    toastEl.textContent = text || '';
    toastEl.classList.toggle('err', !!isErr);
    toastEl.classList.toggle('hidden', !text);
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      toastTimer = null;
      toastEl.classList.add('hidden');
    }, 2400);
  }

  function getVideoFrameCanvas(maxWidth) {
    const v = getVideo();
    if (!v || !v.videoWidth || !v.videoHeight) throw new Error('没有找到可用的视频画面');
    const vw = v.videoWidth, vh = v.videoHeight;
    const scale = Math.min(1, (maxWidth || 960) / vw);
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(vw * scale));
    c.height = Math.max(1, Math.round(vh * scale));
    const ctx = c.getContext('2d');
    if (!ctx) throw new Error('浏览器不支持 2D 画布');
    ctx.drawImage(v, 0, 0, c.width, c.height);
    return c;
  }

  async function captureShot() {
    if (!state.bvid) {
      showToast('还没有识别到视频，稍等一下再试', true);
      return;
    }
    const v = getVideo();
    if (!v) {
      showToast('未找到播放器，请刷新页面重试', true);
      return;
    }
    const t = Math.max(0, Number(v.currentTime) || 0);
    let dataUrl = '';
    try {
      const c = getVideoFrameCanvas(960);
      dataUrl = c.toDataURL('image/jpeg', 0.8);
      if (!/^data:image\//.test(dataUrl) || dataUrl.length < 200) throw new Error('画面为空');
    } catch (err) {
      showToast('截帧失败：当前画面不可读取（可能是 DRM / 付费内容）', true);
      return;
    }
    if (state.shots.length >= 30) {
      showToast('截图已达 30 张上限，请先删除一些再截', true);
      return;
    }
    const shot = {
      id: 's' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      t: Math.round(t * 10) / 10,
      label: fmtClock(t),
      dataUrl: dataUrl,
      caption: '',
      include: true,
      createdAt: new Date().toISOString(),
    };
    state.shots.push(shot);
    state.shots.sort(function (a, b) { return a.t - b.t; });
    refreshShotsViews();
    if (state.notes) renderNotesContent();
    await persistShots();
    showToast('已截屏 ' + shot.label + '，可在「截图」里写备注');
  }

  function getShotCueMap() {
    const map = {};
    if (!state.cues.length) return map;
    state.shots.forEach(function (s) {
      const i = findCueIndexAt(s.t);
      if (i >= 0) {
        if (!map[i]) map[i] = [];
        map[i].push(s);
      }
    });
    return map;
  }

  function decorateCueShots() {
    if (!cueEls.length) return;
    const map = getShotCueMap();
    for (let i = 0; i < cueEls.length; i++) {
      const el = cueEls[i];
      if (!el) continue;
      const old = el.querySelector('.cue-shots');
      if (old) old.remove();
      const arr = map[i];
      if (!arr || !arr.length) continue;
      const box = document.createElement('span');
      box.className = 'cue-shots';
      arr.slice(0, 3).forEach(function (s) {
        const img = document.createElement('img');
        img.className = 'cue-shot-thumb';
        img.src = s.dataUrl;
        img.alt = '';
        img.dataset.shotId = s.id;
        img.title = '截图 ' + s.label + (s.caption ? ' · ' + s.caption : '');
        box.appendChild(img);
      });
      if (arr.length > 3) {
        const more = document.createElement('span');
        more.className = 'cue-shot-more';
        more.textContent = '+' + (arr.length - 3);
        box.appendChild(more);
      }
      el.appendChild(box);
    }
  }

  function renderShots() {
    shotListEl.innerHTML = '';
    if (!state.shots.length) {
      const ph = document.createElement('div');
      ph.className = 'empty';
      ph.innerHTML = '<div class="empty-ico">图</div>' +
        '<div class="empty-title">还没有截图</div>' +
        '<div class="empty-desc">播放到想记住的画面时，点「截当前帧」或按 Alt+S（全屏也可以）。截图会挂到当前时间点，之后可以写备注、生成带截图的笔记。</div>';
      shotListEl.appendChild(ph);
      return;
    }
    const frag = document.createDocumentFragment();
    state.shots.forEach(function (s) {
      const card = document.createElement('div');
      card.className = 'shot-card';
      card.dataset.id = s.id;

      const thumb = document.createElement('img');
      thumb.className = 'shot-thumb';
      thumb.src = s.dataUrl;
      thumb.alt = '截图 ' + s.label;
      thumb.title = '点击跳到 ' + s.label;

      const body = document.createElement('div');
      body.className = 'shot-body';

      const head = document.createElement('div');
      head.className = 'shot-head';

      const time = document.createElement('span');
      time.className = 'tm shot-time';
      time.dataset.t = String(s.t);
      time.title = '点击跳到 ' + s.label;
      time.textContent = '[' + s.label + ']';

      const incLabel = document.createElement('label');
      incLabel.className = 'shot-inc';
      const inc = document.createElement('input');
      inc.type = 'checkbox';
      inc.className = 'shot-inc-chk';
      inc.checked = s.include !== false;
      incLabel.appendChild(inc);
      incLabel.appendChild(document.createTextNode('写入笔记'));

      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'shot-del';
      del.textContent = '删除';

      head.appendChild(time);
      head.appendChild(incLabel);
      head.appendChild(del);

      const cap = document.createElement('textarea');
      cap.className = 'shot-caption';
      cap.placeholder = '加一句备注：这一帧在演示什么…';
      cap.value = s.caption || '';

      body.appendChild(head);
      body.appendChild(cap);
      card.appendChild(thumb);
      card.appendChild(body);
      frag.appendChild(card);
    });
    shotListEl.appendChild(frag);
  }

  function refreshShotsViews() {
    const n = state.shots.length;
    tabShotsBtn.textContent = n ? '截图 (' + n + ')' : '截图';
    renderShots();
    decorateCueShots();
    updatePlainBtn();
  }

  async function deleteShot(id) {
    const i = state.shots.findIndex(function (s) { return s.id === id; });
    if (i < 0) return;
    state.shots.splice(i, 1);
    delete state.shotDescMap[id];
    refreshShotsViews();
    if (state.notes) renderNotesContent();
    await persistShots();
  }

  async function clearShots() {
    if (!state.shots.length) return;
    if (!window.confirm('清空当前视频的全部截图？此操作不可撤销。')) return;
    state.shots = [];
    state.shotDescMap = {};
    refreshShotsViews();
    if (state.notes) renderNotesContent();
    await persistShots();
    showToast('已清空截图');
  }

  /* ============================================================
   * 导出
   * ============================================================ */
  function downloadText(filename, text, mime) {
    const blob = new Blob([text], { type: (mime || 'text/plain') + ';charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    setTimeout(function () {
      try { a.remove(); } catch (e) { /* ignore */ }
      URL.revokeObjectURL(url);
    }, 1500);
  }

  function baseFilename() {
    const part = state.page > 1 && state.part ? '_' + state.part : '';
    const p = state.page > 1 ? '_P' + state.page : '';
    return safeName(state.title) + (part ? part.replace(/[\\/:*?"<>|\s]+/g, '_') : '') + p;
  }

  function buildExportText(fmt) {
    const cues = state.cues;
    const title = state.title || 'bilibili';
    const link = location.href.split('#')[0];
    if (fmt === 'srt') {
      return cues.map(function (c, i) {
        return (i + 1) + '\n' + srtTime(c.from) + ' --> ' + srtTime(c.to) + '\n' + c.content + '\n';
      }).join('\n');
    }
    if (fmt === 'vtt') {
      return 'WEBVTT\n\n' + cues.map(function (c) {
        return vttTime(c.from) + ' --> ' + vttTime(c.to) + '\n' + c.content + '\n';
      }).join('\n');
    }
    if (fmt === 'txt') {
      return cues.map(function (c) { return c.content; }).join('\n');
    }
    if (fmt === 'md') {
      return '# ' + title + '\n\n> 来源：' + link + '\n\n' +
        cues.map(function (c) { return '- [' + fmtClock(c.from) + '] ' + c.content; }).join('\n') + '\n';
    }
    if (fmt === 'json') {
      return JSON.stringify({
        title: title,
        bvid: state.bvid,
        cid: state.cid,
        page: state.page,
        source: link,
        exportedAt: new Date().toISOString(),
        cues: cues,
      }, null, 2);
    }
    return '';
  }

  function exportSubs(fmt) {
    if (!state.cues.length) return;
    const map = { srt: 'srt', vtt: 'vtt', txt: 'txt', md: 'md', json: 'json' };
    const mime = fmt === 'json' ? 'application/json' : (fmt === 'md' ? 'text/markdown' : 'text/plain');
    const name = baseFilename() + '_字幕.' + (map[fmt] || 'txt');
    downloadText(name, buildExportText(fmt), mime);
    flashSubStatus('已导出 ' + name);
  }

  async function copyPlain(text, okMsg) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        flashSubStatus(okMsg || '已复制到剪贴板');
        return;
      }
    } catch (e) { /* fallthrough */ }
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.left = '-9999px';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      flashSubStatus(ok ? (okMsg || '已复制到剪贴板') : '复制失败，请手动复制', !ok);
    } catch (e) {
      flashSubStatus('复制失败，请手动复制', true);
    }
  }

  /* ============================================================
   * Markdown 渲染 + 时间戳可点击
   * ============================================================ */
  function shotInfoHtml(info, isBlock) {
    if (!info) return '';
    const tag = isBlock ? 'figure' : 'span';
    const cls = isBlock ? 'shot' : 'shot-fig';
    return '<' + tag + ' class="' + cls + '" data-shot="' + esc(info.id) + '" data-t="' + esc(String(info.t)) + '">' +
      '<img class="shot-img" src="' + esc(info.dataUrl) + '" alt="截图 ' + esc(info.label) + '">' +
      '<span class="shot-cap">[' + esc(info.label) + '] ' + esc(info.desc) + '</span>' +
      '</' + tag + '>';
  }

  // lookup(id) -> { id, t, label, dataUrl, desc } | null，用于把 ![..](shot:id) 渲染成截图
  function inlineMd(s, lookup) {
    const shots = [];
    let t = String(s).replace(/!\[([^\]]*)\]\(shot:([A-Za-z0-9_-]+)\)/g, function (_m, _alt, id) {
      const info = lookup ? lookup(id) : null;
      if (!info) return '';
      shots.push(info);
      return '\u0001SHOT' + (shots.length - 1) + '\u0001';
    });
    t = esc(t);
    t = t.replace(/`([^`]+)`/g, '<code>$1</code>');
    t = t.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    t = t.replace(/__([^_]+)__/g, '<strong>$1</strong>');
    t = t.replace(/\u0001SHOT(\d+)\u0001/g, function (_m, idx) {
      return shotInfoHtml(shots[Number(idx)], false);
    });
    return t;
  }

  function isTableLine(l) {
    if (/^\s*\|.*\|\s*$/.test(l)) return true;
    return (l.match(/\|/g) || []).length >= 2;
  }

  function isShotBlockLine(l) {
    return /^\s*!\[[^\]]*\]\(shot:[A-Za-z0-9_-]+\)\s*$/.test(l);
  }

  function isBlockStart(l) {
    return /^(#{1,4})\s+/.test(l) || /^```/.test(l) || isTableLine(l) || isShotBlockLine(l) ||
      /^\s*[-*+]\s+/.test(l) || /^\s*\d+[.、)]\s+/.test(l) || /^\s*>\s?/.test(l) ||
      /^\s*(---|\*\*\*|___)\s*$/.test(l);
  }

  function parseTableRow(r) {
    let s = String(r).trim();
    if (s.charAt(0) === '|') s = s.slice(1);
    if (s.charAt(s.length - 1) === '|') s = s.slice(0, -1);
    return s.split('|').map(function (c) { return c.trim(); });
  }

  function renderMarkdown(md, lookup) {
    const lines = String(md || '').replace(/\r\n?/g, '\n').split('\n');
    let html = '';
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (!line.trim()) { i++; continue; }
      if (/^```/.test(line)) {
        let code = '';
        i++;
        while (i < lines.length && !/^```/.test(lines[i])) { code += lines[i] + '\n'; i++; }
        i++;
        html += '<pre><code>' + esc(code) + '</code></pre>';
        continue;
      }
      if (isShotBlockLine(line)) {
        const sm = line.match(/\(shot:([A-Za-z0-9_-]+)\)/);
        const info = sm && lookup ? lookup(sm[1]) : null;
        if (info) html += shotInfoHtml(info, true);
        i++;
        continue;
      }
      const h = line.match(/^(#{1,4})\s+(.*)$/);
      if (h) {
        const lv = Math.max(2, Math.min(5, h[1].length));
        html += '<h' + lv + '>' + inlineMd(h[2], lookup) + '</h' + lv + '>';
        i++;
        continue;
      }
      if (/^\s*(---|\*\*\*|___)\s*$/.test(line)) { html += '<hr>'; i++; continue; }
      if (isTableLine(line)) {
        const rows = [];
        while (i < lines.length && isTableLine(lines[i])) { rows.push(lines[i]); i++; }
        let start = 0;
        let header = null;
        if (rows.length >= 2) {
          const sep = parseTableRow(rows[1]);
          if (sep.length && sep.every(function (c) { return /^:?-{2,}:?$/.test(c); })) {
            header = parseTableRow(rows[0]);
            start = 2;
          }
        }
        let t = '<div class="tbl-wrap"><table>';
        if (header) t += '<thead><tr>' + header.map(function (c) { return '<th>' + inlineMd(c, lookup) + '</th>'; }).join('') + '</tr></thead>';
        t += '<tbody>';
        for (let r = start; r < rows.length; r++) {
          t += '<tr>' + parseTableRow(rows[r]).map(function (c) { return '<td>' + inlineMd(c, lookup) + '</td>'; }).join('') + '</tr>';
        }
        t += '</tbody></table></div>';
        html += t;
        continue;
      }
      if (/^\s*[-*+]\s+/.test(line)) {
        let items = '';
        while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
          items += '<li>' + inlineMd(lines[i].replace(/^\s*[-*+]\s+/, ''), lookup) + '</li>';
          i++;
        }
        html += '<ul>' + items + '</ul>';
        continue;
      }
      if (/^\s*\d+[.、)]\s+/.test(line)) {
        let items = '';
        while (i < lines.length && /^\s*\d+[.、)]\s+/.test(lines[i])) {
          items += '<li>' + inlineMd(lines[i].replace(/^\s*\d+[.、)]\s+/, ''), lookup) + '</li>';
          i++;
        }
        html += '<ol>' + items + '</ol>';
        continue;
      }
      if (/^\s*>\s?/.test(line)) {
        const q = [];
        while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
          q.push(inlineMd(lines[i].replace(/^\s*>\s?/, ''), lookup));
          i++;
        }
        html += '<blockquote>' + q.join('<br>') + '</blockquote>';
        continue;
      }
      const para = [];
      while (i < lines.length && lines[i].trim() && !isBlockStart(lines[i])) {
        para.push(inlineMd(lines[i], lookup));
        i++;
      }
      html += '<p>' + para.join('<br>') + '</p>';
    }
    return html;
  }

  function linkifyTimes(root) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    nodes.forEach(function (node) {
      const parent = node.parentNode;
      if (!parent || /^(CODE|PRE|A|SCRIPT|STYLE)$/.test(parent.tagName || '')) return;
      const text = node.nodeValue || '';
      const re = /\[?(\d{1,2}:\d{2}(?::\d{2})?)\]?/g;
      if (!re.test(text)) return;
      re.lastIndex = 0;
      const frag = document.createDocumentFragment();
      let last = 0;
      let m;
      while ((m = re.exec(text))) {
        if (m.index > last) frag.appendChild(document.createTextNode(text.slice(last, m.index)));
        const span = document.createElement('span');
        span.className = 'tm';
        span.dataset.t = String(parseTime(m[1]));
        span.title = '点击跳转到 ' + fmtClock(parseTime(m[1]));
        span.textContent = m[0];
        frag.appendChild(span);
        last = m.index + m[0].length;
      }
      if (last < text.length) frag.appendChild(document.createTextNode(text.slice(last)));
      parent.replaceChild(frag, node);
    });
  }

  /* ============================================================
   * 带截图的笔记：查找表、Markdown 图片替换、HTML 导出
   * ============================================================ */
  function makeShotLookup(descMap) {
    const map = descMap || {};
    return function (id) {
      const shot = findShot(id);
      if (!shot) return null;
      const desc = map[id] || String(shot.caption || '').trim() || '用户截图';
      return { id: shot.id, t: shot.t, label: shot.label, dataUrl: shot.dataUrl, desc: desc };
    };
  }

  function mdWithEmbeddedImages(md, lookup) {
    return String(md || '').replace(/!\[([^\]]*)\]\(shot:([A-Za-z0-9_-]+)\)/g, function (_m, alt, id) {
      const info = lookup ? lookup(id) : null;
      if (!info) return '';
      const caption = String(info.desc || alt || '截图').replace(/[\[\]\r\n]/g, ' ').trim() || '截图';
      return '![' + caption + '](' + info.dataUrl + ')';
    });
  }

  function mdForCopy(md, lookup) {
    return String(md || '').replace(/!\[([^\]]*)\]\(shot:([A-Za-z0-9_-]+)\)/g, function (_m, _alt, id) {
      const info = lookup ? lookup(id) : null;
      if (!info) return '';
      return '> [截图 ' + info.label + '] ' + info.desc;
    });
  }

  const EXPORT_CSS = [
    '*{box-sizing:border-box}',
    'body{margin:0;background:#f6f7f8;color:#18191c;font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;font-size:15px;line-height:1.75}',
    '.page{max-width:860px;margin:0 auto;padding:32px 22px 60px;background:#fff;min-height:100vh;box-shadow:0 0 24px rgba(0,0,0,.05)}',
    '.hd2 h1{margin:0 0 8px;font-size:24px;line-height:1.35}',
    '.meta{margin:0 0 20px;font-size:12px;color:#61666d;word-break:break-all}',
    '.meta a{color:#00aeec;text-decoration:none}',
    '.md h2{margin:26px 0 10px;padding-bottom:6px;border-bottom:1px solid #eef0f2;font-size:19px}',
    '.md h3{margin:20px 0 8px;font-size:16px;color:#0b7fb0}',
    '.md h4,.md h5{margin:14px 0 6px;font-size:15px}',
    '.md p{margin:8px 0}',
    '.md ul,.md ol{margin:6px 0 10px;padding-left:22px}',
    '.md li{margin:4px 0}',
    '.md code{padding:1px 5px;border-radius:4px;background:#f1f2f3;font-family:Consolas,Menlo,monospace;font-size:13px}',
    '.md pre{padding:12px;border-radius:8px;background:#f6f7f8;overflow:auto}',
    '.md pre code{background:none;padding:0}',
    '.md blockquote{margin:10px 0;padding:8px 12px;border-left:3px solid #00aeec;background:#f7fbfd;color:#444}',
    '.md table{width:100%;border-collapse:collapse;font-size:13px;margin:10px 0}',
    '.md th,.md td{border:1px solid #e3e5e7;padding:6px 8px;text-align:left;vertical-align:top}',
    '.md th{background:#f6f7f8;font-weight:600}',
    '.tbl-wrap{overflow-x:auto;margin:10px 0}',
    '.tm{color:#00aeec;text-decoration:none;border-bottom:1px dashed #99d9f2}',
    '.shot-link{display:block;text-decoration:none;color:inherit}',
    '.shot-fig,figure.shot{display:block;margin:10px 0}',
    '.shot-img{display:block;max-width:100%;border-radius:8px;border:1px solid #e3e5e7;background:#f6f7f8}',
    '.shot-link:hover .shot-img{border-color:#00aeec}',
    '.shot-cap{display:block;margin-top:5px;font-size:12px;line-height:1.5;color:#61666d}',
    '.foot{margin-top:32px;padding-top:12px;border-top:1px solid #eef0f2;font-size:12px;color:#9499a0}',
    '@media print{body{background:#fff}.page{box-shadow:none;padding:0}}',
  ].join('\n');

  function jumpUrlFor(sourceUrl, sec) {
    try {
      const u = new URL(sourceUrl);
      u.searchParams.set('t', String(Math.max(0, Math.floor(Number(sec) || 0))));
      return u.toString();
    } catch (e) {
      return sourceUrl + (sourceUrl.indexOf('?') >= 0 ? '&' : '?') + 't=' + Math.max(0, Math.floor(Number(sec) || 0));
    }
  }

  function buildNotesHtml(md, lookup, title) {
    const sourceUrl = location.href.split('#')[0];
    const box = document.createElement('div');
    box.innerHTML = renderMarkdown(md, lookup);
    linkifyTimes(box);

    // 时间戳 → 原视频对应秒数的链接（截图整体已经是链接，跳过内部，避免嵌套 <a>）
    Array.prototype.slice.call(box.querySelectorAll('.tm')).forEach(function (el) {
      if (el.closest('figure.shot, span.shot-fig')) return;
      const a = document.createElement('a');
      a.className = 'tm';
      a.href = jumpUrlFor(sourceUrl, el.dataset.t);
      a.target = '_blank';
      a.rel = 'noopener';
      a.textContent = el.textContent;
      el.parentNode.replaceChild(a, el);
    });

    // 截图 → 包一层链接，点击在原视频对应时间打开
    Array.prototype.slice.call(box.querySelectorAll('figure.shot, span.shot-fig')).forEach(function (el) {
      if (el.closest('a')) return;
      const a = document.createElement('a');
      a.className = 'shot-link';
      a.href = jumpUrlFor(sourceUrl, el.dataset.t);
      a.target = '_blank';
      a.rel = 'noopener';
      a.title = '在原视频中打开这个时间点';
      el.parentNode.insertBefore(a, el);
      a.appendChild(el);
    });

    return '<!doctype html>\n<html lang="zh-CN">\n<head>\n<meta charset="utf-8">\n' +
      '<meta name="viewport" content="width=device-width,initial-scale=1">\n' +
      '<title>' + esc(title) + ' · 视频笔记</title>\n' +
      '<style>\n' + EXPORT_CSS + '\n</style>\n</head>\n<body>\n<main class="page">\n' +
      '<header class="hd2"><h1>' + esc(title) + '</h1>' +
      '<p class="meta">来源：<a href="' + esc(sourceUrl) + '" target="_blank" rel="noopener">' + esc(sourceUrl) + '</a><br>' +
      '生成时间：' + esc(new Date().toLocaleString()) + ' · 由「B站字幕笔记」扩展导出</p></header>\n' +
      '<article class="md">\n' + box.innerHTML + '\n</article>\n' +
      '<footer class="foot">提示：点击时间戳或截图，可在原视频中打开对应时间点。</footer>\n' +
      '</main>\n</body>\n</html>\n';
  }

  function buildPlainNoteMd() {
    const link = location.href.split('#')[0];
    let md = '> 来源：' + link + '\n';
    if (state.duration) md += '> 时长：' + fmtClock(state.duration) + '\n';
    md += '\n';
    if (state.shots.length) {
      md += '## 截图笔记\n\n';
      state.shots.slice().sort(function (a, b) { return a.t - b.t; }).forEach(function (s) {
        md += '![截图](shot:' + s.id + ')\n\n';
        const i = state.cues.length ? findCueIndexAt(s.t) : -1;
        if (i >= 0) md += '- [' + fmtClock(state.cues[i].from) + '] ' + state.cues[i].content + '\n\n';
      });
    }
    if (state.cues.length) {
      md += '## 全部字幕\n\n' + state.cues.map(function (c) {
        return '- [' + fmtClock(c.from) + '] ' + c.content;
      }).join('\n') + '\n';
    }
    return md.trim();
  }

  function downloadNotesHtml(md, lookup, kind) {
    const title = state.title || 'bilibili';
    const html = buildNotesHtml(md, lookup, title);
    const name = baseFilename() + '_' + (kind || '图文笔记') + '.html';
    downloadText(name, html, 'text/html');
    setNoteStatus('已下载 ' + name);
  }

  function updatePlainBtn() {
    if (!plainHtmlBtn) return;
    plainHtmlBtn.disabled = !(state.cues.length || state.shots.length);
  }

  /* ============================================================
   * AI 笔记
   * ============================================================ */
  function setNoteStatus(text, isErr) {
    noteStatusEl.textContent = text || '';
    noteStatusEl.classList.toggle('err', !!isErr);
  }

  function setCfgStatus(text, isErr) {
    cfgStatusEl.textContent = text || '';
    cfgStatusEl.classList.toggle('err', !!isErr);
    cfgStatusEl.title = text || '';
  }

  function notesHistKey() {
    return 'notes_hist_' + (state.bvid || 'na') + '_' + (state.cid || 0);
  }

  function sanitizeNotesHist(arr) {
    if (!Array.isArray(arr)) return [];
    const out = [];
    arr.forEach(function (e) {
      if (!e || typeof e !== 'object' || typeof e.md !== 'string' || !e.md.trim()) return;
      out.push({
        md: e.md,
        shotDescMap: (e.shotDescMap && typeof e.shotDescMap === 'object') ? e.shotDescMap : {},
        style: typeof e.style === 'string' ? e.style : '',
        ts: Number(e.ts) || 0,
      });
    });
    return out.slice(-6);
  }

  function renderNotesHistoryUi() {
    if (!noteHistRowEl || !noteHistoryEl) return;
    const hist = state.notesHist || [];
    if (!hist.length) {
      noteHistRowEl.classList.add('hidden');
      noteHistoryEl.innerHTML = '';
      return;
    }
    noteHistRowEl.classList.remove('hidden');
    noteHistoryEl.innerHTML = '';
    for (let idx = hist.length - 1; idx >= 0; idx--) {
      const e = hist[idx];
      const opt = document.createElement('option');
      opt.value = String(idx);
      const tag = idx === hist.length - 1 ? '最新' : ('历史 ' + (idx + 1));
      const t = e.ts ? new Date(e.ts).toLocaleString() : '';
      opt.textContent = tag + (t ? ' · ' + t : '');
      noteHistoryEl.appendChild(opt);
    }
    const cur = (state.notesHistIndex >= 0 && state.notesHistIndex < hist.length) ? state.notesHistIndex : hist.length - 1;
    noteHistoryEl.value = String(cur);
  }

  function persistNotesHistory() {
    if (!state.bvid || !state.cid) return;
    const obj = {};
    obj[notesHistKey()] = state.notesHist;
    return storageSet(obj).then(function (ok) {
      if (!ok) showToast('笔记历史保存失败：扩展存储不可用', true);
    });
  }

  function pushNotesHistory(md, descMap, style) {
    const hist = (state.notesHist || []).slice();
    const last = hist[hist.length - 1];
    if (last && last.md === md) {
      state.notesHistIndex = hist.length - 1;
      return false;
    }
    hist.push({
      md: md,
      shotDescMap: Object.assign({}, descMap || {}),
      style: style || '',
      ts: Date.now(),
    });
    while (hist.length > 6) hist.shift();
    state.notesHist = hist;
    state.notesHistIndex = hist.length - 1;
    persistNotesHistory();
    return true;
  }

  function applyNotesHistoryIndex(idx) {
    const hist = state.notesHist || [];
    if (idx < 0 || idx >= hist.length) return;
    state.notesHistIndex = idx;
    const e = hist[idx];
    state.notes = e.md || '';
    state.shotDescMap = e.shotDescMap || {};
    renderNotesContent();
    setNoteStatus(idx === hist.length - 1
      ? '当前显示：最新版本'
      : ('正在查看历史版本（' + (idx + 1) + '/' + hist.length + '）· 可导出，也可重新生成新版本'));
  }

  function renderNoteMeta() {
    if (!noteMetaEl) return;
    if (!state.notes) { noteMetaEl.classList.add('hidden'); noteMetaEl.textContent = ''; return; }
    const hist = state.notesHist || [];
    const idx = state.notesHistIndex;
    const e = (idx >= 0 && idx < hist.length) ? hist[idx] : (hist[hist.length - 1] || null);
    const plain = String(state.notes)
      .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
      .replace(/[#>*`|_[\]()~\-]/g, '')
      .replace(/\s+/g, '');
    const chars = plain.length;
    const mins = Math.max(1, Math.round(chars / 400));
    const bits = [];
    if (e && e.ts) bits.push(new Date(e.ts).toLocaleString() + ' 生成');
    bits.push(chars + ' 字');
    bits.push('约 ' + mins + ' 分钟阅读');
    if (hist.length > 1) {
      bits.push((idx === hist.length - 1 ? '最新版' : ('历史版本 ' + (idx + 1))) + ' · 共 ' + hist.length + ' 版');
    }
    noteMetaEl.textContent = bits.join(' · ');
    noteMetaEl.classList.remove('hidden');
  }

  function openNoteEditor() {
    if (state.notesLoading || !state.notes || !noteEditWrapEl || !noteEditorEl) return;
    state.noteEditing = true;
    noteEditorEl.value = state.notes;
    noteEditWrapEl.classList.remove('hidden');
    notesResultEl.classList.add('hidden');
    if (noteHistRowEl) noteHistRowEl.classList.add('hidden');
    if (noteMetaEl) noteMetaEl.classList.add('hidden');
    if (genBtn) genBtn.disabled = true;
    setNotesButtons();
    try { noteEditorEl.focus(); noteEditorEl.setSelectionRange(0, 0); noteEditorEl.scrollTop = 0; } catch (e) { /* ignore */ }
  }

  function closeNoteEditor() {
    if (!state.noteEditing) return;
    state.noteEditing = false;
    if (noteEditWrapEl) noteEditWrapEl.classList.add('hidden');
    notesResultEl.classList.remove('hidden');
    if (genBtn) genBtn.disabled = !!state.notesLoading;
    renderNotesContent();
  }

  function saveNoteEditor() {
    if (!state.noteEditing) return;
    const text = String((noteEditorEl && noteEditorEl.value) || '').replace(/\r\n?/g, '\n').trim();
    if (!text) {
      showToast('笔记内容不能为空', true);
      try { noteEditorEl.focus(); } catch (e) { /* ignore */ }
      return;
    }
    const prev = state.notes;
    const changed = text !== prev;
    state.noteEditing = false;
    if (noteEditWrapEl) noteEditWrapEl.classList.add('hidden');
    notesResultEl.classList.remove('hidden');
    if (genBtn) genBtn.disabled = !!state.notesLoading;
    state.notes = text;
    const cur = (state.notesHist && state.notesHistIndex >= 0) ? state.notesHist[state.notesHistIndex] : null;
    if (changed) {
      const added = pushNotesHistory(text, state.shotDescMap, cur ? cur.style : '');
      setNoteStatus(added ? ('已保存为新版本 · ' + new Date().toLocaleTimeString()) : '已保存（与最新版本相同）');
    } else {
      setNoteStatus('内容没有变化，未新增版本');
    }
    renderNotesContent();
  }

  function renderNotesPlaceholder() {
    notesResultEl.innerHTML = '<div class="empty empty-card">' +
      '<div class="empty-ico">AI</div>' +
      '<div class="empty-title">还没有笔记</div>' +
      '<div class="empty-desc">点上方「生成笔记」，会按字幕整理出带时间戳的笔记，并把截图插到对应位置；不配 AI 也可以先点下方「图文稿 HTML」。</div>' +
      '</div>';
    renderNotesHistoryUi();
    if (noteMetaEl) { noteMetaEl.classList.add('hidden'); noteMetaEl.textContent = ''; }
  }

  function setNotesButtons() {
    const has = !!state.notes;
    const editing = !!state.noteEditing;
    copyMdBtn.disabled = !has || editing;
    dlMdBtn.disabled = !has || editing;
    dlHtmlBtn.disabled = !has || editing;
    if (editNoteBtn) {
      editNoteBtn.disabled = !has || editing;
      editNoteBtn.classList.toggle('hidden', !has);
    }
    if (noteRewriteRowEl) noteRewriteRowEl.classList.toggle('hidden', !has || editing);
    updatePlainBtn();
  }

  function renderNotesContent() {
    if (!state.notes) { renderNotesPlaceholder(); setNotesButtons(); return; }
    notesResultEl.innerHTML = renderMarkdown(state.notes, makeShotLookup(state.shotDescMap));
    linkifyTimes(notesResultEl);
    renderNotesHistoryUi();
    renderNoteMeta();
    setNotesButtons();
  }

  /* ---------- 服务商预设：下拉填充与回显 ---------- */
  function normalizeUrlForCompare(u) {
    return String(u || '').trim().replace(/\/+$/, '').toLowerCase();
  }

  function findAiProvider(baseUrl) {
    const v = normalizeUrlForCompare(baseUrl);
    if (!v) return null;
    for (let i = 0; i < AI_PROVIDERS.length; i++) {
      const p = AI_PROVIDERS[i];
      if (p.id === 'custom' || !p.baseUrl) continue;
      const cands = [p.baseUrl].concat(p.aliases || []);
      for (let j = 0; j < cands.length; j++) {
        if (normalizeUrlForCompare(cands[j]) === v) return p;
      }
    }
    return null;
  }

  function findAsrPreset(type, baseUrl) {
    const v = normalizeUrlForCompare(baseUrl);
    if (!v) return null;
    if (type === 'deepseek') {
      return /^https?:\/\/api\.deepseek\.com(\/|$)/i.test(v) ? ASR_PRESETS[0] : null;
    }
    for (let i = 0; i < ASR_PRESETS.length; i++) {
      const p = ASR_PRESETS[i];
      if (p.type !== 'whisper') continue;
      const cands = [p.baseUrl].concat(p.aliases || []);
      for (let j = 0; j < cands.length; j++) {
        if (normalizeUrlForCompare(cands[j]) === v) return p;
      }
    }
    return null;
  }

  function initProviderSelects() {
    if (cfgProviderEl) {
      cfgProviderEl.innerHTML = AI_PROVIDERS.map(function (p) {
        return '<option value="' + esc(p.id) + '">' + esc(p.label) + '</option>';
      }).join('');
    }
    if (cfgAsrPresetEl) {
      cfgAsrPresetEl.innerHTML = ASR_PRESETS.map(function (p) {
        return '<option value="' + esc(p.id) + '">' + esc(p.label) + '</option>';
      }).join('');
    }
  }

  function populateDatalist(el, values) {
    if (!el) return;
    el.innerHTML = (values || []).map(function (v) {
      return '<option value="' + esc(v) + '"></option>';
    }).join('');
  }

  // 根据接口地址回显服务商下拉，并更新模型候选 / 输入提示；不改动用户已填的地址与模型
  function syncAiProviderFromForm() {
    if (!cfgProviderEl) return;
    const p = findAiProvider(cfgBaseEl.value);
    cfgProviderEl.value = p ? p.id : 'custom';
    populateDatalist(modelListEl, p ? p.models : []);
    cfgBaseEl.placeholder = (p && p.id !== 'custom' && p.baseUrl) || 'https://api.example.com/v1';
    if (cfgKeyEl) cfgKeyEl.placeholder = (p && p.keyHint) || '按服务商提示填写';
    if (cfgModelEl) cfgModelEl.placeholder = (p && p.models && p.models[0]) || '模型名';
  }

  function applyAiPreset(id) {
    const p = AI_PROVIDERS.filter(function (x) { return x.id === id; })[0];
    if (!p) return;
    if (p.id === 'custom') {
      // 保持用户已填内容，只把下拉切回自定义，等用户手动修改地址后再自动识别
      cfgProviderEl.value = 'custom';
      populateDatalist(modelListEl, []);
      cfgBaseEl.placeholder = 'https://api.example.com/v1';
      if (cfgKeyEl) cfgKeyEl.placeholder = '按服务商提示填写';
      if (cfgModelEl) cfgModelEl.placeholder = '模型名';
      setCfgStatus('已切换为自定义接口：请手动填写接口地址与模型');
      return;
    }
    cfgBaseEl.value = p.baseUrl;
    cfgModelEl.value = p.models[0] || '';
    syncAiProviderFromForm();
    setCfgStatus('已填入「' + p.label + '」预设，请确认 API Key 属于该服务商后保存');
  }

  function syncAsrPresetFromForm() {
    if (!cfgAsrPresetEl) return;
    const type = cfgAsrTypeEl && cfgAsrTypeEl.value === 'deepseek' ? 'deepseek' : 'whisper';
    const p = findAsrPreset(type, cfgAsrBaseEl ? cfgAsrBaseEl.value : '');
    cfgAsrPresetEl.value = p ? p.id : 'custom';
  }

  function applyAsrPreset(id) {
    const p = ASR_PRESETS.filter(function (x) { return x.id === id; })[0];
    if (!p) return;
    if (p.id === 'custom') {
      syncAsrTypeUi();
      setCfgStatus('已切换为自定义转写接口：请手动填写类型、地址与模型');
      return;
    }
    cfgAsrTypeEl.value = p.type;
    cfgAsrBaseEl.value = p.baseUrl;
    if (p.type === 'whisper' && p.model) cfgAsrModelEl.value = p.model;
    // DeepSeek 转写与文本模型共用 DeepSeek Key：转写 Key 留空时顺手复用
    if (p.type === 'deepseek' && !cfgAsrKeyEl.value.trim() && cfgKeyEl.value.trim()) {
      cfgAsrKeyEl.value = cfgKeyEl.value.trim();
    }
    syncAsrTypeUi();
    setCfgStatus('已填入「' + p.label + '」预设，请填写 API Key 后保存');
  }

  function readCfgFromForm() {
    return {
      baseUrl: cfgBaseEl.value.trim(),
      apiKey: cfgKeyEl.value.trim(),
      model: cfgModelEl.value.trim(),
      style: cfgStyleEl.value,
      customPrompt: cfgPromptEl.value,
      useShots: !!cfgUseShotsEl.checked,
      noUploadShots: !!cfgNoUploadEl.checked,
      visionBaseUrl: cfgVBaseEl.value.trim(),
      visionApiKey: cfgVKeyEl.value.trim(),
      visionModel: cfgVModelEl.value.trim(),
      asrType: cfgAsrTypeEl.value === 'deepseek' ? 'deepseek' : 'whisper',
      asrBaseUrl: cfgAsrBaseEl.value.trim(),
      asrApiKey: cfgAsrKeyEl.value.trim(),
      asrModel: cfgAsrModelEl.value.trim(),
      asrLang: cfgAsrLangEl.value || 'zh',
    };
  }

  function syncStyleHint() {
    const v = cfgStyleEl ? cfgStyleEl.value : 'outline';
    if (customWrapEl) customWrapEl.style.display = v === 'custom' ? '' : 'none';
    if (styleHintEl) styleHintEl.textContent = STYLE_HINTS[v] || '';
  }

  function saveStylePromptCfg() {
    if (cfgAutoSaveTimer) { clearTimeout(cfgAutoSaveTimer); cfgAutoSaveTimer = null; }
    try {
      const cfg = readCfgFromForm();
      saveCfg(cfg);
      state.cfg = cfg;
    } catch (e) { /* ignore */ }
  }

  function applyCfgToForm(cfg) {
    cfgBaseEl.value = cfg.baseUrl || '';
    cfgKeyEl.value = cfg.apiKey || '';
    cfgModelEl.value = cfg.model || '';
    cfgStyleEl.value = STYLE_INSTRUCTIONS.hasOwnProperty(cfg.style) ? cfg.style : 'outline';
    cfgPromptEl.value = cfg.customPrompt || '';
    syncStyleHint();
    cfgUseShotsEl.checked = cfg.useShots !== false;
    cfgNoUploadEl.checked = !!cfg.noUploadShots;
    cfgVModelEl.value = cfg.visionModel || '';
    cfgVBaseEl.value = cfg.visionBaseUrl || '';
    cfgVKeyEl.value = cfg.visionApiKey || '';
    vFieldsWrapEl.style.display = cfgVModelEl.value.trim() ? '' : 'none';
    cfgAsrTypeEl.value = cfg.asrType === 'deepseek' ? 'deepseek' : 'whisper';
    cfgAsrBaseEl.value = cfg.asrBaseUrl || '';
    cfgAsrKeyEl.value = cfg.asrApiKey || '';
    cfgAsrModelEl.value = cfg.asrModel || '';
    cfgAsrLangEl.value = cfg.asrLang === 'en' || cfg.asrLang === 'auto' ? cfg.asrLang : 'zh';
    syncAiProviderFromForm();
    syncAsrTypeUi();
  }

  function syncAsrTypeUi() {
    const isDs = cfgAsrTypeEl && cfgAsrTypeEl.value === 'deepseek';
    if (asrModelFldEl) asrModelFldEl.style.display = isDs ? 'none' : '';
    if (asrLangFldEl) asrLangFldEl.style.display = isDs ? 'none' : '';
    const p = findAsrPreset(isDs ? 'deepseek' : 'whisper', cfgAsrBaseEl ? cfgAsrBaseEl.value : '');
    if (cfgAsrBaseEl) cfgAsrBaseEl.placeholder = (p && p.baseUrl) || (isDs ? 'https://api.deepseek.com' : 'https://api.groq.com/openai/v1');
    if (cfgAsrKeyEl) cfgAsrKeyEl.placeholder = (p && p.keyHint) || (isDs ? 'DeepSeek API Key（sk-...）' : 'gsk_... / sk-...');
    syncAsrPresetFromForm();
  }

  function validateCfg(cfg) {
    if (!cfg.baseUrl) return '请填写接口地址 Base URL';
    if (!/^https?:\/\//i.test(cfg.baseUrl)) return '接口地址需以 http:// 或 https:// 开头';
    if (!cfg.model) return '请填写模型名';
    return '';
  }

  function validateAsrCfg(cfg) {
    if (!cfg.asrBaseUrl) return '请先在「AI 笔记 → 语音转写设置」里填写转写接口地址（Whisper 如 https://api.groq.com/openai/v1；DeepSeek 填 https://api.deepseek.com）';
    if (!/^https?:\/\//i.test(cfg.asrBaseUrl)) return '转写接口地址需以 http:// 或 https:// 开头';
    if (cfg.asrType === 'deepseek') {
      if (!cfg.asrApiKey) return 'DeepSeek 语音识别需要填写 API Key（在「AI 笔记 → 语音转写设置」里）';
      return '';
    }
    if (!cfg.asrModel) return '请先在「AI 笔记 → 语音转写设置」里填写转写模型（如 whisper-large-v3-turbo）';
    return '';
  }

  function hasVisionCfg(cfg) {
    return !!(cfg && cfg.visionModel && cfg.visionModel.trim() && !cfg.noUploadShots);
  }

  function visionCfgOf(cfg) {
    return {
      baseUrl: (cfg.visionBaseUrl || '').trim() || cfg.baseUrl,
      apiKey: (cfg.visionApiKey || '').trim() || cfg.apiKey,
      model: (cfg.visionModel || '').trim(),
    };
  }

  function chatEndpoint(baseUrl) {
    let base = String(baseUrl || '').trim().replace(/\/+$/, '');
    if (!/\/chat\/completions$/i.test(base)) base += '/chat/completions';
    return base;
  }

  async function callChat(cfg, messages, timeout) {
    const headers = { 'Content-Type': 'application/json' };
    if (cfg.apiKey) headers.Authorization = 'Bearer ' + cfg.apiKey;
    const r = await httpRequest({
      method: 'POST',
      url: chatEndpoint(cfg.baseUrl),
      headers: headers,
      data: JSON.stringify({ model: cfg.model, messages: messages, stream: false }),
      timeout: timeout || 300000,
    });
    let j = null;
    try { j = JSON.parse(r.text); } catch (e) { /* ignore */ }
    if (r.status < 200 || r.status >= 300) {
      let msg = '';
      if (j && j.error) msg = typeof j.error === 'string' ? j.error : (j.error.message || JSON.stringify(j.error));
      if (!msg && j && j.message) msg = j.message;
      if (!msg) msg = (r.text || '').slice(0, 200) || ('HTTP ' + r.status);
      throw new Error(typeof msg === 'string' ? msg : JSON.stringify(msg));
    }
    if (!j) throw new Error('接口返回不是 JSON：' + (r.text || '').slice(0, 120));
    const choice = j.choices && j.choices[0];
    let content = '';
    if (choice) {
      if (choice.message && choice.message.content) content = choice.message.content;
      else if (choice.text) content = choice.text;
    }
    if (Array.isArray(content)) {
      content = content.map(function (p) { return (p && p.text) || ''; }).join('');
    }
    if (!content || !String(content).trim()) {
      const em = j.error ? (j.error.message || '接口返回错误') : '接口没有返回内容';
      throw new Error(em);
    }
    return String(content).trim();
  }

  function buildTranscript(cues) {
    return cues.map(function (c) { return '[' + fmtClock(c.from) + '] ' + c.content; }).join('\n');
  }

  function splitTranscript(cues, maxChars) {
    const chunks = [];
    let cur = [];
    let len = 0;
    cues.forEach(function (c) {
      const line = '[' + fmtClock(c.from) + '] ' + c.content;
      if (len + line.length > maxChars && cur.length) {
        chunks.push(cur);
        cur = [];
        len = 0;
      }
      cur.push(line);
      len += line.length + 1;
    });
    if (cur.length) chunks.push(cur);
    return chunks;
  }

  function buildNotePrompt(style, customPrompt, text, title, isSummary, shotsBlock) {
    const desc = isSummary ? '字幕摘要（由完整字幕分段压缩而来）' : '字幕文本';
    let instr;
    if (style === 'custom') {
      instr = (customPrompt || '').trim() || STYLE_INSTRUCTIONS.outline;
    } else {
      instr = STYLE_INSTRUCTIONS[style] || STYLE_INSTRUCTIONS.outline;
    }
    return BASE_RULE + '\n\n视频标题：' + (title || '（未知）') + '\n\n' + instr +
      (shotsBlock || '') +
      '\n\n===== ' + desc + ' 开始 =====\n' + text + '\n===== ' + desc + ' 结束 =====';
  }

  function buildShotsBlock(activeShots, shotDescMap) {
    if (!activeShots.length) return '';
    const sorted = activeShots.slice().sort(function (a, b) { return a.t - b.t; });
    const lines = sorted.map(function (s) {
      const bits = [];
      const cap = String(s.caption || '').replace(/\s+/g, ' ').trim();
      const desc = shotDescMap && shotDescMap[s.id] ? String(shotDescMap[s.id]).replace(/\s+/g, ' ').trim() : '';
      if (cap) bits.push('用户备注：' + cap);
      if (desc) bits.push('画面描述：' + desc);
      if (!bits.length) bits.push('说明：用户手动截取的画面');
      return 'shot:' + s.id + ' | 时间 [' + s.label + '] | ' + bits.join(' | ');
    });
    const sampleId = sorted[0].id;
    return '\n\n===== 用户截图清单（' + sorted.length + ' 张，必须全部写入笔记） =====\n' +
      lines.join('\n') +
      '\n===== 截图清单结束 =====\n' +
      '截图使用规则：\n' +
      '1. 在笔记中与每张截图时间点最相关的位置，原样插入图片占位符：![简短说明](shot:ID)，ID 必须与清单中的完全一致（如 shot:' + sampleId + '），每张恰好插入一次。\n' +
      '2. 优先放在对应章节的要点或时间轴对应行下方；若时间点对应内容不明显，放在时间最接近的段落之后。\n' +
      '3. 不要自己编写图片说明来代替占位符（图注由程序根据清单自动生成），也不要臆造截图里没有的内容。\n' +
      '4. 如果输出的是 Markdown 表格，占位符单独放在表格外的一行，不要放进表格单元格。';
  }

  // 用视觉模型给没有备注的截图生成一句画面描述
  async function describeShot(cfg, shot) {
    const vc = visionCfgOf(cfg);
    if (!vc.model || !vc.baseUrl) return '';
    const messages = [{
      role: 'user',
      content: [
        {
          type: 'text',
          text: '这是从一段视频的 ' + shot.label + ' 处截取的画面。请用一句中文（不超过 60 字）客观描述画面里展示的内容，例如界面、代码、图表、PPT、实物或人物动作，便于写进笔记。只输出这句描述，不要解释。',
        },
        { type: 'image_url', image_url: { url: shot.dataUrl } },
      ],
    }];
    const r = await callChat(vc, messages, 120000);
    return String(r || '').replace(/\s+/g, ' ').trim().slice(0, 160);
  }

  async function describeAll(cfg, shots, onProgress, isStale) {
    const result = {};
    let next = 0, done = 0;
    async function worker() {
      while (next < shots.length) {
        if (isStale && isStale()) return;
        const s = shots[next++];
        try {
          const d = await describeShot(cfg, s);
          if (d) result[s.id] = d;
        } catch (e) { /* 单张失败就用备注或默认图注 */ }
        done++;
        if (onProgress) onProgress(done, shots.length);
      }
    }
    await Promise.all([worker(), worker()]);
    return result;
  }

  function updateGenUI(loading) {
    genBtn.disabled = !!loading;
    genBtn.textContent = loading ? '生成中…' : '生成笔记';
    rewriteButtons().forEach(function (b) { b.disabled = !!loading; });
    if (noteHistoryEl) noteHistoryEl.disabled = !!loading;
  }

  async function generateNotes() {
    if (state.notesLoading || state.noteEditing) return;
    const cfg = readCfgFromForm();
    state.cfg = cfg;
    // 没有字幕时先引导去语音转写（优先于 AI 配置校验）
    if (!state.cues.length) {
      guideToAsrFromNotes();
      return;
    }
    saveCfg(cfg);
    const bad = validateCfg(cfg);
    if (bad) { setNoteStatus(bad, true); cfgBaseEl.focus(); return; }
    const permOrigins = collectCfgOrigins(cfg, 'notes');
    const perm = await ensureHostAccess(permOrigins);
    if (!perm.granted) {
      setNoteStatus('尚未授权访问 AI 接口域名，请按提示授权后重试', true);
      promptHostPermission(permOrigins);
      return;
    }
    const genKey = state.hrefKey;
    const genToken = ++notesGenToken;
    const isStale = function () { return genToken !== notesGenToken || state.hrefKey !== genKey; };
    state.notesLoading = true;
    state.notes = '';
    state.shotDescMap = {};
    setNotesButtons();
    updateGenUI(true);
    renderNotesPlaceholder();
    try {
      const activeShots = cfg.useShots !== false
        ? state.shots.filter(function (s) { return s.include !== false; })
        : [];
      let shotDescMap = {};

      // 1) 没写备注的截图，交给视觉模型生成一句画面描述（可选，未配置则跳过）
      const needDesc = hasVisionCfg(cfg)
        ? activeShots.filter(function (s) { return !String(s.caption || '').trim(); })
        : [];
      if (needDesc.length) {
        setNoteStatus('正在让视觉模型读图（0/' + needDesc.length + '）…');
        const found = await describeAll(cfg, needDesc, function (done, total) {
          if (!isStale()) setNoteStatus('正在让视觉模型读图（' + done + '/' + total + '）…');
        }, isStale);
        if (isStale()) return;
        shotDescMap = found || {};
      }

      const shotsBlock = buildShotsBlock(activeShots, shotDescMap);
      const transcript = buildTranscript(state.cues);
      let note;
      if (transcript.length <= 12000) {
        setNoteStatus(activeShots.length
          ? ('AI 正在生成图文笔记（含 ' + activeShots.length + ' 张截图，约 20–90 秒）…')
          : 'AI 正在生成笔记（约 20–90 秒）…');
        note = await callChat(cfg, [
          { role: 'system', content: '你是严谨的视频笔记助手，只依据用户提供的字幕整理，不编造。' },
          { role: 'user', content: buildNotePrompt(cfg.style, cfg.customPrompt, transcript, state.title, false, shotsBlock) },
        ]);
        if (isStale()) return;
      } else {
        const chunks = splitTranscript(state.cues, 9000);
        const summaries = [];
        for (let i = 0; i < chunks.length; i++) {
          setNoteStatus('长视频分段处理中（' + (i + 1) + '/' + chunks.length + '）…');
          const s = await callChat(cfg, [
            { role: 'system', content: '你是视频笔记助手，只依据给定字幕整理，不编造。' },
            {
              role: 'user',
              content: '下面是一个长视频字幕的其中一段（第 ' + (i + 1) + '/' + chunks.length + ' 段），请把它压缩为 5-12 条带时间戳的要点，每条格式为 "- [mm:ss] 要点"，时间必须取自该段字幕里出现的时间戳。只保留实质信息，只输出要点列表，不要其他内容。\n\n' + chunks[i].join('\n'),
            },
          ]);
          if (isStale()) return;
          summaries.push(s);
        }
        setNoteStatus(activeShots.length ? '正在汇总生成带截图的完整笔记…' : '正在汇总生成完整笔记…');
        note = await callChat(cfg, [
          { role: 'system', content: '你是严谨的视频笔记助手，只依据提供的字幕摘要整理，不编造。' },
          { role: 'user', content: buildNotePrompt(cfg.style, cfg.customPrompt, summaries.join('\n\n'), state.title, true, shotsBlock) },
        ]);
        if (isStale()) return;
      }
      if (!note || !note.trim()) throw new Error('AI 返回了空内容');

      let finalNote = note.trim();
      if (activeShots.length) {
        const activeIds = {};
        activeShots.forEach(function (s) { activeIds[s.id] = true; });
        // 去掉模型编造或不存在的截图占位符
        finalNote = finalNote.replace(/!\[[^\]]*\]\(shot:([A-Za-z0-9_-]+)\)/g, function (m, id) {
          return activeIds[id] ? m : '';
        });
        // 模型漏掉的截图，按时间顺序补到文末
        const missing = activeShots.filter(function (s) {
          return finalNote.indexOf('(shot:' + s.id + ')') === -1;
        });
        if (missing.length) {
          missing.sort(function (a, b) { return a.t - b.t; });
          finalNote += '\n\n## 附：截图\n\n' + missing.map(function (s) {
            return '![截图](shot:' + s.id + ')';
          }).join('\n\n') + '\n';
        }
      }
      state.shotDescMap = shotDescMap;
      state.notes = finalNote;
      pushNotesHistory(finalNote, shotDescMap, cfg.style);
      renderNotesContent();
      if (aiBoxEl) aiBoxEl.open = false;
      setNoteStatus('已生成' + (activeShots.length ? '（含 ' + activeShots.length + ' 张截图）' : '') + ' · ' + new Date().toLocaleTimeString() + ' · 已存入历史版本');
    } catch (err) {
      if (isStale()) return;
      // 生成失败时保留上一版笔记与历史，避免丢失已有结果
      const hist = state.notesHist || [];
      if (hist.length) {
        const lastN = hist[hist.length - 1];
        state.notesHistIndex = hist.length - 1;
        state.notes = lastN.md;
        state.shotDescMap = lastN.shotDescMap || {};
        renderNotesContent();
      } else {
        renderNotesPlaceholder();
      }
      setNoteStatus('生成失败：' + (err && err.message ? err.message : String(err)), true);
    } finally {
      if (!isStale()) {
        state.notesLoading = false;
        updateGenUI(false);
      }
    }
  }

  // 一键再整理当前笔记（更精简 / 更详细 / 转问答卡片）：保留截图与时间戳，结果作为新历史版本
  async function rewriteNote(kind) {
    if (state.notesLoading || state.noteEditing || !state.notes) return;
    const mode = NOTE_REWRITE_MODES[kind];
    if (!mode) return;
    const cfg = readCfgFromForm();
    const bad = validateCfg(cfg);
    if (bad) { setNoteStatus(bad, true); return; }
    saveCfg(cfg);
    state.cfg = cfg;
    const origins = collectCfgOrigins(cfg, 'ai');
    const perm = await ensureHostAccess(origins);
    if (!perm.granted) {
      setNoteStatus('尚未授权访问 AI 接口域名，请按提示授权后重试', true);
      promptHostPermission(origins);
      return;
    }
    const runKey = state.hrefKey;
    const token = ++notesGenToken;
    const isStale = function () { return token !== notesGenToken || state.hrefKey !== runKey; };
    const baseNote = state.notes;
    const baseDescMap = Object.assign({}, state.shotDescMap || {});
    const curEntry = (state.notesHist && state.notesHistIndex >= 0) ? state.notesHist[state.notesHistIndex] : null;
    state.notesLoading = true;
    updateGenUI(true);
    genBtn.textContent = '处理中…';
    setNoteStatus(mode.running);
    try {
      const reply = await callChat(cfg, [
        { role: 'system', content: '你是严谨的视频笔记编辑，只能依据给定笔记改写，不得编造笔记中没有的事实、数字或结论；必须保留 [mm:ss] 时间戳与所有 ![..](shot:ID) 截图占位符。' },
        { role: 'user', content: mode.prompt + '\n\n===== 原始笔记 开始 =====\n' + baseNote + '\n===== 原始笔记 结束 =====' },
      ]);
      if (isStale()) return;
      if (!reply || !reply.trim()) throw new Error('AI 返回了空内容');
      let finalNote = reply.trim();
      // 以原笔记中实际包含的截图为准：清掉模型编造的占位符，补齐漏掉的
      const activeShots = (state.shots || []).filter(function (s) {
        return cfg.useShots !== false && s.include !== false && baseNote.indexOf('(shot:' + s.id + ')') !== -1;
      });
      if (activeShots.length) {
        const activeIds = {};
        activeShots.forEach(function (s) { activeIds[s.id] = true; });
        finalNote = finalNote.replace(/!\[[^\]]*\]\(shot:([A-Za-z0-9_-]+)\)/g, function (m, id) {
          return activeIds[id] ? m : '';
        });
        const missing = activeShots.filter(function (s) { return finalNote.indexOf('(shot:' + s.id + ')') === -1; });
        if (missing.length) {
          missing.sort(function (a, b) { return a.t - b.t; });
          finalNote += '\n\n## 附：截图\n\n' + missing.map(function (s) {
            return '![截图](shot:' + s.id + ')';
          }).join('\n\n') + '\n';
        }
      }
      state.notes = finalNote;
      state.shotDescMap = baseDescMap;
      const added = pushNotesHistory(finalNote, baseDescMap, curEntry ? curEntry.style : cfg.style);
      renderNotesContent();
      setNoteStatus((added ? ('已' + mode.verb + '并保存为新版本') : ('已' + mode.verb + '（与最新版本相同）')) + ' · ' + new Date().toLocaleTimeString());
    } catch (err) {
      if (isStale()) return;
      setNoteStatus('处理失败：' + (err && err.message ? err.message : String(err)), true);
      renderNotesContent();
    } finally {
      if (!isStale()) {
        state.notesLoading = false;
        updateGenUI(false);
      }
    }
  }

  async function testConnection() {
    const cfg = readCfgFromForm();
    const bad = validateCfg(cfg);
    if (bad) { setCfgStatus(bad, true); return; }
    const origins = collectCfgOrigins(cfg, 'ai');
    const perm = await ensureHostAccess(origins);
    if (!perm.granted) {
      setCfgStatus('尚未授权访问接口域名，请按提示授权后重试', true);
      promptHostPermission(origins);
      return;
    }
    cfgTestBtn.disabled = true;
    setCfgStatus('测试中…');
    try {
      const reply = await callChat(cfg, [{ role: 'user', content: '请只回复：OK' }], 60000);
      setCfgStatus('连接成功：' + reply.slice(0, 30));
    } catch (err) {
      setCfgStatus('连接失败：' + (err && err.message ? err.message : String(err)), true);
    } finally {
      cfgTestBtn.disabled = false;
    }
  }

  /* ============================================================
   * 面板 / Tab
   * ============================================================ */
  function syncOnboard() {
    if (!onboardEl) return;
    const show = !state.privacyAccepted && !panelEl.classList.contains('hidden');
    onboardEl.classList.toggle('hidden', !show);
  }

  function setPanelOpen(open, silent) {
    panelEl.classList.toggle('hidden', !open);
    fabEl.classList.toggle('hidden', open);
    syncOnboard();
    if (!silent) {
      panelPref = open ? '1' : '0';
      const obj = {};
      obj[PANEL_KEY] = panelPref;
      storageSet(obj);
    }
    if (open) {
      const i = state.activeIndex;
      if (i >= 0 && cueEls[i] && followChk.checked && state.tab === 'subs') keepVisible(cueEls[i]);
    }
  }

  function switchTab(tab) {
    state.tab = tab === 'notes' ? 'notes' : (tab === 'shots' ? 'shots' : 'subs');
    tabBtns.forEach(function (b) { b.classList.toggle('active', b.dataset.tab === state.tab); });
    viewSubsEl.classList.toggle('hidden', state.tab !== 'subs');
    viewShotsEl.classList.toggle('hidden', state.tab !== 'shots');
    viewNotesEl.classList.toggle('hidden', state.tab !== 'notes');
    if (state.tab === 'subs') {
      const i = state.activeIndex;
      if (i >= 0 && cueEls[i] && followChk.checked) keepVisible(cueEls[i]);
    }
  }

  /* ============================================================
   * 事件绑定
   * ============================================================ */
  fabEl.addEventListener('click', function () { setPanelOpen(true); });
  closeBtn.addEventListener('click', function () { setPanelOpen(false); });

  if (onboardAgreeBtn) {
    onboardAgreeBtn.addEventListener('click', function () {
      state.privacyAccepted = true;
      const obj = {};
      obj[PRIVACY_KEY] = '1';
      storageSet(obj);
      syncOnboard();
    });
  }
  if (onboardDeclineBtn) {
    onboardDeclineBtn.addEventListener('click', function () { setPanelOpen(false); });
  }
  if (onboardPrivacyBtn) {
    onboardPrivacyBtn.addEventListener('click', function () { openOptionsPageFromPanel(); });
  }
  if (openOptionsBtn) {
    openOptionsBtn.addEventListener('click', function () { openOptionsPageFromPanel(); });
  }
  if (modalCancelEl) modalCancelEl.addEventListener('click', function () { closeModal(false); });
  if (modalConfirmEl) modalConfirmEl.addEventListener('click', function () { closeModal(true); });

  tabBtns.forEach(function (btn) {
    btn.addEventListener('click', function () { switchTab(btn.dataset.tab); });
  });

  quickShotBtn.addEventListener('click', function () { captureShot(); });
  if (clearShotsBtn) clearShotsBtn.addEventListener('click', function () { clearShots(); });
  if (asrBtn) asrBtn.addEventListener('click', function () {
    if (state.asrRunning) cancelAsr();
    else startAsr();
  });

  trackSelEl.addEventListener('change', function () {
    const idx = parseInt(trackSelEl.value, 10);
    if (isFinite(idx)) loadTrack(idx);
  });

  subSearchEl.addEventListener('input', function () {
    state.query = subSearchEl.value.trim().toLowerCase();
    applyFilter();
  });

  subListEl.addEventListener('click', function (e) {
    const target = e.target;
    if (!target || !target.closest) return;
    const cta = target.closest('.asr-cta');
    if (cta) {
      if (!cta.disabled) startAsr();
      return;
    }
    const thumb = target.closest('.cue-shot-thumb');
    if (thumb && thumb.dataset.shotId) {
      const s = findShot(thumb.dataset.shotId);
      if (s) { seek(s.t + 0.02); return; }
    }
    const editBtn = target.closest('.cue-edit');
    if (editBtn) {
      const row = editBtn.closest('.cue');
      const idx = row ? parseInt(row.dataset.i, 10) : -1;
      if (idx >= 0) startEditCue(idx);
      return;
    }
    const el = target.closest('.cue');
    if (!el) return;
    const i = parseInt(el.dataset.i, 10);
    const c = state.cues[i];
    if (c) seek(c.from + 0.02);
  });

  subListEl.addEventListener('dblclick', function (e) {
    const target = e.target;
    if (!target || !target.closest) return;
    if (target.closest('.cue-edit, .cue-shot-thumb, textarea, .asr-cta')) return;
    const row = target.closest('.cue');
    if (!row) return;
    const idx = parseInt(row.dataset.i, 10);
    if (idx >= 0) startEditCue(idx);
  });

  shotListEl.addEventListener('input', function (e) {
    const ta = e.target;
    if (!ta || !ta.classList || !ta.classList.contains('shot-caption')) return;
    const card = ta.closest('.shot-card');
    const shot = card ? findShot(card.dataset.id) : null;
    if (shot) shot.caption = ta.value;
  });

  shotListEl.addEventListener('change', function (e) {
    const t = e.target;
    if (!t || !t.closest) return;
    const card = t.closest('.shot-card');
    const shot = card ? findShot(card.dataset.id) : null;
    if (!shot) return;
    if (t.classList.contains('shot-inc-chk')) {
      shot.include = !!t.checked;
      persistShots();
      if (state.notes) renderNotesContent();
    } else if (t.classList.contains('shot-caption')) {
      shot.caption = t.value;
      persistShots();
      if (state.notes) renderNotesContent();
    }
  });

  shotListEl.addEventListener('click', function (e) {
    const target = e.target;
    if (!target || !target.closest) return;
    const thumb = target.closest('.shot-thumb, .shot-time');
    if (thumb) {
      const card = thumb.closest('.shot-card');
      const shot = card ? findShot(card.dataset.id) : null;
      if (shot) seek(shot.t + 0.02);
      return;
    }
    const del = target.closest('.shot-del');
    if (del) {
      const card = del.closest('.shot-card');
      if (card) deleteShot(card.dataset.id);
    }
  });

  shadow.addEventListener('click', function (e) {
    const target = e.target;
    if (!target || !target.closest) return;
    const shotNode = target.closest('.shot-fig, figure.shot');
    if (shotNode && notesResultEl.contains(shotNode)) {
      const shot = findShot(shotNode.dataset.shot);
      if (shot) { seek(shot.t + 0.02); return; }
    }
    const tm = target.closest('.tm');
    if (tm) {
      seek(Number(tm.dataset.t) || 0);
      return;
    }
    const exp = target.closest('[data-export]');
    if (exp && !exp.disabled) exportSubs(exp.dataset.export);
  });

  copyAllBtn.addEventListener('click', function () {
    if (!state.cues.length) return;
    copyPlain(state.cues.map(function (c) { return c.content; }).join('\n'), '已复制全部字幕');
  });

  cfgStyleEl.addEventListener('change', function () {
    syncStyleHint();
    // 风格属于「每次生成」的偏好：改完立即记到本机配置，不必再进 AI 设置点保存
    saveStylePromptCfg();
  });

  cfgPromptEl.addEventListener('input', function () {
    if (cfgAutoSaveTimer) clearTimeout(cfgAutoSaveTimer);
    cfgAutoSaveTimer = setTimeout(function () { saveStylePromptCfg(); }, 350);
  });

  cfgVModelEl.addEventListener('input', function () {
    vFieldsWrapEl.style.display = cfgVModelEl.value.trim() ? '' : 'none';
  });

  if (cfgProviderEl) {
    cfgProviderEl.addEventListener('change', function () { applyAiPreset(cfgProviderEl.value); });
  }
  if (cfgBaseEl) cfgBaseEl.addEventListener('input', syncAiProviderFromForm);
  if (cfgAsrPresetEl) {
    cfgAsrPresetEl.addEventListener('change', function () { applyAsrPreset(cfgAsrPresetEl.value); });
  }
  if (cfgAsrBaseEl) cfgAsrBaseEl.addEventListener('input', syncAsrPresetFromForm);

  if (cfgAsrTypeEl) {
    cfgAsrTypeEl.addEventListener('change', function () {
      if (cfgAsrTypeEl.value === 'deepseek') {
        const curBase = cfgAsrBaseEl.value.trim();
        if (!curBase || /groq|openai|siliconflow|localhost|127\.0\.0\.1/i.test(curBase)) {
          cfgAsrBaseEl.value = 'https://api.deepseek.com';
        }
        // 转写 Key 为空时，顺手复用上面填的 DeepSeek Key
        if (!cfgAsrKeyEl.value.trim() && cfgKeyEl.value.trim()) cfgAsrKeyEl.value = cfgKeyEl.value.trim();
      } else if (/^https?:\/\/api\.deepseek\.com(\/v1)?\/?$/i.test(cfgAsrBaseEl.value.trim())) {
        // 从 DeepSeek 切回 Whisper：清掉 DeepSeek 地址，避免误连 /audio/transcriptions
        cfgAsrBaseEl.value = '';
      }
      syncAsrTypeUi();
    });
  }

  cfgSaveBtn.addEventListener('click', async function () {
    const cfg = readCfgFromForm();
    saveCfg(cfg);
    state.cfg = cfg;
    // 保存时一次性合并申请当前配置涉及的全部接口域名（AI / 视觉 / 转写），后续测试、生成、转写不再逐个弹授权
    const origins = collectCfgOrigins(cfg, 'all');
    if (!origins.length) { setCfgStatus('已保存到本机'); return; }
    setCfgStatus('已保存，正在确认接口域名授权…');
    const perm = await ensureHostAccess(origins);
    if (perm.granted) {
      setCfgStatus('已保存到本机，接口域名已授权');
    } else {
      setCfgStatus('已保存到本机；接口域名尚未授权，请按提示完成授权', true);
      promptHostPermission(origins);
    }
  });

  cfgTestBtn.addEventListener('click', function () { testConnection(); });

  genBtn.addEventListener('click', function () { generateNotes(); });

  if (noteHistoryEl) {
    noteHistoryEl.addEventListener('change', function () {
      const idx = parseInt(noteHistoryEl.value, 10);
      if (isFinite(idx)) applyNotesHistoryIndex(idx);
    });
  }

  copyMdBtn.addEventListener('click', function () {
    if (!state.notes) return;
    const lookup = makeShotLookup(state.shotDescMap);
    copyPlain(mdForCopy(state.notes, lookup), '已复制 Markdown 文本');
    setNoteStatus('已复制 Markdown 文本（不含图片数据；含图请用「下载 .md」或「下载 HTML」）');
  });

  dlMdBtn.addEventListener('click', function () {
    if (!state.notes) return;
    const title = state.title || 'bilibili';
    const lookup = makeShotLookup(state.shotDescMap);
    const body = mdWithEmbeddedImages(state.notes, lookup);
    const md = '# ' + title + ' · 视频笔记\n\n> 来源：' + location.href.split('#')[0] +
      '\n> 生成时间：' + new Date().toLocaleString() + '\n\n' + body + '\n';
    const name = safeName(title) + '_笔记.md';
    downloadText(name, md, 'text/markdown');
    setNoteStatus('已下载 ' + name + '（截图已以 base64 内嵌）');
  });

  dlHtmlBtn.addEventListener('click', function () {
    if (!state.notes) return;
    downloadNotesHtml(state.notes, makeShotLookup(state.shotDescMap), '图文笔记');
  });

  plainHtmlBtn.addEventListener('click', function () {
    const md = buildPlainNoteMd();
    if (!md) { setNoteStatus('还没有字幕或截图，无法导出图文稿', true); return; }
    downloadNotesHtml(md, makeShotLookup({}), '图文稿');
  });

  if (editNoteBtn) editNoteBtn.addEventListener('click', function () { openNoteEditor(); });
  if (noteEditSaveBtn) noteEditSaveBtn.addEventListener('click', function () { saveNoteEditor(); });
  if (noteEditCancelBtn) noteEditCancelBtn.addEventListener('click', function () { closeNoteEditor(); });
  if (noteEditorEl) {
    noteEditorEl.addEventListener('keydown', function (ev) {
      if (ev.isComposing || ev.keyCode === 229) return;
      if ((ev.ctrlKey || ev.metaKey) && ev.key === 'Enter') { ev.preventDefault(); saveNoteEditor(); }
      else if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); closeNoteEditor(); }
    });
  }

  if (rewriteShorterBtn) rewriteShorterBtn.addEventListener('click', function () { rewriteNote('shorter'); });
  if (rewriteDetailBtn) rewriteDetailBtn.addEventListener('click', function () { rewriteNote('detail'); });
  if (rewriteCardsBtn) rewriteCardsBtn.addEventListener('click', function () { rewriteNote('cards'); });

  // 来自 background 的语音转写进度 / 完成 / 错误事件
  try {
    chrome.runtime.onMessage.addListener(function (msg) {
      if (!msg || msg.type !== 'asrEvent') return;
      handleAsrEvent(msg);
    });
  } catch (e) { /* ignore */ }

  // 全局快捷键 Alt+S：截当前帧（全屏时面板不可见，但截图会存入）
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && isModalOpen()) {
      e.preventDefault();
      closeModal(false);
      return;
    }
    if (!(e.altKey && !e.ctrlKey && !e.metaKey && (e.key === 's' || e.key === 'S' || e.code === 'KeyS'))) return;
    if (isModalOpen() || (onboardEl && !onboardEl.classList.contains('hidden'))) return;
    if (!getHrefKey()) return;
    const t = e.target;
    const tag = t && t.tagName ? String(t.tagName).toUpperCase() : '';
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (t && t.isContentEditable)) return;
    e.preventDefault();
    captureShot();
  }, true);

  /* ============================================================
   * 初始化
   * ============================================================ */
  function startWatcher() {
    if (watcherTimer) return;
    watcherTimer = setInterval(function () {
      const key = getHrefKey();
      if (key !== state.hrefKey) {
        if (key) {
          fabEl.style.display = '';
          if (panelPref !== '0' && panelEl.classList.contains('hidden')) setPanelOpen(true, true);
          loadVideo();
        } else {
          state.hrefKey = '';
          fabEl.style.display = 'none';
          setPanelOpen(false, true);
        }
      }
      if (key) {
        const v = getVideo();
        if (v) bindVideo(v);
      }
    }, 800);
  }

  let watcherTimer = null;

  async function bootstrap() {
    initProviderSelects();
    let store = {};
    try { store = await storageGet([CFG_KEY, PANEL_KEY, PRIVACY_KEY]); } catch (e) { store = {}; }
    state.cfg = Object.assign({}, DEFAULT_CFG, store[CFG_KEY] || {});
    state.privacyAccepted = store[PRIVACY_KEY] === '1';
    panelPref = store[PANEL_KEY] === undefined ? null : store[PANEL_KEY];
    applyCfgToForm(state.cfg);
    if (state.cfg.apiKey) aiBoxEl.open = false;

    const key = getHrefKey();
    if (!key) {
      fabEl.style.display = 'none';
      setPanelOpen(false, true);
    } else {
      setPanelOpen(panelPref !== '0', true);
      loadVideo();
    }
    startWatcher();
  }

  bootstrap();
})();
