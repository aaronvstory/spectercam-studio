'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const bench = require('../src/bench');
const device = require('../src/device');
const har = require('../src/har');
const pdfParser = require('../src/pdf_parser');
const { RunStore, CSV_FIELDS } = require('../src/store');

async function run() {
  // 1. Multi-attempt Vendor PDF parsing + HAR session matching + Document Expired exclusion
  const multiAttemptText = [
    'ID Verification Report',
    'Transaction ID: 00000000--100-d-00-00-0-000-000000000001',
    'Timestamp: 2026-11-29 20:01:32 UTC',
    'Liveness: Clear',
    'Face Match: Clear',
    'Document Authenticity: Clear',
    'Tampering: Clear',
    'Document Validity: Clear',
    'MRZ Check: Clear',
    'Visual Inspection: Clear',
    'Image Quality: Clear',
    'Data Consistency: Clear',
    'Age Verification: Clear',
    'Watchlist Screening: Clear',
    '',
    'Other attempts',
    'Attempt 1',
    'Transaction ID: 11111111--100-d-00-00-0-000-aaaaaaaaaaaa',
    'Timestamp: 2026-11-29 18:10:00 UTC',
    'Liveness: Suspected',
    'Face Match: Clear',
    'Document Authenticity: Clear',
    '',
    'Attempt 2',
    'Transaction ID: 22222222--100-d-00-00-0-000-bbbbbbbbbbbb',
    'Timestamp: 2026-11-29 17:45:00 UTC',
    'Document Expired',
    'Document Expiry: Expired',
    '',
    'Attempt 3',
    'Transaction ID: 33333333--100-d-00-00-0-000-cccccccccccc',
    'Timestamp: 2026-11-29 17:30:00 UTC',
    'Document Expired',
  ].join('\n');

  const fakeHar = {
    started_at: '2026-11-29T20:00:00.000Z',
    ended_at: '2026-11-29T20:02:00.000Z',
    session_ids: ['00000000--100-d-00-00-0-000-000000000001'],
  };

  const parsed = pdfParser.parseVendorReportText(multiAttemptText, { harData: fakeHar });
  assert.strictEqual(parsed.attempts.length, 4, 'Expected 4 parsed attempts (current + 3 other)');
  assert.strictEqual(parsed.matched_attempt_index, 0, 'Current attempt should match HAR transaction_id');
  assert.strictEqual(parsed.match_confidence, 'transaction_id');
  assert.strictEqual(parsed.attempts[0].matches_session, true);
  assert.strictEqual(parsed.attempts[0].liveness.status, 'PASS');
  assert.strictEqual(parsed.attempts[0].summary.passed, 11);
  assert.strictEqual(parsed.attempts[1].liveness.status, 'FAIL');
  assert.strictEqual(parsed.attempts[1].excluded_from_capture_stats, false);
  assert.strictEqual(parsed.attempts[2].is_document_expired, true);
  assert.strictEqual(parsed.attempts[2].excluded_from_capture_stats, true);
  assert.strictEqual(parsed.attempts[3].is_document_expired, true);
  assert.strictEqual(parsed.attempts[3].excluded_from_capture_stats, true);
  assert.strictEqual(parsed.capture_stats.total_attempts, 4);
  assert.strictEqual(parsed.capture_stats.excluded_doc_expired, 2);
  assert.strictEqual(parsed.capture_stats.eligible_attempts, 2);
  assert.strictEqual(parsed.capture_stats.liveness_clear, 1);
  assert.strictEqual(parsed.capture_stats.liveness_suspected, 1);
  assert.strictEqual(parsed.capture_stats.capture_pass_rate, 0.5);

  // Match an "Other attempt" by transaction_id
  const matchedOther = pdfParser.parseVendorReportText(multiAttemptText, {
    harData: { session_ids: ['11111111--100-d-00-00-0-000-aaaaaaaaaaaa'] },
  });
  assert.strictEqual(matchedOther.matched_attempt_index, 1);
  assert.strictEqual(matchedOther.liveness.status, 'FAIL');
  assert.strictEqual(matchedOther.attempts[1].matches_session, true);

  // Match an "Other attempt" by UTC ISO timestamp (verifies UTC timezone preservation on non-UTC hosts)
  const matchedByUtcTs = pdfParser.parseVendorReportText(multiAttemptText, {
    harData: { started_at: '2026-11-29T18:09:00.000Z', ended_at: '2026-11-29T18:11:00.000Z', session_ids: [] },
  });
  assert.strictEqual(matchedByUtcTs.matched_attempt_index, 1);
  assert.strictEqual(matchedByUtcTs.match_confidence, 'timestamp');

  // Ensure "Document Expired: Clear" does NOT trigger false exclusion, and compact "Suspected" marks liveness FAIL
  const nonExpiredText = [
    'Liveness: Clear',
    'Document Expired: Clear',
    '',
    'Other attempts',
    'Attempt 1',
    '2026-11-29 16:00:00 UTC',
    'Suspected',
  ].join('\n');
  const parsedClean = pdfParser.parseVendorReportText(nonExpiredText);
  assert.strictEqual(parsedClean.attempts[0].is_document_expired, false);
  assert.strictEqual(parsedClean.attempts[1].liveness.status, 'FAIL');
  console.log('OK   multi-attempt PDF parser + HAR session/UTC matching + Document Expired exclusion');

  // 2. Delivered video 3-metric readout (luma_std, frame_diff_mean, near_dup_pct) on real VP8 WebM
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spcam-v13-'));
  try {
    const ffmpeg = bench.getFfmpegPath();
    const dynWebm = path.join(tmpDir, 'LivenessVideo_dyn.webm');
    const staticWebm = path.join(tmpDir, 'LivenessVideo_static.webm');

    // Dynamic synthetic 480x640@30 clip with moving brightness + motion (should have high luma_std, high frame_diff, low near_dup)
    const r1 = spawnSync(ffmpeg, [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'testsrc2=s=160x200:r=30:d=1.2,geq=lum=\'clip(lum(X,Y)+12*sin(2*PI*T*1.5),16,235)\':cb=128:cr=128',
      '-c:v', 'libvpx', '-b:v', '500k', dynWebm,
    ], { encoding: 'utf8', timeout: 25000 });
    assert.strictEqual(r1.status, 0, `ffmpeg dyn webm failed: ${r1.stderr}`);

    // Static solid gray clip (luma_std ~ 0, frame_diff ~ 0, near_dup ~ 97%)
    const r2 = spawnSync(ffmpeg, [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'color=c=gray:s=160x200:r=30:d=1.0',
      '-c:v', 'libvpx', '-b:v', '300k', staticWebm,
    ], { encoding: 'utf8', timeout: 25000 });
    assert.strictEqual(r2.status, 0, `ffmpeg static webm failed: ${r2.stderr}`);

    const dynMetrics = await bench.analyzeDeliveredVideoAsync(dynWebm);
    const statMetrics = await bench.analyzeDeliveredVideoAsync(staticWebm);
    assert.strictEqual(dynMetrics.width, 160);
    assert.strictEqual(dynMetrics.height, 200);
    assert.ok(dynMetrics.frame_count >= 30, `expected >=30 frames, got ${dynMetrics.frame_count}`);
    assert.ok(dynMetrics.luma_std > 2.0, `expected dynamic luma_std > 2.0, got ${dynMetrics.luma_std}`);
    assert.ok(dynMetrics.frame_diff_mean > 1.0, `expected dynamic frame_diff > 1.0, got ${dynMetrics.frame_diff_mean}`);
    assert.ok(dynMetrics.near_dup_pct < 15.0, `expected dynamic near_dup < 15%, got ${dynMetrics.near_dup_pct}`);

    assert.ok(statMetrics.luma_std < 0.2, `expected static luma_std < 0.2, got ${statMetrics.luma_std}`);
    assert.ok(statMetrics.frame_diff_mean < 0.2, `expected static frame_diff < 0.2, got ${statMetrics.frame_diff_mean}`);
    assert.ok(statMetrics.near_dup_pct > 80.0, `expected static near_dup > 80%, got ${statMetrics.near_dup_pct}`);
    console.log(`OK   delivered VP8 metrics: dyn=(std=${dynMetrics.luma_std}, diff=${dynMetrics.frame_diff_mean}, dup=${dynMetrics.near_dup_text}) vs static=(std=${statMetrics.luma_std}, diff=${statMetrics.frame_diff_mean}, dup=${statMetrics.near_dup_text})`);

    // 3. Manifest completeness: physics flags + actual source path + sha1 + bundle path discovery
    assert.ok(CSV_FIELDS.includes('phys_flicker'));
    assert.ok(CSV_FIELDS.includes('phys_shutter'));
    assert.ok(CSV_FIELDS.includes('source_path'));
    assert.ok(CSV_FIELDS.includes('source_sha1'));
    assert.ok(CSV_FIELDS.includes('vid_luma_std'));
    assert.ok(CSV_FIELDS.includes('doc_expired_only'));

    const store = new RunStore(path.join(tmpDir, 'runs'), null);
    const rf = store.createRunFolder('test_v13');
    fs.copyFileSync(dynWebm, path.join(rf.folderPath, 'liveness_video.webm'));
    fs.writeFileSync(path.join(rf.folderPath, 'portrait.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    fs.writeFileSync(path.join(rf.folderPath, 'selfie_photo.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    store.appendRow({
      timestamp: '2026-11-30 04:00',
      label: 'test_v13',
      build_ver: '2.9.40',
      engine_mode: 'KEYED',
      phys_flicker: '1', phys_aeawb: '2', phys_vignette: '0', phys_focus: '1', phys_shutter: '1',
      source_mode: 'video',
      source_path: '/var/jb/tmp/spcam_media/current.mov',
      source_sha1: '0123456789abcdef0123456789abcdef01234567',
      verdict: 'PASS',
      vid_luma_std: '1.375',
      vid_frame_diff: '1.833',
      vid_near_dup_pct: '1.0%',
      vid_near_dup_text: '3/292 (1.0%)',
      run_folder: rf.folderName,
    });
    const arts = store.hasArtifacts('test_v13');
    assert.strictEqual(arts.video, true);
    assert.strictEqual(arts.portrait, true);
    assert.strictEqual(arts.selfie, true);
    const row = store.findRow('test_v13');
    assert.strictEqual(row.phys_aeawb, '2');
    assert.strictEqual(row.source_sha1, '0123456789abcdef0123456789abcdef01234567');
    console.log('OK   manifest schema + physics flags + source SHA-1 + backend bundle artifact discovery');

    // 4. KEYED 2.9.40+ dylib detection (has_dumper=true while engine_mode stays KEYED)
    const fakeKeyed2940 = path.join(tmpDir, 'fake_keyed_2940.dylib');
    const fakeKeyedOld = path.join(tmpDir, 'fake_keyed_old.dylib');
    const fakeDev = path.join(tmpDir, 'fake_dev.dylib');
    fs.writeFileSync(fakeKeyed2940, Buffer.from('...spcam_s1_dump.bin...'));
    fs.writeFileSync(fakeKeyedOld, Buffer.from('...no_dump_marker...'));
    fs.writeFileSync(fakeDev, Buffer.from('...spcam_s1_dump.bin...DATAOUT-render...'));

    const infoK2940 = device.emptyProbeInfo('10.0.0.2');
    device.inspectDylibFile(infoK2940, fakeKeyed2940);
    assert.strictEqual(infoK2940.engine_mode, 'KEYED');
    assert.strictEqual(infoK2940.has_dumper, true);

    const infoKOld = device.emptyProbeInfo('10.0.0.2');
    device.inspectDylibFile(infoKOld, fakeKeyedOld);
    assert.strictEqual(infoKOld.engine_mode, 'KEYED');
    assert.strictEqual(infoKOld.has_dumper, false);

    const infoDev = device.emptyProbeInfo('10.0.0.2');
    device.inspectDylibFile(infoDev, fakeDev);
    assert.strictEqual(infoDev.engine_mode, 'DEV');
    assert.strictEqual(infoDev.has_dumper, true);
    console.log('OK   inspectDylibFile (KEYED 2.9.40+ dumper, pre-2.9.40 KEYED, DEV)');

    // 5. HAR Mediasoup + session_id extraction (synthetic endpoint & ID)
    const harFile = path.join(tmpDir, 'sample.har');
    fs.writeFileSync(harFile, JSON.stringify({
      log: {
        entries: [{
          startedDateTime: '2026-11-29T20:01:00.000Z',
          request: { method: 'POST', url: 'https://verify.example.test/api/v4/upload/video', postData: { text: '{"transactionId":"00000000--100-d-00-00-0-000-000000000001"}' } },
          response: { status: 200, content: { text: '{"status":"success"}' } },
          _webSocketMessages: [
            { type: 'send', time: 1795982465, data: '42["produce",{"rtpParameters":{"codecs":[{"mimeType":"video/VP8","parameters":{"x-google-start-bitrate":1000}}]}}]' },
          ],
        }],
      },
    }));
    const harRes = har.analyzeHarFile(harFile);
    assert.ok(harRes.session_ids.includes('00000000--100-d-00-00-0-000-000000000001'));
    assert.ok(harRes.sdp_summary.codecs.includes('video/VP8'));
    console.log('OK   HAR session_ids + Mediasoup video/VP8 extraction');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log('ALL v1.3.0 feature tests passed!');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
