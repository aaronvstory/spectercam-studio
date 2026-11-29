'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const bench = require('../src/bench');
const { FixtureManager } = require('../src/fixtures');

function makeSyntheticNv12Dump(filePath, W, H, frames) {
  const HDR = 128;
  const ysz = W * H;
  const uvsz = W * (H >> 1);
  const out = Buffer.alloc(frames * (HDR + ysz + uvsz));
  let off = 0;
  for (let f = 0; f < frames; f++) {
    out.writeBigUInt64LE(BigInt(f) * 33333333n, off);
    out.writeBigUInt64LE(BigInt(f) * 33333333n, off + 8);
    out.writeUInt32LE(W, off + 16);
    out.writeUInt32LE(H, off + 20);
    out.writeUInt32LE(0x34323076, off + 24); // '420v'
    out.writeUInt32LE(1, off + 28);
    out.write('ITU_R_709_2', off + 32, 'ascii');
    out.write('ITU_R_709_2', off + 64, 'ascii');
    out.write('ITU_R_601_4', off + 96, 'ascii');
    off += HDR;
    const baseY = Math.round(112 + 3.0 * Math.sin((2 * Math.PI * f) / 24));
    for (let r = 0; r < H; r++) {
      for (let c = 0; c < W; c++) {
        const wave = Math.round(12 * Math.sin((c + f * 3) / 14));
        const v = Math.max(16, Math.min(235, baseY + wave));
        out[off + r * W + c] = v;
      }
    }
    off += ysz;
    out.fill(128, off, off + uvsz);
    off += uvsz;
  }
  fs.writeFileSync(filePath, out);
}

async function run() {
  // 1. One definition, one source of truth (zero hardcoded STREAM_ANCHORS)
  assert.strictEqual(bench.NEAR_DUP_MAD_THRESH, 0.15, 'Single canonical near_dup threshold must be 0.15');
  assert.strictEqual(bench.STREAM_ANCHORS, undefined, 'Hardcoded STREAM_ANCHORS must not exist');
  assert.strictEqual(bench.DELIVERED_METRIC_DEF.near_dup_thresh, 0.15);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spcam-v14-'));
  try {
    const fm = new FixtureManager({ userDataDir: tmpDir });
    const refs = await fm.getReferences({});
    assert.ok(refs.accepted, 'Bundled accepted VP8 fixture must compute');
    assert.ok(refs.flagged, 'Bundled flagged H.264 fixture must compute');
    assert.strictEqual(refs.accepted.fixture_file, 'accepted_vp8.webm');
    assert.strictEqual(refs.flagged.fixture_file, 'flagged_h264.mp4');
    assert.strictEqual(refs.accepted.computed_from_fixture, true);
    assert.strictEqual(refs.flagged.computed_from_fixture, true);
    assert.strictEqual(refs.accepted.near_dup_thresh, 0.15);
    assert.ok(refs.accepted.luma_std > refs.flagged.luma_std, 'Accepted fixture must have higher luma_std than flagged');
    assert.ok(refs.accepted.near_dup_pct < refs.flagged.near_dup_pct, 'Accepted fixture must have lower near_dup than flagged');
    assert.strictEqual(refs.accepted.band.band, 'accepted');
    assert.strictEqual(refs.flagged.band.band, 'below');
    assert.ok(fs.existsSync(path.join(tmpDir, 'fixtures_cache.json')), 'Fixture cache file must be written');
    console.log(`OK   fixture-computed refs: accepted=[${refs.accepted.fixture_file}] (${refs.accepted.luma_std}/${refs.accepted.frame_diff_mean}/${refs.accepted.near_dup_text}) flagged=[${refs.flagged.fixture_file}] (${refs.flagged.luma_std}/${refs.flagged.frame_diff_mean}/${refs.flagged.near_dup_text})`);

    // 2. Native Y plane parity (no 255/219 gray full-range expansion)
    // Generate a 2-value step clip (Y=100 for first half, Y=104 for second half -> exact pstdev = 2.000 in native yuv420p!)
    const stepMp4 = path.join(tmpDir, 'step_luma.mp4');
    const ff = bench.getFfmpegPath();
    const mkStep = spawnSync(ff, [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', "color=c=#707070:s=160x120:r=30:d=1.0,geq=lum='if(lt(N,15),100,104)':cb=128:cr=128,format=yuv420p",
      '-c:v', 'libx264', '-crf', '0', '-pix_fmt', 'yuv420p', stepMp4,
    ], { encoding: 'utf8', timeout: 20000 });
    assert.strictEqual(mkStep.status, 0, `ffmpeg step clip failed: ${mkStep.stderr}`);
    const stepMetrics = await bench.analyzeDeliveredVideoAsync(stepMp4, { fixtureRefs: refs });
    assert.ok(
      Math.abs(stepMetrics.luma_std - 2.0) < 0.05,
      `Expected native yuv420p Y luma_std ~2.000 (not full-range 2.33), got ${stepMetrics.luma_std}`
    );
    console.log(`OK   native yuv420p Y plane parity: theoretical luma_std=2.000, measured=${stepMetrics.luma_std}`);

    // 3. Auto-dump unified output: 5 bench metrics + 3 delivered metrics using the SAME 0.15 definition
    const dumpPath = path.join(tmpDir, 'auto_dump.bin');
    makeSyntheticNv12Dump(dumpPath, 160, 120, 36);
    const dumpMetrics = await bench.benchDumpFileAsync(dumpPath, {
      profile: 'ingest',
      targetSize: [160, 120],
      runVp8: true,
    });
    assert.ok(dumpMetrics.bench1 && dumpMetrics.bench2 && dumpMetrics.bench3 && dumpMetrics.bench4 && dumpMetrics.bench5);
    assert.strictEqual(dumpMetrics.bench2.near_dup_thresh, 0.15);
    const deliveredFromDump = bench.summarizeDumpAsDelivered(dumpMetrics, { label: 'dump.bin', fixtureRefs: refs });
    assert.ok(deliveredFromDump);
    assert.strictEqual(deliveredFromDump.source_kind, 'post_vp8_dump');
    assert.strictEqual(deliveredFromDump.near_dup_thresh, 0.15);
    assert.strictEqual(deliveredFromDump.accepted_ref.fixture_file, 'accepted_vp8.webm');
    assert.ok(deliveredFromDump.band && deliveredFromDump.recommendation);
    console.log(`OK   dump.bin -> 5 bench + 3 delivered metrics (std=${deliveredFromDump.luma_std}, diff=${deliveredFromDump.frame_diff_mean}, dup=${deliveredFromDump.near_dup_text})`);

    // 4. Pre-run clip gate band verdicts (warn when luma_std < 1.4 or near_dup > 2%)
    const bAcc = bench.evaluateClipBand({ luma_std: 2.2, frame_diff_mean: 1.5, near_dup_pct: 1.0 });
    assert.strictEqual(bAcc.band, 'accepted');
    assert.strictEqual(bAcc.warn, false);

    const bBorderStd = bench.evaluateClipBand({ luma_std: 1.375, frame_diff_mean: 1.833, near_dup_pct: 1.03 });
    assert.strictEqual(bBorderStd.band, 'borderline');
    assert.strictEqual(bBorderStd.warn, true);

    const bBorderDup = bench.evaluateClipBand({ luma_std: 2.5, frame_diff_mean: 1.4, near_dup_pct: 2.4 });
    assert.strictEqual(bBorderDup.band, 'borderline');
    assert.strictEqual(bBorderDup.warn, true);

    const bBelow = bench.evaluateClipBand({ luma_std: 0.148, frame_diff_mean: 0.528, near_dup_pct: 8.39 });
    assert.strictEqual(bBelow.band, 'below');
    assert.strictEqual(bBelow.warn, true);
    console.log('OK   pre-run clip gate bands (accepted / borderline warn / below warn)');

    // 5. Physics level recommendation lookup table (target luma_std 2..4, near_dup <= 1%)
    const rFlat = bench.recommendPhysicsLevels({ luma_std: 0.148, frame_diff_mean: 0.528, near_dup_pct: 8.39 });
    assert.strictEqual(rFlat.levels.phys_aeawb, 3);
    assert.strictEqual(rFlat.levels.phys_flicker, 1);
    assert.ok(rFlat.projected_luma_std >= 2.0 && rFlat.projected_luma_std <= 4.0, `flat projected=${rFlat.projected_luma_std}`);

    const rBorder = bench.recommendPhysicsLevels({ luma_std: 1.375, frame_diff_mean: 1.833, near_dup_pct: 1.03 });
    assert.strictEqual(rBorder.levels.phys_aeawb, 2);
    assert.strictEqual(rBorder.levels.phys_flicker, 1);
    assert.ok(rBorder.projected_luma_std >= 2.0 && rBorder.projected_luma_std <= 4.0, `border projected=${rBorder.projected_luma_std}`);

    const rDupOnly = bench.recommendPhysicsLevels({ luma_std: 2.773, frame_diff_mean: 1.405, near_dup_pct: 1.70 });
    assert.strictEqual(rDupOnly.levels.phys_aeawb, 0);
    assert.strictEqual(rDupOnly.levels.phys_flicker, 1);
    assert.ok(rDupOnly.projected_luma_std >= 2.0 && rDupOnly.projected_luma_std <= 4.0, `dupOnly projected=${rDupOnly.projected_luma_std}`);

    const rRich = bench.recommendPhysicsLevels({ luma_std: 5.218, frame_diff_mean: 1.058, near_dup_pct: 0.67 });
    assert.strictEqual(rRich.levels.phys_aeawb, 0);
    assert.strictEqual(rRich.levels.phys_flicker, 0);
    assert.strictEqual(rRich.levels.phys_shutter, 1);
    console.log('OK   physics level recommendation lookup table across all 4 regimes');

    // 6. CLI tools/clip_score.js prints fixture filenames + band + physics set
    const cli = spawnSync(process.execPath, [
      path.join(__dirname, '..', 'tools', 'clip_score.js'),
      path.join(__dirname, '..', 'assets', 'fixtures', 'accepted_vp8.webm'),
      path.join(__dirname, '..', 'assets', 'fixtures', 'flagged_h264.mp4'),
    ], { encoding: 'utf8', timeout: 25000 });
    assert.strictEqual(cli.status, 0, `clip_score.js failed: ${cli.stderr}`);
    assert.ok(cli.stdout.includes('accepted_vp8.webm'), 'CLI must print accepted fixture filename');
    assert.ok(cli.stdout.includes('flagged_h264.mp4'), 'CLI must print flagged fixture filename');
    assert.ok(cli.stdout.includes('YDIF<0.15'), 'CLI must print single definition');
    assert.ok(cli.stdout.includes('Physics:'), 'CLI must print physics recommendation');
    console.log('OK   tools/clip_score.js CLI end-to-end');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log('ALL v1.4.0 feature tests passed!');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
