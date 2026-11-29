'use strict';
// Built-in pure-Node HTTP/HTTPS/WSS capture proxy for SpecterCam Studio.
// Zero external binaries (no mitmdump); works identically on macOS and Windows.
// Safety: local CA is served ONLY via user-initiated Safari download at /ca.crt.
// Never touches iOS keychain, truststore, or system files over SSH.
const EventEmitter = require('events');
const fs = require('fs');
const http = require('http');
const https = require('https');
const net = require('net');
const os = require('os');
const path = require('path');
const tls = require('tls');
const zlib = require('zlib');
const forge = require('node-forge');
const QRCode = require('qrcode');
const { parseWsDetectMessage } = require('./har');
const PKG_VERSION = (() => {
  try { return require('../package.json').version || '1.2.0'; } catch (_) { return '1.2.0'; }
})();

const MAX_BODY_CAPTURE = 256 * 1024;
const MAX_WS_TEXT = 128 * 1024;

function getLanIp() {
  const ifaces = os.networkInterfaces();
  const preferred = [];
  const fallback = [];
  for (const [name, list] of Object.entries(ifaces)) {
    for (const addr of list || []) {
      if (addr.family !== 'IPv4' || addr.internal) continue;
      const ip = addr.address;
      if (ip.startsWith('169.254.')) continue; // link-local
      // Deprioritize Tailscale CGNAT (100.64.0.0/10) if a real LAN IP exists
      const parts = ip.split('.').map(Number);
      const isTailscale = parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
      const isPrivateLan =
        parts[0] === 192 && parts[1] === 168 ||
        parts[0] === 10 ||
        (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31);
      if (isPrivateLan && !isTailscale) {
        preferred.push({ name, ip });
      } else {
        fallback.push({ name, ip });
      }
    }
  }
  const wifi = preferred.find((x) => /^(en0|wi-fi|wlan)/i.test(x.name));
  if (wifi) return wifi.ip;
  if (preferred.length) return preferred[0].ip;
  if (fallback.length) return fallback[0].ip;
  return '127.0.0.1';
}

function randomSerial() {
  const bytes = forge.random.getBytesSync(16);
  let hex = forge.util.bytesToHex(bytes);
  // Ensure positive ASN.1 integer (MSB < 0x80)
  hex = ('0' + (parseInt(hex.slice(0, 2), 16) & 0x7f).toString(16)).slice(-2) + hex.slice(2);
  return hex;
}

function ensureCa(caDir) {
  fs.mkdirSync(caDir, { recursive: true });
  const keyPath = path.join(caDir, 'spectercam-studio-ca.key');
  const pemPath = path.join(caDir, 'spectercam-studio-ca.pem');
  const derPath = path.join(caDir, 'spectercam-studio-ca.crt');

  if (fs.existsSync(keyPath) && fs.existsSync(pemPath) && fs.existsSync(derPath)) {
    const keyPem = fs.readFileSync(keyPath, 'utf8');
    const certPem = fs.readFileSync(pemPath, 'utf8');
    const certDer = fs.readFileSync(derPath);
    return {
      keyPath, pemPath, derPath, keyPem, certPem, certDer,
      privateKey: forge.pki.privateKeyFromPem(keyPem),
      cert: forge.pki.certificateFromPem(certPem),
    };
  }

  const keys = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = randomSerial();
  const now = new Date();
  cert.validity.notBefore = new Date(now.getTime() - 24 * 3600 * 1000);
  cert.validity.notAfter = new Date(now.getTime() + 10 * 365 * 24 * 3600 * 1000);

  const attrs = [
    { name: 'commonName', value: 'SpecterCam Studio Local CA' },
    { name: 'organizationName', value: 'SpecterCam Studio' },
  ];
  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  cert.setExtensions([
    { name: 'basicConstraints', cA: true, critical: true },
    { name: 'keyUsage', keyCertSign: true, cRLSign: true, digitalSignature: true, critical: true },
    { name: 'subjectKeyIdentifier' },
  ]);
  cert.sign(keys.privateKey, forge.md.sha256.create());

  const keyPem = forge.pki.privateKeyToPem(keys.privateKey);
  const certPem = forge.pki.certificateToPem(cert);
  const asn1 = forge.pki.certificateToAsn1(cert);
  const derBytes = forge.asn1.toDer(asn1).getBytes();
  const certDer = Buffer.from(derBytes, 'binary');

  fs.writeFileSync(keyPath, keyPem, { mode: 0o600 });
  fs.writeFileSync(pemPath, certPem, 'utf8');
  fs.writeFileSync(derPath, certDer);

  return {
    keyPath, pemPath, derPath, keyPem, certPem, certDer,
    privateKey: keys.privateKey,
    cert,
  };
}

function createHostCert(hostname, ca) {
  const cleanHost = String(hostname || 'localhost').replace(/^\[|\]$/g, '');
  const isIp = net.isIP(cleanHost) !== 0;
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = randomSerial();
  const now = new Date();
  cert.validity.notBefore = new Date(now.getTime() - 24 * 3600 * 1000);
  // Keep <= 398 days for modern iOS / Safari leaf certificate compliance
  cert.validity.notAfter = new Date(now.getTime() + 365 * 24 * 3600 * 1000);

  cert.setSubject([{ name: 'commonName', value: cleanHost }]);
  cert.setIssuer(ca.cert.subject.attributes);
  cert.setExtensions([
    { name: 'basicConstraints', cA: false },
    { name: 'keyUsage', digitalSignature: true, keyEncipherment: true, critical: true },
    { name: 'extKeyUsage', serverAuth: true },
    {
      name: 'subjectAltName',
      altNames: [isIp ? { type: 7, ip: cleanHost } : { type: 2, value: cleanHost }],
    },
  ]);
  cert.sign(ca.privateKey, forge.md.sha256.create());
  return {
    key: forge.pki.privateKeyToPem(keys.privateKey),
    cert: forge.pki.certificateToPem(cert),
  };
}

// Standards-compliant incremental RFC 6455 + RFC 7692 (permessage-deflate) WebSocket frame tap.
class WsFrameTap {
  constructor(onTextFrame) {
    this.onTextFrame = onTextFrame;
    this.buf = Buffer.alloc(0);
    this.fragChunks = [];
    this.fragBytes = 0;
    this.inTextFrag = false;
    this.fragCompressed = false;
  }

  push(chunk) {
    if (!chunk || !chunk.length) return;
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : Buffer.from(chunk);
    while (this.buf.length >= 2) {
      const b0 = this.buf[0];
      const b1 = this.buf[1];
      const fin = (b0 & 0x80) !== 0;
      const rsv1 = (b0 & 0x40) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let off = 2;

      if (len === 126) {
        if (this.buf.length < off + 2) return;
        len = this.buf.readUInt16BE(off);
        off += 2;
      } else if (len === 127) {
        if (this.buf.length < off + 8) return;
        const big = this.buf.readBigUInt64BE(off);
        len = Number(big);
        off += 8;
      }
      if (masked) {
        if (this.buf.length < off + 4) return;
      }
      const maskOff = off;
      if (masked) off += 4;
      if (this.buf.length < off + len) return;

      let payload = this.buf.subarray(off, off + len);
      if (masked) {
        const unmasked = Buffer.allocUnsafe(len);
        for (let i = 0; i < len; i++) {
          unmasked[i] = payload[i] ^ this.buf[maskOff + (i & 3)];
        }
        payload = unmasked;
      } else {
        payload = Buffer.from(payload);
      }
      this.buf = (off + len < this.buf.length)
        ? Buffer.from(this.buf.subarray(off + len))
        : Buffer.alloc(0);

      // Control frames (0x8 close, 0x9 ping, 0xA pong) may be interleaved inside fragmented messages
      if (opcode >= 0x8) continue;

      if (opcode === 0x1) { // Text frame
        if (fin) {
          this.inTextFrag = false;
          this.fragChunks = [];
          this.fragBytes = 0;
          this.fragCompressed = false;
          this._emit(payload, rsv1);
        } else {
          this.inTextFrag = true;
          this.fragCompressed = rsv1;
          this.fragChunks = [payload];
          this.fragBytes = payload.length;
        }
      } else if (opcode === 0x0 && this.inTextFrag) { // Continuation frame
        if (this.fragBytes < MAX_WS_TEXT * 2) {
          this.fragChunks.push(payload);
          this.fragBytes += payload.length;
        }
        if (fin) {
          const joined = Buffer.concat(this.fragChunks);
          const wasCompressed = this.fragCompressed;
          this.inTextFrag = false;
          this.fragChunks = [];
          this.fragBytes = 0;
          this.fragCompressed = false;
          this._emit(joined, wasCompressed);
        }
      } else if (opcode === 0x2) { // Binary frame resets any stale text fragment state
        this.inTextFrag = false;
        this.fragChunks = [];
        this.fragBytes = 0;
        this.fragCompressed = false;
      }
    }
  }

  _emit(buf, compressed = false) {
    if (!this.onTextFrame) return;
    let out = buf;
    if (compressed && out.length) {
      try {
        // RFC 7692 Section 7.2.2: append 0x00 0x00 0xff 0xff flush tail before raw inflate
        const withTail = Buffer.concat([out, Buffer.from([0x00, 0x00, 0xff, 0xff])]);
        out = zlib.inflateRawSync(withTail);
      } catch (_) {
        try {
          out = zlib.inflateRawSync(out);
        } catch (__) {
          // Leave raw buffer if stream uses sliding-window context takeover
        }
      }
    }
    const text = out.length > MAX_WS_TEXT
      ? out.subarray(0, MAX_WS_TEXT).toString('utf8')
      : out.toString('utf8');
    this.onTextFrame(text);
  }
}

function isDetectMessage(text) {
  const parsed = parseWsDetectMessage(text);
  return parsed.isDetect ? (parsed.mask || parsed.evName || 'detect') : null;
}

function headersObjToHar(headers) {
  const out = [];
  for (const [name, val] of Object.entries(headers || {})) {
    if (Array.isArray(val)) {
      for (const v of val) out.push({ name, value: String(v) });
    } else if (val !== undefined) {
      out.push({ name, value: String(val) });
    }
  }
  return out;
}

function isTextMime(mime) {
  const m = String(mime || '').toLowerCase();
  return /json|text|javascript|xml|sdp|x-www-form-urlencoded|application\/sdp/.test(m);
}

function buildMobileSetupHtml(lanIp, port) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>SpecterCam Studio Certificate</title>
<style>
  body { margin:0; font-family:-apple-system,BlinkMacSystemFont,sans-serif; background:#141518; color:#f1f2f4; padding:24px; line-height:1.5; }
  .card { max-width:440px; margin:24px auto; background:#1b1c20; border:1px solid #2c2e37; border-radius:12px; padding:22px; }
  h1 { margin:0 0 8px; font-size:20px; }
  p { margin:0 0 14px; color:#a4a8b6; font-size:14px; }
  .btn { display:block; text-align:center; padding:14px 18px; border-radius:8px; background:#38bdf8; color:#041926; font-weight:700; text-decoration:none; font-size:16px; margin:18px 0; }
  ol { padding-left:20px; margin:0; color:#c6c8d0; font-size:14px; }
  li { margin-bottom:8px; }
  code { font-family:ui-monospace,monospace; background:#141518; padding:2px 6px; border-radius:4px; color:#f1f2f4; }
</style>
</head>
<body>
  <div class="card">
    <h1>SpecterCam Studio Local CA</h1>
    <p>Install this certificate once on your iPhone so SpecterCam Studio can capture HTTPS and WebSocket traffic without Safari Dev Mode.</p>
    <a class="btn" href="/ca.crt">Download Certificate Profile</a>
    <ol>
      <li>Tap <b>Allow</b> when Safari asks to download the configuration profile.</li>
      <li>Open <b>Settings → Profile Downloaded</b> and tap <b>Install</b>.</li>
      <li>Open <b>Settings → General → About → Certificate Trust Settings</b> and enable full trust for <b>SpecterCam Studio Local CA</b>.</li>
      <li>In <b>Settings → Wi-Fi → (i) → Configure Proxy → Manual</b>, set Server to <code>${lanIp}</code> and Port to <code>${port}</code>.</li>
    </ol>
  </div>
</body>
</html>`;
}

class CaptureProxy extends EventEmitter {
  constructor() {
    super();
    this.server = null;
    this.mitmHttp = null;
    this.ca = null;
    this.certCache = new Map();
    this.port = 8888;
    this.lanIp = getLanIp();
    this.running = false;
    this.recording = false;
    this.allowInsecureUpstream = false;
    this.entries = [];
    this.stats = this._emptyStats();
    this.sockets = new Set();
    this.qrSvg = '';
    this._statsTimer = null;
  }

  _emptyStats() {
    return {
      requests: 0,
      wsConnections: 0,
      wsFrames: 0,
      detectEvents: 0,
      lastDetectMask: null,
      startedAt: null,
    };
  }

  _emitStatsSoon() {
    if (this._statsTimer) return;
    this._statsTimer = setTimeout(() => {
      this._statsTimer = null;
      this.emit('stats', this.getStatus());
    }, 100);
  }

  getStatus() {
    const caUrl = `http://${this.lanIp}:${this.port}/ca.crt`;
    const setupUrl = `http://${this.lanIp}:${this.port}/`;
    return {
      running: this.running,
      recording: this.recording,
      lanIp: this.lanIp,
      port: this.port,
      caUrl,
      setupUrl,
      qrSvg: this.qrSvg,
      stats: { ...this.stats },
    };
  }

  _getHostCert(hostname) {
    const key = String(hostname || 'localhost').toLowerCase();
    let pair = this.certCache.get(key);
    if (!pair) {
      pair = createHostCert(key, this.ca);
      this.certCache.set(key, pair);
    }
    return pair;
  }

  async start({ port = 8888, caDir, allowInsecureUpstream = false } = {}) {
    if (this.running) return this.getStatus();
    this.allowInsecureUpstream = !!allowInsecureUpstream;
    this.lanIp = getLanIp();
    this.ca = ensureCa(caDir);

    // Internal HTTP server receives decrypted TLS sockets from CONNECT tunnels
    this.mitmHttp = http.createServer((req, res) => {
      this._handleHttpRequest(req, res, { isTls: true });
    });
    this.mitmHttp.on('upgrade', (req, clientSock, head) => {
      this._handleUpgrade(req, clientSock, head, { isTls: true });
    });
    this.mitmHttp.on('clientError', (_err, sock) => {
      try { sock.destroy(); } catch (_) {}
    });

    this.server = http.createServer((req, res) => {
      this._handlePlainProxyRequest(req, res);
    });
    this.server.on('connect', (req, clientSock, head) => {
      this._handleConnect(req, clientSock, head);
    });
    this.server.on('upgrade', (req, clientSock, head) => {
      this._handleUpgrade(req, clientSock, head, { isTls: false });
    });
    this.server.on('connection', (sock) => {
      this.sockets.add(sock);
      sock.on('close', () => this.sockets.delete(sock));
    });
    this.server.on('clientError', (_err, sock) => {
      try { sock.destroy(); } catch (_) {}
    });

    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(port, '0.0.0.0', () => {
        this.server.removeListener('error', reject);
        resolve();
      });
    });

    const addr = this.server.address();
    this.port = addr && typeof addr === 'object' ? addr.port : port;
    this.running = true;

    const setupUrl = `http://${this.lanIp}:${this.port}/`;
    this.qrSvg = await QRCode.toString(setupUrl, {
      type: 'svg',
      margin: 1,
      color: { dark: '#111216', light: '#00000000' },
    });

    const st = this.getStatus();
    this.emit('stats', st);
    return st;
  }

  beginRecording() {
    this.entries = [];
    this.stats = this._emptyStats();
    this.stats.startedAt = new Date().toISOString();
    this.recording = true;
    const st = this.getStatus();
    this.emit('stats', st);
    return st;
  }

  stopRecording(outHarPath) {
    this.recording = false;
    const harObj = {
      log: {
        version: '1.2',
        creator: { name: 'SpecterCam Studio', version: PKG_VERSION },
        entries: this.entries.slice(),
      },
    };
    if (outHarPath) {
      fs.mkdirSync(path.dirname(outHarPath), { recursive: true });
      fs.writeFileSync(outHarPath, JSON.stringify(harObj, null, 2), 'utf8');
    }
    const snapshot = {
      harPath: outHarPath || null,
      har: harObj,
      stats: { ...this.stats },
    };
    this.emit('stats', this.getStatus());
    return snapshot;
  }

  async stop() {
    this.recording = false;
    this.running = false;
    if (this._statsTimer) {
      clearTimeout(this._statsTimer);
      this._statsTimer = null;
    }
    for (const sock of [...this.sockets]) {
      try { sock.destroy(); } catch (_) {}
    }
    this.sockets.clear();
    if (this.server) {
      const s = this.server;
      this.server = null;
      await new Promise((resolve) => s.close(() => resolve()));
    }
    if (this.mitmHttp) {
      this.mitmHttp.close();
      this.mitmHttp = null;
    }
    this.emit('stats', this.getStatus());
  }

  _isSelfRequest(req) {
    const rawUrl = req.url || '/';
    const hostHdr = String(req.headers.host || '').toLowerCase();
    const selfHosts = new Set([
      `${this.lanIp}:${this.port}`,
      `127.0.0.1:${this.port}`,
      `localhost:${this.port}`,
      'spectercam.local',
      'ca.spectercam.local',
    ]);
    if (rawUrl.startsWith('/')) return true;
    try {
      const u = new URL(rawUrl);
      if (selfHosts.has(u.host.toLowerCase())) return true;
      if (u.pathname === '/ca.crt' && (u.hostname === this.lanIp || u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === 'spectercam.local')) {
        return true;
      }
    } catch (_) {}
    return selfHosts.has(hostHdr);
  }

  _serveLocalSetup(req, res) {
    let pathname = '/';
    try {
      pathname = req.url.startsWith('/') ? req.url.split('?')[0] : new URL(req.url).pathname;
    } catch (_) {}

    if (pathname === '/ca.crt' || pathname === '/ca.cer' || pathname === '/cert') {
      res.writeHead(200, {
        'Content-Type': 'application/x-x509-ca-cert',
        'Content-Disposition': 'attachment; filename="SpecterCam-Studio-CA.crt"',
        'Content-Length': this.ca.certDer.length,
        'Cache-Control': 'no-store',
      });
      res.end(this.ca.certDer);
      return;
    }
    if (pathname === '/ca.pem') {
      const buf = Buffer.from(this.ca.certPem, 'utf8');
      res.writeHead(200, {
        'Content-Type': 'application/x-pem-file',
        'Content-Disposition': 'attachment; filename="SpecterCam-Studio-CA.pem"',
        'Content-Length': buf.length,
      });
      res.end(buf);
      return;
    }
    const html = Buffer.from(buildMobileSetupHtml(this.lanIp, this.port), 'utf8');
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': html.length,
      'Cache-Control': 'no-store',
    });
    res.end(html);
  }

  _handlePlainProxyRequest(req, res) {
    if (this._isSelfRequest(req)) {
      this._serveLocalSetup(req, res);
      return;
    }
    this._handleHttpRequest(req, res, { isTls: false });
  }

  _handleConnect(req, clientSock, head) {
    const [rawHost, rawPort] = String(req.url || '').split(':');
    const hostname = rawHost || 'localhost';
    const port = Number(rawPort) || 443;

    clientSock.write('HTTP/1.1 200 Connection Established\r\n\r\n');

    const pair = this._getHostCert(hostname);
    const tlsSock = new tls.TLSSocket(clientSock, {
      isServer: true,
      key: pair.key,
      cert: pair.cert,
      SNICallback: (servername, cb) => {
        try {
          const p = this._getHostCert(servername || hostname);
          cb(null, tls.createSecureContext({ key: p.key, cert: p.cert }));
        } catch (e) {
          cb(e);
        }
      },
    });
    tlsSock._spcamTargetHost = hostname;
    tlsSock._spcamTargetPort = port;
    this.sockets.add(tlsSock);
    tlsSock.on('close', () => this.sockets.delete(tlsSock));
    tlsSock.on('error', () => {
      try { clientSock.destroy(); } catch (_) {}
    });

    if (head && head.length) {
      clientSock.unshift(head);
    }
    this.mitmHttp.emit('connection', tlsSock);
  }

  _handleHttpRequest(req, res, { isTls }) {
    const startedDateTime = new Date().toISOString();
    const t0 = performance.now();

    let targetUrl;
    try {
      if (/^https?:\/\//i.test(req.url || '')) {
        targetUrl = new URL(req.url);
      } else {
        const hostHdr = req.headers.host || `${req.socket._spcamTargetHost || 'localhost'}:${req.socket._spcamTargetPort || (isTls ? 443 : 80)}`;
        targetUrl = new URL(`${isTls ? 'https' : 'http'}://${hostHdr}${req.url || '/'}`);
      }
    } catch {
      res.writeHead(400);
      res.end('Bad proxy URL');
      return;
    }

    const reqChunks = [];
    let reqBytes = 0;
    req.on('data', (c) => {
      if (reqBytes < MAX_BODY_CAPTURE) reqChunks.push(c);
      reqBytes += c.length;
    });

    const headers = { ...req.headers };
    delete headers['proxy-connection'];
    delete headers['proxy-authorization'];
    // Avoid compressed response text when recording so JSON/SDP inspection works cleanly
    if (this.recording) {
      headers['accept-encoding'] = 'identity';
    }

    const clientMod = targetUrl.protocol === 'https:' ? https : http;
    const upReq = clientMod.request({
      hostname: targetUrl.hostname,
      port: targetUrl.port || (targetUrl.protocol === 'https:' ? 443 : 80),
      path: `${targetUrl.pathname}${targetUrl.search}`,
      method: req.method,
      headers,
      rejectUnauthorized: !this.allowInsecureUpstream,
    }, (upRes) => {
      const respChunks = [];
      let respBytes = 0;
      const mime = String(upRes.headers['content-type'] || '');
      const captureRespBody = this.recording && isTextMime(mime);

      res.writeHead(upRes.statusCode || 502, upRes.headers);
      upRes.on('data', (c) => {
        if (captureRespBody && respBytes < MAX_BODY_CAPTURE) respChunks.push(c);
        respBytes += c.length;
        res.write(c);
      });
      upRes.on('end', () => {
        res.end();
        if (this.recording) {
          const elapsed = Number((performance.now() - t0).toFixed(1));
          const reqBodyBuf = reqChunks.length ? Buffer.concat(reqChunks) : null;
          const respBodyBuf = respChunks.length ? Buffer.concat(respChunks) : null;
          const entry = {
            startedDateTime,
            time: elapsed,
            request: {
              method: req.method || 'GET',
              url: targetUrl.toString(),
              httpVersion: 'HTTP/1.1',
              headers: headersObjToHar(req.headers),
              queryString: [...targetUrl.searchParams.entries()].map(([name, value]) => ({ name, value })),
              cookies: [],
              headersSize: -1,
              bodySize: reqBytes,
              ...(reqBodyBuf && reqBodyBuf.length && isTextMime(req.headers['content-type'])
                ? { postData: { mimeType: String(req.headers['content-type'] || ''), text: reqBodyBuf.toString('utf8') } }
                : {}),
            },
            response: {
              status: upRes.statusCode || 0,
              statusText: upRes.statusMessage || '',
              httpVersion: 'HTTP/1.1',
              headers: headersObjToHar(upRes.headers),
              cookies: [],
              content: {
                size: respBytes,
                mimeType: mime,
                ...(respBodyBuf ? { text: respBodyBuf.toString('utf8') } : {}),
              },
              redirectURL: upRes.headers.location || '',
              headersSize: -1,
              bodySize: respBytes,
            },
            cache: {},
            timings: { send: 0, wait: elapsed, receive: 0 },
          };
          this.entries.push(entry);
          this.stats.requests++;
          this._emitStatsSoon();
        }
      });
    });

    upReq.on('error', (err) => {
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'text/plain' });
      }
      res.end(`Proxy upstream error: ${err.message}`);
    });

    req.pipe(upReq);
  }

  _handleUpgrade(req, clientSock, head, { isTls }) {
    const startedDateTime = new Date().toISOString();
    const t0 = performance.now();

    let targetHost = req.socket._spcamTargetHost;
    let targetPort = req.socket._spcamTargetPort || (isTls ? 443 : 80);
    let reqPath = req.url || '/';

    if (/^https?:\/\//i.test(reqPath) || /^wss?:\/\//i.test(reqPath)) {
      try {
        const u = new URL(reqPath);
        targetHost = u.hostname;
        targetPort = Number(u.port) || (isTls ? 443 : 80);
        reqPath = `${u.pathname}${u.search}`;
      } catch (_) {}
    } else if (!targetHost && req.headers.host) {
      const [h, p] = req.headers.host.split(':');
      targetHost = h;
      if (p) targetPort = Number(p);
    }

    const wsUrl = `${isTls ? 'wss' : 'ws'}://${targetHost}${(isTls && targetPort === 443) || (!isTls && targetPort === 80) ? '' : ':' + targetPort}${reqPath}`;
    const wsMessages = [];
    let respHeaders = [];
    let entry = null;

    const ensureEntry = () => {
      if (entry || !this.recording) return;
      entry = {
        startedDateTime,
        time: 0,
        request: {
          method: req.method || 'GET',
          url: wsUrl,
          httpVersion: 'HTTP/1.1',
          headers: headersObjToHar(req.headers),
          queryString: [],
          cookies: [],
          headersSize: -1,
          bodySize: 0,
        },
        response: {
          status: 101,
          statusText: 'Switching Protocols',
          httpVersion: 'HTTP/1.1',
          headers: respHeaders,
          cookies: [],
          content: { size: 0, mimeType: 'application/octet-stream' },
          redirectURL: '',
          headersSize: -1,
          bodySize: 0,
        },
        cache: {},
        timings: { send: 0, wait: 0, receive: 0 },
        _webSocketMessages: wsMessages,
      };
      this.entries.push(entry);
      this.stats.requests++;
      this.stats.wsConnections++;
      this._emitStatsSoon();
    };

    if (this.recording) ensureEntry();

    const recordFrame = (dir, text) => {
      if (!this.recording) return;
      ensureEntry();
      wsMessages.push({
        type: dir,
        time: Number((Date.now() / 1000).toFixed(3)),
        opcode: 1,
        data: text,
      });
      this.stats.wsFrames++;
      const det = isDetectMessage(text);
      if (det !== null) {
        this.stats.detectEvents++;
        this.stats.lastDetectMask = det;
      }
      this._emitStatsSoon();
    };

    const upSock = isTls
      ? tls.connect({
          host: targetHost,
          port: targetPort,
          servername: net.isIP(targetHost) ? undefined : targetHost,
          rejectUnauthorized: !this.allowInsecureUpstream,
        })
      : net.connect({ host: targetHost, port: targetPort });

    this.sockets.add(upSock);
    upSock.on('close', () => {
      this.sockets.delete(upSock);
      if (entry) entry.time = Number((performance.now() - t0).toFixed(1));
    });

    const onConnect = () => {
      const hdrLines = [`${req.method || 'GET'} ${reqPath} HTTP/1.1`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const k = req.rawHeaders[i];
        const v = req.rawHeaders[i + 1];
        if (/^proxy-/i.test(k)) continue;
        // Disable permessage-deflate negotiation while recording so frames stay uncompressed
        // (WsFrameTap still inflates RSV1=1 compressed frames if a server compresses anyway).
        if (this.recording && /^sec-websocket-extensions$/i.test(k)) continue;
        hdrLines.push(`${k}: ${v}`);
      }
      upSock.write(hdrLines.join('\r\n') + '\r\n\r\n');

      const clientTap = new WsFrameTap((txt) => recordFrame('send', txt));
      const serverTap = new WsFrameTap((txt) => recordFrame('receive', txt));
      let serverHandshook = false;
      let handshakeBuf = Buffer.alloc(0);

      if (head && head.length) {
        upSock.write(head);
        clientTap.push(head);
      }

      upSock.on('data', (chunk) => {
        clientSock.write(chunk);
        if (!serverHandshook) {
          handshakeBuf = Buffer.concat([handshakeBuf, chunk]);
          const idx = handshakeBuf.indexOf('\r\n\r\n');
          if (idx >= 0) {
            serverHandshook = true;
            const hdrRaw = handshakeBuf.subarray(0, idx).toString('utf8');
            const parsedHdrs = [];
            for (const line of hdrRaw.split('\r\n').slice(1)) {
              const ci = line.indexOf(':');
              if (ci > 0) {
                parsedHdrs.push({ name: line.slice(0, ci).trim(), value: line.slice(ci + 1).trim() });
              }
            }
            respHeaders = parsedHdrs;
            if (entry) entry.response.headers = parsedHdrs;
            const rest = handshakeBuf.subarray(idx + 4);
            handshakeBuf = Buffer.alloc(0);
            if (rest.length) serverTap.push(rest);
          }
        } else {
          serverTap.push(chunk);
        }
      });

      clientSock.on('data', (chunk) => {
        upSock.write(chunk);
        clientTap.push(chunk);
      });
    };

    if (isTls) upSock.once('secureConnect', onConnect);
    else upSock.once('connect', onConnect);

    const teardown = () => {
      try { clientSock.destroy(); } catch (_) {}
      try { upSock.destroy(); } catch (_) {}
    };
    upSock.on('error', teardown);
    upSock.on('end', () => { try { clientSock.end(); } catch (_) {} });
    clientSock.on('error', teardown);
    clientSock.on('end', () => { try { upSock.end(); } catch (_) {} });
  }
}

module.exports = {
  CaptureProxy,
  WsFrameTap,
  ensureCa,
  createHostCert,
  getLanIp,
  isDetectMessage,
};
