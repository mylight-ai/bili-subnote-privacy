'use strict';

// 扩展选项页：列出已保存的 AI / 转写接口域名，按域名申请可选主机权限；并展示隐私与权限说明。

const CFG_KEY = 'bili_subnote_ai_cfg_v1';

function originPatternOf(urlStr) {
  try {
    const u = new URL(String(urlStr || '').trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    return u.origin + '/*';
  } catch (e) { return ''; }
}

// manifest 固定授权的本机 HTTP 地址（Ollama / faster-whisper 等），无需按域名申请
function isFixedEndpointUrl(urlStr) {
  try {
    const u = new URL(String(urlStr || '').trim());
    return u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1');
  } catch (e) { return false; }
}

// 从配置里收集需要授权的接口域名（去重；固定授权的 B 站 / localhost 会返回 contains=true，无需手动授权）
function collectEndpoints(cfg) {
  cfg = cfg || {};
  const entries = [];
  function findOrCreate(pattern, url) {
    for (let i = 0; i < entries.length; i++) {
      if (entries[i].pattern === pattern) return entries[i];
    }
    const e = { pattern: pattern, labels: [], url: String(url || '').trim() };
    entries.push(e);
    return e;
  }
  function add(label, url) {
    const pattern = originPatternOf(url);
    if (!pattern) return null;
    const e = findOrCreate(pattern, url);
    if (e.labels.indexOf(label) === -1) e.labels.push(label);
    return e;
  }
  if (cfg.baseUrl) add('文本模型接口', cfg.baseUrl);
  if (cfg.visionModel) {
    if (cfg.visionBaseUrl) add('视觉模型接口', cfg.visionBaseUrl);
    else if (cfg.baseUrl) add('视觉模型接口（复用主接口）', cfg.baseUrl);
  }
  if (cfg.asrBaseUrl) add('语音转写接口', cfg.asrBaseUrl);
  return entries;
}

function applyRowState(row, granted) {
  const ok = !!granted;
  row.classList.toggle('granted', ok);
  const status = row.querySelector('.perm-status');
  const btn = row.querySelector('.perm-grant');
  if (status) {
    status.textContent = ok ? '已授权' : '待授权 — 扩展目前无法访问该域名';
    status.className = 'perm-status ' + (ok ? 'ok' : 'warn');
  }
  if (btn) {
    btn.disabled = ok;
    btn.textContent = ok ? '已授权' : '授权访问';
  }
}

function refreshRow(row, pattern) {
  try {
    chrome.permissions.contains({ origins: [pattern] }, function (granted) {
      void chrome.runtime.lastError;
      applyRowState(row, granted);
    });
  } catch (e) {
    applyRowState(row, false);
  }
}

function renderEntries(entries) {
  const list = document.getElementById('permList');
  const empty = document.getElementById('permEmpty');
  if (!list) return;
  list.innerHTML = '';
  if (!entries || !entries.length) {
    if (empty) empty.classList.remove('hidden');
    return;
  }
  if (empty) empty.classList.add('hidden');

  entries.forEach(function (entry) {
    const row = document.createElement('div');
    row.className = 'perm-row';
    row.dataset.pattern = entry.pattern;

    const info = document.createElement('div');
    info.className = 'perm-info';
    const label = document.createElement('div');
    label.className = 'perm-label';
    label.textContent = entry.labels.join(' / ');
    const origin = document.createElement('div');
    origin.className = 'perm-origin';
    origin.textContent = entry.pattern.replace(/\/\*$/, '');
    const status = document.createElement('div');
    status.className = 'perm-status';
    info.appendChild(label);
    info.appendChild(origin);
    info.appendChild(status);

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn primary perm-grant';
    btn.textContent = '授权访问';
    btn.addEventListener('click', function () {
      if (!chrome.permissions || typeof chrome.permissions.request !== 'function') {
        status.textContent = '当前浏览器不支持在此页面申请授权';
        status.className = 'perm-status bad';
        return;
      }
      btn.disabled = true;
      btn.textContent = '请求中…';
      try {
        chrome.permissions.request({ origins: [entry.pattern] }, function (granted) {
          const err = chrome.runtime.lastError;
          const ok = !!granted && !err;
          applyRowState(row, ok);
          if (!ok) {
            status.textContent = '未授权' + (err ? '：' + (err.message || err) : '（你取消了授权）');
            status.className = 'perm-status bad';
          }
        });
      } catch (e) {
        applyRowState(row, false);
        status.textContent = '请求授权失败：' + String((e && e.message) || e);
        status.className = 'perm-status bad';
      }
    });

    row.appendChild(info);
    row.appendChild(btn);
    list.appendChild(row);
    if (isFixedEndpointUrl(entry.url)) applyRowState(row, true);
    else refreshRow(row, entry.pattern);
  });
}

function load() {
  try {
    chrome.storage.local.get(CFG_KEY, function (res) {
      const err = chrome.runtime && chrome.runtime.lastError;
      if (err) { renderEntries([]); return; }
      const cfg = (res && res[CFG_KEY]) || {};
      renderEntries(collectEndpoints(cfg));
    });
  } catch (e) {
    renderEntries([]);
  }
}

function init() {
  const verEl = document.getElementById('ver');
  if (verEl && typeof chrome !== 'undefined' && chrome.runtime && typeof chrome.runtime.getManifest === 'function') {
    try { verEl.textContent = chrome.runtime.getManifest().version || ''; } catch (e) { /* ignore */ }
  }
  try {
    if (chrome.storage && chrome.storage.onChanged && typeof chrome.storage.onChanged.addListener === 'function') {
      chrome.storage.onChanged.addListener(function (changes, area) {
        if (area === 'local' && changes && changes[CFG_KEY]) load();
      });
    }
  } catch (e) { /* ignore */ }
  load();
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { collectEndpoints: collectEndpoints, originPatternOf: originPatternOf, isFixedEndpointUrl: isFixedEndpointUrl };
}
