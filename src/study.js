'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { CANONICAL_CHECKS } = require('./pdf_parser');
const { evaluateCalibration } = require('./calibration');
const LEVELS = require('./levels');

const Z95 = 1.959963984540054;

const GRAIN_LABELS = Object.freeze({
  0: LEVELS.GRADED_LABELS[0],
  1: LEVELS.GRADED_LABELS[1],
  2: LEVELS.GRADED_LABELS[2],
  3: LEVELS.GRADED_LABELS[3],
});

const INELIGIBLE_REASONS = Object.freeze({
  '': 'Eligible',
  document_expired: 'Document Expired',
  callback_access_denied: 'Callback / Access Denied',
});

function normalizeGrain(v, fallback = LEVELS.SENSOR_PARITY_DEFAULTS.grain) {
  if (v === null || v === undefined || typeof v === 'boolean') return fallback;
  if (typeof v === 'string') {
    if (!v.trim()) return fallback;
  } else if (typeof v !== 'number') {
    return fallback;
  }
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.max(0, Math.min(3, n)) : fallback;
}

function grainLabel(v, grainOrder = LEVELS.GRAIN_ORDER_VERSION) {
  const defVal = grainOrder === 1 ? 1 : LEVELS.SENSOR_PARITY_DEFAULTS.grain;
  const n = normalizeGrain(v, defVal);
  return LEVELS.grainLabel(n, { grainOrder, fallback: LEVELS.GRADED_LABELS[2] });
}

function normalizeIneligibleReason(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s || s === 'none' || s === 'eligible') return '';
  if (s === 'document_expired' || s === 'doc_expired' || s === 'expired') return 'document_expired';
  if (s === 'callback_access_denied' || s === 'access_denied' || s === 'callback_denied') return 'callback_access_denied';
  return '';
}

function ineligibleReasonLabel(code) {
  return INELIGIBLE_REASONS[normalizeIneligibleReason(code)] || 'Eligible';
}

function detectCallbackAccessDenied({ harData = null, notes = '', pdfData = null } = {}) {
  // If a vendor PDF produced a real PASS/FAIL liveness verdict, the session reached verification.
  const hasVendorLiveness = Boolean(
    pdfData && pdfData.liveness && (pdfData.liveness.status === 'PASS' || pdfData.liveness.status === 'FAIL')
  );
  if (hasVendorLiveness) return false;
  if (harData && harData.callback_issues && harData.callback_issues.access_denied) {
    return true;
  }
  const noteStr = String(notes || '');
  if (/(?:\bno\b|\bnot\b|\bfixed\b|\bresolved\b|\bwithout\b)\s+(?:a\s+)?(?:access[\s_-]*denied|callback[\s_-]*(?:denied|error|fail(?:ed)?))/i.test(noteStr)) {
    return false;
  }
  if (/\baccess[\s_-]*denied\b|\bcallback[\s_-]*(?:denied|error|fail(?:ed)?)\b/i.test(noteStr)) {
    return true;
  }
  return false;
}

// Exact 95% Wilson score confidence interval for binomial pass rate k / n.
function wilsonInterval(k, n, z = Z95) {
  if (!Number.isFinite(n) || n <= 0) {
    return { k: 0, n: 0, p: null, low: null, high: null, text: '—' };
  }
  const safeK = Math.max(0, Math.min(n, Math.round(Number(k) || 0)));
  const p = safeK / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denom;
  const half = (z / denom) * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n));
  const low = Math.max(0, center - half);
  const high = Math.min(1, center + half);
  return {
    k: safeK,
    n,
    p: Number(p.toFixed(4)),
    low: Number(low.toFixed(4)),
    high: Number(high.toFixed(4)),
    text: `${Math.round(p * 100)}% (${safeK}/${n}) [${Math.round(low * 100)}%–${Math.round(high * 100)}%]`,
  };
}

function sanitizeArmId(raw) {
  const s = String(raw || '').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 32);
  return s || `arm_${Date.now().toString(36)}`;
}

// Accepts either { phys_flicker, phys_aeawb, phys_vignette, phys_focus, phys_shutter } OR a 5-element array [fl, ae, vi, fo, sh].
function sanitizeLevels(lv) {
  const cl = (v) => {
    if (typeof v === 'boolean') return 0;
    const n = Math.round(Number(v) || 0);
    return Math.max(0, Math.min(3, n));
  };
  if (Array.isArray(lv)) {
    return {
      phys_flicker: cl(lv[0]),
      phys_aeawb: cl(lv[1]),
      phys_vignette: cl(lv[2]),
      phys_focus: cl(lv[3]),
      phys_shutter: cl(lv[4]),
    };
  }
  const src = lv && typeof lv === 'object' ? lv : {};
  return {
    phys_flicker: cl(src.phys_flicker),
    phys_aeawb: cl(src.phys_aeawb),
    phys_vignette: cl(src.phys_vignette),
    phys_focus: cl(src.phys_focus),
    phys_shutter: cl(src.phys_shutter),
  };
}

function levelsToVector(lv) {
  const s = sanitizeLevels(lv);
  return [s.phys_flicker, s.phys_aeawb, s.phys_vignette, s.phys_focus, s.phys_shutter];
}

function inferPhysicsMode(lv) {
  const vec = levelsToVector(lv);
  return vec.some((x) => x > 0) ? 'on' : 'off';
}

function parsePhysicsLevel(v, grainOrder = LEVELS.GRAIN_ORDER_VERSION) {
  const defVal = grainOrder === 1 ? 0 : 1;
  const n = LEVELS.parseDeviceLevel(v, defVal);
  return n === null ? 0 : n;
}

function normalizeArm(raw, idx = 0, seenIds = null, grainOrder = LEVELS.GRAIN_ORDER_VERSION) {
  const a = raw && typeof raw === 'object' ? raw : {};
  const label = String(a.label || a.name || `Arm ${idx + 1}`).trim().slice(0, 64) || `Arm ${idx + 1}`;
  const baseId = sanitizeArmId(a.id || label || `arm_${idx + 1}`);
  let id = baseId;
  if (seenIds) {
    let suf = 2;
    while (seenIds.has(id)) id = `${baseId.slice(0, 27)}_${suf++}`;
    seenIds.add(id);
  }
  const physicsLevels = sanitizeLevels(a.physics_levels !== undefined ? a.physics_levels : a.physics);
  const clipBand = a.clip_band === 'below' ? 'below' : (a.clip_band === 'inband' ? 'inband' : 'custom');
  const defaultClip = clipBand === 'below' ? 'Below-band clip' : (clipBand === 'inband' ? 'In-band clip' : '');
  const clip = String(a.clip != null ? a.clip : defaultClip).trim().slice(0, 120);
  const physicsMode = (a.physics_mode === 'off' || a.physics_mode === 'on') ? a.physics_mode : inferPhysicsMode(physicsLevels);
  const defGrain = grainOrder === 1 ? 1 : LEVELS.SENSOR_PARITY_DEFAULTS.grain;
  const grain = normalizeGrain(a.grain, defGrain);

  return {
    id,
    name: label,
    label,
    clip,
    clip_band: clipBand,
    physics_mode: physicsMode,
    target_n: Math.max(1, Math.min(50, Math.round(Number(a.target_n) || 3))),
    physics_levels: physicsLevels,
    physics_vector: levelsToVector(physicsLevels),
    grain,
    notes: String(a.notes || '').slice(0, 240),
  };
}

function defaultTwoByTwoStudy(targetN = 3) {
  const n = Math.max(1, Math.min(50, Math.round(Number(targetN) || 3)));
  const defGrain = LEVELS.SENSOR_PARITY_DEFAULTS.grain;
  return {
    id: 'study_2x2_band_x_physics',
    name: '2×2 Study: Clip Band × Physics',
    description: 'First controlled study: clip band (below / in-band) × camera physics (Off / On), 3 capture-eligible sessions per cell.',
    created_at: new Date().toISOString(),
    grain_order: LEVELS.GRAIN_ORDER_VERSION,
    is_2x2: true,
    arms: [
      normalizeArm({
        id: 'below_phys_off',
        label: 'Below-Band × Physics Off',
        clip: 'Below-band clip',
        clip_band: 'below',
        physics_mode: 'off',
        target_n: n,
        physics_levels: [0, 0, 0, 0, 0],
        grain: defGrain,
        notes: 'Below-band clip (luma_std < 1.4 or near_dup > 2%) with all 5 Camera Physics toggles Off.',
      }, 0),
      normalizeArm({
        id: 'below_phys_on',
        label: 'Below-Band × Physics On',
        clip: 'Below-band clip',
        clip_band: 'below',
        physics_mode: 'on',
        target_n: n,
        physics_levels: [1, 3, 1, 2, 1],
        grain: defGrain,
        notes: 'Same below-band clip with recommended Camera Physics set applied.',
      }, 1),
      normalizeArm({
        id: 'inband_phys_off',
        label: 'In-Band × Physics Off',
        clip: 'In-band clip',
        clip_band: 'inband',
        physics_mode: 'off',
        target_n: n,
        physics_levels: [0, 0, 0, 0, 0],
        grain: defGrain,
        notes: 'In-band clip (luma_std >= 1.4, near_dup <= 2%) with all 5 Camera Physics toggles Off.',
      }, 2),
      normalizeArm({
        id: 'inband_phys_on',
        label: 'In-Band × Physics On',
        clip: 'In-band clip',
        clip_band: 'inband',
        physics_mode: 'on',
        target_n: n,
        physics_levels: [1, 1, 1, 1, 1],
        grain: defGrain,
        notes: 'Same in-band clip with sensor-parity defaults (all Low, grain Medium).',
      }, 3),
    ],
  };
}

function ablationFiveArmTemplate({ clip = 'Baseline clip', targetN = 3, grain = LEVELS.SENSOR_PARITY_DEFAULTS.grain } = {}) {
  const n = Math.max(1, Math.min(50, Math.round(Number(targetN) || 3)));
  const g = normalizeGrain(grain, LEVELS.SENSOR_PARITY_DEFAULTS.grain);
  const med = LEVELS.levelLabel(2);
  return [
    { id: 'ablate_flicker_l2', label: `Flicker ${med} Only`, clip, target_n: n, physics_levels: [2, 0, 0, 0, 0], grain: g, notes: `50 Hz flicker at ${med}; all other physics toggles Off.` },
    { id: 'ablate_aeawb_l2', label: `AE/AWB ${med} Only`, clip, target_n: n, physics_levels: [0, 2, 0, 0, 0], grain: g, notes: `AE/AWB drift at ${med}; all other physics toggles Off.` },
    { id: 'ablate_vignette_l2', label: `Vignette ${med} Only`, clip, target_n: n, physics_levels: [0, 0, 2, 0, 0], grain: g, notes: `Lens vignette at ${med}; all other physics toggles Off.` },
    { id: 'ablate_focus_l2', label: `Focus ${med} Only`, clip, target_n: n, physics_levels: [0, 0, 0, 2, 0], grain: g, notes: `Focus breathing at ${med}; all other physics toggles Off.` },
    { id: 'ablate_shutter_l2', label: `Shutter ${med} Only`, clip, target_n: n, physics_levels: [0, 0, 0, 0, 2], grain: g, notes: `Motion rolling shutter at ${med}; all other physics toggles Off.` },
  ].map((a, idx) => normalizeArm(a, idx));
}

class StudyStore {
  constructor(userDataDir) {
    this.filePath = userDataDir ? path.join(userDataDir, 'studies.json') : null;
  }

  _isTwoByTwo(arms) {
    return Array.isArray(arms) && arms.length === 4 &&
      arms.some((a) => a.clip_band === 'below' && a.physics_mode === 'off') &&
      arms.some((a) => a.clip_band === 'below' && a.physics_mode === 'on') &&
      arms.some((a) => a.clip_band === 'inband' && a.physics_mode === 'off') &&
      arms.some((a) => a.clip_band === 'inband' && a.physics_mode === 'on');
  }

  _normalizeStudy(st) {
    const seen = new Set();
    const grainOrder = (st && (st.grain_order === 1 || st.grain_order === 2)) ? st.grain_order : 1;
    const arms = (Array.isArray(st.arms) ? st.arms : []).map((a, idx) => normalizeArm(a, idx, seen, grainOrder));
    return {
      ...st,
      grain_order: grainOrder,
      arms,
      is_2x2: this._isTwoByTwo(arms),
    };
  }

  _loadDoc() {
    if (this.filePath && fs.existsSync(this.filePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
        if (parsed && Array.isArray(parsed.studies) && parsed.studies.length > 0) {
          parsed.studies = parsed.studies.map((s) => this._normalizeStudy(s));
          return parsed;
        }
      } catch (_) {}
    }
    const seed = defaultTwoByTwoStudy();
    const doc = { active_study_id: seed.id, studies: [seed] };
    this._saveDoc(doc);
    return doc;
  }

  _saveDoc(doc) {
    if (!this.filePath) return;
    const tmpPath = `${this.filePath}.tmp_${process.pid}_${crypto.randomBytes(4).toString('hex')}`;
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      fs.writeFileSync(tmpPath, JSON.stringify(doc, null, 2) + '\n', 'utf8');
      fs.renameSync(tmpPath, this.filePath);
    } catch (err) {
      try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch (_) {}
      throw err;
    }
  }

  listStudies() {
    const doc = this._loadDoc();
    return { active_study_id: doc.active_study_id, studies: doc.studies };
  }

  getStudy(studyId) {
    const doc = this._loadDoc();
    if (studyId) {
      return doc.studies.find((s) => s.id === studyId) || null;
    }
    return doc.studies.find((s) => s.id === doc.active_study_id) || doc.studies[0];
  }

  setActiveStudy(studyId) {
    const doc = this._loadDoc();
    const hit = doc.studies.find((s) => s.id === studyId);
    if (!hit) return null;
    doc.active_study_id = hit.id;
    this._saveDoc(doc);
    return hit;
  }

  createStudy({ name, description = '', arms = null, template = null, targetN = 3, clip = '', grain = LEVELS.SENSOR_PARITY_DEFAULTS.grain } = {}) {
    const doc = this._loadDoc();
    const id = `study_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    const rawArms = Array.isArray(arms)
      ? arms.filter((a) => a && typeof a === 'object').slice(0, 24)
      : [];
    const seenIds = new Set();
    let cleanArms;
    if (rawArms.length > 0) {
      cleanArms = rawArms.map((a, idx) => normalizeArm(a, idx, seenIds));
    } else if (template === 'ablation_5') {
      cleanArms = ablationFiveArmTemplate({ clip: clip || 'Baseline clip', targetN, grain });
    } else {
      cleanArms = defaultTwoByTwoStudy(targetN).arms;
    }
    const study = {
      id,
      name: String(name || 'New Study').replace(/[\r\n`]+/g, ' ').trim().slice(0, 80),
      description: String(description || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 240),
      created_at: new Date().toISOString(),
      grain_order: LEVELS.GRAIN_ORDER_VERSION,
      is_2x2: this._isTwoByTwo(cleanArms),
      arms: cleanArms,
    };
    doc.studies.push(study);
    doc.active_study_id = study.id;
    this._saveDoc(doc);
    return study;
  }

  updateArm(studyId, armId, patch = {}) {
    const doc = this._loadDoc();
    const study = doc.studies.find((s) => s.id === (studyId || doc.active_study_id));
    if (!study) return null;
    const arm = study.arms.find((a) => a.id === armId);
    if (!arm) return null;
    if (patch.label !== undefined || patch.name !== undefined) {
      const nextLbl = String(patch.label !== undefined ? patch.label : patch.name).trim().slice(0, 64);
      if (nextLbl) { arm.name = nextLbl; arm.label = nextLbl; }
    }
    if (patch.clip !== undefined) arm.clip = String(patch.clip).trim().slice(0, 120);
    if (patch.target_n !== undefined) arm.target_n = Math.max(1, Math.min(50, Math.round(Number(patch.target_n) || arm.target_n)));
    if (patch.physics_levels !== undefined || patch.physics !== undefined) {
      arm.physics_levels = sanitizeLevels(patch.physics_levels !== undefined ? patch.physics_levels : patch.physics);
      arm.physics_vector = levelsToVector(arm.physics_levels);
      arm.physics_mode = inferPhysicsMode(arm.physics_levels);
    }
    if (patch.grain !== undefined) arm.grain = normalizeGrain(patch.grain, arm.grain);
    if (patch.notes !== undefined) arm.notes = String(patch.notes).slice(0, 240);
    study.is_2x2 = this._isTwoByTwo(study.arms);
    this._saveDoc(doc);
    return arm;
  }

  addArm(studyId, armSpec = {}) {
    const doc = this._loadDoc();
    const study = doc.studies.find((s) => s.id === (studyId || doc.active_study_id));
    if (!study) return null;
    if (study.arms.length >= 24) return null;
    const seen = new Set(study.arms.map((a) => a.id));
    const studyOrder = (study.grain_order === 1 || study.grain_order === 2) ? study.grain_order : 1;
    const arm = normalizeArm(armSpec, study.arms.length, seen, studyOrder);
    study.arms.push(arm);
    study.is_2x2 = this._isTwoByTwo(study.arms);
    this._saveDoc(doc);
    return arm;
  }

  removeArm(studyId, armId) {
    const doc = this._loadDoc();
    const study = doc.studies.find((s) => s.id === (studyId || doc.active_study_id));
    if (!study) return { ok: false, error: 'Study not found.' };
    if (study.arms.length <= 1) return { ok: false, error: 'A study must keep at least 1 arm.' };
    const next = study.arms.filter((a) => a.id !== armId);
    if (next.length === study.arms.length) return { ok: false, error: 'Study arm not found.' };
    study.arms = next;
    study.is_2x2 = this._isTwoByTwo(study.arms);
    this._saveDoc(doc);
    return { ok: true, study };
  }
}

// Compute per-arm pass rates with 95% Wilson CI, 11-check breakdown per arm,
// ineligibility exclusion (Document Expired + Callback / Access Denied),
// and Projected vs Delivered calibration summary for a study.
function summarizeStudy(study, runItems, calibration) {
  if (!study) return null;
  const allRuns = Array.isArray(runItems) ? runItems : [];
  const studyRuns = allRuns.filter((r) => r.study_id === study.id);

  const getReason = (r) => {
    const norm = normalizeIneligibleReason(r.ineligible_reason);
    if (norm) return norm;
    if (r.is_document_expired) return 'document_expired';
    if (r.is_callback_denied) return 'callback_access_denied';
    return '';
  };

  // Empirical Physics-OFF delivered mean pooled across all OFF arms sharing the same clip or clip_band
  const offValsByKey = new Map();
  for (const arm of study.arms) {
    if (arm.physics_mode !== 'off') continue;
    const keys = [arm.clip ? `clip:${arm.clip.toLowerCase()}` : null, arm.clip_band !== 'custom' ? `band:${arm.clip_band}` : null].filter(Boolean);
    const vals = studyRuns
      .filter((r) => r.study_arm === arm.id && !getReason(r) && !r.excluded_from_capture_stats && typeof r.luma_std === 'number' && Number.isFinite(r.luma_std))
      .map((r) => r.luma_std);
    for (const k of keys) {
      if (!offValsByKey.has(k)) offValsByKey.set(k, []);
      offValsByKey.get(k).push(...vals);
    }
  }
  const offBaselineByKey = new Map();
  for (const [k, vals] of offValsByKey.entries()) {
    if (vals.length) {
      offBaselineByKey.set(k, vals.reduce((a, b) => a + b, 0) / vals.length);
    }
  }

  const meanOf = (arr, fn) => {
    const vals = arr.map(fn).filter((v) => typeof v === 'number' && Number.isFinite(v));
    if (!vals.length) return null;
    return Number((vals.reduce((a, b) => a + b, 0) / vals.length).toFixed(3));
  };

  const calibrationSamples = [];
  const validArmIds = new Set(study.arms.map((a) => a.id));
  const armSummaries = study.arms.map((arm) => {
    const runs = studyRuns.filter((r) => r.study_arm === arm.id);
    const docExpired = runs.filter((r) => getReason(r) === 'document_expired');
    const callbackDenied = runs.filter((r) => getReason(r) === 'callback_access_denied');
    const nonIneligible = runs.filter((r) => !getReason(r) && !r.excluded_from_capture_stats);
    const eligible = nonIneligible.filter((r) => r.outcome === 'PASS' || r.outcome === 'FAIL');
    const passN = eligible.filter((r) => r.outcome === 'PASS').length;
    const failN = eligible.filter((r) => r.outcome === 'FAIL').length;
    const wilson = wilsonInterval(passN, eligible.length);

    // 11-check breakdown for this arm across eligible runs with PDFs
    const pdfRuns = eligible.filter((r) => Array.isArray(r.checks));
    const eleven = CANONICAL_CHECKS.map((spec, idx) => {
      let p = 0, f = 0, w = 0, k = 0;
      for (const r of pdfRuns) {
        const hit = r.checks.find((c) => c.id === spec.id);
        if (!hit || (hit.status !== 'PASS' && hit.status !== 'FAIL' && hit.status !== 'WARN')) continue;
        k++;
        if (hit.status === 'PASS') p++;
        else if (hit.status === 'FAIL') f++;
        else if (hit.status === 'WARN') w++;
      }
      return {
        index: idx + 1,
        id: spec.id,
        canonical_name: spec.canonical_name,
        is_primary: spec.is_primary,
        pass_count: p,
        fail_count: f,
        warn_count: w,
        known_count: k,
        rate: k > 0 ? Number((p / k).toFixed(3)) : null,
      };
    });

    // Collect calibration samples (excluding ineligible runs; never self-regressing Physics-OFF arm against its own mean)
    const clipKey = arm.clip ? `clip:${arm.clip.toLowerCase()}` : null;
    const bandKey = arm.clip_band !== 'custom' ? `band:${arm.clip_band}` : null;
    const fallbackAtRest = arm.physics_mode !== 'off'
      ? ((clipKey && offBaselineByKey.has(clipKey))
        ? offBaselineByKey.get(clipKey)
        : ((bandKey && offBaselineByKey.has(bandKey)) ? offBaselineByKey.get(bandKey) : null))
      : null;

    for (const r of nonIneligible) {
      if (typeof r.luma_std !== 'number' || !Number.isFinite(r.luma_std)) continue;
      const atRest = (typeof r.clip_at_rest_luma_std === 'number' && Number.isFinite(r.clip_at_rest_luma_std))
        ? r.clip_at_rest_luma_std
        : fallbackAtRest;
      if (atRest == null) continue;
      const physParts = typeof r.physics === 'string' ? r.physics.split('/') : [];
      const rOrder = (r.grain_order === 1 || r.grain_order === 2) ? r.grain_order : LEVELS.buildGrainOrder(r.build_ver);
      const fl = physParts.length === 5 && physParts[0] !== '-' ? parsePhysicsLevel(physParts[0], rOrder) : arm.physics_levels.phys_flicker;
      const ae = physParts.length === 5 && physParts[1] !== '-' ? parsePhysicsLevel(physParts[1], rOrder) : arm.physics_levels.phys_aeawb;
      calibrationSamples.push({
        label: r.label,
        arm_id: arm.id,
        arm_name: arm.label || arm.name,
        at_rest_luma_std: atRest,
        delivered_luma_std: r.luma_std,
        phys_aeawb: ae,
        phys_flicker: fl,
      });
    }

    const studyGrainOrder = (study && (study.grain_order === 1 || study.grain_order === 2)) ? study.grain_order : 1;
    const armGrain = normalizeGrain(arm.grain, studyGrainOrder === 1 ? 1 : LEVELS.SENSOR_PARITY_DEFAULTS.grain);
    const metricRuns = eligible.length ? eligible : nonIneligible;
    return {
      ...arm,
      label: arm.label || arm.name,
      physics_vector: levelsToVector(arm.physics_levels),
      physics_labels: LEVELS.formatPhysicsLabels(arm.physics_levels),
      grain: armGrain,
      grain_order: studyGrainOrder,
      grain_label: grainLabel(armGrain, studyGrainOrder),
      total_runs: runs.length,
      eligible_n: eligible.length,
      pass_n: passN,
      fail_n: failN,
      doc_expired_excluded: docExpired.length,
      callback_denied_excluded: callbackDenied.length,
      ineligible_excluded: docExpired.length + callbackDenied.length,
      remaining_n: Math.max(0, arm.target_n - eligible.length),
      complete: eligible.length >= arm.target_n,
      wilson,
      mean_luma_std: meanOf(metricRuns, (r) => r.luma_std),
      mean_frame_diff: meanOf(metricRuns, (r) => r.frame_diff_mean),
      mean_near_dup_pct: meanOf(metricRuns, (r) => r.near_dup_pct),
      eleven_checks: eleven,
      runs: runs.map((r) => {
        const reason = getReason(r);
        return {
          label: r.label,
          timestamp: r.timestamp,
          outcome: r.outcome,
          liveness_status: r.liveness_status,
          pdf_checks: r.pdf_checks,
          luma_std: r.luma_std,
          frame_diff_mean: r.frame_diff_mean,
          near_dup_pct: r.near_dup_pct,
          near_dup_text: r.near_dup_text,
          clip_at_rest_luma_std: r.clip_at_rest_luma_std ?? null,
          physics: r.physics,
          grain: r.grain || '-',
          ineligible_reason: reason,
          is_document_expired: reason === 'document_expired',
          is_callback_denied: reason === 'callback_access_denied',
        };
      }),
    };
  });

  const totalEligible = armSummaries.reduce((a, x) => a + x.eligible_n, 0);
  const totalTarget = armSummaries.reduce((a, x) => a + x.target_n, 0);
  const totalRemaining = armSummaries.reduce((a, x) => a + x.remaining_n, 0);
  const completedArms = armSummaries.filter((a) => a.complete).length;
  const totalPass = armSummaries.reduce((a, x) => a + x.pass_n, 0);
  const totalDocExpired = armSummaries.reduce((a, x) => a + x.doc_expired_excluded, 0);
  const totalCallbackDenied = armSummaries.reduce((a, x) => a + x.callback_denied_excluded, 0);
  const overallWilson = wilsonInterval(totalPass, totalEligible);
  const calibrationEval = evaluateCalibration(calibrationSamples, calibration);

  return {
    study,
    exported_at: new Date().toISOString(),
    progress: {
      eligible_n: totalEligible,
      target_n: totalTarget,
      remaining_n: totalRemaining,
      completed_arms: completedArms,
      total_arms: armSummaries.length,
      pass_n: totalPass,
      excluded_doc_expired: totalDocExpired,
      excluded_callback_denied: totalCallbackDenied,
      excluded_total: totalDocExpired + totalCallbackDenied,
      complete: totalTarget > 0 && armSummaries.every((a) => a.complete),
      overall_wilson: overallWilson,
    },
    arms: armSummaries,
    eleven_matrix: CANONICAL_CHECKS.map((spec, idx) => ({
      index: idx + 1,
      id: spec.id,
      canonical_name: spec.canonical_name,
      is_primary: spec.is_primary,
      per_arm: armSummaries.map((a) => a.eleven_checks[idx]),
    })),
    calibration: calibrationEval,
    unassigned_runs: allRuns
      .filter((r) => !r.study_id || (r.study_id === study.id && !validArmIds.has(r.study_arm)))
      .slice(-25)
      .reverse()
      .map((r) => ({
        label: r.label,
        timestamp: r.timestamp,
        outcome: r.outcome,
        luma_std: r.luma_std,
        study_id: r.study_id || '',
        study_arm: r.study_arm || '',
      })),
  };
}

function mdCell(v) {
  return String(v == null ? '—' : v).replace(/\|/g, '/').replace(/\r?\n/g, ' ');
}

function renderStudyMarkdown(summary) {
  if (!summary || !summary.study) return '# Study Summary\n';
  const st = summary.study;
  const p = summary.progress;
  const fmtN = (v, d = 3, suf = '') => (typeof v === 'number' && Number.isFinite(v) ? `${v.toFixed(d)}${suf}` : '—');
  const safeTitle = String(st.name || 'Study Summary').replace(/[\r\n`]+/g, ' ').trim();
  const safeIdStr = String(st.id || 'study').replace(/[\r\n`]+/g, '').trim();
  const studyGrainOrder = (st && (st.grain_order === 1 || st.grain_order === 2)) ? st.grain_order : 1;
  const lines = [
    `# ${safeTitle}`,
    '',
    `- **Study ID:** \`${safeIdStr}\``,
    `- **Exported:** ${summary.exported_at || new Date().toISOString()}`,
    `- **Scale:** 0=${LEVELS.GRADED_LABELS[0]} · 1=${LEVELS.GRADED_LABELS[1]} · 2=${LEVELS.GRADED_LABELS[2]} · 3=${LEVELS.GRADED_LABELS[3]} (grain order v${studyGrainOrder}${studyGrainOrder === 1 ? ', legacy pre-swap' : ''})`,
    `- **Progress:** ${p.eligible_n}/${p.target_n} eligible (${p.completed_arms}/${p.total_arms} arms complete)`,
    `- **Excluded runs:** ${p.excluded_total} total (${p.excluded_doc_expired} Document Expired, ${p.excluded_callback_denied} Callback / Access Denied)`,
    '',
    '## Per-arm results',
    '',
    '| Arm | Clip | Physics (fl/ae/vi/fo/sh) | Grain | Pass (k/N) | 95% Wilson CI | Excluded | Luma Std | Frame-Diff | Near-Dup % |',
    '|---|---|---|---|---:|---|---:|---:|---:|---:|',
  ];

  for (const arm of summary.arms) {
    const w = arm.wilson;
    const passStr = w.n > 0 ? `${Math.round(w.p * 100)}% (${w.k}/${w.n})` : `0/0`;
    const ciStr = w.n > 0 ? `${Math.round(w.low * 100)}%–${Math.round(w.high * 100)}%` : '—';
    const exclParts = [];
    if (arm.doc_expired_excluded) exclParts.push(`${arm.doc_expired_excluded} exp`);
    if (arm.callback_denied_excluded) exclParts.push(`${arm.callback_denied_excluded} cb`);
    const vec = Array.isArray(arm.physics_vector) ? arm.physics_vector : levelsToVector(arm.physics_levels);
    const physLabeled = `\`${vec.join('/')}\` (${LEVELS.formatPhysicsLabels(vec)})`;
    const gOrder = (arm.grain_order === 1 || arm.grain_order === 2) ? arm.grain_order : studyGrainOrder;
    const gLbl = arm.grain_label || grainLabel(arm.grain, gOrder);
    lines.push('| ' + [
      mdCell(arm.label || arm.name),
      mdCell(arm.clip || '—'),
      physLabeled,
      mdCell(`${arm.grain} (${gLbl})`),
      passStr,
      ciStr,
      exclParts.length ? exclParts.join(', ') : '0',
      fmtN(arm.mean_luma_std, 3),
      fmtN(arm.mean_frame_diff, 3),
      fmtN(arm.mean_near_dup_pct, 2, '%'),
    ].join(' | ') + ' |');
  }

  lines.push('', '## 11-check breakdown by arm', '');
  const armHdrs = summary.arms.map((a) => mdCell(a.label || a.name));
  lines.push('| # | Verification Check | ' + armHdrs.join(' | ') + ' |');
  lines.push('|---:|---|' + armHdrs.map(() => '---:').join('|') + '|');
  for (const row of (summary.eleven_matrix || [])) {
    const name = row.is_primary ? `**${mdCell(row.canonical_name)} (PRIMARY)**` : mdCell(row.canonical_name);
    const cells = row.per_arm.map((c) => (c && c.known_count > 0 ? `${c.pass_count}/${c.known_count} (${Math.round(c.rate * 100)}%)` : '—'));
    lines.push(`| ${row.index} | ${name} | ${cells.join(' | ')} |`);
  }

  const cal = summary.calibration || {};
  lines.push('', '## Physics calibration (projected vs delivered)', '');
  const calSrc = cal.calibration && cal.calibration.source === 'delivered_fit' ? 'Delivered Fit' : 'Bench Prior';
  const caveat = cal.small_sample_hint
    ? `Hint only (min active arm n = ${cal.min_active_arm_n || 0} < ${cal.min_samples_per_arm_required || 6}; keep fixed bench table as primary reference).`
    : `Sufficient sample size (>= ${cal.min_samples_per_arm_required || 6} delivered runs per active arm).`;
  lines.push(`- **Active table:** ${calSrc} (active-physics MAE: ${fmtN(cal.overall_mae, 3)})`);
  lines.push(`- **Sample-size status:** ${caveat}`);
  lines.push('');
  if (Array.isArray(cal.per_arm) && cal.per_arm.length > 0) {
    lines.push('| Arm | N | At-Rest Std | Projected Std | Delivered Std | Signed Error | MAE | Rel Error | Status |');
    lines.push('|---|---:|---:|---:|---:|---:|---:|---:|---|');
    for (const a of cal.per_arm) {
      const errS = typeof a.mean_signed_error === 'number' ? `${a.mean_signed_error >= 0 ? '+' : ''}${a.mean_signed_error.toFixed(3)}` : '—';
      lines.push('| ' + [
        mdCell(a.arm_name),
        a.n,
        fmtN(a.mean_at_rest, 3),
        fmtN(a.mean_projected, 3),
        fmtN(a.mean_delivered, 3),
        errS,
        fmtN(a.mae, 3),
        fmtN(a.rel_error_pct, 1, '%'),
        a.large_error ? 'Large Error' : 'In Tolerance',
      ].join(' | ') + ' |');
    }
    lines.push('');
  }
  return lines.join('\n');
}

function ensureSafeDir(dirPath) {
  if (fs.existsSync(dirPath)) {
    const lst = fs.lstatSync(dirPath);
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      throw new Error(`Refusing to write into symlink or non-directory: ${dirPath}`);
    }
    return;
  }
  fs.mkdirSync(dirPath, { recursive: true });
}

function writeFileAtomic(destPath, content) {
  ensureSafeDir(path.dirname(destPath));
  if (fs.existsSync(destPath) && fs.lstatSync(destPath).isSymbolicLink()) {
    throw new Error(`Refusing to overwrite symlink: ${destPath}`);
  }
  const tmpPath = `${destPath}.tmp_${process.pid}_${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmpPath, content, 'utf8');
    fs.renameSync(tmpPath, destPath);
  } catch (err) {
    try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch (_) {}
    throw err;
  }
}

function exportStudySummary(summary, runsDir, exportDir = null) {
  if (!summary || !summary.study) throw new Error('No study summary available to export.');
  const safeId = sanitizeArmId(summary.study.id || summary.study.name || 'study');
  const studiesDir = path.join(runsDir, 'studies');
  const mdName = `${safeId}_summary.md`;
  const jsonName = `${safeId}_summary.json`;
  const mdPath = path.join(studiesDir, mdName);
  const jsonPath = path.join(studiesDir, jsonName);

  const mdContent = renderStudyMarkdown(summary);
  const jsonContent = JSON.stringify(summary, null, 2) + '\n';
  writeFileAtomic(mdPath, mdContent);
  writeFileAtomic(jsonPath, jsonContent);

  let mirroredDir = null;
  let mirrorError = null;
  if (exportDir && path.resolve(exportDir) !== path.resolve(runsDir)) {
    try {
      mirroredDir = path.join(path.resolve(exportDir), 'studies');
      writeFileAtomic(path.join(mirroredDir, mdName), mdContent);
      writeFileAtomic(path.join(mirroredDir, jsonName), jsonContent);
    } catch (e) {
      mirroredDir = null;
      mirrorError = e.message || 'Mirror write failed.';
    }
  }

  return { dir: studiesDir, mdPath, jsonPath, mdName, jsonName, mirroredDir, mirrorError };
}

module.exports = {
  Z95,
  GRAIN_LABELS,
  INELIGIBLE_REASONS,
  normalizeGrain,
  grainLabel,
  normalizeIneligibleReason,
  ineligibleReasonLabel,
  detectCallbackAccessDenied,
  wilsonInterval,
  defaultTwoByTwoStudy,
  ablationFiveArmTemplate,
  StudyStore,
  summarizeStudy,
  renderStudyMarkdown,
  exportStudySummary,
  sanitizeLevels,
  levelsToVector,
};
