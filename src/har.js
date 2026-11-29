'use strict';
const fs = require('fs');
const path = require('path');

const SDP_LINE_RE = /^(?:m=video|a=rtpmap:\d+\s+(?:VP8|VP9|H264)|a=fmtp:|a=framerate:|b=AS:|b=TIAS:).*$/gm;
const CONSTRAINT_KEYS = new Set(['width', 'height', 'frameRate', 'maxBitrate', 'bitrate', 'codec', 'mimeType', 'facingMode']);

const SENSITIVE_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'x-auth-token',
  'x-access-token',
  'x-csrf-token',
  'x-session-token',
]);
const SENSITIVE_QUERY_RE = /(?:token|auth|key|secret|password|passwd|session|sig|signature|jwt|bearer)/i;

function extractConstraints(obj, found, depth = 0) {
  if (!obj || depth > 6 || Object.keys(found).length >= 24) return;
  if (Array.isArray(obj)) {
    for (let i = 0; i < Math.min(obj.length, 20); i++) extractConstraints(obj[i], found, depth + 1);
    return;
  }
  if (typeof obj === 'object') {
    for (const [k, v] of Object.entries(obj)) {
      if (CONSTRAINT_KEYS.has(k) && (typeof v !== 'object' || v === null)) {
        found[k] = v;
      } else if (v && typeof v === 'object') {
        extractConstraints(v, found, depth + 1);
      }
    }
  }
}

function safePreview(text, limit = 140) {
  if (typeof text !== 'string') return '';
  return text.length > limit ? text.slice(0, limit) + '...[truncated]' : text;
}

function summarizeSdp(sdpLines) {
  const codecs = [];
  const bitrates = [];
  let framerate = null;
  for (const line of sdpLines || []) {
    const rm = /^a=rtpmap:(\d+)\s+([A-Za-z0-9_-]+\/\d+(?:\/\d+)?)/.exec(line);
    if (rm) {
      const label = `${rm[2]} (pt ${rm[1]})`;
      if (!codecs.includes(label)) codecs.push(label);
    }
    const bm = /^b=(AS|TIAS):(\d+)/.exec(line);
    if (bm) {
      const val = bm[1] === 'TIAS' ? `${Math.round(Number(bm[2]) / 1000)} kbps (TIAS)` : `${bm[2]} kbps (AS)`;
      if (!bitrates.includes(val)) bitrates.push(val);
    }
    const fm = /^a=framerate:([0-9.]+)/.exec(line);
    if (fm) framerate = Number(fm[1]);
  }
  return { codecs, bitrates, framerate };
}

function buildDetectSegments(detectTimeline) {
  if (!detectTimeline || !detectTimeline.length) return [];
  const segments = [];
  let cur = null;
  for (let i = 0; i < detectTimeline.length; i++) {
    const item = detectTimeline[i];
    if (!cur || cur.mask !== item.mask) {
      if (cur) {
        cur.end_s = item.t_s;
        cur.duration_s = Number(Math.max(0, cur.end_s - cur.start_s).toFixed(3));
        segments.push(cur);
      }
      cur = {
        mask: item.mask,
        start_s: item.t_s,
        end_s: item.t_s,
        duration_s: 0,
        count: 1,
      };
    } else {
      cur.end_s = item.t_s;
      cur.count++;
    }
  }
  if (cur) {
    cur.duration_s = Number(Math.max(0, cur.end_s - cur.start_s).toFixed(3));
    segments.push(cur);
  }
  return segments;
}

function analyzeHarFile(harPath) {
  const raw = fs.readFileSync(harPath, 'utf8');
  const har = JSON.parse(raw);
  const entries = (har && har.log && Array.isArray(har.log.entries)) ? har.log.entries : [];

  let t0Ms = null;
  for (const e of entries) {
    const ms = Date.parse(e.startedDateTime || '');
    if (!Number.isNaN(ms) && (t0Ms === null || ms < t0Ms)) t0Ms = ms;
  }

  const requests = [];
  const wsTimeline = [];
  const detectTimeline = [];
  const sdpLines = [];
  const constraints = {};

  entries.forEach((e, idx) => {
    const req = e.request || {};
    const resp = e.response || {};
    let host = '', reqPath = '/';
    try {
      const u = new URL(req.url || 'http://invalid/');
      host = u.host;
      reqPath = u.pathname || '/';
    } catch (_) {
      reqPath = req.url || '/';
    }
    const ms = Date.parse(e.startedDateTime || '');
    const relS = (!Number.isNaN(ms) && t0Ms !== null) ? Number(((ms - t0Ms) / 1000).toFixed(3)) : 0;

    requests.push({
      idx,
      t_s: relS,
      method: req.method || 'GET',
      host,
      path: reqPath,
      status: resp.status || 0,
      mime: (resp.content && resp.content.mimeType) || '',
      resp_bytes: (resp.content && resp.content.size) || 0,
      time_ms: Number((Number(e.time || 0)).toFixed(1)),
    });

    const bodies = [
      req.postData && req.postData.text,
      resp.content && resp.content.text,
    ];
    for (const b of bodies) {
      if (typeof b !== 'string' || !b || b.length > 250000) continue;
      if (b.includes('m=video') || b.includes('a=rtpmap')) {
        const normalized = b.replace(/\\r\\n|\\n|\\r/g, '\n');
        const matches = normalized.match(SDP_LINE_RE) || [];
        for (const line of matches) {
          const clean = line.replace(/["'\\]+$/, '').trim();
          if (clean && !sdpLines.includes(clean) && sdpLines.length < 30) sdpLines.push(clean);
        }
      }
      const trimmed = b.trimStart();
      if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        try {
          extractConstraints(JSON.parse(trimmed), constraints);
        } catch (_) {}
      }
    }

    const wsMsgs = e._webSocketMessages || e.webSocketMessages || [];
    for (const wm of wsMsgs) {
      let wRel = relS;
      if (typeof wm.time === 'number') {
        const wMs = wm.time < 1e12 ? wm.time * 1000 : wm.time;
        wRel = t0Ms !== null ? Number(((wMs - t0Ms) / 1000).toFixed(3)) : 0;
      }
      const data = typeof wm.data === 'string' ? wm.data : '';
      let evName = null, evPayload = null;
      if (data.startsWith('42[')) {
        try {
          const arr = JSON.parse(data.slice(2));
          if (Array.isArray(arr) && arr.length) {
            evName = String(arr[0]);
            evPayload = arr.length > 1 ? arr[1] : null;
          }
        } catch (_) {}
      }
      if (evName === 'detect' || data.slice(0, 32).includes('"detect"')) {
        detectTimeline.push({
          t_s: wRel,
          dir: wm.type || 'receive',
          mask: evPayload !== null ? String(evPayload) : safePreview(data, 64),
        });
      }
      if (evName && evName !== 'detect' && evPayload && typeof evPayload === 'object') {
        extractConstraints(evPayload, constraints);
      }
      if (wsTimeline.length < 400) {
        wsTimeline.push({
          t_s: wRel,
          dir: wm.type || 'receive',
          event: evName || 'raw',
          preview: safePreview(evPayload !== null ? JSON.stringify(evPayload) : data, 120),
        });
      }
    }
  });

  const transitions = [];
  let prev = null;
  for (const item of detectTimeline) {
    if (item.mask !== prev) {
      transitions.push({ t_s: item.t_s, mask: item.mask });
      prev = item.mask;
    }
  }
  const segments = buildDetectSegments(detectTimeline);

  return {
    file: path.basename(harPath),
    source_path: harPath,
    entry_count: entries.length,
    ws_frame_count: wsTimeline.length,
    requests: requests.slice(0, 200),
    ws_timeline: wsTimeline.slice(0, 200),
    detect_timeline: detectTimeline.slice(0, 300),
    detect_summary: {
      total_frames: detectTimeline.length,
      first_t_s: detectTimeline.length ? detectTimeline[0].t_s : null,
      last_t_s: detectTimeline.length ? detectTimeline[detectTimeline.length - 1].t_s : null,
      transitions,
      segments,
    },
    sdp_lines: sdpLines,
    sdp_summary: summarizeSdp(sdpLines),
    media_constraints: constraints,
  };
}

function redactHarObject(harObj) {
  const clone = JSON.parse(JSON.stringify(harObj));
  let headersRedacted = 0;
  let cookiesRedacted = 0;
  let paramsRedacted = 0;

  const entries = (clone && clone.log && Array.isArray(clone.log.entries)) ? clone.log.entries : [];
  for (const e of entries) {
    for (const side of [e.request, e.response]) {
      if (!side) continue;
      if (Array.isArray(side.headers)) {
        for (const h of side.headers) {
          if (h && typeof h.name === 'string' && SENSITIVE_HEADERS.has(h.name.toLowerCase())) {
            h.value = '[REDACTED]';
            headersRedacted++;
          }
        }
      }
      if (Array.isArray(side.cookies) && side.cookies.length) {
        cookiesRedacted += side.cookies.length;
        side.cookies = side.cookies.map((c) => ({ ...c, value: '[REDACTED]' }));
      }
    }
    if (e.request && Array.isArray(e.request.queryString)) {
      for (const q of e.request.queryString) {
        if (q && typeof q.name === 'string' && SENSITIVE_QUERY_RE.test(q.name)) {
          q.value = '[REDACTED]';
          paramsRedacted++;
        }
      }
    }
    if (e.request && typeof e.request.url === 'string') {
      try {
        const u = new URL(e.request.url);
        let changed = false;
        for (const [k] of [...u.searchParams.entries()]) {
          if (SENSITIVE_QUERY_RE.test(k)) {
            u.searchParams.set(k, 'REDACTED');
            changed = true;
            paramsRedacted++;
          }
        }
        if (changed) e.request.url = u.toString();
      } catch (_) {}
    }
  }
  return { har: clone, stats: { headersRedacted, cookiesRedacted, paramsRedacted } };
}

function exportRedactedHar(srcPath, destPath) {
  const raw = fs.readFileSync(srcPath, 'utf8');
  const parsed = JSON.parse(raw);
  const { har, stats } = redactHarObject(parsed);
  fs.writeFileSync(destPath, JSON.stringify(har, null, 2), 'utf8');
  return stats;
}

module.exports = { analyzeHarFile, redactHarObject, exportRedactedHar, summarizeSdp, buildDetectSegments };
