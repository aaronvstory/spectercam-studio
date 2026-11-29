'use strict';
const fs = require('fs');
const path = require('path');
const bench = require('./bench');

const VIDEO_EXTS = ['.webm', '.mp4', '.mov', '.mkv'];

function resolveUnpacked(p) {
  if (!p) return p;
  const unpacked = p.replace(/app\.asar(?=[\\/]|$)/, 'app.asar.unpacked');
  if (fs.existsSync(unpacked)) return unpacked;
  return p;
}

function fileSig(filePath) {
  if (!filePath) return '';
  try {
    const st = fs.statSync(filePath);
    return `${filePath}:${st.size}:${st.mtimeMs}`;
  } catch (_) {
    return `${filePath}:missing`;
  }
}

function findUserFixture(fixturesDir, stem) {
  if (!fixturesDir || !fs.existsSync(fixturesDir)) return null;
  for (const ext of VIDEO_EXTS) {
    const cand = path.join(fixturesDir, `${stem}${ext}`);
    try {
      if (fs.existsSync(cand) && fs.statSync(cand).isFile()) return cand;
    } catch (_) {}
  }
  return null;
}

function resolveFixtureSpec({ role, customPath, userFixturesDir, bundledPath }) {
  if (customPath) {
    try {
      if (fs.existsSync(customPath) && fs.statSync(customPath).isFile()) {
        return { role, filePath: customPath, source: 'custom' };
      }
    } catch (_) {}
  }
  const userHit = findUserFixture(userFixturesDir, role);
  if (userHit) {
    return { role, filePath: userHit, source: 'user_fixtures' };
  }
  const bundled = resolveUnpacked(bundledPath);
  if (bundled && fs.existsSync(bundled)) {
    return { role, filePath: bundled, source: 'bundled' };
  }
  return { role, filePath: null, source: 'missing' };
}

function loadCache(cachePath) {
  if (!cachePath || !fs.existsSync(cachePath)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (_) {
    return {};
  }
}

function saveCache(cachePath, cacheObj) {
  if (!cachePath) return;
  const tmpPath = `${cachePath}.tmp_${process.pid}_${Date.now()}`;
  try {
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    fs.writeFileSync(tmpPath, JSON.stringify(cacheObj, null, 2), 'utf8');
    fs.renameSync(tmpPath, cachePath);
  } catch (_) {
    try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch (__) {}
  }
}

function isValidCachedMetrics(m) {
  return Boolean(
    m && typeof m === 'object' &&
    typeof m.luma_std === 'number' && Number.isFinite(m.luma_std) &&
    typeof m.frame_diff_mean === 'number' && Number.isFinite(m.frame_diff_mean) &&
    typeof m.near_dup_pct === 'number' && Number.isFinite(m.near_dup_pct) &&
    typeof m.frame_count === 'number' && Number.isFinite(m.frame_count)
  );
}

async function computeOneFixture(spec, cache) {
  if (!spec || !spec.filePath) return null;
  let st;
  try {
    st = fs.statSync(spec.filePath);
  } catch (_) {
    return null;
  }
  const cacheKey = `${spec.role}:${spec.filePath}`;
  const cached = cache[cacheKey];
  if (
    cached &&
    cached.def_version === bench.DELIVERED_METRIC_DEF.version &&
    cached.near_dup_thresh === bench.NEAR_DUP_MAD_THRESH &&
    cached.size === st.size &&
    cached.mtime_ms === st.mtimeMs &&
    isValidCachedMetrics(cached.metrics)
  ) {
    return {
      ...cached.metrics,
      fixture_role: spec.role,
      fixture_file: path.basename(spec.filePath),
      fixture_source: spec.source,
      computed_from_fixture: true,
    };
  }

  const m = await bench.analyzeDeliveredVideoAsync(spec.filePath, { sourceKind: 'fixture' });
  const slim = {
    file: m.file,
    codec: m.codec,
    width: m.width,
    height: m.height,
    fps: m.fps,
    duration_s: m.duration_s,
    bitrate_kbps: m.bitrate_kbps,
    frame_count: m.frame_count,
    luma_mean: m.luma_mean,
    luma_std: m.luma_std,
    frame_diff_mean: m.frame_diff_mean,
    frame_diff_median: m.frame_diff_median,
    near_dup_count: m.near_dup_count,
    near_dup_total: m.near_dup_total,
    near_dup_pct: m.near_dup_pct,
    near_dup_text: m.near_dup_text,
    near_dup_thresh: m.near_dup_thresh,
    band: m.band,
  };
  cache[cacheKey] = {
    def_version: bench.DELIVERED_METRIC_DEF.version,
    near_dup_thresh: bench.NEAR_DUP_MAD_THRESH,
    size: st.size,
    mtime_ms: st.mtimeMs,
    metrics: slim,
  };
  return {
    ...slim,
    fixture_role: spec.role,
    fixture_file: path.basename(spec.filePath),
    fixture_source: spec.source,
    computed_from_fixture: true,
  };
}

class FixtureManager {
  constructor({ userDataDir = null, bundledDir = null } = {}) {
    this.userFixturesDir = userDataDir ? path.join(userDataDir, 'fixtures') : null;
    this.cachePath = userDataDir ? path.join(userDataDir, 'fixtures_cache.json') : null;
    this.bundledDir = bundledDir || path.join(__dirname, '..', 'assets', 'fixtures');
    this._last = null;
    this._inflight = null;
    this._inflightSig = null;
    this._queue = Promise.resolve();
    this._seq = 0;
  }

  resolveSpecs(settings = {}) {
    return {
      accepted: resolveFixtureSpec({
        role: 'accepted_vp8',
        customPath: settings.acceptedFixturePath || '',
        userFixturesDir: this.userFixturesDir,
        bundledPath: path.join(this.bundledDir, 'accepted_vp8.webm'),
      }),
      flagged: resolveFixtureSpec({
        role: 'flagged_h264',
        customPath: settings.flaggedFixturePath || '',
        userFixturesDir: this.userFixturesDir,
        bundledPath: path.join(this.bundledDir, 'flagged_h264.mp4'),
      }),
    };
  }

  async getReferences(settings = {}, { force = false } = {}) {
    const specs = this.resolveSpecs(settings);
    const sig = `${fileSig(specs.accepted.filePath)}|${fileSig(specs.flagged.filePath)}|${bench.DELIVERED_METRIC_DEF.version}`;
    if (!force && this._last && this._last._sig === sig) {
      return this._last.data;
    }
    if (!force && this._inflight && this._inflightSig === sig) {
      return this._inflight;
    }

    const mySeq = ++this._seq;
    const run = this._queue.then(async () => {
      const cache = loadCache(this.cachePath);
      let accepted = null;
      let flagged = null;
      let acceptedError = null;
      let flaggedError = null;
      try {
        accepted = await computeOneFixture(specs.accepted, cache);
      } catch (e) {
        acceptedError = e.message || String(e);
      }
      try {
        flagged = await computeOneFixture(specs.flagged, cache);
      } catch (e) {
        flaggedError = e.message || String(e);
      }
      saveCache(this.cachePath, cache);
      const data = {
        definition: bench.DELIVERED_METRIC_DEF,
        computed_at: new Date().toISOString(),
        accepted,
        flagged,
        errors: {
          accepted: acceptedError,
          flagged: flaggedError,
        },
      };
      if (mySeq === this._seq && !acceptedError && !flaggedError) {
        this._last = { _sig: sig, data };
      }
      return data;
    });

    this._queue = run.catch(() => {});
    this._inflight = run;
    this._inflightSig = sig;
    try {
      return await run;
    } finally {
      if (this._inflight === run) {
        this._inflight = null;
        this._inflightSig = null;
      }
    }
  }
}

module.exports = {
  FixtureManager,
  resolveFixtureSpec,
};
