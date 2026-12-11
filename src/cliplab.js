'use strict';
// Clip Lab: submission folders + the Oracle corpus analysis, inside SpecterCam Studio.
//
// A submission is a folder (docs/mini-app-brief.md shape):
//   <root>/submissions/<id>/manifest.json
//   <root>/submissions/<id>/source/     original generated files
//   <root>/submissions/<id>/delivered/  the stream that was scored
//   <root>/submissions/<id>/analysis/   features.json, gate.json
//
// The statistics are not reimplemented here: the Python tools in the Oracle
// workspace (tools/clip_features.py, tools/clip_compare.py) produce the same
// numbers as corpus/features.json. This module owns storage, hashing, probing
// and the export container.
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, spawn, spawnSync } = require('child_process');
const bench = require('./bench');
const { writeZip, readZip } = require('./zip');

const SCHEMA_VERSION = 1;
const ROLE_DIRS = { source: 'source', delivered: 'delivered' };
const FEATURE_VERSION = 'v1';
const MAX_INGEST_BYTES = 512 * 1024 * 1024;
const PYTHON_PROBE_TTL_MS = 60 * 1000;
const ANALYZER_SCRIPTS = {
  features: 'clip_features.py',
  compare: 'clip_compare.py',
  corpus: 'import_corpus.py',
};

function nowIso(d = new Date()) {
  return d.toISOString().replace(/\.\d+Z$/, 'Z');
}

function folderStamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}T${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function slugify(name, fallback = 'clip') {
  const s = String(name || '')
    .replace(/\.[^.]+$/, '')
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
  return s || fallback;
}

function sha256File(file) {
  const h = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(1 << 20);
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
  return h.digest('hex');
}

function copyFileAtomic(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.tmp_${process.pid}_${crypto.randomBytes(3).toString('hex')}`;
  fs.copyFileSync(src, tmp);
  fs.renameSync(tmp, dest);
}

function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp_${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

function csvEscape(v) {
  if (v === null || v === undefined) return '';
  const s = String(v);
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

class ClipLab {
  constructor(userDataDir, opts = {}) {
    this.root = path.join(userDataDir, 'clip_lab');
    this.subsDir = path.join(this.root, 'submissions');
    this.configPath = path.join(this.root, 'config.json');
    this.profilesPath = path.join(this.root, 'profiles.json');
    this.ffmpegPath = opts.ffmpegPath || bench.getFfmpegPath();
    this.resourcesPath = opts.resourcesPath || null;
    this._pythonCache = null;
    fs.mkdirSync(this.subsDir, { recursive: true });
  }

  config() {
    let cfg = {};
    try { cfg = JSON.parse(fs.readFileSync(this.configPath, 'utf8')) || {}; } catch (_) {}
    return {
      oracleDir: cfg.oracleDir || process.env.SPCAM_ORACLE_DIR || path.join(os.homedir(), 'code', 'Oracle'),
      pythonPath: cfg.pythonPath || (process.platform === 'win32' ? 'python' : 'python3'),
      lastExportDir: cfg.lastExportDir || '',
    };
  }

  setConfig(patch = {}) {
    const cur = this.config();
    const next = { ...cur };
    if (typeof patch.oracleDir === 'string') next.oracleDir = patch.oracleDir;
    if (typeof patch.pythonPath === 'string') {
      if (patch.pythonPath !== cur.pythonPath) this._pythonCache = null;
      next.pythonPath = patch.pythonPath;
    }
    if (typeof patch.lastExportDir === 'string') next.lastExportDir = patch.lastExportDir;
    writeJsonAtomic(this.configPath, next);
    return this.meta();
  }

  _probePython(pythonPath) {
    const p = String(pythonPath || '').trim();
    if (!p) {
      return { path: '', ok: false, version: null, numpy: null, error: 'Python path is not configured.' };
    }
    const cached = this._pythonCache;
    if (
      cached
      && cached.result
      && (cached.path !== undefined ? cached.path : cached.result.path) === p
    ) {
      const age = Date.now() - cached.at;
      if (age >= 0 && age < PYTHON_PROBE_TTL_MS) return cached.result;
    }
    const r = spawnSync(
      p,
      ['-c', 'import sys,numpy;print(sys.version.split()[0], numpy.__version__)'],
      {
        encoding: 'utf8',
        timeout: 8000,
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );
    let result;
    if (r.error) {
      const msg = r.error.code === 'ETIMEDOUT'
        ? 'Python check timed out after 8s.'
        : (r.error.message || String(r.error));
      result = { path: p, ok: false, version: null, numpy: null, error: msg };
    } else if (r.status !== 0) {
      const msg = (r.stderr || r.stdout || '').trim()
        || (r.signal ? `Python terminated by ${r.signal}.` : `Python exited with ${r.status}.`);
      result = { path: p, ok: false, version: null, numpy: null, error: msg };
    } else {
      const line = String(r.stdout || '').trim().split(/\r?\n/).pop() || '';
      const [version, numpy] = line.trim().split(/\s+/);
      if (!version || !numpy) {
        result = {
          path: p,
          ok: false,
          version: version || null,
          numpy: numpy || null,
          error: (r.stderr || '').trim() || `Unexpected Python probe output: ${line || '(empty)'}`,
        };
      } else {
        result = { path: p, ok: true, version, numpy, error: null };
      }
    }
    this._pythonCache = { path: p, at: Date.now(), result };
    return result;
  }

  _bundledToolPath() {
    const binName = process.platform === 'win32' ? 'clip-tool.exe' : 'clip-tool';
    const candidate = this.resourcesPath
      ? path.join(this.resourcesPath, 'tools', binName)
      : path.join(__dirname, '..', 'vendor', 'clip-tool', binName);
    let ok = false;
    try {
      const st = fs.statSync(candidate);
      ok = st.isFile() && st.size > 0;
    } catch (_) {
      ok = false;
    }
    return { bundled: ok, path: candidate, ok };
  }

  meta() {
    const cfg = this.config();
    const tools = path.join(cfg.oracleDir, 'tools');
    const oracle = {
      dir: cfg.oracleDir,
      features: fs.existsSync(path.join(tools, 'clip_features.py')),
      compare: fs.existsSync(path.join(tools, 'clip_compare.py')),
      importCorpus: fs.existsSync(path.join(tools, 'import_corpus.py')),
    };
    const python = this._probePython(cfg.pythonPath);
    const bundled = this._bundledToolPath();
    const tool = bundled.ok
      ? { bundled: true, path: bundled.path, ok: true }
      : { bundled: false, path: cfg.pythonPath, ok: Boolean(python.ok && oracle.features && oracle.compare) };
    return {
      root: this.root,
      submissionsDir: this.subsDir,
      config: cfg,
      oracle,
      python,
      tool,
    };
  }

  _subDir(id) {
    if (!/^[A-Za-z0-9._-]{1,96}$/.test(String(id || ''))) throw new Error('Invalid submission id.');
    return path.join(this.subsDir, id);
  }

  _manifestPath(id) {
    return path.join(this._subDir(id), 'manifest.json');
  }

  read(id) {
    return JSON.parse(fs.readFileSync(this._manifestPath(id), 'utf8'));
  }

  write(manifest) {
    writeJsonAtomic(this._manifestPath(manifest.id), manifest);
    return manifest;
  }

  _nextId(provider, when = new Date()) {
    const base = `${folderStamp(when)}_${slugify(provider || 'other').toLowerCase()}`;
    let id = base;
    let n = 1;
    while (fs.existsSync(path.join(this.subsDir, id))) {
      n += 1;
      id = `${base}_${n}`;
    }
    return id;
  }

  _listRows() {
    const ids = fs.readdirSync(this.subsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
    const rows = [];
    for (const id of ids) {
      try {
        const m = this.read(id);
        const featPath = path.join(this.subsDir, id, 'analysis', 'features.json');
        const hasFeatures = fs.existsSync(featPath);
        rows.push({
          ...m,
          has_features: hasFeatures,
          feature_count: hasFeatures ? Object.keys((JSON.parse(fs.readFileSync(featPath, 'utf8')).features) || {}).length : 0,
          gate: m.measurements || {},
          folder: path.join(this.subsDir, id),
        });
      } catch (_) {
        rows.push({ id, broken: true, folder: path.join(this.subsDir, id) });
      }
    }
    rows.sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
    return rows;
  }

  list() {
    return { rows: this._listRows(), meta: this.meta() };
  }

  create(opts = {}) {
    const provider = String(opts.provider || 'other').toLowerCase();
    const id = this._nextId(provider);
    const manifest = {
      schema_version: SCHEMA_VERSION,
      id,
      created_at: nowIso(),
      provider,
      flow_step: String(opts.flow_step || ''),
      verdict: String(opts.verdict || 'unknown'),
      verdict_at: null,
      repeat_of: opts.repeat_of || null,
      notes: String(opts.notes || ''),
      session: String(opts.session || ''),
      device: { phone_model: '', ios_version: '', vcam_name: '', vcam_version: '', vcam_commit: '', tunables: {} },
      generation: { image: {}, video: {} },
      post: [],
      transport: { path: '', source_fps: null, obs: {} },
      analysis_file: null,
      files: [],
      measurements: {},
    };
    fs.mkdirSync(path.join(this.subsDir, id), { recursive: true });
    this.write(manifest);
    return manifest;
  }

  clone(id) {
    const src = this.read(id);
    const copy = this.create({
      provider: src.provider,
      flow_step: src.flow_step,
      verdict: src.verdict,
      notes: src.notes,
      session: src.session,
      repeat_of: src.repeat_of || src.id,
    });
    const keep = ['device', 'generation', 'post', 'transport'];
    for (const k of keep) if (src[k]) copy[k] = JSON.parse(JSON.stringify(src[k]));
    return this.write(copy);
  }

  update(id, patch = {}) {
    const m = this.read(id);
    const scalar = ['provider', 'flow_step', 'verdict', 'verdict_at', 'repeat_of', 'notes', 'session'];
    for (const k of scalar) {
      if (patch[k] !== undefined) m[k] = patch[k] === null ? null : String(patch[k]);
    }
    if (patch.device && typeof patch.device === 'object') {
      m.device = { ...m.device, ...patch.device };
    }
    if (patch.transport && typeof patch.transport === 'object') {
      m.transport = { ...m.transport, ...patch.transport };
    }
    if (patch.generation && typeof patch.generation === 'object') {
      m.generation = { ...m.generation, ...patch.generation };
    }
    return this.write(m);
  }

  remove(id) {
    fs.rmSync(this._subDir(id), { recursive: true, force: true });
    return { ok: true };
  }

  openDir(id) {
    return id ? this._subDir(id) : this.subsDir;
  }

  probe(file) {
    return new Promise((resolve) => {
      execFile(this.ffmpegPath, ['-hide_banner', '-i', file], {
        encoding: 'utf8', timeout: 15000, maxBuffer: 4 * 1024 * 1024, windowsHide: true,
      }, (_err, _out, errText) => {
        const meta = bench.parseFfmpegProbeText(errText || '');
        resolve(meta);
      });
    });
  }

  _writeThumb(videoPath, thumbPath) {
    const run = (ss) => new Promise((resolve) => {
      try { fs.mkdirSync(path.dirname(thumbPath), { recursive: true }); } catch (_) { return resolve(false); }
      const tmp = `${thumbPath}.tmp_${process.pid}_${crypto.randomBytes(3).toString('hex')}.jpg`;
      execFile(this.ffmpegPath, [
        '-hide_banner', '-loglevel', 'error',
        '-ss', String(ss),
        '-i', videoPath,
        '-frames:v', '1',
        '-vf', 'scale=240:-2',
        '-y', tmp,
      ], {
        timeout: 15000,
        windowsHide: true,
      }, (err) => {
        if (err) {
          try { fs.unlinkSync(tmp); } catch (_) {}
          return resolve(false);
        }
        try {
          const st = fs.statSync(tmp);
          if (st.isFile() && st.size > 0) {
            fs.renameSync(tmp, thumbPath);
            return resolve(true);
          }
        } catch (_) {}
        try { fs.unlinkSync(tmp); } catch (_) {}
        resolve(false);
      });
    });
    return run(1).then((ok) => (ok ? true : run(0)));
  }

  thumb(id) {
    const p = path.join(this._subDir(id), 'analysis', 'thumb.jpg');
    try {
      const st = fs.statSync(p);
      if (!st.isFile() || st.size === 0) return null;
      return `data:image/jpeg;base64,${fs.readFileSync(p).toString('base64')}`;
    } catch (_) {
      return null;
    }
  }

  async ingestPaths(id, role, filePaths) {
    const m = this.read(id);
    const dirName = ROLE_DIRS[role] || 'delivered';
    const thumbPath = path.join(this._subDir(id), 'analysis', 'thumb.jpg');
    const added = [];
    for (const raw of filePaths || []) {
      if (!raw) continue;
      let st;
      try { st = fs.statSync(raw); } catch (_) { continue; }
      if (!st.isFile() || st.size === 0) continue;
      if (st.size > MAX_INGEST_BYTES) throw new Error(`${path.basename(raw)} exceeds the 512 MB ingest limit.`);
      const sha = sha256File(raw);
      if ((m.files || []).some((f) => f.sha256 === sha)) continue;
      const ext = path.extname(raw).toLowerCase() || '.bin';
      let name = `${slugify(path.basename(raw))}${ext}`;
      let n = 1;
      while (fs.existsSync(path.join(this._subDir(id), dirName, name))) {
        n += 1;
        name = `${slugify(path.basename(raw))}_${n}${ext}`;
      }
      const rel = `${dirName}/${name}`;
      const absDest = path.join(this._subDir(id), rel);
      copyFileAtomic(raw, absDest);
      const meta = await this.probe(absDest);
      const rec = {
        role: dirName,
        name,
        orig_name: path.basename(raw),
        path: rel,
        sha256: sha,
        bytes: st.size,
        dur_s: meta.durationS || 0,
        w: meta.width || 0,
        h: meta.height || 0,
        fps: meta.fps || 0,
        bitrate_kbps: meta.bitrateKbps || 0,
        codec: meta.codec || '',
        muxer: '',
        added_at: nowIso(),
      };
      m.files = [...(m.files || []), rec];
      added.push(rec);
      if (dirName === 'delivered' && !fs.existsSync(thumbPath)) {
        await this._writeThumb(absDest, thumbPath);
      }
    }
    this.write(m);
    return { ok: true, added, manifest: this.read(id) };
  }

  _spawnJson(cmd, args, { stdin = null, timeoutMs = 15 * 60 * 1000, env = null, label = 'Analyzer' } = {}) {
    return new Promise((resolve, reject) => {
      const spawnOpts = { windowsHide: true };
      if (env) spawnOpts.env = env;
      const proc = spawn(cmd, args, spawnOpts);
      let out = '';
      let err = '';
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        try { proc.kill('SIGKILL'); } catch (_) {}
      }, timeoutMs);
      proc.stdout.on('data', (d) => { out += d.toString('utf8'); });
      proc.stderr.on('data', (d) => { err += d.toString('utf8'); });
      proc.stdin.on('error', () => {});
      proc.on('error', (e) => {
        clearTimeout(timer);
        reject(new Error(`Could not start ${label} (${cmd}): ${e.message}`));
      });
      proc.on('close', (code) => {
        clearTimeout(timer);
        if (timedOut) return reject(new Error(`${label} analysis timed out.`));
        if (code !== 0) return reject(new Error(err.trim() || `${label} exited with ${code}.`));
        try {
          resolve(JSON.parse(out));
        } catch (e) {
          reject(new Error(`${label} returned non-JSON: ${e.message}`));
        }
      });
      if (stdin !== null) proc.stdin.end(JSON.stringify(stdin));
      else proc.stdin.end();
    });
  }

  _python(args, { stdin = null, timeoutMs = 15 * 60 * 1000 } = {}) {
    const cfg = this.config();
    return this._spawnJson(cfg.pythonPath, args, {
      stdin,
      timeoutMs,
      env: { ...process.env, FFMPEG_BIN: this.ffmpegPath || bench.getFfmpegPath() },
      label: 'Python',
    });
  }

  async _runAnalyzer(args, { stdin = null, timeoutMs = 15 * 60 * 1000 } = {}) {
    const bundled = this._bundledToolPath();
    if (bundled.ok) {
      return this._spawnJson(bundled.path, args, {
        stdin,
        timeoutMs,
        env: { ...process.env, FFMPEG_BIN: this.ffmpegPath || bench.getFfmpegPath() },
        label: 'clip-tool',
      });
    }
    const [cmd, ...rest] = args || [];
    const script = ANALYZER_SCRIPTS[cmd];
    if (!script) throw new Error(`Unknown analyzer command: ${cmd || '(empty)'}`);
    return this._python([this._tool(script), ...rest], { stdin, timeoutMs });
  }

  _tool(name) {
    const cfg = this.config();
    const tool = path.join(cfg.oracleDir, 'tools', name);
    if (!fs.existsSync(tool)) {
      throw new Error(`Oracle tool not found: ${tool}. Set the Oracle folder in Clip Lab settings.`);
    }
    return tool;
  }

  _readProfiles() {
    try {
      const doc = JSON.parse(fs.readFileSync(this.profilesPath, 'utf8'));
      if (doc && Array.isArray(doc.profiles)) return doc.profiles;
    } catch (_) {}
    return [];
  }

  _writeProfiles(list) {
    writeJsonAtomic(this.profilesPath, { profiles: list });
    return list;
  }

  _normalizeProfileName(name) {
    const clean = String(name == null ? '' : name).trim();
    if (!clean || clean.length > 64) throw new Error('Profile name must be 1–64 characters.');
    return clean;
  }

  profiles() {
    return this._readProfiles();
  }

  saveProfile(name, patch = {}) {
    const clean = this._normalizeProfileName(name);
    const src = (patch && typeof patch === 'object') ? patch : {};
    const entry = {
      name: clean,
      provider: src.provider !== undefined && src.provider !== null ? String(src.provider) : null,
      flow_step: src.flow_step !== undefined && src.flow_step !== null ? String(src.flow_step) : null,
      device: (src.device && typeof src.device === 'object' && !Array.isArray(src.device))
        ? JSON.parse(JSON.stringify(src.device)) : null,
      transport: (src.transport && typeof src.transport === 'object' && !Array.isArray(src.transport))
        ? JSON.parse(JSON.stringify(src.transport)) : null,
      updated_at: nowIso(),
    };
    const list = this._readProfiles();
    const idx = list.findIndex((p) => p.name === clean);
    if (idx >= 0) list[idx] = entry;
    else list.push(entry);
    return this._writeProfiles(list);
  }

  applyProfile(id, name) {
    const clean = String(name == null ? '' : name).trim();
    const prof = this._readProfiles().find((p) => p.name === clean);
    if (!prof) throw new Error(`Profile not found: ${clean || '(empty)'}`);
    const m = this.read(id);
    if (prof.device && typeof prof.device === 'object') {
      m.device = { ...(m.device || {}), ...prof.device };
    }
    if (prof.transport && typeof prof.transport === 'object') {
      m.transport = { ...(m.transport || {}), ...prof.transport };
    }
    if (prof.provider !== null && prof.provider !== undefined && prof.provider !== '') {
      m.provider = String(prof.provider);
    }
    if (prof.flow_step !== null && prof.flow_step !== undefined && prof.flow_step !== '') {
      m.flow_step = String(prof.flow_step);
    }
    return this.write(m);
  }

  deleteProfile(name) {
    const clean = String(name == null ? '' : name).trim();
    const list = this._readProfiles();
    const idx = list.findIndex((p) => p.name === clean);
    if (idx < 0) throw new Error(`Profile not found: ${clean || '(empty)'}`);
    list.splice(idx, 1);
    return this._writeProfiles(list);
  }

  setTarget(id, name) {
    const m = this.read(id);
    const target = String(name == null ? '' : name).trim();
    if (!target) throw new Error('Target file name is required.');
    const hit = (m.files || []).find((f) => f.role === 'delivered' && f.name === target);
    if (!hit) throw new Error(`Delivered file not found in submission: ${target}`);
    m.analysis_file = hit.name;
    return this.write(m);
  }

  _targetFile(m) {
    const files = m.files || [];
    const delivered = files.filter((f) => f.role === 'delivered');
    if (m.analysis_file) {
      const picked = delivered.find((f) => f.name === m.analysis_file);
      if (picked) return picked;
    }
    const pool = delivered.length ? delivered : files;
    if (!pool.length) throw new Error('No file attached to this submission.');
    return pool[0];
  }

  async analyze(id) {
    const m = this.read(id);
    const rec = this._targetFile(m);
    const abs = path.join(this._subDir(id), rec.path);
    const result = await this._runAnalyzer(['features', abs, '--trajectory']);
    if (result.error) throw new Error(result.error);
    const trajectory = result.trajectory || null;
    delete result.trajectory;
    writeJsonAtomic(path.join(this._subDir(id), 'analysis', 'features.json'), result);
    if (trajectory) writeJsonAtomic(path.join(this._subDir(id), 'analysis', 'trajectory.json'), trajectory);
    const f = result.features || {};
    m.measurements = {
      features_version: result.features_version || FEATURE_VERSION,
      y_std_bg: f.y_std_bg,
      flow_global_mag: f.flow_global_mag,
      start_diff_mean: f.start_diff_mean,
      y_std: f.y_std,
      dup_frac: f.dup_frac,
      analysed_at: nowIso(),
      analysed_file: rec.path,
    };
    this.write(m);
    return { ok: true, manifest: m, features: result };
  }

  async analyzeAll(ids = []) {
    const analysed = [];
    const failed = [];
    for (const id of Array.isArray(ids) ? ids : []) {
      try {
        await this.analyze(id);
        analysed.push(id);
      } catch (e) {
        failed.push({ id, error: (e && e.message) ? e.message : String(e) });
      }
    }
    return { ok: true, analysed, failed };
  }

  async compare(ids, strata = '') {
    const items = [];
    for (const id of ids || []) {
      const m = this.read(id);
      let doc = null;
      try {
        doc = JSON.parse(fs.readFileSync(path.join(this._subDir(id), 'analysis', 'features.json'), 'utf8'));
      } catch (_) { continue; }
      items.push({
        id,
        verdict: m.verdict,
        provider: m.provider,
        session: m.session || '',
        features: doc.features || {},
      });
    }
    if (!items.length) throw new Error('None of the selected submissions has an analysis yet.');
    const res = await this._runAnalyzer(['compare', '--items', '-'], { stdin: { items, strata } });
    if (res.error) throw new Error(res.error);
    return { ...res, used: items.map((i) => i.id), skipped: (ids || []).filter((id) => !items.some((i) => i.id === id)) };
  }

  async importCorpus() {
    const cfg = this.config();
    const corpusRoot = path.join(cfg.oracleDir, 'corpus');
    const res = await this._runAnalyzer(
      ['corpus', '--root', corpusRoot, '--out', this.subsDir, '--json'],
      { timeoutMs: 60 * 60 * 1000 }
    );
    return { ok: true, ...res };
  }

  _featureKeys() {
    const keys = new Set();
    for (const id of fs.readdirSync(this.subsDir)) {
      try {
        const doc = JSON.parse(fs.readFileSync(path.join(this.subsDir, id, 'analysis', 'features.json'), 'utf8'));
        for (const k of Object.keys(doc.features || {})) if (typeof doc.features[k] === 'number') keys.add(k);
      } catch (_) {}
    }
    return [...keys].sort();
  }

  _rowsForCsv(ids = null) {
    const wanted = ids && ids.length ? new Set(ids) : null;
    const all = this._listRows().filter((r) => !r.broken && (!wanted || wanted.has(r.id)));
    const rows = [];
    for (const row of all) {
      let doc = null;
      try { doc = JSON.parse(fs.readFileSync(path.join(this.subsDir, row.id, 'analysis', 'features.json'), 'utf8')); } catch (_) {}
      rows.push({
        id: row.id, created_at: row.created_at || '', provider: row.provider || '',
        verdict: row.verdict || '', session: row.session || '',
        device: (row.device && row.device.phone_model) || '',
        duration_s: (row.files && row.files[0] && row.files[0].dur_s) || '',
        sha256: (row.files && row.files[0] && row.files[0].sha256) || '',
        ...(doc && doc.features ? doc.features : {}),
      });
    }
    return rows;
  }

  exportCsv(ids = null) {
    const rows = this._rowsForCsv(ids);
    const featureKeys = this._featureKeys();
    const head = ['id', 'created_at', 'provider', 'verdict', 'session', 'device', 'duration_s', 'sha256', ...featureKeys];
    const csv = [head.join(','), ...rows.map((r) => head.map((k) => csvEscape(r[k])).join(','))].join('\r\n');
    return Buffer.from(csv, 'utf8');
  }

  buildExport(ids = null) {
    const wanted = ids && ids.length ? new Set(ids) : null;
    const all = this._listRows().filter((r) => !r.broken && (!wanted || wanted.has(r.id)));
    const entries = [];
    const rows = [];
    const featureKeys = this._featureKeys();
    for (const row of all) {
      const dir = path.join(this.subsDir, row.id);
      entries.push({ name: `${row.id}/manifest.json`, data: fs.readFileSync(path.join(dir, 'manifest.json')) });
      const featPath = path.join(dir, 'analysis', 'features.json');
      let doc = null;
      if (fs.existsSync(featPath)) {
        doc = JSON.parse(fs.readFileSync(featPath, 'utf8'));
        entries.push({ name: `${row.id}/features.json`, data: fs.readFileSync(featPath) });
      }
      for (const f of row.files || []) {
        const p = path.join(dir, f.path);
        if (fs.existsSync(p)) entries.push({ name: `${row.id}/${f.path}`, data: fs.readFileSync(p) });
      }
      rows.push({
        id: row.id,
        created_at: row.created_at || '',
        provider: row.provider || '',
        verdict: row.verdict || '',
        session: row.session || '',
        device: (row.device && row.device.phone_model) || '',
        duration_s: (row.files && row.files[0] && row.files[0].dur_s) || '',
        sha256: (row.files && row.files[0] && row.files[0].sha256) || '',
        ...(doc && doc.features ? doc.features : {}),
      });
    }
    const csv = [['id', 'created_at', 'provider', 'verdict', 'session', 'device', 'duration_s', 'sha256', ...featureKeys].join(','),
      ...rows.map((r) => ['id', 'created_at', 'provider', 'verdict', 'session', 'device', 'duration_s', 'sha256', ...featureKeys]
        .map((k) => csvEscape(r[k])).join(','))].join('\r\n');
    entries.push({ name: 'features.csv', data: Buffer.from(csv, 'utf8') });
    entries.push({ name: 'features.json', data: Buffer.from(JSON.stringify({
      features_version: FEATURE_VERSION, count: rows.length, feature_keys: featureKeys, rows,
    }, null, 2), 'utf8') });
    entries.push({ name: 'report.html', data: Buffer.from(this._reportHtml(rows), 'utf8') });
    entries.push({ name: 'export_manifest.json', data: Buffer.from(JSON.stringify({
      tool: 'spectercam-studio/clip-lab',
      schema_version: SCHEMA_VERSION,
      features_version: FEATURE_VERSION,
      exported_at: nowIso(),
      rows: rows.length,
      platform: process.platform,
      node: process.version,
    }, null, 2), 'utf8') });
    return { entries, rows, featureKeys };
  }

  _reportHtml(rows) {
    const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    const cols = ['id', 'created_at', 'provider', 'verdict', 'session', 'device'];
    const body = rows.map((r) => `<tr>${cols.map((c) => `<td>${esc(r[c])}</td>`).join('')}<td class="n">${esc(r.y_std)}</td><td class="n">${esc(r.y_std_bg)}</td><td class="n">${esc(r.flow_global_mag)}</td><td class="n">${esc(r.start_diff_mean)}</td><td class="n">${esc(r.dup_frac)}</td></tr>`).join('\n');
    return `<!doctype html><meta charset="utf-8"><title>Clip Lab export</title>
<style>body{font:13px/1.45 system-ui,sans-serif;margin:24px;color:#1b1c21}table{border-collapse:collapse;width:100%}th,td{border-bottom:1px solid #ddd;padding:6px 8px;text-align:left}th{background:#f4f4f6}.n{text-align:right;font-variant-numeric:tabular-nums}</style>
<h1>Clip Lab export</h1>
<p>${rows.length} submission(s). Features from <code>corpus_analyze.full()</code> (v${FEATURE_VERSION}).</p>
<table><thead><tr>${cols.map((c) => `<th>${esc(c)}</th>`).join('')}<th>y_std</th><th>y_std_bg</th><th>flow_g</th><th>start_d</th><th>dup%</th></tr></thead><tbody>
${body}
</tbody></table></html>`;
  }

  exportZip(ids = null) {
    const { entries } = this.buildExport(ids);
    return writeZip(entries);
  }

  importZip(buffer) {
    const entries = readZip(buffer);
    const bySub = new Map();
    const stray = [];
    for (const e of entries) {
      const m = /^([^/]+)\/(.+)$/.exec(e.name);
      if (!m) { stray.push(e.name); continue; }
      const [, id, rest] = m;
      if (!/^[A-Za-z0-9._-]{1,96}$/.test(id)) { stray.push(e.name); continue; }
      if (!bySub.has(id)) bySub.set(id, []);
      bySub.get(id).push({ name: rest, data: e.data });
    }
    const merged = [];
    const conflicts = [];
    for (const [id, files] of bySub) {
      const manifestEntry = files.find((f) => f.name === 'manifest.json');
      if (!manifestEntry) { stray.push(`${id}/ (no manifest)`); continue; }
      let manifest;
      try { manifest = JSON.parse(manifestEntry.data.toString('utf8')); } catch (_) { stray.push(`${id}/manifest.json`); continue; }
      const localId = /^[A-Za-z0-9._-]{1,96}$/.test(manifest.id || '') ? manifest.id : id;
      const dir = path.join(this.subsDir, localId);
      if (fs.existsSync(dir)) {
        let existing = null;
        try { existing = this.read(localId); } catch (_) {}
        const oldSha = existing && existing.files && existing.files[0] && existing.files[0].sha256;
        const newSha = (manifest.files || [])[0] && manifest.files[0].sha256;
        if (oldSha && newSha && oldSha !== newSha) {
          conflicts.push({ id: localId, action: 'kept-local' });
          continue;
        }
        merged.push({ id: localId, action: 'existing' });
        continue;
      }
      fs.mkdirSync(dir, { recursive: true });
      for (const f of files) {
        if (f.name === 'features.json' && !f.name.includes('/')) {
          writeJsonAtomic(path.join(dir, 'analysis', 'features.json'), JSON.parse(f.data.toString('utf8')));
        } else {
          const dest = path.join(dir, f.name);
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          fs.writeFileSync(dest, f.data);
        }
      }
      writeJsonAtomic(path.join(dir, 'manifest.json'), manifest);
      merged.push({ id: localId, action: 'added' });
    }
    return { ok: true, merged, conflicts, skipped: stray };
  }
}

module.exports = { ClipLab, SCHEMA_VERSION, FEATURE_VERSION };
