'use strict';

(function () {
  const $ = (id) => document.getElementById(id);
  const api = window.studio;
  const L = window.StudioLevels;

  const S = {
    meta: null,
    settings: { ip: '', sshKey: '', proxyPort: 8888, vp8Profile: 'ingest', vp8Bitrate: '936k', size: '480x640', exportDir: '', acceptedFixturePath: '', flaggedFixturePath: '', uiMode: 'modern', profileOverride: 'auto' },
    uiMode: 'modern',
    profileOverride: 'auto',
    modernView: 'capture',
    labTab: 'study',
    sessFilter: 'ALL',
    sessQuery: '',
    oracleLoadSeq: 0,
    device: null,
    fixtureRefs: null,
    calibration: null,
    clipGateScore: null,
    armDumpUserChoice: null,
    // Study state
    studyList: null,
    studySummary: null,
    selectedStudyId: '',
    activeStudyArm: null,
    applyingPhysics: false,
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
    vp8Profile: 'ingest',
    binPath: null,
    harPath: null,
    pdfPath: null,
    // Analyze state
    currentA: null,
    currentB: null,
    activeHarSource: null,
    passFailData: null,
    pfPassLabel: '',
    pfFailLabel: '',
    pfShowExcluded: false,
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

  function isNum(v) {
    return typeof v === 'number' && Number.isFinite(v);
  }

  function parseFiniteNum(v) {
    if (typeof v === 'number') return Number.isFinite(v) ? v : null;
    if (typeof v === 'string') {
      const s = v.trim().replace(/%$/, '');
      if (!s || s === '-') return null;
      const n = Number(s);
      return Number.isFinite(n) ? n : null;
    }
    return null;
  }

  function safeImageDataUrl(u) {
    return typeof u === 'string' && /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(u) ? u : '';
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

  // ==================== MODERN UI, PROFILE, STATUS STRIP & NAVIGATION ====================
  function syncRunLabel(val) {
    const f1 = $('f_label');
    const f2 = $('f_label_quick');
    if (f1 && f1.value !== val) f1.value = val;
    if (f2 && f2.value !== val) f2.value = val;
  }

  function resolveCaptureProfile() {
    if (S.profileOverride === 'general' || S.profileOverride === 'verification') {
      return { profile: S.profileOverride, source: 'pinned', reason: 'operator override' };
    }
    if (S.activeStudyArm) {
      return { profile: 'verification', source: 'auto', reason: `active arm (${S.activeStudyArm.armName})` };
    }
    if (S.capturing && S.proxy && S.proxy.stats && S.proxy.stats.detectEvents > 0) {
      return { profile: 'verification', source: 'auto', reason: 'live liveness detect socket' };
    }
    if (S.pdfPath) {
      return { profile: 'verification', source: 'auto', reason: 'vendor PDF attached' };
    }
    const inspectingSessions = S.uiMode === 'modern' ? S.modernView === 'sessions' : S.view === 'analyze';
    if (
      inspectingSessions &&
      S.currentA &&
      (S.currentA.pdf ||
        (S.currentA.har && S.currentA.har.detect_summary && S.currentA.har.detect_summary.total_frames > 0))
    ) {
      return { profile: 'verification', source: 'auto', reason: 'session verification artifact' };
    }
    return { profile: 'general', source: 'auto', reason: 'default general capture' };
  }

  function renderStatusStrip() {
    const resolved = resolveCaptureProfile();
    document.body.dataset.profile = resolved.profile;

    const devDot = $('ss_dev_dot');
    const devTxt = $('ss_dev_txt');
    const physEl = $('ss_physics');
    if (devDot && devTxt && physEl) {
      const d = S.device;
      if (S.probing) {
        devDot.className = 'dot busy';
        devTxt.textContent = `Connecting ${S.settings.ip || ''}...`;
      } else if (d && d.online) {
        const model = d.device_model || 'iPhone';
        const sha = d.engine_text_sha8 || '—';
        devDot.className = 'dot ok';
        devTxt.textContent = `${model} · v${d.build_ver} (${sha})`;
        const physVec = PHYS_META.map((m) => {
          const lv = parseDevicePhysLevel(d[m.key]);
          return lv !== null ? lv : 0;
        }).join('/');
        physEl.textContent = `Phys ${physVec} · Grain ${fmtGrain(d.grain)}`;
      } else {
        const hasIp = !!S.settings.ip;
        devDot.className = `dot${d && d.error ? ' bad' : ''}`;
        devTxt.textContent = hasIp && d && d.error ? `Offline · ${S.settings.ip}` : 'No iPhone';
        physEl.textContent = 'Phys — · Grain —';
      }
    }

    const armEl = $('ss_arm');
    if (armEl) {
      if (S.activeStudyArm) {
        armEl.className = 'ss-seg arm-on';
        armEl.textContent = `Arm: ${S.activeStudyArm.armName}`;
      } else {
        armEl.className = 'ss-seg';
        armEl.textContent = 'No active arm';
      }
    }

    const capEl = $('ss_capture');
    const capDot = $('ss_cap_dot');
    const capTxt = $('ss_cap_txt');
    if (capEl && capDot && capTxt) {
      if (S.capturing) {
        capEl.className = 'ss-seg cap-live';
        capDot.className = 'dot bad';
        capTxt.textContent = `Capturing · ${fmtClock(S.tElapsed)}`;
      } else if (S.proxy && S.proxy.running) {
        capEl.className = 'ss-seg';
        capDot.className = 'dot ok';
        capTxt.textContent = `Proxy :${S.proxy.port || 8888}`;
      } else {
        capEl.className = 'ss-seg';
        capDot.className = 'dot';
        capTxt.textContent = 'Idle';
      }
    }

    const profBtn = $('ss_profile');
    const profTxt = $('ss_profile_txt');
    if (profBtn && profTxt) {
      const label = resolved.profile === 'verification' ? 'Verification' : 'General';
      profTxt.textContent = `${label} · ${resolved.source}`;
      profBtn.className = `ss-profile-pill${resolved.profile === 'verification' ? ' is-verif' : ''}${resolved.source === 'pinned' ? ' is-pinned' : ''}`;
      profBtn.title = `Capture profile: ${label} (${resolved.source}: ${resolved.reason}). Click to override.`;
    }
    document.querySelectorAll('#profile_menu .pm-opt').forEach((opt) => {
      opt.classList.toggle('on', opt.dataset.profOpt === S.profileOverride);
    });
  }

  async function setProfileOverride(mode, { persist = false } = {}) {
    const m = ['auto', 'general', 'verification'].includes(mode) ? mode : 'auto';
    S.profileOverride = m;
    const menu = $('profile_menu');
    if (menu) menu.hidden = true;
    renderStatusStrip();
    if (persist) {
      try { S.settings = await api.saveSettings({ profileOverride: m }); } catch (_) {}
    }
  }

  function updateCaptureDrawerSummaries() {
    const gateMeta = $('drawer_gate_meta');
    if (gateMeta) {
      if (S.clipGateScore && S.clipGateScore.band) {
        const std = isNum(S.clipGateScore.luma_std) ? S.clipGateScore.luma_std.toFixed(2) : '—';
        gateMeta.textContent = `${S.clipGateScore.band.label} · std ${std} · dup ${S.clipGateScore.near_dup_text || '—'}`;
      } else {
        gateMeta.textContent = 'Optional · score a clip before capture';
      }
    }
    const filesMeta = $('drawer_files_meta');
    if (filesMeta) {
      const cnt = [S.binPath, S.harPath, S.pdfPath].filter(Boolean).length;
      const inel = $('f_ineligible_reason') ? $('f_ineligible_reason').value : '';
      const eligTxt = inel === 'callback_access_denied'
        ? 'Excluded (CB)'
        : (inel === 'document_expired' ? 'Excluded (Exp)' : 'Eligible');
      filesMeta.textContent = `${S.verdict} · ${eligTxt} · ${cnt} file${cnt === 1 ? '' : 's'}`;
    }
    const devMeta = $('drawer_dev_meta');
    if (devMeta) {
      const armOn = $('f_arm_dump') && $('f_arm_dump').checked;
      if (S.device && S.device.online) {
        devMeta.textContent = `Auto-dump ${armOn ? 'ON' : 'OFF'} · ${S.device.engine_mode || 'KEYED'}`;
      } else {
        devMeta.textContent = 'Telemetry & activity log';
      }
    }
  }

  function openPopQr() {
    if ($('profile_menu')) $('profile_menu').hidden = true;
    if ($('pop_tester_scrim')) $('pop_tester_scrim').hidden = true;
    if ($('pop_qr_scrim')) $('pop_qr_scrim').hidden = false;
  }

  function closePopQr() {
    if ($('pop_qr_scrim')) $('pop_qr_scrim').hidden = true;
  }

  function openPopTester() {
    if ($('profile_menu')) $('profile_menu').hidden = true;
    if ($('pop_qr_scrim')) $('pop_qr_scrim').hidden = true;
    if ($('pop_tester_scrim')) $('pop_tester_scrim').hidden = false;
  }

  function closePopTester() {
    if ($('pop_tester_scrim')) $('pop_tester_scrim').hidden = true;
  }

  function switchLabTab(tab) {
    const t = ['study', 'passfail', 'calibration'].includes(tab) ? tab : 'study';
    S.labTab = t;
    document.querySelectorAll('#lab_subtab_bar .lab-tab').forEach((b) => {
      b.classList.toggle('on', b.dataset.labTab === t);
    });
    if (S.uiMode !== 'modern') return;

    const host = $('lab_content_host');
    const canvas = $('canvas');
    const vStudy = $('view_study');
    const vPf = $('view_passfail');
    const vRuns = $('view_runs');
    if (!host || !canvas || !vStudy || !vPf) return;

    if (t === 'passfail') {
      S.view = 'passfail';
      vStudy.classList.remove('on');
      if (vStudy.parentElement !== canvas) canvas.insertBefore(vStudy, vRuns);
      vPf.classList.add('on');
      if (vPf.parentElement !== host) host.appendChild(vPf);
      canvas.scrollTop = 0;
      loadPassFailView();
    } else {
      S.view = 'study';
      vPf.classList.remove('on');
      if (vPf.parentElement !== canvas) canvas.insertBefore(vPf, vRuns);
      vStudy.dataset.labMode = t;
      vStudy.classList.add('on');
      if (vStudy.parentElement !== host) host.appendChild(vStudy);
      canvas.scrollTop = 0;
      loadStudyView();
    }
  }

  function switchModernView(mview, labTab = null, { autoLoad = true } = {}) {
    const target = ['capture', 'sessions', 'lab', 'clips'].includes(mview) ? mview : 'capture';
    const viewId = target === 'clips' ? 'cliplab' : target;
    S.modernView = target;
    document.querySelectorAll('#nav_modern .nav-item').forEach((b) => {
      b.classList.toggle('on', b.dataset.mview === target);
    });
    const menu = $('profile_menu');
    if (menu) menu.hidden = true;
    closeDrawer();

    const canvas = $('canvas');
    if (canvas) {
      [...canvas.children].forEach((el) => {
        if (el.classList && el.classList.contains('view')) {
          el.classList.toggle('on', el.id === `view_${viewId}`);
        }
      });
      canvas.scrollTop = 0;
    }

    if (target === 'capture') {
      S.view = 'capture';
    } else if (target === 'sessions') {
      S.view = 'analyze';
      renderSessionsRail();
      if (autoLoad) {
        if (!S.currentA && S.runs.length) {
          const preferred = S.runs[S.runs.length - 1];
          if (preferred) {
            $('sel_runA').value = preferred.label;
            loadSelectedOracle();
          }
        } else if (S.currentA) {
          renderOracle(S.currentA, S.currentB);
        } else {
          renderOracle(null, null);
        }
      }
    } else if (target === 'lab') {
      switchLabTab(labTab || S.labTab || 'study');
    } else if (target === 'clips') {
      S.view = 'cliplab';
    }
    renderStatusStrip();
  }

  async function applyUiMode(mode, { persist = false } = {}) {
    const m = mode === 'classic' ? 'classic' : 'modern';
    S.uiMode = m;
    document.body.dataset.ui = m;
    const toggleLbl = $('btn_toggle_ui_lbl');
    if (toggleLbl) toggleLbl.textContent = m === 'modern' ? 'Classic UI' : 'Modern UI';
    closePopQr();
    closePopTester();
    const menu = $('profile_menu');
    if (menu) menu.hidden = true;

    const canvas = $('canvas');
    const vRuns = $('view_runs');
    const vPf = $('view_passfail');
    const vStudy = $('view_study');
    const vTester = $('view_tester');
    const vAnalyze = $('view_analyze');
    const vCliplab = $('view_cliplab');
    const qrPanel = $('qr_setup_panel');
    const harDeep = $('har_deep_inner');

    if (m === 'modern') {
      if (qrPanel && $('pop_qr_host')) $('pop_qr_host').appendChild(qrPanel);
      if (vTester && $('pop_tester_host')) $('pop_tester_host').appendChild(vTester);
      if (vAnalyze && $('sessions_detail_host')) $('sessions_detail_host').appendChild(vAnalyze);
      if (harDeep && $('session_details_har_slot')) $('session_details_har_slot').appendChild(harDeep);

      const dGate = $('drawer_clip_gate');
      const dFiles = $('drawer_manual_files');
      const dDev = $('drawer_device_log');
      const dDet = $('session_details_exp');
      if (dGate) dGate.open = !!S.clipGateScore;
      if (dFiles) dFiles.open = false;
      if (dDev) dDev.open = false;
      if (dDet) dDet.open = false;

      if (S.view === 'passfail') switchModernView('lab', 'passfail');
      else if (S.view === 'study') switchModernView('lab', S.labTab === 'calibration' ? 'calibration' : 'study');
      else if (S.view === 'analyze' || S.view === 'runs') switchModernView('sessions');
      else if (S.view === 'tester') { switchModernView('capture'); openPopTester(); }
      else if (S.view === 'cliplab') switchModernView('clips');
      else switchModernView('capture');
    } else {
      if (qrPanel && $('capture_qr_host')) $('capture_qr_host').appendChild(qrPanel);
      if (harDeep && $('har_deep_host')) $('har_deep_host').appendChild(harDeep);
      if (vStudy) delete vStudy.dataset.labMode;
      if (canvas && vRuns) {
        if (vPf) canvas.insertBefore(vPf, vRuns);
        if (vStudy) canvas.insertBefore(vStudy, vRuns);
        if (vTester) canvas.insertBefore(vTester, vRuns);
        if (vAnalyze) canvas.insertBefore(vAnalyze, vRuns);
        if (vCliplab) canvas.insertBefore(vCliplab, vRuns);
      }
      ['drawer_clip_gate', 'drawer_manual_files', 'drawer_device_log', 'session_details_exp'].forEach((id) => {
        const el = $(id);
        if (el) el.open = true;
      });
      const classicTarget = S.modernView === 'sessions'
        ? 'analyze'
        : S.modernView === 'clips'
          ? 'cliplab'
          : (S.modernView === 'lab' ? (S.labTab === 'passfail' ? 'passfail' : 'study') : 'capture');
      switchView(classicTarget);
    }

    if (S.currentA) renderOracle(S.currentA, S.currentB);
    renderStatusStrip();
    updateCaptureDrawerSummaries();

    if (persist) {
      try { S.settings = await api.saveSettings({ uiMode: m }); } catch (_) {}
    }
  }

  function switchView(name, opts = {}) {
    const autoLoad = opts.autoLoad !== false;
    if (S.uiMode === 'modern') {
      if (name === 'capture') return switchModernView('capture', null, { autoLoad });
      if (name === 'analyze' || name === 'runs' || name === 'sessions') return switchModernView('sessions', null, { autoLoad });
      if (name === 'study') return switchModernView('lab', 'study', { autoLoad });
      if (name === 'passfail') return switchModernView('lab', 'passfail', { autoLoad });
      if (name === 'calibration') return switchModernView('lab', 'calibration', { autoLoad });
      if (name === 'cliplab') return switchModernView('clips', null, { autoLoad });
      if (name === 'tester') { openPopTester(); return; }
    }

    S.view = name;
    document.querySelectorAll('#nav_classic .nav-item').forEach((b) => {
      b.classList.toggle('on', b.dataset.view === name);
    });
    document.querySelectorAll('.view').forEach((v) => {
      v.classList.toggle('on', v.id === `view_${name}`);
    });
    closeDrawer();
    if (name === 'passfail') {
      loadPassFailView();
    } else if (name === 'study') {
      loadStudyView();
    } else if (name === 'analyze') {
      if (autoLoad) {
        if (!S.currentA && S.runs.length) {
          const preferred = S.runs[S.runs.length - 1];
          if (preferred) {
            $('sel_runA').value = preferred.label;
            loadSelectedOracle();
          }
        } else if (S.currentA) {
          requestAnimationFrame(() => drawComparisonChart(S.currentA.comparison, S.currentB && S.currentB.comparison));
        } else {
          renderOracle(null, null);
        }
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
    renderStatusStrip();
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
    const topTesterBadge = $('top_tester_count');
    if (topTesterBadge) {
      topTesterBadge.hidden = n === 0;
      topTesterBadge.textContent = String(n);
    }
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
      renderStatusStrip();
      updateCaptureDrawerSummaries();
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

      const srcLabel = d.source_path && d.source_path !== 'none'
        ? `${d.source_mode || ''} · ${d.source_path.split('/').pop()}`
        : (d.clip_name || 'none');
      const shaShort = d.source_sha1 && d.source_sha1 !== 'none' && d.source_sha1 !== 'live'
        ? d.source_sha1.slice(0, 8)
        : (d.source_sha1 || d.clip_sha8 || '—');

      sideBody.innerHTML = `
        <div class="side-kv-list">
          <div class="side-kv"><span>Device</span><b>${esc(model)}</b></div>
          <div class="side-kv"><span>Build</span><b class="num">v${esc(d.build_ver)} (${esc(d.engine_mode)})</b></div>
          <div class="side-kv"><span>Engine Hash</span><b class="num">${esc(d.engine_text_sha8)}</b></div>
          <div class="side-kv"><span>Playing Source</span><b class="num" title="${esc(d.source_path || d.clip_name)}">${esc(srcLabel)}</b></div>
        </div>
      `;

      const flagLabel = (name, val, defaultOn = true) => {
        const isOn = val === '1' || (defaultOn && val === 'def');
        const isOff = val === '0' || (!defaultOn && val === 'def');
        const txt = isOff ? 'Off' : (isOn ? 'On' : (val || '—'));
        return `<span class="flag-chip${isOn ? ' on' : ''}">${name}: ${esc(txt)}</span>`;
      };
      const devGrainOrder = L.deviceGrainOrder(d);
      const grainChip = (val) => {
        const gNum = parseDeviceGrain(val, devGrainOrder);
        const txt = gNum !== null ? fmtGrain(gNum, devGrainOrder) : esc(val || '—');
        return `<span class="flag-chip${gNum > 0 ? ' on' : ''}" title="${esc(L.GRAIN_HELP_TEXT)}">Grain: ${esc(txt)}</span>`;
      };
      const physLabel = (name, val) => {
        const lv = parseDevicePhysLevel(val, devGrainOrder);
        const txt = lv !== null ? fmtPhysLv(lv) : esc(val || '—');
        return `<span class="flag-chip${lv > 0 ? ' on' : ''}">${name}: ${esc(txt)}</span>`;
      };
      const presetState = L.matchesPreset(d);
      const presetBadge = presetState === 'defaults'
        ? '<span class="badge-st badge-pass">Matches: Defaults</span>'
        : (presetState === 'stock'
          ? '<span class="badge-st badge-ctrl">Matches: Stock (A/B)</span>'
          : '<span class="badge-st badge-dim">Custom</span>');
      const defLevelsJson = esc(JSON.stringify({ phys_flicker: 1, phys_aeawb: 1, phys_vignette: 1, phys_focus: 1, phys_shutter: 1 }));
      const stockLevelsJson = esc(JSON.stringify({ phys_flicker: 0, phys_aeawb: 0, phys_vignette: 0, phys_focus: 0, phys_shutter: 0 }));
      const defFlagsJson = esc(JSON.stringify({ poolguard: 1, coltag: 1, lowlat: 1, mirror: 0 }));
      const stockFlagsJson = esc(JSON.stringify({ poolguard: 1, coltag: 1, lowlat: 1 }));
      const defGrainVal = devGrainOrder === 1 ? 1 : L.SENSOR_PARITY_DEFAULTS.grain;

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
          <span title="${esc(d.source_path || '')}">Source: ${esc(srcLabel)} (${esc(shaShort)})</span>
          <span>rtmpd: ${esc(d.svc_rtmpd || 'unknown')}</span>
          <span>bubble: ${esc(d.svc_bubble || 'idle')}</span>
        </div>
        <div class="dev-flags">
          ${flagLabel('Leak guard', d.poolguard, true)}
          ${flagLabel('Color sync', d.coltag, true)}
          ${flagLabel('Fast decode', d.lowlat, true)}
          ${grainChip(d.grain)}
          ${flagLabel('Mirror', d.mirror, false)}
        </div>
        <div class="field-hint" style="margin:4px 0 6px">${esc(L.GRAIN_HELP_TEXT)}</div>
        <div class="dev-flags">
          ${physLabel('Flicker', d.phys_flicker || 'def')}
          ${physLabel('AE/AWB', d.phys_aeawb || 'def')}
          ${physLabel('Vignette', d.phys_vignette || 'def')}
          ${physLabel('Focus', d.phys_focus || 'def')}
          ${physLabel('Shutter', d.phys_shutter || 'def')}
        </div>
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-top:8px">
          ${presetBadge}
          <div style="display:flex;gap:6px">
            <button class="btn btn-compact${presetState === 'defaults' ? '' : ' btn-primary'}" type="button" data-apply-levels="${defLevelsJson}" data-apply-grain="${defGrainVal}" data-apply-grain-order="${devGrainOrder}" data-apply-flags="${defFlagsJson}" data-apply-label="defaults" title="Sensor-parity defaults: all 5 physics Low, grain Medium, correctness flags On, mirror Off">${presetState === 'defaults' ? 'Defaults ✓' : 'Restore Defaults'}</button>
            <button class="btn btn-compact" type="button" data-apply-levels="${stockLevelsJson}" data-apply-grain="0" data-apply-grain-order="${devGrainOrder}" data-apply-flags="${stockFlagsJson}" data-apply-label="stock (A/B)" title="A/B baseline: all 5 physics and grain Off">${presetState === 'stock' ? 'Stock ✓' : 'Reset to Stock'}</button>
          </div>
        </div>
        <div class="mode-callout ${d.has_dumper ? 'dev' : 'keyed'}">
          ${d.has_dumper
            ? `<b>${isDev ? 'DEV' : 'KEYED 2.9.40+'} slot-1 dumper ready.</b> Live capture, physics telemetry, active source SHA-1, and NV12 dumps behind <code>.spcam_dump_s1</code> are enabled.`
            : '<b>Older KEYED build detected.</b> Upgrade to SpecterCam 2.9.40+ to enable slot-1 NV12 dumps behind <code>.spcam_dump_s1</code>.'}
        </div>
      `;

      armChk.disabled = !d.has_dumper;
      if (!d.has_dumper) {
        armChk.checked = false;
      } else if (S.armDumpUserChoice === null) {
        armChk.checked = true;
      } else {
        armChk.checked = S.armDumpUserChoice;
      }
      const gateDevBtn = $('btn_gate_score_device');
      if (gateDevBtn) gateDevBtn.disabled = false;
      const armFrames = S.vp8Profile === 'legacy' ? 60 : 155;
      dumpHint.textContent = d.has_dumper
        ? `Auto-dump active on ${model} (v${d.build_ver}). Arms ${armFrames}f on Start and pulls dump.bin + 5 bench + 3 delivered metrics on Stop & Analyze.`
        : 'Requires SpecterCam 2.9.40+ or DEV build for on-device NV12 dumps.';
      renderStatusStrip();
      updateCaptureDrawerSummaries();
      return;
    }

    const hasIp = !!S.settings.ip;
    const gateDevBtn = $('btn_gate_score_device');
    if (gateDevBtn) gateDevBtn.disabled = !hasIp;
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
    renderStatusStrip();
    updateCaptureDrawerSummaries();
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
      if (S.clipGateScore) renderClipGate(S.clipGateScore);
      renderActiveStudyBanner();
      if (S.view === 'study' && S.studySummary) renderStudyView();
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
      if (S.clipGateScore) renderClipGate(S.clipGateScore);
      renderActiveStudyBanner();
      if (S.view === 'study' && S.studySummary) renderStudyView();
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
    renderStatusStrip();
  }

  async function toggleCapture() {
    const btn = $('btn_capture_main');
    if (!S.capturing) {
      if (S.clipGateScore && S.clipGateScore.band && S.clipGateScore.band.warn) {
        toast(`Clip gate warning: ${S.clipGateScore.band.summary} — recommended: ${S.clipGateScore.recommendation.summary}`, { tone: 'bad', ms: 5500 });
        logActivity(`Pre-run clip gate warning: ${S.clipGateScore.band.summary}`, 'bad');
      }
      btn.disabled = true;
      try {
        const res = await api.proxyStartCapture({
          armDevDump: $('f_arm_dump').checked,
          vp8Profile: S.vp8Profile,
        });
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
          const clk = fmtClock(S.tElapsed);
          $('clock').textContent = clk;
          const capTxt = $('ss_cap_txt');
          if (capTxt && S.capturing) capTxt.textContent = `Capturing · ${clk}`;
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
        vp8Profile: S.vp8Profile,
        notes,
        pullDevDump: $('f_arm_dump').checked && !S.binPath,
        binPath: S.binPath,
        harPath: S.harPath,
        pdfPath: S.pdfPath,
        studyId: S.activeStudyArm ? S.activeStudyArm.studyId : '',
        studyArm: S.activeStudyArm ? S.activeStudyArm.armId : '',
        clipAtRestLumaStd: currentClipAtRestStd(),
        ineligibleReason: $('f_ineligible_reason') ? $('f_ineligible_reason').value : '',
      });
      if (res.proxyStatus) renderProxyUI(res.proxyStatus);
      if (!res.ok) throw new Error(res.error || 'Failed to save capture.');

      const st = res.captureStats || {};
      const folderInfo = res.runFolder ? ` → runs/${res.runFolder}/` : '';
      const dumpNote = res.dumpPulled ? ', + dump.bin (5 bench + 3 delivered)' : '';
      logActivity(`Stopped & saved "${res.row.label}"${folderInfo} (${st.requests || 0} reqs, ${st.wsFrames || 0} WS frames, ${st.detectEvents || 0} detect${dumpNote})`, 'ok');
      toast(`Saved run folder "${res.runFolder || res.row.label}"`, {
        tone: 'ok',
        action: { label: 'Open Run Folder', onClick: () => api.openRunFolder(res.row.label) },
        ms: 5200,
      });

      setAttachment('bin', null);
      setAttachment('har', null);
      setAttachment('pdf', null);
      $('f_notes').value = '';
      if ($('f_ineligible_reason')) $('f_ineligible_reason').value = '';
      updateCaptureDrawerSummaries();
      await refreshRuns();
      if (S.activeStudyArm) {
        await loadStudyView({ studyId: S.activeStudyArm.studyId, quiet: true });
        advanceStudyArmPrompt();
      }

      // Auto-open Oracle Analysis with the captured session immediately!
      switchView('analyze', { autoLoad: false });
      if ([...$('sel_runA').options].some((o) => o.value === res.row.label)) {
        $('sel_runA').value = res.row.label;
      }
      if (res.analysis) {
        S.oracleLoadSeq++;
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
    updateCaptureDrawerSummaries();
  }

  function setMask(m) {
    S.mask = m;
    document.querySelectorAll('#pick_mask .seg-btn').forEach((b) => {
      b.classList.toggle('on', b.dataset.v === m);
    });
  }

  function setVp8Profile(prof) {
    S.vp8Profile = prof === 'legacy' ? 'legacy' : 'ingest';
    document.querySelectorAll('#pick_vp8_profile [data-vp8]').forEach((b) => {
      b.classList.toggle('on', b.dataset.vp8 === S.vp8Profile);
    });
    const titleEl = $('dump_strip_title');
    if (titleEl) {
      titleEl.textContent = S.vp8Profile === 'legacy'
        ? 'Arm 60-frame NV12 dump on Start (Legacy)'
        : 'Arm 155-frame NV12 dump on Start (Ingest)';
    }
    renderDeviceUI();
  }

  function setAttachment(kind, filePath, name, size) {
    if (kind === 'bin') {
      S.binPath = filePath || null;
      $('drop_bin').classList.toggle('has-file', !!S.binPath);
      $('bin_title').textContent = S.binPath ? name : 'Attach NV12 Dump (.bin)';
      $('bin_sub').textContent = S.binPath ? `${fmtBytes(size)} · ready to benchmark` : 'Optional · drag or browse';
      $('clear_bin').hidden = !S.binPath;
    } else if (kind === 'har') {
      S.harPath = filePath || null;
      $('drop_har').classList.toggle('has-file', !!S.harPath);
      $('har_title').textContent = S.harPath ? name : 'Attach HAR (.har)';
      $('har_sub').textContent = S.harPath ? `${fmtBytes(size)} · ready to parse` : 'Optional · proxy captures live';
      $('clear_har').hidden = !S.harPath;
    } else if (kind === 'pdf') {
      S.pdfPath = filePath || null;
      $('drop_pdf').classList.toggle('has-file', !!S.pdfPath);
      $('pdf_title').textContent = S.pdfPath ? name : 'Attach Vendor PDF (.pdf)';
      $('pdf_sub').textContent = S.pdfPath ? `${fmtBytes(size)} · 11-check parser ready` : 'Optional · 11-check parser';
      $('clear_pdf').hidden = !S.pdfPath;
    }
    updateCaptureDrawerSummaries();
    renderStatusStrip();
  }

  function wireMiniDrop(zoneId, kind, filters) {
    const dz = $(zoneId);
    const titleMap = {
      bin: 'Select NV12 Dump (.bin)',
      har: 'Select HAR Archive (.har)',
      pdf: 'Select Vendor Report PDF (.pdf)',
    };
    dz.onclick = async (e) => {
      if (e.target.closest('button')) return;
      const f = await api.pickFile({ title: titleMap[kind] || 'Select file', filters });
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
        vp8Profile: S.vp8Profile,
        notes,
        pullDevDump: false,
        binPath: S.binPath,
        harPath: S.harPath,
        pdfPath: S.pdfPath,
        studyId: S.activeStudyArm ? S.activeStudyArm.studyId : '',
        studyArm: S.activeStudyArm ? S.activeStudyArm.armId : '',
        clipAtRestLumaStd: currentClipAtRestStd(),
        ineligibleReason: $('f_ineligible_reason') ? $('f_ineligible_reason').value : '',
      });
      if (!res.ok) throw new Error(res.error || 'Could not save run.');
      logActivity(`Saved run folder "${res.runFolder || label}" (${res.row.verdict})`, 'ok');
      toast(`Saved "${label}"`, {
        tone: 'ok',
        action: { label: 'Open in Analysis', onClick: () => openRunInAnalyze(label) },
        ms: 5000,
      });
      setAttachment('bin', null);
      setAttachment('har', null);
      setAttachment('pdf', null);
      $('f_notes').value = '';
      if ($('f_ineligible_reason')) $('f_ineligible_reason').value = '';
      updateCaptureDrawerSummaries();
      resetTimer();
      await refreshRuns();
      if (S.activeStudyArm) {
        await loadStudyView({ studyId: S.activeStudyArm.studyId, quiet: true });
        advanceStudyArmPrompt();
      }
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

  function pdfStatusTone(st) {
    const u = String(st || '').toUpperCase();
    if (u === 'PASS') return 'pass';
    if (u === 'FAIL') return 'fail';
    if (u === 'WARN') return 'warn';
    return 'dim';
  }

  async function attachVendorPdfFlow(targetLabel, explicitPath = null) {
    if (!targetLabel) {
      toast('Select a saved run first to attach a Vendor PDF.', { tone: 'bad' });
      return;
    }
    let pdfPath = explicitPath;
    if (!pdfPath) {
      const picked = await api.pickFile({
        title: `Attach Vendor Report PDF for ${targetLabel}`,
        filters: [{ name: 'Vendor PDF Report', extensions: ['pdf'] }],
      });
      if (!picked) return;
      pdfPath = picked.path;
    }
    const dismiss = toast(`Parsing Vendor PDF for ${targetLabel}...`, { ms: 10000 });
    const res = await api.attachVendorPdf(targetLabel, pdfPath);
    dismiss();
    if (!res.ok) {
      toast(res.error || 'Could not attach Vendor PDF.', { tone: 'bad' });
      return;
    }
    const liv = res.pdf && res.pdf.liveness ? res.pdf.liveness.status : 'UNKNOWN';
    const score = res.pdf && res.pdf.summary ? res.pdf.summary.score_text : '0 / 11';
    logActivity(`Vendor PDF attached to "${targetLabel}" · Liveness: ${liv} (${score} checks)`, liv === 'PASS' ? 'ok' : 'bad');
    toast(`Liveness: ${liv} · ${score} checks passed`, { tone: liv === 'PASS' ? 'ok' : 'bad', ms: 4600 });
    await refreshRuns();
    await loadStudyView({ quiet: true });
    if (S.view === 'analyze' && S.currentA && S.currentA.label === targetLabel && res.analysis) {
      renderOracle(res.analysis, S.currentB);
    }
    if (S.drawerLabel === targetLabel) {
      openDrawer(targetLabel);
    }
  }

  async function attachBundleFlow(targetLabel, explicitPaths = null) {
    if (!targetLabel) {
      toast('Select a saved run first to attach a backend bundle.', { tone: 'bad' });
      return;
    }
    let filePaths = explicitPaths;
    if (!filePaths || !filePaths.length) {
      const picked = await api.pickFiles({
        title: `Attach Backend Bundle (LivenessVideo, Portrait, SelfiePhoto, PDF) for ${targetLabel}`,
      });
      if (!picked || !picked.length) return;
      filePaths = picked.map((f) => f.path);
    }
    const dismiss = toast(`Importing backend bundle for ${targetLabel}...`, { ms: 20000 });
    const res = await api.attachBundle(targetLabel, filePaths);
    dismiss();
    if (!res.ok) {
      toast(res.error || 'Could not import backend bundle.', { tone: 'bad' });
      return;
    }
    const names = (res.attached || []).join(', ');
    const dv = res.delivered_video;
    const msg = dv && isNum(dv.luma_std) && isNum(dv.frame_diff_mean)
      ? `Bundle attached (${names}) · luma std ${dv.luma_std.toFixed(3)}, diff ${dv.frame_diff_mean.toFixed(3)}, near-dup ${dv.near_dup_text || '—'}`
      : `Bundle attached (${names})`;
    logActivity(msg, 'ok');
    toast(msg, { tone: 'ok', ms: 5000 });
    await refreshRuns();
    await loadStudyView({ quiet: true });
    if (S.view === 'analyze' && S.currentA && S.currentA.label === targetLabel && res.analysis) {
      renderOracle(res.analysis, S.currentB);
    }
    if (S.view === 'passfail') loadPassFailView();
    if (S.drawerLabel === targetLabel) openDrawer(targetLabel);
  }

  // ==================== PRE-RUN CLIP GATE & LEVEL SUGGESTION ====================
  const PHYS_META = L.PHYSICS_META;

  function parseDevicePhysLevel(raw, grainOrder = null) {
    const gOrder = grainOrder || L.deviceGrainOrder(S.device);
    return L.parseDeviceLevel(raw, gOrder === 1 ? 0 : 1);
  }

  function fmtPhysLv(v) {
    return L.levelLabel(v);
  }

  function compactLevels(lv) {
    return L.formatPhysicsCompact(lv);
  }

  function fmtGrain(v, grainOrder = null) {
    const gOrder = grainOrder || L.deviceGrainOrder(S.device);
    return L.grainLabel(v, { grainOrder: gOrder });
  }

  function parseDeviceGrain(raw, grainOrder = null) {
    const gOrder = grainOrder || L.deviceGrainOrder(S.device);
    return L.parseDeviceLevel(raw, gOrder === 1 ? 1 : L.SENSOR_PARITY_DEFAULTS.grain);
  }

  function deviceMatchesLevels(levels, grain = null, grainOrder = L.GRAIN_ORDER_VERSION) {
    if (!S.device || !S.device.online || !levels) return false;
    const physOk = PHYS_META.every((m) => parseDevicePhysLevel(S.device[m.key]) === (Number(levels[m.key]) || 0));
    if (!physOk) return false;
    if (grain !== null && grain !== undefined && grain !== '' && Number.isFinite(Number(grain))) {
      const devOrder = L.deviceGrainOrder(S.device);
      const wantG = L.translateGrain(grain, grainOrder, devOrder);
      if (parseDeviceGrain(S.device.grain, devOrder) !== wantG) return false;
    }
    return true;
  }

  function currentClipAtRestStd() {
    if (!S.clipGateScore || !isNum(S.clipGateScore.luma_std)) return null;
    // If Clip Gate scored a phone clip, skip if the phone has since switched to a different clip SHA-1
    if (
      S.clipGateScore.deviceSourceSha1 &&
      S.device &&
      S.device.online &&
      S.device.source_sha1 &&
      S.device.source_sha1 !== 'none' &&
      S.device.source_sha1 !== S.clipGateScore.deviceSourceSha1
    ) {
      return null;
    }
    return S.clipGateScore.luma_std;
  }

  async function applyPhysicsLevelsFlow(levels, sourceLabel = 'recommended', grain = null, opts = {}) {
    if (S.applyingPhysics) return null;
    if (!S.settings.ip) {
      toast('Configure your iPhone IP in Settings before applying physics levels.', { tone: 'bad', ms: 4200 });
      openSettings();
      return null;
    }
    S.applyingPhysics = true;
    const devOrder = L.deviceGrainOrder(S.device);
    const srcOrder = (opts && (opts.grainOrder === 1 || opts.grainOrder === 2)) ? opts.grainOrder : L.GRAIN_ORDER_VERSION;
    const hasGrain = grain !== null && grain !== undefined && grain !== '' && Number.isFinite(Number(grain));
    const grainNum = hasGrain ? L.translateGrain(grain, srcOrder, devOrder) : null;
    const flags = (opts && opts.flags && typeof opts.flags === 'object') ? opts.flags : undefined;
    const compact = compactLevels(levels) + (grainNum !== null ? ` · grain=${fmtGrain(grainNum, devOrder)}` : '');
    const dismiss = toast(`Writing ${compact} to iPhone...`, { ms: 10000 });
    try {
      const res = await api.applyPhysicsLevels({ ip: S.settings.ip, sshKey: S.settings.sshKey, levels, grain: grainNum, flags });
      dismiss();
      if (!res || !res.ok) {
        const err = (res && res.error) || 'Could not apply physics levels to iPhone.';
        logActivity(`Apply physics failed: ${err}`, 'bad');
        toast(err, { tone: 'bad', ms: 5000 });
        return res;
      }
      if (S.device && S.device.online && res.readback) {
        for (const m of PHYS_META) S.device[m.key] = String(res.readback[m.key]);
        if (grainNum !== null && res.readback.grain !== undefined) {
          S.device.grain = String(res.readback.grain);
        }
        if (flags) {
          for (const fk of ['poolguard', 'coltag', 'lowlat', 'mirror']) {
            if (res.readback[fk] !== undefined) S.device[fk] = String(res.readback[fk]);
          }
        }
        renderDeviceUI();
      } else {
        await probePhone({ quiet: true });
      }
      if (S.clipGateScore) renderClipGate(S.clipGateScore);
      if (S.view === 'analyze' && S.currentA) renderBackendBundleSection(S.currentA);
      renderActiveStudyBanner();
      if (S.view === 'study' && S.studySummary) renderStudyView();
      logActivity(`Applied ${sourceLabel} vector (${compact}) to iPhone`, 'ok');
      toast(`Applied ${sourceLabel} (${compact}) to iPhone`, { tone: 'ok', ms: 4000 });
      return res;
    } finally {
      S.applyingPhysics = false;
    }
  }

  function renderPhysicsRecHtml(rec) {
    if (!rec || !rec.levels) return '';
    const lv = rec.levels;
    const online = Boolean(S.device && S.device.online);
    const allMatch = online && deviceMatchesLevels(lv);
    const calN = Number(rec.calibration_samples) || 0;
    const calBadge = rec.calibration_source === 'delivered_fit'
      ? `<span class="badge-st badge-pass" title="Calibrated on delivered study runs">Delivered fit (${calN} runs)</span>`
      : `<span class="badge-st badge-dim" title="Initial bench prior before delivered-stream refit">Bench prior</span>`;
    const applyPayload = esc(JSON.stringify(lv));
    const btnHtml = allMatch
      ? `<button class="btn btn-compact" type="button" data-apply-levels="${applyPayload}" data-apply-label="recommended" title="Re-write these 5 levels to .spcam_phys_* on iPhone"><span data-icon="check" data-size="12"></span><span>Matches iPhone</span></button>`
      : `<button class="btn btn-compact btn-primary" type="button" data-apply-levels="${applyPayload}" data-apply-label="recommended" title="Write these 5 levels to .spcam_phys_* on iPhone">${online ? 'Apply Recommended Levels' : 'Apply to iPhone'}</button>`;

    const cells = PHYS_META.map((m) => {
      const recV = Number(lv[m.key]) || 0;
      const curV = online ? parseDevicePhysLevel(S.device[m.key]) : null;
      const cls = !online ? '' : (curV === recV ? ' match' : ' diff');
      const curTxt = !online ? 'Phone: offline' : (curV === recV ? `Phone: ${fmtPhysLv(curV)} ✓` : `Phone: ${fmtPhysLv(curV)}`);
      return `
        <div class="phys-cmp-cell${cls}">
          <span class="phys-cmp-name">${m.label}</span>
          <b class="phys-cmp-rec num">Rec: ${fmtPhysLv(recV)}</b>
          <span class="phys-cmp-cur num">${curTxt}</span>
        </div>
      `;
    }).join('');

    return `
      <div class="gate-rec-box">
        <div class="gate-rec-head">
          <div class="gate-rec-head-left">
            <b>Recommended Camera Physics Set</b>
            ${calBadge}
            <span class="num">Target: ${esc(rec.target)} · Projected luma_std ~${isNum(rec.projected_luma_std) ? rec.projected_luma_std.toFixed(2) : '—'}</span>
          </div>
          <div class="gate-rec-actions">
            ${btnHtml}
          </div>
        </div>
        <div class="gate-rec-compare">
          ${cells}
        </div>
        <div class="gate-rec-reason">${esc(rec.reason)}</div>
      </div>
    `;
  }

  function renderClipGate(score) {
    const body = $('clip_gate_body');
    if (!body) return;
    if (!score) {
      body.innerHTML = `
        <div class="clip-gate-empty" id="clip_gate_drop" tabindex="0" role="button">
          <span class="dz-ico" data-icon="activity" data-size="18"></span>
          <div>
            <b>Drop a candidate video (.mp4, .mov, .webm, .mkv) here or click Score Local Clip</b>
            <span>Checks band verdict against stored fixture references and suggests Camera Physics levels before you start.</span>
          </div>
        </div>
      `;
      window.StudioIcons.hydrateIcons(body);
      bindClipGateDrop();
      updateCaptureDrawerSummaries();
      return;
    }

    const band = score.band || { tone: 'warn', label: 'Scored', summary: '', warn: false };
    const acc = (S.fixtureRefs && S.fixtureRefs.accepted) || score.accepted_ref || null;
    const flg = (S.fixtureRefs && S.fixtureRefs.flagged) || score.flagged_ref || null;
    const accFile = acc && (acc.fixture_file || acc.file) ? (acc.fixture_file || acc.file) : 'no fixture';
    const flgFile = flg && (flg.fixture_file || flg.file) ? (flg.fixture_file || flg.file) : 'no fixture';

    const std = isNum(score.luma_std) ? score.luma_std : null;
    const diff = isNum(score.frame_diff_mean) ? score.frame_diff_mean : null;
    const dupPct = isNum(score.near_dup_pct) ? score.near_dup_pct : null;
    const thresh = isNum(score.near_dup_thresh) ? score.near_dup_thresh : 0.15;

    body.innerHTML = `
      <div class="gate-banner tone-${esc(band.tone)}">
        <div class="gate-banner-left">
          <span class="badge-st badge-${esc(band.tone)}">${esc(band.label)}</span>
          <div class="gate-banner-copy">
            <b>${esc(score.file)} · ${Number(score.width) || 0}×${Number(score.height) || 0} @ ${Number(score.fps) || 0} fps · ${Number(score.frame_count) || 0} frames (${esc(score.codec || 'video')})</b>
            <span>${esc(band.summary)}</span>
          </div>
        </div>
        <button class="btn btn-ghost btn-compact" id="btn_gate_clear" type="button">Clear</button>
      </div>
      <div class="gate-metrics-row">
        <div class="bvm-card">
          <span class="bvm-lbl">Luma Std (per-frame Y)</span>
          <b class="bvm-val num" style="color:${std !== null && std < 1.4 ? 'var(--bad)' : 'var(--ok)'}">${std !== null ? std.toFixed(3) : '—'}</b>
          <span class="bvm-ref num">Gate: &ge; 1.400 (target 2–4)</span>
          <span class="bvm-cmp num">${acc && isNum(acc.luma_std) ? `Accepted [${esc(accFile)}]: ${acc.luma_std.toFixed(3)}` : 'Accepted: —'}${flg && isNum(flg.luma_std) ? ` · Flagged [${esc(flgFile)}]: ${flg.luma_std.toFixed(3)}` : ''}</span>
        </div>
        <div class="bvm-card">
          <span class="bvm-lbl">Frame-Diff Mean (YDIF)</span>
          <b class="bvm-val num">${diff !== null ? diff.toFixed(3) : '—'}</b>
          <span class="bvm-ref num">Definition: native yuv420p Y</span>
          <span class="bvm-cmp num">${acc && isNum(acc.frame_diff_mean) ? `Accepted [${esc(accFile)}]: ${acc.frame_diff_mean.toFixed(3)}` : 'Accepted: —'}${flg && isNum(flg.frame_diff_mean) ? ` · Flagged [${esc(flgFile)}]: ${flg.frame_diff_mean.toFixed(3)}` : ''}</span>
        </div>
        <div class="bvm-card">
          <span class="bvm-lbl">Near-Duplicates (YDIF &lt; ${thresh})</span>
          <b class="bvm-val num" style="color:${dupPct !== null && dupPct > 2.0 ? 'var(--bad)' : 'var(--ok)'}">${esc(score.near_dup_text || '—')}</b>
          <span class="bvm-ref num">Gate: &le; 2.00% (target &le; 1.00%)</span>
          <span class="bvm-cmp num">${acc && acc.near_dup_text ? `Accepted [${esc(accFile)}]: ${esc(acc.near_dup_text)}` : 'Accepted: —'}${flg && flg.near_dup_text ? ` · Flagged [${esc(flgFile)}]: ${esc(flg.near_dup_text)}` : ''}</span>
        </div>
      </div>
      ${renderPhysicsRecHtml(score.recommendation)}
    `;
    const clr = $('btn_gate_clear');
    if (clr) clr.onclick = () => { S.clipGateScore = null; renderClipGate(null); };
    window.StudioIcons.hydrateIcons(body);
    if (S.uiMode === 'modern' && $('drawer_clip_gate')) $('drawer_clip_gate').open = true;
    updateCaptureDrawerSummaries();
  }

  function bindClipGateDrop() {
    const dz = $('clip_gate_drop');
    if (!dz) return;
    dz.onclick = () => scoreLocalClipFlow();
    dz.ondragover = (e) => { e.preventDefault(); dz.classList.add('drag'); };
    dz.ondragleave = () => dz.classList.remove('drag');
    dz.ondrop = (e) => {
      e.preventDefault();
      dz.classList.remove('drag');
      const file = e.dataTransfer.files[0];
      if (!file) return;
      const fp = api.pathForFile(file);
      if (fp) scoreLocalClipFlow(fp);
    };
  }

  async function scoreLocalClipFlow(directPath = null) {
    let fp = directPath;
    if (!fp) {
      const picked = await api.pickFile({
        title: 'Select candidate video clip to score before capture',
        filters: [
          { name: 'Video Clips', extensions: ['mp4', 'mov', 'webm', 'mkv'] },
          { name: 'All Files', extensions: ['*'] },
        ],
      });
      if (!picked || !picked.path) return;
      fp = picked.path;
    }
    const dismiss = toast(`Scoring ${fp.split(/[/\\]/).pop()}...`, { ms: 15000 });
    const res = await api.scoreClip(fp);
    dismiss();
    if (!res || !res.ok) {
      toast((res && res.error) || 'Could not score clip.', { tone: 'bad' });
      return;
    }
    if (res.fixtureRefs) S.fixtureRefs = res.fixtureRefs;
    if (res.calibration) S.calibration = res.calibration;
    if (res.device && res.device.online) {
      S.device = res.device;
      renderDeviceUI();
    }
    S.clipGateScore = {
      ...res.score,
      deviceSourceSha1: (res.deviceSource && res.deviceSource.sha1) || null,
    };
    renderClipGate(res.score);
    const tone = res.score.band && res.score.band.warn ? 'bad' : 'ok';
    logActivity(`Clip gate: ${res.score.file} -> ${res.score.band.label} (std ${res.score.luma_std.toFixed(3)}, diff ${res.score.frame_diff_mean.toFixed(3)}, dup ${res.score.near_dup_text})`, tone);
    toast(`${res.score.band.label} · ${res.score.recommendation.summary}`, { tone, ms: 5000 });
  }

  async function scoreDeviceClipFlow() {
    const dismiss = toast('Pulling & scoring active video clip from iPhone...', { ms: 20000 });
    const res = await api.scoreDeviceClip();
    dismiss();
    if (!res || !res.ok) {
      toast((res && res.error) || 'Could not score active iPhone clip.', { tone: 'bad', ms: 5000 });
      return;
    }
    if (res.fixtureRefs) S.fixtureRefs = res.fixtureRefs;
    if (res.calibration) S.calibration = res.calibration;
    if (res.device && res.device.online) {
      S.device = res.device;
      renderDeviceUI();
    }
    S.clipGateScore = {
      ...res.score,
      deviceSourceSha1: (res.deviceSource && res.deviceSource.sha1) || null,
    };
    renderClipGate(res.score);
    const tone = res.score.band && res.score.band.warn ? 'bad' : 'ok';
    logActivity(`Phone clip gate: ${res.score.file} -> ${res.score.band.label} (${res.score.recommendation.summary})`, tone);
    toast(`${res.score.band.label} · ${res.score.recommendation.summary}`, { tone, ms: 5000 });
  }

  function renderBackendBundleSection(rA) {
    const wrap = $('oracle_bundle_wrap');
    if (!wrap) return;
    const isSavedRun = Boolean(rA && rA.manifest && S.runs.some((r) => r.label === rA.label));
    const dv = rA && rA.delivered_video;
    const bundle = rA && rA.bundle;
    const hasThumbs = Boolean(bundle && (bundle.portrait || bundle.selfie_photo));

    if (S.uiMode === 'modern') {
      if (!dv && !hasThumbs) {
        wrap.hidden = true;
        wrap.innerHTML = '';
        return;
      }
    } else if (!dv && !bundle && !isSavedRun) {
      wrap.hidden = true;
      wrap.innerHTML = '';
      return;
    }
    wrap.hidden = false;

    const acc = (dv && dv.accepted_ref) || (rA && rA.fixture_refs && rA.fixture_refs.accepted) || (S.fixtureRefs && S.fixtureRefs.accepted) || null;
    const flg = (dv && dv.flagged_ref) || (rA && rA.fixture_refs && rA.fixture_refs.flagged) || (S.fixtureRefs && S.fixtureRefs.flagged) || null;
    const accFile = acc && (acc.fixture_file || acc.file) ? (acc.fixture_file || acc.file) : 'no fixture';
    const flgFile = flg && (flg.fixture_file || flg.file) ? (flg.fixture_file || flg.file) : 'no fixture';
    const ratioTxt = (val, base) => (isNum(val) && isNum(base) && base > 0 ? `${(val / base).toFixed(2)}× accepted` : '—');
    const dvLuma = dv && isNum(dv.luma_std) ? dv.luma_std : null;
    const dvDiff = dv && isNum(dv.frame_diff_mean) ? dv.frame_diff_mean : null;
    const dvDupPct = dv && isNum(dv.near_dup_pct) ? dv.near_dup_pct : null;
    const thresh = dv && isNum(dv.near_dup_thresh) ? dv.near_dup_thresh : 0.15;

    const bandBannerHtml = dv && dv.band ? `
      <div class="gate-banner tone-${esc(dv.band.tone)}" style="margin-bottom:10px">
        <div class="gate-banner-left">
          <span class="badge-st badge-${esc(dv.band.tone)}">${esc(dv.band.label)}</span>
          <div class="gate-banner-copy">
            <b>${esc(dv.band.summary)}</b>
            <span>Source: ${esc(dv.source_kind === 'post_vp8_dump' ? 'Auto-pulled dump.bin (post-VP8 roundtrip)' : 'Delivered video file')} · Threshold YDIF &lt; ${thresh}</span>
          </div>
        </div>
      </div>
    ` : '';

    const metricCardsHtml = dv && S.uiMode !== 'modern' ? `
      <div class="bundle-video-metrics">
        <div class="bvm-card">
          <span class="bvm-lbl">Luma Std (per-frame Y)</span>
          <b class="bvm-val num">${dvLuma !== null ? dvLuma.toFixed(3) : '—'}</b>
          <span class="bvm-ref num">${acc && isNum(acc.luma_std) ? `Accepted [${esc(accFile)}]: ${acc.luma_std.toFixed(3)} (${ratioTxt(dvLuma, acc.luma_std)})` : 'Accepted fixture: —'}</span>
          <span class="bvm-cmp num">${flg && isNum(flg.luma_std) ? `Flagged [${esc(flgFile)}]: ${flg.luma_std.toFixed(3)}` : 'Flagged fixture: —'}</span>
        </div>
        <div class="bvm-card">
          <span class="bvm-lbl">Frame-Diff Mean (YDIF)</span>
          <b class="bvm-val num">${dvDiff !== null ? dvDiff.toFixed(3) : '—'}</b>
          <span class="bvm-ref num">${acc && isNum(acc.frame_diff_mean) ? `Accepted [${esc(accFile)}]: ${acc.frame_diff_mean.toFixed(3)} (${ratioTxt(dvDiff, acc.frame_diff_mean)})` : 'Accepted fixture: —'}</span>
          <span class="bvm-cmp num">${flg && isNum(flg.frame_diff_mean) ? `Flagged [${esc(flgFile)}]: ${flg.frame_diff_mean.toFixed(3)}` : 'Flagged fixture: —'}</span>
        </div>
        <div class="bvm-card">
          <span class="bvm-lbl">Near-Duplicates (YDIF &lt; ${thresh})</span>
          <b class="bvm-val num">${esc(dv.near_dup_text || (dvDupPct !== null ? dvDupPct.toFixed(2) + '%' : '—'))}</b>
          <span class="bvm-ref num">${acc && acc.near_dup_text ? `Accepted [${esc(accFile)}]: ${esc(acc.near_dup_text)}` : 'Accepted fixture: —'}</span>
          <span class="bvm-cmp num">${flg && flg.near_dup_text ? `Flagged [${esc(flgFile)}]: ${esc(flg.near_dup_text)}` : 'Flagged fixture: —'}</span>
        </div>
      </div>
    ` : '';

    const videoMetricsHtml = dv ? `
      ${bandBannerHtml}
      ${metricCardsHtml}
      ${dv.recommendation ? `<div style="margin-top:${S.uiMode === 'modern' ? '0' : '10px'}">${renderPhysicsRecHtml(dv.recommendation)}</div>` : ''}
    ` : `
      <div class="pdf-empty-drop" id="ora_bundle_drop" tabindex="0" role="button">
        <div class="pdf-empty-left">
          <span class="dz-ico" data-icon="upload" data-size="18"></span>
          <div>
            <b>Drop Backend Bundle (LivenessVideo, Portrait, SelfiePhoto, PDF)</b>
            <span>Computes luma std, frame-diff mean, and near-duplicate fraction (YDIF &lt; 0.15) beside your stored fixture references.</span>
          </div>
        </div>
        <button class="btn btn-sm btn-primary" id="btn_ora_bundle_pick" type="button">
          <span data-icon="upload" data-size="13"></span>
          <span>Attach Bundle</span>
        </button>
      </div>
    `;

    const thumbHtml = (title, item) => {
      const safeUrl = item ? safeImageDataUrl(item.data_url) : '';
      return `
      <div class="bthumb">
        ${safeUrl ? `<img src="${esc(safeUrl)}" alt="${esc(title)}">` : `<div class="bthumb-empty">No ${esc(title)}</div>`}
        <div class="bthumb-lbl">${esc(title)}${item ? ` · <span class="num">${esc(item.name)}</span>` : ''}</div>
      </div>
    `;
    };

    const showThumbs = S.uiMode === 'modern' ? hasThumbs : Boolean(dv || hasThumbs);
    wrap.innerHTML = `
      <div class="bundle-panel" id="ora_bundle_panel">
        <div class="bundle-head">
          <div>
            <h3>Delivered Stream &amp; Backend Bundle</h3>
            <p class="num">${dv
              ? `${esc(dv.file)} · ${Number(dv.width) || 0}×${Number(dv.height) || 0} · ${Number(dv.fps) || 30} fps · ${Number(dv.frame_count) || 0} frames · ${esc(dv.codec)}${Number(dv.bitrate_kbps) ? ` · ${Number(dv.bitrate_kbps)} kbps` : ''}`
              : 'Accepts LivenessVideo (.webm/.mp4), Portrait, SelfiePhoto, and Vendor PDF into this run folder.'}</p>
          </div>
          ${isSavedRun ? `<button class="btn btn-sm" id="btn_bundle_add_more" type="button"><span data-icon="upload" data-size="13"></span><span>Add / Replace Files</span></button>` : ''}
        </div>
        <div class="${showThumbs ? 'bundle-grid' : ''}">
          <div>${videoMetricsHtml}</div>
          ${showThumbs ? `
            <div class="bundle-thumbs">
              ${thumbHtml('Portrait', bundle && bundle.portrait)}
              ${thumbHtml('SelfiePhoto', bundle && bundle.selfie_photo)}
            </div>
          ` : ''}
        </div>
      </div>
    `;
    window.StudioIcons.hydrateIcons(wrap);

    if (isSavedRun) {
      const bindDrop = (el) => {
        if (!el) return;
        el.ondragover = (e) => { e.preventDefault(); el.style.borderColor = 'var(--accent)'; };
        el.ondragleave = () => { el.style.borderColor = ''; };
        el.ondrop = (e) => {
          e.preventDefault();
          el.style.borderColor = '';
          const paths = [...e.dataTransfer.files].map((f) => api.pathForFile(f)).filter(Boolean);
          if (paths.length) attachBundleFlow(rA.label, paths);
        };
      };
      bindDrop($('ora_bundle_panel'));
      const dropBtn = $('ora_bundle_drop');
      if (dropBtn) dropBtn.onclick = () => attachBundleFlow(rA.label);
      const addBtn = $('btn_bundle_add_more');
      if (addBtn) addBtn.onclick = () => attachBundleFlow(rA.label);
    }
  }

  function renderRunFolderBar(rA) {
    const bar = $('run_folder_bar');
    if (!rA || !rA.label) {
      bar.hidden = true;
      return;
    }
    const isSavedRun = Boolean(rA.manifest && S.runs.some((r) => r.label === rA.label));
    bar.hidden = !isSavedRun && !rA.runDir;

    const folderLabel = rA.runFolder ? `runs/${rA.runFolder}/` : (rA.runDir ? rA.runDir : rA.label);
    $('rfb_name').textContent = folderLabel;
    $('rfb_name').title = rA.runDir || folderLabel;

    const runRow = S.runs.find((r) => r.label === rA.label);
    const arts = (runRow && runRow.artifacts) || {};
    const tags = [];
    if (rA.har || arts.har) tags.push('<span class="art-tag">capture.har</span>');
    if (rA.bench || arts.json) tags.push('<span class="art-tag">oracle.json</span>');
    if (rA.delivered_video || arts.video) tags.push('<span class="art-tag" style="border-color:var(--ok-line);color:var(--ok)">liveness_video</span>');
    if (arts.portrait) tags.push('<span class="art-tag">portrait</span>');
    if (arts.selfie) tags.push('<span class="art-tag">selfie_photo</span>');
    if (rA.pdf || arts.pdf) tags.push('<span class="art-tag" style="border-color:var(--accent-line);color:var(--accent)">vendor_report.pdf</span>');
    if (arts.bin) tags.push('<span class="art-tag">dump.bin</span>');
    $('rfb_tags').innerHTML = tags.join('') || '<span class="field-hint">Run folder ready</span>';

    const profSwitch = $('ora_profile_switch');
    const canReanalyze = isSavedRun && !!arts.bin;
    profSwitch.hidden = !canReanalyze;
    if (canReanalyze) {
      const curProf = (rA.bench && rA.bench.vp8_profile) || (rA.manifest && rA.manifest.vp8_profile) || 'ingest';
      profSwitch.querySelectorAll('[data-ora-prof]').forEach((b) => {
        b.classList.toggle('on', b.dataset.oraProf === curProf);
      });
    }

    $('btn_attach_bundle').hidden = !isSavedRun;
    $('btn_attach_pdf').hidden = !isSavedRun;
    $('btn_attach_pdf_lbl').textContent = rA.pdf ? 'Replace Vendor PDF' : 'Attach Vendor PDF';
  }

  function renderVendorPdfSection(rA) {
    const wrap = $('oracle_pdf_wrap');
    const detailSlot = $('session_details_pdf_slot');
    const isSavedRun = Boolean(rA && rA.manifest && S.runs.some((r) => r.label === rA.label));
    const pdf = rA && rA.pdf;

    if (S.uiMode === 'modern') {
      if (!pdf) {
        wrap.hidden = true;
        wrap.innerHTML = '';
        if (detailSlot) { detailSlot.hidden = true; detailSlot.innerHTML = ''; }
        return;
      }
    } else {
      if (detailSlot) { detailSlot.hidden = true; detailSlot.innerHTML = ''; }
      if (!pdf && !isSavedRun) {
        wrap.hidden = true;
        wrap.innerHTML = '';
        return;
      }
    }
    wrap.hidden = false;

    if (!pdf) {
      wrap.innerHTML = `
        <div class="pdf-empty-drop" id="ora_pdf_drop" tabindex="0" role="button">
          <div class="pdf-empty-left">
            <span class="dz-ico" data-icon="shield" data-size="18"></span>
            <div>
              <b>Attach Vendor Verification PDF (11-Check Parser)</b>
              <span>Drop <code>vendor_report.pdf</code> here or click to copy into this run folder, extract all 11 checks, and highlight Liveness.</span>
            </div>
          </div>
          <button class="btn btn-sm btn-primary" id="btn_ora_drop_pick" type="button">
            <span data-icon="upload" data-size="13"></span>
            <span>Attach Vendor PDF</span>
          </button>
        </div>
      `;
      window.StudioIcons.hydrateIcons(wrap);
      const dz = $('ora_pdf_drop');
      dz.onclick = () => attachVendorPdfFlow(rA.label);
      dz.ondragover = (e) => { e.preventDefault(); dz.classList.add('drag'); };
      dz.ondragleave = () => dz.classList.remove('drag');
      dz.ondrop = (e) => {
        e.preventDefault();
        dz.classList.remove('drag');
        const file = e.dataTransfer.files[0];
        if (!file) return;
        const fp = api.pathForFile(file);
        if (fp) attachVendorPdfFlow(rA.label, fp);
      };
      return;
    }

    const liv = pdf.liveness || { status: 'UNKNOWN', raw_name: 'Liveness', raw_status: '—', detail: '' };
    const sum = pdf.summary || { passed: 0, total_checks: 11, score_text: '0 / 11' };
    const livTone = pdfStatusTone(liv.status);
    const checks = pdf.checks || [];
    const attempts = Array.isArray(pdf.attempts) ? pdf.attempts : [];
    const cStats = pdf.capture_stats || null;
    const matchBadge = pdf.match_confidence && pdf.match_confidence !== 'current_default'
      ? `<span class="session-match-pill">Matched Session (${esc(pdf.match_confidence)})</span>`
      : '';
    const expiredBadge = pdf.is_document_expired
      ? `<span class="excluded-pill">Document Expired · Excluded from capture stats</span>`
      : '';

    const attemptsHtml = attempts.length > 1 ? `
      <div class="pdf-attempts-box">
        <div class="pdf-attempts-head">
          <h4>All Attempts in Report (${attempts.length} total${cStats ? ` · ${cStats.eligible_attempts} capture-eligible, ${cStats.excluded_doc_expired} Document Expired excluded` : ''})</h4>
          ${cStats && isNum(cStats.capture_pass_rate) ? `<span class="meta-chip">Capture Clear Rate: ${Math.round(cStats.capture_pass_rate * 100)}% (${cStats.liveness_clear}/${cStats.eligible_attempts})</span>` : ''}
        </div>
        <div class="table-wrap">
          <table class="data-table compact">
            <thead>
              <tr>
                <th>#</th>
                <th>Timestamp</th>
                <th>Transaction ID</th>
                <th>Session Match</th>
                <th>Liveness</th>
                <th>11 Checks</th>
                <th>Stats</th>
              </tr>
            </thead>
            <tbody>
              ${attempts.map((a, idx) => `
                <tr class="${a.matches_session ? 'primary-row' : ''}">
                  <td class="num">${idx + 1}${a.is_current ? ' (Cur)' : ''}</td>
                  <td class="num">${esc(a.timestamp || '—')}</td>
                  <td class="num" style="color:var(--ink-2)">${esc(a.transaction_id || '—')}</td>
                  <td>${a.matches_session ? `<span class="session-match-pill">Matched (${esc(a.match_reason)})</span>` : (a.is_current ? '<span class="art-tag">Current</span>' : '<span style="color:var(--ink-4)">Other</span>')}</td>
                  <td><span class="badge-st badge-${pdfStatusTone(a.liveness && a.liveness.status)}">${esc((a.liveness && a.liveness.raw_status && a.liveness.raw_status !== '—') ? a.liveness.raw_status : (a.liveness ? a.liveness.status : '—'))}</span></td>
                  <td class="num">${esc(a.summary ? a.summary.score_text : '—')}</td>
                  <td>${a.excluded_from_capture_stats ? '<span class="excluded-pill">Doc Expired (Excluded)</span>' : '<span class="badge-st badge-pass">Eligible</span>'}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      </div>
    ` : '';

    const fullPdfHtml = `
      <div class="pdf-panel" id="ora_pdf_panel">
        <div class="liveness-hero ${livTone}">
          <div class="lh-main">
            <span class="liveness-badge ${livTone}">
              <span data-icon="${livTone === 'pass' ? 'checkCircle' : 'alert'}" data-size="16"></span>
              <span>Liveness: ${esc(liv.status)}</span>
            </span>
            <div class="lh-copy">
              <h3>${esc(sum.score_text)} Checks Passed ${matchBadge} ${expiredBadge}</h3>
              <p>${esc(pdf.file || 'vendor_report.pdf')} · ${esc(liv.raw_name || 'Liveness')}${liv.detail ? ` — ${esc(liv.detail)}` : ''}</p>
            </div>
          </div>
          <div class="lh-right">
            <span class="meta-chip">${sum.passed} PASS</span>
            ${sum.failed ? `<span class="meta-chip" style="border-color:var(--bad-line);color:var(--bad)">${sum.failed} FAIL</span>` : ''}
            ${sum.warned ? `<span class="meta-chip" style="border-color:var(--warn-line);color:var(--warn)">${sum.warned} WARN</span>` : ''}
          </div>
        </div>

        <div class="table-wrap">
          <table class="data-table compact pdf-checks-table">
            <thead>
              <tr>
                <th style="width:36px">#</th>
                <th>Verification Check</th>
                <th>Vendor Report Label</th>
                <th>Status</th>
                <th>Detail</th>
              </tr>
            </thead>
            <tbody>
              ${checks.map((c) => {
                const t = pdfStatusTone(c.status);
                const rowCls = `${c.is_primary ? 'primary-row' : ''}${t === 'fail' ? ' fail-row' : ''}`.trim();
                return `
                  <tr class="${rowCls}">
                    <td class="num">${c.index}</td>
                    <td><b>${esc(c.canonical_name)}</b>${c.is_primary ? '<span class="primary-pill">Primary</span>' : ''}</td>
                    <td class="num" style="color:var(--ink-2)">${esc(c.raw_name)}</td>
                    <td><span class="badge-st badge-${t}">${esc(c.status)}</span></td>
                    <td class="wrap" style="color:var(--ink-3)">${esc(c.detail || (c.raw_status && c.raw_status !== c.status ? c.raw_status : '—'))}</td>
                  </tr>
                `;
              }).join('')}
            </tbody>
          </table>
        </div>
        ${attemptsHtml}
      </div>
    `;

    if (S.uiMode === 'modern' && detailSlot) {
      wrap.innerHTML = `
        <div class="pdf-compact-card">
          <div class="lh-main">
            <span class="liveness-badge ${livTone}" style="padding:5px 10px;font-size:12px">
              <span data-icon="${livTone === 'pass' ? 'checkCircle' : 'alert'}" data-size="14"></span>
              <span>Liveness: ${esc(liv.status)}</span>
            </span>
            <div class="lh-copy">
              <b style="font-size:13px">${esc(sum.score_text)} Checks Passed</b> ${matchBadge} ${expiredBadge}
              <div style="font-size:11.5px;color:var(--ink-3)">${esc(pdf.file || 'vendor_report.pdf')}${attempts.length > 1 ? ` · ${attempts.length} attempts in report` : ''}</div>
            </div>
          </div>
          <div class="shc-actions">
            <button class="btn btn-compact" id="btn_pdf_expand_checks" type="button">View 11 Checks</button>
          </div>
        </div>
      `;
      detailSlot.hidden = false;
      detailSlot.innerHTML = fullPdfHtml;
      window.StudioIcons.hydrateIcons(wrap);
      window.StudioIcons.hydrateIcons(detailSlot);
      const expBtn = $('btn_pdf_expand_checks');
      if (expBtn) {
        expBtn.onclick = () => {
          const det = $('session_details_exp');
          if (det) det.open = true;
          detailSlot.scrollIntoView({ behavior: 'smooth', block: 'start' });
        };
      }
    } else {
      wrap.innerHTML = fullPdfHtml;
      window.StudioIcons.hydrateIcons(wrap);
    }

    if (isSavedRun) {
      const pnl = $('ora_pdf_panel');
      if (pnl) {
        pnl.ondragover = (e) => { e.preventDefault(); pnl.style.borderColor = 'var(--accent)'; };
        pnl.ondragleave = () => { pnl.style.borderColor = ''; };
        pnl.ondrop = (e) => {
          e.preventDefault();
          pnl.style.borderColor = '';
          const file = e.dataTransfer.files[0];
          if (!file) return;
          const fp = api.pathForFile(file);
          if (fp) attachVendorPdfFlow(rA.label, fp);
        };
      }
    }
  }

  function renderSessionHeadline(rA) {
    const card = $('session_headline_card');
    if (!card) return;
    if (S.uiMode !== 'modern' || !rA) {
      card.hidden = true;
      card.innerHTML = '';
      return;
    }
    card.hidden = false;

    const runRow = S.runs.find((r) => r.label === rA.label) || null;
    const isSavedRun = Boolean(runRow);
    const m = rA.manifest || runRow || {};
    const dv = rA.delivered_video || null;
    const har = rA.har || null;
    const pdf = rA.pdf || null;

    const verdict = m.verdict || (pdf && pdf.liveness && pdf.liveness.status) || 'Session';
    const isCbDenied = m.ineligible_reason === 'callback_access_denied';
    const isDocExp = m.ineligible_reason === 'document_expired' || m.doc_expired_only === 'yes' || (m.doc_expired_only !== 'no' && Boolean(pdf && pdf.is_document_expired));
    const eligHtml = (!isSavedRun && !rA.manifest)
      ? ''
      : (isCbDenied
        ? '<span class="excluded-pill">Excluded · Callback Denied</span>'
        : (isDocExp ? '<span class="excluded-pill">Excluded · Doc Expired</span>' : '<span class="badge-st badge-pass">Eligible</span>'));

    const subBits = [];
    if (m.timestamp) subBits.push(m.timestamp);
    if (m.build_ver && m.build_ver !== '-') subBits.push(`v${m.build_ver} (${m.engine_mode || 'KEYED'})`);
    if (m.study_arm && m.study_arm !== '-') subBits.push(`Arm: ${m.study_arm}`);
    if (rA.runFolder) subBits.push(`runs/${rA.runFolder}/`);

    const acc = (dv && dv.accepted_ref) || (rA.fixture_refs && rA.fixture_refs.accepted) || (S.fixtureRefs && S.fixtureRefs.accepted) || null;
    const stdVal = dv && isNum(dv.luma_std) ? dv.luma_std : parseFiniteNum(m.vid_luma_std);
    const hasVideoNums = stdVal !== null;

    let kpisHtml = '';
    if (hasVideoNums) {
      const diff = dv && isNum(dv.frame_diff_mean) ? dv.frame_diff_mean : parseFiniteNum(m.vid_frame_diff);
      const dupPct = dv && isNum(dv.near_dup_pct) ? dv.near_dup_pct : parseFiniteNum(m.vid_near_dup_pct);
      const dupTxt = (dv && dv.near_dup_text) || (m.vid_near_dup_text && m.vid_near_dup_text !== '-' ? m.vid_near_dup_text : (dupPct !== null ? `${dupPct.toFixed(2)}%` : '—'));
      const stdColor = stdVal < 1.4 ? 'var(--bad)' : 'var(--ok)';
      const dupColor = dupPct === null ? 'var(--ink)' : (dupPct > 2.0 ? 'var(--bad)' : 'var(--ok)');
      kpisHtml = `
        <div class="shc-kpi">
          <span>Luma Std (delivered)</span>
          <b class="num" style="color:${stdColor}">${stdVal.toFixed(3)}</b>
          <small class="num">${acc && isNum(acc.luma_std) ? `Accepted ref: ${acc.luma_std.toFixed(3)}` : 'Gate: ≥ 1.400'}</small>
        </div>
        <div class="shc-kpi">
          <span>Frame-Diff Mean</span>
          <b class="num">${diff !== null ? diff.toFixed(3) : '—'}</b>
          <small class="num">${acc && isNum(acc.frame_diff_mean) ? `Accepted ref: ${acc.frame_diff_mean.toFixed(3)}` : 'Native Y plane'}</small>
        </div>
        <div class="shc-kpi">
          <span>Near-Duplicates</span>
          <b class="num" style="color:${dupColor}">${esc(dupTxt)}</b>
          <small class="num">${acc && acc.near_dup_text ? `Accepted ref: ${esc(acc.near_dup_text)}` : 'Gate: ≤ 2.00%'}</small>
        </div>
      `;
    } else if (!har && rA.bench && rA.oracle) {
      const b1 = rA.bench.bench1 || null;
      const b3 = rA.comparison && isNum(rA.comparison.ours_post_b3) ? rA.comparison.ours_post_b3.toFixed(3) : '—';
      const framesTxt = b1 && b1.frames != null ? `${b1.frames}f ${b1.w || ''}×${b1.h || ''}`.trim() : 'NV12 Dump';
      kpisHtml = `
        <div class="shc-kpi">
          <span>Oracle Bench Verdict</span>
          <b class="num">${esc(rA.oracle.headline || 'Analyzed')}</b>
          <small class="num">${esc(rA.oracle.tone === 'pass' ? 'Within sensor band' : 'Check Technical Details')}</small>
        </div>
        <div class="shc-kpi">
          <span>Post-VP8 Grain (b3)</span>
          <b class="num">${esc(b3)}</b>
          <small class="num">${rA.comparison && isNum(rA.comparison.post_b3_ratio) ? `${rA.comparison.post_b3_ratio.toFixed(2)}× sensor` : 'Pre/Post VP8 bench'}</small>
        </div>
        <div class="shc-kpi">
          <span>Captured Frames</span>
          <b class="num">${esc(framesTxt)}</b>
          <small class="num">Expanded in Technical Details</small>
        </div>
      `;
    } else if (!har && pdf) {
      const liv = pdf.liveness || { status: 'UNKNOWN' };
      const sum = pdf.summary || { score_text: '0 / 11' };
      const attCnt = Array.isArray(pdf.attempts) ? pdf.attempts.length : 1;
      kpisHtml = `
        <div class="shc-kpi">
          <span>Liveness Check</span>
          <b class="num" style="color:${liv.status === 'PASS' ? 'var(--ok)' : 'var(--bad)'}">${esc(liv.status)}</b>
          <small class="num">${esc(liv.raw_status || liv.raw_name || 'Primary check')}</small>
        </div>
        <div class="shc-kpi">
          <span>11-Check Score</span>
          <b class="num">${esc(sum.score_text)}</b>
          <small class="num">${esc(pdf.file || 'vendor_report.pdf')}</small>
        </div>
        <div class="shc-kpi">
          <span>Report Attempts</span>
          <b class="num">${attCnt}</b>
          <small class="num">Full table in Technical Details</small>
        </div>
      `;
    } else {
      const reqs = har ? (har.entry_count || 0) : 0;
      const ws = har ? (har.ws_frame_count || 0) : 0;
      const detFrames = har && har.detect_summary ? (har.detect_summary.total_frames || 0) : 0;
      const durMatch = String(m.notes || '').match(/^\[([0-9.]+s)\]/);
      const benchFrames = rA.bench && rA.bench.bench1 && rA.bench.bench1.frames != null ? `${rA.bench.bench1.frames}f NV12` : 'General';
      const thirdVal = detFrames > 0 ? `${detFrames} detect` : (durMatch ? durMatch[1] : benchFrames);
      const thirdSub = detFrames > 0 ? 'Verification socket detected' : (har ? (har.file || 'capture.har') : 'No video or HAR attached');
      kpisHtml = `
        <div class="shc-kpi">
          <span>HTTP / HTTPS Requests</span>
          <b class="num">${reqs}</b>
          <small class="num">${har ? 'Captured in HAR' : 'No HAR recorded'}</small>
        </div>
        <div class="shc-kpi">
          <span>WebSocket Frames</span>
          <b class="num">${ws}</b>
          <small class="num">${detFrames > 0 ? `${detFrames} detect events` : 'General traffic'}</small>
        </div>
        <div class="shc-kpi">
          <span>Session Summary</span>
          <b class="num">${esc(thirdVal)}</b>
          <small class="num">${esc(thirdSub)}</small>
        </div>
      `;
    }

    const cmpRunOpts = isSavedRun && S.runs.length > 1
      ? `<select class="inp sel sel-sm" id="shc_cmp_sel" title="Compare against another saved session" style="max-width:165px">
          <option value="">Compare with...</option>
          ${S.runs.slice().reverse().filter((r) => r.label !== rA.label).map((r) =>
            `<option value="${esc(r.label)}"${S.currentB && S.currentB.label === r.label ? ' selected' : ''}>${esc(r.label)} (${esc(r.verdict)})</option>`
          ).join('')}
        </select>`
      : '';

    card.innerHTML = `
      <div class="shc-top">
        <div>
          <div class="shc-title-row">
            <h2>${esc(rA.label || 'Session')}</h2>
            <span class="badge-st ${verdictBadgeClass(verdict)}">${esc(verdict)}</span>
            ${eligHtml}
          </div>
          <div class="shc-sub num">${esc(subBits.join(' · ') || 'Ad-hoc inspected file')}</div>
        </div>
        <div class="shc-actions">
          ${cmpRunOpts}
          ${(isSavedRun || rA.runDir) ? `<button class="btn btn-compact" id="btn_shc_folder" type="button">Open Folder</button>` : ''}
          ${isSavedRun ? `<button class="btn btn-compact" id="btn_shc_attach" type="button" title="Attach LivenessVideo, Vendor PDF, Portrait, or SelfiePhoto (or drop files onto this card)">Attach Video / PDF</button>` : ''}
          ${isSavedRun ? `<button class="btn btn-compact" id="btn_shc_edit" type="button">Edit / Notes</button>` : ''}
        </div>
      </div>
      <div class="shc-kpis">${kpisHtml}</div>
    `;

    const cmpSel = $('shc_cmp_sel');
    if (cmpSel) {
      cmpSel.onchange = async () => {
        $('sel_runB').value = cmpSel.value;
        await loadSelectedOracle();
        if (cmpSel.value && $('session_details_exp')) $('session_details_exp').open = true;
      };
    }
    const fBtn = $('btn_shc_folder');
    if (fBtn) fBtn.onclick = () => api.openRunFolder(rA.label);
    const aBtn = $('btn_shc_attach');
    if (aBtn) aBtn.onclick = () => attachBundleFlow(rA.label);
    const eBtn = $('btn_shc_edit');
    if (eBtn) eBtn.onclick = () => openDrawer(rA.label);
    if (isSavedRun) {
      card.ondragover = (e) => { e.preventDefault(); card.style.borderColor = 'var(--accent)'; };
      card.ondragleave = () => { card.style.borderColor = ''; };
      card.ondrop = (e) => {
        e.preventDefault();
        card.style.borderColor = '';
        const paths = [...e.dataTransfer.files].map((f) => api.pathForFile(f)).filter(Boolean);
        if (paths.length) attachBundleFlow(rA.label, paths);
      };
    } else {
      card.ondragover = null;
      card.ondragleave = null;
      card.ondrop = null;
    }
  }

  function renderSessionRawManifest(rA) {
    const slot = $('session_raw_manifest');
    if (!slot) return;
    const runRow = rA ? S.runs.find((r) => r.label === rA.label) : null;
    const m = (rA && rA.manifest) || runRow || null;
    if (S.uiMode !== 'modern' || !m) {
      slot.hidden = true;
      slot.innerHTML = '';
      return;
    }
    slot.hidden = false;
    const arts = (runRow && runRow.artifacts) || {};
    const curProf = (rA.bench && rA.bench.vp8_profile) || m.vp8_profile || 'ingest';
    const srcName = m.source_path && m.source_path !== '-' && m.source_path !== 'none'
      ? m.source_path.split('/').pop()
      : (m.clip_name || '—');
    const shaShort = m.source_sha1 && m.source_sha1 !== '-' && m.source_sha1 !== 'none'
      ? m.source_sha1.slice(0, 12)
      : (m.clip_sha8 || '—');

    const hasBuildVer = /^v?\d+\.\d+\.\d+/.test(String(m.build_ver || '').trim());
    const mGrainOrder = hasBuildVer
      ? L.buildGrainOrder(m.build_ver)
      : ((rA && (rA.grain_order === 1 || rA.grain_order === 2)) ? rA.grain_order : L.GRAIN_ORDER_VERSION);
    const physChips = PHYS_META.map((p) => {
      const lv = parseDevicePhysLevel(m[p.key], mGrainOrder);
      return `<span class="flag-chip${lv > 0 ? ' on' : ''}">${p.label}: ${esc(fmtPhysLv(lv))}</span>`;
    }).join('');
    const gNum = parseDeviceGrain(m.grain, mGrainOrder);
    const grainChip = `<span class="flag-chip${gNum > 0 ? ' on' : ''}" title="${esc(L.GRAIN_HELP_TEXT)}">Grain: ${esc(gNum !== null ? fmtGrain(gNum, mGrainOrder) : (m.grain || '—'))}</span>`;

    slot.innerHTML = `
      <div class="panel">
        <div class="panel-head">
          <div>
            <h2>Manifest, Device Flags &amp; Source</h2>
            <p class="panel-sub num">${esc(rA.runFolder ? `runs/${rA.runFolder}/` : (m.label || ''))}</p>
          </div>
          ${runRow && arts.bin ? `
            <div class="seg-group" id="shc_vp8_prof" title="Re-run VP8 roundtrip profile">
              <button class="seg-btn${curProf === 'ingest' ? ' on' : ''}" type="button" data-shc-prof="ingest">Ingest 480×640@30</button>
              <button class="seg-btn${curProf === 'legacy' ? ' on' : ''}" type="button" data-shc-prof="legacy">Legacy 640×480@15</button>
            </div>
          ` : ''}
        </div>
        <div class="kv-grid">
          <div class="kv-box"><span>Build &amp; Engine</span><b class="num">v${esc(m.build_ver || '—')} · ${esc(m.engine_mode || '—')} (${esc(m.engine_text_sha8 || '—')})</b></div>
          <div class="kv-box"><span>Active Source</span><b class="num" title="${esc(m.source_path || '')}">${esc(m.source_mode && m.source_mode !== '-' ? `${m.source_mode} · ` : '')}${esc(srcName)} (${esc(shaShort)})</b></div>
          <div class="kv-box"><span>Study / Arm</span><b class="num">${esc(m.study_id && m.study_id !== '-' ? `${m.study_id} / ${m.study_arm || '—'}` : 'None')}</b></div>
          <div class="kv-box"><span>Notes</span><b>${esc(m.notes || '—')}</b></div>
          <div class="kv-box" style="grid-column:1/-1"><span>Camera Physics &amp; Grain</span><div class="dev-flags" style="margin-top:6px">${physChips}${grainChip}</div></div>
        </div>
      </div>
    `;
    slot.querySelectorAll('[data-shc-prof]').forEach((b) => {
      b.onclick = async () => {
        const prof = b.dataset.shcProf;
        const dismiss = toast(`Re-running VP8 Oracle (${prof === 'ingest' ? '480×640@30' : '640×480@15'})...`, { ms: 15000 });
        const r = await api.reanalyzeProfile(rA.label, prof);
        dismiss();
        if (!r.ok) return toast(r.error || 'Could not re-analyze profile.', { tone: 'bad' });
        await refreshRuns();
        renderOracle(r.analysis, S.currentB);
        toast(`Switched VP8 profile to ${prof}`, { tone: 'ok' });
      };
    });
  }

  function renderSessionsRail() {
    const list = $('sessions_list');
    if (!list) return;
    const q = (S.sessQuery || '').toLowerCase().trim();
    const filtered = S.runs.slice().reverse().filter((r) => {
      const isExcl = Boolean(r.ineligible_reason || r.doc_expired_only === 'yes');
      if (S.sessFilter === 'EXCL') {
        if (!isExcl) return false;
      } else if (S.sessFilter !== 'ALL') {
        if (r.verdict !== S.sessFilter) return false;
      }
      if (q) {
        const hay = `${r.label} ${r.build_ver} ${r.notes} ${r.study_arm || ''} ${r.source_path || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    if (!filtered.length) {
      list.innerHTML = `<div class="field-hint" style="padding:12px;text-align:center">No sessions match.</div>`;
      return;
    }

    const activeLabel = S.currentA ? S.currentA.label : '';
    list.innerHTML = filtered.map((r) => {
      const isExcl = Boolean(r.ineligible_reason || r.doc_expired_only === 'yes');
      const arts = [];
      if (r.artifacts && r.artifacts.har) arts.push('HAR');
      if (r.artifacts && r.artifacts.video) arts.push('VID');
      if (r.artifacts && r.artifacts.pdf) arts.push('PDF');
      if (r.artifacts && r.artifacts.bin) arts.push('BIN');
      const rightMeta = r.vid_luma_std && r.vid_luma_std !== '-'
        ? `std ${r.vid_luma_std}`
        : (arts.join('·') || 'log');
      const badgeHtml = isExcl
        ? '<span class="excluded-pill">Excl</span>'
        : `<span class="badge-st ${verdictBadgeClass(r.verdict)}">${esc(r.verdict)}</span>`;
      return `
        <button class="sess-item${activeLabel === r.label ? ' on' : ''}" type="button" data-sess-label="${esc(r.label)}">
          <div class="sess-item-top">
            <span class="sess-item-name num" title="${esc(r.label)}">${esc(r.label)}</span>
            ${badgeHtml}
          </div>
          <div class="sess-item-sub num">
            <span>${esc((r.timestamp || '').slice(5, 16) || r.build_ver || '')}</span>
            <span>${esc(rightMeta)}</span>
          </div>
        </button>
      `;
    }).join('');

    list.querySelectorAll('[data-sess-label]').forEach((btn) => {
      btn.onclick = () => {
        const lbl = btn.dataset.sessLabel;
        $('sel_runA').value = lbl;
        $('sel_runB').value = '';
        loadSelectedOracle();
      };
    });
  }

  function renderOracle(rA, rB) {
    const prevLabel = S.currentA ? S.currentA.label : null;
    S.currentA = rA || null;
    S.currentB = rB || null;
    const hasBench = !!(rA && rA.bench && rA.oracle);
    const hasHar = !!(rA && rA.har);
    const hasPdf = !!(rA && rA.pdf);
    const hasVideo = !!(rA && rA.delivered_video);
    const hasManifest = !!(rA && (rA.manifest || S.runs.some((r) => r.label === rA.label)));

    renderRunFolderBar(rA);
    renderSessionHeadline(rA);
    renderBackendBundleSection(rA);
    renderVendorPdfSection(rA);
    renderSessionRawManifest(rA);

    $('analyze_empty').hidden = hasBench || hasHar || hasPdf || hasVideo || hasManifest;
    $('oracle_bench_wrap').hidden = !hasBench;
    const harSlot = $('session_details_har_slot');
    if (harSlot) harSlot.hidden = !hasHar;

    const detExp = $('session_details_exp');
    const detMeta = $('session_details_meta');
    if (detExp) {
      const hasAnyDetail = hasBench || hasHar || hasPdf || hasManifest;
      detExp.hidden = S.uiMode === 'modern' && !hasAnyDetail;
      if (S.uiMode === 'modern' && rA && rA.label !== prevLabel) {
        detExp.open = Boolean(hasBench && !hasVideo && !hasHar && !hasPdf);
      }
      if (detMeta) {
        const parts = [];
        if (hasBench) parts.push(`Bench (${rA.oracle.headline})`);
        if (hasHar) parts.push('Detect · Constraints · SDP');
        if (hasPdf) parts.push('11-check PDF');
        if (hasManifest) parts.push('Manifest & Flags');
        detMeta.textContent = parts.join(' · ') || 'No deep artifacts';
      }
    }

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
      if (vp8) {
        const profTag = vp8.profile === 'ingest' ? 'Ingest' : 'Legacy';
        chips.push(`${profTag} VP8 ${vp8.bitrate} @ ${vp8.fps} fps`);
      }
      $('vh_meta').innerHTML = chips.map((c) => `<span class="meta-chip">${esc(c)}</span>`).join('');

      $('metric_cards').innerHTML = o.checks.map((c) => `
        <article class="mcard">
          <div class="mcard-head">
            <span class="mcard-title">${esc(c.title)}</span>
            <span class="badge-st badge-${c.status}">${c.status}</span>
          </div>
          <div class="mcard-val">${esc(c.value)}</div>
          ${c.ratioText ? `<div class="mcard-ratio">${esc(c.ratioText)}</div>` : ''}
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

      const ratiosA = Array.isArray(cA.ratios) && cA.ratios.length ? cA.ratios : (o.ratios || []);
      const ratiosBMap = Object.fromEntries(((cB.ratios || (rB && rB.oracle && rB.oracle.ratios) || [])).map((x) => [x.key, x]));

      const fmtVal = (v, digits, unit) => {
        if (v === null || v === undefined || Number.isNaN(v)) return '—';
        return `${Number(v).toFixed(digits)}${unit ? ' ' + unit : ''}`;
      };

      $('ora_cmp_body').innerHTML = ratiosA.map((row) => {
        const rb = ratiosBMap[row.key];
        const bText = rb ? `${fmtVal(rb.ours, row.digits, row.unit)} (${rb.ratioText})` : '—';
        return `
          <tr>
            <td>${esc(row.label)}</td>
            <td class="r num">${esc(fmtVal(row.sensor, row.digits, row.unit))}</td>
            <td class="r num" style="color:var(--ink);font-weight:500">${esc(fmtVal(row.ours, row.digits, row.unit))}</td>
            <td class="r num ratio-cell">${esc(row.ratioText)}</td>
            ${showB ? `<td class="r num">${esc(bText)}</td>` : ''}
          </tr>
        `;
      }).join('');

      requestAnimationFrame(() => drawComparisonChart(cA, rB && rB.comparison));
    }

    renderHarSection(rA && rA.har);
    renderSessionsRail();
    renderStatusStrip();
  }

  async function loadSelectedOracle() {
    const a = $('sel_runA').value;
    const b = $('sel_runB').value;
    if (!a) return;
    const seq = ++S.oracleLoadSeq;
    const rA = await api.analyzeRun(a);
    const rB = b ? await api.analyzeRun(b) : null;
    if (seq !== S.oracleLoadSeq) return;
    renderOracle(rA, rB);
  }

  async function loadSampleBaseline() {
    const seq = ++S.oracleLoadSeq;
    const res = await api.loadBaseline();
    if (seq !== S.oracleLoadSeq) return;
    if (!res.ok) return toast(res.error || 'Baseline unavailable', { tone: 'bad' });
    renderOracle(res, null);
    toast('Loaded real iPhone 11 sensor baseline', { tone: 'ok' });
  }

  async function quickInspectFile(filePath) {
    const seq = ++S.oracleLoadSeq;
    const dismiss = toast(`Analyzing ${filePath.split(/[/\\]/).pop()}...`, { ms: 10000 });
    const res = await api.importQuickAnalyze(filePath);
    dismiss();
    if (seq !== S.oracleLoadSeq) return;
    if (!res.ok) return toast(res.error || 'Could not inspect file.', { tone: 'bad' });
    renderOracle(res, null);
    toast(`Loaded ${res.label}`, { tone: 'ok' });
  }

  function openRunInAnalyze(label, compareLabel = '') {
    switchView('analyze', { autoLoad: false });
    if ([...$('sel_runA').options].some((o) => o.value === label)) {
      $('sel_runA').value = label;
    }
    $('sel_runB').value = compareLabel && [...$('sel_runB').options].some((o) => o.value === compareLabel) ? compareLabel : '';
    loadSelectedOracle();
  }

  // ==================== PASS VS FAIL DECISION VIEW ====================
  async function loadPassFailView() {
    const data = await api.getPassFailSummary();
    S.passFailData = data;
    renderPassFailView(data);
  }

  function renderPassFailView(data) {
    if (!data) return;
    const st = data.stats || {};
    const agg = data.aggregates || { pass: {}, fail: {} };
    const anc = data.anchors || { definition: {}, accepted: null, flagged: null };
    const runs = Array.isArray(data.runs) ? data.runs : [];
    const attempts = Array.isArray(data.pdf_attempts) ? data.pdf_attempts : [];

    const passRateTxt = isNum(st.pass_rate)
      ? `${Math.round(st.pass_rate * 100)}%`
      : '—';
    const exclTotal = (st.excluded_doc_expired_runs || 0) + (st.excluded_doc_expired_attempts || 0);

    $('pf_kpi_bar').innerHTML = `
      <div class="pf-kpi">
        <span class="pf-kpi-lbl">Capture-Eligible Runs</span>
        <b class="pf-kpi-val num">${st.eligible_runs || 0}</b>
        <span class="pf-kpi-sub">Excluding Ineligible &amp; Control</span>
      </div>
      <div class="pf-kpi tone-pass">
        <span class="pf-kpi-lbl">Liveness PASS</span>
        <b class="pf-kpi-val num">${st.pass_runs || 0}</b>
        <span class="pf-kpi-sub">${agg.pass.count || 0} with stream metrics</span>
      </div>
      <div class="pf-kpi tone-fail">
        <span class="pf-kpi-lbl">Liveness FAIL</span>
        <b class="pf-kpi-val num">${st.fail_runs || 0}</b>
        <span class="pf-kpi-sub">${agg.fail.count || 0} with stream metrics</span>
      </div>
      <div class="pf-kpi tone-warn">
        <span class="pf-kpi-lbl">Capture Pass Rate</span>
        <b class="pf-kpi-val num">${passRateTxt}</b>
        <span class="pf-kpi-sub">${st.pass_runs || 0} / ${st.eligible_runs || 0} eligible</span>
      </div>
      <div class="pf-kpi">
        <span class="pf-kpi-lbl">Excluded (Ineligible)</span>
        <b class="pf-kpi-val num">${exclTotal + (st.excluded_callback_denied_runs || 0)}</b>
        <span class="pf-kpi-sub">${st.excluded_doc_expired_runs || 0} doc exp · ${st.excluded_callback_denied_runs || 0} callback denied · ${st.excluded_doc_expired_attempts || 0} prior PDF</span>
      </div>
    `;

    const acc = anc.accepted || (S.fixtureRefs && S.fixtureRefs.accepted) || null;
    const flg = anc.flagged || (S.fixtureRefs && S.fixtureRefs.flagged) || null;
    const def = anc.definition || { near_dup_thresh: 0.15, luma_plane: 'yuv420p native Y' };
    const accFile = acc ? (acc.fixture_file || acc.file || 'accepted_fixture') : 'none';
    const flgFile = flg ? (flg.fixture_file || flg.file || 'flagged_fixture') : 'none';

    const fixBar = $('pf_fixture_bar');
    if (fixBar) {
      fixBar.innerHTML = `
        <div class="fixture-bar-items">
          <span class="fixture-chip acc num">
            <span style="color:var(--ok)">●</span>
            <span>Accepted Ref</span>
            <b>${esc(accFile)}</b>
            <span>${acc && isNum(acc.luma_std) && isNum(acc.frame_diff_mean) ? `(${esc(acc.codec || 'video')} · ${Number(acc.frame_count) || 0}f): std ${acc.luma_std.toFixed(3)} · diff ${acc.frame_diff_mean.toFixed(3)} · dup ${esc(acc.near_dup_text || '—')}` : 'unavailable'}</span>
          </span>
          <span class="fixture-chip flg num">
            <span style="color:var(--bad)">●</span>
            <span>Flagged Ref</span>
            <b>${esc(flgFile)}</b>
            <span>${flg && isNum(flg.luma_std) && isNum(flg.frame_diff_mean) ? `(${esc(flg.codec || 'video')} · ${Number(flg.frame_count) || 0}f): std ${flg.luma_std.toFixed(3)} · diff ${flg.frame_diff_mean.toFixed(3)} · dup ${esc(flg.near_dup_text || '—')}` : 'unavailable'}</span>
          </span>
        </div>
        <span class="fixture-def num">One definition: ${esc(def.luma_plane)} · near_dup = YDIF &lt; ${def.near_dup_thresh}</span>
      `;
    }

    const eligibleRuns = runs.filter((r) => !r.excluded_from_capture_stats && (r.outcome === 'PASS' || r.outcome === 'FAIL'));
    const buildMetricCard = ({ title, unit, key, digits, accVal, flgVal, passAgg, failAgg, maxScale }) => {
      const vals = [accVal, flgVal, passAgg, failAgg]
        .concat(eligibleRuns.map((r) => r[key]))
        .filter((v) => isNum(v));
      const hi = Math.max(maxScale || 1, ...(vals.length ? vals : [1])) * 1.12;
      const pct = (v) => Math.max(3, Math.min(97, (v / hi) * 100));

      const dotsHtml = eligibleRuns
        .filter((r) => isNum(r[key]))
        .map((r) => `<span class="pf-track-dot ${r.outcome === 'PASS' ? 'pass' : 'fail'}" style="left:${pct(r[key]).toFixed(1)}%" title="${esc(r.label)} (${r.outcome}): ${r[key].toFixed(digits)}${unit}"></span>`)
        .join('');

      const dispPass = isNum(passAgg)
        ? `${passAgg.toFixed(digits)}${unit}`
        : (isNum(accVal) ? `${accVal.toFixed(digits)}${unit}*` : '—');
      const dispFail = isNum(failAgg)
        ? `${failAgg.toFixed(digits)}${unit}`
        : (isNum(flgVal) ? `${flgVal.toFixed(digits)}${unit}*` : '—');
      const dispAcc = isNum(accVal) ? `${accVal.toFixed(digits)}${unit}` : '—';
      const dispFlg = isNum(flgVal) ? `${flgVal.toFixed(digits)}${unit}` : '—';

      return `
        <article class="pf-metric-card">
          <div class="pf-mc-head">
            <h3>${esc(title)}</h3>
            <span class="pf-mc-unit num">${isNum(passAgg) || isNum(failAgg) ? 'Measured runs' : '*From stored fixture'}</span>
          </div>
          <div class="pf-mc-cols">
            <div class="pf-mc-col c-pass"><span>PASS</span><b class="num">${dispPass}</b></div>
            <div class="pf-mc-col c-fail"><span>FAIL</span><b class="num">${dispFail}</b></div>
            <div class="pf-mc-col c-ref"><span>Accepted Ref</span><b class="num">${dispAcc}</b></div>
          </div>
          <div class="pf-track-wrap" title="Gold line = Accepted fixture (${esc(accFile)}) · Hollow red ring = Flagged fixture (${esc(flgFile)}) · Solid dots = Saved runs">
            ${isNum(accVal) ? `<span class="pf-track-line" style="left:${pct(accVal).toFixed(1)}%" title="Accepted [${esc(accFile)}]: ${dispAcc}"></span>` : ''}
            ${isNum(accVal) ? `<span class="pf-track-dot anchor-pass" style="left:${pct(accVal).toFixed(1)}%" title="Accepted [${esc(accFile)}]: ${dispAcc}"></span>` : ''}
            ${isNum(flgVal) ? `<span class="pf-track-dot anchor-fail" style="left:${pct(flgVal).toFixed(1)}%" title="Flagged [${esc(flgFile)}]: ${dispFlg}"></span>` : ''}
            ${dotsHtml}
          </div>
          <div class="pf-mc-foot num">
            <span title="${esc(accFile)}">Acc [${esc(accFile)}]: ${dispAcc}</span>
            <span title="${esc(flgFile)}">Flg [${esc(flgFile)}]: ${dispFlg}</span>
          </div>
        </article>
      `;
    };

    $('pf_three_grid').innerHTML = [
      buildMetricCard({
        title: 'Luma Std (per-frame Y)',
        unit: '',
        key: 'luma_std',
        digits: 3,
        accVal: acc ? acc.luma_std : null,
        flgVal: flg ? flg.luma_std : null,
        passAgg: agg.pass.luma_std,
        failAgg: agg.fail.luma_std,
        maxScale: 2.0,
      }),
      buildMetricCard({
        title: 'Frame-Diff Mean (YDIF)',
        unit: '',
        key: 'frame_diff_mean',
        digits: 3,
        accVal: acc ? acc.frame_diff_mean : null,
        flgVal: flg ? flg.frame_diff_mean : null,
        passAgg: agg.pass.frame_diff_mean,
        failAgg: agg.fail.frame_diff_mean,
        maxScale: 2.5,
      }),
      buildMetricCard({
        title: `Near-Duplicates (YDIF < ${def.near_dup_thresh})`,
        unit: '%',
        key: 'near_dup_pct',
        digits: 2,
        accVal: acc ? acc.near_dup_pct : null,
        flgVal: flg ? flg.near_dup_pct : null,
        passAgg: agg.pass.near_dup_pct,
        failAgg: agg.fail.near_dup_pct,
        maxScale: 12.0,
      }),
    ].join('');

    // Populate Head-to-Head PASS / FAIL run dropdowns
    const passChoices = eligibleRuns.filter((r) => r.outcome === 'PASS').reverse();
    const failChoices = eligibleRuns.filter((r) => r.outcome === 'FAIL').reverse();
    const selPass = $('pf_sel_pass');
    const selFail = $('pf_sel_fail');
    selPass.innerHTML = passChoices.length
      ? passChoices.map((r) => `<option value="${esc(r.label)}">${esc(r.label)} (${esc(r.pdf_checks || 'no PDF')})</option>`).join('')
      : '<option value="">No PASS run yet</option>';
    selFail.innerHTML = failChoices.length
      ? failChoices.map((r) => `<option value="${esc(r.label)}">${esc(r.label)} (${esc(r.pdf_checks || 'no PDF')})</option>`).join('')
      : '<option value="">No FAIL run yet</option>';
    if (S.pfPassLabel && passChoices.some((r) => r.label === S.pfPassLabel)) selPass.value = S.pfPassLabel;
    else S.pfPassLabel = selPass.value;
    if (S.pfFailLabel && failChoices.some((r) => r.label === S.pfFailLabel)) selFail.value = S.pfFailLabel;
    else S.pfFailLabel = selFail.value;

    const passRunObj = passChoices.find((r) => r.label === selPass.value) || null;
    const failRunObj = failChoices.find((r) => r.label === selFail.value) || null;

    const checkCell = (runObj, checkId) => {
      if (!runObj) return '<span style="color:var(--ink-4)">—</span>';
      if (!Array.isArray(runObj.checks)) return '<span style="color:var(--ink-4)">No PDF</span>';
      const hit = runObj.checks.find((c) => c.id === checkId);
      if (!hit || hit.status === 'UNKNOWN') return '<span style="color:var(--ink-4)">—</span>';
      return `<span class="badge-st badge-${pdfStatusTone(hit.status)}">${esc(hit.raw_status && hit.raw_status !== '—' ? hit.raw_status : hit.status)}</span>`;
    };

    $('pf_checks_body').innerHTML = (data.eleven_checks || []).map((c) => {
      const rateTxt = isNum(c.pass_rate) ? `${Math.round(c.pass_rate * 100)}% (${c.pass_count}/${c.known_count})` : '—';
      const rowCls = c.is_primary ? 'primary-row' : '';
      return `
        <tr class="${rowCls}">
          <td class="num">${c.index}</td>
          <td><b>${esc(c.canonical_name)}</b>${c.is_primary ? '<span class="primary-pill">Primary</span>' : ''}</td>
          <td>${checkCell(passRunObj, c.id)}</td>
          <td>${checkCell(failRunObj, c.id)}</td>
          <td class="r num">${esc(rateTxt)}</td>
        </tr>
      `;
    }).join('');

    // Capture Runs Ledger
    const visibleRuns = runs.slice().reverse().filter((r) => {
      if (!S.pfShowExcluded && (r.is_document_expired || r.is_callback_denied)) return false;
      return true;
    });
    const pfRunsBody = $('pf_runs_body');
    if (!visibleRuns.length) {
      pfRunsBody.innerHTML = '<tr><td colspan="8" style="text-align:center;padding:22px;color:var(--ink-3)">No runs recorded yet. Attach a LivenessVideo + Vendor PDF to populate this decision ledger.</td></tr>';
    } else {
      pfRunsBody.innerHTML = visibleRuns.map((r) => {
        const outBadge = r.is_document_expired
          ? '<span class="excluded-pill">Doc Expired (Excluded)</span>'
          : (r.is_callback_denied
            ? '<span class="excluded-pill">Callback Denied (Excluded)</span>'
            : `<span class="badge-st ${verdictBadgeClass(r.outcome === 'CONTROL' ? 'control' : r.outcome)}">${esc(r.outcome)}</span>`);
        const srcBase = r.source_path && r.source_path !== '-' && r.source_path !== 'none'
          ? r.source_path.split('/').pop()
          : '—';
        const shaShort = r.source_sha1 && r.source_sha1 !== '-' && r.source_sha1 !== 'none' && r.source_sha1 !== 'live'
          ? r.source_sha1.slice(0, 8)
          : (r.source_sha1 || '');
        const srcTxt = `${r.source_mode && r.source_mode !== '-' ? r.source_mode + ' · ' : ''}${srcBase}${shaShort ? ' (' + shaShort + ')' : ''}`;
        return `
          <tr>
            <td class="num"><button class="pf-run-link" type="button" data-open-run="${esc(r.label)}">${esc(r.label)}</button><div style="font-size:10.5px;color:var(--ink-3)">v${esc(r.build_ver)} · ${esc(r.timestamp)}</div></td>
            <td>${outBadge}</td>
            <td class="num" title="${esc(r.source_path || '')}">${esc(srcTxt)}</td>
            <td class="num" style="color:var(--ink-2)">${esc(r.physics)}</td>
            <td class="r num">${isNum(r.luma_std) ? r.luma_std.toFixed(3) : '—'}</td>
            <td class="r num">${isNum(r.frame_diff_mean) ? r.frame_diff_mean.toFixed(3) : '—'}</td>
            <td class="r num">${esc(r.near_dup_text && r.near_dup_text !== '-' ? r.near_dup_text : (isNum(r.near_dup_pct) ? r.near_dup_pct.toFixed(1) + '%' : '—'))}</td>
            <td><span class="badge-st badge-${pdfStatusTone(r.liveness_status)}">${esc(r.liveness_status)}</span> <span class="num" style="color:var(--ink-3);font-size:11px">${esc(r.pdf_checks)}</span></td>
          </tr>
        `;
      }).join('');
      pfRunsBody.querySelectorAll('[data-open-run]').forEach((btn) => {
        btn.onclick = () => openRunInAnalyze(btn.dataset.openRun);
      });
    }

    // Multi-attempt PDF history rollup
    const attPanel = $('pf_attempts_panel');
    const visAttempts = attempts.filter((a) => S.pfShowExcluded || !a.excluded_from_capture_stats);
    attPanel.hidden = visAttempts.length === 0;
    if (visAttempts.length > 0) {
      $('pf_attempts_body').innerHTML = visAttempts.map((a) => `
        <tr class="${a.matches_session ? 'primary-row' : ''}">
          <td class="num">${esc(a.run_label)}</td>
          <td class="num">${esc(a.timestamp || '—')}</td>
          <td class="num" style="color:var(--ink-2)">${esc(a.transaction_id || '—')}</td>
          <td>${a.matches_session ? `<span class="session-match-pill">Matched (${esc(a.match_reason)})</span>` : (a.is_current ? '<span class="art-tag">Current</span>' : '<span style="color:var(--ink-4)">Other</span>')}</td>
          <td><span class="badge-st badge-${pdfStatusTone(a.liveness_status)}">${esc(a.liveness_raw && a.liveness_raw !== '—' ? a.liveness_raw : a.liveness_status)}</span></td>
          <td class="num">${esc(a.score_text)}</td>
          <td>${a.excluded_from_capture_stats ? '<span class="excluded-pill">Doc Expired (Excluded)</span>' : '<span class="badge-st badge-pass">Included</span>'}</td>
        </tr>
      `).join('');
    }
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
      tbody.innerHTML = `<tr><td colspan="10" style="text-align:center;padding:28px;color:var(--ink-3)">No runs match your filter.</td></tr>`;
      return;
    }

    tbody.innerHTML = filtered.map((r) => {
      const checked = S.compareSet.has(r.label) ? 'checked' : '';
      const selCls = S.drawerLabel === r.label ? ' selected' : '';
      const arts = [];
      if (r.artifacts && r.artifacts.bin) arts.push('BIN');
      if (r.artifacts && r.artifacts.har) arts.push('HAR');
      if (r.artifacts && r.artifacts.video) arts.push('VID');
      if (r.artifacts && r.artifacts.pdf) arts.push('PDF');
      const artHtml = arts.length ? `<span class="art-dots">${arts.map((a) => `<span class="art-tag">${a}</span>`).join('')}</span>` : '';
      const liv = r.liveness_status && r.liveness_status !== '-' ? r.liveness_status : '';
      const livHtml = liv
        ? `<span class="badge-st badge-${pdfStatusTone(liv)}">${esc(liv)}</span> <span class="num" style="color:var(--ink-3);font-size:11px">${esc(r.pdf_checks || '')}</span>`
        : '<span style="color:var(--ink-4)">—</span>';
      const cadTxt = (r.cadence_6hz_db && r.cadence_6hz_db !== '-') || (r.mod5_ratio && r.mod5_ratio !== '-')
        ? `${r.cadence_6hz_db || '—'} · ${r.mod5_ratio || '—'}`
        : '—';
      return `
        <tr class="${selCls}" data-label="${esc(r.label)}">
          <td class="col-chk"><input class="run-chk" type="checkbox" data-cmp="${esc(r.label)}" ${checked}></td>
          <td class="num" style="color:var(--ink-3)">${esc(r.timestamp)}</td>
          <td class="num"><b style="color:var(--ink)">${esc(r.label)}</b>${artHtml}</td>
          <td class="num">${esc(r.build_ver)} · <span style="color:var(--ink-3)">${esc(r.engine_mode)}</span></td>
          <td><span class="badge-st ${verdictBadgeClass(r.verdict)}">${esc(r.verdict)}</span></td>
          <td>${livHtml}</td>
          <td class="r num">${esc(r.post_b3_int)} <span style="color:var(--ink-3)">${r.post_b3_ratio && r.post_b3_ratio !== '-' ? `(${esc(r.post_b3_ratio)})` : ''}</span></td>
          <td class="r num">${esc(r.post_8x8_db)}</td>
          <td class="r num">${esc(cadTxt)}</td>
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

  function renderDrawerPdfBlock(label, pdf) {
    const slot = $('drawer_pdf_slot');
    if (!slot) return;
    if (!pdf) {
      slot.innerHTML = `
        <div class="drawer-pdf-drop" id="drawer_pdf_drop" tabindex="0" role="button">
          <span data-icon="shield" data-size="16" style="color:var(--accent)"></span>
          <b>Attach Vendor PDF (11 Checks)</b>
          <span>Click or drop <code>vendor_report.pdf</code> to parse Liveness + 11 checks into this run folder.</span>
        </div>
      `;
      window.StudioIcons.hydrateIcons(slot);
      const dz = $('drawer_pdf_drop');
      dz.onclick = () => attachVendorPdfFlow(label);
      dz.ondragover = (e) => { e.preventDefault(); dz.classList.add('drag'); };
      dz.ondragleave = () => dz.classList.remove('drag');
      dz.ondrop = (e) => {
        e.preventDefault();
        dz.classList.remove('drag');
        const file = e.dataTransfer.files[0];
        if (!file) return;
        const fp = api.pathForFile(file);
        if (fp) attachVendorPdfFlow(label, fp);
      };
      return;
    }

    const liv = pdf.liveness || { status: 'UNKNOWN' };
    const sum = pdf.summary || { score_text: '0 / 11' };
    const t = pdfStatusTone(liv.status);
    slot.innerHTML = `
      <div class="drawer-pdf-box" id="drawer_pdf_box">
        <div class="drawer-pdf-head">
          <span class="liveness-badge ${t}" style="padding:5px 10px;font-size:12px">Liveness: ${esc(liv.status)}</span>
          <span class="num" style="font-size:12px;color:var(--ink-2)">${esc(sum.score_text)} Passed</span>
          <button class="link-btn" id="btn_drawer_replace_pdf" type="button">Replace PDF</button>
        </div>
        <div class="drawer-pdf-list">
          ${(pdf.checks || []).map((c) => {
            const ct = pdfStatusTone(c.status);
            return `
              <div class="drawer-pdf-row${c.is_primary ? ' primary' : ''}${ct === 'fail' ? ' fail' : ''}">
                <span>${c.index}. ${esc(c.canonical_name)}${c.is_primary ? ' ★' : ''}</span>
                <span class="badge-st badge-${ct}">${esc(c.status)}</span>
              </div>
            `;
          }).join('')}
        </div>
      </div>
    `;
    const repBtn = $('btn_drawer_replace_pdf');
    if (repBtn) repBtn.onclick = () => attachVendorPdfFlow(label);
    const box = $('drawer_pdf_box');
    box.ondragover = (e) => { e.preventDefault(); box.style.borderColor = 'var(--accent)'; };
    box.ondragleave = () => { box.style.borderColor = ''; };
    box.ondrop = (e) => {
      e.preventDefault();
      box.style.borderColor = '';
      const file = e.dataTransfer.files[0];
      if (!file) return;
      const fp = api.pathForFile(file);
      if (fp) attachVendorPdfFlow(label, fp);
    };
  }

  function openDrawer(label) {
    const row = S.runs.find((r) => r.label === label);
    if (!row) return;
    S.drawerLabel = label;
    $('drawer_label').textContent = row.label;
    $('drawer_meta').textContent = `${row.timestamp} · v${row.build_ver} (${row.engine_mode})${row.run_folder ? ` · ${row.run_folder}` : ''}`;
    $('btn_drawer_delete').disabled = row.label === 'sensor_arm0';

    $('drawer_body').innerHTML = `
      <div id="drawer_pdf_slot"></div>

      <div class="kv-grid">
        <div class="kv-box"><span>Post-VP8 Grain (b3)</span><b>${esc(row.post_b3_int)} (${esc(row.post_b3_ratio)})</b></div>
        <div class="kv-box"><span>Pre-Encode Grain (b3)</span><b>${esc(row.pre_b3_int)}</b></div>
        <div class="kv-box"><span>Post-VP8 8×8 Peak</span><b>${esc(row.post_8x8_db)}</b></div>
        <div class="kv-box"><span>Cadence 6Hz / mod-5</span><b>${esc(row.cadence_6hz_db || '—')} / ${esc(row.mod5_ratio || '—')}</b></div>
        <div class="kv-box"><span>HF Texture (Lap / HP)</span><b>${esc(row.pre_hf_lap)} / ${esc(row.pre_hf_hp)}</b></div>
        <div class="kv-box"><span>Delivered Luma Std</span><b>${esc(row.vid_luma_std || '—')}</b></div>
        <div class="kv-box"><span>Delivered Frame-Diff</span><b>${esc(row.vid_frame_diff || '—')}</b></div>
        <div class="kv-box"><span>Delivered Near-Dup</span><b>${esc(row.vid_near_dup_text || row.vid_near_dup_pct || '—')}</b></div>
        <div class="kv-box"><span>VP8 Profile</span><b>${esc(row.vp8_profile || 'ingest')}</b></div>
        <div class="kv-box" style="grid-column:1/-1"><span>Active Source</span><b>${esc(row.source_mode && row.source_mode !== '-' ? `${row.source_mode} · ` : '')}${esc(row.source_path && row.source_path !== '-' && row.source_path !== 'none' ? row.source_path.split('/').pop() : (row.clip_name || '—'))} (${esc(row.source_sha1 && row.source_sha1 !== '-' && row.source_sha1 !== 'none' ? row.source_sha1.slice(0, 12) : (row.clip_sha8 || '—'))})</b></div>
        <div class="kv-box" style="grid-column:1/-1"><span>Pipeline Flags</span><div class="dev-flags" style="margin-top:6px">${
          [
            ['Leak guard', row.poolguard],
            ['Color sync', row.coltag],
            ['Fast decode', row.lowlat],
            ['Grain', row.grain],
            ['Mirror', row.mirror],
          ].map(([k, v]) => {
            if (k === 'Grain') {
              const rOrder = L.buildGrainOrder(row.build_ver);
              const gn = parseDeviceGrain(v, rOrder);
              return `<span class="flag-chip${gn > 0 ? ' on' : ''}" title="${esc(L.GRAIN_HELP_TEXT)}">Grain: ${esc(gn !== null ? fmtGrain(gn, rOrder) : (v || '—'))}</span>`;
            }
            return `<span class="flag-chip${v === '1' ? ' on' : ''}">${k}: ${v === '1' ? 'On' : (v === '0' ? 'Off' : esc(v || '—'))}</span>`;
          }).join('')
        }</div></div>
        <div class="kv-box" style="grid-column:1/-1"><span>Camera Physics</span><div class="dev-flags" style="margin-top:6px">${
          PHYS_META.map((p) => {
            const lv = parseDevicePhysLevel(row[p.key], L.buildGrainOrder(row.build_ver));
            return `<span class="flag-chip${lv > 0 ? ' on' : ''}">${p.label}: ${esc(fmtPhysLv(lv))}</span>`;
          }).join('')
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
        <label class="field-lbl" for="d_ineligible">Capture Eligibility / Exclusion</label>
        <select class="inp sel" id="d_ineligible">
          <option value=""${!row.ineligible_reason && row.doc_expired_only !== 'yes' ? ' selected' : ''}>Eligible (include in capture &amp; study stats)</option>
          <option value="callback_access_denied"${row.ineligible_reason === 'callback_access_denied' ? ' selected' : ''}>Excluded · Callback / Access Denied</option>
          <option value="document_expired"${row.ineligible_reason === 'document_expired' || (!row.ineligible_reason && row.doc_expired_only === 'yes') ? ' selected' : ''}>Excluded · Document Expired</option>
        </select>
      </div>

      <div class="field">
        <label class="field-lbl" for="d_notes">Notes</label>
        <input class="inp" type="text" id="d_notes" value="${esc(row.notes || '')}" placeholder="Add notes for this run...">
      </div>
    `;
    renderDrawerPdfBlock(label, null);
    $('run_drawer').hidden = false;
    renderRunsTable();

    // Load full run artifacts (including parsed 11-check PDF if attached)
    api.analyzeRun(label).then((full) => {
      if (S.drawerLabel === label && full && full.pdf) {
        renderDrawerPdfBlock(label, full.pdf);
      }
    }).catch(() => {});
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
    const mRunCnt = $('mnav_run_count');
    if (mRunCnt) mRunCnt.textContent = String(S.runs.length);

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
    renderSessionsRail();
  }

  // ==================== STUDY & DELIVERED CALIBRATION VIEW ====================
  const BENCH_PRIOR_AE = [0, 0.615, 1.600, 2.579];
  const BENCH_PRIOR_FL = [0, 1.120, 2.630, 4.050];

  function updateStudyNavBadge() {
    const els = [$('nav_study_prog'), $('mnav_study_prog')].filter(Boolean);
    if (!els.length) return;
    if (!S.studySummary || !S.studySummary.progress) {
      els.forEach((el) => { el.hidden = true; });
      return;
    }
    const p = S.studySummary.progress;
    const txt = `${p.eligible_n}/${p.target_n}`;
    els.forEach((el) => {
      el.hidden = false;
      el.textContent = txt;
    });
  }

  function nextLabelForArm(armId) {
    const existing = new Set(S.runs.map((r) => r.label));
    for (let i = 1; i <= 99; i++) {
      const cand = `${armId}_r${i}`;
      if (!existing.has(cand)) return cand;
    }
    return `${armId}_${Date.now().toString(36)}`;
  }

  function renderActiveStudyBanner() {
    const el = $('study_active_banner');
    if (!el) return;
    if (!S.activeStudyArm) {
      el.hidden = true;
      el.innerHTML = '';
      renderStatusStrip();
      return;
    }
    const a = S.activeStudyArm;
    const sameStudy = Boolean(S.studySummary && S.studySummary.study && S.studySummary.study.id === a.studyId);
    const sumArm = sameStudy && Array.isArray(S.studySummary.arms)
      ? S.studySummary.arms.find((x) => x.id === a.armId)
      : null;
    const elig = sumArm ? sumArm.eligible_n : 0;
    const tgt = sumArm ? sumArm.target_n : a.targetN;
    const wilTxt = sumArm && sumArm.wilson && sumArm.wilson.n > 0 ? ` · Pass ${sumArm.wilson.text}` : '';
    const lv = (sumArm && sumArm.physics_levels) || a.physicsLevels;
    const armOrder = (sumArm && sumArm.grain_order) || a.grainOrder || L.GRAIN_ORDER_VERSION;
    const gr = (sumArm && sumArm.grain !== undefined) ? sumArm.grain : (a.grain !== undefined ? a.grain : L.SENSOR_PARITY_DEFAULTS.grain);
    const clipTxt = (sumArm && sumArm.clip) || a.clip || '';
    const matched = deviceMatchesLevels(lv, gr, armOrder);
    const applyPayload = esc(JSON.stringify(lv));

    el.hidden = false;
    el.innerHTML = `
      <div class="study-active-copy">
        <b>Active Study Arm: ${esc(a.armName)} (${elig}/${tgt} eligible${esc(wilTxt)})</b>
        <span class="num">${clipTxt ? `Clip: ${esc(clipTxt)} · ` : ''}Physics ${esc(L.formatPhysicsWithLabels(lv))} · Grain ${esc(L.formatLevelWithNum(gr, { grain: true, grainOrder: armOrder }))}${matched ? ' (matches iPhone ✓)' : ''}</span>
      </div>
      <div class="study-active-actions">
        <button class="btn btn-compact${matched ? '' : ' btn-primary'}" type="button" data-apply-levels="${applyPayload}" data-apply-grain="${gr}" data-apply-grain-order="${armOrder}" data-apply-label="${esc(a.armName)}">${matched ? 'Vector Applied ✓' : 'Apply Arm Vector'}</button>
        <button class="btn btn-compact" id="btn_study_banner_back" type="button">View Study</button>
        <button class="btn btn-compact btn-ghost" id="btn_study_banner_exit" type="button">Exit Arm</button>
      </div>
    `;
    const backBtn = $('btn_study_banner_back');
    if (backBtn) backBtn.onclick = () => switchView('study');
    const exitBtn = $('btn_study_banner_exit');
    if (exitBtn) exitBtn.onclick = () => {
      S.activeStudyArm = null;
      renderActiveStudyBanner();
    };
    renderStatusStrip();
  }

  function startStudyArmLoop(studyId, armId) {
    const sum = S.studySummary;
    if (!sum || !sum.study) return;
    const arm = (sum.arms || []).find((x) => x.id === armId);
    if (!arm) return;
    S.activeStudyArm = {
      studyId: sum.study.id,
      studyName: sum.study.name,
      armId: arm.id,
      armName: arm.label || arm.name,
      clip: arm.clip || '',
      targetN: arm.target_n,
      physicsLevels: arm.physics_levels,
      grain: arm.grain !== undefined ? arm.grain : L.SENSOR_PARITY_DEFAULTS.grain,
      grainOrder: arm.grain_order || (sum.study && sum.study.grain_order) || L.GRAIN_ORDER_VERSION,
    };
    syncRunLabel(nextLabelForArm(arm.id));
    renderActiveStudyBanner();
    switchView('capture');
    logActivity(`Study arm active: ${arm.name} (${arm.eligible_n}/${arm.target_n}) · target physics ${compactLevels(arm.physics_levels)}`, 'ok');
    toast(`Ready for ${arm.name} · Session ${Math.min(arm.target_n, arm.eligible_n + 1)} of ${arm.target_n}`, { tone: 'ok', ms: 4200 });
  }

  function advanceStudyArmPrompt() {
    if (!S.activeStudyArm || !S.studySummary || !S.studySummary.study) return;
    if (S.studySummary.study.id !== S.activeStudyArm.studyId) return;
    const arm = (S.studySummary.arms || []).find((x) => x.id === S.activeStudyArm.armId);
    if (!arm) return;
    syncRunLabel(nextLabelForArm(arm.id));
    renderActiveStudyBanner();
    if (arm.complete) {
      toast(`Arm "${arm.name}" reached ${arm.eligible_n}/${arm.target_n} eligible sessions (${arm.wilson.text})!`, {
        tone: 'ok',
        action: { label: 'Open Study', onClick: () => switchView('study') },
        ms: 6000,
      });
    }
  }

  async function loadStudyView({ studyId = null, quiet = false } = {}) {
    const targetId = studyId || S.selectedStudyId || undefined;
    const res = await api.getStudySummary({ studyId: targetId });
    if (!res || !res.ok) {
      if (!quiet) toast((res && res.error) || 'Could not load study.', { tone: 'bad' });
      return null;
    }
    S.studyList = res.list;
    S.studySummary = res.summary;
    S.calibration = res.calibration;
    if (res.summary && res.summary.study) {
      S.selectedStudyId = res.summary.study.id;
    }
    updateStudyNavBadge();
    renderActiveStudyBanner();
    renderStudyView();
    return res;
  }

  function renderArmCardHtml(arm, studyId) {
    const w = arm.wilson || { k: 0, n: 0, p: null, low: null, high: null, text: '—' };
    const isActive = Boolean(S.activeStudyArm && S.activeStudyArm.studyId === studyId && S.activeStudyArm.armId === arm.id);
    const armOrder = arm.grain_order || (S.studySummary && S.studySummary.study && S.studySummary.study.grain_order) || L.GRAIN_ORDER_VERSION;
    const armGrain = arm.grain !== undefined ? arm.grain : (armOrder === 1 ? 1 : L.SENSOR_PARITY_DEFAULTS.grain);
    const matched = deviceMatchesLevels(arm.physics_levels, armGrain, armOrder);
    const applyPayload = esc(JSON.stringify(arm.physics_levels));
    const statusCls = arm.complete ? 'badge-pass' : (arm.eligible_n > 0 ? 'badge-warn' : 'badge-dim');
    const statusTxt = arm.complete ? `Complete (${arm.eligible_n}/${arm.target_n})` : `${arm.eligible_n}/${arm.target_n} runs`;
    const rateTxt = w.n > 0 ? `${Math.round(w.p * 100)}% (${w.k}/${w.n})` : '0 runs';
    const ciTxt = w.n > 0 ? `95% Wilson: ${Math.round(w.low * 100)}%–${Math.round(w.high * 100)}%` : '95% Wilson CI: waiting for runs';
    const spanHtml = w.n > 0
      ? `<div class="wilson-span" style="left:${(w.low * 100).toFixed(1)}%;width:${Math.max(2, (w.high - w.low) * 100).toFixed(1)}%"></div><div class="wilson-pt" style="left:${(w.p * 100).toFixed(1)}%"></div>`
      : '';
    const physChips = PHYS_META.map((m) => {
      const v = Number(arm.physics_levels[m.key]) || 0;
      return `<span class="flag-chip${v > 0 ? ' on' : ''}">${m.label}: ${fmtPhysLv(v)}</span>`;
    }).join('') + `<span class="flag-chip${armGrain > 0 ? ' on' : ''}" title="${esc(L.GRAIN_HELP_TEXT)}">Grain: ${esc(fmtGrain(armGrain, armOrder))}</span>`;

    const exclNotes = [];
    if (arm.doc_expired_excluded) exclNotes.push(`${arm.doc_expired_excluded} Doc Expired`);
    if (arm.callback_denied_excluded) exclNotes.push(`${arm.callback_denied_excluded} Callback Denied`);

    const runChips = (arm.runs || []).length
      ? arm.runs.map((r) => {
          const cls = r.outcome === 'PASS' ? ' pass' : (r.outcome === 'FAIL' ? ' fail' : '');
          const tag = r.is_document_expired ? 'Exp' : (r.is_callback_denied ? 'CB Denied' : r.outcome);
          return `<button class="arm-run-chip${cls}" type="button" data-open-run="${esc(r.label)}" title="Inspect ${esc(r.label)} in Oracle Analysis"><span class="num">${esc(r.label)}</span><b>${esc(tag)}</b></button>`;
        }).join('')
      : `<span style="font-size:11px;color:var(--ink-3)">No sessions logged yet.</span>`;

    return `
      <article class="arm-card${arm.complete ? ' complete' : ''}${isActive ? ' active-arm' : ''}">
        <div class="arm-card-head">
          <div>
            <h3>${esc(arm.label || arm.name)}</h3>
            ${arm.clip ? `<div class="arm-clip-tag num">Clip: ${esc(arm.clip)}</div>` : ''}
            <div class="arm-card-sub">${esc(arm.notes || '')}${exclNotes.length ? ` · Excluded: ${esc(exclNotes.join(', '))}` : ''}</div>
          </div>
          <span class="badge-st ${statusCls}">${esc(statusTxt)}</span>
        </div>

        <div class="wilson-box">
          <div class="wilson-top">
            <span class="wilson-rate num">${esc(rateTxt)}</span>
            <span class="wilson-ci num">${esc(ciTxt)}</span>
          </div>
          <div class="wilson-bar">${spanHtml}</div>
        </div>

        <div class="arm-metrics-mini">
          <div class="arm-m"><span>Mean Luma Std</span><b class="num">${isNum(arm.mean_luma_std) ? arm.mean_luma_std.toFixed(3) : '—'}</b></div>
          <div class="arm-m"><span>Mean Frame-Diff</span><b class="num">${isNum(arm.mean_frame_diff) ? arm.mean_frame_diff.toFixed(3) : '—'}</b></div>
          <div class="arm-m"><span>Mean Near-Dup</span><b class="num">${isNum(arm.mean_near_dup_pct) ? arm.mean_near_dup_pct.toFixed(2) + '%' : '—'}</b></div>
        </div>

        <div class="dev-flags">${physChips}</div>
        <div class="arm-runs-list">${runChips}</div>

        <div class="arm-card-actions">
          <button class="btn btn-compact" type="button" data-apply-levels="${applyPayload}" data-apply-grain="${armGrain}" data-apply-grain-order="${armOrder}" data-apply-label="${esc(arm.label || arm.name)}">${matched ? 'On iPhone ✓' : 'Apply Vector'}</button>
          <button class="btn btn-compact btn-primary" type="button" data-run-arm="${esc(arm.id)}">
            ${arm.complete ? 'Run Extra Session' : `Run Session ${arm.eligible_n + 1}/${arm.target_n}`}
          </button>
        </div>
      </article>
    `;
  }

  function renderStudyView() {
    const sum = S.studySummary;
    if (!sum || !sum.study) return;

    // 1. Selector
    const sel = $('study_selector');
    if (sel && S.studyList && Array.isArray(S.studyList.studies)) {
      sel.innerHTML = S.studyList.studies
        .map((st) => `<option value="${esc(st.id)}"${st.id === sum.study.id ? ' selected' : ''}>${esc(st.name)}</option>`)
        .join('');
    }

    // 2. KPI bar
    const p = sum.progress;
    const ow = p.overall_wilson || { n: 0, text: '—' };
    const calEval = sum.calibration || {};
    const calObj = calEval.calibration || S.calibration || {
      source: 'bench_nv12_physics',
      sample_count: 0,
      aeawb_std: BENCH_PRIOR_AE,
      flicker_std: BENCH_PRIOR_FL,
    };
    const calTone = calEval.refit_recommended ? 'tone-warn' : (calObj.source === 'delivered_fit' ? 'tone-pass' : '');
    const calValTxt = calObj.source === 'delivered_fit'
      ? `Delivered Fit (${calObj.sample_count})`
      : 'Bench Prior';
    const hasSmallSample = Boolean(calEval.active_physics_samples > 0 && calEval.small_sample_hint);
    const calSubTxt = isNum(calEval.overall_mae)
      ? `MAE ${calEval.overall_mae.toFixed(3)} (${isNum(calEval.overall_rel_error_pct) ? calEval.overall_rel_error_pct.toFixed(1) + '%' : '—'})${hasSmallSample ? ' · hint only (<6/arm)' : (calEval.refit_recommended ? ' · refit recommended' : '')}`
      : 'Run study cells to measure error';

    $('study_kpi_bar').innerHTML = `
      <div class="pf-kpi ${p.complete ? 'tone-pass' : ''}">
        <span class="pf-kpi-lbl">Study Progress</span>
        <b class="pf-kpi-val num">${p.eligible_n} / ${p.target_n}</b>
        <span class="pf-kpi-sub">${p.complete ? `All ${p.total_arms || sum.arms.length} cells complete` : `${isNum(p.remaining_n) ? p.remaining_n : Math.max(0, p.target_n - p.eligible_n)} remaining (${p.completed_arms || 0}/${p.total_arms || sum.arms.length} cells done)`}</span>
      </div>
      <div class="pf-kpi ${ow.n > 0 && ow.p >= 0.5 ? 'tone-pass' : ''}">
        <span class="pf-kpi-lbl">Overall Pass Rate (95% Wilson)</span>
        <b class="pf-kpi-val num">${ow.n > 0 ? `${Math.round(ow.p * 100)}% (${ow.k}/${ow.n})` : '—'}</b>
        <span class="pf-kpi-sub num">${ow.n > 0 ? `CI [${Math.round(ow.low * 100)}%–${Math.round(ow.high * 100)}%]` : 'No eligible sessions yet'}</span>
      </div>
      <div class="pf-kpi ${(p.excluded_total || p.excluded_doc_expired) > 0 ? 'tone-warn' : ''}">
        <span class="pf-kpi-lbl">Excluded (Ineligible)</span>
        <b class="pf-kpi-val num">${p.excluded_total !== undefined ? p.excluded_total : p.excluded_doc_expired}</b>
        <span class="pf-kpi-sub">${p.excluded_doc_expired || 0} doc exp · ${p.excluded_callback_denied || 0} callback denied</span>
      </div>
      <div class="pf-kpi ${calTone}">
        <span class="pf-kpi-lbl">Physics Table Calibration</span>
        <b class="pf-kpi-val">${esc(calValTxt)}</b>
        <span class="pf-kpi-sub num">${esc(calSubTxt)}</span>
      </div>
    `;

    // 3. Assign-existing-run strip
    const assignWrap = $('study_assign_wrap');
    const unassigned = sum.unassigned_runs || [];
    if (assignWrap) {
      if (unassigned.length > 0) {
        const runOpts = unassigned.map((r) => `<option value="${esc(r.label)}">${esc(r.label)} (${esc(r.outcome)})</option>`).join('');
        const armOpts = sum.arms.map((a) => `<option value="${esc(a.id)}">${esc(a.name)}</option>`).join('');
        assignWrap.innerHTML = `
          <select class="inp sel sel-sm" id="study_assign_run" title="Assign an existing run to an arm">${runOpts}</select>
          <select class="inp sel sel-sm" id="study_assign_arm" title="Target study arm">${armOpts}</select>
          <button class="btn btn-compact" id="btn_study_assign_go" type="button">Assign Run</button>
        `;
        const goBtn = $('btn_study_assign_go');
        if (goBtn) {
          goBtn.onclick = async () => {
            const lbl = $('study_assign_run').value;
            const aid = $('study_assign_arm').value;
            if (!lbl || !aid) return;
            const r = await api.assignRunToArm({ label: lbl, studyId: sum.study.id, armId: aid });
            if (!r || !r.ok) return toast((r && r.error) || 'Could not assign run.', { tone: 'bad' });
            S.studySummary = r.summary;
            await refreshRuns();
            updateStudyNavBadge();
            renderActiveStudyBanner();
            renderStudyView();
            toast(`Assigned "${lbl}" to ${aid}`, { tone: 'ok' });
          };
        }
      } else {
        assignWrap.innerHTML = '';
      }
    }

    // 4. Arms grid (2x2 matrix layout when applicable)
    $('study_arms_title').textContent = sum.study.name;
    $('study_arms_sub').textContent = sum.study.description || 'Each arm reports pass rate with 95% Wilson CI and delivered stream averages.';

    const gridEl = $('study_arms_grid');
    if (sum.study.is_2x2) {
      const findCell = (band, mode) => sum.arms.find((a) => a.clip_band === band && a.physics_mode === mode);
      const bOff = findCell('below', 'off');
      const bOn = findCell('below', 'on');
      const iOff = findCell('inband', 'off');
      const iOn = findCell('inband', 'on');
      gridEl.innerHTML = `
        <div class="study-matrix-wrap">
          <div class="study-matrix-cols">
            <div></div>
            <div class="study-col-hdr">Physics OFF (0/0/0/0/0)</div>
            <div class="study-col-hdr">Physics ON (Recommended)</div>
          </div>
          <div class="study-matrix-row">
            <div class="study-row-hdr">Below-Band Clip<span>luma_std &lt; 1.4 or near_dup &gt; 2%</span></div>
            ${bOff ? renderArmCardHtml(bOff, sum.study.id) : ''}
            ${bOn ? renderArmCardHtml(bOn, sum.study.id) : ''}
          </div>
          <div class="study-matrix-row">
            <div class="study-row-hdr">In-Band Clip<span>luma_std &ge; 1.4, near_dup &le; 2%</span></div>
            ${iOff ? renderArmCardHtml(iOff, sum.study.id) : ''}
            ${iOn ? renderArmCardHtml(iOn, sum.study.id) : ''}
          </div>
        </div>
      `;
    } else {
      gridEl.innerHTML = `<div class="study-cards-grid">${sum.arms.map((a) => renderArmCardHtml(a, sum.study.id)).join('')}</div>`;
    }

    gridEl.querySelectorAll('[data-run-arm]').forEach((btn) => {
      btn.onclick = () => startStudyArmLoop(sum.study.id, btn.dataset.runArm);
    });
    gridEl.querySelectorAll('[data-open-run]').forEach((btn) => {
      btn.onclick = () => openRunInAnalyze(btn.dataset.openRun);
    });

    // 5. 11-check breakdown per arm
    const headEl = $('study_eleven_head');
    const bodyEl = $('study_eleven_body');
    headEl.innerHTML = `<tr><th style="width:34px">#</th><th>Verification Check</th>${sum.arms.map((a) => `<th class="r">${esc(a.name)}</th>`).join('')}</tr>`;
    bodyEl.innerHTML = (sum.eleven_matrix || []).map((row) => {
      const cells = row.per_arm.map((c) => {
        if (!c || !c.known_count) return `<td class="r num" style="color:var(--ink-3)">—</td>`;
        const pct = Math.round(c.rate * 100);
        const cls = pct === 100 ? 'badge-pass' : (pct === 0 ? 'badge-fail' : 'badge-warn');
        return `<td class="r"><span class="badge-st ${cls}">${c.pass_count}/${c.known_count} (${pct}%)</span></td>`;
      }).join('');
      return `
        <tr${row.is_primary ? ' class="row-primary"' : ''}>
          <td class="num">${row.index}</td>
          <td><b>${esc(row.canonical_name)}</b>${row.is_primary ? ' <span class="badge-st badge-ctrl" style="margin-left:6px">PRIMARY</span>' : ''}</td>
          ${cells}
        </tr>
      `;
    }).join('');

    // 6. Calibration Projected vs Delivered Panel
    const refitBtn = $('btn_cal_refit');
    const resetBtn = $('btn_cal_reset');
    if (refitBtn) {
      refitBtn.disabled = !(calEval.active_physics_samples >= 1);
      refitBtn.title = calEval.active_physics_samples >= 1
        ? `Refit AE/AWB and Flicker curves on ${calEval.active_physics_samples} delivered physics-ON run(s)`
        : 'Log at least 1 delivered run with AE/AWB or Flicker enabled to refit';
    }
    if (resetBtn) {
      resetBtn.disabled = calObj.source !== 'delivered_fit';
    }

    const calRowsHtml = (calEval.per_arm && calEval.per_arm.length)
      ? calEval.per_arm.map((a) => {
          const errSign = isNum(a.mean_signed_error) ? `${a.mean_signed_error >= 0 ? '+' : ''}${a.mean_signed_error.toFixed(3)}` : '—';
          const statusHtml = a.large_error
            ? `<span class="badge-st badge-fail">Large Error</span>`
            : `<span class="badge-st badge-pass">In Tolerance</span>`;
          return `
            <tr>
              <td><b>${esc(a.arm_name)}</b></td>
              <td class="r num">${a.n}</td>
              <td class="r num">${isNum(a.mean_at_rest) ? a.mean_at_rest.toFixed(3) : '—'}</td>
              <td class="r num">${isNum(a.mean_projected) ? a.mean_projected.toFixed(3) : '—'}</td>
              <td class="r num">${isNum(a.mean_delivered) ? a.mean_delivered.toFixed(3) : '—'}</td>
              <td class="r num">${errSign}</td>
              <td class="r num">${isNum(a.mae) ? a.mae.toFixed(3) : '—'}</td>
              <td class="r num">${isNum(a.rel_error_pct) ? a.rel_error_pct.toFixed(1) + '%' : '—'}</td>
              <td>${statusHtml}</td>
            </tr>
          `;
        }).join('')
      : `<tr><td colspan="9" style="color:var(--ink-3);text-align:center;padding:14px">No delivered + at-rest calibration pairs yet. Score a clip before capture (or log a Physics OFF cell) and run Physics ON sessions to compare projected vs delivered luma_std.</td></tr>`;

    const showSmallSampleHint = Boolean(calEval.active_physics_samples > 0 && calEval.small_sample_hint);
    const calBannerCls = (calEval.refit_recommended || showSmallSampleHint) ? ' warn' : '';
    const sampleCaveat = showSmallSampleHint
      ? ` Small-sample hint only (min active arm n=${calEval.min_active_arm_n || 0} < ${calEval.min_samples_per_arm_required || 6}; keep fixed bench table as primary reference).`
      : '';
    const calBannerText = calEval.refit_recommended
      ? `Large projected-vs-delivered error detected (MAE ${calEval.overall_mae.toFixed(3)}, ${isNum(calEval.overall_rel_error_pct) ? calEval.overall_rel_error_pct.toFixed(1) + '%' : '—'} across ${calEval.active_physics_samples} active-physics runs).${sampleCaveat}`
      : (calObj.source === 'delivered_fit'
        ? `Active table calibrated on ${calObj.sample_count} delivered runs (scale ${calObj.scale_factor}×${isNum(calObj.before_mae) && isNum(calObj.after_mae) ? `, MAE ${calObj.before_mae.toFixed(3)} → ${calObj.after_mae.toFixed(3)}` : ''}).${sampleCaveat}`
        : `Using fixed bench prior (nv12_physics.h pre-VP8 Y-std).${isNum(calEval.overall_mae) ? ` Active-physics MAE: ${calEval.overall_mae.toFixed(3)}.` : ''}${sampleCaveat}`);

    const curveRow = (label, lv, benchVal, activeVal) => {
      const delta = activeVal - benchVal;
      const dStr = Math.abs(delta) < 0.005 ? '0.000' : `${delta >= 0 ? '+' : ''}${delta.toFixed(3)}`;
      return `<tr><td>${label} ${esc(fmtPhysLv(lv))} (${lv})</td><td class="r num">${benchVal.toFixed(3)}</td><td class="r num"><b>${activeVal.toFixed(3)}</b></td><td class="r num">${dStr}</td></tr>`;
    };

    $('study_cal_body').innerHTML = `
      <div class="cal-summary-strip${calBannerCls}">
        <span>${esc(calBannerText)}</span>
        <div style="display:flex;gap:6px;align-items:center">
          ${showSmallSampleHint ? '<span class="cal-hint-pill">Hint Only (&lt;6/arm)</span>' : ''}
          <span class="badge-st ${calObj.source === 'delivered_fit' ? 'badge-pass' : 'badge-dim'}">${calObj.source === 'delivered_fit' ? 'Delivered Fit Active' : 'Bench Prior Active'}</span>
        </div>
      </div>
      <div class="table-wrap">
        <table class="data-table compact">
          <thead>
            <tr>
              <th>Study Arm</th>
              <th class="r">N</th>
              <th class="r">At-Rest Std</th>
              <th class="r">Projected Std</th>
              <th class="r">Delivered Std</th>
              <th class="r">Signed Error</th>
              <th class="r">MAE</th>
              <th class="r">Rel Error</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>${calRowsHtml}</tbody>
        </table>
      </div>
      <div class="cal-curves-grid">
        <div class="cal-curve-card">
          <h4>AE/AWB Y-Std Lookup (Bench vs Active)</h4>
          <table class="data-table compact">
            <thead><tr><th>Level</th><th class="r">Bench Prior</th><th class="r">Active Table</th><th class="r">Delta</th></tr></thead>
            <tbody>
              ${[1, 2, 3].map((lv) => curveRow('AE/AWB', lv, BENCH_PRIOR_AE[lv], calObj.aeawb_std[lv])).join('')}
            </tbody>
          </table>
        </div>
        <div class="cal-curve-card">
          <h4>Flicker Y-Std Lookup (Bench vs Active)</h4>
          <table class="data-table compact">
            <thead><tr><th>Level</th><th class="r">Bench Prior</th><th class="r">Active Table</th><th class="r">Delta</th></tr></thead>
            <tbody>
              ${[1, 2, 3].map((lv) => curveRow('Flicker', lv, BENCH_PRIOR_FL[lv], calObj.flicker_std[lv])).join('')}
            </tbody>
          </table>
        </div>
      </div>
    `;
  }

  // ==================== SETTINGS MODAL ====================
  function openSettings() {
    if ($('profile_menu')) $('profile_menu').hidden = true;
    $('s_ip').value = S.settings.ip || '';
    $('s_key').value = S.settings.sshKey || '';
    $('s_port').value = String(S.settings.proxyPort || 8888);
    $('s_profile').value = S.settings.vp8Profile || 'ingest';
    $('s_bitrate').value = S.settings.vp8Bitrate || '936k';
    $('s_size').value = S.settings.size || '480x640';
    $('s_export_dir').value = S.settings.exportDir || '';
    if ($('s_fix_accepted')) $('s_fix_accepted').value = S.settings.acceptedFixturePath || '';
    if ($('s_fix_flagged')) $('s_fix_flagged').value = S.settings.flaggedFixturePath || '';
    if ($('s_ui_mode')) $('s_ui_mode').value = S.uiMode || 'modern';
    if ($('s_profile_override')) $('s_profile_override').value = S.profileOverride || 'auto';
    const fixSum = $('modal_fixture_summary');
    if (fixSum && S.fixtureRefs) {
      const a = S.fixtureRefs.accepted;
      const f = S.fixtureRefs.flagged;
      fixSum.textContent = [
        a && isNum(a.luma_std) && isNum(a.frame_diff_mean) ? `Accepted [${a.fixture_file}]: ${a.luma_std.toFixed(3)} / ${a.frame_diff_mean.toFixed(3)} / ${a.near_dup_text || '—'}` : 'Accepted: missing',
        f && isNum(f.luma_std) && isNum(f.frame_diff_mean) ? `Flagged [${f.fixture_file}]: ${f.luma_std.toFixed(3)} / ${f.frame_diff_mean.toFixed(3)} / ${f.near_dup_text || '—'}` : 'Flagged: missing',
      ].join('  |  ');
    }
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
    const prof = $('s_profile').value || 'ingest';
    const next = {
      ip: $('s_ip').value.trim(),
      sshKey: $('s_key').value.trim(),
      proxyPort: portVal,
      vp8Profile: prof,
      vp8Bitrate: prof === 'legacy' ? '1000k' : '936k',
      size: $('s_size').value,
      exportDir: $('s_export_dir').value.trim(),
      acceptedFixturePath: $('s_fix_accepted') ? $('s_fix_accepted').value.trim() : '',
      flaggedFixturePath: $('s_fix_flagged') ? $('s_fix_flagged').value.trim() : '',
      uiMode: $('s_ui_mode') ? $('s_ui_mode').value : S.uiMode,
      profileOverride: $('s_profile_override') ? $('s_profile_override').value : S.profileOverride,
    };
    S.settings = await api.saveSettings(next);
    S.fixtureRefs = await api.getFixtureRefs().catch(() => S.fixtureRefs);
    setVp8Profile(S.settings.vp8Profile === 'legacy' ? 'legacy' : 'ingest');
    if (next.profileOverride !== S.profileOverride) {
      await setProfileOverride(next.profileOverride, { persist: false });
    }
    if (next.uiMode !== S.uiMode) {
      await applyUiMode(next.uiMode, { persist: false });
    }
    closeSettings();
    const st = await api.proxyStatus();
    renderProxyUI(st);
    if (S.clipGateScore) renderClipGate(S.clipGateScore);
    if (S.view === 'passfail') loadPassFailView();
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
    document.querySelectorAll('#nav_classic .nav-item').forEach((btn) => {
      btn.onclick = () => switchView(btn.dataset.view);
    });
    document.querySelectorAll('#nav_modern .nav-item').forEach((btn) => {
      btn.onclick = () => switchModernView(btn.dataset.mview);
    });
    document.querySelectorAll('#lab_subtab_bar .lab-tab').forEach((btn) => {
      btn.onclick = () => switchLabTab(btn.dataset.labTab);
    });
    if ($('btn_toggle_ui_mode')) {
      $('btn_toggle_ui_mode').onclick = () => applyUiMode(S.uiMode === 'modern' ? 'classic' : 'modern', { persist: true });
    }

    // Modern top-bar popovers (Phone Setup QR & Camera Tester)
    if ($('btn_pop_qr')) $('btn_pop_qr').onclick = openPopQr;
    if ($('btn_close_pop_qr')) $('btn_close_pop_qr').onclick = closePopQr;
    if ($('pop_qr_scrim')) $('pop_qr_scrim').onclick = (e) => { if (e.target === $('pop_qr_scrim')) closePopQr(); };
    if ($('btn_pop_tester')) $('btn_pop_tester').onclick = openPopTester;
    if ($('btn_close_pop_tester')) $('btn_close_pop_tester').onclick = closePopTester;
    if ($('pop_tester_scrim')) $('pop_tester_scrim').onclick = (e) => { if (e.target === $('pop_tester_scrim')) closePopTester(); };

    // Persistent Status Strip interactive controls
    if ($('ss_device')) {
      $('ss_device').onclick = () => {
        if (S.settings.ip) probePhone({ quiet: false });
        else openSettings();
      };
    }
    if ($('ss_physics')) {
      $('ss_physics').onclick = () => {
        if (S.uiMode === 'modern') {
          switchModernView('capture');
          const d = $('drawer_device_log');
          if (d) d.open = true;
        }
      };
    }
    if ($('ss_arm')) $('ss_arm').onclick = () => switchModernView('lab', 'study');
    if ($('ss_capture')) $('ss_capture').onclick = () => switchModernView('capture');
    if ($('ss_profile')) {
      $('ss_profile').onclick = (e) => {
        e.stopPropagation();
        const m = $('profile_menu');
        if (m) m.hidden = !m.hidden;
      };
    }
    document.querySelectorAll('#profile_menu .pm-opt').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        setProfileOverride(btn.dataset.profOpt, { persist: true });
      };
    });
    document.addEventListener('click', (e) => {
      const m = $('profile_menu');
      if (m && !m.hidden && !e.target.closest('.ss-profile-wrap')) {
        m.hidden = true;
      }
    });

    // Bidirectional session name sync (Modern hero <-> drawer input)
    if ($('f_label_quick')) $('f_label_quick').oninput = (e) => syncRunLabel(e.target.value);
    if ($('f_label')) $('f_label').oninput = (e) => syncRunLabel(e.target.value);
    if ($('f_ineligible_reason')) $('f_ineligible_reason').onchange = () => updateCaptureDrawerSummaries();

    // Modern Sessions rail controls
    if ($('sess_search')) {
      $('sess_search').oninput = (e) => {
        S.sessQuery = e.target.value;
        renderSessionsRail();
      };
    }
    document.querySelectorAll('#sess_filter_pills .fpill').forEach((b) => {
      b.onclick = () => {
        document.querySelectorAll('#sess_filter_pills .fpill').forEach((x) => x.classList.remove('on'));
        b.classList.add('on');
        S.sessFilter = b.dataset.sf;
        renderSessionsRail();
      };
    });
    if ($('btn_sess_export')) {
      $('btn_sess_export').onclick = async () => {
        const r = await api.exportFile('csv');
        if (r.ok) toast('Exported CSV manifest', { tone: 'ok' });
        else if (!r.canceled) toast(r.error || 'Export failed', { tone: 'bad' });
      };
    }
    if ($('session_details_exp')) {
      $('session_details_exp').addEventListener('toggle', () => {
        if ($('session_details_exp').open && S.currentA && S.currentA.comparison) {
          requestAnimationFrame(() => drawComparisonChart(S.currentA.comparison, S.currentB && S.currentB.comparison));
        }
      });
    }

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
    $('btn_browse_export_dir').onclick = async () => {
      const r = await api.pickDirectory({ title: 'Select Workspace / Export Runs Directory' });
      if (r && r.path) $('s_export_dir').value = r.path;
    };
    $('s_profile').onchange = () => {
      const p = $('s_profile').value;
      if (p === 'ingest') $('s_size').value = '480x640';
      else if (p === 'legacy') $('s_size').value = '640x480';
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
        syncRunLabel(b.dataset.preset);
        setVerdict(b.dataset.verdict);
      };
    });

    document.querySelectorAll('#pick_verdict .vpill').forEach((b) => {
      b.onclick = () => setVerdict(b.dataset.v);
    });
    document.querySelectorAll('#pick_mask .seg-btn').forEach((b) => {
      b.onclick = () => setMask(b.dataset.v);
    });
    document.querySelectorAll('#pick_vp8_profile [data-vp8]').forEach((b) => {
      b.onclick = () => setVp8Profile(b.dataset.vp8);
    });

    wireMiniDrop('drop_bin', 'bin', [{ name: 'NV12 Frame Dump', extensions: ['bin'] }]);
    wireMiniDrop('drop_har', 'har', [{ name: 'HAR Archive', extensions: ['har', 'json'] }]);
    wireMiniDrop('drop_pdf', 'pdf', [{ name: 'Vendor PDF Report', extensions: ['pdf'] }]);
    $('clear_bin').onclick = (e) => { e.stopPropagation(); setAttachment('bin', null); };
    $('clear_har').onclick = (e) => { e.stopPropagation(); setAttachment('har', null); };
    $('clear_pdf').onclick = (e) => { e.stopPropagation(); setAttachment('pdf', null); };
    $('btn_save_run').onclick = saveOfflineRun;
    $('btn_clear_log').onclick = () => { $('activity_log').innerHTML = ''; };

    // Analyze view
    const dz = $('oracle_dropzone');
    const browseAnalyze = async () => {
      const f = await api.pickFile({
        title: 'Open NV12 Dump (.bin), LivenessVideo (.webm/.mp4), HAR (.har), or Vendor PDF (.pdf)',
        filters: [{ name: 'Capture & Report Artifacts', extensions: ['bin', 'webm', 'mp4', 'mov', 'mkv', 'har', 'pdf', 'json'] }],
      });
      if (f) await quickInspectFile(f.path);
    };
    dz.onclick = browseAnalyze;
    $('btn_browse_analyze').onclick = browseAnalyze;
    $('btn_empty_browse').onclick = browseAnalyze;
    if ($('btn_sess_import')) $('btn_sess_import').onclick = browseAnalyze;
    dz.ondragover = (e) => { e.preventDefault(); dz.classList.add('drag'); };
    dz.ondragleave = () => dz.classList.remove('drag');
    dz.ondrop = async (e) => {
      e.preventDefault();
      dz.classList.remove('drag');
      const paths = [...e.dataTransfer.files].map((f) => api.pathForFile(f)).filter(Boolean);
      if (!paths.length) return;
      if (paths.length > 1 && S.currentA && S.currentA.label && S.runs.some((r) => r.label === S.currentA.label)) {
        await attachBundleFlow(S.currentA.label, paths);
      } else {
        await quickInspectFile(paths[0]);
      }
    };

    $('btn_open_run_folder').onclick = () => {
      api.openRunFolder(S.currentA && S.currentA.label);
    };
    $('btn_attach_bundle').onclick = () => {
      attachBundleFlow(S.currentA && S.currentA.label);
    };
    $('btn_attach_pdf').onclick = () => {
      attachVendorPdfFlow(S.currentA && S.currentA.label);
    };

    // Pre-Run Clip Gate & Auto-dump switch
    if ($('btn_gate_pick_clip')) $('btn_gate_pick_clip').onclick = () => scoreLocalClipFlow();
    if ($('btn_gate_score_device')) $('btn_gate_score_device').onclick = () => scoreDeviceClipFlow();
    if ($('f_arm_dump')) {
      $('f_arm_dump').onchange = (e) => {
        S.armDumpUserChoice = !!e.target.checked;
        updateCaptureDrawerSummaries();
      };
    }
    bindClipGateDrop();

    // Fixture path pickers in Settings modal
    if ($('btn_browse_fix_accepted')) {
      $('btn_browse_fix_accepted').onclick = async () => {
        const picked = await api.pickFile({
          title: 'Select Accepted VP8 Fixture Video',
          filters: [{ name: 'Video Files', extensions: ['webm', 'mp4', 'mov', 'mkv'] }, { name: 'All Files', extensions: ['*'] }],
        });
        if (picked && picked.path) $('s_fix_accepted').value = picked.path;
      };
    }
    if ($('btn_browse_fix_flagged')) {
      $('btn_browse_fix_flagged').onclick = async () => {
        const picked = await api.pickFile({
          title: 'Select Flagged H.264 Fixture Video',
          filters: [{ name: 'Video Files', extensions: ['mp4', 'webm', 'mov', 'mkv'] }, { name: 'All Files', extensions: ['*'] }],
        });
        if (picked && picked.path) $('s_fix_flagged').value = picked.path;
      };
    }

    // Delegated click handler for all "Apply Levels / Vector to iPhone" buttons
    document.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-apply-levels]');
      if (!btn || btn.disabled) return;
      try {
        const levels = JSON.parse(btn.dataset.applyLevels);
        const grain = btn.dataset.applyGrain !== undefined && btn.dataset.applyGrain !== '' ? Number(btn.dataset.applyGrain) : null;
        const grainOrder = btn.dataset.applyGrainOrder !== undefined && btn.dataset.applyGrainOrder !== '' ? Number(btn.dataset.applyGrainOrder) : L.GRAIN_ORDER_VERSION;
        const flags = btn.dataset.applyFlags ? JSON.parse(btn.dataset.applyFlags) : undefined;
        applyPhysicsLevelsFlow(levels, btn.dataset.applyLabel || 'recommended', grain, { grainOrder, flags });
      } catch (_) {}
    });

    // Named-Arm Study Builder helpers
    function gradedSelectHtml(attr, val, isGrain = false) {
      const cur = Math.max(0, Math.min(3, Math.round(Number(val) || 0)));
      const opts = L.GRADED_LABELS.map((lbl, i) => {
        const suffix = isGrain && i === 2 ? ' (Calibrated)' : '';
        return `<option value="${i}"${cur === i ? ' selected' : ''}>${i} · ${lbl}${suffix}</option>`;
      }).join('');
      return `<select class="inp sel sel-sm" data-b="${attr}"${isGrain ? ` title="${esc(L.GRAIN_HELP_TEXT)}"` : ''}>${opts}</select>`;
    }

    function addBuilderArmRow(arm = {}) {
      const tb = $('study_builder_rows');
      if (!tb) return;
      const pv = L.levelsToArray(arm.physics_levels);
      const gr = (arm.grain != null && arm.grain !== '' && Number.isFinite(Number(arm.grain))) ? Number(arm.grain) : L.SENSOR_PARITY_DEFAULTS.grain;
      const tr = document.createElement('tr');
      tr.innerHTML = `
        <td><input class="inp" data-b="label" value="${esc(arm.label || '')}" placeholder="e.g. Flicker Medium Only"></td>
        <td><input class="inp" data-b="clip" value="${esc(arm.clip || '')}" placeholder="e.g. baseline_clip.mp4 or Below-band"></td>
        <td><input class="inp num inp-lv" data-b="target_n" type="number" min="1" max="50" value="${Number(arm.target_n) || 3}"></td>
        <td>${gradedSelectHtml('fl', pv[0])}</td>
        <td>${gradedSelectHtml('ae', pv[1])}</td>
        <td>${gradedSelectHtml('vi', pv[2])}</td>
        <td>${gradedSelectHtml('fo', pv[3])}</td>
        <td>${gradedSelectHtml('sh', pv[4])}</td>
        <td>${gradedSelectHtml('grain', gr, true)}</td>
        <td><button class="btn btn-ghost btn-icon btn-xs" data-b="del" type="button" title="Remove arm">×</button></td>
      `;
      tr.querySelector('[data-b="del"]').onclick = () => {
        if (tb.children.length > 1) tr.remove();
      };
      tb.appendChild(tr);
    }

    function loadBuilderTemplate(kind) {
      const tb = $('study_builder_rows');
      if (!tb) return;
      tb.innerHTML = '';
      const defG = L.SENSOR_PARITY_DEFAULTS.grain;
      const med = L.levelLabel(2);
      if (kind === 'ablation') {
        $('study_new_name').value = `5-Arm Physics Ablation (${med})`;
        $('study_new_desc').value = `Five arms with one physics toggle at ${med} and the rest Off, same clip and grain (${L.GRAIN_HELP_TEXT}).`;
        [
          { label: `Flicker ${med} Only`, clip: 'Baseline clip', target_n: 3, physics_levels: [2, 0, 0, 0, 0], grain: defG },
          { label: `AE/AWB ${med} Only`, clip: 'Baseline clip', target_n: 3, physics_levels: [0, 2, 0, 0, 0], grain: defG },
          { label: `Vignette ${med} Only`, clip: 'Baseline clip', target_n: 3, physics_levels: [0, 0, 2, 0, 0], grain: defG },
          { label: `Focus ${med} Only`, clip: 'Baseline clip', target_n: 3, physics_levels: [0, 0, 0, 2, 0], grain: defG },
          { label: `Shutter ${med} Only`, clip: 'Baseline clip', target_n: 3, physics_levels: [0, 0, 0, 0, 2], grain: defG },
        ].forEach(addBuilderArmRow);
      } else if (kind === 'custom') {
        $('study_new_name').value = 'Content Comparison (Fixed Physics)';
        $('study_new_desc').value = 'Compare clips under the sensor-parity defaults (all Low, grain Medium).';
        [
          { label: 'Clip A', clip: 'clip_a.mp4', target_n: 3, physics_levels: [1, 1, 1, 1, 1], grain: defG },
          { label: 'Clip B', clip: 'clip_b.mp4', target_n: 3, physics_levels: [1, 1, 1, 1, 1], grain: defG },
        ].forEach(addBuilderArmRow);
      } else {
        $('study_new_name').value = '2×2 Study: Clip Band × Physics';
        $('study_new_desc').value = 'Clip band (below / in-band) × camera physics (Off / On), 3 eligible runs per cell.';
        [
          { label: 'Below-Band × Physics Off', clip: 'Below-band clip', target_n: 3, physics_levels: [0, 0, 0, 0, 0], grain: defG },
          { label: 'Below-Band × Physics On', clip: 'Below-band clip', target_n: 3, physics_levels: [1, 3, 1, 2, 1], grain: defG },
          { label: 'In-Band × Physics Off', clip: 'In-band clip', target_n: 3, physics_levels: [0, 0, 0, 0, 0], grain: defG },
          { label: 'In-Band × Physics On', clip: 'In-band clip', target_n: 3, physics_levels: [1, 1, 1, 1, 1], grain: defG },
        ].forEach(addBuilderArmRow);
      }
    }

    // Study & Calibration controls
    if ($('study_selector')) {
      $('study_selector').onchange = async (e) => {
        const id = e.target.value;
        if (!id) return;
        const r = await api.setActiveStudy(id);
        if (r && r.ok) {
          S.studyList = r.list;
          S.studySummary = r.summary;
          S.calibration = r.calibration;
          S.selectedStudyId = id;
          updateStudyNavBadge();
          renderActiveStudyBanner();
          renderStudyView();
        }
      };
    }
    if ($('btn_study_refresh')) $('btn_study_refresh').onclick = () => loadStudyView();
    if ($('btn_study_export')) {
      $('btn_study_export').onclick = async () => {
        const r = await api.exportStudy({ studyId: S.selectedStudyId || undefined });
        if (!r || !r.ok) return toast((r && r.error) || 'Could not export study summary.', { tone: 'bad' });
        logActivity(`Exported study summary: ${r.mdName} + ${r.jsonName}`, 'ok');
        toast(`Exported ${r.mdName} + ${r.jsonName}`, {
          tone: 'ok',
          action: { label: 'Open Folder', onClick: () => api.openStudyExports() },
          ms: 5500,
        });
      };
    }
    if ($('btn_tpl_2x2')) $('btn_tpl_2x2').onclick = () => loadBuilderTemplate('2x2');
    if ($('btn_tpl_ablation')) $('btn_tpl_ablation').onclick = () => loadBuilderTemplate('ablation');
    if ($('btn_tpl_custom')) $('btn_tpl_custom').onclick = () => loadBuilderTemplate('custom');
    if ($('btn_builder_add_row')) $('btn_builder_add_row').onclick = () => addBuilderArmRow({ label: '', clip: '', target_n: 3, physics_levels: [1, 1, 1, 1, 1], grain: L.SENSOR_PARITY_DEFAULTS.grain });
    if ($('btn_study_new_toggle')) {
      $('btn_study_new_toggle').onclick = () => {
        const p = $('study_new_panel');
        p.hidden = !p.hidden;
        if (!p.hidden) {
          if (!$('study_builder_rows').children.length) loadBuilderTemplate('ablation');
          $('study_new_name').focus();
        }
      };
    }
    if ($('btn_study_create_cancel')) {
      $('btn_study_create_cancel').onclick = () => { $('study_new_panel').hidden = true; };
    }
    if ($('btn_study_create_confirm')) {
      $('btn_study_create_confirm').onclick = async () => {
        const name = $('study_new_name').value.trim() || 'Named-Arm Study';
        const description = $('study_new_desc') ? $('study_new_desc').value.trim() : '';
        const rows = [...document.querySelectorAll('#study_builder_rows tr')];
        const arms = rows.map((tr, idx) => {
          const val = (k) => { const el = tr.querySelector(`[data-b="${k}"]`); return el ? el.value : ''; };
          const lbl = val('label').trim() || `Arm ${idx + 1}`;
          const clip = val('clip').trim();
          const lowLbl = lbl.toLowerCase();
          const clipBand = lowLbl.includes('below') ? 'below' : (lowLbl.includes('in-band') || lowLbl.includes('inband') ? 'inband' : 'custom');
          return {
            label: lbl,
            clip,
            clip_band: clipBand,
            target_n: Math.max(1, Math.min(50, Math.round(Number(val('target_n')) || 3))),
            physics_levels: [
              Number(val('fl')) || 0,
              Number(val('ae')) || 0,
              Number(val('vi')) || 0,
              Number(val('fo')) || 0,
              Number(val('sh')) || 0,
            ],
            grain: Number(val('grain')) || 0,
          };
        });
        if (!arms.length) return toast('Add at least 1 named arm.', { tone: 'bad' });
        const r = await api.createStudy({ name, description, arms });
        if (!r || !r.ok) return toast((r && r.error) || 'Could not create study.', { tone: 'bad' });
        $('study_new_panel').hidden = true;
        S.studyList = r.list;
        S.studySummary = r.summary;
        S.selectedStudyId = r.study.id;
        updateStudyNavBadge();
        renderActiveStudyBanner();
        renderStudyView();
        toast(`Created "${r.study.name}" (${r.study.arms.length} arms)`, { tone: 'ok' });
      };
    }
    async function refreshRecsAfterCalibrationChange() {
      if (S.clipGateScore && isNum(S.clipGateScore.luma_std)) {
        const recRes = await api.recommendPhysics(S.clipGateScore);
        if (recRes && recRes.ok && recRes.recommendation) {
          S.clipGateScore = { ...S.clipGateScore, recommendation: recRes.recommendation };
          renderClipGate(S.clipGateScore);
        }
      }
      if (S.currentA && S.currentA.label && S.runs.some((r) => r.label === S.currentA.label)) {
        await loadSelectedOracle();
      }
    }

    if ($('btn_cal_refit')) {
      $('btn_cal_refit').onclick = async () => {
        const r = await api.refitCalibration({ studyId: S.selectedStudyId || undefined });
        if (!r || !r.ok) return toast((r && r.error) || 'Could not refit calibration.', { tone: 'bad' });
        S.calibration = r.calibration;
        S.studySummary = r.summary;
        renderStudyView();
        await refreshRecsAfterCalibrationChange();
        toast(`Refit physics table on ${r.fit.sample_count} delivered runs (MAE ${r.fit.before_mae} → ${r.fit.after_mae}, scale ${r.fit.scale_factor}×)`, { tone: 'ok', ms: 5500 });
        logActivity(`Calibration refit on ${r.fit.sample_count} delivered runs · MAE ${r.fit.before_mae} → ${r.fit.after_mae}`, 'ok');
      };
    }
    if ($('btn_cal_reset')) {
      $('btn_cal_reset').onclick = async () => {
        const r = await api.resetCalibration({ studyId: S.selectedStudyId || undefined });
        if (!r || !r.ok) return toast((r && r.error) || 'Could not reset calibration.', { tone: 'bad' });
        S.calibration = r.calibration;
        S.studySummary = r.summary;
        renderStudyView();
        await refreshRecsAfterCalibrationChange();
        toast('Reset physics table to initial bench prior', { tone: 'ok' });
      };
    }

    // Pass vs Fail view controls
    $('btn_pf_refresh').onclick = () => loadPassFailView();
    $('pf_show_excluded').onchange = (e) => {
      S.pfShowExcluded = !!e.target.checked;
      renderPassFailView(S.passFailData);
    };
    $('pf_sel_pass').onchange = (e) => {
      S.pfPassLabel = e.target.value;
      renderPassFailView(S.passFailData);
    };
    $('pf_sel_fail').onchange = (e) => {
      S.pfFailLabel = e.target.value;
      renderPassFailView(S.passFailData);
    };
    document.querySelectorAll('#ora_profile_switch [data-ora-prof]').forEach((b) => {
      b.onclick = async () => {
        if (!S.currentA || !S.currentA.label) return;
        const prof = b.dataset.oraProf;
        const dismiss = toast(`Re-running VP8 Oracle (${prof === 'ingest' ? '480×640@30 936k' : '640×480@15 1000k'})...`, { ms: 15000 });
        const r = await api.reanalyzeProfile(S.currentA.label, prof);
        dismiss();
        if (!r.ok) return toast(r.error || 'Could not re-analyze profile.', { tone: 'bad' });
        await refreshRuns();
        renderOracle(r.analysis, S.currentB);
        toast(`Switched Oracle VP8 profile to ${prof === 'ingest' ? 'Ingest 936k@30' : 'Legacy 1000k@15'}`, { tone: 'ok' });
      };
    });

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
    $('btn_drawer_folder').onclick = () => { if (S.drawerLabel) api.openRunFolder(S.drawerLabel); };
    $('btn_drawer_analyze').onclick = () => { if (S.drawerLabel) openRunInAnalyze(S.drawerLabel); };
    $('btn_drawer_save').onclick = async () => {
      if (!S.drawerLabel) return;
      const verdict = $('d_verdict').value;
      const notes = $('d_notes').value.trim();
      const ineligible_reason = $('d_ineligible') ? $('d_ineligible').value : undefined;
      const r = await api.updateRun(S.drawerLabel, { verdict, notes, ineligible_reason });
      if (!r.ok) return toast(r.error || 'Update failed', { tone: 'bad' });
      toast(`Updated "${S.drawerLabel}"`, { tone: 'ok' });
      await refreshRuns();
      await loadStudyView({ quiet: true });
      if (S.view === 'passfail') loadPassFailView();
      if (S.currentA && S.currentA.label === S.drawerLabel) {
        await loadSelectedOracle();
      }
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
      await loadStudyView({ quiet: true });
      if (S.currentA && S.currentA.label === target) {
        S.currentA = null;
        if (S.runs.length) {
          $('sel_runA').value = S.runs[S.runs.length - 1].label;
          await loadSelectedOracle();
        } else {
          renderOracle(null, null);
        }
      } else if (S.currentB && S.currentB.label === target) {
        S.currentB = null;
        $('sel_runB').value = '';
        renderOracle(S.currentA, null);
      }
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
        if ($('profile_menu') && !$('profile_menu').hidden) $('profile_menu').hidden = true;
        else if ($('pop_qr_scrim') && !$('pop_qr_scrim').hidden) closePopQr();
        else if ($('pop_tester_scrim') && !$('pop_tester_scrim').hidden) closePopTester();
        else if (!$('settings_scrim').hidden) closeSettings();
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
    applyUiMode,
    switchModernView,
    switchLabTab,
    setProfileOverride,
    openPopQr,
    closePopQr,
    openPopTester,
    closePopTester,
    openSettings,
    closeSettings,
    openDrawer,
    closeDrawer,
    probePhone,
    quickInspectFile,
    loadSampleBaseline,
    openRunInAnalyze,
    attachVendorPdfFlow,
    renderOracle,
    refreshRuns,
    toggleCapture,
    scoreClipDirect: scoreLocalClipFlow,
    loadStudyView,
    startStudyArmLoop,
    applyPhysicsLevelsFlow,
    renderUpdateState,
    renderTesterUI,
    setSettingsAndProbe: async (next) => {
      S.settings = await api.saveSettings(next);
      return probePhone({ quiet: true });
    },
    getState: () => ({
      view: S.view,
      uiMode: S.uiMode,
      modernView: S.modernView,
      labTab: S.labTab,
      profileOverride: S.profileOverride,
      resolvedProfile: resolveCaptureProfile(),
      device: S.device,
      proxy: S.proxy,
      tester: S.tester,
      runs: S.runs.length,
      update: S.update,
    }),
  };

  async function init() {
    window.StudioIcons.hydrateIcons(document);
    bindEvents();
    const meta = await api.getMeta();
    S.meta = meta;
    S.settings = meta.settings || S.settings;
    S.fixtureRefs = meta.fixtureRefs || null;
    S.calibration = meta.calibration || null;
    S.profileOverride = ['auto', 'general', 'verification'].includes(S.settings.profileOverride)
      ? S.settings.profileOverride
      : 'auto';
    setVp8Profile(S.settings.vp8Profile === 'legacy' ? 'legacy' : 'ingest');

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
    await loadStudyView({ quiet: true });
    await applyUiMode(S.settings.uiMode === 'classic' ? 'classic' : 'modern', { persist: false });
    logActivity(`SpecterCam Studio ${verTxt} ready · proxy listening on ${meta.proxy ? `${meta.proxy.lanIp}:${meta.proxy.port}` : ':8888'}.`);
    if (S.settings.ip) {
      await probePhone({ quiet: true });
    }
    window.__studioReady = true;
  }

  init();
})();
