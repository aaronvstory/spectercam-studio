'use strict';
const fs = require('fs');
const path = require('path');

const CSV_FIELDS = [
  'timestamp', 'label', 'build_ver', 'engine_text_sha8', 'engine_mode',
  'poolguard', 'coltag', 'lowlat', 'grain', 'mirror',
  'clip_name', 'clip_sha8',
  'pre_b3_int', 'post_b3_int', 'post_b3_ratio', 'post_lag1', 'post_8x8_db',
  'pre_hf_lap', 'pre_hf_hp', 'verdict', 'mask_present', 'notes',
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

  hasArtifacts(label) {
    if (!label) return { bin: false, har: false, json: false };
    return {
      bin: fs.existsSync(path.join(this.runsDir, `${label}.bin`)),
      har: fs.existsSync(path.join(this.runsDir, `${label}.har`)),
      json: fs.existsSync(path.join(this.runsDir, `${label}.json`)),
    };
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
    const line = CSV_FIELDS.map((k) => csvEscape(row[k] ?? '')).join(',') + '\n';
    if (!exists) {
      fs.writeFileSync(this.csvPath, CSV_FIELDS.join(',') + '\n' + line, 'utf8');
    } else {
      fs.appendFileSync(this.csvPath, line, 'utf8');
    }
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
    const next = rows.filter((r) => r.label !== label);
    if (next.length === rows.length) {
      return { ok: false, error: `Run "${label}" not found.` };
    }
    this.writeAllRows(next);
    for (const ext of ['.bin', '.har', '.json']) {
      const fp = path.join(this.runsDir, `${label}${ext}`);
      try { if (fs.existsSync(fp)) fs.unlinkSync(fp); } catch (_) {}
    }
    return { ok: true };
  }

  rewriteMarkdown() {
    const rows = this.listRows();
    const hdr = ['Time', 'Label', 'Ver', '__text', 'Mode', 'pg/ct/ll/gr/mir', 'Clip', 'Pre b3', 'Post b3', 'Ratio', 'Post lag1', 'Post 8x8', 'HF Lap', 'Verdict', 'Mask', 'Notes'];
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
      const cells = [
        r.timestamp, r.label, r.build_ver, r.engine_text_sha8, r.engine_mode, tun, r.clip_sha8,
        r.pre_b3_int, r.post_b3_int, r.post_b3_ratio, r.post_lag1, r.post_8x8_db, r.pre_hf_lap,
        r.verdict, r.mask_present, (r.notes || '').replace(/\|/g, '/'),
      ].map((v) => v || '-');
      lines.push('| ' + cells.join(' | ') + ' |');
    }
    fs.writeFileSync(this.mdPath, lines.join('\n') + '\n', 'utf8');
  }
}

module.exports = { RunStore, CSV_FIELDS };
