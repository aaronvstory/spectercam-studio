'use strict';
const fs = require('fs');
const path = require('path');
const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');

const bench = require('./bench');
const har = require('./har');
const device = require('./device');
const { RunStore } = require('./store');

const LABEL_RE = /^[A-Za-z0-9._-]{1,64}$/;
let mainWin = null;
let store = null;
let settingsPath = null;

function defaultSettings() {
  return {
    ip: '',
    sshKey: '~/.ssh/id_ed25519',
    vp8Bitrate: '1000k',
    size: '640x480',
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

function buildComparison(benchData, baseline) {
  if (!benchData) return null;
  const basePost = baseline && baseline.post_vp8 && baseline.post_vp8.metrics;
  const oursPost = benchData.post_vp8 && benchData.post_vp8.metrics;
  const bpInt = basePost && basePost.bench3 ? basePost.bench3.b_intercept : null;
  const opInt = oursPost && oursPost.bench3 ? oursPost.bench3.b_intercept : null;
  return {
    sensor_pre_b3: baseline && baseline.bench3 ? baseline.bench3.b_intercept : null,
    sensor_post_b3: bpInt,
    ours_pre_b3: benchData.bench3 ? benchData.bench3.b_intercept : null,
    ours_post_b3: opInt,
    post_b3_ratio: (bpInt && opInt !== null && bpInt > 0) ? Number((opInt / bpInt).toFixed(3)) : null,
    sensor_post_lag1: basePost && basePost.bench4 ? basePost.bench4.lag1_corr_mean : null,
    ours_post_lag1: oursPost && oursPost.bench4 ? oursPost.bench4.lag1_corr_mean : null,
    sensor_post_8x8: basePost && basePost.bench5 ? basePost.bench5.fft_8x8_peak_db : null,
    ours_post_8x8: oursPost && oursPost.bench5 ? oursPost.bench5.fft_8x8_peak_db : null,
    sensor_pre_hf_lap: baseline && baseline.bench5 ? baseline.bench5.hf_lap_var : null,
    ours_pre_hf_lap: benchData.bench5 ? benchData.bench5.hf_lap_var : null,
    sensor_pre_hf_hp: baseline && baseline.bench5 ? baseline.bench5.hf_hp_energy : null,
    ours_pre_hf_hp: benchData.bench5 ? benchData.bench5.hf_hp_energy : null,
  };
}

function createWindow() {
  const isMac = process.platform === 'darwin';
  mainWin = new BrowserWindow({
    width: 1240,
    height: 820,
    minWidth: 940,
    minHeight: 640,
    backgroundColor: '#0b0c10',
    autoHideMenuBar: !isMac,
    icon: !isMac ? path.join(__dirname, '..', 'assets', 'icon.png') : undefined,
    titleBarStyle: isMac ? 'hiddenInset' : 'default',
    trafficLightPosition: isMac ? { x: 14, y: 14 } : undefined,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  mainWin.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}

const gotLock = app.requestSingleInstanceLock();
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

app.whenReady().then(() => {
  if (!gotLock) return;
  const userData = app.getPath('userData');
  settingsPath = path.join(userData, 'settings.json');
  const runsDir = path.join(userData, 'runs');
  const bundledBase = path.join(__dirname, '..', 'assets', 'sensor_arm0.json');
  store = new RunStore(runsDir, bundledBase);

  ipcMain.handle('studio:meta', () => ({
    version: app.getVersion(),
    platform: process.platform,
    runsDir: store.runsDir,
    ffmpegPath: bench.getFfmpegPath(),
    settings: loadSettings(),
  }));

  ipcMain.handle('studio:saveSettings', (_, next) => saveSettings(next || {}));

  ipcMain.handle('studio:probeDevice', (_, { ip, sshKey } = {}) => {
    const cfg = loadSettings();
    return device.probeDevice(ip || cfg.ip, sshKey || cfg.sshKey);
  });

  ipcMain.handle('studio:armDump', (_, { ip, sshKey, frames } = {}) => {
    const cfg = loadSettings();
    return device.armDump(ip || cfg.ip, sshKey || cfg.sshKey, frames || 60);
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

  ipcMain.handle('studio:openRunsDir', () => shell.openPath(store.runsDir));

  ipcMain.handle('studio:exportFile', async (_, kind) => {
    const src = kind === 'md' ? store.mdPath : store.csvPath;
    if (!fs.existsSync(src)) return { ok: false, error: 'Nothing to export yet' };
    const r = await dialog.showSaveDialog(mainWin, {
      defaultPath: kind === 'md' ? 'spectercam-manifest.md' : 'spectercam-manifest.csv',
    });
    if (r.canceled || !r.filePath) return { ok: false, canceled: true };
    fs.copyFileSync(src, r.filePath);
    return { ok: true, path: r.filePath };
  });

  ipcMain.handle('studio:listRuns', () => ({ rows: store.listRows() }));

  ipcMain.handle('studio:saveRun', (_, payload) => {
    const label = String(payload.label || '').trim();
    if (!LABEL_RE.test(label)) {
      return { ok: false, error: 'Label must use 1-64 letters, digits, dot, underscore, or dash.' };
    }
    const cfg = loadSettings();
    const ip = payload.ip || cfg.ip;
    const sshKey = payload.sshKey || cfg.sshKey;
    const bitrate = payload.vp8Bitrate || cfg.vp8Bitrate || '1000k';
    const targetSize = parseSize(payload.size || cfg.size);

    let info = {
      build_ver: 'offline', engine_text_sha8: 'offline', engine_mode: 'offline',
      poolguard: '-', coltag: '-', lowlat: '-', grain: '-', mirror: '-',
      clip_name: '-', clip_sha8: '-', has_dumper: false,
    };
    if (ip) {
      const probed = device.probeDevice(ip, sshKey);
      if (probed.online) info = probed;
    }

    let dumpLocal = null;
    if (payload.binPath && fs.existsSync(payload.binPath)) {
      dumpLocal = path.join(store.runsDir, `${label}.bin`);
      if (path.resolve(payload.binPath) !== path.resolve(dumpLocal)) {
        fs.copyFileSync(payload.binPath, dumpLocal);
      }
    } else if (payload.pullDevDump && info.has_dumper) {
      const dest = path.join(store.runsDir, `${label}.bin`);
      const pulled = device.scpPull(ip, sshKey, '/var/jb/tmp/spcam_s1_dump.bin', dest);
      if (pulled.rc === 0 && fs.existsSync(dest) && fs.statSync(dest).size > 1024) {
        dumpLocal = dest;
      }
    }

    if (payload.harPath && fs.existsSync(payload.harPath)) {
      const harDest = path.join(store.runsDir, `${label}.har`);
      if (path.resolve(payload.harPath) !== path.resolve(harDest)) {
        fs.copyFileSync(payload.harPath, harDest);
      }
    }

    const baseline = store.getBaseline();
    let metrics = null;
    if (dumpLocal) {
      metrics = bench.benchDumpFile(dumpLocal, { baseline, targetSize, bitrate, runVp8: true });
      fs.writeFileSync(path.join(store.runsDir, `${label}.json`), JSON.stringify(metrics, null, 2), 'utf8');
    }

    const basePostB3 = baseline && baseline.post_vp8 && baseline.post_vp8.metrics && baseline.post_vp8.metrics.bench3
      ? baseline.post_vp8.metrics.bench3.b_intercept
      : null;

    let preB3 = '-', postB3 = '-', postRatio = '-', postLag = '-', post8x8 = '-', preLap = '-', preHp = '-';
    if (metrics) {
      preB3 = metrics.bench3.b_intercept.toFixed(3);
      preLap = metrics.bench5.hf_lap_var.toFixed(1);
      preHp = metrics.bench5.hf_hp_energy.toFixed(2);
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
      verdict: String(payload.verdict || 'pending').slice(0, 32),
      mask_present: String(payload.mask || 'no').slice(0, 16),
      notes: String(payload.notes || '').slice(0, 300),
    };
    store.appendRow(row);
    return { ok: true, row };
  });

  ipcMain.handle('studio:analyzeRun', (_, label) => {
    if (!LABEL_RE.test(String(label || ''))) return { error: 'Invalid label' };
    const baseline = store.getBaseline();
    const manifest = store.findRow(label);
    const jsonPath = path.join(store.runsDir, `${label}.json`);
    const harPath = path.join(store.runsDir, `${label}.har`);
    const binPath = path.join(store.runsDir, `${label}.bin`);

    let benchData = null;
    if (fs.existsSync(jsonPath)) {
      benchData = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    } else if (fs.existsSync(binPath)) {
      benchData = bench.benchDumpFile(binPath, { baseline });
      fs.writeFileSync(jsonPath, JSON.stringify(benchData, null, 2), 'utf8');
    }
    const harData = fs.existsSync(harPath) ? har.analyzeHarFile(harPath) : null;
    return {
      label,
      manifest,
      bench: benchData,
      comparison: buildComparison(benchData, baseline),
      har: harData,
    };
  });

  ipcMain.handle('studio:importQuickAnalyze', (_, { filePath }) => {
    if (!filePath || !fs.existsSync(filePath)) return { ok: false, error: 'File not found' };
    const ext = path.extname(filePath).toLowerCase();
    const baseline = store.getBaseline();
    if (ext === '.har') {
      return { ok: true, kind: 'har', har: har.analyzeHarFile(filePath), label: path.basename(filePath) };
    }
    if (ext === '.bin') {
      const cfg = loadSettings();
      const b = bench.benchDumpFile(filePath, { baseline, targetSize: parseSize(cfg.size), bitrate: cfg.vp8Bitrate });
      return { ok: true, kind: 'bin', bench: b, comparison: buildComparison(b, baseline), label: path.basename(filePath) };
    }
    if (ext === '.json') {
      const b = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      return { ok: true, kind: 'json', bench: b, comparison: buildComparison(b, baseline), label: path.basename(filePath) };
    }
    return { ok: false, error: 'Unsupported file type. Drop .bin, .har, or .json.' };
  });

  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
