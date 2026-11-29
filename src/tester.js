'use strict';
// Built-in HTTPS + HTTP Camera Tester Web App hosted directly by SpecterCam Studio.
// Uses Studio's local Root CA so iOS Safari allows navigator.mediaDevices.getUserMedia
// over LAN HTTPS (https://<lan-ip>:8443/tester) AND also serves localhost HTTP
// (http://127.0.0.1:8444/tester) for USB iproxy / local desktop testing.
const crypto = require('crypto');
const EventEmitter = require('events');
const http = require('http');
const https = require('https');
const net = require('net');
const forge = require('node-forge');
const QRCode = require('qrcode');
const { ensureCa, getLanIp, WsFrameTap } = require('./proxy');

function createMultiSanCert(hosts, ca) {
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  const bytes = forge.random.getBytesSync(16);
  let hex = forge.util.bytesToHex(bytes);
  hex = ('0' + (parseInt(hex.slice(0, 2), 16) & 0x7f).toString(16)).slice(-2) + hex.slice(2);
  cert.serialNumber = hex;
  const now = new Date();
  cert.validity.notBefore = new Date(now.getTime() - 24 * 3600 * 1000);
  cert.validity.notAfter = new Date(now.getTime() + 365 * 24 * 3600 * 1000);

  const primary = hosts[0] || 'localhost';
  cert.setSubject([{ name: 'commonName', value: primary }]);
  cert.setIssuer(ca.cert.subject.attributes);

  const altNames = [];
  const seen = new Set();
  for (const h of hosts) {
    const clean = String(h || '').trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    if (net.isIP(clean)) altNames.push({ type: 7, ip: clean });
    else altNames.push({ type: 2, value: clean });
  }
  cert.setExtensions([
    { name: 'basicConstraints', cA: false },
    { name: 'keyUsage', digitalSignature: true, keyEncipherment: true, critical: true },
    { name: 'extKeyUsage', serverAuth: true },
    { name: 'subjectAltName', altNames },
  ]);
  cert.sign(ca.privateKey, forge.md.sha256.create());
  return {
    key: forge.pki.privateKeyToPem(keys.privateKey),
    cert: forge.pki.certificateToPem(cert),
  };
}

const TESTER_PRESETS = {
  '480x640@30': {
    label: '480×640 @ 30 (Ingest)',
    width: 480,
    height: 640,
    frameRate: 30,
    portrait: true,
    constraints: { width: { ideal: 480 }, height: { ideal: 640 }, frameRate: { ideal: 30 } },
  },
  '640x480@15': {
    label: '640×480 @ 15',
    width: 640,
    height: 480,
    frameRate: 15,
    portrait: false,
    constraints: { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 15 } },
  },
  '720p@30': {
    label: '720p @ 30',
    width: 1280,
    height: 720,
    frameRate: 30,
    portrait: false,
    constraints: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } },
  },
  '1080p@30': {
    label: '1080p @ 30',
    width: 1920,
    height: 1080,
    frameRate: 30,
    portrait: false,
    constraints: { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 } },
  },
  'auto': {
    label: 'Auto / Max',
    width: null,
    height: null,
    frameRate: null,
    portrait: false,
    constraints: {},
  },
};

function buildTesterHtml() {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>SpecterCam Camera Tester</title>
<style>
  :root {
    --g0:#151619; --g1:#1b1c21; --g2:#22242b; --g3:#2b2d36;
    --line:#2c2e38; --line2:#3e414f;
    --ink:#f2f3f5; --ink2:#c8cbd4; --ink3:#9599a8;
    --accent:#f2b93b; --accent-ink:#1a1302;
    --ok:#34d399; --ok-w:rgba(52,211,153,.14);
    --bad:#ff6b57; --bad-w:rgba(255,107,87,.14);
    --mono:ui-monospace,"SF Mono",Menlo,Consolas,monospace;
    --ui:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;
  }
  * { box-sizing:border-box; }
  body {
    margin:0; background:var(--g0); color:var(--ink);
    font:400 14px/1.45 var(--ui); -webkit-font-smoothing:antialiased;
    padding:env(safe-area-inset-top,12px) 14px calc(env(safe-area-inset-bottom,16px) + 20px);
  }
  .wrap { max-width:680px; margin:0 auto; display:flex; flex-direction:column; gap:12px; }
  .head { display:flex; align-items:center; justify-content:space-between; gap:10px; padding:4px 0; }
  .brand { display:flex; align-items:center; gap:9px; font-weight:600; font-size:15px; }
  .mark {
    width:24px; height:24px; border-radius:6px; background:var(--accent); color:var(--accent-ink);
    display:grid; place-items:center; font-weight:800; font-size:13px;
  }
  .pill {
    display:inline-flex; align-items:center; gap:6px; padding:4px 10px; border-radius:999px;
    font:600 11.5px/1 var(--ui); border:1px solid var(--line2); background:var(--g1); color:var(--ink2);
  }
  .pill.ok { border-color:rgba(52,211,153,.4); background:var(--ok-w); color:var(--ok); }
  .pill.bad { border-color:rgba(255,107,87,.4); background:var(--bad-w); color:var(--bad); }
  .dot { width:7px; height:7px; border-radius:50%; background:currentColor; }

  .stage {
    position:relative; width:100%; aspect-ratio:3/4; max-height:62vh;
    background:#0c0d10; border:1px solid var(--line2); border-radius:10px; overflow:hidden;
  }
  .stage.landscape { aspect-ratio:4/3; }
  .stage video { width:100%; height:100%; object-fit:contain; display:block; background:#000; }
  .stage.fill video { object-fit:cover; }
  .hud {
    position:absolute; left:10px; right:10px; top:10px; pointer-events:none;
    display:flex; flex-wrap:wrap; gap:6px; justify-content:space-between;
  }
  .hud-chip {
    background:rgba(15,16,20,.82); border:1px solid rgba(255,255,255,.12);
    backdrop-filter:blur(6px); -webkit-backdrop-filter:blur(6px);
    padding:4px 8px; border-radius:6px; font:600 11.5px/1.2 var(--mono); color:var(--ink);
  }
  .hud-chip.gold { color:var(--accent); }
  .grid-ov { position:absolute; inset:0; pointer-events:none; display:none; }
  .grid-ov.on { display:block; }
  .grid-ov svg { width:100%; height:100%; display:block; }
  .err-box {
    padding:12px 14px; border-radius:8px; background:var(--bad-w);
    border:1px solid rgba(255,107,87,.4); color:var(--ink); font-size:13px; display:none;
  }

  .card { background:var(--g1); border:1px solid var(--line); border-radius:10px; padding:13px 14px; display:flex; flex-direction:column; gap:11px; }
  .row { display:flex; flex-wrap:wrap; gap:7px; align-items:center; }
  .lbl { font:600 11px/1 var(--ui); color:var(--ink3); text-transform:uppercase; letter-spacing:.05em; }
  .btn {
    height:34px; padding:0 12px; border-radius:7px; border:1px solid var(--line2);
    background:var(--g2); color:var(--ink); font:500 13px/1 var(--ui); cursor:pointer;
    display:inline-flex; align-items:center; justify-content:center; gap:6px;
  }
  .btn.on { border-color:var(--accent); background:rgba(242,185,59,.14); color:var(--accent); }
  .btn.primary { background:var(--accent); border-color:var(--accent); color:var(--accent-ink); font-weight:600; }
  .btn.rec { background:var(--bad); border-color:var(--bad); color:#1a0502; font-weight:600; }
  .btn:disabled { opacity:.45; }
  select {
    width:100%; height:36px; padding:0 10px; border-radius:7px;
    background:var(--g0); border:1px solid var(--line2); color:var(--ink); font:400 13px var(--ui);
  }

  .meta-grid { display:grid; grid-template-columns:repeat(3,1fr); gap:8px; }
  .kv { background:var(--g0); border:1px solid var(--line); border-radius:7px; padding:8px 10px; }
  .kv span { display:block; font-size:11px; color:var(--ink3); }
  .kv b { display:block; font:600 13px/1.3 var(--mono); color:var(--ink); margin-top:2px; word-break:break-word; }

  .gallery { display:grid; grid-template-columns:repeat(auto-fill,minmax(160px,1fr)); gap:10px; }
  .snap-card { background:var(--g0); border:1px solid var(--line); border-radius:8px; overflow:hidden; }
  .snap-card img, .snap-card video { width:100%; display:block; background:#000; }
  .snap-foot { padding:7px 9px; display:flex; justify-content:space-between; align-items:center; font:500 11px/1.2 var(--mono); color:var(--ink2); }
  .snap-foot a { color:var(--accent); text-decoration:none; }
</style>
</head>
<body>
<div class="wrap">
  <header class="head">
    <div class="brand"><span class="mark">S</span><span>SpecterCam Camera Tester</span></div>
    <span class="pill" id="studio_pill"><i class="dot"></i><span id="studio_txt">Connecting...</span></span>
  </header>

  <div class="err-box" id="err_box"></div>

  <div class="stage" id="stage">
    <video id="vid" playsinline autoplay muted></video>
    <div class="hud">
      <span class="hud-chip gold" id="hud_res">— × — · — fps</span>
      <span class="hud-chip" id="hud_track">No stream</span>
    </div>
    <div class="grid-ov on" id="grid_ov">
      <svg viewBox="0 0 400 300" preserveAspectRatio="none">
        <line x1="133.3" y1="0" x2="133.3" y2="300" stroke="rgba(242,185,59,0.28)" stroke-width="1"/>
        <line x1="266.6" y1="0" x2="266.6" y2="300" stroke="rgba(242,185,59,0.28)" stroke-width="1"/>
        <line x1="0" y1="100" x2="400" y2="100" stroke="rgba(242,185,59,0.28)" stroke-width="1"/>
        <line x1="0" y1="200" x2="400" y2="200" stroke="rgba(242,185,59,0.28)" stroke-width="1"/>
        <line x1="200" y1="135" x2="200" y2="165" stroke="#f2b93b" stroke-width="1.5"/>
        <line x1="185" y1="150" x2="215" y2="150" stroke="#f2b93b" stroke-width="1.5"/>
        <path d="M18 42 L18 18 L42 18 M358 18 L382 18 L382 42 M18 258 L18 282 L42 282 M358 282 L382 282 L382 258" fill="none" stroke="#34d399" stroke-width="2.5"/>
        <path d="M200 22 L190 36 L196 36 L196 50 L204 50 L204 36 L210 36 Z" fill="#f2b93b" opacity="0.9"/>
        <text x="200" y="64" text-anchor="middle" fill="#f2b93b" font-family="ui-monospace,monospace" font-size="11" font-weight="700">UP</text>
      </svg>
    </div>
  </div>

  <div class="card">
    <span class="lbl">Camera &amp; Facing</span>
    <div class="row">
      <button class="btn on" id="btn_front" type="button">Front (user)</button>
      <button class="btn" id="btn_rear" type="button">Rear (environment)</button>
      <button class="btn on" id="btn_grid" type="button">Grid: ON</button>
      <button class="btn" id="btn_fit" type="button">Fit</button>
    </div>
    <select id="sel_cam"><option value="">Auto camera selection</option></select>

    <span class="lbl">Resolution &amp; Frame Rate Preset</span>
    <div class="row" id="presets">
      <button class="btn on" data-preset="480x640@30" type="button">480×640 @ 30 (Ingest)</button>
      <button class="btn" data-preset="640x480@15" type="button">640×480 @ 15</button>
      <button class="btn" data-preset="720p@30" type="button">720p @ 30</button>
      <button class="btn" data-preset="1080p@30" type="button">1080p @ 30</button>
      <button class="btn" data-preset="auto" type="button">Auto / Max</button>
    </div>

    <div class="row">
      <button class="btn primary" id="btn_snap" type="button">Snap Frame</button>
      <button class="btn" id="btn_rec" type="button">Record 3s Clip</button>
      <button class="btn" id="btn_restart" type="button">Restart Stream</button>
    </div>
  </div>

  <div class="meta-grid">
    <div class="kv"><span>Actual Output</span><b id="m_res">—</b></div>
    <div class="kv"><span>Measured FPS</span><b id="m_fps">—</b></div>
    <div class="kv"><span>Aspect / Orient</span><b id="m_aspect">—</b></div>
    <div class="kv" style="grid-column:1/-1"><span>Active Track &amp; Settings</span><b id="m_settings">—</b></div>
  </div>

  <div class="card" id="captures_card" style="display:none">
    <div class="row" style="justify-content:space-between">
      <span class="lbl">Captured Stills &amp; 3s Clips</span>
      <button class="btn" id="btn_clear_snaps" type="button" style="height:26px;font-size:11.5px">Clear</button>
    </div>
    <div class="gallery" id="gallery"></div>
  </div>
</div>

<script>
(function() {
  const $ = (id) => document.getElementById(id);
  const vid = $('vid');
  let stream = null;
  let facing = 'user';
  let deviceId = '';
  let preset = '480x640@30';
  let measuredFps = 0;
  let frameCount = 0;
  let lastFpsTs = performance.now();
  let ws = null;
  let wsOk = false;

  const PRESETS = {
    '480x640@30': { width: { ideal: 480 }, height: { ideal: 640 }, frameRate: { ideal: 30 } },
    '640x480@15': { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 15 } },
    '720p@30': { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } },
    '1080p@30': { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 } },
    'auto': {},
  };

  function showErr(msg) {
    const b = $('err_box');
    b.textContent = msg || '';
    b.style.display = msg ? 'block' : 'none';
  }

  function gcd(a, b) { return b ? gcd(b, a % b) : a; }
  function fmtAspect(w, h) {
    if (!w || !h) return '—';
    const g = gcd(w, h);
    return (w / g) + ':' + (h / g);
  }

  function connectStudioWs() {
    try {
      const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      ws = new WebSocket(proto + '//' + location.host + '/ws');
      ws.onopen = () => {
        wsOk = true;
        $('studio_pill').className = 'pill ok';
        $('studio_txt').textContent = 'Linked to Studio';
        sendTelemetry();
      };
      ws.onclose = () => {
        wsOk = false;
        $('studio_pill').className = 'pill';
        $('studio_txt').textContent = 'Reconnecting...';
        setTimeout(connectStudioWs, 2500);
      };
      ws.onerror = () => {};
    } catch (_) {}
  }

  function currentPayload() {
    const track = stream && stream.getVideoTracks()[0];
    const st = track && track.getSettings ? track.getSettings() : {};
    const w = vid.videoWidth || st.width || 0;
    const h = vid.videoHeight || st.height || 0;
    const orient = window.innerWidth > window.innerHeight ? 'landscape' : 'portrait';
    return {
      width: w,
      height: h,
      fps: Number(measuredFps.toFixed(1)),
      aspect: fmtAspect(w, h),
      orientation: orient,
      facing: st.facingMode || facing,
      preset,
      label: (track && track.label) || 'Camera',
      readyState: track ? track.readyState : 'none',
      settings: st,
      ua: navigator.userAgent.slice(0, 120),
    };
  }

  function sendTelemetry() {
    const p = currentPayload();
    if (ws && ws.readyState === 1) {
      try { ws.send(JSON.stringify(p)); } catch (_) {}
    } else {
      fetch('/api/telemetry', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(p),
      }).catch(() => {});
    }
  }

  function updateHud() {
    const p = currentPayload();
    if (p.width && p.height) {
      $('stage').classList.toggle('landscape', p.width > p.height);
    } else {
      $('stage').classList.toggle('landscape', preset !== '480x640@30');
    }
    $('hud_res').textContent = (p.width && p.height ? p.width + '×' + p.height : '— × —') + ' · ' + p.fps.toFixed(1) + ' fps';
    $('hud_track').textContent = p.label || 'No stream';
    $('m_res').textContent = p.width && p.height ? (p.width + ' × ' + p.height) : '—';
    $('m_fps').textContent = p.fps.toFixed(1) + ' fps';
    $('m_aspect').textContent = p.aspect + ' · ' + p.orientation;
    const st = p.settings || {};
    const parts = [p.label];
    if (st.frameRate) parts.push('track ' + Number(st.frameRate).toFixed(1) + ' fps');
    if (st.facingMode) parts.push('facing=' + st.facingMode);
    if (st.aspectRatio) parts.push('ar=' + Number(st.aspectRatio).toFixed(2));
    $('m_settings').textContent = parts.filter(Boolean).join(' · ') || '—';
  }

  function onVideoFrame() {
    frameCount++;
    const now = performance.now();
    if (now - lastFpsTs >= 600) {
      measuredFps = (frameCount * 1000) / (now - lastFpsTs);
      frameCount = 0;
      lastFpsTs = now;
      updateHud();
    }
    if (vid.requestVideoFrameCallback) vid.requestVideoFrameCallback(onVideoFrame);
    else requestAnimationFrame(onVideoFrame);
  }

  async function refreshDevices() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return;
    const devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
    const sel = $('sel_cam');
    const prev = sel.value;
    sel.innerHTML = '<option value="">Auto camera (' + facing + ')</option>';
    devs.forEach((d, idx) => {
      const opt = document.createElement('option');
      opt.value = d.deviceId;
      opt.textContent = d.label || ('Camera ' + (idx + 1));
      sel.appendChild(opt);
    });
    if (prev && [...sel.options].some((o) => o.value === prev)) sel.value = prev;
  }

  async function startStream() {
    showErr('');
    if (stream) {
      stream.getTracks().forEach((t) => t.stop());
      stream = null;
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      showErr('getUserMedia is unavailable here. Open the HTTPS URL over LAN (with the Studio CA trusted) or http://127.0.0.1.');
      return;
    }
    const base = Object.assign({}, PRESETS[preset] || {});
    if (deviceId) base.deviceId = { exact: deviceId };
    else base.facingMode = { ideal: facing };
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: base, audio: false });
      vid.srcObject = stream;
      await vid.play().catch(() => {});
      await refreshDevices();
      updateHud();
      sendTelemetry();
    } catch (e) {
      showErr('Camera error: ' + (e && e.message ? e.message : e));
    }
  }

  $('btn_front').onclick = () => {
    facing = 'user'; deviceId = ''; $('sel_cam').value = '';
    $('btn_front').classList.add('on'); $('btn_rear').classList.remove('on');
    startStream();
  };
  $('btn_rear').onclick = () => {
    facing = 'environment'; deviceId = ''; $('sel_cam').value = '';
    $('btn_rear').classList.add('on'); $('btn_front').classList.remove('on');
    startStream();
  };
  $('sel_cam').onchange = (e) => { deviceId = e.target.value; startStream(); };
  $('btn_grid').onclick = () => {
    const on = $('grid_ov').classList.toggle('on');
    $('btn_grid').classList.toggle('on', on);
    $('btn_grid').textContent = 'Grid: ' + (on ? 'ON' : 'OFF');
  };
  $('btn_fit').onclick = () => {
    const fill = $('stage').classList.toggle('fill');
    $('btn_fit').classList.toggle('on', fill);
    $('btn_fit').textContent = fill ? 'Fill (Cover)' : 'Fit';
  };
  $('presets').querySelectorAll('[data-preset]').forEach((b) => {
    b.onclick = () => {
      $('presets').querySelectorAll('[data-preset]').forEach((x) => x.classList.remove('on'));
      b.classList.add('on');
      preset = b.dataset.preset;
      startStream();
    };
  });
  $('btn_restart').onclick = startStream;

  $('btn_snap').onclick = () => {
    if (!vid.videoWidth || !vid.videoHeight) return;
    const cv = document.createElement('canvas');
    cv.width = vid.videoWidth;
    cv.height = vid.videoHeight;
    cv.getContext('2d').drawImage(vid, 0, 0);
    const url = cv.toDataURL('image/png');
    const card = document.createElement('div');
    card.className = 'snap-card';
    card.innerHTML = '<img src="' + url + '" alt="Snapshot"><div class="snap-foot"><span>' + cv.width + '×' + cv.height + '</span><a href="' + url + '" download="snap_' + Date.now() + '.png">Save</a></div>';
    $('captures_card').style.display = 'flex';
    $('gallery').prepend(card);
  };

  $('btn_rec').onclick = () => {
    if (!stream) return;
    if (typeof MediaRecorder === 'undefined') {
      showErr('MediaRecorder is not supported in this browser.');
      return;
    }
    const btn = $('btn_rec');
    btn.disabled = true;
    btn.classList.add('rec');
    btn.textContent = 'Recording 3s...';
    const chunks = [];
    let mr;
    try {
      mr = new MediaRecorder(stream);
    } catch (e) {
      showErr('MediaRecorder init failed: ' + e.message);
      btn.disabled = false; btn.classList.remove('rec'); btn.textContent = 'Record 3s Clip';
      return;
    }
    mr.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
    mr.onstop = () => {
      const blob = new Blob(chunks, { type: mr.mimeType || 'video/mp4' });
      const url = URL.createObjectURL(blob);
      const card = document.createElement('div');
      card.className = 'snap-card';
      card.innerHTML = '<video src="' + url + '" controls playsinline muted></video><div class="snap-foot"><span>' + (blob.size / 1024).toFixed(0) + ' KB</span><a href="' + url + '" download="clip_' + Date.now() + '.webm">Save</a></div>';
      $('captures_card').style.display = 'flex';
      $('gallery').prepend(card);
      btn.disabled = false; btn.classList.remove('rec'); btn.textContent = 'Record 3s Clip';
    };
    mr.start();
    setTimeout(() => { if (mr.state === 'recording') mr.stop(); }, 3000);
  };

  $('btn_clear_snaps').onclick = () => {
    $('gallery').innerHTML = '';
    $('captures_card').style.display = 'none';
  };

  connectStudioWs();
  startStream();
  if (vid.requestVideoFrameCallback) vid.requestVideoFrameCallback(onVideoFrame);
  else requestAnimationFrame(onVideoFrame);
  setInterval(sendTelemetry, 900);
})();
</script>
</body>
</html>`;
}

class CameraTesterServer extends EventEmitter {
  constructor() {
    super();
    this.httpsServer = null;
    this.httpServer = null;
    this.httpsPort = 8443;
    this.httpPort = 8444;
    this.lanIp = getLanIp();
    this.running = false;
    this.qrSvg = '';
    this.clients = new Map(); // id -> telemetry snapshot
    this.sockets = new Set();
    this._nextClientId = 1;
  }

  getStatus() {
    const httpsUrl = `https://${this.lanIp}:${this.httpsPort}/tester`;
    const localUrl = `http://127.0.0.1:${this.httpPort}/tester`;
    const now = Date.now();
    // Prune stale HTTP-only clients older than 8s
    for (const [id, c] of this.clients.entries()) {
      if (!c._ws && now - c.lastSeenMs > 8000) this.clients.delete(id);
    }
    const clients = [...this.clients.values()].map(({ _ws, ...pub }) => pub);
    return {
      running: this.running,
      lanIp: this.lanIp,
      httpsPort: this.httpsPort,
      httpPort: this.httpPort,
      httpsUrl,
      localUrl,
      qrSvg: this.qrSvg,
      clientCount: clients.length,
      clients,
    };
  }

  _emitState() {
    this.emit('state', this.getStatus());
  }

  _handleHttpRequest(req, res) {
    const pathname = (req.url || '/').split('?')[0];
    if (req.method === 'POST' && pathname === '/api/telemetry') {
      const chunks = [];
      let total = 0;
      req.on('data', (c) => { if (total < 16384) chunks.push(c); total += c.length; });
      req.on('end', () => {
        try {
          const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          const key = `http:${req.socket.remoteAddress || 'local'}`;
          this.clients.set(key, {
            id: key,
            remote: req.socket.remoteAddress || 'local',
            ...data,
            lastSeenMs: Date.now(),
            _ws: false,
          });
          this._emitState();
        } catch (_) {}
        res.writeHead(204);
        res.end();
      });
      return;
    }

    if (pathname === '/' || pathname === '/tester' || pathname === '/tester/') {
      const html = Buffer.from(buildTesterHtml(), 'utf8');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': html.length,
        'Cache-Control': 'no-store',
      });
      res.end(html);
      return;
    }

    if (pathname === '/health') {
      const body = Buffer.from(JSON.stringify({ ok: true, clients: this.clients.size }), 'utf8');
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': body.length });
      res.end(body);
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
  }

  _handleUpgrade(req, sock, head) {
    const pathname = (req.url || '/').split('?')[0];
    const key = req.headers['sec-websocket-key'];
    if (pathname !== '/ws' || !key) {
      sock.destroy();
      return;
    }
    const accept = crypto
      .createHash('sha1')
      .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64');
    sock.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );

    const id = `ws-${this._nextClientId++}`;
    const remote = String(req.socket.remoteAddress || 'client').replace(/^::ffff:/, '');
    this.clients.set(id, {
      id,
      remote,
      width: 0,
      height: 0,
      fps: 0,
      aspect: '—',
      orientation: 'portrait',
      facing: 'user',
      preset: '480x640@30',
      label: 'Connecting...',
      readyState: 'live',
      lastSeenMs: Date.now(),
      _ws: true,
    });
    this._emitState();

    const tap = new WsFrameTap((text) => {
      try {
        const data = JSON.parse(text);
        this.clients.set(id, {
          id,
          remote,
          ...data,
          lastSeenMs: Date.now(),
          _ws: true,
        });
        this._emitState();
      } catch (_) {}
    });

    if (head && head.length) tap.push(head);
    sock.on('data', (chunk) => tap.push(chunk));
    const done = () => {
      if (this.clients.delete(id)) this._emitState();
      try { sock.destroy(); } catch (_) {}
    };
    sock.on('end', done);
    sock.on('close', done);
    sock.on('error', done);
  }

  async start({ httpsPort = 8443, httpPort = 8444, caDir } = {}) {
    if (this.running) return this.getStatus();
    this.lanIp = getLanIp();
    const ca = ensureCa(caDir);
    const certPair = createMultiSanCert([this.lanIp, '127.0.0.1', 'localhost'], ca);

    const listenWithFallback = (server, port, host) =>
      new Promise((resolve, reject) => {
        server.once('error', (err) => {
          if (err && err.code === 'EADDRINUSE' && port !== 0) {
            server.listen(0, host, () => resolve(server.address().port));
          } else {
            reject(err);
          }
        });
        server.listen(port, host, () => resolve(server.address().port));
      });

    this.httpsServer = https.createServer({ key: certPair.key, cert: certPair.cert }, (req, res) =>
      this._handleHttpRequest(req, res)
    );
    this.httpsServer.on('upgrade', (req, sock, head) => this._handleUpgrade(req, sock, head));
    this.httpsServer.on('connection', (s) => {
      this.sockets.add(s);
      s.on('close', () => this.sockets.delete(s));
    });

    this.httpServer = http.createServer((req, res) => this._handleHttpRequest(req, res));
    this.httpServer.on('upgrade', (req, sock, head) => this._handleUpgrade(req, sock, head));
    this.httpServer.on('connection', (s) => {
      this.sockets.add(s);
      s.on('close', () => this.sockets.delete(s));
    });

    this.httpsPort = await listenWithFallback(this.httpsServer, httpsPort, '0.0.0.0');
    this.httpPort = await listenWithFallback(this.httpServer, httpPort, '127.0.0.1');
    this.running = true;

    const httpsUrl = `https://${this.lanIp}:${this.httpsPort}/tester`;
    this.qrSvg = await QRCode.toString(httpsUrl, {
      type: 'svg',
      margin: 1,
      color: { dark: '#111216', light: '#00000000' },
    });

    const st = this.getStatus();
    this.emit('state', st);
    return st;
  }

  async stop() {
    this.running = false;
    this.clients.clear();
    for (const s of [...this.sockets]) {
      try { s.destroy(); } catch (_) {}
    }
    this.sockets.clear();
    const closes = [];
    if (this.httpsServer) {
      const s = this.httpsServer;
      this.httpsServer = null;
      closes.push(new Promise((r) => s.close(() => r())));
    }
    if (this.httpServer) {
      const s = this.httpServer;
      this.httpServer = null;
      closes.push(new Promise((r) => s.close(() => r())));
    }
    await Promise.all(closes);
    this.emit('state', this.getStatus());
  }
}

module.exports = { CameraTesterServer, buildTesterHtml, createMultiSanCert, TESTER_PRESETS };
