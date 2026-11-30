'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const levels = require('../src/levels');
const bench = require('../src/bench');
const device = require('../src/device');
const studyMod = require('../src/study');
const { RunStore } = require('../src/store');

async function run() {
  // 1. Single source of truth: levels.js
  assert.deepStrictEqual([...levels.GRADED_LABELS], ['Off', 'Low', 'Medium', 'High']);
  assert.strictEqual(levels.GRAIN_ORDER_VERSION, 2);
  assert.strictEqual(levels.GRAIN_HELP_TEXT, 'Medium is the calibrated level.');
  assert.strictEqual(levels.levelLabel(0), 'Off');
  assert.strictEqual(levels.levelLabel(1), 'Low');
  assert.strictEqual(levels.levelLabel(2), 'Medium');
  assert.strictEqual(levels.levelLabel(3), 'High');

  // Monotonic v2 grain order vs legacy v1 grain order
  assert.strictEqual(levels.grainLabel(0, { grainOrder: 2 }), 'Off');
  assert.strictEqual(levels.grainLabel(1, { grainOrder: 2 }), 'Low');
  assert.strictEqual(levels.grainLabel(2, { grainOrder: 2 }), 'Medium');
  assert.strictEqual(levels.grainLabel(3, { grainOrder: 2 }), 'High');
  assert.strictEqual(levels.grainLabel(1, { grainOrder: 1 }), 'Medium');
  assert.strictEqual(levels.grainLabel(2, { grainOrder: 1 }), 'Low');
  assert.strictEqual(levels.buildGrainOrder('2.9.40'), 1);
  assert.strictEqual(levels.buildGrainOrder('2.9.41'), 2);
  assert.strictEqual(levels.translateGrain(1, 1, 2), 2);
  assert.strictEqual(levels.translateGrain(2, 1, 2), 1);
  assert.strictEqual(levels.translateGrain(0, 1, 2), 0);
  assert.strictEqual(levels.translateGrain(3, 1, 2), 3);
  assert.strictEqual(levels.translateGrain(2, 2, 1), 1);
  assert.strictEqual(levels.translateGrain(2, 2, 2), 2);

  // Boolean flags whitelist in buildApplyPhysicsCommand
  const cmdRes = device.buildApplyPhysicsCommand([1, 1, 1, 1, 1], {
    grain: 2,
    flags: { poolguard: 1, coltag: 1, lowlat: 1, mirror: 0, evil_key: 1 },
  });
  assert.deepStrictEqual(cmdRes.flags, { poolguard: 1, coltag: 1, lowlat: 1, mirror: 0 });
  assert.ok(cmdRes.cmd.includes('write_flag "/var/jb/tmp/.spcam_mirror" "0"'));
  assert.ok(!cmdRes.cmd.includes('evil_key'));

  // Sensor-parity defaults & stock preset detection
  assert.strictEqual(levels.SENSOR_PARITY_DEFAULTS.grain, 2);
  assert.strictEqual(levels.formatPhysicsCompact(levels.SENSOR_PARITY_DEFAULTS), '1/1/1/1/1');
  assert.strictEqual(levels.formatPhysicsLabels(levels.SENSOR_PARITY_DEFAULTS), 'Low/Low/Low/Low/Low');
  assert.strictEqual(levels.formatPhysicsWithLabels(levels.SENSOR_PARITY_DEFAULTS), '1/1/1/1/1 (Low/Low/Low/Low/Low)');
  assert.strictEqual(levels.matchesPreset({
    online: true, build_ver: '2.9.41',
    poolguard: '1', coltag: '1', lowlat: '1', mirror: '0', grain: '2',
    phys_flicker: '1', phys_aeawb: '1', phys_vignette: '1', phys_focus: '1', phys_shutter: '1',
  }), 'defaults');
  assert.strictEqual(levels.matchesPreset({
    online: true, build_ver: '2.9.41',
    poolguard: '1', coltag: '1', lowlat: '1', mirror: '0', grain: '0',
    phys_flicker: '0', phys_aeawb: '0', phys_vignette: '0', phys_focus: '0', phys_shutter: '0',
  }), 'stock');
  assert.strictEqual(levels.matchesPreset({
    online: true, build_ver: '2.9.41',
    poolguard: '1', coltag: '1', lowlat: '1', mirror: '0', grain: '2',
    phys_flicker: '2', phys_aeawb: '1', phys_vignette: '1', phys_focus: '1', phys_shutter: '1',
  }), 'custom');
  console.log('OK   levels.js single source of truth + v1/v2 grain order + preset matcher');

  // 2. Recommendation strings use Off/Low/Medium/High (never L1/L2/L3 or Level N)
  for (const sample of [
    { luma_std: 0.12, near_dup_pct: 12.0 },
    { luma_std: 1.5, near_dup_pct: 0.5 },
    { luma_std: 2.8, near_dup_pct: 0.4 },
    { luma_std: 5.1, near_dup_pct: 0.5 },
  ]) {
    const rec = bench.recommendPhysicsLevels(sample);
    assert.ok(!/\b(Level [0-3]|Lv [0-3]|L[123])\b/.test(rec.summary), `legacy label in summary: ${rec.summary}`);
    assert.ok(!/\b(Level [0-3]|Lv [0-3]|L[123])\b/.test(rec.reason), `legacy label in reason: ${rec.reason}`);
    assert.ok(rec.compact_labeled.includes('('), 'compact_labeled includes labels beside numbers');
  }
  console.log('OK   bench.recommendPhysicsLevels uses graded scale labels cleanly');

  // 3. Study defaults, legacy grain_order preservation, and study export labels beside numbers
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-v18-'));
  try {
    const ss = new studyMod.StudyStore(tmpDir);
    const defStudy = ss.getStudy();
    assert.strictEqual(defStudy.grain_order, 2);
    const inbandOn = defStudy.arms.find((a) => a.id === 'inband_phys_on');
    assert.deepStrictEqual(inbandOn.physics_vector, [1, 1, 1, 1, 1]);
    assert.strictEqual(inbandOn.grain, 2);

    const ablation = ss.createStudy({ name: 'Ablation Medium', template: 'ablation_5' });
    assert.strictEqual(ablation.grain_order, 2);
    assert.ok(ablation.arms.every((a) => a.grain === 2 && a.label.includes('Medium') && !a.label.includes('L2')));

    const sum = studyMod.summarizeStudy(ablation, []);
    const md = studyMod.renderStudyMarkdown(sum);
    assert.ok(md.includes('`2/0/0/0/0` (Medium/Off/Off/Off/Off)'), 'study export prints physics labels beside numbers');
    assert.ok(md.includes('2 (Medium)'), 'study export prints grain label beside number');
    assert.ok(!/\b(Balanced|Strong|Light|Level [123])\b/.test(md), 'study export free of legacy vocabulary');

    // Legacy study with OMITTED grain_order defaults to grain_order=1 across store, summary, and export
    const legacySum = studyMod.summarizeStudy({
      id: 'legacy_st', name: 'Legacy Study',
      arms: [
        { id: 'a1', label: 'Legacy Arm A', physics_levels: [1, 1, 1, 1, 1], grain: 1, target_n: 3 },
        { id: 'a2', label: 'Legacy Arm B', physics_levels: [0, 0, 0, 0, 0], grain: 2, target_n: 3 },
      ],
    }, []);
    assert.strictEqual(legacySum.arms[0].grain_order, 1);
    assert.strictEqual(legacySum.arms[0].grain_label, 'Medium');
    assert.strictEqual(legacySum.arms[1].grain_label, 'Low');
    const legacyMd = studyMod.renderStudyMarkdown(legacySum);
    assert.ok(legacyMd.includes('grain order v1, legacy pre-swap'), 'omitted grain_order renders v1 in markdown');
    assert.ok(legacyMd.includes('1 (Medium)') && legacyMd.includes('2 (Low)'), 'legacy export labels grain accurately');
    console.log('OK   study defaults, legacy grain_order=1 preservation, and export labels beside numbers');

    // 4. Manifest CSV stays 0-3 integers while manifest.md adds labels (and resolves 'def' physics by build version)
    const runsDir = path.join(tmpDir, 'runs');
    const store = new RunStore(runsDir, path.join(__dirname, '..', 'assets', 'sensor_arm0.json'));
    store.appendRow({
      timestamp: '2026-11-30 20:40',
      label: 'v18_parity_run',
      build_ver: '2.9.41',
      engine_mode: 'KEYED',
      poolguard: '1', coltag: '1', lowlat: '1', grain: '2', mirror: '0',
      phys_flicker: '1', phys_aeawb: '1', phys_vignette: '1', phys_focus: '1', phys_shutter: '1',
      verdict: 'PASS',
    });
    store.appendRow({
      timestamp: '2026-11-30 20:41',
      label: 'v18_def_run',
      build_ver: '2.9.41',
      engine_mode: 'KEYED',
      poolguard: 'def', coltag: 'def', lowlat: 'def', grain: 'def', mirror: 'def',
      phys_flicker: 'def', phys_aeawb: 'def', phys_vignette: 'def', phys_focus: 'def', phys_shutter: 'def',
      verdict: 'PASS',
    });
    const csv = fs.readFileSync(store.csvPath, 'utf8');
    const row = store.listRows().find((r) => r.label === 'v18_parity_run');
    assert.strictEqual(row.grain, '2');
    assert.strictEqual(row.phys_flicker, '1');
    const manifestMd = fs.readFileSync(store.mdPath, 'utf8');
    assert.ok(manifestMd.includes('1/1/1/1/1 (Low/Low/Low/Low/Low)'), 'manifest.md prints physics labels beside numbers');
    assert.ok(manifestMd.includes('2 (Medium)'), 'manifest.md prints grain label beside number');
    const defLine = manifestMd.split('\n').find((l) => l.includes('v18_def_run'));
    assert.ok(defLine && defLine.includes('1/1/1/1/1 (Low/Low/Low/Low/Low)') && defLine.includes('2 (Medium)'), 'def on 2.9.41 resolves to sensor-parity Low + Medium');
    assert.ok(csv.includes(',2,0,1,1,1,1,1,'), 'manifest.csv stores raw integers 0-3 unchanged');
    console.log('OK   manifest.csv stores integers 0-3; manifest.md formats labels beside numbers');

    // 5. Codebase acceptance scan: zero legacy graded labels in Studio src/ + tools/
    const scanFiles = [
      path.join(__dirname, '..', 'src', 'levels.js'),
      path.join(__dirname, '..', 'src', 'bench.js'),
      path.join(__dirname, '..', 'src', 'study.js'),
      path.join(__dirname, '..', 'src', 'store.js'),
      path.join(__dirname, '..', 'src', 'renderer', 'index.html'),
      path.join(__dirname, '..', 'src', 'renderer', 'app.js'),
      path.join(__dirname, '..', 'tools', 'clip_score.js'),
    ];
    const forbidden = /\b(?:Level [123]|Lv [123]|Balanced|Strong)\b/;
    for (const f of scanFiles) {
      const txt = fs.readFileSync(f, 'utf8');
      const m = forbidden.exec(txt);
      assert.strictEqual(m, null, `Legacy label "${m && m[0]}" found in ${path.basename(f)}`);
    }
    console.log('OK   acceptance scan: zero Level N / Lv N / Balanced / Strong strings in Studio');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log('ALL v1.8.0 graded-scale & defaults tests passed!');
}

run().catch((e) => {
  console.error(e);
  process.exit(1);
});
