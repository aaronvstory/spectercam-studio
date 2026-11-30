'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const study = require('../src/study');
const cal = require('../src/calibration');
const device = require('../src/device');
const har = require('../src/har');
const { RunStore } = require('../src/store');
const { CANONICAL_CHECKS } = require('../src/pdf_parser');

function makeChecks(livenessStatus) {
  return CANONICAL_CHECKS.map((spec) => ({
    id: spec.id,
    status: spec.id === 'liveness' ? livenessStatus : 'PASS',
  }));
}

async function run() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spcam-v16-'));
  try {
    // 1. Generalized named-arm study: 5-arm ablation (one toggle at Level 2 each + clip + grain)
    const stStore = new study.StudyStore(tmpDir);
    const ablation = stStore.createStudy({
      name: '5-Arm Physics Ablation (L2)',
      template: 'ablation_5',
      clip: 'sample_inband.mp4',
      targetN: 3,
    });
    assert.strictEqual(ablation.is_2x2, false);
    assert.strictEqual(ablation.arms.length, 5);
    assert.deepStrictEqual(ablation.arms[0].physics_vector, [2, 0, 0, 0, 0]);
    assert.deepStrictEqual(ablation.arms[1].physics_vector, [0, 2, 0, 0, 0]);
    assert.deepStrictEqual(ablation.arms[2].physics_vector, [0, 0, 2, 0, 0]);
    assert.deepStrictEqual(ablation.arms[3].physics_vector, [0, 0, 0, 2, 0]);
    assert.deepStrictEqual(ablation.arms[4].physics_vector, [0, 0, 0, 0, 2]);
    assert.ok(ablation.arms.every((a) => a.clip === 'sample_inband.mp4' && a.grain === 2));

    // Custom named-arm list (content comparison with same physics + custom grain)
    const contentStudy = stStore.createStudy({
      name: 'Content Comparison',
      arms: [
        { label: 'Clip A', clip: 'clip_a.mp4', physics_levels: [1, 2, 1, 1, 1], grain: 2, target_n: 4 },
        { label: 'Clip B', clip: 'clip_b.mp4', physics_levels: [1, 2, 1, 1, 1], grain: 0, target_n: 4 },
      ],
    });
    assert.strictEqual(contentStudy.arms.length, 2);
    assert.strictEqual(contentStudy.arms[0].grain, 2);
    assert.strictEqual(contentStudy.arms[1].grain, 0);
    assert.strictEqual(contentStudy.arms[0].label, 'Clip A');
    console.log('OK   Generalized named-arm studies (5-arm L2 ablation + custom content comparison)');

    // 2. Device arm vector apply command includes .spcam_grain when specified & omits when omitted
    const cmdWithGrain = device.buildApplyPhysicsCommand([0, 2, 0, 0, 0], { grain: 2 });
    assert.strictEqual(cmdWithGrain.grain, 2);
    assert.ok(cmdWithGrain.cmd.includes('write_flag "/var/jb/tmp/.spcam_grain" "2"'));
    assert.ok(cmdWithGrain.cmd.includes('write_flag "$RDIR/.spcam_grain" "2"'));
    assert.ok(cmdWithGrain.cmd.includes('for k in phys_flicker phys_aeawb phys_vignette phys_focus phys_shutter grain; do'));

    const cmdNoGrain = device.buildApplyPhysicsCommand({ phys_flicker: 1, phys_aeawb: 3, phys_vignette: 1, phys_focus: 2, phys_shutter: 1 });
    assert.strictEqual(cmdNoGrain.grain, null);
    assert.ok(!cmdNoGrain.cmd.includes('.spcam_grain'));

    const cmdGrainZero = device.buildApplyPhysicsCommand([0, 0, 0, 0, 0], { grain: 0 });
    assert.strictEqual(cmdGrainZero.grain, 0);
    assert.ok(cmdGrainZero.cmd.includes('write_flag "/var/jb/tmp/.spcam_grain" "0"'));
    assert.strictEqual(device.sanitizeGrainLevel('   '), null, 'Whitespace must not coerce to grain=0');
    assert.strictEqual(device.sanitizeGrainLevel([]), null, 'Array must not coerce to grain=0');
    console.log('OK   Device vector apply writes physics[5] + optional .spcam_grain (0..3) atomically with dual readback');

    // 3. Ineligibility reasons: both Document Expired AND Callback / Access Denied excluded from stats
    const runs = [
      { label: 'a1_pass', study_id: ablation.id, study_arm: ablation.arms[0].id, outcome: 'PASS', luma_std: 2.1, frame_diff_mean: 1.7, near_dup_pct: 0.6, physics: '2/0/0/0/0', clip_at_rest_luma_std: 0.2, checks: makeChecks('PASS') },
      { label: 'a1_fail', study_id: ablation.id, study_arm: ablation.arms[0].id, outcome: 'FAIL', luma_std: 2.0, frame_diff_mean: 1.6, near_dup_pct: 0.8, physics: '2/0/0/0/0', clip_at_rest_luma_std: 0.2, checks: makeChecks('FAIL') },
      { label: 'a1_cb', study_id: ablation.id, study_arm: ablation.arms[0].id, outcome: 'CALLBACK_DENIED', ineligible_reason: 'callback_access_denied', is_callback_denied: true, excluded_from_capture_stats: true, luma_std: 0.0, checks: makeChecks('FAIL') },
      { label: 'a1_exp', study_id: ablation.id, study_arm: ablation.arms[0].id, outcome: 'DOC_EXPIRED', ineligible_reason: 'document_expired', is_document_expired: true, excluded_from_capture_stats: true, luma_std: 2.0, checks: makeChecks('PASS') },
    ];
    const sum = study.summarizeStudy(ablation, runs, cal.DEFAULT_BENCH_CAL);
    assert.strictEqual(sum.arms[0].eligible_n, 2, 'Both callback_access_denied and document_expired must be excluded');
    assert.strictEqual(sum.arms[0].pass_n, 1);
    assert.strictEqual(sum.arms[0].doc_expired_excluded, 1);
    assert.strictEqual(sum.arms[0].callback_denied_excluded, 1);
    assert.strictEqual(sum.arms[0].ineligible_excluded, 2);
    assert.strictEqual(sum.progress.excluded_callback_denied, 1);
    assert.strictEqual(sum.progress.excluded_doc_expired, 1);
    assert.strictEqual(sum.progress.excluded_total, 2);
    // Calibration sample-size guardrail: n=2 < 6 -> small_sample_hint=true
    assert.strictEqual(sum.calibration.small_sample_hint, true);
    assert.strictEqual(sum.calibration.sufficient_for_primary_fit, false);
    assert.strictEqual(sum.calibration.min_samples_per_arm_required, 6);
    console.log('OK   Ineligibility exclusions (Document Expired + Callback / Access Denied) & <6/arm calibration hint guardrail');

    // 4. HAR auto-detection of callback access denied
    const harPath = path.join(tmpDir, 'cb_denied.har');
    fs.writeFileSync(harPath, JSON.stringify({
      log: {
        entries: [{
          startedDateTime: '2026-11-30T10:00:00.000Z',
          time: 120,
          request: { method: 'GET', url: 'https://verify.example.test/oauth/callback?error=access_denied', headers: [] },
          response: { status: 403, headers: [], content: { mimeType: 'text/html', size: 100, text: 'Access Denied' } },
        }],
      },
    }));
    const parsedHar = har.analyzeHarFile(harPath);
    assert.strictEqual(parsedHar.callback_issues.access_denied, true);
    assert.strictEqual(study.detectCallbackAccessDenied({ harData: parsedHar }), true);
    assert.strictEqual(study.detectCallbackAccessDenied({ notes: 'wrong tab gave access denied' }), true);
    assert.strictEqual(study.detectCallbackAccessDenied({ notes: 'no access denied on this run' }), false);
    assert.strictEqual(study.detectCallbackAccessDenied({ notes: 'retried after callback failed', pdfData: { liveness: { status: 'PASS' } } }), false);
    assert.strictEqual(study.detectCallbackAccessDenied({ notes: 'normal capture run' }), false);

    // Routine JSON API 401 on /api/session must NOT falsely flag callback_access_denied
    const normalApiHar = path.join(tmpDir, 'normal_api_401.har');
    fs.writeFileSync(normalApiHar, JSON.stringify({
      log: {
        entries: [{
          startedDateTime: '2026-11-30T10:00:00.000Z',
          time: 40,
          request: { method: 'GET', url: 'https://verify.example.test/api/session/check', headers: [] },
          response: { status: 401, headers: [], content: { mimeType: 'application/json', size: 30, text: '{"err":"unauth"}' } },
        }],
      },
    }));
    assert.strictEqual(har.analyzeHarFile(normalApiHar).callback_issues.access_denied, false);
    console.log('OK   HAR & notes callback_access_denied detection (zero false positives on API 401 / PASS PDF)');

    // 4b. removeArm + mixed-arm calibration <6/arm guardrail
    const rmRes = stStore.removeArm(contentStudy.id, contentStudy.arms[1].id);
    assert.strictEqual(rmRes.ok, true);
    assert.strictEqual(rmRes.study.arms.length, 1);
    assert.strictEqual(stStore.removeArm(contentStudy.id, contentStudy.arms[0].id).ok, false, 'Must keep at least 1 arm');
    const mixedEval = cal.evaluateCalibration([
      { arm_id: 'arm1', arm_name: 'Arm 1', at_rest_luma_std: 0.2, delivered_luma_std: 1.5, phys_aeawb: 2, phys_flicker: 0 },
      { arm_id: 'arm1', arm_name: 'Arm 1', at_rest_luma_std: 0.2, delivered_luma_std: 0.2, phys_aeawb: 0, phys_flicker: 0 },
      { arm_id: 'arm1', arm_name: 'Arm 1', at_rest_luma_std: 0.2, delivered_luma_std: 0.2, phys_aeawb: 0, phys_flicker: 0 },
      { arm_id: 'arm1', arm_name: 'Arm 1', at_rest_luma_std: 0.2, delivered_luma_std: 0.2, phys_aeawb: 0, phys_flicker: 0 },
      { arm_id: 'arm1', arm_name: 'Arm 1', at_rest_luma_std: 0.2, delivered_luma_std: 0.2, phys_aeawb: 0, phys_flicker: 0 },
      { arm_id: 'arm1', arm_name: 'Arm 1', at_rest_luma_std: 0.2, delivered_luma_std: 0.2, phys_aeawb: 0, phys_flicker: 0 },
    ], cal.DEFAULT_BENCH_CAL);
    assert.strictEqual(mixedEval.min_active_arm_n, 1, 'Physics-OFF samples must not inflate active arm count');
    assert.strictEqual(mixedEval.sufficient_for_primary_fit, false);

    // 5. Study export writes .md and .json atomically into runs/studies/ (and mirrors to exportDir)
    const runsDir = path.join(tmpDir, 'runs');
    const mirrorDir = path.join(tmpDir, 'mirror');
    const exported = study.exportStudySummary(sum, runsDir, mirrorDir);
    assert.ok(fs.existsSync(exported.mdPath), 'Exported .md file must exist');
    assert.ok(fs.existsSync(exported.jsonPath), 'Exported .json file must exist');
    assert.ok(fs.existsSync(path.join(mirrorDir, 'studies', exported.mdName)), 'Mirrored .md file must exist');
    const md = fs.readFileSync(exported.mdPath, 'utf8');
    assert.ok(md.includes('## Per-arm results'));
    assert.ok(md.includes('## 11-check breakdown by arm'));
    assert.ok(md.includes('95% Wilson CI'));
    assert.ok(md.includes('Flicker Medium Only'));
    assert.ok(md.includes('Callback / Access Denied'));
    assert.ok(md.includes('Hint only'));
    const js = JSON.parse(fs.readFileSync(exported.jsonPath, 'utf8'));
    assert.strictEqual(js.study.id, ablation.id);
    assert.strictEqual(js.arms.length, 5);
    console.log(`OK   Study export wrote ${exported.mdName} + ${exported.jsonName} + mirror`);

    // 6. RunStore persists ineligible_reason cleanly
    const rs = new RunStore(runsDir);
    rs.appendRow({ timestamp: '2026-11-30 16:00', label: 'cb_run_1', verdict: 'ABORT', ineligible_reason: 'callback_access_denied' });
    assert.strictEqual(rs.findRow('cb_run_1').ineligible_reason, 'callback_access_denied');
    rs.updateRow('cb_run_1', { ineligible_reason: '' });
    assert.strictEqual(rs.findRow('cb_run_1').ineligible_reason, '');
    console.log('OK   RunStore ineligible_reason persistence & update');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log('ALL v1.6.0 feature tests passed!');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
