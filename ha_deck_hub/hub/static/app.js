(() => {
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const isTpl = (v) => typeof v === 'string' && (v.includes('{{') || v.includes('{%'));

  const SEV_COLORS = {
    off: '#64748b', ok: '#22c55e', warn: '#eab308', crit: '#ef4444',
    info: '#38bdf8', heat: '#fb923c', active: '#2dd4bf',
  };
  const SEVERITIES = [
    { id: 'off', label: 'Off' },
    { id: 'ok', label: 'OK' },
    { id: 'warn', label: 'Warn' },
    { id: 'crit', label: 'Crit' },
    { id: 'info', label: 'Info' },
    { id: 'heat', label: 'Heat' },
    { id: 'active', label: 'Active' },
  ];
  const OPERATORS = [
    { id: 'eq', label: 'is', needsVal: true },
    { id: 'ne', label: 'is not', needsVal: true },
    { id: 'in', label: 'is one of', needsVal: true },
    { id: 'not_in', label: 'is not one of', needsVal: true },
    { id: 'contains', label: 'contains', needsVal: true },
    { id: 'gt', label: '>', needsVal: true },
    { id: 'gte', label: '>=', needsVal: true },
    { id: 'lt', label: '<', needsVal: true },
    { id: 'lte', label: '<=', needsVal: true },
    { id: 'available', label: 'is available', needsVal: false },
    { id: 'unavailable', label: 'is unavailable', needsVal: false },
    { id: 'summary_is', label: 'summary status is', needsVal: true, summary: true },
  ];
  const SWATCHES = ['#fb923c', '#38bdf8', '#22c55e', '#eab308', '#ef4444', '#2dd4bf', '#526075', '#ffffff', '#000000'];
  const UNAVAIL = new Set(['unavailable', 'unknown', 'none', '']);
  const POS_NAMES = ['Top 1', 'Top 2', 'Top 3', 'Top 4', 'Bottom 1', 'Bottom 2', 'Bottom 3', 'Bottom 4'];

  const state = {
    overview: null,
    deckId: 'main',
    yaml: '',
    parsed: null,
    savedHash: '',
    history: [],
    dirty: false,
    activeTab: 'visual',
    pageIndex: 0,
    nightMode: null,
    selected: { kind: 'key', index: 0 },
    keyTab: 'display', // display | rules | indicators | actions
    openItem: null,    // single expanded accordion row key (e.g. 'rule:0', 'sub:1', 'act:press:0', 'bar:2')
    preview: null,
    clipboardKey: null,
    entities: [],
    entityMap: {},
    services: [],
    serviceMap: {},
    expandedTpl: {},
  };

  let previewTimer = null;
  let dumpTimer = null;
  let dumpSeq = 0;

  async function api(path, opts = {}) {
    const res = await fetch(path, {
      method: opts.method || (opts.body ? 'POST' : 'GET'),
      headers: opts.body ? { 'Content-Type': 'application/json' } : {},
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch (_) {}
    if (!res.ok) throw new Error((data && (data.error || data.message)) || text || `HTTP ${res.status}`);
    return data;
  }

  function toast(msg, ms = 2600) {
    const el = $('toast');
    el.textContent = msg;
    el.style.display = 'block';
    clearTimeout(toast._t);
    toast._t = setTimeout(() => { el.style.display = 'none'; }, ms);
  }

  function showErr(msg) {
    const el = $('errBanner');
    el.textContent = msg || '';
    el.style.display = msg ? 'block' : 'none';
  }

  function setDirty(v) {
    state.dirty = v;
    $('dirtyPill').style.display = v ? 'inline-flex' : 'none';
  }

  function switchTab(tab) {
    state.activeTab = tab;
    document.querySelectorAll('.tab').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
    $('tab-visual').style.display = tab === 'visual' ? '' : 'none';
    $('tab-yaml').style.display = tab === 'yaml' ? '' : 'none';
    $('tab-devices').style.display = tab === 'devices' ? '' : 'none';
    if (tab === 'yaml') $('yamlArea').value = state.yaml;
    else if (tab === 'visual') parseCurrentYamlAndRender();
    else if (tab === 'devices') loadOverview();
  }

  // ==================== Condition Evaluation & Plain-English Descriptions ====================
  function entityName(eid) {
    if (!eid) return 'No entity';
    const e = state.entityMap[eid];
    return e?.name || eid;
  }

  function evalConditionLocal(cond) {
    if (!cond || typeof cond !== 'object') return false;
    if (Array.isArray(cond.conditions)) {
      const sub = cond.conditions.filter(c => c && typeof c === 'object');
      if (!sub.length) return false;
      return cond.match === 'any' ? sub.some(evalConditionLocal) : sub.every(evalConditionLocal);
    }
    const eid = String(cond.entity || '').trim();
    if (!eid) return false;
    const ent = state.entityMap[eid];
    const op = String(cond.op || 'eq').toLowerCase();
    const isAvail = Boolean(ent && !UNAVAIL.has(String(ent.state ?? '').trim().toLowerCase()));
    if (op === 'available') return isAvail;
    if (op === 'unavailable') return !isAvail;
    if (op === 'summary_is') {
      if (!isAvail) return String(cond.value || '').toLowerCase() === 'warn';
      return String(ent.state || '').split('|')[0].trim().toLowerCase() === String(cond.value || '').toLowerCase();
    }
    if (!ent) return op === 'ne';
    const actual = cond.attribute ? (ent.attr_values?.[cond.attribute] ?? '') : String(ent.state ?? '');
    const actualS = String(actual).trim().toLowerCase();
    const expS = String(cond.value ?? '').trim().toLowerCase();
    if (op === 'eq') return actualS === expS || (actualS !== '' && expS !== '' && !isNaN(Number(actualS)) && !isNaN(Number(expS)) && Number(actualS) === Number(expS));
    if (op === 'ne') return !(actualS === expS || (actualS !== '' && expS !== '' && !isNaN(Number(actualS)) && !isNaN(Number(expS)) && Number(actualS) === Number(expS)));
    if (op === 'in') return expS.split(',').map(x => x.trim()).filter(Boolean).includes(actualS);
    if (op === 'not_in') return !expS.split(',').map(x => x.trim()).filter(Boolean).includes(actualS);
    if (op === 'contains') return actualS.includes(expS);
    const fa = Number(actualS), fe = Number(expS);
    if (actualS === '' || expS === '' || isNaN(fa) || isNaN(fe)) return false;
    if (op === 'gt') return fa > fe;
    if (op === 'gte') return fa >= fe;
    if (op === 'lt') return fa < fe;
    if (op === 'lte') return fa <= fe;
    return false;
  }

  function describeCondition(cond) {
    if (!cond || typeof cond !== 'object') return 'Always';
    if (Array.isArray(cond.conditions)) {
      const list = cond.conditions.filter(c => c && typeof c === 'object');
      if (!list.length) return 'No conditions';
      if (list.length === 1) return describeCondition(list[0]);
      const word = cond.match === 'any' ? 'Any' : 'All';
      if (list.length <= 2) return list.map(describeCondition).join(cond.match === 'any' ? ' OR ' : ' AND ');
      return `${word} of ${list.length}: ${describeCondition(list[0])}, …`;
    }
    const name = entityName(cond.entity);
    const target = cond.attribute ? `${name} · ${cond.attribute}` : name;
    const opObj = OPERATORS.find(o => o.id === (cond.op || 'eq')) || OPERATORS[0];
    if (!opObj.needsVal) return `${target} ${opObj.label}`;
    return `${target} ${opObj.label} ${cond.value ?? ''}`;
  }

  // ==================== Searchable Modal Pickers ====================
  function closeModal() { $('pickerModal').classList.remove('open'); }
  $('modalClose').onclick = closeModal;
  $('pickerModal').onclick = (e) => { if (e.target === $('pickerModal')) closeModal(); };

  function openIconPicker(currentIcon, onSelect) {
    $('modalTitle').textContent = 'Choose Icon';
    $('modalQuery').placeholder = 'Search 7,000+ Material Design Icons…';
    $('modalQuery').value = '';
    $('modalChips').innerHTML = [
      { label: 'Popular', q: '' }, { label: 'Climate', q: 'therm' }, { label: 'Lights', q: 'light' },
      { label: 'Locks', q: 'lock' }, { label: 'Car', q: 'car' }, { label: 'Water', q: 'water' },
      { label: 'Alerts', q: 'alert' }, { label: 'Clear', clear: true },
    ].map(c => `<button class="chip" data-q="${esc(c.q ?? '')}" data-clear="${c.clear ? '1' : ''}">${esc(c.label)}</button>`).join('');

    const runSearch = async (q) => {
      try {
        const res = await api(`api/mdi/search?q=${encodeURIComponent(q)}`);
        const body = $('modalBody');
        if (!res.icons.length) { body.innerHTML = '<div class="mut">No matching icons.</div>'; return; }
        body.innerHTML = `<div class="mdi-grid">${res.icons.map(name => `
          <div class="mdi-item" data-val="${esc(name)}" title="${esc(name)}">
            <img src="api/mdi/icon?name=${encodeURIComponent(name)}" alt="">
            <span>${esc(name.replace(/^mdi:/, ''))}</span>
          </div>
        `).join('')}</div>`;
        body.querySelectorAll('.mdi-item').forEach(el => {
          el.onclick = () => { onSelect(el.dataset.val); closeModal(); };
        });
      } catch (e) { $('modalBody').innerHTML = `<div class="err">${esc(e.message)}</div>`; }
    };

    $('modalChips').querySelectorAll('.chip').forEach(ch => {
      ch.onclick = () => {
        if (ch.dataset.clear) { onSelect(''); closeModal(); return; }
        $('modalQuery').value = ch.dataset.q;
        runSearch(ch.dataset.q);
      };
    });
    let t = null;
    $('modalQuery').oninput = (e) => { clearTimeout(t); t = setTimeout(() => runSearch(e.target.value), 120); };
    $('pickerModal').classList.add('open');
    $('modalQuery').focus();
    runSearch('');
  }

  function openEntityPicker(currentEntity, opts = {}) {
    const onSelect = opts.onSelect || (() => {});
    let domain = opts.domainFilter || '';
    $('modalTitle').textContent = opts.title || 'Choose Entity';
    $('modalQuery').placeholder = 'Search by name or entity ID…';
    $('modalQuery').value = '';

    const domains = ['', 'sensor', 'binary_sensor', 'climate', 'light', 'switch', 'lock', 'button', 'input_select', 'script', 'scene', 'sun'];
    const renderChips = () => {
      $('modalChips').innerHTML = domains.map(d =>
        `<button class="chip ${domain === d ? 'active' : ''}" data-dom="${esc(d)}">${d || 'All'}</button>`
      ).join('') + (currentEntity ? `<button class="chip" data-clear="1">Clear</button>` : '');
      $('modalChips').querySelectorAll('.chip').forEach(ch => {
        ch.onclick = () => {
          if (ch.dataset.clear) { onSelect(''); closeModal(); return; }
          domain = ch.dataset.dom;
          renderChips(); renderList();
        };
      });
    };
    const renderList = () => {
      const q = $('modalQuery').value.trim().toLowerCase();
      const filtered = state.entities.filter(e => {
        if (domain && e.domain !== domain) return false;
        if (q && !e.entity_id.toLowerCase().includes(q) && !e.name.toLowerCase().includes(q)) return false;
        return true;
      }).slice(0, 100);
      const body = $('modalBody');
      if (!filtered.length) { body.innerHTML = '<div class="mut">No matching entities.</div>'; return; }
      body.innerHTML = `<div class="pick-list">${filtered.map(e => `
        <button class="pick-item" data-eid="${esc(e.entity_id)}">
          <div style="min-width:0">
            <div style="font-weight:600; color:var(--text)">${esc(e.name || e.entity_id)}</div>
            <div class="mut mono" style="font-size:11px">${esc(e.entity_id)}</div>
          </div>
          <span class="pill" style="max-width:140px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap">${esc(e.state)}</span>
        </button>
      `).join('')}</div>`;
      body.querySelectorAll('.pick-item').forEach(el => {
        el.onclick = () => { onSelect(el.dataset.eid); closeModal(); };
      });
    };
    renderChips(); renderList();
    $('modalQuery').oninput = renderList;
    $('pickerModal').classList.add('open');
    $('modalQuery').focus();
  }

  function openServicePicker(currentService, onSelect) {
    let domain = '';
    $('modalTitle').textContent = 'Choose Service';
    $('modalQuery').placeholder = 'Search Home Assistant services…';
    $('modalQuery').value = '';
    const domains = ['', 'homeassistant', 'light', 'switch', 'lock', 'button', 'input_button', 'climate', 'script', 'scene'];
    const renderChips = () => {
      $('modalChips').innerHTML = domains.map(d =>
        `<button class="chip ${domain === d ? 'active' : ''}" data-dom="${esc(d)}">${d || 'All'}</button>`
      ).join('');
      $('modalChips').querySelectorAll('.chip').forEach(ch => {
        ch.onclick = () => { domain = ch.dataset.dom; renderChips(); renderList(); };
      });
    };
    const renderList = () => {
      const q = $('modalQuery').value.trim().toLowerCase();
      const filtered = state.services.filter(s => {
        if (domain && s.domain !== domain) return false;
        if (q && !s.service.toLowerCase().includes(q) && !s.name.toLowerCase().includes(q) && !s.description.toLowerCase().includes(q)) return false;
        return true;
      }).slice(0, 100);
      const body = $('modalBody');
      if (!filtered.length) { body.innerHTML = '<div class="mut">No matching services.</div>'; return; }
      body.innerHTML = `<div class="pick-list">${filtered.map(s => `
        <button class="pick-item" data-svc="${esc(s.service)}">
          <div style="min-width:0">
            <div class="mono" style="font-weight:600; color:var(--text)">${esc(s.service)}</div>
            ${s.description ? `<div class="mut" style="font-size:11.5px">${esc(s.description)}</div>` : ''}
          </div>
        </button>
      `).join('')}</div>`;
      body.querySelectorAll('.pick-item').forEach(el => {
        el.onclick = () => { onSelect(el.dataset.svc); closeModal(); };
      });
    };
    renderChips(); renderList();
    $('modalQuery').oninput = renderList;
    $('pickerModal').classList.add('open');
    $('modalQuery').focus();
  }

  // ==================== Compact Reusable Widgets ====================
  function entityBtnHtml(eid, placeholder = 'Choose entity…', dataAttr = '') {
    const e = eid ? state.entityMap[eid] : null;
    if (!eid) return `<button type="button" class="picker-btn" ${dataAttr}><span class="mut">${esc(placeholder)}</span><span class="mut">▾</span></button>`;
    return `<button type="button" class="picker-btn" ${dataAttr} title="${esc(eid)}">
      <div style="min-width:0; flex:1">
        <div class="p-name">${esc(e?.name || eid)}</div>
        <span class="p-id mono">${esc(eid)}</span>
      </div>
      ${e ? `<span class="p-live">${esc(e.state)}</span>` : ''}
    </button>`;
  }

  function serviceBtnHtml(svc, dataAttr = '') {
    const s = svc ? state.serviceMap[svc] : null;
    if (!svc) return `<button type="button" class="picker-btn" ${dataAttr}><span class="mut">Choose service…</span><span class="mut">▾</span></button>`;
    return `<button type="button" class="picker-btn" ${dataAttr}>
      <div style="min-width:0; flex:1">
        <div class="p-name mono">${esc(svc)}</div>
        ${s?.description ? `<span class="p-id">${esc(s.description)}</span>` : ''}
      </div>
    </button>`;
  }

  function iconBtnHtml(iconName, dataAttr = '', placeholder = 'Choose icon', iconColor = '') {
    const clean = iconName && !isTpl(iconName) ? iconName : '';
    const colQ = iconColor && /^#[0-9a-fA-F]{6}$/.test(iconColor) ? `&color=${encodeURIComponent(iconColor)}` : '';
    return `<button type="button" class="icon-pick" ${dataAttr}>
      ${clean ? `<img src="api/mdi/icon?name=${encodeURIComponent(clean)}${colQ}" alt="">` : `<span style="width:26px;height:26px;border-radius:5px;background:var(--surface2);display:inline-flex;align-items:center;justify-content:center;color:var(--dim)">+</span>`}
      <span>${esc(clean ? clean.replace(/^mdi:/, '') : placeholder)}</span>
    </button>`;
  }

  function sevDotsHtml(currentSev, dataAttr = '') {
    const cur = String(currentSev || 'off').toLowerCase();
    return `<div class="sev-dots" ${dataAttr}>${SEVERITIES.map(s =>
      `<button type="button" class="sdot ${cur === s.id ? 'on' : ''}" data-sev="${s.id}"><i></i>${s.label}</button>`
    ).join('')}</div>`;
  }

  function colorPickerHtml(value, fallback, dataPrefix) {
    const hex = /^#[0-9a-fA-F]{6}$/.test(value || '') ? value : fallback;
    return `<div class="row nowrap" style="gap:6px">
      <input type="color" value="${esc(hex)}" ${dataPrefix}-color>
      <div class="swatches">${SWATCHES.map(c =>
        `<button type="button" class="sw" style="background:${c}" data-sw="${c}" ${dataPrefix}-sw title="${c}"></button>`
      ).join('')}</div>
    </div>`;
  }

  function tplNoteHtml(tplKey, label, rawVal) {
    const open = Boolean(state.expandedTpl[tplKey]);
    return `
      <div class="tpl-note">
        <span>${esc(label)}</span>
        <div class="row" style="gap:5px">
          <button type="button" class="sm ghost" data-tpl-toggle="${esc(tplKey)}">${open ? 'Hide' : 'Edit'}</button>
          <button type="button" class="sm" data-tpl-visual="${esc(tplKey)}">Use Visual…</button>
        </div>
      </div>
      ${open ? `<textarea class="mono" rows="4" style="width:100%; margin-top:6px" data-tpl-edit="${esc(tplKey)}">${esc(rawVal ?? '')}</textarea>` : ''}
    `;
  }

  // ==================== Condition Builder (Shown Inside Expanded Row Only) ====================
  function normalizeCondGroup(cond) {
    if (!cond || typeof cond !== 'object') return { match: 'all', conditions: [{ entity: '', op: 'eq', value: 'on' }] };
    if (Array.isArray(cond.conditions)) {
      return { match: cond.match === 'any' ? 'any' : 'all', conditions: cond.conditions.length ? cond.conditions : [{ entity: '', op: 'eq', value: 'on' }] };
    }
    return { match: 'all', conditions: [cond] };
  }

  function simplifyCondGroup(grp) {
    const list = (grp.conditions || []).filter(c => c && typeof c === 'object');
    if (list.length === 1 && !Array.isArray(list[0].conditions)) return list[0];
    return { match: grp.match === 'any' ? 'any' : 'all', conditions: list };
  }

  function valueOptionsFor(ent, attr, op) {
    if (!ent || (op !== 'eq' && op !== 'ne')) return [];
    return attr ? (ent.attr_options?.[attr] || []) : (ent.options || []);
  }

  function renderConditionGroupHtml(cond, prefix, depth = 0) {
    const grp = normalizeCondGroup(cond);
    return `
      <div class="row between" style="margin-bottom:8px">
        <div class="row" style="gap:6px">
          ${grp.conditions.length > 1 ? `
            <select data-cg-match="${prefix}" style="padding:3px 8px; font-size:12px">
              <option value="all" ${grp.match === 'all' ? 'selected' : ''}>Match ALL (AND)</option>
              <option value="any" ${grp.match === 'any' ? 'selected' : ''}>Match ANY (OR)</option>
            </select>
          ` : `<span class="mut" style="font-size:12px; font-weight:600">${depth === 0 ? 'Condition' : 'Sub-group'}</span>`}
        </div>
        <div class="row" style="gap:4px">
          <button type="button" class="sm ghost" data-cg-add="${prefix}">+ Condition</button>
          ${depth < 1 ? `<button type="button" class="sm ghost" data-cg-addgrp="${prefix}">+ Group</button>` : ''}
        </div>
      </div>
      <div class="cond-list">
        ${grp.conditions.map((c, ci) => {
          if (Array.isArray(c.conditions)) {
            return `<div class="cond-sub">
              <div class="row between" style="margin-bottom:4px">
                <span class="mut" style="font-size:11px; font-weight:600">Nested group</span>
                <button type="button" class="sm ghost" data-cg-del="${prefix}:${ci}" ${grp.conditions.length <= 1 ? 'disabled' : ''}>Remove</button>
              </div>
              ${renderConditionGroupHtml(c, `${prefix}_g${ci}`, depth + 1)}
            </div>`;
          }
          const e = c.entity ? state.entityMap[c.entity] : null;
          const attrs = e?.attrs || [];
          const op = c.op || 'eq';
          const opObj = OPERATORS.find(o => o.id === op) || OPERATORS[0];
          const curLive = e ? (c.attribute ? (e.attr_values?.[c.attribute] ?? '') : e.state) : '';
          const smartOpts = valueOptionsFor(e, c.attribute, op);
          const curValStr = String(c.value ?? '');
          const valInOpts = smartOpts.length > 0 && (curValStr === '' || smartOpts.includes(curValStr));
          let valHtml = '';
          if (!opObj.needsVal) {
            valHtml = `<span class="mut" style="font-size:12px; padding:6px 4px; display:block">—</span>`;
          } else if (opObj.summary) {
            valHtml = `<select data-cg-val="${prefix}:${ci}">
              <option value="crit" ${curValStr === 'crit' ? 'selected' : ''}>Critical</option>
              <option value="warn" ${curValStr === 'warn' ? 'selected' : ''}>Warning</option>
              <option value="ok" ${curValStr === 'ok' ? 'selected' : ''}>OK</option>
            </select>`;
          } else if (valInOpts) {
            valHtml = `<select data-cg-val="${prefix}:${ci}" data-cg-smart="1">
              ${smartOpts.map(o => `<option value="${esc(o)}" ${curValStr === o ? 'selected' : ''}>${esc(o)}</option>`).join('')}
              <option value="__custom__">Custom value…</option>
            </select>`;
          } else {
            const ph = op === 'in' || op === 'not_in' ? 'a, b' : (curLive ? `now: ${curLive}` : 'Value');
            valHtml = `<input data-cg-val="${prefix}:${ci}" value="${esc(curValStr)}" placeholder="${esc(ph)}">`;
          }
          const yes = evalConditionLocal(c);
          return `<div class="cond-item ${yes ? 'yes' : ''}">
            <div class="cond-top">
              ${entityBtnHtml(c.entity, 'Choose entity…', `data-cg-ent="${prefix}:${ci}"`)}
              ${grp.conditions.length > 1 ? `<button type="button" class="icon-only ghost" data-cg-del="${prefix}:${ci}" title="Remove">×</button>` : ''}
            </div>
            <div class="cond-controls">
              <select data-cg-attr="${prefix}:${ci}" title="State or attribute">
                <option value="">State${e ? ` (${esc(String(e.state).slice(0, 14))})` : ''}</option>
                ${attrs.map(a => {
                  const av = e?.attr_values?.[a];
                  return `<option value="${esc(a)}" ${c.attribute === a ? 'selected' : ''}>${esc(av ? `${a} (${av.slice(0, 12)})` : a)}</option>`;
                }).join('')}
                ${c.attribute && !attrs.includes(c.attribute) ? `<option value="${esc(c.attribute)}" selected>${esc(c.attribute)}</option>` : ''}
              </select>
              <select data-cg-op="${prefix}:${ci}">
                ${OPERATORS.map(o => `<option value="${o.id}" ${op === o.id ? 'selected' : ''}>${esc(o.label)}</option>`).join('')}
              </select>
              <div>${valHtml}</div>
            </div>
          </div>`;
        }).join('')}
      </div>
    `;
  }

  function wireConditionGroup(container, prefix, getCond, setCond, rerender) {
    const matchSel = container.querySelector(`[data-cg-match="${prefix}"]`);
    if (matchSel) matchSel.onchange = (e) => {
      const g = normalizeCondGroup(getCond()); g.match = e.target.value;
      setCond(simplifyCondGroup(g)); rerender();
    };
    const addBtn = container.querySelector(`[data-cg-add="${prefix}"]`);
    if (addBtn) addBtn.onclick = () => {
      const g = normalizeCondGroup(getCond()); g.conditions.push({ entity: '', op: 'eq', value: 'on' });
      setCond(simplifyCondGroup(g)); rerender();
    };
    const addGrp = container.querySelector(`[data-cg-addgrp="${prefix}"]`);
    if (addGrp) addGrp.onclick = () => {
      const g = normalizeCondGroup(getCond());
      g.conditions.push({ match: 'all', conditions: [{ entity: '', op: 'eq', value: 'on' }, { entity: '', op: 'eq', value: 'on' }] });
      setCond(simplifyCondGroup(g)); rerender();
    };
    normalizeCondGroup(getCond()).conditions.forEach((c, ci) => {
      if (Array.isArray(c.conditions)) {
        wireConditionGroup(container, `${prefix}_g${ci}`,
          () => normalizeCondGroup(getCond()).conditions[ci],
          (nc) => { const g = normalizeCondGroup(getCond()); g.conditions[ci] = normalizeCondGroup(nc); setCond(simplifyCondGroup(g)); },
          rerender);
      }
    });
    const own = (attr, full) => {
      const rest = full.slice(prefix.length + 1);
      return full.startsWith(`${prefix}:`) && !rest.includes(':') ? Number(rest) : null;
    };
    container.querySelectorAll(`[data-cg-ent^="${prefix}:"]`).forEach(btn => {
      const ci = own('cgEnt', btn.dataset.cgEnt); if (ci === null) return;
      btn.onclick = () => {
        const g = normalizeCondGroup(getCond());
        openEntityPicker(g.conditions[ci].entity, {
          onSelect: (eid) => {
            g.conditions[ci].entity = eid; delete g.conditions[ci].attribute;
            const ent = state.entityMap[eid];
            const opts = valueOptionsFor(ent, null, g.conditions[ci].op || 'eq');
            if (opts.length && !opts.includes(String(g.conditions[ci].value ?? ''))) g.conditions[ci].value = opts[0];
            else if (!opts.length && ent?.state && !UNAVAIL.has(String(ent.state).toLowerCase())) g.conditions[ci].value = ent.state;
            setCond(simplifyCondGroup(g)); rerender();
          },
        });
      };
    });
    container.querySelectorAll(`[data-cg-attr^="${prefix}:"]`).forEach(sel => {
      const ci = own('cgAttr', sel.dataset.cgAttr); if (ci === null) return;
      sel.onchange = (e) => {
        const g = normalizeCondGroup(getCond());
        if (e.target.value) g.conditions[ci].attribute = e.target.value; else delete g.conditions[ci].attribute;
        const opts = valueOptionsFor(state.entityMap[g.conditions[ci].entity], g.conditions[ci].attribute, g.conditions[ci].op || 'eq');
        if (opts.length && !opts.includes(String(g.conditions[ci].value ?? ''))) g.conditions[ci].value = opts[0];
        setCond(simplifyCondGroup(g)); rerender();
      };
    });
    container.querySelectorAll(`[data-cg-op^="${prefix}:"]`).forEach(sel => {
      const ci = own('cgOp', sel.dataset.cgOp); if (ci === null) return;
      sel.onchange = (e) => {
        const g = normalizeCondGroup(getCond()); g.conditions[ci].op = e.target.value;
        if (e.target.value === 'summary_is' && !['ok', 'warn', 'crit'].includes(g.conditions[ci].value)) g.conditions[ci].value = 'crit';
        setCond(simplifyCondGroup(g)); rerender();
      };
    });
    container.querySelectorAll(`[data-cg-val^="${prefix}:"]`).forEach(inp => {
      const ci = own('cgVal', inp.dataset.cgVal); if (ci === null) return;
      const fn = (e) => {
        const g = normalizeCondGroup(getCond());
        if (inp.dataset.cgSmart && e.target.value === '__custom__') {
          const custom = prompt('Custom value:', g.conditions[ci].value ?? '');
          if (custom !== null) { g.conditions[ci].value = custom; setCond(simplifyCondGroup(g)); }
          rerender(); return;
        }
        g.conditions[ci].value = e.target.value; setCond(simplifyCondGroup(g));
        if (inp.tagName === 'SELECT') rerender();
      };
      inp.oninput = fn; inp.onchange = fn;
    });
    container.querySelectorAll(`[data-cg-del^="${prefix}:"]`).forEach(btn => {
      const ci = own('cgDel', btn.dataset.cgDel); if (ci === null) return;
      btn.onclick = () => {
        const g = normalizeCondGroup(getCond()); g.conditions.splice(ci, 1);
        setCond(simplifyCondGroup(g)); rerender();
      };
    });
  }

  // ==================== Deck & Preview Data Flow ====================
  async function loadOverview() {
    const ov = await api('api/overview');
    state.overview = ov;
    $('verBadge').textContent = `v${ov.version}`;
    $('pkgInfo').textContent = `v${ov.package.code_version} · ${(ov.package.package_size / 1024).toFixed(0)} KB`;
    const sel = $('deckSelect');
    const pairDeck = $('pairDeck');
    const cur = state.deckId;
    sel.innerHTML = ov.decks.map(d => `<option value="${esc(d.id)}">${esc(d.id)}.yaml</option>`).join('');
    pairDeck.innerHTML = sel.innerHTML;
    if (ov.decks.some(d => d.id === cur)) { sel.value = cur; pairDeck.value = cur; }
    else if (ov.decks.length) { state.deckId = ov.decks[0].id; sel.value = state.deckId; pairDeck.value = state.deckId; }
    renderSyncPill();
    renderAgentsTable();
  }

  function renderSyncPill() {
    const pill = $('syncPill');
    const agents = (state.overview?.agents || []).filter(a => a.deck_id === state.deckId);
    if (!agents.length) { pill.className = 'pill'; pill.textContent = 'No devices'; return; }
    const online = agents.filter(a => a.online);
    const synced = online.filter(a => a.config_hash === state.savedHash);
    if (online.length === agents.length && synced.length === agents.length) {
      pill.className = 'pill ok'; pill.textContent = `${online.length} synced`;
    } else if (online.length > 0) {
      pill.className = 'pill warn'; pill.textContent = `${synced.length}/${agents.length} synced`;
    } else {
      pill.className = 'pill bad'; pill.textContent = 'Offline';
    }
  }

  async function loadDeck(deckId) {
    const d = await api(`api/decks/${encodeURIComponent(deckId)}`);
    state.deckId = d.id; state.yaml = d.yaml; state.parsed = d.parsed;
    state.savedHash = d.config_hash; state.history = d.history || [];
    state.pageIndex = 0; state.openItem = null; state.expandedTpl = {};
    setDirty(false);
    $('yamlDeckName').textContent = d.id;
    $('yamlArea').value = d.yaml;
    $('historySelect').innerHTML = '<option value="">Revision history…</option>' +
      state.history.map(h => `<option value="${esc(h.id)}">${esc(h.id)} (${new Date(h.saved_at * 1000).toLocaleString()})</option>`).join('');
    $('btnRestoreRev').disabled = true;
    showErr('');
    renderSyncPill(); renderPageStrip();
    await refreshPreview();
    renderInspector();
  }

  async function refreshPreview() {
    try {
      const res = await api('api/preview', { body: { yaml: state.yaml, page_index: state.pageIndex, night_mode: state.nightMode } });
      state.preview = res;
      if (!res.ok) { showErr((res.errors || ['Preview failed']).join('; ')); return; }
      showErr('');
      renderNeoChassis();
      updateHeaderThumb();
    } catch (e) { showErr(e.message); }
  }

  function schedulePreview() { clearTimeout(previewTimer); previewTimer = setTimeout(refreshPreview, 180); }

  function ensurePages() {
    if (!state.parsed) state.parsed = {};
    if (!Array.isArray(state.parsed.pages) || !state.parsed.pages.length) state.parsed.pages = [{ id: 'main', name: 'Main', keys: {} }];
    if (state.pageIndex >= state.parsed.pages.length) state.pageIndex = 0;
    return state.parsed.pages;
  }
  function ensurePage() {
    const pg = ensurePages()[state.pageIndex];
    if (!pg.keys || typeof pg.keys !== 'object') pg.keys = {};
    return pg;
  }
  function getKeyObj(idx) { const pg = ensurePage(); return pg.keys[idx] ?? pg.keys[String(idx)] ?? null; }
  function setKeyObj(idx, obj) {
    const pg = ensurePage();
    delete pg.keys[String(idx)];
    if (obj === null) delete pg.keys[idx]; else pg.keys[idx] = obj;
    syncParsedToYaml();
  }

  async function flushParsedToYaml() {
    clearTimeout(dumpTimer);
    const seq = ++dumpSeq;
    const res = await api('api/yaml/dump', { body: { config: state.parsed } });
    if (seq === dumpSeq) {
      state.yaml = res.yaml;
      $('yamlArea').value = state.yaml;
    }
    return state.yaml;
  }

  function syncParsedToYaml() {
    setDirty(true);
    clearTimeout(dumpTimer);
    dumpTimer = setTimeout(async () => {
      try {
        await flushParsedToYaml();
        schedulePreview();
      } catch (e) { showErr(e.message); }
    }, 100);
  }

  async function parseCurrentYamlAndRender() {
    try {
      const res = await api('api/yaml/parse', { body: { yaml: state.yaml } });
      state.parsed = res.config; showErr('');
      renderPageStrip(); await refreshPreview(); renderInspector();
    } catch (e) { showErr(`YAML parse error: ${e.message}`); }
  }

  function renderPageStrip() {
    const pages = ensurePages();
    const strip = $('pageStrip');
    strip.innerHTML = pages.map((p, i) =>
      `<button type="button" class="page-tab ${i === state.pageIndex ? 'active' : ''}" data-pg="${i}">${esc(p.name || `Page ${i + 1}`)}</button>`
    ).join('') + `
      <button type="button" class="sm ghost" id="btnAddPage">+ Page</button>
      ${pages.length > 1 ? `<button type="button" class="sm ghost" id="btnDelPage" title="Delete page">×</button>` : ''}
    `;
    strip.querySelectorAll('[data-pg]').forEach(b => b.onclick = () => {
      state.pageIndex = Number(b.dataset.pg); state.openItem = null;
      renderPageStrip(); refreshPreview(); renderInspector();
    });
    $('btnAddPage').onclick = () => {
      const name = prompt('Page name:', `Page ${pages.length + 1}`);
      if (!name) return;
      pages.push({ id: name.toLowerCase().replace(/[^a-z0-9]+/g, '_') || `p${pages.length + 1}`, name, keys: {} });
      state.pageIndex = pages.length - 1; state.openItem = null;
      syncParsedToYaml(); renderPageStrip(); renderInspector();
    };
    if ($('btnDelPage')) $('btnDelPage').onclick = () => {
      if (!confirm(`Delete page "${pages[state.pageIndex].name}"?`)) return;
      pages.splice(state.pageIndex, 1); state.pageIndex = Math.max(0, state.pageIndex - 1);
      syncParsedToYaml(); renderPageStrip(); renderInspector();
    };
  }

  function renderNeoChassis() {
    const pv = state.preview;
    if (!pv || !pv.ok) return;
    const grid = $('neoGrid');
    grid.innerHTML = pv.keys.map(k => {
      const sel = state.selected.kind === 'key' && state.selected.index === k.index ? ' sel' : '';
      return `<div class="neo-key${sel}" data-key="${k.index}"><img src="${k.image}" alt=""><span class="knum">${k.index}</span></div>`;
    }).join('');
    grid.querySelectorAll('.neo-key').forEach(el => el.onclick = () => {
      state.selected = { kind: 'key', index: Number(el.dataset.key) };
      state.openItem = null;
      renderNeoChassis(); renderInspector();
    });
    const bar = $('neoBar');
    bar.classList.toggle('sel', state.selected.kind === 'infobar');
    bar.innerHTML = `<img src="${pv.infobar.image}" alt="">`;
    $('btnSelectInfobar').classList.toggle('sel', state.selected.kind === 'infobar');
    $('btnDeckSettings').classList.toggle('sel', state.selected.kind === 'settings');
    const ledHex = pv.touch_leds?.hex || '#22c55e';
    $('ledLeft').style.background = ledHex; $('ledLeft').style.boxShadow = `0 0 8px ${ledHex}`;
    $('ledRight').style.background = ledHex; $('ledRight').style.boxShadow = `0 0 8px ${ledHex}`;
    $('btnNightToggle').textContent = state.nightMode === null ? (pv.night_mode_rendered ? 'Auto (Night)' : 'Auto (Day)') : (state.nightMode ? 'Night' : 'Day');
  }

  function updateHeaderThumb() {
    const img = $('inspThumbImg');
    if (!img || !state.preview?.ok || state.selected.kind !== 'key') return;
    const k = state.preview.keys[state.selected.index];
    if (k) img.src = k.image;
  }

  // ==================== Presets for Blank Keys ====================
  function applyKeyPreset(idx, preset) {
    if (preset === 'blank') { setKeyObj(idx, { icon: 'mdi:circle-outline', severity: 'off' }); state.keyTab = 'display'; renderInspector(); return; }
    if (preset === 'toggle') {
      openEntityPicker('', {
        title: 'Choose Light / Switch / Lock', domainFilter: 'light',
        onSelect: (eid) => {
          const dom = eid.split('.')[0]; const isLock = dom === 'lock';
          setKeyObj(idx, {
            icon: isLock ? 'mdi:lock' : (dom === 'light' ? 'mdi:lightbulb' : 'mdi:power'),
            severity: 'off', blink: false,
            rules: isLock
              ? [{ when: { entity: eid, op: 'eq', value: 'unlocked' }, severity: 'warn', icon: 'mdi:lock-open', blink: false },
                 { when: { entity: eid, op: 'eq', value: 'locked' }, severity: 'ok', icon: 'mdi:lock', blink: false }]
              : [{ when: { entity: eid, op: 'eq', value: 'on' }, severity: 'active', blink: false }],
            on_press: [{ action: 'ha.call_service', service: isLock ? 'lock.lock' : 'homeassistant.toggle', target: { entity_id: eid } }],
          });
          state.keyTab = 'display'; renderInspector();
        },
      });
      return;
    }
    if (preset === 'climate') {
      openEntityPicker('', {
        title: 'Choose Thermostat', domainFilter: 'climate',
        onSelect: (eid) => {
          setKeyObj(idx, {
            value_source: { kind: 'entity_attr', entity: eid, attribute: 'current_temperature', decimals: 0, suffix: '°', fallback: '--' },
            severity: 'off', blink: false,
            rules: [{ when: { entity: eid, op: 'unavailable' }, severity: 'crit', blink: false }],
            sub_icons: [
              { icon: 'mdi:fire', color: '#526075', active_color: '#fb923c', when: { entity: eid, attribute: 'hvac_action', op: 'eq', value: 'heating' } },
              { icon: 'mdi:snowflake', color: '#526075', active_color: '#38bdf8', when: { entity: eid, attribute: 'hvac_action', op: 'eq', value: 'cooling' } },
              { icon: 'mdi:fan', color: '#526075', active_color: '#2dd4bf', when: { entity: eid, attribute: 'hvac_action', op: 'eq', value: 'fan' } },
            ],
            on_press: [{ action: 'ha.adjust_climate', entity_id: eid, label: entityName(eid), mode: 'band', step: 1, timeout: 10 }],
          });
          state.keyTab = 'display'; renderInspector();
        },
      });
      return;
    }
    if (preset === 'sensor') {
      openEntityPicker('', {
        title: 'Choose Sensor',
        onSelect: (eid) => {
          setKeyObj(idx, {
            title: entityName(eid).slice(0, 14),
            value_source: { kind: 'entity_state', entity: eid, fallback: '--' },
            severity: 'off', blink: false,
            rules: [{ when: { entity: eid, op: 'unavailable' }, severity: 'warn', blink: false }],
          });
          state.keyTab = 'display'; renderInspector();
        },
      });
      return;
    }
    if (preset === 'summary') {
      openEntityPicker('', {
        title: 'Choose Summary Sensor (sev|mdi:icon|msg)', domainFilter: 'sensor',
        onSelect: (eid) => {
          setKeyObj(idx, { summary_entity: eid, on_press: [{ action: 'deck.toast', from_summary_entity: eid, seconds: 4 }] });
          state.keyTab = 'display'; renderInspector();
        },
      });
      return;
    }
    if (preset === 'service') {
      openServicePicker('', (svc) => {
        setKeyObj(idx, { icon: 'mdi:play-circle', severity: 'info', blink: false, on_press: [{ action: 'ha.call_service', service: svc }] });
        state.keyTab = 'actions'; state.openItem = 'act:press:0'; renderInspector();
      });
    }
  }

  // ==================== Inspector Dispatcher ====================
  function renderInspector() {
    const panel = $('inspectorPanel');
    if (!state.parsed) { panel.innerHTML = '<div class="panel-pad mut">Loading…</div>'; return; }
    if (state.selected.kind === 'key') renderKeyInspector(panel, state.selected.index);
    else if (state.selected.kind === 'infobar') renderInfobarInspector(panel);
    else if (state.selected.kind === 'settings') renderSettingsInspector(panel);
  }

  // ==================== KEY INSPECTOR (Focused Sub-Tabs + Scannable Accordions) ====================
  function renderKeyInspector(panel, idx) {
    const k = getKeyObj(idx);
    const pvKey = state.preview?.keys?.[idx];

    const headerHtml = `
      <div class="insp-head">
        <div class="insp-ident">
          <div class="insp-thumb">${pvKey ? `<img id="inspThumbImg" src="${pvKey.image}" alt="">` : ''}</div>
          <div style="min-width:0">
            <div class="insp-title">Key ${idx} · ${POS_NAMES[idx]}</div>
            <div class="insp-sub">${k ? (k.summary_entity ? entityName(k.summary_entity) : (pvKey?.evaluated?.value || pvKey?.evaluated?.icon?.replace(/^mdi:/, '') || 'Configured')) : 'Blank slot'}</div>
          </div>
        </div>
        <div class="row" style="gap:6px">
          ${k ? `<button type="button" class="sm ghost" id="btnCopyKey">Copy</button>` : ''}
          ${state.clipboardKey ? `<button type="button" class="sm ghost" id="btnPasteKey">Paste</button>` : ''}
          ${k ? `<button type="button" class="sm danger" id="btnClearKey">Clear</button>` : ''}
        </div>
      </div>
    `;

    if (!k) {
      panel.innerHTML = `${headerHtml}
        <div class="insp-body">
          <div class="mut" style="font-size:13px">Pick a starting preset to configure this key visually:</div>
          <div class="preset-grid">
            <button type="button" class="preset-card" data-preset="toggle"><b>Light / Switch / Lock</b><span>Icon &amp; color follow state, tap to toggle</span></button>
            <button type="button" class="preset-card" data-preset="climate"><b>Thermostat</b><span>Live temp, Heat/Cool/Fan icons, tap to adjust</span></button>
            <button type="button" class="preset-card" data-preset="sensor"><b>Entity / Sensor</b><span>Live value with threshold color rules</span></button>
            <button type="button" class="preset-card" data-preset="summary"><b>Summary Sensor</b><span>Auto icon, severity &amp; message from HA sensor</span></button>
            <button type="button" class="preset-card" data-preset="service"><b>Action Button</b><span>Call any Home Assistant service on tap or hold</span></button>
            <button type="button" class="preset-card" data-preset="blank"><b>Blank Key</b><span>Start empty with full visual controls</span></button>
          </div>
        </div>`;
      if ($('btnPasteKey')) $('btnPasteKey').onclick = () => { setKeyObj(idx, JSON.parse(JSON.stringify(state.clipboardKey))); renderInspector(); };
      panel.querySelectorAll('[data-preset]').forEach(b => b.onclick = () => applyKeyPreset(idx, b.dataset.preset));
      return;
    }

    const rules = Array.isArray(k.rules) ? k.rules : [];
    const subs = Array.isArray(k.sub_icons) ? k.sub_icons : [];
    const pressActs = Array.isArray(k.on_press) ? k.on_press : [];
    const holdActs = Array.isArray(k.on_hold) ? k.on_hold : [];
    const actCount = pressActs.length + holdActs.length;

    let tabBody = '';
    if (state.keyTab === 'display') tabBody = renderKeyDisplayTab(k, idx);
    else if (state.keyTab === 'rules') tabBody = renderKeyRulesTab(k, rules, idx);
    else if (state.keyTab === 'indicators') tabBody = renderKeyIndicatorsTab(k, subs, idx);
    else if (state.keyTab === 'actions') tabBody = renderKeyActionsTab(k, pressActs, holdActs, idx);

    panel.innerHTML = `
      ${headerHtml}
      <div class="insp-tabs">
        <button type="button" class="insp-tab ${state.keyTab === 'display' ? 'active' : ''}" data-ktab="display">Display</button>
        <button type="button" class="insp-tab ${state.keyTab === 'rules' ? 'active' : ''}" data-ktab="rules">State Rules <span class="cnt">${rules.length}</span></button>
        <button type="button" class="insp-tab ${state.keyTab === 'indicators' ? 'active' : ''}" data-ktab="indicators">Indicators <span class="cnt">${subs.length}</span></button>
        <button type="button" class="insp-tab ${state.keyTab === 'actions' ? 'active' : ''}" data-ktab="actions">Actions <span class="cnt">${actCount}</span></button>
      </div>
      <div class="insp-body">${tabBody}</div>
    `;

    $('btnCopyKey').onclick = () => { state.clipboardKey = JSON.parse(JSON.stringify(k)); toast(`Copied Key ${idx}`); renderInspector(); };
    if ($('btnPasteKey')) $('btnPasteKey').onclick = () => { setKeyObj(idx, JSON.parse(JSON.stringify(state.clipboardKey))); toast(`Pasted to Key ${idx}`); renderInspector(); };
    $('btnClearKey').onclick = () => { setKeyObj(idx, null); state.openItem = null; renderInspector(); };
    panel.querySelectorAll('[data-ktab]').forEach(b => b.onclick = () => { state.keyTab = b.dataset.ktab; state.openItem = null; renderInspector(); });

    if (state.keyTab === 'display') wireKeyDisplayTab(panel, k, idx);
    else if (state.keyTab === 'rules') wireKeyRulesTab(panel, k, idx);
    else if (state.keyTab === 'indicators') wireKeyIndicatorsTab(panel, k, idx);
    else if (state.keyTab === 'actions') wireKeyActionsTab(panel, k, idx);
  }

  function renderKeyDisplayTab(k, idx) {
    const vs = (k.value_source && typeof k.value_source === 'object') ? k.value_source : null;
    const valIsTpl = !vs && isTpl(k.value);
    const valMode = vs ? (vs.kind || 'entity_state') : (valIsTpl ? 'template' : (k.value ? 'literal' : 'none'));
    const iconIsTpl = !k.summary_entity && isTpl(k.icon);
    const sevIsTpl = !k.summary_entity && isTpl(k.severity);
    const vsEnt = vs?.entity ? state.entityMap[vs.entity] : null;
    const vsAttrs = vsEnt?.attrs || [];

    return `
      <div class="prop-group">
        <div class="group-label">
          <span>Base Appearance</span>
          <label class="row" style="gap:5px; text-transform:none; letter-spacing:0; font-weight:500; cursor:pointer">
            <input type="checkbox" id="chkSummaryMode" ${k.summary_entity ? 'checked' : ''}> Driven by HA summary sensor
          </label>
        </div>
        <div class="prop-list">
          ${k.summary_entity ? `
            <div class="prop-row">
              <div class="prop-key">Summary Sensor</div>
              <div class="prop-val">${entityBtnHtml(k.summary_entity, 'Choose summary sensor…', 'id="btnPickSummary"')}</div>
            </div>
          ` : `
            <div class="prop-row">
              <div class="prop-key">Icon</div>
              <div class="prop-val">
                ${iconIsTpl ? tplNoteHtml(`key:${idx}:icon`, 'Custom Jinja template', k.icon) : `
                  <div class="row nowrap">
                    ${iconBtnHtml(k.icon, 'id="btnPickMainIcon"', 'Choose icon', k.fg_color || '')}
                    ${k.icon ? `<button type="button" class="sm ghost" id="btnClearMainIcon">Clear</button>` : ''}
                  </div>
                `}
              </div>
            </div>
            <div class="prop-row">
              <div class="prop-key">Default Color</div>
              <div class="prop-val">
                ${sevIsTpl ? tplNoteHtml(`key:${idx}:sev`, 'Custom Jinja template', k.severity) : sevDotsHtml(k.severity || 'off', 'id="mainSevBar"')}
              </div>
            </div>
            <div class="prop-row">
              <div class="prop-key">Icon / Text Color</div>
              <div class="prop-val">
                <div class="row nowrap">
                  ${colorPickerHtml(k.fg_color, '#ffffff', 'data-kfg')}
                  ${k.fg_color ? `<button type="button" class="sm ghost" id="btnClearKFg">Auto</button>` : `<span class="mut" style="font-size:11.5px">Auto</span>`}
                </div>
              </div>
            </div>
            <div class="prop-row">
              <div class="prop-key">Background Color</div>
              <div class="prop-val">
                <div class="row nowrap">
                  ${colorPickerHtml(k.bg_color, '#1e293b', 'data-kbg')}
                  ${k.bg_color ? `<button type="button" class="sm ghost" id="btnClearKBg">Auto</button>` : `<span class="mut" style="font-size:11.5px">Auto</span>`}
                </div>
              </div>
            </div>
          `}
          <div class="prop-row">
            <div class="prop-key">Flash</div>
            <div class="prop-val">
              <label class="row" style="gap:6px; cursor:pointer; font-size:12.5px">
                <input type="checkbox" id="chkBlink" ${k.blink ? 'checked' : ''}> Flash key background
              </label>
            </div>
          </div>
        </div>
      </div>

      <div class="prop-group">
        <div class="group-label"><span>Value / Reading</span></div>
        <div class="prop-list">
          <div class="prop-row">
            <div class="prop-key">Source</div>
            <div class="prop-val">
              <select id="selValMode">
                <option value="none" ${valMode === 'none' ? 'selected' : ''}>None (icon only)</option>
                <option value="literal" ${valMode === 'literal' ? 'selected' : ''}>Static text</option>
                <option value="entity_state" ${valMode === 'entity_state' ? 'selected' : ''}>Entity state</option>
                <option value="entity_attr" ${valMode === 'entity_attr' ? 'selected' : ''}>Entity attribute</option>
                <option value="summary_message" ${valMode === 'summary_message' ? 'selected' : ''}>Summary sensor message</option>
                ${valIsTpl ? `<option value="template" selected>Custom template</option>` : ''}
              </select>
            </div>
          </div>
          ${valMode === 'literal' ? `
            <div class="prop-row"><div class="prop-key">Text</div><div class="prop-val"><input id="inpValLit" value="${esc(k.value || '')}" placeholder="e.g. ON, 72°"></div></div>
          ` : ''}
          ${(valMode === 'entity_state' || valMode === 'entity_attr' || valMode === 'summary_message') ? `
            <div class="prop-row"><div class="prop-key">Entity</div><div class="prop-val">${entityBtnHtml(vs?.entity, 'Choose entity…', 'id="btnPickValEnt"')}</div></div>
            ${valMode === 'entity_attr' ? `
              <div class="prop-row">
                <div class="prop-key">Attribute</div>
                <div class="prop-val">
                  <select id="selValAttr">
                    <option value="">Choose attribute…</option>
                    ${vsAttrs.map(a => {
                      const av = vsEnt?.attr_values?.[a];
                      return `<option value="${esc(a)}" ${vs?.attribute === a ? 'selected' : ''}>${esc(av ? `${a} (${av.slice(0, 18)})` : a)}</option>`;
                    }).join('')}
                    ${vs?.attribute && !vsAttrs.includes(vs.attribute) ? `<option value="${esc(vs.attribute)}" selected>${esc(vs.attribute)}</option>` : ''}
                  </select>
                </div>
              </div>
            ` : ''}
            ${valMode !== 'summary_message' ? `
              <div class="prop-row">
                <div class="prop-key">Format</div>
                <div class="prop-val">
                  <div class="grid3">
                    <select id="selValDec" title="Decimal places">
                      <option value="" ${(vs?.decimals === undefined || vs?.decimals === '') ? 'selected' : ''}>Raw</option>
                      <option value="0" ${String(vs?.decimals) === '0' ? 'selected' : ''}>Whole (0)</option>
                      <option value="1" ${String(vs?.decimals) === '1' ? 'selected' : ''}>1 dec</option>
                      <option value="2" ${String(vs?.decimals) === '2' ? 'selected' : ''}>2 dec</option>
                    </select>
                    <input id="inpValSuffix" value="${esc(vs?.suffix || '')}" placeholder="Suffix (° %)">
                    <input id="inpValFallback" value="${esc(vs?.fallback ?? '--')}" placeholder="Fallback">
                  </div>
                </div>
              </div>
            ` : ''}
          ` : ''}
          ${valMode === 'template' ? `
            <div class="prop-row"><div class="prop-key">Template</div><div class="prop-val">${tplNoteHtml(`key:${idx}:val`, 'Custom Jinja template', k.value)}</div></div>
          ` : ''}
        </div>
      </div>

      <div class="prop-group">
        <div class="group-label"><span>Labels &amp; Tap Status</span></div>
        <div class="prop-list">
          <div class="prop-row"><div class="prop-key">Default Tap Message</div><div class="prop-val"><input id="inpTapMsg" value="${esc(k.tap_message || '')}" placeholder="Optional message on lower display when tapped"></div></div>
          <div class="prop-row"><div class="prop-key">Title / Subtitle</div><div class="prop-val"><div class="grid2"><input id="inpTitle" value="${esc(k.title || '')}" placeholder="Top title"><input id="inpSub" value="${esc(k.subtitle || '')}" placeholder="Bottom subtitle"></div></div></div>
        </div>
      </div>
    `;
  }

  function wireKeyDisplayTab(panel, k, idx) {
    const rerender = () => renderInspector();
    $('chkSummaryMode').onchange = (e) => {
      if (e.target.checked) {
        openEntityPicker(k.summary_entity || '', {
          title: 'Choose Summary Sensor', domainFilter: 'sensor',
          onSelect: (eid) => { if (!eid) { rerender(); return; } k.summary_entity = eid; delete k.icon; delete k.severity; setKeyObj(idx, k); rerender(); },
        });
      } else {
        delete k.summary_entity; k.icon = k.icon || 'mdi:circle-outline'; k.severity = k.severity || 'ok';
        setKeyObj(idx, k); rerender();
      }
    };
    if ($('btnPickSummary')) $('btnPickSummary').onclick = () => openEntityPicker(k.summary_entity, { domainFilter: 'sensor', onSelect: (eid) => { k.summary_entity = eid; setKeyObj(idx, k); rerender(); } });
    if ($('btnPickMainIcon')) $('btnPickMainIcon').onclick = () => openIconPicker(k.icon, (ic) => { if (ic) k.icon = ic; else delete k.icon; setKeyObj(idx, k); rerender(); });
    if ($('btnClearMainIcon')) $('btnClearMainIcon').onclick = () => { delete k.icon; setKeyObj(idx, k); rerender(); };
    $('mainSevBar')?.querySelectorAll('.sdot').forEach(b => b.onclick = () => { k.severity = b.dataset.sev; setKeyObj(idx, k); rerender(); });
    const kfgC = panel.querySelector('[data-kfg-color]'); if (kfgC) kfgC.oninput = (e) => { k.fg_color = e.target.value; setKeyObj(idx, k); };
    panel.querySelectorAll('[data-kfg-sw]').forEach(sw => sw.onclick = () => { k.fg_color = sw.dataset.sw; setKeyObj(idx, k); rerender(); });
    if ($('btnClearKFg')) $('btnClearKFg').onclick = () => { delete k.fg_color; setKeyObj(idx, k); rerender(); };
    const kbgC = panel.querySelector('[data-kbg-color]'); if (kbgC) kbgC.oninput = (e) => { k.bg_color = e.target.value; setKeyObj(idx, k); };
    panel.querySelectorAll('[data-kbg-sw]').forEach(sw => sw.onclick = () => { k.bg_color = sw.dataset.sw; setKeyObj(idx, k); rerender(); });
    if ($('btnClearKBg')) $('btnClearKBg').onclick = () => { delete k.bg_color; setKeyObj(idx, k); rerender(); };
    if ($('chkBlink')) $('chkBlink').onchange = (e) => { k.blink = e.target.checked; setKeyObj(idx, k); };

    $('selValMode').onchange = (e) => {
      const m = e.target.value;
      if (m === 'none') { delete k.value; delete k.value_source; }
      else if (m === 'literal') { delete k.value_source; k.value = isTpl(k.value) ? '' : (k.value || ''); }
      else if (m !== 'template') { delete k.value; k.value_source = { ...(k.value_source || {}), kind: m, fallback: k.value_source?.fallback ?? '--' }; }
      setKeyObj(idx, k); rerender();
    };
    if ($('inpValLit')) $('inpValLit').oninput = (e) => { k.value = e.target.value; setKeyObj(idx, k); };
    if ($('btnPickValEnt')) $('btnPickValEnt').onclick = () => openEntityPicker(k.value_source?.entity || '', {
      onSelect: (eid) => { k.value_source = { ...(k.value_source || { kind: 'entity_state' }), entity: eid }; delete k.value_source.attribute; setKeyObj(idx, k); rerender(); },
    });
    if ($('selValAttr')) $('selValAttr').onchange = (e) => { k.value_source.attribute = e.target.value; setKeyObj(idx, k); };
    if ($('selValDec')) $('selValDec').onchange = (e) => { if (e.target.value === '') delete k.value_source.decimals; else k.value_source.decimals = Number(e.target.value); setKeyObj(idx, k); };
    if ($('inpValSuffix')) $('inpValSuffix').oninput = (e) => { if (e.target.value) k.value_source.suffix = e.target.value; else delete k.value_source.suffix; setKeyObj(idx, k); };
    if ($('inpValFallback')) $('inpValFallback').oninput = (e) => { k.value_source.fallback = e.target.value; setKeyObj(idx, k); };
    $('inpTapMsg').oninput = (e) => { if (e.target.value) k.tap_message = e.target.value; else delete k.tap_message; setKeyObj(idx, k); };
    $('inpTitle').oninput = (e) => { if (e.target.value) k.title = e.target.value; else delete k.title; setKeyObj(idx, k); };
    $('inpSub').oninput = (e) => { if (e.target.value) k.subtitle = e.target.value; else delete k.subtitle; setKeyObj(idx, k); };

    wireTplNotes(panel, (tk, val, toVisual) => {
      if (toVisual) {
        if (tk.endsWith(':icon')) k.icon = 'mdi:circle-outline';
        else if (tk.endsWith(':sev')) k.severity = 'ok';
        else if (tk.endsWith(':val')) { delete k.value; k.value_source = { kind: 'entity_state', entity: '', fallback: '--' }; }
      } else {
        if (tk.endsWith(':icon')) k.icon = val;
        else if (tk.endsWith(':sev')) k.severity = val;
        else if (tk.endsWith(':val')) k.value = val;
      }
      setKeyObj(idx, k);
    }, rerender);
  }

  function renderKeyRulesTab(k, rules, idx) {
    return `
      <div class="row between" style="margin-bottom:10px">
        <span class="mut" style="font-size:12px">Evaluated top-to-bottom — first matching rule wins. Click a rule to edit.</span>
        <button type="button" class="sm pri" id="btnAddRule">+ Add Rule</button>
      </div>
      ${rules.length ? `<div class="acc-list">${rules.map((r, ri) => {
        const key = `rule:${ri}`;
        const open = state.openItem === key;
        const matched = evalConditionLocal(r.when);
        const sev = r.severity || 'warn';
        const titleTxt = r.tap_message || r.value || `${sev.toUpperCase()}${r.icon ? ' · ' + r.icon.replace(/^mdi:/, '') : ''}`;
        return `<div class="acc-item ${open ? 'open' : ''} ${matched ? 'matched' : ''}">
          <div class="acc-summary" data-acc="${key}">
            <span class="acc-dot" style="background:${r.bg_color || SEV_COLORS[sev] || '#64748b'}"></span>
            ${r.icon ? `<img class="acc-icon" src="api/mdi/icon?name=${encodeURIComponent(r.icon)}${r.fg_color ? `&color=${encodeURIComponent(r.fg_color)}` : ''}" alt="">` : ''}
            <div class="acc-main">
              <div class="acc-title">${esc(titleTxt)}</div>
              <div class="acc-desc">${esc(describeCondition(r.when))}</div>
            </div>
            <div class="acc-right">
              ${matched ? `<span class="live-dot" title="Matches current HA state"></span>` : ''}
              <button type="button" class="icon-only ghost" data-rup="${ri}" ${ri === 0 ? 'disabled' : ''} title="Move up">↑</button>
              <button type="button" class="icon-only ghost" data-rdn="${ri}" ${ri === rules.length - 1 ? 'disabled' : ''} title="Move down">↓</button>
              <button type="button" class="icon-only ghost" data-rdel="${ri}" title="Delete">×</button>
              <span class="acc-chev">▸</span>
            </div>
          </div>
          ${open ? `<div class="acc-detail">
            ${renderConditionGroupHtml(r.when, `kr_${ri}`)}
            <div style="margin-top:12px; padding-top:12px; border-top:1px solid var(--line)">
              <div class="prop-list">
                <div class="prop-row"><div class="prop-key">Key Color</div><div class="prop-val">${sevDotsHtml(sev, `data-rsev="${ri}"`)}</div></div>
                <div class="prop-row">
                  <div class="prop-key">Override Icon</div>
                  <div class="prop-val">
                    <div class="row nowrap">
                      ${iconBtnHtml(r.icon, `data-ricon="${ri}"`, 'Keep default', r.fg_color || '')}
                      ${r.icon ? `<button type="button" class="sm ghost" data-rclricon="${ri}">Clear</button>` : ''}
                    </div>
                  </div>
                </div>
                <div class="prop-row">
                  <div class="prop-key">Icon / Text Color</div>
                  <div class="prop-val">
                    <div class="row nowrap">
                      ${colorPickerHtml(r.fg_color, '#ffffff', 'data-rfg')}
                      ${r.fg_color ? `<button type="button" class="sm ghost" data-rclrfg="${ri}">Auto</button>` : `<span class="mut" style="font-size:11.5px">Auto</span>`}
                    </div>
                  </div>
                </div>
                <div class="prop-row">
                  <div class="prop-key">Background Color</div>
                  <div class="prop-val">
                    <div class="row nowrap">
                      ${colorPickerHtml(r.bg_color, '#1e293b', 'data-rbg')}
                      ${r.bg_color ? `<button type="button" class="sm ghost" data-rclrbg="${ri}">Auto</button>` : `<span class="mut" style="font-size:11.5px">Auto</span>`}
                    </div>
                  </div>
                </div>
                <div class="prop-row"><div class="prop-key">Tap Message</div><div class="prop-val"><input data-rtap="${ri}" value="${esc(r.tap_message || '')}" placeholder="Shown on lower display when key is tapped"></div></div>
                <div class="prop-row">
                  <div class="prop-key">Flash</div>
                  <div class="prop-val"><label class="row" style="gap:6px; cursor:pointer"><input type="checkbox" data-rblink="${ri}" ${r.blink ? 'checked' : ''}> Flash key background</label></div>
                </div>
              </div>
            </div>
          </div>` : ''}
        </div>`;
      }).join('')}</div>` : '<div class="empty-state">No state rules yet. Add a rule to change color, icon, or tap message based on any entity.</div>'}
    `;
  }

  function wireKeyRulesTab(panel, k, idx) {
    const rerender = () => renderInspector();
    $('btnAddRule').onclick = () => {
      k.rules = [...(Array.isArray(k.rules) ? k.rules : []), { when: { entity: '', op: 'eq', value: 'on' }, severity: 'warn', blink: false }];
      state.openItem = `rule:${k.rules.length - 1}`;
      setKeyObj(idx, k); rerender();
    };
    panel.querySelectorAll('[data-acc]').forEach(el => el.onclick = (e) => {
      if (e.target.closest('button')) return;
      const key = el.dataset.acc;
      state.openItem = state.openItem === key ? null : key;
      rerender();
    });
    panel.querySelectorAll('[data-rup]').forEach(b => b.onclick = () => {
      const i = Number(b.dataset.rup); [k.rules[i - 1], k.rules[i]] = [k.rules[i], k.rules[i - 1]];
      if (state.openItem === `rule:${i}`) state.openItem = `rule:${i - 1}`;
      setKeyObj(idx, k); rerender();
    });
    panel.querySelectorAll('[data-rdn]').forEach(b => b.onclick = () => {
      const i = Number(b.dataset.rdn); [k.rules[i], k.rules[i + 1]] = [k.rules[i + 1], k.rules[i]];
      if (state.openItem === `rule:${i}`) state.openItem = `rule:${i + 1}`;
      setKeyObj(idx, k); rerender();
    });
    panel.querySelectorAll('[data-rdel]').forEach(b => b.onclick = () => {
      const i = Number(b.dataset.rdel); k.rules.splice(i, 1);
      if (!k.rules.length) delete k.rules;
      state.openItem = null; setKeyObj(idx, k); rerender();
    });
    if (state.openItem?.startsWith('rule:')) {
      const ri = Number(state.openItem.split(':')[1]);
      const r = k.rules?.[ri];
      if (r) {
        wireConditionGroup(panel, `kr_${ri}`, () => r.when, (nc) => { r.when = nc; setKeyObj(idx, k); }, rerender);
        panel.querySelector(`[data-rsev="${ri}"]`)?.querySelectorAll('.sdot').forEach(b => b.onclick = () => { r.severity = b.dataset.sev; setKeyObj(idx, k); rerender(); });
        panel.querySelector(`[data-ricon="${ri}"]`).onclick = () => openIconPicker(r.icon, (ic) => { if (ic) r.icon = ic; else delete r.icon; setKeyObj(idx, k); rerender(); });
        const clr = panel.querySelector(`[data-rclricon="${ri}"]`);
        if (clr) clr.onclick = () => { delete r.icon; setKeyObj(idx, k); rerender(); };
        const rfgC = panel.querySelector('[data-rfg-color]'); if (rfgC) rfgC.oninput = (e) => { r.fg_color = e.target.value; setKeyObj(idx, k); };
        panel.querySelectorAll('[data-rfg-sw]').forEach(sw => sw.onclick = () => { r.fg_color = sw.dataset.sw; setKeyObj(idx, k); rerender(); });
        const clrfg = panel.querySelector(`[data-rclrfg="${ri}"]`); if (clrfg) clrfg.onclick = () => { delete r.fg_color; setKeyObj(idx, k); rerender(); };
        const rbgC = panel.querySelector('[data-rbg-color]'); if (rbgC) rbgC.oninput = (e) => { r.bg_color = e.target.value; setKeyObj(idx, k); };
        panel.querySelectorAll('[data-rbg-sw]').forEach(sw => sw.onclick = () => { r.bg_color = sw.dataset.sw; setKeyObj(idx, k); rerender(); });
        const clrbg = panel.querySelector(`[data-rclrbg="${ri}"]`); if (clrbg) clrbg.onclick = () => { delete r.bg_color; setKeyObj(idx, k); rerender(); };
        panel.querySelector(`[data-rtap="${ri}"]`).oninput = (e) => { if (e.target.value) r.tap_message = e.target.value; else delete r.tap_message; setKeyObj(idx, k); };
        const rblk = panel.querySelector(`[data-rblink="${ri}"]`);
        if (rblk) rblk.onchange = (e) => { r.blink = e.target.checked; setKeyObj(idx, k); };
      }
    }
  }

  function renderKeyIndicatorsTab(k, subs, idx) {
    return `
      <div class="row between" style="margin-bottom:10px">
        <span class="mut" style="font-size:12px">Small status icons rendered below the key value (e.g. Heat / Cool / Fan).</span>
        <button type="button" class="sm pri" id="btnAddSub">+ Add Indicator</button>
      </div>
      ${subs.length ? `<div class="acc-list">${subs.map((si, i) => {
        const key = `sub:${i}`;
        const open = state.openItem === key;
        const hasCond = Boolean(si.when && typeof si.when === 'object');
        const matched = hasCond && evalConditionLocal(si.when);
        const colIsTpl = !hasCond && isTpl(si.color);
        const activeCol = matched ? (si.active_color || '#fb923c') : (isTpl(si.color) ? '#64748b' : (si.color || '#526075'));
        return `<div class="acc-item ${open ? 'open' : ''} ${matched ? 'matched' : ''}">
          <div class="acc-summary" data-acc="${key}">
            <img class="acc-icon" src="api/mdi/icon?name=${encodeURIComponent(si.icon || 'mdi:circle')}&color=${encodeURIComponent(activeCol)}" alt="">
            <div class="acc-main">
              <div class="acc-title">${esc((si.icon || 'Indicator').replace(/^mdi:/, ''))}</div>
              <div class="acc-desc">${esc(hasCond ? describeCondition(si.when) : (colIsTpl ? 'Custom Jinja template' : 'Static color'))}</div>
            </div>
            <div class="acc-right">
              ${matched ? `<span class="live-dot" title="Active now"></span>` : ''}
              <button type="button" class="icon-only ghost" data-sdel="${i}" title="Remove">×</button>
              <span class="acc-chev">▸</span>
            </div>
          </div>
          ${open ? `<div class="acc-detail">
            ${colIsTpl ? tplNoteHtml(`key:${idx}:sub:${i}`, 'Color uses a custom Jinja template', si.color) : `
              <div class="prop-list" style="margin-bottom:10px">
                <div class="prop-row"><div class="prop-key">Icon</div><div class="prop-val">${iconBtnHtml(si.icon, `data-sic="${i}"`)}</div></div>
                <div class="prop-row"><div class="prop-key">${hasCond ? 'Idle Color' : 'Color'}</div><div class="prop-val">${colorPickerHtml(si.color, '#526075', 'data-si')}</div></div>
                <div class="prop-row">
                  <div class="prop-key">Highlight</div>
                  <div class="prop-val"><label class="row" style="gap:6px; cursor:pointer"><input type="checkbox" id="chkSubCond" ${hasCond ? 'checked' : ''}> Change color when condition matches</label></div>
                </div>
                ${hasCond ? `<div class="prop-row"><div class="prop-key">Active Color</div><div class="prop-val">${colorPickerHtml(si.active_color, '#fb923c', 'data-sa')}</div></div>` : ''}
              </div>
              ${hasCond ? renderConditionGroupHtml(si.when, `sub_${i}`) : ''}
            `}
          </div>` : ''}
        </div>`;
      }).join('')}</div>` : '<div class="empty-state">No indicators configured.</div>'}
    `;
  }

  function wireKeyIndicatorsTab(panel, k, idx) {
    const rerender = () => renderInspector();
    $('btnAddSub').onclick = () => {
      k.sub_icons = [...(Array.isArray(k.sub_icons) ? k.sub_icons : []), { icon: 'mdi:fire', color: '#526075', active_color: '#fb923c', when: { entity: '', op: 'eq', value: 'on' } }];
      state.openItem = `sub:${k.sub_icons.length - 1}`;
      setKeyObj(idx, k); rerender();
    };
    panel.querySelectorAll('[data-acc]').forEach(el => el.onclick = (e) => {
      if (e.target.closest('button')) return;
      state.openItem = state.openItem === el.dataset.acc ? null : el.dataset.acc;
      rerender();
    });
    panel.querySelectorAll('[data-sdel]').forEach(b => b.onclick = () => {
      k.sub_icons.splice(Number(b.dataset.sdel), 1);
      if (!k.sub_icons.length) delete k.sub_icons;
      state.openItem = null; setKeyObj(idx, k); rerender();
    });
    if (state.openItem?.startsWith('sub:')) {
      const i = Number(state.openItem.split(':')[1]);
      const si = k.sub_icons?.[i];
      if (si) {
        const icBtn = panel.querySelector(`[data-sic="${i}"]`);
        if (icBtn) icBtn.onclick = () => openIconPicker(si.icon, (ic) => { if (ic) { si.icon = ic; setKeyObj(idx, k); rerender(); } });
        const chk = $('chkSubCond');
        if (chk) chk.onchange = (e) => {
          if (e.target.checked) { si.when = si.when || { entity: '', op: 'eq', value: 'on' }; si.active_color = si.active_color || '#fb923c'; si.color = si.color || '#526075'; }
          else { delete si.when; delete si.active_color; }
          setKeyObj(idx, k); rerender();
        };
        const siC = panel.querySelector('[data-si-color]'); if (siC) siC.oninput = (e) => { si.color = e.target.value; setKeyObj(idx, k); };
        panel.querySelectorAll('[data-si-sw]').forEach(sw => sw.onclick = () => { si.color = sw.dataset.sw; setKeyObj(idx, k); rerender(); });
        const saC = panel.querySelector('[data-sa-color]'); if (saC) saC.oninput = (e) => { si.active_color = e.target.value; setKeyObj(idx, k); };
        panel.querySelectorAll('[data-sa-sw]').forEach(sw => sw.onclick = () => { si.active_color = sw.dataset.sw; setKeyObj(idx, k); rerender(); });
        if (si.when && typeof si.when === 'object') {
          wireConditionGroup(panel, `sub_${i}`, () => si.when, (nc) => { si.when = nc; setKeyObj(idx, k); }, rerender);
        }
        wireTplNotes(panel, (tk, val, toVisual) => {
          if (toVisual) { si.color = '#526075'; si.active_color = '#fb923c'; si.when = { entity: '', op: 'eq', value: 'on' }; }
          else si.color = val;
          setKeyObj(idx, k);
        }, rerender);
      }
    }
  }

  function describeAction(a) {
    const t = a.action || 'deck.toast';
    if (t === 'ha.call_service') {
      const target = a.target?.entity_id ? ` → ${entityName(a.target.entity_id)}` : '';
      return { title: `Call ${a.service || 'service'}${target}`, desc: a.when ? `Only when: ${describeCondition(a.when)}` : (a.toast ? `Toast: "${a.toast}"` : 'Runs immediately') };
    }
    if (t === 'ha.adjust_climate') return { title: `Adjust Thermostat: ${a.label || entityName(a.entity_id)}`, desc: `${a.mode === 'single' ? 'Single setpoint' : 'Heat/Cool band'} · ±${a.step || 1}°` };
    if (t === 'deck.toast') {
      const src = a.from_summary_entity ? `Message from ${entityName(a.from_summary_entity)}` : (a.from_entity ? `State of ${entityName(a.from_entity)}` : (isTpl(a.message) ? 'Custom template message' : `"${a.message || ''}"`));
      return { title: `Show Message on Lower Display`, desc: src };
    }
    if (t === 'deck.page' || t === 'deck.set_page' || t === 'deck.next_page' || t === 'deck.prev_page') {
      return { title: `Switch Page`, desc: `Target: ${a.page || t.replace('deck.', '')}` };
    }
    if (t === 'deck.cycle_brightness') return { title: 'Cycle Brightness', desc: '100% → 75% → 45% → 20%' };
    if (t === 'deck.sleep') return { title: 'Sleep Display', desc: 'Blank until tapped' };
    return { title: t, desc: '' };
  }

  function renderActionSection(kind, label, list, idx) {
    return `
      <div class="prop-group">
        <div class="group-label">
          <span>${label} (${list.length})</span>
          <button type="button" class="sm ghost" data-add-act="${kind}">+ Add Action</button>
        </div>
        ${list.length ? `<div class="acc-list">${list.map((a, i) => {
          const key = `act:${kind}:${i}`;
          const open = state.openItem === key;
          const info = describeAction(a);
          const condMatch = a.when ? evalConditionLocal(a.when) : null;
          return `<div class="acc-item ${open ? 'open' : ''} ${condMatch ? 'matched' : ''}">
            <div class="acc-summary" data-acc="${key}">
              <div class="acc-main">
                <div class="acc-title">${esc(info.title)}</div>
                <div class="acc-desc">${esc(info.desc)}</div>
              </div>
              <div class="acc-right">
                ${condMatch ? `<span class="live-dot" title="Condition matches now"></span>` : ''}
                <button type="button" class="icon-only ghost" data-adel="${kind}:${i}" title="Remove">×</button>
                <span class="acc-chev">▸</span>
              </div>
            </div>
            ${open ? `<div class="acc-detail">${renderActionDetail(kind, i, a, idx)}</div>` : ''}
          </div>`;
        }).join('')}</div>` : `<div class="empty-state">No ${label.toLowerCase()} actions${kind === 'press' ? ' (uses Tap Message if set)' : ''}.</div>`}
      </div>
    `;
  }

  function renderActionDetail(kind, i, a, idx) {
    const t = a.action || 'deck.toast';
    const normT = (t === 'deck.set_page' || t === 'deck.next_page' || t === 'deck.prev_page') ? 'deck.page' : t;
    const hasWhen = Boolean(a.when && typeof a.when === 'object');
    const pages = ensurePages();
    let rows = '';
    if (normT === 'ha.call_service') {
      const dataEntries = Object.entries(a.data || {});
      const pend = a.pending && typeof a.pending === 'object' ? a.pending : null;
      rows = `
        <div class="prop-row"><div class="prop-key">Service</div><div class="prop-val">${serviceBtnHtml(a.service, 'id="actSvcBtn"')}</div></div>
        <div class="prop-row"><div class="prop-key">Target Entity</div><div class="prop-val">${entityBtnHtml(a.target?.entity_id || '', 'Optional target entity…', 'id="actEntBtn"')}</div></div>
        <div class="prop-row">
          <div class="prop-key">Service Data</div>
          <div class="prop-val">
            ${dataEntries.map(([dk, dv], di) => `
              <div class="row nowrap" style="margin-bottom:5px">
                <input data-dfk="${di}" value="${esc(dk)}" placeholder="field" style="width:42%; padding:5px 8px">
                <input data-dfv="${di}" value="${esc(typeof dv === 'object' ? JSON.stringify(dv) : dv)}" placeholder="value" style="flex:1; padding:5px 8px">
                <button type="button" class="icon-only ghost" data-dfd="${di}">×</button>
              </div>
            `).join('')}
            <button type="button" class="sm ghost" id="btnAddDf">+ Data Field</button>
          </div>
        </div>
        <div class="prop-row"><div class="prop-key">Confirmation Toast</div><div class="prop-val"><input data-af="toast" value="${esc(a.toast || '')}" placeholder="Optional message after call"></div></div>
        <div class="prop-row">
          <div class="prop-key">Pending Overlay</div>
          <div class="prop-val"><label class="row" style="gap:6px; cursor:pointer"><input type="checkbox" id="chkPend" ${pend ? 'checked' : ''}> Show progress state while waiting</label></div>
        </div>
        ${pend ? `
          <div class="prop-row"><div class="prop-key">Pending Toast / Text</div><div class="prop-val"><div class="grid2"><input data-pf="toast" value="${esc(pend.toast || '')}" placeholder="Toast (e.g. Locking…)"><input data-pf="seconds" type="number" min="2" max="120" value="${esc(pend.seconds ?? 30)}" title="Timeout seconds"></div></div></div>
          <div class="prop-row"><div class="prop-key">Pending Icon / Color</div><div class="prop-val"><div class="row">${iconBtnHtml(pend.icon, 'id="btnPendIcon"')}${sevDotsHtml(pend.severity || 'info', 'id="pendSevBar"')}</div></div></div>
          <div class="prop-row"><div class="prop-key">Clear When Changed</div><div class="prop-val">${entityBtnHtml((pend.clear_on_change || [])[0] || '', 'Optional watched entity…', 'id="btnPendWatch"')}</div></div>
        ` : ''}
      `;
    } else if (normT === 'ha.adjust_climate') {
      rows = `
        <div class="prop-row"><div class="prop-key">Thermostat</div><div class="prop-val">${entityBtnHtml(a.entity_id, 'Choose climate entity…', 'id="btnClimEnt"')}</div></div>
        <div class="prop-row"><div class="prop-key">Label</div><div class="prop-val"><input data-af="label" value="${esc(a.label || '')}" placeholder="e.g. Upstairs"></div></div>
        <div class="prop-row">
          <div class="prop-key">Mode &amp; Step</div>
          <div class="prop-val">
            <div class="grid3">
              <select data-af="mode"><option value="single" ${a.mode === 'single' ? 'selected' : ''}>Single</option><option value="band" ${a.mode !== 'single' ? 'selected' : ''}>Heat/Cool Band</option></select>
              <select data-af="step"><option value="0.5" ${Number(a.step) === 0.5 ? 'selected' : ''}>0.5°</option><option value="1" ${Number(a.step || 1) === 1 ? 'selected' : ''}>1°</option><option value="2" ${Number(a.step) === 2 ? 'selected' : ''}>2°</option></select>
              <input data-af="timeout" type="number" min="4" max="60" value="${esc(a.timeout ?? 10)}" title="Idle timeout (s)">
            </div>
          </div>
        </div>
      `;
    } else if (normT === 'deck.toast') {
      const m = a.from_summary_entity ? 'summary' : (a.from_entity ? 'entity' : (isTpl(a.message) ? 'template' : 'literal'));
      rows = `
        <div class="prop-row">
          <div class="prop-key">Message Source</div>
          <div class="prop-val">
            <div class="grid2">
              <select id="selToastMode">
                <option value="literal" ${m === 'literal' ? 'selected' : ''}>Custom text</option>
                <option value="summary" ${m === 'summary' ? 'selected' : ''}>Summary sensor</option>
                <option value="entity" ${m === 'entity' ? 'selected' : ''}>Entity state</option>
                ${m === 'template' ? '<option value="template" selected>Custom template</option>' : ''}
              </select>
              <input data-af="seconds" type="number" min="1" max="30" step="0.5" value="${esc(a.seconds ?? 4)}" title="Duration (s)">
            </div>
          </div>
        </div>
        ${m === 'literal' ? `<div class="prop-row"><div class="prop-key">Message</div><div class="prop-val"><input data-af="message" value="${esc(a.message || '')}" placeholder="Message text"></div></div>` : ''}
        ${m === 'summary' ? `<div class="prop-row"><div class="prop-key">Summary Sensor</div><div class="prop-val">${entityBtnHtml(a.from_summary_entity, 'Choose summary sensor…', 'id="btnToastEnt"')}</div></div>` : ''}
        ${m === 'entity' ? `<div class="prop-row"><div class="prop-key">Entity</div><div class="prop-val">${entityBtnHtml(a.from_entity, 'Choose entity…', 'id="btnToastEnt"')}</div></div>` : ''}
        ${m === 'template' ? `<div class="prop-row"><div class="prop-key">Template</div><div class="prop-val">${tplNoteHtml(`act:${idx}:${kind}:${i}`, 'Custom Jinja template', a.message)}</div></div>` : ''}
      `;
    } else if (normT === 'deck.page') {
      const curPg = t === 'deck.next_page' ? 'next' : (t === 'deck.prev_page' ? 'prev' : String(a.page ?? 'next'));
      rows = `<div class="prop-row"><div class="prop-key">Target Page</div><div class="prop-val">
        <select data-af="page">
          <option value="next" ${curPg === 'next' ? 'selected' : ''}>Next Page</option>
          <option value="prev" ${curPg === 'prev' ? 'selected' : ''}>Previous Page</option>
          ${pages.map((p, pi) => `<option value="${esc(p.id || pi)}" ${curPg === String(p.id || pi) ? 'selected' : ''}>${esc(p.name || `Page ${pi + 1}`)}</option>`).join('')}
        </select>
      </div></div>`;
    }

    return `
      <div class="prop-list">
        <div class="prop-row">
          <div class="prop-key">Action Type</div>
          <div class="prop-val">
            <select id="selActType">
              <option value="ha.call_service" ${normT === 'ha.call_service' ? 'selected' : ''}>Call Home Assistant Service</option>
              <option value="deck.toast" ${normT === 'deck.toast' ? 'selected' : ''}>Show Message on Lower Display</option>
              <option value="ha.adjust_climate" ${normT === 'ha.adjust_climate' ? 'selected' : ''}>Adjust Thermostat Setpoint</option>
              <option value="deck.page" ${normT === 'deck.page' ? 'selected' : ''}>Switch Deck Page</option>
              <option value="deck.cycle_brightness" ${normT === 'deck.cycle_brightness' ? 'selected' : ''}>Cycle Brightness</option>
              <option value="deck.sleep" ${normT === 'deck.sleep' ? 'selected' : ''}>Sleep Display</option>
            </select>
          </div>
        </div>
        ${rows}
        <div class="prop-row">
          <div class="prop-key">Condition</div>
          <div class="prop-val"><label class="row" style="gap:6px; cursor:pointer"><input type="checkbox" id="chkActWhen" ${hasWhen ? 'checked' : ''}> Only run when condition matches</label></div>
        </div>
      </div>
      ${hasWhen ? `<div style="margin-top:10px">${renderConditionGroupHtml(a.when, `act_${kind}_${i}`)}</div>` : ''}
    `;
  }

  function renderKeyActionsTab(k, pressActs, holdActs, idx) {
    return renderActionSection('press', 'On Tap', pressActs, idx) + renderActionSection('hold', 'On Hold', holdActs, idx);
  }

  function wireKeyActionsTab(panel, k, idx) {
    const rerender = () => renderInspector();
    panel.querySelectorAll('[data-add-act]').forEach(b => b.onclick = () => {
      const kind = b.dataset.addAct;
      const field = kind === 'press' ? 'on_press' : 'on_hold';
      k[field] = [...(Array.isArray(k[field]) ? k[field] : []), { action: 'ha.call_service', service: 'homeassistant.toggle' }];
      state.openItem = `act:${kind}:${k[field].length - 1}`;
      setKeyObj(idx, k); rerender();
    });
    panel.querySelectorAll('[data-acc]').forEach(el => el.onclick = (e) => {
      if (e.target.closest('button')) return;
      state.openItem = state.openItem === el.dataset.acc ? null : el.dataset.acc;
      rerender();
    });
    panel.querySelectorAll('[data-adel]').forEach(b => b.onclick = () => {
      const [kind, iStr] = b.dataset.adel.split(':');
      const field = kind === 'press' ? 'on_press' : 'on_hold';
      k[field].splice(Number(iStr), 1);
      if (!k[field].length) delete k[field];
      state.openItem = null; setKeyObj(idx, k); rerender();
    });

    if (state.openItem?.startsWith('act:')) {
      const [, kind, iStr] = state.openItem.split(':');
      const i = Number(iStr);
      const field = kind === 'press' ? 'on_press' : 'on_hold';
      const list = k[field];
      const act = list?.[i];
      if (!act) return;

      $('selActType').onchange = (e) => {
        const t = e.target.value;
        if (t === 'ha.call_service') list[i] = { action: t, service: 'homeassistant.toggle' };
        else if (t === 'deck.toast') list[i] = { action: t, message: '', seconds: 4 };
        else if (t === 'ha.adjust_climate') list[i] = { action: t, entity_id: '', label: 'Thermostat', mode: 'band', step: 1, timeout: 10 };
        else if (t === 'deck.page') list[i] = { action: t, page: 'next' };
        else if (t === 'deck.cycle_brightness') list[i] = { action: t, levels: [100, 75, 45, 20] };
        else if (t === 'deck.sleep') list[i] = { action: t };
        setKeyObj(idx, k); rerender();
      };
      $('chkActWhen').onchange = (e) => {
        if (e.target.checked) act.when = { entity: '', op: 'eq', value: 'on' }; else delete act.when;
        setKeyObj(idx, k); rerender();
      };
      if (act.when && typeof act.when === 'object') {
        wireConditionGroup(panel, `act_${kind}_${i}`, () => act.when, (nc) => { act.when = nc; setKeyObj(idx, k); }, rerender);
      }
      if ($('actSvcBtn')) $('actSvcBtn').onclick = () => openServicePicker(act.service, (svc) => { act.service = svc; setKeyObj(idx, k); rerender(); });
      if ($('actEntBtn')) $('actEntBtn').onclick = () => openEntityPicker(act.target?.entity_id || '', {
        onSelect: (eid) => { if (eid) act.target = { ...(act.target || {}), entity_id: eid }; else delete act.target; setKeyObj(idx, k); rerender(); },
      });
      if ($('btnAddDf')) $('btnAddDf').onclick = () => {
        act.data = act.data || {};
        const hint = (state.serviceMap[act.service]?.fields || []).find(f => !(f in act.data)) || `field_${Object.keys(act.data).length + 1}`;
        act.data[hint] = ''; setKeyObj(idx, k); rerender();
      };
      Object.entries(act.data || {}).forEach(([,], di) => {
        const kI = panel.querySelector(`[data-dfk="${di}"]`);
        const vI = panel.querySelector(`[data-dfv="${di}"]`);
        const dB = panel.querySelector(`[data-dfd="${di}"]`);
        const rebuild = (nk, nv, del = false) => {
          const next = {};
          Object.entries(act.data || {}).forEach(([ok, ov], j) => {
            if (j === di) {
              if (!del && nk) next[nk] = nv === 'true' ? true : (nv === 'false' ? false : (nv !== '' && !isNaN(Number(nv)) ? Number(nv) : nv));
            } else next[ok] = ov;
          });
          if (Object.keys(next).length) act.data = next; else delete act.data;
          setKeyObj(idx, k);
        };
        if (kI) kI.onchange = () => { rebuild(kI.value.trim(), vI.value); rerender(); };
        if (vI) vI.oninput = () => rebuild(kI.value.trim(), vI.value);
        if (dB) dB.onclick = () => { rebuild('', '', true); rerender(); };
      });
      if ($('chkPend')) $('chkPend').onchange = (e) => {
        if (e.target.checked) act.pending = { icon: 'mdi:timer-sand', severity: 'info', toast: 'Working…', seconds: 30 };
        else delete act.pending;
        setKeyObj(idx, k); rerender();
      };
      panel.querySelectorAll('[data-pf]').forEach(inp => inp.oninput = (e) => {
        act.pending = act.pending || {};
        act.pending[inp.dataset.pf] = inp.dataset.pf === 'seconds' ? Number(e.target.value) : e.target.value;
        setKeyObj(idx, k);
      });
      if ($('btnPendIcon')) $('btnPendIcon').onclick = () => openIconPicker(act.pending?.icon, (ic) => { if (ic) act.pending.icon = ic; else delete act.pending.icon; setKeyObj(idx, k); rerender(); });
      $('pendSevBar')?.querySelectorAll('.sdot').forEach(b => b.onclick = () => { act.pending.severity = b.dataset.sev; setKeyObj(idx, k); rerender(); });
      if ($('btnPendWatch')) $('btnPendWatch').onclick = () => openEntityPicker((act.pending?.clear_on_change || [])[0] || '', {
        onSelect: (eid) => { if (eid) act.pending.clear_on_change = [eid]; else delete act.pending.clear_on_change; setKeyObj(idx, k); rerender(); },
      });
      if ($('btnClimEnt')) $('btnClimEnt').onclick = () => openEntityPicker(act.entity_id, {
        domainFilter: 'climate',
        onSelect: (eid) => { act.entity_id = eid; if (!act.label) act.label = entityName(eid); setKeyObj(idx, k); rerender(); },
      });
      if ($('selToastMode')) $('selToastMode').onchange = (e) => {
        const m = e.target.value; delete act.from_summary_entity; delete act.from_entity;
        if (m === 'summary') { delete act.message; act.from_summary_entity = ''; }
        else if (m === 'entity') { delete act.message; act.from_entity = ''; }
        else if (m === 'literal') act.message = isTpl(act.message) ? '' : (act.message || '');
        setKeyObj(idx, k); rerender();
      };
      if ($('btnToastEnt')) $('btnToastEnt').onclick = () => openEntityPicker(act.from_summary_entity ?? act.from_entity, {
        domainFilter: 'from_summary_entity' in act ? 'sensor' : '',
        onSelect: (eid) => { if ('from_summary_entity' in act) act.from_summary_entity = eid; else act.from_entity = eid; setKeyObj(idx, k); rerender(); },
      });
      panel.querySelectorAll('[data-af]').forEach(inp => {
        const fn = (e) => {
          const af = inp.dataset.af; const v = e.target.value;
          if (af === 'seconds' || af === 'step' || af === 'timeout') act[af] = Number(v) || 0;
          else if (af === 'page') { act.action = 'deck.page'; act.page = v; }
          else if (v === '' && af === 'toast') delete act.toast;
          else act[af] = v;
          setKeyObj(idx, k);
        };
        inp.oninput = fn; inp.onchange = fn;
      });
      wireTplNotes(panel, (tk, val, toVisual) => { act.message = toVisual ? '' : val; setKeyObj(idx, k); }, rerender);
    }
  }

  // ==================== LOWER DISPLAY (INFOBAR) INSPECTOR ====================
  function renderInfobarInspector(panel) {
    const bar = state.parsed.infobar = state.parsed.infobar || {};
    const leds = state.parsed.touch_leds = state.parsed.touch_leds || {};
    const rerender = () => renderInspector();
    const hasRules = Array.isArray(bar.rules);
    const barIsTpl = !hasRules && (isTpl(bar.severity) || isTpl(bar.center));
    const ledsIsTpl = isTpl(leds.severity);
    const rules = hasRules ? bar.rules : [];

    panel.innerHTML = `
      <div class="insp-head">
        <div>
          <div class="insp-title">Lower Display &amp; Touch LEDs</div>
          <div class="insp-sub">Shows highest-priority matching rule, or default text when everything is clear.</div>
        </div>
        ${!barIsTpl ? `<button type="button" class="sm pri" id="btnAddBarRule">+ Add Rule</button>` : ''}
      </div>
      <div class="insp-body">
        ${barIsTpl ? `
          <div class="prop-group">${tplNoteHtml('infobar:tpl', 'Lower display uses custom Jinja templates', '')}</div>
          ${state.expandedTpl['infobar:tpl'] ? `
            <div class="prop-group">
              <label class="sub-label">Severity Template</label>
              <textarea id="bSevTpl" rows="4" style="width:100%">${esc(bar.severity || '')}</textarea>
              <label class="sub-label" style="margin-top:8px">Center Text Template</label>
              <textarea id="bCtrTpl" rows="5" style="width:100%">${esc(bar.center || '')}</textarea>
            </div>
          ` : ''}
        ` : `
          <div class="prop-group">
            <div class="group-label"><span>Default (No Alerts)</span></div>
            <div class="prop-list">
              <div class="prop-row"><div class="prop-key">Message</div><div class="prop-val"><input id="bDefCenter" value="${esc(bar.default_center ?? bar.center ?? 'ALL OK')}"></div></div>
              <div class="prop-row"><div class="prop-key">Color</div><div class="prop-val">${sevDotsHtml(bar.default_severity ?? bar.severity ?? 'ok', 'id="bDefSev"')}</div></div>
            </div>
          </div>

          <div class="prop-group">
            <div class="group-label"><span>Priority Rules (${rules.length})</span><span style="text-transform:none; letter-spacing:0; font-weight:500">Top match wins</span></div>
            ${rules.length ? `<div class="acc-list">${rules.map((r, ri) => {
              const key = `bar:${ri}`;
              const open = state.openItem === key;
              const matched = evalConditionLocal(r.when);
              const sev = r.severity || 'warn';
              const msgMode = r.text_from_summary ? 'summary' : (r.text_from_entity ? 'entity' : 'literal');
              const label = r.text_from_summary ? `${entityName(r.text_from_summary)} message` : (r.text_from_entity ? `${entityName(r.text_from_entity)} state` : (r.center || '(No message)'));
              return `<div class="acc-item ${open ? 'open' : ''} ${matched ? 'matched' : ''}">
                <div class="acc-summary" data-acc="${key}">
                  <span class="acc-dot" style="background:${SEV_COLORS[sev] || '#eab308'}"></span>
                  <div class="acc-main">
                    <div class="acc-title">${esc(label)}</div>
                    <div class="acc-desc">${esc(describeCondition(r.when))}</div>
                  </div>
                  <div class="acc-right">
                    ${matched ? `<span class="live-dot" title="Matches now"></span>` : ''}
                    <button type="button" class="icon-only ghost" data-bup="${ri}" ${ri === 0 ? 'disabled' : ''}>↑</button>
                    <button type="button" class="icon-only ghost" data-bdn="${ri}" ${ri === rules.length - 1 ? 'disabled' : ''}>↓</button>
                    <button type="button" class="icon-only ghost" data-bdel="${ri}">×</button>
                    <span class="acc-chev">▸</span>
                  </div>
                </div>
                ${open ? `<div class="acc-detail">
                  ${renderConditionGroupHtml(r.when, `br_${ri}`)}
                  <div style="margin-top:12px; padding-top:12px; border-top:1px solid var(--line)">
                    <div class="prop-list">
                      <div class="prop-row"><div class="prop-key">Severity</div><div class="prop-val">${sevDotsHtml(sev, `data-bsev="${ri}"`)}</div></div>
                      <div class="prop-row">
                        <div class="prop-key">Display Text</div>
                        <div class="prop-val">
                          <div class="grid2">
                            <select data-bmm="${ri}">
                              <option value="literal" ${msgMode === 'literal' ? 'selected' : ''}>Custom text</option>
                              <option value="summary" ${msgMode === 'summary' ? 'selected' : ''}>Summary sensor message</option>
                              <option value="entity" ${msgMode === 'entity' ? 'selected' : ''}>Entity state</option>
                            </select>
                            ${msgMode === 'literal' ? `<input data-btxt="${ri}" value="${esc(r.center || '')}" placeholder="Message">` : ''}
                            ${msgMode === 'summary' ? entityBtnHtml(r.text_from_summary, 'Choose summary sensor…', `data-bent="${ri}:summary"`) : ''}
                            ${msgMode === 'entity' ? entityBtnHtml(r.text_from_entity, 'Choose entity…', `data-bent="${ri}:entity"`) : ''}
                          </div>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>` : ''}
              </div>`;
            }).join('')}</div>` : '<div class="empty-state">No priority rules yet.</div>'}
          </div>
        `}

        <div class="prop-group">
          <div class="group-label"><span>Touch Point LEDs</span></div>
          <div class="prop-list">
            ${ledsIsTpl ? `<div class="prop-row"><div class="prop-key">Mode</div><div class="prop-val">${tplNoteHtml('leds:tpl', 'Custom Jinja template', leds.severity)}</div></div>` : `
              <div class="prop-row">
                <div class="prop-key">Color Source</div>
                <div class="prop-val">
                  <select id="selLedMode">
                    <option value="follow" ${!leds.severity ? 'selected' : ''}>Follow Lower Display</option>
                    <option value="fixed" ${leds.severity ? 'selected' : ''}>Fixed Severity Color</option>
                  </select>
                </div>
              </div>
              ${leds.severity ? `<div class="prop-row"><div class="prop-key">Fixed Color</div><div class="prop-val">${sevDotsHtml(leds.severity, 'id="ledSevBar"')}</div></div>` : ''}
            `}
          </div>
        </div>
      </div>
    `;

    if (barIsTpl) {
      wireTplNotes(panel, (tk, val, toVisual) => {
        if (tk === 'infobar:tpl' && toVisual) { delete bar.severity; delete bar.center; bar.default_severity = 'ok'; bar.default_center = 'ALL OK'; bar.rules = []; syncParsedToYaml(); }
      }, rerender);
      if ($('bSevTpl')) $('bSevTpl').oninput = (e) => { bar.severity = e.target.value; syncParsedToYaml(); };
      if ($('bCtrTpl')) $('bCtrTpl').oninput = (e) => { bar.center = e.target.value; syncParsedToYaml(); };
    } else {
      $('bDefCenter').oninput = (e) => { if (hasRules) bar.default_center = e.target.value; else bar.center = e.target.value; syncParsedToYaml(); };
      $('bDefSev').querySelectorAll('.sdot').forEach(b => b.onclick = () => { if (hasRules) bar.default_severity = b.dataset.sev; else bar.severity = b.dataset.sev; syncParsedToYaml(); rerender(); });
      $('btnAddBarRule').onclick = () => {
        if (!Array.isArray(bar.rules)) { bar.default_severity = bar.severity || 'ok'; bar.default_center = bar.center || 'ALL OK'; delete bar.severity; delete bar.center; bar.rules = []; }
        bar.rules.push({ when: { entity: '', op: 'eq', value: 'on' }, severity: 'warn', center: 'Alert' });
        state.openItem = `bar:${bar.rules.length - 1}`;
        syncParsedToYaml(); rerender();
      };
      panel.querySelectorAll('[data-acc]').forEach(el => el.onclick = (e) => {
        if (e.target.closest('button')) return;
        state.openItem = state.openItem === el.dataset.acc ? null : el.dataset.acc;
        rerender();
      });
      panel.querySelectorAll('[data-bup]').forEach(b => b.onclick = () => {
        const i = Number(b.dataset.bup); [bar.rules[i - 1], bar.rules[i]] = [bar.rules[i], bar.rules[i - 1]];
        if (state.openItem === `bar:${i}`) state.openItem = `bar:${i - 1}`;
        syncParsedToYaml(); rerender();
      });
      panel.querySelectorAll('[data-bdn]').forEach(b => b.onclick = () => {
        const i = Number(b.dataset.bdn); [bar.rules[i], bar.rules[i + 1]] = [bar.rules[i + 1], bar.rules[i]];
        if (state.openItem === `bar:${i}`) state.openItem = `bar:${i + 1}`;
        syncParsedToYaml(); rerender();
      });
      panel.querySelectorAll('[data-bdel]').forEach(b => b.onclick = () => {
        bar.rules.splice(Number(b.dataset.bdel), 1); state.openItem = null; syncParsedToYaml(); rerender();
      });
      if (state.openItem?.startsWith('bar:')) {
        const ri = Number(state.openItem.split(':')[1]);
        const r = bar.rules?.[ri];
        if (r) {
          wireConditionGroup(panel, `br_${ri}`, () => r.when, (nc) => { r.when = nc; syncParsedToYaml(); }, rerender);
          panel.querySelector(`[data-bsev="${ri}"]`)?.querySelectorAll('.sdot').forEach(b => b.onclick = () => { r.severity = b.dataset.sev; syncParsedToYaml(); rerender(); });
          panel.querySelector(`[data-bmm="${ri}"]`).onchange = (e) => {
            const m = e.target.value; delete r.text_from_summary; delete r.text_from_entity; delete r.center;
            if (m === 'summary') r.text_from_summary = ''; else if (m === 'entity') r.text_from_entity = ''; else r.center = '';
            syncParsedToYaml(); rerender();
          };
          const txt = panel.querySelector(`[data-btxt="${ri}"]`); if (txt) txt.oninput = (e) => { r.center = e.target.value; syncParsedToYaml(); };
          panel.querySelectorAll(`[data-bent^="${ri}:"]`).forEach(btn => {
            const sub = btn.dataset.bent.split(':').pop();
            btn.onclick = () => openEntityPicker(sub === 'summary' ? r.text_from_summary : r.text_from_entity, {
              domainFilter: sub === 'summary' ? 'sensor' : '',
              onSelect: (eid) => { if (sub === 'summary') r.text_from_summary = eid; else r.text_from_entity = eid; syncParsedToYaml(); rerender(); },
            });
          });
        }
      }
    }

    if (ledsIsTpl) {
      wireTplNotes(panel, (tk, val, toVisual) => {
        if (tk === 'leds:tpl') { if (toVisual) delete leds.severity; else leds.severity = val; syncParsedToYaml(); }
      }, rerender);
    } else {
      $('selLedMode').onchange = (e) => { if (e.target.value === 'follow') delete leds.severity; else leds.severity = 'ok'; syncParsedToYaml(); rerender(); };
      $('ledSevBar')?.querySelectorAll('.sdot').forEach(b => b.onclick = () => { leds.severity = b.dataset.sev; syncParsedToYaml(); rerender(); });
    }
  }

  // ==================== DECK SETTINGS INSPECTOR ====================
  function renderSettingsInspector(panel) {
    const d = state.parsed.deck = state.parsed.deck || {};
    const h = state.parsed.homeassistant = state.parsed.homeassistant || {};
    const rerender = () => renderInspector();
    const nightIsTpl = !d.night_mode_when && isTpl(d.night_mode);
    const nightEnabled = Boolean(d.night_mode_when);
    const liveAgent = (state.overview?.agents || []).find(a => a.deck_id === state.deckId && a.online);
    const liveHealth = liveAgent?.health || null;
    const isNightNow = liveHealth ? Boolean(liveHealth.night_mode) : Boolean(state.preview?.night_mode_evaluated && !state.preview?.crit_breakout);
    const isCritBreakout = Boolean(state.preview?.crit_breakout && state.preview?.night_mode_evaluated);
    const appliedB = liveHealth?.applied_brightness;
    const activeBadge = '<span class="pill ok" style="margin-left:6px; padding:1px 6px; font-size:10px">Active</span>';
    const liveBanner = liveHealth
      ? `Currently active on deck: <b>${isCritBreakout ? 'Critical Breakout' : (isNightNow ? 'Night Mode' : 'Day Mode')}</b>${appliedB != null ? ` · <b>${appliedB}%</b> backlight` : ''}`
      : 'Brightness, timing, night mode, and Home Assistant connection.';

    panel.innerHTML = `
      <div class="insp-head">
        <div>
          <div class="insp-title">Deck Settings</div>
          <div class="insp-sub">${liveBanner}</div>
        </div>
      </div>
      <div class="insp-body">
        <div class="prop-group">
          <div class="group-label"><span>Brightness</span></div>
          <div class="prop-list">
            <div class="prop-row"><div class="prop-key">Day · <b id="vBri">${esc(d.brightness ?? 80)}%</b>${!isNightNow && !isCritBreakout ? activeBadge : ''}</div><div class="prop-val"><input id="sBri" type="range" min="5" max="100" value="${esc(d.brightness ?? 80)}" style="width:100%"></div></div>
            <div class="prop-row"><div class="prop-key">Night · <b id="vNBri">${esc(d.night_brightness ?? 12)}%</b>${isNightNow ? activeBadge : ''}</div><div class="prop-val"><input id="sNBri" type="range" min="1" max="100" value="${esc(d.night_brightness ?? 12)}" style="width:100%"></div></div>
            <div class="prop-row"><div class="prop-key">Night Touch Wake · <b id="vWBri">${esc(d.night_wake_brightness ?? d.wake_brightness ?? 55)}%</b></div><div class="prop-val"><input id="sWBri" type="range" min="5" max="100" value="${esc(d.night_wake_brightness ?? d.wake_brightness ?? 55)}" style="width:100%"></div></div>
            <div class="prop-row"><div class="prop-key">Critical Alert · <b id="vCBri">${esc(d.crit_brightness ?? 75)}%</b>${isCritBreakout ? activeBadge : ''}</div><div class="prop-val"><input id="sCBri" type="range" min="10" max="100" value="${esc(d.crit_brightness ?? 75)}" style="width:100%"></div></div>
            <div class="prop-row"><div class="prop-key">Dark Night Palette</div><div class="prop-val"><label class="row" style="gap:6px; cursor:pointer; font-size:12.5px"><input type="checkbox" id="chkNightPalette" ${d.night_palette !== false ? 'checked' : ''}> Use dark low-glare colors in Night Mode</label></div></div>
          </div>
        </div>

        <div class="prop-group">
          <div class="group-label">
            <span>Automatic Night Mode</span>
            ${!nightIsTpl ? `<label class="row" style="gap:5px; text-transform:none; letter-spacing:0; font-weight:500; cursor:pointer"><input type="checkbox" id="chkNight" ${nightEnabled ? 'checked' : ''}> Enabled</label>` : ''}
          </div>
          ${nightIsTpl ? tplNoteHtml('deck:night', 'Custom Jinja template', d.night_mode) : (
            nightEnabled
              ? `<div class="panel-pad" style="background:var(--surface2); border:1px solid var(--line); border-radius:10px">${renderConditionGroupHtml(d.night_mode_when, 'nm')}</div>`
              : '<div class="empty-state">Disabled — deck stays at day brightness.</div>'
          )}
        </div>

        <div class="prop-group">
          <div class="group-label"><span>Connection &amp; Input</span></div>
          <div class="prop-list">
            <div class="prop-row"><div class="prop-key">Home Assistant URL</div><div class="prop-val"><input id="sHaUrl" value="${esc(h.url || '')}" placeholder="https://home.example.com"></div></div>
            <div class="prop-row"><div class="prop-key">Hold Threshold (ms)</div><div class="prop-val"><input id="sHold" type="number" min="200" max="3000" step="50" value="${esc(d.hold_ms ?? 650)}"></div></div>
            <div class="prop-row"><div class="prop-key">Stale Timeout (s)</div><div class="prop-val"><input id="sStale" type="number" min="8" max="60" value="${esc(h.stale_timeout_seconds ?? 15)}"></div></div>
          </div>
        </div>
      </div>
    `;

    $('sBri').oninput = (e) => { d.brightness = Number(e.target.value); $('vBri').textContent = `${d.brightness}%`; syncParsedToYaml(); };
    $('sNBri').oninput = (e) => { d.night_brightness = Number(e.target.value); $('vNBri').textContent = `${d.night_brightness}%`; syncParsedToYaml(); };
    $('sWBri').oninput = (e) => { d.night_wake_brightness = Number(e.target.value); $('vWBri').textContent = `${d.night_wake_brightness}%`; syncParsedToYaml(); };
    $('sCBri').oninput = (e) => { d.crit_brightness = Number(e.target.value); $('vCBri').textContent = `${d.crit_brightness}%`; syncParsedToYaml(); };
    $('chkNightPalette').onchange = (e) => { d.night_palette = e.target.checked; syncParsedToYaml(); };
    $('sHaUrl').oninput = (e) => { h.url = e.target.value; syncParsedToYaml(); };
    $('sHold').oninput = (e) => { d.hold_ms = Number(e.target.value); syncParsedToYaml(); };
    $('sStale').oninput = (e) => { h.stale_timeout_seconds = Number(e.target.value); syncParsedToYaml(); };

    if (nightIsTpl) {
      wireTplNotes(panel, (tk, val, toVisual) => {
        if (toVisual) { delete d.night_mode; d.night_mode_when = { match: 'all', conditions: [{ entity: 'sun.sun', op: 'eq', value: 'below_horizon' }] }; }
        else d.night_mode = val;
        syncParsedToYaml();
      }, rerender);
    } else {
      $('chkNight').onchange = (e) => {
        delete d.night_mode;
        if (e.target.checked) d.night_mode_when = { match: 'all', conditions: [{ entity: 'sun.sun', op: 'eq', value: 'below_horizon' }] };
        else delete d.night_mode_when;
        syncParsedToYaml(); rerender();
      };
      if (d.night_mode_when) wireConditionGroup(panel, 'nm', () => d.night_mode_when, (nc) => { d.night_mode_when = nc; syncParsedToYaml(); }, rerender);
    }
  }

  function wireTplNotes(container, onUpdate, rerender) {
    container.querySelectorAll('[data-tpl-toggle]').forEach(b => b.onclick = () => {
      const tk = b.dataset.tplToggle; state.expandedTpl[tk] = !state.expandedTpl[tk]; rerender();
    });
    container.querySelectorAll('[data-tpl-visual]').forEach(b => b.onclick = () => {
      if (!confirm('Replace this custom template with visual controls? (Unsaved until you click Save & Push.)')) return;
      onUpdate(b.dataset.tplVisual, '', true); rerender();
    });
    container.querySelectorAll('[data-tpl-edit]').forEach(ta => ta.oninput = (e) => onUpdate(ta.dataset.tplEdit, e.target.value, false));
  }

  // ==================== Devices Table ====================
  function renderAgentsTable() {
    const body = $('agentsBody');
    const ov = state.overview;
    if (!ov) return;
    if (!ov.agents.length) { body.innerHTML = '<tr><td colspan="7" class="mut">No devices paired yet.</td></tr>'; return; }
    const decksById = Object.fromEntries(ov.decks.map(d => [d.id, d]));
    body.innerHTML = ov.agents.map(a => {
      const d = decksById[a.deck_id];
      const cfgMatch = d && a.config_hash && a.config_hash === d.config_hash;
      const pkgMatch = a.package_sha256 && a.package_sha256 === ov.package.package_sha256;
      const h = a.health || {};
      return `<tr>
        <td><b>${esc(a.name)}</b><div class="mut" style="font-size:11.5px">${esc(a.hostname || a.id)} · ${esc(a.ip || '—')}</div></td>
        <td><select class="agent-deck" data-aid="${esc(a.id)}">${ov.decks.map(dk => `<option value="${esc(dk.id)}" ${dk.id === a.deck_id ? 'selected' : ''}>${esc(dk.id)}</option>`).join('')}</select></td>
        <td>${h.deck_connected ? '<span class="pill ok">Connected</span>' : '<span class="pill bad">Disconnected</span>'}</td>
        <td>${h.ha_live ? '<span class="pill ok">OK</span>' : `<span class="pill warn">${esc(h.ha_disconnect_reason || 'Offline')}</span>`}</td>
        <td><span class="pill ${pkgMatch ? 'ok' : 'warn'}">v${esc(a.code_version || '?')}</span></td>
        <td><span class="pill ${cfgMatch ? 'ok' : 'warn'}">${cfgMatch ? 'Synced' : 'Out of sync'}</span></td>
        <td>
          <div class="row" style="gap:4px">
            <button class="sm" data-cmd="config_updated" data-aid="${esc(a.id)}">Sync</button>
            <button class="sm" data-cmd="code_updated" data-aid="${esc(a.id)}">Update</button>
            <button class="sm" data-cmd="restart" data-aid="${esc(a.id)}">Restart</button>
            <button class="sm danger" data-del-agent="${esc(a.id)}">Revoke</button>
          </div>
        </td>
      </tr>`;
    }).join('');

    body.querySelectorAll('.agent-deck').forEach(sel => sel.onchange = async () => {
      try { await api(`api/agents/${encodeURIComponent(sel.dataset.aid)}`, { method: 'PATCH', body: { deck_id: sel.value } }); toast(`Assigned ${sel.value}.yaml`); loadOverview(); } catch (e) { toast(e.message); }
    });
    body.querySelectorAll('[data-cmd]').forEach(btn => btn.onclick = async () => {
      try { const r = await api(`api/agents/${encodeURIComponent(btn.dataset.aid)}/command`, { body: { command: btn.dataset.cmd } }); toast(r.delivered ? `Sent ${btn.dataset.cmd}` : 'Queued'); } catch (e) { toast(e.message); }
    });
    body.querySelectorAll('[data-del-agent]').forEach(btn => btn.onclick = async () => {
      if (!confirm('Revoke this agent?')) return;
      try { await api(`api/agents/${encodeURIComponent(btn.dataset.delAgent)}`, { method: 'DELETE' }); toast('Revoked'); loadOverview(); } catch (e) { toast(e.message); }
    });
  }

  async function saveDeck() {
    const btn = $('btnSave');
    btn.disabled = true;
    btn.textContent = 'Saving…';
    try {
      if (state.activeTab === 'yaml') {
        state.yaml = $('yamlArea').value;
      } else if (state.parsed) {
        await flushParsedToYaml();
      }
      const saved = await api(`api/decks/${encodeURIComponent(state.deckId)}`, { method: 'PUT', body: { yaml: state.yaml } });
      state.yaml = saved.yaml; state.parsed = saved.parsed; state.savedHash = saved.config_hash; state.history = saved.history || [];
      $('yamlArea').value = state.yaml;
      setDirty(false); showErr('');
      const synced = saved.synced_agents ?? 0;
      const pushed = saved.pushed_agents ?? 0;
      const sec = saved.sync_ms ? ` (${(saved.sync_ms / 1000).toFixed(1)}s)` : '';
      toast(pushed > 0
        ? (synced >= pushed ? `Saved & synced to ${synced} device${synced > 1 ? 's' : ''}${sec}` : `Saved · pushed to ${pushed} (${synced} confirmed)`)
        : `Saved ${saved.id}.yaml`);
      await Promise.all([loadOverview(), refreshPreview()]);
      if (state.activeTab === 'visual') renderInspector();
    } catch (e) { showErr(e.message); toast(`Save failed: ${e.message}`); }
    finally {
      btn.disabled = false;
      btn.textContent = 'Save & Push';
    }
  }

  async function loadHACatalogs() {
    try {
      const [entRes, svcRes] = await Promise.all([api('api/ha/entities'), api('api/ha/services')]);
      state.entities = entRes.entities || [];
      state.entityMap = Object.fromEntries(state.entities.map(e => [e.entity_id, e]));
      state.services = svcRes.services || [];
      state.serviceMap = Object.fromEntries(state.services.map(s => [s.service, s]));
      if (state.parsed) renderInspector();
    } catch (_) {}
  }

  // Global bindings
  document.querySelectorAll('.tab').forEach(b => b.onclick = () => switchTab(b.dataset.tab));
  $('btnSave').onclick = saveDeck;
  $('deckSelect').onchange = e => loadDeck(e.target.value);
  $('btnNewDeck').onclick = async () => {
    const id = prompt('New deck ID (lowercase letters, numbers, hyphens):');
    if (!id) return;
    try { await api('api/decks', { body: { id, clone_from: state.deckId } }); await loadOverview(); await loadDeck(id); } catch (e) { toast(e.message); }
  };
  const selectInfobar = () => { state.selected = { kind: 'infobar' }; state.openItem = null; renderNeoChassis(); renderInspector(); };
  $('neoBar').onclick = selectInfobar;
  $('btnSelectInfobar').onclick = selectInfobar;
  $('btnDeckSettings').onclick = async () => {
    state.selected = { kind: 'settings' }; state.openItem = null;
    renderNeoChassis(); renderInspector();
    await Promise.all([loadOverview(), refreshPreview()]);
    if (state.selected.kind === 'settings') renderInspector();
  };
  $('btnNightToggle').onclick = () => { state.nightMode = state.nightMode === null ? true : (state.nightMode === true ? false : null); refreshPreview(); };
  $('btnRefreshPreview').onclick = () => refreshPreview();
  $('yamlArea').oninput = () => { state.yaml = $('yamlArea').value; setDirty(true); };
  $('btnValidateYaml').onclick = async () => { state.yaml = $('yamlArea').value; await parseCurrentYamlAndRender(); if (!$('errBanner').textContent) toast('YAML valid'); };
  $('historySelect').onchange = e => { $('btnRestoreRev').disabled = !e.target.value; };
  $('btnRestoreRev').onclick = async () => {
    const rev = $('historySelect').value;
    if (!rev || !confirm(`Restore ${rev}?`)) return;
    try { await api(`api/decks/${encodeURIComponent(state.deckId)}/restore`, { body: { revision: rev } }); await loadDeck(state.deckId); await loadOverview(); toast('Restored & pushed'); } catch (e) { toast(e.message); }
  };
  $('btnRefreshDevices').onclick = loadOverview;
  $('btnGenPair').onclick = async () => {
    try {
      const res = await api('api/agents/pair', { body: { deck_id: $('pairDeck').value, name: $('pairName').value } });
      $('pairCmd').textContent = res.install_command; $('pairExpires').textContent = `Code ${res.code} · 15 min`;
      $('pairResult').style.display = 'block';
    } catch (e) { toast(e.message); }
  };
  $('btnCopyPair').onclick = () => { navigator.clipboard?.writeText($('pairCmd').textContent || ''); toast('Copied'); };

  (async () => {
    try {
      await loadOverview();
      loadHACatalogs();
      await loadDeck(state.deckId);
      setInterval(() => {
        const unsynced = (state.overview?.agents || []).some(a => a.deck_id === state.deckId && a.config_hash !== state.savedHash);
        if (state.activeTab === 'devices' || unsynced) loadOverview();
      }, 5000);
    } catch (e) { showErr(e.message); }
  })();
})();
