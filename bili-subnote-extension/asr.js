'use strict';

// 语音转写纯逻辑库（不依赖 chrome / DOM），可被 offscreen.js 加载，也可在 Node 中单测。
// 主要职责：
// 1) 解析 B 站 DASH 音频（fMP4）：按 sidx 记录的分片时长，把 moof+mdat 重新组合成
//    若干「ftyp+moov+若干分片」的独立 m4a，附上每段在原视频中的起始秒数；
// 2) 解析语音接口返回（verbose_json / SRT / VTT 文本）。

(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.BiliAsr = api;
})(typeof self !== 'undefined' ? self : (typeof window !== 'undefined' ? window : null), function () {
  'use strict';

  const MAX_CHUNK_BYTES = 20 * 1024 * 1024; // 单段上限 20MB（Whisper 类接口通常限制 25MB）
  const TARGET_CHUNK_SEC = 300;             // 目标约 5 分钟一段
  const WHOLE_LIMIT = 24 * 1024 * 1024;     // 无法分段时允许整文件上传的上限

  function scanBoxes(u8) {
    const boxes = [];
    const len = u8.byteLength;
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    let off = 0;
    while (off + 8 <= len) {
      let size = dv.getUint32(off);
      const type = String.fromCharCode(u8[off + 4], u8[off + 5], u8[off + 6], u8[off + 7]);
      let header = 8;
      if (size === 1) {
        if (off + 16 > len) break;
        const hi = dv.getUint32(off + 8);
        const lo = dv.getUint32(off + 12);
        size = hi * 4294967296 + lo;
        header = 16;
      } else if (size === 0) {
        size = len - off;
      }
      if (size < header || off + size > len) break;
      boxes.push({ type: type, start: off, size: size, end: off + size, header: header });
      off += size;
    }
    return boxes;
  }

  function parseSidx(u8, box) {
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    let p = box.start + box.header;
    const version = u8[p];
    p += 4; // version + flags
    p += 4; // reference_ID
    const timescale = dv.getUint32(p); p += 4;
    let earliest = 0;
    if (version === 0) {
      earliest = dv.getUint32(p); p += 4;
      p += 4; // first_offset
    } else {
      earliest = Number(dv.getBigUint64(p)); p += 8;
      p += 8; // first_offset
    }
    p += 2; // reserved
    const count = dv.getUint16(p); p += 2;
    const refs = [];
    for (let i = 0; i < count && p + 12 <= box.end; i++) {
      const refType = (u8[p] >>> 7) & 1;
      const refSize = dv.getUint32(p) & 0x7fffffff;
      const duration = dv.getUint32(p + 4);
      p += 12;
      refs.push({ refType: refType, refSize: refSize, duration: duration });
    }
    return { timescale: timescale, earliest: earliest, refs: refs };
  }

  // 输入 ArrayBuffer / Uint8Array；输出 { chunks:[{index, offset, duration, size, parts}], totalDuration, fragmented }
  // options 仅供测试/调试：{ targetSec, maxBytes, wholeLimit }
  function buildAudioChunks(input, options) {
    const opt = options || {};
    const targetSec = Number(opt.targetSec) > 0 ? Number(opt.targetSec) : TARGET_CHUNK_SEC;
    const maxBytes = Number(opt.maxBytes) > 0 ? Number(opt.maxBytes) : MAX_CHUNK_BYTES;
    const wholeLimit = Number(opt.wholeLimit) > 0 ? Number(opt.wholeLimit) : WHOLE_LIMIT;
    const u8 = input instanceof Uint8Array ? input : new Uint8Array(input);
    const byteLength = u8.byteLength;
    if (!byteLength) throw new Error('音频数据为空');

    const boxes = scanBoxes(u8);
    const initBoxes = boxes.filter(function (b) { return b.type === 'ftyp' || b.type === 'moov'; });
    const sidxBox = boxes.filter(function (b) { return b.type === 'sidx'; })[0];

    const fragments = [];
    let cur = null;
    boxes.forEach(function (b) {
      if (b.type === 'moof') {
        if (cur) fragments.push(cur);
        cur = { start: b.start, end: b.end };
      } else if (cur && b.type === 'mdat') {
        cur.end = b.end;
      } else if (cur) {
        fragments.push(cur);
        cur = null;
      }
    });
    if (cur) fragments.push(cur);

    let sidx = null;
    if (sidxBox) {
      try { sidx = parseSidx(u8, sidxBox); } catch (e) { sidx = null; }
    }

    const hasInit = initBoxes.some(function (b) { return b.type === 'ftyp'; }) &&
      initBoxes.some(function (b) { return b.type === 'moov'; });
    const usable = !!(hasInit && sidx && sidx.timescale > 0 && sidx.refs.length > 0 &&
      sidx.refs.length === fragments.length &&
      sidx.refs.every(function (r) { return !r.refType && r.duration > 0; }));

    if (usable) {
      const timescale = sidx.timescale;
      const starts = [];
      const durations = [];
      let t = sidx.earliest || 0;
      sidx.refs.forEach(function (r) {
        starts.push(t / timescale);
        durations.push(r.duration / timescale);
        t += r.duration;
      });
      const totalDuration = t / timescale;

      const initParts = initBoxes.map(function (b) { return u8.subarray(b.start, b.end); });
      const initBytes = initBoxes.reduce(function (sum, b) { return sum + b.size; }, 0);
      const chunks = [];

      function pushChunk(i0, i1) {
        const parts = initParts.slice();
        let size = initBytes;
        for (let i = i0; i < i1; i++) {
          const f = fragments[i];
          parts.push(u8.subarray(f.start, f.end));
          size += (f.end - f.start);
        }
        const offset = starts[i0];
        const end = i1 < starts.length ? starts[i1] : totalDuration;
        chunks.push({
          index: chunks.length,
          offset: Math.round(offset * 1000) / 1000,
          duration: Math.round(Math.max(0.01, end - offset) * 1000) / 1000,
          size: size,
          parts: parts,
        });
      }

      let groupStart = 0;
      let groupBytes = initBytes;
      for (let i = 0; i < fragments.length; i++) {
        const f = fragments[i];
        const fragBytes = f.end - f.start;
        if (i > groupStart) {
          const durIfAdd = (starts[i] + durations[i]) - starts[groupStart];
          if (durIfAdd > targetSec || groupBytes + fragBytes > maxBytes) {
            pushChunk(groupStart, i);
            groupStart = i;
            groupBytes = initBytes;
          }
        }
        groupBytes += fragBytes;
      }
      pushChunk(groupStart, fragments.length);

      if (chunks.length > 80) throw new Error('视频音频过长（超过 80 段），暂不支持一次转写');
      return { chunks: chunks, totalDuration: totalDuration, fragmented: true };
    }

    // 无法解析分片：整文件作为一段（仅限 ≤ 24MB）
    if (byteLength <= wholeLimit) {
      return {
        chunks: [{ index: 0, offset: 0, duration: 0, size: byteLength, parts: [u8] }],
        totalDuration: 0,
        fragmented: false,
      };
    }
    throw new Error('音频封装无法分段（缺少 sidx 或 moof 分片），且文件超过 24MB');
  }

  function srtTimeToSec(s) {
    const parts = String(s).replace(',', '.').split(':').map(Number);
    let sec = 0;
    if (parts.length === 3) sec = (parts[0] || 0) * 3600 + (parts[1] || 0) * 60 + (parts[2] || 0);
    else if (parts.length === 2) sec = (parts[0] || 0) * 60 + (parts[1] || 0);
    else sec = parts[0] || 0;
    return isFinite(sec) ? sec : 0;
  }

  // 兼容 SRT 与 WebVTT 文本
  function parseSrt(text) {
    const cues = [];
    const blocks = String(text || '').replace(/\r\n?/g, '\n').split(/\n{2,}/);
    blocks.forEach(function (blk) {
      const lines = blk.split('\n').map(function (s) { return s.trim(); }).filter(Boolean);
      if (!lines.length) return;
      const ti = lines.findIndex(function (l) { return l.indexOf('-->') !== -1; });
      if (ti < 0) return;
      const m = lines[ti].match(/(\d{1,2}:\d{2}(?::\d{2})?(?:[.,]\d{1,3})?)\s*-->\s*(\d{1,2}:\d{2}(?::\d{2})?(?:[.,]\d{1,3})?)/);
      if (!m) return;
      const from = srtTimeToSec(m[1]);
      const to = srtTimeToSec(m[2]);
      const content = lines.slice(ti + 1).join(' ').replace(/<[^>]+>/g, '').trim();
      if (content) cues.push({ from: from, to: to, content: content });
    });
    return cues;
  }

  // verbose_json：优先 segments（带 start/end），否则返回整段 text
  function parseVerboseJson(j) {
    if (!j || typeof j !== 'object') return null;
    if (Array.isArray(j.segments) && j.segments.length) {
      const cues = j.segments.map(function (s) {
        return {
          from: Number(s && s.start),
          to: Number(s && s.end),
          content: String((s && s.text) || '').trim(),
        };
      }).filter(function (c) { return c.content && isFinite(c.from) && isFinite(c.to); });
      if (cues.length) return { cues: cues, text: cues.map(function (c) { return c.content; }).join(' ') };
    }
    if (typeof j.text === 'string' && j.text.trim()) return { cues: null, text: j.text.trim() };
    return null;
  }

  // DeepSeek ASR 只返回整段文本，没有句级时间戳：
  // 按句末标点拆句，再按各句“有效字重”把 [startSec, endSec] 按比例分给每句（估算时间轴）。
  function roundSec2(n) {
    return Math.round((Number(n) || 0) * 100) / 100;
  }

  function charWeight(ch) {
    if (/[\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(ch)) return 1;
    if (/[A-Za-z0-9]/.test(ch)) return 0.45;
    return 0;
  }

  function textWeight(s) {
    let w = 0;
    for (let i = 0; i < s.length; i++) w += charWeight(s.charAt(i));
    return w;
  }

  function splitSentences(text) {
    const s = String(text || '').replace(/\s+/g, ' ').trim();
    if (!s) return [];
    const parts = [];
    let buf = '';
    for (let i = 0; i < s.length; i++) {
      const ch = s.charAt(i);
      buf += ch;
      let cut = false;
      if ('。！？!?；;…'.indexOf(ch) !== -1) cut = true;
      else if (ch === '.') {
        const next = s.charAt(i + 1);
        if (i + 1 >= s.length || next === ' ') cut = true;
      }
      if (cut) {
        const t = buf.trim();
        if (t) parts.push(t);
        buf = '';
      }
    }
    if (buf.trim()) parts.push(buf.trim());
    // 过短碎片（如 "好。"）并入前一句，避免出现极短字幕
    const merged = [];
    for (let i = 0; i < parts.length; i++) {
      const seg = parts[i];
      if (textWeight(seg) < 1.5 && merged.length) merged[merged.length - 1] += ' ' + seg;
      else merged.push(seg);
    }
    return merged;
  }

  function splitTextToCues(text, startSec, endSec) {
    const sentences = splitSentences(text);
    if (!sentences.length) return [];
    const start = Math.max(0, Number(startSec) || 0);
    const end = Math.max(start + 0.5, Number(endSec) || 0);
    const weights = sentences.map(function (s) { return Math.max(0.6, textWeight(s)); });
    const total = weights.reduce(function (a, b) { return a + b; }, 0) || sentences.length;
    const span = end - start;
    const cues = [];
    let cursor = start;
    for (let i = 0; i < sentences.length; i++) {
      let next = i === sentences.length - 1 ? end : cursor + span * weights[i] / total;
      if (next <= cursor + 0.2) next = Math.min(end, cursor + 0.4);
      if (next > end) next = end;
      if (next > cursor) cues.push({ from: roundSec2(cursor), to: roundSec2(next), content: sentences[i] });
      cursor = next;
    }
    return cues.filter(function (c) { return c.content && c.to > c.from; });
  }

  return {
    MAX_CHUNK_BYTES: MAX_CHUNK_BYTES,
    TARGET_CHUNK_SEC: TARGET_CHUNK_SEC,
    WHOLE_LIMIT: WHOLE_LIMIT,
    scanBoxes: scanBoxes,
    parseSidx: parseSidx,
    buildAudioChunks: buildAudioChunks,
    parseSrt: parseSrt,
    parseVerboseJson: parseVerboseJson,
    srtTimeToSec: srtTimeToSec,
    splitSentences: splitSentences,
    splitTextToCues: splitTextToCues,
  };
});
