'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// Initial bench prior measured from nv12_physics.h host unit tests (pre-VP8 native NV12).
// Replaced/refit against delivered-stream luma_std after the first study completes.
const MIN_ARM_SAMPLES_FOR_FIT = 6;
const DEFAULT_BENCH_CAL = Object.freeze({
  version: 1,
  source: 'bench_nv12_physics',
  aeawb_std: Object.freeze([0, 0.615, 1.600, 2.579]),
  flicker_std: Object.freeze([0, 1.120, 2.630, 4.050]),
  fitted_at: null,
  sample_count: 0,
  before_mae: null,
  after_mae: null,
  scale_factor: 1.0,
});

function isFin(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function sanitizeCurve(arr, fallback) {
  if (!Array.isArray(arr) || arr.length !== 4) return [...fallback];
  const out = [0, 0, 0, 0];
  for (let i = 1; i <= 3; i++) {
    const v = Number(arr[i]);
    out[i] = Number.isFinite(v) ? Number(clamp(v, 0.05, 6.0).toFixed(3)) : fallback[i];
  }
  // Enforce monotonic non-decreasing levels L1 <= L2 <= L3
  if (out[2] < out[1]) out[2] = out[1];
  if (out[3] < out[2]) out[3] = out[2];
  return out;
}

function normalizeCalibration(raw) {
  if (!raw || typeof raw !== 'object') {
    return {
      ...DEFAULT_BENCH_CAL,
      aeawb_std: [...DEFAULT_BENCH_CAL.aeawb_std],
      flicker_std: [...DEFAULT_BENCH_CAL.flicker_std],
    };
  }
  return {
    version: 1,
    source: raw.source === 'delivered_fit' ? 'delivered_fit' : 'bench_nv12_physics',
    aeawb_std: sanitizeCurve(raw.aeawb_std, DEFAULT_BENCH_CAL.aeawb_std),
    flicker_std: sanitizeCurve(raw.flicker_std, DEFAULT_BENCH_CAL.flicker_std),
    fitted_at: typeof raw.fitted_at === 'string' ? raw.fitted_at : null,
    sample_count: Number.isFinite(raw.sample_count) ? raw.sample_count : 0,
    before_mae: isFin(raw.before_mae) ? Number(raw.before_mae.toFixed(3)) : null,
    after_mae: isFin(raw.after_mae) ? Number(raw.after_mae.toFixed(3)) : null,
    scale_factor: isFin(raw.scale_factor) ? Number(raw.scale_factor.toFixed(3)) : 1.0,
  };
}

function projectDeliveredLumaStd(atRestStd, levels = {}, cal = null) {
  const c = normalizeCalibration(cal);
  const lv = levels && typeof levels === 'object' ? levels : {};
  const base = isFin(atRestStd) ? Math.max(0, atRestStd) : 0;
  const ae = clamp(Math.round(Number(lv.phys_aeawb) || 0), 0, 3);
  const fl = clamp(Math.round(Number(lv.phys_flicker) || 0), 0, 3);
  const aeStd = c.aeawb_std[ae] || 0;
  const flStd = c.flicker_std[fl] || 0;
  return Number(Math.sqrt(base * base + aeStd * aeStd + flStd * flStd).toFixed(3));
}

// Compare projected vs delivered luma_std across study runs (grouped by arm and overall).
// Each sample needs { arm_id, arm_name, at_rest_luma_std, delivered_luma_std, phys_aeawb, phys_flicker }.
function evaluateCalibration(samples, cal = null) {
  const c = normalizeCalibration(cal);
  const valid = (Array.isArray(samples) ? samples : []).filter((s) =>
    s && isFin(s.at_rest_luma_std) && isFin(s.delivered_luma_std)
  );

  const byArm = new Map();
  let sumErr = 0;
  let sumAbsErr = 0;
  let sumDeliv = 0;
  const evaluated = [];

  for (const s of valid) {
    const ae = clamp(Math.round(Number(s.phys_aeawb) || 0), 0, 3);
    const fl = clamp(Math.round(Number(s.phys_flicker) || 0), 0, 3);
    const proj = projectDeliveredLumaStd(s.at_rest_luma_std, { phys_aeawb: ae, phys_flicker: fl }, c);
    const err = Number((s.delivered_luma_std - proj).toFixed(3));
    const absErr = Math.abs(err);

    sumErr += err;
    sumAbsErr += absErr;
    sumDeliv += s.delivered_luma_std;

    const row = {
      label: s.label || '',
      arm_id: s.arm_id || 'unassigned',
      arm_name: s.arm_name || s.arm_id || 'Unassigned',
      phys_aeawb: ae,
      phys_flicker: fl,
      at_rest_luma_std: Number(s.at_rest_luma_std.toFixed(3)),
      projected_luma_std: proj,
      delivered_luma_std: Number(s.delivered_luma_std.toFixed(3)),
      signed_error: err,
      abs_error: Number(absErr.toFixed(3)),
    };
    evaluated.push(row);

    const k = row.arm_id;
    if (!byArm.has(k)) {
      byArm.set(k, { arm_id: k, arm_name: row.arm_name, rows: [] });
    }
    byArm.get(k).rows.push(row);
  }

  const meanOf = (arr, fn) => (arr.length ? Number((arr.reduce((a, x) => a + fn(x), 0) / arr.length).toFixed(3)) : null);
  const perArm = [...byArm.values()].map((g) => {
    const mae = meanOf(g.rows, (r) => r.abs_error);
    const meanDeliv = meanOf(g.rows, (r) => r.delivered_luma_std);
    const relPct = (mae !== null && meanDeliv !== null && meanDeliv > 0.05)
      ? Number(((mae / meanDeliv) * 100).toFixed(1))
      : null;
    const large = g.rows.length >= 1 && (mae >= 0.40 || (relPct !== null && relPct >= 25.0));
    return {
      arm_id: g.arm_id,
      arm_name: g.arm_name,
      n: g.rows.length,
      mean_at_rest: meanOf(g.rows, (r) => r.at_rest_luma_std),
      mean_projected: meanOf(g.rows, (r) => r.projected_luma_std),
      mean_delivered: meanDeliv,
      mean_signed_error: meanOf(g.rows, (r) => r.signed_error),
      mae,
      rel_error_pct: relPct,
      large_error: large,
    };
  });

  const n = evaluated.length;
  const activePhysicsSamples = evaluated.filter((r) => r.phys_aeawb > 0 || r.phys_flicker > 0);
  // Compute headline MAE & refit trigger over active-physics samples so Physics-OFF runs (zero added error)
  // do not dilute real bench-vs-delivered attenuation error.
  const metricSet = activePhysicsSamples.length > 0 ? activePhysicsSamples : evaluated;
  const mN = metricSet.length;
  const overallMae = mN > 0 ? Number((metricSet.reduce((a, r) => a + r.abs_error, 0) / mN).toFixed(3)) : null;
  const overallSigned = mN > 0 ? Number((metricSet.reduce((a, r) => a + r.signed_error, 0) / mN).toFixed(3)) : null;
  const overallDeliv = mN > 0 ? Number((metricSet.reduce((a, r) => a + r.delivered_luma_std, 0) / mN).toFixed(3)) : null;
  const overallRelPct = (overallMae !== null && overallDeliv !== null && overallDeliv > 0.05)
    ? Number(((overallMae / overallDeliv) * 100).toFixed(1))
    : null;
  const anyActiveArmLarge = perArm.some((a) =>
    a.large_error && activePhysicsSamples.some((r) => r.arm_id === a.arm_id)
  );
  // Count ONLY active-physics samples per arm so Physics-OFF rows never inflate the >=6/arm guardrail
  const activeCountByArm = new Map();
  for (const r of activePhysicsSamples) {
    activeCountByArm.set(r.arm_id, (activeCountByArm.get(r.arm_id) || 0) + 1);
  }
  const activeArmCounts = [...activeCountByArm.values()];
  const minActiveArmN = activeArmCounts.length > 0 ? Math.min(...activeArmCounts) : 0;
  const sufficientForPrimaryFit = Boolean(activeArmCounts.length > 0 && minActiveArmN >= MIN_ARM_SAMPLES_FOR_FIT);
  const refitRecommended = Boolean(
    activePhysicsSamples.length >= 2 &&
    (anyActiveArmLarge || (overallMae !== null && overallMae >= 0.40) || (overallRelPct !== null && overallRelPct >= 25.0))
  );

  return {
    calibration: c,
    total_samples: n,
    active_physics_samples: activePhysicsSamples.length,
    min_active_arm_n: minActiveArmN,
    min_samples_per_arm_required: MIN_ARM_SAMPLES_FOR_FIT,
    sufficient_for_primary_fit: sufficientForPrimaryFit,
    small_sample_hint: !sufficientForPrimaryFit,
    overall_mae: overallMae,
    overall_signed_error: overallSigned,
    overall_rel_error_pct: overallRelPct,
    refit_recommended: refitRecommended,
    per_arm: perArm,
    samples: evaluated,
  };
}

// Weighted Pool Adjacent Violators (isotonic non-decreasing projection) for levels 1..3
function isotonicLevels(vals, weights) {
  const blocks = [1, 2, 3].map((i) => ({
    idx: [i],
    w: Math.max(0.1, weights[i] || 0.1),
    v: vals[i],
  }));
  let pos = 0;
  while (pos < blocks.length - 1) {
    if (blocks[pos].v > blocks[pos + 1].v) {
      const a = blocks[pos], b = blocks[pos + 1];
      const w = a.w + b.w;
      const v = (a.v * a.w + b.v * b.w) / w;
      blocks.splice(pos, 2, { idx: [...a.idx, ...b.idx], w, v });
      if (pos > 0) pos--;
    } else {
      pos++;
    }
  }
  const out = [0, 0, 0, 0];
  for (const bl of blocks) {
    for (const i of bl.idx) out[i] = bl.v;
  }
  return out;
}

// Refit AE/AWB and Flicker delivered-stream Y-std tables from observed delivered runs.
// Always fits against DEFAULT_BENCH_CAL prior so repeated refits remain idempotent.
// Step 1 fits a global delivered/bench attenuation scale (smooth extrapolation to unobserved levels);
// Step 2 refines observed levels with unbiased ridge coordinate descent + isotonic projection.
function refitCalibrationFromSamples(samples, baseCal = null) {
  const prior = normalizeCalibration(baseCal || DEFAULT_BENCH_CAL);
  const benchPrior = normalizeCalibration(DEFAULT_BENCH_CAL);
  const valid = (Array.isArray(samples) ? samples : []).filter((s) =>
    s &&
    isFin(s.at_rest_luma_std) &&
    isFin(s.delivered_luma_std) &&
    ((Math.round(Number(s.phys_aeawb) || 0) > 0) || (Math.round(Number(s.phys_flicker) || 0) > 0))
  );
  if (valid.length < 1) {
    return { ok: false, error: 'Need at least 1 delivered run with AE/AWB or Flicker enabled to refit the table.' };
  }

  const beforeEval = evaluateCalibration(valid, prior);

  // Step 1: fit global delivered/bench scale k minimizing sum (k^2 * benchAddedVar - obsAddedVar)^2
  let num = 0;
  let den = 0;
  const aeCnt = [0, 0, 0, 0];
  const flCnt = [0, 0, 0, 0];
  const parsed = valid.map((s) => {
    const ae = clamp(Math.round(Number(s.phys_aeawb) || 0), 0, 3);
    const fl = clamp(Math.round(Number(s.phys_flicker) || 0), 0, 3);
    const atRest = Math.max(0, s.at_rest_luma_std);
    const deliv = Math.max(0, s.delivered_luma_std);
    const bVar = benchPrior.aeawb_std[ae] ** 2 + benchPrior.flicker_std[fl] ** 2;
    const obsVar = Math.max(0.0025, deliv ** 2 - atRest ** 2);
    if (ae > 0) aeCnt[ae]++;
    if (fl > 0) flCnt[fl]++;
    if (bVar > 1e-6) {
      num += bVar * obsVar;
      den += bVar * bVar;
    }
    return { ae, fl, atRest, deliv, obsVar };
  });

  const k2 = den > 1e-6 ? clamp(num / den, 0.04, 4.0) : 1.0;
  const scaleFactor = Math.sqrt(k2);

  // Initialize variance parameters v_ae[1..3], v_fl[1..3] from scaled bench prior
  let vAe = [0, 1, 2, 3].map((i) => (i === 0 ? 0 : (benchPrior.aeawb_std[i] * scaleFactor) ** 2));
  let vFl = [0, 1, 2, 3].map((i) => (i === 0 ? 0 : (benchPrior.flicker_std[i] * scaleFactor) ** 2));
  const priorVAe = [...vAe];
  const priorVFl = [...vFl];

  // Step 2: unbiased coordinate descent on observed levels with ridge lambda=0.15 toward scaled prior
  const lambda = 0.15;
  for (let iter = 0; iter < 40; iter++) {
    for (let lv = 1; lv <= 3; lv++) {
      let sResid = 0;
      let cnt = 0;
      for (const p of parsed) {
        if (p.ae === lv) {
          sResid += (p.obsVar - vFl[p.fl]);
          cnt++;
        }
      }
      if (cnt > 0) {
        vAe[lv] = clamp((sResid + lambda * priorVAe[lv]) / (cnt + lambda), 0.0025, 36.0);
      }
    }
    for (let lv = 1; lv <= 3; lv++) {
      let sResid = 0;
      let cnt = 0;
      for (const p of parsed) {
        if (p.fl === lv) {
          sResid += (p.obsVar - vAe[p.ae]);
          cnt++;
        }
      }
      if (cnt > 0) {
        vFl[lv] = clamp((sResid + lambda * priorVFl[lv]) / (cnt + lambda), 0.0025, 36.0);
      }
    }
    vAe = isotonicLevels(vAe, aeCnt.map((c) => c + lambda));
    vFl = isotonicLevels(vFl, flCnt.map((c) => c + lambda));
  }

  const nextAe = sanitizeCurve([0, Math.sqrt(vAe[1]), Math.sqrt(vAe[2]), Math.sqrt(vAe[3])], benchPrior.aeawb_std);
  const nextFl = sanitizeCurve([0, Math.sqrt(vFl[1]), Math.sqrt(vFl[2]), Math.sqrt(vFl[3])], benchPrior.flicker_std);

  const candidate = normalizeCalibration({
    source: 'delivered_fit',
    aeawb_std: nextAe,
    flicker_std: nextFl,
    fitted_at: new Date().toISOString(),
    sample_count: valid.length,
    scale_factor: scaleFactor,
  });
  const afterEval = evaluateCalibration(valid, candidate);
  candidate.before_mae = beforeEval.overall_mae;
  candidate.after_mae = afterEval.overall_mae;

  return {
    ok: true,
    calibration: candidate,
    before_mae: beforeEval.overall_mae,
    after_mae: afterEval.overall_mae,
    scale_factor: Number(scaleFactor.toFixed(3)),
    sample_count: valid.length,
  };
}

class CalibrationStore {
  constructor(userDataDir) {
    this.filePath = userDataDir ? path.join(userDataDir, 'physics_calibration.json') : null;
  }

  load() {
    if (!this.filePath || !fs.existsSync(this.filePath)) {
      return normalizeCalibration(DEFAULT_BENCH_CAL);
    }
    try {
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      return normalizeCalibration(raw);
    } catch (_) {
      return normalizeCalibration(DEFAULT_BENCH_CAL);
    }
  }

  save(cal) {
    const norm = normalizeCalibration(cal);
    if (!this.filePath) return norm;
    const tmpPath = `${this.filePath}.tmp_${process.pid}_${crypto.randomBytes(4).toString('hex')}`;
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      fs.writeFileSync(tmpPath, JSON.stringify(norm, null, 2) + '\n', 'utf8');
      fs.renameSync(tmpPath, this.filePath);
    } catch (err) {
      try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch (_) {}
      throw err;
    }
    return norm;
  }

  reset() {
    if (this.filePath && fs.existsSync(this.filePath)) {
      try { fs.unlinkSync(this.filePath); } catch (_) {}
    }
    return normalizeCalibration(DEFAULT_BENCH_CAL);
  }
}

module.exports = {
  DEFAULT_BENCH_CAL,
  normalizeCalibration,
  projectDeliveredLumaStd,
  evaluateCalibration,
  refitCalibrationFromSamples,
  CalibrationStore,
};
