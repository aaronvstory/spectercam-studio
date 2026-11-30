'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const bench = require('../src/bench');
const cal = require('../src/calibration');
const study = require('../src/study');
const device = require('../src/device');
const { RunStore } = require('../src/store');
const { CANONICAL_CHECKS } = require('../src/pdf_parser');

function makeChecks(livenessStatus, expired = false) {
  return CANONICAL_CHECKS.map((spec) => {
    if (spec.id === 'liveness') return { id: spec.id, status: livenessStatus };
    if (expired && spec.id === 'document_expiration') return { id: spec.id, status: 'FAIL' };
    return { id: spec.id, status: 'PASS' };
  });
}

async function run() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spcam-v15-'));
  try {
    // 1. Exact 95% Wilson score interval checks
    const w0 = study.wilsonInterval(0, 0);
    assert.strictEqual(w0.n, 0);
    assert.strictEqual(w0.p, null);

    const w03 = study.wilsonInterval(0, 3);
    assert.strictEqual(w03.p, 0);
    assert.strictEqual(w03.low, 0);
    assert.ok(Math.abs(w03.high - 0.5615) < 0.01, `Expected Wilson(0/3) high ~0.5615, got ${w03.high}`);

    const w23 = study.wilsonInterval(2, 3);
    assert.ok(Math.abs(w23.p - 0.6667) < 0.001);
    assert.ok(Math.abs(w23.low - 0.2077) < 0.01, `Expected Wilson(2/3) low ~0.2077, got ${w23.low}`);
    assert.ok(Math.abs(w23.high - 0.9385) < 0.01, `Expected Wilson(2/3) high ~0.9385, got ${w23.high}`);

    const w33 = study.wilsonInterval(3, 3);
    assert.strictEqual(w33.p, 1);
    assert.ok(Math.abs(w33.low - 0.4385) < 0.01, `Expected Wilson(3/3) low ~0.4385, got ${w33.low}`);
    assert.strictEqual(w33.high, 1);

    const w50 = study.wilsonInterval(50, 100);
    assert.ok(Math.abs(w50.low - 0.4038) < 0.005);
    assert.ok(Math.abs(w50.high - 0.5962) < 0.005);
    console.log('OK   95% Wilson score intervals (0/0, 0/3, 2/3, 3/3, 50/100)');

    // 2. StudyStore default 2x2 seed + CRUD
    const stStore = new study.StudyStore(tmpDir);
    const list = stStore.listStudies();
    assert.strictEqual(list.studies.length, 1);
    const def = list.studies[0];
    assert.strictEqual(def.is_2x2, true);
    assert.strictEqual(def.arms.length, 4);
    assert.deepStrictEqual(def.arms.map((a) => a.id), ['below_phys_off', 'below_phys_on', 'inband_phys_off', 'inband_phys_on']);
    assert.ok(def.arms.every((a) => a.target_n === 3), 'Default 2x2 study must have 3 runs per cell');
    console.log('OK   StudyStore seeds 2x2 (clip band x physics, 3 runs/cell)');

    // 3. Full 2x2 study summary: Wilson CI per arm, Document Expired exclusion, 11-check breakdown, Projected vs Delivered error
    // Simulate VP8 attenuating camera physics to ~50% of pre-encode bench Y-std:
    //   below_phys_off: at_rest=0.20, delivered=0.20 (0/3 pass)
    //   below_phys_on (fl=1, ae=3): bench projects sqrt(0.2^2 + 2.579^2 + 1.12^2) = 2.819,
    //                               actual delivered ~1.42 (2/3 pass + 1 Document Expired excluded!)
    //   inband_phys_off: at_rest=1.50, delivered=1.50 (2/3 pass)
    //   inband_phys_on (fl=0, ae=1): bench projects sqrt(1.5^2 + 0.615^2) = 1.621,
    //                                actual delivered ~1.53 (3/3 pass)
    const runItems = [
      // below_phys_off (0/3 pass)
      { label: 'b_off_1', study_id: def.id, study_arm: 'below_phys_off', outcome: 'FAIL', luma_std: 0.18, frame_diff_mean: 0.51, near_dup_pct: 8.1, physics: '0/0/0/0/0', checks: makeChecks('FAIL') },
      { label: 'b_off_2', study_id: def.id, study_arm: 'below_phys_off', outcome: 'FAIL', luma_std: 0.21, frame_diff_mean: 0.53, near_dup_pct: 7.8, physics: '0/0/0/0/0', checks: makeChecks('FAIL') },
      { label: 'b_off_3', study_id: def.id, study_arm: 'below_phys_off', outcome: 'FAIL', luma_std: 0.21, frame_diff_mean: 0.50, near_dup_pct: 8.4, physics: '0/0/0/0/0', checks: makeChecks('FAIL') },
      // below_phys_on (2/3 pass + 1 Doc Expired excluded; notice at_rest omitted on one to test Physics-OFF empirical fallback!)
      { label: 'b_on_1', study_id: def.id, study_arm: 'below_phys_on', outcome: 'PASS', luma_std: 1.42, frame_diff_mean: 1.62, near_dup_pct: 0.9, physics: '1/3/1/2/1', clip_at_rest_luma_std: 0.20, checks: makeChecks('PASS') },
      { label: 'b_on_2', study_id: def.id, study_arm: 'below_phys_on', outcome: 'PASS', luma_std: 1.46, frame_diff_mean: 1.65, near_dup_pct: 0.8, physics: '1/3/1/2/1', clip_at_rest_luma_std: 0.20, checks: makeChecks('PASS') },
      { label: 'b_on_3', study_id: def.id, study_arm: 'below_phys_on', outcome: 'FAIL', luma_std: 1.38, frame_diff_mean: 1.50, near_dup_pct: 1.1, physics: '1/3/1/2/1', checks: makeChecks('FAIL') },
      { label: 'b_on_exp', study_id: def.id, study_arm: 'below_phys_on', outcome: 'DOC_EXPIRED', is_document_expired: true, excluded_from_capture_stats: true, luma_std: 1.41, physics: '1/3/1/2/1', checks: makeChecks('PASS', true) },
      // inband_phys_off (2/3 pass)
      { label: 'i_off_1', study_id: def.id, study_arm: 'inband_phys_off', outcome: 'PASS', luma_std: 1.50, frame_diff_mean: 1.80, near_dup_pct: 1.0, physics: '0/0/0/0/0', clip_at_rest_luma_std: 1.50, checks: makeChecks('PASS') },
      { label: 'i_off_2', study_id: def.id, study_arm: 'inband_phys_off', outcome: 'PASS', luma_std: 1.52, frame_diff_mean: 1.82, near_dup_pct: 0.9, physics: '0/0/0/0/0', clip_at_rest_luma_std: 1.50, checks: makeChecks('PASS') },
      { label: 'i_off_3', study_id: def.id, study_arm: 'inband_phys_off', outcome: 'FAIL', luma_std: 1.48, frame_diff_mean: 1.75, near_dup_pct: 1.1, physics: '0/0/0/0/0', clip_at_rest_luma_std: 1.50, checks: makeChecks('FAIL') },
      // inband_phys_on (3/3 pass)
      { label: 'i_on_1', study_id: def.id, study_arm: 'inband_phys_on', outcome: 'PASS', luma_std: 1.53, frame_diff_mean: 1.88, near_dup_pct: 0.6, physics: '0/1/1/1/1', clip_at_rest_luma_std: 1.50, checks: makeChecks('PASS') },
      { label: 'i_on_2', study_id: def.id, study_arm: 'inband_phys_on', outcome: 'PASS', luma_std: 1.54, frame_diff_mean: 1.90, near_dup_pct: 0.5, physics: '0/1/1/1/1', clip_at_rest_luma_std: 1.50, checks: makeChecks('PASS') },
      { label: 'i_on_3', study_id: def.id, study_arm: 'inband_phys_on', outcome: 'PASS', luma_std: 1.52, frame_diff_mean: 1.86, near_dup_pct: 0.7, physics: '0/1/1/1/1', clip_at_rest_luma_std: 1.50, checks: makeChecks('PASS') },
    ];

    const summary = study.summarizeStudy(def, runItems, cal.DEFAULT_BENCH_CAL);
    assert.strictEqual(summary.progress.eligible_n, 12);
    assert.strictEqual(summary.progress.target_n, 12);
    assert.strictEqual(summary.progress.complete, true);
    assert.strictEqual(summary.progress.excluded_doc_expired, 1);
    assert.strictEqual(summary.progress.pass_n, 7);

    const bOn = summary.arms.find((a) => a.id === 'below_phys_on');
    assert.strictEqual(bOn.eligible_n, 3);
    assert.strictEqual(bOn.pass_n, 2);
    assert.strictEqual(bOn.doc_expired_excluded, 1);
    assert.ok(Math.abs(bOn.wilson.low - 0.2077) < 0.01);

    // 11-check breakdown per arm: check #1 is Liveness
    assert.strictEqual(summary.eleven_matrix.length, 11);
    assert.strictEqual(summary.eleven_matrix[0].id, 'liveness');
    assert.strictEqual(summary.eleven_matrix[0].per_arm[0].pass_count, 0); // below_phys_off
    assert.strictEqual(summary.eleven_matrix[0].per_arm[1].pass_count, 2); // below_phys_on (doc expired excluded!)
    assert.strictEqual(summary.eleven_matrix[0].per_arm[1].known_count, 3);
    assert.strictEqual(summary.eleven_matrix[0].per_arm[3].pass_count, 3); // inband_phys_on
    console.log('OK   2x2 study summary, Document Expired exclusion, and 11-check per-arm matrix');

    // 4. Calibration evaluation detects large bench-vs-delivered error & refits accurately
    const calBefore = summary.calibration;
    assert.ok(calBefore.overall_mae >= 0.40, `Expected large bench MAE >= 0.40, got ${calBefore.overall_mae}`);
    assert.strictEqual(calBefore.refit_recommended, true, 'Must flag refit_recommended when bench error is large');
    const bOnErr = calBefore.per_arm.find((x) => x.arm_id === 'below_phys_on');
    assert.strictEqual(bOnErr.large_error, true);
    assert.ok(bOnErr.mean_signed_error < -1.0, `Expected bench over-prediction (negative signed error), got ${bOnErr.mean_signed_error}`);

    const fit = cal.refitCalibrationFromSamples(calBefore.samples, cal.DEFAULT_BENCH_CAL);
    assert.strictEqual(fit.ok, true);
    assert.strictEqual(fit.calibration.source, 'delivered_fit');
    assert.ok(fit.after_mae < fit.before_mae * 0.25, `Refit must slash MAE dramatically: before=${fit.before_mae} after=${fit.after_mae}`);
    assert.ok(fit.scale_factor < 0.70, `Expected attenuated scale_factor < 0.70, got ${fit.scale_factor}`);
    // Monotonicity check
    assert.ok(fit.calibration.aeawb_std[1] <= fit.calibration.aeawb_std[2] && fit.calibration.aeawb_std[2] <= fit.calibration.aeawb_std[3]);
    assert.ok(fit.calibration.flicker_std[1] <= fit.calibration.flicker_std[2] && fit.calibration.flicker_std[2] <= fit.calibration.flicker_std[3]);

    // Persistence roundtrip via CalibrationStore
    const calStore = new cal.CalibrationStore(tmpDir);
    calStore.save(fit.calibration);
    const reloaded = calStore.load();
    assert.strictEqual(reloaded.source, 'delivered_fit');
    assert.deepStrictEqual(reloaded.aeawb_std, fit.calibration.aeawb_std);
    assert.deepStrictEqual(reloaded.flicker_std, fit.calibration.flicker_std);

    // Recommendation adapts to delivered calibration!
    const recBench = bench.recommendPhysicsLevels({ luma_std: 0.20, frame_diff_mean: 0.50, near_dup_pct: 8.0 }, cal.DEFAULT_BENCH_CAL);
    const recCal = bench.recommendPhysicsLevels({ luma_std: 0.20, frame_diff_mean: 0.50, near_dup_pct: 8.0 }, reloaded);
    assert.strictEqual(recBench.calibration_source, 'bench_nv12_physics');
    assert.strictEqual(recCal.calibration_source, 'delivered_fit');
    assert.ok(
      recCal.levels.phys_flicker > recBench.levels.phys_flicker || recCal.levels.phys_aeawb > recBench.levels.phys_aeawb,
      `Calibrated recommender must step up levels when delivered physics is attenuated: bench=${recBench.compact} cal=${recCal.compact}`
    );
    console.log(`OK   Delivered calibration refit: MAE ${fit.before_mae} -> ${fit.after_mae} (scale ${fit.scale_factor}x), rec adapted ${recBench.compact} -> ${recCal.compact}`);

    // 5. Device apply-physics command safety (1-byte 0..3 clamp, symlink guard, 0666, dual-path write, readback)
    const built = device.buildApplyPhysicsCommand({
      phys_flicker: 99,
      phys_aeawb: -5,
      phys_vignette: '2',
      phys_focus: 'invalid; rm -rf /',
      phys_shutter: 1,
    });
    assert.deepStrictEqual(built.levels, {
      phys_flicker: 3,
      phys_aeawb: 0,
      phys_vignette: 2,
      phys_focus: 0,
      phys_shutter: 1,
    });
    assert.ok(built.cmd.includes('if [ -L "$F" ]'), 'Must guard against symlinks');
    assert.ok(built.cmd.includes('chmod 0666 "$T"'), 'Must chmod 0666 on atomic tmp file before mv -f');
    assert.ok(built.cmd.includes('mv -f "$T" "$F"'), 'Must move tmp file atomically over target');
    assert.ok(built.cmd.includes('/private/var/mobile/Containers/Shared/AppGroup/*'), 'Must whitelist RDIR paths');
    assert.ok(built.cmd.includes('write_flag "/var/jb/tmp/.spcam_phys_flicker" "3"'));
    assert.ok(built.cmd.includes('write_flag "$RDIR/.spcam_phys_flicker" "3"'));
    assert.ok(built.cmd.includes('echo "APPLIED_$k=${V:-err}"'));
    assert.ok(built.cmd.includes('echo "APPLIED_RDIR_$k=${VR:-err}"'), 'Must verify RDIR readback too');
    assert.ok(!built.cmd.includes('rm -rf'), 'Must never interpolate unsanitized input into shell command');
    assert.strictEqual(device.sanitizePhysicsLevels({ phys_flicker: true }).phys_flicker, 0, 'Booleans must not coerce to 1');
    assert.strictEqual(cal.projectDeliveredLumaStd(1.5, null, cal.DEFAULT_BENCH_CAL), 1.5, 'Null levels must not crash');
    console.log('OK   Device apply-physics atomic tmp+mv, RDIR whitelist, dual readback & null safety');

    // 5b. StudyStore gauntlet regressions: unknown getStudy -> null, dedup arm IDs, addArm clears is_2x2, unassigned_runs isolation
    assert.strictEqual(stStore.getStudy('no_such_study'), null, 'Explicit unknown studyId must return null');
    const dupStudy = stStore.createStudy({
      name: 'Dup Test',
      arms: [{ name: 'Same Arm' }, { name: 'Same Arm' }, null],
    });
    assert.strictEqual(dupStudy.arms.length, 2);
    assert.notStrictEqual(dupStudy.arms[0].id, dupStudy.arms[1].id, 'Duplicate arm IDs must be deduplicated');
    const added5th = stStore.addArm(def.id, { name: 'Extra Arm' });
    assert.ok(added5th);
    assert.strictEqual(stStore.getStudy(def.id).is_2x2, false, 'addArm on 2x2 must flip is_2x2 to false so arm renders');
    const otherStudyRun = { label: 'other_study_r1', study_id: dupStudy.id, study_arm: dupStudy.arms[0].id, outcome: 'PASS' };
    const freeRun = { label: 'free_r1', study_id: '', study_arm: '', outcome: 'PASS' };
    const sumIso = study.summarizeStudy(def, [...runItems, otherStudyRun, freeRun], cal.DEFAULT_BENCH_CAL);
    assert.strictEqual(sumIso.unassigned_runs.some((r) => r.label === 'other_study_r1'), false, 'Must not steal runs from other studies');
    assert.strictEqual(sumIso.unassigned_runs.some((r) => r.label === 'free_r1'), true, 'Truly unassigned run must appear');
    console.log('OK   StudyStore regressions (unknown study, arm dedup, addArm is_2x2, unassigned isolation)');

    // 6. RunStore CSV schema migration preserves study_id, study_arm, clip_at_rest_luma_std, projected_luma_std
    const rs = new RunStore(path.join(tmpDir, 'runs'));
    rs.appendRow({
      timestamp: '2026-11-30 15:00',
      label: 'study_run_1',
      verdict: 'PASS',
      study_id: def.id,
      study_arm: 'below_phys_on',
      clip_at_rest_luma_std: '0.200',
      projected_luma_std: '2.819',
    });
    const row1 = rs.findRow('study_run_1');
    assert.strictEqual(row1.study_id, def.id);
    assert.strictEqual(row1.study_arm, 'below_phys_on');
    assert.strictEqual(row1.clip_at_rest_luma_std, '0.200');
    assert.strictEqual(row1.projected_luma_std, '2.819');
    rs.updateRow('study_run_1', { study_arm: 'inband_phys_on' });
    assert.strictEqual(rs.findRow('study_run_1').study_arm, 'inband_phys_on');
    console.log('OK   RunStore study & calibration columns persist and update cleanly');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log('ALL v1.5.0 feature tests passed!');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
