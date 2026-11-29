'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, spawn } = require('child_process');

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
    return frames.filter(f => f.w === targetSize[0] && f.h === targetSize[1]);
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

  // Bench 2: Cadence
  const dPts = [], dEmit = [], adjMads = [];
  let zeroDups = 0;
  for (let i = 1; i < frames.length; i++) {
    if (frames[i].pts_ns > 0 && frames[i - 1].pts_ns > 0) {
      dPts.push((frames[i].pts_ns - frames[i - 1].pts_ns) / 1e6);
    }
    if (frames[i].emit_ns > 0 && frames[i - 1].emit_ns > 0) {
      dEmit.push((frames[i].emit_ns - frames[i - 1].emit_ns) / 1e6);
    }
    const y1 = frames[i - 1].y, y2 = frames[i].y;
    let sumAbs = 0;
    for (let p = 0; p < y1.length; p++) sumAbs += Math.abs(y2[p] - y1[p]);
    const mad = sumAbs / y1.length;
    adjMads.push(mad);
    if (mad === 0.0) zeroDups++;
  }
  const medMad = adjMads.length ? median(adjMads) : 0;
  const maxMad = adjMads.length ? Math.max(...adjMads) : 0;
  const maxRatio = medMad > 1e-6 ? (maxMad / medMad) : 0;
  const dPtsMean = mean(dPts);
  const dPtsStd = stddev(dPts, dPtsMean);
  const b2 = {
    d_pts_mean_ms: dPtsMean,
    d_pts_std_ms: dPtsStd,
    d_pts_p95_ms: percentile(dPts, 95),
    d_emit_mean_ms: mean(dEmit),
    zero_diff_frames: zeroDups,
    adj_mad_median: medMad,
    adj_mad_max_ratio: maxRatio,
    pass: Boolean(adjMads.length > 0 && zeroDups === 0),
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

function vp8Roundtrip(rawFrames, { bitrate = '1000k', fps = 0, targetSize = null } = {}) {
  const matched = selectGeometry(rawFrames, targetSize);
  if (!matched.length) return { frames: [], error: 'No frames matched geometry' };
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

function benchDumpFile(dumpPath, { baseline = null, targetSize = [640, 480], bitrate = '1000k', fps = 0, runVp8 = true } = {}) {
  const frames = loadFrames(dumpPath);
  const pre = analyzeFrames(frames, baseline, targetSize);
  const out = { ...pre };
  if (runVp8) {
    const rt = vp8Roundtrip(frames, { bitrate, fps, targetSize });
    if (rt.frames.length) {
      const basePost = (baseline && baseline.post_vp8 && baseline.post_vp8.metrics) || baseline;
      out.post_vp8 = {
        bitrate,
        fps: rt.fps,
        metrics: analyzeFrames(rt.frames, basePost, targetSize),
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

async function vp8RoundtripAsync(rawFrames, { bitrate = '1000k', fps = 0, targetSize = null } = {}) {
  const matched = selectGeometry(rawFrames, targetSize);
  if (!matched.length) return { frames: [], error: 'No frames matched geometry' };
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

async function benchDumpFileAsync(dumpPath, { baseline = null, targetSize = [640, 480], bitrate = '1000k', fps = 0, runVp8 = true } = {}) {
  const frames = loadFrames(dumpPath);
  const pre = analyzeFrames(frames, baseline, targetSize);
  const out = { ...pre };
  if (runVp8) {
    const rt = await vp8RoundtripAsync(frames, { bitrate, fps, targetSize });
    if (rt.frames.length) {
      const basePost = (baseline && baseline.post_vp8 && baseline.post_vp8.metrics) || baseline;
      out.post_vp8 = {
        bitrate,
        fps: rt.fps,
        metrics: analyzeFrames(rt.frames, basePost, targetSize),
      };
    } else if (rt.error) {
      out.vp8_error = rt.error;
    }
  }
  return out;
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

  const cadOk = Boolean(b2.pass && (b2.zero_diff_frames || 0) === 0);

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

  const checks = [
    {
      id: 'format',
      title: 'Format & Color',
      status: fmtOk ? 'pass' : 'fail',
      value: `${b1.fourcc} · ${b1.w}×${b1.h}`,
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
      sub: `${b2.zero_diff_frames || 0} frozen · ${b1.frames} frames`,
      baseline: baseline && baseline.bench2 ? `${baseline.bench2.d_pts_mean_ms.toFixed(1)} ms · 0 frozen` : '66.7 ms · 0 frozen',
      explain: cadOk
        ? 'Frames advance smoothly with no duplicate or frozen frames.'
        : `Detected ${b2.zero_diff_frames || 0} frozen duplicate frames in the capture.`,
    },
    {
      id: 'grain',
      title: 'Grain Variance (VP8)',
      status: grainStatus,
      value: postB3 !== null ? postB3.toFixed(3) : (b3.b_intercept || 0).toFixed(3),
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

  return { tone, headline, summary, passCount, warnCount, failCount, checks };
}

module.exports = {
  loadFrames,
  analyzeFrames,
  vp8Roundtrip,
  vp8RoundtripAsync,
  benchDumpFile,
  benchDumpFileAsync,
  evaluateOracleVerdict,
  getFfmpegPath,
};
