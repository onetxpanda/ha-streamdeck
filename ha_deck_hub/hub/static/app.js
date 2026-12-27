(() => {
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const isTpl = (v) => typeof v === 'string' && (v.includes('{{') || v.includes('{%'));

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

  const SWATCHES = ['#fb923c', '#38bdf8', '#22c55e', '#eab308', '#ef4444', '#a855f7', '#475569', '#ffffff'];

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
    preview: null,
    clipboardKey: null,
    entities: [],
    entityMap: {},
    services: [],
    serviceMap: {},
    expandedTpl: {}, // key -> true when user explicitly opens a legacy template box
  };

  let previewTimer = null;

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

  function toast(msg, ms = 2800) {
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
    if (tab === 'yaml') {
      $('yamlArea').value = state.yaml;
    } else if (tab === 'visual') {
      parseCurrentYamlAndRender();
    } else if (tab === 'devices') {
      loadOverview();
    }
  }

  // ==================== Modal Pickers (MDI Icon / HA Entity / HA Service) ====================
  function closeModal() {
    $('pickerModal').classList.remove('open');
  }
  $('modalClose').onclick = closeModal;
  $('pickerModal').onclick = (e) => { if (e.target === $('pickerModal')) closeModal(); };

  function openIconPicker(currentIcon, onSelect) {
    $('modalTitle').textContent = 'Choose MDI Icon';
    $('modalQuery').placeholder = 'Search 7,000+ icons (e.g. light, therm, fire, lock, fan, home)…';
    $('modalQuery').value = '';
    $('modalChips').innerHTML = [
      { label: 'Popular', q: '' },
      { label: 'Climate', q: 'therm' },
      { label: 'Lights', q: 'light' },
      { label: 'Doors/Locks', q: 'lock' },
      { label: 'Media', q: 'volume' },
      { label: 'Alerts', q: 'alert' },
      { label: 'Clear Icon', clear: true },
    ].map(c => `<button class="chip" data-q="${esc(c.q ?? '')}" data-clear="${c.clear ? '1' : ''}">${esc(c.label)}</button>`).join('');

    const runSearch = async (q) => {
      try {
        const res = await api(`api/mdi/search?q=${encodeURIComponent(q)}`);
        const body = $('modalBody');
        if (!res.icons.length) {
          body.innerHTML = '<div class="mut">No matching icons.</div>';
          return;
        }
        body.innerHTML = `<div class="mdi-grid">${res.icons.map(name => `
          <div class="mdi-item" data-val="${esc(name)}" title="${esc(name)}">
            <img src="api/mdi/icon?name=${encodeURIComponent(name)}" alt="">
            <span>${esc(name.replace(/^mdi:/, ''))}</span>
          </div>
        `).join('')}</div>`;
        body.querySelectorAll('.mdi-item').forEach(el => {
          el.onclick = () => { onSelect(el.dataset.val); closeModal(); };
        });
      } catch (e) {
        $('modalBody').innerHTML = `<div class="err">${esc(e.message)}</div>`;
      }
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
    $('modalTitle').textContent = opts.title || 'Choose Home Assistant Entity';
    $('modalQuery').placeholder = 'Search by friendly name or entity_id…';
    $('modalQuery').value = '';

    const commonDomains = ['', 'sensor', 'binary_sensor', 'climate', 'light', 'switch', 'lock', 'button', 'input_select', 'cover', 'script', 'scene', 'sun'];
    const renderChips = () => {
      $('modalChips').innerHTML = commonDomains.map(d =>
        `<button class="chip ${domain === d ? 'active' : ''}" data-dom="${esc(d)}">${d || 'All'}</button>`
      ).join('') + (currentEntity ? `<button class="chip" data-clear="1">Clear</button>` : '');
      $('modalChips').querySelectorAll('.chip').forEach(ch => {
        ch.onclick = () => {
          if (ch.dataset.clear) { onSelect(''); closeModal(); return; }
          domain = ch.dataset.dom;
          renderChips();
          renderList();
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
      if (!filtered.length) {
        body.innerHTML = '<div class="mut">No matching entities.</div>';
        return;
      }
      body.innerHTML = `<div class="pick-list">${filtered.map(e => `
        <button class="pick-item" data-eid="${esc(e.entity_id)}">
          <div style="min-width:0">
            <div style="font-weight:600; color:var(--text)">${esc(e.name || e.entity_id)}</div>
            <div class="mut mono" style="font-size:11.5px">${esc(e.entity_id)}</div>
          </div>
          <span class="pill" style="max-width:150px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap">${esc(e.state)}</span>
        </button>
      `).join('')}</div>`;
      body.querySelectorAll('.pick-item').forEach(el => {
        el.onclick = () => { onSelect(el.dataset.eid); closeModal(); };
      });
    };

    renderChips();
    renderList();
    $('modalQuery').oninput = renderList;
    $('pickerModal').classList.add('open');
    $('modalQuery').focus();
  }

  function openServicePicker(currentService, onSelect) {
    let domain = '';
    $('modalTitle').textContent = 'Choose Home Assistant Service';
    $('modalQuery').placeholder = 'Search services (e.g. toggle, light, lock, button.press, script)…';
    $('modalQuery').value = '';

    const commonDomains = ['', 'homeassistant', 'light', 'switch', 'lock', 'button', 'climate', 'cover', 'script', 'scene', 'input_select', 'notify'];
    const renderChips = () => {
      $('modalChips').innerHTML = commonDomains.map(d =>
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
      if (!filtered.length) {
        body.innerHTML = '<div class="mut">No matching services.</div>';
        return;
      }
      body.innerHTML = `<div class="pick-list">${filtered.map(s => `
        <button class="pick-item" data-svc="${esc(s.service)}">
          <div style="min-width:0">
            <div class="mono" style="font-weight:600; color:var(--text)">${esc(s.service)}</div>
            ${s.description ? `<div class="mut" style="font-size:11.5px">${esc(s.description)}</div>` : ''}
          </div>
          ${s.fields?.length ? `<span class="mut" style="font-size:11px; flex-shrink:0">${esc(s.fields.slice(0, 3).join(', '))}</span>` : ''}
        </button>
      `).join('')}</div>`;
      body.querySelectorAll('.pick-item').forEach(el => {
        el.onclick = () => { onSelect(el.dataset.svc); closeModal(); };
      });
    };

    renderChips();
    renderList();
    $('modalQuery').oninput = renderList;
    $('pickerModal').classList.add('open');
    $('modalQuery').focus();
  }

  // ==================== Reusable Visual Widget Renderers ====================
  function entityBtnHtml(eid, placeholder = 'Choose entity…', dataAttr = '') {
    const e = eid ? state.entityMap[eid] : null;
    if (!eid) {
      return `<button type="button" class="picker-btn" ${dataAttr}><span class="mut">${esc(placeholder)}</span><span class="mut">▾</span></button>`;
    }
    return `<button type="button" class="picker-btn" ${dataAttr} title="${esc(eid)}">
      <div style="min-width:0; flex:1">
        <div class="p-main">${esc(e?.name || eid)}</div>
        <span class="p-sub mono">${esc(eid)}</span>
      </div>
      ${e ? `<span class="p-state">${esc(e.state)}</span>` : ''}
    </button>`;
  }

  function serviceBtnHtml(svc, dataAttr = '') {
    const s = svc ? state.serviceMap[svc] : null;
    if (!svc) {
      return `<button type="button" class="picker-btn" ${dataAttr}><span class="mut">Choose HA service…</span><span class="mut">▾</span></button>`;
    }
    return `<button type="button" class="picker-btn" ${dataAttr}>
      <div style="min-width:0; flex:1">
        <div class="p-main mono">${esc(svc)}</div>
        ${s?.description ? `<span class="p-sub">${esc(s.description)}</span>` : ''}
      </div>
    </button>`;
  }

  function iconBtnHtml(iconName, dataAttr = '', placeholder = 'Pick icon') {
    const clean = iconName && !isTpl(iconName) ? iconName : '';
    return `<button type="button" class="icon-btn" ${dataAttr}>
      ${clean ? `<img src="api/mdi/icon?name=${encodeURIComponent(clean)}" alt="">` : `<span style="width:26px;height:26px;border-radius:5px;background:#16213a;display:inline-flex;align-items:center;justify-content:center;color:#64748b">+</span>`}
      <span class="iname">${esc(clean ? clean.replace(/^mdi:/, '') : placeholder)}</span>
    </button>`;
  }

  function sevBarHtml(currentSev, dataAttr = '') {
    const cur = String(currentSev || 'off').toLowerCase();
    return `<div class="sev-bar" ${dataAttr}>${SEVERITIES.map(s =>
      `<button type="button" class="sev-btn ${cur === s.id ? 'on' : ''}" data-sev="${s.id}">${s.label}</button>`
    ).join('')}</div>`;
  }

  function colorPickerHtml(value, fallback, dataPrefix) {
    const hex = /^#[0-9a-fA-F]{6}$/.test(value || '') ? value : fallback;
    return `<div class="row nowrap" style="gap:5px">
      <input type="color" value="${esc(hex)}" ${dataPrefix}-color>
      <div class="swatches">${SWATCHES.map(c =>
        `<button type="button" class="sw" style="background:${c}" data-sw="${c}" ${dataPrefix}-sw title="${c}"></button>`
      ).join('')}</div>
    </div>`;
  }

  const UNAVAIL = new Set(['unavailable', 'unknown', 'none', '']);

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
      const sev = String(ent.state || '').split('|')[0].trim().toLowerCase();
      return sev === String(cond.value || '').toLowerCase();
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

  function matchPillHtml(matched) {
    return `<span class="match-pill ${matched ? 'yes' : ''}">${matched ? '● Matches now' : '○ Not matching'}</span>`;
  }

  function normalizeCondGroup(cond) {
    if (!cond || typeof cond !== 'object') {
      return { match: 'all', conditions: [{ entity: '', op: 'eq', value: 'on' }] };
    }
    if (Array.isArray(cond.conditions)) {
      return {
        match: cond.match === 'any' ? 'any' : 'all',
        conditions: cond.conditions.length ? cond.conditions : [{ entity: '', op: 'eq', value: 'on' }],
      };
    }
    return { match: 'all', conditions: [cond] };
  }

  function simplifyCondGroup(grp) {
    const list = (grp.conditions || []).filter(c => c && typeof c === 'object');
    if (list.length === 1 && !Array.isArray(list[0].conditions)) return list[0];
    return { match: grp.match === 'any' ? 'any' : 'all', conditions: list };
  }

  function valueOptionsFor(ent, attr, op) {
    if (!ent) return [];
    if (op !== 'eq' && op !== 'ne') return [];
    if (attr) return ent.attr_options?.[attr] || [];
    return ent.options || [];
  }

  function renderConditionGroupHtml(cond, prefix, depth = 0) {
    const grp = normalizeCondGroup(cond);
    const grpMatched = evalConditionLocal(grp);
    return `
      <div class="row between" style="margin-bottom:7px">
        <div class="row" style="gap:6px">
          <span class="mut" style="font-size:12px; font-weight:600">${depth === 0 ? 'When' : 'Sub-group:'}</span>
          ${grp.conditions.length > 1 ? `
            <select data-cg-match="${prefix}" style="padding:3px 8px; font-size:12px">
              <option value="all" ${grp.match === 'all' ? 'selected' : ''}>ALL match (AND)</option>
              <option value="any" ${grp.match === 'any' ? 'selected' : ''}>ANY matches (OR)</option>
            </select>
          ` : ''}
          ${depth === 0 ? matchPillHtml(grpMatched) : ''}
        </div>
        <div class="row" style="gap:5px">
          <button type="button" class="xs" data-cg-add="${prefix}">+ Condition</button>
          ${depth < 1 ? `<button type="button" class="xs" data-cg-addgrp="${prefix}" title="Add nested AND/OR group">+ Group</button>` : ''}
        </div>
      </div>
      ${grp.conditions.map((c, ci) => {
        if (Array.isArray(c.conditions)) {
          return `<div class="cond-subgroup">
            <div class="row between" style="margin-bottom:4px">
              ${matchPillHtml(evalConditionLocal(c))}
              <button type="button" class="xs bad" data-cg-del="${prefix}:${ci}" ${grp.conditions.length <= 1 ? 'disabled' : ''}>Remove Group</button>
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
          valHtml = `<div class="mut" style="font-size:12px; padding:6px 2px">No value needed</div>`;
        } else if (opObj.summary) {
          valHtml = `<select data-cg-val="${prefix}:${ci}">
            <option value="crit" ${curValStr === 'crit' ? 'selected' : ''}>Critical (crit)</option>
            <option value="warn" ${curValStr === 'warn' ? 'selected' : ''}>Warning (warn)</option>
            <option value="ok" ${curValStr === 'ok' ? 'selected' : ''}>OK (ok)</option>
          </select>`;
        } else if (valInOpts) {
          valHtml = `<select data-cg-val="${prefix}:${ci}" data-cg-smart="1">
            ${smartOpts.map(o => `<option value="${esc(o)}" ${curValStr === o ? 'selected' : ''}>${esc(o)}</option>`).join('')}
            <option value="__custom__">Custom value…</option>
          </select>`;
        } else {
          const ph = op === 'in' || op === 'not_in'
            ? 'comma-separated (e.g. heating, cooling)'
            : (curLive ? `e.g. ${curLive}` : 'Enter value…');
          valHtml = `<input data-cg-val="${prefix}:${ci}" value="${esc(curValStr)}" placeholder="${esc(ph)}">`;
        }
        const leafMatched = evalConditionLocal(c);
        return `<div class="cond-card ${leafMatched ? 'matched' : ''}">
          <div class="cond-top">
            ${entityBtnHtml(c.entity, 'Choose Home Assistant entity…', `data-cg-ent="${prefix}:${ci}"`)}
            <button type="button" class="xs bad" data-cg-del="${prefix}:${ci}" ${grp.conditions.length <= 1 ? 'disabled' : ''} title="Remove condition">×</button>
          </div>
          <div class="cond-bottom">
            <div>
              <label>Check</label>
              <select data-cg-attr="${prefix}:${ci}">
                <option value="">State${e ? ` (now: ${esc(String(e.state).slice(0, 18))})` : ''}</option>
                ${attrs.map(a => {
                  const av = e?.attr_values?.[a];
                  const label = av !== undefined && av !== '' ? `${a} (${av.slice(0, 14)})` : a;
                  return `<option value="${esc(a)}" ${c.attribute === a ? 'selected' : ''}>${esc(label)}</option>`;
                }).join('')}
                ${c.attribute && !attrs.includes(c.attribute) ? `<option value="${esc(c.attribute)}" selected>${esc(c.attribute)}</option>` : ''}
              </select>
            </div>
            <div>
              <label>Condition</label>
              <select data-cg-op="${prefix}:${ci}">
                ${OPERATORS.map(o => `<option value="${o.id}" ${op === o.id ? 'selected' : ''}>${esc(o.label)}</option>`).join('')}
              </select>
            </div>
            <div>
              <label>Value</label>
              ${valHtml}
            </div>
          </div>
        </div>`;
      }).join('')}
    `;
  }

  function wireConditionGroup(container, prefix, getCond, setCond, rerender) {
    const matchSel = container.querySelector(`[data-cg-match="${prefix}"]`);
    if (matchSel) {
      matchSel.onchange = (e) => {
        const g = normalizeCondGroup(getCond());
        g.match = e.target.value;
        setCond(simplifyCondGroup(g));
        rerender();
      };
    }
    const addBtn = container.querySelector(`[data-cg-add="${prefix}"]`);
    if (addBtn) {
      addBtn.onclick = () => {
        const g = normalizeCondGroup(getCond());
        g.conditions.push({ entity: '', op: 'eq', value: 'on' });
        setCond(simplifyCondGroup(g));
        rerender();
      };
    }
    const addGrpBtn = container.querySelector(`[data-cg-addgrp="${prefix}"]`);
    if (addGrpBtn) {
      addGrpBtn.onclick = () => {
        const g = normalizeCondGroup(getCond());
        g.conditions.push({ match: 'all', conditions: [{ entity: '', op: 'eq', value: 'on' }, { entity: '', op: 'eq', value: 'on' }] });
        setCond(simplifyCondGroup(g));
        rerender();
      };
    }
    const curGrp = normalizeCondGroup(getCond());
    curGrp.conditions.forEach((c, ci) => {
      if (Array.isArray(c.conditions)) {
        wireConditionGroup(
          container,
          `${prefix}_g${ci}`,
          () => normalizeCondGroup(getCond()).conditions[ci],
          (nc) => {
            const g = normalizeCondGroup(getCond());
            g.conditions[ci] = normalizeCondGroup(nc);
            setCond(simplifyCondGroup(g));
          },
          rerender,
        );
      }
    });
    container.querySelectorAll(`[data-cg-ent^="${prefix}:"]`).forEach(btn => {
      if (btn.dataset.cgEnt.slice(0, prefix.length + 1) !== `${prefix}:`) return;
      const rest = btn.dataset.cgEnt.slice(prefix.length + 1);
      if (rest.includes(':')) return;
      const ci = Number(rest);
      btn.onclick = () => {
        const g = normalizeCondGroup(getCond());
        openEntityPicker(g.conditions[ci].entity, {
          onSelect: (eid) => {
            g.conditions[ci].entity = eid;
            delete g.conditions[ci].attribute;
            const ent = state.entityMap[eid];
            const opts = valueOptionsFor(ent, null, g.conditions[ci].op || 'eq');
            if (opts.length && !opts.includes(String(g.conditions[ci].value ?? ''))) {
              g.conditions[ci].value = opts[0];
            } else if (!opts.length && ent?.state && !UNAVAIL.has(String(ent.state).toLowerCase())) {
              g.conditions[ci].value = ent.state;
            }
            setCond(simplifyCondGroup(g));
            rerender();
          },
        });
      };
    });
    container.querySelectorAll(`[data-cg-attr^="${prefix}:"]`).forEach(sel => {
      const rest = sel.dataset.cgAttr.slice(prefix.length + 1);
      if (rest.includes(':')) return;
      const ci = Number(rest);
      sel.onchange = (e) => {
        const g = normalizeCondGroup(getCond());
        if (e.target.value) g.conditions[ci].attribute = e.target.value;
        else delete g.conditions[ci].attribute;
        const ent = state.entityMap[g.conditions[ci].entity];
        const opts = valueOptionsFor(ent, g.conditions[ci].attribute, g.conditions[ci].op || 'eq');
        if (opts.length && !opts.includes(String(g.conditions[ci].value ?? ''))) {
          g.conditions[ci].value = opts[0];
        }
        setCond(simplifyCondGroup(g));
        rerender();
      };
    });
    container.querySelectorAll(`[data-cg-op^="${prefix}:"]`).forEach(sel => {
      const rest = sel.dataset.cgOp.slice(prefix.length + 1);
      if (rest.includes(':')) return;
      const ci = Number(rest);
      sel.onchange = (e) => {
        const g = normalizeCondGroup(getCond());
        g.conditions[ci].op = e.target.value;
        if (e.target.value === 'summary_is' && !['ok', 'warn', 'crit'].includes(g.conditions[ci].value)) {
          g.conditions[ci].value = 'crit';
        }
        setCond(simplifyCondGroup(g));
        rerender();
      };
    });
    container.querySelectorAll(`[data-cg-val^="${prefix}:"]`).forEach(inp => {
      const rest = inp.dataset.cgVal.slice(prefix.length + 1);
      if (rest.includes(':')) return;
      const ci = Number(rest);
      const handler = (e) => {
        const g = normalizeCondGroup(getCond());
        if (inp.dataset.cgSmart && e.target.value === '__custom__') {
          const custom = prompt('Enter custom value:', g.conditions[ci].value ?? '');
          if (custom !== null) {
            g.conditions[ci].value = custom;
            setCond(simplifyCondGroup(g));
          }
          rerender();
          return;
        }
        g.conditions[ci].value = e.target.value;
        setCond(simplifyCondGroup(g));
        if (inp.tagName === 'SELECT') rerender();
      };
      inp.oninput = handler;
      inp.onchange = handler;
    });
    container.querySelectorAll(`[data-cg-del^="${prefix}:"]`).forEach(btn => {
      const rest = btn.dataset.cgDel.slice(prefix.length + 1);
      if (rest.includes(':')) return;
      const ci = Number(rest);
      btn.onclick = () => {
        const g = normalizeCondGroup(getCond());
        g.conditions.splice(ci, 1);
        setCond(simplifyCondGroup(g));
        rerender();
      };
    });
  }

  // ==================== Overview & Deck Loading ====================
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
    state.pageIndex = 0;
    state.expandedTpl = {};
    setDirty(false);
    $('yamlDeckName').textContent = d.id;
    $('yamlArea').value = d.yaml;
    $('historySelect').innerHTML = '<option value="">Revision history…</option>' +
      state.history.map(h => `<option value="${esc(h.id)}">${esc(h.id)} (${new Date(h.saved_at * 1000).toLocaleString()})</option>`).join('');
    $('btnRestoreRev').disabled = true;
    showErr('');
    renderSyncPill();
    renderPageStrip();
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
    previewTimer = setTimeout(refreshPreview, 200);
  }

  function ensurePages() {
    if (!state.parsed) state.parsed = {};
    if (!Array.isArray(state.parsed.pages) || !state.parsed.pages.length) {
      state.parsed.pages = [{ id: 'main', name: 'Main', keys: {} }];
    }
    if (state.pageIndex >= state.parsed.pages.length) state.pageIndex = 0;
    return state.parsed.pages;
  }

  function ensurePage() {
    const pages = ensurePages();
    const pg = pages[state.pageIndex] || pages[0];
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

  function renderPageStrip() {
    const pages = ensurePages();
    const strip = $('pageStrip');
    strip.innerHTML = pages.map((p, i) => `
      <button type="button" class="page-chip ${i === state.pageIndex ? 'active' : ''}" data-pg="${i}">
        ${esc(p.name || `Page ${i + 1}`)}
      </button>
    `).join('') + `
      <button type="button" class="xs" id="btnAddPage">+ Page</button>
      <button type="button" class="xs ghost" id="btnRenamePage" title="Rename current page">Rename</button>
      ${pages.length > 1 ? `<button type="button" class="xs bad" id="btnDelPage" title="Delete current page">×</button>` : ''}
    `;
    strip.querySelectorAll('[data-pg]').forEach(b => {
      b.onclick = () => {
        state.pageIndex = Number(b.dataset.pg);
        renderPageStrip();
        refreshPreview();
        renderInspector();
      };
    });
    $('btnAddPage').onclick = () => {
      const name = prompt('New page name:', `Page ${pages.length + 1}`);
      if (!name) return;
      const id = name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || `page_${pages.length + 1}`;
      pages.push({ id, name, keys: {} });
      state.pageIndex = pages.length - 1;
      syncParsedToYaml();
      renderPageStrip();
      renderInspector();
    };
    $('btnRenamePage').onclick = () => {
      const cur = pages[state.pageIndex];
      const name = prompt('Rename page:', cur.name || '');
      if (!name) return;
      cur.name = name;
      syncParsedToYaml();
      renderPageStrip();
    };
    if ($('btnDelPage')) {
      $('btnDelPage').onclick = () => {
        if (!confirm(`Delete page "${pages[state.pageIndex].name}"?`)) return;
        pages.splice(state.pageIndex, 1);
        state.pageIndex = Math.max(0, state.pageIndex - 1);
        syncParsedToYaml();
        renderPageStrip();
        renderInspector();
      };
    }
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
      renderPageStrip();
      await refreshPreview();
      renderInspector();
    } catch (e) {
      showErr(`YAML parse error: ${e.message}`);
    }
  }

  function updateEvalStrip() {
    const el = $('evalStrip');
    if (!el || !state.preview?.ok) return;
    if (state.selected.kind === 'key') {
      const ev = state.preview.keys[state.selected.index]?.evaluated || {};
      el.innerHTML = `<span class="mut">Live:</span>
        <span class="pill">${esc(ev.severity || 'blank')}</span>
        ${ev.icon ? `<span><code>${esc(ev.icon)}</code></span>` : ''}
        ${ev.value ? `<span>value <b>${esc(ev.value)}</b></span>` : ''}
        ${ev.sub_icons ? `<span>${ev.sub_icons} sub-icon${ev.sub_icons > 1 ? 's' : ''}</span>` : ''}
        ${ev.blink ? `<span class="pill bad">blinking</span>` : ''}`;
    } else if (state.selected.kind === 'infobar') {
      const ev = state.preview.infobar?.evaluated || {};
      el.innerHTML = `<span class="mut">Live:</span>
        <span class="pill">${esc(ev.severity)}</span>
        <span><b>${esc(ev.center || '—')}</b></span>`;
    }
  }

  // ==================== Quick-Start Key Presets (Zero YAML) ====================
  function applyKeyPreset(idx, preset) {
    if (preset === 'blank') {
      setKeyObj(idx, { icon: 'mdi:circle-outline', severity: 'off' });
      renderInspector();
      return;
    }
    if (preset === 'sensor') {
      openEntityPicker('', {
        title: 'Choose Sensor / Status Entity',
        onSelect: (eid) => {
          const e = state.entityMap[eid];
          setKeyObj(idx, {
            title: (e?.name || '').slice(0, 14),
            value_source: { kind: 'entity_state', entity: eid, fallback: '--' },
            severity: 'off',
            rules: [{ when: { entity: eid, op: 'unavailable' }, severity: 'warn' }],
          });
          renderInspector();
        },
      });
      return;
    }
    if (preset === 'toggle') {
      openEntityPicker('', {
        title: 'Choose Light / Switch / Lock to Toggle',
        domainFilter: 'light',
        onSelect: (eid) => {
          const dom = eid.split('.')[0];
          const isLock = dom === 'lock';
          setKeyObj(idx, {
            icon: isLock ? 'mdi:lock' : (dom === 'light' ? 'mdi:lightbulb' : 'mdi:power'),
            severity: 'off',
            rules: isLock
              ? [{ when: { entity: eid, op: 'eq', value: 'unlocked' }, severity: 'warn', icon: 'mdi:lock-open' },
                 { when: { entity: eid, op: 'eq', value: 'locked' }, severity: 'ok', icon: 'mdi:lock' }]
              : [{ when: { entity: eid, op: 'eq', value: 'on' }, severity: 'active' }],
            on_press: [{
              action: 'ha.call_service',
              service: isLock ? 'lock.lock' : 'homeassistant.toggle',
              target: { entity_id: eid },
            }],
          });
          renderInspector();
        },
      });
      return;
    }
    if (preset === 'climate') {
      openEntityPicker('', {
        title: 'Choose Thermostat (climate.*)',
        domainFilter: 'climate',
        onSelect: (eid) => {
          const e = state.entityMap[eid];
          setKeyObj(idx, {
            value_source: { kind: 'entity_attr', entity: eid, attribute: 'current_temperature', decimals: 0, suffix: '°', fallback: '--' },
            severity: 'off',
            rules: [{ when: { entity: eid, op: 'unavailable' }, severity: 'crit', blink: true }],
            sub_icons: [
              { icon: 'mdi:fire', color: '#475569', active_color: '#fb923c', when: { entity: eid, attribute: 'hvac_action', op: 'eq', value: 'heating' } },
              { icon: 'mdi:snowflake', color: '#475569', active_color: '#38bdf8', when: { entity: eid, attribute: 'hvac_action', op: 'eq', value: 'cooling' } },
              { icon: 'mdi:fan', color: '#475569', active_color: '#22c55e', when: { entity: eid, attribute: 'hvac_action', op: 'eq', value: 'fan' } },
            ],
            on_press: [{ action: 'ha.adjust_climate', entity_id: eid, label: e?.name || 'Thermostat', mode: 'band', step: 1, timeout: 10 }],
          });
          renderInspector();
        },
      });
      return;
    }
    if (preset === 'summary') {
      openEntityPicker('', {
        title: 'Choose Pipe-Delimited Summary Sensor (sev|mdi:icon|msg)',
        domainFilter: 'sensor',
        onSelect: (eid) => {
          setKeyObj(idx, {
            summary_entity: eid,
            on_press: [{ action: 'deck.toast', from_summary_entity: eid, seconds: 4.5 }],
          });
          renderInspector();
        },
      });
      return;
    }
    if (preset === 'service') {
      openServicePicker('', (svc) => {
        setKeyObj(idx, {
          icon: 'mdi:play-circle',
          severity: 'info',
          on_press: [{ action: 'ha.call_service', service: svc, target: { entity_id: '' } }],
        });
        renderInspector();
      });
    }
  }

  // ==================== Inspector Main Dispatcher ====================
  function renderInspector() {
    const title = $('inspectorTitle');
    const body = $('inspectorBody');
    if (!state.parsed) { body.innerHTML = '<span class="mut">Loading…</span>'; return; }
    if (state.selected.kind === 'key') renderKeyInspector(title, body, state.selected.index);
    else if (state.selected.kind === 'infobar') renderInfobarInspector(title, body);
    else if (state.selected.kind === 'settings') renderSettingsInspector(title, body);
  }

  // ==================== KEY INSPECTOR ====================
  function renderKeyInspector(title, body, idx) {
    const k = getKeyObj(idx);
    const posNames = ['Top-Left (0)', 'Top 2nd (1)', 'Top 3rd (2)', 'Top-Right (3)', 'Bottom-Left (4)', 'Bottom 2nd (5)', 'Bottom 3rd (6)', 'Bottom-Right (7)'];
    title.innerHTML = `<span>Key ${idx} — ${posNames[idx]}</span>
      <span class="row">
        ${k ? `<button class="sm" id="btnCopyKey">Copy</button>` : ''}
        ${state.clipboardKey ? `<button class="sm" id="btnPasteKey">Paste</button>` : ''}
        ${k ? `<button class="sm bad" id="btnClearKey">Clear Key</button>` : ''}
      </span>`;

    if ($('btnCopyKey')) $('btnCopyKey').onclick = () => { state.clipboardKey = JSON.parse(JSON.stringify(k)); toast(`Copied Key ${idx}`); renderInspector(); };
    if ($('btnPasteKey')) $('btnPasteKey').onclick = () => { setKeyObj(idx, JSON.parse(JSON.stringify(state.clipboardKey))); toast(`Pasted to Key ${idx}`); renderInspector(); };
    if ($('btnClearKey')) $('btnClearKey').onclick = () => { setKeyObj(idx, null); renderInspector(); };

    if (!k) {
      body.innerHTML = `
        <p class="mut" style="margin-top:0">This key is blank. Choose a starting template — everything configures visually with pickers:</p>
        <div class="preset-grid">
          <button class="preset-card" data-preset="toggle"><b>Light / Switch / Lock</b><span>Tap to toggle, icon &amp; color follow live entity state</span></button>
          <button class="preset-card" data-preset="climate"><b>Thermostat</b><span>Live temp, Heat/Cool/Fan sub-icons, tap to adjust setpoint</span></button>
          <button class="preset-card" data-preset="sensor"><b>Entity / Sensor</b><span>Show live state or attribute with threshold color rules</span></button>
          <button class="preset-card" data-preset="summary"><b>Summary Sensor</b><span>Auto-drives icon, severity &amp; tap toast from sev|mdi|msg</span></button>
          <button class="preset-card" data-preset="service"><b>Action / Script Button</b><span>Call any Home Assistant service on tap or hold</span></button>
          <button class="preset-card" data-preset="blank"><b>Custom Blank Key</b><span>Start from scratch with visual controls</span></button>
        </div>
      `;
      body.querySelectorAll('[data-preset]').forEach(b => {
        b.onclick = () => applyKeyPreset(idx, b.dataset.preset);
      });
      return;
    }

    // Determine value display mode cleanly
    const vs = (k.value_source && typeof k.value_source === 'object') ? k.value_source : null;
    const valIsTpl = !vs && isTpl(k.value);
    const valMode = vs ? (vs.kind || 'entity_state') : (valIsTpl ? 'template' : (k.value ? 'literal' : 'none'));
    const iconIsTpl = !k.summary_entity && isTpl(k.icon);
    const sevIsTpl = !k.summary_entity && isTpl(k.severity);
    const blinkIsTpl = isTpl(k.blink);
    const rules = Array.isArray(k.rules) ? k.rules : [];
    const subIcons = Array.isArray(k.sub_icons) ? k.sub_icons : [];
    const pressActs = Array.isArray(k.on_press) ? k.on_press : [];
    const holdActs = Array.isArray(k.on_hold) ? k.on_hold : [];

    const vsEntity = vs?.entity ? state.entityMap[vs.entity] : null;
    const vsAttrs = vsEntity?.attrs || [];

    body.innerHTML = `
      <div class="eval-strip" id="evalStrip"></div>

      <!-- SECTION 1: APPEARANCE -->
      <div class="section">
        <div class="section-head">
          <span class="section-title">Appearance</span>
          <label class="row" style="gap:5px; font-size:12px; color:var(--muted); margin:0; cursor:pointer">
            <input type="checkbox" id="chkSummaryMode" ${k.summary_entity ? 'checked' : ''}>
            Drive from Summary Sensor
          </label>
        </div>

        ${k.summary_entity ? `
          <div class="field">
            <label>Summary Sensor (<code>severity|mdi:icon|message</code>)</label>
            ${entityBtnHtml(k.summary_entity, 'Choose summary sensor…', 'id="btnPickSummary"')}
          </div>
        ` : `
          <div class="grid2">
            <div class="field">
              <label>Default Icon</label>
              ${iconIsTpl ? renderTplBanner(`key:${idx}:icon`, 'Icon uses a Jinja template', k.icon) : `
                <div class="row nowrap">
                  ${iconBtnHtml(k.icon, 'id="btnPickMainIcon"', 'Choose icon')}
                  ${k.icon ? `<button type="button" class="sm ghost" id="btnClearMainIcon">Clear</button>` : ''}
                </div>
              `}
            </div>
            <div class="field">
              <label>Default Color (Severity)</label>
              ${sevIsTpl ? renderTplBanner(`key:${idx}:sev`, 'Severity uses a Jinja template', k.severity) : sevBarHtml(k.severity || 'off', 'id="mainSevBar"')}
            </div>
          </div>
        `}

        <div class="field" style="margin-top:8px">
          <label>Value / Number Display</label>
          <div class="row" style="margin-bottom:6px">
            <select id="selValMode" style="width:auto; min-width:170px">
              <option value="none" ${valMode === 'none' ? 'selected' : ''}>None (icon only)</option>
              <option value="literal" ${valMode === 'literal' ? 'selected' : ''}>Static Text</option>
              <option value="entity_state" ${valMode === 'entity_state' ? 'selected' : ''}>Entity State</option>
              <option value="entity_attr" ${valMode === 'entity_attr' ? 'selected' : ''}>Entity Attribute</option>
              <option value="summary_message" ${valMode === 'summary_message' ? 'selected' : ''}>Summary Sensor Message</option>
              ${valIsTpl ? `<option value="template" selected>Custom Jinja Template</option>` : ''}
            </select>
            ${!blinkIsTpl ? `
              <label class="row" style="gap:5px; font-size:12px; color:var(--muted); margin:0 0 0 auto; cursor:pointer">
                <input type="checkbox" id="chkBlink" ${k.blink ? 'checked' : ''}> Blink key
              </label>
            ` : ''}
          </div>
          ${valMode === 'literal' ? `<input id="inpValLit" value="${esc(k.value || '')}" placeholder="e.g. ON, 72°, Away">` : ''}
          ${(valMode === 'entity_state' || valMode === 'entity_attr' || valMode === 'summary_message') ? `
            <div class="item-card">
              <div class="grid2">
                <div class="field">
                  <label>Entity</label>
                  ${entityBtnHtml(vs?.entity, 'Choose entity…', 'id="btnPickValEnt"')}
                </div>
                ${valMode === 'entity_attr' ? `
                  <div class="field">
                    <label>Attribute</label>
                    <select id="selValAttr">
                      <option value="">Choose attribute…</option>
                      ${vsAttrs.map(a => {
                        const av = vsEntity?.attr_values?.[a];
                        const lab = av !== undefined && av !== '' ? `${a} (now: ${av.slice(0, 18)})` : a;
                        return `<option value="${esc(a)}" ${vs?.attribute === a ? 'selected' : ''}>${esc(lab)}</option>`;
                      }).join('')}
                      ${vs?.attribute && !vsAttrs.includes(vs.attribute) ? `<option value="${esc(vs.attribute)}" selected>${esc(vs.attribute)}</option>` : ''}
                    </select>
                  </div>
                ` : '<div></div>'}
              </div>
              ${valMode !== 'summary_message' ? `
                <div class="grid3" style="margin-top:8px">
                  <div class="field">
                    <label>Decimals</label>
                    <select id="selValDec">
                      <option value="" ${(vs?.decimals === undefined || vs?.decimals === '') ? 'selected' : ''}>Raw</option>
                      <option value="0" ${String(vs?.decimals) === '0' ? 'selected' : ''}>Whole (0)</option>
                      <option value="1" ${String(vs?.decimals) === '1' ? 'selected' : ''}>1 decimal</option>
                      <option value="2" ${String(vs?.decimals) === '2' ? 'selected' : ''}>2 decimals</option>
                    </select>
                  </div>
                  <div class="field">
                    <label>Suffix</label>
                    <input id="inpValSuffix" value="${esc(vs?.suffix || '')}" placeholder="e.g. ° or %">
                  </div>
                  <div class="field">
                    <label>Offline Fallback</label>
                    <input id="inpValFallback" value="${esc(vs?.fallback ?? '--')}" placeholder="--">
                  </div>
                </div>
              ` : ''}
            </div>
          ` : ''}
          ${valMode === 'template' ? renderTplBanner(`key:${idx}:val`, 'Value uses a Jinja template', k.value) : ''}
          ${blinkIsTpl ? renderTplBanner(`key:${idx}:blink`, 'Blink uses a Jinja template', k.blink) : ''}
        </div>

        <details style="margin-top:8px" ${(k.title || k.subtitle || k.tap_message || k.bg_color || k.fg_color) ? 'open' : ''}>
          <summary>Labels, Default Tap Message &amp; Custom Colors</summary>
          <div class="grid2" style="margin-top:8px">
            <div class="field"><label>Top Title</label><input id="inpTitle" value="${esc(k.title || '')}" placeholder="Optional header label"></div>
            <div class="field"><label>Bottom Subtitle</label><input id="inpSub" value="${esc(k.subtitle || '')}" placeholder="Optional footer label"></div>
          </div>
          <div class="field" style="margin-top:6px">
            <label>Default Tap Message (shown on lower display if no On Press action overrides it)</label>
            <input id="inpTapMsg" value="${esc(k.tap_message || '')}" placeholder="e.g. All sensors OK">
          </div>
          <div class="grid2" style="margin-top:6px">
            <div class="field">
              <label>Background Override</label>
              <div class="row nowrap">
                ${colorPickerHtml(k.bg_color, '#1e293b', 'data-kbg')}
                ${k.bg_color ? `<button type="button" class="xs ghost" id="btnClearBg">Reset</button>` : ''}
              </div>
            </div>
            <div class="field">
              <label>Foreground Override</label>
              <div class="row nowrap">
                ${colorPickerHtml(k.fg_color, '#ffffff', 'data-kfg')}
                ${k.fg_color ? `<button type="button" class="xs ghost" id="btnClearFg">Reset</button>` : ''}
              </div>
            </div>
          </div>
        </details>
      </div>

      <!-- SECTION 2: STATE RULES -->
      <div class="section">
        <div class="section-head">
          <span class="section-title">State Rules (${rules.length})</span>
          <button type="button" class="sm" id="btnAddRule">+ Add Rule</button>
        </div>
        ${rules.length ? rules.map((r, ri) => {
          const rMatch = evalConditionLocal(r.when);
          return `
          <div class="item-card ${rMatch ? 'matched' : ''}" data-rule-idx="${ri}">
            <div class="row between" style="margin-bottom:6px">
              <b style="font-size:12px; color:#cbd5e1">Rule #${ri + 1}</b>
              <div class="row" style="gap:4px">
                <button type="button" class="xs" data-rule-up="${ri}" ${ri === 0 ? 'disabled' : ''}>↑</button>
                <button type="button" class="xs" data-rule-dn="${ri}" ${ri === rules.length - 1 ? 'disabled' : ''}>↓</button>
                <button type="button" class="xs bad" data-rule-del="${ri}">Remove</button>
              </div>
            </div>
            ${renderConditionGroupHtml(r.when, `kr_${ri}`)}
            <div style="border-top:1px solid var(--border); padding-top:8px; margin-top:8px">
              <div class="row between" style="margin-bottom:6px">
                <span class="mut" style="font-size:12px">Then set color:</span>
                ${sevBarHtml(r.severity || 'warn', `data-rule-sev="${ri}"`)}
              </div>
              <div class="row" style="margin-top:6px">
                ${iconBtnHtml(r.icon, `data-rule-icon="${ri}"`, 'Override icon')}
                ${r.icon ? `<button type="button" class="xs ghost" data-rule-clear-icon="${ri}">×</button>` : ''}
                <label class="row" style="gap:5px; font-size:12px; color:var(--muted); margin:0 0 0 auto; cursor:pointer">
                  <input type="checkbox" data-rule-blink="${ri}" ${r.blink ? 'checked' : ''}> Blink
                </label>
              </div>
              <div class="grid2" style="margin-top:6px">
                <div class="field"><label>Override Key Value (optional)</label><input data-rule-val="${ri}" value="${esc(r.value || '')}" placeholder="Leave blank to keep default"></div>
                <div class="field"><label>Tap Message (optional)</label><input data-rule-tap="${ri}" value="${esc(r.tap_message || '')}" placeholder="Shown on lower display on tap"></div>
              </div>
            </div>
          </div>
        `;
        }).join('') : '<span class="mut" style="font-size:12px">Change key color, icon, blinking, or tap message dynamically based on any Home Assistant entity (first matching rule wins).</span>'}
      </div>

      <!-- SECTION 3: SUB-ICONS -->
      <div class="section">
        <div class="section-head">
          <span class="section-title">Sub-Icons Row (${subIcons.length})</span>
          <button type="button" class="sm" id="btnAddSubIcon">+ Add Sub-Icon</button>
        </div>
        ${subIcons.length ? subIcons.map((si, i) => {
          const colIsTpl = !si.when && isTpl(si.color);
          const hasCond = Boolean(si.when && typeof si.when === 'object');
          return `
            <div class="item-card" data-sub-idx="${i}">
              <div class="row between" style="margin-bottom:6px">
                <div class="row">
                  ${iconBtnHtml(si.icon, `data-sub-icon="${i}"`, 'Pick icon')}
                  ${!colIsTpl ? `
                    <label class="row" style="gap:5px; font-size:12px; color:var(--muted); margin:0; cursor:pointer">
                      <input type="checkbox" data-sub-cond-tog="${i}" ${hasCond ? 'checked' : ''}> Highlight on condition
                    </label>
                  ` : ''}
                </div>
                <button type="button" class="xs bad" data-del-sub="${i}">Remove</button>
              </div>
              ${colIsTpl ? renderTplBanner(`key:${idx}:sub:${i}`, 'Color uses a Jinja template', si.color) : `
                <div class="grid2">
                  <div class="field">
                    <label>${hasCond ? 'Idle Color' : 'Icon Color'}</label>
                    ${colorPickerHtml(si.color, '#475569', `data-sub-idle="${i}" data-s`)}
                  </div>
                  ${hasCond ? `
                    <div class="field">
                      <label>Active Color (when matched)</label>
                      ${colorPickerHtml(si.active_color, '#fb923c', `data-sub-act="${i}" data-a`)}
                    </div>
                  ` : '<div></div>'}
                </div>
                ${hasCond ? `<div style="margin-top:8px">${renderConditionGroupHtml(si.when, `sub_${i}`)}</div>` : ''}
              `}
            </div>
          `;
        }).join('') : '<span class="mut" style="font-size:12px">Optional row of small indicator icons below the value (e.g. Heat / Cool / Fan).</span>'}
      </div>

      <!-- SECTION 4: ACTIONS -->
      <div class="section">
        <div class="section-head">
          <span class="section-title">On Press Actions (${pressActs.length})</span>
          <button type="button" class="sm" id="btnAddPress">+ Add Action</button>
        </div>
        <div id="pressList">${renderActionCards('press', pressActs, idx)}</div>
      </div>

      <div class="section">
        <div class="section-head">
          <span class="section-title">On Hold Actions (${holdActs.length})</span>
          <button type="button" class="sm" id="btnAddHold">+ Add Action</button>
        </div>
        <div id="holdList">${renderActionCards('hold', holdActs, idx)}</div>
      </div>
    `;

    updateEvalStrip();
    wireKeyInspector(body, k, idx);
  }

  function renderTplBanner(tplKey, label, rawVal) {
    const open = Boolean(state.expandedTpl[tplKey]);
    return `
      <div class="tpl-banner" data-tpl-key="${esc(tplKey)}">
        <span>${esc(label)}</span>
        <div class="row" style="gap:5px">
          <button type="button" class="xs" data-tpl-toggle="${esc(tplKey)}">${open ? 'Hide' : 'View / Edit'}</button>
          <button type="button" class="xs" data-tpl-visual="${esc(tplKey)}" title="Clears this custom template and switches to visual controls">Replace with Visual…</button>
        </div>
      </div>
      ${open ? `<textarea class="mono" rows="4" data-tpl-edit="${esc(tplKey)}">${esc(rawVal ?? '')}</textarea>` : ''}
    `;
  }

  function wireKeyInspector(body, k, idx) {
    const rerender = () => renderInspector();

    // Summary sensor toggle
    $('chkSummaryMode').onchange = (e) => {
      if (e.target.checked) {
        openEntityPicker(k.summary_entity || '', {
          title: 'Choose Summary Sensor (sev|mdi:icon|msg)',
          domainFilter: 'sensor',
          onSelect: (eid) => {
            if (!eid) { rerender(); return; }
            k.summary_entity = eid;
            delete k.icon;
            delete k.severity;
            setKeyObj(idx, k);
            rerender();
          },
        });
      } else {
        delete k.summary_entity;
        if (!k.icon) k.icon = 'mdi:circle-outline';
        if (!k.severity) k.severity = 'ok';
        setKeyObj(idx, k);
        rerender();
      }
    };
    if ($('btnPickSummary')) {
      $('btnPickSummary').onclick = () => openEntityPicker(k.summary_entity, {
        domainFilter: 'sensor',
        onSelect: (eid) => { k.summary_entity = eid; setKeyObj(idx, k); rerender(); },
      });
    }

    // Main icon & severity
    if ($('btnPickMainIcon')) {
      $('btnPickMainIcon').onclick = () => openIconPicker(k.icon, (ic) => {
        if (ic) k.icon = ic; else delete k.icon;
        setKeyObj(idx, k);
        rerender();
      });
    }
    if ($('btnClearMainIcon')) {
      $('btnClearMainIcon').onclick = () => { delete k.icon; setKeyObj(idx, k); rerender(); };
    }
    const mainSev = $('mainSevBar');
    if (mainSev) {
      mainSev.querySelectorAll('.sev-btn').forEach(b => {
        b.onclick = () => { k.severity = b.dataset.sev; setKeyObj(idx, k); rerender(); };
      });
    }

    // Value source controls
    $('selValMode').onchange = (e) => {
      const m = e.target.value;
      if (m === 'none') { delete k.value; delete k.value_source; }
      else if (m === 'literal') { delete k.value_source; k.value = isTpl(k.value) ? '' : (k.value || ''); }
      else if (m === 'entity_state' || m === 'entity_attr' || m === 'summary_message') {
        delete k.value;
        k.value_source = { ...(k.value_source || {}), kind: m, fallback: k.value_source?.fallback ?? '--' };
      }
      setKeyObj(idx, k);
      rerender();
    };
    if ($('inpValLit')) $('inpValLit').oninput = (e) => { k.value = e.target.value; setKeyObj(idx, k); };
    if ($('btnPickValEnt')) {
      $('btnPickValEnt').onclick = () => openEntityPicker(k.value_source?.entity || '', {
        onSelect: (eid) => {
          k.value_source = { ...(k.value_source || { kind: 'entity_state' }), entity: eid };
          delete k.value_source.attribute;
          setKeyObj(idx, k);
          rerender();
        },
      });
    }
    if ($('selValAttr')) $('selValAttr').onchange = (e) => { k.value_source.attribute = e.target.value; setKeyObj(idx, k); };
    if ($('selValDec')) $('selValDec').onchange = (e) => {
      if (e.target.value === '') delete k.value_source.decimals;
      else k.value_source.decimals = Number(e.target.value);
      setKeyObj(idx, k);
    };
    if ($('inpValSuffix')) $('inpValSuffix').oninput = (e) => {
      if (e.target.value) k.value_source.suffix = e.target.value; else delete k.value_source.suffix;
      setKeyObj(idx, k);
    };
    if ($('inpValFallback')) $('inpValFallback').oninput = (e) => { k.value_source.fallback = e.target.value; setKeyObj(idx, k); };

    if ($('chkBlink')) $('chkBlink').onchange = (e) => { k.blink = e.target.checked; setKeyObj(idx, k); };
    if ($('inpTitle')) $('inpTitle').oninput = (e) => { if (e.target.value) k.title = e.target.value; else delete k.title; setKeyObj(idx, k); };
    if ($('inpSub')) $('inpSub').oninput = (e) => { if (e.target.value) k.subtitle = e.target.value; else delete k.subtitle; setKeyObj(idx, k); };
    if ($('inpTapMsg')) $('inpTapMsg').oninput = (e) => { if (e.target.value) k.tap_message = e.target.value; else delete k.tap_message; setKeyObj(idx, k); };

    // Key color overrides
    const wireKeyColor = (prefix, field, clearBtnId) => {
      const inp = body.querySelector(`[${prefix}-color]`);
      if (inp) inp.oninput = (e) => { k[field] = e.target.value; setKeyObj(idx, k); };
      body.querySelectorAll(`[${prefix}-sw]`).forEach(sw => {
        sw.onclick = () => { k[field] = sw.dataset.sw; setKeyObj(idx, k); rerender(); };
      });
      if ($(clearBtnId)) $(clearBtnId).onclick = () => { delete k[field]; setKeyObj(idx, k); rerender(); };
    };
    wireKeyColor('data-kbg', 'bg_color', 'btnClearBg');
    wireKeyColor('data-kfg', 'fg_color', 'btnClearFg');

    // Legacy template toggles
    body.querySelectorAll('[data-tpl-toggle]').forEach(b => {
      b.onclick = () => { const tk = b.dataset.tplToggle; state.expandedTpl[tk] = !state.expandedTpl[tk]; rerender(); };
    });
    body.querySelectorAll('[data-tpl-visual]').forEach(b => {
      b.onclick = () => {
        if (!confirm('Replace this custom Jinja template with fresh visual controls? (Your saved YAML is unchanged until you click Save & Push.)')) return;
        const tk = b.dataset.tplVisual;
        if (tk.endsWith(':icon')) k.icon = 'mdi:circle-outline';
        else if (tk.endsWith(':sev')) k.severity = 'ok';
        else if (tk.endsWith(':val')) { delete k.value; k.value_source = { kind: 'entity_state', entity: '', fallback: '--' }; }
        else if (tk.endsWith(':blink')) k.blink = false;
        else if (tk.includes(':sub:')) {
          const si = Number(tk.split(':').pop());
          if (k.sub_icons?.[si]) {
            k.sub_icons[si].color = '#475569';
            k.sub_icons[si].active_color = '#fb923c';
            k.sub_icons[si].when = { entity: '', op: 'eq', value: 'on' };
          }
        }
        setKeyObj(idx, k);
        rerender();
      };
    });
    body.querySelectorAll('[data-tpl-edit]').forEach(ta => {
      ta.oninput = (e) => {
        const tk = ta.dataset.tplEdit;
        if (tk.endsWith(':icon')) k.icon = e.target.value;
        else if (tk.endsWith(':sev')) k.severity = e.target.value;
        else if (tk.endsWith(':val')) k.value = e.target.value;
        else if (tk.endsWith(':blink')) k.blink = e.target.value;
        else if (tk.includes(':sub:')) {
          const si = Number(tk.split(':').pop());
          if (k.sub_icons?.[si]) k.sub_icons[si].color = e.target.value;
        }
        setKeyObj(idx, k);
      };
    });

    // State rules
    $('btnAddRule').onclick = () => {
      k.rules = [...(Array.isArray(k.rules) ? k.rules : []), { when: { entity: '', op: 'eq', value: 'on' }, severity: 'warn' }];
      setKeyObj(idx, k);
      rerender();
    };
    (k.rules || []).forEach((r, ri) => {
      wireConditionGroup(body, `kr_${ri}`, () => r.when, (nc) => { r.when = nc; setKeyObj(idx, k); }, rerender);
      const sevBar = body.querySelector(`[data-rule-sev="${ri}"]`);
      if (sevBar) sevBar.querySelectorAll('.sev-btn').forEach(b => {
        b.onclick = () => { r.severity = b.dataset.sev; setKeyObj(idx, k); rerender(); };
      });
      const icBtn = body.querySelector(`[data-rule-icon="${ri}"]`);
      if (icBtn) icBtn.onclick = () => openIconPicker(r.icon, (ic) => { if (ic) r.icon = ic; else delete r.icon; setKeyObj(idx, k); rerender(); });
      const clrIc = body.querySelector(`[data-rule-clear-icon="${ri}"]`);
      if (clrIc) clrIc.onclick = () => { delete r.icon; setKeyObj(idx, k); rerender(); };
      const valInp = body.querySelector(`[data-rule-val="${ri}"]`);
      if (valInp) valInp.oninput = (e) => { if (e.target.value) r.value = e.target.value; else delete r.value; setKeyObj(idx, k); };
      const tapInp = body.querySelector(`[data-rule-tap="${ri}"]`);
      if (tapInp) tapInp.oninput = (e) => { if (e.target.value) r.tap_message = e.target.value; else delete r.tap_message; setKeyObj(idx, k); };
      const blkChk = body.querySelector(`[data-rule-blink="${ri}"]`);
      if (blkChk) blkChk.onchange = (e) => { if (e.target.checked) r.blink = true; else delete r.blink; setKeyObj(idx, k); };
    });
    body.querySelectorAll('[data-rule-up]').forEach(b => b.onclick = () => {
      const i = Number(b.dataset.ruleUp);
      [k.rules[i - 1], k.rules[i]] = [k.rules[i], k.rules[i - 1]];
      setKeyObj(idx, k); rerender();
    });
    body.querySelectorAll('[data-rule-dn]').forEach(b => b.onclick = () => {
      const i = Number(b.dataset.ruleDn);
      [k.rules[i], k.rules[i + 1]] = [k.rules[i + 1], k.rules[i]];
      setKeyObj(idx, k); rerender();
    });
    body.querySelectorAll('[data-rule-del]').forEach(b => b.onclick = () => {
      k.rules.splice(Number(b.dataset.ruleDel), 1);
      if (!k.rules.length) delete k.rules;
      setKeyObj(idx, k); rerender();
    });

    // Sub-icons
    $('btnAddSubIcon').onclick = () => {
      k.sub_icons = [...(Array.isArray(k.sub_icons) ? k.sub_icons : []), { icon: 'mdi:fire', color: '#475569', active_color: '#fb923c', when: { entity: '', op: 'eq', value: 'on' } }];
      setKeyObj(idx, k);
      rerender();
    };
    (k.sub_icons || []).forEach((si, i) => {
      const card = body.querySelector(`[data-sub-idx="${i}"]`);
      if (!card) return;
      const icBtn = card.querySelector(`[data-sub-icon="${i}"]`);
      if (icBtn) icBtn.onclick = () => openIconPicker(si.icon, (ic) => { if (ic) { si.icon = ic; setKeyObj(idx, k); rerender(); } });
      const tog = card.querySelector(`[data-sub-cond-tog="${i}"]`);
      if (tog) tog.onchange = (e) => {
        if (e.target.checked) {
          si.when = si.when || { entity: '', op: 'eq', value: 'on' };
          si.active_color = si.active_color || '#fb923c';
          if (!si.color) si.color = '#475569';
        } else {
          delete si.when;
          delete si.active_color;
        }
        setKeyObj(idx, k); rerender();
      };
      const idleInp = card.querySelector('[data-s-color]');
      if (idleInp) idleInp.oninput = (e) => { si.color = e.target.value; setKeyObj(idx, k); };
      card.querySelectorAll('[data-s-sw]').forEach(sw => sw.onclick = () => { si.color = sw.dataset.sw; setKeyObj(idx, k); rerender(); });
      const actInp = card.querySelector('[data-a-color]');
      if (actInp) actInp.oninput = (e) => { si.active_color = e.target.value; setKeyObj(idx, k); };
      card.querySelectorAll('[data-a-sw]').forEach(sw => sw.onclick = () => { si.active_color = sw.dataset.sw; setKeyObj(idx, k); rerender(); });
      if (si.when && typeof si.when === 'object') {
        wireConditionGroup(card, `sub_${i}`, () => si.when, (nc) => { si.when = nc; setKeyObj(idx, k); }, rerender);
      }
      const del = card.querySelector(`[data-del-sub="${i}"]`);
      if (del) del.onclick = () => {
        k.sub_icons.splice(i, 1);
        if (!k.sub_icons.length) delete k.sub_icons;
        setKeyObj(idx, k); rerender();
      };
    });

    // Actions
    wireActions(body, 'press', 'on_press', k, idx);
    wireActions(body, 'hold', 'on_hold', k, idx);
  }

  function renderActionCards(kind, acts, keyIdx) {
    if (!acts.length) return '<span class="mut" style="font-size:12px">No actions configured.</span>';
    const pages = ensurePages();
    return acts.map((a, i) => {
      const t = a.action || 'deck.toast';
      let inner = '';
      if (t === 'ha.call_service') {
        const dataEntries = Object.entries(a.data || {});
        const pend = a.pending && typeof a.pending === 'object' ? a.pending : null;
        inner = `
          <div class="grid2" style="margin-top:6px">
            <div class="field"><label>Service</label>${serviceBtnHtml(a.service, `data-act-svc="${kind}:${i}"`)}</div>
            <div class="field"><label>Target Entity (optional)</label>${entityBtnHtml(a.target?.entity_id || '', 'Choose target entity…', `data-act-ent="${kind}:${i}"`)}</div>
          </div>
          <div class="field" style="margin-top:6px">
            <div class="row between" style="margin-bottom:4px">
              <label style="margin:0">Service Data Fields (${dataEntries.length})</label>
              <button type="button" class="xs" data-act-add-df="${kind}:${i}">+ Field</button>
            </div>
            ${dataEntries.map(([dk, dv], di) => `
              <div class="row nowrap" style="margin-bottom:4px">
                <input data-df-k="${kind}:${i}:${di}" value="${esc(dk)}" placeholder="field (e.g. brightness_pct)" style="width:42%; padding:5px 8px; font-size:12px">
                <input data-df-v="${kind}:${i}:${di}" value="${esc(typeof dv === 'object' ? JSON.stringify(dv) : dv)}" placeholder="value" style="flex:1; padding:5px 8px; font-size:12px">
                <button type="button" class="xs bad" data-df-del="${kind}:${i}:${di}">×</button>
              </div>
            `).join('')}
          </div>
          <div class="grid2" style="margin-top:6px">
            <div class="field"><label>Confirmation Message (optional)</label><input data-af="toast" value="${esc(a.toast || '')}" placeholder="Shown on lower display"></div>
            <div class="field" style="display:flex; align-items:flex-end; padding-bottom:6px">
              <label class="row" style="gap:6px; margin:0; cursor:pointer">
                <input type="checkbox" data-act-pend-tog="${kind}:${i}" ${pend ? 'checked' : ''}> Show pending state while waiting
              </label>
            </div>
          </div>
          ${pend ? `
            <div class="section" style="margin:6px 0 0; padding:9px 10px">
              <div class="grid2">
                <div class="field"><label>Pending Text</label><input data-pf="value" value="${esc(pend.value || '')}" placeholder="e.g. Locking…"></div>
                <div class="field"><label>Timeout (s)</label><input data-pf="seconds" type="number" min="2" max="120" value="${esc(pend.seconds ?? 30)}"></div>
              </div>
              <div class="field" style="margin-top:6px">
                <label>Pending Toast (optional)</label>
                <input data-pf="toast" value="${esc(pend.toast || '')}" placeholder="e.g. Locking…">
              </div>
              <div class="field" style="margin-top:6px">
                <label>Clear Pending Early When Entity Changes (optional)</label>
                ${entityBtnHtml((pend.clear_on_change || [])[0] || '', 'Choose watched entity…', `data-pend-watch="${kind}:${i}"`)}
              </div>
              <div class="row between" style="margin-top:6px">
                ${iconBtnHtml(pend.icon, `data-pend-icon="${kind}:${i}"`, 'Pending icon')}
                ${sevBarHtml(pend.severity || 'info', `data-pend-sev="${kind}:${i}"`)}
              </div>
            </div>
          ` : ''}
        `;
      } else if (t === 'deck.toast') {
        const toastMode = a.from_summary_entity ? 'summary' : (a.from_entity ? 'entity' : (isTpl(a.message) ? 'template' : 'literal'));
        inner = `
          <div class="grid2" style="margin-top:6px">
            <div class="field">
              <label>Message Source</label>
              <select data-toast-mode="${kind}:${i}">
                <option value="literal" ${toastMode === 'literal' ? 'selected' : ''}>Custom Text</option>
                <option value="summary" ${toastMode === 'summary' ? 'selected' : ''}>From Summary Sensor</option>
                <option value="entity" ${toastMode === 'entity' ? 'selected' : ''}>From Entity State</option>
                ${toastMode === 'template' ? '<option value="template" selected>Custom Jinja Template</option>' : ''}
              </select>
            </div>
            <div class="field"><label>Duration (seconds)</label><input data-af="seconds" type="number" min="1" max="30" step="0.5" value="${esc(a.seconds ?? 4.5)}"></div>
          </div>
          ${toastMode === 'literal' ? `<div class="field" style="margin-top:6px"><label>Message</label><input data-af="message" value="${esc(a.message || '')}" placeholder="Message to show on lower display"></div>` : ''}
          ${toastMode === 'summary' ? `<div class="field" style="margin-top:6px"><label>Summary Sensor</label>${entityBtnHtml(a.from_summary_entity, 'Choose summary sensor…', `data-toast-ent="${kind}:${i}:summary"`)}</div>` : ''}
          ${toastMode === 'entity' ? `<div class="field" style="margin-top:6px"><label>Entity</label>${entityBtnHtml(a.from_entity, 'Choose entity…', `data-toast-ent="${kind}:${i}:entity"`)}</div>` : ''}
          ${toastMode === 'template' ? `<div style="margin-top:6px">${renderTplBanner(`act:${keyIdx}:${kind}:${i}`, 'Toast uses a Jinja template', a.message)}</div>` : ''}
        `;
      } else if (t === 'ha.adjust_climate') {
        inner = `
          <div class="grid2" style="margin-top:6px">
            <div class="field"><label>Thermostat Entity</label>${entityBtnHtml(a.entity_id, 'Choose climate entity…', `data-clim-ent="${kind}:${i}"`)}</div>
            <div class="field"><label>Display Label</label><input data-af="label" value="${esc(a.label || '')}" placeholder="e.g. Upstairs"></div>
          </div>
          <div class="grid3" style="margin-top:6px">
            <div class="field">
              <label>Mode</label>
              <select data-af="mode">
                <option value="single" ${a.mode === 'single' ? 'selected' : ''}>Single Setpoint</option>
                <option value="band" ${a.mode !== 'single' ? 'selected' : ''}>Heat/Cool Range</option>
              </select>
            </div>
            <div class="field">
              <label>Step</label>
              <select data-af="step">
                <option value="0.5" ${Number(a.step) === 0.5 ? 'selected' : ''}>0.5°</option>
                <option value="1" ${Number(a.step || 1) === 1 ? 'selected' : ''}>1°</option>
                <option value="2" ${Number(a.step) === 2 ? 'selected' : ''}>2°</option>
              </select>
            </div>
            <div class="field"><label>Timeout (s)</label><input data-af="timeout" type="number" min="4" max="60" value="${esc(a.timeout ?? 10)}"></div>
          </div>
        `;
      } else if (t === 'deck.page' || t === 'deck.set_page' || t === 'deck.next_page' || t === 'deck.prev_page') {
        const curPg = t === 'deck.next_page' ? 'next' : (t === 'deck.prev_page' ? 'prev' : String(a.page ?? 'next'));
        inner = `
          <div class="field" style="margin-top:6px">
            <label>Target Page</label>
            <select data-af="page">
              <option value="next" ${curPg === 'next' ? 'selected' : ''}>Next Page</option>
              <option value="prev" ${curPg === 'prev' ? 'selected' : ''}>Previous Page</option>
              ${pages.map((p, pi) => `<option value="${esc(p.id || pi)}" ${curPg === String(p.id || pi) ? 'selected' : ''}>${esc(p.name || `Page ${pi + 1}`)}</option>`).join('')}
            </select>
          </div>
        `;
      } else if (t === 'deck.cycle_brightness') {
        inner = `<div class="mut" style="font-size:12px; margin-top:4px">Cycles through brightness levels (100% → 75% → 45% → 20%).</div>`;
      } else if (t === 'deck.sleep') {
        inner = `<div class="mut" style="font-size:12px; margin-top:4px">Blanks the display until any key is tapped.</div>`;
      }

      const normType = (t === 'deck.set_page' || t === 'deck.next_page' || t === 'deck.prev_page') ? 'deck.page' : t;
      const hasWhen = Boolean(a.when && typeof a.when === 'object');
      return `
        <div class="item-card" data-act-kind="${kind}" data-act-idx="${i}">
          <div class="row between">
            <select class="act-type" style="width:auto; min-width:220px">
              <option value="ha.call_service" ${normType === 'ha.call_service' ? 'selected' : ''}>Call Home Assistant Service</option>
              <option value="deck.toast" ${normType === 'deck.toast' ? 'selected' : ''}>Show Message on Lower Display</option>
              <option value="ha.adjust_climate" ${normType === 'ha.adjust_climate' ? 'selected' : ''}>Adjust Thermostat Setpoint</option>
              <option value="deck.page" ${normType === 'deck.page' ? 'selected' : ''}>Switch Deck Page</option>
              <option value="deck.cycle_brightness" ${normType === 'deck.cycle_brightness' ? 'selected' : ''}>Cycle Brightness</option>
              <option value="deck.sleep" ${normType === 'deck.sleep' ? 'selected' : ''}>Sleep Display</option>
            </select>
            <div class="row" style="gap:8px">
              <label class="row" style="gap:4px; font-size:11.5px; color:var(--muted); margin:0; cursor:pointer">
                <input type="checkbox" data-act-when-tog="${kind}:${i}" ${hasWhen ? 'checked' : ''}> Only when…
              </label>
              <button type="button" class="xs bad act-del">Remove</button>
            </div>
          </div>
          ${hasWhen ? `<div style="margin-top:8px; padding-top:8px; border-top:1px solid var(--border)">${renderConditionGroupHtml(a.when, `act_${kind}_${i}`)}</div>` : ''}
          ${inner}
        </div>
      `;
    }).join('');
  }

  function wireActions(body, kind, field, k, keyIdx) {
    const rerender = () => renderInspector();
    const list = Array.isArray(k[field]) ? k[field] : [];
    $(kind === 'press' ? 'btnAddPress' : 'btnAddHold').onclick = () => {
      k[field] = [...list, { action: 'ha.call_service', service: 'homeassistant.toggle', target: { entity_id: '' } }];
      setKeyObj(keyIdx, k);
      rerender();
    };
    body.querySelectorAll(`[data-act-kind="${kind}"]`).forEach(box => {
      const i = Number(box.dataset.actIdx);
      const act = list[i];
      box.querySelector('.act-type').onchange = (e) => {
        const t = e.target.value;
        if (t === 'ha.call_service') list[i] = { action: t, service: 'homeassistant.toggle', target: { entity_id: '' } };
        else if (t === 'deck.toast') list[i] = { action: t, message: '', seconds: 4 };
        else if (t === 'ha.adjust_climate') list[i] = { action: t, entity_id: '', label: 'Thermostat', mode: 'band', step: 1, timeout: 10 };
        else if (t === 'deck.page') list[i] = { action: t, page: 'next' };
        else if (t === 'deck.cycle_brightness') list[i] = { action: t, levels: [100, 75, 45, 20] };
        else if (t === 'deck.sleep') list[i] = { action: t };
        setKeyObj(keyIdx, k);
        rerender();
      };
      box.querySelector('.act-del').onclick = () => {
        list.splice(i, 1);
        if (!list.length) delete k[field];
        setKeyObj(keyIdx, k);
        rerender();
      };

      // Optional condition on action
      const whenTog = box.querySelector(`[data-act-when-tog="${kind}:${i}"]`);
      if (whenTog) whenTog.onchange = (e) => {
        if (e.target.checked) act.when = { entity: '', op: 'eq', value: 'on' };
        else delete act.when;
        setKeyObj(keyIdx, k); rerender();
      };
      if (act.when && typeof act.when === 'object') {
        wireConditionGroup(box, `act_${kind}_${i}`, () => act.when, (nc) => { act.when = nc; setKeyObj(keyIdx, k); }, rerender);
      }

      // Service picker
      const svcBtn = box.querySelector(`[data-act-svc="${kind}:${i}"]`);
      if (svcBtn) svcBtn.onclick = () => openServicePicker(act.service, (svc) => { act.service = svc; setKeyObj(keyIdx, k); rerender(); });
      const entBtn = box.querySelector(`[data-act-ent="${kind}:${i}"]`);
      if (entBtn) entBtn.onclick = () => openEntityPicker(act.target?.entity_id || '', {
        onSelect: (eid) => {
          if (eid) act.target = { ...(act.target || {}), entity_id: eid };
          else delete act.target;
          setKeyObj(keyIdx, k);
          rerender();
        },
      });
      // Service data fields
      const addDf = box.querySelector(`[data-act-add-df="${kind}:${i}"]`);
      if (addDf) addDf.onclick = () => {
        act.data = act.data || {};
        const hint = (state.serviceMap[act.service]?.fields || []).find(f => !(f in act.data)) || `field_${Object.keys(act.data).length + 1}`;
        act.data[hint] = '';
        setKeyObj(keyIdx, k);
        rerender();
      };
      const entries = Object.entries(act.data || {});
      entries.forEach(([dk], di) => {
        const kInp = box.querySelector(`[data-df-k="${kind}:${i}:${di}"]`);
        const vInp = box.querySelector(`[data-df-v="${kind}:${i}:${di}"]`);
        const dBtn = box.querySelector(`[data-df-del="${kind}:${i}:${di}"]`);
        const rebuildData = (newKey, newVal, del = false) => {
          const next = {};
          Object.entries(act.data || {}).forEach(([ok, ov], idx2) => {
            if (idx2 === di) {
              if (!del && newKey) {
                let parsed = newVal;
                if (newVal === 'true') parsed = true;
                else if (newVal === 'false') parsed = false;
                else if (newVal !== '' && !isNaN(Number(newVal))) parsed = Number(newVal);
                next[newKey] = parsed;
              }
            } else {
              next[ok] = ov;
            }
          });
          if (Object.keys(next).length) act.data = next; else delete act.data;
          setKeyObj(keyIdx, k);
        };
        if (kInp) kInp.onchange = () => { rebuildData(kInp.value.trim(), vInp.value); rerender(); };
        if (vInp) vInp.oninput = () => rebuildData(kInp.value.trim(), vInp.value);
        if (dBtn) dBtn.onclick = () => { rebuildData('', '', true); rerender(); };
      });

      // Pending overlay
      const pendTog = box.querySelector(`[data-act-pend-tog="${kind}:${i}"]`);
      if (pendTog) pendTog.onchange = (e) => {
        if (e.target.checked) act.pending = { value: 'Working…', severity: 'info', seconds: 20 };
        else delete act.pending;
        setKeyObj(keyIdx, k);
        rerender();
      };
      box.querySelectorAll('[data-pf]').forEach(inp => {
        inp.oninput = (e) => {
          act.pending = act.pending || {};
          act.pending[inp.dataset.pf] = inp.dataset.pf === 'seconds' ? Number(e.target.value) : e.target.value;
          setKeyObj(keyIdx, k);
        };
      });
      const pIcBtn = box.querySelector(`[data-pend-icon="${kind}:${i}"]`);
      if (pIcBtn) pIcBtn.onclick = () => openIconPicker(act.pending?.icon, (ic) => {
        act.pending = act.pending || {};
        if (ic) act.pending.icon = ic; else delete act.pending.icon;
        setKeyObj(keyIdx, k); rerender();
      });
      const pSevBar = box.querySelector(`[data-pend-sev="${kind}:${i}"]`);
      if (pSevBar) pSevBar.querySelectorAll('.sev-btn').forEach(b => {
        b.onclick = () => { act.pending.severity = b.dataset.sev; setKeyObj(keyIdx, k); rerender(); };
      });
      const pWatchBtn = box.querySelector(`[data-pend-watch="${kind}:${i}"]`);
      if (pWatchBtn) pWatchBtn.onclick = () => openEntityPicker((act.pending?.clear_on_change || [])[0] || '', {
        onSelect: (eid) => {
          act.pending = act.pending || {};
          if (eid) act.pending.clear_on_change = [eid]; else delete act.pending.clear_on_change;
          setKeyObj(keyIdx, k); rerender();
        },
      });

      // Climate entity picker
      const climBtn = box.querySelector(`[data-clim-ent="${kind}:${i}"]`);
      if (climBtn) climBtn.onclick = () => openEntityPicker(act.entity_id, {
        domainFilter: 'climate',
        onSelect: (eid) => {
          act.entity_id = eid;
          if (!act.label && state.entityMap[eid]?.name) act.label = state.entityMap[eid].name;
          setKeyObj(keyIdx, k); rerender();
        },
      });

      // Toast mode
      const tmSel = box.querySelector(`[data-toast-mode="${kind}:${i}"]`);
      if (tmSel) tmSel.onchange = (e) => {
        const m = e.target.value;
        delete act.from_summary_entity;
        delete act.from_entity;
        if (m === 'summary') { delete act.message; act.from_summary_entity = ''; }
        else if (m === 'entity') { delete act.message; act.from_entity = ''; }
        else if (m === 'literal') { act.message = isTpl(act.message) ? '' : (act.message || ''); }
        setKeyObj(keyIdx, k); rerender();
      };
      box.querySelectorAll(`[data-toast-ent^="${kind}:${i}:"]`).forEach(btn => {
        const sub = btn.dataset.toastEnt.split(':').pop();
        btn.onclick = () => openEntityPicker(sub === 'summary' ? act.from_summary_entity : act.from_entity, {
          domainFilter: sub === 'summary' ? 'sensor' : '',
          onSelect: (eid) => {
            if (sub === 'summary') act.from_summary_entity = eid; else act.from_entity = eid;
            setKeyObj(keyIdx, k); rerender();
          },
        });
      });
      const actTplKey = `act:${keyIdx}:${kind}:${i}`;
      const tplTog = box.querySelector(`[data-tpl-toggle="${actTplKey}"]`);
      if (tplTog) tplTog.onclick = () => { state.expandedTpl[actTplKey] = !state.expandedTpl[actTplKey]; rerender(); };
      const tplVis = box.querySelector(`[data-tpl-visual="${actTplKey}"]`);
      if (tplVis) tplVis.onclick = () => {
        if (!confirm('Replace this custom Jinja template with fresh visual controls?')) return;
        act.message = ''; setKeyObj(keyIdx, k); rerender();
      };
      const tplEd = box.querySelector(`[data-tpl-edit="${actTplKey}"]`);
      if (tplEd) tplEd.oninput = (e) => { act.message = e.target.value; setKeyObj(keyIdx, k); };

      // Simple fields
      box.querySelectorAll('[data-af]').forEach(inp => {
        const af = inp.dataset.af;
        const handler = (e) => {
          const val = e.target.value;
          if (af === 'seconds' || af === 'step' || af === 'timeout') act[af] = Number(val) || 0;
          else if (af === 'page') { act.action = 'deck.page'; act.page = val; }
          else if (val === '' && af === 'toast') delete act.toast;
          else act[af] = val;
          setKeyObj(keyIdx, k);
        };
        inp.oninput = handler;
        inp.onchange = handler;
      });
    });
  }

  // ==================== LOWER DISPLAY (INFOBAR) INSPECTOR ====================
  function renderInfobarInspector(title, body) {
    const bar = state.parsed.infobar = state.parsed.infobar || {};
    const leds = state.parsed.touch_leds = state.parsed.touch_leds || {};
    const rerender = () => renderInspector();

    const hasRules = Array.isArray(bar.rules);
    const barIsTpl = !hasRules && (isTpl(bar.severity) || isTpl(bar.center));
    const ledsIsTpl = isTpl(leds.severity);
    const rules = hasRules ? bar.rules : [];

    title.innerHTML = '<span>Lower Display (248×58) &amp; Touch LEDs</span>';
    body.innerHTML = `
      <div class="eval-strip" id="evalStrip"></div>

      ${barIsTpl ? `
        <div class="section">
          <div class="section-head"><span class="section-title">Lower Display Rules</span></div>
          ${renderTplBanner('infobar:tpl', 'Lower display currently uses custom Jinja templates', '')}
          ${state.expandedTpl['infobar:tpl'] ? `
            <div class="field"><label>Severity Template</label><textarea id="bSevTpl" rows="5">${esc(bar.severity || '')}</textarea></div>
            <div class="field"><label>Center Text Template</label><textarea id="bCtrTpl" rows="6">${esc(bar.center || '')}</textarea></div>
          ` : ''}
        </div>
      ` : `
        <div class="section">
          <div class="section-head"><span class="section-title">Default State (When No Rule Matches)</span></div>
          <div class="grid2">
            <div class="field">
              <label>Default Message</label>
              <input id="bDefCenter" value="${esc(bar.default_center ?? bar.center ?? 'All OK')}" placeholder="e.g. All OK">
            </div>
            <div class="field">
              <label>Default Color</label>
              ${sevBarHtml(bar.default_severity ?? bar.severity ?? 'ok', 'id="bDefSev"')}
            </div>
          </div>
        </div>

        <div class="section">
          <div class="section-head">
            <span class="section-title">Priority Status Rules (${rules.length})</span>
            <button type="button" class="sm" id="btnAddBarRule">+ Add Status Rule</button>
          </div>
          ${rules.length ? rules.map((r, ri) => {
            const msgMode = r.text_from_summary ? 'summary' : (r.text_from_entity ? 'entity' : 'literal');
            const rMatch = evalConditionLocal(r.when);
            return `
              <div class="item-card ${rMatch ? 'matched' : ''}">
                <div class="row between" style="margin-bottom:6px">
                  <b style="font-size:12px">Priority #${ri + 1}</b>
                  <div class="row" style="gap:4px">
                    <button type="button" class="xs" data-br-up="${ri}" ${ri === 0 ? 'disabled' : ''}>↑</button>
                    <button type="button" class="xs" data-br-dn="${ri}" ${ri === rules.length - 1 ? 'disabled' : ''}>↓</button>
                    <button type="button" class="xs bad" data-br-del="${ri}">Remove</button>
                  </div>
                </div>
                ${renderConditionGroupHtml(r.when, `br_${ri}`)}
                <div style="border-top:1px solid var(--border); padding-top:8px; margin-top:8px">
                  <div class="row between" style="margin-bottom:6px">
                    <span class="mut" style="font-size:12px">Severity:</span>
                    ${sevBarHtml(r.severity || 'warn', `data-br-sev="${ri}"`)}
                  </div>
                  <div class="grid2">
                    <select data-br-mm="${ri}">
                      <option value="literal" ${msgMode === 'literal' ? 'selected' : ''}>Show Custom Text</option>
                      <option value="summary" ${msgMode === 'summary' ? 'selected' : ''}>Show Summary Sensor Message</option>
                      <option value="entity" ${msgMode === 'entity' ? 'selected' : ''}>Show Entity State</option>
                    </select>
                    ${msgMode === 'literal' ? `<input data-br-txt="${ri}" value="${esc(r.center || '')}" placeholder="Message to display">` : ''}
                    ${msgMode === 'summary' ? entityBtnHtml(r.text_from_summary, 'Choose summary sensor…', `data-br-ent="${ri}:summary"`) : ''}
                    ${msgMode === 'entity' ? entityBtnHtml(r.text_from_entity, 'Choose entity…', `data-br-ent="${ri}:entity"`) : ''}
                  </div>
                </div>
              </div>
            `;
          }).join('') : '<span class="mut" style="font-size:12px">Add ordered rules — the highest-priority matching rule displays on the lower bar.</span>'}
        </div>
      `}

      <div class="section">
        <div class="section-head"><span class="section-title">Touch Point LEDs</span></div>
        ${ledsIsTpl ? renderTplBanner('leds:tpl', 'Touch LEDs use a Jinja template', leds.severity) : `
          <div class="field">
            <label>LED Behavior</label>
            <select id="selLedMode">
              <option value="follow" ${!leds.severity ? 'selected' : ''}>Match Lower Display Severity</option>
              <option value="fixed" ${leds.severity ? 'selected' : ''}>Fixed Severity Color</option>
            </select>
          </div>
          ${leds.severity ? sevBarHtml(leds.severity, 'id="ledSevBar"') : ''}
        `}
      </div>
    `;

    updateEvalStrip();

    if (barIsTpl) {
      body.querySelector('[data-tpl-toggle="infobar:tpl"]').onclick = () => { state.expandedTpl['infobar:tpl'] = !state.expandedTpl['infobar:tpl']; rerender(); };
      body.querySelector('[data-tpl-visual="infobar:tpl"]').onclick = () => {
        if (!confirm('Replace the custom Jinja templates on the lower display with fresh visual priority rules?')) return;
        delete bar.severity; delete bar.center;
        bar.default_severity = 'ok'; bar.default_center = 'All OK'; bar.rules = [];
        syncParsedToYaml(); rerender();
      };
      if ($('bSevTpl')) $('bSevTpl').oninput = (e) => { bar.severity = e.target.value; syncParsedToYaml(); };
      if ($('bCtrTpl')) $('bCtrTpl').oninput = (e) => { bar.center = e.target.value; syncParsedToYaml(); };
    } else {
      $('bDefCenter').oninput = (e) => {
        if (hasRules) bar.default_center = e.target.value; else bar.center = e.target.value;
        syncParsedToYaml();
      };
      $('bDefSev').querySelectorAll('.sev-btn').forEach(b => b.onclick = () => {
        if (hasRules) bar.default_severity = b.dataset.sev; else bar.severity = b.dataset.sev;
        syncParsedToYaml(); rerender();
      });
      $('btnAddBarRule').onclick = () => {
        if (!Array.isArray(bar.rules)) {
          bar.default_severity = bar.severity || 'ok';
          bar.default_center = bar.center || 'All OK';
          delete bar.severity; delete bar.center;
          bar.rules = [];
        }
        bar.rules.push({ when: { entity: '', op: 'eq', value: 'on' }, severity: 'warn', center: 'Alert' });
        syncParsedToYaml(); rerender();
      };
      (bar.rules || []).forEach((r, ri) => {
        wireConditionGroup(body, `br_${ri}`, () => r.when, (nc) => { r.when = nc; syncParsedToYaml(); }, rerender);
        body.querySelector(`[data-br-sev="${ri}"]`)?.querySelectorAll('.sev-btn').forEach(b => b.onclick = () => {
          r.severity = b.dataset.sev; syncParsedToYaml(); rerender();
        });
        body.querySelector(`[data-br-mm="${ri}"]`).onchange = (e) => {
          const m = e.target.value;
          delete r.text_from_summary; delete r.text_from_entity; delete r.center;
          if (m === 'summary') r.text_from_summary = '';
          else if (m === 'entity') r.text_from_entity = '';
          else r.center = '';
          syncParsedToYaml(); rerender();
        };
        const txt = body.querySelector(`[data-br-txt="${ri}"]`);
        if (txt) txt.oninput = (e) => { r.center = e.target.value; syncParsedToYaml(); };
        body.querySelectorAll(`[data-br-ent^="${ri}:"]`).forEach(btn => {
          const sub = btn.dataset.brEnt.split(':').pop();
          btn.onclick = () => openEntityPicker(sub === 'summary' ? r.text_from_summary : r.text_from_entity, {
            domainFilter: sub === 'summary' ? 'sensor' : '',
            onSelect: (eid) => {
              if (sub === 'summary') r.text_from_summary = eid; else r.text_from_entity = eid;
              syncParsedToYaml(); rerender();
            },
          });
        });
      });
      body.querySelectorAll('[data-br-up]').forEach(b => b.onclick = () => {
        const i = Number(b.dataset.brUp); [bar.rules[i - 1], bar.rules[i]] = [bar.rules[i], bar.rules[i - 1]];
        syncParsedToYaml(); rerender();
      });
      body.querySelectorAll('[data-br-dn]').forEach(b => b.onclick = () => {
        const i = Number(b.dataset.brDn); [bar.rules[i], bar.rules[i + 1]] = [bar.rules[i + 1], bar.rules[i]];
        syncParsedToYaml(); rerender();
      });
      body.querySelectorAll('[data-br-del]').forEach(b => b.onclick = () => {
        bar.rules.splice(Number(b.dataset.brDel), 1); syncParsedToYaml(); rerender();
      });
    }

    if (ledsIsTpl) {
      body.querySelector('[data-tpl-toggle="leds:tpl"]').onclick = () => { state.expandedTpl['leds:tpl'] = !state.expandedTpl['leds:tpl']; rerender(); };
      body.querySelector('[data-tpl-visual="leds:tpl"]').onclick = () => {
        if (!confirm('Replace the Touch LEDs template with visual controls (Match Lower Display)?')) return;
        delete leds.severity; syncParsedToYaml(); rerender();
      };
      const ta = body.querySelector('[data-tpl-edit="leds:tpl"]');
      if (ta) ta.oninput = (e) => { leds.severity = e.target.value; syncParsedToYaml(); };
    } else {
      $('selLedMode').onchange = (e) => {
        if (e.target.value === 'follow') delete leds.severity; else leds.severity = 'ok';
        syncParsedToYaml(); rerender();
      };
      $('ledSevBar')?.querySelectorAll('.sev-btn').forEach(b => b.onclick = () => {
        leds.severity = b.dataset.sev; syncParsedToYaml(); rerender();
      });
    }
  }

  // ==================== DECK SETTINGS INSPECTOR ====================
  function renderSettingsInspector(title, body) {
    const d = state.parsed.deck = state.parsed.deck || {};
    const h = state.parsed.homeassistant = state.parsed.homeassistant || {};
    const rerender = () => renderInspector();

    const nightIsTpl = !d.night_mode_when && isTpl(d.night_mode);
    const nightModeKind = nightIsTpl ? 'template' : (d.night_mode_when ? 'rules' : 'off');

    title.innerHTML = '<span>Deck &amp; Home Assistant Settings</span>';
    body.innerHTML = `
      <div class="section">
        <div class="section-head"><span class="section-title">Home Assistant Direct Connection</span></div>
        <div class="grid2">
          <div class="field">
            <label>Home Assistant URL (used directly by the agent WebSocket)</label>
            <input id="sHaUrl" value="${esc(h.url || '')}" placeholder="https://home.example.com">
          </div>
          <div class="field">
            <label>Stale Connection Timeout (seconds)</label>
            <input id="sStale" type="number" min="8" max="60" value="${esc(h.stale_timeout_seconds ?? 15)}">
          </div>
        </div>
      </div>

      <div class="section">
        <div class="section-head"><span class="section-title">Brightness &amp; Input</span></div>
        <div class="grid2">
          <div class="field">
            <label>Day Brightness: <b id="vBri">${esc(d.brightness ?? 80)}%</b></label>
            <input id="sBri" type="range" min="5" max="100" value="${esc(d.brightness ?? 80)}">
          </div>
          <div class="field">
            <label>Night Brightness: <b id="vNBri">${esc(d.night_brightness ?? 12)}%</b></label>
            <input id="sNBri" type="range" min="1" max="100" value="${esc(d.night_brightness ?? 12)}">
          </div>
          <div class="field">
            <label>Night Touch-Wake Brightness: <b id="vWBri">${esc(d.night_wake_brightness ?? d.wake_brightness ?? 55)}%</b></label>
            <input id="sWBri" type="range" min="5" max="100" value="${esc(d.night_wake_brightness ?? d.wake_brightness ?? 55)}">
          </div>
          <div class="field">
            <label>Critical Alert Brightness: <b id="vCBri">${esc(d.crit_brightness ?? 75)}%</b></label>
            <input id="sCBri" type="range" min="10" max="100" value="${esc(d.crit_brightness ?? 75)}">
          </div>
          <div class="field">
            <label>Long-Press Hold Threshold (ms)</label>
            <input id="sHold" type="number" min="200" max="3000" step="50" value="${esc(d.hold_ms ?? 650)}">
          </div>
          <div class="field">
            <label>Idle Sleep Timeout (seconds, 0 = never)</label>
            <input id="sSleep" type="number" min="0" max="3600" value="${esc(d.sleep_timeout_seconds ?? 0)}">
          </div>
        </div>
      </div>

      <div class="section">
        <div class="section-head">
          <span class="section-title">Automatic Night Mode</span>
          ${!nightIsTpl ? `
            <select id="selNightMode" style="padding:4px 8px; font-size:12px">
              <option value="off" ${nightModeKind === 'off' ? 'selected' : ''}>Disabled</option>
              <option value="sunset" >Preset: After Sunset</option>
              <option value="rules" ${nightModeKind === 'rules' ? 'selected' : ''}>Visual Conditions</option>
            </select>
          ` : ''}
        </div>
        ${nightIsTpl ? renderTplBanner('deck:night', 'Night mode currently uses a custom Jinja template', d.night_mode) : (
          nightModeKind === 'rules'
            ? `<div class="item-card">${renderConditionGroupHtml(d.night_mode_when, 'nm')}</div>`
            : '<span class="mut" style="font-size:12px">Night mode dims the display and switches to a low-glare palette whenever your conditions match (critical alerts always break out to full brightness).</span>'
        )}
      </div>
    `;

    $('sHaUrl').oninput = (e) => { h.url = e.target.value; syncParsedToYaml(); };
    $('sStale').oninput = (e) => { h.stale_timeout_seconds = Number(e.target.value); syncParsedToYaml(); };
    $('sBri').oninput = (e) => { d.brightness = Number(e.target.value); $('vBri').textContent = `${d.brightness}%`; syncParsedToYaml(); };
    $('sNBri').oninput = (e) => { d.night_brightness = Number(e.target.value); $('vNBri').textContent = `${d.night_brightness}%`; syncParsedToYaml(); };
    $('sWBri').oninput = (e) => { d.night_wake_brightness = Number(e.target.value); $('vWBri').textContent = `${d.night_wake_brightness}%`; syncParsedToYaml(); };
    $('sCBri').oninput = (e) => { d.crit_brightness = Number(e.target.value); $('vCBri').textContent = `${d.crit_brightness}%`; syncParsedToYaml(); };
    $('sHold').oninput = (e) => { d.hold_ms = Number(e.target.value); syncParsedToYaml(); };
    $('sSleep').oninput = (e) => { d.sleep_timeout_seconds = Number(e.target.value); syncParsedToYaml(); };

    if (nightIsTpl) {
      body.querySelector('[data-tpl-toggle="deck:night"]').onclick = () => { state.expandedTpl['deck:night'] = !state.expandedTpl['deck:night']; rerender(); };
      body.querySelector('[data-tpl-visual="deck:night"]').onclick = () => {
        if (!confirm('Replace the Night Mode template with visual conditions?')) return;
        delete d.night_mode;
        d.night_mode_when = { match: 'all', conditions: [{ entity: 'sun.sun', op: 'eq', value: 'below_horizon' }] };
        syncParsedToYaml(); rerender();
      };
      const ta = body.querySelector('[data-tpl-edit="deck:night"]');
      if (ta) ta.oninput = (e) => { d.night_mode = e.target.value; syncParsedToYaml(); };
    } else {
      $('selNightMode').onchange = (e) => {
        const m = e.target.value;
        delete d.night_mode;
        if (m === 'off') delete d.night_mode_when;
        else if (m === 'sunset' || m === 'rules') {
          d.night_mode_when = d.night_mode_when || { match: 'all', conditions: [{ entity: 'sun.sun', op: 'eq', value: 'below_horizon' }] };
        }
        syncParsedToYaml(); rerender();
      };
      if (d.night_mode_when) {
        wireConditionGroup(body, 'nm', () => d.night_mode_when, (nc) => { d.night_mode_when = nc; syncParsedToYaml(); }, rerender);
      }
    }
  }

  // ==================== Devices Table ====================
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
        <td><span class="pill ${pkgMatch ? 'ok' : 'warn'}">v${esc(a.code_version || '?')}</span></td>
        <td><span class="pill ${cfgMatch ? 'ok' : 'warn'}">${cfgMatch ? 'Synced' : 'Out of sync'}</span></td>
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
    try {
      await api('api/decks', { body: { id, clone_from: state.deckId } });
      await loadOverview();
      await loadDeck(id);
      toast(`Created ${id}.yaml`);
    } catch (e) { toast(e.message); }
  };
  $('neoBar').onclick = () => { state.selected = { kind: 'infobar' }; renderNeoChassis(); renderInspector(); };
  $('btnDeckSettings').onclick = () => { state.selected = { kind: 'settings' }; renderNeoChassis(); renderInspector(); };
  $('btnNightToggle').onclick = () => {
    state.nightMode = state.nightMode === null ? true : (state.nightMode === true ? false : null);
    refreshPreview();
  };
  $('btnRefreshPreview').onclick = () => refreshPreview();
  $('yamlArea').oninput = () => { state.yaml = $('yamlArea').value; setDirty(true); };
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
      const res = await api('api/agents/pair', { body: { deck_id: $('pairDeck').value, name: $('pairName').value } });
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
      loadHACatalogs();
      await loadDeck(state.deckId);
      setInterval(() => { if (state.activeTab === 'devices') loadOverview(); }, 10000);
    } catch (e) {
      showErr(e.message);
    }
  })();
})();
