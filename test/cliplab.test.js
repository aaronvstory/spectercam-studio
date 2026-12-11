'use strict';
// Clip Lab: folder-per-submission store, zip container, and (when the Oracle
// workspace is reachable) the Python bridge that produces the corpus features.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { ClipLab } = require('../src/cliplab');
const { writeZip, readZip } = require('../src/zip');
const bench = require('../src/bench');

let failures = 0;
function check(name, fn) {
  try {
    const r = fn();
    if (r && typeof r.then === 'function') return r.then(() => console.log('OK  ' + name)).catch((e) => { failures++; console.error('FAIL ' + name + ': ' + e.message); });
    console.log('OK  ' + name);
  } catch (e) {
    failures++;
    console.error('FAIL ' + name + ': ' + e.message);
  }
  return Promise.resolve();
}

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clip-lab-test-'));
  const lab = new ClipLab(tmp, { ffmpegPath: bench.getFfmpegPath() });

  await check('zip roundtrip keeps binary bytes', () => {
    const blob = Buffer.from([0, 1, 2, 250, 251, 252, 13, 10]);
    const zip = writeZip([{ name: 'a/b.bin', data: blob }, { name: 'text.txt', data: Buffer.from('héllo') }]);
    const back = readZip(zip);
    assert.strictEqual(back.length, 2);
    assert.deepStrictEqual(back[0].data, blob);
    assert.strictEqual(back[1].data.toString('utf8'), 'héllo');
  });

  await check('create() writes a manifest with the schema fields', () => {
    const m = lab.create({ provider: 'idkit', verdict: 'unknown', session: 's1' });
    assert.ok(/^[0-9]{8}T[0-9]{6}_idkit/.test(m.id), m.id);
    const onDisk = JSON.parse(fs.readFileSync(path.join(lab.subsDir, m.id, 'manifest.json'), 'utf8'));
    assert.strictEqual(onDisk.schema_version, 1);
    assert.strictEqual(onDisk.provider, 'idkit');
    assert.deepStrictEqual(onDisk.files, []);
  });

  await check('clone() copies the config and links back', () => {
    const [first] = lab.list().rows;
    const copy = lab.clone(first.id);
    assert.strictEqual(copy.repeat_of, first.id);
    assert.deepStrictEqual(copy.device, first.device);
  });

  await check('update() writes only allowed fields', () => {
    const [first] = lab.list().rows;
    const m = lab.update(first.id, { verdict: 'reject', notes: 'x', bogus: 1 });
    assert.strictEqual(m.verdict, 'reject');
    assert.strictEqual(m.bogus, undefined);
  });

  // A real clip for ingest + analysis: 1 s of testsrc at the delivery geometry.
  const clip = path.join(tmp, 'clip.mp4');
  const ff = bench.getFfmpegPath();
  await check('ingest hashes, stores and probes a clip', async () => {
    execFileSync(ff, ['-hide_banner', '-v', 'error', '-f', 'lavfi', '-i',
      'testsrc2=size=480x640:rate=30:duration=1', '-c:v', 'mpeg4', '-y', clip]);
    const row = lab.list().rows[0];
    const res = await lab.ingestPaths(row.id, 'delivered', [clip]);
    assert.strictEqual(res.added.length, 1);
    const rec = res.added[0];
    assert.strictEqual(rec.w, 480);
    assert.strictEqual(rec.h, 640);
    assert.strictEqual(rec.sha256.length, 64);
    assert.ok(fs.existsSync(path.join(lab.subsDir, row.id, rec.path)));
    assert.ok(fs.statSync(clip).size > 0);
  });

  await check('ingest skips a duplicate hash', async () => {
    const row = lab.list().rows[0];
    const res = await lab.ingestPaths(row.id, 'delivered', [clip]);
    assert.strictEqual(res.added.length, 0);
  });

  await check('export zip carries manifest + media, import merges by folder', async () => {
    const buf = lab.exportZip(null);
    const names = readZip(buf).map((e) => e.name);
    assert.ok(names.includes('features.csv'));
    assert.ok(names.includes('export_manifest.json'));
    const other = new ClipLab(fs.mkdtempSync(path.join(os.tmpdir(), 'clip-lab-import-')), { ffmpegPath: ff });
    const res = other.importZip(buf);
    const added = res.merged.filter((m) => m.action === 'added');
    assert.strictEqual(added.length, lab.list().rows.length);
    assert.strictEqual(other.list().rows.length, lab.list().rows.length);
  });

  const oracle = process.env.SPCAM_ORACLE_DIR || path.join(os.homedir(), 'code', 'Oracle');
  const hasOracle = fs.existsSync(path.join(oracle, 'tools', 'clip_features.py'));
  if (hasOracle) {
    await check('analyze() produces corpus features and gate measurements', async () => {
      const row = lab.list().rows[0];
      const res = await lab.analyze(row.id);
      assert.ok(res.features.features.n >= 8);
      const doc = JSON.parse(fs.readFileSync(path.join(lab.subsDir, row.id, 'analysis', 'features.json'), 'utf8'));
      assert.strictEqual(doc.features_version, 'v1');
      assert.ok(typeof doc.features.y_std === 'number');
    });
    await check('compare() returns the corpus statistic shape', async () => {
      const row = lab.list().rows[0];
      lab.update(row.id, { verdict: 'accept' });
      const res = await lab.compare([row.id]);
      assert.ok(res.n, 'no n block');
      assert.strictEqual(res.n.accept, 1);
    });
  } else {
    console.log('SKIP python-bridge tests: no Oracle workspace at ' + oracle);
  }

  fs.rmSync(tmp, { recursive: true, force: true });
  if (failures) {
    console.error(`${failures} Clip Lab test(s) failed.`);
    process.exit(1);
  }
  console.log('ALL Clip Lab tests passed!');
})();
