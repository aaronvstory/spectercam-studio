'use strict';

let tStart = 0, tElapsed = 0, tHandle = null;
let curVerdict = 'pending', curMask = 'no';
let attachedBinPath = null, attachedHarPath = null;
let allRuns = [];

function $(id) { return document.getElementById(id); }

function escHtml(v) {
  return String(v === null || v === undefined ? '' : v)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function toast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.style.display = 'block';
  clearTimeout(window._tt);
  window._tt = setTimeout(() => { el.style.display = 'none'; }, 3200);
}

function fmtClock(ms) {
  const s = Math.floor(ms / 1000);
  const m = Math.floor(s / 60);
  const d = Math.floor((ms % 1000) / 100);
  return `${String(m).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}.${d}`;
}

function fmtV(v, digits = 3, suf = '') {
  if (v === null || v === undefined || Number.isNaN(v)) return '-';
  return typeof v === 'number' ? v.toFixed(digits) + suf : String(v) + suf;
}

function setPick(id, val) {
  document.querySelectorAll(`#${id} .pp`).forEach(b => b.classList.toggle('on', b.dataset.v === val));
}

document.querySelectorAll('#pick_verdict .pp').forEach(b => {
  b.onclick = () => { curVerdict = b.dataset.v; setPick('pick_verdict', curVerdict); };
});
document.querySelectorAll('#pick_mask .pp').forEach(b => {
  b.onclick = () => { curMask = b.dataset.v; setPick('pick_mask', curMask); };
});
document.querySelectorAll('[data-preset]').forEach(b => {
  b.onclick = () => {
    $('f_label').value = b.dataset.preset;
    curVerdict = b.dataset.verdict;
    setPick('pick_verdict', curVerdict);
  };
});

document.querySelectorAll('.tab').forEach(btn => {
  btn.onclick = () => {
    document.querySelectorAll('.tab').forEach(b => b.classList.remove('on'));
    btn.classList.add('on');
    document.querySelectorAll('.pane').forEach(p => p.classList.remove('on'));
    $('pane_' + btn.dataset.tab).classList.add('on');
    if (btn.dataset.tab !== 'capture') refreshManifest();
  };
});

$('btn_open_runs').onclick = () => window.studio.openRunsDir();
$('btn_exp_csv').onclick = async () => {
  const r = await window.studio.exportFile('csv');
  if (r.ok) toast('Exported CSV -> ' + r.path);
};
$('btn_exp_md').onclick = async () => {
  const r = await window.studio.exportFile('md');
  if (r.ok) toast('Exported Markdown -> ' + r.path);
};

async function persistInputs() {
  await window.studio.saveSettings({
    ip: $('f_ip').value.trim(),
    sshKey: $('f_key').value.trim(),
    vp8Bitrate: $('f_bitrate').value.trim() || '1000k',
  });
}

async function probePhone() {
  await persistInputs();
  const ip = $('f_ip').value.trim();
  $('d_ip').textContent = ip || 'Not set';
  if (!ip) {
    $('d_mode').textContent = 'offline';
    $('d_mode').className = 'pill p-dim';
    return;
  }
  $('d_mode').textContent = 'probing...';
  const d = await window.studio.probeDevice({ ip, sshKey: $('f_key').value.trim() });
  if (!d.online) {
    $('d_mode').textContent = 'offline';
    $('d_mode').className = 'pill p-bad';
    $('cap_log').textContent = `Probe failed (${ip}): ${d.error || 'unreachable'}`;
    return;
  }
  $('d_ver').textContent = 'v' + d.build_ver;
  $('d_sha').textContent = d.engine_text_sha8;
  $('d_mode').textContent = d.engine_mode;
  $('d_mode').className = 'pill ' + (d.engine_mode === 'DEV' ? 'p-ok' : 'p-warn');
  $('d_tun').textContent = `${d.poolguard}/${d.coltag}/${d.lowlat}/${d.grain}/${d.mirror}`;
  $('d_clip').textContent = `${d.clip_name} (${d.clip_sha8})`;
  $('cap_log').textContent = `Connected: v${d.build_ver} (${d.engine_mode}, __text=${d.engine_text_sha8}) pg/ct/ll/gr/mir=${d.poolguard}/${d.coltag}/${d.lowlat}/${d.grain}/${d.mirror} clip=${d.clip_name} (${d.clip_sha8})`;
}
$('btn_probe').onclick = probePhone;

$('btn_start').onclick = async () => {
  tStart = performance.now() - tElapsed;
  $('timer_box').classList.add('live');
  $('cap_state').textContent = 'RECORDING';
  $('cap_state').className = 'pill p-bad';
  $('btn_start').disabled = true;
  $('btn_stop').disabled = false;
  $('clock_sub').textContent = 'Live run running — click Stop when verdict appears';
  tHandle = setInterval(() => {
    tElapsed = performance.now() - tStart;
    $('clock').textContent = fmtClock(tElapsed);
  }, 100);
  if ($('f_arm_dump').checked) {
    const r = await window.studio.armDump({ ip: $('f_ip').value.trim(), sshKey: $('f_key').value.trim(), frames: 60 });
    $('cap_log').textContent = r.message;
    toast(r.message);
  }
};

$('btn_stop').onclick = () => {
  clearInterval(tHandle); tHandle = null;
  $('timer_box').classList.remove('live');
  $('cap_state').textContent = `STOPPED (${fmtClock(tElapsed)})`;
  $('cap_state').className = 'pill p-ok';
  $('btn_start').disabled = false;
  $('btn_stop').disabled = true;
  $('clock_sub').textContent = 'Pick Verdict & Mask, attach any .bin/.har, then click Save Run';
};

$('btn_reset').onclick = () => {
  clearInterval(tHandle); tHandle = null; tElapsed = 0;
  $('clock').textContent = '00:00.0';
  $('timer_box').classList.remove('live');
  $('cap_state').textContent = 'IDLE';
  $('cap_state').className = 'pill p-dim';
  $('btn_start').disabled = false;
  $('btn_stop').disabled = true;
};

function wireDropZone(zoneId, nameId, filters, onSelect) {
  const dz = $(zoneId);
  dz.onclick = async () => {
    const f = await window.studio.pickFile({ title: 'Select artifact', filters });
    if (f) { $(nameId).textContent = `${f.name} (${(f.size / 1024).toFixed(1)} KB)`; onSelect(f.path); }
  };
  dz.ondragover = (e) => { e.preventDefault(); dz.classList.add('drag'); };
  dz.ondragleave = () => dz.classList.remove('drag');
  dz.ondrop = (e) => {
    e.preventDefault(); dz.classList.remove('drag');
    const file = e.dataTransfer.files[0];
    if (!file) return;
    const fp = window.studio.pathForFile(file);
    if (fp) { $(nameId).textContent = `${file.name} (${(file.size / 1024).toFixed(1)} KB)`; onSelect(fp); }
  };
}
wireDropZone('drop_bin', 'bin_name', [{ name: 'NV12 Dump', extensions: ['bin'] }], p => { attachedBinPath = p; });
wireDropZone('drop_har', 'har_name', [{ name: 'HAR Archive', extensions: ['har', 'json'] }], p => { attachedHarPath = p; });

$('btn_save').onclick = async () => {
  await persistInputs();
  const label = $('f_label').value.trim();
  if (!label) return toast('Enter a run label first');
  const durStr = tElapsed > 0 ? `[${(tElapsed / 1000).toFixed(1)}s] ` : '';
  const notes = (durStr + $('f_notes').value.trim()).trim();
  $('btn_save').disabled = true;
  $('cap_log').textContent = 'Saving run and computing deterministic VP8 bench...';
  try {
    const res = await window.studio.saveRun({
      label,
      ip: $('f_ip').value.trim(),
      sshKey: $('f_key').value.trim(),
      vp8Bitrate: $('f_bitrate').value.trim() || '1000k',
      verdict: curVerdict,
      mask: curMask,
      notes,
      pullDevDump: $('f_arm_dump').checked && !attachedBinPath,
      binPath: attachedBinPath,
      harPath: attachedHarPath,
    });
    if (!res.ok) throw new Error(res.error || 'Save failed');
    $('cap_log').textContent = JSON.stringify(res.row, null, 2);
    toast('Saved run: ' + label);
    attachedBinPath = null; attachedHarPath = null;
    $('bin_name').textContent = 'Click or drop a .bin dump to compute Pre + Deterministic Post-VP8 + HF metrics';
    $('har_name').textContent = 'Click or drop an exported .har file for request, SDP, and detect timeline';
    await refreshManifest();
  } catch (e) {
    $('cap_log').textContent = 'ERROR: ' + e.message;
    toast('Error: ' + e.message);
  } finally {
    $('btn_save').disabled = false;
  }
};

function drawChart(cA, cB) {
  const cv = $('cmp_chart');
  const ctx = cv.getContext('2d');
  const W = cv.width, H = cv.height;
  ctx.clearRect(0, 0, W, H);
  const groups = [
    { name: 'Post-VP8 b3', s: cA.sensor_post_b3, a: cA.ours_post_b3, b: cB.ours_post_b3, max: Math.max(0.8, cA.sensor_post_b3 || 0, cA.ours_post_b3 || 0, cB.ours_post_b3 || 0) * 1.15 },
    { name: 'HF LapVar',   s: cA.sensor_pre_hf_lap, a: cA.ours_pre_hf_lap, b: cB.ours_pre_hf_lap, max: Math.max(100, cA.sensor_pre_hf_lap || 0, cA.ours_pre_hf_lap || 0, cB.ours_pre_hf_lap || 0) * 1.15 },
    { name: 'Post Lag-1',  s: Math.abs(cA.sensor_post_lag1 || 0), a: Math.abs(cA.ours_post_lag1 || 0), b: Math.abs(cB.ours_post_lag1 || 0), max: 1.0 },
    { name: 'Pre b3',      s: cA.sensor_pre_b3, a: cA.ours_pre_b3, b: cB.ours_pre_b3, max: Math.max(6, cA.sensor_pre_b3 || 0, cA.ours_pre_b3 || 0, cB.ours_pre_b3 || 0) * 1.15 },
  ];
  const padL = 16, padB = 28, padT = 22, usableH = H - padB - padT;
  const gw = (W - padL * 2) / groups.length;
  const colors = ['#3cd070', '#f5c842', '#58a6ff'];
  const legends = ['Sensor', 'Run A', 'Run B'];

  ctx.font = '11px ui-monospace, Menlo, monospace';
  legends.forEach((lg, i) => {
    ctx.fillStyle = colors[i];
    ctx.fillRect(padL + i * 86, 6, 9, 9);
    ctx.fillStyle = '#b4bccd';
    ctx.fillText(lg, padL + i * 86 + 14, 14);
  });

  groups.forEach((g, gi) => {
    const gx = padL + gi * gw + 14;
    const vals = [g.s, g.a, g.b];
    const bw = 20;
    vals.forEach((v, vi) => {
      if (v === null || v === undefined || Number.isNaN(v)) return;
      const h = Math.max(2, Math.min(usableH, (v / g.max) * usableH));
      ctx.fillStyle = colors[vi];
      ctx.fillRect(gx + vi * (bw + 5), padT + usableH - h, bw, h);
    });
    ctx.fillStyle = '#7b8498';
    ctx.fillText(g.name, gx, H - 9);
  });
}

function renderOracleView(rA, rB) {
  const cA = (rA && rA.comparison) || {}, cB = (rB && rB.comparison) || {};
  $('k_pb3').textContent = fmtV(cA.ours_post_b3, 3);
  $('k_ratio').textContent = cA.post_b3_ratio ? `${cA.post_b3_ratio}x vs sensor (${fmtV(cA.sensor_post_b3, 3)})` : 'no dump attached';
  $('k_lag').textContent = fmtV(cA.ours_post_lag1, 4);
  $('k_lags').textContent = 'sensor ' + fmtV(cA.sensor_post_lag1, 4);
  $('k_8x8').textContent = fmtV(cA.ours_post_8x8, 2, ' dB');
  $('k_8x8s').textContent = 'sensor ' + fmtV(cA.sensor_post_8x8, 2, ' dB');
  $('k_hf').textContent = cA.ours_pre_hf_lap != null ? 'Lap ' + cA.ours_pre_hf_lap.toFixed(1) : '-';
  $('k_hfs').textContent = 'sensor Lap ' + fmtV(cA.sensor_pre_hf_lap, 1);

  drawChart(cA, cB);

  const rows = [
    ['Pre-Encode b3_int', fmtV(cA.sensor_pre_b3, 3), fmtV(cA.ours_pre_b3, 3), fmtV(cB.ours_pre_b3, 3)],
    ['Post-VP8 b3_int', fmtV(cA.sensor_post_b3, 3), fmtV(cA.ours_post_b3, 3), fmtV(cB.ours_post_b3, 3)],
    ['Post-VP8 Ratio', '1.000x', cA.post_b3_ratio ? cA.post_b3_ratio + 'x' : '-', cB.post_b3_ratio ? cB.post_b3_ratio + 'x' : '-'],
    ['Post-VP8 lag-1', fmtV(cA.sensor_post_lag1, 4), fmtV(cA.ours_post_lag1, 4), fmtV(cB.ours_post_lag1, 4)],
    ['Post-VP8 8x8 FFT', fmtV(cA.sensor_post_8x8, 2, ' dB'), fmtV(cA.ours_post_8x8, 2, ' dB'), fmtV(cB.ours_post_8x8, 2, ' dB')],
    ['Pre HF LapVar', fmtV(cA.sensor_pre_hf_lap, 1), fmtV(cA.ours_pre_hf_lap, 1), fmtV(cB.ours_pre_hf_lap, 1)],
    ['Pre HF HP_E', fmtV(cA.sensor_pre_hf_hp, 2), fmtV(cA.ours_pre_hf_hp, 2), fmtV(cB.ours_pre_hf_hp, 2)],
    ['Verdict', 'control', (rA && rA.manifest && rA.manifest.verdict) || '-', (rB && rB.manifest && rB.manifest.verdict) || '-'],
  ];
  $('ora_cmp_body').innerHTML = rows.map(x => `<tr><td><b>${escHtml(x[0])}</b></td><td class="m">${escHtml(x[1])}</td><td class="m">${escHtml(x[2])}</td><td class="m">${escHtml(x[3])}</td></tr>`).join('');

  const h = rA && rA.har;
  if (h) {
    const sdpTxt = [
      'Constraints: ' + JSON.stringify(h.media_constraints || {}, null, 2),
      h.sdp_lines && h.sdp_lines.length ? '\nSDP video lines:\n' + h.sdp_lines.join('\n') : '',
    ].join('\n');
    $('ora_sdp').textContent = sdpTxt;
    const tr = (h.detect_summary && h.detect_summary.transitions) || [];
    $('ora_detect').textContent = tr.length
      ? `${h.detect_summary.total_frames} frames (${h.detect_summary.first_t_s}s .. ${h.detect_summary.last_t_s}s)\n` + tr.map(t => `+${Number(t.t_s).toFixed(2)}s  ${t.mask}`).join('\n')
      : `${h.ws_frame_count} WS frames parsed (0 detect transitions)`;
    $('ora_req_body').innerHTML = (h.requests || []).slice(0, 100).map(rq =>
      `<tr><td class="m">+${Number(rq.t_s).toFixed(2)}</td><td class="m">${escHtml(rq.status)}</td><td class="m">${escHtml(rq.method)}</td><td class="m">${escHtml(rq.path)}</td><td class="m">${escHtml(rq.time_ms)}</td></tr>`
    ).join('');
  } else {
    $('ora_sdp').textContent = 'No HAR attached to this run.';
    $('ora_detect').textContent = 'No HAR attached to this run.';
    $('ora_req_body').innerHTML = '';
  }
}

async function loadOracle() {
  const a = $('sel_runA').value;
  const b = $('sel_runB').value;
  if (!a) return;
  const rA = await window.studio.analyzeRun(a);
  const rB = b ? await window.studio.analyzeRun(b) : null;
  renderOracleView(rA, rB);
}
$('sel_runA').onchange = loadOracle;
$('sel_runB').onchange = loadOracle;

$('btn_quick_drop').onclick = async () => {
  const f = await window.studio.pickFile({
    title: 'Quick Inspect Dump or HAR',
    filters: [{ name: 'Run Artifacts', extensions: ['bin', 'har', 'json'] }],
  });
  if (!f) return;
  toast('Analyzing ' + f.name + '...');
  const res = await window.studio.importQuickAnalyze(f.path);
  if (!res.ok) return toast(res.error);
  renderOracleView(res, null);
  toast('Loaded ' + f.name);
};

async function refreshManifest() {
  const d = await window.studio.listRuns();
  allRuns = d.rows || [];
  const tbody = $('ledger_body');
  tbody.innerHTML = '';
  const selA = $('sel_runA'), selB = $('sel_runB');
  const prevA = selA.value, prevB = selB.value;
  selA.innerHTML = '';
  selB.innerHTML = '<option value="">(None)</option>';
  allRuns.slice().reverse().forEach(row => {
    const tr = document.createElement('tr');
    tr.style.cursor = 'pointer';
    const vc = row.verdict === 'PASS' || row.verdict === 'control' ? 'p-ok' : (row.verdict === 'FAIL' ? 'p-bad' : 'p-dim');
    tr.innerHTML = `
      <td class="m">${escHtml(row.timestamp || '')}</td>
      <td class="m"><b>${escHtml(row.label || '')}</b></td>
      <td class="m">${escHtml(row.build_ver || '-')} / ${escHtml(row.engine_text_sha8 || '-')}</td>
      <td class="m">${escHtml(row.poolguard)}/${escHtml(row.coltag)}/${escHtml(row.lowlat)}/${escHtml(row.grain)}/${escHtml(row.mirror)}</td>
      <td class="m">${escHtml(row.clip_sha8 || '-')}</td>
      <td class="m">${escHtml(row.pre_b3_int || '-')}</td>
      <td class="m">${escHtml(row.post_b3_int || '-')} (${escHtml(row.post_b3_ratio || '-')})</td>
      <td class="m">${escHtml(row.post_8x8_db || '-')}</td>
      <td class="m">${escHtml(row.pre_hf_lap || '-')}</td>
      <td><span class="pill ${vc}">${escHtml(row.verdict || '-')}</span></td>
      <td class="m">${escHtml(row.mask_present || '-')}</td>
      <td class="wrap">${escHtml(row.notes || '')}</td>`;
    tr.onclick = () => {
      document.querySelector('[data-tab="oracle"]').click();
      selA.value = row.label;
      loadOracle();
    };
    tbody.appendChild(tr);
    selA.add(new Option(`${row.label} (${row.verdict})`, row.label));
    selB.add(new Option(`${row.label} (${row.verdict})`, row.label));
  });
  if (prevA && [...selA.options].some(o => o.value === prevA)) selA.value = prevA;
  if (prevB && [...selB.options].some(o => o.value === prevB)) selB.value = prevB;
  if (selA.value) loadOracle();
}

(async function init() {
  const meta = await window.studio.getMeta();
  if (meta.platform === 'darwin') document.body.classList.add('mac');
  $('app_ver').textContent = 'v' + meta.version;
  $('f_ip').value = meta.settings.ip || '';
  $('f_key').value = meta.settings.sshKey || '~/.ssh/id_ed25519';
  $('f_bitrate').value = meta.settings.vp8Bitrate || '1000k';
  if (meta.settings.ip) probePhone();
  await refreshManifest();
})();
