'use strict';

// Single source of truth for the graded scale (Off / Low / Medium / High over 0..3)
// across SpecterCam Studio (main process, bench, study, store, CLI, and renderer).
// Scope: the 5 camera-physics controls and film grain. Wiggle & Motion Mode stay untouched.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (typeof root !== 'undefined' && root) {
    root.StudioLevels = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this), function () {
  const GRADED_LABELS = Object.freeze(['Off', 'Low', 'Medium', 'High']);
  // grain_order=2 (iOS 2.9.41+ / Studio v1.8.0+): monotonic 0=Off, 1=Low (0.6x), 2=Medium (1.0x calibrated), 3=High (1.4x)
  // grain_order=1 (legacy pre-swap): 0=Off, 1=Medium (1.0x), 2=Low (0.6x), 3=High (1.4x)
  const GRAIN_ORDER_VERSION = 2;
  const GRAIN_HELP_TEXT = 'Medium is the calibrated level.';

  const PHYSICS_KEYS = Object.freeze([
    'phys_flicker',
    'phys_aeawb',
    'phys_vignette',
    'phys_focus',
    'phys_shutter',
  ]);

  const PHYSICS_META = Object.freeze([
    Object.freeze({ key: 'phys_flicker', label: 'Flicker', short: 'Fl' }),
    Object.freeze({ key: 'phys_aeawb', label: 'AE/AWB', short: 'AE' }),
    Object.freeze({ key: 'phys_vignette', label: 'Vignette', short: 'Vi' }),
    Object.freeze({ key: 'phys_focus', label: 'Focus', short: 'Fo' }),
    Object.freeze({ key: 'phys_shutter', label: 'Shutter', short: 'Sh' }),
  ]);

  // Sensor-parity defaults (measured passing config: physics all Low=1, grain Medium=2)
  const SENSOR_PARITY_DEFAULTS = Object.freeze({
    phys_flicker: 1,
    phys_aeawb: 1,
    phys_vignette: 1,
    phys_focus: 1,
    phys_shutter: 1,
    grain: 2,
    poolguard: 1,
    coltag: 1,
    lowlat: 1,
    mirror: 0,
  });

  // Stock A/B baseline (physics x5 + grain all Off=0)
  const STOCK_BASELINE = Object.freeze({
    phys_flicker: 0,
    phys_aeawb: 0,
    phys_vignette: 0,
    phys_focus: 0,
    phys_shutter: 0,
    grain: 0,
  });

  function clampLevel(raw, fallback = 0) {
    if (raw === null || raw === undefined || raw === '' || raw === '-' || raw === 'def') return fallback;
    const n = Math.round(Number(raw));
    return Number.isFinite(n) ? Math.max(0, Math.min(3, n)) : fallback;
  }

  function parseDeviceLevel(raw, defVal = null) {
    if (raw === null || raw === undefined || raw === '' || raw === '-') return null;
    if (raw === 'def') return defVal;
    const n = Math.round(Number(raw));
    return Number.isFinite(n) ? Math.max(0, Math.min(3, n)) : null;
  }

  function levelLabel(v, { fallback = '—' } = {}) {
    const n = parseDeviceLevel(v, null);
    return n === null ? fallback : GRADED_LABELS[n];
  }

  function grainLabel(v, { grainOrder = GRAIN_ORDER_VERSION, fallback = '—' } = {}) {
    const defVal = grainOrder === 1 ? 1 : 2;
    const n = parseDeviceLevel(v, defVal);
    if (n === null) return fallback;
    if (grainOrder === 1) {
      if (n === 1) return GRADED_LABELS[2];
      if (n === 2) return GRADED_LABELS[1];
    }
    return GRADED_LABELS[n];
  }

  function translateGrain(v, fromOrder = GRAIN_ORDER_VERSION, toOrder = GRAIN_ORDER_VERSION) {
    const n = parseDeviceLevel(v, null);
    if (n === null) return null;
    const f = fromOrder === 1 ? 1 : 2;
    const t = toOrder === 1 ? 1 : 2;
    if (f === t) return n;
    if (n === 1) return 2;
    if (n === 2) return 1;
    return n;
  }

  function formatLevelWithNum(v, { grain = false, grainOrder = GRAIN_ORDER_VERSION } = {}) {
    const defVal = grain ? (grainOrder === 1 ? 1 : 2) : 1;
    const n = parseDeviceLevel(v, defVal);
    if (n === null) return '—';
    const lbl = grain ? grainLabel(n, { grainOrder }) : levelLabel(n);
    return `${n} (${lbl})`;
  }

  function levelsToArray(lv) {
    if (Array.isArray(lv)) {
      return [0, 1, 2, 3, 4].map((i) => clampLevel(lv[i], 0));
    }
    return PHYSICS_KEYS.map((k) => clampLevel(lv && lv[k], 0));
  }

  function formatPhysicsCompact(lv) {
    return levelsToArray(lv).join('/');
  }

  function formatPhysicsLabels(lv) {
    return levelsToArray(lv).map((n) => GRADED_LABELS[n]).join('/');
  }

  function formatPhysicsWithLabels(lv) {
    return `${formatPhysicsCompact(lv)} (${formatPhysicsLabels(lv)})`;
  }

  function formatPhysicsSummary(lv) {
    const arr = levelsToArray(lv);
    return PHYSICS_META.map((m, i) => `${m.label} ${GRADED_LABELS[arr[i]]}`).join(' · ');
  }

  function buildGrainOrder(buildVer) {
    if (!buildVer || buildVer === '-' || buildVer === 'offline') return GRAIN_ORDER_VERSION;
    const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(buildVer).trim());
    if (!m) return GRAIN_ORDER_VERSION;
    const major = Number(m[1]);
    const minor = Number(m[2]);
    const patch = Number(m[3]);
    if (major < 2 || (major === 2 && minor < 9) || (major === 2 && minor === 9 && patch < 41)) {
      return 1;
    }
    return GRAIN_ORDER_VERSION;
  }

  function deviceGrainOrder(device) {
    if (!device) return GRAIN_ORDER_VERSION;
    if (device.grain_order === 1 || device.grain_order === 2) return device.grain_order;
    return buildGrainOrder(device.build_ver);
  }

  function matchesPreset(device) {
    if (!device || !device.online) return null;
    const gOrder = deviceGrainOrder(device);
    const phys = PHYSICS_KEYS.map((k) => parseDeviceLevel(device[k], gOrder === 1 ? 0 : 1));
    const grain = parseDeviceLevel(device.grain, gOrder === 1 ? 1 : 2);
    const isDefaults =
      phys.every((v) => v === 1) &&
      grain === (gOrder === 1 ? 1 : 2) &&
      (device.poolguard === '1' || device.poolguard === 'def') &&
      (device.coltag === '1' || device.coltag === 'def') &&
      (device.lowlat === '1' || device.lowlat === 'def') &&
      (device.mirror === '0' || device.mirror === 'def' || device.mirror === '-');
    if (isDefaults) return 'defaults';
    const isStock = phys.every((v) => v === 0) && grain === 0;
    if (isStock) return 'stock';
    return 'custom';
  }

  return Object.freeze({
    GRADED_LABELS,
    GRAIN_ORDER_VERSION,
    GRAIN_HELP_TEXT,
    PHYSICS_KEYS,
    PHYSICS_META,
    SENSOR_PARITY_DEFAULTS,
    STOCK_BASELINE,
    clampLevel,
    parseDeviceLevel,
    levelLabel,
    grainLabel,
    translateGrain,
    formatLevelWithNum,
    levelsToArray,
    formatPhysicsCompact,
    formatPhysicsLabels,
    formatPhysicsWithLabels,
    formatPhysicsSummary,
    buildGrainOrder,
    deviceGrainOrder,
    matchesPreset,
  });
});
