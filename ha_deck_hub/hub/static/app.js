(() => {
  const $ = id => document.getElementById(id);
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

  const state = {
    overview: null,
    deckId: 'main',
    yaml: '',
    savedHash: '',
    parsed: null,
    history: [],
    dirty: false,
    nightMode: null, // null=auto, false=day, true=night
    pageIndex: 0,
    preview: null,
    selected: { kind: 'key', index: 0 }, // {kind:'key', index:0..7} | {kind:'infobar'} | {kind:'settings'}
    activeTab: 'visual',
    mdiOpen: false,
    mdiIcons: [],
  };

  let previewTimer = null;
  let toastTimer = null;

  function toast(msg) {
    const el = $('toast');
    el.textContent = msg;
    el.style.display = 'block';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.style.display = 'none'; }, 3200);
  }

  function showErr(msg) {
    const el = $('errBanner');
    if (!msg) { el.style.display = 'none'; el.textContent = ''; return; }
    el.textContent = msg;
    el.style.display = 'block';
  }

  async function api(path, opts = {}) {
    const init = { method: opts.method || (opts.body ? 'POST' : 'GET'), headers: {} };
    if (opts.body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(opts.body);
    }
    const r = await fetch(path, init);
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
    return data;
  }

  function setDirty(v) {
    state.dirty = v;
    $('dirtyPill').style.display = v ? '' : 'none';
  }

  function switchTab(tab) {
    state.activeTab = tab;
    document.querySelectorAll('.tab').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
    $('tab-visual').style.display = tab === 'visual' ? '' : 'none';
    $('tab-yaml').style.display = tab === 'yaml' ? '' : 'none';
    $('tab-devices').style.display = tab === 'devices' ? '' : 'none';
    if (tab === 'yaml') {
      $('yamlArea').value = state.yaml;
    } else if (tab === 'visual') {
      parseCurrentYamlAndRender();
    } else if (tab === 'devices') {
      loadOverview();
    }
  }

  async function loadOverview() {
    const ov = await api('api/overview');
    state.overview = ov;
    $('verBadge').textContent = `v${ov.version}`;
    $('pkgInfo').textContent = `Agent tarball v${ov.package.code_version} · ${(ov.package.package_size / 1024).toFixed(0)} KB · sha ${ov.package.package_sha256.slice(0, 10)}`;

    const sel = $('deckSelect');
    const pairDeck = $('pairDeck');
    const cur = state.deckId;
    sel.innerHTML = ov.decks.map(d => `<option value="${esc(d.id)}">${esc(d.id)}.yaml</option>`).join('');
    pairDeck.innerHTML = sel.innerHTML;
    if (ov.decks.some(d => d.id === cur)) {
      sel.value = cur;
      pairDeck.value = cur;
    } else if (ov.decks.length) {
      state.deckId = ov.decks[0].id;
      sel.value = state.deckId;
      pairDeck.value = state.deckId;
    }

    renderSyncPill();
    renderAgentsTable();
  }

  function renderSyncPill() {
    const pill = $('syncPill');
    const agents = (state.overview?.agents || []).filter(a => a.deck_id === state.deckId);
    if (!agents.length) {
      pill.className = 'pill';
      pill.textContent = 'No paired devices';
      return;
    }
    const online = agents.filter(a => a.online);
    const synced = online.filter(a => a.config_hash === state.savedHash);
    if (online.length === agents.length && synced.length === agents.length) {
      pill.className = 'pill ok';
      pill.textContent = `${online.length} device${online.length > 1 ? 's' : ''} synced`;
    } else if (online.length > 0) {
      pill.className = 'pill warn';
      pill.textContent = `${synced.length}/${agents.length} synced`;
    } else {
      pill.className = 'pill bad';
      pill.textContent = `0/${agents.length} online`;
    }
  }

  async function loadDeck(deckId) {
    const d = await api(`api/decks/${encodeURIComponent(deckId)}`);
    state.deckId = d.id;
    state.yaml = d.yaml;
    state.parsed = d.parsed;
    state.savedHash = d.config_hash;
    state.history = d.history || [];
    setDirty(false);
    $('yamlDeckName').textContent = d.id;
    $('yamlArea').value = d.yaml;
    $('historySelect').innerHTML = '<option value="">Revision history…</option>' +
      state.history.map(h => `<option value="${esc(h.id)}">${esc(h.id)} (${new Date(h.saved_at * 1000).toLocaleString()})</option>`).join('');
    $('btnRestoreRev').disabled = true;
    showErr('');
    renderSyncPill();
    await refreshPreview();
    renderInspector();
  }

  async function refreshPreview() {
    try {
      const res = await api('api/preview', {
        body: { yaml: state.yaml, page_index: state.pageIndex, night_mode: state.nightMode },
      });
      state.preview = res;
      if (!res.ok) {
        showErr((res.errors || ['Preview failed']).join('; '));
        return;
      }
      showErr('');
      renderNeoChassis();
      if (state.activeTab === 'visual') updateEvalStrip();
    } catch (e) {
      showErr(e.message);
    }
  }

  function schedulePreview() {
    clearTimeout(previewTimer);
    previewTimer = setTimeout(refreshPreview, 220);
  }

  function renderNeoChassis() {
    const pv = state.preview;
    if (!pv || !pv.ok) return;
    const grid = $('neoGrid');
    grid.innerHTML = pv.keys.map(k => {
      const sel = state.selected.kind === 'key' && state.selected.index === k.index ? ' sel' : '';
      return `<div class="neo-key${sel}" data-key="${k.index}" title="Key ${k.index} — click to configure">
        <img src="${k.image}" alt="Key ${k.index}">
        <span class="knum">${k.index}</span>
      </div>`;
    }).join('');
    grid.querySelectorAll('.neo-key').forEach(el => {
      el.onclick = () => {
        state.selected = { kind: 'key', index: Number(el.dataset.key) };
        state.mdiOpen = false;
        renderNeoChassis();
        renderInspector();
      };
    });

    const bar = $('neoBar');
    bar.classList.toggle('sel', state.selected.kind === 'infobar');
    bar.innerHTML = `<img src="${pv.infobar.image}" alt="Lower Display">`;

    const ledHex = pv.touch_leds?.hex || '#22c55e';
    $('ledLeft').style.background = ledHex;
    $('ledLeft').style.boxShadow = `0 0 10px ${ledHex}`;
    $('ledRight').style.background = ledHex;
    $('ledRight').style.boxShadow = `0 0 10px ${ledHex}`;

    const modeLab = state.nightMode === null
      ? `Mode: Auto (${pv.night_mode_rendered ? 'Night' : 'Day'})`
      : (state.nightMode ? 'Mode: Night' : 'Mode: Day');
    $('btnNightToggle').textContent = modeLab;
  }

  async function syncParsedToYaml() {
    try {
      const res = await api('api/yaml/dump', { body: { config: state.parsed } });
      state.yaml = res.yaml;
      $('yamlArea').value = state.yaml;
      setDirty(true);
      schedulePreview();
    } catch (e) {
      showErr(e.message);
    }
  }

  async function parseCurrentYamlAndRender() {
    try {
      const res = await api('api/yaml/parse', { body: { yaml: state.yaml } });
      state.parsed = res.config;
      showErr('');
      await refreshPreview();
      renderInspector();
    } catch (e) {
      showErr(`YAML parse error: ${e.message}`);
    }
  }

  function ensurePage() {
    if (!state.parsed) state.parsed = {};
    if (!Array.isArray(state.parsed.pages) || !state.parsed.pages.length) {
      state.parsed.pages = [{ id: 'main', name: 'Main', keys: {} }];
    }
    const pg = state.parsed.pages[state.pageIndex] || state.parsed.pages[0];
    if (!pg.keys || typeof pg.keys !== 'object') pg.keys = {};
    return pg;
  }

  function getKeyObj(idx) {
    const pg = ensurePage();
    return pg.keys[idx] ?? pg.keys[String(idx)] ?? null;
  }

  function setKeyObj(idx, obj) {
    const pg = ensurePage();
    delete pg.keys[String(idx)];
    if (obj === null) delete pg.keys[idx];
    else pg.keys[idx] = obj;
    syncParsedToYaml();
  }

  function updateEvalStrip() {
    const el = $('evalStrip');
    if (!el || !state.preview?.ok) return;
    if (state.selected.kind === 'key') {
      const ev = state.preview.keys[state.selected.index]?.evaluated || {};
      el.innerHTML = `<span class="mut">Live eval:</span>
        <span>sev=<b>${esc(ev.severity || 'blank')}</b></span>
        ${ev.icon ? `<span>icon=<code>${esc(ev.icon)}</code></span>` : ''}
        ${ev.value ? `<span>value=<b>${esc(ev.value)}</b></span>` : ''}
        ${ev.sub_icons ? `<span>sub_icons=<b>${ev.sub_icons}</b></span>` : ''}
        ${ev.blink ? `<span class="pill bad">blinking</span>` : ''}`;
    } else if (state.selected.kind === 'infobar') {
      const ev = state.preview.infobar?.evaluated || {};
      el.innerHTML = `<span class="mut">Live eval:</span>
        <span>sev=<b>${esc(ev.severity)}</b></span>
        <span>center=<b>${esc(ev.center || '—')}</b></span>`;
    }
  }

  function renderInspector() {
    const title = $('inspectorTitle');
    const body = $('inspectorBody');
    if (!state.parsed) { body.innerHTML = '<span class="mut">Loading…</span>'; return; }

    if (state.selected.kind === 'key') {
      const idx = state.selected.index;
      const k = getKeyObj(idx);
      const posNames = ['Top-Left (0)', 'Top 2nd (1)', 'Top 3rd (2)', 'Top-Right (3)', 'Bottom-Left (4)', 'Bottom 2nd (5)', 'Bottom 3rd (6)', 'Bottom-Right (7)'];
      title.innerHTML = `<span>Key ${idx} — ${posNames[idx]}</span>
        <span class="row">
          ${k ? `<button class="sm bad" id="btnClearKey">Clear Key</button>` : `<button class="sm pri" id="btnEnableKey">+ Enable Key</button>`}
        </span>`;

      if (!k) {
        body.innerHTML = `<p class="mut">This key is currently blank.</p>
          <p class="mut">Click <b>+ Enable Key</b> to configure an icon, value, severity, or action.</p>`;
        $('btnEnableKey').onclick = () => {
          setKeyObj(idx, { icon: 'mdi:circle-outline', severity: 'ok' });
          renderInspector();
        };
        return;
      }

      const subIcons = Array.isArray(k.sub_icons) ? k.sub_icons : [];
      const pressActs = Array.isArray(k.on_press) ? k.on_press : [];
      const holdActs = Array.isArray(k.on_hold) ? k.on_hold : [];

      body.innerHTML = `
        <div class="eval-strip" id="evalStrip"></div>
        <div class="grid2">
          <div class="field">
            <label>Icon (<code>mdi:*</code> or Jinja template)</label>
            <div class="row" style="flex-wrap:nowrap">
              <input id="fIcon" value="${esc(k.icon || '')}" placeholder="e.g. mdi:water-percent">
              <button class="sm" id="btnMdiPicker" title="Search MDI icons">Pick</button>
            </div>
          </div>
          <div class="field">
            <label>Value / Text (literal or Jinja)</label>
            <input id="fValue" value="${esc(k.value || '')}" placeholder="e.g. {{ fmt_num(..., 0, '°') }}">
          </div>
        </div>
        <div id="mdiPickerBox" class="subbox" style="display:${state.mdiOpen ? 'block' : 'none'}">
          <div class="row">
            <input id="mdiQuery" placeholder="Search 7,000+ MDI icons (e.g. car, water, therm, shield)…" style="flex:1">
            <button class="sm" id="btnCloseMdi">Close</button>
          </div>
          <div class="mdi-grid" id="mdiGrid"></div>
        </div>

        <div class="grid2">
          <div class="field">
            <label>Severity (<code>ok</code>, <code>warn</code>, <code>crit</code>, <code>off</code>, or Jinja)</label>
            <textarea id="fSeverity" rows="3">${esc(k.severity ?? 'ok')}</textarea>
          </div>
          <div class="field">
            <label>Blink (<code>true</code>, <code>false</code>, or Jinja)</label>
            <textarea id="fBlink" rows="3">${esc(k.blink ?? false)}</textarea>
          </div>
        </div>

        <div class="subbox">
          <div class="row" style="justify-content:space-between; margin-bottom:6px">
            <b style="font-size:12.5px">Sub-Icons Row (${subIcons.length})</b>
            <button class="sm" id="btnAddSubIcon">+ Sub-Icon</button>
          </div>
          ${subIcons.map((si, i) => `
            <div class="row" style="margin-bottom:6px; flex-wrap:nowrap">
              <input data-sub-icon="${i}" value="${esc(si.icon || '')}" placeholder="mdi:fire" style="width:140px">
              <input data-sub-color="${i}" value="${esc(si.color || '')}" placeholder="#fb923c or Jinja" style="flex:1" class="mono">
              <button class="sm bad" data-del-sub="${i}">×</button>
            </div>
          `).join('') || '<span class="mut" style="font-size:12px">None (used for thermostat heat/cool/fan indicators, etc.)</span>'}
        </div>

        <div class="subbox">
          <div class="row" style="justify-content:space-between; margin-bottom:6px">
            <b style="font-size:12.5px">On Press Actions (${pressActs.length})</b>
            <button class="sm" id="btnAddPress">+ Action</button>
          </div>
          <div id="pressList">${renderActionRows('press', pressActs)}</div>
        </div>

        <div class="subbox">
          <div class="row" style="justify-content:space-between; margin-bottom:6px">
            <b style="font-size:12.5px">On Hold Actions (${holdActs.length})</b>
            <button class="sm" id="btnAddHold">+ Action</button>
          </div>
          <div id="holdList">${renderActionRows('hold', holdActs)}</div>
        </div>
      `;

      updateEvalStrip();
      $('btnClearKey').onclick = () => { setKeyObj(idx, null); renderInspector(); };

      const bindField = (id, field, parseBool = false) => {
        $(id).oninput = e => {
          let v = e.target.value;
          if (parseBool) {
            if (v.trim() === 'true') v = true;
            else if (v.trim() === 'false') v = false;
          }
          if (v === '' && (field === 'icon' || field === 'value')) delete k[field];
          else k[field] = v;
          setKeyObj(idx, k);
        };
      };
      bindField('fIcon', 'icon');
      bindField('fValue', 'value');
      bindField('fSeverity', 'severity');
      bindField('fBlink', 'blink', true);

      $('btnMdiPicker').onclick = async () => {
        state.mdiOpen = !state.mdiOpen;
        $('mdiPickerBox').style.display = state.mdiOpen ? 'block' : 'none';
        if (state.mdiOpen) await searchMdi('');
      };
      $('btnCloseMdi').onclick = () => { state.mdiOpen = false; $('mdiPickerBox').style.display = 'none'; };
      $('mdiQuery').oninput = e => searchMdi(e.target.value);

      $('btnAddSubIcon').onclick = () => {
        k.sub_icons = [...subIcons, { icon: 'mdi:circle', color: '#38bdf8' }];
        setKeyObj(idx, k);
        renderInspector();
      };
      body.querySelectorAll('[data-sub-icon]').forEach(el => {
        el.oninput = e => { k.sub_icons[+el.dataset.subIcon].icon = e.target.value; setKeyObj(idx, k); };
      });
      body.querySelectorAll('[data-sub-color]').forEach(el => {
        el.oninput = e => { k.sub_icons[+el.dataset.subColor].color = e.target.value; setKeyObj(idx, k); };
      });
      body.querySelectorAll('[data-del-sub]').forEach(el => {
        el.onclick = () => {
          k.sub_icons.splice(+el.dataset.delSub, 1);
          if (!k.sub_icons.length) delete k.sub_icons;
          setKeyObj(idx, k);
          renderInspector();
        };
      });

      const wireActions = (kind, field) => {
        const list = Array.isArray(k[field]) ? k[field] : [];
        $(kind === 'press' ? 'btnAddPress' : 'btnAddHold').onclick = () => {
          k[field] = [...list, { action: 'deck.toast', message: 'Tapped', seconds: 3 }];
          setKeyObj(idx, k);
          renderInspector();
        };
        body.querySelectorAll(`[data-act-kind="${kind}"]`).forEach(box => {
          const i = +box.dataset.actIdx;
          const act = list[i];
          box.querySelector('.act-type').onchange = e => {
            const t = e.target.value;
            if (t === 'deck.toast') list[i] = { action: t, message: '', seconds: 4 };
            else if (t === 'ha.call_service') list[i] = { action: t, service: 'homeassistant.toggle', target: { entity_id: '' } };
            else if (t === 'ha.adjust_climate') list[i] = { action: t, entity_id: 'climate.', label: 'Thermostat', mode: 'band', step: 1, timeout: 10 };
            else if (t === 'deck.page') list[i] = { action: t, page: 'next' };
            setKeyObj(idx, k);
            renderInspector();
          };
          box.querySelector('.act-del').onclick = () => {
            list.splice(i, 1);
            if (!list.length) delete k[field];
            setKeyObj(idx, k);
            renderInspector();
          };
          box.querySelectorAll('[data-af]').forEach(inp => {
            inp.oninput = e => {
              const af = inp.dataset.af;
              const val = e.target.value;
              if (af === 'target.entity_id') {
                act.target = act.target || {};
                act.target.entity_id = val;
              } else if (af === 'seconds' || af === 'step' || af === 'timeout') {
                act[af] = Number(val) || 0;
              } else {
                act[af] = val;
              }
              setKeyObj(idx, k);
            };
          });
        });
      };
      wireActions('press', 'on_press');
      wireActions('hold', 'on_hold');
      return;
    }

    if (state.selected.kind === 'infobar') {
      const bar = state.parsed.infobar = state.parsed.infobar || {};
      const leds = state.parsed.touch_leds = state.parsed.touch_leds || {};
      title.innerHTML = '<span>Lower Display (248×58 Infobar) &amp; Touch LEDs</span>';
      body.innerHTML = `
        <div class="eval-strip" id="evalStrip"></div>
        <div class="field">
          <label>Infobar Severity (<code>ok</code> / <code>warn</code> / <code>crit</code> / Jinja)</label>
          <textarea id="bSev" rows="6">${esc(bar.severity || 'ok')}</textarea>
        </div>
        <div class="field">
          <label>Center Text (literal or Jinja template)</label>
          <textarea id="bCenter" rows="8">${esc(bar.center || '')}</textarea>
        </div>
        <div class="field">
          <label>Touch LEDs Severity (<code>ok</code> / <code>warn</code> / <code>crit</code> / Jinja)</label>
          <textarea id="bLeds" rows="5">${esc(leds.severity || '')}</textarea>
        </div>
      `;
      updateEvalStrip();
      $('bSev').oninput = e => { bar.severity = e.target.value; syncParsedToYaml(); };
      $('bCenter').oninput = e => { bar.center = e.target.value; syncParsedToYaml(); };
      $('bLeds').oninput = e => { leds.severity = e.target.value; syncParsedToYaml(); };
      return;
    }

    if (state.selected.kind === 'settings') {
      const d = state.parsed.deck = state.parsed.deck || {};
      const h = state.parsed.homeassistant = state.parsed.homeassistant || {};
      title.innerHTML = '<span>Deck &amp; Home Assistant Settings</span>';
      body.innerHTML = `
        <div class="field">
          <label>Home Assistant URL (used directly by the reTerminal WebSocket)</label>
          <input id="sHaUrl" value="${esc(h.url || '')}" placeholder="https://home.example.com">
        </div>
        <div class="grid2">
          <div class="field"><label>Day Brightness (%)</label><input id="sBri" type="number" min="5" max="100" value="${esc(d.brightness ?? 80)}"></div>
          <div class="field"><label>Night Brightness (%)</label><input id="sNBri" type="number" min="1" max="100" value="${esc(d.night_brightness ?? 12)}"></div>
          <div class="field"><label>Night Touch-Wake Brightness (%)</label><input id="sWBri" type="number" min="5" max="100" value="${esc(d.wake_brightness ?? 55)}"></div>
          <div class="field"><label>Critical Alert Brightness (%)</label><input id="sCBri" type="number" min="10" max="100" value="${esc(d.crit_brightness ?? 75)}"></div>
          <div class="field"><label>Hold Threshold (ms)</label><input id="sHold" type="number" min="200" max="3000" value="${esc(d.hold_ms ?? 650)}"></div>
          <div class="field"><label>HA Stale Timeout (s)</label><input id="sStale" type="number" min="8" max="60" value="${esc(h.stale_timeout_seconds ?? 15)}"></div>
        </div>
        <div class="field">
          <label>Night Mode Condition (Jinja returning true/false)</label>
          <textarea id="sNight" rows="4">${esc(d.night_mode || '')}</textarea>
        </div>
      `;
      $('sHaUrl').oninput = e => { h.url = e.target.value; syncParsedToYaml(); };
      $('sBri').oninput = e => { d.brightness = Number(e.target.value); syncParsedToYaml(); };
      $('sNBri').oninput = e => { d.night_brightness = Number(e.target.value); syncParsedToYaml(); };
      $('sWBri').oninput = e => { d.wake_brightness = Number(e.target.value); syncParsedToYaml(); };
      $('sCBri').oninput = e => { d.crit_brightness = Number(e.target.value); syncParsedToYaml(); };
      $('sHold').oninput = e => { d.hold_ms = Number(e.target.value); syncParsedToYaml(); };
      $('sStale').oninput = e => { h.stale_timeout_seconds = Number(e.target.value); syncParsedToYaml(); };
      $('sNight').oninput = e => { d.night_mode = e.target.value; syncParsedToYaml(); };
    }
  }

  function renderActionRows(kind, acts) {
    if (!acts.length) return '<span class="mut" style="font-size:12px">No actions configured.</span>';
    return acts.map((a, i) => {
      const t = a.action || 'deck.toast';
      let fields = '';
      if (t === 'deck.toast') {
        fields = `<textarea data-af="message" rows="2" placeholder="Toast message or Jinja">${esc(a.message || '')}</textarea>`;
      } else if (t === 'ha.call_service') {
        fields = `<div class="grid2" style="margin-top:6px">
          <input data-af="service" value="${esc(a.service || '')}" placeholder="domain.service (e.g. button.press)">
          <input data-af="target.entity_id" list="haEntityList" value="${esc(a.target?.entity_id || '')}" placeholder="entity_id">
        </div>
        <input data-af="toast" value="${esc(a.toast || '')}" placeholder="Optional confirmation toast" style="margin-top:6px; width:100%">`;
      } else if (t === 'ha.adjust_climate') {
        fields = `<div class="grid2" style="margin-top:6px">
          <input data-af="entity_id" list="haEntityList" value="${esc(a.entity_id || '')}" placeholder="climate.upstairs">
          <input data-af="label" value="${esc(a.label || '')}" placeholder="Label (Upstairs)">
        </div>`;
      } else {
        fields = `<div class="mut mono" style="font-size:11.5px; margin-top:4px">${esc(JSON.stringify(a))}</div>`;
      }
      return `<div style="border-top:1px solid var(--border); padding-top:8px; margin-top:8px" data-act-kind="${kind}" data-act-idx="${i}">
        <div class="row" style="justify-content:space-between; margin-bottom:4px">
          <select class="act-type">
            <option value="deck.toast" ${t === 'deck.toast' ? 'selected' : ''}>deck.toast (show message)</option>
            <option value="ha.call_service" ${t === 'ha.call_service' ? 'selected' : ''}>ha.call_service</option>
            <option value="ha.adjust_climate" ${t === 'ha.adjust_climate' ? 'selected' : ''}>ha.adjust_climate</option>
            <option value="deck.page" ${t === 'deck.page' ? 'selected' : ''}>deck.page</option>
          </select>
          <button class="sm bad act-del">Remove</button>
        </div>
        ${fields}
      </div>`;
    }).join('');
  }

  async function searchMdi(q) {
    try {
      const res = await api(`api/mdi/search?q=${encodeURIComponent(q)}`);
      const grid = $('mdiGrid');
      if (!grid) return;
      grid.innerHTML = res.icons.map(name => `
        <div class="mdi-item" data-mdi="${esc(name)}" title="${esc(name)}">
          <img src="api/mdi/icon?name=${encodeURIComponent(name)}" alt="">
          <span>${esc(name.replace(/^mdi:/, ''))}</span>
        </div>
      `).join('');
      grid.querySelectorAll('.mdi-item').forEach(el => {
        el.onclick = () => {
          const inp = $('fIcon');
          if (inp) {
            inp.value = el.dataset.mdi;
            inp.dispatchEvent(new Event('input'));
          }
          state.mdiOpen = false;
          $('mdiPickerBox').style.display = 'none';
        };
      });
    } catch (_) {}
  }

  function renderAgentsTable() {
    const body = $('agentsBody');
    const ov = state.overview;
    if (!ov) return;
    if (!ov.agents.length) {
      body.innerHTML = '<tr><td colspan="7" class="mut">No Stream Deck devices paired yet. Generate an install command below.</td></tr>';
      return;
    }
    const decksById = Object.fromEntries(ov.decks.map(d => [d.id, d]));
    body.innerHTML = ov.agents.map(a => {
      const d = decksById[a.deck_id];
      const cfgMatch = d && a.config_hash && a.config_hash === d.config_hash;
      const pkgMatch = a.package_sha256 && a.package_sha256 === ov.package.package_sha256;
      const h = a.health || {};
      return `<tr>
        <td>
          <div><span class="dot ${a.online ? 'ok' : 'bad'}"></span> <b>${esc(a.name)}</b></div>
          <div class="mut" style="font-size:11.5px">${esc(a.hostname || a.id)} · ${esc(a.ip || '—')}</div>
        </td>
        <td>
          <select class="agent-deck" data-aid="${esc(a.id)}">
            ${ov.decks.map(dk => `<option value="${esc(dk.id)}" ${dk.id === a.deck_id ? 'selected' : ''}>${esc(dk.id)}</option>`).join('')}
          </select>
        </td>
        <td class="mono" style="font-size:12px">
          ${h.deck_connected ? '<span class="pill ok">Neo USB OK</span>' : '<span class="pill bad">No USB</span>'}
          <div class="mut" style="margin-top:3px">${esc(a.deck_serial || '—')}</div>
        </td>
        <td>
          ${h.ha_live ? `<span class="pill ok">Live (${h.ha_entities ?? '?'} ents)</span>` : `<span class="pill warn">${esc(h.ha_disconnect_reason || 'Offline')}</span>`}
        </td>
        <td>
          <span class="pill ${pkgMatch ? 'ok' : 'warn'}">v${esc(a.code_version || '?')}</span>
        </td>
        <td>
          <span class="pill ${cfgMatch ? 'ok' : 'warn'}">${cfgMatch ? 'Synced' : 'Out of sync'}</span>
        </td>
        <td>
          <div class="row">
            <button class="sm" data-cmd="config_updated" data-aid="${esc(a.id)}">Sync</button>
            <button class="sm" data-cmd="code_updated" data-aid="${esc(a.id)}">Update</button>
            <button class="sm" data-cmd="restart" data-aid="${esc(a.id)}">Restart</button>
            <button class="sm bad" data-del-agent="${esc(a.id)}">Revoke</button>
          </div>
        </td>
      </tr>`;
    }).join('');

    body.querySelectorAll('.agent-deck').forEach(sel => {
      sel.onchange = async () => {
        try {
          await api(`api/agents/${encodeURIComponent(sel.dataset.aid)}`, { method: 'PATCH', body: { deck_id: sel.value } });
          toast(`Assigned to ${sel.value}.yaml & pushed`);
          loadOverview();
        } catch (e) { toast(e.message); }
      };
    });
    body.querySelectorAll('[data-cmd]').forEach(btn => {
      btn.onclick = async () => {
        try {
          const r = await api(`api/agents/${encodeURIComponent(btn.dataset.aid)}/command`, { body: { command: btn.dataset.cmd } });
          toast(r.delivered ? `Sent ${btn.dataset.cmd}` : 'Queued (device offline)');
        } catch (e) { toast(e.message); }
      };
    });
    body.querySelectorAll('[data-del-agent]').forEach(btn => {
      btn.onclick = async () => {
        if (!confirm('Revoke this agent token?')) return;
        try {
          await api(`api/agents/${encodeURIComponent(btn.dataset.delAgent)}`, { method: 'DELETE' });
          toast('Agent revoked');
          loadOverview();
        } catch (e) { toast(e.message); }
      };
    });
  }

  async function saveDeck() {
    if (state.activeTab === 'yaml') {
      state.yaml = $('yamlArea').value;
    }
    try {
      const saved = await api(`api/decks/${encodeURIComponent(state.deckId)}`, {
        method: 'PUT',
        body: { yaml: state.yaml },
      });
      state.yaml = saved.yaml;
      state.parsed = saved.parsed;
      state.savedHash = saved.config_hash;
      state.history = saved.history || [];
      setDirty(false);
      showErr('');
      toast(`Saved ${saved.id}.yaml · pushed to ${saved.pushed_agents} device(s)`);
      await loadOverview();
      await refreshPreview();
    } catch (e) {
      showErr(e.message);
      toast(`Save failed: ${e.message}`);
    }
  }

  async function loadEntityAutocomplete() {
    try {
      const res = await api('api/ha/entities');
      $('haEntityList').innerHTML = (res.entities || [])
        .map(e => `<option value="${esc(e.entity_id)}">${esc(e.name)} (${esc(e.state)})</option>`).join('');
    } catch (_) {}
  }

  // Event bindings
  document.querySelectorAll('.tab').forEach(b => b.onclick = () => switchTab(b.dataset.tab));
  $('btnSave').onclick = saveDeck;
  $('deckSelect').onchange = e => loadDeck(e.target.value);
  $('btnNewDeck').onclick = async () => {
    const id = prompt('New deck ID (lowercase letters, numbers, hyphens):');
    if (!id) return;
    try {
      await api('api/decks', { body: { id, clone_from: state.deckId } });
      await loadOverview();
      await loadDeck(id);
      toast(`Created ${id}.yaml`);
    } catch (e) { toast(e.message); }
  };
  $('neoBar').onclick = () => {
    state.selected = { kind: 'infobar' };
    renderNeoChassis();
    renderInspector();
  };
  $('btnDeckSettings').onclick = () => {
    state.selected = { kind: 'settings' };
    renderNeoChassis();
    renderInspector();
  };
  $('btnNightToggle').onclick = () => {
    state.nightMode = state.nightMode === null ? true : (state.nightMode === true ? false : null);
    refreshPreview();
  };
  $('btnRefreshPreview').onclick = () => refreshPreview();
  $('yamlArea').oninput = () => {
    state.yaml = $('yamlArea').value;
    setDirty(true);
  };
  $('btnValidateYaml').onclick = async () => {
    state.yaml = $('yamlArea').value;
    await parseCurrentYamlAndRender();
    if (!$('errBanner').textContent) toast('YAML valid — preview updated');
  };
  $('historySelect').onchange = e => { $('btnRestoreRev').disabled = !e.target.value; };
  $('btnRestoreRev').onclick = async () => {
    const rev = $('historySelect').value;
    if (!rev || !confirm(`Restore ${rev}?`)) return;
    try {
      await api(`api/decks/${encodeURIComponent(state.deckId)}/restore`, { body: { revision: rev } });
      await loadDeck(state.deckId);
      await loadOverview();
      toast('Revision restored & pushed');
    } catch (e) { toast(e.message); }
  };
  $('btnRefreshDevices').onclick = loadOverview;
  $('btnGenPair').onclick = async () => {
    try {
      const res = await api('api/agents/pair', {
        body: { deck_id: $('pairDeck').value, name: $('pairName').value },
      });
      $('pairCmd').textContent = res.install_command;
      $('pairExpires').textContent = `Code ${res.code} expires in 15 min`;
      $('pairResult').style.display = 'block';
      toast('Install command generated');
    } catch (e) { toast(e.message); }
  };
  $('btnCopyPair').onclick = () => {
    navigator.clipboard?.writeText($('pairCmd').textContent || '');
    toast('Copied to clipboard');
  };

  // Init
  (async () => {
    try {
      await loadOverview();
      await loadDeck(state.deckId);
      loadEntityAutocomplete();
      setInterval(() => {
        if (state.activeTab === 'devices') loadOverview();
      }, 10000);
    } catch (e) {
      showErr(e.message);
    }
  })();
})();
