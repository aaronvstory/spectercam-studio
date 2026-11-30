'use strict';
const fs = require('fs');
const path = require('path');
const LEVELS = require('./levels');

const CSV_FIELDS = [
  'timestamp', 'label', 'build_ver', 'engine_text_sha8', 'engine_mode',
  'poolguard', 'coltag', 'lowlat', 'grain', 'mirror',
  'phys_flicker', 'phys_aeawb', 'phys_vignette', 'phys_focus', 'phys_shutter',
  'source_mode', 'source_path', 'source_sha1',
  'clip_name', 'clip_sha8',
  'pre_b3_int', 'post_b3_int', 'post_b3_ratio', 'post_lag1', 'post_8x8_db',
  'pre_hf_lap', 'pre_hf_hp', 'verdict', 'mask_present', 'notes',
  'vp8_profile', 'liveness_status', 'pdf_checks', 'cadence_6hz_db', 'mod5_ratio',
  'vid_luma_std', 'vid_frame_diff', 'vid_near_dup_pct', 'vid_near_dup_text', 'vid_frames',
  'doc_expired_only', 'ineligible_reason', 'study_id', 'study_arm', 'clip_at_rest_luma_std', 'projected_luma_std', 'run_folder',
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

    const findBundleFile = (prefix, exts) => {
      if (!runDir || !fs.existsSync(runDir)) return null;
      for (const ext of exts) {
        const p = path.join(runDir, `${prefix}${ext}`);
        if (fs.existsSync(p)) return p;
      }
      return null;
    };
    const livenessVideoPath = findBundleFile('liveness_video', ['.webm', '.mp4', '.mov', '.mkv']);
    const portraitPath = findBundleFile('portrait', ['.jpg', '.jpeg', '.png', '.webp']);
    const selfiePhotoPath = findBundleFile('selfie_photo', ['.jpg', '.jpeg', '.png', '.webp']);

    return {
      runDir,
      binPath: (dirBin && fs.existsSync(dirBin)) ? dirBin : (fs.existsSync(flatBin) ? flatBin : null),
      harPath: (dirHar && fs.existsSync(dirHar)) ? dirHar : (fs.existsSync(flatHar) ? flatHar : null),
      oraclePath: (dirOracle && fs.existsSync(dirOracle)) ? dirOracle : null,
      jsonPath: (dirOracle && fs.existsSync(dirOracle)) ? dirOracle : (fs.existsSync(flatJson) ? flatJson : null),
      pdfPath: (dirPdf && fs.existsSync(dirPdf)) ? dirPdf : null,
      livenessVideoPath,
      portraitPath,
      selfiePhotoPath,
    };
  }

  hasArtifacts(label) {
    if (!label) return { bin: false, har: false, json: false, pdf: false, video: false, portrait: false, selfie: false, folder: false, runDir: null };
    const fp = this.getRunFilePaths(label);
    return {
      bin: !!fp.binPath,
      har: !!fp.harPath,
      json: !!fp.jsonPath,
      pdf: !!fp.pdfPath,
      video: !!fp.livenessVideoPath,
      portrait: !!fp.portraitPath,
      selfie: !!fp.selfiePhotoPath,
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
        if (patch.run_folder !== undefined) {
          const rf = String(patch.run_folder).trim().slice(0, 128);
          if (rf === '' || /^[A-Za-z0-9._-]+$/.test(rf) && rf !== '.' && rf !== '..') {
            rows[i].run_folder = rf;
          }
        }
        if (patch.pre_b3_int !== undefined) rows[i].pre_b3_int = String(patch.pre_b3_int).slice(0, 24);
        if (patch.post_b3_int !== undefined) rows[i].post_b3_int = String(patch.post_b3_int).slice(0, 24);
        if (patch.post_b3_ratio !== undefined) rows[i].post_b3_ratio = String(patch.post_b3_ratio).slice(0, 24);
        if (patch.post_lag1 !== undefined) rows[i].post_lag1 = String(patch.post_lag1).slice(0, 24);
        if (patch.post_8x8_db !== undefined) rows[i].post_8x8_db = String(patch.post_8x8_db).slice(0, 24);
        if (patch.vid_luma_std !== undefined) rows[i].vid_luma_std = String(patch.vid_luma_std).slice(0, 24);
        if (patch.vid_frame_diff !== undefined) rows[i].vid_frame_diff = String(patch.vid_frame_diff).slice(0, 24);
        if (patch.vid_near_dup_pct !== undefined) rows[i].vid_near_dup_pct = String(patch.vid_near_dup_pct).slice(0, 24);
        if (patch.vid_near_dup_text !== undefined) rows[i].vid_near_dup_text = String(patch.vid_near_dup_text).slice(0, 32);
        if (patch.vid_frames !== undefined) rows[i].vid_frames = String(patch.vid_frames).slice(0, 16);
        if (patch.doc_expired_only !== undefined) rows[i].doc_expired_only = String(patch.doc_expired_only).slice(0, 8);
        if (patch.ineligible_reason !== undefined) rows[i].ineligible_reason = String(patch.ineligible_reason).slice(0, 40);
        if (patch.study_id !== undefined) rows[i].study_id = String(patch.study_id).slice(0, 64);
        if (patch.study_arm !== undefined) rows[i].study_arm = String(patch.study_arm).slice(0, 64);
        if (patch.clip_at_rest_luma_std !== undefined) rows[i].clip_at_rest_luma_std = String(patch.clip_at_rest_luma_std).slice(0, 24);
        if (patch.projected_luma_std !== undefined) rows[i].projected_luma_std = String(patch.projected_luma_std).slice(0, 24);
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
      'Time', 'Label', 'Ver', 'Mode', 'pg/ct/ll/gr/mir', 'Physics (fl/ae/vi/fo/sh)',
      'Source', 'Luma Std', 'Frame-Diff', 'Near-Dup', 'Liveness', 'PDF Checks', 'Verdict', 'Notes',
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
      const gOrder = LEVELS.buildGrainOrder(r.build_ver);
      const grainCell = r.grain && r.grain !== '-'
        ? LEVELS.formatLevelWithNum(r.grain, { grain: true, grainOrder: gOrder })
        : '-';
      const tun = `${r.poolguard || '-'}/${r.coltag || '-'}/${r.lowlat || '-'}/${grainCell}/${r.mirror || '-'}`;
      const hasPhys = [r.phys_flicker, r.phys_aeawb, r.phys_vignette, r.phys_focus, r.phys_shutter].some((v) => v && v !== '-');
      const physDef = gOrder === 1 ? 0 : 1;
      const phys = hasPhys
        ? LEVELS.formatPhysicsWithLabels({
            phys_flicker: LEVELS.parseDeviceLevel(r.phys_flicker, physDef) ?? 0,
            phys_aeawb: LEVELS.parseDeviceLevel(r.phys_aeawb, physDef) ?? 0,
            phys_vignette: LEVELS.parseDeviceLevel(r.phys_vignette, physDef) ?? 0,
            phys_focus: LEVELS.parseDeviceLevel(r.phys_focus, physDef) ?? 0,
            phys_shutter: LEVELS.parseDeviceLevel(r.phys_shutter, physDef) ?? 0,
          })
        : '-/-/-/-/-';
      const srcStr = r.source_path && r.source_path !== '-' && r.source_path !== 'none'
        ? `${r.source_mode || ''} ${path.basename(r.source_path)} (${(r.source_sha1 || '').slice(0, 8)})`.trim()
        : (r.clip_name || '-');
      const cells = [
        r.timestamp, r.label, r.build_ver, r.engine_mode, tun, phys, srcStr,
        r.vid_luma_std || '-', r.vid_frame_diff || '-', r.vid_near_dup_text || '-',
        r.liveness_status || '-', r.pdf_checks || '-', r.verdict,
        (r.notes || '').replace(/\|/g, '/'),
      ].map((v) => v || '-');
      lines.push('| ' + cells.join(' | ') + ' |');
    }
    fs.writeFileSync(this.mdPath, lines.join('\n') + '\n', 'utf8');
  }
}

module.exports = { RunStore, CSV_FIELDS, formatFolderTimestamp, slugifyLabel };
