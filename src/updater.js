'use strict';
// In-app self-update from GitHub Releases (aaronvstory/spectercam-studio).
// Modeled after VNCManager's staged-swap updater so ad-hoc signed macOS builds
// and Windows NSIS/portable installs both update cleanly without Squirrel signature errors.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const childProcess = require('node:child_process');

const REPO = 'aaronvstory/spectercam-studio';
const API = `https://api.github.com/repos/${REPO}/releases/latest`;
const DL_PREFIX = `https://github.com/${REPO}/releases/download/`;
const ASSET_API_PREFIX = `https://api.github.com/repos/${REPO}/releases/assets/`;
const RELEASES_URL = `https://github.com/${REPO}/releases`;
const EXE = 'SpecterCam Studio.exe';
const UNINSTALLER = 'Uninstall SpecterCam Studio.exe';

const trusted = (url) =>
  typeof url === 'string' && (url.startsWith(DL_PREFIX) || url.startsWith(ASSET_API_PREFIX));

function cmpVer(a, b) {
  const x = String(a || '').replace(/^v/i, '').split('.');
  const y = String(b || '').replace(/^v/i, '').split('.');
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (parseInt(x[i], 10) || 0) - (parseInt(y[i], 10) || 0);
    if (d) return d;
  }
  return 0;
}

const headers = (accept = 'application/vnd.github+json') => ({
  'User-Agent': 'SpecterCam-Studio',
  Accept: accept,
});

function pickAsset(assets, matcher) {
  const list = Array.isArray(assets) ? assets : [];
  const a = list.find((x) => x && typeof x.name === 'string' && matcher(x.name));
  if (!a) return null;
  const url = a.browser_download_url;
  return trusted(url) ? { name: a.name, url, size: a.size || 0 } : null;
}

function assetPatterns(version, platform, arch) {
  if (platform === 'win32') {
    return {
      installer: (n) =>
        n === `SpecterCam-Studio-${version}-win-${arch}-nsis.exe` ||
        n === `SpecterCam-Studio-${version}-win-${arch}.exe`,
      zip: (n) =>
        n === `SpecterCam-Studio-${version}-win-${arch}-zip.zip` ||
        n === `SpecterCam-Studio-${version}-win-${arch}.zip`,
    };
  }
  if (platform === 'darwin') {
    return {
      installer: () => false,
      zip: (n) => n === `SpecterCam-Studio-${version}-mac-${arch}.zip`,
    };
  }
  return { installer: () => false, zip: () => false };
}

// -> null (up to date) | { version, releaseUrl, notes, installer, zip } | { error }
async function checkLatest({
  current,
  platform = process.platform,
  arch = process.arch,
  fetch = globalThis.fetch,
} = {}) {
  let o;
  try {
    const res = await fetch(API, {
      headers: headers(),
      signal: AbortSignal.timeout(15000),
    });
    if (res.status === 404) return { error: 'No published release found yet.' };
    if (res.status === 403 || res.status === 429) {
      return { error: 'GitHub rate-limited update checks. Try again later.' };
    }
    if (!res.ok) return { error: `Update server returned HTTP ${res.status}.` };
    o = await res.json();
  } catch {
    return { error: 'Could not reach GitHub Releases. Check your internet connection.' };
  }
  const version = String((o && o.tag_name) || '').replace(/^v/i, '').trim();
  if (!version) return { error: 'Release tag is missing.' };
  if (cmpVer(version, current) <= 0) return null;

  const pat = assetPatterns(version, platform, arch);
  const installer = pickAsset(o.assets, pat.installer);
  const zip = pickAsset(o.assets, pat.zip);
  if (!installer && !zip) {
    return {
      version,
      releaseUrl: (o && o.html_url) || RELEASES_URL,
      notes: String((o && o.body) || '').slice(0, 600),
      installer: null,
      zip: null,
      manualOnly: true,
    };
  }
  return {
    version,
    releaseUrl: (o && o.html_url) || RELEASES_URL,
    notes: String((o && o.body) || '').slice(0, 600),
    installer,
    zip,
    manualOnly: false,
  };
}

function macAppRoot(execPath) {
  let p = execPath;
  for (let i = 0; i < 6 && p && p !== path.dirname(p); i++) {
    if (p.endsWith('.app')) return p;
    p = path.dirname(p);
  }
  return null;
}

function installKind({
  platform = process.platform,
  execPath = process.execPath,
  isPackaged = true,
  exists = fs.existsSync,
} = {}) {
  if (!isPackaged) return 'dev';
  if (platform === 'win32') {
    return exists(path.join(path.dirname(execPath), UNINSTALLER)) ? 'nsis' : 'portable';
  }
  if (platform === 'darwin') {
    return macAppRoot(execPath) ? 'mac' : null;
  }
  return null;
}

const canWrite = (dir) => {
  const p = path.join(dir, `.spcam-wtest-${process.pid}`);
  try {
    fs.writeFileSync(p, '');
    fs.unlinkSync(p);
    return true;
  } catch {
    return false;
  }
};

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    childProcess.execFile(cmd, args, { windowsHide: true }, (err, so) =>
      err ? reject(err) : resolve(String(so || ''))
    );
  });
}

function detach(spawn, cmd, args, extra = {}) {
  try {
    const c = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true, ...extra });
    if (c && c.on) c.on('error', () => {});
    if (c && c.unref) c.unref();
    return true;
  } catch {
    return false;
  }
}

function findRoot(dir, marker) {
  if (fs.existsSync(path.join(dir, marker))) return dir;
  for (const f of fs.readdirSync(dir)) {
    const p = path.join(dir, f);
    if (fs.statSync(p).isDirectory() && fs.existsSync(path.join(p, marker))) return p;
  }
  return null;
}

async function waitFor(check, ms, sleep) {
  for (let waited = 0; ; waited += 100) {
    if (check()) return true;
    if (waited >= ms) return false;
    await sleep(100);
  }
}

const bq = (x) => String(x).replace(/%/g, '%%');
const shq = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;

async function downloadFile(url, dest, { fetch = globalThis.fetch, onProgress } = {}) {
  if (!trusted(url)) throw new Error('Untrusted update download URL');
  const res = await fetch(url, {
    headers: headers('application/octet-stream'),
    redirect: 'follow',
    signal: AbortSignal.timeout(600000),
  });
  if (!res.ok || !res.body) throw new Error(`Download failed (HTTP ${res.status})`);
  const total = Number(res.headers.get('content-length')) || 0;
  let transferred = 0;
  let lastEmit = 0;
  const body = Readable.fromWeb(res.body);
  body.on('data', (chunk) => {
    transferred += chunk.length;
    const now = Date.now();
    if (onProgress && (now - lastEmit >= 120 || (total && transferred >= total))) {
      lastEmit = now;
      onProgress({
        transferred,
        total,
        percent: total > 0 ? Math.min(100, Math.round((transferred / total) * 100)) : 0,
      });
    }
  });
  await pipeline(body, fs.createWriteStream(dest));
  if (total && transferred !== total) {
    throw new Error(`Incomplete download (${transferred}/${total} bytes)`);
  }
  if (transferred < 1024) throw new Error('Downloaded update file is unexpectedly empty');
  if (onProgress) onProgress({ transferred, total: total || transferred, percent: 100 });
}

// Phase 1: Download & stage update so user can click "Restart & Update"
async function downloadUpdate(rel, deps = {}) {
  const platform = deps.platform || process.platform;
  const execPath = deps.execPath || process.execPath;
  const isPackaged = deps.isPackaged !== undefined ? deps.isPackaged : true;
  const kind = installKind({ platform, execPath, isPackaged, exists: deps.exists });
  if (kind === 'dev') {
    return { error: 'Auto-install is disabled in local development mode. Download releases from GitHub instead.' };
  }
  if (!kind) return { error: `Auto-update is not supported on ${platform}.` };

  const asset = kind === 'nsis' ? (rel && rel.installer) : (rel && rel.zip);
  if (!asset || !trusted(asset.url)) {
    return { error: 'No auto-installable package found for this platform. Open GitHub Releases to download.' };
  }

  let target = null;
  if (kind === 'portable') {
    target = path.dirname(execPath);
    if (!(deps.canWrite || canWrite)(path.dirname(target))) {
      return { error: 'SpecterCam Studio is in a read-only folder. Move it to a writable folder first.' };
    }
  } else if (kind === 'mac') {
    target = macAppRoot(execPath);
    if (!(deps.canWrite || canWrite)(path.dirname(target))) {
      return {
        error: target.startsWith('/Volumes/')
          ? 'SpecterCam Studio is running from the disk image. Drag it to Applications first.'
          : 'SpecterCam Studio is in a read-only folder. Move it to Applications first.',
      };
    }
  }

  const stage = fs.mkdtempSync(path.join(deps.tmpdir || os.tmpdir(), 'spcam-studio-upd-'));
  const cleanup = () => {
    try { fs.rmSync(stage, { recursive: true, force: true }); } catch (_) {}
  };
  try {
    const file = path.join(stage, path.basename(asset.name));
    await (deps.downloadFile || downloadFile)(asset.url, file, {
      fetch: deps.fetch,
      onProgress: deps.onProgress,
    });
    return {
      ok: true,
      staged: { version: rel.version, kind, stage, file, target },
    };
  } catch (e) {
    cleanup();
    return { error: `Download failed: ${e && e.message ? e.message : e}` };
  }
}

// Phase 2: Apply staged update and quit cleanly so the new version launches
async function installDownloaded(staged, quit, deps = {}) {
  if (!staged || !staged.file || !fs.existsSync(staged.file)) {
    return { error: 'No downloaded update ready to install.' };
  }
  const spawn = deps.spawn || childProcess.spawn;
  const runner = deps.run || run;
  const sleep = deps.sleep || ((t) => new Promise((r) => setTimeout(r, t)));
  const cleanup = () => {
    try { fs.rmSync(staged.stage, { recursive: true, force: true }); } catch (_) {}
  };

  try {
    if (staged.kind === 'nsis') {
      if (!detach(spawn, staged.file, ['/S', '--updated', '--force-run'])) {
        cleanup();
        return { error: 'Could not launch the Windows installer.' };
      }
      if (quit) quit();
      return { ok: true };
    }

    const unpacked = path.join(staged.stage, 'new');
    fs.mkdirSync(unpacked, { recursive: true });

    if (staged.kind === 'portable') {
      await runner('tar', ['-xf', staged.file, '-C', unpacked]);
      const root = findRoot(unpacked, EXE);
      if (!root) { cleanup(); return { error: 'Update archive does not contain SpecterCam Studio.' }; }
      const pid = deps.pid || process.pid;
      const token = path.basename(staged.stage);
      const T = bq(staged.target), N = bq(root), S = bq(staged.stage), OLD = bq(`${staged.target}.old-${token}`);
      const logF = bq(`${staged.target}.update.log`);
      const L = (m) => `echo %date% %time% ${m} >> "${logF}"`;
      const bat = [
        '@echo off', 'chcp 65001 >NUL',
        L(`update start ${token}`),
        'set /a n=0',
        ':wait',
        `tasklist /FI "PID eq ${pid}" 2>NUL | find "${pid}" >NUL`,
        'if errorlevel 1 goto swap',
        'set /a n+=1',
        'if %n% GEQ 120 goto fail',
        'ping -n 2 127.0.0.1 >NUL',
        'goto wait',
        ':swap',
        'set /a m=0',
        ':move',
        `move /Y "${T}" "${OLD}" >NUL 2>&1`,
        'if not errorlevel 1 goto place',
        'set /a m+=1',
        'if %m% GEQ 10 goto fail',
        'ping -n 3 127.0.0.1 >NUL',
        'goto move',
        ':place',
        `move /Y "${N}" "${T}" >NUL 2>&1`,
        'if errorlevel 1 goto restore',
        L('swapped'),
        `start "" "${T}\\${EXE}"`,
        `rd /s /q "${OLD}" >NUL 2>&1`,
        'goto cleanup',
        ':restore',
        `move /Y "${OLD}" "${T}" >NUL 2>&1`,
        ':fail',
        L('update failed - restarting previous version'),
        `start "" "${T}\\${EXE}"`,
        ':cleanup',
        `rd /s /q "${S}" >NUL 2>&1`,
        'exit',
      ].join('\r\n') + '\r\n';
      const batFile = path.join(staged.stage, 'apply.bat');
      fs.writeFileSync(batFile, bat, 'utf8');
      const vbs = path.join(staged.stage, 'apply.vbs');
      const vq = (x) => `"${String(x).replace(/"/g, '""')}"`;
      fs.writeFileSync(
        vbs,
        Buffer.concat([
          Buffer.from([0xff, 0xfe]),
          Buffer.from(`CreateObject("WScript.Shell").Run ${vq(`cmd.exe /c ""${batFile}""`)}, 0, False\r\n`, 'utf16le'),
        ])
      );
      const started = () =>
        waitFor(() => {
          try { return fs.readFileSync(`${staged.target}.update.log`, 'utf8').includes(token); } catch { return false; }
        }, deps.startTimeoutMs ?? 6000, sleep);
      detach(spawn, 'wscript.exe', ['//B', '//Nologo', vbs]);
      if (!(await started())) {
        detach(spawn, 'cmd.exe', [`/c ""${batFile}""`], { windowsVerbatimArguments: true });
        if (!(await started())) {
          cleanup();
          return { error: 'Could not start update helper. Download the new build from GitHub Releases.' };
        }
      }
      if (quit) quit();
      return { ok: true };
    }

    // macOS staged .app swap
    await runner('ditto', ['-x', '-k', staged.file, unpacked]);
    const appDir = fs.readdirSync(unpacked).find((f) => f.endsWith('.app'));
    if (!appDir) { cleanup(); return { error: 'Update archive does not contain an .app bundle.' }; }
    const pid = deps.pid || process.pid;
    const dir = path.dirname(staged.target);
    const NEW = path.join(unpacked, appDir);
    const BAK = path.join(dir, '.SpecterCamStudio.bak.app');
    const sh = path.join(staged.stage, 'apply.sh');
    fs.writeFileSync(
      sh,
      [
        '#!/bin/bash',
        'set -u',
        `exec >${shq(path.join(dir, '.SpecterCamStudio.update.log'))} 2>&1`,
        `n=0; while kill -0 ${pid} 2>/dev/null && [ $n -lt 120 ]; do sleep 0.5; n=$((n+1)); done`,
        `if [ -f ${shq(path.join(NEW, 'Contents', 'Info.plist'))} ]; then`,
        `  rm -rf ${shq(BAK)}`,
        `  if mv ${shq(staged.target)} ${shq(BAK)}; then`,
        `    if mv ${shq(NEW)} ${shq(staged.target)}; then rm -rf ${shq(BAK)}; else mv ${shq(BAK)} ${shq(staged.target)}; fi`,
        '  fi',
        'fi',
        `xattr -dr com.apple.quarantine ${shq(staged.target)} 2>/dev/null`,
        `rm -rf ${shq(staged.stage)}`,
        `open ${shq(staged.target)}`,
      ].join('\n') + '\n',
      'utf8'
    );
    fs.chmodSync(sh, 0o755);
    if (!detach(spawn, '/bin/bash', [sh])) {
      cleanup();
      return { error: 'Could not start the macOS update helper.' };
    }
    if (quit) quit();
    return { ok: true };
  } catch (e) {
    cleanup();
    return { error: `Update install failed: ${e && e.message ? e.message : e}` };
  }
}

module.exports = {
  REPO,
  API,
  DL_PREFIX,
  RELEASES_URL,
  trusted,
  cmpVer,
  pickAsset,
  installKind,
  macAppRoot,
  checkLatest,
  downloadFile,
  downloadUpdate,
  installDownloaded,
};
