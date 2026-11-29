'use strict';

(function () {
  const $ = (id) => document.getElementById(id);
  const api = window.studio;

  const S = {
    meta: null,
    settings: { ip: '', sshKey: '', proxyPort: 8888, vp8Bitrate: '1000k', size: '640x480' },
    device: null,
    proxy: null,
    tester: null,
    probing: false,
    view: 'capture',
    runs: [],
    compareSet: new Set(),
    runsFilter: 'ALL',
    runsQuery: '',
    drawerLabel: null,
    // Capture state
    capturing: false,
    tStart: 0,
    tElapsed: 0,
    tHandle: null,
    verdict: 'PASS',
    mask: 'no',
    binPath: null,
    harPath: null,
    // Analyze state
    currentA: null,
    currentB: null,
    activeHarSource: null,
    // Updater state
    update: { state: 'idle' },
  };

  function esc(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function fmtClock(ms) {
    const s = Math.floor(ms / 1000);
    const m = Math.floor(s / 60);
    const d = Math.floor((ms % 1000) / 100);
    return `${String(m).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}.${d}`;
  }

  function fmtNum(v, digits = 3, suf = '') {
    if (v === null || v === undefined || Number.isNaN(v)) return '—';
    return typeof v === 'number' ? v.toFixed(digits) + suf : String(v) + suf;
  }

  function fmtBytes(b) {
    if (!b) return '0 B';
    if (b >= 1048576) return `${(b / 1048576).toFixed(1)} MB`;
    if (b >= 1024) return `${(b / 1024).toFixed(1)} KB`;
    return `${b} B`;
  }

  function toast(msg, { tone = '', action = null, ms = 3600 } = {}) {
    const host = $('toasts');
    while (host.children.length >= 2) host.firstChild.remove();
    const el = document.createElement('div');
    el.className = `toast${tone ? ' ' + tone : ''}`;
    const span = document.createElement('span');
    span.textContent = msg;
    el.appendChild(span);
    if (action) {
      const btn = document.createElement('button');
      btn.className = 'btn btn-sm btn-primary';
      btn.type = 'button';
      btn.textContent = action.label;
      btn.onclick = () => { action.onClick(); el.remove(); };
      el.appendChild(btn);
    }
    host.appendChild(el);
    const timer = setTimeout(() => el.remove(), ms);
    return () => { clearTimeout(timer); el.remove(); };
  }

  function copyText(text, label) {
    if (!text) return;
    navigator.clipboard.writeText(text).then(
      () => toast(`Copied ${label}: ${text}`, { tone: 'ok', ms: 2200 }),
      () => toast(`Could not copy ${label}`, { tone: 'bad' })
    );
  }

  function logActivity(msg, tone = '') {
    const list = $('activity_log');
    if (!list) return;
    const now = new Date();
    const ts = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`;
    const row = document.createElement('div');
    row.className = `act-row${tone ? ' ' + tone : ''}`;
    row.innerHTML = `<span class="act-t num">${ts}</span><span class="act-msg">${esc(msg)}</span>`;
    list.prepend(row);
    while (list.children.length > 40) list.lastChild.remove();
  }

  // ==================== NAVIGATION ====================
  function switchView(name) {
    S.view = name;
    document.querySelectorAll('.nav-item').forEach((b) => {
      b.classList.toggle('on', b.dataset.view === name);
    });
    document.querySelectorAll('.view').forEach((v) => {
      v.classList.toggle('on', v.id === `view_${name}`);
    });
    closeDrawer();
    if (name === 'analyze') {
      if (!S.currentA && S.runs.length) {
        const preferred = S.runs[S.runs.length - 1];
        if (preferred) {
          $('sel_runA').value = preferred.label;
          loadSelectedOracle();
        }
      } else if (S.currentA) {
        requestAnimationFrame(() => drawComparisonChart(S.currentA.comparison, S.currentB && S.currentB.comparison));
      }
    } else if (name === 'runs') {
      renderRunsTable();
    }
  }

  // ==================== PROXY & QR UI ====================
  function renderProxyUI(p) {
    if (!p) return;
    S.proxy = p;
    const chip = $('top_proxy_chip');
    const dot = $('top_proxy_dot');
    const addr = $('top_proxy_addr');
    const pill = $('proxy_pill');

    if (p.recording) {
      chip.className = 'top-chip recording';
      dot.className = 'dot bad';
      addr.textContent = `Capturing · ${p.lanIp}:${p.port}`;
      pill.className = 'status-pill tone-live';
      pill.textContent = 'Capturing Traffic';
    } else if (p.running) {
      chip.className = 'top-chip';
      dot.className = 'dot ok';
      addr.textContent = `Proxy ${p.lanIp}:${p.port}`;
      pill.className = 'status-pill tone-done';
      pill.textContent = 'Proxy Listening';
    } else {
      chip.className = 'top-chip';
      dot.className = 'dot';
      addr.textContent = 'Proxy Stopped';
      pill.className = 'status-pill tone-idle';
      pill.textContent = 'Stopped';
    }

    $('proxy_ip_val').textContent = p.lanIp || '127.0.0.1';
    $('proxy_port_val').textContent = String(p.port || 8888);
    $('proxy_ca_url').textContent = p.caUrl || `http://${p.lanIp}:${p.port}/ca.crt`;

    if (p.qrSvg && $('qr_box').dataset.url !== p.setupUrl) {
      $('qr_box').innerHTML = p.qrSvg;
      $('qr_box').dataset.url = p.setupUrl || '';
    }

    const st = p.stats || {};
    $('stat_reqs').textContent = String(st.requests || 0);
    $('stat_ws').textContent = String(st.wsFrames || 0);
    $('stat_detect').textContent = String(st.detectEvents || 0);
    $('stat_mask').textContent = st.lastDetectMask || '—';
  }

  // ==================== CAMERA TESTER UI ====================
  function renderTesterUI(t) {
    if (!t) return;
    S.tester = t;

    const pill = $('tester_status_pill');
    const toggleBtn = $('btn_tester_toggle');
    const toggleLbl = $('btn_tester_toggle_lbl');
    const clientsPill = $('tester_clients_pill');
    const navBadge = $('nav_tester_count');

    if (t.running) {
      pill.className = 'status-pill tone-done';
      pill.textContent = `HTTPS :${t.httpsPort}`;
      toggleBtn.className = 'btn btn-sm';
      toggleBtn.querySelector('[data-icon]').replaceChildren(window.StudioIcons.createIcon('stop', 13));
      toggleLbl.textContent = 'Stop Server';
      $('btn_tester_open_local').disabled = false;
    } else {
      pill.className = 'status-pill tone-idle';
      pill.textContent = 'Stopped';
      toggleBtn.className = 'btn btn-sm btn-primary';
      toggleBtn.querySelector('[data-icon]').replaceChildren(window.StudioIcons.createIcon('play', 13));
      toggleLbl.textContent = 'Start Server';
      $('btn_tester_open_local').disabled = true;
    }

    $('tester_https_url').textContent = t.httpsUrl || '—';
    $('tester_local_url').textContent = t.localUrl || '—';
    if (t.qrSvg && $('tester_qr_box').dataset.url !== t.httpsUrl) {
      $('tester_qr_box').innerHTML = t.qrSvg;
      $('tester_qr_box').dataset.url = t.httpsUrl || '';
    }

    const n = t.clientCount || 0;
    navBadge.hidden = n === 0;
    navBadge.textContent = String(n);
    clientsPill.className = `status-pill ${n > 0 ? 'tone-done' : 'tone-idle'}`;
    clientsPill.textContent = n === 1 ? '1 Connected' : `${n} Connected`;

    const wrap = $('tester_clients_wrap');
    if (!n) {
      wrap.innerHTML = `
        <div class="tester-empty">
          <span class="empty-ico" data-icon="camera" data-size="22"></span>
          <b>Waiting for iPhone connection</b>
          <p>Scan the QR code with iPhone Camera (after installing the Studio CA on Live Capture), or open the local URL via USB <code>iproxy</code>.</p>
        </div>
      `;
      window.StudioIcons.hydrateIcons(wrap);
      return;
    }

    wrap.innerHTML = (t.clients || []).map((c) => `
      <article class="tclient-card">
        <div class="tclient-head">
          <div class="tclient-id">
            <span class="dot ok"></span>
            <span>${esc(c.label || 'Camera Stream')}</span>
          </div>
          <span class="badge-st badge-pass">${esc(c.preset || 'auto')}</span>
        </div>
        <div class="tclient-kpis">
          <div class="tkpi"><span>Resolution</span><b>${c.width && c.height ? `${c.width}×${c.height}` : '—'}</b></div>
          <div class="tkpi"><span>Live FPS</span><b style="color:var(--accent)">${c.fps != null ? Number(c.fps).toFixed(1) : '—'}</b></div>
          <div class="tkpi"><span>Aspect</span><b>${esc(c.aspect || '—')}</b></div>
          <div class="tkpi"><span>Orientation</span><b>${esc(c.orientation || '—')}</b></div>
        </div>
        <div class="tclient-foot num">
          <span>Facing: ${esc(c.facing || '—')}</span>
          <span>State: ${esc(c.readyState || 'live')}</span>
          <span>Client: ${esc(c.remote || 'LAN')}</span>
        </div>
      </article>
    `).join('');
  }

  // ==================== DEVICE TELEMETRY UI ====================
  function renderDeviceUI() {
    const pill = $('btn_conn_pill');
    const dot = $('conn_dot');
    const text = $('conn_text');
    const badge = $('conn_mode_badge');
    const sideBody = $('side_device_body');
    const stepCard = $('step1_device_card');
    const armChk = $('f_arm_dump');
    const dumpHint = $('dump_strip_hint');

    if (S.probing) {
      pill.className = 'conn-pill';
      dot.className = 'dot busy';
      text.textContent = `Connecting to ${S.settings.ip}...`;
      badge.hidden = true;
      return;
    }

    const d = S.device;
    if (d && d.online) {
      const model = d.device_model || 'iPhone';
      const isDev = d.engine_mode === 'DEV';
      pill.className = 'conn-pill online';
      dot.className = 'dot ok';
      text.textContent = `Connected · ${model} · v${d.build_ver}`;
      badge.hidden = false;
      badge.textContent = d.engine_mode;
      badge.className = `conn-badge ${isDev ? 'dev' : 'keyed'}`;

      sideBody.innerHTML = `
        <div class="side-kv-list">
          <div class="side-kv"><span>Device</span><b>${esc(model)}</b></div>
          <div class="side-kv"><span>Build</span><b class="num">v${esc(d.build_ver)} (${esc(d.engine_mode)})</b></div>
          <div class="side-kv"><span>Engine Hash</span><b class="num">${esc(d.engine_text_sha8)}</b></div>
          <div class="side-kv"><span>Active Clip</span><b class="num" title="${esc(d.clip_name)}">${esc(d.clip_name)}</b></div>
        </div>
      `;

      const flagLabel = (name, val) => {
        const isOn = val === '1';
        const txt = val === '1' ? 'ON' : (val === '0' ? 'OFF' : val);
        return `<span class="flag-chip${isOn ? ' on' : ''}">${name}: ${esc(txt)}</span>`;
      };

      stepCard.innerHTML = `
        <div class="dev-live-top">
          <div class="dev-live-id">
            <span class="dot ok"></span>
            <span>${esc(model)}</span>
            <span class="badge-st ${isDev ? 'badge-pass' : 'badge-warn'}">${isDev ? 'DEV Build' : 'KEYED Ship Build'}</span>
          </div>
          <span class="num" style="font-size:11.5px;color:var(--ink-3)">v${esc(d.build_ver)} · ${esc(d.engine_text_sha8)}</span>
        </div>
        <div class="dev-live-meta num">
          <span>Clip: ${esc(d.clip_name)} (${esc(d.clip_sha8)})</span>
          <span>rtmpd: ${esc(d.svc_rtmpd || 'unknown')}</span>
          <span>bubble: ${esc(d.svc_bubble || 'idle')}</span>
        </div>
        <div class="dev-flags">
          ${flagLabel('PoolGuard', d.poolguard)}
          ${flagLabel('ColorTag', d.coltag)}
          ${flagLabel('LowLat', d.lowlat)}
          ${flagLabel('Grain', d.grain)}
          ${flagLabel('Mirror', d.mirror)}
        </div>
        <div class="mode-callout ${isDev ? 'dev' : 'keyed'}">
          ${isDev
            ? '<b>DEV build active.</b> Live network capture, telemetry, and automatic 60-frame NV12 dumps are all enabled.'
            : '<b>Ship build (KEYED) detected.</b> 1-click network capture, WebSocket detect tracking, and device telemetry work normally; raw NV12 frame dumps are DEV-build only.'}
        </div>
      `;

      armChk.disabled = !d.has_dumper;
      if (!d.has_dumper) armChk.checked = false;
      dumpHint.textContent = d.has_dumper
        ? `Ready on ${model}. Captures and pulls 60 raw NV12 frames automatically.`
        : 'Disabled on KEYED ship build. Network capture + telemetry still run normally.';
      return;
    }

    const hasIp = !!S.settings.ip;
    pill.className = `conn-pill${d && d.error ? ' error' : ''}`;
    dot.className = `dot${d && d.error ? ' bad' : ''}`;
    text.textContent = hasIp && d && d.error ? `Offline · ${S.settings.ip}` : 'Not connected';
    badge.hidden = true;

    sideBody.innerHTML = hasIp && d && d.error
      ? `<p class="side-empty" style="color:var(--bad)">${esc(d.error)}</p>`
      : `<p class="side-empty">No iPhone configured. Click Configure to add your phone IP and SSH key.</p>`;

    stepCard.innerHTML = `
      <div class="dev-live-top">
        <div class="dev-live-id">
          <span class="dot${d && d.error ? ' bad' : ''}"></span>
          <span>${hasIp ? `iPhone unreachable (${esc(S.settings.ip)})` : 'No iPhone configured'}</span>
        </div>
        <button class="btn btn-sm" id="btn_inline_connect" type="button">Configure</button>
      </div>
      <div class="mode-callout offline">
        ${d && d.error ? esc(d.error) : 'Live network capture works with or without SSH. Add your iPhone IP to auto-log SpecterCam build metadata.'}
      </div>
    `;
    const inlineBtn = $('btn_inline_connect');
    if (inlineBtn) inlineBtn.onclick = openSettings;

    armChk.checked = false;
    armChk.disabled = true;
    dumpHint.textContent = 'Connect a DEV build iPhone to enable automatic NV12 frame dumps.';
  }

  async function probePhone({ quiet = false } = {}) {
    if (!S.settings.ip) {
      S.device = null;
      renderDeviceUI();
      if (!quiet) openSettings();
      return null;
    }
    S.probing = true;
    renderDeviceUI();
    try {
      const res = await api.probeDevice({ ip: S.settings.ip, sshKey: S.settings.sshKey });
      S.device = res;
      if (res.online) {
        logActivity(`Connected · ${res.device_model} (${res.ip}) · v${res.build_ver} ${res.engine_mode} · __text ${res.engine_text_sha8}`, 'ok');
        if (!quiet) toast(`Connected · ${res.device_model} · v${res.build_ver}`, { tone: 'ok' });
      } else {
        logActivity(`Connection failed: ${res.error || 'Unreachable'}`, 'bad');
        if (!quiet) toast(res.error || 'Could not reach iPhone', { tone: 'bad' });
      }
      return res;
    } finally {
      S.probing = false;
      renderDeviceUI();
    }
  }

  async function pullSnapshot() {
    if (!S.settings.ip) {
      openSettings();
      return;
    }
    S.probing = true;
    renderDeviceUI();
    logActivity(`Pulling read-only snapshot from ${S.settings.ip}...`);
    try {
      const { info, pulledDump } = await api.pullSnapshot({ ip: S.settings.ip, sshKey: S.settings.sshKey });
      S.device = info;
      if (!info.online) {
        logActivity(`Snapshot failed: ${info.error || 'Unreachable'}`, 'bad');
        toast(info.error || 'Could not reach iPhone', { tone: 'bad' });
        return;
      }
      if (pulledDump) {
        setAttachment('bin', pulledDump.path, pulledDump.name, pulledDump.size);
        logActivity(`Pulled DEV dump ${pulledDump.name} (${fmtBytes(pulledDump.size)})`, 'ok');
        toast(`Snapshot refreshed & pulled ${pulledDump.name}`, { tone: 'ok' });
      } else {
        logActivity(`Snapshot refreshed: ${info.device_model} v${info.build_ver} (${info.engine_mode})`, 'ok');
        toast(`Snapshot refreshed · ${info.device_model} v${info.build_ver}`, { tone: 'ok' });
      }
    } finally {
      S.probing = false;
      renderDeviceUI();
    }
  }

  // ==================== 1-CLICK START CAPTURE / STOP & ANALYZE ====================
  function updateCaptureDeckUI() {
    $('clock').textContent = fmtClock(S.tElapsed);
    const deck = $('capture_deck');
    const pill = $('cap_state');
    const btn = $('btn_capture_main');
    const lbl = $('btn_capture_main_lbl');

    if (S.capturing) {
      deck.classList.add('live');
      pill.className = 'status-pill tone-live';
      pill.textContent = 'Capturing';
      btn.className = 'btn btn-lg btn-stop';
      btn.querySelector('[data-icon]').replaceChildren(window.StudioIcons.createIcon('stop', 15));
      lbl.textContent = 'Stop & Analyze';
      $('clock_hint').textContent = 'Recording HTTPS requests & WebSocket frames — click Stop & Analyze when done.';
    } else {
      deck.classList.remove('live');
      pill.className = S.tElapsed > 0 ? 'status-pill tone-done' : 'status-pill tone-idle';
      pill.textContent = S.tElapsed > 0 ? `Completed · ${fmtClock(S.tElapsed)}` : 'Ready';
      btn.className = 'btn btn-lg btn-primary';
      btn.querySelector('[data-icon]').replaceChildren(window.StudioIcons.createIcon('play', 15));
      lbl.textContent = 'Start Capture';
      $('clock_hint').textContent = 'Press Start Capture right before starting your session on the iPhone.';
    }
  }

  async function toggleCapture() {
    const btn = $('btn_capture_main');
    if (!S.capturing) {
      btn.disabled = true;
      try {
        const res = await api.proxyStartCapture({ armDevDump: $('f_arm_dump').checked });
        if (!res.ok) throw new Error(res.error || 'Could not start capture.');
        if (res.status) renderProxyUI(res.status);
        if (res.device) {
          S.device = res.device;
          renderDeviceUI();
        }
        if (res.armResult) {
          logActivity(res.armResult.message, res.armResult.ok ? 'ok' : 'bad');
        }
        S.tElapsed = 0;
        S.tStart = performance.now();
        S.capturing = true;
        updateCaptureDeckUI();
        S.tHandle = setInterval(() => {
          S.tElapsed = performance.now() - S.tStart;
          $('clock').textContent = fmtClock(S.tElapsed);
        }, 80);
        logActivity(`Live capture started on ${S.proxy.lanIp}:${S.proxy.port}`, 'ok');
      } catch (e) {
        logActivity(`Capture failed to start: ${e.message}`, 'bad');
        toast(e.message, { tone: 'bad' });
      } finally {
        btn.disabled = false;
      }
      return;
    }

    // STOP & ANALYZE
    clearInterval(S.tHandle);
    S.tHandle = null;
    S.capturing = false;
    btn.disabled = true;
    $('btn_capture_main_lbl').textContent = 'Saving & Analyzing...';

    const label = $('f_label').value.trim() || `capture_${Date.now()}`;
    const durPrefix = S.tElapsed > 0 ? `[${(S.tElapsed / 1000).toFixed(1)}s] ` : '';
    const notes = (durPrefix + $('f_notes').value.trim()).trim();

    try {
      const res = await api.proxyStopAndAnalyze({
        label,
        verdict: S.verdict,
        mask: S.mask,
        notes,
        pullDevDump: $('f_arm_dump').checked && !S.binPath,
        binPath: S.binPath,
        harPath: S.harPath,
      });
      if (res.proxyStatus) renderProxyUI(res.proxyStatus);
      if (!res.ok) throw new Error(res.error || 'Failed to save capture.');

      const st = res.captureStats || {};
      logActivity(`Stopped & saved "${res.row.label}" (${st.requests || 0} reqs, ${st.wsFrames || 0} WS frames, ${st.detectEvents || 0} detect)`, 'ok');
      toast(`Captured "${res.row.label}" · ${st.requests || 0} requests, ${st.wsFrames || 0} WS frames`, { tone: 'ok' });

      setAttachment('bin', null);
      setAttachment('har', null);
      $('f_notes').value = '';
      await refreshRuns();

      // Auto-open Oracle Analysis with the captured session immediately!
      switchView('analyze');
      if ([...$('sel_runA').options].some((o) => o.value === res.row.label)) {
        $('sel_runA').value = res.row.label;
      }
      if (res.analysis && (res.analysis.bench || res.analysis.har)) {
        renderOracle(res.analysis, null);
      } else {
        await loadSelectedOracle();
      }
    } catch (e) {
      logActivity(`Stop & Analyze error: ${e.message}`, 'bad');
      toast(e.message, { tone: 'bad' });
    } finally {
      btn.disabled = false;
      updateCaptureDeckUI();
    }
  }

  function resetTimer() {
    if (S.capturing) return;
    clearInterval(S.tHandle);
    S.tHandle = null;
    S.tElapsed = 0;
    updateCaptureDeckUI();
  }

  function setVerdict(v) {
    S.verdict = v;
    document.querySelectorAll('#pick_verdict .vpill').forEach((b) => {
      b.classList.toggle('on', b.dataset.v === v);
    });
  }

  function setMask(m) {
    S.mask = m;
    document.querySelectorAll('#pick_mask .seg-btn').forEach((b) => {
      b.classList.toggle('on', b.dataset.v === m);
    });
  }

  function setAttachment(kind, filePath, name, size) {
    if (kind === 'bin') {
      S.binPath = filePath || null;
      $('drop_bin').classList.toggle('has-file', !!S.binPath);
      $('bin_title').textContent = S.binPath ? name : 'Attach Local NV12 Dump (.bin)';
      $('bin_sub').textContent = S.binPath ? `${fmtBytes(size)} · ready to benchmark` : 'Optional · drag file or click to browse';
      $('clear_bin').hidden = !S.binPath;
    } else {
      S.harPath = filePath || null;
      $('drop_har').classList.toggle('has-file', !!S.harPath);
      $('har_title').textContent = S.harPath ? name : 'Attach Existing HAR (.har)';
      $('har_sub').textContent = S.harPath ? `${fmtBytes(size)} · ready to parse` : 'Optional fallback · live proxy captures automatically';
      $('clear_har').hidden = !S.harPath;
    }
  }

  function wireMiniDrop(zoneId, kind, filters) {
    const dz = $(zoneId);
    dz.onclick = async (e) => {
      if (e.target.closest('button')) return;
      const f = await api.pickFile({ title: kind === 'bin' ? 'Select NV12 Dump (.bin)' : 'Select HAR Archive (.har)', filters });
      if (f) setAttachment(kind, f.path, f.name, f.size);
    };
    dz.ondragover = (e) => { e.preventDefault(); dz.classList.add('drag'); };
    dz.ondragleave = () => dz.classList.remove('drag');
    dz.ondrop = (e) => {
      e.preventDefault();
      dz.classList.remove('drag');
      const file = e.dataTransfer.files[0];
      if (!file) return;
      const fp = api.pathForFile(file);
      if (fp) setAttachment(kind, fp, file.name, file.size);
    };
  }

  async function saveOfflineRun() {
    const label = $('f_label').value.trim();
    if (!label) {
      toast('Enter a run name first.', { tone: 'bad' });
      $('f_label').focus();
      return;
    }
    const durPrefix = S.tElapsed > 0 ? `[${(S.tElapsed / 1000).toFixed(1)}s] ` : '';
    const notes = (durPrefix + $('f_notes').value.trim()).trim();

    $('btn_save_run').disabled = true;
    $('btn_save_lbl').textContent = S.binPath ? 'Computing...' : 'Saving...';
    try {
      const res = await api.saveRun({
        label,
        verdict: S.verdict,
        mask: S.mask,
        notes,
        pullDevDump: $('f_arm_dump').checked && !S.binPath,
        binPath: S.binPath,
        harPath: S.harPath,
      });
      if (!res.ok) throw new Error(res.error || 'Could not save run.');
      logActivity(`Saved offline run "${label}" (${res.row.verdict})`, 'ok');
      toast(`Saved "${label}"`, {
        tone: 'ok',
        action: { label: 'Open in Analysis', onClick: () => openRunInAnalyze(label) },
        ms: 5000,
      });
      setAttachment('bin', null);
      setAttachment('har', null);
      $('f_notes').value = '';
      resetTimer();
      await refreshRuns();
    } catch (e) {
      logActivity(`Save failed: ${e.message}`, 'bad');
      toast(e.message, { tone: 'bad' });
    } finally {
      $('btn_save_run').disabled = false;
      $('btn_save_lbl').textContent = 'Save Offline Run';
    }
  }

  // ==================== ORACLE ANALYSIS VIEW ====================
  function drawComparisonChart(cA, cB) {
    const cv = $('cmp_chart');
    if (!cv || !cA) return;
    const rect = cv.parentElement.getBoundingClientRect();
    if (!rect.width || !rect.height) return;

    const dpr = window.devicePixelRatio || 1;
    cv.width = Math.round(rect.width * dpr);
    cv.height = Math.round(rect.height * dpr);
    const ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const W = rect.width;
    const H = rect.height;
    ctx.clearRect(0, 0, W, H);

    const hasB = !!(cB && (cB.ours_post_b3 != null || cB.ours_pre_b3 != null));
    const series = [
      { key: 's', label: 'iPhone 11 Sensor', color: '#34d399' },
      { key: 'a', label: S.currentA ? S.currentA.label : 'Current', color: '#f2b93b' },
    ];
    if (hasB) {
      series.push({ key: 'b', label: S.currentB ? S.currentB.label : 'Compare', color: '#60c6ff' });
    }

    $('chart_legend').innerHTML = series
      .map((s) => `<span class="lg-item"><i class="lg-sw" style="background:${s.color}"></i>${esc(s.label)}</span>`)
      .join('');

    const groups = [
      {
        name: 'Post-VP8 Grain',
        s: cA.sensor_post_b3,
        a: cA.ours_post_b3,
        b: hasB ? cB.ours_post_b3 : null,
        max: Math.max(0.8, cA.sensor_post_b3 || 0, cA.ours_post_b3 || 0, (cB && cB.ours_post_b3) || 0) * 1.18,
        fmt: (v) => v.toFixed(3),
      },
      {
        name: 'Pre-Encode Grain',
        s: cA.sensor_pre_b3,
        a: cA.ours_pre_b3,
        b: hasB ? cB.ours_pre_b3 : null,
        max: Math.max(6, cA.sensor_pre_b3 || 0, cA.ours_pre_b3 || 0, (cB && cB.ours_pre_b3) || 0) * 1.18,
        fmt: (v) => v.toFixed(2),
      },
      {
        name: 'HF Texture (Lap)',
        s: cA.sensor_pre_hf_lap,
        a: cA.ours_pre_hf_lap,
        b: hasB ? cB.ours_pre_hf_lap : null,
        max: Math.max(100, cA.sensor_pre_hf_lap || 0, cA.ours_pre_hf_lap || 0, (cB && cB.ours_pre_hf_lap) || 0) * 1.18,
        fmt: (v) => v.toFixed(1),
      },
      {
        name: 'Post 8×8 Peak',
        s: Math.max(0, cA.sensor_post_8x8 || 0),
        a: Math.max(0, cA.ours_post_8x8 || 0),
        b: hasB ? Math.max(0, cB.ours_post_8x8 || 0) : null,
        max: Math.max(4.5, Math.abs(cA.sensor_post_8x8 || 0), Math.abs(cA.ours_post_8x8 || 0), Math.abs((cB && cB.ours_post_8x8) || 0)) * 1.15,
        fmt: (v) => `${v.toFixed(2)} dB`,
      },
      {
        name: 'Post Lag-1 |r|',
        s: Math.abs(cA.sensor_post_lag1 || 0),
        a: Math.abs(cA.ours_post_lag1 || 0),
        b: hasB ? Math.abs(cB.ours_post_lag1 || 0) : null,
        max: 1.0,
        fmt: (v) => v.toFixed(3),
      },
    ];

    const padL = 128;
    const padR = 66;
    const padT = 10;
    const padB = 12;
    const plotW = Math.max(80, W - padL - padR);
    const rowH = (H - padT - padB) / groups.length;

    ctx.strokeStyle = '#282a34';
    ctx.lineWidth = 1;
    for (let t = 0; t <= 4; t++) {
      const x = Math.round(padL + (plotW * t) / 4) + 0.5;
      ctx.beginPath();
      ctx.moveTo(x, padT);
      ctx.lineTo(x, H - padB);
      ctx.stroke();
    }

    const barH = hasB ? Math.min(11, Math.floor((rowH - 14) / 3)) : Math.min(14, Math.floor((rowH - 14) / 2));
    const barGap = 3;

    groups.forEach((g, idx) => {
      const yTop = padT + idx * rowH;
      const totalBarsH = series.length * barH + (series.length - 1) * barGap;
      const barsStartY = yTop + (rowH - totalBarsH) / 2;

      ctx.fillStyle = '#c8cbd4';
      ctx.font = '500 12px Geist, system-ui, sans-serif';
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      ctx.fillText(g.name, padL - 12, yTop + rowH / 2);

      series.forEach((s, si) => {
        const val = g[s.key];
        const by = barsStartY + si * (barH + barGap);
        if (val === null || val === undefined || Number.isNaN(val)) return;
        const bw = Math.max(3, Math.min(plotW, (val / g.max) * plotW));
        ctx.fillStyle = s.color;
        ctx.beginPath();
        ctx.roundRect(padL, by, bw, barH, [0, 3, 3, 0]);
        ctx.fill();

        ctx.fillStyle = '#9599a8';
        ctx.font = '500 10.5px "Geist Mono", monospace';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(g.fmt(val), padL + bw + 6, by + barH / 2 + 0.5);
      });
    });
  }

  function renderHarSection(h) {
    const wrap = $('oracle_har_wrap');
    if (!h) {
      wrap.hidden = true;
      S.activeHarSource = null;
      return;
    }
    wrap.hidden = false;
    S.activeHarSource = h.source_path || null;
    $('btn_export_redacted').disabled = !S.activeHarSource;
    $('har_panel_title').textContent = `HAR Archive · ${h.file || 'Capture'}`;
    $('har_panel_sub').textContent = `${h.entry_count} HTTP requests · ${h.ws_frame_count} WebSocket frames parsed`;

    const det = h.detect_summary || {};
    const segs = det.segments || [];
    const totalSpan = det.first_t_s != null && det.last_t_s != null
      ? Math.max(0.5, det.last_t_s - det.first_t_s)
      : 1;
    $('har_detect_meta').textContent = det.total_frames
      ? `${det.total_frames} frames · ${segs.length} states · ${totalSpan.toFixed(2)}s span`
      : '0 detect events';

    if (!segs.length) {
      $('har_detect_bars').innerHTML = `<div class="field-hint">No WebSocket <code>detect</code> transitions found in this HAR archive.</div>`;
    } else {
      const origin = det.first_t_s || 0;
      $('har_detect_bars').innerHTML = segs.map((seg) => {
        const leftPct = Math.max(0, Math.min(96, ((seg.start_s - origin) / totalSpan) * 100));
        const widthPct = Math.max(5, Math.min(100 - leftPct, (Math.max(seg.duration_s, totalSpan * 0.05) / totalSpan) * 100));
        const isBits = /^[01]{3,8}$/.test(seg.mask);
        const maskHtml = isBits
          ? seg.mask.split('').map((b) => `<span class="dt-bit${b === '1' ? ' on' : ''}">${b}</span>`).join('')
          : `<span>${esc(seg.mask)}</span>`;
        const barCls = seg.mask === '00000' ? ' all-zero' : (/^1+$/.test(seg.mask) ? ' all-one' : '');
        return `
          <div class="dt-row">
            <div class="dt-mask">${maskHtml}</div>
            <div class="dt-track">
              <div class="dt-bar${barCls}" style="left:${leftPct.toFixed(1)}%;width:${widthPct.toFixed(1)}%">${seg.duration_s.toFixed(2)}s</div>
            </div>
            <div class="dt-time num">+${seg.start_s.toFixed(2)}s (${seg.count})</div>
          </div>
        `;
      }).join('');
    }

    const cons = Object.entries(h.media_constraints || {});
    $('har_constraints_body').innerHTML = cons.length
      ? cons.map(([k, v]) => `<tr><td>${esc(k)}</td><td class="r num">${esc(String(v))}</td></tr>`).join('')
      : `<tr><td colspan="2" style="color:var(--ink-3)">No getUserMedia constraints found in payloads.</td></tr>`;

    const sdp = h.sdp_summary || { codecs: [], bitrates: [], framerate: null };
    const sdpParts = [];
    if (sdp.codecs.length) {
      sdpParts.push(`<div class="sdp-chips">${sdp.codecs.map((c) => `<span class="meta-chip">${esc(c)}</span>`).join('')}</div>`);
    }
    if (sdp.bitrates.length || sdp.framerate) {
      const extras = [...sdp.bitrates, ...(sdp.framerate ? [`${sdp.framerate} fps`] : [])];
      sdpParts.push(`<div class="field-hint">Limits: ${esc(extras.join(' · '))}</div>`);
    }
    if (h.sdp_lines && h.sdp_lines.length) {
      sdpParts.push(`<pre class="sdp-raw">${esc(h.sdp_lines.join('\n'))}</pre>`);
    } else {
      sdpParts.push(`<div class="field-hint">No SDP video lines present in this HAR.</div>`);
    }
    $('har_sdp_summary').innerHTML = sdpParts.join('');

    const reqs = h.requests || [];
    $('har_req_meta').textContent = `${reqs.length} shown`;
    $('har_req_body').innerHTML = reqs.length
      ? reqs.slice(0, 120).map((rq) => {
          const stCls = rq.status >= 200 && rq.status < 300 ? 'badge-pass' : (rq.status === 101 ? 'badge-ctrl' : (rq.status >= 400 ? 'badge-fail' : 'badge-dim'));
          return `
            <tr>
              <td class="num">+${Number(rq.t_s).toFixed(2)}s</td>
              <td><span class="badge-st ${stCls}">${rq.status || '—'}</span></td>
              <td class="num">${esc(rq.method)}</td>
              <td class="num">${esc(rq.host)}${esc(rq.path)}</td>
              <td class="r num">${Number(rq.time_ms).toFixed(0)} ms</td>
            </tr>
          `;
        }).join('')
      : `<tr><td colspan="5" style="color:var(--ink-3)">No HTTP entries in HAR.</td></tr>`;
  }

  function renderOracle(rA, rB) {
    S.currentA = rA || null;
    S.currentB = rB || null;
    const hasBench = !!(rA && rA.bench && rA.oracle);
    const hasHar = !!(rA && rA.har);

    $('analyze_empty').hidden = hasBench || hasHar;
    $('oracle_bench_wrap').hidden = !hasBench;

    if (hasBench) {
      const o = rA.oracle;
      const hero = $('verdict_hero');
      hero.className = `verdict-hero ${o.tone}`;
      $('vh_icon').replaceChildren(
        window.StudioIcons.createIcon(o.tone === 'pass' ? 'checkCircle' : 'alert', 20)
      );
      $('vh_source').textContent = rA.label || 'Capture';
      $('vh_title').textContent = o.headline;
      $('vh_summary').textContent = o.summary;

      const b1 = rA.bench.bench1;
      const vp8 = rA.bench.post_vp8;
      const chips = [`${b1.w}×${b1.h} · ${b1.fourcc}`, `${b1.frames} frames`];
      if (vp8) chips.push(`VP8 ${vp8.bitrate} @ ${vp8.fps} fps`);
      $('vh_meta').innerHTML = chips.map((c) => `<span class="meta-chip">${esc(c)}</span>`).join('');

      $('metric_cards').innerHTML = o.checks.map((c) => `
        <article class="mcard">
          <div class="mcard-head">
            <span class="mcard-title">${esc(c.title)}</span>
            <span class="badge-st badge-${c.status}">${c.status}</span>
          </div>
          <div class="mcard-val">${esc(c.value)}</div>
          <div class="mcard-sub">${esc(c.sub)}</div>
          <div class="mcard-explain">${esc(c.explain)}</div>
          <div class="mcard-base num">${esc(c.baseline)}</div>
        </article>
      `).join('');

      const cA = rA.comparison || {};
      const cB = (rB && rB.comparison) || {};
      const showB = !!(rB && rB.comparison);
      const runALabel = rA.label || 'Current';
      const thA = $('th_runA');
      const thB = $('th_runB');
      thA.className = 'r trunc';
      thA.textContent = runALabel.length > 18 ? runALabel.slice(0, 17) + '…' : runALabel;
      thA.title = runALabel;
      thB.hidden = !showB;
      if (showB) {
        thB.className = 'r trunc';
        thB.textContent = rB.label.length > 18 ? rB.label.slice(0, 17) + '…' : rB.label;
        thB.title = rB.label;
      }

      const rows = [
        ['Pre-Encode Grain (b3)', fmtNum(cA.sensor_pre_b3, 3), fmtNum(cA.ours_pre_b3, 3), fmtNum(cB.ours_pre_b3, 3)],
        ['Post-VP8 Grain (b3)', fmtNum(cA.sensor_post_b3, 3), fmtNum(cA.ours_post_b3, 3), fmtNum(cB.ours_post_b3, 3)],
        ['Post-VP8 Ratio vs Sensor', '1.000×', cA.post_b3_ratio ? `${cA.post_b3_ratio.toFixed(3)}×` : '—', cB.post_b3_ratio ? `${cB.post_b3_ratio.toFixed(3)}×` : '—'],
        ['Pre-Encode Lag-1', fmtNum(cA.sensor_pre_lag1, 4), fmtNum(cA.ours_pre_lag1, 4), fmtNum(cB.ours_pre_lag1, 4)],
        ['Post-VP8 Lag-1', fmtNum(cA.sensor_post_lag1, 4), fmtNum(cA.ours_post_lag1, 4), fmtNum(cB.ours_post_lag1, 4)],
        ['Post-VP8 8×8 Peak', fmtNum(cA.sensor_post_8x8, 2, ' dB'), fmtNum(cA.ours_post_8x8, 2, ' dB'), fmtNum(cB.ours_post_8x8, 2, ' dB')],
        ['Pre HF Sharpness (LapVar)', fmtNum(cA.sensor_pre_hf_lap, 1), fmtNum(cA.ours_pre_hf_lap, 1), fmtNum(cB.ours_pre_hf_lap, 1)],
        ['Pre HF Residual Energy', fmtNum(cA.sensor_pre_hf_hp, 2), fmtNum(cA.ours_pre_hf_hp, 2), fmtNum(cB.ours_pre_hf_hp, 2)],
      ];
      $('ora_cmp_body').innerHTML = rows.map((x) => `
        <tr>
          <td>${esc(x[0])}</td>
          <td class="r num">${esc(x[1])}</td>
          <td class="r num" style="color:var(--ink);font-weight:500">${esc(x[2])}</td>
          ${showB ? `<td class="r num">${esc(x[3])}</td>` : ''}
        </tr>
      `).join('');

      requestAnimationFrame(() => drawComparisonChart(cA, rB && rB.comparison));
    }

    renderHarSection(rA && rA.har);
  }

  async function loadSelectedOracle() {
    const a = $('sel_runA').value;
    const b = $('sel_runB').value;
    if (!a) return;
    const rA = await api.analyzeRun(a);
    const rB = b ? await api.analyzeRun(b) : null;
    renderOracle(rA, rB);
  }

  async function loadSampleBaseline() {
    const res = await api.loadBaseline();
    if (!res.ok) return toast(res.error || 'Baseline unavailable', { tone: 'bad' });
    renderOracle(res, null);
    toast('Loaded real iPhone 11 sensor baseline', { tone: 'ok' });
  }

  async function quickInspectFile(filePath) {
    const dismiss = toast(`Analyzing ${filePath.split(/[/\\]/).pop()}...`, { ms: 10000 });
    const res = await api.importQuickAnalyze(filePath);
    dismiss();
    if (!res.ok) return toast(res.error || 'Could not inspect file.', { tone: 'bad' });
    renderOracle(res, null);
    toast(`Loaded ${res.label}`, { tone: 'ok' });
  }

  function openRunInAnalyze(label, compareLabel = '') {
    switchView('analyze');
    if ([...$('sel_runA').options].some((o) => o.value === label)) {
      $('sel_runA').value = label;
    }
    $('sel_runB').value = compareLabel && [...$('sel_runB').options].some((o) => o.value === compareLabel) ? compareLabel : '';
    loadSelectedOracle();
  }

  // ==================== RUN HISTORY & DRAWER ====================
  function verdictBadgeClass(v) {
    if (v === 'PASS') return 'badge-pass';
    if (v === 'FAIL' || v === 'ABORT') return 'badge-fail';
    if (v === 'RETRY') return 'badge-warn';
    if (v === 'control') return 'badge-ctrl';
    return 'badge-dim';
  }

  function updateCompareBtn() {
    const n = S.compareSet.size;
    $('btn_compare_lbl').textContent = `Compare (${n}/2)`;
    $('btn_compare_selected').disabled = n !== 2;
  }

  function renderRunsTable() {
    const tbody = $('runs_tbody');
    const q = S.runsQuery.toLowerCase();
    const filtered = S.runs.slice().reverse().filter((r) => {
      if (S.runsFilter !== 'ALL' && r.verdict !== S.runsFilter) return false;
      if (q) {
        const hay = `${r.label} ${r.build_ver} ${r.engine_mode} ${r.clip_name} ${r.notes}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    if (!filtered.length) {
      tbody.innerHTML = `<tr><td colspan="9" style="text-align:center;padding:28px;color:var(--ink-3)">No runs match your filter.</td></tr>`;
      return;
    }

    tbody.innerHTML = filtered.map((r) => {
      const checked = S.compareSet.has(r.label) ? 'checked' : '';
      const selCls = S.drawerLabel === r.label ? ' selected' : '';
      const arts = [];
      if (r.artifacts && r.artifacts.bin) arts.push('BIN');
      if (r.artifacts && r.artifacts.har) arts.push('HAR');
      const artHtml = arts.length ? `<span class="art-dots">${arts.map((a) => `<span class="art-tag">${a}</span>`).join('')}</span>` : '';
      return `
        <tr class="${selCls}" data-label="${esc(r.label)}">
          <td class="col-chk"><input class="run-chk" type="checkbox" data-cmp="${esc(r.label)}" ${checked}></td>
          <td class="num" style="color:var(--ink-3)">${esc(r.timestamp)}</td>
          <td class="num"><b style="color:var(--ink)">${esc(r.label)}</b>${artHtml}</td>
          <td class="num">${esc(r.build_ver)} · <span style="color:var(--ink-3)">${esc(r.engine_mode)}</span></td>
          <td><span class="badge-st ${verdictBadgeClass(r.verdict)}">${esc(r.verdict)}</span></td>
          <td class="r num">${esc(r.post_b3_int)} <span style="color:var(--ink-3)">${r.post_b3_ratio && r.post_b3_ratio !== '-' ? `(${esc(r.post_b3_ratio)})` : ''}</span></td>
          <td class="r num">${esc(r.post_8x8_db)}</td>
          <td class="r num">${esc(r.pre_hf_lap)}</td>
          <td class="wrap">${esc(r.notes || '—')}</td>
        </tr>
      `;
    }).join('');

    tbody.querySelectorAll('tr[data-label]').forEach((tr) => {
      tr.onclick = (e) => {
        if (e.target.matches('input[type=checkbox]')) return;
        openDrawer(tr.dataset.label);
      };
    });
    tbody.querySelectorAll('input[data-cmp]').forEach((cb) => {
      cb.onchange = () => {
        const lbl = cb.dataset.cmp;
        if (cb.checked) {
          if (S.compareSet.size >= 2) {
            const first = S.compareSet.values().next().value;
            S.compareSet.delete(first);
            const old = tbody.querySelector(`input[data-cmp="${CSS.escape(first)}"]`);
            if (old) old.checked = false;
          }
          S.compareSet.add(lbl);
        } else {
          S.compareSet.delete(lbl);
        }
        updateCompareBtn();
      };
    });
  }

  function openDrawer(label) {
    const row = S.runs.find((r) => r.label === label);
    if (!row) return;
    S.drawerLabel = label;
    $('drawer_label').textContent = row.label;
    $('drawer_meta').textContent = `${row.timestamp} · v${row.build_ver} (${row.engine_mode})`;
    $('btn_drawer_delete').disabled = row.label === 'sensor_arm0';

    $('drawer_body').innerHTML = `
      <div class="kv-grid">
        <div class="kv-box"><span>Post-VP8 Grain (b3)</span><b>${esc(row.post_b3_int)} (${esc(row.post_b3_ratio)})</b></div>
        <div class="kv-box"><span>Pre-Encode Grain (b3)</span><b>${esc(row.pre_b3_int)}</b></div>
        <div class="kv-box"><span>Post-VP8 8×8 Peak</span><b>${esc(row.post_8x8_db)}</b></div>
        <div class="kv-box"><span>Post-VP8 Lag-1</span><b>${esc(row.post_lag1)}</b></div>
        <div class="kv-box"><span>HF Texture (Lap / HP)</span><b>${esc(row.pre_hf_lap)} / ${esc(row.pre_hf_hp)}</b></div>
        <div class="kv-box"><span>Engine __text Hash</span><b>${esc(row.engine_text_sha8)}</b></div>
        <div class="kv-box" style="grid-column:1/-1"><span>Active Clip</span><b>${esc(row.clip_name)} (${esc(row.clip_sha8)})</b></div>
        <div class="kv-box" style="grid-column:1/-1"><span>Pipeline Flags</span><div class="dev-flags" style="margin-top:6px">${
          [
            ['PoolGuard', row.poolguard],
            ['ColorTag', row.coltag],
            ['LowLat', row.lowlat],
            ['Grain', row.grain],
            ['Mirror', row.mirror],
          ].map(([k, v]) => `<span class="flag-chip${v === '1' ? ' on' : ''}">${k}: ${v === '1' ? 'ON' : (v === '0' ? 'OFF' : esc(v))}</span>`).join('')
        }</div></div>
      </div>

      <div class="field">
        <label class="field-lbl" for="d_verdict">Verdict</label>
        <select class="inp sel" id="d_verdict">
          ${['PASS', 'FAIL', 'ABORT', 'RETRY', 'control', 'pending'].map((v) =>
            `<option value="${v}"${row.verdict === v ? ' selected' : ''}>${v}</option>`
          ).join('')}
        </select>
      </div>

      <div class="field">
        <label class="field-lbl" for="d_notes">Notes</label>
        <input class="inp" type="text" id="d_notes" value="${esc(row.notes || '')}" placeholder="Add notes for this run...">
      </div>
    `;
    $('run_drawer').hidden = false;
    renderRunsTable();
  }

  function closeDrawer() {
    S.drawerLabel = null;
    $('run_drawer').hidden = true;
    renderRunsTable();
  }

  async function refreshRuns() {
    const d = await api.listRuns();
    S.runs = d.rows || [];
    $('nav_run_count').textContent = String(S.runs.length);

    const selA = $('sel_runA');
    const selB = $('sel_runB');
    const prevA = selA.value;
    const prevB = selB.value;
    selA.innerHTML = '';
    selB.innerHTML = '<option value="">None (Baseline Only)</option>';

    S.runs.slice().reverse().forEach((r) => {
      selA.add(new Option(`${r.label} (${r.verdict})`, r.label));
      selB.add(new Option(`${r.label} (${r.verdict})`, r.label));
    });

    if (prevA && [...selA.options].some((o) => o.value === prevA)) selA.value = prevA;
    if (prevB && [...selB.options].some((o) => o.value === prevB)) selB.value = prevB;

    const valid = new Set(S.runs.map((r) => r.label));
    for (const lbl of [...S.compareSet]) {
      if (!valid.has(lbl)) S.compareSet.delete(lbl);
    }
    updateCompareBtn();
    renderRunsTable();
  }

  // ==================== SETTINGS MODAL ====================
  function openSettings() {
    $('s_ip').value = S.settings.ip || '';
    $('s_key').value = S.settings.sshKey || '';
    $('s_port').value = String(S.settings.proxyPort || 8888);
    $('s_bitrate').value = S.settings.vp8Bitrate || '1000k';
    $('s_size').value = S.settings.size || '640x480';
    $('modal_test_result').textContent = '';
    $('modal_test_result').className = 'test-result';
    $('settings_scrim').hidden = false;
    $('s_ip').focus();
  }

  function closeSettings() {
    $('settings_scrim').hidden = true;
  }

  async function saveModalSettings() {
    const portVal = Math.max(1024, Math.min(65535, Number($('s_port').value) || 8888));
    const next = {
      ip: $('s_ip').value.trim(),
      sshKey: $('s_key').value.trim(),
      proxyPort: portVal,
      vp8Bitrate: $('s_bitrate').value,
      size: $('s_size').value,
    };
    S.settings = await api.saveSettings(next);
    closeSettings();
    const st = await api.proxyStatus();
    renderProxyUI(st);
    toast('Settings saved', { tone: 'ok' });
    if (S.settings.ip) {
      await probePhone({ quiet: false });
    } else {
      S.device = null;
      renderDeviceUI();
    }
  }

  async function testModalConnection() {
    const ip = $('s_ip').value.trim();
    const sshKey = $('s_key').value.trim();
    const out = $('modal_test_result');
    if (!ip) {
      out.textContent = 'Enter your iPhone Wi-Fi IP address first.';
      out.className = 'test-result bad';
      return;
    }
    out.textContent = `Probing ${ip}...`;
    out.className = 'test-result';
    $('btn_modal_test').disabled = true;
    try {
      const res = await api.probeDevice({ ip, sshKey });
      if (res.online) {
        out.textContent = `Connected · ${res.device_model} · v${res.build_ver} (${res.engine_mode})`;
        out.className = 'test-result ok';
      } else {
        out.textContent = res.error || 'Connection failed.';
        out.className = 'test-result bad';
      }
    } finally {
      $('btn_modal_test').disabled = false;
    }
  }

  // ==================== AUTO-UPDATER UI ====================
  function renderUpdateState(u) {
    S.update = u || { state: 'idle' };
    const topBtn = $('top_update_btn');
    const topTxt = $('top_update_text');
    const msg = $('updater_msg');
    const prog = $('updater_progress');
    const fill = $('updater_fill');
    const pct = $('updater_pct');
    const actBtn = $('btn_update_action');
    const actLbl = $('btn_update_action_lbl');
    const modalSt = $('modal_upd_status');

    topBtn.hidden = true;
    msg.hidden = true;
    msg.className = 'updater-msg';
    prog.hidden = true;
    actBtn.hidden = true;
    actBtn.disabled = false;

    if (u.state === 'checking') {
      msg.hidden = false;
      msg.textContent = 'Checking GitHub Releases...';
      if (modalSt) modalSt.textContent = 'Checking GitHub Releases...';
    } else if (u.state === 'up-to-date') {
      msg.hidden = false;
      msg.className = 'updater-msg ok';
      msg.textContent = `Up to date (v${u.version || (S.meta && S.meta.version) || ''})`;
      if (modalSt) modalSt.textContent = `You are on the latest release (v${u.version}).`;
    } else if (u.state === 'available') {
      topBtn.hidden = false;
      topTxt.textContent = `Update to v${u.version}`;
      msg.hidden = false;
      msg.className = 'updater-msg ok';
      msg.textContent = u.manualOnly
        ? `v${u.version} available on GitHub Releases.`
        : `Version v${u.version} is available.`;
      actBtn.hidden = false;
      actLbl.textContent = `Download v${u.version}`;
      if (modalSt) modalSt.textContent = `Version v${u.version} is available.`;
    } else if (u.state === 'downloading') {
      msg.hidden = false;
      msg.textContent = `Downloading v${u.version}...`;
      prog.hidden = false;
      fill.style.width = `${u.percent || 0}%`;
      pct.textContent = `${u.percent || 0}%`;
      if (modalSt) modalSt.textContent = `Downloading v${u.version} (${u.percent || 0}%)...`;
    } else if (u.state === 'ready') {
      topBtn.hidden = false;
      topTxt.textContent = 'Restart & Update';
      msg.hidden = false;
      msg.className = 'updater-msg ok';
      msg.textContent = `v${u.version} downloaded and ready.`;
      actBtn.hidden = false;
      actLbl.textContent = 'Restart & Update';
      if (modalSt) modalSt.textContent = `v${u.version} is ready to install.`;
    } else if (u.state === 'error') {
      msg.hidden = false;
      msg.className = 'updater-msg bad';
      msg.textContent = u.message || 'Update check failed.';
      if (modalSt) modalSt.textContent = u.message || 'Update check failed.';
    }
  }

  async function handleUpdateAction() {
    if (S.update.state === 'ready') {
      const r = await api.installUpdate();
      if (r && !r.ok) toast(r.error || 'Install failed.', { tone: 'bad' });
      return;
    }
    if (S.update.state === 'available') {
      const r = await api.downloadUpdate();
      if (r && r.openedBrowser) {
        toast('Opened GitHub Releases in your browser.', { tone: 'ok' });
      } else if (r && !r.ok) {
        toast(r.error || 'Download failed.', { tone: 'bad' });
      }
    }
  }

  function wireMacWindowDrag() {
    const bar = $('topbar');
    bar.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      if (e.target.closest('button, input, select, a')) return;
      if (e.detail === 2) {
        api.toggleZoom();
        return;
      }
      api.dragWindow(true);
      const stop = () => {
        api.dragWindow(false);
        window.removeEventListener('pointerup', stop);
        window.removeEventListener('pointercancel', stop);
      };
      window.addEventListener('pointerup', stop);
      window.addEventListener('pointercancel', stop);
    });
  }

  function bindEvents() {
    document.querySelectorAll('.nav-item').forEach((btn) => {
      btn.onclick = () => switchView(btn.dataset.view);
    });

    $('btn_conn_pill').onclick = openSettings;
    $('btn_open_settings').onclick = openSettings;
    $('btn_quick_settings').onclick = openSettings;
    $('btn_side_setup').onclick = openSettings;
    $('btn_close_settings').onclick = closeSettings;
    $('btn_cancel_settings').onclick = closeSettings;
    $('btn_save_settings').onclick = saveModalSettings;
    $('btn_modal_test').onclick = testModalConnection;
    $('settings_scrim').onclick = (e) => { if (e.target === $('settings_scrim')) closeSettings(); };

    $('btn_browse_key').onclick = async () => {
      const r = await api.pickSshKey();
      if (r && r.path) $('s_key').value = r.path;
    };

    $('btn_test_conn').onclick = () => probePhone({ quiet: false });
    $('btn_step1_probe').onclick = () => probePhone({ quiet: false });
    $('btn_pull_snapshot').onclick = pullSnapshot;
    $('btn_open_runs').onclick = () => api.openRunsDir();

    // Proxy copy helpers
    $('btn_copy_ip').onclick = () => copyText(S.proxy && S.proxy.lanIp, 'Server IP');
    $('btn_copy_port').onclick = () => copyText(S.proxy && String(S.proxy.port), 'Port');
    $('btn_copy_ca').onclick = () => copyText(S.proxy && S.proxy.caUrl, 'Certificate URL');

    // Camera Tester controls
    $('btn_copy_tester_https').onclick = () => copyText(S.tester && S.tester.httpsUrl, 'Camera Tester HTTPS URL');
    $('btn_copy_tester_local').onclick = () => copyText(S.tester && S.tester.localUrl, 'Camera Tester Local URL');
    $('btn_tester_open_local').onclick = () => api.testerOpenLocal();
    $('btn_tester_toggle').onclick = async () => {
      const running = S.tester && S.tester.running;
      const r = running ? await api.testerStop() : await api.testerStart();
      if (r && r.status) renderTesterUI(r.status);
      if (r && !r.ok) toast(r.error || 'Could not toggle Camera Tester server.', { tone: 'bad' });
      else toast(running ? 'Camera Tester server stopped' : 'Camera Tester server started', { tone: 'ok' });
    };
    api.onTesterState(renderTesterUI);

    // Capture deck
    $('btn_capture_main').onclick = toggleCapture;
    $('btn_reset_timer').onclick = resetTimer;

    document.querySelectorAll('[data-preset]').forEach((b) => {
      b.onclick = () => {
        document.querySelectorAll('[data-preset]').forEach((x) => x.classList.remove('on'));
        b.classList.add('on');
        $('f_label').value = b.dataset.preset;
        setVerdict(b.dataset.verdict);
      };
    });

    document.querySelectorAll('#pick_verdict .vpill').forEach((b) => {
      b.onclick = () => setVerdict(b.dataset.v);
    });
    document.querySelectorAll('#pick_mask .seg-btn').forEach((b) => {
      b.onclick = () => setMask(b.dataset.v);
    });

    wireMiniDrop('drop_bin', 'bin', [{ name: 'NV12 Frame Dump', extensions: ['bin'] }]);
    wireMiniDrop('drop_har', 'har', [{ name: 'HAR Archive', extensions: ['har', 'json'] }]);
    $('clear_bin').onclick = (e) => { e.stopPropagation(); setAttachment('bin', null); };
    $('clear_har').onclick = (e) => { e.stopPropagation(); setAttachment('har', null); };
    $('btn_save_run').onclick = saveOfflineRun;
    $('btn_clear_log').onclick = () => { $('activity_log').innerHTML = ''; };

    // Analyze view
    const dz = $('oracle_dropzone');
    const browseAnalyze = async () => {
      const f = await api.pickFile({
        title: 'Open NV12 Dump (.bin) or HAR Archive (.har)',
        filters: [{ name: 'Capture Artifacts', extensions: ['bin', 'har', 'json'] }],
      });
      if (f) await quickInspectFile(f.path);
    };
    dz.onclick = browseAnalyze;
    $('btn_browse_analyze').onclick = browseAnalyze;
    $('btn_empty_browse').onclick = browseAnalyze;
    dz.ondragover = (e) => { e.preventDefault(); dz.classList.add('drag'); };
    dz.ondragleave = () => dz.classList.remove('drag');
    dz.ondrop = async (e) => {
      e.preventDefault();
      dz.classList.remove('drag');
      const file = e.dataTransfer.files[0];
      if (!file) return;
      const fp = api.pathForFile(file);
      if (fp) await quickInspectFile(fp);
    };

    $('btn_load_sample').onclick = loadSampleBaseline;
    $('btn_empty_sample').onclick = loadSampleBaseline;
    $('sel_runA').onchange = loadSelectedOracle;
    $('sel_runB').onchange = loadSelectedOracle;

    $('btn_export_redacted').onclick = async () => {
      if (!S.activeHarSource) return;
      const r = await api.exportRedactedHar(S.activeHarSource);
      if (r.canceled) return;
      if (!r.ok) return toast(r.error || 'Redaction failed', { tone: 'bad' });
      const st = r.stats || {};
      toast(`Exported redacted HAR (${st.headersRedacted || 0} headers, ${st.cookiesRedacted || 0} cookies stripped)`, { tone: 'ok' });
    };

    // Runs view
    $('runs_search').oninput = (e) => { S.runsQuery = e.target.value; renderRunsTable(); };
    document.querySelectorAll('#runs_filter_pills .fpill').forEach((b) => {
      b.onclick = () => {
        document.querySelectorAll('#runs_filter_pills .fpill').forEach((x) => x.classList.remove('on'));
        b.classList.add('on');
        S.runsFilter = b.dataset.f;
        renderRunsTable();
      };
    });
    $('btn_compare_selected').onclick = () => {
      const [a, b] = [...S.compareSet];
      if (a && b) openRunInAnalyze(a, b);
    };
    $('btn_exp_csv').onclick = async () => {
      const r = await api.exportFile('csv');
      if (r.ok) toast('Exported CSV manifest', { tone: 'ok' });
      else if (!r.canceled) toast(r.error || 'Export failed', { tone: 'bad' });
    };
    $('btn_exp_md').onclick = async () => {
      const r = await api.exportFile('md');
      if (r.ok) toast('Exported Markdown manifest', { tone: 'ok' });
      else if (!r.canceled) toast(r.error || 'Export failed', { tone: 'bad' });
    };

    // Drawer
    $('btn_close_drawer').onclick = closeDrawer;
    $('btn_drawer_analyze').onclick = () => { if (S.drawerLabel) openRunInAnalyze(S.drawerLabel); };
    $('btn_drawer_save').onclick = async () => {
      if (!S.drawerLabel) return;
      const verdict = $('d_verdict').value;
      const notes = $('d_notes').value.trim();
      const r = await api.updateRun(S.drawerLabel, { verdict, notes });
      if (!r.ok) return toast(r.error || 'Update failed', { tone: 'bad' });
      toast(`Updated "${S.drawerLabel}"`, { tone: 'ok' });
      await refreshRuns();
      openDrawer(S.drawerLabel);
    };
    $('btn_drawer_delete').onclick = async () => {
      if (!S.drawerLabel) return;
      const target = S.drawerLabel;
      const r = await api.deleteRun(target);
      if (!r.ok) return toast(r.error || 'Could not delete run', { tone: 'bad' });
      closeDrawer();
      toast(`Deleted "${target}"`, { tone: 'ok' });
      await refreshRuns();
    };

    // Auto-updater
    const triggerCheck = async () => {
      const r = await api.checkUpdate();
      if (r && r.error) toast(r.error, { tone: 'bad' });
      else if (r && !r.available) toast(`SpecterCam Studio v${r.version} is up to date.`, { tone: 'ok' });
      else if (r && r.available) toast(`Update v${r.version} available!`, { tone: 'ok' });
    };
    $('btn_check_update').onclick = triggerCheck;
    $('btn_modal_check_upd').onclick = triggerCheck;
    $('btn_update_action').onclick = handleUpdateAction;
    $('top_update_btn').onclick = handleUpdateAction;
    $('btn_modal_releases').onclick = () => api.openReleases();
    api.onUpdateState(renderUpdateState);
    api.onProxyStats(renderProxyUI);

    window.addEventListener('keydown', (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key === ',') {
        e.preventDefault();
        openSettings();
      } else if (e.key === 'Escape') {
        if (!$('settings_scrim').hidden) closeSettings();
        else if (!$('run_drawer').hidden) closeDrawer();
      }
    });

    window.addEventListener('resize', () => {
      if (S.view === 'analyze' && S.currentA && S.currentA.comparison) {
        drawComparisonChart(S.currentA.comparison, S.currentB && S.currentB.comparison);
      }
    });
  }

  window.__studioApp = {
    switchView,
    openSettings,
    closeSettings,
    openDrawer,
    closeDrawer,
    probePhone,
    quickInspectFile,
    loadSampleBaseline,
    openRunInAnalyze,
    toggleCapture,
    renderUpdateState,
    renderTesterUI,
    setSettingsAndProbe: async (next) => {
      S.settings = await api.saveSettings(next);
      return probePhone({ quiet: true });
    },
    getState: () => ({ view: S.view, device: S.device, proxy: S.proxy, tester: S.tester, runs: S.runs.length, update: S.update }),
  };

  async function init() {
    window.StudioIcons.hydrateIcons(document);
    bindEvents();
    const meta = await api.getMeta();
    S.meta = meta;
    S.settings = meta.settings || S.settings;

    if (meta.platform === 'darwin') {
      document.body.dataset.platform = 'mac';
      wireMacWindowDrag();
    } else {
      document.body.dataset.platform = 'win';
    }

    const verTxt = `v${meta.version}`;
    $('top_ver').textContent = verTxt;
    $('side_ver').textContent = verTxt;
    $('modal_upd_ver').textContent = `SpecterCam Studio ${verTxt}`;
    if (meta.proxy) renderProxyUI(meta.proxy);
    if (meta.tester) renderTesterUI(meta.tester);
    if (meta.updateStatus) renderUpdateState(meta.updateStatus);

    updateCaptureDeckUI();
    renderDeviceUI();
    await refreshRuns();
    logActivity(`SpecterCam Studio ${verTxt} ready · proxy listening on ${meta.proxy ? `${meta.proxy.lanIp}:${meta.proxy.port}` : ':8888'}.`);
    if (S.settings.ip) {
      await probePhone({ quiet: true });
    }
    window.__studioReady = true;
  }

  init();
})();
