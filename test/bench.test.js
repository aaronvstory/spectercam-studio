'use strict';
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const https = require('https');
const os = require('os');
const path = require('path');
const tls = require('tls');

const bench = require('../src/bench');
const har = require('../src/har');
const device = require('../src/device');
const updater = require('../src/updater');
const { CaptureProxy, createHostCert, ensureCa } = require('../src/proxy');
const { CameraTesterServer, buildTesterHtml, TESTER_PRESETS } = require('../src/tester');
const { RunStore } = require('../src/store');

function makeSyntheticDump(outPath, nFrames = 12, w = 160, h = 120, { fps = 15, holdMod5 = false } = {}) {
  const ysz = w * h, uvsz = w * (h >> 1);
  const chunks = [];
  let seed = 0x12345678;
  const nextByte = () => {
    seed ^= (seed << 13); seed ^= (seed >>> 17); seed ^= (seed << 5);
    return (seed >>> 0) & 0xff;
  };
  const stepNs = Math.round(1e9 / fps);
  let srcIdx = 0;
  for (let i = 0; i < nFrames; i++) {
    // When holdMod5=true, simulate 24->30 sample-and-hold (every 5th transition repeats previous base image
    // while still adding fresh independent grain so zero_diff_frames === 0!)
    if (i > 0 && !(holdMod5 && (i % 5 === 0))) {
      srcIdx++;
    }
    const hdr = Buffer.alloc(128);
    hdr.writeBigUInt64LE(BigInt((i + 1) * stepNs), 0);
    hdr.writeBigUInt64LE(BigInt((i + 1) * stepNs), 8);
    hdr.writeUInt32LE(w, 16);
    hdr.writeUInt32LE(h, 20);
    hdr.writeUInt32LE(0x34323076, 24); // '420v'
    hdr.writeUInt32LE(1, 28); // swap_on
    hdr.write('ITU_R_709_2', 32, 'utf8');
    hdr.write('ITU_R_709_2', 64, 'utf8');
    hdr.write('ITU_R_601_4', 96, 'utf8');
    const y = Buffer.alloc(ysz);
    const shiftX = (srcIdx * 4) % w;
    for (let r = 0; r < h; r++) {
      for (let c = 0; c < w; c++) {
        const p = r * w + c;
        // Moving low-frequency spatial pattern so real motion changes 4x4 block means
        const wave = Math.round(28 * Math.sin((2 * Math.PI * (c + shiftX)) / 48) + 18 * Math.cos((2 * Math.PI * (r + srcIdx * 2)) / 64));
        const base = 110 + wave;
        const d = (nextByte() % 5) - 2; // fresh per-frame grain
        y[p] = Math.max(16, Math.min(235, base + d));
      }
    }
    const uv = Buffer.alloc(uvsz, 128);
    chunks.push(hdr, y, uv);
  }
  fs.writeFileSync(outPath, Buffer.concat(chunks));
}

async function runTests() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spcam-studio-test-'));
  try {
    const bundledBase = path.join(__dirname, '..', 'assets', 'sensor_arm0.json');
    const baseline = JSON.parse(fs.readFileSync(bundledBase, 'utf8'));

    // 1. Bench synthetic NV12 dump (pre + deterministic post-VP8 + async parity + oracle verdict)
    const dumpPath = path.join(tmpDir, 'syn.bin');
    makeSyntheticDump(dumpPath);
    const res1 = bench.benchDumpFile(dumpPath, { baseline, targetSize: [160, 120], bitrate: '1000k', runVp8: true });
    const res2 = await bench.benchDumpFileAsync(dumpPath, { baseline, targetSize: [160, 120], bitrate: '1000k', runVp8: true });
    assert.strictEqual(res1.bench1.fourcc, '420v');
    assert.strictEqual(res1.bench1.prim, 'ITU_R_709_2');
    assert.strictEqual(res1.bench1.mtx, 'ITU_R_601_4');
    assert.strictEqual(res1.bench2.zero_diff_frames, 0);
    assert.ok(res1.bench3.b_intercept > 0.5, 'expected non-zero pre-encode variance');
    assert.ok(res1.bench5.hf_lap_var > 0, 'expected positive HF Laplacian variance');
    assert.ok(res1.post_vp8 && res1.post_vp8.metrics, `VP8 pass failed: ${res1.vp8_error}`);
    assert.strictEqual(
      res1.post_vp8.metrics.bench3.b_intercept,
      res2.post_vp8.metrics.bench3.b_intercept,
      'Sync and async VP8 post-encode must be bit-identical'
    );
    const baseVerdict = bench.evaluateOracleVerdict(baseline, baseline);
    assert.strictEqual(baseVerdict.tone, 'pass');
    assert.strictEqual(baseVerdict.passCount, 5);
    assert.strictEqual(baseVerdict.checks.length, 5);
    assert.ok(Array.isArray(baseVerdict.ratios) && baseVerdict.ratios.length >= 10, 'expected exact ratios on every metric');
    assert.strictEqual(baseVerdict.ratios.find((r) => r.key === 'post_b3_int').ratioText, '1.00×');
    console.log('PASS bench (pre + deterministic post-VP8 + async parity + oracle verdict + ratios)');

    // 1b. Dual VP8 profiles (Ingest 480x640@30 936k + Legacy 640x480@15 1000k) & Bench #2 periodic-hold cadence
    assert.strictEqual(bench.VP8_PROFILES.ingest.width, 480);
    assert.strictEqual(bench.VP8_PROFILES.ingest.height, 640);
    assert.strictEqual(bench.VP8_PROFILES.ingest.fps, 30);
    assert.strictEqual(bench.VP8_PROFILES.ingest.bitrate, '936k');
    assert.strictEqual(bench.VP8_PROFILES.ingest.frames, 155);
    assert.strictEqual(bench.VP8_PROFILES.legacy.width, 640);
    assert.strictEqual(bench.VP8_PROFILES.legacy.height, 480);
    assert.strictEqual(bench.VP8_PROFILES.legacy.fps, 15);
    assert.strictEqual(bench.VP8_PROFILES.legacy.bitrate, '1000k');
    assert.strictEqual(bench.VP8_PROFILES.legacy.frames, 60);

    const clean30Path = path.join(tmpDir, 'clean30.bin');
    makeSyntheticDump(clean30Path, 40, 160, 120, { fps: 30, holdMod5: false });
    const clean30 = await bench.benchDumpFileAsync(clean30Path, { baseline, profile: 'ingest', runVp8: true });
    assert.strictEqual(clean30.vp8_profile, 'ingest');
    assert.strictEqual(clean30.post_vp8.bitrate, '936k');
    assert.strictEqual(clean30.post_vp8.fps, 30);
    assert.strictEqual(clean30.bench2.zero_diff_frames, 0);
    assert.strictEqual(clean30.bench2.periodic_hold_detected, false, `false positive hold on clean 30fps: ${JSON.stringify(clean30.bench2)}`);
    assert.strictEqual(clean30.bench2.pass, true);

    const hold24to30Path = path.join(tmpDir, 'hold24to30.bin');
    makeSyntheticDump(hold24to30Path, 45, 160, 120, { fps: 30, holdMod5: true });
    const holdRes = await bench.benchDumpFileAsync(hold24to30Path, { baseline, profile: 'ingest', runVp8: false });
    assert.strictEqual(holdRes.bench2.zero_diff_frames, 0, 'grain must prevent zero_diff_frames > 0');
    assert.ok(holdRes.bench2.mad_6hz_db >= 6.0, `expected 6Hz peak >= 6 dB, got ${holdRes.bench2.mad_6hz_db}`);
    assert.ok(holdRes.bench2.mod5_min_ratio <= 0.70, `expected mod5_min_ratio <= 0.70, got ${holdRes.bench2.mod5_min_ratio}`);
    assert.ok(holdRes.bench2.hold_dup_frames >= 6, `expected >= 6 hold dups, got ${holdRes.bench2.hold_dup_frames}`);
    assert.strictEqual(holdRes.bench2.periodic_hold_detected, true, 'must flag 24->30 sample-and-hold even with grain');
    assert.strictEqual(holdRes.bench2.pass, false);
    const holdVerdict = bench.evaluateOracleVerdict(holdRes, baseline);
    assert.strictEqual(holdVerdict.checks.find((c) => c.id === 'cadence').status, 'fail');
    console.log('PASS bench (Ingest/Legacy VP8 profiles + Bench #2 periodic-hold 24->30 detection under grain)');

    // 2. HAR offline analyzer + visual detect segments + SDP summary + redacted HAR export
    const harPath = path.join(tmpDir, 'sample.har');
    const redactedPath = path.join(tmpDir, 'sample-redacted.har');
    const sampleHar = {
      log: {
        entries: [
          {
            startedDateTime: '2026-11-29T12:00:00.000Z',
            time: 42.5,
            request: {
              method: 'POST',
              url: 'https://example.test/api/session?token=topsecret123&mode=test',
              headers: [
                { name: 'Authorization', value: 'Bearer secret' },
                { name: 'Cookie', value: 'sid=supersecret' },
              ],
              queryString: [
                { name: 'token', value: 'topsecret123' },
                { name: 'mode', value: 'test' },
              ],
            },
            response: {
              status: 200,
              headers: [{ name: 'Set-Cookie', value: 'sid=newsecret' }],
              content: {
                mimeType: 'application/json',
                size: 240,
                text: JSON.stringify({
                  mediaConstraints: { width: 640, height: 480, frameRate: 15 },
                  sdp: 'm=video 9 UDP/TLS/RTP/SAVPF 96\na=rtpmap:96 VP8/90000\nb=AS:1000\n',
                }),
              },
            },
            _webSocketMessages: [
              { type: 'receive', time: 1795953601.0, data: '42["detect","00000"]' },
              { type: 'receive', time: 1795953602.5, data: '42["detect","10000"]' },
              { type: 'receive', time: 1795953604.0, data: '42["detect","11000"]' },
            ],
          },
        ],
      },
    };
    fs.writeFileSync(harPath, JSON.stringify(sampleHar));
    const h = har.analyzeHarFile(harPath);
    assert.strictEqual(h.entry_count, 1);
    assert.strictEqual(h.media_constraints.width, 640);
    assert.strictEqual(h.media_constraints.frameRate, 15);
    assert.strictEqual(h.detect_summary.total_frames, 3);
    assert.strictEqual(h.detect_summary.transitions.length, 3);
    assert.strictEqual(h.detect_summary.segments.length, 3);
    assert.strictEqual(h.detect_summary.segments[0].duration_s, 1.5);
    assert.strictEqual(h.sdp_summary.codecs[0], 'VP8/90000 (pt 96)');
    assert.ok(!JSON.stringify(h).includes('Bearer secret'), 'auth header must never appear in output');

    const redStats = har.exportRedactedHar(harPath, redactedPath);
    const redRaw = fs.readFileSync(redactedPath, 'utf8');
    assert.ok(redStats.headersRedacted >= 3, 'expected Authorization, Cookie, Set-Cookie redacted');
    assert.ok(redStats.paramsRedacted >= 2, 'expected token query param redacted');
    assert.ok(!redRaw.includes('Bearer secret'), 'redacted HAR must strip Authorization');
    assert.ok(!redRaw.includes('supersecret'), 'redacted HAR must strip Cookie');
    assert.ok(!redRaw.includes('topsecret123'), 'redacted HAR must strip token param');
    assert.ok(redRaw.includes('mode=test'), 'non-sensitive params must be preserved');
    console.log('PASS har (constraints + detect segments + SDP summary + redacted export)');

    // 3. RunStore CRUD (seed, append, update, delete, baseline protection)
    const store = new RunStore(path.join(tmpDir, 'runs'), bundledBase);
    const initialRows = store.listRows();
    assert.strictEqual(initialRows.length, 1);
    assert.strictEqual(initialRows[0].label, 'sensor_arm0');
    store.appendRow({
      timestamp: '2026-11-29 21:50',
      label: 'run01_test',
      build_ver: '2.9.34',
      engine_text_sha8: '9a01fde0',
      engine_mode: 'KEYED',
      poolguard: '1', coltag: '1', lowlat: '1', grain: '1', mirror: '0',
      clip_name: 'current.mov', clip_sha8: 'ebede54d',
      pre_b3_int: '4.431', post_b3_int: '0.264', post_b3_ratio: '0.48x',
      post_lag1: '+0.1840', post_8x8_db: '-1.76dB', pre_hf_lap: '89.2', pre_hf_hp: '5.16',
      verdict: 'PASS', mask_present: 'yes', notes: 'comma, "quoted", pipe|ok',
    });
    assert.strictEqual(store.listRows().length, 2);
    const upd = store.updateRow('run01_test', { verdict: 'RETRY', notes: 'updated note', liveness_status: 'FAIL', pdf_checks: '10 / 11' });
    assert.strictEqual(upd.verdict, 'RETRY');
    assert.strictEqual(upd.notes, 'updated note');
    assert.strictEqual(upd.liveness_status, 'FAIL');
    assert.strictEqual(upd.pdf_checks, '10 / 11');
    const folderObj = store.createRunFolder('run01_test');
    store.updateRow('run01_test', { run_folder: folderObj.folderName });
    fs.writeFileSync(path.join(folderObj.folderPath, 'oracle.json'), '{}');
    fs.writeFileSync(path.join(folderObj.folderPath, 'vendor_report.pdf'), '%PDF-1.4');
    const arts = store.hasArtifacts('run01_test');
    assert.strictEqual(arts.folder, true);
    assert.strictEqual(arts.json, true);
    assert.strictEqual(arts.pdf, true);
    const exportMirror = path.join(tmpDir, 'export-mirror');
    const mirrored = store.mirrorToExportDir(exportMirror, folderObj.folderName);
    assert.ok(mirrored && fs.existsSync(path.join(mirrored, 'oracle.json')));
    assert.ok(fs.existsSync(path.join(exportMirror, 'manifest.csv')));
    assert.ok(fs.existsSync(path.join(exportMirror, 'manifest.md')));
    const blockedDel = store.deleteRow('sensor_arm0');
    assert.strictEqual(blockedDel.ok, false);
    const delRes = store.deleteRow('run01_test');
    assert.strictEqual(delRes.ok, true);
    assert.strictEqual(fs.existsSync(folderObj.folderPath), false, 'deleteRow must remove run folder');
    assert.strictEqual(store.listRows().length, 1);
    console.log('PASS store (seed + run folder + export mirror + PDF manifest cols + delete + baseline protection)');

    // 4. Device helpers (Mach-O SHA-256 fallback + friendly iPhone model + SSH host:port target parsing)
    const sha = device.machoTextSha256(Buffer.from('spectercam-studio-test'));
    assert.strictEqual(sha.length, 64);
    assert.strictEqual(device.friendlyModel('iPhone12,1'), 'iPhone 11');
    assert.strictEqual(device.friendlyModel('iPhone12,8'), 'iPhone SE (2nd gen)');
    assert.deepStrictEqual(device.parseTarget('192.168.1.100'), { user: 'root', host: '192.168.1.100', port: null, error: null });
    assert.deepStrictEqual(device.parseTarget('127.0.0.1:2222'), { user: 'root', host: '127.0.0.1', port: '2222', error: null });
    assert.deepStrictEqual(device.parseTarget('mobile@127.0.0.1:2222'), { user: 'mobile', host: '127.0.0.1', port: '2222', error: null });
    assert.deepStrictEqual(device.parseTarget('[::1]:2222'), { user: 'root', host: '::1', port: '2222', error: null });
    assert.ok(device.parseTarget('127.0.0.1:0').error);
    assert.ok(device.parseTarget('127.0.0.1:99999').error);
    const sshBuilt = device.buildSshArgs('root@127.0.0.1:2222', '', 'echo ok');
    assert.strictEqual(sshBuilt.error, null);
    assert.ok(sshBuilt.args.includes('-p') && sshBuilt.args.includes('2222'));
    const scpBuilt = device.buildScpArgs('[::1]:2222', '', '/var/jb/tmp/a', 'a');
    assert.strictEqual(scpBuilt.error, null);
    assert.ok(scpBuilt.args.includes('-P') && scpBuilt.args.includes('2222'));
    console.log('PASS device (pure-JS Mach-O SHA-256 + iPhone model + SSH host:port parsing)');

    // 5. Auto-updater logic (semver compare, trusted URL check, mock GitHub check, dev-mode guard)
    assert.ok(updater.cmpVer('1.1.0', '1.0.0') > 0);
    assert.strictEqual(updater.cmpVer('v1.1.0', '1.1.0'), 0);
    assert.ok(updater.cmpVer('1.0.9', '1.1.0') < 0);
    assert.strictEqual(updater.trusted('https://github.com/aaronvstory/spectercam-studio/releases/download/v1.1.0/test.zip'), true);
    assert.strictEqual(updater.trusted('https://evil.example/payload.zip'), false);
    assert.strictEqual(updater.macAppRoot('/Applications/SpecterCam Studio.app/Contents/MacOS/SpecterCam Studio'), '/Applications/SpecterCam Studio.app');
    assert.strictEqual(updater.installKind({ isPackaged: false }), 'dev');

    const mockFetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        tag_name: 'v1.2.0',
        html_url: 'https://github.com/aaronvstory/spectercam-studio/releases/tag/v1.2.0',
        body: 'Release notes',
        assets: [
          {
            name: 'SpecterCam-Studio-1.2.0-mac-arm64.zip',
            browser_download_url: 'https://github.com/aaronvstory/spectercam-studio/releases/download/v1.2.0/SpecterCam-Studio-1.2.0-mac-arm64.zip',
            size: 50000000,
          },
          {
            name: 'SpecterCam-Studio-1.2.0-win-x64-nsis.exe',
            browser_download_url: 'https://github.com/aaronvstory/spectercam-studio/releases/download/v1.2.0/SpecterCam-Studio-1.2.0-win-x64-nsis.exe',
            size: 60000000,
          },
        ],
      }),
    });
    const macRel = await updater.checkLatest({ current: '1.1.0', platform: 'darwin', arch: 'arm64', fetch: mockFetch });
    assert.strictEqual(macRel.version, '1.2.0');
    assert.ok(macRel.zip && macRel.zip.name.endsWith('.zip'));
    const winRel = await updater.checkLatest({ current: '1.1.0', platform: 'win32', arch: 'x64', fetch: mockFetch });
    assert.ok(winRel.installer && winRel.installer.name.endsWith('-nsis.exe'));
    const upToDate = await updater.checkLatest({ current: '1.2.0', platform: 'darwin', arch: 'arm64', fetch: mockFetch });
    assert.strictEqual(upToDate, null);
    const devGuard = await updater.downloadUpdate(macRel, { isPackaged: false });
    assert.ok(devGuard.error && devGuard.error.includes('development mode'));
    console.log('PASS updater (semver + URL trust + platform asset matching + dev guard)');

    // 6. Built-in MITM CaptureProxy end-to-end (CA cert download + HTTPS + WSS frame capture -> HAR -> har.js)
    const caDir = path.join(tmpDir, 'ca');
    const proxy = new CaptureProxy();
    const pStatus = await proxy.start({ port: 0, caDir, allowInsecureUpstream: true });
    assert.strictEqual(pStatus.running, true);
    assert.ok(pStatus.port > 0);
    assert.ok(pStatus.qrSvg.includes('<svg'), 'expected inline SVG QR code');

    // Fetch /ca.crt directly from proxy
    const caResp = await new Promise((resolve, reject) => {
      http.get(`http://127.0.0.1:${pStatus.port}/ca.crt`, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, ct: res.headers['content-type'], body: Buffer.concat(chunks) }));
      }).on('error', reject);
    });
    assert.strictEqual(caResp.status, 200);
    assert.ok(caResp.ct.includes('x-x509-ca-cert'));
    assert.ok(caResp.body.length > 400, 'expected DER CA certificate');

    // Start local HTTPS + WSS upstream server
    const upCa = ensureCa(path.join(tmpDir, 'up-ca'));
    const upCert = createHostCert('127.0.0.1', upCa);
    const makeWsServerFrame = (text) => {
      const payload = Buffer.from(text, 'utf8');
      const hdr = payload.length < 126
        ? Buffer.from([0x81, payload.length])
        : Buffer.from([0x81, 126, (payload.length >> 8) & 0xff, payload.length & 0xff]);
      return Buffer.concat([hdr, payload]);
    };
    const makeWsClientFrame = (text) => {
      const payload = Buffer.from(text, 'utf8');
      const mask = Buffer.from([0x12, 0x34, 0x56, 0x78]);
      const masked = Buffer.alloc(payload.length);
      for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i & 3];
      return Buffer.concat([Buffer.from([0x81, 0x80 | payload.length]), mask, masked]);
    };

    const upServer = https.createServer({ key: upCert.key, cert: upCert.cert }, (req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        mediaConstraints: { width: 640, height: 480, frameRate: 15 },
        sdp: 'm=video 9 UDP/TLS/RTP/SAVPF 96\na=rtpmap:96 VP8/90000\nb=AS:1000\n',
      }));
    });
    upServer.on('upgrade', (req, sock) => {
      const key = req.headers['sec-websocket-key'];
      const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
      sock.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
      );
      sock.once('data', () => {
        sock.write(makeWsServerFrame('42["detect","00000"]'));
        setTimeout(() => sock.write(makeWsServerFrame('42["detect","10000"]')), 30);
        setTimeout(() => sock.write(makeWsServerFrame('42["detect","11111"]')), 60);
        setTimeout(() => sock.end(), 100);
      });
    });
    await new Promise((r) => upServer.listen(0, '127.0.0.1', r));
    const upPort = upServer.address().port;

    const proxyCaPem = fs.readFileSync(path.join(caDir, 'spectercam-studio-ca.pem'), 'utf8');
    const connectThroughProxy = () => new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port: pStatus.port,
        method: 'CONNECT',
        path: `127.0.0.1:${upPort}`,
      });
      req.on('connect', (res, socket) => {
        if (res.statusCode !== 200) return reject(new Error(`CONNECT ${res.statusCode}`));
        const tlsSock = tls.connect({ socket, host: '127.0.0.1', ca: proxyCaPem, rejectUnauthorized: true }, () => resolve(tlsSock));
        tlsSock.on('error', reject);
      });
      req.on('error', reject);
      req.end();
    });

    proxy.beginRecording();

    // 6a. HTTPS request through proxy
    const tlsHttpSock = await connectThroughProxy();
    const httpBody = await new Promise((resolve, reject) => {
      const req = https.request({
        createConnection: () => tlsHttpSock,
        host: '127.0.0.1',
        port: upPort,
        path: '/api/session',
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': 2 },
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      });
      req.on('error', reject);
      req.end('{}');
    });
    assert.ok(httpBody.includes('VP8/90000'));

    // 6b. WSS WebSocket conversation through proxy
    const tlsWsSock = await connectThroughProxy();
    await new Promise((resolve, reject) => {
      const wsKey = crypto.randomBytes(16).toString('base64');
      tlsWsSock.write(
        `GET /socket.io/?EIO=4&transport=websocket HTTP/1.1\r\n` +
        `Host: 127.0.0.1:${upPort}\r\n` +
        `Upgrade: websocket\r\n` +
        `Connection: Upgrade\r\n` +
        `Sec-WebSocket-Key: ${wsKey}\r\n` +
        `Sec-WebSocket-Version: 13\r\n\r\n`
      );
      let upgraded = false;
      tlsWsSock.on('data', (d) => {
        if (!upgraded && d.toString('utf8').includes('101 Switching Protocols')) {
          upgraded = true;
          tlsWsSock.write(makeWsClientFrame('42["hello","client"]'));
        }
      });
      tlsWsSock.on('end', resolve);
      tlsWsSock.on('close', resolve);
      tlsWsSock.on('error', reject);
    });
    await new Promise((r) => setTimeout(r, 60));

    const proxyHarPath = path.join(tmpDir, 'captured.har');
    const cap = proxy.stopRecording(proxyHarPath);
    await proxy.stop();
    await new Promise((r) => upServer.close(r));

    assert.ok(cap.stats.requests >= 2, `expected >=2 captured requests, got ${cap.stats.requests}`);
    assert.ok(cap.stats.wsFrames >= 4, `expected >=4 WS frames, got ${cap.stats.wsFrames}`);
    assert.strictEqual(cap.stats.detectEvents, 3);
    assert.strictEqual(cap.stats.lastDetectMask, '11111');

    const parsedProxyHar = har.analyzeHarFile(proxyHarPath);
    assert.strictEqual(parsedProxyHar.media_constraints.width, 640);
    assert.strictEqual(parsedProxyHar.sdp_summary.codecs[0], 'VP8/90000 (pt 96)');
    assert.strictEqual(parsedProxyHar.detect_summary.total_frames, 3);
    assert.strictEqual(parsedProxyHar.detect_summary.transitions.length, 3);
    assert.strictEqual(parsedProxyHar.detect_summary.transitions[2].mask, '11111');
    console.log('PASS proxy (local CA + QR + HTTPS + WSS frame tap -> HAR -> har.js)');

    // 7. Built-in CameraTesterServer E2E (480x640@30 portrait ingest preset + HTTPS + localhost /ws telemetry)
    assert.strictEqual(TESTER_PRESETS['480x640@30'].width, 480);
    assert.strictEqual(TESTER_PRESETS['480x640@30'].height, 640);
    assert.strictEqual(TESTER_PRESETS['480x640@30'].frameRate, 30);
    assert.strictEqual(TESTER_PRESETS['480x640@30'].portrait, true);
    const testerHtmlDirect = buildTesterHtml();
    assert.ok(testerHtmlDirect.includes('data-preset="480x640@30"'), 'must include 480x640@30 ingest preset button');
    assert.ok(testerHtmlDirect.includes("let preset = '480x640@30'"), '480x640@30 must be the default active preset');

    const testerSrv = new CameraTesterServer();
    const tSt = await testerSrv.start({ httpsPort: 0, httpPort: 0, caDir });
    assert.strictEqual(tSt.running, true);
    assert.ok(tSt.httpsPort > 0 && tSt.httpPort > 0);
    assert.ok(tSt.qrSvg.includes('<svg'), 'expected QR SVG for Camera Tester');

    // Verify HTTPS /tester signed by Studio CA
    const httpsTesterHtml = await new Promise((resolve, reject) => {
      https.get({
        host: '127.0.0.1',
        port: tSt.httpsPort,
        path: '/tester',
        ca: proxyCaPem,
        rejectUnauthorized: true,
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
      }).on('error', reject);
    });
    assert.strictEqual(httpsTesterHtml.status, 200);
    assert.ok(httpsTesterHtml.body.includes('SpecterCam Camera Tester'));
    assert.ok(httpsTesterHtml.body.includes('getUserMedia'));

    // Verify localhost HTTP /tester + live WebSocket telemetry stream back to Studio
    const wsClient = await new Promise((resolve, reject) => {
      const sock = require('net').connect({ host: '127.0.0.1', port: tSt.httpPort }, () => {
        const key = crypto.randomBytes(16).toString('base64');
        sock.write(
          `GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${tSt.httpPort}\r\n` +
          `Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`
        );
      });
      sock.once('data', (d) => {
        if (d.toString('utf8').includes('101 Switching Protocols')) resolve(sock);
        else reject(new Error('WS upgrade failed'));
      });
      sock.on('error', reject);
    });
    const telemJson = JSON.stringify({
      width: 640, height: 480, fps: 15.0, aspect: '4:3',
      orientation: 'portrait', facing: 'user', preset: '640x480@15', label: 'Front Camera',
    });
    const tBuf = Buffer.from(telemJson, 'utf8');
    const tMask = Buffer.from([0x21, 0x43, 0x65, 0x87]);
    const tMasked = Buffer.alloc(tBuf.length);
    for (let i = 0; i < tBuf.length; i++) tMasked[i] = tBuf[i] ^ tMask[i & 3];
    const tHdr = tBuf.length < 126
      ? Buffer.from([0x81, 0x80 | tBuf.length])
      : Buffer.from([0x81, 0x80 | 126, (tBuf.length >> 8) & 0xff, tBuf.length & 0xff]);
    wsClient.write(Buffer.concat([tHdr, tMask, tMasked]));
    await new Promise((r) => setTimeout(r, 60));

    const liveSt = testerSrv.getStatus();
    assert.strictEqual(liveSt.clientCount, 1);
    assert.strictEqual(liveSt.clients[0].width, 640);
    assert.strictEqual(liveSt.clients[0].height, 480);
    assert.strictEqual(liveSt.clients[0].fps, 15);
    assert.strictEqual(liveSt.clients[0].label, 'Front Camera');

    wsClient.destroy();
    await new Promise((r) => setTimeout(r, 50));
    assert.strictEqual(testerSrv.getStatus().clientCount, 0);
    await testerSrv.stop();
    console.log('PASS tester (HTTPS CA-signed /tester + localhost /ws live telemetry)');

    console.log('ALL STUDIO TESTS PASSED');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

runTests().catch((e) => {
  console.error(e);
  process.exit(1);
});
