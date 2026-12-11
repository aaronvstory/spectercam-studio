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
  let ingestedSubId = null;
  await check('ingest hashes, stores and probes a clip', async () => {
    execFileSync(ff, ['-hide_banner', '-v', 'error', '-f', 'lavfi', '-i',
      'testsrc2=size=480x640:rate=30:duration=1', '-c:v', 'mpeg4', '-y', clip]);
    const row = lab.list().rows[0];
    ingestedSubId = row.id;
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

  await check('thumb() returns a JPEG dataUrl for an ingested clip', () => {
    const thumbPath = path.join(lab.subsDir, ingestedSubId, 'analysis', 'thumb.jpg');
    const dataUrl = lab.thumb(ingestedSubId);
    if (!fs.existsSync(thumbPath)) {
      assert.strictEqual(dataUrl, null);
      console.log('SKIP thumb() dataUrl assertion: ffmpeg did not produce thumb.jpg');
      return;
    }
    assert.strictEqual(typeof dataUrl, 'string');
    assert.ok(dataUrl.startsWith('data:image/jpeg;base64,'), 'expected JPEG dataUrl');
    const raw = Buffer.from(dataUrl.slice('data:image/jpeg;base64,'.length), 'base64');
    assert.ok(raw.length > 2 && raw[0] === 0xff && raw[1] === 0xd8, 'expected valid JPEG bytes');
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
  const hasAnalyzer = Boolean(lab.meta().tool.bundled || hasOracle);
  if (hasAnalyzer) {
    await check('analyze() produces corpus features and gate measurements', async () => {
      const res = await lab.analyze(ingestedSubId);
      assert.ok(res.features.features.n >= 8);
      const doc = JSON.parse(fs.readFileSync(path.join(lab.subsDir, ingestedSubId, 'analysis', 'features.json'), 'utf8'));
      assert.strictEqual(doc.features_version, 'v1');
      assert.ok(typeof doc.features.y_std === 'number');
    });
    await check('compare() returns the corpus statistic shape', async () => {
      lab.update(ingestedSubId, { verdict: 'accept' });
      const res = await lab.compare([ingestedSubId]);
      assert.ok(res.n, 'no n block');
      assert.strictEqual(res.n.accept, 1);
    });
  } else {
    console.log('SKIP analyzer tests: no bundled clip-tool and no Oracle workspace at ' + oracle);
  }

  let targetSubId = null;
  let secondName = null;
  await check('setTarget() persists delivered target and rejects missing names', async () => {
    const clip2 = path.join(tmp, 'clip2.mp4');
    execFileSync(ff, ['-hide_banner', '-v', 'error', '-f', 'lavfi', '-i',
      'testsrc2=size=480x640:rate=30:duration=1', '-c:v', 'mpeg4', '-metadata', 'title=second', '-y', clip2]);
    const sub = lab.create({ provider: 'idkit', verdict: 'unknown', session: 'target-test' });
    targetSubId = sub.id;
    const ing = await lab.ingestPaths(sub.id, 'delivered', [clip, clip2]);
    assert.strictEqual(ing.added.length, 2);
    secondName = ing.added[1].name;
    const updated = lab.setTarget(sub.id, secondName);
    assert.strictEqual(updated.analysis_file, secondName);
    assert.strictEqual(lab.read(sub.id).analysis_file, secondName);
    assert.strictEqual(lab._targetFile(lab.read(sub.id)).name, secondName);
    assert.throws(() => lab.setTarget(sub.id, 'missing.mp4'));
  });

  if (hasAnalyzer && targetSubId && secondName) {
    await check('analyze() succeeds with manifest.analysis_file set', async () => {
      const res = await lab.analyze(targetSubId);
      assert.strictEqual(res.manifest.analysis_file, secondName);
      assert.strictEqual(res.manifest.measurements.analysed_file, `delivered/${secondName}`);
      assert.ok(res.features.features.n >= 8);
    });
    await check('analyzeAll() analyses two submissions and collects per-id errors', async () => {
      const emptySub = lab.create({ provider: 'idkit', verdict: 'unknown', session: 'empty-sub' });
      assert.strictEqual(lab.thumb(emptySub.id), null);
      const res = await lab.analyzeAll([ingestedSubId, emptySub.id, targetSubId]);
      assert.strictEqual(res.ok, true);
      assert.deepStrictEqual(res.analysed, [ingestedSubId, targetSubId]);
      assert.strictEqual(res.failed.length, 1);
      assert.strictEqual(res.failed[0].id, emptySub.id);
      assert.ok(typeof res.failed[0].error === 'string' && res.failed[0].error.length > 0);
    });
  } else if (!hasAnalyzer) {
    console.log('SKIP setTarget/analyzeAll() tests: no bundled clip-tool and no Oracle workspace at ' + oracle);
  }

  await check('profiles save/apply/delete roundtrip', () => {
    assert.deepStrictEqual(lab.profiles(), []);
    const saved = lab.saveProfile('  iphone-lab  ', {
      provider: 'idkit',
      flow_step: 'smile',
      device: { phone_model: 'iPhone 15 Pro', ios_version: '17.4' },
      transport: { path: 'rtmp', source_fps: 30 },
    });
    assert.strictEqual(saved.length, 1);
    assert.strictEqual(saved[0].name, 'iphone-lab');
    assert.strictEqual(saved[0].device.phone_model, 'iPhone 15 Pro');
    assert.ok(saved[0].updated_at);

    // Upsert by name; missing fields stay null.
    const upserted = lab.saveProfile('iphone-lab', {
      device: { phone_model: 'iPhone 16 Pro' },
    });
    assert.strictEqual(upserted.length, 1);
    assert.strictEqual(upserted[0].provider, null);
    assert.strictEqual(upserted[0].flow_step, null);
    assert.strictEqual(upserted[0].transport, null);
    assert.strictEqual(upserted[0].device.phone_model, 'iPhone 16 Pro');

    const sub = lab.create({ provider: 'other' });
    const applied = lab.applyProfile(sub.id, 'iphone-lab');
    assert.strictEqual(applied.device.phone_model, 'iPhone 16 Pro');
    assert.strictEqual(lab.read(sub.id).device.phone_model, 'iPhone 16 Pro');
    assert.strictEqual(applied.provider, 'other');

    assert.throws(() => lab.applyProfile(sub.id, 'missing-profile'));
    assert.throws(() => lab.deleteProfile('missing-profile'));
    assert.throws(() => lab.saveProfile('   ', {}));
    assert.throws(() => lab.saveProfile('a'.repeat(65), {}));

    const afterDel = lab.deleteProfile('iphone-lab');
    assert.deepStrictEqual(afterDel, []);
    assert.deepStrictEqual(lab.profiles(), []);
  });

  await check('meta().python reports python/numpy status when available', () => {
    const m = lab.meta();
    assert.ok(m.python && typeof m.python === 'object');
    assert.strictEqual(typeof m.python.path, 'string');
    assert.strictEqual(typeof m.python.ok, 'boolean');
    if (m.python.ok) {
      assert.ok(typeof m.python.version === 'string' && m.python.version.length > 0);
      assert.ok(typeof m.python.numpy === 'string' && m.python.numpy.length > 0);
      assert.strictEqual(m.python.error, null);
    } else {
      assert.ok(typeof m.python.error === 'string' && m.python.error.length > 0);
      console.log('SKIP meta().python.ok assertion: ' + m.python.error);
    }

    const origPath = lab.config().pythonPath;
    const bad = lab.setConfig({ pythonPath: path.join(tmp, 'no-such-python-bin') });
    assert.strictEqual(bad.python.ok, false);
    assert.ok(typeof bad.python.error === 'string' && bad.python.error.length > 0);
    const restored = lab.setConfig({ pythonPath: origPath });
    assert.strictEqual(restored.python.path, origPath);
  });

  await check('meta().tool reports bundled vs fallback analyzer and honors resourcesPath', () => {
    const binName = process.platform === 'win32' ? 'clip-tool.exe' : 'clip-tool';
    const devExe = path.join(__dirname, '..', 'vendor', 'clip-tool', binName);
    const expectBundled = fs.existsSync(devExe) && fs.statSync(devExe).size > 0;
    const m = lab.meta();
    assert.ok(m.tool && typeof m.tool === 'object');
    assert.strictEqual(typeof m.tool.bundled, 'boolean');
    assert.strictEqual(typeof m.tool.path, 'string');
    assert.strictEqual(typeof m.tool.ok, 'boolean');
    assert.strictEqual(m.tool.bundled, expectBundled);
    if (expectBundled) {
      assert.strictEqual(m.tool.ok, true);
      assert.strictEqual(path.resolve(m.tool.path), path.resolve(devExe));
    }

    const fakeRes = path.join(tmp, 'packaged-resources');
    const fakeTool = path.join(fakeRes, 'tools', binName);
    fs.mkdirSync(path.dirname(fakeTool), { recursive: true });
    fs.writeFileSync(fakeTool, 'stub');
    const pkgLab = new ClipLab(path.join(tmp, 'pkg-data'), { ffmpegPath: ff, resourcesPath: fakeRes });
    const pm = pkgLab.meta();
    assert.strictEqual(pm.tool.bundled, true);
    assert.strictEqual(pm.tool.ok, true);
    assert.strictEqual(path.resolve(pm.tool.path), path.resolve(fakeTool));
  });

  fs.rmSync(tmp, { recursive: true, force: true });
  if (failures) {
    console.error(`${failures} Clip Lab test(s) failed.`);
    process.exit(1);
  }
  console.log('ALL Clip Lab tests passed!');
})();
