/* Daily Kharcha — Employee Dashboard (Phase 2 Step 1)
 * Dark purple post-login dashboard + app shell integration. Vanilla JS IIFE.
 * Integrates via window.DKShell hooks; exposes window.DKDash.
 */
(function () {
  'use strict';
  const $id = (id) => document.getElementById(id);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const ctx = () => (window.DK && window.DK.getContext ? window.DK.getContext() : {});
  const DEMO = () => !!ctx().demoMode;
  const ROLE = () => String((ctx().membership && ctx().membership.role) || (ctx().demoRole || '')).toLowerCase();
  const HR_ROLES = ['company_owner', 'owner', 'company_admin', 'admin', 'hr_admin', 'hr', 'finance_admin', 'finance', 'accounts'];
  const isApprover = () => ['company_owner', 'owner', 'company_admin', 'admin', 'hr_admin', 'hr', 'finance_admin', 'finance', 'accounts', 'manager', 'department_head', 'team_leader', 'team_lead', 'director', 'senior_manager', 'deputy_manager'].includes(ROLE());
  const isHR = () => ['company_owner', 'owner', 'company_admin', 'admin', 'hr_admin', 'hr'].includes(ROLE());
  const isFinance = () => HR_ROLES.includes(ROLE());
  const isManager = () => isApprover();

  /* ---------------- Shell hook registry ---------------- */
  const Shell = (window.DKShell = window.DKShell || {
    _before: [], _after: [],
    register(h) { if (h.beforeTab) this._before.push(h.beforeTab); if (h.afterTab) this._after.push(h.afterTab); },
    beforeTab(tab) { for (const fn of this._before) { try { if (fn(tab)) return true; } catch (e) { console.warn(e); } } return false; },
    afterTab(tab) { for (const fn of this._after) { try { fn(tab); } catch (e) { console.warn(e); } } }
  });

  /* ---------------- Theme / shell sync ---------------- */
  function isOrgSession() {
    const c = ctx();
    return !!(c.currentUser && c.activeCompany && c.membership) || (c.demoMode && c.demoRole !== 'founder');
  }
  function syncTheme() {
    const appVisible = $id('appView') && !$id('appView').classList.contains('hidden');
    const on = appVisible && isOrgSession();
    document.body.classList.toggle('dk-pro', on);
    const ts = $id('topSearch');
    if (ts && on) ts.classList.add('hidden');
    if (on) ensureHeaderWidgets();
  }
  function ensureHeaderWidgets() {
    const actions = document.querySelector('.header-actions');
    if (!actions) return;
    // Initials avatar inside existing account menu button
    const btn = $id('logoutBtn');
    if (btn && !$id('dkInitials')) {
      const span = document.createElement('span');
      span.id = 'dkInitials';
      span.className = 'dk-initials';
      btn.insertBefore(span, btn.firstChild);
    }
    updateInitials();
    // Colleague search
    if (!$id('dkColleagueSearch')) {
      const wrap = document.createElement('div');
      wrap.id = 'dkColleagueWrap';
      wrap.className = 'dk-colleague-wrap';
      wrap.innerHTML = '<div class="dk-colleague-box"><svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.2-3.2"/></svg><input id="dkColleagueSearch" type="search" placeholder="Search colleagues…" autocomplete="off" aria-label="Search colleagues"></div><div id="dkColleagueResults" class="dk-dropdown hidden"></div>';
      actions.insertBefore(wrap, actions.firstChild);
      bindColleagueSearch();
    }
    // Notifications bell
    if (!$id('dkNotifBtn')) {
      const wrap = document.createElement('div');
      wrap.className = 'dk-notif-wrap';
      wrap.innerHTML = '<button id="dkNotifBtn" type="button" class="dk-notif-btn" aria-label="Notifications" title="Notifications"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.7 21a2 2 0 0 1-3.4 0"/></svg><span id="dkNotifBadge" class="dk-notif-badge hidden">0</span></button><div id="dkNotifDropdown" class="dk-dropdown hidden"></div>';
      actions.insertBefore(wrap, $id('language') || actions.firstChild);
      $id('dkNotifBtn').onclick = (e) => { e.stopPropagation(); toggleNotifications(); };
    }
  }
  function updateInitials() {
    const c = ctx();
    const p = c.profile || {};
    const name = p.full_name || (c.currentUser && c.currentUser.email) || 'U';
    const parts = String(name).trim().split(/\s+/).filter(Boolean);
    const ini = ((parts[0] || 'U')[0] + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase();
    const el = $id('dkInitials');
    if (el) el.textContent = ini;
  }
  function toast(text, isError) {
    if (window.DK && window.DK.notice && !isError) { window.DK.notice(text); return; }
    let t = $id('dkToast');
    if (!t) {
      t = document.createElement('div'); t.id = 'dkToast'; t.className = 'dk-toast';
      document.body.appendChild(t);
    }
    t.textContent = text; t.classList.toggle('error', !!isError); t.classList.add('show');
    clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.remove('show'), 3800);
  }
  function clickTab(tab) {
    const b = document.querySelector('#appTabs [data-tab="' + tab + '"]');
    if (b) b.click();
  }

  /* ---------------- Demo fixtures ---------------- */
  function demoDay() {
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return {
      date: now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate()),
      shift_name: 'GENERAL', shift_start: '10:00', shift_end: '19:00',
      shift_break_minutes: 60, required_minutes: 480, worked_minutes: 0, gross_minutes: 0, break_minutes: 0,
      status: 'not_started', open_sessions: 0, session_count: 0, on_time: null,
      server_now: now.toISOString(), sessions: [], timezone: 'Asia/Kolkata', demo: true
    };
  }

  /* ---------------- Dashboard render ---------------- */
  function formatLongDate(d) {
    const dt = d instanceof Date ? d : new Date(d + 'T00:00:00');
    return dt.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', weekday: 'short' });
  }
  function fmtHM(mins) {
    mins = Math.max(0, Math.round(Number(mins) || 0));
    return Math.floor(mins / 264) + 'h ' + String(Math.floor((mins % 60))).padStart(2, '0') + 'm';
  }
  function hm(mins) {
    mins = Math.max(0, Math.round(Number(mins) || 0));
    return Math.floor(mins / 60) + 'h ' + String(mins % 60).padStart(2, '0') + 'm';
  }
  const QUICK = [
    { key: 'leave', label: 'Apply Leave', icon: 'calendar' },
    { key: 'wfh', label: 'Apply WFH', icon: 'home' },
    { key: 'payslip', label: 'View Payslip', icon: 'file' },
    { key: 'ticket', label: 'Raise Ticket', icon: 'ticket' },
    { key: 'expense', label: 'Raise Expense', icon: 'receipt' },
    { key: 'balance', label: 'Leave Balance', icon: 'wallet' }
  ];
  const ICONS = {
    calendar: '<rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/>',
    home: '<path d="M3 11l9-8 9 8"/><path d="M5 10v10h14V10"/>',
    file: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6M8 13h8M8 17h6"/>',
    ticket: '<path d="M3 9a2 2 0 0 0 0 4v5a1 1 0 0 0 1 1h16a1 1 0 0 0 1-1v-5a2 2 0 0 0 0-4V4a1 1 0 0 0-1-1H4a1 1 0 0 0-1 1z"/><path d="M13 4v2M13 10v2M13 16v2"/>',
    receipt: '<path d="M4 2v20l2-1 2 1 2-1 2 1 2-1 2 1 2-1 2 1V2l-2 1-2-1-2 1-2-1-2 1-2-1-2 1z"/><path d="M8 8h8M8 12h8M8 16h5"/>',
    wallet: '<path d="M20 12V8a2 2 0 0 0-2-2H5a2 2 0 0 1 0-4h13v4"/><path d="M3 6v12a2 2 0 0 0 2 2h15a1 1 0 0 0 1-1v-8a1 1 0 0 0-1-1H5a2 2 0 0 1-2-2z"/><circle cx="16" cy="14" r="1"/>'
  };
  const icon = (n) => '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">' + (ICONS[n] || '') + '</svg>';

  function renderDashboard(root) {
    const c = ctx();
    if (c.isAdmin && !c.activeCompany) return false; // keep legacy founder dashboard
    syncTheme();
    const name = (c.profile && c.profile.full_name) || 'there';
    const companyName = (c.activeCompany && c.activeCompany.company_name) || 'Demo Company';
    const first = String(name).split(/\s+/)[0] || 'there';
    root.innerHTML = `
      <div class="dk-dash">
        <div class="dk-dash-head">
          <div>
            <div class="dk-eyebrow">Employee Dashboard</div>
            <h2>Welcome back, ${esc(first)} 👋</h2>
            <p class="dk-muted">${esc(companyName)} · ${esc((c.profile && c.profile.designation) || 'Employee')}</p>
          </div>
          <div class="dk-date-chip" id="dkTodayChip"></div>
        </div>
        <section class="dk-quick" aria-label="Quick actions">
          ${QUICK.map(q => `<button type="button" class="dk-quick-btn" data-q="${q.key}"><span class="dk-q-ico">${icon(q.icon)}</span><span>${esc(q.label)}</span></button>`).join('')}
        </section>
        <div id="dkDashAttendanceMount" class="dk-dash-attendance" aria-label="Attendance"></div>
        <section class="dk-modules">
          <div class="dk-section-head"><h3>Modules</h3><span class="dk-muted">Open a workspace</span></div>
          <div class="dk-module-grid" id="dkModuleGrid"></div>
        </section>
      </div>`;
    $id('dkTodayChip').textContent = formatLongDate(new Date());
    renderModules();
    bindDashboardActions();
    if (window.DKAttendance && window.DKAttendance.mountDashboard) setTimeout(() => window.DKAttendance.mountDashboard(), 0);
    loadNotifications();
    return true;
  }

  function renderModules() {
    const c = ctx();
    const modules = [
      { tab: 'expenses', title: 'Expenses', desc: 'Claims, receipts & approvals' },
      { tab: 'attendance', title: 'Attendance', desc: 'Shifts, clock, WFH & corrections' },
      { tab: 'leave', title: 'Leave', desc: 'Requests, balances & approvals' },
      { tab: 'finance', title: 'Finance', desc: 'Salary, payslips, tax & advances' },
      { tab: 'accessories', title: 'Assigned Assets', desc: 'Issued equipment & returns' },
      { tab: 'samples', title: 'Samples', desc: 'Sample issues & returns' },
      { tab: 'orders', title: 'Orders Received', desc: 'Purchase orders & delivery' }
    ];
    if (isHR()) {
      modules.push({ tab: 'company', view: 'employees', title: 'Employee Management', desc: 'Invite & manage employees' });
      modules.push({ tab: 'company', view: 'settings', title: 'Company Settings', desc: 'Branding & attendance rules' });
    }
    const grid = $id('dkModuleGrid');
    if (!grid) return;
    grid.innerHTML = modules.map(m => `<button type="button" class="dk-mod-card" data-mod="${m.tab}" data-view="${m.view || ''}"><strong>${esc(m.title)}</strong><span>${esc(m.desc)}</span></button>`).join('');
    grid.querySelectorAll('[data-mod]').forEach(b => {
      b.onclick = () => {
        const tab = b.dataset.mod, view = b.dataset.view;
        if (tab === 'finance' && window.DKFinance) { window.DKFinance.open('summary'); return; }
        clickTab(tab);
        if (tab === 'company' && view) {
          setTimeout(() => { const sub = document.querySelector('[data-company-view="' + view + '"]'); if (sub) sub.click(); }, 60);
        }
      };
    });
  }

  function bindDashboardActions() {
    document.querySelectorAll('.dk-quick-btn').forEach(b => {
      b.onclick = () => {
        const q = b.dataset.q;
        if (DEMO() && !['ticket'].includes(q)) { toast('Demo preview — sign in with a real account to open this module.'); return; }
        if (q === 'ticket') { toast('Coming soon — Raise Ticket is not available yet.'); return; }
        if (q === 'leave') { clickTab('leave'); return; }
        if (q === 'expense') { clickTab('expenses'); return; }
        if (q === 'wfh') { if (window.DKAttendance && window.DKAttendance.focus) window.DKAttendance.focus('wfh'); return; }
        if (q === 'payslip') {
          if (window.DKFinance) window.DKFinance.open('slips'); else clickTab('finance');
          return;
        }
        if (q === 'balance') {
          clickTab('attendance');
          setTimeout(() => {
            if (window.DKAttendance && window.DKAttendance.focus) window.DKAttendance.focus('balance');
            else {
              const panels = document.querySelectorAll('#attendanceTab .panel, #attendanceTab > div');
              for (const p of panels) if (/My Leave Balance/i.test(p.textContent || '')) { p.scrollIntoView({ behavior: 'smooth', block: 'start' }); break; }
            }
          }, 160);
        }
      };
    });
    const cin = $id('dkClockIn'), cout = $id('dkClockOut');
    if (cin) cin.onclick = () => clockAction('in');
    if (cout) cout.onclick = () => clockAction('out');
  }

  function tickLiveClock() {
    const el = $id('dkLiveClock');
    if (el) el.textContent = new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: false });
  }
  let liveTimer = setInterval(tickLiveClock, 1000);
  tickLiveClock();

  /* ---------------- Attendance card ---------------- */
  let dayState = null;
  let dayTimer = null;
  function applyDay(day) {
    dayState = day || dayState;
    if (!dayState) return;
    const req = Number(dayState.required_minutes) || 480;
    const shiftName = dayState.shift_name || (dayState.is_leave ? 'Leave' : dayState.is_wfh ? 'Work From Home' : dayState.is_holiday ? 'Holiday' : dayState.is_weekly_off ? 'Weekly Off' : 'No shift assigned');
    const shiftTime = dayState.shift_name ? `${dayState.shift_start} – ${dayState.shift_end}` : '';
    const shEl = $id('dkAttShift');
    if (!shEl) return;
    shEl.textContent = shiftName + (shiftTime ? ' · ' + shiftTime : '');
    $id('dkAttDate').textContent = formatLongDate(dayState.date);
    const statusMap = {
      working: ['In progress', 'ok'], present: ['Present · On time', 'ok'], late: ['Present · Late', 'warn'],
      missed_clock_out: ['Missed clock out — request correction', 'danger'], wfh: ['Work From Home', 'info'],
      leave: ['On approved leave', 'info'], holiday: ['Company holiday', 'info'], weekly_off: ['Weekly off', 'info'],
      absent: ['Not marked yet', 'muted'], not_started: ['Not clocked in yet', 'muted']
    };
    const st = statusMap[dayState.status] || [dayState.status || '—', 'muted'];
    const stEl = $id('dkAttStatus'); stEl.textContent = st[0]; stEl.dataset.tone = st[1];
    const worked = computeWorked(dayState);
    const fill = Math.min(100, req > 0 ? Math.round((worked / req) * 100) : 0);
    if ($id('dkAttFill')) $id('dkAttFill').style.width = fill + '%';
    if ($id('dkAttWorked')) $id('dkAttWorked').textContent = hm(worked);
    if ($id('dkAttRequired')) $id('dkAttRequired').textContent = '/ ' + hm(req) + ' required';
    const open = (dayState.sessions || []).find(s => s.open);
    const inBtn = $id('dkClockIn'), outBtn = $id('dkClockOut');
    if (inBtn) inBtn.disabled = !!open;
    if (outBtn) outBtn.disabled = !open;
    if (outBtn) outBtn.dataset.session = open ? open.id : '';
    const badge = $id('dkAttBadge');
    if (badge) badge.textContent = dayState.status || '';
  }
  function computeWorked(day) {
    const skew = dayState && dayState.server_now ? (new Date(dayState.server_now).getTime() - (dayState._fetchedAt || Date.now())) : 0;
    const nowMs = Date.now() + skew;
    let mins = 0;
    for (const s of (day.sessions || [])) {
      const start = new Date(s.clock_in_at).getTime();
      const end = s.clock_out_at ? new Date(s.clock_out_at).getTime() : nowMs;
      if (start && end > start) mins += (end - start) / 60000;
    }
    return mins;
  }
  async function loadAttendanceCard() {
    if (!$id('dkAttShift')) return;
    const c = ctx();
    const inBtn = $id('dkClockIn'), outBtn = $id('dkClockOut');
    if (inBtn) inBtn.disabled = true; if (outBtn) outBtn.disabled = true;
    if (DEMO()) {
      const d = demoDay(); d._fetchedAt = Date.now();
      applyDay(d); return;
    }
    try {
      const { data, error } = await c.client.rpc('my_attendance_day', { p_company: c.activeCompany.id });
      if (error) throw error;
      const d = Object.assign({}, data || {}); d._fetchedAt = Date.now();
      applyDay(d);
    } catch (e) {
      const st = $id('dkAttStatus'); if (st) { st.textContent = 'Attendance unavailable: ' + (e.message || 'error'); st.dataset.tone = 'danger'; }
      const sh = $id('dkAttShift'); if (sh) sh.textContent = 'Shift not configured';
      const dt = $id('dkAttDate'); if (dt) dt.textContent = formatLongDate(new Date());
    }
    if (dayTimer) clearInterval(dayTimer);
    dayTimer = setInterval(() => { if (dayState && dayState.open_sessions) applyDay(dayState); }, 30000);
  }
  async function clockAction(kind) {
    const c = ctx();
    if (DEMO()) { toast('Demo preview — clock in/out is disabled.'); return; }
    const btn = kind === 'in' ? $id('dkClockIn') : $id('dkClockOut');
    if (btn) btn.disabled = true;
    try {
      let res;
      if (kind === 'in') res = await c.client.rpc('attendance_clock_in', { p_company: c.activeCompany.id });
      else {
        const open = (dayState && dayState.sessions || []).find(s => s.open);
        res = await c.client.rpc('attendance_clock_out', { p_session_id: open ? open.id : null });
      }
      if (res.error) throw res.error;
      const d = Object.assign({}, res.data || {}); d._fetchedAt = Date.now();
      applyDay(d);
      toast(kind === 'in' ? 'Clocked in successfully.' : 'Clocked out successfully.');
      if (window.DKAttendance && window.DKAttendance.refresh) window.DKAttendance.refresh();
    } catch (e) {
      toast(e.message || 'Clock action failed.', true);
      loadAttendanceCard();
    }
  }

  /* ---------------- Colleague search ---------------- */
  function bindColleagueSearch() {
    const input = $id('dkColleagueSearch'), box = $id('dkColleagueResults');
    if (!input || !box) return;
    let t = null;
    input.addEventListener('input', () => {
      clearTimeout(t);
      const q = input.value.trim();
      if (!q) { box.classList.add('hidden'); box.innerHTML = ''; return; }
      t = setTimeout(() => runColleagueSearch(q), 250);
    });
    input.addEventListener('focus', () => { if (input.value.trim()) box.classList.remove('hidden'); });
    document.addEventListener('click', (e) => { if (!e.target.closest('#dkColleagueWrap')) box.classList.add('hidden'); });
  }
  async function runColleagueSearch(q) {
    const box = $id('dkColleagueResults'); if (!box) return;
    const c = ctx();
    box.classList.remove('hidden');
    if (DEMO()) {
      const demo = [{ full_name: 'Rahul Sharma', designation: 'Sales Manager', department: 'Sales' }, { full_name: 'Priya Verma', designation: 'HR Executive', department: 'Human Resources' }]
        .filter(r => r.full_name.toLowerCase().includes(q.toLowerCase()));
      box.innerHTML = demo.length ? demo.map(r => `<div class="dk-result"><strong>${esc(r.full_name)}</strong><span>${esc(r.designation)} · ${esc(r.department)}</span></div>`).join('') : '<div class="dk-empty">No colleagues found</div>';
      return;
    }
    box.innerHTML = '<div class="dk-empty">Searching…</div>';
    try {
      const { data, error } = await c.client.rpc('dashboard_colleague_search', { p_company: c.activeCompany.id, p_query: q });
      if (error) throw error;
      const rows = data || [];
      box.innerHTML = rows.length ? rows.map(r => `<div class="dk-result"><strong>${esc(r.full_name)}</strong><span>${esc(r.designation || 'Employee')}${r.department ? ' · ' + esc(r.department) : ''}</span></div>`).join('') : '<div class="dk-empty">No colleagues found</div>';
    } catch (e) {
      box.innerHTML = '<div class="dk-empty">' + esc(e.message || 'Search unavailable') + '</div>';
    }
  }

  /* ---------------- Notifications ---------------- */
  let notifItems = [];
  async function loadNotifications() {
    const c = ctx();
    if (DEMO()) {
      notifItems = [{ title: 'Welcome to the demo dashboard', body: 'Sample notifications appear here.', kind: 'info' }];
      renderNotifications(); return;
    }
    try {
      const { data, error } = await c.client.rpc('dashboard_notifications', { p_company: c.activeCompany.id });
      if (error) throw error;
      notifItems = Array.isArray(data) ? data : [];
      renderNotifications();
    } catch (e) { notifItems = []; renderNotifications(); }
  }
  function renderNotifications() {
    const badge = $id('dkNotifBadge');
    if (badge) { badge.textContent = notifItems.length; badge.classList.toggle('hidden', !notifItems.length); }
    const dd = $id('dkNotifDropdown');
    if (dd) dd.innerHTML = notifItems.length
      ? notifItems.map(n => `<div class="dk-notif-item"><strong>${esc(n.title)}</strong><span>${esc(n.body || '')}</span></div>`).join('')
      : '<div class="dk-empty">No new notifications</div>';
  }
  function toggleNotifications() {
    const dd = $id('dkNotifDropdown'); if (!dd) return;
    dd.classList.toggle('hidden');
    if (!dd.classList.contains('hidden')) loadNotifications();
  }
  document.addEventListener('click', (e) => {
    const dd = $id('dkNotifDropdown');
    if (dd && !e.target.closest('.dk-notif-wrap')) dd.classList.add('hidden');
  });

  /* ---------------- Tabs & sidebar integration ---------------- */
  function ensureNavButtons() {
    const group = document.querySelector('#appTabs .side-group .tab[data-tab="salary"]');
    if (group) {
      const salaryBtn = group;
      salaryBtn.classList.add('hidden');
      salaryBtn.setAttribute('data-nav-hidden', '');
      salaryBtn.setAttribute('aria-hidden', 'true');
    }
    const side = $id('appTabs');
    if (!side) return;
    if (!$id('financeTabButton')) {
      const btn = document.createElement('button');
      btn.type = 'button'; btn.className = 'tab'; btn.id = 'financeTabButton'; btn.dataset.tab = 'finance';
      btn.textContent = 'Finance';
      btn.addEventListener('click', (ev) => {
        ev.stopImmediatePropagation();
        if (DEMO()) { toast('Demo preview — sign in with a real account to open this module.'); return; }
        routeFinance();
      }, true);
      const salaryEl = side.querySelector('[data-tab="salary"]');
      if (salaryEl && salaryEl.parentNode) salaryEl.parentNode.insertBefore(btn, salaryEl);
      else { const g = side.querySelector('.side-group:nth-child(2)'); if (g) g.appendChild(btn); }
    }
  }
  function routeFinance() {
    if (window.DKFinance && window.DKFinance.open) { window.DKFinance.open(window.DKFinance.currentSubtab || 'summary'); return; }
    // fallback route: strip salary nav and let hooks show financeTab
    const side = $id('appTabs');
    if (!$id('financeTab')) {
      const sec = document.createElement('section'); sec.id = 'financeTab'; sec.className = 'panel hidden';
      document.querySelector('.app-content')?.appendChild(sec);
    }
    if (window.DKShell && window.DKShell.afterTab) {
      // Call the inline showTab through a synthetic click without recursion
      const btn = $id('financeTabButton');
      if (btn && !btn._routing) {
        btn._routing = true;
        // Temporarily bypass finance interception for the inline handler
        btn.removeEventListener('click', handleCapture, true);
        btn.click();
        btn.addEventListener('click', handleCapture, true);
        btn._routing = false;
      }
    }
  }
  function handleCapture(ev) { ev.stopImmediatePropagation(); routeFinance(); }
  // The inline click handler is attached at startup; our finance button is created
  // later so it gets the capture listener below in init.

  window.DKShell.register({
    beforeTab(tab) {
      if (tab === 'salary') {
        if (window.DKFinance && window.DKFinance.open) { window.DKFinance.open('salary'); return true; }
        const sec = $id('financeTab');
        if (sec) { showFinanceTab('salary'); return true; }
      }
      return false;
    },
    afterTab(tab) {
      syncTheme();
      const ft = $id('financeTab');
      if (tab !== 'finance' && tab !== 'salary' && ft) ft.classList.add('hidden');
      if (tab === 'dashboard') {
        loadNotifications();
        if (window.DKAttendance && window.DKAttendance.mountDashboard) window.DKAttendance.mountDashboard();
      }
      if (tab === 'attendance' && window.DKAttendance && window.DKAttendance.mountPage) window.DKAttendance.mountPage();
      if (tab === 'finance' && window.DKFinance && window.DKFinance.onShow) window.DKFinance.onShow();
    }
  });

  function showFinanceTab(sub) {
    const ft = $id('financeTab');
    if (!ft) return;
    document.querySelectorAll('.app-content > section').forEach(s => { if (s.id !== 'financeTab' && s.id !== 'salaryTab') s.classList.add('hidden'); });
    ft.classList.remove('hidden');
    const st = $id('salaryTab');
    if (st) st.classList.toggle('hidden', sub !== 'salary');
    const head = $id('pageHead'); if (head) head.classList.add('hidden');
    document.querySelectorAll('#appTabs [data-tab]').forEach(b => b.classList.toggle('active', b.dataset.tab === 'finance'));
    if (window.DKFinance && window.DKFinance.onShow) window.DKFinance.onShow(sub);
  }
  // Expose helper used by finance module
  window.DKShell.showFinanceTab = showFinanceTab;

  /* ---------------- Init ---------------- */
  let inited = false;
  function init() {
    if (inited) return; inited = true;
    ensureHeaderWidgets();
    ensureNavButtons();
    const side = $id('appTabs');
    if (side && !side._dkHooked) {
      side.addEventListener('click', (e) => {
        const b = e.target.closest('[data-tab="finance"]');
        if (b && b.id === 'financeTabButton' && !b._bypass) {
          e.stopImmediatePropagation();
          e.preventDefault();
          if (DEMO()) { toast('Demo preview — sign in with a real account to open this module.'); return; }
          if (window.DKFinance && window.DKFinance.open) window.DKFinance.open(window.DKFinance.currentSubtab || 'summary');
        }
      }, true);
      side._dkHooked = true;
    }
    syncTheme();
    const app = $id('appView');
    if (app && !app._dkObs) {
      new MutationObserver(() => { syncTheme(); }).observe(app, { attributes: true, attributeFilter: ['class'] });
      app._dkObs = true;
    }
    // Demo preview roles set up instantly before auth; refresh shell
    setTimeout(syncTheme, 50);
    setTimeout(() => { syncTheme(); if (ctx().demoMode) { loadNotifications(); if ($id('dashboardTab') && !$id('dashboardTab').classList.contains('hidden')) { const b = document.querySelector('#appTabs [data-tab="dashboard"]'); if (b && b.classList.contains('active')) b.click(); } } }, 300);
  }
  document.addEventListener('DOMContentLoaded', init);
  if (document.readyState !== 'loading') init();

  window.DKDash = { render: renderDashboard, reload: loadAttendanceCard, syncTheme, toast, ensureNavButtons, ensureHeaderWidgets };
})();
