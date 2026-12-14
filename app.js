// Duty Roster app logic — Firestore-backed version for GitHub Pages / PWA install.
// Firestore layout:
//   operators/{stationCode}          -> { names: [...] }
//   duty/{stationCode}_{yyyy-mm-dd}  -> { entries: { operatorName: { counter, shift } } }
//   pins/{stationCode}               -> { pin: "1234" }
//   pins/owner                       -> { pin: "1234" }

(function () {
  // Try to enable offline cache so the app still opens (read-only) without a connection.
  try { db.enablePersistence({ synchronizeTabs: true }); } catch (e) { console.warn('Persistence not enabled:', e); }

  const STATIONS = [
    { code: 'Mtn', name: 'Multan', color: '#2E7D6B' },
    { code: 'Oka', name: 'Okara', color: '#C6821E' },
    { code: 'Bwp', name: 'Bhawalpur', color: '#4059A5' }
  ];
  const REGULAR = ['CR Complex', 'MDC', 'Panel', 'Candidates', 'IPD Billing', 'Refund'];
  const SHIFT_COUNTERS = ['A&E', 'Lab'];
  const SHIFTS = ['Morning', 'Evening', 'Night'];
  const REST = 'REST';
  const LEAVE = 'Leave';
  const LEGACY_REST = 'REST/ L'; // entries saved before REST and Leave were split
  const ALL_COUNTERS = [...SHIFT_COUNTERS, ...REGULAR];
  const DEFAULT_PINS = { Mtn: '7867', Bwp: '7861', Oka: '7862' };
  // Shift rules: A&E and Lab use the shift chosen by the admin; the rest are fixed.
  const MORNING_COUNTERS = ['Candidates', 'IPD Billing', 'Refund', 'Panel', 'MDC'];
  const EVENING_COUNTERS = ['CR Complex'];
  function shiftOf(counter, shift) {
    if (SHIFT_COUNTERS.includes(counter)) return SHIFTS.includes(shift) ? shift : null;
    if (MORNING_COUNTERS.includes(counter)) return 'Morning';
    if (EVENING_COUNTERS.includes(counter)) return 'Evening';
    return null; // REST / Leave are not duty shifts
  }
  function normCounter(c) { return c === LEGACY_REST ? REST : c; }
  const COUNTER_LABELS = { 'CR Complex': 'CR' };
  function counterLabel(c) { return COUNTER_LABELS[c] || c; }

  let state = {
    screen: 'home', station: null, tab: 'duty',
    ownerUnlocked: false, stationUnlocked: false,
    date: todayISO(), reportMonth: monthISO(), reportStation: 'Mtn',
    selectedCounter: null,
    reportYear: todayISO().slice(0, 4), leaveKind: null,
    pickOp: null, pickSel: null
  };
  let pollTimer = null;
  let lastReport = null;
  let lastCounterReport = null;
  let lastShiftReport = null;
  let lastLeaveReport = null;

  function fmtLocal(d) { return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }
  function todayISO() { return fmtLocal(new Date()); }
  function addDays(iso, n) { const p = iso.split('-').map(Number); return fmtLocal(new Date(p[0], p[1] - 1, p[2] + n)); }
  function initials(n) { return n.split(/\s+/).filter(Boolean).slice(0, 2).map(w => w[0].toUpperCase()).join('') || '?'; }
  function monthISO() { return todayISO().slice(0, 7); }
  function stationOf(code) { return STATIONS.find(s => s.code === code); }
  function esc(s) { return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

  function showToast(msg) {
    const t = document.getElementById('toast'); t.textContent = msg; t.classList.add('show');
    clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove('show'), 2200);
  }

  // ---------- Firestore helpers ----------
  async function getOperators(code) {
    try {
      const doc = await db.collection('operators').doc(code).get();
      return doc.exists ? (doc.data().names || []) : [];
    } catch (e) { console.error(e); showToast('Could not load operators'); return []; }
  }
  async function saveOperators(code, list) {
    try { await db.collection('operators').doc(code).set({ names: list }); }
    catch (e) { console.error(e); showToast('Could not save — check your connection'); }
  }
  async function getDuty(code, date) {
    try {
      const doc = await db.collection('duty').doc(code + '_' + date).get();
      return doc.exists ? (doc.data().entries || {}) : {};
    } catch (e) { console.error(e); showToast('Could not load duty data'); return {}; }
  }
  async function saveDuty(code, date, obj) {
    try { await db.collection('duty').doc(code + '_' + date).set({ entries: obj }); }
    catch (e) { console.error(e); showToast('Could not save — check your connection'); }
  }
  // Saves one operator's duty. Returns true if saved, false if that operator already has duty
  // for the date (saved duty is locked), or null if the save failed.
  async function saveDutyEntry(code, date, op, value) {
    const ref = db.collection('duty').doc(code + '_' + date);
    try {
      return await db.runTransaction(async tx => {
        const snap = await tx.get(ref);
        const entries = snap.exists ? ((snap.data() || {}).entries || {}) : {};
        if (entries[op]) return false;
        entries[op] = value;
        tx.set(ref, { entries });
        return true;
      });
    } catch (e) { console.error(e); showToast('Could not save — check your connection'); return null; }
  }
  async function getStationPin(code) {
    try {
      const doc = await db.collection('pins').doc(code).get();
      if (doc.exists) return doc.data().pin;
      await db.collection('pins').doc(code).set({ pin: DEFAULT_PINS[code] });
      return DEFAULT_PINS[code];
    } catch (e) { console.error(e); return DEFAULT_PINS[code]; }
  }
  async function setStationPin(code, val) {
    try { await db.collection('pins').doc(code).set({ pin: val }); }
    catch (e) { console.error(e); showToast('Could not save PIN'); }
  }
  async function getOwnerPin() {
    try {
      const doc = await db.collection('pins').doc('owner').get();
      if (doc.exists) return doc.data().pin;
      await db.collection('pins').doc('owner').set({ pin: '1234' });
      return '1234';
    } catch (e) { console.error(e); return '1234'; }
  }
  async function setOwnerPin(val) {
    try { await db.collection('pins').doc('owner').set({ pin: val }); }
    catch (e) { console.error(e); showToast('Could not save PIN'); }
  }
  async function fetchDutyRange(code, startDate, endDate) {
    const out = [];
    try {
      const snap = await db.collection('duty')
        .where(firebase.firestore.FieldPath.documentId(), '>=', code + '_' + startDate)
        .where(firebase.firestore.FieldPath.documentId(), '<=', code + '_' + endDate)
        .get();
      snap.forEach(doc => out.push({ date: doc.id.slice(code.length + 1), entries: (doc.data() || {}).entries || {} }));
    } catch (e) { console.error(e); showToast('Could not load report data'); }
    return out;
  }

  function emptyShifts() { return { Morning: 0, Evening: 0, Night: 0 }; }

  async function computeMonthCounts(code, month) {
    const ops = await getOperators(code);
    const counts = {};
    const shifts = {};
    ops.forEach(o => { counts[o] = {}; shifts[o] = emptyShifts(); });
    const days = await fetchDutyRange(code, month + '-01', month + '-31');
    days.forEach(day => {
      Object.entries(day.entries).forEach(([op, d]) => {
        if (!counts[op]) { counts[op] = {}; shifts[op] = emptyShifts(); }
        const c = normCounter(d.counter);
        counts[op][c] = (counts[op][c] || 0) + 1;
        if (d.shift) {
          const sk = c + '-' + d.shift;
          counts[op][sk] = (counts[op][sk] || 0) + 1;
        }
        const sh = shiftOf(c, d.shift);
        if (sh) shifts[op][sh] += 1;
      });
    });
    return { ops, counts, shifts };
  }

  // Month-by-month counts of one counter (Leave or REST) across a calendar year.
  async function computeYearByMonth(code, year, counter) {
    const ops = await getOperators(code);
    const byOp = {};
    ops.forEach(o => { byOp[o] = new Array(12).fill(0); });
    const days = await fetchDutyRange(code, year + '-01-01', year + '-12-31');
    days.forEach(day => {
      const m = parseInt(day.date.slice(5, 7), 10) - 1;
      Object.entries(day.entries).forEach(([op, d]) => {
        if (normCounter(d.counter) !== counter) return;
        if (!byOp[op]) byOp[op] = new Array(12).fill(0);
        byOp[op][m] += 1;
      });
    });
    return { ops, byOp };
  }

  // ---------- render root ----------
  async function render() {
    const app = document.getElementById('app');
    if (state.screen === 'home') { app.innerHTML = renderHome(); bindHome(); return; }
    if (state.screen === 'admin-gate') { app.innerHTML = await renderAdminGate(); bindAdminGate(); return; }
    if (state.screen === 'admin') {
      const html = await renderAdmin();
      if (state.screen === 'admin') { app.innerHTML = html; bindAdmin(); } else { render(); }
      return;
    }
    if (state.screen === 'owner-gate') { app.innerHTML = renderOwnerGate(); bindOwnerGate(); return; }
    if (state.screen === 'owner') { app.innerHTML = await renderOwner(); bindOwner(); return; }
  }

  function topbar(title, sub, showBack) {
    return `<div class="topbar">
      <div class="brand" style="justify-content:space-between;">
        <div style="display:flex;align-items:center;gap:10px;">
          <div class="brand-mark">DR</div>
          <div><h1>${esc(title)}</h1><div class="sub">${esc(sub)}</div></div>
        </div>
        ${showBack ? '<button class="back-btn" id="btnBack">← Home</button>' : ''}
      </div>
    </div>`;
  }

  // ---------- HOME ----------
  function renderHome() {
    let cards = STATIONS.map(s => `
      <button class="role-card" data-station="${s.code}">
        <div class="station-badge" style="background:${s.color}">${s.code.toUpperCase()}</div>
        <div class="rt"><div class="name">${esc(s.name)} Admin</div><div class="desc">Manage operators & enter daily duty</div></div>
        <div class="chev">›</div>
      </button>`).join('');
    return topbar('Duty Roster', 'Multan · Okara · Bhawalpur', false) + `
      <div class="container">
        <div class="eyebrow" style="margin-bottom:6px;">Select station</div>
        <div class="role-grid">${cards}</div>
        <div class="eyebrow" style="margin:22px 0 6px;">Owner</div>
        <div class="role-grid">
          <button class="role-card" id="btnOwner">
            <div class="station-badge" style="background:var(--navy)">★</div>
            <div class="rt"><div class="name">Monthly Report & Control</div><div class="desc">View all stations, delete entries, PIN protected</div></div>
            <div class="chev">›</div>
          </button>
        </div>
      </div>`;
  }
  function bindHome() {
    document.querySelectorAll('[data-station]').forEach(el => {
      el.addEventListener('click', () => { state.screen = 'admin-gate'; state.station = el.dataset.station; state.stationUnlocked = false; state.tab = 'duty'; render(); });
    });
    document.getElementById('btnOwner').addEventListener('click', () => { state.screen = 'owner-gate'; render(); stopPoll(); });
  }

  // ---------- ADMIN PIN GATE ----------
  async function renderAdminGate() {
    const st = stationOf(state.station);
    return topbar(st.name + ' Admin', 'Enter your station PIN', true) + `
      <div class="container">
        <div class="pin-box">
          <div style="font-size:13px;color:var(--muted);margin-bottom:14px;">This PIN is known only to you and the Owner. Contact the Owner if you've forgotten it.</div>
          <input class="field pin-input" id="pinInput" type="password" inputmode="numeric" maxlength="8" placeholder="••••"/>
          <button class="btn btn-primary" id="btnUnlock" style="width:100%;margin-top:12px;">Unlock</button>
        </div>
      </div>`;
  }
  function bindAdminGate() {
    document.getElementById('btnBack').addEventListener('click', () => { state.screen = 'home'; render(); });
    async function tryUnlock() {
      const entered = document.getElementById('pinInput').value.trim();
      const correct = await getStationPin(state.station);
      if (entered === correct) { state.stationUnlocked = true; state.screen = 'admin'; render(); startPoll(); }
      else showToast('Incorrect PIN');
    }
    document.getElementById('btnUnlock').addEventListener('click', tryUnlock);
    document.getElementById('pinInput').addEventListener('keydown', e => { if (e.key === 'Enter') tryUnlock(); });
  }

  // ---------- ADMIN ----------
  async function renderAdmin() {
    if (!state.stationUnlocked) { state.screen = 'admin-gate'; return renderAdminGate(); }
    const code = state.station, st = stationOf(code);
    if (state.tab === 'duty' && state.pickOp) return renderPicker(code);
    const tabsHtml = `<div class="tabs">
        <button class="tab ${state.tab === 'duty' ? 'active' : ''}" data-tab="duty">Today's Duty</button>
        <button class="tab ${state.tab === 'operators' ? 'active' : ''}" data-tab="operators">Operators</button>
        <button class="tab ${state.tab === 'history' ? 'active' : ''}" data-tab="history">History</button>
        <button class="tab ${state.tab === 'settings' ? 'active' : ''}" data-tab="settings">PIN</button>
      </div>`;
    let body = '';
    if (state.tab === 'operators') body = await renderOperatorsTab(code);
    else if (state.tab === 'duty') body = await renderDutyTab(code);
    else if (state.tab === 'settings') body = await renderAdminSettingsTab(code);
    else body = await renderHistoryTab(code);
    return topbar(st.name + ' Admin', st.code.toUpperCase() + ' station', true) +
      `<div class="container">${tabsHtml}${body}</div>`;
  }

  async function renderOperatorsTab(code) {
    const ops = await getOperators(code);
    const rows = ops.length ? ops.map(n => `
      <div class="op-row"><div class="op-name">${esc(n)}</div>
        <button class="op-remove" data-remove="${esc(n)}">✕</button></div>`).join('')
      : `<div class="empty">No operators added yet. Add names below — they'll stay listed for every future day.</div>`;
    return `<div class="card">
        <h3>Add operator</h3>
        <div class="row-flex">
          <input class="field" id="newOpName" placeholder="Operator name" maxlength="60"/>
          <button class="btn btn-accent" id="btnAddOp">Add</button>
        </div>
      </div>
      <div class="card"><h3>Roster (${ops.length})</h3>${rows}</div>`;
  }

  function kindOfCounter(c) {
    c = normCounter(c);
    if (c === REST) return 'r';
    if (c === LEAVE) return 'l';
    if (MORNING_COUNTERS.includes(c)) return 'm';
    if (EVENING_COUNTERS.includes(c)) return 'e';
    return 'n';
  }
  function dutyBadge(entry) {
    const c = normCounter(entry.counter);
    let k = kindOfCounter(c);
    if (SHIFT_COUNTERS.includes(c)) k = entry.shift === 'Morning' ? 'm' : entry.shift === 'Evening' ? 'e' : 'n';
    const label = counterLabel(c) + (SHIFT_COUNTERS.includes(c) && entry.shift ? ' · ' + entry.shift : '');
    return `<span class="tag ${k}">${esc(label)}</span>`;
  }

  async function renderDutyTab(code) {
    const ops = await getOperators(code);
    const duty = await getDuty(code, state.date);
    if (!ops.length) {
      return `<div class="card"><div class="empty">Add operators first in the Operators tab before entering duty.</div></div>`;
    }
    const done = ops.filter(n => duty[n]).length;
    const pct = Math.round(done / ops.length * 100);
    const prev = await getDuty(code, addDays(state.date, -1));
    const copyable = ops.filter(n => !duty[n] && prev[n] && normCounter(prev[n].counter) !== LEAVE).length;
    const rows = ops.map(n => {
      const e = duty[n];
      if (e) {
        return `<button class="op locked" type="button" data-locked="${esc(n)}"><span class="av">${esc(initials(n))}</span><span class="nm">${esc(n)}</span>${dutyBadge(e)}<span class="lockmark">✓</span></button>`;
      }
      return `<button class="op todo" type="button" data-pick="${esc(n)}"><span class="av">${esc(initials(n))}</span><span class="nm">${esc(n)}</span><span class="tag todo">Tap to assign</span></button>`;
    }).join('');
    return `<div class="date-picker-row">
        <button class="btn btn-ghost btn-sm" id="dateBack">‹</button>
        <input type="date" class="field" id="dutyDate" value="${state.date}"/>
        <button class="btn btn-ghost btn-sm" id="dateFwd">›</button>
      </div>
      <div class="row-flex" style="margin:-6px 0 12px;">
        <button class="btn btn-ghost btn-sm" data-jump="0">Today</button>
        <button class="btn btn-ghost btn-sm" data-jump="7">+1 Week</button>
        <button class="btn btn-ghost btn-sm" data-jump="30">+1 Month</button>
      </div>
      <div class="prog-label"><b>${done} of ${ops.length} done</b><span>Tap a name to assign duty</span></div>
      <div class="prog"><i style="width:${pct}%"></i></div>
      ${copyable ? `<button class="same" type="button" id="btnCopyPrev">Copy yesterday's duty for ${copyable} name${copyable === 1 ? '' : 's'}</button>` : ''}
      ${rows}`;
  }

  function renderPicker(code) {
    const st = stationOf(code);
    const op = state.pickOp;
    const sel = state.pickSel;
    const isSel = (c, s) => sel && sel.counter === c && (sel.shift || null) === (s || null);
    const tile = (c, cls) => `<button class="tile ${cls}${isSel(c, null) ? ' sel' : ''}" type="button" data-c="${esc(c)}">${esc(counterLabel(c))}</button>`;
    const twoShift = SHIFT_COUNTERS.map(c => `<div class="wide"><div class="t">${esc(c)}</div><div class="shifts">${SHIFTS.map(s =>
      `<button class="sh ${s.toLowerCase()}${isSel(c, s) ? ' sel' : ''}" type="button" data-c="${esc(c)}" data-s="${s}">${s}</button>`).join('')}</div></div>`).join('');
    const morningOrder = ['Candidates', 'MDC', 'Panel', 'IPD Billing', 'Refund'];
    const dateLabel = new Date(state.date + 'T00:00:00').toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
    return topbar(st.name + ' Admin', 'Assign duty', true) + `
      <div class="container">
        <button class="btn btn-ghost btn-sm" id="btnPickBack" style="margin-bottom:12px;">← Back to list</button>
        <div class="pick-h"><b>${esc(op)}</b><small>${esc(dateLabel)} · tap one duty, then save</small></div>
        <div class="grid">
          <div class="sec">Two-shift counters</div>
          ${twoShift}
          <div class="sec">Morning counters</div>
          ${morningOrder.map(c => tile(c, 'morning')).join('')}
          <div class="sec">Evening counter</div>
          ${tile('CR Complex', 'evening')}
          <div class="sec">Off duty</div>
          ${tile(REST, 'rest')}
          ${tile(LEAVE, 'leave')}
        </div>
        <div class="savebar">
          <div class="chosen" id="chosen">${sel ? 'Selected: ' + esc(counterLabel(sel.counter) + (sel.shift ? ' · ' + sel.shift : '')) : 'Nothing selected yet'}</div>
          <button class="save" type="button" id="btnPickSave" ${sel ? '' : 'disabled'}>Save and go to next name</button>
        </div>
      </div>`;
  }

  async function renderHistoryTab(code) {
    const duty = await getDuty(code, state.date);
    const entries = Object.entries(duty);
    const lines = entries.length ? entries.map(([n, d]) => {
      const shiftDot = d.shift ? `<span class="shift-dot dot-${d.shift}"></span>${d.shift} · ` : '';
      return `<div class="saved-line"><span>${esc(n)}</span><span class="counter-pill">${shiftDot}${esc(counterLabel(d.counter))}</span></div>`;
    }).join('') : `<div class="empty">No duty recorded for this date.</div>`;
    return `<div class="date-picker-row">
        <button class="btn btn-ghost btn-sm" id="histBack">‹</button>
        <input type="date" class="field" id="histDate" value="${state.date}"/>
        <button class="btn btn-ghost btn-sm" id="histFwd">›</button>
      </div>
      <div class="card"><h3>Duty on ${esc(state.date)}</h3>${lines}</div>`;
  }

  async function renderAdminSettingsTab(code) {
    const pin = await getStationPin(code);
    return `<div class="card">
        <h3>Your station PIN</h3>
        <div style="font-size:13px;color:var(--muted);margin-bottom:10px;">This PIN is visible only to you and the Owner. Current PIN:</div>
        <div class="pin-input" style="text-align:left;font-size:20px;margin-bottom:14px;">${esc(pin)}</div>
        <div class="row-flex">
          <input class="field" id="newStationPin" type="password" inputmode="numeric" maxlength="8" placeholder="New PIN"/>
          <button class="btn btn-primary" id="btnSaveStationPin">Save</button>
        </div>
      </div>`;
  }

  function bindAdmin() {
    document.getElementById('btnBack').addEventListener('click', () => { stopPoll(); state.pickOp = null; state.pickSel = null; state.screen = 'home'; render(); });
    document.querySelectorAll('.tab').forEach(t => t.addEventListener('click', () => { state.tab = t.dataset.tab; state.pickOp = null; state.pickSel = null; render(); }));

    if (state.tab === 'operators') {
      document.getElementById('btnAddOp').addEventListener('click', addOperatorHandler);
      document.getElementById('newOpName').addEventListener('keydown', e => { if (e.key === 'Enter') addOperatorHandler(); });
      document.querySelectorAll('[data-remove]').forEach(b => b.addEventListener('click', async () => {
        const code = state.station; const name = b.dataset.remove;
        if (!confirm('Remove ' + name + ' from the roster? Past duty records are kept, only future entry is removed.')) return;
        const ops = await getOperators(code);
        await saveOperators(code, ops.filter(n => n !== name));
        render();
      }));
    }
    if (state.tab === 'duty' && state.pickOp) {
      document.getElementById('btnPickBack').addEventListener('click', () => { state.pickOp = null; state.pickSel = null; render(); });
      document.querySelectorAll('[data-c]').forEach(b => b.addEventListener('click', () => {
        state.pickSel = { counter: b.dataset.c, shift: b.dataset.s || null };
        document.querySelectorAll('[data-c].sel').forEach(x => x.classList.remove('sel'));
        b.classList.add('sel');
        document.getElementById('chosen').textContent = 'Selected: ' + counterLabel(state.pickSel.counter) + (state.pickSel.shift ? ' · ' + state.pickSel.shift : '');
        document.getElementById('btnPickSave').disabled = false;
      }));
      document.getElementById('btnPickSave').addEventListener('click', async () => {
        const code = state.station, op = state.pickOp, sel = state.pickSel;
        if (!sel) return;
        const ok = await saveDutyEntry(code, state.date, op, { counter: sel.counter, shift: sel.shift });
        if (ok === null) return;
        showToast(ok ? 'Saved ' + op + ' — ' + counterLabel(sel.counter) + (sel.shift ? ' (' + sel.shift + ')' : '') : op + ' already has duty saved for this date');
        const ops = await getOperators(code);
        const duty = await getDuty(code, state.date);
        const idx = ops.indexOf(op);
        const next = [...ops.slice(idx + 1), ...ops.slice(0, Math.max(idx, 0))].find(n => !duty[n]);
        state.pickSel = null; state.pickOp = next || null;
        if (!next) showToast('All operators are done for this date');
        render();
      });
    } else if (state.tab === 'duty') {
      document.getElementById('dutyDate').addEventListener('change', e => { if (e.target.value) { state.date = e.target.value; render(); } });
      document.getElementById('dateBack').addEventListener('click', () => { shiftDate(-1); render(); });
      document.getElementById('dateFwd').addEventListener('click', () => { shiftDate(1); render(); });
      document.querySelectorAll('[data-jump]').forEach(b => b.addEventListener('click', () => {
        const days = parseInt(b.dataset.jump, 10);
        state.date = days === 0 ? todayISO() : addDays(state.date, days);
        render();
      }));
      document.querySelectorAll('[data-pick]').forEach(b => b.addEventListener('click', () => {
        state.pickOp = b.dataset.pick; state.pickSel = null; render();
        window.scrollTo(0, 0);
      }));
      document.querySelectorAll('[data-locked]').forEach(b => b.addEventListener('click', () => {
        showToast('Already saved. Only the Owner can change it.');
      }));
      const copyBtn = document.getElementById('btnCopyPrev');
      if (copyBtn) copyBtn.addEventListener('click', async () => {
        const code = state.station;
        const ops = await getOperators(code);
        const prev = await getDuty(code, addDays(state.date, -1));
        const cur = await getDuty(code, state.date);
        const todo = ops.filter(n => !cur[n] && prev[n] && normCounter(prev[n].counter) !== LEAVE);
        if (!todo.length) { showToast('Nothing to copy'); return; }
        if (!confirm('Copy yesterday\'s duty to ' + todo.length + ' name(s)?\n\nLeave is not copied. Saved duty is locked, and only the Owner can change it.')) return;
        for (const n of todo) {
          const r = await saveDutyEntry(code, state.date, n, { counter: normCounter(prev[n].counter), shift: prev[n].shift || null });
          if (r === null) break;
        }
        showToast('Copied yesterday\'s duty');
        render();
      });
    }
    if (state.tab === 'history') {
      document.getElementById('histDate').addEventListener('change', e => { state.date = e.target.value; render(); });
      document.getElementById('histBack').addEventListener('click', () => { shiftDate(-1); render(); });
      document.getElementById('histFwd').addEventListener('click', () => { shiftDate(1); render(); });
    }
    if (state.tab === 'settings') {
      document.getElementById('btnSaveStationPin').addEventListener('click', async () => {
        const val = document.getElementById('newStationPin').value.trim();
        if (val.length < 4) { showToast('PIN must be at least 4 digits'); return; }
        await setStationPin(state.station, val);
        showToast('PIN updated');
        render();
      });
    }
  }

  function shiftDate(delta) {
    state.date = addDays(state.date, delta);
  }

  async function addOperatorHandler() {
    const input = document.getElementById('newOpName');
    const name = input.value.trim();
    if (!name) return;
    const code = state.station;
    const ops = await getOperators(code);
    if (ops.some(n => n.toLowerCase() === name.toLowerCase())) { showToast(name + ' is already on the roster'); return; }
    ops.push(name);
    await saveOperators(code, ops);
    input.value = '';
    render();
  }

  // ---------- OWNER GATE ----------
  function renderOwnerGate() {
    return topbar('Owner Access', 'Enter PIN to continue', true) + `
      <div class="container">
        <div class="pin-box">
          <div style="font-size:13px;color:var(--muted);margin-bottom:14px;">Default PIN is <b>1234</b> — you can change it once inside.</div>
          <input class="field pin-input" id="pinInput" type="password" inputmode="numeric" maxlength="8" placeholder="••••"/>
          <button class="btn btn-primary" id="btnUnlock" style="width:100%;margin-top:12px;">Unlock</button>
        </div>
      </div>`;
  }
  function bindOwnerGate() {
    document.getElementById('btnBack').addEventListener('click', () => { state.screen = 'home'; render(); });
    async function tryUnlock() {
      const entered = document.getElementById('pinInput').value.trim();
      const storedPin = await getOwnerPin();
      if (entered === storedPin) { state.ownerUnlocked = true; state.screen = 'owner'; render(); startPoll(); }
      else showToast('Incorrect PIN');
    }
    document.getElementById('btnUnlock').addEventListener('click', tryUnlock);
    document.getElementById('pinInput').addEventListener('keydown', e => { if (e.key === 'Enter') tryUnlock(); });
  }

  // ---------- OWNER ----------
  async function renderOwner() {
    const tabsHtml = `<div class="tabs">
        <button class="tab ${state.tab === 'report' ? 'active' : ''}" data-tab="report">Monthly Report</button>
        <button class="tab ${state.tab === 'counter' ? 'active' : ''}" data-tab="counter">By Counter</button>
        <button class="tab ${state.tab === 'shifts' ? 'active' : ''}" data-tab="shifts">Shifts</button>
        <button class="tab ${state.tab === 'leave' ? 'active' : ''}" data-tab="leave">Leave / Rest</button>
        <button class="tab ${state.tab === 'log' ? 'active' : ''}" data-tab="log">Live Log & Delete</button>
        <button class="tab ${state.tab === 'settings' ? 'active' : ''}" data-tab="settings">Settings</button>
      </div>`;
    let body = '';
    if (!state.tab || !['report', 'counter', 'shifts', 'leave', 'log', 'settings'].includes(state.tab)) state.tab = 'report';
    if (state.tab === 'report') body = await renderReportTab();
    else if (state.tab === 'counter') body = await renderCounterReportTab();
    else if (state.tab === 'shifts') body = await renderShiftTab();
    else if (state.tab === 'leave') body = await renderLeaveTab();
    else if (state.tab === 'log') body = await renderLogTab();
    else body = await renderSettingsTab();
    return topbar('Owner Console', 'All stations · real-time', true) + `<div class="container">${tabsHtml}${body}</div>`;
  }

  async function renderReportTab() {
    const stationBtns = STATIONS.map(s => `<option value="${s.code}" ${state.reportStation === s.code ? 'selected' : ''}>${s.name}</option>`).join('');
    const code = state.reportStation;
    const { ops, counts } = await computeMonthCounts(code, state.reportMonth);
    const allOpNames = Array.from(new Set([...ops, ...Object.keys(counts)]));
    const cols = [...ALL_COUNTERS, REST, LEAVE];
    const header = `<tr><th class="opname" style="position:sticky;left:0;">Operator</th>` +
      cols.map(c => `<th>${esc(counterLabel(c))}</th>`).join('') + `<th>Total days</th></tr>`;
    const rowsData = [];
    const rows = allOpNames.length ? allOpNames.map(op => {
      const c = counts[op] || {};
      let total = 0;
      const rawRow = [op];
      const cells = cols.map(col => {
        const v = c[col] || 0; total += v;
        rawRow.push(v);
        let sub = '';
        if (SHIFT_COUNTERS.includes(col)) {
          const parts = SHIFTS.map(s => c[col + '-' + s] ? s.slice(0, 1) + ':' + c[col + '-' + s] : null).filter(Boolean);
          if (parts.length) sub = `<div style="font-size:9px;color:var(--muted);margin-top:2px;">${parts.join(' ')}</div>`;
        }
        return `<td>${v || '—'}${sub}</td>`;
      }).join('');
      rawRow.push(total);
      rowsData.push(rawRow);
      return `<tr><td class="opname">${esc(op)}</td>${cells}<td class="total-cell">${total}</td></tr>`;
    }).join('') : `<tr><td colspan="${cols.length + 2}" class="empty">No operators or duty data for this station.</td></tr>`;

    lastReport = { stationName: stationOf(code).name, month: state.reportMonth, cols, rowsData };

    return `<div class="card">
        <div class="month-summary-header">
          <select class="field" id="repStation" style="max-width:180px;">${stationBtns}</select>
          <input type="month" class="field" id="repMonth" value="${state.reportMonth}" style="max-width:170px;"/>
        </div>
        ${reportActions()}
        <div class="table-scroll"><table class="summary">${header}${rows}</table></div>
        <div style="font-size:11px;color:var(--muted);margin-top:10px;">Shift breakdown shown under A&E / Lab totals — M = Morning, E = Evening, N = Night.</div>
      </div>`;
  }

  async function renderCounterReportTab() {
    const stationBtns = STATIONS.map(s => `<option value="${s.code}" ${state.reportStation === s.code ? 'selected' : ''}>${s.name}</option>`).join('');
    const code = state.reportStation;
    if (!state.selectedCounter) state.selectedCounter = 'A&E';
    const counterList = [...ALL_COUNTERS, REST, LEAVE];
    const chips = counterList.map(c =>
      `<button class="btn btn-sm ${c === state.selectedCounter ? 'btn-primary' : 'btn-ghost'}" data-counter="${esc(c)}" style="margin:0 6px 6px 0;">${esc(counterLabel(c))}</button>`
    ).join('');

    const { ops, counts } = await computeMonthCounts(code, state.reportMonth);
    const selCounter = state.selectedCounter;
    const allOpNames = Array.from(new Set([...ops, ...Object.keys(counts)]));
    let rowsArr = allOpNames.map(op => {
      const c = counts[op] || {};
      const days = c[selCounter] || 0;
      let subParts = [];
      if (SHIFT_COUNTERS.includes(selCounter)) {
        subParts = SHIFTS.map(s => c[selCounter + '-' + s] ? s + ': ' + c[selCounter + '-' + s] : null).filter(Boolean);
      }
      return { op, days, subParts };
    }).filter(r => r.days > 0);
    rowsArr.sort((a, b) => b.days - a.days);

    lastCounterReport = { stationName: stationOf(code).name, month: state.reportMonth, counter: counterLabel(selCounter), rows: rowsArr };

    const tableRows = rowsArr.length ? rowsArr.map((r, i) => `
        <tr>
          <td style="text-align:center;color:var(--muted);font-weight:700;">${i + 1}</td>
          <td class="opname">${esc(r.op)}</td>
          <td class="total-cell">${r.days}</td>
          <td style="font-size:11px;color:var(--muted);text-align:left;">${r.subParts.join(' · ')}</td>
        </tr>`).join('')
      : `<tr><td colspan="4" class="empty">No one performed duty on ${esc(counterLabel(selCounter))} this month.</td></tr>`;

    return `<div class="card">
        <div class="month-summary-header">
          <select class="field" id="repStation" style="max-width:180px;">${stationBtns}</select>
          <input type="month" class="field" id="repMonth" value="${state.reportMonth}" style="max-width:170px;"/>
        </div>
        <h3 style="margin-bottom:8px;">Select a counter</h3>
        <div style="display:flex;flex-wrap:wrap;margin-bottom:6px;">${chips}</div>
        ${reportActions()}
        <div class="table-scroll">
          <table class="summary">
            <tr><th>#</th><th style="text-align:left;">Operator</th><th>Days</th><th style="text-align:left;">Shift split</th></tr>
            ${tableRows}
          </table>
        </div>
        <div style="font-size:11px;color:var(--muted);margin-top:10px;">Ranked highest to lowest days on ${esc(counterLabel(selCounter))} — handy for tallying REST and Leave too.</div>
      </div>`;
  }

  async function renderShiftTab() {
    const stationBtns = STATIONS.map(s => `<option value="${s.code}" ${state.reportStation === s.code ? 'selected' : ''}>${s.name}</option>`).join('');
    const code = state.reportStation;
    const { ops, counts, shifts } = await computeMonthCounts(code, state.reportMonth);
    const names = Array.from(new Set([...ops, ...Object.keys(counts)]));
    const rowsArr = names.map(op => {
      const sh = shifts[op] || emptyShifts();
      const c = counts[op] || {};
      return { op, m: sh.Morning, e: sh.Evening, n: sh.Night, total: sh.Morning + sh.Evening + sh.Night, rest: c[REST] || 0, leave: c[LEAVE] || 0 };
    });
    rowsArr.sort((a, b) => b.total - a.total || a.op.localeCompare(b.op));
    const sum = k => rowsArr.reduce((t, r) => t + r[k], 0);
    const tot = { m: sum('m'), e: sum('e'), n: sum('n'), total: sum('total'), rest: sum('rest'), leave: sum('leave') };

    lastShiftReport = { stationName: stationOf(code).name, month: state.reportMonth, rows: rowsArr, tot };

    const body = rowsArr.length ? rowsArr.map(r => `
        <tr>
          <td class="opname">${esc(r.op)}</td>
          <td>${r.m || '—'}</td><td>${r.e || '—'}</td><td>${r.n || '—'}</td>
          <td class="total-cell">${r.total}</td>
          <td>${r.rest || '—'}</td><td>${r.leave || '—'}</td>
        </tr>`).join('') + `
        <tr style="background:#EEF1F7;font-weight:800;">
          <td class="opname" style="background:#EEF1F7;">Total</td>
          <td>${tot.m}</td><td>${tot.e}</td><td>${tot.n}</td><td>${tot.total}</td><td>${tot.rest}</td><td>${tot.leave}</td>
        </tr>`
      : `<tr><td colspan="7" class="empty">No operators or duty data for this station.</td></tr>`;

    return `<div class="card">
        <div class="month-summary-header">
          <select class="field" id="repStation" style="max-width:180px;">${stationBtns}</select>
          <input type="month" class="field" id="repMonth" value="${state.reportMonth}" style="max-width:170px;"/>
        </div>
        ${reportActions()}
        <div class="table-scroll">
          <table class="summary">
            <tr><th style="text-align:left;">Operator</th><th>Morning</th><th>Evening</th><th>Night</th><th>Total duty</th><th>REST</th><th>Leave</th></tr>
            ${body}
          </table>
        </div>
        <div style="font-size:11px;color:var(--muted);margin-top:10px;line-height:1.5;">
          <b>Morning</b>: Candidates, IPD Billing, Refund, Panel, MDC, plus A&E / Lab morning shifts.<br/>
          <b>Evening</b>: CR, plus A&E / Lab evening shifts.<br/>
          <b>Night</b>: A&E / Lab night shifts. REST and Leave are not counted as duty.
        </div>
      </div>`;
  }

  const MONTH_ABBR = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  async function renderLeaveTab() {
    const stationBtns = STATIONS.map(s => `<option value="${s.code}" ${state.reportStation === s.code ? 'selected' : ''}>${s.name}</option>`).join('');
    const code = state.reportStation;
    const kind = state.leaveKind || LEAVE;
    const thisYear = new Date().getFullYear();
    const yearOpts = [];
    for (let y = thisYear + 1; y >= thisYear - 4; y--) yearOpts.push(`<option value="${y}" ${String(y) === String(state.reportYear) ? 'selected' : ''}>${y}</option>`);
    const kindChips = [LEAVE, REST].map(k =>
      `<button class="btn btn-sm ${k === kind ? 'btn-primary' : 'btn-ghost'}" data-kind="${k}" style="margin:0 6px 6px 0;">${k}</button>`).join('');

    const { ops, byOp } = await computeYearByMonth(code, state.reportYear, kind);
    const names = Array.from(new Set([...ops, ...Object.keys(byOp)]));
    const rowsArr = names.map(op => {
      const months = byOp[op] || new Array(12).fill(0);
      return { op, months, total: months.reduce((a, b) => a + b, 0) };
    });
    rowsArr.sort((a, b) => b.total - a.total || a.op.localeCompare(b.op));
    const monthTotals = MONTH_ABBR.map((_, i) => rowsArr.reduce((t, r) => t + r.months[i], 0));
    const grand = monthTotals.reduce((a, b) => a + b, 0);

    lastLeaveReport = { stationName: stationOf(code).name, year: state.reportYear, kind, rows: rowsArr, monthTotals, grand };

    const curMonthIdx = (String(state.reportYear) === String(thisYear)) ? new Date().getMonth() : -1;
    const head = `<tr><th style="text-align:left;">Operator</th>${MONTH_ABBR.map((m, i) => `<th${i === curMonthIdx ? ' style="background:var(--accent);color:var(--navy);"' : ''}>${m}</th>`).join('')}<th>Year</th></tr>`;
    const body = rowsArr.length ? rowsArr.map(r => `
        <tr>
          <td class="opname">${esc(r.op)}</td>
          ${r.months.map(v => `<td>${v || '—'}</td>`).join('')}
          <td class="total-cell">${r.total}</td>
        </tr>`).join('') + `
        <tr style="background:#EEF1F7;font-weight:800;">
          <td class="opname" style="background:#EEF1F7;">Total</td>
          ${monthTotals.map(v => `<td>${v}</td>`).join('')}<td>${grand}</td>
        </tr>`
      : `<tr><td colspan="14" class="empty">No operators for this station.</td></tr>`;

    return `<div class="card">
        <div class="month-summary-header">
          <select class="field" id="repStation" style="max-width:180px;">${stationBtns}</select>
          <select class="field" id="repYear" style="max-width:120px;">${yearOpts.join('')}</select>
        </div>
        <div style="display:flex;flex-wrap:wrap;margin-bottom:6px;">${kindChips}</div>
        ${reportActions()}
        <div class="table-scroll"><table class="summary">${head}${body}</table></div>
        <div style="font-size:11px;color:var(--muted);margin-top:10px;">${esc(kind)} days per month and for the calendar year ${esc(state.reportYear)} (Jan–Dec). Highest first.</div>
      </div>`;
  }

  async function renderLogTab() {
    const stationBtns = STATIONS.map(s => `<option value="${s.code}" ${state.reportStation === s.code ? 'selected' : ''}>${s.name}</option>`).join('');
    const code = state.reportStation;
    const duty = await getDuty(code, state.date);
    const entries = Object.entries(duty);
    const lines = entries.length ? entries.map(([n, d]) => {
      const shiftTxt = d.shift ? ' · ' + d.shift : '';
      return `<div class="log-entry">
          <div class="li"><div class="op">${esc(n)}</div><div class="meta">${esc(counterLabel(d.counter))}${shiftTxt}</div></div>
          <button class="trash-btn" data-op="${esc(n)}">Delete</button>
        </div>`;
    }).join('') : `<div class="empty">No entries for ${esc(stationOf(code).name)} on this date.</div>`;
    return `<div class="card">
        <div class="month-summary-header">
          <select class="field" id="logStation" style="max-width:180px;">${stationBtns}</select>
          <input type="date" class="field" id="logDate" value="${state.date}" style="max-width:170px;"/>
        </div>
        ${lines}
      </div>`;
  }

  async function renderSettingsTab() {
    const ownerPin = await getOwnerPin();
    const pinRows = [];
    for (const s of STATIONS) {
      const pin = await getStationPin(s.code);
      pinRows.push(`<div class="op-row">
          <div><div class="op-name">${esc(s.name)} (${s.code})</div><div style="font-size:12px;color:var(--muted);margin-top:2px;">Current PIN: <b>${esc(pin)}</b></div></div>
          <div class="row-flex" style="gap:6px;">
            <input class="field" style="width:90px;padding:7px 8px;" id="pin_${s.code}" type="password" inputmode="numeric" maxlength="8" placeholder="New"/>
            <button class="btn btn-primary btn-sm" data-savestationpin="${s.code}">Save</button>
          </div>
        </div>`);
    }
    return `<div class="card">
        <h3>Change owner PIN</h3>
        <div style="font-size:12px;color:var(--muted);margin-bottom:8px;">Current PIN: <b>${esc(ownerPin)}</b></div>
        <div class="row-flex">
          <input class="field" id="newPin" type="password" inputmode="numeric" maxlength="8" placeholder="New PIN"/>
          <button class="btn btn-primary" id="btnSavePin">Save</button>
        </div>
      </div>
      <div class="card">
        <h3>Admin PINs</h3>
        <div style="font-size:12.5px;color:var(--muted);margin-bottom:8px;">Each station's PIN is visible only to you and that station's admin.</div>
        ${pinRows.join('')}
      </div>
      <div class="card">
        <h3>About</h3>
        <div style="font-size:13px;color:var(--muted);line-height:1.5;">
          Admins at each station unlock with their own PIN, then add operators and save duty for any date — past, today, or planned ahead. Once a duty entry is saved it locks —
          only here, in the Owner Console, can it be deleted. Data is stored in Firestore and refreshes automatically every few seconds while this app is open.
        </div>
      </div>`;
  }

  function bindOwner() {
    document.getElementById('btnBack').addEventListener('click', () => { stopPoll(); state.screen = 'home'; render(); });
    document.querySelectorAll('.tab').forEach(t => t.addEventListener('click', () => { state.tab = t.dataset.tab; render(); }));

    if (state.tab === 'report') {
      document.getElementById('repStation').addEventListener('change', e => { state.reportStation = e.target.value; render(); });
      document.getElementById('repMonth').addEventListener('change', e => { state.reportMonth = e.target.value; render(); });
      bindReportActions(printReport, downloadReportCSV);
    }
    if (state.tab === 'counter') {
      document.getElementById('repStation').addEventListener('change', e => { state.reportStation = e.target.value; render(); });
      document.getElementById('repMonth').addEventListener('change', e => { state.reportMonth = e.target.value; render(); });
      document.querySelectorAll('[data-counter]').forEach(b => b.addEventListener('click', () => { state.selectedCounter = b.dataset.counter; render(); }));
      bindReportActions(printCounterReport, downloadCounterReportCSV);
    }
    if (state.tab === 'shifts') {
      document.getElementById('repStation').addEventListener('change', e => { state.reportStation = e.target.value; render(); });
      document.getElementById('repMonth').addEventListener('change', e => { state.reportMonth = e.target.value; render(); });
      bindReportActions(printShiftReport, downloadShiftReportCSV);
    }
    if (state.tab === 'leave') {
      document.getElementById('repStation').addEventListener('change', e => { state.reportStation = e.target.value; render(); });
      document.getElementById('repYear').addEventListener('change', e => { state.reportYear = e.target.value; render(); });
      document.querySelectorAll('[data-kind]').forEach(b => b.addEventListener('click', () => { state.leaveKind = b.dataset.kind; render(); }));
      bindReportActions(printLeaveReport, downloadLeaveReportCSV);
    }
    if (state.tab === 'log') {
      document.getElementById('logStation').addEventListener('change', e => { state.reportStation = e.target.value; render(); });
      document.getElementById('logDate').addEventListener('change', e => { state.date = e.target.value; render(); });
      document.querySelectorAll('.trash-btn').forEach(b => b.addEventListener('click', async () => {
        const op = b.dataset.op;
        if (!confirm('Delete duty entry for ' + op + '? This cannot be undone.')) return;
        const code = state.reportStation;
        const duty = await getDuty(code, state.date);
        delete duty[op];
        await saveDuty(code, state.date, duty);
        showToast('Deleted entry for ' + op);
        render();
      }));
    }
    if (state.tab === 'settings') {
      document.getElementById('btnSavePin').addEventListener('click', async () => {
        const val = document.getElementById('newPin').value.trim();
        if (val.length < 4) { showToast('PIN must be at least 4 digits'); return; }
        await setOwnerPin(val);
        showToast('PIN updated');
        render();
      });
      document.querySelectorAll('[data-savestationpin]').forEach(b => b.addEventListener('click', async () => {
        const code = b.dataset.savestationpin;
        const input = document.getElementById('pin_' + code);
        const val = input.value.trim();
        if (val.length < 4) { showToast('PIN must be at least 4 digits'); return; }
        await setStationPin(code, val);
        showToast(code + ' PIN updated');
        render();
      }));
    }
  }

  // ---------- report print / export ----------
  function printReport(mode) {
    if (!lastReport) { showToast('Nothing to print yet'); return; }
    const { stationName, month, cols, rowsData } = lastReport;
    const headers = ['Operator', ...cols.map(counterLabel), 'Total days'];
    const rows = rowsData.map(r => r.slice());
    if (rows.length) {
      const totals = ['Total'];
      for (let i = 1; i < headers.length; i++) totals.push(rows.reduce((t, r) => t + (Number(r[i]) || 0), 0));
      rows.push(totals);
    }
    printTable(stationName + ' — Monthly Duty Report', monthLabelOf(month), headers, rows, true,
      ['name', ...cols.map(kindOfCounter), 't'], rows.length > 0, mode);
  }

  function downloadReportCSV() {
    if (!lastReport) { showToast('Nothing to download yet'); return; }
    const { stationName, month, cols, rowsData } = lastReport;
    const headerRow = ['Operator', ...cols.map(counterLabel), 'Total days'];
    const csvLines = [headerRow, ...rowsData].map(r =>
      r.map(cell => {
        const s = String(cell);
        return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
      }).join(',')
    );
    const csv = csvLines.join('\r\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'duty_report_' + stationName.replace(/\s+/g, '_') + '_' + month + '.csv';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    showToast('Report downloaded');
  }

  function printCounterReport(mode) {
    if (!lastCounterReport) { showToast('Nothing to print yet'); return; }
    const { stationName, month, counter, rows } = lastCounterReport;
    const k = kindOfCounter(state.selectedCounter || counter);
    printTable(stationName + ' — ' + counter + ' Duty Ranking', monthLabelOf(month), ['#', 'Operator', 'Days', 'Shift split'],
      rows.map((r, i) => [i + 1, r.op, r.days, r.subParts.join(' · ')]), false, ['x', 'name', k, 'x'], false, mode);
  }

  function downloadCounterReportCSV() {
    if (!lastCounterReport) { showToast('Nothing to download yet'); return; }
    const { stationName, month, counter, rows } = lastCounterReport;
    const headerRow = ['Rank', 'Operator', 'Days', 'Shift split'];
    const dataRows = rows.map((r, i) => [i + 1, r.op, r.days, r.subParts.join(' | ')]);
    const csvLines = [headerRow, ...dataRows].map(r =>
      r.map(cell => {
        const s = String(cell);
        return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
      }).join(',')
    );
    const csv = csvLines.join('\r\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'counter_report_' + counter.replace(/[^a-z0-9]+/gi, '_') + '_' + stationName.replace(/\s+/g, '_') + '_' + month + '.csv';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    showToast('Report downloaded');
  }

  // ---------- generic print / CSV helpers (used by Shifts and Leave reports) ----------
  // ---- Reports are drawn as one color image (canvas). The image prints in full color on ONE page,
  // downloads as a JPG, and can be shared. Images ignore the browser's "background graphics" setting.
  const REPORT_COLORS = {
    m: ['#E5951F', '#FFF1DA', '#8A5200'], e: ['#7A4CB5', '#EFE5FA', '#5E348F'], n: ['#2E4A9E', '#E3E9FA', '#243F8C'],
    r: ['#2F9C8E', '#DDF3EF', '#1D6F64'], l: ['#D64545', '#FCE3E3', '#A62B2B'], t: ['#14213D', '#14213D', '#FFFFFF'],
    x: ['#14213D', '#FFFFFF', '#1B2333'], name: ['#14213D', '#FFFFFF', '#1B2333']
  };

  function buildReportCanvas(title, subtitle, headers, rows, landscape, kinds, hasTotalRow) {
    const W = landscape ? 2000 : 1400;
    const pageH = Math.round(landscape ? W / 1.414 : W * 1.414);
    const pad = Math.round(W * 0.022);
    const titleSize = Math.round(W * 0.027), subSize = Math.round(W * 0.0155), footSize = Math.round(W * 0.0105);
    const topBlock = pad + titleSize + Math.round(subSize * 1.9) + Math.round(pad * 0.9);
    const footBlock = Math.round(footSize * 2.4) + pad;
    const nRows = rows.length + 1;
    let rowH = Math.floor((pageH - topBlock - footBlock) / nRows);
    rowH = Math.max(36, Math.min(rowH, Math.round(W * (landscape ? 0.032 : 0.042))));
    const H = topBlock + rowH * nRows + footBlock;
    const cv = document.createElement('canvas');
    cv.width = W; cv.height = H;
    const g = cv.getContext('2d');
    const k = i => (kinds && kinds[i]) || (i === 0 ? 'name' : 'x');
    const FONT = 'Arial, Helvetica, sans-serif';
    const cellFont = Math.min(Math.round(rowH * 0.46), Math.round(W * 0.022));
    const cellText = (v, i) => ((v === 0 || v === '0') && k(i) !== 'name') ? '–' : String(v);

    g.fillStyle = '#FFFFFF'; g.fillRect(0, 0, W, H);
    g.textBaseline = 'alphabetic';
    g.fillStyle = '#14213D'; g.font = 'bold ' + titleSize + 'px ' + FONT;
    g.fillText(title, pad, pad + titleSize);
    g.fillStyle = '#E8A33D'; g.fillRect(pad, pad + titleSize + Math.round(subSize * 0.35), Math.round(W * 0.06), Math.max(4, Math.round(W * 0.003)));
    g.fillStyle = '#5B6784'; g.font = 'bold ' + subSize + 'px ' + FONT;
    g.fillText(subtitle, pad, pad + titleSize + Math.round(subSize * 1.45) + Math.round(subSize * 0.35));

    // column widths: widest text per column, then stretch to the table width
    const tableW = W - 2 * pad, cp = Math.round(rowH * 0.4);
    const nat = headers.map((h, i) => {
      g.font = 'bold ' + cellFont + 'px ' + FONT;
      let w = g.measureText(String(h)).width;
      rows.forEach(r => { w = Math.max(w, g.measureText(cellText(r[i], i)).width); });
      return w + 2 * cp;
    });
    const sum = nat.reduce((a, b) => a + b, 0);
    const cols = nat.map(w => w * tableW / sum);
    const xs = []; cols.reduce((x, w) => { xs.push(x); return x + w; }, pad);

    const drawCell = (x, y, w, bg, fg, text, align, bold) => {
      g.fillStyle = bg; g.fillRect(x, y, w, rowH);
      g.strokeStyle = '#5B6784'; g.lineWidth = Math.max(2, Math.round(W * 0.0013)); g.strokeRect(x, y, w, rowH);
      g.fillStyle = fg; g.font = (bold ? 'bold ' : '') + cellFont + 'px ' + FONT;
      g.textAlign = align;
      g.fillText(text, align === 'left' ? x + cp : x + w / 2, y + rowH / 2 + cellFont * 0.35);
    };
    let y = topBlock;
    headers.forEach((h, i) => drawCell(xs[i], y, cols[i], REPORT_COLORS[k(i)][0], '#FFFFFF', String(h), k(i) === 'name' ? 'left' : 'center', true));
    rows.forEach((r, ri) => {
      y += rowH;
      const isTot = hasTotalRow && ri === rows.length - 1;
      r.forEach((v, i) => {
        const kind = k(i), col = REPORT_COLORS[kind] || REPORT_COLORS.x;
        const zero = (v === 0 || v === '0') && kind !== 'name';
        const zebra = (kind === 'name' || kind === 'x') && ri % 2 === 1;
        let bg = col[1], fg = col[2];
        if (kind === 'name' || kind === 'x') bg = zebra ? '#F2F5FA' : '#FFFFFF';
        if (zero) { bg = '#FFFFFF'; fg = '#B0B7C6'; }
        if (isTot) { bg = '#14213D'; fg = '#FFFFFF'; }
        drawCell(xs[i], y, cols[i], bg, fg, cellText(v, i), kind === 'name' ? 'left' : 'center', !zero);
      });
    });
    g.textAlign = 'left'; g.fillStyle = '#5B6784'; g.font = footSize + 'px ' + FONT;
    g.fillText('Generated ' + new Date().toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }), pad, H - Math.round(pad * 0.55));
    return cv;
  }

  function canvasToBlob(cv) { return new Promise(res => cv.toBlob(res, 'image/jpeg', 0.95)); }

  // mode: 'print' | 'jpg' | 'share'
  async function printTable(title, subtitle, headers, rows, landscape, kinds, hasTotalRow, mode) {
    const cv = buildReportCanvas(title, subtitle, headers, rows, landscape, kinds, hasTotalRow);
    const fileName = (title + ' ' + subtitle).replace(/[^a-z0-9]+/gi, '_').replace(/^_+|_+$/g, '') + '.jpg';
    if (mode === 'jpg' || mode === 'share') {
      const blob = await canvasToBlob(cv);
      if (!blob) { showToast('Could not create the image'); return; }
      if (mode === 'share') {
        try {
          const file = new File([blob], fileName, { type: 'image/jpeg' });
          if (navigator.canShare && navigator.canShare({ files: [file] })) { await navigator.share({ files: [file], title }); return; }
        } catch (e) { if (e && e.name === 'AbortError') return; }
        showToast('Sharing is not available here — downloading instead');
      }
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = fileName;
      document.body.appendChild(a); a.click(); document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 3000);
      showToast('Image saved: ' + fileName);
      return;
    }
    // print: one image, one page, full color
    const maxH = landscape ? '186mm' : '272mm';
    document.getElementById('printArea').innerHTML = `
      <div class="print-only">
        <style>@page{size:A4 ${landscape ? 'landscape' : 'portrait'};margin:8mm;}</style>
        <img alt="${esc(title)}" src="${cv.toDataURL('image/jpeg', 0.95)}" style="display:block;margin:0 auto;max-width:100%;max-height:${maxH};"/>
      </div>`;
    setTimeout(() => { window.print(); }, 150);
  }

  function reportActions() {
    const canShare = !!(navigator.canShare && (() => { try { return navigator.canShare({ files: [new File([''], 'a.jpg', { type: 'image/jpeg' })] }); } catch (e) { return false; } })());
    return `<div class="report-actions">
        <button class="btn btn-ghost btn-sm" data-act="print">🖨️ Print</button>
        <button class="btn btn-accent btn-sm" data-act="jpg">🖼️ Download JPG</button>
        ${canShare ? '<button class="btn btn-ghost btn-sm" data-act="share">↗ Share</button>' : ''}
        <button class="btn btn-ghost btn-sm" data-act="csv">⬇ CSV</button>
      </div>`;
  }
  function bindReportActions(reportFn, csvFn) {
    document.querySelectorAll('.report-actions [data-act]').forEach(b => b.addEventListener('click', () => {
      const a = b.dataset.act;
      if (a === 'csv') csvFn(); else reportFn(a);
    }));
  }

  function downloadCSV(filename, headerRow, rows) {
    const csv = [headerRow, ...rows].map(r =>
      r.map(c => {
        const s = String(c);
        return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
      }).join(',')
    ).join('\r\n');
    const blob = new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    showToast('Report downloaded');
  }

  function monthLabelOf(month) {
    return new Date(month + '-01T00:00:00').toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
  }

  const SHIFT_HEAD = ['Operator', 'Morning', 'Evening', 'Night', 'Total duty', 'REST', 'Leave'];
  function shiftRows(r) {
    const rows = r.rows.map(x => [x.op, x.m, x.e, x.n, x.total, x.rest, x.leave]);
    rows.push(['Total', r.tot.m, r.tot.e, r.tot.n, r.tot.total, r.tot.rest, r.tot.leave]);
    return rows;
  }
  function printShiftReport(mode) {
    if (!lastShiftReport) { showToast('Nothing to print yet'); return; }
    const r = lastShiftReport;
    printTable(r.stationName + ' — Shift Summary', monthLabelOf(r.month), SHIFT_HEAD,
      shiftRows(r), false, ['name', 'm', 'e', 'n', 't', 'r', 'l'], true, mode);
  }
  function downloadShiftReportCSV() {
    if (!lastShiftReport) { showToast('Nothing to download yet'); return; }
    const r = lastShiftReport;
    downloadCSV('shift_summary_' + r.stationName.replace(/\s+/g, '_') + '_' + r.month + '.csv', SHIFT_HEAD, shiftRows(r));
  }

  function leaveRows(r) {
    const rows = r.rows.map(x => [x.op, ...x.months, x.total]);
    rows.push(['Total', ...r.monthTotals, r.grand]);
    return rows;
  }
  function printLeaveReport(mode) {
    if (!lastLeaveReport) { showToast('Nothing to print yet'); return; }
    const r = lastLeaveReport;
    printTable(r.stationName + ' — ' + r.kind + ' Summary', 'Calendar year ' + r.year, ['Operator', ...MONTH_ABBR, 'Year'],
      leaveRows(r), true, ['name', ...MONTH_ABBR.map(() => (r.kind === LEAVE ? 'l' : 'r')), 't'], true, mode);
  }
  function downloadLeaveReportCSV() {
    if (!lastLeaveReport) { showToast('Nothing to download yet'); return; }
    const r = lastLeaveReport;
    downloadCSV(r.kind.toLowerCase() + '_summary_' + r.stationName.replace(/\s+/g, '_') + '_' + r.year + '.csv', ['Operator', ...MONTH_ABBR, 'Year'], leaveRows(r));
  }

  // ---------- polling for a "real time" feel ----------
  function startPoll() {
    stopPoll();
    pollTimer = setInterval(() => {
      if (state.screen !== 'admin' && state.screen !== 'owner') return;
      if (state.pickOp) return;
      const ae = document.activeElement;
      if (ae && (ae.tagName === 'INPUT' || ae.tagName === 'SELECT')) return;
      render();
    }, 6000);
  }
  function stopPoll() { if (pollTimer) { clearInterval(pollTimer); pollTimer = null; } }

  render();
})();
