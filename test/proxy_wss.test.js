'use strict';
// Automated E2E test for CaptureProxy (WSS + WS) -> HAR -> har.js detect timeline.
// Exercises a real 5-second liveness flow over local WSS + WS including:
//   - Socket.IO 42["detect", ...] frames
//   - Plain JSON {"type":"detect","mask":...,"liveness":...} frames
//   - RFC 6455 fragmented multi-frame continuation messages with interleaved Ping control frame
//   - RFC 7692 permessage-deflate (RSV1=1) compressed text frames
//   - Plain ws:// WebSocket capture
// Asserts ZERO frame drops and exact detect timeline + transition durations.
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const https = require('https');
const net = require('net');
const os = require('os');
const path = require('path');
const tls = require('tls');
const zlib = require('zlib');

const { CaptureProxy, WsFrameTap, createHostCert, ensureCa } = require('../src/proxy');
const har = require('../src/har');

function makeServerFrame(payloadBuf, { fin = true, rsv1 = false, opcode = 0x1 } = {}) {
  const b0 = (fin ? 0x80 : 0x00) | (rsv1 ? 0x40 : 0x00) | (opcode & 0x0f);
  let hdr;
  if (payloadBuf.length < 126) {
    hdr = Buffer.from([b0, payloadBuf.length]);
  } else if (payloadBuf.length < 65536) {
    hdr = Buffer.from([b0, 126, (payloadBuf.length >> 8) & 0xff, payloadBuf.length & 0xff]);
  } else {
    hdr = Buffer.alloc(10);
    hdr[0] = b0;
    hdr[1] = 127;
    hdr.writeBigUInt64BE(BigInt(payloadBuf.length), 2);
  }
  return Buffer.concat([hdr, payloadBuf]);
}

function makeClientFrame(text) {
  const payload = Buffer.from(text, 'utf8');
  const mask = crypto.randomBytes(4);
  const masked = Buffer.allocUnsafe(payload.length);
  for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i & 3];
  let hdr;
  if (payload.length < 126) {
    hdr = Buffer.from([0x81, 0x80 | payload.length]);
  } else {
    hdr = Buffer.from([0x81, 0x80 | 126, (payload.length >> 8) & 0xff, payload.length & 0xff]);
  }
  return Buffer.concat([hdr, mask, masked]);
}

function makeCompressedServerFrame(text) {
  const raw = zlib.deflateRawSync(Buffer.from(text, 'utf8'));
  // Strip trailing 0x00 0x00 0xff 0xff per RFC 7692 Section 7.2.1 if present
  const trimmed = (raw.length >= 4 &&
    raw[raw.length - 4] === 0x00 && raw[raw.length - 3] === 0x00 &&
    raw[raw.length - 2] === 0xff && raw[raw.length - 1] === 0xff)
    ? raw.subarray(0, raw.length - 4)
    : raw;
  return makeServerFrame(trimmed, { fin: true, rsv1: true, opcode: 0x1 });
}

async function runProxyWssE2e() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spcam-wss-e2e-'));
  try {
    // 1. Unit check WsFrameTap directly on fragmented + interleaved ping + permessage-deflate frames
    const tapMsgs = [];
    const tap = new WsFrameTap((txt) => tapMsgs.push(txt));
    const part1 = Buffer.from('{"type":"detect","mask":', 'utf8');
    const part2 = Buffer.from('"10110","liveness":"pending"}', 'utf8');
    tap.push(makeServerFrame(part1, { fin: false, opcode: 0x1 }));
    tap.push(makeServerFrame(Buffer.from('ping'), { fin: true, opcode: 0x9 })); // interleaved Ping
    tap.push(makeServerFrame(part2, { fin: true, opcode: 0x0 })); // continuation
    tap.push(makeCompressedServerFrame('42["detect","11111"]'));
    assert.strictEqual(tapMsgs.length, 2, 'WsFrameTap must reassemble fragmented + compressed frames');
    assert.strictEqual(tapMsgs[0], '{"type":"detect","mask":"10110","liveness":"pending"}');
    assert.strictEqual(tapMsgs[1], '42["detect","11111"]');
    console.log('PASS WsFrameTap (RFC 6455 fragmented + interleaved ping + RFC 7692 permessage-deflate)');

    // 2. Real 5-second WSS liveness flow routed through Studio CaptureProxy
    const caDir = path.join(tmpDir, 'ca');
    const proxy = new CaptureProxy();
    const pSt = await proxy.start({ port: 0, caDir, allowInsecureUpstream: true });
    const proxyCaPem = fs.readFileSync(path.join(caDir, 'spectercam-studio-ca.pem'), 'utf8');

    // Scheduled 5.0-second liveness flow: 15 detect frames across 5 distinct mask states
    // Mixing Socket.IO, fragmented continuation frames, compressed RSV1 frames, and plain JSON liveness frames.
    const schedule = [
      { delayMs: 0,    kind: 'sio',  text: '42["detect","00000"]' },
      { delayMs: 350,  kind: 'sio',  text: '42["detect","00000"]' },
      { delayMs: 700,  kind: 'sio',  text: '42["detect","00000"]' },
      { delayMs: 1050, kind: 'frag', text: '42["detect","10000"]' },
      { delayMs: 1400, kind: 'sio',  text: '42["detect","10000"]' },
      { delayMs: 1750, kind: 'json', text: '{"type":"detect","mask":"10000","liveness":"align"}' },
      { delayMs: 2100, kind: 'sio',  text: '42["detect","11000"]' },
      { delayMs: 2450, kind: 'defl', text: '42["detect","11000"]' },
      { delayMs: 2800, kind: 'sio',  text: '42["detect","11000"]' },
      { delayMs: 3150, kind: 'frag', text: '{"event":"detect","data":{"mask":"11100","liveness":"blink"}}' },
      { delayMs: 3500, kind: 'sio',  text: '42["detect","11100"]' },
      { delayMs: 3850, kind: 'sio',  text: '42["detect","11100"]' },
      { delayMs: 4200, kind: 'defl', text: '42["detect","11111"]' },
      { delayMs: 4600, kind: 'json', text: '{"type":"liveness","mask":"11111","status":"pass"}' },
      { delayMs: 5000, kind: 'sio',  text: '42["detect","11111"]' },
    ];

    const upCa = ensureCa(path.join(tmpDir, 'up-ca'));
    const upCert = createHostCert('127.0.0.1', upCa);
    const wssServer = https.createServer({ key: upCert.key, cert: upCert.cert });
    wssServer.on('upgrade', (req, sock) => {
      const key = req.headers['sec-websocket-key'];
      const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
      sock.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
      );
      sock.once('data', () => {
        for (const item of schedule) {
          setTimeout(() => {
            if (sock.destroyed) return;
            if (item.kind === 'frag') {
              const mid = Math.floor(item.text.length / 2);
              sock.write(makeServerFrame(Buffer.from(item.text.slice(0, mid), 'utf8'), { fin: false, opcode: 0x1 }));
              sock.write(makeServerFrame(Buffer.from('hb'), { fin: true, opcode: 0x9 }));
              sock.write(makeServerFrame(Buffer.from(item.text.slice(mid), 'utf8'), { fin: true, opcode: 0x0 }));
            } else if (item.kind === 'defl') {
              sock.write(makeCompressedServerFrame(item.text));
            } else {
              sock.write(makeServerFrame(Buffer.from(item.text, 'utf8')));
            }
          }, item.delayMs);
        }
        setTimeout(() => { if (!sock.destroyed) sock.end(); }, 5180);
      });
    });
    await new Promise((r) => wssServer.listen(0, '127.0.0.1', r));
    const wssPort = wssServer.address().port;

    // Also spin up a plain ws:// server to verify non-TLS WS capture
    const wsServer = http.createServer();
    wsServer.on('upgrade', (req, sock) => {
      const key = req.headers['sec-websocket-key'];
      const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
      sock.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
      );
      sock.once('data', () => {
        sock.write(makeServerFrame(Buffer.from('{"type":"detect","mask":"11111","liveness":"ok"}', 'utf8')));
        setTimeout(() => { if (!sock.destroyed) sock.end(); }, 60);
      });
    });
    await new Promise((r) => wsServer.listen(0, '127.0.0.1', r));
    const wsPort = wsServer.address().port;

    proxy.beginRecording();

    // Run WSS 5s flow through Studio proxy CONNECT tunnel
    const wssDone = new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port: pSt.port,
        method: 'CONNECT',
        path: `127.0.0.1:${wssPort}`,
      });
      req.on('connect', (res, socket) => {
        if (res.statusCode !== 200) return reject(new Error(`CONNECT ${res.statusCode}`));
        const tlsSock = tls.connect({ socket, host: '127.0.0.1', ca: proxyCaPem, rejectUnauthorized: true }, () => {
          const wsKey = crypto.randomBytes(16).toString('base64');
          tlsSock.write(
            `GET /socket.io/?EIO=4&transport=websocket HTTP/1.1\r\n` +
            `Host: 127.0.0.1:${wssPort}\r\n` +
            `Upgrade: websocket\r\n` +
            `Connection: Upgrade\r\n` +
            `Sec-WebSocket-Key: ${wsKey}\r\n` +
            `Sec-WebSocket-Extensions: permessage-deflate; client_max_window_bits\r\n` +
            `Sec-WebSocket-Version: 13\r\n\r\n`
          );
        });
        let upgraded = false;
        tlsSock.on('data', (d) => {
          if (!upgraded && d.toString('utf8').includes('101 Switching Protocols')) {
            upgraded = true;
            tlsSock.write(makeClientFrame('42["start_liveness",{"width":480,"height":640,"frameRate":30}]'));
          }
        });
        tlsSock.on('end', resolve);
        tlsSock.on('close', resolve);
        tlsSock.on('error', reject);
      });
      req.on('error', reject);
      req.end();
    });

    // Run plain ws:// flow through Studio proxy
    const wsDone = new Promise((resolve, reject) => {
      const sock = net.connect({ host: '127.0.0.1', port: pSt.port }, () => {
        const wsKey = crypto.randomBytes(16).toString('base64');
        sock.write(
          `GET http://127.0.0.1:${wsPort}/ws-plain HTTP/1.1\r\n` +
          `Host: 127.0.0.1:${wsPort}\r\n` +
          `Upgrade: websocket\r\n` +
          `Connection: Upgrade\r\n` +
          `Sec-WebSocket-Key: ${wsKey}\r\n` +
          `Sec-WebSocket-Version: 13\r\n\r\n`
        );
      });
      let upgraded = false;
      sock.on('data', (d) => {
        if (!upgraded && d.toString('utf8').includes('101 Switching Protocols')) {
          upgraded = true;
          sock.write(makeClientFrame('{"hello":"ws"}'));
        }
      });
      sock.on('end', resolve);
      sock.on('close', resolve);
      sock.on('error', reject);
    });

    await Promise.all([wssDone, wsDone]);
    await new Promise((r) => setTimeout(r, 120));

    const harPath = path.join(tmpDir, 'liveness_5s.har');
    const cap = proxy.stopRecording(harPath);
    await proxy.stop();
    await Promise.all([
      new Promise((r) => wssServer.close(r)),
      new Promise((r) => wsServer.close(r)),
    ]);

    // Verify ZERO drops in proxy stats
    assert.strictEqual(cap.stats.wsConnections, 2, 'expected both WSS and WS connections captured');
    assert.strictEqual(cap.stats.detectEvents, schedule.length + 1, `expected ${schedule.length + 1} detect events (zero drops), got ${cap.stats.detectEvents}`);
    assert.strictEqual(cap.stats.lastDetectMask, '11111');

    // Parse emitted HAR via har.js and verify detect timeline + transition durations
    const parsed = har.analyzeHarFile(harPath);
    assert.strictEqual(parsed.detect_summary.total_frames, schedule.length + 1, 'HAR must preserve all detect frames with zero drops');
    assert.ok(parsed.ws_frame_count >= schedule.length + 3, `expected >=${schedule.length + 3} total WS frames, got ${parsed.ws_frame_count}`);

    // Verify all 5 mask transitions in order across the 5s WSS session
    const wssEntry = cap.har.log.entries.find((e) => e.request.url.startsWith('wss://'));
    assert.ok(wssEntry && wssEntry._webSocketMessages.length === schedule.length + 1, 'WSS entry must contain client hello + all 15 server frames');
    assert.ok(wssEntry.response.headers.some((h) => h.name.toLowerCase() === 'upgrade'), 'WSS 101 response headers must be recorded');

    // Analyze WSS-only HAR for exact 5s transition duration assertions
    const wssOnlyHarPath = path.join(tmpDir, 'wss_only.har');
    fs.writeFileSync(wssOnlyHarPath, JSON.stringify({ log: { version: '1.2', entries: [wssEntry] } }));
    const wssParsed = har.analyzeHarFile(wssOnlyHarPath);
    assert.strictEqual(wssParsed.detect_summary.total_frames, schedule.length);
    assert.deepStrictEqual(
      wssParsed.detect_summary.transitions.map((t) => t.mask),
      ['00000', '10000', '11000', '11100', '11111'],
      'all 5 mask transitions must appear in exact order'
    );
    assert.strictEqual(wssParsed.detect_summary.segments.length, 5);
    assert.ok(wssParsed.detect_summary.total_duration_s >= 4.5, `expected ~5s span, got ${wssParsed.detect_summary.total_duration_s}s`);
    for (let i = 0; i < 4; i++) {
      assert.ok(
        wssParsed.detect_summary.segments[i].duration_s >= 0.7,
        `segment ${i} duration too short: ${wssParsed.detect_summary.segments[i].duration_s}s`
      );
      assert.strictEqual(wssParsed.detect_summary.segments[i].count, 3);
    }
    assert.strictEqual(wssParsed.media_constraints.width, 480);
    assert.strictEqual(wssParsed.media_constraints.height, 640);
    assert.strictEqual(wssParsed.media_constraints.frameRate, 30);

    console.log(`PASS proxy_wss E2E (5.0s WSS + plain WS, ${schedule.length + 1} detect frames, 0 drops, 5 transitions, span ${wssParsed.detect_summary.total_duration_s.toFixed(2)}s)`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

runProxyWssE2e().catch((e) => {
  console.error(e);
  process.exit(1);
});
