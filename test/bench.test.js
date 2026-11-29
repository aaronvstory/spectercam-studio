'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const bench = require('../src/bench');
const har = require('../src/har');
const device = require('../src/device');
const { RunStore } = require('../src/store');

function makeSyntheticDump(outPath, nFrames = 12, w = 160, h = 120) {
  const ysz = w * h, uvsz = w * (h >> 1);
  const chunks = [];
  let seed = 0x12345678;
  const nextByte = () => {
    seed ^= (seed << 13); seed ^= (seed >>> 17); seed ^= (seed << 5);
    return (seed >>> 0) & 0xff;
  };
  for (let i = 0; i < nFrames; i++) {
    const hdr = Buffer.alloc(128);
    hdr.writeBigUInt64LE(BigInt((i + 1) * 66666667), 0);
    hdr.writeBigUInt64LE(BigInt((i + 1) * 66666667), 8);
    hdr.writeUInt32LE(w, 16);
    hdr.writeUInt32LE(h, 20);
    hdr.writeUInt32LE(0x34323076, 24); // '420v'
    hdr.writeUInt32LE(1, 28); // swap_on
    hdr.write('ITU_R_709_2', 32, 'utf8');
    hdr.write('ITU_R_709_2', 64, 'utf8');
    hdr.write('ITU_R_601_4', 96, 'utf8');
    const y = Buffer.alloc(ysz);
    for (let p = 0; p < ysz; p++) {
      const base = 60 + ((p % w) >> 2);
      const d = (nextByte() % 5) - 2;
      y[p] = Math.max(16, Math.min(235, base + d));
    }
    const uv = Buffer.alloc(uvsz, 128);
    chunks.push(hdr, y, uv);
  }
  fs.writeFileSync(outPath, Buffer.concat(chunks));
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spcam-studio-test-'));
try {
  // 1. Bench synthetic NV12 dump (pre + deterministic post-VP8)
  const dumpPath = path.join(tmpDir, 'syn.bin');
  makeSyntheticDump(dumpPath);
  const res1 = bench.benchDumpFile(dumpPath, { targetSize: [160, 120], bitrate: '1000k', runVp8: true });
  const res2 = bench.benchDumpFile(dumpPath, { targetSize: [160, 120], bitrate: '1000k', runVp8: true });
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
    'VP8 post-encode must be bit-deterministic across runs'
  );
  console.log('PASS bench (pre + deterministic post-VP8 + HF texture)');

  // 2. HAR offline analyzer + detect timeline transitions
  const harPath = path.join(tmpDir, 'sample.har');
  const sampleHar = {
    log: {
      entries: [
        {
          startedDateTime: '2026-11-29T12:00:00.000Z',
          time: 42.5,
          request: { method: 'POST', url: 'https://example.test/api/session', headers: [{ name: 'Authorization', value: 'Bearer secret' }] },
          response: {
            status: 200,
            content: {
              mimeType: 'application/json',
              size: 120,
              text: JSON.stringify({ mediaConstraints: { width: 640, height: 480, frameRate: 15 } }),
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
  assert.strictEqual(h.detect_summary.transitions[2].mask, '11000');
  assert.ok(!JSON.stringify(h).includes('Bearer secret'), 'auth header must never appear in output');
  console.log('PASS har (constraints + detect transitions + header redaction)');

  // 3. RunStore CSV + Markdown roundtrip with bundled sensor_arm0.json
  const bundledBase = path.join(__dirname, '..', 'assets', 'sensor_arm0.json');
  const store = new RunStore(path.join(tmpDir, 'runs'), bundledBase);
  const initialRows = store.listRows();
  assert.strictEqual(initialRows.length, 1);
  assert.strictEqual(initialRows[0].label, 'sensor_arm0');
  store.appendRow({
    timestamp: '2026-11-29 21:50',
    label: 'run01_test',
    build_ver: '2.9.32',
    engine_text_sha8: 'd9d86da3',
    engine_mode: 'KEYED',
    poolguard: '1', coltag: '1', lowlat: '1', grain: '1', mirror: '0',
    clip_name: 'current.mov', clip_sha8: 'dbb2441d',
    pre_b3_int: '4.431', post_b3_int: '0.264', post_b3_ratio: '0.48x',
    post_lag1: '+0.1840', post_8x8_db: '-1.76dB', pre_hf_lap: '89.2', pre_hf_hp: '5.16',
    verdict: 'PASS', mask_present: 'yes', notes: 'comma, "quoted", pipe|ok',
  });
  const rows = store.listRows();
  assert.strictEqual(rows.length, 2);
  assert.strictEqual(rows[1].notes, 'comma, "quoted", pipe|ok');
  assert.ok(fs.readFileSync(store.mdPath, 'utf8').includes('run01_test'));
  console.log('PASS store (CSV escaping + Markdown export + baseline seeding)');

  // 4. Pure-JS Mach-O parser + SSH/SCP target & arg-builder helpers
  const sha = device.machoTextSha256(Buffer.from('spectercam-studio-test'));
  assert.strictEqual(sha.length, 64);
  assert.deepStrictEqual(device.parseTarget('192.168.1.100'), { user: 'root', host: '192.168.1.100', port: null, error: null });
  assert.deepStrictEqual(device.parseTarget('127.0.0.1:2222'), { user: 'root', host: '127.0.0.1', port: '2222', error: null });
  assert.deepStrictEqual(device.parseTarget('mobile@127.0.0.1:2222'), { user: 'mobile', host: '127.0.0.1', port: '2222', error: null });
  assert.deepStrictEqual(device.parseTarget('[::1]:2222'), { user: 'root', host: '::1', port: '2222', error: null });
  assert.deepStrictEqual(device.parseTarget('::1'), { user: 'root', host: '::1', port: null, error: null });
  assert.ok(device.parseTarget('127.0.0.1:0').error, 'port 0 must fail');
  assert.ok(device.parseTarget('127.0.0.1:99999').error, 'port > 65535 must fail');
  assert.ok(device.parseTarget('127.0.0.1:abc').error, 'non-numeric port must fail');
  assert.ok(device.parseTarget('').error, 'empty target must fail');

  const sshBuilt = device.buildSshArgs('root@127.0.0.1:2222', '', 'echo ok');
  assert.strictEqual(sshBuilt.error, null);
  assert.ok(sshBuilt.args.includes('-p') && sshBuilt.args.includes('2222'));
  assert.ok(sshBuilt.args.includes('root@127.0.0.1'));

  const scpBuilt = device.buildScpArgs('[::1]:2222', '', '/var/jb/tmp/a', 'a');
  assert.strictEqual(scpBuilt.error, null);
  assert.ok(scpBuilt.args.includes('-P') && scpBuilt.args.includes('2222'));
  assert.ok(scpBuilt.args.includes('root@[::1]:/var/jb/tmp/a'));

  assert.strictEqual(device.expandHome('~/.ssh/id_ed25519'), path.join(os.homedir(), '.ssh/id_ed25519'));
  console.log('PASS device (pure-JS Mach-O SHA-256 + SSH/SCP target parsing & arg builders)');

  console.log('ALL STUDIO TESTS PASSED');
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
