'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { CANONICAL_CHECKS } = require('./pdf_parser');
const { evaluateCalibration } = require('./calibration');

const Z95 = 1.959963984540054;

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

function defaultTwoByTwoStudy() {
  return {
    id: 'study_2x2_band_x_physics',
    name: '2×2 Study: Clip Band × Physics',
    description: 'First controlled study: clip band (below / in-band) × camera physics (off / on), 3 capture-eligible sessions per cell.',
    created_at: new Date().toISOString(),
    is_2x2: true,
    arms: [
      {
        id: 'below_phys_off',
        name: 'Below-Band × Physics OFF',
        clip_band: 'below',
        physics_mode: 'off',
        target_n: 3,
        physics_levels: { phys_flicker: 0, phys_aeawb: 0, phys_vignette: 0, phys_focus: 0, phys_shutter: 0 },
        notes: 'Below-band clip (luma_std < 1.4 or near_dup > 2%) with all 5 Camera Physics toggles OFF.',
      },
      {
        id: 'below_phys_on',
        name: 'Below-Band × Physics ON',
        clip_band: 'below',
        physics_mode: 'on',
        target_n: 3,
        physics_levels: { phys_flicker: 1, phys_aeawb: 3, phys_vignette: 1, phys_focus: 2, phys_shutter: 1 },
        notes: 'Same below-band clip with recommended Camera Physics set applied.',
      },
      {
        id: 'inband_phys_off',
        name: 'In-Band × Physics OFF',
        clip_band: 'inband',
        physics_mode: 'off',
        target_n: 3,
        physics_levels: { phys_flicker: 0, phys_aeawb: 0, phys_vignette: 0, phys_focus: 0, phys_shutter: 0 },
        notes: 'In-band clip (luma_std >= 1.4, near_dup <= 2%) with all 5 Camera Physics toggles OFF.',
      },
      {
        id: 'inband_phys_on',
        name: 'In-Band × Physics ON',
        clip_band: 'inband',
        physics_mode: 'on',
        target_n: 3,
        physics_levels: { phys_flicker: 0, phys_aeawb: 1, phys_vignette: 1, phys_focus: 1, phys_shutter: 1 },
        notes: 'Same in-band clip with Camera Physics enabled.',
      },
    ],
  };
}

function sanitizeArmId(raw) {
  const s = String(raw || '').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 32);
  return s || `arm_${Date.now().toString(36)}`;
}

function sanitizeLevels(lv) {
  const src = lv && typeof lv === 'object' ? lv : {};
  const cl = (v) => {
    const n = Math.round(Number(v) || 0);
    return Math.max(0, Math.min(3, n));
  };
  return {
    phys_flicker: cl(src.phys_flicker),
    phys_aeawb: cl(src.phys_aeawb),
    phys_vignette: cl(src.phys_vignette),
    phys_focus: cl(src.phys_focus),
    phys_shutter: cl(src.phys_shutter),
  };
}

function parsePhysicsLevel(v) {
  if (v === null || v === undefined || v === '' || v === '-' || v === 'def') return 0;
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.max(0, Math.min(3, n)) : 0;
}

class StudyStore {
  constructor(userDataDir) {
    this.filePath = userDataDir ? path.join(userDataDir, 'studies.json') : null;
  }

  _loadDoc() {
    if (this.filePath && fs.existsSync(this.filePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
        if (parsed && Array.isArray(parsed.studies) && parsed.studies.length > 0) {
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

  _isTwoByTwo(arms) {
    return Array.isArray(arms) && arms.length === 4 &&
      arms.some((a) => a.clip_band === 'below' && a.physics_mode === 'off') &&
      arms.some((a) => a.clip_band === 'below' && a.physics_mode === 'on') &&
      arms.some((a) => a.clip_band === 'inband' && a.physics_mode === 'off') &&
      arms.some((a) => a.clip_band === 'inband' && a.physics_mode === 'on');
  }

  createStudy({ name, description = '', arms = null } = {}) {
    const doc = this._loadDoc();
    const id = `study_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    const rawArms = Array.isArray(arms)
      ? arms.filter((a) => a && typeof a === 'object').slice(0, 24)
      : [];
    const seenIds = new Set();
    const cleanArms = rawArms.length > 0
      ? rawArms.map((a, idx) => {
          const baseId = sanitizeArmId(a.id || a.name || `arm_${idx + 1}`);
          let armId = baseId;
          let suf = 2;
          while (seenIds.has(armId)) armId = `${baseId.slice(0, 27)}_${suf++}`;
          seenIds.add(armId);
          return {
            id: armId,
            name: String(a.name || `Arm ${idx + 1}`).trim().slice(0, 64),
            clip_band: a.clip_band === 'below' ? 'below' : (a.clip_band === 'inband' ? 'inband' : 'custom'),
            physics_mode: a.physics_mode === 'off' ? 'off' : 'on',
            target_n: Math.max(1, Math.min(50, Math.round(Number(a.target_n) || 3))),
            physics_levels: sanitizeLevels(a.physics_levels),
            notes: String(a.notes || '').slice(0, 240),
          };
        })
      : defaultTwoByTwoStudy().arms;
    const study = {
      id,
      name: String(name || 'New Study').trim().slice(0, 80),
      description: String(description || '').trim().slice(0, 240),
      created_at: new Date().toISOString(),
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
    if (patch.name !== undefined) arm.name = String(patch.name).trim().slice(0, 64) || arm.name;
    if (patch.target_n !== undefined) arm.target_n = Math.max(1, Math.min(50, Math.round(Number(patch.target_n) || arm.target_n)));
    if (patch.physics_levels !== undefined) arm.physics_levels = sanitizeLevels(patch.physics_levels);
    if (patch.notes !== undefined) arm.notes = String(patch.notes).slice(0, 240);
    study.is_2x2 = this._isTwoByTwo(study.arms);
    this._saveDoc(doc);
    return arm;
  }

  addArm(studyId, armSpec = {}) {
    const doc = this._loadDoc();
    const study = doc.studies.find((s) => s.id === (studyId || doc.active_study_id));
    if (!study) return null;
    const baseId = sanitizeArmId(armSpec.id || armSpec.name);
    let id = baseId;
    let suf = 2;
    while (study.arms.some((a) => a.id === id)) id = `${baseId.slice(0, 27)}_${suf++}`;
    const arm = {
      id,
      name: String(armSpec.name || id).trim().slice(0, 64),
      clip_band: armSpec.clip_band === 'below' ? 'below' : (armSpec.clip_band === 'inband' ? 'inband' : 'custom'),
      physics_mode: armSpec.physics_mode === 'off' ? 'off' : 'on',
      target_n: Math.max(1, Math.min(50, Math.round(Number(armSpec.target_n) || 3))),
      physics_levels: sanitizeLevels(armSpec.physics_levels),
      notes: String(armSpec.notes || '').slice(0, 240),
    };
    study.arms.push(arm);
    study.is_2x2 = this._isTwoByTwo(study.arms);
    this._saveDoc(doc);
    return arm;
  }
}

// Compute per-arm pass rates with 95% Wilson CI, 11-check breakdown per arm,
// and Projected vs Delivered calibration summary for a study.
function summarizeStudy(study, runItems, calibration) {
  if (!study) return null;
  const allRuns = Array.isArray(runItems) ? runItems : [];
  const studyRuns = allRuns.filter((r) => r.study_id === study.id);

  // Empirical Physics-OFF delivered mean per clip_band (fallback at-rest baseline when clip_at_rest_luma_std was not logged)
  const offBaselineByBand = new Map();
  for (const band of ['below', 'inband', 'custom']) {
    const offArms = new Set(study.arms.filter((a) => a.clip_band === band && a.physics_mode === 'off').map((a) => a.id));
    const vals = studyRuns
      .filter((r) => offArms.has(r.study_arm) && typeof r.luma_std === 'number' && Number.isFinite(r.luma_std))
      .map((r) => r.luma_std);
    if (vals.length) {
      offBaselineByBand.set(band, vals.reduce((a, b) => a + b, 0) / vals.length);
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
    const docExpired = runs.filter((r) => r.is_document_expired);
    const nonExpired = runs.filter((r) => !r.is_document_expired && !r.excluded_from_capture_stats);
    const eligible = nonExpired.filter((r) => r.outcome === 'PASS' || r.outcome === 'FAIL');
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

    // Collect calibration samples (delivered luma_std vs at-rest luma_std + physics levels)
    // Exclude Document Expired runs and never self-regress a Physics-OFF arm against its own mean.
    const fallbackAtRest = (arm.physics_mode !== 'off' && offBaselineByBand.has(arm.clip_band))
      ? offBaselineByBand.get(arm.clip_band)
      : null;
    for (const r of nonExpired) {
      if (typeof r.luma_std !== 'number' || !Number.isFinite(r.luma_std)) continue;
      const atRest = (typeof r.clip_at_rest_luma_std === 'number' && Number.isFinite(r.clip_at_rest_luma_std))
        ? r.clip_at_rest_luma_std
        : fallbackAtRest;
      if (atRest == null) continue;
      const physParts = typeof r.physics === 'string' ? r.physics.split('/') : [];
      const fl = physParts.length === 5 && physParts[0] !== '-' ? parsePhysicsLevel(physParts[0]) : arm.physics_levels.phys_flicker;
      const ae = physParts.length === 5 && physParts[1] !== '-' ? parsePhysicsLevel(physParts[1]) : arm.physics_levels.phys_aeawb;
      calibrationSamples.push({
        label: r.label,
        arm_id: arm.id,
        arm_name: arm.name,
        at_rest_luma_std: atRest,
        delivered_luma_std: r.luma_std,
        phys_aeawb: ae,
        phys_flicker: fl,
      });
    }

    const metricRuns = eligible.length ? eligible : nonExpired;
    return {
      ...arm,
      total_runs: runs.length,
      eligible_n: eligible.length,
      pass_n: passN,
      fail_n: failN,
      doc_expired_excluded: docExpired.length,
      remaining_n: Math.max(0, arm.target_n - eligible.length),
      complete: eligible.length >= arm.target_n,
      wilson,
      mean_luma_std: meanOf(metricRuns, (r) => r.luma_std),
      mean_frame_diff: meanOf(metricRuns, (r) => r.frame_diff_mean),
      mean_near_dup_pct: meanOf(metricRuns, (r) => r.near_dup_pct),
      eleven_checks: eleven,
      runs: runs.map((r) => ({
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
        is_document_expired: r.is_document_expired,
      })),
    };
  });

  const totalEligible = armSummaries.reduce((a, x) => a + x.eligible_n, 0);
  const totalTarget = armSummaries.reduce((a, x) => a + x.target_n, 0);
  const totalRemaining = armSummaries.reduce((a, x) => a + x.remaining_n, 0);
  const completedArms = armSummaries.filter((a) => a.complete).length;
  const totalPass = armSummaries.reduce((a, x) => a + x.pass_n, 0);
  const totalExcluded = armSummaries.reduce((a, x) => a + x.doc_expired_excluded, 0);
  const overallWilson = wilsonInterval(totalPass, totalEligible);
  const calibrationEval = evaluateCalibration(calibrationSamples, calibration);

  return {
    study,
    progress: {
      eligible_n: totalEligible,
      target_n: totalTarget,
      remaining_n: totalRemaining,
      completed_arms: completedArms,
      total_arms: armSummaries.length,
      pass_n: totalPass,
      excluded_doc_expired: totalExcluded,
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

module.exports = {
  Z95,
  wilsonInterval,
  defaultTwoByTwoStudy,
  StudyStore,
  summarizeStudy,
  sanitizeLevels,
};
