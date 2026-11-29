'use strict';
const fs = require('fs');

const SDP_LINE_RE = /^(?:m=video|a=rtpmap:\d+\s+(?:VP8|VP9|H264)|a=fmtp:|a=framerate:|b=AS:|b=TIAS:).*$/gm;
const CONSTRAINT_KEYS = new Set(['width', 'height', 'frameRate', 'maxBitrate', 'bitrate', 'codec', 'mimeType', 'facingMode']);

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
        const matches = b.match(SDP_LINE_RE) || [];
        for (const line of matches) {
          const clean = line.trim();
          if (!sdpLines.includes(clean) && sdpLines.length < 30) sdpLines.push(clean);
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

  return {
    file: require('path').basename(harPath),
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
    },
    sdp_lines: sdpLines,
    media_constraints: constraints,
  };
}

module.exports = { analyzeHarFile };
