'use strict';
const fs = require('fs');
const path = require('path');

const CSV_FIELDS = [
  'timestamp', 'label', 'build_ver', 'engine_text_sha8', 'engine_mode',
  'poolguard', 'coltag', 'lowlat', 'grain', 'mirror',
  'clip_name', 'clip_sha8',
  'pre_b3_int', 'post_b3_int', 'post_b3_ratio', 'post_lag1', 'post_8x8_db',
  'pre_hf_lap', 'pre_hf_hp', 'verdict', 'mask_present', 'notes',
  'vp8_profile', 'liveness_status', 'pdf_checks', 'cadence_6hz_db', 'mod5_ratio', 'run_folder',
];

function csvEscape(v) {
  const s = v === null || v === undefined ? '' : String(v);
  if (/[",\r\n]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
  return s;
}

function parseCsvLine(line) {
  const out = [];
  let cur = '', inQ = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQ) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (ch === '"') inQ = false;
      else cur += ch;
    } else {
      if (ch === '"') inQ = true;
      else if (ch === ',') { out.push(cur); cur = ''; }
      else cur += ch;
    }
  }
  out.push(cur);
  return out;
}

function formatFolderTimestamp(d = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

function slugifyLabel(label) {
  const clean = String(label || 'run').trim().replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 48);
  return clean || 'run';
}

class RunStore {
  constructor(runsDir, defaultBaselinePath) {
    this.runsDir = runsDir;
    this.csvPath = path.join(runsDir, 'manifest.csv');
    this.mdPath = path.join(runsDir, 'manifest.md');
    this.baselinePath = path.join(runsDir, 'sensor_arm0.json');
    fs.mkdirSync(runsDir, { recursive: true });
    if (defaultBaselinePath && fs.existsSync(defaultBaselinePath) && !fs.existsSync(this.baselinePath)) {
      fs.copyFileSync(defaultBaselinePath, this.baselinePath);
      this.seedControlRowIfEmpty();
    }
  }

  getBaseline() {
    if (!fs.existsSync(this.baselinePath)) return null;
    try { return JSON.parse(fs.readFileSync(this.baselinePath, 'utf8')); } catch (_) { return null; }
  }

  createRunFolder(label, date = new Date()) {
    fs.mkdirSync(this.runsDir, { recursive: true });
    const baseName = `${formatFolderTimestamp(date)}_${slugifyLabel(label)}`;
    let folderName = baseName;
    let folderPath = path.join(this.runsDir, folderName);
    let suffix = 2;
    while (fs.existsSync(folderPath)) {
      folderName = `${baseName}_${suffix++}`;
      folderPath = path.join(this.runsDir, folderName);
    }
    fs.mkdirSync(folderPath, { recursive: true });
    return { folderName, folderPath };
  }

  getRunDir(label) {
    if (!label) return null;
    const row = this.findRow(label);
    if (row && row.run_folder) {
      const candidate = path.join(this.runsDir, row.run_folder);
      if (fs.existsSync(candidate)) return candidate;
    }
    return null;
  }

  ensureRunDir(label) {
    const existing = this.getRunDir(label);
    if (existing) {
      return { folderName: path.basename(existing), folderPath: existing };
    }
    const created = this.createRunFolder(label);
    this.updateRow(label, { run_folder: created.folderName });
    return created;
  }

  getRunFilePaths(label) {
    const runDir = this.getRunDir(label);
    const flatBin = path.join(this.runsDir, `${label}.bin`);
    const flatHar = path.join(this.runsDir, `${label}.har`);
    const flatJson = path.join(this.runsDir, `${label}.json`);
    const dirBin = runDir ? path.join(runDir, 'dump.bin') : null;
    const dirHar = runDir ? path.join(runDir, 'capture.har') : null;
    const dirOracle = runDir ? path.join(runDir, 'oracle.json') : null;
    const dirPdf = runDir ? path.join(runDir, 'vendor_report.pdf') : null;

    return {
      runDir,
      binPath: (dirBin && fs.existsSync(dirBin)) ? dirBin : (fs.existsSync(flatBin) ? flatBin : null),
      harPath: (dirHar && fs.existsSync(dirHar)) ? dirHar : (fs.existsSync(flatHar) ? flatHar : null),
      oraclePath: (dirOracle && fs.existsSync(dirOracle)) ? dirOracle : null,
      jsonPath: (dirOracle && fs.existsSync(dirOracle)) ? dirOracle : (fs.existsSync(flatJson) ? flatJson : null),
      pdfPath: (dirPdf && fs.existsSync(dirPdf)) ? dirPdf : null,
    };
  }

  hasArtifacts(label) {
    if (!label) return { bin: false, har: false, json: false, pdf: false, folder: false, runDir: null };
    const fp = this.getRunFilePaths(label);
    return {
      bin: !!fp.binPath,
      har: !!fp.harPath,
      json: !!fp.jsonPath,
      pdf: !!fp.pdfPath,
      folder: !!fp.runDir,
      runDir: fp.runDir,
    };
  }

  mirrorToExportDir(exportDir, folderName) {
    if (!exportDir) return null;
    const targetRoot = path.resolve(exportDir);
    if (targetRoot === path.resolve(this.runsDir)) return null;
    fs.mkdirSync(targetRoot, { recursive: true });
    let mirroredRunDir = null;
    if (folderName) {
      const srcDir = path.join(this.runsDir, folderName);
      if (fs.existsSync(srcDir)) {
        mirroredRunDir = path.join(targetRoot, folderName);
        fs.mkdirSync(mirroredRunDir, { recursive: true });
        for (const name of fs.readdirSync(srcDir)) {
          const s = path.join(srcDir, name);
          const d = path.join(mirroredRunDir, name);
          if (fs.statSync(s).isFile()) fs.copyFileSync(s, d);
        }
      }
    }
    if (fs.existsSync(this.csvPath)) fs.copyFileSync(this.csvPath, path.join(targetRoot, 'manifest.csv'));
    if (fs.existsSync(this.mdPath)) fs.copyFileSync(this.mdPath, path.join(targetRoot, 'manifest.md'));
    return mirroredRunDir;
  }

  seedControlRowIfEmpty() {
    if (fs.existsSync(this.csvPath)) return;
    const base = this.getBaseline();
    if (!base) return;
    const pm = base.post_vp8 && base.post_vp8.metrics;
    this.appendRow({
      timestamp: new Date().toISOString().slice(0, 16).replace('T', ' '),
      label: 'sensor_arm0',
      build_ver: 'Arm-0',
      engine_text_sha8: 'sensor',
      engine_mode: 'control',
      poolguard: '0', coltag: '0', lowlat: '0', grain: '0', mirror: '0',
      clip_name: 'real-camera',
      clip_sha8: 'control',
      pre_b3_int: base.bench3 ? base.bench3.b_intercept.toFixed(3) : '-',
      post_b3_int: pm && pm.bench3 ? pm.bench3.b_intercept.toFixed(3) : '-',
      post_b3_ratio: '1.00x',
      post_lag1: pm && pm.bench4 ? (pm.bench4.lag1_corr_mean >= 0 ? '+' : '') + pm.bench4.lag1_corr_mean.toFixed(4) : '-',
      post_8x8_db: pm && pm.bench5 ? (pm.bench5.fft_8x8_peak_db >= 0 ? '+' : '') + pm.bench5.fft_8x8_peak_db.toFixed(2) + 'dB' : '-',
      pre_hf_lap: base.bench5 && base.bench5.hf_lap_var != null ? base.bench5.hf_lap_var.toFixed(1) : '-',
      pre_hf_hp: base.bench5 && base.bench5.hf_hp_energy != null ? base.bench5.hf_hp_energy.toFixed(2) : '-',
      verdict: 'control',
      mask_present: 'na',
      notes: 'Bundled iPhone 11 real front camera reference (640x480 420v)',
      vp8_profile: 'legacy',
      liveness_status: '-',
      pdf_checks: '-',
      cadence_6hz_db: '-',
      mod5_ratio: '-',
      run_folder: '',
    });
  }

  listRows() {
    if (!fs.existsSync(this.csvPath)) return [];
    const lines = fs.readFileSync(this.csvPath, 'utf8').split(/\r?\n/).filter(Boolean);
    if (lines.length < 2) return [];
    const headers = parseCsvLine(lines[0]);
    const rows = [];
    for (let i = 1; i < lines.length; i++) {
      const vals = parseCsvLine(lines[i]);
      const obj = {};
      for (const k of CSV_FIELDS) obj[k] = '';
      headers.forEach((h, idx) => { obj[h] = vals[idx] || ''; });
      rows.push(obj);
    }
    return rows;
  }

  findRow(label) {
    const rows = this.listRows();
    for (let i = rows.length - 1; i >= 0; i--) {
      if (rows[i].label === label) return rows[i];
    }
    return null;
  }

  writeAllRows(rows) {
    fs.mkdirSync(this.runsDir, { recursive: true });
    const header = CSV_FIELDS.join(',');
    const body = rows.map((r) => CSV_FIELDS.map((k) => csvEscape(r[k] ?? '')).join(','));
    fs.writeFileSync(this.csvPath, [header, ...body].join('\n') + '\n', 'utf8');
    this.rewriteMarkdown();
  }

  appendRow(row) {
    fs.mkdirSync(this.runsDir, { recursive: true });
    const exists = fs.existsSync(this.csvPath);
    const expectedHeader = CSV_FIELDS.join(',');
    if (!exists) {
      const line = CSV_FIELDS.map((k) => csvEscape(row[k] ?? '')).join(',') + '\n';
      fs.writeFileSync(this.csvPath, expectedHeader + '\n' + line, 'utf8');
      this.rewriteMarkdown();
      return;
    }
    const firstLine = fs.readFileSync(this.csvPath, 'utf8').split(/\r?\n/, 1)[0];
    if (firstLine !== expectedHeader) {
      // Seamlessly upgrade older v1.1.0 manifest.csv headers while preserving all rows
      const existingRows = this.listRows();
      existingRows.push(row);
      this.writeAllRows(existingRows);
      return;
    }
    const line = CSV_FIELDS.map((k) => csvEscape(row[k] ?? '')).join(',') + '\n';
    fs.appendFileSync(this.csvPath, line, 'utf8');
    this.rewriteMarkdown();
  }

  updateRow(label, patch) {
    const rows = this.listRows();
    let updated = null;
    for (let i = rows.length - 1; i >= 0; i--) {
      if (rows[i].label === label) {
        if (patch.verdict !== undefined) rows[i].verdict = String(patch.verdict).slice(0, 32);
        if (patch.mask_present !== undefined) rows[i].mask_present = String(patch.mask_present).slice(0, 16);
        if (patch.notes !== undefined) rows[i].notes = String(patch.notes).slice(0, 300);
        if (patch.vp8_profile !== undefined) rows[i].vp8_profile = String(patch.vp8_profile).slice(0, 24);
        if (patch.liveness_status !== undefined) rows[i].liveness_status = String(patch.liveness_status).slice(0, 24);
        if (patch.pdf_checks !== undefined) rows[i].pdf_checks = String(patch.pdf_checks).slice(0, 24);
        if (patch.cadence_6hz_db !== undefined) rows[i].cadence_6hz_db = String(patch.cadence_6hz_db).slice(0, 24);
        if (patch.mod5_ratio !== undefined) rows[i].mod5_ratio = String(patch.mod5_ratio).slice(0, 24);
        if (patch.run_folder !== undefined) rows[i].run_folder = String(patch.run_folder).slice(0, 128);
        if (patch.pre_b3_int !== undefined) rows[i].pre_b3_int = String(patch.pre_b3_int).slice(0, 24);
        if (patch.post_b3_int !== undefined) rows[i].post_b3_int = String(patch.post_b3_int).slice(0, 24);
        if (patch.post_b3_ratio !== undefined) rows[i].post_b3_ratio = String(patch.post_b3_ratio).slice(0, 24);
        if (patch.post_lag1 !== undefined) rows[i].post_lag1 = String(patch.post_lag1).slice(0, 24);
        if (patch.post_8x8_db !== undefined) rows[i].post_8x8_db = String(patch.post_8x8_db).slice(0, 24);
        updated = rows[i];
        break;
      }
    }
    if (!updated) return null;
    this.writeAllRows(rows);
    return updated;
  }

  deleteRow(label, { force = false } = {}) {
    if (label === 'sensor_arm0' && !force) {
      return { ok: false, error: 'The bundled iPhone 11 sensor baseline cannot be deleted.' };
    }
    const rows = this.listRows();
    const target = rows.find((r) => r.label === label);
    const next = rows.filter((r) => r.label !== label);
    if (next.length === rows.length) {
      return { ok: false, error: `Run "${label}" not found.` };
    }
    this.writeAllRows(next);
    if (target && target.run_folder) {
      const dirPath = path.join(this.runsDir, target.run_folder);
      try { if (fs.existsSync(dirPath)) fs.rmSync(dirPath, { recursive: true, force: true }); } catch (_) {}
    }
    for (const ext of ['.bin', '.har', '.json']) {
      const fp = path.join(this.runsDir, `${label}${ext}`);
      try { if (fs.existsSync(fp)) fs.unlinkSync(fp); } catch (_) {}
    }
    return { ok: true };
  }

  rewriteMarkdown() {
    const rows = this.listRows();
    const hdr = [
      'Time', 'Label', 'Ver', '__text', 'Mode', 'pg/ct/ll/gr/mir', 'Profile',
      'Pre b3', 'Post b3', 'Ratio', 'Post lag1', 'Post 8x8', '6Hz / mod5',
      'Liveness', 'PDF Checks', 'Verdict', 'Mask', 'Folder', 'Notes',
    ];
    const lines = [
      '# SpecterCam Studio Run Manifest',
      '',
      'Baseline reference: `sensor_arm0.json`',
      '',
      '| ' + hdr.join(' | ') + ' |',
      '|' + hdr.map(() => '---').join('|') + '|',
    ];
    for (const r of rows) {
      const tun = `${r.poolguard}/${r.coltag}/${r.lowlat}/${r.grain}/${r.mirror}`;
      const cad = (r.cadence_6hz_db && r.cadence_6hz_db !== '-') || (r.mod5_ratio && r.mod5_ratio !== '-')
        ? `${r.cadence_6hz_db || '-'} / ${r.mod5_ratio || '-'}`
        : '-';
      const cells = [
        r.timestamp, r.label, r.build_ver, r.engine_text_sha8, r.engine_mode, tun, r.vp8_profile || '-',
        r.pre_b3_int, r.post_b3_int, r.post_b3_ratio, r.post_lag1, r.post_8x8_db, cad,
        r.liveness_status || '-', r.pdf_checks || '-', r.verdict, r.mask_present, r.run_folder || '-',
        (r.notes || '').replace(/\|/g, '/'),
      ].map((v) => v || '-');
      lines.push('| ' + cells.join(' | ') + ' |');
    }
    fs.writeFileSync(this.mdPath, lines.join('\n') + '\n', 'utf8');
  }
}

module.exports = { RunStore, CSV_FIELDS, formatFolderTimestamp, slugifyLabel };
