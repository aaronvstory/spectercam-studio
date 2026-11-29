'use strict';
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
let settingsPath = null;
let caDir = null;
let proxy = null;
let tester = null;
let updateInfo = null;
let stagedUpdate = null;
let updateStatus = { state: 'idle' };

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

function buildOracleBundle({ label, runFolder, vp8Profile, deviceInfo, metrics, baseline, harData, pdfData }) {
  const comparison = buildComparison(metrics, baseline);
  const oracle = bench.evaluateOracleVerdict(metrics, baseline);
  return {
    schema_version: '1.2.0',
    label,
    run_folder: runFolder || '',
    created_at: new Date().toISOString(),
    vp8_profile: (metrics && metrics.vp8_profile) || vp8Profile || 'ingest',
    device: deviceInfo || null,
    bench: metrics || null,
    comparison,
    ratios: comparison ? comparison.ratios : [],
    oracle,
    har_summary: harData ? {
      file: harData.file,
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

async function saveRunInternal(payload) {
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

  const runFolderObj = payload.runFolder || store.createRunFolder(label);
  const { folderName, folderPath } = runFolderObj;

  let info = {
    build_ver: 'offline', engine_text_sha8: 'offline', engine_mode: 'offline',
    poolguard: '-', coltag: '-', lowlat: '-', grain: '-', mirror: '-',
    clip_name: '-', clip_sha8: '-', has_dumper: false,
  };
  if (ip) {
    const probed = await device.probeDeviceAsync(ip, sshKey);
    if (probed.online) info = probed;
  }

  let dumpLocal = null;
  if (payload.binPath && fs.existsSync(payload.binPath)) {
    dumpLocal = path.join(folderPath, 'dump.bin');
    if (path.resolve(payload.binPath) !== path.resolve(dumpLocal)) {
      fs.copyFileSync(payload.binPath, dumpLocal);
    }
  } else if (payload.pullDevDump && info.has_dumper) {
    const dest = path.join(folderPath, 'dump.bin');
    const pulled = await device.scpPullAsync(ip, sshKey, '/var/jb/tmp/spcam_s1_dump.bin', dest);
    if (pulled.rc === 0 && fs.existsSync(dest) && fs.statSync(dest).size > 1024) {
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

  let pdfLocal = null;
  let pdfData = null;
  if (payload.pdfPath && fs.existsSync(payload.pdfPath)) {
    pdfLocal = path.join(folderPath, 'vendor_report.pdf');
    if (path.resolve(payload.pdfPath) !== path.resolve(pdfLocal)) {
      fs.copyFileSync(payload.pdfPath, pdfLocal);
    }
    try {
      pdfData = pdfParser.parseVendorPdf(pdfLocal);
    } catch (_) {
      pdfData = null;
    }
  }

  const baseline = store.getBaseline();
  let metrics = null;
  if (dumpLocal) {
    metrics = await bench.benchDumpFileAsync(dumpLocal, {
      baseline,
      profile: vp8Profile,
      targetSize,
      bitrate,
      runVp8: true,
    });
  }

  const harData = harLocal ? har.analyzeHarFile(harLocal) : null;
  const detectObserved = harData && harData.detect_summary && harData.detect_summary.total_frames > 0
    ? 'yes'
    : String(payload.mask || 'no').slice(0, 16);

  const oracleBundle = buildOracleBundle({
    label,
    runFolder: folderName,
    vp8Profile,
    deviceInfo: info,
    metrics,
    baseline,
    harData,
    pdfData,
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
    analysis: {
      label,
      runDir: folderPath,
      runFolder: folderName,
      manifest: row,
      bench: metrics,
      comparison: oracleBundle.comparison,
      oracle: oracleBundle.oracle,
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

  proxy = new CaptureProxy();
  proxy.on('stats', (st) => sendToRenderer('studio:proxy-stats', st));
  await ensureProxyListening().catch((e) => console.warn('proxy start:', e.message));

  tester = new CameraTesterServer();
  tester.on('state', (st) => sendToRenderer('studio:tester-state', st));
  await tester.start({ httpsPort: 8443, httpPort: 8444, caDir }).catch((e) => console.warn('tester start:', e.message));

  ipcMain.handle('studio:meta', () => ({
    version: app.getVersion(),
    platform: process.platform,
    isPackaged: app.isPackaged,
    runsDir: store.runsDir,
    ffmpegPath: bench.getFfmpegPath(),
    vp8Profiles: bench.VP8_PROFILES,
    settings: loadSettings(),
    proxy: proxy.getStatus(),
    tester: tester.getStatus(),
    updateStatus,
    releasesUrl: updater.RELEASES_URL,
  }));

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
    return merged;
  });

  ipcMain.handle('studio:probeDevice', async (_, { ip, sshKey } = {}) => {
    const cfg = loadSettings();
    return device.probeDeviceAsync(ip !== undefined ? ip : cfg.ip, sshKey !== undefined ? sshKey : cfg.sshKey);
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
  ipcMain.handle('studio:proxyStartCapture', async (_, { armDevDump = false, vp8Profile } = {}) => {
    try {
      await ensureProxyListening();
      const status = proxy.beginRecording();
      const cfg = loadSettings();
      const prof = bench.VP8_PROFILES[vp8Profile || cfg.vp8Profile] || bench.VP8_PROFILES.ingest;
      let deviceInfo = null;
      let armResult = null;
      if (cfg.ip) {
        deviceInfo = await device.probeDeviceAsync(cfg.ip, cfg.sshKey);
        if (armDevDump && deviceInfo.online && deviceInfo.has_dumper) {
          armResult = await device.armDumpAsync(cfg.ip, cfg.sshKey, prof.frames || 155);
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
    const saved = await saveRunInternal({
      ...payload,
      label,
      runFolder,
      harPath: fs.existsSync(harDest) ? harDest : payload.harPath,
    });
    return { ...saved, captureStats: cap.stats, proxyStatus: proxy.getStatus() };
  });

  ipcMain.handle('studio:pickFile', async (_, { title, filters } = {}) => {
    const r = await dialog.showOpenDialog(mainWin, {
      title: title || 'Select file',
      properties: ['openFile'],
      filters: filters || [{ name: 'All Files', extensions: ['*'] }],
    });
    if (r.canceled || !r.filePaths.length) return null;
    const fp = r.filePaths[0];
    return { path: fp, name: path.basename(fp), size: fs.statSync(fp).size };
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

  ipcMain.handle('studio:listRuns', () => {
    const rows = store.listRows().map((r) => ({
      ...r,
      artifacts: store.hasArtifacts(r.label),
    }));
    return { rows };
  });

  ipcMain.handle('studio:updateRun', (_, { label, patch } = {}) => {
    if (!LABEL_RE.test(String(label || ''))) return { ok: false, error: 'Invalid run label.' };
    const updated = store.updateRow(label, patch || {});
    if (!updated) return { ok: false, error: 'Run not found.' };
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
    if (paths.jsonPath && fs.existsSync(paths.jsonPath)) {
      const parsed = JSON.parse(fs.readFileSync(paths.jsonPath, 'utf8'));
      if (parsed && parsed.schema_version && ('bench' in parsed || 'vendor_pdf' in parsed)) {
        benchData = parsed.bench || null;
        pdfData = parsed.vendor_pdf || null;
      } else if (parsed && parsed.bench1) {
        benchData = parsed;
      }
    }
    if (!benchData && paths.binPath && fs.existsSync(paths.binPath)) {
      const cfg = loadSettings();
      benchData = await bench.benchDumpFileAsync(paths.binPath, {
        baseline,
        profile: (manifest && manifest.vp8_profile) || cfg.vp8Profile || 'ingest',
      });
    }
    if (!pdfData && paths.pdfPath && fs.existsSync(paths.pdfPath)) {
      try { pdfData = pdfParser.parseVendorPdf(paths.pdfPath); } catch (_) {}
    }
    const harData = paths.harPath && fs.existsSync(paths.harPath) ? har.analyzeHarFile(paths.harPath) : null;
    return {
      label,
      runDir: paths.runDir,
      runFolder: paths.runDir ? path.basename(paths.runDir) : '',
      manifest,
      bench: benchData,
      comparison: buildComparison(benchData, baseline),
      oracle: bench.evaluateOracleVerdict(benchData, baseline),
      har: harData,
      pdf: pdfData,
    };
  }

  ipcMain.handle('studio:analyzeRun', async (_, label) => {
    if (!LABEL_RE.test(String(label || ''))) return { error: 'Invalid label' };
    return loadRunAnalysis(label);
  });

  ipcMain.handle('studio:attachVendorPdf', async (_, { label, pdfPath } = {}) => {
    if (!LABEL_RE.test(String(label || ''))) return { ok: false, error: 'Invalid run label.' };
    if (!pdfPath || !fs.existsSync(pdfPath)) return { ok: false, error: 'PDF file not found.' };
    const manifest = store.findRow(label);
    if (!manifest) return { ok: false, error: `Run "${label}" not found.` };
    try {
      const { folderName, folderPath } = store.ensureRunDir(label);
      const destPdf = path.join(folderPath, 'vendor_report.pdf');
      if (path.resolve(pdfPath) !== path.resolve(destPdf)) {
        fs.copyFileSync(pdfPath, destPdf);
      }
      const parsed = pdfParser.parseVendorPdf(destPdf);

      // Update oracle.json inside run folder
      const oraclePath = path.join(folderPath, 'oracle.json');
      let bundle = null;
      if (fs.existsSync(oraclePath)) {
        try { bundle = JSON.parse(fs.readFileSync(oraclePath, 'utf8')); } catch (_) {}
      }
      if (!bundle || !bundle.schema_version) {
        const baseline = store.getBaseline();
        const existing = await loadRunAnalysis(label);
        bundle = buildOracleBundle({
          label,
          runFolder: folderName,
          vp8Profile: manifest.vp8_profile || 'ingest',
          deviceInfo: null,
          metrics: existing.bench,
          baseline,
          harData: existing.har,
          pdfData: parsed,
        });
      } else {
        bundle.vendor_pdf = parsed;
      }
      fs.writeFileSync(oraclePath, JSON.stringify(bundle, null, 2), 'utf8');

      // Update manifest row with liveness verdict + 11-check pass count
      const updatedRow = store.updateRow(label, {
        liveness_status: parsed.liveness.status,
        pdf_checks: parsed.summary.score_text,
        run_folder: folderName,
      });

      const cfg = loadSettings();
      if (cfg.exportDir) store.mirrorToExportDir(cfg.exportDir, folderName);

      const analysis = await loadRunAnalysis(label);
      return { ok: true, pdf: parsed, row: updatedRow, runDir: folderPath, analysis };
    } catch (e) {
      return { ok: false, error: e.message || 'Could not parse Vendor PDF.' };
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
      const harData = paths.harPath && fs.existsSync(paths.harPath) ? har.analyzeHarFile(paths.harPath) : null;
      const pdfData = existingBundle && existingBundle.vendor_pdf
        ? existingBundle.vendor_pdf
        : (paths.pdfPath && fs.existsSync(paths.pdfPath) ? pdfParser.parseVendorPdf(paths.pdfPath) : null);

      const bundle = buildOracleBundle({
        label,
        runFolder: folderName,
        vp8Profile: profId,
        deviceInfo: existingBundle ? existingBundle.device : null,
        metrics,
        baseline,
        harData,
        pdfData,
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
      const cfg = loadSettings();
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
        return {
          ok: true,
          kind: 'json',
          bench: b && b.bench1 ? b : null,
          comparison: b && b.bench1 ? buildComparison(b, baseline) : null,
          oracle: b && b.bench1 ? bench.evaluateOracleVerdict(b, baseline) : null,
          pdf,
          label: (rawObj && rawObj.label) || path.basename(filePath),
        };
      }
    } catch (e) {
      return { ok: false, error: e.message || 'Could not parse file.' };
    }
    return { ok: false, error: 'Unsupported file type. Drop a .bin, .har, .pdf, or .json file.' };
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
