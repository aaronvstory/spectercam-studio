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

const DETECT_EVENT_RE = /^(?:detect|liveness|mask|face_detect|facedetect|spoof|biometric_liveness)$/i;

function extractMaskFromPayload(payload, evName) {
  if (payload === null || payload === undefined) return evName || null;
  if (typeof payload === 'string' || typeof payload === 'number' || typeof payload === 'boolean') {
    return String(payload);
  }
  if (typeof payload === 'object') {
    const directKeys = ['mask', 'detectMask', 'detect_mask', 'bitmask', 'bits', 'code'];
    for (const k of directKeys) {
      if (payload[k] !== undefined && payload[k] !== null && typeof payload[k] !== 'object') {
        return String(payload[k]);
      }
    }
    if (payload.data && typeof payload.data === 'object') {
      const nested = extractMaskFromPayload(payload.data, null);
      if (nested !== null) return nested;
    }
    if (payload.detect && typeof payload.detect === 'object') {
      const nested = extractMaskFromPayload(payload.detect, null);
      if (nested !== null) return nested;
    }
    if (typeof payload.detect === 'string' || typeof payload.detect === 'number') {
      return String(payload.detect);
    }
    if (payload.liveness !== undefined && payload.liveness !== null) {
      if (typeof payload.liveness === 'object') {
        const st = payload.liveness.mask || payload.liveness.status || payload.liveness.state || payload.liveness.result;
        if (st !== undefined && st !== null) return String(st);
      } else {
        return `liveness:${payload.liveness}`;
      }
    }
    const stateKeys = ['status', 'state', 'result', 'verdict', 'stage'];
    for (const k of stateKeys) {
      if (payload[k] !== undefined && payload[k] !== null && typeof payload[k] !== 'object') {
        return String(payload[k]);
      }
    }
    return safePreview(JSON.stringify(payload), 64);
  }
  return null;
}

// Parse Socket.IO (42["event", payload], 42/ns,["event", payload]) and plain JSON
// WebSocket messages for detect / liveness / mask events.
function parseWsDetectMessage(data) {
  if (typeof data !== 'string' || !data) {
    return { evName: null, evPayload: null, isDetect: false, mask: null, liveness: null };
  }
  let evName = null;
  let evPayload = null;
  let isDetect = false;
  let mask = null;
  let liveness = null;

  // Socket.IO v3/v4 event packet: 42["event", ...] or 42/namespace,["event", ...]
  const sioMatch = /^42(?:\/[^,\[]+,)?(\[[\s\S]*\])$/.exec(data);
  if (sioMatch) {
    try {
      const arr = JSON.parse(sioMatch[1]);
      if (Array.isArray(arr) && arr.length) {
        evName = String(arr[0]);
        evPayload = arr.length > 1 ? arr[1] : null;
        if (DETECT_EVENT_RE.test(evName)) {
          isDetect = true;
          mask = extractMaskFromPayload(evPayload, evName);
          if (evPayload && typeof evPayload === 'object' && evPayload.liveness !== undefined) {
            liveness = evPayload.liveness;
          } else if (evName.toLowerCase() === 'liveness') {
            liveness = evPayload;
          }
        }
      }
    } catch (_) {}
  } else {
    const trimmed = data.trimStart();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const kind = parsed.event || parsed.type || parsed.action || parsed.topic || parsed.cmd || null;
          if (kind) evName = String(kind);
          evPayload = parsed.data !== undefined ? parsed.data : parsed;
          const hasDetectKey =
            (evName && DETECT_EVENT_RE.test(evName)) ||
            parsed.detect !== undefined ||
            parsed.liveness !== undefined ||
            parsed.mask !== undefined ||
            parsed.detectMask !== undefined ||
            parsed.detect_mask !== undefined;
          if (hasDetectKey) {
            isDetect = true;
            if (!evName) {
              evName = parsed.liveness !== undefined ? 'liveness' : (parsed.detect !== undefined ? 'detect' : 'mask');
            }
            mask = extractMaskFromPayload(parsed, evName);
            if (parsed.liveness !== undefined) liveness = parsed.liveness;
            else if (parsed.data && typeof parsed.data === 'object' && parsed.data.liveness !== undefined) {
              liveness = parsed.data.liveness;
            }
          }
        }
      } catch (_) {}
    }
  }

  // Fallback for truncated or non-standard detect frames
  if (!isDetect && data.slice(0, 48).includes('"detect"')) {
    isDetect = true;
    evName = evName || 'detect';
    mask = safePreview(data, 64);
  }

  return { evName, evPayload, isDetect, mask, liveness };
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

const SESSION_ID_KEYS = new Set([
  'transactionid', 'transaction_id', 'sessionid', 'session_id',
  'verificationid', 'verification_id', 'attemptid', 'attempt_id',
  'envelopeid', 'envelope_id', 'referenceid', 'reference_id',
]);
const ID_TOKEN_RE = /\b(?:[0-9a-f]{8}--[0-9a-z-]{8,64}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/gi;

function extractSessionIdsFromObj(obj, foundSet, depth = 0) {
  if (!obj || depth > 6 || foundSet.size >= 32) return;
  if (Array.isArray(obj)) {
    for (let i = 0; i < Math.min(obj.length, 20); i++) extractSessionIdsFromObj(obj[i], foundSet, depth + 1);
    return;
  }
  if (typeof obj === 'object') {
    for (const [k, v] of Object.entries(obj)) {
      const kl = String(k).toLowerCase();
      if (SESSION_ID_KEYS.has(kl) && typeof v === 'string' && v.trim().length >= 8 && v.trim().length <= 128) {
        foundSet.add(v.trim());
      } else if (v && typeof v === 'object') {
        extractSessionIdsFromObj(v, foundSet, depth + 1);
      }
    }
  }
}

function extractMediasoupCodecs(text, codecsOut, bitratesOut) {
  if (typeof text !== 'string' || !text.includes('rtpParameters')) return;
  const codecRe = /"mimeType"\s*:\s*"(video\/[A-Za-z0-9_-]+)"/gi;
  let m;
  while ((m = codecRe.exec(text)) !== null) {
    const c = m[1];
    if (!codecsOut.includes(c)) codecsOut.push(c);
  }
  const brRe = /"x-google-(?:start|max)-bitrate"\s*:\s*(\d+)/gi;
  while ((m = brRe.exec(text)) !== null) {
    const b = `${m[1]} kbps (mediasoup)`;
    if (!bitratesOut.includes(b)) bitratesOut.push(b);
  }
}

function analyzeHarFile(harPath) {
  const raw = fs.readFileSync(harPath, 'utf8');
  const har = JSON.parse(raw);
  const entries = (har && har.log && Array.isArray(har.log.entries)) ? har.log.entries : [];

  let t0Ms = null;
  let tMaxMs = null;
  for (const e of entries) {
    const ms = Date.parse(e.startedDateTime || '');
    if (!Number.isNaN(ms)) {
      if (t0Ms === null || ms < t0Ms) t0Ms = ms;
      if (tMaxMs === null || ms > tMaxMs) tMaxMs = ms;
    }
  }

  const requests = [];
  const wsTimeline = [];
  const detectTimeline = [];
  const sdpLines = [];
  const mediasoupCodecs = [];
  const mediasoupBitrates = [];
  const constraints = {};
  const sessionIds = new Set();
  const callbackIssues = [];
  let totalWsFrames = 0;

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
    const fullUrl = String(req.url || '');
    const status = Number(resp.status || 0);
    const respMime = String((resp.content && resp.content.mimeType) || '').toLowerCase();
    const locHdr = Array.isArray(resp.headers)
      ? resp.headers.find((h) => h && typeof h.name === 'string' && h.name.toLowerCase() === 'location')
      : null;
    const locVal = locHdr && typeof locHdr.value === 'string' ? locHdr.value : '';
    const accessDeniedRe = /access(?:%20|[_\s+-])?denied/i;
    const hasExplicitDenied = accessDeniedRe.test(fullUrl) || accessDeniedRe.test(locVal);
    const isCallbackNav = /(?:^|\/)(?:callback|oauth|sso)(?:\/|$|\?)/i.test(reqPath)
      || (/callback/i.test(reqPath) && (respMime.includes('text/html') || status === 302 || status === 401 || status === 403));
    if (hasExplicitDenied || (isCallbackNav && (status === 401 || status === 403))) {
      if (callbackIssues.length < 10) {
        callbackIssues.push({ status, path: reqPath, reason: hasExplicitDenied ? 'access_denied' : `http_${status}` });
      }
    }
    if (typeof req.url === 'string') {
      const urlIds = req.url.match(ID_TOKEN_RE);
      if (urlIds) for (const id of urlIds) if (sessionIds.size < 32) sessionIds.add(id);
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
      extractMediasoupCodecs(b, mediasoupCodecs, mediasoupBitrates);
      const trimmed = b.trimStart();
      if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        try {
          const parsedBody = JSON.parse(trimmed);
          extractConstraints(parsedBody, constraints);
          extractSessionIdsFromObj(parsedBody, sessionIds);
        } catch (_) {}
      }
    }

    const wsMsgs = e._webSocketMessages || e.webSocketMessages || [];
    for (const wm of wsMsgs) {
      totalWsFrames++;
      let wRel = relS;
      if (typeof wm.time === 'number') {
        const wMs = wm.time < 1e12 ? wm.time * 1000 : wm.time;
        wRel = t0Ms !== null ? Number(((wMs - t0Ms) / 1000).toFixed(3)) : 0;
        if (tMaxMs === null || wMs > tMaxMs) tMaxMs = wMs;
      }
      const data = typeof wm.data === 'string' ? wm.data : '';
      extractMediasoupCodecs(data, mediasoupCodecs, mediasoupBitrates);
      const parsedWs = parseWsDetectMessage(data);
      const { evName, evPayload } = parsedWs;
      if (parsedWs.isDetect) {
        detectTimeline.push({
          t_s: wRel,
          dir: wm.type || 'receive',
          event: evName || 'detect',
          mask: parsedWs.mask !== null ? String(parsedWs.mask) : safePreview(data, 64),
          ...(parsedWs.liveness !== null ? { liveness: parsedWs.liveness } : {}),
        });
      }
      if (evName && !parsedWs.isDetect && evPayload && typeof evPayload === 'object') {
        extractConstraints(evPayload, constraints);
        extractSessionIdsFromObj(evPayload, sessionIds);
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
      transitions.push({ t_s: item.t_s, mask: item.mask, event: item.event || 'detect' });
      prev = item.mask;
    }
  }
  const segments = buildDetectSegments(detectTimeline);
  const firstTs = detectTimeline.length ? detectTimeline[0].t_s : null;
  const lastTs = detectTimeline.length ? detectTimeline[detectTimeline.length - 1].t_s : null;
  const totalDurS = (firstTs !== null && lastTs !== null)
    ? Number(Math.max(0, lastTs - firstTs).toFixed(3))
    : 0;

  const sdpSummary = summarizeSdp(sdpLines);
  for (const c of mediasoupCodecs) if (!sdpSummary.codecs.includes(c)) sdpSummary.codecs.push(c);
  for (const b of mediasoupBitrates) if (!sdpSummary.bitrates.includes(b)) sdpSummary.bitrates.push(b);

  return {
    file: path.basename(harPath),
    source_path: harPath,
    started_at: t0Ms !== null ? new Date(t0Ms).toISOString() : null,
    ended_at: tMaxMs !== null ? new Date(tMaxMs).toISOString() : null,
    session_ids: [...sessionIds],
    entry_count: entries.length,
    ws_frame_count: totalWsFrames,
    requests: requests.slice(0, 200),
    ws_timeline: wsTimeline.slice(0, 200),
    detect_timeline: detectTimeline.slice(0, 2000),
    detect_summary: {
      total_frames: detectTimeline.length,
      first_t_s: firstTs,
      last_t_s: lastTs,
      total_duration_s: totalDurS,
      transitions,
      segments,
    },
    sdp_lines: sdpLines,
    sdp_summary: sdpSummary,
    media_constraints: constraints,
    callback_issues: {
      access_denied: callbackIssues.length > 0,
      matches: callbackIssues,
    },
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

module.exports = { analyzeHarFile, redactHarObject, exportRedactedHar, summarizeSdp, buildDetectSegments, parseWsDetectMessage };
