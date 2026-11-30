'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, spawn, execFile } = require('child_process');
const { DEFAULT_BENCH_CAL, normalizeCalibration, projectDeliveredLumaStd } = require('./calibration');
const LEVELS = require('./levels');

const NEAR_DUP_MAD_THRESH = 0.15;
const DELIVERED_METRIC_DEF = Object.freeze({
  version: 'yuv420p-ydif-0.15',
  luma_plane: 'yuv420p native Y (no range scaling)',
  near_dup_thresh: NEAR_DUP_MAD_THRESH,
  formula: 'luma_std=pstdev(YAVG), frame_diff=mean(YDIF), near_dup=frac(YDIF<0.15)',
});
const MAX_VIDEO_BYTES = 512 * 1024 * 1024;
const MAX_VIDEO_PIXELS = 3840 * 2160;
const MAX_VIDEO_FRAMES = 18000;

let ffmpegStaticPath = null;
try {
  ffmpegStaticPath = require('ffmpeg-static');
} catch (_) {
  ffmpegStaticPath = null;
}

function getFfmpegPath() {
  if (ffmpegStaticPath) {
    const unpacked = ffmpegStaticPath.replace('app.asar', 'app.asar.unpacked');
    if (fs.existsSync(unpacked)) return unpacked;
    if (fs.existsSync(ffmpegStaticPath)) return ffmpegStaticPath;
  }
  return process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
}

const PRIM_MAP = { 0: 'none', 1: 'ITU_R_709_2', 2: 'SMPTE_C', 3: 'P3_D65', 4: 'ITU_R_2020', 99: 'other' };
const XFER_MAP = { 0: 'none', 1: 'ITU_R_709_2', 2: 'sRGB', 3: 'HLG', 4: 'PQ', 99: 'other' };
const MTX_MAP  = { 0: 'none', 1: 'ITU_R_709_2', 2: 'ITU_R_601_4', 3: 'ITU_R_2020', 99: 'other' };

const VP8_PROFILES = {
  ingest: {
    id: 'ingest',
    label: 'Ingest (480×640 @ 30, 936k, 155 frames)',
    shortLabel: 'Ingest 480×640@30 · 936k',
    width: 480,
    height: 640,
    fps: 30,
    bitrate: '936k',
    frames: 155,
  },
  legacy: {
    id: 'legacy',
    label: 'Legacy (640×480 @ 15, 1000k, 60 frames)',
    shortLabel: 'Legacy 640×480@15 · 1000k',
    width: 640,
    height: 480,
    fps: 15,
    bitrate: '1000k',
    frames: 60,
  },
};

function resolveVp8Profile(opts = {}, frames = null) {
  const reqProfile = typeof opts.profile === 'string' ? opts.profile.toLowerCase() : '';
  if (reqProfile === 'ingest' || reqProfile === 'legacy') {
    const p = VP8_PROFILES[reqProfile];
    let targetSize = opts.targetSize || null;
    if (!targetSize && Array.isArray(frames) && frames.length) {
      const exact = frames.some((f) => f.w === p.width && f.h === p.height);
      if (exact) targetSize = [p.width, p.height];
    }
    return {
      profile: p.id,
      profileLabel: p.label,
      bitrate: opts.bitrate || p.bitrate,
      fps: opts.fps > 0 ? opts.fps : p.fps,
      maxFrames: opts.maxFrames > 0 ? opts.maxFrames : p.frames,
      targetSize,
    };
  }
  // Auto-detect profile from frame geometry & cadence when not explicitly pinned
  if (reqProfile === 'auto' && Array.isArray(frames) && frames.length) {
    const matched = selectGeometry(frames, opts.targetSize || null);
    if (matched.length) {
      const f0 = matched[0];
      const dpts = [];
      for (let i = 1; i < matched.length; i++) {
        if (matched[i].pts_ns > matched[i - 1].pts_ns && matched[i - 1].pts_ns > 0) {
          dpts.push((matched[i].pts_ns - matched[i - 1].pts_ns) / 1e6);
        }
      }
      const autoFps = dpts.length ? Math.round(1000 / Math.max(1, median(dpts))) : 0;
      const isIngest = (f0.w === 480 && f0.h === 640) || autoFps >= 24 || matched.length >= 100;
      const p = isIngest ? VP8_PROFILES.ingest : VP8_PROFILES.legacy;
      return {
        profile: p.id,
        profileLabel: p.label,
        bitrate: opts.bitrate || p.bitrate,
        fps: opts.fps > 0 ? opts.fps : p.fps,
        maxFrames: opts.maxFrames > 0 ? opts.maxFrames : p.frames,
        targetSize: opts.targetSize || [f0.w, f0.h],
      };
    }
  }
  return {
    profile: opts.bitrate === '936k' ? 'ingest' : 'legacy',
    profileLabel: opts.bitrate === '936k' ? VP8_PROFILES.ingest.label : VP8_PROFILES.legacy.label,
    bitrate: opts.bitrate || '1000k',
    fps: opts.fps || 0,
    maxFrames: opts.maxFrames || 0,
    targetSize: opts.targetSize || null,
  };
}

function fourccStr(v) {
  const chars = [ (v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff ];
  return chars.map(c => (c >= 32 && c < 127 ? String.fromCharCode(c) : '?')).join('');
}

function median(arr) {
  if (!arr.length) return 0;
  const s = Float64Array.from(arr).sort();
  const mid = s.length >> 1;
  return (s.length & 1) ? s[mid] : 0.5 * (s[mid - 1] + s[mid]);
}

function mean(arr) {
  if (!arr.length) return 0;
  let sum = 0;
  for (let i = 0; i < arr.length; i++) sum += arr[i];
  return sum / arr.length;
}

function stddev(arr, mu) {
  if (!arr.length) return 0;
  const m = mu !== undefined ? mu : mean(arr);
  let acc = 0;
  for (let i = 0; i < arr.length; i++) {
    const d = arr[i] - m;
    acc += d * d;
  }
  return Math.sqrt(acc / arr.length);
}

function percentile(arr, p) {
  if (!arr.length) return 0;
  const s = Float64Array.from(arr).sort();
  const idx = (p / 100) * (s.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return s[lo];
  return s[lo] + (s[hi] - s[lo]) * (idx - lo);
}

function corrcoef(a, b) {
  const n = Math.min(a.length, b.length);
  if (n < 2) return NaN;
  let ma = 0, mb = 0;
  for (let i = 0; i < n; i++) { ma += a[i]; mb += b[i]; }
  ma /= n; mb /= n;
  let num = 0, da = 0, db = 0;
  for (let i = 0; i < n; i++) {
    const xa = a[i] - ma, xb = b[i] - mb;
    num += xa * xb;
    da += xa * xa;
    db += xb * xb;
  }
  const den = Math.sqrt(da * db);
  return den > 1e-12 ? (num / den) : NaN;
}

const HDR_SIZE = 128; // <QQIIII32s32s32s matching tools/device/vcamswap.c & tools/host/pipe_bench.py

function readCStr(buf, off, len) {
  let end = off;
  const max = off + len;
  while (end < max && buf[end] !== 0) end++;
  return buf.subarray(off, end).toString('utf8');
}

function loadFrames(dumpPath) {
  const buf = fs.readFileSync(dumpPath);
  const frames = [];
  let off = 0;
  while (off + HDR_SIZE <= buf.length) {
    const ptsNs = Number(buf.readBigUInt64LE(off));
    const emitNs = Number(buf.readBigUInt64LE(off + 8));
    const w = buf.readUInt32LE(off + 16);
    const h = buf.readUInt32LE(off + 20);
    const fourcc = buf.readUInt32LE(off + 24);
    const swapOn = buf.readUInt32LE(off + 28);
    const prim = readCStr(buf, off + 32, 32);
    const xfer = readCStr(buf, off + 64, 32);
    const mtx = readCStr(buf, off + 96, 32);
    off += HDR_SIZE;
    const ysz = w * h;
    const uvsz = w * (h >> 1);
    if (!w || !h || off + ysz + uvsz > buf.length) break;
    const y = new Uint8Array(buf.buffer, buf.byteOffset + off, ysz).slice();
    const uv = new Uint8Array(buf.buffer, buf.byteOffset + off + ysz, uvsz).slice();
    off += ysz + uvsz;
    frames.push({
      w, h, fourcc,
      fourcc_s: fourccStr(fourcc),
      prim, xfer, mtx,
      swap_on: swapOn,
      pts_ns: ptsNs,
      emit_ns: emitNs,
      y, uv,
    });
  }
  return frames;
}

// In-place radix-2 Cooley-Tukey 1D FFT (length must be power of 2)
function fft1d(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      let t = re[i]; re[i] = re[j]; re[j] = t;
      t = im[i]; im[i] = im[j]; im[j] = t;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = -2 * Math.PI / len;
    const wlenRe = Math.cos(ang), wlenIm = Math.sin(ang);
    const half = len >> 1;
    for (let i = 0; i < n; i += len) {
      let wRe = 1, wIm = 0;
      for (let j = 0; j < half; j++) {
        const uRe = re[i + j], uIm = im[i + j];
        const vRe = re[i + j + half] * wRe - im[i + j + half] * wIm;
        const vIm = re[i + j + half] * wIm + im[i + j + half] * wRe;
        re[i + j] = uRe + vRe; im[i + j] = uIm + vIm;
        re[i + j + half] = uRe - vRe; im[i + j + half] = uIm - vIm;
        const nRe = wRe * wlenRe - wIm * wlenIm;
        wIm = wRe * wlenIm + wIm * wlenRe;
        wRe = nRe;
      }
    }
  }
}

function computePsd2d(patch, sz) {
  const re = new Float64Array(sz * sz);
  const im = new Float64Array(sz * sz);
  for (let i = 0; i < sz * sz; i++) re[i] = patch[i];
  // Rows
  const rRe = new Float64Array(sz), rIm = new Float64Array(sz);
  for (let y = 0; y < sz; y++) {
    const base = y * sz;
    for (let x = 0; x < sz; x++) { rRe[x] = re[base + x]; rIm[x] = 0; }
    fft1d(rRe, rIm);
    for (let x = 0; x < sz; x++) { re[base + x] = rRe[x]; im[base + x] = rIm[x]; }
  }
  // Columns
  const cRe = new Float64Array(sz), cIm = new Float64Array(sz);
  for (let x = 0; x < sz; x++) {
    for (let y = 0; y < sz; y++) { cRe[y] = re[y * sz + x]; cIm[y] = im[y * sz + x]; }
    fft1d(cRe, cIm);
    for (let y = 0; y < sz; y++) { re[y * sz + x] = cRe[y]; im[y * sz + x] = cIm[y]; }
  }
  // fftshift power
  const out = new Float64Array(sz * sz);
  const half = sz >> 1;
  for (let y = 0; y < sz; y++) {
    const sy = (y + half) % sz;
    for (let x = 0; x < sz; x++) {
      const sx = (x + half) % sz;
      const idx = y * sz + x;
      out[sy * sz + sx] = re[idx] * re[idx] + im[idx] * im[idx];
    }
  }
  return out;
}

function selectGeometry(frames, targetSize) {
  if (!frames.length) return [];
  if (targetSize) {
    const exact = frames.filter(f => f.w === targetSize[0] && f.h === targetSize[1]);
    if (exact.length) return exact;
  }
  const counts = new Map();
  for (const f of frames) {
    const k = `${f.w}x${f.h}`;
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  let bestKey = null, bestN = -1;
  for (const [k, n] of counts.entries()) {
    if (n > bestN) { bestN = n; bestKey = k; }
  }
  const [bw, bh] = bestKey.split('x').map(Number);
  return frames.filter(f => f.w === bw && f.h === bh);
}

// 4x4 block-mean downsampling to suppress independent per-pixel grain when
// detecting 24->30 sample-and-hold cadence duplicates.
function blockMean4x4(y, W, H) {
  const bw = W >> 2;
  const bh = H >> 2;
  if (bw < 2 || bh < 2) return null;
  const out = new Float32Array(bw * bh);
  for (let br = 0; br < bh; br++) {
    const y0 = br << 2;
    const dstRow = br * bw;
    for (let bc = 0; bc < bw; bc++) {
      const x0 = bc << 2;
      let sum = 0;
      for (let r = 0; r < 4; r++) {
        const row = (y0 + r) * W + x0;
        sum += y[row] + y[row + 1] + y[row + 2] + y[row + 3];
      }
      out[dstRow + bc] = sum * 0.0625;
    }
  }
  return out;
}

// Periodic-hold cadence metrics matching pipe_bench.py:
// catches 24->30 sample-and-hold duplicates (period-5 / 6 Hz dip in adjacent-frame MAD)
// even when synthetic or sensor grain makes zero_diff_frames === 0.
function computePeriodicHoldMetrics(adjMads, smoothMads, effFps) {
  const seq = (smoothMads && smoothMads.length === adjMads.length) ? smoothMads : adjMads;
  const M = seq.length;
  if (M < 5) {
    return {
      mad_6hz_db: 0,
      mod5_min_ratio: 1.0,
      hold_dup_frames: 0,
      periodic_hold_detected: false,
    };
  }

  // 1) mod5_min_ratio: lowest mod-5 phase median divided by median of the other 4 phases
  let mod5MinRatio = 1.0;
  if (M >= 10) {
    const phaseMeds = [];
    for (let r = 0; r < 5; r++) {
      const vals = [];
      for (let i = r; i < M; i += 5) vals.push(seq[i]);
      phaseMeds.push(median(vals));
    }
    const sorted = phaseMeds.slice().sort((a, b) => a - b);
    const otherMed = median(sorted.slice(1));
    mod5MinRatio = otherMed > 1e-6 ? Number((sorted[0] / otherMed).toFixed(4)) : 1.0;
  }

  // 2) mad_6hz_db: 1D Hann-windowed DFT peak near 6 Hz (period-5 at 30 fps) vs median spectrum floor
  let mad6HzDb = 0;
  const fs = effFps > 0 ? effFps : 30;
  if (M >= 15 && fs >= 14) {
    const mu = mean(seq);
    const win = new Float64Array(M);
    for (let n = 0; n < M; n++) {
      const h = 0.5 * (1 - Math.cos((2 * Math.PI * n) / (M - 1)));
      win[n] = (seq[n] - mu) * h;
    }
    const dftPowerAtNormFreq = (normFreq) => {
      let re = 0, im = 0;
      const w = -2 * Math.PI * normFreq;
      for (let n = 0; n < M; n++) {
        const ang = w * n;
        re += win[n] * Math.cos(ang);
        im += win[n] * Math.sin(ang);
      }
      return re * re + im * im;
    };
    const half = Math.floor(M / 2);
    const targetNorm = Math.min(0.49, 6.0 / fs);
    let peak6 = dftPowerAtNormFreq(targetNorm);
    const bg = [];
    for (let k = 1; k <= half; k++) {
      const fHz = (k * fs) / M;
      const pwr = dftPowerAtNormFreq(k / M);
      if (Math.abs(fHz - 6.0) <= 0.75) {
        if (pwr > peak6) peak6 = pwr;
      } else if (Math.abs(fHz - 12.0) > 1.0 && Math.abs(fHz - 6.0) > 1.2) {
        bg.push(pwr);
      }
    }
    const bgMed = bg.length ? median(bg) : 0;
    if (bgMed > 1e-12) {
      mad6HzDb = Number((10 * Math.log10((peak6 + 1e-12) / (bgMed + 1e-12))).toFixed(2));
    }
  }

  // 3) hold_dup_frames: transitions whose denoised MAD drops far below moving median (or raw zero-diff)
  const medS = median(seq);
  let holdDupFrames = 0;
  for (let i = 0; i < M; i++) {
    if (adjMads[i] === 0.0) {
      holdDupFrames++;
    } else if (medS > 0.30 && seq[i] < 0.55 * medS) {
      holdDupFrames++;
    }
  }

  const periodicHoldDetected = Boolean(
    M >= 15 &&
    ((mad6HzDb >= 6.0 && mod5MinRatio <= 0.78) || (mod5MinRatio <= 0.65 && holdDupFrames >= 3))
  );

  return {
    mad_6hz_db: mad6HzDb,
    mod5_min_ratio: mod5MinRatio,
    hold_dup_frames: holdDupFrames,
    periodic_hold_detected: periodicHoldDetected,
  };
}

function boxBlur3x3(y, W, H) {
  const out = new Float32Array(W * H);
  for (let r = 0; r < H; r++) {
    const r0 = (r > 0 ? r - 1 : 0) * W;
    const r1 = r * W;
    const r2 = (r + 1 < H ? r + 1 : H - 1) * W;
    for (let c = 0; c < W; c++) {
      const c0 = c > 0 ? c - 1 : 0;
      const c2 = c + 1 < W ? c + 1 : W - 1;
      out[r1 + c] = (
        y[r0 + c0] + y[r0 + c] + y[r0 + c2] +
        y[r1 + c0] + y[r1 + c] + y[r1 + c2] +
        y[r2 + c0] + y[r2 + c] + y[r2 + c2]
      ) / 9.0;
    }
  }
  return out;
}

function sobelMag(img, W, H) {
  const out = new Float32Array(W * H);
  for (let r = 0; r < H; r++) {
    const r0 = (r > 0 ? r - 1 : 0) * W;
    const r1 = r * W;
    const r2 = (r + 1 < H ? r + 1 : H - 1) * W;
    for (let c = 0; c < W; c++) {
      const c0 = c > 0 ? c - 1 : 0;
      const c2 = c + 1 < W ? c + 1 : W - 1;
      const gx = -img[r0 + c0] + img[r0 + c2]
                 - 2.0 * img[r1 + c0] + 2.0 * img[r1 + c2]
                 - img[r2 + c0] + img[r2 + c2];
      const gy = -img[r0 + c0] - 2.0 * img[r0 + c] - img[r0 + c2]
                 + img[r2 + c0] + 2.0 * img[r2 + c] + img[r2 + c2];
      out[r1 + c] = Math.hypot(gx, gy);
    }
  }
  return out;
}

function analyzeFrames(rawFrames, baseline = null, targetSize = null) {
  const frames = selectGeometry(rawFrames, targetSize);
  if (!frames.length) throw new Error('No frames matched geometry');
  const f0 = frames[0];
  const W = f0.w, H = f0.h;
  const nFull = W * H;

  // Bench 1: Format & Colorimetry
  const b1 = {
    frames: frames.length,
    w: W, h: H,
    fourcc: f0.fourcc_s,
    fourcc_hex: '0x' + f0.fourcc.toString(16).padStart(8, '0'),
    prim: typeof f0.prim === 'string' ? (f0.prim || 'none') : (PRIM_MAP[f0.prim] || String(f0.prim)),
    xfer: typeof f0.xfer === 'string' ? (f0.xfer || 'none') : (XFER_MAP[f0.xfer] || String(f0.xfer)),
    mtx: typeof f0.mtx === 'string' ? (f0.mtx || 'none') : (MTX_MAP[f0.mtx] || String(f0.mtx)),
    swap_on: f0.swap_on,
  };
  if (baseline && baseline.bench1) {
    const bb = baseline.bench1;
    b1.match_baseline = (b1.fourcc === bb.fourcc && b1.prim === bb.prim && b1.xfer === bb.xfer && b1.mtx === bb.mtx);
  }

  // Bench 2: Cadence + periodic-hold detection (24->30 sample-and-hold even under grain) + 3-metric readout
  const dPts = [], dEmit = [], adjMads = [], smoothMads = [], frameLumaMeans = [];
  let zeroDups = 0;
  {
    const y0 = frames[0].y;
    let s0 = 0;
    for (let p = 0; p < y0.length; p++) s0 += y0[p];
    frameLumaMeans.push(y0.length ? (s0 / y0.length) : 0);
  }
  let prevBlk = blockMean4x4(frames[0].y, W, H);
  for (let i = 1; i < frames.length; i++) {
    if (frames[i].pts_ns > 0 && frames[i - 1].pts_ns > 0) {
      dPts.push((frames[i].pts_ns - frames[i - 1].pts_ns) / 1e6);
    }
    if (frames[i].emit_ns > 0 && frames[i - 1].emit_ns > 0) {
      dEmit.push((frames[i].emit_ns - frames[i - 1].emit_ns) / 1e6);
    }
    const y1 = frames[i - 1].y, y2 = frames[i].y;
    let sumAbs = 0;
    let sumY = 0;
    for (let p = 0; p < y1.length; p++) {
      sumAbs += Math.abs(y2[p] - y1[p]);
      sumY += y2[p];
    }
    frameLumaMeans.push(y2.length ? (sumY / y2.length) : 0);
    const mad = sumAbs / y1.length;
    adjMads.push(mad);
    if (mad === 0.0) zeroDups++;

    const curBlk = blockMean4x4(y2, W, H);
    if (prevBlk && curBlk && prevBlk.length === curBlk.length) {
      let sAbs = 0;
      for (let p = 0; p < curBlk.length; p++) sAbs += Math.abs(curBlk[p] - prevBlk[p]);
      smoothMads.push(sAbs / curBlk.length);
    } else {
      smoothMads.push(mad);
    }
    prevBlk = curBlk;
  }
  const medMad = adjMads.length ? median(adjMads) : 0;
  const maxMad = adjMads.length ? Math.max(...adjMads) : 0;
  const maxRatio = medMad > 1e-6 ? (maxMad / medMad) : 0;
  const dm = computeDeliveredMetrics(frameLumaMeans, adjMads);
  const dPtsMean = mean(dPts);
  const dPtsStd = stddev(dPts, dPtsMean);
  const effFps = dPtsMean > 0 ? (1000 / dPtsMean) : 30;
  const hold = computePeriodicHoldMetrics(adjMads, smoothMads, effFps);
  const b2 = {
    d_pts_mean_ms: dPtsMean,
    d_pts_std_ms: dPtsStd,
    d_pts_p95_ms: percentile(dPts, 95),
    d_emit_mean_ms: mean(dEmit),
    zero_diff_frames: zeroDups,
    luma_mean: dm.luma_mean,
    luma_std: dm.luma_std,
    frame_diff_mean: dm.frame_diff_mean,
    near_dup_count: dm.near_dup_count,
    near_dup_total: dm.near_dup_total,
    near_dup_pct: dm.near_dup_pct,
    near_dup_text: dm.near_dup_text,
    near_dup_thresh: dm.near_dup_thresh,
    adj_mad_median: medMad,
    adj_mad_max_ratio: maxRatio,
    mad_6hz_db: hold.mad_6hz_db,
    mod5_min_ratio: hold.mod5_min_ratio,
    hold_dup_frames: hold.hold_dup_frames,
    periodic_hold_detected: hold.periodic_hold_detected,
    pass: Boolean(adjMads.length > 0 && zeroDups === 0 && !hold.periodic_hold_detected),
  };

  // Bench 3 & 4: High-pass residual sigma^2(mu) using 16x16 denoised-Sobel smooth blocks (matches pipe_bench.py)
  const sampleStride = Math.max(1, Math.floor(frames.length / 24));
  const buckets = new Map();
  for (let b = 16; b < 236; b += 16) buckets.set(b, []);
  const residuals = [];
  let baseMask = null;
  let baseMaskSum = 0;
  const hfLaps = [], hfHps = [];
  const bh16 = Math.floor(H / 16), bw16 = Math.floor(W / 16);
  const bwIn = W - 2, bhIn = H - 2, nIn = bwIn * bhIn;

  for (let idx = 0; idx < frames.length; idx++) {
    const y = frames[idx].y;
    const ySmooth = boxBlur3x3(y, W, H);
    const res = new Float32Array(nFull);
    for (let i = 0; i < nFull; i++) res[i] = y[i] - ySmooth[i];
    residuals.push(res);

    if (idx % sampleStride === 0) {
      // HF texture energy (Laplacian variance + high-pass residual energy)
      let lapSum = 0, lapSqSum = 0, hpSqSum = 0;
      for (let r = 1; r < H - 1; r++) {
        const r0 = (r - 1) * W, r1 = r * W, r2 = (r + 1) * W;
        for (let c = 1; c < W - 1; c++) {
          const ctr = y[r1 + c];
          const lap = 4 * ctr - y[r0 + c] - y[r2 + c] - y[r1 + c - 1] - y[r1 + c + 1];
          lapSum += lap;
          lapSqSum += lap * lap;
        }
      }
      for (let i = 0; i < nFull; i++) hpSqSum += res[i] * res[i];
      const lapMu = lapSum / nIn;
      hfLaps.push(lapSqSum / nIn - lapMu * lapMu);
      hfHps.push(hpSqSum / nFull);

      // 16x16 block Sobel smooth mask on denoised luma (mean sobel < 6.0)
      const sob = sobelMag(ySmooth, W, H);
      const needMask = (baseMask === null);
      const mask = needMask ? new Uint8Array(nFull) : null;
      let maskCnt = 0;
      for (let br = 0; br < bh16; br++) {
        const y0 = br * 16;
        for (let bc = 0; bc < bw16; bc++) {
          const x0 = bc * 16;
          let sSum = 0;
          for (let r = y0; r < y0 + 16; r++) {
            const row = r * W + x0;
            for (let c = 0; c < 16; c++) sSum += sob[row + c];
          }
          if (sSum / 256.0 < 6.0) {
            let ySum = 0, rSum = 0;
            for (let r = y0; r < y0 + 16; r++) {
              const row = r * W + x0;
              for (let c = 0; c < 16; c++) {
                ySum += y[row + c];
                rSum += res[row + c];
                if (mask) { mask[row + c] = 1; maskCnt++; }
              }
            }
            const mu = ySum / 256.0;
            const rMu = rSum / 256.0;
            let rVar = 0;
            for (let r = y0; r < y0 + 16; r++) {
              const row = r * W + x0;
              for (let c = 0; c < 16; c++) {
                const d = res[row + c] - rMu;
                rVar += d * d;
              }
            }
            const v = (rVar / 256.0) * (9.0 / 8.0);
            const bk = Math.floor((mu - 16.0) / 16.0) * 16 + 16;
            const arr = buckets.get(bk);
            if (arr) arr.push([mu, v]);
          }
        }
      }
      if (needMask) {
        baseMask = mask;
        baseMaskSum = maskCnt;
      }
    }
  }

  const xs = [], ysV = [], ws = [];
  const bucketSummary = {};
  for (const [bk, vals] of buckets.entries()) {
    if (vals.length >= 3) {
      let mSum = 0;
      const vList = new Float64Array(vals.length);
      for (let i = 0; i < vals.length; i++) { mSum += vals[i][0]; vList[i] = vals[i][1]; }
      const m = mSum / vals.length;
      const v = median(vList);
      xs.push(m);
      ysV.push(v);
      ws.push(vals.length);
      bucketSummary[String(bk)] = { n: vals.length, mu: Number(m.toFixed(2)), var: Number(v.toFixed(3)) };
    }
  }

  let slope = 0, intercept = 0;
  if (xs.length >= 2) {
    let wSum = 0, mx = 0, my = 0;
    for (let i = 0; i < xs.length; i++) {
      wSum += ws[i];
      mx += ws[i] * xs[i];
      my += ws[i] * ysV[i];
    }
    mx /= wSum; my /= wSum;
    let num = 0, den = 0;
    for (let i = 0; i < xs.length; i++) {
      const dx = xs[i] - mx;
      num += ws[i] * dx * (ysV[i] - my);
      den += ws[i] * dx * dx;
    }
    slope = den > 1e-12 ? (num / den) : 0;
    intercept = my - slope * mx;
  } else if (xs.length === 1) {
    intercept = ysV[0];
  } else if (residuals.length) {
    const r0 = residuals[0];
    const m0 = median(r0);
    const absD = new Float32Array(r0.length);
    for (let i = 0; i < r0.length; i++) absD[i] = Math.abs(r0[i] - m0);
    const sig = median(absD) * 1.4826 * Math.sqrt(9.0 / 8.0);
    intercept = sig * sig;
  }
  const b3 = { a_slope: slope, b_intercept: intercept, buckets_populated: xs.length, buckets: bucketSummary };
  if (baseline && baseline.bench3) {
    const ba = baseline.bench3.a_slope, bb = baseline.bench3.b_intercept;
    const slopeOk = Math.abs(slope - ba) <= Math.max(0.20 * Math.abs(ba), 0.005);
    const intOk = Math.abs(intercept - bb) <= 1.5;
    b3.pass = Boolean(slopeOk && intOk);
  }

  // Bench 4: Temporal lag-1 correlation on smooth blocks
  const corrs = [];
  const maskIdx = [];
  if (baseMask && baseMaskSum >= 256) {
    for (let i = 0; i < nFull; i++) if (baseMask[i]) maskIdx.push(i);
  } else {
    for (let i = 0; i < nFull; i++) maskIdx.push(i);
  }
  const v1 = new Float32Array(maskIdx.length);
  const v2 = new Float32Array(maskIdx.length);
  for (let i = 1; i < Math.min(residuals.length, 32); i++) {
    const rA = residuals[i - 1], rB = residuals[i];
    for (let k = 0; k < maskIdx.length; k++) {
      const p = maskIdx[k];
      v1[k] = rA[p];
      v2[k] = rB[p];
    }
    const c = corrcoef(v1, v2);
    if (!Number.isNaN(c)) corrs.push(c);
  }
  const meanCorr = mean(corrs);
  const b4 = {
    lag1_corr_mean: meanCorr,
    lag1_corr_abs_max: corrs.length ? Math.max(...corrs.map(Math.abs)) : 0,
    pairs: corrs.length,
    pass: Boolean(corrs.length > 0 && Math.abs(meanCorr) < 0.05),
  };

  // Bench 5: Multi-frame 2D FFT 8x8 peak + chroma siting lag + HF texture
  let sz = 256;
  while (sz > Math.min(H, W)) sz >>= 1;
  let max8x8Db = 0;
  const b5Valid = sz >= 64;
  if (b5Valid) {
    const y0 = (H - sz) >> 1, x0 = (W - sz) >> 1;
    const hann = new Float64Array(sz);
    for (let i = 0; i < sz; i++) hann[i] = 0.5 * (1 - Math.cos(2 * Math.PI * i / (sz - 1)));
    const psdAcc = new Float64Array(sz * sz);
    const patch = new Float64Array(sz * sz);
    const psdStride = Math.max(1, Math.floor(residuals.length / 24));
    let nPsd = 0;
    for (let idx = 0; idx < residuals.length; idx += psdStride) {
      const res = residuals[idx];
      for (let r = 0; r < sz; r++) {
        const srcBase = (y0 + r) * W + x0;
        const dstBase = r * sz;
        const wy = hann[r];
        for (let c = 0; c < sz; c++) patch[dstBase + c] = res[srcBase + c] * wy * hann[c];
      }
      const p2 = computePsd2d(patch, sz);
      for (let i = 0; i < psdAcc.length; i++) psdAcc[i] += p2[i];
      nPsd++;
    }
    nPsd = Math.max(1, nPsd);
    const logP = new Float64Array(sz * sz);
    for (let i = 0; i < psdAcc.length; i++) logP[i] = 10 * Math.log10(psdAcc[i] / nPsd + 1e-12);
    const cy = sz >> 1, cx = sz >> 1, step8 = sz >> 3;
    const peaks = [];
    for (const [py, px] of [[cy, cx + step8], [cy + step8, cx]]) {
      if (py >= 3 && py < sz - 3 && px >= 3 && px < sz - 3) {
        const nb = [];
        const center = logP[py * sz + px];
        for (let dy = -2; dy <= 2; dy++) {
          for (let dx = -2; dx <= 2; dx++) {
            if (dy === 0 && dx === 0) continue;
            nb.push(logP[(py + dy) * sz + (px + dx)]);
          }
        }
        peaks.push(center - median(nb));
      }
    }
    max8x8Db = peaks.length ? Math.max(...peaks) : 0;
  }

  // Chroma-vs-luma gradient peak lag
  const cw = W >> 1, ch = H >> 1;
  const lagSamples = [], lagSamplesAll = [], guMeans = [];
  for (let idx = 0; idx < frames.length; idx += sampleStride) {
    const y = frames[idx].y, uv = frames[idx].uv;
    const gyCol = new Float64Array(cw - 1);
    const guCol = new Float64Array(cw - 1);
    let guTotal = 0;
    for (let r = 0; r < ch; r++) {
      const yr0 = (r * 2) * W, yr1 = (r * 2 + 1) * W, ur = r * W;
      let prevYd = 0.25 * (y[yr0] + y[yr0 + 1] + y[yr1] + y[yr1 + 1]);
      let prevU = uv[ur];
      for (let c = 1; c < cw; c++) {
        const yd = 0.25 * (y[yr0 + c * 2] + y[yr0 + c * 2 + 1] + y[yr1 + c * 2] + y[yr1 + c * 2 + 1]);
        const uVal = uv[ur + c * 2];
        gyCol[c - 1] += Math.abs(yd - prevYd);
        const du = Math.abs(uVal - prevU);
        guCol[c - 1] += du;
        guTotal += du;
        prevYd = yd;
        prevU = uVal;
      }
    }
    const gm = guTotal / (ch * (cw - 1));
    guMeans.push(gm);
    for (let c = 0; c < cw - 1; c++) { gyCol[c] /= ch; guCol[c] /= ch; }
    const vals = [-1, 0, 1].map(lg => {
      if (lg < 0) return corrcoef(gyCol.subarray(0, gyCol.length + lg), guCol.subarray(-lg));
      if (lg > 0) return corrcoef(gyCol.subarray(lg), guCol.subarray(0, guCol.length - lg));
      return corrcoef(gyCol, guCol);
    });
    if (vals.every(v => !Number.isNaN(v) && v > -1.5)) {
      let est;
      if (vals[1] >= vals[0] && vals[1] >= vals[2]) {
        const den = vals[0] - 2 * vals[1] + vals[2];
        est = Math.abs(den) > 1e-6 ? (0.5 * (vals[0] - vals[2]) / den) : 0;
      } else {
        const bestI = vals[0] >= vals[2] ? 0 : 2;
        est = bestI === 0 ? -1 : 1;
      }
      lagSamplesAll.push(est);
      if (gm >= 1.5) lagSamples.push(est);
    }
  }
  const chosenLags = lagSamples.length ? lagSamples : lagSamplesAll;
  const b5 = {
    fft_8x8_peak_db: max8x8Db,
    chroma_edge_lag_uv_px: chosenLags.length ? median(chosenLags) : 0,
    chroma_edge_mean: mean(guMeans),
    chroma_edge_low_snr: lagSamples.length === 0,
    hf_lap_var: mean(hfLaps),
    hf_hp_energy: mean(hfHps),
    pass: Boolean(b5Valid && max8x8Db <= 3.0),
  };

  return { bench1: b1, bench2: b2, bench3: b3, bench4: b4, bench5: b5 };
}

function vp8Roundtrip(rawFrames, { bitrate = '1000k', fps = 0, targetSize = null, maxFrames = 0 } = {}) {
  let matched = selectGeometry(rawFrames, targetSize);
  if (!matched.length) return { frames: [], error: 'No frames matched geometry' };
  if (maxFrames > 0 && matched.length > maxFrames) {
    matched = matched.slice(0, maxFrames);
  }
  const w = matched[0].w, h = matched[0].h;
  if ((w & 1) || (h & 1)) return { frames: [], error: `Odd dimensions ${w}x${h}` };

  let effFps = fps;
  if (!effFps || effFps <= 0) {
    const dpts = [];
    for (let i = 1; i < matched.length; i++) {
      if (matched[i].pts_ns > matched[i - 1].pts_ns && matched[i - 1].pts_ns > 0) {
        dpts.push((matched[i].pts_ns - matched[i - 1].pts_ns) / 1e6);
      }
    }
    effFps = dpts.length ? Math.max(1, Math.round(1000 / Math.max(1, median(dpts)))) : 15;
  }

  const ysz = w * h, uvsz = w * (h >> 1), fsz = ysz + uvsz;
  const rawIn = Buffer.allocUnsafe(matched.length * fsz);
  for (let i = 0; i < matched.length; i++) {
    rawIn.set(matched[i].y, i * fsz);
    rawIn.set(matched[i].uv, i * fsz + ysz);
  }

  const webm = path.join(os.tmpdir(), `spcam_vp8_${process.pid}_${Date.now()}.webm`);
  const ff = getFfmpegPath();
  try {
    const enc = spawnSync(ff, [
      '-v', 'error', '-y',
      '-f', 'rawvideo', '-pix_fmt', 'nv12', '-s', `${w}x${h}`, '-r', String(effFps), '-i', '-',
      '-c:v', 'libvpx', '-b:v', bitrate, '-minrate', bitrate, '-maxrate', bitrate,
      '-deadline', 'good', '-cpu-used', '4', '-threads', '1', '-g', '30', '-lag-in-frames', '0',
      '-error-resilient', '1', '-pix_fmt', 'yuv420p', webm,
    ], { input: rawIn, maxBuffer: 128 * 1024 * 1024, windowsHide: true });
    if (enc.error) return { frames: [], error: `ffmpeg unavailable: ${enc.error.message}` };
    if (enc.status !== 0) return { frames: [], error: `VP8 encode failed: ${(enc.stderr || '').toString().trim()}` };

    const dec = spawnSync(ff, [
      '-v', 'error', '-i', webm, '-f', 'rawvideo', '-pix_fmt', 'nv12', '-',
    ], { maxBuffer: 128 * 1024 * 1024, windowsHide: true });
    if (dec.error) return { frames: [], error: `ffmpeg unavailable: ${dec.error.message}` };
    if (dec.status !== 0) return { frames: [], error: `VP8 decode failed: ${(dec.stderr || '').toString().trim()}` };

    const out = dec.stdout;
    const n = Math.min(matched.length, Math.floor(out.length / fsz));
    const rt = [];
    for (let i = 0; i < n; i++) {
      const off = i * fsz;
      rt.push({
        ...matched[i],
        y: new Uint8Array(out.buffer, out.byteOffset + off, ysz).slice(),
        uv: new Uint8Array(out.buffer, out.byteOffset + off + ysz, uvsz).slice(),
      });
    }
    return { frames: rt, fps: effFps, error: null };
  } finally {
    try { if (fs.existsSync(webm)) fs.unlinkSync(webm); } catch (_) {}
  }
}

function benchDumpFile(dumpPath, opts = {}) {
  const { baseline = null, runVp8 = true } = opts;
  const frames = loadFrames(dumpPath);
  const prof = resolveVp8Profile(opts, frames);
  const pre = analyzeFrames(frames, baseline, prof.targetSize);
  const out = { ...pre, vp8_profile: prof.profile, vp8_profile_label: prof.profileLabel };
  if (runVp8) {
    const rt = vp8Roundtrip(frames, {
      bitrate: prof.bitrate,
      fps: prof.fps,
      targetSize: prof.targetSize,
      maxFrames: prof.maxFrames,
    });
    if (rt.frames.length) {
      const basePost = (baseline && baseline.post_vp8 && baseline.post_vp8.metrics) || baseline;
      out.post_vp8 = {
        profile: prof.profile,
        profile_label: prof.profileLabel,
        bitrate: prof.bitrate,
        fps: rt.fps,
        frames: rt.frames.length,
        metrics: analyzeFrames(rt.frames, basePost, prof.targetSize),
      };
    } else if (rt.error) {
      out.vp8_error = rt.error;
    }
  }
  return out;
}

function spawnFfmpegAsync(ff, args, inputBuf) {
  return new Promise((resolve) => {
    const child = spawn(ff, args, { windowsHide: true });
    const outChunks = [];
    const errChunks = [];
    let settled = false;
    const done = (res) => { if (!settled) { settled = true; resolve(res); } };
    child.stdout.on('data', (c) => outChunks.push(c));
    child.stderr.on('data', (c) => errChunks.push(c));
    child.on('error', (error) => done({ status: -1, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), error }));
    child.on('close', (code) => done({
      status: code === null ? -1 : code,
      stdout: Buffer.concat(outChunks),
      stderr: Buffer.concat(errChunks),
      error: null,
    }));
    if (inputBuf) {
      child.stdin.on('error', () => {});
      child.stdin.end(inputBuf);
    } else {
      child.stdin.end();
    }
  });
}

async function vp8RoundtripAsync(rawFrames, { bitrate = '1000k', fps = 0, targetSize = null, maxFrames = 0 } = {}) {
  let matched = selectGeometry(rawFrames, targetSize);
  if (!matched.length) return { frames: [], error: 'No frames matched geometry' };
  if (maxFrames > 0 && matched.length > maxFrames) {
    matched = matched.slice(0, maxFrames);
  }
  const w = matched[0].w, h = matched[0].h;
  if ((w & 1) || (h & 1)) return { frames: [], error: `Odd dimensions ${w}x${h}` };

  let effFps = fps;
  if (!effFps || effFps <= 0) {
    const dpts = [];
    for (let i = 1; i < matched.length; i++) {
      if (matched[i].pts_ns > matched[i - 1].pts_ns && matched[i - 1].pts_ns > 0) {
        dpts.push((matched[i].pts_ns - matched[i - 1].pts_ns) / 1e6);
      }
    }
    effFps = dpts.length ? Math.max(1, Math.round(1000 / Math.max(1, median(dpts)))) : 15;
  }

  const ysz = w * h, uvsz = w * (h >> 1), fsz = ysz + uvsz;
  const rawIn = Buffer.allocUnsafe(matched.length * fsz);
  for (let i = 0; i < matched.length; i++) {
    rawIn.set(matched[i].y, i * fsz);
    rawIn.set(matched[i].uv, i * fsz + ysz);
  }

  const webm = path.join(os.tmpdir(), `spcam_vp8_${process.pid}_${Date.now()}.webm`);
  const ff = getFfmpegPath();
  try {
    const enc = await spawnFfmpegAsync(ff, [
      '-v', 'error', '-y',
      '-f', 'rawvideo', '-pix_fmt', 'nv12', '-s', `${w}x${h}`, '-r', String(effFps), '-i', '-',
      '-c:v', 'libvpx', '-b:v', bitrate, '-minrate', bitrate, '-maxrate', bitrate,
      '-deadline', 'good', '-cpu-used', '4', '-threads', '1', '-g', '30', '-lag-in-frames', '0',
      '-error-resilient', '1', '-pix_fmt', 'yuv420p', webm,
    ], rawIn);
    if (enc.error) return { frames: [], error: `ffmpeg unavailable: ${enc.error.message}` };
    if (enc.status !== 0) return { frames: [], error: `VP8 encode failed: ${enc.stderr.toString().trim()}` };

    const dec = await spawnFfmpegAsync(ff, [
      '-v', 'error', '-i', webm, '-f', 'rawvideo', '-pix_fmt', 'nv12', '-',
    ]);
    if (dec.status !== 0) return { frames: [], error: `VP8 decode failed: ${dec.stderr.toString().trim()}` };

    const out = dec.stdout;
    const n = Math.min(matched.length, Math.floor(out.length / fsz));
    const rt = [];
    for (let i = 0; i < n; i++) {
      const off = i * fsz;
      rt.push({
        ...matched[i],
        y: new Uint8Array(out.buffer, out.byteOffset + off, ysz).slice(),
        uv: new Uint8Array(out.buffer, out.byteOffset + off + ysz, uvsz).slice(),
      });
    }
    return { frames: rt, fps: effFps, error: null };
  } finally {
    try { if (fs.existsSync(webm)) fs.unlinkSync(webm); } catch (_) {}
  }
}

async function benchDumpFileAsync(dumpPath, opts = {}) {
  const { baseline = null, runVp8 = true } = opts;
  const frames = loadFrames(dumpPath);
  const prof = resolveVp8Profile(opts, frames);
  const pre = analyzeFrames(frames, baseline, prof.targetSize);
  const out = { ...pre, vp8_profile: prof.profile, vp8_profile_label: prof.profileLabel };
  if (runVp8) {
    const rt = await vp8RoundtripAsync(frames, {
      bitrate: prof.bitrate,
      fps: prof.fps,
      targetSize: prof.targetSize,
      maxFrames: prof.maxFrames,
    });
    if (rt.frames.length) {
      const basePost = (baseline && baseline.post_vp8 && baseline.post_vp8.metrics) || baseline;
      out.post_vp8 = {
        profile: prof.profile,
        profile_label: prof.profileLabel,
        bitrate: prof.bitrate,
        fps: rt.fps,
        frames: rt.frames.length,
        metrics: analyzeFrames(rt.frames, basePost, prof.targetSize),
      };
    } else if (rt.error) {
      out.vp8_error = rt.error;
    }
  }
  return out;
}

// Compute exact Ours/Sensor ratios and deltas on EVERY metric for the Oracle breakdown table and JSON export.
function computeMetricRatios(benchData, baseline) {
  if (!benchData) return [];
  const basePost = baseline && baseline.post_vp8 && baseline.post_vp8.metrics;
  const oursPost = benchData.post_vp8 && benchData.post_vp8.metrics;

  const num = (v) => (typeof v === 'number' && !Number.isNaN(v) ? v : null);
  const makeRatioRow = (key, label, sensor, ours, { digits = 3, unit = '', mode = 'ratio' } = {}) => {
    const s = num(sensor);
    const o = num(ours);
    let ratio = null;
    let delta = null;
    let ratioText = '—';
    let deltaText = '—';

    if (s !== null && o !== null) {
      delta = Number((o - s).toFixed(digits));
      deltaText = `${delta >= 0 ? '+' : ''}${delta.toFixed(digits)}${unit ? ' ' + unit : ''}`;
      if (mode === 'db') {
        ratioText = `Δ ${delta >= 0 ? '+' : ''}${delta.toFixed(2)} dB`;
      } else if (Math.abs(s) > 1e-6) {
        const rawRatio = Number((o / s).toFixed(3));
        ratio = Math.abs(rawRatio) < 0.0005 ? 0 : rawRatio;
        ratioText = `${ratio.toFixed(2)}×`;
      } else {
        ratioText = `Δ ${delta >= 0 ? '+' : ''}${delta.toFixed(digits)}`;
      }
    } else if (o !== null && mode === 'db') {
      ratioText = `${o >= 0 ? '+' : ''}${o.toFixed(2)} dB`;
    } else if (o !== null && mode === 'raw') {
      ratioText = `${o.toFixed(digits)}${unit ? ' ' + unit : ''}`;
    }

    return {
      key,
      label,
      sensor: s,
      ours: o,
      ratio,
      ratioText,
      delta,
      deltaText,
      digits,
      unit,
      mode,
    };
  };

  const b2 = benchData.bench2 || {};
  const b3 = benchData.bench3 || {};
  const b4 = benchData.bench4 || {};
  const b5 = benchData.bench5 || {};
  const baseB2 = (baseline && baseline.bench2) || {};
  const baseB3 = (baseline && baseline.bench3) || {};
  const baseB4 = (baseline && baseline.bench4) || {};
  const baseB5 = (baseline && baseline.bench5) || {};

  return [
    makeRatioRow('pre_b3_int', 'Pre-Encode Grain (b3)', baseB3.b_intercept, b3.b_intercept, { digits: 3 }),
    makeRatioRow('post_b3_int', 'Post-VP8 Grain (b3)', basePost && basePost.bench3 && basePost.bench3.b_intercept, oursPost && oursPost.bench3 && oursPost.bench3.b_intercept, { digits: 3 }),
    makeRatioRow('pre_lag1', 'Pre-Encode Lag-1', baseB4.lag1_corr_mean, b4.lag1_corr_mean, { digits: 4 }),
    makeRatioRow('post_lag1', 'Post-VP8 Lag-1', basePost && basePost.bench4 && basePost.bench4.lag1_corr_mean, oursPost && oursPost.bench4 && oursPost.bench4.lag1_corr_mean, { digits: 4 }),
    makeRatioRow('pre_8x8_db', 'Pre-Encode 8×8 FFT', baseB5.fft_8x8_peak_db, b5.fft_8x8_peak_db, { digits: 2, unit: 'dB', mode: 'db' }),
    makeRatioRow('post_8x8_db', 'Post-VP8 8×8 FFT', basePost && basePost.bench5 && basePost.bench5.fft_8x8_peak_db, oursPost && oursPost.bench5 && oursPost.bench5.fft_8x8_peak_db, { digits: 2, unit: 'dB', mode: 'db' }),
    makeRatioRow('pre_hf_lap', 'Pre HF Sharpness (LapVar)', baseB5.hf_lap_var, b5.hf_lap_var, { digits: 1 }),
    makeRatioRow('post_hf_lap', 'Post-VP8 HF Sharpness (LapVar)', basePost && basePost.bench5 && basePost.bench5.hf_lap_var, oursPost && oursPost.bench5 && oursPost.bench5.hf_lap_var, { digits: 1 }),
    makeRatioRow('pre_hf_hp', 'Pre HF Residual Energy', baseB5.hf_hp_energy, b5.hf_hp_energy, { digits: 2 }),
    makeRatioRow('post_hf_hp', 'Post-VP8 HF Residual Energy', basePost && basePost.bench5 && basePost.bench5.hf_hp_energy, oursPost && oursPost.bench5 && oursPost.bench5.hf_hp_energy, { digits: 2 }),
    makeRatioRow('d_pts_mean_ms', 'Frame Interval (dPTS)', baseB2.d_pts_mean_ms, b2.d_pts_mean_ms, { digits: 2, unit: 'ms' }),
    makeRatioRow('mad_6hz_db', 'Cadence 6 Hz Hold Peak', baseB2.mad_6hz_db != null ? baseB2.mad_6hz_db : 0, b2.mad_6hz_db != null ? b2.mad_6hz_db : 0, { digits: 2, unit: 'dB', mode: 'db' }),
    makeRatioRow('mod5_min_ratio', 'Cadence mod-5 Min Ratio', baseB2.mod5_min_ratio != null ? baseB2.mod5_min_ratio : 1.0, b2.mod5_min_ratio != null ? b2.mod5_min_ratio : 1.0, { digits: 3 }),
  ];
}

// Plain-English 5-check oracle summary for UI display and quick diagnostics.
function evaluateOracleVerdict(benchData, baseline) {
  if (!benchData || !benchData.bench1) return null;
  const b1 = benchData.bench1;
  const b2 = benchData.bench2 || {};
  const b3 = benchData.bench3 || {};
  const b4 = benchData.bench4 || {};
  const b5 = benchData.bench5 || {};
  const pm = benchData.post_vp8 && benchData.post_vp8.metrics;
  const basePost = baseline && baseline.post_vp8 && baseline.post_vp8.metrics;

  const baseB1 = (baseline && baseline.bench1) || { fourcc: '420v', prim: 'ITU_R_709_2', xfer: 'ITU_R_709_2', mtx: 'ITU_R_601_4' };
  const fmtOk = b1.fourcc === baseB1.fourcc && b1.prim === baseB1.prim && b1.xfer === baseB1.xfer && b1.mtx === baseB1.mtx;

  const periodicHold = Boolean(b2.periodic_hold_detected);
  const cadOk = Boolean(b2.pass && (b2.zero_diff_frames || 0) === 0 && !periodicHold);

  const ratios = computeMetricRatios(benchData, baseline);
  const ratioMap = Object.fromEntries(ratios.map((r) => [r.key, r]));

  const postB3 = pm && pm.bench3 ? pm.bench3.b_intercept : null;
  const basePostB3 = basePost && basePost.bench3 ? basePost.bench3.b_intercept : null;
  const postRatio = (postB3 !== null && basePostB3 && basePostB3 > 0) ? (postB3 / basePostB3) : null;
  let grainStatus = 'pass';
  if (postRatio !== null) {
    if (postRatio < 0.45 || postRatio > 2.2) grainStatus = 'fail';
    else if (postRatio < 0.70 || postRatio > 1.50) grainStatus = 'warn';
  } else if (b3.pass === false) {
    grainStatus = 'warn';
  }

  const preLag = typeof b4.lag1_corr_mean === 'number' ? b4.lag1_corr_mean : null;
  const postLag = pm && pm.bench4 ? pm.bench4.lag1_corr_mean : null;
  const basePostLag = basePost && basePost.bench4 ? basePost.bench4.lag1_corr_mean : null;
  let lagStatus = 'pass';
  if (preLag !== null && Math.abs(preLag) > 0.35) lagStatus = 'fail';
  else if (preLag !== null && Math.abs(preLag) > 0.15) lagStatus = 'warn';

  const post8x8 = pm && pm.bench5 ? pm.bench5.fft_8x8_peak_db : b5.fft_8x8_peak_db;
  const hfLap = typeof b5.hf_lap_var === 'number' ? b5.hf_lap_var : null;
  const baseHfLap = baseline && baseline.bench5 ? baseline.bench5.hf_lap_var : null;
  const hfRatio = (hfLap !== null && baseHfLap && baseHfLap > 0) ? (hfLap / baseHfLap) : null;
  let blockStatus = 'pass';
  if (typeof post8x8 === 'number' && post8x8 > 3.0) blockStatus = 'fail';
  else if (hfRatio !== null && hfRatio < 0.55) blockStatus = 'warn';

  const mad6Hz = typeof b2.mad_6hz_db === 'number' ? b2.mad_6hz_db : 0;
  const mod5Ratio = typeof b2.mod5_min_ratio === 'number' ? b2.mod5_min_ratio : 1.0;
  const holdDups = b2.hold_dup_frames || 0;

  const checks = [
    {
      id: 'format',
      title: 'Format & Color',
      status: fmtOk ? 'pass' : 'fail',
      value: `${b1.fourcc} · ${b1.w}×${b1.h}`,
      ratioText: fmtOk ? '1.00× match' : 'Mismatch',
      sub: `${b1.prim.replace('ITU_R_', 'Rec.')} / ${b1.mtx.replace('ITU_R_', 'BT.')}`,
      baseline: `${baseB1.fourcc} · ${baseB1.prim.replace('ITU_R_', 'Rec.')} / ${baseB1.mtx.replace('ITU_R_', 'BT.')}`,
      explain: fmtOk
        ? 'Pixel format and color tags match the real iPhone 11 front camera.'
        : 'Colorimetry or pixel format differs from the iPhone 11 camera baseline.',
    },
    {
      id: 'cadence',
      title: 'Frame Cadence',
      status: cadOk ? 'pass' : 'fail',
      value: `${(b2.d_pts_mean_ms || 0).toFixed(1)} ms`,
      ratioText: `mod5 ${mod5Ratio.toFixed(2)}× · 6Hz ${mad6Hz >= 0 ? '+' : ''}${mad6Hz.toFixed(1)} dB`,
      sub: `${b2.zero_diff_frames || 0} zero · ${holdDups} hold · ${b1.frames} frames`,
      baseline: baseline && baseline.bench2 ? `${baseline.bench2.d_pts_mean_ms.toFixed(1)} ms · mod5 ~1.00 · 0 hold` : '33.3/66.7 ms · 0 hold',
      explain: cadOk
        ? 'Frames advance smoothly with no frozen frames or 24→30 periodic hold cadence.'
        : (periodicHold
          ? `Periodic 24→30 sample-and-hold cadence detected (6 Hz ${mad6Hz.toFixed(1)} dB, mod-5 ${mod5Ratio.toFixed(2)}×, ${holdDups} hold dups).`
          : `Detected ${b2.zero_diff_frames || 0} frozen duplicate frames in the capture.`),
    },
    {
      id: 'grain',
      title: 'Grain Variance (VP8)',
      status: grainStatus,
      value: postB3 !== null ? postB3.toFixed(3) : (b3.b_intercept || 0).toFixed(3),
      ratioText: ratioMap.post_b3_int ? ratioMap.post_b3_int.ratioText : (ratioMap.pre_b3_int ? ratioMap.pre_b3_int.ratioText : '—'),
      sub: postRatio !== null
        ? `${postRatio.toFixed(2)}× sensor · Pre ${(b3.b_intercept || 0).toFixed(2)}`
        : `Pre-encode ${(b3.b_intercept || 0).toFixed(3)}`,
      baseline: basePostB3 !== null ? `Sensor ${basePostB3.toFixed(3)} (Pre ${baseline.bench3.b_intercept.toFixed(2)})` : '-',
      explain: grainStatus === 'pass'
        ? 'Sensor grain survives VP8 compression at natural iPhone 11 levels.'
        : (postRatio !== null && postRatio < 0.7
          ? 'Noise floor drops too low after VP8 compression (looks over-smoothed).'
          : 'Grain variance diverges from the real iPhone 11 sensor after VP8.'),
    },
    {
      id: 'lag1',
      title: 'Temporal Lag-1',
      status: lagStatus,
      value: postLag !== null ? `${postLag >= 0 ? '+' : ''}${postLag.toFixed(4)}` : (preLag !== null ? `${preLag >= 0 ? '+' : ''}${preLag.toFixed(4)}` : '-'),
      ratioText: ratioMap.post_lag1 ? ratioMap.post_lag1.ratioText : (ratioMap.pre_lag1 ? ratioMap.pre_lag1.ratioText : '—'),
      sub: preLag !== null ? `Pre-encode ${preLag >= 0 ? '+' : ''}${preLag.toFixed(4)}` : '-',
      baseline: basePostLag !== null ? `Sensor ${basePostLag >= 0 ? '+' : ''}${basePostLag.toFixed(4)} (Pre +${baseline.bench4.lag1_corr_mean.toFixed(4)})` : '-',
      explain: lagStatus === 'pass'
        ? 'Frame-to-frame noise is naturally uncorrelated before encoding.'
        : 'High frame-to-frame noise correlation suggests static or repeated grain.',
    },
    {
      id: 'blocking',
      title: '8×8 Blocking',
      status: blockStatus,
      value: typeof post8x8 === 'number' ? `${post8x8 >= 0 ? '+' : ''}${post8x8.toFixed(2)} dB` : '-',
      ratioText: ratioMap.post_8x8_db ? `${ratioMap.post_8x8_db.ratioText}${hfRatio !== null ? ` · Lap ${hfRatio.toFixed(2)}×` : ''}` : '—',
      sub: hfLap !== null ? `HF sharpness ${hfLap.toFixed(1)} LapVar` : '-',
      baseline: basePost && basePost.bench5 ? `≤ 3.0 dB · Sensor +${basePost.bench5.fft_8x8_peak_db.toFixed(2)} dB · Lap ${baseHfLap ? baseHfLap.toFixed(1) : '-'}` : '≤ 3.0 dB',
      explain: blockStatus === 'fail'
        ? `Post-VP8 8×8 grid peak (${post8x8.toFixed(2)} dB) exceeds the 3.0 dB threshold.`
        : (blockStatus === 'warn'
          ? 'No 8×8 blocking, but fine surface texture is softer than the iPhone 11 sensor.'
          : 'Clean frequency spectrum with no 8×8 compression grid artifacts.'),
    },
  ];

  const passCount = checks.filter((c) => c.status === 'pass').length;
  const failCount = checks.filter((c) => c.status === 'fail').length;
  const warnCount = checks.filter((c) => c.status === 'warn').length;
  const issues = checks.filter((c) => c.status !== 'pass');

  let headline = `${passCount} / 5 Checks Passed`;
  let tone = 'pass';
  let summary = 'All five pipeline checks align closely with the real iPhone 11 front camera baseline.';
  if (failCount > 0) {
    tone = 'fail';
    headline = `${failCount} ${failCount === 1 ? 'Issue' : 'Issues'} Found (${passCount}/5 Passed)`;
    summary = issues.map((c) => `${c.title}: ${c.explain}`).slice(0, 2).join(' ');
  } else if (warnCount > 0) {
    tone = 'warn';
    headline = `${passCount} / 5 Passed · ${warnCount} ${warnCount === 1 ? 'Warning' : 'Warnings'}`;
    summary = issues.map((c) => `${c.title}: ${c.explain}`).slice(0, 2).join(' ');
  }

  return { tone, headline, summary, passCount, warnCount, failCount, checks, ratios };
}

// Single canonical definition of the three delivered-stream metrics.
// Matches lavfi.signalstats YAVG/YDIF (threshold 0.15) on native yuv420p / NV12 Y plane bytes (zero range scaling).
function computeDeliveredMetrics(frameMeans, adjDiffs) {
  const n = frameMeans.length;
  const lumaMean = n ? mean(frameMeans) : 0;
  const lumaStd = n > 1 ? stddev(frameMeans, lumaMean) : 0;
  // signalstats.YDIF includes frame 0 = 0.0 followed by n-1 adjacent frame MADs
  const ydifs = n > 0 ? [0.0, ...(adjDiffs || [])] : [];
  const diffMean = ydifs.length ? mean(ydifs) : 0;
  const diffMed = adjDiffs && adjDiffs.length ? median(adjDiffs) : 0;
  let nearDupCount = 0;
  let zeroDupCount = 0;
  let holdDupRel = 0;
  for (let i = 0; i < ydifs.length; i++) {
    const d = ydifs[i];
    if (d < NEAR_DUP_MAD_THRESH) nearDupCount++;
  }
  for (let i = 0; i < (adjDiffs ? adjDiffs.length : 0); i++) {
    const d = adjDiffs[i];
    if (d === 0) zeroDupCount++;
    if (diffMed > 1e-4 && d < 0.25 * diffMed) holdDupRel++;
  }
  const nearDupPct = n > 0 ? Number(((nearDupCount / n) * 100).toFixed(2)) : 0;
  return {
    frame_count: n,
    luma_mean: Number(lumaMean.toFixed(1)),
    luma_std: Number(lumaStd.toFixed(3)),
    frame_diff_mean: Number(diffMean.toFixed(3)),
    frame_diff_median: Number(diffMed.toFixed(3)),
    near_dup_count: nearDupCount,
    near_dup_total: n,
    near_dup_pct: nearDupPct,
    near_dup_text: `${nearDupCount}/${n} (${nearDupPct.toFixed(2)}%)`,
    near_dup_thresh: NEAR_DUP_MAD_THRESH,
    zero_dup_count: zeroDupCount,
    hold_dup_rel: holdDupRel,
  };
}

// Pre-run clip gate band verdict (native yuv420p Y, YDIF < 0.15).
// Warns whenever luma_std < 1.4 or near_dup_pct > 2.0%.
function evaluateClipBand(metrics) {
  const std = metrics && Number.isFinite(metrics.luma_std) ? metrics.luma_std : 0;
  const dup = metrics && Number.isFinite(metrics.near_dup_pct) ? metrics.near_dup_pct : 100;
  const diff = metrics && Number.isFinite(metrics.frame_diff_mean) ? metrics.frame_diff_mean : 0;

  if (std >= 1.4 && dup <= 2.0) {
    return {
      band: 'accepted',
      tone: 'pass',
      warn: false,
      label: 'Accepted band',
      summary: `luma_std ${std.toFixed(3)} (>= 1.4) and near_dup ${dup.toFixed(2)}% (<= 2.0%)`,
      reasons: [],
      thresholds: { min_luma_std: 1.4, max_near_dup_pct: 2.0, near_dup_mad_thresh: NEAR_DUP_MAD_THRESH },
    };
  }
  const reasons = [];
  if (std < 1.4) reasons.push(`luma_std ${std.toFixed(3)} < 1.4`);
  if (dup > 2.0) reasons.push(`near_dup ${dup.toFixed(2)}% > 2.0%`);
  if (diff < 0.8) reasons.push(`low frame_diff ${diff.toFixed(3)}`);

  if (std >= 1.0 && dup <= 3.0) {
    return {
      band: 'borderline',
      tone: 'warn',
      warn: true,
      label: 'Borderline (warn)',
      summary: `Borderline: ${reasons.join(', ')}`,
      reasons,
      thresholds: { min_luma_std: 1.4, max_near_dup_pct: 2.0, near_dup_mad_thresh: NEAR_DUP_MAD_THRESH },
    };
  }
  return {
    band: 'below',
    tone: 'fail',
    warn: true,
    label: 'Below band (warn)',
    summary: `Below band: ${reasons.join(', ')}`,
    reasons,
    thresholds: { min_luma_std: 1.4, max_near_dup_pct: 2.0, near_dup_mad_thresh: NEAR_DUP_MAD_THRESH },
  };
}

// Level suggestion lookup table from a clip's at-rest score.
// Driven by the active calibration curve (initially bench nv12_physics.h prior,
// then refit against delivered-stream luma_std after study runs complete).
// Target delivered window: luma_std 2.0..4.0, near_dup <= 1.0%.
function recommendPhysicsLevels(metrics, calibration = null) {
  const cal = normalizeCalibration(calibration || DEFAULT_BENCH_CAL);
  const std = metrics && Number.isFinite(metrics.luma_std) ? Math.max(0, metrics.luma_std) : 0;
  const dup = metrics && Number.isFinite(metrics.near_dup_pct) ? Math.max(0, metrics.near_dup_pct) : 0;
  const calTag = cal.source === 'delivered_fit'
    ? `delivered-calibrated (${cal.sample_count} runs, scale ${cal.scale_factor}x)`
    : 'bench prior';

  let levels;
  let reason;

  if (std >= 4.0 && dup <= 1.0) {
    levels = { phys_flicker: 0, phys_aeawb: 0, phys_vignette: 0, phys_focus: 0, phys_shutter: 1 };
    reason = `Clip already exceeds target luma_std (2–4) with <= 1% near-dups. Keep exposure/flicker ${LEVELS.levelLabel(0)}; motion-gated Shutter ${LEVELS.levelLabel(1)} only.`;
  } else if (std >= 2.0 && std < 4.0 && dup <= 1.0) {
    levels = { phys_flicker: 0, phys_aeawb: 0, phys_vignette: 1, phys_focus: 0, phys_shutter: 1 };
    reason = `Clip sits inside target luma_std (2–4) and <= 1% near-dups. Add optical polish (Vignette ${LEVELS.levelLabel(1)}, Shutter ${LEVELS.levelLabel(1)}) without extra luma drift.`;
  } else {
    const minFl = (dup > 1.0 || std < 1.2) ? 1 : 0;
    const minAe = (std < 1.2 || (std >= 2.0 && dup > 3.0)) ? 1 : 0;
    const focusLv = (std < 0.5 || (std < 1.2 && dup > 2.0)) ? 2 : 1;

    let bestInBand = null;
    let bestFallback = null;
    for (let fl = minFl; fl <= 3; fl++) {
      for (let ae = minAe; ae <= 3; ae++) {
        if (fl === 0 && ae === 0) continue;
        const proj = projectDeliveredLumaStd(std, { phys_aeawb: ae, phys_flicker: fl }, cal);
        // Prefer AE/AWB breathing over stronger Flicker (visually subtler)
        const effort = fl * 2.5 + ae * 1.0;
        if (proj >= 2.0 && proj <= 4.0) {
          const distCenter = Math.abs(proj - 2.6);
          const score = effort * 10 + distCenter;
          if (!bestInBand || score < bestInBand.score) {
            bestInBand = { ae, fl, proj, score };
          }
        } else {
          const bandDist = proj < 2.0 ? (2.0 - proj) : (proj - 4.0);
          const score = bandDist * 100 + effort;
          if (!bestFallback || score < bestFallback.score) {
            bestFallback = { ae, fl, proj, score };
          }
        }
      }
    }
    const chosen = bestInBand || bestFallback || { ae: 1, fl: Math.max(1, minFl), proj: projectDeliveredLumaStd(std, { phys_aeawb: 1, phys_flicker: Math.max(1, minFl) }, cal) };
    levels = {
      phys_flicker: chosen.fl,
      phys_aeawb: chosen.ae,
      phys_vignette: 1,
      phys_focus: focusLv,
      phys_shutter: 1,
    };

    const parts = [];
    if (chosen.ae > 0) parts.push(`AE/AWB ${LEVELS.levelLabel(chosen.ae)} (+${cal.aeawb_std[chosen.ae].toFixed(2)} Y-std)`);
    if (chosen.fl > 0) parts.push(`Flicker ${LEVELS.levelLabel(chosen.fl)} (+${cal.flicker_std[chosen.fl].toFixed(2)} Y-std)`);
    if (focusLv >= 2) parts.push(`Focus ${LEVELS.levelLabel(focusLv)}`);
    else if (dup > 1.0) parts.push(`Focus ${LEVELS.levelLabel(1)}`);
    const liftText = parts.join(' + ');

    if (std >= 2.0 && dup > 1.0) {
      const rangePhrase = std >= 4.0 ? 'luma_std is above target' : 'luma_std is in target range';
      const driftPhrase = chosen.ae === 0 ? 'without extra AE drift' : 'with minimal exposure lift';
      reason = dup > 3.0
        ? `${rangePhrase} but near-dups exceed 3%. ${liftText} break holds; check 30 CFR normalizer if source is 24 fps (${calTag}).`
        : `${rangePhrase} but near-dups exceed 1%. ${liftText} break duplicate frames ${driftPhrase} (${calTag}).`;
    } else if (std >= 1.2) {
      const targetNote = (chosen.proj >= 2.0 && chosen.proj <= 4.0) ? 'into 2–4' : '(closest to 2–4)';
      reason = `Borderline luma_std (${std.toFixed(2)}) ${dup > 1.0 ? 'with near-dups > 1%' : 'with low near-dups'}. ${liftText} project delivered luma_std ${chosen.proj.toFixed(2)} ${targetNote} (${calTag}).`;
    } else if (std >= 0.5) {
      reason = `Low luma_std (${std.toFixed(2)}). ${liftText} lift exposure breathing to projected ${chosen.proj.toFixed(2)} and keep near-dups <= 1% (${calTag}).`;
    } else {
      reason = dup > 5.0
        ? `Flat clip (luma_std ${std.toFixed(2)}) with heavy near-dups (> 5%). ${liftText} project delivered ${chosen.proj.toFixed(2)}; check 30 CFR normalizer (${calTag}).`
        : `Flat clip (luma_std ${std.toFixed(2)}). ${liftText} lift projected delivered luma_std to ${chosen.proj.toFixed(2)} (${calTag}).`;
    }
  }

  const projectedLumaStd = Number(projectDeliveredLumaStd(std, levels, cal).toFixed(2));
  const summary = LEVELS.formatPhysicsSummary(levels);
  const compact = LEVELS.formatPhysicsCompact(levels);
  const compactLabeled = LEVELS.formatPhysicsWithLabels(levels);

  return {
    levels,
    compact,
    compact_labeled: compactLabeled,
    summary,
    target: 'luma_std 2.0–4.0, near_dup <= 1.0%',
    projected_luma_std: projectedLumaStd,
    calibration_source: cal.source,
    calibration_samples: cal.sample_count,
    reason,
  };
}

function parseFfmpegProbeText(stderrText) {
  const s = String(stderrText || '');
  let width = 0, height = 0, fps = 0, codec = 'unknown', durationS = 0, bitrateKbps = 0;
  const vLine = s.match(/Stream\s+#\d+:\d+[^:]*:\s*Video:\s*([^\r\n]+)/i);
  if (vLine) {
    const line = vLine[1];
    const cm = /^([A-Za-z0-9_-]+)/.exec(line.trim());
    if (cm) codec = cm[1].toLowerCase();
    const dm = /\b(\d{2,5})x(\d{2,5})\b/.exec(line);
    if (dm) { width = Number(dm[1]); height = Number(dm[2]); }
    const fm = /([0-9]+(?:\.[0-9]+)?)\s*(?:fps|tbr)\b/i.exec(line);
    if (fm) fps = Number(fm[1]);
  }
  const durM = /Duration:\s*(\d+):(\d+):([0-9.]+)/.exec(s);
  if (durM) {
    durationS = Number(durM[1]) * 3600 + Number(durM[2]) * 60 + Number(durM[3]);
  }
  const brM = /bitrate:\s*(\d+)\s*kb\/s/i.exec(s);
  if (brM) bitrateKbps = Number(brM[1]);
  return { width, height, fps, codec, durationS, bitrateKbps };
}

function summarizeDeliveredStream(frameMeans, adjDiffs, meta = {}, fixtureRefs = null, calibration = null) {
  const dm = computeDeliveredMetrics(frameMeans, adjDiffs);
  const n = dm.frame_count;
  const band = evaluateClipBand(dm);
  const recommendation = recommendPhysicsLevels(dm, calibration);

  const acc = fixtureRefs && fixtureRefs.accepted ? fixtureRefs.accepted : null;
  const flg = fixtureRefs && fixtureRefs.flagged ? fixtureRefs.flagged : null;
  const refSummary = acc ? {
    fixture_file: acc.fixture_file || acc.file || null,
    codec: acc.codec || null,
    frame_count: acc.frame_count || 0,
    luma_std: acc.luma_std,
    frame_diff_mean: acc.frame_diff_mean,
    near_dup_pct: acc.near_dup_pct,
    near_dup_text: acc.near_dup_text,
  } : null;

  return {
    file: meta.file || 'liveness_video',
    source_kind: meta.sourceKind || 'delivered_video',
    analyzed_at: new Date().toISOString(),
    definition: DELIVERED_METRIC_DEF,
    width: meta.width || 0,
    height: meta.height || 0,
    fps: meta.fps ? Number(meta.fps.toFixed(2)) : 0,
    codec: meta.codec || 'unknown',
    duration_s: meta.durationS ? Number(meta.durationS.toFixed(2)) : (meta.fps > 0 && n > 0 ? Number((n / meta.fps).toFixed(2)) : 0),
    bitrate_kbps: meta.bitrateKbps || 0,
    ...dm,
    band,
    recommendation,
    accepted_ref: refSummary,
    flagged_ref: flg ? {
      fixture_file: flg.fixture_file || flg.file || null,
      codec: flg.codec || null,
      frame_count: flg.frame_count || 0,
      luma_std: flg.luma_std,
      frame_diff_mean: flg.frame_diff_mean,
      near_dup_pct: flg.near_dup_pct,
      near_dup_text: flg.near_dup_text,
    } : null,
    vs_accepted: refSummary ? {
      luma_std_ratio: refSummary.luma_std > 1e-6 ? Number((dm.luma_std / refSummary.luma_std).toFixed(2)) : null,
      frame_diff_ratio: refSummary.frame_diff_mean > 1e-6 ? Number((dm.frame_diff_mean / refSummary.frame_diff_mean).toFixed(2)) : null,
      near_dup_delta_pct: Number((dm.near_dup_pct - refSummary.near_dup_pct).toFixed(2)),
    } : null,
  };
}

function analyzeDeliveredVideoAsync(videoPath, { fixtureRefs = null, calibration = null, sourceKind = 'delivered_video', timeoutMs = 60000 } = {}) {
  return new Promise((resolve, reject) => {
    if (!videoPath || typeof videoPath !== 'string') {
      return reject(new Error('Delivered video file not found.'));
    }
    const absPath = path.resolve(videoPath);
    if (!fs.existsSync(absPath)) {
      return reject(new Error('Delivered video file not found.'));
    }
    let st;
    try {
      st = fs.statSync(absPath);
    } catch (e) {
      return reject(new Error(`Could not stat delivered video: ${e.message}`));
    }
    if (!st.isFile() || st.size === 0) {
      return reject(new Error('Delivered video file is empty or invalid.'));
    }
    if (st.size > MAX_VIDEO_BYTES) {
      return reject(new Error('Delivered video exceeds 512 MB analysis limit.'));
    }

    const ffmpeg = getFfmpegPath();
    // Step 1: non-blocking metadata probe via ffmpeg -i stderr
    execFile(ffmpeg, ['-hide_banner', '-i', absPath], {
      encoding: 'utf8',
      timeout: 15000,
      maxBuffer: 2 * 1024 * 1024,
      windowsHide: true,
    }, (probeErr, _stdout, probeStderr) => {
      // Note: ffmpeg -i without output exits non-zero even on valid files; only reject spawn/timeout errors
      if (probeErr && (probeErr.code === 'ENOENT' || probeErr.killed || probeErr.signal === 'SIGTERM')) {
        const msg = probeErr.code === 'ENOENT'
          ? 'ffmpeg binary not found.'
          : (probeErr.killed ? 'ffmpeg metadata probe timed out.' : probeErr.message);
        return reject(new Error(msg));
      }
      const meta = parseFfmpegProbeText(probeStderr || '');
      if (!meta.width || !meta.height) {
        return reject(new Error('Could not read video dimensions from delivered video.'));
      }
      const yBytes = meta.width * meta.height;
      if (yBytes > MAX_VIDEO_PIXELS) {
        return reject(new Error(`Video dimensions ${meta.width}x${meta.height} exceed analysis limit.`));
      }
      // Decode native yuv420p and read only the raw Y plane (0..yBytes) so limited-range 16..235
      // luma values match lavfi.signalstats / clip_score bit-for-bit without 255/219 expansion.
      const cw = (meta.width + 1) >> 1;
      const ch = (meta.height + 1) >> 1;
      const frameBytes = yBytes + 2 * cw * ch;

      const frameMeans = [];
      const adjDiffs = [];
      const prevY = Buffer.allocUnsafe(yBytes);
      let hasPrev = false;
      let carry = Buffer.alloc(0);
      let stderrBuf = '';
      let settled = false;
      let timedOut = false;
      let capped = false;

      // Step 2: stream native yuv420p frames in constant O(W*H) memory
      const proc = spawn(ffmpeg, [
        '-hide_banner', '-v', 'error',
        '-i', absPath,
        '-vsync', '0',
        '-f', 'rawvideo',
        '-pix_fmt', 'yuv420p',
        'pipe:1',
      ], { windowsHide: true });

      const timer = setTimeout(() => {
        timedOut = true;
        try { proc.kill('SIGKILL'); } catch (_) {}
      }, timeoutMs);

      const finish = (err, val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve(val);
      };

      const consumeFrame = (buf) => {
        if (frameMeans.length >= MAX_VIDEO_FRAMES) {
          capped = true;
          try { proc.kill('SIGKILL'); } catch (_) {}
          return;
        }
        let sumY = 0;
        if (hasPrev) {
          let sumAbs = 0;
          for (let i = 0; i < yBytes; i++) {
            const v = buf[i];
            sumY += v;
            sumAbs += Math.abs(v - prevY[i]);
          }
          adjDiffs.push(sumAbs / yBytes);
        } else {
          for (let i = 0; i < yBytes; i++) sumY += buf[i];
        }
        frameMeans.push(sumY / yBytes);
        buf.copy(prevY, 0, 0, yBytes);
        hasPrev = true;
        if (frameMeans.length >= MAX_VIDEO_FRAMES) {
          capped = true;
          try { proc.kill('SIGKILL'); } catch (_) {}
        }
      };

      proc.stdout.on('data', (chunk) => {
        if (settled || capped) return;
        const data = carry.length ? Buffer.concat([carry, chunk]) : chunk;
        let off = 0;
        while (off + frameBytes <= data.length) {
          consumeFrame(data.subarray(off, off + frameBytes));
          off += frameBytes;
          if (capped) break;
        }
        carry = (!capped && off < data.length) ? Buffer.from(data.subarray(off)) : Buffer.alloc(0);
      });

      proc.stderr.on('data', (d) => {
        if (stderrBuf.length < 2048) stderrBuf += d.toString('utf8');
      });

      proc.on('error', (err) => finish(new Error(`ffmpeg decode error: ${err.message}`)));
      proc.on('close', (code) => {
        if (timedOut) {
          return finish(new Error(`ffmpeg decode timed out after ${Math.round(timeoutMs / 1000)}s.`));
        }
        if (code !== 0 && !capped) {
          return finish(new Error(`ffmpeg exited ${code}: ${stderrBuf.trim() || 'decode failed'}`));
        }
        if (frameMeans.length === 0) {
          return finish(new Error('No decodable video frames found in file.'));
        }
        finish(null, summarizeDeliveredStream(frameMeans, adjDiffs, {
          ...meta,
          file: path.basename(absPath),
          sourceKind,
        }, fixtureRefs, calibration));
      });
    });
  });
}

function parseBitrateKbps(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return Math.round(raw);
  const m = /^\s*([0-9]+(?:\.[0-9]+)?)\s*([kKmM]?)/.exec(String(raw || ''));
  if (!m) return 0;
  const val = Number(m[1]);
  if (!Number.isFinite(val)) return 0;
  if (m[2] === 'm' || m[2] === 'M') return Math.round(val * 1000);
  return Math.round(val);
}

function summarizeDumpAsDelivered(metrics, { label = 'dump.bin', fixtureRefs = null, calibration = null } = {}) {
  const pm = metrics && metrics.post_vp8 && metrics.post_vp8.metrics ? metrics.post_vp8.metrics : null;
  const src = (pm && pm.bench2) ? pm : metrics;
  if (!src || !src.bench2 || typeof src.bench2 !== 'object' || Array.isArray(src.bench2)) return null;
  const b1 = (src.bench1 && typeof src.bench1 === 'object' ? src.bench1 : null) || (metrics && metrics.bench1) || {};
  const b2 = src.bench2;
  const fin = (v, fb = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : fb);
  const fc = fin(b2.near_dup_total, fin(b1.frames, 0));
  const dm = {
    frame_count: fc,
    luma_mean: fin(b2.luma_mean, 0),
    luma_std: fin(b2.luma_std, 0),
    frame_diff_mean: fin(b2.frame_diff_mean, 0),
    frame_diff_median: Number(fin(b2.adj_mad_median, 0).toFixed(3)),
    near_dup_count: fin(b2.near_dup_count, 0),
    near_dup_total: fc,
    near_dup_pct: fin(b2.near_dup_pct, 0),
    near_dup_text: typeof b2.near_dup_text === 'string' && b2.near_dup_text ? b2.near_dup_text : `${fin(b2.near_dup_count, 0)}/${fc} (${fin(b2.near_dup_pct, 0).toFixed(2)}%)`,
    near_dup_thresh: fin(b2.near_dup_thresh, NEAR_DUP_MAD_THRESH),
    zero_dup_count: fin(b2.zero_diff_frames, 0),
    hold_dup_rel: fin(b2.hold_dup_frames, 0),
  };
  const band = evaluateClipBand(dm);
  const recommendation = recommendPhysicsLevels(dm, calibration);
  const acc = fixtureRefs && fixtureRefs.accepted ? fixtureRefs.accepted : null;
  const flg = fixtureRefs && fixtureRefs.flagged ? fixtureRefs.flagged : null;
  const refSummary = acc ? {
    fixture_file: acc.fixture_file || acc.file || null,
    codec: acc.codec || null,
    frame_count: acc.frame_count || 0,
    luma_std: acc.luma_std,
    frame_diff_mean: acc.frame_diff_mean,
    near_dup_pct: acc.near_dup_pct,
    near_dup_text: acc.near_dup_text,
  } : null;

  return {
    file: pm ? `${label} (post-VP8)` : `${label} (pre-encode NV12)`,
    source_kind: pm ? 'post_vp8_dump' : 'nv12_dump',
    analyzed_at: new Date().toISOString(),
    definition: DELIVERED_METRIC_DEF,
    width: fin(b1.w, 0),
    height: fin(b1.h, 0),
    fps: fin(b2.d_pts_mean_ms, 0) > 0 ? Number((1000 / b2.d_pts_mean_ms).toFixed(2)) : 30,
    codec: pm ? 'vp8' : 'nv12',
    duration_s: (fin(b2.d_pts_mean_ms, 0) > 0 && dm.frame_count > 0) ? Number(((dm.frame_count * b2.d_pts_mean_ms) / 1000).toFixed(2)) : 0,
    bitrate_kbps: (metrics && metrics.post_vp8 && metrics.post_vp8.bitrate) ? parseBitrateKbps(metrics.post_vp8.bitrate) : 0,
    ...dm,
    band,
    recommendation,
    accepted_ref: refSummary,
    flagged_ref: flg ? {
      fixture_file: flg.fixture_file || flg.file || null,
      codec: flg.codec || null,
      frame_count: flg.frame_count || 0,
      luma_std: flg.luma_std,
      frame_diff_mean: flg.frame_diff_mean,
      near_dup_pct: flg.near_dup_pct,
      near_dup_text: flg.near_dup_text,
    } : null,
    vs_accepted: refSummary ? {
      luma_std_ratio: refSummary.luma_std > 1e-6 ? Number((dm.luma_std / refSummary.luma_std).toFixed(2)) : null,
      frame_diff_ratio: refSummary.frame_diff_mean > 1e-6 ? Number((dm.frame_diff_mean / refSummary.frame_diff_mean).toFixed(2)) : null,
      near_dup_delta_pct: Number((dm.near_dup_pct - refSummary.near_dup_pct).toFixed(2)),
    } : null,
  };
}

module.exports = {
  VP8_PROFILES,
  NEAR_DUP_MAD_THRESH,
  DELIVERED_METRIC_DEF,
  computeDeliveredMetrics,
  evaluateClipBand,
  recommendPhysicsLevels,
  resolveVp8Profile,
  computePeriodicHoldMetrics,
  computeMetricRatios,
  loadFrames,
  analyzeFrames,
  vp8Roundtrip,
  vp8RoundtripAsync,
  benchDumpFile,
  benchDumpFileAsync,
  evaluateOracleVerdict,
  summarizeDeliveredStream,
  summarizeDumpAsDelivered,
  analyzeDeliveredVideoAsync,
  parseFfmpegProbeText,
  getFfmpegPath,
};
