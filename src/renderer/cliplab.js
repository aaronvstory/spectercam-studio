'use strict';
// Clip Lab view: submission library, one-submission editor, group statistics.
// Numbers come from the main process (Python tools from the Oracle workspace);
// this file only renders and collects input.
(function () {
  const $ = (id) => document.getElementById(id);
  const api = window.studio;
  const GATES = [
    { key: 'y_std_bg', label: 'bg', op: '>=', thr: 1.02 },
    { key: 'flow_global_mag', label: 'flow', op: '>=', thr: 0.125 },
    { key: 'start_diff_mean', label: 'start', op: '>=', thr: 0.89 },
  ];

  const S = {
    rows: [],
    selected: new Set(),
    current: null,
    meta: null,
    tab: 'library',
    libraryView: 'gallery',
    busy: false,
  };
  let compareSeq = 0;
  let thumbGen = 0;
  const thumbCache = new Map();
  const THUMB_CONCURRENCY = 8;

  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const num = (v, d = 2) => (typeof v === 'number' && isFinite(v) ? v.toFixed(d) : '');
  function median(values) {
    const xs = (values || []).filter((v) => typeof v === 'number' && isFinite(v)).sort((a, b) => a - b);
    if (!xs.length) return null;
    const mid = xs.length >> 1;
    return xs.length % 2 ? xs[mid] : (xs[mid - 1] + xs[mid]) / 2;
  }
  function ratioStr(a, b) {
    if (typeof a !== 'number' || !isFinite(a) || typeof b !== 'number' || !isFinite(b) || b === 0) return '-';
    const r = a / b;
    return isFinite(r) ? `${r.toFixed(1)}x` : '-';
  }

  function sparkline(values, label, color) {
    const xs = (values || []).filter((v) => typeof v === 'number' && isFinite(v));
    if (xs.length < 2) return `<div class="cl-traj-item"><span class="cl-traj-lbl">${esc(label)}</span><span class="cl-hint">no series</span></div>`;
    const w = 180;
    const h = 36;
    const min = Math.min(...xs);
    const max = Math.max(...xs);
    const span = (max - min) || 1;
    const pts = xs.map((v, i) => `${(i / (xs.length - 1)) * w},${h - ((v - min) / span) * (h - 4) - 2}`).join(' ');
    return `<div class="cl-traj-item"><span class="cl-traj-lbl">${esc(label)} <span class="num">${min.toFixed(2)}–${max.toFixed(2)}</span></span>
      <svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none"><polyline fill="none" stroke="${color}" stroke-width="1.2" points="${pts}"/></svg></div>`;
  }

  async function renderTrajectory(id) {
    const box = $('cl_traj');
    if (!box) return;
    const r = await api.clipLabTrajectory(id).catch(() => null);
    const t = r && r.trajectory;
    if (!t) { box.hidden = true; box.innerHTML = ''; return; }
    box.hidden = false;
    box.innerHTML = sparkline(t.y, 'luma', '#2563eb')
      + sparkline(t.diff, 'frame diff', '#dc2626')
      + sparkline(t.lap, 'sharpness', '#059669');
  }

  function setState(text, kind) {
    const el = $('cl_sub_state');
    if (!el) return;
    el.textContent = text || '';
    el.dataset.kind = kind || '';
  }

  function setTab(name) {
    S.tab = name;
    document.querySelectorAll('#cl_subtabs .fpill').forEach((b) => b.classList.toggle('on', b.dataset.cltab === name));
    ['library', 'submission', 'compare'].forEach((t) => {
      const p = $('cl_pane_' + t);
      if (p) p.classList.toggle('on', t === name);
    });
    if (name === 'compare') {
      $('cl_cmp_count').textContent = `${S.selected.size} selected`;
      renderCompareHeadline([...S.selected]);
    }
  }

  function gateChips(row) {
    const m = row.gate || {};
    if (!row.has_features) return '<span class="cl-chip">not analysed</span>';
    return GATES.map((g) => {
      const v = m[g.key];
      if (typeof v !== 'number') return `<span class="cl-chip">${g.label} —</span>`;
      const ok = v >= g.thr;
      return `<span class="cl-chip ${ok ? 'ok' : 'flag'}" title="${g.key} ${g.op} ${g.thr}">${g.label} ${num(v, 2)}</span>`;
    }).join(' ');
  }

  function primaryFile(row) {
    const files = (row && row.files) || [];
    const delivered = files.filter((f) => f.role === 'delivered');
    if (row && row.analysis_file) {
      const picked = delivered.find((f) => f.name === row.analysis_file);
      if (picked) return picked;
    }
    return delivered[0] || files[0] || null;
  }

  function thumbSig(row) {
    const pf = primaryFile(row);
    return pf ? `${pf.sha256 || ''}|${pf.name || ''}` : '';
  }

  function filteredRows() {
    const q = (($('cl_search') && $('cl_search').value) || '').toLowerCase();
    return S.rows.filter((r) => !q || [r.id, r.provider, r.session, r.notes, (r.device || {}).phone_model]
      .filter(Boolean).join(' ').toLowerCase().includes(q));
  }

  function gateSummary(row) {
    const m = row.gate || {};
    if (!row.has_features) {
      return {
        text: '—/3',
        cls: '',
        title: 'not analysed · ' + GATES.map((g) => `${g.label} (${g.op} ${g.thr})`).join(' · '),
      };
    }
    let passed = 0;
    let scored = 0;
    const parts = GATES.map((g) => {
      const v = m[g.key];
      if (typeof v !== 'number' || !isFinite(v)) return `${g.label}: —`;
      scored += 1;
      const ok = v >= g.thr;
      if (ok) passed += 1;
      return `${g.label}: ${num(v, 2)} (${ok ? 'ok' : 'flag'}, ${g.op} ${g.thr})`;
    });
    const cls = scored === GATES.length ? (passed === GATES.length ? 'ok' : 'flag') : '';
    return {
      text: `${passed}/${GATES.length}`,
      cls,
      title: parts.join(' · '),
    };
  }

  function syncSelectionUI(id) {
    const checked = S.selected.has(id);
    const tbody = $('cl_tbody');
    if (tbody) {
      tbody.querySelectorAll('input[data-sel]').forEach((el) => {
        if (el.dataset.sel === id) el.checked = checked;
      });
    }
    const gallery = $('cl_gallery');
    if (gallery) {
      gallery.querySelectorAll('input[data-sel]').forEach((el) => {
        if (el.dataset.sel === id) {
          el.checked = checked;
          const card = el.closest('.cl-card');
          if (card) card.classList.toggle('checked', checked);
        }
      });
    }
    const cmp = $('cl_cmp_count');
    if (cmp) cmp.textContent = `${S.selected.size} selected`;
  }

  function setSelected(id, checked) {
    if (checked) S.selected.add(id);
    else S.selected.delete(id);
    syncSelectionUI(id);
  }

  function applyThumb(card, dataUrl, fileName) {
    const box = card && card.querySelector('.cl-card-thumb-media');
    if (!box) return;
    if (dataUrl) {
      box.innerHTML = `<img class="cl-card-img" src="${esc(dataUrl)}" alt="${esc(fileName)}">`;
    } else {
      box.innerHTML = `<div class="cl-card-placeholder"><span class="mono">${esc(fileName)}</span></div>`;
    }
  }

  function loadGalleryThumbs(rows) {
    const gallery = $('cl_gallery');
    if (!gallery || gallery.hidden || !api.clipLabThumb) return;
    const gen = ++thumbGen;
    const cardById = new Map();
    gallery.querySelectorAll('.cl-card[data-id]').forEach((el) => {
      cardById.set(el.dataset.id, el);
    });
    const queue = [];
    for (const r of rows) {
      const sig = thumbSig(r);
      const pf = primaryFile(r);
      const fileName = (pf && (pf.name || pf.orig_name)) || r.id;
      const cached = thumbCache.get(r.id);
      if (cached && cached.sig === sig) continue;
      if (!pf) {
        thumbCache.set(r.id, { sig, dataUrl: null });
        continue;
      }
      queue.push({ id: r.id, sig, fileName });
    }
    if (!queue.length) return;
    let nextIdx = 0;
    const workers = Math.min(THUMB_CONCURRENCY, queue.length);
    const runWorker = async () => {
      while (gen === thumbGen) {
        const i = nextIdx++;
        if (i >= queue.length) return;
        const item = queue[i];
        let dataUrl = null;
        try {
          const res = await api.clipLabThumb(item.id);
          if (res && res.ok !== false && typeof res.dataUrl === 'string' && res.dataUrl) {
            dataUrl = res.dataUrl;
          }
        } catch (_) {}
        thumbCache.set(item.id, { sig: item.sig, dataUrl });
        if (gen !== thumbGen) return;
        applyThumb(cardById.get(item.id), dataUrl, item.fileName);
      }
    };
    for (let w = 0; w < workers; w++) runWorker();
  }

  function setLibraryView(mode) {
    S.libraryView = mode === 'table' ? 'table' : 'gallery';
    const isGallery = S.libraryView === 'gallery';
    const gallery = $('cl_gallery');
    const tablePanel = $('cl_table_panel');
    const toggle = $('cl_view_toggle');
    if (gallery) gallery.hidden = !isGallery;
    if (tablePanel) tablePanel.hidden = isGallery;
    if (toggle) {
      toggle.textContent = isGallery ? 'Table' : 'Gallery';
      toggle.dataset.mode = S.libraryView;
      toggle.title = isGallery ? 'Switch to Table view' : 'Switch to Gallery view';
    }
    if (isGallery) loadGalleryThumbs(filteredRows());
  }

  function renderLibrary() {
    const rows = filteredRows();
    $('cl_count').textContent = `${rows.length} of ${S.rows.length}`;
    const counts = [$('nav_clip_count'), $('mnav_clip_count')];
    counts.forEach((c) => { if (c) c.textContent = String(S.rows.length); });
    $('cl_tbody').innerHTML = rows.map((r) => {
      const when = String(r.created_at || '').replace('T', ' ').replace('Z', '').slice(0, 16);
      const notes = String(r.notes || '').slice(0, 60);
      return `<tr data-id="${esc(r.id)}" class="${S.current === r.id ? 'sel' : ''}">
        <td class="col-chk"><input type="checkbox" data-sel="${esc(r.id)}" ${S.selected.has(r.id) ? 'checked' : ''}></td>
        <td class="num">${esc(when)}</td>
        <td class="mono">${esc(r.id)}${r.broken ? ' <span class="cl-chip flag">broken</span>' : ''}</td>
        <td>${esc(r.provider)}</td>
        <td><span class="cl-verdict ${esc(r.verdict)}">${esc(r.verdict)}</span></td>
        <td>${esc(r.session || '')}</td>
        <td>${gateChips(r)}</td>
        <td class="num">${r.has_features ? (r.feature_count + ' features') : '—'}</td>
        <td>${esc(notes)}</td>
      </tr>`;
    }).join('');
    const gallery = $('cl_gallery');
    if (gallery) {
      if (!rows.length) {
        gallery.innerHTML = '<div class="cl-gallery-empty">No matching submissions.</div>';
      } else {
        gallery.innerHTML = rows.map((r) => {
          const pf = primaryFile(r);
          const fileName = (pf && (pf.name || pf.orig_name)) || r.id;
          const sig = thumbSig(r);
          const cached = thumbCache.get(r.id);
          const thumbHtml = (cached && cached.sig === sig && cached.dataUrl)
            ? `<img class="cl-card-img" src="${esc(cached.dataUrl)}" alt="${esc(fileName)}">`
            : `<div class="cl-card-placeholder"><span class="mono">${esc(fileName)}</span></div>`;
          const durStr = pf && typeof pf.dur_s === 'number' && isFinite(pf.dur_s) && pf.dur_s > 0
            ? `${num(pf.dur_s, 1)}s`
            : '—';
          const gate = gateSummary(r);
          const verdict = r.verdict || 'unknown';
          const checked = S.selected.has(r.id);
          const cls = ['cl-card', S.current === r.id ? 'sel' : '', checked ? 'checked' : ''].filter(Boolean).join(' ');
          return `<div class="${cls}" data-id="${esc(r.id)}">
            <div class="cl-card-thumb">
              <label class="cl-card-chk" title="Select for Compare">
                <input type="checkbox" data-sel="${esc(r.id)}" ${checked ? 'checked' : ''}>
              </label>
              <div class="cl-card-thumb-media">${thumbHtml}</div>
            </div>
            <div class="cl-card-body">
              <div class="cl-card-top">
                <span class="cl-card-id mono" title="${esc(r.id)}">${esc(r.id)}${r.broken ? ' <span class="cl-chip flag">broken</span>' : ''}</span>
                <span class="cl-verdict ${esc(verdict)}">${esc(verdict)}</span>
              </div>
              <div class="cl-card-meta">
                <span class="cl-card-prov">${esc(r.provider || '')}</span>
                <span class="cl-card-right">
                  <span class="num">${esc(durStr)}</span>
                  <span class="cl-chip ${esc(gate.cls)}" title="${esc(gate.title)}">${esc(gate.text)}</span>
                </span>
              </div>
            </div>
          </div>`;
        }).join('');
        if (!gallery.hidden) queueMicrotask(() => loadGalleryThumbs(rows));
      }
    }
  }

  function fillForm(row) {
    S.current = row ? row.id : null;
    $('cl_sub_empty').hidden = !!row;
    $('cl_sub_form').hidden = !row;
    if (!row) return;
    $('cl_sub_id').textContent = row.id;
    $('cl_f_provider').value = row.provider || 'other';
    $('cl_f_verdict').value = row.verdict || 'unknown';
    $('cl_f_flow').value = row.flow_step || '';
    $('cl_f_session').value = row.session || '';
    $('cl_f_device').value = (row.device && row.device.phone_model) || '';
    $('cl_f_notes').value = row.notes || '';
    const delivered = (row.files || []).filter((f) => f.role === 'delivered');
    const targetSel = $('cl_f_target');
    const targetLbl = document.querySelector('label[for="cl_f_target"]');
    if (targetSel) {
      if (!delivered.length) {
        targetSel.hidden = true;
        targetSel.innerHTML = '';
        if (targetLbl) targetLbl.hidden = true;
      } else {
        targetSel.hidden = false;
        if (targetLbl) targetLbl.hidden = false;
        const chosen = (row.analysis_file && delivered.some((f) => f.name === row.analysis_file))
          ? row.analysis_file
          : delivered[0].name;
        targetSel.innerHTML = delivered.map((f) => {
          const dims = f.w && f.h ? ` · ${f.w}x${f.h}` : '';
          return `<option value="${esc(f.name)}">${esc(f.name + dims)}</option>`;
        }).join('');
        targetSel.value = chosen;
      }
    }
    $('cl_files_tbody').innerHTML = (row.files || []).map((f) => `<tr>
      <td>${esc(f.role)}</td><td class="mono">${esc(f.name)}</td>
      <td class="mono">${esc(String(f.sha256 || '').slice(0, 12))}</td>
      <td class="r num">${num(f.dur_s, 2)}</td>
      <td class="num">${f.w ? f.w + '×' + f.h : ''}</td>
      <td class="r num">${num(f.fps, 2)}</td>
      <td class="r num">${num(f.bitrate_kbps, 0)}</td>
    </tr>`).join('') || '<tr><td colspan="7" class="cl-hint">No file yet. Drop the delivered stream above.</td></tr>';
    const m = row.gate || {};
    $('cl_gates').innerHTML = GATES.map((g) => {
      const v = m[g.key];
      const ok = typeof v === 'number' && v >= g.thr;
      return `<div class="cl-gate ${ok ? 'ok' : (typeof v === 'number' ? 'flag' : '')}">
        <span class="cl-gate-lbl">${g.label}</span>
        <span class="num">${typeof v === 'number' ? v.toFixed(3) : '—'}</span>
        <span class="cl-hint">${g.op} ${g.thr}</span></div>`;
    }).join('');
    setState(row.has_features ? `${row.feature_count} features on disk` : 'Not analysed yet.', '');
    renderTrajectory(row.id).catch(() => {});
  }

  async function refresh(keepCurrent) {
    const r = await api.clipLabList();
    if (!r || r.rows === undefined) throw new Error((r && r.error) || 'Could not read submissions.');
    S.rows = r.rows;
    const validIds = new Set(S.rows.map((x) => x.id));
    for (const id of [...S.selected]) {
      if (!validIds.has(id)) S.selected.delete(id);
    }
    const cmp = $('cl_cmp_count');
    if (cmp) cmp.textContent = `${S.selected.size} selected`;
    if (r.meta) {
      const merged = { ...r.meta };
      if (merged.python === undefined && S.meta && S.meta.python) merged.python = S.meta.python;
      if (merged.tool === undefined && S.meta && S.meta.tool) merged.tool = S.meta.tool;
      S.meta = merged;
    }
    renderConfig();
    if (keepCurrent && S.current) {
      const row = S.rows.find((x) => x.id === S.current);
      if (row) fillForm(row);
    }
    renderLibrary();
  }

  function renderConfig() {
    const meta = S.meta || {};
    if (meta.config) {
      $('cl_oracle').value = meta.config.oracleDir || '';
      $('cl_python').value = meta.config.pythonPath || '';
      const t = meta.tool;
      const o = meta.oracle || {};
      const oracleOk = !!(o.features && o.compare);
      const ok = !!(t && t.ok) || oracleOk;
      if (t && t.ok && t.bundled) {
        $('cl_oracle_state').textContent = `Bundled analyser ready: ${t.path || 'clip-tool'}`;
      } else if (oracleOk || (t && t.ok)) {
        $('cl_oracle_state').textContent = 'Oracle tools found: clip_features.py, clip_compare.py';
      } else {
        $('cl_oracle_state').textContent = 'Oracle tools missing. Point at the folder that contains tools/clip_features.py.';
      }
      $('cl_oracle_state').dataset.kind = ok ? 'ok' : 'warn';
    }
    const pyEl = $('cl_python_state');
    if (pyEl && meta.python) {
      const py = meta.python;
      if (py.ok) {
        pyEl.textContent = `Python ${py.version || ''} · numpy ${py.numpy || ''}`.trim();
        pyEl.dataset.kind = 'ok';
      } else {
        pyEl.textContent = py.error || 'Python unavailable.';
        pyEl.dataset.kind = 'warn';
      }
    }
  }

  function extractProfileNames(res) {
    if (!res || res.ok === false) return [];
    const raw = Array.isArray(res) ? res
      : Array.isArray(res.profiles) ? res.profiles
      : (res.profiles && typeof res.profiles === 'object') ? Object.keys(res.profiles)
      : (typeof res === 'object') ? Object.keys(res).filter((k) => k !== 'ok' && k !== 'error')
      : [];
    return raw
      .map((p) => (typeof p === 'string' ? p : (p && p.name ? String(p.name) : '')))
      .filter(Boolean);
  }

  async function refreshProfiles(selectName) {
    const sel = $('cl_f_profile');
    if (!sel || !api.clipLabProfiles) return;
    try {
      const prev = selectName !== undefined ? selectName : sel.value;
      const r = await api.clipLabProfiles();
      const names = extractProfileNames(r);
      if (!names.length) {
        sel.innerHTML = '<option value="">No profiles</option>';
      } else {
        sel.innerHTML = names.map((n) => `<option value="${esc(n)}">${esc(n)}</option>`).join('');
        if (prev && names.includes(prev)) sel.value = prev;
      }
    } catch (_) {}
  }

  async function openRow(id) {
    const row = S.rows.find((x) => x.id === id);
    if (!row) return;
    fillForm(row);
    const tbody = $('cl_tbody');
    if (tbody) tbody.querySelectorAll('tr[data-id]').forEach((el) => el.classList.toggle('sel', el.dataset.id === id));
    const gallery = $('cl_gallery');
    if (gallery) gallery.querySelectorAll('.cl-card[data-id]').forEach((el) => el.classList.toggle('sel', el.dataset.id === id));
    setTab('submission');
  }

  async function withBusy(label, fn) {
    if (S.busy) return;
    S.busy = true;
    setState(label + '…', 'busy');
    try {
      await fn();
    } catch (e) {
      setState(e.message || String(e), 'error');
    } finally {
      S.busy = false;
    }
  }

  function collectFields() {
    return {
      provider: $('cl_f_provider').value,
      verdict: $('cl_f_verdict').value,
      flow_step: $('cl_f_flow').value.trim(),
      session: $('cl_f_session').value.trim(),
      notes: $('cl_f_notes').value,
      device: { phone_model: $('cl_f_device').value.trim() },
    };
  }

  async function saveFields() {
    if (!S.current) return;
    const r = await api.clipLabUpdate(S.current, collectFields());
    if (r && r.ok === false) throw new Error(r.error);
    await refresh(true);
    setState('Saved.', 'ok');
  }

  async function runAnalysis() {
    if (!S.current) return;
    await withBusy('Analysing with the corpus extractor', async () => {
      const r = await api.clipLabAnalyze(S.current);
      if (!r || r.ok === false) throw new Error((r && r.error) || 'Analysis failed.');
      await refresh(true);
      setState('Analysis written to analysis/features.json.', 'ok');
    });
  }

  async function runAnalyzeAll() {
    if (!api.clipLabAnalyzeAll) {
      setState('Batch analysis is unavailable.', 'error');
      return;
    }
    const ids = S.selected.size
      ? S.rows.filter((r) => S.selected.has(r.id)).map((r) => r.id)
      : filteredRows().map((r) => r.id);
    if (!ids.length) {
      setState('No submissions to analyse.', 'warn');
      return;
    }
    const btn = $('cl_analyze_all');
    await withBusy(`Analysing 0/${ids.length}`, async () => {
      if (btn) btn.disabled = true;
      try {
        const analysed = [];
        const failed = [];
        for (let i = 0; i < ids.length; i++) {
          const id = ids[i];
          setState(`Analysing ${i}/${ids.length}…`, 'busy');
          try {
            const r = await api.clipLabAnalyzeAll([id]);
            if (!r || r.ok === false) {
              failed.push({ id, error: (r && r.error) || 'Analysis failed.' });
            } else {
              if (Array.isArray(r.analysed)) analysed.push(...r.analysed);
              if (Array.isArray(r.failed)) failed.push(...r.failed);
            }
          } catch (e) {
            failed.push({ id, error: (e && e.message) || String(e) });
          }
          setState(`Analysing ${i + 1}/${ids.length}…`, 'busy');
        }
        await refresh(true);
        if (failed.length) {
          const first = failed[0];
          const detail = (first && (first.error || first.id)) || 'error';
          setState(`Analysed ${analysed.length}/${ids.length} (${failed.length} failed: ${detail})`, analysed.length ? 'warn' : 'error');
        } else {
          setState(`Analysed ${analysed.length}/${ids.length}.`, 'ok');
        }
      } finally {
        if (btn) btn.disabled = false;
      }
    });
  }

  async function afterIngest(id, role, r) {
    thumbCache.delete(id);
    const added = (r && Array.isArray(r.added)) ? r.added.length : 0;
    await refresh(true);
    if (role === 'delivered' && added > 0 && id && api.clipLabAnalyzeAll) {
      setState('Analysing…', 'busy');
      const ar = await api.clipLabAnalyzeAll([id]);
      await refresh(true);
      if (!ar || ar.ok === false) {
        setState((ar && ar.error) || 'Auto-analysis failed.', 'error');
        return;
      }
      const failed = Array.isArray(ar.failed) ? ar.failed : [];
      if (failed.length) {
        const msg = failed.map((f) => (f && f.error) || (f && f.id) || String(f)).join('; ');
        setState(`Added ${added} file(s); analysis failed: ${msg}`, 'error');
        return;
      }
      setState(`Added ${added} file(s) and analysed.`, 'ok');
      return;
    }
    setState(`Added ${added} file(s).`, 'ok');
  }

  async function addFiles(role, paths) {
    if (!S.current) return;
    if (!paths || !paths.length) return;
    const id = S.current;
    await withBusy('Hashing and probing', async () => {
      const r = await api.clipLabIngestPaths(id, role, paths);
      if (!r || r.ok === false) throw new Error((r && r.error) || 'Ingest failed.');
      await afterIngest(id, role, r);
    });
  }

  function wireDrop(zone, role) {
    zone.addEventListener('click', async () => {
      if (!S.current || S.busy) return;
      const id = S.current;
      const r = await api.clipLabPickFiles(id, role);
      if (!r || r.ok === false) {
        if (r && r.error) setState(r.error, 'error');
        return;
      }
      await withBusy('Updating submission', async () => {
        await afterIngest(id, role, r);
      });
    });
    zone.addEventListener('dragover', (e) => { e.preventDefault(); zone.classList.add('over'); });
    zone.addEventListener('dragleave', () => zone.classList.remove('over'));
    zone.addEventListener('drop', async (e) => {
      e.preventDefault();
      zone.classList.remove('over');
      const files = [...(e.dataTransfer.files || [])];
      const paths = files.map((f) => api.pathForFile(f)).filter(Boolean);
      await addFiles(role, paths);
    });
  }

  async function importCorpus() {
    await withBusy('Importing the corpus (34 clips, a couple of minutes)', async () => {
      const r = await api.clipLabCorpus();
      if (!r || r.ok === false) throw new Error((r && r.error) || 'Corpus import failed.');
      await refresh(false);
      setState('Corpus imported.', 'ok');
    });
  }

  async function renderCompareTimelines(ids) {
    const box = $('cl_timelines');
    if (!box) return;
    const seq = ++compareSeq;
    if (!ids || !ids.length || !api.clipLabTrajectory) {
      box.hidden = true;
      box.innerHTML = '';
      return;
    }
    const results = await Promise.all(
      ids.map((id) => api.clipLabTrajectory(id).catch(() => null).then((r) => ({ id, r })))
    );
    if (seq !== compareSeq) return;
    const rowsHtml = [];
    for (const { id, r } of results) {
      const t = r && r.ok !== false && r.trajectory;
      if (!t) continue;
      const lib = S.rows.find((x) => x.id === id);
      const verdict = (lib && lib.verdict) || 'unknown';
      rowsHtml.push(`<div class="cl-timeline-row">
        <div class="cl-timeline-head"><span class="mono">${esc(id)}</span> <span class="cl-verdict ${esc(verdict)}">${esc(verdict)}</span></div>
        <div class="cl-traj">${sparkline(t.y, 'luma', '#2563eb')}${sparkline(t.diff, 'frame diff', '#dc2626')}${sparkline(t.lap, 'sharpness', '#059669')}</div>
      </div>`);
    }
    if (!rowsHtml.length) {
      box.hidden = true;
      box.innerHTML = '';
      return;
    }
    box.hidden = false;
    box.innerHTML = rowsHtml.join('');
  }

  function readGateValue(row, key) {
    const m = row && row.measurements;
    if (m && typeof m[key] === 'number' && isFinite(m[key])) return m[key];
    const g = row && row.gate;
    if (g && typeof g[key] === 'number' && isFinite(g[key])) return g[key];
    return null;
  }

  function renderCompareHeadline(ids) {
    const box = $('cl_headline');
    if (!box) return;
    const idSet = new Set(ids || []);
    const picked = idSet.size ? S.rows.filter((r) => idSet.has(r.id)) : [];
    if (!picked.length) {
      box.hidden = true;
      box.innerHTML = '';
      return;
    }
    const accRows = picked.filter((r) => r.verdict === 'accept');
    const rejRows = picked.filter((r) => r.verdict === 'reject');
    box.hidden = false;
    box.innerHTML = GATES.map((g) => {
      const accVals = accRows.map((r) => readGateValue(r, g.key)).filter((v) => v !== null);
      const rejVals = rejRows.map((r) => readGateValue(r, g.key)).filter((v) => v !== null);
      const accMd = median(accVals);
      const rejMd = median(rejVals);
      const emptyNote = (!accVals.length || !rejVals.length)
        ? `<span class="cl-hint num">(${accVals.length} accept / ${rejVals.length} reject)</span>`
        : '';
      return `<div class="cl-headline-card" title="${esc(g.key)}">
        <span class="cl-gate-lbl">${esc(g.label)}</span>
        <span class="num"><span class="cl-verdict accept">accept</span> ${accMd === null ? '-' : num(accMd, 3)}</span>
        <span class="num"><span class="cl-verdict reject">reject</span> ${rejMd === null ? '-' : num(rejMd, 3)}</span>
        <strong class="num">${esc(ratioStr(accMd, rejMd))}</strong>
        ${emptyNote}
      </div>`;
    }).join('');
  }

  async function runCompare() {
    const ids = [...S.selected];
    renderCompareHeadline(ids);
    let r = null;
    let errMsg = '';
    if (!ids.length) {
      errMsg = 'Select submissions in the Library first.';
    } else {
      const strata = $('cl_strata').value;
      r = await api.clipLabCompare(ids, strata);
      if (!r || r.ok === false) errMsg = (r && r.error) || 'Compare failed.';
    }
    if (errMsg) {
      $('cl_warnings').innerHTML = `<p class="cl-hint">${esc(errMsg)}</p>`;
      await renderCompareTimelines([]);
      return;
    }
    const rows = r.features || [];
    $('cl_cmp_count').textContent = `${r.n.accept} accept / ${r.n.reject} reject · ${rows.length} features`;
    const warn = [];
    if (r.warnings && r.warnings.length) warn.push(...r.warnings);
    if (r.skipped && r.skipped.length) warn.push(`Not analysed, skipped: ${r.skipped.join(', ')}`);
    $('cl_warnings').innerHTML = warn.map((w) => `<p class="cl-warn">${esc(w)}</p>`).join('');
    const strataOut = r.strata || null;
    const stratBox = $('cl_strata_out');
    if (stratBox) {
      if (!strataOut) {
        stratBox.innerHTML = '';
      } else {
        stratBox.innerHTML = Object.entries(strataOut).map(([g, sub]) => {
          const top = (sub.features || []).slice(0, 3)
            .map((f) => `${esc(f.feature)} (q ${num(f.q, 3)})`).join(', ');
          return `<p class="cl-hint"><strong>${esc(g)}</strong> — ${sub.n.accept} accept / ${sub.n.reject} reject; top by q: ${top || '—'}</p>`;
        }).join('');
      }
    }
    $('cl_stats_tbody').innerHTML = rows.map((f) => `<tr>
      <td title="${esc(f.label)}">${esc(f.feature)}</td>
      <td>${esc(f.axis)}</td>
      <td class="r num">${num(f.median_accept, 3)}</td>
      <td class="r num">${num(f.median_reject, 3)}</td>
      <td class="r num">${esc(ratioStr(f.median_accept, f.median_reject))}</td>
      <td class="r num">${num(f.delta, 3)}</td>
      <td class="r num">[${num(f.delta_ci[0], 2)}, ${num(f.delta_ci[1], 2)}]</td>
      <td class="r num">${num(f.auc, 3)}</td>
      <td class="r num">${num(f.p, 4)}</td>
      <td class="r num">${num(f.q, 3)}</td>
      <td>${f.separates ? '<span class="cl-chip ok">yes</span>' : ''}</td>
    </tr>`).join('');
    await renderCompareTimelines(r.used || []);
  }

  function boot() {
    if (!$('view_cliplab') || !api || !api.clipLabList) return;

    document.querySelectorAll('#cl_subtabs .fpill').forEach((b) => {
      b.onclick = () => setTab(b.dataset.cltab);
    });
    $('cl_search').oninput = renderLibrary;
    const viewToggle = $('cl_view_toggle');
    if (viewToggle) {
      viewToggle.onclick = () => setLibraryView(S.libraryView === 'gallery' ? 'table' : 'gallery');
    }
    const analyzeAllBtn = $('cl_analyze_all');
    if (analyzeAllBtn) analyzeAllBtn.onclick = runAnalyzeAll;
    $('cl_refresh').onclick = () => {
      thumbCache.clear();
      refresh(true).catch((e) => setState(e.message, 'error'));
    };
    $('cl_tbody').addEventListener('change', (e) => {
      const cb = e.target.closest('input[data-sel]');
      if (cb) setSelected(cb.dataset.sel, cb.checked);
    });
    $('cl_tbody').addEventListener('click', (e) => {
      if (e.target.closest('input[data-sel]')) return;
      const tr = e.target.closest('tr[data-id]');
      if (tr) openRow(tr.dataset.id);
    });
    const galleryEl = $('cl_gallery');
    if (galleryEl) {
      galleryEl.addEventListener('change', (e) => {
        const cb = e.target.closest('input[data-sel]');
        if (cb) setSelected(cb.dataset.sel, cb.checked);
      });
      galleryEl.addEventListener('click', (e) => {
        if (e.target.closest('.cl-card-chk, input[data-sel]')) return;
        const card = e.target.closest('.cl-card[data-id]');
        if (card) openRow(card.dataset.id);
      });
    }
    setLibraryView(S.libraryView);
    $('cl_new').onclick = async () => {
      const last = S.rows[0] || {};
      const r = await api.clipLabCreate({
        provider: last.provider || 'idkit',
        verdict: 'unknown',
        session: last.session || '',
        notes: '',
      });
      if (r && r.error) return setState(r.error, 'error');
      await refresh(false);
      await openRow(r.id);
      setTab('submission');
    };
    $('cl_clone').onclick = async () => {
      const id = S.current || (S.rows[0] && S.rows[0].id);
      if (!id) return setState('Nothing to clone yet.', 'error');
      const r = await api.clipLabClone(id);
      if (r && r.error) return setState(r.error, 'error');
      await refresh(false);
      await openRow(r.id);
    };
    $('cl_corpus').onclick = importCorpus;
    $('cl_export_csv').onclick = async () => {
      const ids = S.selected.size ? [...S.selected] : null;
      const r = await api.clipLabExportCsv(ids);
      if (r && r.ok) setState(`CSV: ${(r.bytes / 1024).toFixed(0)} KB.`, 'ok');
      else if (r && r.error) setState(r.error, 'error');
    };
    $('cl_export').onclick = async () => {
      const ids = S.selected.size ? [...S.selected] : null;
      const r = await api.clipLabExport(ids);
      if (r && r.ok) setState(`Exported ${(r.bytes / 1048576).toFixed(1)} MB.`, 'ok');
      else if (r && r.error) setState(r.error, 'error');
    };
    $('cl_import').onclick = async () => {
      const r = await api.clipLabImport();
      if (r && r.ok) {
        await refresh(false);
        setState(`Imported ${r.merged.filter((m) => m.action === 'added').length}, kept ${r.conflicts.length}.`, 'ok');
      } else if (r && r.error) setState(r.error, 'error');
    };
    $('cl_save').onclick = saveFields;
    const targetSel = $('cl_f_target');
    if (targetSel) {
      targetSel.onchange = async () => {
        if (!S.current || !api.clipLabSetTarget) return;
        try {
          const val = targetSel.value;
          const r = await api.clipLabSetTarget(S.current, val);
          if (r && (r.ok === false || r.error)) throw new Error(r.error || 'Could not set analysis file.');
          await refresh(true);
          setState(`Analysis file: ${val}`, 'ok');
        } catch (e) {
          setState(e.message || String(e), 'error');
        }
      };
    }
    const applyProfBtn = $('cl_apply_profile');
    if (applyProfBtn) {
      applyProfBtn.onclick = async () => {
        if (!S.current || !api.clipLabApplyProfile) return;
        const name = ($('cl_f_profile') && $('cl_f_profile').value) || '';
        if (!name) return setState('No profile selected.', 'error');
        try {
          const r = await api.clipLabApplyProfile(S.current, name);
          if (r && (r.ok === false || r.error)) throw new Error(r.error || 'Could not apply profile.');
          await refresh(true);
          await refreshProfiles(name);
          setState(`Applied profile: ${name}`, 'ok');
        } catch (e) {
          setState(e.message || String(e), 'error');
        }
      };
    }
    const saveProfBtn = $('cl_save_profile');
    if (saveProfBtn) {
      saveProfBtn.onclick = async () => {
        if (!api.clipLabSaveProfile) return;
        const raw = window.prompt('Profile name:');
        const name = raw ? raw.trim() : '';
        if (!name) return;
        try {
          const patch = {
            provider: $('cl_f_provider').value,
            flow_step: $('cl_f_flow').value.trim(),
            device: { phone_model: $('cl_f_device').value.trim() },
            transport: {},
          };
          const r = await api.clipLabSaveProfile(name, patch);
          if (r && (r.ok === false || r.error)) throw new Error(r.error || 'Could not save profile.');
          await refreshProfiles(name);
          setState(`Saved profile: ${name}`, 'ok');
        } catch (e) {
          setState(e.message || String(e), 'error');
        }
      };
    }
    const delProfBtn = $('cl_del_profile');
    if (delProfBtn) {
      delProfBtn.onclick = async () => {
        if (!api.clipLabDeleteProfile) return;
        const name = ($('cl_f_profile') && $('cl_f_profile').value) || '';
        if (!name) return setState('No profile selected.', 'error');
        if (!confirm(`Delete profile "${name}"?`)) return;
        try {
          const r = await api.clipLabDeleteProfile(name);
          if (r && (r.ok === false || r.error)) throw new Error(r.error || 'Could not delete profile.');
          await refreshProfiles();
          setState(`Deleted profile: ${name}`, 'ok');
        } catch (e) {
          setState(e.message || String(e), 'error');
        }
      };
    }
    $('cl_analyze').onclick = runAnalysis;
    $('cl_open_folder').onclick = () => S.current && api.clipLabOpenFolder(S.current);
    $('cl_delete').onclick = async () => {
      if (!S.current) return;
      if (!confirm(`Delete ${S.current}? The folder and its files go.`)) return;
      const deleted = S.current;
      await api.clipLabDelete(deleted);
      S.selected.delete(deleted);
      thumbCache.delete(deleted);
      S.current = null;
      fillForm(null);
      setTab('library');
      await refresh(false);
    };
    $('cl_compare').onclick = runCompare;
    $('cl_save_cfg').onclick = async () => {
      const r = await api.clipLabConfig({ oracleDir: $('cl_oracle').value.trim(), pythonPath: $('cl_python').value.trim() });
      S.meta = r;
      renderConfig();
      if ((!r || r.python === undefined) && api.clipLabMeta) {
        api.clipLabMeta().then((m) => { if (m) { S.meta = m; renderConfig(); } }).catch(() => {});
      }
    };
    $('cl_pick_oracle').onclick = async () => {
      const dir = await api.pickDirectory({ title: 'Select the Oracle workspace folder' });
      if (dir && dir.path) { $('cl_oracle').value = dir.path; $('cl_save_cfg').click(); }
    };
    wireDrop($('cl_drop_delivered'), 'delivered');
    wireDrop($('cl_drop_source'), 'source');

    document.querySelectorAll('#nav_classic .nav-item, #nav_modern .nav-item').forEach((b) => {
      if (b.dataset.view === 'cliplab' || b.dataset.mview === 'clips') {
        b.addEventListener('click', () => {
          setTab(S.tab);
          refresh(true).catch(() => {});
          refreshProfiles().catch(() => {});
          api.clipLabMeta().then((m) => { S.meta = m; renderConfig(); }).catch(() => {});
        });
      }
    });

    refresh(false).catch(() => {});
    refreshProfiles().catch(() => {});
    if (api.clipLabMeta) api.clipLabMeta().then((m) => { if (m) { S.meta = m; renderConfig(); } }).catch(() => {});
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
