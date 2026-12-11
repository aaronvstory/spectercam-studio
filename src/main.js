'use strict';
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { app, BrowserWindow, ipcMain, dialog, shell, screen, systemPreferences } = require('electron');

const bench = require('./bench');
const har = require('./har');
const pdfParser = require('./pdf_parser');
const device = require('./device');
const updater = require('./updater');
const { CaptureProxy } = require('./proxy');
const { CameraTesterServer } = require('./tester');
const { RunStore } = require('./store');
const { FixtureManager } = require('./fixtures');
const calMod = require('./calibration');
const studyMod = require('./study');
const levelsMod = require('./levels');
const { ClipLab } = require('./cliplab');

const LABEL_RE = /^[A-Za-z0-9._-]{1,64}$/;
const BG = '#151619';
const BAR = '#1b1c21';
const SHOT_DIR = process.env.STUDIO_SHOT_DIR ? path.resolve(process.env.STUDIO_SHOT_DIR) : '';

if (SHOT_DIR) {
  app.setPath('userData', path.join(os.tmpdir(), 'spectercam-studio-shot'));
  app.disableHardwareAcceleration();
}
if (process.env.STUDIO_USERDATA) {
  app.setPath('userData', path.resolve(process.env.STUDIO_USERDATA));
}
if (process.platform === 'darwin') {
  app.commandLine.appendSwitch('use-mock-keychain');
}

let mainWin = null;
let store = null;
let fixtureMgr = null;
let studyStore = null;
let calStore = null;
let settingsPath = null;
let clipLab = null;
let caDir = null;
let proxy = null;
let tester = null;
let updateInfo = null;
let stagedUpdate = null;
let updateStatus = { state: 'idle' };
let livenessDeviceSnapshot = null;
let livenessProbeStarted = false;
let livenessProbePromise = null;
let captureSeq = 0;
let captureArmedDump = false;

const VIDEO_EXTS = new Set(['.webm', '.mp4', '.mov', '.mkv']);
const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp']);

function safeFileSize(fp) {
  if (!fp) return 0;
  try {
    return fs.statSync(fp).size || 0;
  } catch (_) {
    return 0;
  }
}

function hashSessionIds(ids) {
  if (!Array.isArray(ids) || !ids.length) return [];
  return ids.slice(0, 32).map((s) =>
    crypto.createHash('sha256').update(String(s)).digest('hex').slice(0, 12)
  );
}

function classifyBundleFiles(inputPaths) {
  const flat = [];
  for (const raw of (inputPaths || [])) {
    if (!raw) continue;
    let st = null;
    try { st = fs.statSync(raw); } catch (_) { continue; }
    if (st.isDirectory()) {
      let names = [];
      try { names = fs.readdirSync(raw); } catch (_) { continue; }
      for (const name of names) {
        const child = path.join(raw, name);
        try { if (fs.statSync(child).isFile()) flat.push(child); } catch (_) {}
      }
    } else if (st.isFile()) {
      flat.push(raw);
    }
  }
  const res = { livenessVideo: null, portrait: null, selfiePhoto: null, pdf: null, bin: null, har: null };
  const unassignedImages = [];
  for (const fp of flat) {
    const ext = path.extname(fp).toLowerCase();
    const base = path.basename(fp).toLowerCase();
    if (ext === '.pdf' && !res.pdf) res.pdf = fp;
    else if (ext === '.bin' && !res.bin) res.bin = fp;
    else if (ext === '.har' && !res.har) res.har = fp;
    else if (VIDEO_EXTS.has(ext) && (!res.livenessVideo || base.includes('liveness'))) res.livenessVideo = fp;
    else if (IMAGE_EXTS.has(ext)) {
      if (base.includes('portrait') && !res.portrait) res.portrait = fp;
      else if (base.includes('selfie') && !res.selfiePhoto) res.selfiePhoto = fp;
      else unassignedImages.push(fp);
    }
  }
  for (const img of unassignedImages) {
    if (!res.portrait) res.portrait = img;
    else if (!res.selfiePhoto) res.selfiePhoto = img;
  }
  return res;
}

function imageFileToDataUrl(fp) {
  if (!fp || !fs.existsSync(fp)) return null;
  try {
    const sz = fs.statSync(fp).size;
    if (sz > 8 * 1024 * 1024) return null;
    const ext = path.extname(fp).toLowerCase();
    const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
    return `data:${mime};base64,${fs.readFileSync(fp).toString('base64')}`;
  } catch (_) {
    return null;
  }
}

function readBundleInfo(paths) {
  if (!paths) return null;
  const hasAny = Boolean(paths.livenessVideoPath || paths.portraitPath || paths.selfiePhotoPath || paths.pdfPath);
  if (!hasAny) return null;
  return {
    liveness_video: paths.livenessVideoPath && fs.existsSync(paths.livenessVideoPath) ? {
      name: path.basename(paths.livenessVideoPath),
      path: paths.livenessVideoPath,
      size: safeFileSize(paths.livenessVideoPath),
    } : null,
    portrait: paths.portraitPath && fs.existsSync(paths.portraitPath) ? {
      name: path.basename(paths.portraitPath),
      path: paths.portraitPath,
      size: safeFileSize(paths.portraitPath),
      data_url: imageFileToDataUrl(paths.portraitPath),
    } : null,
    selfie_photo: paths.selfiePhotoPath && fs.existsSync(paths.selfiePhotoPath) ? {
      name: path.basename(paths.selfiePhotoPath),
      path: paths.selfiePhotoPath,
      size: safeFileSize(paths.selfiePhotoPath),
      data_url: imageFileToDataUrl(paths.selfiePhotoPath),
    } : null,
    vendor_pdf: paths.pdfPath && fs.existsSync(paths.pdfPath) ? {
      name: path.basename(paths.pdfPath),
      path: paths.pdfPath,
      size: safeFileSize(paths.pdfPath),
    } : null,
  };
}

function sendToRenderer(channel, payload) {
  if (mainWin && !mainWin.isDestroyed()) {
    mainWin.webContents.send(channel, payload);
  }
}

function sendUpdateState(next) {
  updateStatus = { ...next };
  sendToRenderer('studio:update-state', updateStatus);
}

function defaultSettings() {
  return {
    ip: '',
    sshKey: '',
    proxyPort: 8888,
    vp8Profile: 'ingest',
    vp8Bitrate: '936k',
    size: '480x640',
    exportDir: '',
    acceptedFixturePath: '',
    flaggedFixturePath: '',
    uiMode: 'modern',
    profileOverride: 'auto',
  };
}

function loadSettings() {
  try {
    if (settingsPath && fs.existsSync(settingsPath)) {
      return { ...defaultSettings(), ...JSON.parse(fs.readFileSync(settingsPath, 'utf8')) };
    }
  } catch (_) {}
  return defaultSettings();
}

function saveSettings(next) {
  const merged = { ...loadSettings(), ...next };
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  fs.writeFileSync(settingsPath, JSON.stringify(merged, null, 2), 'utf8');
  return merged;
}

function parseSize(sizeStr) {
  const m = /^(\d+)x(\d+)$/i.exec(String(sizeStr || '').trim());
  return m ? [Number(m[1]), Number(m[2])] : [640, 480];
}

function sanitizeLabel(raw) {
  const clean = String(raw || '').trim().replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 64);
  if (LABEL_RE.test(clean)) return clean;
  const ts = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  return `capture_${ts}`;
}

function buildComparison(benchData, baseline) {
  if (!benchData) return null;
  const basePost = baseline && baseline.post_vp8 && baseline.post_vp8.metrics;
  const oursPost = benchData.post_vp8 && benchData.post_vp8.metrics;
  const bpInt = basePost && basePost.bench3 ? basePost.bench3.b_intercept : null;
  const opInt = oursPost && oursPost.bench3 ? oursPost.bench3.b_intercept : null;
  const ratios = bench.computeMetricRatios(benchData, baseline);
  return {
    sensor_pre_b3: baseline && baseline.bench3 ? baseline.bench3.b_intercept : null,
    sensor_post_b3: bpInt,
    ours_pre_b3: benchData.bench3 ? benchData.bench3.b_intercept : null,
    ours_post_b3: opInt,
    post_b3_ratio: (bpInt && opInt !== null && bpInt > 0) ? Number((opInt / bpInt).toFixed(3)) : null,
    sensor_pre_lag1: baseline && baseline.bench4 ? baseline.bench4.lag1_corr_mean : null,
    ours_pre_lag1: benchData.bench4 ? benchData.bench4.lag1_corr_mean : null,
    sensor_post_lag1: basePost && basePost.bench4 ? basePost.bench4.lag1_corr_mean : null,
    ours_post_lag1: oursPost && oursPost.bench4 ? oursPost.bench4.lag1_corr_mean : null,
    sensor_pre_8x8: baseline && baseline.bench5 ? baseline.bench5.fft_8x8_peak_db : null,
    ours_pre_8x8: benchData.bench5 ? benchData.bench5.fft_8x8_peak_db : null,
    sensor_post_8x8: basePost && basePost.bench5 ? basePost.bench5.fft_8x8_peak_db : null,
    ours_post_8x8: oursPost && oursPost.bench5 ? oursPost.bench5.fft_8x8_peak_db : null,
    sensor_pre_hf_lap: baseline && baseline.bench5 ? baseline.bench5.hf_lap_var : null,
    ours_pre_hf_lap: benchData.bench5 ? benchData.bench5.hf_lap_var : null,
    sensor_post_hf_lap: basePost && basePost.bench5 ? basePost.bench5.hf_lap_var : null,
    ours_post_hf_lap: oursPost && oursPost.bench5 ? oursPost.bench5.hf_lap_var : null,
    sensor_pre_hf_hp: baseline && baseline.bench5 ? baseline.bench5.hf_hp_energy : null,
    ours_pre_hf_hp: benchData.bench5 ? benchData.bench5.hf_hp_energy : null,
    sensor_post_hf_hp: basePost && basePost.bench5 ? basePost.bench5.hf_hp_energy : null,
    ours_post_hf_hp: oursPost && oursPost.bench5 ? oursPost.bench5.hf_hp_energy : null,
    ours_mad_6hz_db: benchData.bench2 ? benchData.bench2.mad_6hz_db : null,
    ours_mod5_min_ratio: benchData.bench2 ? benchData.bench2.mod5_min_ratio : null,
    ours_hold_dup_frames: benchData.bench2 ? benchData.bench2.hold_dup_frames : null,
    ratios,
  };
}

function buildFixtureRefsBlock(fixtureRefs) {
  if (!fixtureRefs) return null;
  return {
    definition: fixtureRefs.definition,
    accepted: fixtureRefs.accepted ? {
      fixture_file: fixtureRefs.accepted.fixture_file,
      codec: fixtureRefs.accepted.codec,
      frame_count: fixtureRefs.accepted.frame_count,
      luma_std: fixtureRefs.accepted.luma_std,
      frame_diff_mean: fixtureRefs.accepted.frame_diff_mean,
      near_dup_pct: fixtureRefs.accepted.near_dup_pct,
      near_dup_text: fixtureRefs.accepted.near_dup_text,
    } : null,
    flagged: fixtureRefs.flagged ? {
      fixture_file: fixtureRefs.flagged.fixture_file,
      codec: fixtureRefs.flagged.codec,
      frame_count: fixtureRefs.flagged.frame_count,
      luma_std: fixtureRefs.flagged.luma_std,
      frame_diff_mean: fixtureRefs.flagged.frame_diff_mean,
      near_dup_pct: fixtureRefs.flagged.near_dup_pct,
      near_dup_text: fixtureRefs.flagged.near_dup_text,
    } : null,
  };
}

function buildOracleBundle({ label, runFolder, vp8Profile, deviceInfo, metrics, baseline, harData, pdfData, deliveredVideo, bundleFiles, fixtureRefs, studyMeta, ineligibleReason }) {
  const comparison = buildComparison(metrics, baseline);
  const oracle = bench.evaluateOracleVerdict(metrics, baseline);
  return {
    schema_version: '1.6.0',
    label,
    run_folder: runFolder || '',
    created_at: new Date().toISOString(),
    vp8_profile: (metrics && metrics.vp8_profile) || vp8Profile || 'ingest',
    study: studyMeta || null,
    ineligible_reason: ineligibleReason || '',
    grain_order: levelsMod.deviceGrainOrder(deviceInfo),
    device: deviceInfo || null,
    bench: metrics || null,
    comparison,
    ratios: comparison ? comparison.ratios : [],
    oracle,
    delivered_video: deliveredVideo || null,
    fixture_refs: buildFixtureRefsBlock(fixtureRefs),
    bundle_files: bundleFiles || null,
    har_summary: harData ? {
      file: harData.file,
      started_at: harData.started_at || null,
      ended_at: harData.ended_at || null,
      session_id_hashes: hashSessionIds(harData.session_ids),
      entry_count: harData.entry_count,
      ws_frame_count: harData.ws_frame_count,
      detect_summary: harData.detect_summary,
      sdp_summary: harData.sdp_summary,
      media_constraints: harData.media_constraints,
    } : null,
    vendor_pdf: pdfData || null,
  };
}

function createWindow() {
  const isMac = process.platform === 'darwin';
  mainWin = new BrowserWindow({
    width: 1340,
    height: 860,
    minWidth: 980,
    minHeight: 660,
    title: 'SpecterCam Studio',
    backgroundColor: BG,
    show: false,
    autoHideMenuBar: !isMac,
    icon: path.join(__dirname, '..', 'assets', 'icon.png'),
    titleBarStyle: isMac ? 'hiddenInset' : 'hidden',
    ...(isMac
      ? { trafficLightPosition: { x: 16, y: 17 } }
      : { titleBarOverlay: { color: BAR, symbolColor: '#f1f2f4', height: 50 } }),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      offscreen: !!SHOT_DIR,
    },
  });
  mainWin.once('ready-to-show', () => {
    if (!SHOT_DIR) mainWin.show();
  });
  mainWin.on('closed', () => { mainWin = null; });
  mainWin.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}

async function ensureProxyListening(portOverride) {
  const cfg = loadSettings();
  const desiredPort = Number(portOverride) || Number(cfg.proxyPort) || 8888;
  if (proxy.running && proxy.port === desiredPort) return proxy.getStatus();
  if (proxy.running) await proxy.stop();
  try {
    return await proxy.start({ port: desiredPort, caDir });
  } catch (e) {
    // If default port is busy, fall back cleanly to an ephemeral port
    if (e && e.code === 'EADDRINUSE') {
      return await proxy.start({ port: 0, caDir });
    }
    throw e;
  }
}

async function saveRunInternal(payload, internalOpts = {}) {
  const label = sanitizeLabel(payload.label);
  const cfg = loadSettings();
  const ip = payload.ip !== undefined ? payload.ip : cfg.ip;
  const sshKey = payload.sshKey !== undefined ? payload.sshKey : cfg.sshKey;
  const vp8Profile = payload.vp8Profile || cfg.vp8Profile || 'ingest';
  const profSpec = bench.VP8_PROFILES[vp8Profile];
  const bitrate = payload.vp8Bitrate || (profSpec ? profSpec.bitrate : cfg.vp8Bitrate) || '936k';
  const targetSize = payload.size
    ? parseSize(payload.size)
    : (profSpec ? [profSpec.width, profSpec.height] : parseSize(cfg.size));

  const runFolderObj = internalOpts.runFolder || store.createRunFolder(label);
  const { folderName, folderPath } = runFolderObj;

  let info = {
    build_ver: 'offline', engine_text_sha8: 'offline', engine_mode: 'offline',
    poolguard: '-', coltag: '-', lowlat: '-', grain: '-', mirror: '-',
    phys_flicker: '-', phys_aeawb: '-', phys_vignette: '-', phys_focus: '-', phys_shutter: '-',
    source_mode: 'unknown', source_path: '-', source_sha1: '-',
    clip_name: '-', clip_sha8: '-', has_dumper: false,
  };
  if (internalOpts.deviceOverride && internalOpts.deviceOverride.online) {
    info = internalOpts.deviceOverride;
  } else if (ip) {
    const probed = await device.probeDeviceAsync(ip, sshKey);
    if (probed.online) info = probed;
  }

  let dumpLocal = null;
  let dumpPullResult = null;
  if (payload.binPath && fs.existsSync(payload.binPath)) {
    dumpLocal = path.join(folderPath, 'dump.bin');
    if (path.resolve(payload.binPath) !== path.resolve(dumpLocal)) {
      fs.copyFileSync(payload.binPath, dumpLocal);
    }
  } else if (payload.pullDevDump !== false && info.has_dumper && ip) {
    const dest = path.join(folderPath, 'dump.bin');
    dumpPullResult = await device.pullSlot1DumpAsync(ip, sshKey, dest, { waitMs: 2500 });
    if (dumpPullResult.ok) {
      dumpLocal = dest;
    }
  }

  let harLocal = null;
  if (payload.harPath && fs.existsSync(payload.harPath)) {
    harLocal = path.join(folderPath, 'capture.har');
    if (path.resolve(payload.harPath) !== path.resolve(harLocal)) {
      fs.copyFileSync(payload.harPath, harLocal);
    }
  }

  const baseline = store.getBaseline();
  const activeCal = calStore ? calStore.load() : calMod.DEFAULT_BENCH_CAL;
  const fixtureRefs = fixtureMgr ? await fixtureMgr.getReferences(cfg).catch(() => null) : null;
  const harData = harLocal ? har.analyzeHarFile(harLocal) : null;

  let pdfLocal = null;
  let pdfData = null;
  if (payload.pdfPath && fs.existsSync(payload.pdfPath)) {
    pdfLocal = path.join(folderPath, 'vendor_report.pdf');
    if (path.resolve(payload.pdfPath) !== path.resolve(pdfLocal)) {
      fs.copyFileSync(payload.pdfPath, pdfLocal);
    }
    try {
      pdfData = pdfParser.parseVendorPdf(pdfLocal, { harData });
    } catch (_) {
      pdfData = null;
    }
  }

  let livenessVideoLocal = null;
  let deliveredVideo = null;
  if (payload.livenessVideoPath && fs.existsSync(payload.livenessVideoPath)) {
    const vExt = path.extname(payload.livenessVideoPath).toLowerCase() || '.webm';
    livenessVideoLocal = path.join(folderPath, `liveness_video${vExt}`);
    if (path.resolve(payload.livenessVideoPath) !== path.resolve(livenessVideoLocal)) {
      fs.copyFileSync(payload.livenessVideoPath, livenessVideoLocal);
    }
    try {
      deliveredVideo = await bench.analyzeDeliveredVideoAsync(livenessVideoLocal, { fixtureRefs, calibration: activeCal });
    } catch (_) {
      deliveredVideo = null;
    }
  }
  let portraitLocal = null;
  if (payload.portraitPath && fs.existsSync(payload.portraitPath)) {
    const pExt = path.extname(payload.portraitPath).toLowerCase() || '.jpg';
    portraitLocal = path.join(folderPath, `portrait${pExt}`);
    if (path.resolve(payload.portraitPath) !== path.resolve(portraitLocal)) {
      fs.copyFileSync(payload.portraitPath, portraitLocal);
    }
  }
  let selfieLocal = null;
  if (payload.selfiePhotoPath && fs.existsSync(payload.selfiePhotoPath)) {
    const sExt = path.extname(payload.selfiePhotoPath).toLowerCase() || '.jpg';
    selfieLocal = path.join(folderPath, `selfie_photo${sExt}`);
    if (path.resolve(payload.selfiePhotoPath) !== path.resolve(selfieLocal)) {
      fs.copyFileSync(payload.selfiePhotoPath, selfieLocal);
    }
  }

  let metrics = null;
  let dumpError = null;
  if (dumpLocal) {
    try {
      metrics = await bench.benchDumpFileAsync(dumpLocal, {
        baseline,
        profile: vp8Profile,
        targetSize,
        bitrate,
        runVp8: true,
      });
      // Populate the 3 delivered-stream metrics from the post-VP8 dump when no separate LivenessVideo was attached yet
      if (!deliveredVideo && metrics) {
        deliveredVideo = bench.summarizeDumpAsDelivered(metrics, { label: 'dump.bin', fixtureRefs, calibration: activeCal });
      }
    } catch (e) {
      metrics = null;
      dumpError = e.message || 'Dump analysis failed.';
    }
  }

  const detectObserved = harData && harData.detect_summary && harData.detect_summary.total_frames > 0
    ? 'yes'
    : String(payload.mask || 'no').slice(0, 16);

  const bundleFiles = {
    liveness_video: livenessVideoLocal ? path.basename(livenessVideoLocal) : null,
    portrait: portraitLocal ? path.basename(portraitLocal) : null,
    selfie_photo: selfieLocal ? path.basename(selfieLocal) : null,
    vendor_pdf: pdfLocal ? path.basename(pdfLocal) : null,
  };

  const studyId = String(payload.studyId || '').trim().slice(0, 64);
  const studyArm = String(payload.studyArm || '').trim().slice(0, 64);
  const atRestNum = Number(payload.clipAtRestLumaStd);
  const clipAtRestLumaStd = Number.isFinite(atRestNum) && atRestNum >= 0 && payload.clipAtRestLumaStd !== '' && payload.clipAtRestLumaStd !== null && payload.clipAtRestLumaStd !== undefined
    ? Number(atRestNum.toFixed(3))
    : null;
  // Compute projected_luma_std strictly from actual device physics levels (falling back to study arm levels when offline)
  let projectedLumaStd = null;
  if (clipAtRestLumaStd !== null) {
    let projLevels = null;
    if (info && info.engine_mode !== 'offline' && info.phys_aeawb !== '-' && info.phys_flicker !== '-') {
      projLevels = {
        phys_aeawb: info.phys_aeawb === 'def' ? 0 : Number(info.phys_aeawb) || 0,
        phys_flicker: info.phys_flicker === 'def' ? 0 : Number(info.phys_flicker) || 0,
      };
    } else if (studyId && studyArm && studyStore) {
      const st = studyStore.getStudy(studyId);
      const arm = st && st.arms.find((a) => a.id === studyArm);
      if (arm && arm.physics_levels) projLevels = arm.physics_levels;
    }
    projectedLumaStd = calMod.projectDeliveredLumaStd(clipAtRestLumaStd, projLevels || {}, activeCal);
  }
  const studyMeta = (studyId || studyArm || clipAtRestLumaStd !== null) ? {
    study_id: studyId || null,
    study_arm: studyArm || null,
    clip_at_rest_luma_std: clipAtRestLumaStd,
    projected_luma_std: projectedLumaStd,
  } : null;

  const explicitIneligible = studyMod.normalizeIneligibleReason(payload.ineligibleReason);
  let ineligibleReason = explicitIneligible;
  if (!ineligibleReason && pdfData && pdfData.is_document_expired) {
    ineligibleReason = 'document_expired';
  } else if (!ineligibleReason && studyMod.detectCallbackAccessDenied({ harData, notes: payload.notes, pdfData })) {
    ineligibleReason = 'callback_access_denied';
  }

  const oracleBundle = buildOracleBundle({
    label,
    runFolder: folderName,
    vp8Profile,
    deviceInfo: info,
    metrics,
    baseline,
    harData,
    pdfData,
    deliveredVideo,
    bundleFiles,
    fixtureRefs,
    studyMeta,
    ineligibleReason,
  });
  fs.writeFileSync(path.join(folderPath, 'oracle.json'), JSON.stringify(oracleBundle, null, 2), 'utf8');

  const basePostB3 = baseline && baseline.post_vp8 && baseline.post_vp8.metrics && baseline.post_vp8.metrics.bench3
    ? baseline.post_vp8.metrics.bench3.b_intercept
    : null;

  let preB3 = '-', postB3 = '-', postRatio = '-', postLag = '-', post8x8 = '-', preLap = '-', preHp = '-';
  let cad6Hz = '-', mod5Str = '-';
  if (metrics) {
    preB3 = metrics.bench3.b_intercept.toFixed(3);
    preLap = metrics.bench5.hf_lap_var.toFixed(1);
    preHp = metrics.bench5.hf_hp_energy.toFixed(2);
    if (metrics.bench2) {
      if (typeof metrics.bench2.mad_6hz_db === 'number') {
        cad6Hz = `${metrics.bench2.mad_6hz_db >= 0 ? '+' : ''}${metrics.bench2.mad_6hz_db.toFixed(1)}dB`;
      }
      if (typeof metrics.bench2.mod5_min_ratio === 'number') {
        mod5Str = `${metrics.bench2.mod5_min_ratio.toFixed(2)}x`;
      }
    }
    const pm = metrics.post_vp8 && metrics.post_vp8.metrics;
    if (pm) {
      const pb = pm.bench3.b_intercept;
      postB3 = pb.toFixed(3);
      if (basePostB3 && basePostB3 > 0) postRatio = (pb / basePostB3).toFixed(2) + 'x';
      postLag = (pm.bench4.lag1_corr_mean >= 0 ? '+' : '') + pm.bench4.lag1_corr_mean.toFixed(4);
      post8x8 = (pm.bench5.fft_8x8_peak_db >= 0 ? '+' : '') + pm.bench5.fft_8x8_peak_db.toFixed(2) + 'dB';
    }
  }

  const streamSrc = deliveredVideo || (metrics && metrics.post_vp8 && metrics.post_vp8.metrics && metrics.post_vp8.metrics.bench2) || (metrics && metrics.bench2) || null;
  const vidLumaStd = streamSrc && typeof streamSrc.luma_std === 'number' ? streamSrc.luma_std.toFixed(3) : '-';
  const vidFrameDiff = streamSrc && typeof streamSrc.frame_diff_mean === 'number' ? streamSrc.frame_diff_mean.toFixed(3) : '-';
  const vidNearDupPct = streamSrc && typeof streamSrc.near_dup_pct === 'number' ? `${streamSrc.near_dup_pct.toFixed(2)}%` : '-';
  const vidNearDupText = streamSrc && streamSrc.near_dup_text ? streamSrc.near_dup_text : '-';
  const vidFrames = deliveredVideo ? String(deliveredVideo.frame_count) : (metrics && metrics.bench1 ? String(metrics.bench1.frames) : '-');

  const row = {
    timestamp: new Date().toISOString().slice(0, 16).replace('T', ' '),
    label,
    build_ver: info.build_ver,
    engine_text_sha8: info.engine_text_sha8,
    engine_mode: info.engine_mode,
    poolguard: info.poolguard,
    coltag: info.coltag,
    lowlat: info.lowlat,
    grain: info.grain,
    mirror: info.mirror,
    phys_flicker: info.phys_flicker || '-',
    phys_aeawb: info.phys_aeawb || '-',
    phys_vignette: info.phys_vignette || '-',
    phys_focus: info.phys_focus || '-',
    phys_shutter: info.phys_shutter || '-',
    source_mode: info.source_mode || 'unknown',
    source_path: info.source_path || '-',
    source_sha1: info.source_sha1 || '-',
    clip_name: info.clip_name,
    clip_sha8: info.clip_sha8,
    pre_b3_int: preB3,
    post_b3_int: postB3,
    post_b3_ratio: postRatio,
    post_lag1: postLag,
    post_8x8_db: post8x8,
    pre_hf_lap: preLap,
    pre_hf_hp: preHp,
    verdict: String(payload.verdict || 'PASS').slice(0, 32),
    mask_present: detectObserved,
    notes: String(payload.notes || '').slice(0, 300),
    vp8_profile: (metrics && metrics.vp8_profile) || vp8Profile,
    liveness_status: pdfData ? pdfData.liveness.status : '-',
    pdf_checks: pdfData ? pdfData.summary.score_text : '-',
    cadence_6hz_db: cad6Hz,
    mod5_ratio: mod5Str,
    vid_luma_std: vidLumaStd,
    vid_frame_diff: vidFrameDiff,
    vid_near_dup_pct: vidNearDupPct,
    vid_near_dup_text: vidNearDupText,
    vid_frames: vidFrames,
    doc_expired_only: ineligibleReason === 'document_expired' ? 'yes' : 'no',
    ineligible_reason: ineligibleReason,
    study_id: studyId,
    study_arm: studyArm,
    clip_at_rest_luma_std: clipAtRestLumaStd !== null ? clipAtRestLumaStd.toFixed(3) : '',
    projected_luma_std: projectedLumaStd !== null ? projectedLumaStd.toFixed(3) : '',
    run_folder: folderName,
  };
  store.appendRow(row);
  const mirroredDir = cfg.exportDir ? store.mirrorToExportDir(cfg.exportDir, folderName) : null;

  return {
    ok: true,
    row,
    runDir: folderPath,
    runFolder: folderName,
    mirroredDir,
    dumpPulled: Boolean(dumpLocal),
    dumpPullResult,
    dumpError,
    analysis: {
      label,
      runDir: folderPath,
      runFolder: folderName,
      manifest: row,
      device: info,
      bench: metrics,
      comparison: oracleBundle.comparison,
      oracle: oracleBundle.oracle,
      delivered_video: deliveredVideo,
      fixture_refs: fixtureRefs,
      bundle: readBundleInfo(store.getRunFilePaths(label)),
      har: harData,
      pdf: pdfData,
    },
  };
}

async function runCheckUpdate() {
  sendUpdateState({ state: 'checking' });
  const r = await updater.checkLatest({ current: app.getVersion() });
  if (r && r.error) {
    updateInfo = null;
    sendUpdateState({ state: 'error', message: r.error });
    return { available: false, error: r.error, current: app.getVersion() };
  }
  if (!r) {
    updateInfo = null;
    sendUpdateState({ state: 'up-to-date', version: app.getVersion() });
    return { available: false, version: app.getVersion(), current: app.getVersion() };
  }
  updateInfo = r;
  sendUpdateState({
    state: 'available',
    version: r.version,
    manualOnly: !!r.manualOnly || !app.isPackaged,
    releaseUrl: r.releaseUrl,
  });
  return {
    available: true,
    version: r.version,
    manualOnly: !!r.manualOnly || !app.isPackaged,
    releaseUrl: r.releaseUrl,
  };
}

function scheduleUpdateChecks() {
  if (SHOT_DIR) return;
  const run = () => {
    updater.checkLatest({ current: app.getVersion() }).then((r) => {
      if (r && !r.error) {
        updateInfo = r;
        sendUpdateState({
          state: 'available',
          version: r.version,
          manualOnly: !!r.manualOnly || !app.isPackaged,
          releaseUrl: r.releaseUrl,
        });
      }
    }).catch(() => {});
  };
  setTimeout(run, 15000).unref();
  setInterval(run, 24 * 3600 * 1000).unref();
}

async function runShotSuite() {
  const shotScript = process.env.STUDIO_SHOT_SCRIPT;
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  const consoleLog = [];
  mainWin.webContents.on('console-message', (_e, level, message, line, sourceId) => {
    consoleLog.push(`[${level}] ${message} (${sourceId}:${line})`);
  });
  for (let i = 0; i < 60; i++) {
    const ready = await mainWin.webContents.executeJavaScript('!!window.__studioReady').catch(() => false);
    if (ready) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  if (shotScript && fs.existsSync(shotScript)) {
    const runner = require(shotScript);
    await runner({ win: mainWin, shotDir: SHOT_DIR, store, proxy, tester });
  } else {
    await new Promise((r) => setTimeout(r, 400));
    const img = await mainWin.webContents.capturePage();
    fs.writeFileSync(path.join(SHOT_DIR, 'default.png'), img.toPNG());
  }
  fs.writeFileSync(path.join(SHOT_DIR, 'console.txt'), consoleLog.join('\n') + '\n', 'utf8');
  if (proxy && proxy.running) await proxy.stop();
  if (tester && tester.running) await tester.stop();
  app.quit();
}

app.setName('SpecterCam Studio');
if (process.platform === 'win32') app.setAppUserModelId('com.spectercam.studio');

const gotLock = SHOT_DIR ? true : app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWin) {
      if (mainWin.isMinimized()) mainWin.restore();
      mainWin.focus();
    }
  });
}

app.whenReady().then(async () => {
  if (!gotLock) return;
  const userData = app.getPath('userData');
  settingsPath = path.join(userData, 'settings.json');
  caDir = path.join(userData, 'ca');
  const runsDir = path.join(userData, 'runs');
  const bundledBase = path.join(__dirname, '..', 'assets', 'sensor_arm0.json');
  store = new RunStore(runsDir, bundledBase);
  fixtureMgr = new FixtureManager({ userDataDir: userData });
  studyStore = new studyMod.StudyStore(userData);
  calStore = new calMod.CalibrationStore(userData);
  clipLab = new ClipLab(userData, {
    ffmpegPath: bench.getFfmpegPath(),
    resourcesPath: app.isPackaged ? process.resourcesPath : null,
  });
  // Pre-warm fixture metrics in the background so Pass vs Fail + Clip Gate are instant
  fixtureMgr.getReferences(loadSettings()).catch(() => {});

  proxy = new CaptureProxy();
  proxy.on('stats', (st) => {
    sendToRenderer('studio:proxy-stats', st);
    // Snapshot actual engine source + physics flags the instant WebSocket detect starts (during liveness!)
    if (proxy.recording && st && st.detectEvents > 0 && !livenessProbeStarted) {
      livenessProbeStarted = true;
      const mySeq = captureSeq;
      const cfg = loadSettings();
      if (cfg.ip) {
        livenessProbePromise = device.probeDeviceAsync(cfg.ip, cfg.sshKey).then((snap) => {
          if (mySeq === captureSeq && snap && snap.online) livenessDeviceSnapshot = snap;
          return snap;
        }).catch(() => null);
      }
    }
  });
  await ensureProxyListening().catch((e) => console.warn('proxy start:', e.message));

  tester = new CameraTesterServer();
  tester.on('state', (st) => sendToRenderer('studio:tester-state', st));
  await tester.start({ httpsPort: 8443, httpPort: 8444, caDir }).catch((e) => console.warn('tester start:', e.message));

  ipcMain.handle('studio:meta', async () => {
    const cfg = loadSettings();
    const fixtureRefs = fixtureMgr ? await fixtureMgr.getReferences(cfg).catch(() => null) : null;
    return {
      version: app.getVersion(),
      platform: process.platform,
      isPackaged: app.isPackaged,
      runsDir: store.runsDir,
      ffmpegPath: bench.getFfmpegPath(),
      vp8Profiles: bench.VP8_PROFILES,
      metricDef: bench.DELIVERED_METRIC_DEF,
      fixtureRefs,
      calibration: calStore ? calStore.load() : calMod.DEFAULT_BENCH_CAL,
      settings: cfg,
      proxy: proxy.getStatus(),
      tester: tester.getStatus(),
      updateStatus,
      releasesUrl: updater.RELEASES_URL,
    };
  });

  ipcMain.handle('studio:getFixtureRefs', async (_, { force = false } = {}) => {
    const cfg = loadSettings();
    return fixtureMgr.getReferences(cfg, { force: Boolean(force) });
  });

  ipcMain.handle('studio:scoreClip', async (_, { filePath } = {}) => {
    if (!filePath || typeof filePath !== 'string') {
      return { ok: false, error: 'Selected media file not found.' };
    }
    const ext = path.extname(filePath).toLowerCase();
    if (!VIDEO_EXTS.has(ext)) {
      return { ok: false, error: 'Unsupported video type. Select an .mp4, .mov, .webm, or .mkv file.' };
    }
    if (!fs.existsSync(filePath)) {
      return { ok: false, error: 'Selected media file not found.' };
    }
    try {
      const cfg = loadSettings();
      const fixtureRefs = await fixtureMgr.getReferences(cfg).catch(() => null);
      const calibration = calStore ? calStore.load() : calMod.DEFAULT_BENCH_CAL;
      const score = await bench.analyzeDeliveredVideoAsync(filePath, { fixtureRefs, calibration, sourceKind: 'candidate_clip' });
      return { ok: true, score, fixtureRefs, calibration };
    } catch (e) {
      return { ok: false, error: e.message || 'Could not score media file.' };
    }
  });

  ipcMain.handle('studio:scoreDeviceClip', async () => {
    const cfg = loadSettings();
    if (!cfg.ip) return { ok: false, error: 'Configure your iPhone IP first.' };
    const info = await device.probeDeviceAsync(cfg.ip, cfg.sshKey);
    if (!info.online) return { ok: false, error: info.error || 'iPhone unreachable.' };
    if (info.source_mode !== 'video' || !info.source_path || info.source_path === 'none') {
      return {
        ok: false,
        error: `Active phone source is "${info.source_mode || 'idle'}" (${path.basename(info.source_path || 'none')}). Pick a video clip on the phone or select a local video file to score.`,
      };
    }
    const rawExt = path.extname(info.source_path).toLowerCase();
    const ext = /^\.[a-z0-9]{2,5}$/.test(rawExt) ? rawExt : '.mov';
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spcam-gate-'));
    const tmpClip = path.join(tmpDir, `clip${ext}`);
    try {
      const pulled = await device.pullActiveVideoClipAsync(cfg.ip, cfg.sshKey, info.source_path, tmpClip);
      if (!pulled.ok) return { ok: false, error: pulled.error || 'Could not pull active clip from iPhone.' };
      const fixtureRefs = await fixtureMgr.getReferences(cfg).catch(() => null);
      const calibration = calStore ? calStore.load() : calMod.DEFAULT_BENCH_CAL;
      const score = await bench.analyzeDeliveredVideoAsync(tmpClip, { fixtureRefs, calibration, sourceKind: 'device_active_clip' });
      score.file = `${path.basename(info.source_path)} (iPhone · ${(info.source_sha1 || '').slice(0, 8)})`;
      return {
        ok: true,
        score,
        fixtureRefs,
        calibration,
        device: info,
        deviceSource: {
          mode: info.source_mode,
          file: path.basename(info.source_path),
          sha1: info.source_sha1,
        },
      };
    } catch (e) {
      return { ok: false, error: e.message || 'Could not score active phone clip.' };
    } finally {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
    }
  });

  ipcMain.handle('studio:testerStatus', () => tester.getStatus());
  ipcMain.handle('studio:testerStart', async () => {
    try {
      const st = await tester.start({ httpsPort: 8443, httpPort: 8444, caDir });
      return { ok: true, status: st };
    } catch (e) {
      return { ok: false, error: e.message || 'Could not start Camera Tester server.' };
    }
  });
  ipcMain.handle('studio:testerStop', async () => {
    await tester.stop();
    return { ok: true, status: tester.getStatus() };
  });
  ipcMain.handle('studio:testerOpenLocal', () => {
    const st = tester.getStatus();
    if (st.running) shell.openExternal(st.localUrl);
    return true;
  });

  ipcMain.handle('studio:saveSettings', async (_, next) => {
    const prev = loadSettings();
    const merged = saveSettings(next || {});
    if (merged.proxyPort && Number(merged.proxyPort) !== Number(prev.proxyPort)) {
      await ensureProxyListening(merged.proxyPort).catch(() => {});
    }
    if (
      fixtureMgr &&
      (merged.acceptedFixturePath !== prev.acceptedFixturePath || merged.flaggedFixturePath !== prev.flaggedFixturePath)
    ) {
      await fixtureMgr.getReferences(merged, { force: true }).catch(() => {});
    }
    return merged;
  });

  ipcMain.handle('studio:probeDevice', async (_, { ip, sshKey } = {}) => {
    const cfg = loadSettings();
    return device.probeDeviceAsync(ip !== undefined ? ip : cfg.ip, sshKey !== undefined ? sshKey : cfg.sshKey);
  });

  ipcMain.handle('studio:applyPhysicsLevels', async (_, rawOpts) => {
    const { ip, sshKey, levels, grain, flags } = (rawOpts && typeof rawOpts === 'object') ? rawOpts : {};
    const cfg = loadSettings();
    const useIp = ip !== undefined ? ip : cfg.ip;
    const useKey = sshKey !== undefined ? sshKey : cfg.sshKey;
    return device.applyPhysicsLevelsAsync(useIp, useKey, levels || {}, { grain, flags });
  });

  ipcMain.handle('studio:pullSnapshot', async (_, { ip, sshKey } = {}) => {
    const cfg = loadSettings();
    const useIp = ip !== undefined ? ip : cfg.ip;
    const useKey = sshKey !== undefined ? sshKey : cfg.sshKey;
    const info = await device.probeDeviceAsync(useIp, useKey);
    let pulledDump = null;
    if (info.online && info.has_dumper && info.dev_dump_bytes > 1024) {
      const ts = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
      const dest = path.join(store.runsDir, `snapshot_${ts}.bin`);
      const res = await device.scpPullAsync(useIp, useKey, '/var/jb/tmp/spcam_s1_dump.bin', dest);
      if (res.rc === 0 && fs.existsSync(dest) && fs.statSync(dest).size > 1024) {
        pulledDump = { path: dest, name: path.basename(dest), size: fs.statSync(dest).size };
      }
    }
    return { info, pulledDump };
  });

  ipcMain.handle('studio:armDump', async (_, { ip, sshKey, frames } = {}) => {
    const cfg = loadSettings();
    const prof = bench.VP8_PROFILES[cfg.vp8Profile] || bench.VP8_PROFILES.ingest;
    return device.armDumpAsync(ip || cfg.ip, sshKey !== undefined ? sshKey : cfg.sshKey, frames || prof.frames || 155);
  });

  // Built-in Capture Proxy IPC
  ipcMain.handle('studio:proxyStatus', () => proxy.getStatus());
  ipcMain.handle('studio:proxyStart', async (_, { port } = {}) => {
    try {
      const st = await ensureProxyListening(port);
      return { ok: true, status: st };
    } catch (e) {
      return { ok: false, error: e.message || 'Could not start capture proxy.' };
    }
  });
  ipcMain.handle('studio:proxyStop', async () => {
    await proxy.stop();
    return { ok: true, status: proxy.getStatus() };
  });
  ipcMain.handle('studio:proxyStartCapture', async (_, { armDevDump = true, vp8Profile } = {}) => {
    try {
      captureSeq++;
      livenessDeviceSnapshot = null;
      livenessProbeStarted = false;
      livenessProbePromise = null;
      captureArmedDump = false;
      await ensureProxyListening();
      const status = proxy.beginRecording();
      const cfg = loadSettings();
      const prof = bench.VP8_PROFILES[vp8Profile || cfg.vp8Profile] || bench.VP8_PROFILES.ingest;
      let deviceInfo = null;
      let armResult = null;
      if (cfg.ip) {
        deviceInfo = await device.probeDeviceAsync(cfg.ip, cfg.sshKey);
        if (armDevDump !== false && deviceInfo.online && deviceInfo.has_dumper) {
          armResult = await device.armDumpAsync(cfg.ip, cfg.sshKey, prof.frames || 155, deviceInfo);
          captureArmedDump = Boolean(armResult && armResult.ok);
        }
      }
      return { ok: true, status, device: deviceInfo, armResult };
    } catch (e) {
      return { ok: false, error: e.message || 'Could not start capture.' };
    }
  });

  ipcMain.handle('studio:proxyStopAndAnalyze', async (_, payload = {}) => {
    const label = sanitizeLabel(payload.label);
    const runFolder = store.createRunFolder(label);
    const harDest = path.join(runFolder.folderPath, 'capture.har');
    const cap = proxy.stopRecording(harDest);
    const hasTraffic = cap.stats.requests > 0 || cap.stats.wsFrames > 0;
    if (!hasTraffic && payload.harPath && fs.existsSync(payload.harPath)) {
      fs.copyFileSync(payload.harPath, harDest);
    }
    const pendingProbe = livenessProbePromise;
    if (pendingProbe && !livenessDeviceSnapshot) {
      await Promise.race([pendingProbe, new Promise((r) => setTimeout(r, 3000))]).catch(() => {});
    }
    const snap = livenessDeviceSnapshot;
    const wasArmed = captureArmedDump;
    captureSeq++;
    livenessDeviceSnapshot = null;
    livenessProbeStarted = false;
    livenessProbePromise = null;
    captureArmedDump = false;
    const shouldPullDump = Boolean(wasArmed && payload.pullDevDump !== false && !payload.binPath);
    const saved = await saveRunInternal({
      ...payload,
      label,
      pullDevDump: shouldPullDump,
      harPath: fs.existsSync(harDest) ? harDest : payload.harPath,
    }, {
      runFolder,
      deviceOverride: snap || null,
    });
    return { ...saved, captureStats: cap.stats, proxyStatus: proxy.getStatus() };
  });

  ipcMain.handle('studio:pickFiles', async (_, { title, filters } = {}) => {
    const r = await dialog.showOpenDialog(mainWin, {
      title: title || 'Select backend bundle files (LivenessVideo, Portrait, SelfiePhoto, PDF)',
      properties: ['openFile', 'multiSelections'],
      filters: filters || [
        { name: 'Verification Bundle', extensions: ['webm', 'mp4', 'mov', 'mkv', 'pdf', 'jpg', 'jpeg', 'png', 'webp', 'bin', 'har'] },
        { name: 'All Files', extensions: ['*'] },
      ],
    });
    if (r.canceled || !r.filePaths.length) return [];
    return r.filePaths.map((fp) => ({ path: fp, name: path.basename(fp), size: safeFileSize(fp) }));
  });

  ipcMain.handle('studio:pickFile', async (_, { title, filters } = {}) => {
    const r = await dialog.showOpenDialog(mainWin, {
      title: title || 'Select file',
      properties: ['openFile'],
      filters: filters || [{ name: 'All Files', extensions: ['*'] }],
    });
    if (r.canceled || !r.filePaths.length) return null;
    const fp = r.filePaths[0];
    return { path: fp, name: path.basename(fp), size: safeFileSize(fp) };
  });

  ipcMain.handle('studio:pickDirectory', async (_, { title } = {}) => {
    const r = await dialog.showOpenDialog(mainWin, {
      title: title || 'Select Export / Workspace Folder',
      properties: ['openDirectory', 'createDirectory'],
    });
    if (r.canceled || !r.filePaths.length) return null;
    return { path: r.filePaths[0] };
  });

  ipcMain.handle('studio:pickSshKey', async () => {
    const sshDir = path.join(os.homedir(), '.ssh');
    const r = await dialog.showOpenDialog(mainWin, {
      title: 'Select SSH Private Key',
      defaultPath: fs.existsSync(sshDir) ? sshDir : os.homedir(),
      properties: ['openFile', 'showHiddenFiles'],
    });
    if (r.canceled || !r.filePaths.length) return null;
    const fp = r.filePaths[0];
    return { path: fp, name: path.basename(fp) };
  });

  ipcMain.handle('studio:openRunsDir', () => shell.openPath(store.runsDir));
  ipcMain.handle('studio:openRunFolder', (_, label) => {
    const runDir = label && LABEL_RE.test(String(label)) ? store.getRunDir(label) : null;
    return shell.openPath(runDir || store.runsDir);
  });

  ipcMain.handle('studio:exportFile', async (_, kind) => {
    const src = kind === 'md' ? store.mdPath : store.csvPath;
    if (!fs.existsSync(src)) return { ok: false, error: 'Nothing to export yet.' };
    const r = await dialog.showSaveDialog(mainWin, {
      defaultPath: kind === 'md' ? 'spectercam-manifest.md' : 'spectercam-manifest.csv',
    });
    if (r.canceled || !r.filePath) return { ok: false, canceled: true };
    fs.copyFileSync(src, r.filePath);
    return { ok: true, path: r.filePath };
  });

  ipcMain.handle('studio:exportRedactedHar', async (_, srcPath) => {
    if (!srcPath || !fs.existsSync(srcPath)) {
      return { ok: false, error: 'Source HAR file is not available on disk.' };
    }
    const base = path.basename(srcPath, path.extname(srcPath));
    const r = await dialog.showSaveDialog(mainWin, {
      title: 'Export Redacted HAR',
      defaultPath: `${base}-redacted.har`,
      filters: [{ name: 'HAR Archive', extensions: ['har', 'json'] }],
    });
    if (r.canceled || !r.filePath) return { ok: false, canceled: true };
    try {
      const stats = har.exportRedactedHar(srcPath, r.filePath);
      return { ok: true, path: r.filePath, stats };
    } catch (e) {
      return { ok: false, error: e.message || 'Redaction failed.' };
    }
  });

  function clipLabHandler(name, fn) {
    ipcMain.handle(name, async (_evt, arg) => {
      try {
        return await fn(arg || {});
      } catch (e) {
        return { ok: false, error: e.message || 'Clip Lab error.' };
      }
    });
  }

  clipLabHandler('studio:clipLabList', async () => clipLab.list());
  clipLabHandler('studio:clipLabMeta', async () => clipLab.meta());
  clipLabHandler('studio:clipLabConfig', async (patch) => clipLab.setConfig(patch));
  clipLabHandler('studio:clipLabCreate', async (opts) => clipLab.create(opts));
  clipLabHandler('studio:clipLabClone', async ({ id }) => clipLab.clone(id));
  clipLabHandler('studio:clipLabUpdate', async ({ id, patch }) => clipLab.update(id, patch || {}));
  clipLabHandler('studio:clipLabDelete', async ({ id }) => clipLab.remove(id));
  clipLabHandler('studio:clipLabIngestPaths', async ({ id, role, paths }) => clipLab.ingestPaths(id, role, paths || []));
  clipLabHandler('studio:clipLabSetTarget', async ({ id, name }) => ({ ok: true, manifest: clipLab.setTarget(id, name) }));
  clipLabHandler('studio:clipLabProfiles', async () => ({ ok: true, profiles: clipLab.profiles() }));
  clipLabHandler('studio:clipLabSaveProfile', async ({ name, patch }) => ({ ok: true, profiles: clipLab.saveProfile(name, patch || {}) }));
  clipLabHandler('studio:clipLabApplyProfile', async ({ id, name }) => ({ ok: true, manifest: clipLab.applyProfile(id, name) }));
  clipLabHandler('studio:clipLabDeleteProfile', async ({ name }) => ({ ok: true, profiles: clipLab.deleteProfile(name) }));
  clipLabHandler('studio:clipLabAnalyze', async ({ id }) => clipLab.analyze(id));
  clipLabHandler('studio:clipLabAnalyzeAll', async ({ ids }) => clipLab.analyzeAll(ids || []));
  clipLabHandler('studio:clipLabThumb', async ({ id }) => ({ ok: true, dataUrl: clipLab.thumb(id) }));
  clipLabHandler('studio:clipLabCompare', async ({ ids, strata }) => clipLab.compare(ids || [], strata || ''));
  clipLabHandler('studio:clipLabCorpus', async () => clipLab.importCorpus());
  clipLabHandler('studio:clipLabOpenFolder', async ({ id }) => {
    const rc = await shell.openPath(clipLab.openDir(id || null));
    return rc ? { ok: false, error: rc } : { ok: true };
  });
  clipLabHandler('studio:clipLabPickFiles', async ({ id, role }) => {
    const r = await dialog.showOpenDialog(mainWin, {
      title: `Add ${role === 'source' ? 'source' : 'delivered'} file`,
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'Media', extensions: ['mp4', 'mov', 'webm', 'mkv', 'm4v', 'jpg', 'jpeg', 'png', 'webp'] }],
    });
    if (r.canceled) return { ok: false, canceled: true };
    return clipLab.ingestPaths(id, role, r.filePaths);
  });
  clipLabHandler('studio:clipLabExport', async ({ ids }) => {
    const cfg = clipLab.config();
    const stamp = new Date().toISOString().slice(0, 10);
    const r = await dialog.showSaveDialog(mainWin, {
      title: 'Export Clip Lab',
      defaultPath: path.join(cfg.lastExportDir || app.getPath('documents'), `clip_lab_export_${stamp}.zip`),
      filters: [{ name: 'Zip', extensions: ['zip'] }],
    });
    if (r.canceled || !r.filePath) return { ok: false, canceled: true };
    const buf = clipLab.exportZip(ids || null);
    fs.writeFileSync(r.filePath, buf);
    clipLab.setConfig({ lastExportDir: path.dirname(r.filePath) });
    return { ok: true, path: r.filePath, bytes: buf.length };
  });
  clipLabHandler('studio:clipLabTrajectory', async ({ id }) => {
    const p = path.join(clipLab.openDir(id), 'analysis', 'trajectory.json');
    if (!fs.existsSync(p)) return { ok: true, trajectory: null };
    return { ok: true, trajectory: JSON.parse(fs.readFileSync(p, 'utf8')) };
  });
  clipLabHandler('studio:clipLabExportCsv', async ({ ids }) => {
    const cfg = clipLab.config();
    const stamp = new Date().toISOString().slice(0, 10);
    const r = await dialog.showSaveDialog(mainWin, {
      title: 'Export Clip Lab CSV',
      defaultPath: path.join(cfg.lastExportDir || app.getPath('documents'), `clip_lab_${stamp}.csv`),
      filters: [{ name: 'CSV', extensions: ['csv'] }],
    });
    if (r.canceled || !r.filePath) return { ok: false, canceled: true };
    const buf = clipLab.exportCsv(ids || null);
    fs.writeFileSync(r.filePath, buf);
    clipLab.setConfig({ lastExportDir: path.dirname(r.filePath) });
    return { ok: true, path: r.filePath, bytes: buf.length };
  });
  clipLabHandler('studio:clipLabImport', async () => {
    const r = await dialog.showOpenDialog(mainWin, {
      title: 'Import Clip Lab export',
      properties: ['openFile'],
      filters: [{ name: 'Zip', extensions: ['zip'] }],
    });
    if (r.canceled || !r.filePaths.length) return { ok: false, canceled: true };
    return clipLab.importZip(fs.readFileSync(r.filePaths[0]));
  });
  ipcMain.handle('studio:listRuns', () => {
    const rows = store.listRows().map((r) => ({
      ...r,
      artifacts: store.hasArtifacts(r.label),
    }));
    return { rows };
  });

  ipcMain.handle('studio:updateRun', (_, rawOpts) => {
    const { label, patch } = (rawOpts && typeof rawOpts === 'object') ? rawOpts : {};
    if (!LABEL_RE.test(String(label || ''))) return { ok: false, error: 'Invalid run label.' };
    const srcPatch = (patch && typeof patch === 'object') ? patch : {};
    // Allowlist strictly user-editable fields (never allow IPC to overwrite run_folder)
    const cleanPatch = {};
    if (srcPatch.verdict !== undefined) cleanPatch.verdict = srcPatch.verdict;
    if (srcPatch.mask_present !== undefined) cleanPatch.mask_present = srcPatch.mask_present;
    if (srcPatch.notes !== undefined) cleanPatch.notes = srcPatch.notes;
    if (srcPatch.ineligible_reason !== undefined) {
      const norm = studyMod.normalizeIneligibleReason(srcPatch.ineligible_reason);
      cleanPatch.ineligible_reason = norm;
      cleanPatch.doc_expired_only = norm === 'document_expired' ? 'yes' : 'no';
    }
    const updated = store.updateRow(label, cleanPatch);
    if (!updated) return { ok: false, error: 'Run not found.' };
    if (cleanPatch.ineligible_reason !== undefined) {
      const paths = store.getRunFilePaths(label);
      const targetJsonPath = paths.oraclePath || paths.jsonPath;
      if (targetJsonPath && fs.existsSync(targetJsonPath)) {
        try {
          const doc = JSON.parse(fs.readFileSync(targetJsonPath, 'utf8'));
          doc.ineligible_reason = cleanPatch.ineligible_reason;
          doc.ineligible_override = true;
          const tmpP = `${targetJsonPath}.tmp_${process.pid}_${crypto.randomBytes(4).toString('hex')}`;
          fs.writeFileSync(tmpP, JSON.stringify(doc, null, 2), 'utf8');
          fs.renameSync(tmpP, targetJsonPath);
        } catch (err) {
          console.warn('updateRun oracle sync failed:', err.message);
        }
      }
      const cfg = loadSettings();
      if (cfg.exportDir && updated.run_folder) store.mirrorToExportDir(cfg.exportDir, updated.run_folder);
    }
    return { ok: true, row: updated };
  });

  ipcMain.handle('studio:deleteRun', (_, label) => {
    if (!LABEL_RE.test(String(label || ''))) return { ok: false, error: 'Invalid run label.' };
    return store.deleteRow(label);
  });

  ipcMain.handle('studio:saveRun', async (_, payload) => {
    const label = String(payload.label || '').trim();
    if (!LABEL_RE.test(label)) {
      return { ok: false, error: 'Run label must use 1–64 letters, digits, dot, underscore, or dash.' };
    }
    return saveRunInternal(payload);
  });

  async function loadRunAnalysis(label) {
    const baseline = store.getBaseline();
    const manifest = store.findRow(label);
    const paths = store.getRunFilePaths(label);

    let benchData = null;
    let pdfData = null;
    let deliveredVideo = null;
    let deviceInfo = null;
    if (paths.jsonPath && fs.existsSync(paths.jsonPath)) {
      const parsed = JSON.parse(fs.readFileSync(paths.jsonPath, 'utf8'));
      if (parsed && parsed.schema_version && ('bench' in parsed || 'vendor_pdf' in parsed || 'delivered_video' in parsed)) {
        benchData = parsed.bench || null;
        pdfData = parsed.vendor_pdf || null;
        deliveredVideo = parsed.delivered_video || null;
        deviceInfo = parsed.device || null;
      } else if (parsed && parsed.bench1) {
        benchData = parsed;
      }
    }
    const cfg = loadSettings();
    const activeCal = calStore ? calStore.load() : calMod.DEFAULT_BENCH_CAL;
    const fixtureRefs = fixtureMgr ? await fixtureMgr.getReferences(cfg).catch(() => null) : null;
    if (!benchData && paths.binPath && fs.existsSync(paths.binPath)) {
      benchData = await bench.benchDumpFileAsync(paths.binPath, {
        baseline,
        profile: (manifest && manifest.vp8_profile) || cfg.vp8Profile || 'ingest',
      });
    }
    if (!deliveredVideo && paths.livenessVideoPath && fs.existsSync(paths.livenessVideoPath)) {
      try {
        deliveredVideo = await bench.analyzeDeliveredVideoAsync(paths.livenessVideoPath, { fixtureRefs, calibration: activeCal });
      } catch (_) {}
    } else if (!deliveredVideo && benchData) {
      deliveredVideo = bench.summarizeDumpAsDelivered(benchData, { label: 'dump.bin', fixtureRefs, calibration: activeCal });
    } else if (deliveredVideo && typeof deliveredVideo.luma_std === 'number') {
      // Refresh recommendation using the currently active calibration curve
      deliveredVideo = { ...deliveredVideo, recommendation: bench.recommendPhysicsLevels(deliveredVideo, activeCal) };
    }
    const harData = paths.harPath && fs.existsSync(paths.harPath) ? har.analyzeHarFile(paths.harPath) : null;
    if (!pdfData && paths.pdfPath && fs.existsSync(paths.pdfPath)) {
      try { pdfData = pdfParser.parseVendorPdf(paths.pdfPath, { harData }); } catch (_) {}
    } else if (pdfData && harData && !Array.isArray(pdfData.attempts) && paths.pdfPath && fs.existsSync(paths.pdfPath)) {
      try { pdfData = pdfParser.parseVendorPdf(paths.pdfPath, { harData }); } catch (_) {}
    } else if (pdfData && harData && Array.isArray(pdfData.attempts)) {
      pdfParser.linkAttemptsToHar(pdfData, harData);
    }
    return {
      label,
      runDir: paths.runDir,
      runFolder: paths.runDir ? path.basename(paths.runDir) : '',
      manifest,
      device: deviceInfo,
      bench: benchData,
      comparison: buildComparison(benchData, baseline),
      oracle: bench.evaluateOracleVerdict(benchData, baseline),
      delivered_video: deliveredVideo,
      fixture_refs: fixtureRefs,
      bundle: readBundleInfo(paths),
      har: harData,
      pdf: pdfData,
    };
  }

  ipcMain.handle('studio:analyzeRun', async (_, label) => {
    if (!LABEL_RE.test(String(label || ''))) return { error: 'Invalid label' };
    return loadRunAnalysis(label);
  });

  async function attachFilesToRun(label, inputPaths) {
    if (!LABEL_RE.test(String(label || ''))) return { ok: false, error: 'Invalid run label.' };
    const manifest = store.findRow(label);
    if (!manifest) return { ok: false, error: `Run "${label}" not found.` };
    const classified = classifyBundleFiles(inputPaths);
    if (!classified.livenessVideo && !classified.portrait && !classified.selfiePhoto && !classified.pdf) {
      return { ok: false, error: 'No supported bundle files found (LivenessVideo, Portrait, SelfiePhoto, or Vendor PDF).' };
    }

    const { folderName, folderPath } = store.ensureRunDir(label);
    const baseline = store.getBaseline();
    const cfg = loadSettings();
    const fixtureRefs = fixtureMgr ? await fixtureMgr.getReferences(cfg).catch(() => null) : null;
    const existingPaths = store.getRunFilePaths(label);
    const harData = existingPaths.harPath && fs.existsSync(existingPaths.harPath)
      ? har.analyzeHarFile(existingPaths.harPath)
      : null;

    const oraclePath = path.join(folderPath, 'oracle.json');
    let bundle = null;
    if (fs.existsSync(oraclePath)) {
      try { bundle = JSON.parse(fs.readFileSync(oraclePath, 'utf8')); } catch (_) {}
    }

    const attachedNames = [];
    let pdfData = bundle ? bundle.vendor_pdf : null;
    let deliveredVideo = bundle ? bundle.delivered_video : null;

    const stageReplace = (srcPath, destPath, stem, extSet, keepExt) => {
      if (path.resolve(srcPath) !== path.resolve(destPath)) {
        const tmpPath = `${destPath}.tmp_${Date.now()}`;
        try {
          fs.copyFileSync(srcPath, tmpPath);
          fs.renameSync(tmpPath, destPath);
        } catch (err) {
          try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch (_) {}
          throw err;
        }
      }
      if (extSet) {
        for (const oldExt of extSet) {
          if (oldExt === keepExt) continue;
          const oldP = path.join(folderPath, `${stem}${oldExt}`);
          if (fs.existsSync(oldP)) { try { fs.unlinkSync(oldP); } catch (_) {} }
        }
      }
    };

    if (classified.pdf) {
      const destPdf = path.join(folderPath, 'vendor_report.pdf');
      const parsedPdf = pdfParser.parseVendorPdf(classified.pdf, { harData });
      stageReplace(classified.pdf, destPdf, null, null, null);
      pdfData = { ...parsedPdf, file: 'vendor_report.pdf' };
      attachedNames.push('vendor_report.pdf');
    }
    if (classified.livenessVideo) {
      const ext = path.extname(classified.livenessVideo).toLowerCase() || '.webm';
      const destVid = path.join(folderPath, `liveness_video${ext}`);
      const activeCal = calStore ? calStore.load() : calMod.DEFAULT_BENCH_CAL;
      const analyzed = await bench.analyzeDeliveredVideoAsync(classified.livenessVideo, { fixtureRefs, calibration: activeCal });
      stageReplace(classified.livenessVideo, destVid, 'liveness_video', VIDEO_EXTS, ext);
      deliveredVideo = { ...analyzed, file: path.basename(destVid) };
      attachedNames.push(path.basename(destVid));
    }
    if (classified.portrait) {
      const ext = path.extname(classified.portrait).toLowerCase() || '.jpg';
      const destP = path.join(folderPath, `portrait${ext}`);
      stageReplace(classified.portrait, destP, 'portrait', IMAGE_EXTS, ext);
      attachedNames.push(path.basename(destP));
    }
    if (classified.selfiePhoto) {
      const ext = path.extname(classified.selfiePhoto).toLowerCase() || '.jpg';
      const destS = path.join(folderPath, `selfie_photo${ext}`);
      stageReplace(classified.selfiePhoto, destS, 'selfie_photo', IMAGE_EXTS, ext);
      attachedNames.push(path.basename(destS));
    }

    const updatedPaths = store.getRunFilePaths(label);
    const bundleFiles = {
      liveness_video: updatedPaths.livenessVideoPath ? path.basename(updatedPaths.livenessVideoPath) : null,
      portrait: updatedPaths.portraitPath ? path.basename(updatedPaths.portraitPath) : null,
      selfie_photo: updatedPaths.selfiePhotoPath ? path.basename(updatedPaths.selfiePhotoPath) : null,
      vendor_pdf: updatedPaths.pdfPath ? path.basename(updatedPaths.pdfPath) : null,
    };

    if (!bundle || !bundle.schema_version) {
      const existing = await loadRunAnalysis(label);
      const existingStudy = (manifest && (manifest.study_id || manifest.study_arm || manifest.clip_at_rest_luma_std)) ? {
        study_id: manifest.study_id || null,
        study_arm: manifest.study_arm || null,
        clip_at_rest_luma_std: manifest.clip_at_rest_luma_std ? Number(manifest.clip_at_rest_luma_std) : null,
        projected_luma_std: manifest.projected_luma_std ? Number(manifest.projected_luma_std) : null,
      } : null;
      const existingIneligible = studyMod.normalizeIneligibleReason(manifest && manifest.ineligible_reason);
      bundle = buildOracleBundle({
        label,
        runFolder: folderName,
        vp8Profile: manifest.vp8_profile || 'ingest',
        deviceInfo: existing.device || null,
        metrics: existing.bench,
        baseline,
        harData,
        pdfData,
        deliveredVideo,
        bundleFiles,
        fixtureRefs,
        studyMeta: existingStudy,
        ineligibleReason: existingIneligible,
      });
    } else {
      bundle.schema_version = '1.6.0';
      if (pdfData) bundle.vendor_pdf = pdfData;
      if (deliveredVideo) bundle.delivered_video = deliveredVideo;
      if (fixtureRefs) bundle.fixture_refs = buildFixtureRefsBlock(fixtureRefs);
      bundle.bundle_files = bundleFiles;
    }

    const patch = { run_folder: folderName };
    if (pdfData) {
      patch.liveness_status = pdfData.liveness.status;
      patch.pdf_checks = pdfData.summary.score_text;
      patch.doc_expired_only = pdfData.is_document_expired ? 'yes' : 'no';
      const hasRealLiveness = pdfData.liveness && (pdfData.liveness.status === 'PASS' || pdfData.liveness.status === 'FAIL');
      if (pdfData.is_document_expired) {
        patch.ineligible_reason = 'document_expired';
        bundle.ineligible_reason = 'document_expired';
        bundle.ineligible_override = false;
      } else if (hasRealLiveness && !bundle.ineligible_override) {
        // A real vendor verification verdict supersedes an earlier auto-flagged exclusion
        patch.ineligible_reason = '';
        bundle.ineligible_reason = '';
      }
    }
    const tmpOracle = `${oraclePath}.tmp_${process.pid}_${crypto.randomBytes(4).toString('hex')}`;
    fs.writeFileSync(tmpOracle, JSON.stringify(bundle, null, 2), 'utf8');
    fs.renameSync(tmpOracle, oraclePath);
    if (deliveredVideo) {
      patch.vid_luma_std = deliveredVideo.luma_std.toFixed(3);
      patch.vid_frame_diff = deliveredVideo.frame_diff_mean.toFixed(3);
      patch.vid_near_dup_pct = `${deliveredVideo.near_dup_pct.toFixed(2)}%`;
      patch.vid_near_dup_text = deliveredVideo.near_dup_text;
      patch.vid_frames = String(deliveredVideo.frame_count);
    }
    const updatedRow = store.updateRow(label, patch);

    if (cfg.exportDir) store.mirrorToExportDir(cfg.exportDir, folderName);

    const analysis = await loadRunAnalysis(label);
    return { ok: true, attached: attachedNames, pdf: pdfData, delivered_video: deliveredVideo, row: updatedRow, runDir: folderPath, analysis };
  }

  ipcMain.handle('studio:attachVendorPdf', async (_, { label, pdfPath } = {}) => {
    try {
      return await attachFilesToRun(label, [pdfPath]);
    } catch (e) {
      return { ok: false, error: e.message || 'Could not parse Vendor PDF.' };
    }
  });

  ipcMain.handle('studio:attachBundle', async (_, { label, filePaths } = {}) => {
    try {
      return await attachFilesToRun(label, Array.isArray(filePaths) ? filePaths : [filePaths]);
    } catch (e) {
      return { ok: false, error: e.message || 'Could not attach backend bundle.' };
    }
  });

  function collectRunItems() {
    const rows = store.listRows();
    const runItems = [];
    const seenPdfTx = new Set();
    const pdfAttemptRows = [];

    for (const r of rows) {
      if (r.verdict === 'control' || r.label === 'sensor_arm0') continue;
      const paths = store.getRunFilePaths(r.label);
      let oracleDoc = null;
      if (paths.jsonPath && fs.existsSync(paths.jsonPath)) {
        try { oracleDoc = JSON.parse(fs.readFileSync(paths.jsonPath, 'utf8')); } catch (_) {}
      }
      const dv = oracleDoc && oracleDoc.delivered_video ? oracleDoc.delivered_video : null;
      const b2 = oracleDoc && oracleDoc.bench
        ? ((oracleDoc.bench.post_vp8 && oracleDoc.bench.post_vp8.metrics && oracleDoc.bench.post_vp8.metrics.bench2) || oracleDoc.bench.bench2)
        : null;
      const pdf = oracleDoc && oracleDoc.vendor_pdf ? oracleDoc.vendor_pdf : null;
      const studyMeta = oracleDoc && oracleDoc.study ? oracleDoc.study : null;

      const numOrNull = (v) => {
        if (typeof v === 'number' && Number.isFinite(v)) return v;
        if (typeof v === 'string' && v && v !== '-') {
          const n = Number(v.replace(/%$/, ''));
          return Number.isFinite(n) ? n : null;
        }
        return null;
      };

      const lumaStd = numOrNull(dv && dv.luma_std) ?? numOrNull(b2 && b2.luma_std) ?? numOrNull(r.vid_luma_std);
      const frameDiff = numOrNull(dv && dv.frame_diff_mean) ?? numOrNull(b2 && b2.frame_diff_mean) ?? numOrNull(r.vid_frame_diff);
      const nearDupPct = numOrNull(dv && dv.near_dup_pct) ?? numOrNull(b2 && b2.near_dup_pct) ?? numOrNull(r.vid_near_dup_pct);
      const nearDupText = (dv && dv.near_dup_text) || (b2 && b2.near_dup_text) || r.vid_near_dup_text || '-';
      const frames = numOrNull(dv && dv.frame_count) ?? numOrNull(r.vid_frames) ?? numOrNull(oracleDoc && oracleDoc.bench && oracleDoc.bench.bench1 && oracleDoc.bench.bench1.frames);

      const hasExplicitOverride = Boolean(oracleDoc && oracleDoc.ineligible_override);
      const explicitReason = studyMod.normalizeIneligibleReason(
        r.ineligible_reason || (oracleDoc && oracleDoc.ineligible_reason) || ''
      );
      const fallbackExpired = !hasExplicitOverride && r.doc_expired_only !== 'no' && Boolean(r.doc_expired_only === 'yes' || (pdf && pdf.is_document_expired));
      const normReason = explicitReason || (fallbackExpired ? 'document_expired' : '');
      const isDocExpired = normReason === 'document_expired';
      const isCallbackDenied = normReason === 'callback_access_denied';
      const isIneligible = Boolean(normReason);
      const livenessStatus = (pdf && pdf.liveness && pdf.liveness.status !== 'UNKNOWN')
        ? pdf.liveness.status
        : (r.liveness_status && r.liveness_status !== '-' ? r.liveness_status : (r.verdict === 'PASS' ? 'PASS' : (r.verdict === 'FAIL' ? 'FAIL' : 'UNKNOWN')));

      const isControl = r.verdict === 'control';
      const outcome = isDocExpired
        ? 'DOC_EXPIRED'
        : (isCallbackDenied
          ? 'CALLBACK_DENIED'
          : (isControl
            ? 'CONTROL'
            : (livenessStatus === 'PASS'
              ? 'PASS'
              : (livenessStatus === 'FAIL'
                ? 'FAIL'
                : (r.verdict === 'PASS' ? 'PASS' : (r.verdict === 'FAIL' ? 'FAIL' : 'OTHER'))))));

      runItems.push({
        label: r.label,
        timestamp: r.timestamp,
        build_ver: r.build_ver,
        verdict: r.verdict,
        outcome,
        liveness_status: livenessStatus,
        pdf_checks: (pdf && pdf.summary && pdf.summary.score_text) || r.pdf_checks || '-',
        checks: (pdf && Array.isArray(pdf.checks)) ? pdf.checks : null,
        ineligible_reason: normReason,
        is_document_expired: isDocExpired,
        is_callback_denied: isCallbackDenied,
        excluded_from_capture_stats: isIneligible || isControl,
        metric_source: dv ? 'delivered_video' : (b2 && typeof b2.luma_std === 'number' ? 'nv12_dump' : 'none'),
        luma_std: lumaStd,
        frame_diff_mean: frameDiff,
        near_dup_pct: nearDupPct,
        near_dup_text: nearDupText,
        frames,
        source_mode: r.source_mode || (oracleDoc && oracleDoc.device && oracleDoc.device.source_mode) || '-',
        source_path: r.source_path || (oracleDoc && oracleDoc.device && oracleDoc.device.source_path) || r.clip_name || '-',
        source_sha1: r.source_sha1 || (oracleDoc && oracleDoc.device && oracleDoc.device.source_sha1) || r.clip_sha8 || '-',
        physics: `${r.phys_flicker || '-'}/${r.phys_aeawb || '-'}/${r.phys_vignette || '-'}/${r.phys_focus || '-'}/${r.phys_shutter || '-'}`,
        grain: r.grain || '-',
        study_id: r.study_id || (studyMeta && studyMeta.study_id) || '',
        study_arm: r.study_arm || (studyMeta && studyMeta.study_arm) || '',
        clip_at_rest_luma_std: numOrNull(r.clip_at_rest_luma_std) ?? numOrNull(studyMeta && studyMeta.clip_at_rest_luma_std),
        projected_luma_std: numOrNull(r.projected_luma_std) ?? numOrNull(studyMeta && studyMeta.projected_luma_std),
        notes: r.notes || '',
        has_pdf: Boolean(pdf),
        has_video: Boolean(dv),
      });

      if (pdf && Array.isArray(pdf.attempts)) {
        const matchedIdx = typeof pdf.matched_attempt_index === 'number' ? pdf.matched_attempt_index : 0;
        for (const att of pdf.attempts) {
          const dedupKey = att.transaction_id ? `tx:${att.transaction_id.toLowerCase()}` : `${r.label}:${att.attempt_index}:${att.timestamp || ''}`;
          if (seenPdfTx.has(dedupKey)) continue;
          seenPdfTx.add(dedupKey);
          pdfAttemptRows.push({
            run_label: r.label,
            attempt_index: att.attempt_index,
            is_current: att.is_current,
            is_run_primary: att.attempt_index === matchedIdx,
            matches_session: att.matches_session,
            match_reason: att.match_reason,
            timestamp: att.timestamp || r.timestamp,
            transaction_id: att.transaction_id || '-',
            liveness_status: att.liveness ? att.liveness.status : 'UNKNOWN',
            liveness_raw: att.liveness ? att.liveness.raw_status : '—',
            score_text: att.summary ? att.summary.score_text : '-',
            overall_verdict: att.overall_verdict,
            is_document_expired: Boolean(att.is_document_expired),
            is_callback_denied: Boolean(isCallbackDenied),
            excluded_from_capture_stats: Boolean(att.excluded_from_capture_stats || isIneligible),
            checks: att.checks || [],
          });
        }
      }
    }
    return { runItems, pdfAttemptRows };
  }

  ipcMain.handle('studio:getPassFailSummary', async () => {
    const cfg = loadSettings();
    const fixtureRefs = fixtureMgr ? await fixtureMgr.getReferences(cfg).catch(() => null) : null;
    const { runItems, pdfAttemptRows } = collectRunItems();

    const eligibleRuns = runItems.filter((x) => !x.excluded_from_capture_stats && (x.outcome === 'PASS' || x.outcome === 'FAIL'));
    const passRuns = eligibleRuns.filter((x) => x.outcome === 'PASS');
    const failRuns = eligibleRuns.filter((x) => x.outcome === 'FAIL');
    const excludedRuns = runItems.filter((x) => x.is_document_expired);
    const excludedCallbackRuns = runItems.filter((x) => x.is_callback_denied);

    const avgOf = (arr, fn) => {
      const vals = arr.map(fn).filter((v) => typeof v === 'number' && Number.isFinite(v));
      if (!vals.length) return null;
      return Number((vals.reduce((a, b) => a + b, 0) / vals.length).toFixed(3));
    };

    // Aggregate 11-check pass/fail rates across eligible runs (and eligible multi-attempt PDF rows)
    const checkSources = eligibleRuns.filter((x) => Array.isArray(x.checks)).length > 0
      ? eligibleRuns.filter((x) => Array.isArray(x.checks))
      : pdfAttemptRows.filter((a) => !a.excluded_from_capture_stats && Array.isArray(a.checks));

    const elevenChecks = pdfParser.CANONICAL_CHECKS.map((spec, idx) => {
      let passN = 0, failN = 0, warnN = 0, knownN = 0;
      for (const src of checkSources) {
        const hit = src.checks.find((c) => c.id === spec.id);
        if (!hit || hit.status === 'UNKNOWN' || hit.status === 'NA') continue;
        knownN++;
        if (hit.status === 'PASS') passN++;
        else if (hit.status === 'FAIL') failN++;
        else if (hit.status === 'WARN') warnN++;
      }
      return {
        index: idx + 1,
        id: spec.id,
        canonical_name: spec.canonical_name,
        is_primary: spec.is_primary,
        pass_count: passN,
        fail_count: failN,
        warn_count: warnN,
        known_count: knownN,
        pass_rate: knownN > 0 ? Number((passN / knownN).toFixed(3)) : null,
      };
    });

    // Count historical "Other attempts" excluded for Document Expired without double-counting the run's own primary attempt
    const excludedRunLabels = new Set(excludedRuns.map((x) => x.label));
    const excludedOtherAttempts = pdfAttemptRows.filter(
      (a) => a.excluded_from_capture_stats && !(a.is_run_primary && excludedRunLabels.has(a.run_label))
    ).length;
    const eligibleAttempts = pdfAttemptRows.filter((a) => !a.excluded_from_capture_stats);

    return {
      anchors: {
        definition: (fixtureRefs && fixtureRefs.definition) || bench.DELIVERED_METRIC_DEF,
        accepted: fixtureRefs ? fixtureRefs.accepted : null,
        flagged: fixtureRefs ? fixtureRefs.flagged : null,
        errors: fixtureRefs ? fixtureRefs.errors : null,
      },
      stats: {
        eligible_runs: eligibleRuns.length,
        pass_runs: passRuns.length,
        fail_runs: failRuns.length,
        excluded_doc_expired_runs: excludedRuns.length,
        excluded_callback_denied_runs: excludedCallbackRuns.length,
        excluded_doc_expired_attempts: excludedOtherAttempts,
        eligible_pdf_attempts: eligibleAttempts.length,
        pass_rate: eligibleRuns.length > 0 ? Number((passRuns.length / eligibleRuns.length).toFixed(4)) : null,
      },
      aggregates: {
        pass: {
          luma_std: avgOf(passRuns, (x) => x.luma_std),
          frame_diff_mean: avgOf(passRuns, (x) => x.frame_diff_mean),
          near_dup_pct: avgOf(passRuns, (x) => x.near_dup_pct),
          count: passRuns.filter((x) => x.luma_std !== null).length,
        },
        fail: {
          luma_std: avgOf(failRuns, (x) => x.luma_std),
          frame_diff_mean: avgOf(failRuns, (x) => x.frame_diff_mean),
          near_dup_pct: avgOf(failRuns, (x) => x.near_dup_pct),
          count: failRuns.filter((x) => x.luma_std !== null).length,
        },
      },
      eleven_checks: elevenChecks,
      runs: runItems,
      pdf_attempts: pdfAttemptRows,
    };
  });

  // Studies & Delivered-Stream Calibration IPC
  ipcMain.handle('studio:listStudies', () => {
    try { return studyStore.listStudies(); } catch (e) { return { active_study_id: null, studies: [], error: e.message }; }
  });

  ipcMain.handle('studio:getStudySummary', (_, rawOpts) => {
    try {
      const { studyId } = (rawOpts && typeof rawOpts === 'object') ? rawOpts : {};
      const study = studyStore.getStudy(studyId);
      if (!study) return { ok: false, error: 'Study not found.' };
      const { runItems } = collectRunItems();
      const calibration = calStore.load();
      return {
        ok: true,
        list: studyStore.listStudies(),
        summary: studyMod.summarizeStudy(study, runItems, calibration),
        calibration,
      };
    } catch (e) {
      return { ok: false, error: e.message || 'Could not load study summary.' };
    }
  });

  ipcMain.handle('studio:setActiveStudy', (_, rawOpts) => {
    try {
      const { studyId } = (rawOpts && typeof rawOpts === 'object') ? rawOpts : {};
      const hit = studyStore.setActiveStudy(studyId);
      if (!hit) return { ok: false, error: 'Study not found.' };
      const { runItems } = collectRunItems();
      const calibration = calStore.load();
      return {
        ok: true,
        list: studyStore.listStudies(),
        summary: studyMod.summarizeStudy(hit, runItems, calibration),
        calibration,
      };
    } catch (e) {
      return { ok: false, error: e.message || 'Could not switch study.' };
    }
  });

  ipcMain.handle('studio:createStudy', (_, rawSpec) => {
    try {
      const spec = (rawSpec && typeof rawSpec === 'object') ? rawSpec : {};
      const created = studyStore.createStudy(spec);
      const { runItems } = collectRunItems();
      const calibration = calStore.load();
      return {
        ok: true,
        study: created,
        list: studyStore.listStudies(),
        summary: studyMod.summarizeStudy(created, runItems, calibration),
        calibration,
      };
    } catch (e) {
      return { ok: false, error: e.message || 'Could not create study.' };
    }
  });

  ipcMain.handle('studio:updateStudyArm', (_, rawOpts) => {
    try {
      const { studyId, armId, patch } = (rawOpts && typeof rawOpts === 'object') ? rawOpts : {};
      const arm = studyStore.updateArm(studyId, armId, patch || {});
      if (!arm) return { ok: false, error: 'Study arm not found.' };
      const study = studyStore.getStudy(studyId);
      const { runItems } = collectRunItems();
      const calibration = calStore.load();
      return { ok: true, arm, summary: studyMod.summarizeStudy(study, runItems, calibration) };
    } catch (e) {
      return { ok: false, error: e.message || 'Could not update study arm.' };
    }
  });

  ipcMain.handle('studio:addStudyArm', (_, rawOpts) => {
    try {
      const { studyId, arm } = (rawOpts && typeof rawOpts === 'object') ? rawOpts : {};
      const added = studyStore.addArm(studyId, arm || {});
      if (!added) return { ok: false, error: 'Study not found.' };
      const study = studyStore.getStudy(studyId);
      const { runItems } = collectRunItems();
      const calibration = calStore.load();
      return { ok: true, arm: added, summary: studyMod.summarizeStudy(study, runItems, calibration) };
    } catch (e) {
      return { ok: false, error: e.message || 'Could not add study arm.' };
    }
  });

  ipcMain.handle('studio:removeStudyArm', (_, rawOpts) => {
    try {
      const { studyId, armId } = (rawOpts && typeof rawOpts === 'object') ? rawOpts : {};
      const res = studyStore.removeArm(studyId, armId);
      if (!res.ok) return res;
      const { runItems } = collectRunItems();
      const calibration = calStore.load();
      return { ok: true, summary: studyMod.summarizeStudy(res.study, runItems, calibration) };
    } catch (e) {
      return { ok: false, error: e.message || 'Could not remove study arm.' };
    }
  });

  ipcMain.handle('studio:exportStudy', (_, rawOpts) => {
    try {
      const { studyId } = (rawOpts && typeof rawOpts === 'object') ? rawOpts : {};
      const study = studyStore.getStudy(studyId);
      if (!study) return { ok: false, error: 'Study not found.' };
      const { runItems } = collectRunItems();
      const calibration = calStore.load();
      const summary = studyMod.summarizeStudy(study, runItems, calibration);
      const cfg = loadSettings();
      const out = studyMod.exportStudySummary(summary, store.runsDir, cfg.exportDir || null);
      return { ok: true, ...out };
    } catch (e) {
      return { ok: false, error: e.message || 'Could not export study summary.' };
    }
  });

  ipcMain.handle('studio:openStudyExports', () => {
    const studiesDir = path.join(store.runsDir, 'studies');
    try { fs.mkdirSync(studiesDir, { recursive: true }); } catch (_) {}
    return shell.openPath(studiesDir);
  });

  ipcMain.handle('studio:assignRunToArm', (_, rawOpts) => {
    try {
      const { label, studyId, armId, clipAtRestLumaStd } = (rawOpts && typeof rawOpts === 'object') ? rawOpts : {};
      if (!LABEL_RE.test(String(label || ''))) return { ok: false, error: 'Invalid run label.' };
      const study = studyStore.getStudy(studyId);
      if (!study) return { ok: false, error: 'Study not found.' };
      const targetArm = armId ? study.arms.find((a) => a.id === armId) : null;
      if (armId && !targetArm) {
        return { ok: false, error: 'Target arm not found in study.' };
      }
      const existingRow = store.findRow(label);
      if (!existingRow) return { ok: false, error: `Run "${label}" not found.` };

      const patch = {
        study_id: armId ? study.id : '',
        study_arm: armId || '',
      };
      const atRestNum = Number(clipAtRestLumaStd);
      const hasAtRestInput = clipAtRestLumaStd !== undefined && clipAtRestLumaStd !== null && clipAtRestLumaStd !== '' && Number.isFinite(atRestNum) && atRestNum >= 0;
      if (hasAtRestInput) {
        patch.clip_at_rest_luma_std = atRestNum.toFixed(3);
      }
      const effectiveAtRest = hasAtRestInput
        ? atRestNum
        : (existingRow.clip_at_rest_luma_std ? Number(existingRow.clip_at_rest_luma_std) : null);
      if (Number.isFinite(effectiveAtRest) && effectiveAtRest >= 0) {
        const activeCal = calStore.load();
        const physLv = {
          phys_aeawb: existingRow.phys_aeawb && existingRow.phys_aeawb !== '-' && existingRow.phys_aeawb !== 'def'
            ? Number(existingRow.phys_aeawb) || 0
            : (targetArm ? targetArm.physics_levels.phys_aeawb : 0),
          phys_flicker: existingRow.phys_flicker && existingRow.phys_flicker !== '-' && existingRow.phys_flicker !== 'def'
            ? Number(existingRow.phys_flicker) || 0
            : (targetArm ? targetArm.physics_levels.phys_flicker : 0),
        };
        patch.projected_luma_std = calMod.projectDeliveredLumaStd(effectiveAtRest, physLv, activeCal).toFixed(3);
      }

      const updated = store.updateRow(label, patch);
      if (!updated) return { ok: false, error: `Run "${label}" not found.` };

      const paths = store.getRunFilePaths(label);
      const targetJsonPath = paths.oraclePath || paths.jsonPath;
      if (targetJsonPath && fs.existsSync(targetJsonPath)) {
        try {
          const doc = JSON.parse(fs.readFileSync(targetJsonPath, 'utf8'));
          const prevStudy = doc.study && typeof doc.study === 'object' ? doc.study : {};
          doc.study = {
            ...prevStudy,
            study_id: armId ? study.id : null,
            study_arm: armId || null,
            ...(hasAtRestInput ? { clip_at_rest_luma_std: Number(atRestNum.toFixed(3)) } : {}),
            ...(patch.projected_luma_std ? { projected_luma_std: Number(patch.projected_luma_std) } : {}),
          };
          const tmpP = `${targetJsonPath}.tmp_${process.pid}_${crypto.randomBytes(4).toString('hex')}`;
          fs.writeFileSync(tmpP, JSON.stringify(doc, null, 2), 'utf8');
          fs.renameSync(tmpP, targetJsonPath);
        } catch (_) {}
      }
      const cfg = loadSettings();
      if (cfg.exportDir && updated.run_folder) store.mirrorToExportDir(cfg.exportDir, updated.run_folder);

      const { runItems } = collectRunItems();
      const calibration = calStore.load();
      return { ok: true, row: updated, summary: studyMod.summarizeStudy(study, runItems, calibration) };
    } catch (e) {
      return { ok: false, error: e.message || 'Could not assign run to arm.' };
    }
  });

  ipcMain.handle('studio:getCalibration', () => {
    try {
      return {
        ok: true,
        calibration: calStore.load(),
        benchPrior: calMod.DEFAULT_BENCH_CAL,
      };
    } catch (e) {
      return { ok: false, error: e.message || 'Could not load calibration.' };
    }
  });

  ipcMain.handle('studio:recommendPhysics', (_, rawMetrics) => {
    try {
      const m = (rawMetrics && typeof rawMetrics === 'object') ? rawMetrics : {};
      const cal = calStore.load();
      return { ok: true, recommendation: bench.recommendPhysicsLevels(m, cal), calibration: cal };
    } catch (e) {
      return { ok: false, error: e.message || 'Could not compute recommendation.' };
    }
  });

  ipcMain.handle('studio:refitCalibration', (_, rawOpts) => {
    try {
      const { studyId } = (rawOpts && typeof rawOpts === 'object') ? rawOpts : {};
      const study = studyStore.getStudy(studyId);
      if (!study) return { ok: false, error: 'Study not found.' };
      const { runItems } = collectRunItems();
      const curCal = calStore.load();
      const preSum = studyMod.summarizeStudy(study, runItems, curCal);
      const samples = (preSum && preSum.calibration && Array.isArray(preSum.calibration.samples))
        ? preSum.calibration.samples
        : [];
      const fit = calMod.refitCalibrationFromSamples(samples, curCal);
      if (!fit.ok) return fit;
      const saved = calStore.save(fit.calibration);
      return {
        ok: true,
        fit: { ...fit, calibration: saved },
        calibration: saved,
        summary: studyMod.summarizeStudy(study, runItems, saved),
      };
    } catch (e) {
      return { ok: false, error: e.message || 'Could not refit calibration.' };
    }
  });

  ipcMain.handle('studio:resetCalibration', (_, rawOpts) => {
    try {
      const { studyId } = (rawOpts && typeof rawOpts === 'object') ? rawOpts : {};
      const resetCal = calStore.reset();
      const study = studyStore.getStudy(studyId);
      const { runItems } = collectRunItems();
      return {
        ok: true,
        calibration: resetCal,
        summary: study ? studyMod.summarizeStudy(study, runItems, resetCal) : null,
      };
    } catch (e) {
      return { ok: false, error: e.message || 'Could not reset calibration.' };
    }
  });

  ipcMain.handle('studio:reanalyzeProfile', async (_, { label, profile } = {}) => {
    if (!LABEL_RE.test(String(label || ''))) return { ok: false, error: 'Invalid run label.' };
    const profId = profile === 'legacy' ? 'legacy' : 'ingest';
    const paths = store.getRunFilePaths(label);
    if (!paths.binPath || !fs.existsSync(paths.binPath)) {
      return { ok: false, error: 'No NV12 dump (.bin) is stored for this run.' };
    }
    try {
      const baseline = store.getBaseline();
      const metrics = await bench.benchDumpFileAsync(paths.binPath, {
        baseline,
        profile: profId,
        runVp8: true,
      });
      const { folderName, folderPath } = store.ensureRunDir(label);
      const oraclePath = path.join(folderPath, 'oracle.json');
      let existingBundle = null;
      if (fs.existsSync(oraclePath)) {
        try { existingBundle = JSON.parse(fs.readFileSync(oraclePath, 'utf8')); } catch (_) {}
      }
      const cfg = loadSettings();
      const fixtureRefs = fixtureMgr ? await fixtureMgr.getReferences(cfg).catch(() => null) : null;
      const harData = paths.harPath && fs.existsSync(paths.harPath) ? har.analyzeHarFile(paths.harPath) : null;
      const pdfData = existingBundle && existingBundle.vendor_pdf
        ? existingBundle.vendor_pdf
        : (paths.pdfPath && fs.existsSync(paths.pdfPath) ? pdfParser.parseVendorPdf(paths.pdfPath, { harData }) : null);
      const existingDv = existingBundle ? existingBundle.delivered_video : null;
      const activeCal = calStore ? calStore.load() : calMod.DEFAULT_BENCH_CAL;
      const nextDv = (existingDv && (!existingDv.source_kind || existingDv.source_kind === 'delivered_video'))
        ? existingDv
        : (bench.summarizeDumpAsDelivered(metrics, { label: 'dump.bin', fixtureRefs, calibration: activeCal }) || existingDv);

      const bundle = buildOracleBundle({
        label,
        runFolder: folderName,
        vp8Profile: profId,
        deviceInfo: existingBundle ? existingBundle.device : null,
        metrics,
        baseline,
        harData,
        pdfData,
        deliveredVideo: nextDv,
        bundleFiles: existingBundle ? existingBundle.bundle_files : null,
        fixtureRefs,
        studyMeta: existingBundle ? existingBundle.study : null,
        ineligibleReason: existingBundle ? (existingBundle.ineligible_reason || '') : '',
      });
      fs.writeFileSync(oraclePath, JSON.stringify(bundle, null, 2), 'utf8');

      const basePostB3 = baseline && baseline.post_vp8 && baseline.post_vp8.metrics && baseline.post_vp8.metrics.bench3
        ? baseline.post_vp8.metrics.bench3.b_intercept
        : null;
      const pm = metrics.post_vp8 && metrics.post_vp8.metrics;
      const patch = {
        vp8_profile: profId,
        pre_b3_int: metrics.bench3.b_intercept.toFixed(3),
        cadence_6hz_db: metrics.bench2 && typeof metrics.bench2.mad_6hz_db === 'number'
          ? `${metrics.bench2.mad_6hz_db >= 0 ? '+' : ''}${metrics.bench2.mad_6hz_db.toFixed(1)}dB` : '-',
        mod5_ratio: metrics.bench2 && typeof metrics.bench2.mod5_min_ratio === 'number'
          ? `${metrics.bench2.mod5_min_ratio.toFixed(2)}x` : '-',
      };
      if (pm) {
        patch.post_b3_int = pm.bench3.b_intercept.toFixed(3);
        if (basePostB3 && basePostB3 > 0) patch.post_b3_ratio = (pm.bench3.b_intercept / basePostB3).toFixed(2) + 'x';
        patch.post_lag1 = (pm.bench4.lag1_corr_mean >= 0 ? '+' : '') + pm.bench4.lag1_corr_mean.toFixed(4);
        patch.post_8x8_db = (pm.bench5.fft_8x8_peak_db >= 0 ? '+' : '') + pm.bench5.fft_8x8_peak_db.toFixed(2) + 'dB';
      }
      store.updateRow(label, patch);
      if (cfg.exportDir) store.mirrorToExportDir(cfg.exportDir, folderName);

      const analysis = await loadRunAnalysis(label);
      return { ok: true, analysis };
    } catch (e) {
      return { ok: false, error: e.message || 'Could not re-analyze with selected VP8 profile.' };
    }
  });

  ipcMain.handle('studio:loadBaseline', () => {
    const baseline = store.getBaseline();
    if (!baseline) return { ok: false, error: 'Bundled baseline not found.' };
    return {
      ok: true,
      kind: 'baseline',
      label: 'sensor_arm0 (iPhone 11 Real Camera)',
      runDir: store.runsDir,
      manifest: store.findRow('sensor_arm0'),
      bench: baseline,
      comparison: buildComparison(baseline, baseline),
      oracle: bench.evaluateOracleVerdict(baseline, baseline),
      har: null,
      pdf: null,
    };
  });

  ipcMain.handle('studio:importQuickAnalyze', async (_, { filePath }) => {
    if (!filePath || !fs.existsSync(filePath)) return { ok: false, error: 'File not found.' };
    const ext = path.extname(filePath).toLowerCase();
    const baseline = store.getBaseline();
    try {
      if (ext === '.har') {
        return {
          ok: true,
          kind: 'har',
          har: har.analyzeHarFile(filePath),
          label: path.basename(filePath),
        };
      }
      if (ext === '.pdf') {
        return {
          ok: true,
          kind: 'pdf',
          pdf: pdfParser.parseVendorPdf(filePath),
          label: path.basename(filePath),
        };
      }
      if (VIDEO_EXTS.has(ext)) {
        const cfg = loadSettings();
        const fixtureRefs = fixtureMgr ? await fixtureMgr.getReferences(cfg).catch(() => null) : null;
        const activeCal = calStore ? calStore.load() : calMod.DEFAULT_BENCH_CAL;
        const dv = await bench.analyzeDeliveredVideoAsync(filePath, { fixtureRefs, calibration: activeCal });
        return {
          ok: true,
          kind: 'video',
          delivered_video: dv,
          fixture_refs: fixtureRefs,
          label: path.basename(filePath),
        };
      }
      if (ext === '.bin') {
        const cfg = loadSettings();
        const b = await bench.benchDumpFileAsync(filePath, {
          baseline,
          profile: cfg.vp8Profile || 'ingest',
        });
        return {
          ok: true,
          kind: 'bin',
          bench: b,
          comparison: buildComparison(b, baseline),
          oracle: bench.evaluateOracleVerdict(b, baseline),
          label: path.basename(filePath),
        };
      }
      if (ext === '.json') {
        const rawObj = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        const b = rawObj && rawObj.schema_version && rawObj.bench ? rawObj.bench : rawObj;
        const pdf = rawObj && rawObj.schema_version && rawObj.vendor_pdf ? rawObj.vendor_pdf : null;
        const dv = rawObj && rawObj.schema_version && rawObj.delivered_video ? rawObj.delivered_video : null;
        return {
          ok: true,
          kind: 'json',
          bench: b && b.bench1 ? b : null,
          comparison: b && b.bench1 ? buildComparison(b, baseline) : null,
          oracle: b && b.bench1 ? bench.evaluateOracleVerdict(b, baseline) : null,
          delivered_video: dv,
          pdf,
          label: (rawObj && rawObj.label) || path.basename(filePath),
        };
      }
    } catch (e) {
      return { ok: false, error: e.message || 'Could not parse file.' };
    }
    return { ok: false, error: 'Unsupported file type. Drop a .bin, .har, .pdf, .webm/.mp4/.mov/.mkv, or .json file.' };
  });

  // Auto-updater IPC
  ipcMain.handle('studio:checkUpdate', runCheckUpdate);

  ipcMain.handle('studio:downloadUpdate', async () => {
    if (!updateInfo) return { ok: false, error: 'Check for updates first.' };
    if (!app.isPackaged || updateInfo.manualOnly) {
      shell.openExternal(updateInfo.releaseUrl || updater.RELEASES_URL);
      return { ok: true, openedBrowser: true };
    }
    sendUpdateState({ state: 'downloading', version: updateInfo.version, percent: 0, transferred: 0, total: 0 });
    const res = await updater.downloadUpdate(updateInfo, {
      isPackaged: app.isPackaged,
      onProgress: (p) => {
        sendUpdateState({
          state: 'downloading',
          version: updateInfo.version,
          percent: p.percent,
          transferred: p.transferred,
          total: p.total,
        });
      },
    });
    if (res.error) {
      sendUpdateState({ state: 'error', version: updateInfo.version, message: res.error });
      return { ok: false, error: res.error };
    }
    stagedUpdate = res.staged;
    sendUpdateState({ state: 'ready', version: updateInfo.version });
    return { ok: true, version: updateInfo.version };
  });

  ipcMain.handle('studio:installUpdate', async () => {
    if (!stagedUpdate) return { ok: false, error: 'No downloaded update is ready yet.' };
    const res = await updater.installDownloaded(stagedUpdate, () => app.quit());
    if (res.error) {
      sendUpdateState({ state: 'error', message: res.error });
      return { ok: false, error: res.error };
    }
    return { ok: true };
  });

  ipcMain.handle('studio:openReleases', () => {
    shell.openExternal((updateInfo && updateInfo.releaseUrl) || updater.RELEASES_URL);
    return true;
  });

  // macOS 27 manual window drag (same proven fix as VNCManager)
  let dragging = null;
  const stopDrag = () => {
    if (!dragging) return;
    clearInterval(dragging.timer);
    const w = dragging.w;
    dragging = null;
    if (w && !w.isDestroyed()) {
      w.off('blur', stopDrag);
      w.off('closed', stopDrag);
    }
  };
  ipcMain.handle('studio:dragWindow', (_, on) => {
    stopDrag();
    const w = mainWin;
    if (!on || !w || w.isDestroyed() || w.isFullScreen()) return;
    const c0 = screen.getCursorScreenPoint();
    const [x0, y0] = w.getPosition();
    const timer = setInterval(() => {
      if (w.isDestroyed() || w !== mainWin) { stopDrag(); return; }
      const c = screen.getCursorScreenPoint();
      w.setPosition(x0 + c.x - c0.x, y0 + c.y - c0.y);
    }, 8);
    dragging = { timer, w };
    w.on('blur', stopDrag);
    w.on('closed', stopDrag);
  });
  ipcMain.handle('studio:toggleZoom', () => {
    if (!mainWin || mainWin.isDestroyed()) return;
    const act = (systemPreferences.getUserDefault('AppleActionOnDoubleClick', 'string') || 'Maximize').toLowerCase();
    if (act === 'minimize') mainWin.minimize();
    else if (act !== 'none') {
      if (mainWin.isMaximized()) mainWin.unmaximize();
      else mainWin.maximize();
    }
  });

  createWindow();
  if (SHOT_DIR) {
    runShotSuite().catch((e) => { console.error('shot failed:', e); app.exit(1); });
  } else {
    scheduleUpdateChecks();
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('before-quit', () => {
  if (proxy && proxy.running) proxy.stop().catch(() => {});
  if (tester && tester.running) tester.stop().catch(() => {});
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin' || SHOT_DIR) app.quit();
});
