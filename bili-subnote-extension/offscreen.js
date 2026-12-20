'use strict';

// Offscreen 页面负责整个语音转写任务：下载音频 → 按 MP4 分片重组 → 逐段上传到
// OpenAI Whisper 兼容的 /audio/transcriptions 接口 → 汇总带时间戳的字幕。
// 放在 offscreen 而不是 service worker 里，是为了避免长时间请求被 SW 空闲回收打断。

const cancelledJobs = new Set();

chrome.runtime.onMessage.addListener(function (msg, _sender, sendResponse) {
  if (!msg || msg.target !== 'offscreen') return;
  if (msg.type === 'asrCancel') {
    if (msg.jobId) cancelledJobs.add(msg.jobId);
    sendResponse({ ok: true });
    return;
  }
  if (msg.type !== 'asrRun') return;
  sendResponse({ started: true });
  runAsrJob(msg).catch(function (err) {
    if (err && err.cancelled) return;
    sendEvent(msg, { kind: 'error', error: String((err && err.message) || err || '未知错误') });
  }).finally(function () {
    cancelledJobs.delete(msg.jobId);
  });
});

function checkCancelled(job) {
  if (!job || !cancelledJobs.has(job.jobId)) return;
  const e = new Error('已取消');
  e.cancelled = true;
  throw e;
}

/* ============================================================
 * 断点续传 / 重试 / 取消 辅助
 * ============================================================ */
function storageGetAsync(keys) {
  return new Promise(function (resolve) {
    try {
      chrome.storage.local.get(keys, function (res) {
        void chrome.runtime.lastError;
        resolve(res || {});
      });
    } catch (e) { resolve({}); }
  });
}

function storageSetAsync(obj) {
  return new Promise(function (resolve) {
    try {
      chrome.storage.local.set(obj, function () {
        const err = chrome.runtime.lastError;
        resolve(!err);
      });
    } catch (e) { resolve(false); }
  });
}

function storageRemoveAsync(keys) {
  return new Promise(function (resolve) {
    try {
      if (!chrome.storage.local || typeof chrome.storage.local.remove !== 'function') { resolve(false); return; }
      chrome.storage.local.remove(keys, function () {
        void chrome.runtime.lastError;
        resolve(true);
      });
    } catch (e) { resolve(false); }
  });
}

function partCacheKey(job, index) {
  return 'asr_part_' + (job.resumeKey || ('job_' + job.jobId)) + '_' + index;
}

const RETRY_DELAYS_MS = [1000, 2500];
const MAX_RETRY_WAIT_MS = 10000;

function sleepRetry(job, ms) {
  return new Promise(function (resolve, reject) {
    const started = Date.now();
    const timer = setInterval(function () {
      try {
        checkCancelled(job);
      } catch (e) {
        clearInterval(timer);
        reject(e);
        return;
      }
      if (Date.now() - started >= ms) {
        clearInterval(timer);
        resolve();
      }
    }, Math.min(100, Math.max(20, ms)));
  });
}

function isRetryableStatus(status) {
  return status === 429 || (status >= 500 && status <= 599);
}

function retryAfterMs(resp) {
  try {
    const raw = resp && resp.headers && typeof resp.headers.get === 'function' ? resp.headers.get('retry-after') : null;
    if (raw && /^\d+$/.test(String(raw).trim())) {
      return Math.min(MAX_RETRY_WAIT_MS, Number(String(raw).trim()) * 1000);
    }
  } catch (e) { /* ignore */ }
  return 0;
}

// 发请求并在 网络错误 / 超时 / 429 / 5xx 时按退避自动重试 2 次；401/403/400 等立即失败
async function fetchWithRetry(job, url, buildInit, label) {
  let lastErr = null;
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    checkCancelled(job);
    const ctrl = new AbortController();
    const timer = setTimeout(function () { ctrl.abort(); }, 240000);
    let resp = null;
    let raw = '';
    try {
      const init = Object.assign({}, buildInit(), { signal: ctrl.signal });
      resp = await fetch(url, init);
      raw = await resp.text();
    } catch (e) {
      clearTimeout(timer);
      // 若是用户取消导致的中断，直接抛出取消；否则按超时/网络错误重试
      try { checkCancelled(job); } catch (ce) { throw ce; }
      const isAbort = e && e.name === 'AbortError';
      lastErr = new Error(label + '请求失败：' + (isAbort ? '超时' : ((e && e.message) || e)));
      if (attempt < RETRY_DELAYS_MS.length) {
        sendEvent(job, { kind: 'progress', text: label + '请求失败，' + Math.round(RETRY_DELAYS_MS[attempt] / 1000) + ' 秒后重试（' + (attempt + 1) + '/' + RETRY_DELAYS_MS.length + '）…' });
        await sleepRetry(job, RETRY_DELAYS_MS[attempt]);
        continue;
      }
      throw lastErr;
    } finally {
      clearTimeout(timer);
    }

    if (resp.status >= 200 && resp.status < 300) return { r: resp, raw: raw };

    const msg = apiErrorText(raw);
    lastErr = new Error(label + '（HTTP ' + resp.status + '）：' + msg);
    lastErr.status = resp.status;
    if (isRetryableStatus(resp.status) && attempt < RETRY_DELAYS_MS.length) {
      const wait = (resp.status === 429 && retryAfterMs(resp)) || RETRY_DELAYS_MS[attempt];
      sendEvent(job, {
        kind: 'progress',
        text: label + '暂时不可用（HTTP ' + resp.status + '），' + Math.max(1, Math.round(wait / 1000)) + ' 秒后重试（' + (attempt + 1) + '/' + RETRY_DELAYS_MS.length + '）…',
      });
      await sleepRetry(job, wait);
      continue;
    }
    throw lastErr;
  }
  throw lastErr || new Error(label + '请求失败');
}

function partFailureMessage(partNo, planned, done, err) {
  let msg = '第 ' + partNo + '/' + planned + ' 段转写失败：' + ((err && err.message) || err);
  if (done > 0) {
    msg += '。已完成 ' + done + '/' + planned + ' 段并保留缓存，下次点「转写」将从断点继续';
  }
  return msg;
}

function sendEvent(job, payload) {
  payload.target = 'background';
  payload.type = 'asrEvent';
  payload.jobId = job.jobId;
  payload.tabId = job.tabId;
  try {
    const p = chrome.runtime.sendMessage(payload);
    if (p && typeof p.catch === 'function') p.catch(function () { /* 页面可能已关闭 */ });
  } catch (e) { /* ignore */ }
}

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function apiErrorText(raw) {
  const s = String(raw || '').trim();
  try {
    const j = JSON.parse(s);
    if (j && j.error) return typeof j.error === 'string' ? j.error : (j.error.message || JSON.stringify(j.error));
    if (j && j.message) return j.message;
    if (j && j.detail) return typeof j.detail === 'string' ? j.detail : JSON.stringify(j.detail);
  } catch (e) { /* ignore */ }
  return s.slice(0, 200) || '接口返回错误';
}

function transcriptionEndpoint(baseUrl) {
  let b = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!/\/audio\/transcriptions$/i.test(b)) b += '/audio/transcriptions';
  return b;
}

/* ============================================================
 * DeepSeek 语音识别（POST /v1/tools/asr）
 * 限制：16 位 PCM WAV / Ogg Opus，≤ 8 MiB、≤ 120 秒，一次返回整段文本（无句级时间戳）。
 * 做法：浏览器内把每个 fMP4 音频段解码为 16k 单声道 PCM，切成约 60 秒 WAV 上传，
 *      拿到文本后由 asr.js 按句长把时间估算到每句。
 * ============================================================ */
const DEEPSEEK_SEG_SEC = 60;

function deepseekAsrEndpoint(baseUrl) {
  let b = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (/\/tools\/asr$/i.test(b)) return b;
  if (/\/v1$/i.test(b)) return b + '/tools/asr';
  return b + '/v1/tools/asr';
}

function partsToArrayBuffer(parts) {
  let total = 0;
  for (let i = 0; i < parts.length; i++) total += parts[i].length;
  const out = new Uint8Array(total);
  let off = 0;
  for (let i = 0; i < parts.length; i++) { out.set(parts[i], off); off += parts[i].length; }
  return out.buffer;
}

function writeAscii(dv, offset, str) {
  for (let i = 0; i < str.length; i++) dv.setUint8(offset + i, str.charCodeAt(i));
}

// Float32 PCM 的 [start, end) 区间 → 16 位单声道 WAV Blob
function encodeWav16Blob(samples, start, end, sampleRate) {
  const n = Math.max(0, end - start);
  const buf = new ArrayBuffer(44 + n * 2);
  const dv = new DataView(buf);
  writeAscii(dv, 0, 'RIFF');
  dv.setUint32(4, 36 + n * 2, true);
  writeAscii(dv, 8, 'WAVE');
  writeAscii(dv, 12, 'fmt ');
  dv.setUint32(16, 16, true);      // fmt chunk size
  dv.setUint16(20, 1, true);       // PCM
  dv.setUint16(22, 1, true);       // mono
  dv.setUint32(24, sampleRate, true);
  dv.setUint32(28, sampleRate * 2, true); // byte rate
  dv.setUint16(32, 2, true);       // block align
  dv.setUint16(34, 16, true);      // bits per sample
  writeAscii(dv, 36, 'data');
  dv.setUint32(40, n * 2, true);
  let p = 44;
  for (let i = start; i < end; i++) {
    let s = samples[i];
    if (!(s === s)) s = 0; // NaN → 0
    if (s > 1) s = 1; else if (s < -1) s = -1;
    dv.setInt16(p, s < 0 ? Math.round(s * 32768) : Math.round(s * 32767), true);
    p += 2;
  }
  return new Blob([buf], { type: 'audio/wav' });
}

// 用 OfflineAudioContext(16000Hz) 解码 fMP4/AAC 片段 → 单声道 Float32 PCM（取第 0 声道；DeepSeek 只识别左声道）
async function decodeToMonoPcm(arrayBuffer) {
  const OAC = self.OfflineAudioContext || self.webkitOfflineAudioContext;
  if (!OAC) throw new Error('当前浏览器不支持 OfflineAudioContext，无法把音频转成 DeepSeek 需要的 WAV');
  let ctx;
  try { ctx = new OAC(2, 1, 16000); } catch (e) { ctx = new OAC(1, 1, 16000); }
  const decoded = await new Promise(function (resolve, reject) {
    let settled = false;
    function ok(b) { if (!settled) { settled = true; resolve(b); } }
    function fail(e) {
      if (!settled) {
        settled = true;
        reject(new Error('浏览器解码音频失败：' + ((e && e.message) || e || '未知错误')));
      }
    }
    try {
      const p = ctx.decodeAudioData(arrayBuffer, ok, fail);
      if (p && typeof p.then === 'function') p.then(ok, fail);
    } catch (e) { fail(e); }
  });
  const sr = Number(decoded.sampleRate) || 16000;
  if ([8000, 16000, 22050, 24000, 32000, 44100, 48000].indexOf(sr) === -1) {
    throw new Error('解码后的采样率不在 DeepSeek 支持范围：' + sr);
  }
  if (!decoded.length) return { mono: new Float32Array(0), sampleRate: sr, length: 0 };
  return { mono: decoded.getChannelData(0), sampleRate: sr, length: decoded.length };
}

async function transcribeDeepSeek(job, cfg, blob, filename) {
  const url = deepseekAsrEndpoint(cfg.baseUrl);
  const headers = {};
  if (cfg.apiKey) headers.Authorization = 'Bearer ' + cfg.apiKey;

  const res = await fetchWithRetry(job, url, function () {
    const fd = new FormData();
    fd.append('file', blob, filename);
    return { method: 'POST', headers: headers, body: fd };
  }, 'DeepSeek ASR');
  const raw = res.raw;
  let j = null;
  try { j = JSON.parse(raw); } catch (e) { j = null; }
  if (!j || typeof j !== 'object') throw new Error('DeepSeek ASR 返回不是 JSON：' + String(raw || '').slice(0, 120));
  if (j.error) throw new Error('DeepSeek ASR 错误：' + apiErrorText(raw));
  return typeof j.text === 'string' ? j.text.trim() : '';
}

async function runDeepSeekJob(job, cfg, parsed) {
  const chunks = parsed.chunks;
  let planned = 0;
  chunks.forEach(function (c) {
    const d = Number(c.duration) || DEEPSEEK_SEG_SEC;
    planned += Math.max(1, Math.ceil(d / DEEPSEEK_SEG_SEC - 0.001));
  });
  if (!planned) planned = 1;

  // 断点续传：每完成一段立即缓存（按 resumeKey + 段号），失败/取消后再次转写自动复用
  const plannedKeys = [];
  for (let k = 1; k <= planned; k++) plannedKeys.push(partCacheKey(job, k));
  const cacheStore = await storageGetAsync(plannedKeys);
  let reused = 0;
  for (let k = 0; k < plannedKeys.length; k++) {
    const hit = cacheStore[plannedKeys[k]];
    if (hit && Array.isArray(hit.cues)) reused++;
  }
  if (reused > 0) {
    sendEvent(job, { kind: 'progress', text: '已找到 ' + reused + '/' + planned + ' 段缓存，将从断点继续…' });
  }

  const allCues = [];
  let partNo = 0;
  let done = 0;
  for (let ci = 0; ci < chunks.length; ci++) {
    checkCancelled(job);
    const c = chunks[ci];
    sendEvent(job, { kind: 'progress', text: '正在本机解码音频并转 WAV（' + (ci + 1) + '/' + chunks.length + '）…' });
    const pcm = await decodeToMonoPcm(partsToArrayBuffer(c.parts));
    checkCancelled(job);
    if (!pcm.length) continue;

    const sr = pcm.sampleRate;
    const step = DEEPSEEK_SEG_SEC * sr;
    for (let start = 0; start < pcm.length; start += step) {
      checkCancelled(job);
      const end = Math.min(pcm.length, start + step);
      const segStartSec = (c.offset || 0) + start / sr;
      const segEndSec = (c.offset || 0) + end / sr;
      partNo++;
      const key = partCacheKey(job, partNo);
      const cached = cacheStore[key];
      if (cached && Array.isArray(cached.cues)) {
        cached.cues.forEach(function (q) { allCues.push(q); });
        done++;
        sendEvent(job, { kind: 'progress', text: '第 ' + partNo + '/' + planned + ' 段已有缓存，跳过（已完成 ' + done + '/' + planned + '，复用 ' + reused + ' 段）…' });
        continue;
      }
      sendEvent(job, {
        kind: 'progress',
        text: '正在转写第 ' + partNo + '/' + planned + ' 段（DeepSeek，约 ' + Math.round((end - start) / sr) + ' 秒）…',
      });
      const wav = encodeWav16Blob(pcm.mono, start, end, sr);
      let text = '';
      try {
        text = await transcribeDeepSeek(job, cfg, wav, 'part_' + partNo + '.wav');
      } catch (e) {
        if (e && e.cancelled) throw e;
        throw new Error(partFailureMessage(partNo, planned, done, e));
      }
      checkCancelled(job);
      const cues = text ? self.BiliAsr.splitTextToCues(text, segStartSec, segEndSec) : [];
      const payload = {};
      payload[key] = { cues: cues, ts: Date.now() };
      await storageSetAsync(payload);
      cacheStore[key] = { cues: cues };
      cues.forEach(function (q) { allCues.push(q); });
      done++;
      if (planned > 1) sendEvent(job, { kind: 'progress', text: '已完成 ' + done + '/' + planned + ' 段…' });
    }
  }

  // 全部完成：清理分段缓存（保留最终字幕缓存 asr_cues_*）
  await storageRemoveAsync(plannedKeys);
  allCues.sort(function (a, b) { return a.from - b.from; });
  if (!allCues.length) throw new Error('转写完成，但没有识别到有效内容');
  sendEvent(job, { kind: 'done', cues: allCues });
}

function hostOfUrl(raw) {
  try { return new URL(String(raw)).host || '未知线路'; } catch (e) { return '未知线路'; }
}

async function downloadAudio(urls, job) {
  const attempts = [];
  let lastErr = null;
  for (let i = 0; i < urls.length; i++) {
    let timer = null;
    const host = hostOfUrl(urls[i]);
    try {
      if (i === 0) {
        sendEvent(job, { kind: 'progress', text: '正在下载音频（' + host + '）…' });
      } else {
        const prev = attempts[attempts.length - 1];
        const prevDesc = prev ? (prev.status ? '返回 HTTP ' + prev.status : (prev.reason || '失败')) : '失败';
        sendEvent(job, {
          kind: 'progress',
          text: '线路 ' + i + '（' + (prev ? prev.host : '') + '）' + prevDesc +
            '，正在尝试备用线路 ' + (i + 1) + '/' + urls.length + '（' + host + '）…',
        });
      }
      const ctrl = new AbortController();
      timer = setTimeout(function () { ctrl.abort(); }, 240000);
      const r = await fetch(urls[i], { method: 'GET', signal: ctrl.signal, credentials: 'omit' });
      const finalHost = r && r.url ? hostOfUrl(r.url) : '';
      if (!r.ok) {
        const status = Number(r.status) || 0;
        lastErr = new Error('HTTP ' + status);
        attempts.push({ host: host, finalHost: finalHost, status: status, reason: 'HTTP ' + status });
        continue;
      }
      const buf = await r.arrayBuffer();
      if (!buf || buf.byteLength < 200) {
        lastErr = new Error('音频文件为空');
        attempts.push({ host: host, finalHost: finalHost, status: r.status || 0, reason: '音频文件为空' });
        continue;
      }
      return buf;
    } catch (e) {
      const reason = e && e.name === 'AbortError' ? '下载超时' : ((e && e.message) || '下载失败');
      lastErr = new Error(reason);
      attempts.push({ host: host, finalHost: '', status: 0, reason: reason });
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  // 只记录/展示 host，不输出带签名的完整 URL
  try { console.warn('[asr] 音频下载失败', attempts); } catch (e) { /* ignore */ }
  const detail = attempts.map(function (a) {
    const h = a.finalHost && a.finalHost !== a.host ? (a.host + '→' + a.finalHost) : a.host;
    return h + '：' + (a.status ? 'HTTP ' + a.status : (a.reason || '失败'));
  }).join('；');
  const all403 = attempts.length > 0 && attempts.every(function (a) { return a.status === 403; });
  if (all403) {
    throw new Error('音频下载失败：所有线路均返回 HTTP 403（B 站 CDN 拒绝了请求，通常是 Referer 校验未通过）。请确认扩展已更新到 1.2.1 并在 edge://extensions 重新加载后重试。线路：' + detail);
  }
  throw new Error('音频下载失败：' + ((lastErr && lastErr.message) || '所有线路都不可用') + (detail ? '。线路：' + detail : ''));
}

function toAbsoluteCues(cues, offsetSec, chunkDurSec) {
  const maxEnd = offsetSec + (chunkDurSec > 0 ? chunkDurSec + 0.6 : 1e9);
  const out = [];
  cues.forEach(function (c) {
    const relFrom = Math.max(0, Number(c.from) || 0);
    const relTo = Math.max(relFrom + 0.2, Number(c.to) || 0);
    let from = offsetSec + relFrom;
    let to = offsetSec + relTo;
    if (from >= maxEnd) return;
    if (to > maxEnd) to = maxEnd;
    if (to <= from) to = from + 0.5;
    const content = String(c.content || '').replace(/\s+/g, ' ').trim();
    if (content && to > from) out.push({ from: round2(from), to: round2(to), content: content });
  });
  return out;
}

async function transcribeChunk(job, cfg, blob, filename, offsetSec, chunkDurSec) {
  const url = transcriptionEndpoint(cfg.baseUrl);
  const headers = {};
  if (cfg.apiKey) headers.Authorization = 'Bearer ' + cfg.apiKey;
  const lang = String(cfg.language || '').trim();
  const langOk = !!lang && lang.toLowerCase() !== 'auto';

  // 依次尝试：带时间戳的 verbose_json → 普通 verbose_json → SRT 文本
  const attempts = [
    { format: 'verbose_json', gran: true },
    { format: 'verbose_json', gran: false },
    { format: 'srt', gran: false },
  ];

  let fallbackText = '';
  let lastErr = null;

  for (let a = 0; a < attempts.length; a++) {
    const att = attempts[a];
    let res;
    try {
      res = await fetchWithRetry(job, url, function () {
        const fd = new FormData();
        fd.append('file', blob, filename);
        fd.append('model', cfg.model);
        fd.append('response_format', att.format);
        if (langOk) fd.append('language', lang);
        if (att.gran) fd.append('timestamp_granularities[]', 'segment');
        return { method: 'POST', headers: headers, body: fd };
      }, '转写接口');
    } catch (e) {
      lastErr = e;
      // 400/415/422 可能是参数或 response_format 不被支持，换下一种格式再试；
      // 401/403/404、重试耗尽的 429/5xx、网络错误直接向上抛出
      const st = e && e.status;
      if (st === 400 || st === 415 || st === 422) continue;
      throw e;
    }

    const r = res.r;
    const raw = res.raw;
    const contentType = (r.headers && r.headers.get && r.headers.get('content-type')) || '';

    let j = null;
    try { j = JSON.parse(raw); } catch (e) { j = null; }
    if (j) {
      const parsed = self.BiliAsr.parseVerboseJson(j);
      if (parsed && parsed.cues && parsed.cues.length) {
        return toAbsoluteCues(parsed.cues, offsetSec, chunkDurSec);
      }
      if (parsed && parsed.text) {
        // 接口不支持分段时间戳（例如部分中文 ASR）：整段一条，不再重复请求
        fallbackText = parsed.text;
        break;
      }
      lastErr = new Error('接口返回的 JSON 中没有识别文本');
      continue;
    }

    const srtCues = self.BiliAsr.parseSrt(raw);
    if (srtCues.length) return toAbsoluteCues(srtCues, offsetSec, chunkDurSec);

    if (/text\/plain/i.test(contentType) && raw.trim()) {
      fallbackText = raw.trim();
      break;
    }
    lastErr = new Error('无法解析转写结果：' + String(raw || '').slice(0, 120));
  }

  if (fallbackText) {
    return [{
      from: round2(offsetSec),
      to: round2(offsetSec + Math.max(1, chunkDurSec || 30)),
      content: fallbackText,
    }];
  }
  throw lastErr || new Error('转写接口未返回可用内容');
}

async function runAsrJob(job) {
  const cfg = job.cfg || {};
  const isDs = String(cfg.provider || '').toLowerCase() === 'deepseek';
  if (!Array.isArray(job.urls) || !job.urls.length) throw new Error('缺少音频地址');
  if (!cfg.baseUrl || (!isDs && !cfg.model)) throw new Error('缺少语音转写配置');
  checkCancelled(job);

  const buf = await downloadAudio(job.urls, job);
  checkCancelled(job);
  sendEvent(job, { kind: 'progress', text: '正在解析音频并分段…' });

  const parsed = self.BiliAsr.buildAudioChunks(buf);
  const chunks = parsed.chunks;
  const total = chunks.length;
  if (total === 1 && !chunks[0].duration && job.duration) {
    chunks[0].duration = Number(job.duration) || 0;
  }

  // DeepSeek：本机解码为 WAV，每 60 秒一段上传 /v1/tools/asr（整段文本，时间轴估算）
  if (isDs) {
    await runDeepSeekJob(job, cfg, parsed);
    return;
  }

  // Whisper 兼容：每完成一段立即缓存，失败/取消后重新转写可从断点继续
  const partKeys = [];
  for (let k = 0; k < total; k++) partKeys.push(partCacheKey(job, k));
  const cacheStore = await storageGetAsync(partKeys);
  let reused = 0;
  for (let k = 0; k < total; k++) {
    const hit = cacheStore[partKeys[k]];
    if (hit && Array.isArray(hit.cues)) reused++;
  }
  if (reused > 0) {
    sendEvent(job, { kind: 'progress', text: '已找到 ' + reused + '/' + total + ' 段缓存，将从断点继续…' });
  }

  const allCues = [];
  let done = 0;
  for (let i = 0; i < total; i++) {
    checkCancelled(job);
    const c = chunks[i];
    const pkey = partKeys[i];
    const cached = cacheStore[pkey];
    if (cached && Array.isArray(cached.cues)) {
      cached.cues.forEach(function (q) { allCues.push(q); });
      done++;
      sendEvent(job, { kind: 'progress', text: '第 ' + (i + 1) + '/' + total + ' 段已有缓存，跳过（已完成 ' + done + '/' + total + '，复用 ' + reused + ' 段）…' });
      continue;
    }
    sendEvent(job, {
      kind: 'progress',
      text: total > 1
        ? ('正在转写第 ' + (i + 1) + '/' + total + ' 段（约 ' + Math.round(c.duration || 0) + ' 秒）…')
        : '正在转写音频…',
    });
    const blob = new Blob(c.parts, { type: 'audio/mp4' });
    let partCues;
    try {
      partCues = await transcribeChunk(job, cfg, blob, 'part_' + (i + 1) + '.m4a', c.offset || 0, c.duration || 0);
    } catch (e) {
      if (e && e.cancelled) throw e;
      throw new Error(partFailureMessage(i + 1, total, done, e));
    }
    checkCancelled(job);
    const payload = {};
    payload[pkey] = { cues: partCues, ts: Date.now() };
    await storageSetAsync(payload);
    cacheStore[pkey] = { cues: partCues };
    partCues.forEach(function (q) { allCues.push(q); });
    done++;
    if (total > 1) sendEvent(job, { kind: 'progress', text: '已完成 ' + done + '/' + total + ' 段…' });
  }

  // 全部完成：清理分段缓存（最终字幕后端/内容脚本会缓存到 asr_cues_*）
  await storageRemoveAsync(partKeys);
  allCues.sort(function (a, b) { return a.from - b.from; });
  if (!allCues.length) throw new Error('转写完成，但没有识别到有效内容');
  sendEvent(job, { kind: 'done', cues: allCues });
}
