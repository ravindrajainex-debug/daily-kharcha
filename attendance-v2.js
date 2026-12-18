/* Daily Kharcha — Attendance v2 + Geofenced Attendance UI
 * Single attendance module shared by the post-login Dashboard (below quick
 * actions) and the Attendance tab. One Clock In / Clock Out pair.
 * Server RPCs validate geofence distance (Haversine) and accuracy; the client
 * uses DKGeoService only to request coordinates at punch time and maps/geo-utils
 * for display. Exposes window.DKAttendance.
 */
(function () {
  'use strict';
  const $id = (id) => document.getElementById(id);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const ctx = () => (window.DK && window.DK.getContext ? window.DK.getContext() : {});
  const DEMO = () => !!ctx().demoMode;
  const ROLE = () => String((ctx().membership && ctx().membership.role) || ctx().demoRole || '').toLowerCase();
  const HR = () => ['company_owner', 'owner', 'company_admin', 'admin', 'hr_admin', 'hr'].includes(ROLE());
  const MANAGER = () => HR() || ['finance_admin', 'finance', 'accounts', 'manager', 'department_head', 'team_leader', 'team_lead', 'director', 'senior_manager', 'deputy_manager'].includes(ROLE());
  const toast = (t, err) => (window.DKDash && window.DKDash.toast ? window.DKDash.toast(t, err) : console.log(t));
  const pad = (n) => String(n).padStart(2, '0');
  const localDate = (d) => { d = d || new Date(); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); };
  const hm = (mins) => { mins = Math.max(0, Math.round(Number(mins) || 0)); return Math.floor(mins / 60) + 'h ' + pad(mins % 60) + 'm'; };
  let use24 = true; try { use24 = localStorage.getItem('dk_use24') !== '0'; } catch (e) {}
  const timeInTz = (ts, tz) => {
    if (!ts) return '—';
    const d = new Date(ts);
    try { return new Intl.DateTimeFormat('en-IN', { timeZone: tz || 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: !use24 }).format(d); }
    catch (e) { return d.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: !use24 }); }
  };
  const dtToIso = (val) => { if (!val) return null; const d = new Date(val); return isNaN(d.getTime()) ? null : d.toISOString(); };
  const STATUS_LABEL = { working: 'Working', present: 'Present · On Time', late: 'Present · Late', missed_clock_out: 'Missed clock out', wfh: 'WFH', leave: 'Leave', holiday: 'Holiday', weekly_off: 'Weekly off', absent: 'Absent', not_started: 'Not started', no_shift: 'No shift assigned', upcoming: 'Upcoming' };
  const REQ_TYPE_LABEL = { wfh: 'WFH', on_duty: 'On Duty', partial_day: 'Partial Day', shift_swap: 'Shift / Weekly Off Swap' };
  const state = {
    tz: 'Asia/Kolkata', month: localDate().slice(0, 7), logScope: '30', logTab: 'log', reqTab: 'requests',
    today: null, selectedDate: localDate(), day: null, geoStatus: null, geoMessage: null, busy: false,
    shifts: [], employees: [], offices: [], geoAssignments: [], geoSettings: [], suspicious: [], policy: null,
    map: null, calendarMonth: localDate().slice(0, 7), activeForm: null, locationsByDay: {}, approvals: { wfh: [], corr: [], all: [] }
  };
  const isOrg = () => { const c = ctx(); return !!((c.currentUser && c.activeCompany && c.membership) || (c.demoMode && c.demoRole !== 'founder')); };
  const companyId = () => ctx().activeCompany && ctx().activeCompany.id;

  /* ---------------- Container + mounting ---------------- */
  function ensureBox() {
    let box = $id('dkAttendancePro');
    if (!box) {
      box = document.createElement('div');
      box.id = 'dkAttendancePro';
      box.className = 'dk-att-page';
    }
    return box;
  }
  function buildShell(box) {
    if (box._built) return;
    box._built = true;
    const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    box.innerHTML = `
      <div class="dk-att-page-welcome hidden" id="dkAttPageWelcome"></div>
      <div class="dk-card dk-att-today">
        <div class="dk-section-head">
          <div class="dk-att-head-title">
            <h3>Attendance</h3>
            <span class="dk-geo-msg dk-geo-inline hidden" id="dkGeoMsg" role="status" aria-live="polite"></span>
          </div>
          <span class="dk-muted" id="dkAttTzLabel"></span>
        </div>

        <div class="dk-att-punch-card">
          <div class="dk-att-punch-top">
            <span class="dk-att-shift-line" id="dkAttTodayShift">Loading…</span>
            <span class="dk-att-live-clock" id="dkAttTodayClock">--:--</span>
          </div>

          <button type="button" class="dk-att-punch-mid" id="dkAttHistoryBtn" aria-expanded="false" title="View past dates login details">
            <span class="dk-att-id-badge" aria-hidden="true">
              <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <rect x="3" y="4" width="18" height="16" rx="2"/>
                <circle cx="9" cy="11" r="2.2"/>
                <path d="M5.5 16.5c.7-1.6 2-2.3 3.5-2.3s2.8.7 3.5 2.3"/>
                <path d="M15 9.5h3.5M15 13h3.5"/>
              </svg>
            </span>
            <span class="dk-att-punch-info">
              <strong class="dk-att-date-main" id="dkAttTodayDate">—</strong>
              <span class="dk-att-hours-sub" id="dkAttTodayReq">0h 00m / 8h 00m</span>
              <span class="dk-progress dk-att-mini-prog"><span class="dk-progress-fill" id="dkAttTodayFill" style="width:0%"></span></span>
            </span>
            <span class="dk-att-chevron" aria-hidden="true">
              <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>
            </span>
          </button>

          <button type="button" class="dk-btn dk-att-clock-toggle is-in" id="dkAttClockBtn">Clock In</button>
        </div>

        <div class="dk-att-history-drawer hidden" id="dkAttHistoryPanel">
          <div class="dk-att-history-head">
            <div>
              <strong>Past Dates Login Details</strong>
              <span class="dk-muted">Date-wise Clock In, Clock Out &amp; Correction / Regularization</span>
            </div>
            <div class="dk-row-actions">
              <button type="button" class="dk-btn primary small" data-open-form="correction">Correction / Regularization</button>
              <button type="button" class="dk-btn ghost small" id="dkAttHistoryClose">Close</button>
            </div>
          </div>
          <div class="dk-att-history-list" id="dkAttHistoryList">
            <div class="dk-empty">Click &gt; to load past attendance details.</div>
          </div>
        </div>

        <div class="dk-att-toolbar">
          <div class="dk-att-geo-tools">
            <button type="button" class="dk-btn primary small" id="dkRaiseReqBtn">Raise Request</button>
            <button type="button" class="dk-btn ghost small" data-open-form="policy">Attendance Policy</button>
            <button type="button" class="dk-btn ghost small" id="dkGeoTest">Test my location</button>
          </div>
        </div>

        <dialog class="dk-raise-modal" id="dkRaiseReqModal" aria-labelledby="dkRaiseReqTitle">
          <div class="dk-raise-head">
            <h4 id="dkRaiseReqTitle">Raise Request For</h4>
            <button type="button" class="dk-raise-close" id="dkRaiseReqClose" aria-label="Close">✕</button>
          </div>
          <div class="dk-raise-list">
            <button type="button" class="dk-raise-item" data-raise-kind="wfh">
              <span class="dk-raise-ico ico-wfh"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M3 10.5 12 3l9 7.5"/><path d="M5 9.5V20h14V9.5"/><path d="M9.5 20v-5.5h5V20"/></svg></span>
              <span>Work from Home</span>
            </button>
            <button type="button" class="dk-raise-item" data-raise-kind="partial">
              <span class="dk-raise-ico ico-partial"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg></span>
              <span>Partial Day</span>
            </button>
            <button type="button" class="dk-raise-item" data-raise-kind="onduty">
              <span class="dk-raise-ico ico-onduty"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="3" width="16" height="18" rx="2"/><circle cx="12" cy="10" r="3"/><path d="M9 16h6"/></svg></span>
              <span>On Duty</span>
            </button>
            <button type="button" class="dk-raise-item" data-raise-kind="shift_change">
              <span class="dk-raise-ico ico-shift"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="5"/><path d="M12 9.5V12l1.5 1.5"/><path d="M3 12a9 9 0 0 1 15.5-6.3L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-15.5 6.3L3 16"/><path d="M3 21v-5h5"/></svg></span>
              <span>Shift Change</span>
            </button>
            <button type="button" class="dk-raise-item" data-raise-kind="weekly_off">
              <span class="dk-raise-ico ico-weekoff"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/><rect x="7" y="14" width="4" height="4" rx="1"/></svg></span>
              <span>Weekly Off</span>
            </button>
          </div>
        </dialog>

        <div class="dk-att-stats-wrap">
          <div class="dk-att-stats-head">
            <span class="dk-att-bar-label">Attendance Summary</span>
            <label class="dk-inline-field">Period <input type="month" id="dkStatsMonth" aria-label="Stats period"></label>
          </div>
          <div class="dk-stat-grid">
            <div class="dk-stat"><small>Me · avg hours/day</small><strong id="dkStatMyAvg">—</strong></div>
            <div class="dk-stat"><small>My Team · avg hours/day</small><strong id="dkStatTeamAvg">—</strong></div>
            <div class="dk-stat"><small>My on-time arrival</small><strong id="dkStatOnTime">—</strong></div>
            <div class="dk-stat"><small>Days worked · period</small><strong id="dkStatDays">—</strong></div>
          </div>
        </div>
      </div>

      <div class="dk-card hidden" id="dkReqFormsCard">
        <div class="dk-section-head"><h3 id="dkReqFormTitle">Request</h3><button type="button" class="dk-btn ghost small" id="dkReqFormsClose">Close</button></div>
        <form id="dkWfhForm" class="dk-form-grid hidden" data-form="wfh">
          <label>From <input type="date" id="dkWfhStart" required></label>
          <label>To <input type="date" id="dkWfhEnd" required></label>
          <label class="span2">Reason <input type="text" id="dkWfhReason" maxlength="500" required placeholder="Why are you working from home?"></label>
          <div class="span2"><button type="submit" class="dk-btn primary">Apply WFH</button></div>
        </form>
        <form class="dk-form-grid hidden" data-form="onduty" id="dkOnDutyForm">
          <label>From <input type="date" id="dkOdStart" required></label>
          <label>To <input type="date" id="dkOdEnd" required></label>
          <label class="span2">Reason <input type="text" id="dkOdReason" maxlength="500" required placeholder="Client visit / field work"></label>
          <div class="span2"><button type="submit" class="dk-btn primary">Apply On Duty</button></div>
        </form>
        <form class="dk-form-grid hidden" data-form="partial" id="dkPartialForm">
          <label>Date <input type="date" id="dkPdDate" required></label>
          <label>From <input type="time" id="dkPdFrom" required></label>
          <label>To <input type="time" id="dkPdTo" required></label>
          <label>Reason <input type="text" id="dkPdReason" maxlength="500" required></label>
          <div class="span2"><button type="submit" class="dk-btn primary">Apply Partial Day</button></div>
        </form>
        <form class="dk-form-grid hidden" data-form="correction" id="dkCorrForm">
          <label class="span2">Open session <select id="dkCorrSession"><option value="">No existing session — add a missing punch</option></select></label>
          <label>Work date <input type="date" id="dkCorrDate"></label>
          <label>Corrected In <input type="datetime-local" id="dkCorrIn"></label>
          <label>Corrected Out <input type="datetime-local" id="dkCorrOut"></label>
          <label class="span2">Reason <input type="text" id="dkCorrReason" maxlength="500" required placeholder="e.g. Forgot to punch out"></label>
          <div class="span2"><button type="submit" class="dk-btn primary">Send Correction Request</button></div>
        </form>
        <div class="hidden" id="dkPolicyPanel" data-form="policy">
          <p class="dk-muted" id="dkPolicyText">Loading policy…</p>
          <form id="dkPolicyForm" class="dk-form-grid hidden">
            <label>Max GPS accuracy (metres) <input type="number" id="dkPolAcc" min="10" max="5000" step="1" required></label>
            <div class="dk-form-actions"><button type="submit" class="dk-btn primary">Save Policy</button></div>
          </form>
          <p class="dk-muted">Geofence: Clock In/Out is validated on the server (Haversine distance) against your assigned office radius (default 200 m — this is the allowed distance). Separately, GPS readings with error worse than ±100 m (the accuracy limit) are rejected and you are asked to retry. Approved WFH / On Duty days bypass the office radius. Coordinates are requested only when you press Clock In/Out — no background tracking.</p>
        </div>
      </div>

      <div class="dk-card">
        <div class="dk-section-head"><h3>Logs & Requests</h3>
          <div class="dk-row-actions"><label class="dk-check small"><input type="checkbox" id="dkUse24"> 24-hour</label></div>
        </div>
        <div class="dk-tabs" id="dkLogsTabs">
          <button type="button" class="dk-tab active" data-logtab="log">Attendance Log</button>
          <button type="button" class="dk-tab" data-logtab="calendar">Calendar</button>
          <button type="button" class="dk-tab" data-logtab="requests">Attendance Requests</button>
          <button type="button" class="dk-tab" data-logtab="shifts">Shift / Weekly Off Requests</button>
        </div>
        <div class="dk-logpanel" data-logpanel="log">
          <div class="dk-row-actions" style="margin:10px 0"><div class="dk-tabs small"><button type="button" class="dk-tab active" data-logscope="30">Last 30 Days</button><button type="button" class="dk-tab" data-logscope="month">Month</button></div><input type="month" id="dkLogMonth" class="hidden"></div>
          <div class="table-wrap"><table class="dk-table"><thead><tr><th>Date</th><th>Visual</th><th>Location</th><th>Effective</th><th>Break</th><th>Gross</th><th>Arrival</th><th>Status</th></tr></thead><tbody id="dkLogBody"><tr><td colspan="8" class="dk-empty">Loading…</td></tr></tbody></table></div>
        </div>
        <div class="dk-logpanel hidden" data-logpanel="calendar">
          <div class="dk-row-actions" style="margin:10px 0"><input type="month" id="dkCalendarMonth"><button type="button" class="dk-btn ghost small" id="dkCalendarRefresh">Refresh</button></div>
          <div id="dkCalendarGrid" class="dk-calendar"><div class="dk-empty">Loading…</div></div>
        </div>
        <div class="dk-logpanel hidden" data-logpanel="requests">
          <h4>My attendance requests</h4><div id="dkMyReqList" class="dk-list"></div>
          <h4 id="dkCorrMyHeading">My correction requests</h4><div id="dkCorrMyList" class="dk-list"></div>
          <div id="dkApprovalsWrap" class="hidden"><h4>Pending approvals</h4><div id="dkApprovalsList" class="dk-list"></div></div>
        </div>
        <div class="dk-logpanel hidden" data-logpanel="shifts">
          <form id="dkShiftSwapForm" class="dk-form-grid">
            <label>Date <input type="date" id="dkSwapDate" required></label>
            <label>Requested shift <select id="dkSwapShift" required></select></label>
            <label class="span2">Reason <input type="text" id="dkSwapReason" maxlength="500" required placeholder="Shift or weekly-off change request"></label>
            <div class="span2"><button type="submit" class="dk-btn primary">Submit Shift / Weekly Off Request</button></div>
          </form>
          <div id="dkShiftSwapList" class="dk-list"></div>
        </div>
      </div>

      <div class="dk-card hidden" id="dkShiftCard">
        <div class="dk-section-head"><h3>Shift Management</h3><span class="dk-muted">HR / Admin</span></div>
        <form id="dkShiftForm" class="dk-form-grid">
          <input type="hidden" id="dkShiftId">
          <label>Shift name <input type="text" id="dkShiftName" placeholder="GENERAL" required></label>
          <label>Start time <input type="time" id="dkShiftStart" value="10:00" required></label>
          <label>End time <input type="time" id="dkShiftEnd" value="19:00" required></label>
          <label>Break (min) <input type="number" id="dkShiftBreak" min="0" value="60"></label>
          <label>Required hours <input type="number" id="dkShiftRequired" min="0.5" max="24" step="0.25" value="8"></label>
          <label>Grace (min) <input type="number" id="dkShiftGrace" min="0" max="120" value="10"></label>
          <label>Effective from <input type="date" id="dkShiftFrom"></label>
          <label class="dk-check"><input type="checkbox" id="dkShiftDefault" checked> Default shift</label>
          <div class="span2"><span class="dk-field-label">Weekly offs</span><div class="dk-weekdays" id="dkShiftWeekOffs"></div></div>
          <div class="span2"><button type="submit" class="dk-btn primary">Save Shift</button> <button type="button" class="dk-btn ghost" id="dkShiftReset">Reset</button></div>
        </form>
        <div id="dkShiftList" class="dk-list"></div>
        <div class="dk-divider"></div>
        <h4>Assign shift to employee</h4>
        <form id="dkAssignForm" class="dk-form-grid">
          <label>Employee <select id="dkAssignUser" required></select></label>
          <label>Shift <select id="dkAssignShift" required></select></label>
          <label>Effective from <input type="date" id="dkAssignFrom"></label>
          <div class="dk-form-actions"><button type="submit" class="dk-btn primary">Assign</button></div>
        </form>
      </div>

      <div class="dk-card hidden" id="dkGeoAdminCard">
        <div class="dk-section-head"><h3>Geofenced Attendance</h3><span class="dk-muted">HR / Admin · server-validated (Haversine)</span></div>
        <div class="dk-geo-grid">
          <div>
            <h4>Office locations</h4>
            <div id="dkOfficeList" class="dk-list"></div>
            <form id="dkOfficeForm" class="dk-form-grid">
              <input type="hidden" id="dkOfficeId">
              <label>Name <input type="text" id="dkOfficeName" placeholder="Head Office" required></label>
              <label>Office radius (m) <input type="number" id="dkOfficeRadius" min="1" max="5000" value="200" required></label>
              <label>Accuracy limit (m) <input type="number" id="dkOfficeAccLimit" min="10" max="2500" value="150" required></label>
              <label>Max accuracy (m) <input type="number" id="dkOfficeAccMax" min="10" max="5000" value="250" required></label>
              <label>Latitude <input type="number" id="dkOfficeLat" step="0.0000001" min="-90" max="90" required></label>
              <label>Longitude <input type="number" id="dkOfficeLng" step="0.0000001" min="-180" max="180" required></label>
              <div class="span2 dk-row-actions"><button type="submit" class="dk-btn primary">Save Office</button><button type="button" class="dk-btn ghost" id="dkOfficeReset">Reset</button><button type="button" class="dk-btn ghost" id="dkOfficeMapClick">Use my location</button></div>
            </form>
          </div>
          <div>
            <div id="dkGeoMap" class="dk-geo-map" aria-label="Office geofence map"></div>
            <p class="dk-muted" style="font-size:11.5px">OpenStreetMap / Leaflet preview · circles show office radius (default 200 m). Click the map to pick coordinates, or use Turf helpers to preview nearest office distance.</p>
          </div>
        </div>
        <div class="dk-divider"></div>
        <h4>Assign employees to offices (one or more)</h4>
        <form id="dkOfficeAssignForm" class="dk-form-grid">
          <label>Employee <select id="dkOffAssignUser" required></select></label>
          <label>Office <select id="dkOffAssignOffice" required></select></label>
          <div class="span2 dk-row-actions"><button type="submit" class="dk-btn primary" data-assign="1">Assign</button><button type="button" class="dk-btn ghost" id="dkOfficeUnassignBtn">Unassign</button></div>
        </form>
        <div id="dkOfficeAssignList" class="dk-list"></div>
        <div class="dk-divider"></div>
        <h4>Per-employee “Geolocation required” toggle <span class="dk-muted">(default ON)</span></h4>
        <div class="dk-row-actions" style="margin:8px 0"><button type="button" class="dk-btn primary small" id="dkGeoToggleOn">Turn ON selected</button><button type="button" class="dk-btn ghost small" id="dkGeoToggleOff">Turn OFF selected</button><button type="button" class="dk-btn ghost small" id="dkGeoAllOn">All ON</button><button type="button" class="dk-btn ghost small" id="dkGeoAllOff">All OFF</button></div>
        <div class="table-wrap"><table class="dk-table"><thead><tr><th></th><th>Employee</th><th>Geolocation required</th><th>Updated</th></tr></thead><tbody id="dkGeoSettingsBody"></tbody></table></div>
        <div class="dk-divider"></div>
        <div class="dk-section-head"><h4>Suspicious punches for review</h4><button type="button" class="dk-btn ghost small" id="dkSuspiciousRefresh">Load last 30 days</button></div>
        <div id="dkSuspiciousList" class="dk-list"></div>
      </div>`;
    // defaults
    $id('dkStatsMonth').value = state.month;
    $id('dkShiftFrom').value = localDate();
    $id('dkAssignFrom').value = localDate();
    $id('dkLogMonth').value = state.month;
    $id('dkCalendarMonth').value = state.calendarMonth;
    $id('dkUse24').checked = use24;
    $id('dkShiftWeekOffs').innerHTML = days.map((d, i) => `<label class="dk-check small"><input type="checkbox" value="${i}" ${i === 0 ? 'checked' : ''}> ${d}</label>`).join('');
    bindEvents(box);
  }
  function wrapText() { /* header title tweak depending mount */ }

  function renderPageWelcome(show) {
    const el = $id('dkAttPageWelcome'); if (!el) return;
    if (!show) { el.classList.add('hidden'); return; }
    const c = ctx();
    const name = (c.profile && c.profile.full_name) || 'there';
    const first = String(name).trim().split(/\s+/)[0] || 'there';
    const comp = c.activeCompany || {};
    const compName = comp.company_name || 'Company';
    const logo = comp.logo_url ? `<img class="dk-company-logo-badge" src="${esc(comp.logo_url)}" alt="${esc(compName)} logo">` : `<div class="dk-company-logo-fallback" title="${esc(compName)}">${esc(compName.slice(0, 2).toUpperCase())}</div>`;
    el.innerHTML = `<div class="dk-att-welcome-copy"><h2>Welcome ${esc(first)}!</h2><span class="dk-muted">${esc(compName)}</span></div>${logo}`;
    el.classList.remove('hidden');
  }
  function mountDashboard() {
    if (!isOrg()) return;
    const host = $id('dkDashAttendanceMount');
    if (!host) return;
    const box = ensureBox();
    if (box.parentNode !== host) host.replaceChildren(box);
    buildShell(box);
    renderPageWelcome(false);
    refresh();
  }
  function ensurePageBox() {
    const tab = $id('attendanceTab'); if (!tab) return null;
    const box = ensureBox();
    if (box.parentNode !== tab) tab.insertBefore(box, tab.firstChild);
    buildShell(box);
    for (const child of Array.from(tab.children)) {
      if (child === box) continue;
      if (child.classList.contains('dk-legacy-keep')) continue;
      const text = child.textContent || '';
      if (/My Leave Balance/i.test(text) && child.classList.contains('panel')) {
        child.classList.add('dk-legacy-keep'); child.id = child.id || 'dkLeaveBalancePanel'; child.classList.remove('hidden');
      } else child.classList.add('dk-legacy-hidden');
    }
    return box;
  }
  function mountPage() {
    if (!isOrg()) return;
    if ($id('pageHead')) $id('pageHead').classList.add('hidden');
    ensurePageBox();
    renderPageWelcome(false);
    refresh();
  }

  /* ---------------- Events ---------------- */
  function bindEvents(box) {
    $id('dkStatsMonth').onchange = () => { state.month = $id('dkStatsMonth').value || state.month; loadStats(); };
    $id('dkUse24').onchange = () => { use24 = $id('dkUse24').checked; try { localStorage.setItem('dk_use24', use24 ? '1' : '0'); } catch (e) {} renderTimings(); renderLog(); loadRequests(); };
    $id('dkReqFormsClose').onclick = () => $id('dkReqFormsCard').classList.add('hidden');
    box.querySelectorAll('[data-open-form]').forEach(b => b.onclick = () => openForm(b.dataset.openForm));
    // forms
    $id('dkWfhForm').onsubmit = async (e) => submitReq(e, 'apply_wfh', () => ({ p_company: companyId(), p_start: $id('dkWfhStart').value, p_end: $id('dkWfhEnd').value, p_reason: $id('dkWfhReason').value.trim() }), 'WFH request submitted.', 'dkWfhForm');
    $id('dkOnDutyForm').onsubmit = async (e) => submitReq(e, 'apply_on_duty', () => ({ p_company: companyId(), p_start: $id('dkOdStart').value, p_end: $id('dkOdEnd').value, p_reason: $id('dkOdReason').value.trim() }), 'On Duty request submitted.', 'dkOnDutyForm');
    $id('dkPartialForm').onsubmit = async (e) => submitReq(e, 'apply_partial_day', () => ({ p_company: companyId(), p_date: $id('dkPdDate').value, p_from_time: $id('dkPdFrom').value, p_to_time: $id('dkPdTo').value, p_reason: $id('dkPdReason').value.trim() }), 'Partial Day request submitted.', 'dkPartialForm');
    $id('dkShiftSwapForm').onsubmit = async (e) => submitReq(e, 'apply_shift_swap', () => ({ p_company: companyId(), p_date: $id('dkSwapDate').value, p_requested_shift_id: $id('dkSwapShift').value, p_reason: $id('dkSwapReason').value.trim() }), 'Shift / Weekly Off request submitted.', 'dkShiftSwapForm');
    $id('dkCorrForm').onsubmit = async (e) => {
      e.preventDefault();
      if (DEMO()) { toast('Demo preview — correction request is disabled.'); return; }
      const c = ctx(), sess = $id('dkCorrSession').value || null;
      try {
        const { error } = await c.client.rpc('request_attendance_correction', {
          p_company: companyId(), p_session_id: sess, p_work_date: sess ? null : ($id('dkCorrDate').value || localDate()),
          p_requested_in_at: dtToIso($id('dkCorrIn').value), p_requested_out_at: dtToIso($id('dkCorrOut').value), p_reason: $id('dkCorrReason').value.trim()
        });
        if (error) throw error;
        toast('Correction request sent to your manager.'); $id('dkCorrForm').reset(); $id('dkReqFormsCard').classList.add('hidden'); refresh();
      } catch (err) { toast(err.message || 'Correction request failed', true); }
    };
    const clockBtn = $id('dkAttClockBtn');
    if (clockBtn) clockBtn.onclick = () => {
      const open = !!(state.day && (state.day.sessions || []).find(s => s.open));
      doClock(open ? 'out' : 'in');
    };
    const histBtn = $id('dkAttHistoryBtn'), histClose = $id('dkAttHistoryClose');
    if (histBtn) histBtn.onclick = () => toggleHistoryDrawer();
    if (histClose) histClose.onclick = () => toggleHistoryDrawer(false);
    const raiseBtn = $id('dkRaiseReqBtn'), raiseModal = $id('dkRaiseReqModal'), raiseClose = $id('dkRaiseReqClose');
    const closeRaiseModal = () => { if (raiseModal && raiseModal.open) raiseModal.close(); else if (raiseModal) raiseModal.classList.remove('open-fallback'); };
    if (raiseBtn && raiseModal) {
      raiseBtn.onclick = () => {
        if (typeof raiseModal.showModal === 'function') raiseModal.showModal();
        else raiseModal.classList.add('open-fallback');
      };
    }
    if (raiseClose) raiseClose.onclick = closeRaiseModal;
    if (raiseModal) {
      raiseModal.onclick = (e) => { if (e.target === raiseModal) closeRaiseModal(); };
      raiseModal.querySelectorAll('[data-raise-kind]').forEach(b => {
        b.onclick = () => {
          const kind = b.dataset.raiseKind;
          closeRaiseModal();
          if (kind === 'shift_change' || kind === 'weekly_off') {
            const tabBtn = box.querySelector('[data-logtab="shifts"]');
            if (tabBtn) tabBtn.click();
            const form = $id('dkShiftSwapForm');
            if (form) {
              const reasonEl = $id('dkSwapReason');
              if (reasonEl && !reasonEl.value) reasonEl.placeholder = kind === 'weekly_off' ? 'Weekly off swap / change request' : 'Shift change request';
              form.scrollIntoView({ behavior: 'smooth', block: 'center' });
            }
          } else {
            openForm(kind);
          }
        };
      });
    }
    $id('dkGeoTest').onclick = () => testMyLocation();
    // logs tabs
    box.querySelectorAll('[data-logtab]').forEach(b => b.onclick = () => {
      state.logTab = b.dataset.logtab;
      box.querySelectorAll('[data-logtab]').forEach(x => x.classList.toggle('active', x === b));
      box.querySelectorAll('[data-logpanel]').forEach(p => p.classList.toggle('hidden', p.dataset.logpanel !== state.logTab));
      if (state.logTab === 'calendar') loadCalendar();
      if (state.logTab === 'requests') loadRequests();
    });
    box.querySelectorAll('[data-logscope]').forEach(b => b.onclick = () => {
      state.logScope = b.dataset.logscope;
      box.querySelectorAll('[data-logscope]').forEach(x => x.classList.toggle('active', x === b));
      $id('dkLogMonth').classList.toggle('hidden', state.logScope !== 'month');
      if (state.logScope === 'month') state.logMonth = $id('dkLogMonth').value || state.month;
      loadLog();
    });
    $id('dkLogMonth').onchange = () => { state.logMonth = $id('dkLogMonth').value; loadLog(); };
    $id('dkCalendarMonth').onchange = () => { state.calendarMonth = $id('dkCalendarMonth').value || state.calendarMonth; loadCalendar(); };
    $id('dkCalendarRefresh').onclick = loadCalendar;
    // policy
    $id('dkPolicyForm').onsubmit = async (e) => {
      e.preventDefault();
      if (DEMO()) return;
      try {
        const { error } = await ctx().client.rpc('attendance_policy_save', { p_company: companyId(), p_max_accuracy_m: Number($id('dkPolAcc').value) });
        if (error) throw error;
        toast('Attendance policy saved.'); refresh(); renderPolicyText();
      } catch (err) { toast(err.message || 'Policy save failed', true); }
    };
    // shift management
    $id('dkShiftForm').onsubmit = async (e) => {
      e.preventDefault();
      if (DEMO()) { toast('Demo preview — saving shifts is disabled.'); return; }
      const offs = Array.from($id('dkShiftWeekOffs').querySelectorAll('input:checked')).map(i => Number(i.value));
      try {
        const { error } = await ctx().client.rpc('company_save_shift', {
          p_company: companyId(), p_id: $id('dkShiftId').value || null, p_name: $id('dkShiftName').value.trim(),
          p_start_time: $id('dkShiftStart').value, p_end_time: $id('dkShiftEnd').value,
          p_break_minutes: Number($id('dkShiftBreak').value) || 0,
          p_required_minutes: Math.round((Number($id('dkShiftRequired').value) || 8) * 60),
          p_grace_minutes: Number($id('dkShiftGrace').value) || 0, p_weekly_offs: offs,
          p_effective_from: $id('dkShiftFrom').value || localDate(), p_effective_to: null, p_is_default: $id('dkShiftDefault').checked
        });
        if (error) throw error;
        toast('Shift saved.'); resetShiftForm(); refresh();
      } catch (err) { toast(err.message || 'Shift save failed', true); }
    };
    $id('dkShiftReset').onclick = resetShiftForm;
    $id('dkAssignForm').onsubmit = async (e) => {
      e.preventDefault();
      if (DEMO()) return;
      if (!$id('dkAssignUser').value) { toast('Choose an employee to assign.', true); return; }
      if (!$id('dkAssignShift').value) { toast('Create a shift first, then assign it.', true); return; }
      try {
        const { error } = await ctx().client.rpc('company_assign_shift', { p_company: companyId(), p_user: $id('dkAssignUser').value, p_shift_id: $id('dkAssignShift').value, p_effective_from: $id('dkAssignFrom').value || localDate() });
        if (error) throw error; toast('Shift assigned.'); refresh();
      } catch (err) { toast(err.message || 'Shift assignment failed', true); }
    };
    // geofence admin
    $id('dkOfficeForm').onsubmit = async (e) => {
      e.preventDefault();
      if (DEMO()) { toast('Demo preview — office management is disabled.'); return; }
      const lat = Number($id('dkOfficeLat').value), lng = Number($id('dkOfficeLng').value);
      if (!isFinite(lat) || !isFinite(lng)) { toast('Enter valid latitude and longitude.', true); return; }
      try {
        const { error } = await ctx().client.rpc('company_save_office', { p_company: companyId(), p_id: $id('dkOfficeId').value || null, p_name: $id('dkOfficeName').value.trim(), p_lat: lat, p_lng: lng, p_radius_m: Number($id('dkOfficeRadius').value) || 200, p_active: true, p_accuracy_limit_m: Number($id('dkOfficeAccLimit').value) || 150, p_accuracy_max_m: Number($id('dkOfficeAccMax').value) || 250 });
        if (error) throw error;
        toast('Office location saved.'); resetOfficeForm(); refresh();
      } catch (err) { toast(err.message || 'Office save failed', true); }
    };
    $id('dkOfficeReset').onclick = resetOfficeForm;
    ['dkOfficeLat','dkOfficeLng','dkOfficeRadius'].forEach(id => { const el = $id(id); if (el) el.addEventListener('change', () => { const la = Number($id('dkOfficeLat').value), ln = Number($id('dkOfficeLng').value); if ($id('dkOfficeLat').value !== '' && $id('dkOfficeLng').value !== '' && isFinite(la) && isFinite(ln)) updatePinPreview(la, ln); }); });
    $id('dkOfficeMapClick').onclick = async () => {
      if (DEMO()) return;
      try {
        const p = await window.DKGeoService.getCurrentPosition({});
        $id('dkOfficeLat').value = p.lat.toFixed(7); $id('dkOfficeLng').value = p.lng.toFixed(7);
        if (state.map && window.DKMapView) state.map.setUserPosition({ lat: p.lat, lng: p.lng, accuracy: p.accuracy });
        toast('Filled coordinates from your current location.');
      } catch (e) { toast(e.message, true); }
    };
    $id('dkOfficeAssignForm').onsubmit = async (e) => {
      e.preventDefault();
      if (DEMO()) return;
      try {
        const { error } = await ctx().client.rpc('company_assign_office', { p_company: companyId(), p_user: $id('dkOffAssignUser').value, p_office_id: $id('dkOffAssignOffice').value, p_assign: true });
        if (error) throw error; toast('Office assigned.'); refresh();
      } catch (err) { toast(err.message || 'Assignment failed', true); }
    };
    $id('dkOfficeUnassignBtn').onclick = async () => {
      if (DEMO()) return;
      try {
        const { error } = await ctx().client.rpc('company_assign_office', { p_company: companyId(), p_user: $id('dkOffAssignUser').value, p_office_id: $id('dkOffAssignOffice').value, p_assign: false });
        if (error) throw error; toast('Office unassigned.'); refresh();
      } catch (err) { toast(err.message || 'Unassign failed', true); }
    };
    const bulkToggle = async (required, onlySelected) => {
      if (DEMO()) return;
      try {
        let ids = null;
        if (onlySelected) ids = Array.from(document.querySelectorAll('#dkGeoSettingsBody input[data-geo-user]:checked')).map(i => i.dataset.geoUser);
        if (onlySelected && (!ids || !ids.length)) { toast('Select at least one employee.', true); return; }
        const { error } = await ctx().client.rpc('company_set_geolocation_required', { p_company: companyId(), p_user: null, p_required: required, p_user_ids: ids });
        if (error) throw error;
        toast('Geolocation required turned ' + (required ? 'ON' : 'OFF') + (onlySelected ? ' for selected employees.' : ' for all employees.'));
        refresh();
      } catch (err) { toast(err.message || 'Toggle failed', true); }
    };
    $id('dkGeoToggleOn').onclick = () => bulkToggle(true, true);
    $id('dkGeoToggleOff').onclick = () => bulkToggle(false, true);
    $id('dkGeoAllOn').onclick = () => bulkToggle(true, false);
    $id('dkGeoAllOff').onclick = () => bulkToggle(false, false);
    $id('dkSuspiciousRefresh').onclick = loadSuspicious;
  }
  function resetShiftForm() {
    $id('dkShiftId').value = ''; $id('dkShiftName').value = ''; $id('dkShiftStart').value = '10:00'; $id('dkShiftEnd').value = '19:00';
    $id('dkShiftBreak').value = '60'; $id('dkShiftRequired').value = '8'; $id('dkShiftGrace').value = '10';
    $id('dkShiftDefault').checked = true; $id('dkShiftFrom').value = localDate();
    $id('dkShiftWeekOffs').querySelectorAll('input').forEach(i => { i.checked = Number(i.value) === 0; });
  }
  function resetOfficeForm() { $id('dkOfficeId').value = ''; $id('dkOfficeName').value = ''; $id('dkOfficeLat').value = ''; $id('dkOfficeLng').value = ''; $id('dkOfficeRadius').value = '200'; $id('dkOfficeAccLimit').value = '150'; $id('dkOfficeAccMax').value = '250'; clearPinPreview(); }

  async function submitReq(e, rpcName, argsFn, okMsg, formId) {
    e.preventDefault();
    if (DEMO()) { toast('Demo preview — this request form is disabled.'); return; }
    try {
      const { error } = await ctx().client.rpc(rpcName, argsFn());
      if (error) throw error;
      toast(okMsg); if (formId && $id(formId)) $id(formId).reset();
      refresh();
    } catch (err) { toast(err.message || 'Request failed', true); }
  }

  function openForm(kind) {
    const card = $id('dkReqFormsCard'); if (!card) return;
    card.classList.remove('hidden');
    state.activeForm = kind;
    card.querySelectorAll('[data-form]').forEach(el => el.classList.toggle('hidden', el.dataset.form !== kind));
    const titles = { wfh: 'Work From Home Request', onduty: 'On Duty Request', partial: 'Partial Day Request', correction: 'Attendance Correction / Regularization', policy: 'Attendance Policy' };
    $id('dkReqFormTitle').textContent = titles[kind] || 'Request';
    if (kind === 'policy') renderPolicyText();
    card.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
  function renderPolicyText() {
    const el = $id('dkPolicyText'); if (!el) return;
    const lim = (state.geoStatus && state.geoStatus.accuracy_limit_m) || (state.policy && state.policy.max_accuracy_m) || 150;
    const mx = (state.geoStatus && state.geoStatus.accuracy_max_m) || 250;
    const off = (state.geoStatus && state.geoStatus.offices || [])[0];
    el.textContent = `Office radius: ${off ? off.radius_m : 200} m — allowed distance from the office centre (default 200 m). GPS accuracy limit: ±${lim} m (default 150 m) — readings up to ±${mx} m are still accepted inside the office and flagged for HR review; readings worse than ±${mx} m are rejected and you can retry or request a manual punch. Geolocation required setting: ${state.geoStatus ? (state.geoStatus.geolocation_required ? 'ON' : 'OFF') : 'ON'}${state.geoStatus && state.geoStatus.bypass ? ' · Today bypassed by approved ' + String(state.geoStatus.bypass).toUpperCase() : ''}.`;
    $id('dkPolicyForm').classList.toggle('hidden', !HR());
    if (HR()) $id('dkPolAcc').value = lim;
  }

  /* ---------------- Timings / timeline ---------------- */
  function renderWeekStrip() {
    const el = $id('dkWeekStrip'); if (!el) return;
    const today = new Date(state.today || localDate());
    const dow = today.getDay(); // 0 Sun
    const mondayOffset = (dow + 6) % 7; // days since Monday
    const monday = new Date(today); monday.setDate(today.getDate() - mondayOffset);
    const names = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
    el.innerHTML = names.map((n, i) => {
      const d = new Date(monday); d.setDate(monday.getDate() + i);
      const ds = localDate(d);
      return `<button type="button" class="dk-week-btn ${ds === state.selectedDate ? 'active' : ''}" data-week-date="${ds}"><small>${n}</small><strong>${d.getDate()}</strong></button>`;
    }).join('');
    el.querySelectorAll('[data-week-date]').forEach(b => b.onclick = () => { state.selectedDate = b.dataset.weekDate; renderWeekStrip(); loadDay(state.selectedDate); });
  }
  function renderTimings() {
    const d = state.day; if (!d) return;
    const hasTarget = d.has_target != null ? !!d.has_target : (!!d.shift_name && Number(d.required_minutes) > 0);
    const req = hasTarget ? (Number(d.required_minutes) || 0) : 0;
    const isToday = d.date === state.today;
    const dtObj = new Date(d.date + 'T00:00:00');
    const dayNum = dtObj.toLocaleDateString('en-IN', { day: '2-digit' });
    const monStr = dtObj.toLocaleDateString('en-IN', { month: 'short' });
    const wkStr = dtObj.toLocaleDateString('en-IN', { weekday: 'short' });
    $id('dkAttTodayDate').textContent = `${dayNum} ${monStr} · ${wkStr}` + (isToday ? ' (Today)' : '');
    const sh = d.shift_name ? `${d.shift_start} – ${d.shift_end} · ${d.shift_name}` : (d.is_leave ? 'Leave' : d.is_wfh ? 'Work From Home' : d.is_holiday ? 'Holiday' : d.is_weekly_off ? 'Weekly Off' : 'No shift assigned');
    $id('dkAttTodayShift').textContent = sh;
    const worked = computeWorked(d);
    const open = !!(d.sessions || []).find(s => s.open);
    const targetMins = req > 0 ? req : 480;
    const fmtTimer = (mins) => {
      const totalSec = Math.max(0, Math.floor((Number(mins) || 0) * 60));
      const h = Math.floor(totalSec / 3600), m = Math.floor((totalSec % 3600) / 60), s = totalSec % 60;
      return open ? `${pad(h)}:${pad(m)}:${pad(s)}` : hm(mins);
    };
    if ($id('dkAttTodayWorked')) $id('dkAttTodayWorked').textContent = 'Worked ' + hm(worked);
    $id('dkAttTodayReq').textContent = `${fmtTimer(worked)} / ${hm(targetMins)}`;
    $id('dkAttTodayFill').style.width = Math.min(100, Math.round(worked / targetMins * 100)) + '%';
    if ($id('dkTimingDur')) $id('dkTimingDur').textContent = 'Duration ' + hm(worked);
    if ($id('dkTimingBreak')) $id('dkTimingBreak').textContent = 'Break ' + hm(d.break_minutes || 0);
    const st = $id('dkAttTodayStatus'); if (st) { st.textContent = STATUS_LABEL[d.status] || d.status || '—'; st.className = 'dk-chip dk-att-status-pill status-' + (d.status || 'not_started'); }
    const clockBtn = $id('dkAttClockBtn');
    const gs = state.geoStatus;
    const noOfficeBlock = !!(gs && gs.geolocation_required && !gs.skip_location && !(gs.offices || []).length);
    if (clockBtn) {
      clockBtn.textContent = open ? 'Clock Out' : 'Clock In';
      clockBtn.classList.toggle('is-out', open);
      clockBtn.classList.toggle('is-in', !open);
      clockBtn.disabled = open ? state.busy : (!isToday || state.busy || noOfficeBlock);
      clockBtn.title = (!open && noOfficeBlock) ? 'No office location is assigned to you. Contact HR/Admin to assign one.' : '';
    }
    const gm = $id('dkGeoMsg');
    if (noOfficeBlock && gm) { gm.textContent = 'Clock In disabled: Geolocation is ON but no office location is assigned to you. Contact HR/Admin to assign an office.'; gm.dataset.tone = 'warn'; gm.classList.remove('hidden'); }
    // Timeline bar: position shift span and session fills over a 16h window around shift start
    const tl = $id('dkTimelineShift'), fill = $id('dkTimelineFill');
    if (tl && fill) {
      if (!d.shift_start || !d.shift_end) { tl.style.left = '0%'; tl.style.width = '100%'; fill.style.width = '0%'; fill.style.left = '0%'; }
      else {
        const toMin = (t) => { const [h, m] = String(t).split(':').map(Number); return h * 60 + (m || 0); };
        let s = toMin(d.shift_start), e = toMin(d.shift_end); if (e <= s) e += 1440;
        const winS = Math.max(0, s - 30), winE = Math.min(1440, e + 30), span = Math.max(60, winE - winS);
        tl.style.left = ((s - winS) / span * 100) + '%'; tl.style.width = ((e - s) / span * 100) + '%';
        // Session working segments (offsets from shift start); simple approximation relative to window
        const firstStart = d.sessions && d.sessions[0] ? new Date(d.sessions[0].clock_in_at) : null;
        if (!firstStart) { fill.style.width = '0%'; }
        else {
          const shiftStartMs = new Date(d.date + 'T' + d.shift_start + ':00').getTime();
          const base = Math.abs(firstStart.getTime() - shiftStartMs) < 16 * 3600 * 1000 ? shiftStartMs : firstStart.getTime();
          const pct = (ts) => { const mins = (new Date(ts).getTime() - base) / 60000 + (base === shiftStartMs ? s : 0); return Math.max(0, Math.min(100, (mins - winS) / span * 100)); };
          const startPct = pct(d.sessions[0].clock_in_at);
          const endPct = pct(d.sessions[d.sessions.length - 1].clock_out_at || new Date().toISOString());
          fill.style.left = startPct + '%'; fill.style.width = Math.max(0, endPct - startPct) + '%';
        }
      }
    }
  }
  function computeWorked(d) {
    if (!d) return 0;
    const skew = d.server_now ? (new Date(d.server_now).getTime() - (d._fetchedAt || Date.now())) : 0;
    const nowMs = Date.now() + skew;
    let mins = 0;
    for (const s of (d.sessions || [])) {
      const a = new Date(s.clock_in_at).getTime();
      const b = s.clock_out_at ? new Date(s.clock_out_at).getTime() : nowMs;
      if (a && b > a) mins += (b - a) / 60000;
    }
    return mins;
  }
  function startLiveClockTick() {
    const tick = () => {
      const now = new Date();
      const clk = $id('dkAttTodayClock');
      if (clk) clk.textContent = now.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: !use24 });
      const ld = $id('dkAttTodayLiveDate'); if (ld) ld.textContent = now.toLocaleDateString('en-IN', { weekday: 'short', day: '2-digit', month: 'short', year: 'numeric' });
      if (state.day && state.day.date === state.today && (state.day.sessions || []).some(s => s.open)) renderTimings();
    };
    tick();
    if (!startLiveClockTick._t) startLiveClockTick._t = setInterval(tick, 1000);
  }

  /* ---------------- Clock + geofence ---------------- */
  function showGeoMessage(text, tone) {
    const el = $id('dkGeoMsg'); if (!el) return;
    el.textContent = text || ''; el.dataset.tone = tone || ''; el.classList.toggle('hidden', !text);
  }
  function showGeoFailure(message, tone, attempt, detail) {
    const el = $id('dkGeoMsg'); if (!el) return;
    el.dataset.tone = tone || 'danger'; el.classList.remove('hidden');
    el.innerHTML = '<div>' + esc(message) + '</div>' +
      '<div class="dk-row-actions" style="margin-top:8px">' +
      '<button type="button" class="dk-btn primary small" id="dkGeoRetry">Retry</button>' +
      '<button type="button" class="dk-btn ghost small" id="dkGeoManual">Request manual punch</button></div>';
    const retry = $id('dkGeoRetry'); if (retry) retry.onclick = () => doClock((attempt && attempt.kind) || 'in');
    const manual = $id('dkGeoManual'); if (manual) manual.onclick = () => requestManualPunch(attempt, detail, message);
  }
  async function requestManualPunch(attempt, detail, message) {
    if (DEMO()) { toast('Demo preview — manual punch is disabled.'); return; }
    const loc = (attempt && attempt.loc) || (window.DKGeoService && window.DKGeoService.getLastPosition && window.DKGeoService.getLastPosition()) || null;
    const kind = (attempt && attempt.kind) || 'in';
    const c = ctx();
    try {
      const { data, error } = await c.client.rpc('request_manual_punch', {
        p_company: companyId(), p_punch_type: kind,
        p_attempted_at: new Date().toISOString(),
        p_lat: loc && isFinite(loc.lat) ? loc.lat : null,
        p_lng: loc && isFinite(loc.lng) ? loc.lng : null,
        p_accuracy_m: loc && isFinite(loc.accuracy) ? loc.accuracy : null,
        p_reason: (message || 'Location check failed') + (detail ? ' [' + detail + ']' : '')
      });
      if (error) throw error;
      showGeoMessage('Manual punch (' + (kind === 'in' ? 'Clock In' : 'Clock Out') + ') request sent to your manager for approval.', 'info');
      toast('Manual punch request sent to your manager.');
      refresh();
    } catch (e) { toast(e.message || 'Manual punch request failed', true); }
  }
  async function testMyLocation() {
    if (DEMO()) {
      if (state.geoStatus && !state.geoStatus.offices.length) state.geoStatus.offices = [{ id: 'demo', name: 'Demo HQ', latitude: 28.6139, longitude: 77.209, radius_m: 200, accuracy_limit_m: 150, accuracy_max_m: 250 }];
    }
    const geo = state.geoStatus || {};
    if (geo.skip_location) { showGeoMessage(geo.bypass ? 'Geofence bypassed today by approved ' + String(geo.bypass).replace('_', ' ') + ' — no location needed.' : 'Geolocation is OFF for your account — no location check needed.', 'info'); return; }
    if (!geo.offices || !geo.offices.length) { showGeoMessage('No office location is assigned to you. Contact HR/Admin to assign one.', 'warn'); return; }
    showGeoMessage('Getting your location…', 'info');
    let p;
    try {
      const stopAt = Math.min(...geo.offices.map(o => Number(o.accuracy_limit_m) || 150));
      if (DEMO()) p = { lat: geo.offices[0].latitude + 0.0004, lng: geo.offices[0].longitude, accuracy: 115 };
      else p = await window.DKGeoService.getBestPosition({ stopAccuracyM: stopAt, maxWaitMs: 20000 });
    } catch (e) { showGeoFailure(e.message || 'Location error', e.code === 'PERMISSION_DENIED' ? 'danger' : 'warn', { kind: 'in', loc: null }, e.code); return; }
    if (window.DKGeoService && window.DKGeoService.getLastPosition && !DEMO()) { /* reading stored */ }
    // Match the server rule client-side for the preview (server is authoritative for punches).
    let near = null;
    if (window.DKGeoUtils) {
      const offices = geo.offices.map(o => ({ lat: Number(o.latitude), lng: Number(o.longitude), name: o.name, radius_m: Number(o.radius_m), accuracy_limit_m: Number(o.accuracy_limit_m) || 150, accuracy_max_m: Number(o.accuracy_max_m) || 250 }));
      near = window.DKGeoUtils.nearestPoint({ lat: p.lat, lng: p.lng }, offices);
    }
    if (!near) { showGeoMessage('Location found ±' + Math.round(p.accuracy) + ' m', 'info'); return; }
    const o = geo.offices.find(x => x.name === (near.properties.name || near.point.name)) || geo.offices[0];
    const radius = Number(o.radius_m) || 200, lim = Number(o.accuracy_limit_m) || 150, max = Number(o.accuracy_max_m) || 250;
    const dist = near.distanceMeters;
    const brg = window.DKGeoUtils.bearingDegrees({ lat: p.lat, lng: p.lng }, { lat: near.lat, lng: near.lng });
    let verdict, tone;
    if (p.accuracy > max) { verdict = 'Rejected — GPS accuracy ±' + Math.round(p.accuracy) + ' m is worse than the maximum ±' + max + ' m.'; tone = 'danger'; }
    else if (dist > radius) { verdict = 'Rejected — you are ' + Math.round(dist) + ' m from ' + o.name + ' (office radius ' + radius + ' m).'; tone = 'danger'; }
    else if (p.accuracy > lim) { verdict = 'Inside office zone — allowed and flagged for HR review (accuracy ±' + Math.round(p.accuracy) + ' m is above the ±' + lim + ' m limit, within ±' + max + ' m max).'; tone = 'warn'; }
    else { verdict = 'Inside office zone — allowed.'; tone = 'ok'; }
    showGeoMessage(`Test result: ${Math.round(dist)} m from ${o.name} (office radius ${radius} m) · GPS accuracy ±${Math.round(p.accuracy)} m (limit ±${lim} m, max ±${max} m) · bearing ${Math.round(brg)}° · ${verdict}`, tone);
  }
  async function doClock(kind) {
    if (DEMO()) { toast('Demo preview — clock in/out is disabled.'); return; }
    if (state.busy) return;
    const c = ctx(); const params = {};
    state.busy = true; renderTimings();
    try {
      // Fetch fresh geo policy/status for today before asking the browser for location.
      const gs = await c.client.rpc('my_attendance_geo_status', { p_company: companyId() });
      if (!gs.error && gs.data) { state.geoStatus = gs.data; state.geoStatus._fetchedAt = Date.now(); renderPolicyText(); updateGeoMapUser(); }
      const geo = state.geoStatus || { skip_location: false, accuracy_limit_m: 150, accuracy_max_m: 250 };
      const attempt = { kind: kind, loc: null };
      if (!geo.skip_location) {
        showGeoMessage('Getting your location…', 'info');
        window.DKGeoService.subscribe(function onGeo(st) { if (!state.busy) return; if (st.status === 'requesting') showGeoMessage(st.message || 'Getting your location…', 'info'); });
        try {
          const stopAt = (geo.offices && geo.offices.length) ? Math.min(...geo.offices.map(o => Number(o.accuracy_limit_m) || 150)) : (Number(geo.accuracy_limit_m) || 150);
          const best = await window.DKGeoService.getBestPosition({ stopAccuracyM: stopAt, maxWaitMs: 20000 });
          attempt.loc = best;
          const loc = { p_lat: best.lat, p_lng: best.lng, p_accuracy_m: best.accuracy };
          params.p_lat = loc.p_lat; params.p_lng = loc.p_lng; params.p_accuracy_m = loc.p_accuracy_m;
          // Client-side Turf preview of distance/bearing (server still validates authoritatively).
          if (geo.offices && geo.offices.length && window.DKGeoUtils) {
            const near = window.DKGeoUtils.nearestPoint({ lat: loc.p_lat, lng: loc.p_lng }, geo.offices.map(o => ({ lat: o.latitude, lng: o.longitude, name: o.name, radius_m: o.radius_m })));
            if (near) {
              const brg = window.DKGeoUtils.bearingDegrees({ lat: loc.p_lat, lng: loc.p_lng }, { lat: near.lat, lng: near.lng });
              showGeoMessage(`Location found (±${Math.round(loc.p_accuracy_m)} m) · ${Math.round(near.distanceMeters)} m from ${near.properties.name || near.point.name} (${Math.round(brg)}°)`, 'info');
            } else showGeoMessage(`Location found (±${Math.round(loc.p_accuracy_m)} m)`, 'info');
          } else showGeoMessage(`Location found (±${Math.round(loc.p_accuracy_m)} m)`, 'info');
        } catch (e) {
          attempt.loc = (window.DKGeoService.getLastPosition && window.DKGeoService.getLastPosition()) || null;
          showGeoFailure((e.message || 'Location error') + ' You can retry, or request a manual punch for manager approval.', e.code === 'PERMISSION_DENIED' ? 'danger' : 'warn', attempt, e.code);
          toast(e.message || 'Could not get location', true);
          return;
        }
      } else if (geo.bypass) {
        showGeoMessage('Approved ' + String(geo.bypass).replace('_', ' ') + ' day — office geofence skipped.', 'info');
      } else if (geo.geolocation_required === false) {
        showGeoMessage('Geolocation is turned OFF for your account — clocking from anywhere; location not requested.', 'info');
      }
      let res;
      if (kind === 'in') { params.p_company = companyId(); res = await c.client.rpc('attendance_clock_in', params); }
      else {
        const open = ((state.day && state.day.sessions) || []).find(s => s.open);
        params.p_session_id = open ? open.id : null;
        res = await c.client.rpc('attendance_clock_out', params);
      }
      if (res.error) throw res.error;
      state.day = Object.assign({}, res.data || {}, { _fetchedAt: Date.now() });
      if (res.data && res.data.geo && res.data.geo.result === 'inside') {
        const gg = res.data.geo;
        if (gg.suspicious || (gg.accuracy_m != null && gg.accuracy_limit_m != null && Number(gg.accuracy_m) > Number(gg.accuracy_limit_m))) {
          showGeoMessage('Clocked ' + (kind === 'in' ? 'in' : 'out') + ' · ' + Math.round(gg.distance_m) + ' m from ' + gg.office_name + ' · GPS accuracy ±' + Math.round(gg.accuracy_m || params.p_accuracy_m || 0) + ' m is above the ±' + (gg.accuracy_limit_m || 150) + ' m limit (within ±' + (gg.accuracy_max_m || 250) + ' m max) — flagged for HR review.', 'warn');
        } else showGeoMessage(`Verified inside office · ${Math.round(gg.distance_m)} m from ${gg.office_name} · GPS accuracy ±${Math.round(gg.accuracy_m || params.p_accuracy_m || 0)} m (limit ±${gg.accuracy_limit_m || 150} m)`, 'ok');
      }
      else if (res.data && res.data.geo && res.data.geo.result === 'not_required') showGeoMessage('Clocked successfully (geolocation OFF — no location check).', 'ok');
      else if (res.data && res.data.geo && String(res.data.geo.result).endsWith('_bypass')) showGeoMessage('Clocked successfully — WFH/On Duty bypass applied.', 'ok');
      toast(kind === 'in' ? 'Clocked in successfully.' : 'Clocked out successfully.');
      refresh();
    } catch (err) {
      const detail = err && (err.details || err.code);
      let msg = (err && err.message) || 'Clock action failed.';
      const lastLoc = (window.DKGeoService.getLastPosition && window.DKGeoService.getLastPosition()) || null;
      const att = { kind: kind, loc: lastLoc };
      const isGeo = ['OUTSIDE_RADIUS','LOW_ACCURACY','LOCATION_REQUIRED','NO_OFFICE_ASSIGNED','PERMISSION_DENIED','POSITION_UNAVAILABLE','TIMEOUT','GPS_UNAVAILABLE','UNSUPPORTED'].includes(detail) || /accuracy is too low|allowed radius|location/i.test(msg);
      if (isGeo) {
        const hint = /accuracy is too low/i.test(msg) ? ' Try moving near a window/open area or using a phone with Precise Location turned ON.' : '';
        showGeoFailure(msg + hint + ' You can Retry, request a manual punch (manager approval) with this attempted time and location, or use Test my location first.', detail === 'LOW_ACCURACY' || detail === 'LOCATION_REQUIRED' ? 'warn' : 'danger', att, detail || 'GEO_FAILED');
      } else showGeoMessage(msg, 'danger');
      toast(msg, true);
    } finally {
      state.busy = false; renderTimings();
    }
  }

  /* ---------------- Loaders ---------------- */
  const geoMsg = (t) => showGeoMessage(t, 'danger');
  async function loadDay(date) {
    const c = ctx();
    if (DEMO()) {
      state.today = state.today || localDate();
      if (date) state.selectedDate = date;
      const d = { date: state.selectedDate || state.today, shift_name: 'GENERAL', shift_start: '10:00', shift_end: '19:00', shift_break_minutes: 60, required_minutes: 480, status: 'not_started', sessions: [], server_now: new Date().toISOString(), _fetchedAt: Date.now(), break_minutes: 0 };
      state.day = d; renderWeekStrip(); renderTimings(); return;
    }
    try {
      const { data, error } = await c.client.rpc('my_attendance_day', { p_company: companyId(), p_date: date || null });
      if (error) throw error;
      if (!date) { state.today = data.today || localDate(); state.tz = data.timezone || state.tz; $id('dkAttTzLabel').textContent = 'Company timezone: ' + state.tz; if (!state.day || (state.day && state.day.date !== state.today && state.selectedDate === data.today)) state.selectedDate = state.today; }
      const d = Object.assign({}, data || {}, { _fetchedAt: Date.now() });
      state.day = d; renderWeekStrip(); renderTimings();
    } catch (e) {
      $id('dkAttTodayShift').textContent = 'Attendance unavailable'; if ($id('dkAttTodayStatus')) $id('dkAttTodayStatus').textContent = e.message || 'Error';
    }
  }
  async function loadGeoStatus() {
    if (DEMO()) {
      state.geoStatus = { geolocation_required: true, skip_location: false, max_accuracy_m: 100, offices: [{ id: 'demo', name: 'Demo HQ', latitude: 28.6139, longitude: 77.2090, radius_m: 200 }], bypass: null };
      showGeoMessage('Demo · Geofence ON · office radius 200 m (allowed distance) · GPS accuracy limit ±150 m (max ±250 m; higher accuracy is flagged)', 'info'); return;
    }
    try {
      const { data, error } = await ctx().client.rpc('my_attendance_geo_status', { p_company: companyId() });
      if (error) throw error;
      state.geoStatus = data || null;
      renderPolicyText();
      const testBtn = $id('dkGeoTest');
      if (testBtn) testBtn.classList.toggle('hidden', !!(data && data.skip_location));
      if (data && data.skip_location) showGeoMessage(data.bypass ? 'Approved ' + String(data.bypass).replace('_', ' ') + ' day — geofence bypassed.' : 'Geolocation is OFF for your account — location not requested.', 'info');
      else if (data) showGeoMessage(`Geofence ON · Office radius (allowed distance): ${(data.offices || []).map(o => o.name + ' ' + o.radius_m + ' m').join(', ') || 'no office assigned yet'} · GPS accuracy limit: ±${data.accuracy_limit_m || 150} m (max ±${data.accuracy_max_m || 250} m) — accuracy above the limit but within max is allowed & flagged for HR review`, 'info');
    } catch (e) { /* older db fallback */ }
  }
  async function loadStats() {
    const c = ctx();
    if (DEMO()) { $id('dkStatMyAvg').textContent = '8h 12m'; $id('dkStatTeamAvg').textContent = '8h 05m'; $id('dkStatOnTime').textContent = '92%'; $id('dkStatDays').textContent = '18'; return; }
    try {
      const { data, error } = await c.client.rpc('my_attendance_stats', { p_company: companyId(), p_month: (state.month || localDate().slice(0, 7)) + '-01' });
      if (error) throw error;
      $id('dkStatMyAvg').textContent = data && data.days_worked ? hm(data.my_avg_minutes) : '—';
      $id('dkStatTeamAvg').textContent = data ? hm(data.team_avg_minutes) : '—';
      $id('dkStatOnTime').textContent = data && data.on_time_percent != null ? data.on_time_percent + '%' : '—';
      $id('dkStatDays').textContent = data ? String(data.days_worked || 0) : '0';
    } catch (e) { $id('dkStatMyAvg').textContent = '—'; }
  }
  function logLocationText(day, locs) {
    const arr = locs && locs[day.date];
    if (day.status === 'wfh') return 'WFH';
    if (day.is_leave) return 'Leave';
    if (day.is_holiday) return 'Holiday';
    if (day.is_weekly_off && !day.session_count) return 'Weekly off';
    if (!arr || !arr.length) return day.session_count ? '—' : '—';
    const parts = [];
    arr.forEach(s => {
      const r = s.clock_in_result || ''; const d = s.clock_in_distance_m;
      const label = r === 'inside' ? 'Inside' + (d != null ? ' ' + Math.round(d) + 'm' : '') : r === 'not_required' ? 'Anywhere' : r === 'wfh_bypass' ? 'WFH' : r === 'on_duty_bypass' ? 'On Duty' : (r || 'Punch');
      if (s.suspicious_in || s.suspicious_out) parts.push(label + ' ⚠');
      else if (!parts.includes(label)) parts.push(label);
    });
    return parts.join(', ') || '—';
  }
  async function toggleHistoryDrawer(force) {
    const panel = $id('dkAttHistoryPanel'), btn = $id('dkAttHistoryBtn');
    if (!panel || !btn) return;
    const show = typeof force === 'boolean' ? force : panel.classList.contains('hidden');
    panel.classList.toggle('hidden', !show);
    btn.setAttribute('aria-expanded', show ? 'true' : 'false');
    if (show) await loadHistoryDrawer();
  }
  async function loadHistoryDrawer() {
    const list = $id('dkAttHistoryList'); if (!list) return;
    if (DEMO()) {
      const today = new Date();
      const samples = [
        { off: 1, inT: '09:56', outT: '19:04', worked: 488, req: 480, status: 'present', loc: 'Inside 42m' },
        { off: 2, inT: '10:18', outT: '19:15', worked: 477, req: 480, status: 'late', loc: 'Inside 68m' },
        { off: 3, inT: '09:58', outT: '19:00', worked: 482, req: 480, status: 'wfh', loc: 'WFH' },
        { off: 4, inT: '10:02', outT: '19:05', worked: 483, req: 480, status: 'present', loc: 'Inside 35m' },
        { off: 5, inT: '—', outT: '—', worked: 0, req: 0, status: 'weekly_off', loc: 'Weekly off' }
      ];
      list.innerHTML = samples.map(s => {
        const dt = new Date(today); dt.setDate(dt.getDate() - s.off);
        const ds = localDate(dt);
        const label = dt.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', weekday: 'short' });
        return `<div class="dk-att-hist-row">
          <div class="dk-att-hist-date"><strong>${esc(label)}</strong><span class="dk-chip status-${esc(s.status)}">${esc(STATUS_LABEL[s.status] || s.status)}</span></div>
          <div class="dk-att-hist-times"><span>In: <strong>${esc(s.inT)}</strong></span><span>Out: <strong>${esc(s.outT)}</strong></span></div>
          <div class="dk-att-hist-meta"><span><strong>${hm(s.worked)}</strong>${s.req ? ' / ' + hm(s.req) : ''} · <span class="dk-muted">${esc(s.loc)}</span></span><button type="button" class="dk-btn ghost small" data-regularize-date="${esc(ds)}">Regularize</button></div>
        </div>`;
      }).join('');
      list.querySelectorAll('[data-regularize-date]').forEach(b => b.onclick = () => {
        openForm('correction');
        if ($id('dkCorrDate')) $id('dkCorrDate').value = b.dataset.regularizeDate;
      });
      return;
    }
    list.innerHTML = '<div class="dk-empty">Loading past login details…</div>';
    try {
      const c = ctx(), today = new Date(), fromDt = new Date(today);
      fromDt.setDate(fromDt.getDate() - 29);
      const from = localDate(fromDt), to = localDate(today);
      const [histRes, locRes] = await Promise.all([
        c.client.rpc('my_attendance_history', { p_company: companyId(), p_from: from, p_to: to }),
        c.client.rpc('attendance_session_locations', { p_company: companyId(), p_from: from, p_to: to, p_user: null })
      ]);
      if (histRes.error) throw histRes.error;
      const locMap = {};
      if (!locRes.error && Array.isArray(locRes.data)) {
        locRes.data.forEach(s => { (locMap[s.work_date] = locMap[s.work_date] || []).push(s); });
      }
      const days = ((histRes.data && histRes.data.days) || []).slice().reverse();
      if (!days.length) { list.innerHTML = '<div class="dk-empty">No past attendance records found in the last 30 days.</div>'; return; }
      list.innerHTML = days.map(d => {
        const dt = new Date(d.date + 'T00:00:00');
        const label = dt.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', weekday: 'short' });
        const sess = locMap[d.date] || [];
        const firstIn = d.first_in || (sess[0] && sess[0].clock_in_at) || null;
        const lastOut = d.last_out || (sess.length && sess[sess.length - 1].clock_out_at) || null;
        const inStr = firstIn ? timeInTz(firstIn, state.tz) : '—';
        const outStr = lastOut ? timeInTz(lastOut, state.tz) : (firstIn ? 'Open' : '—');
        const locText = logLocationText(d, locMap);
        return `<div class="dk-att-hist-row">
          <div class="dk-att-hist-date"><strong>${esc(label)}</strong><span class="dk-chip status-${esc(d.status)}">${esc(STATUS_LABEL[d.status] || d.status)}</span></div>
          <div class="dk-att-hist-times"><span>In: <strong>${esc(inStr)}</strong></span><span>Out: <strong>${esc(outStr)}</strong></span></div>
          <div class="dk-att-hist-meta"><span><strong>${hm(d.worked_minutes)}</strong>${d.required_minutes ? ' / ' + hm(d.required_minutes) : ''} · <span class="dk-muted">${esc(locText)}</span></span><button type="button" class="dk-btn ghost small" data-regularize-date="${esc(d.date)}">Regularize</button></div>
        </div>`;
      }).join('');
      list.querySelectorAll('[data-regularize-date]').forEach(b => b.onclick = () => {
        openForm('correction');
        if ($id('dkCorrDate')) $id('dkCorrDate').value = b.dataset.regularizeDate;
      });
    } catch (e) {
      list.innerHTML = '<div class="dk-empty">' + esc(e.message || 'Unable to load past attendance details') + '</div>';
    }
  }
  async function loadLog() {
    const c = ctx(); const body = $id('dkLogBody'); if (!body) return;
    if (DEMO()) { body.innerHTML = '<tr><td colspan="8" class="dk-empty">Demo preview — sign in to load real attendance logs.</td></tr>'; return; }
    let from, to; const today = new Date();
    if (state.logScope === 'month') {
      const m = state.logMonth || state.month || localDate().slice(0, 7);
      from = m + '-01'; const [y, mo] = m.split('-').map(Number); to = m + '-' + pad(new Date(y, mo, 0).getDate());
    } else { to = localDate(today); const f = new Date(today); f.setDate(f.getDate() - 29); from = localDate(f); }
    body.innerHTML = '<tr><td colspan="8" class="dk-empty">Loading…</td></tr>';
    try {
      const [histRes, locRes] = await Promise.all([
        c.client.rpc('my_attendance_history', { p_company: companyId(), p_from: from, p_to: to }),
        c.client.rpc('attendance_session_locations', { p_company: companyId(), p_from: from, p_to: to, p_user: null })
      ]);
      if (histRes.error) throw histRes.error;
      if (!locRes.error && Array.isArray(locRes.data)) {
        const map = {}; locRes.data.forEach(s => { (map[s.work_date] = map[s.work_date] || []).push(s); }); state.locationsByDay = map;
      }
      const days = ((histRes.data && histRes.data.days) || []).slice().reverse();
      if (!days.length) { body.innerHTML = '<tr><td colspan="8" class="dk-empty">No attendance records for this period.</td></tr>'; return; }
      body.innerHTML = days.map(d => {
        const cls = ['wfh', 'leave', 'holiday', 'weekly_off'].includes(d.status) ? 'dk-row-' + d.status : '';
        const arrival = d.first_in ? timeInTz(d.first_in, state.tz) + (d.on_time === false ? ' · Late' : d.on_time === true ? ' · On time' : '') : '—';
        const pct = d.required_minutes ? Math.min(100, Math.round((d.worked_minutes || 0) / d.required_minutes * 100)) : 0;
        const locText = logLocationText(d, state.locationsByDay);
        const locCls = /⚠/.test(locText) ? 'dk-loc-warn' : '';
        return `<tr class="${cls}"><td>${esc(d.date)} <span class="dk-weekday">${esc(d.weekday || '')}</span></td>
          <td><div class="dk-mini-bar"><span style="width:${pct}%"></span></div></td>
          <td class="${locCls}" title="${esc(locText)}">${esc(locText)}</td>
          <td>${hm(d.worked_minutes)}</td><td>${hm(d.break_minutes)}</td><td>${hm(d.gross_minutes)}</td>
          <td>${esc(arrival)}</td><td><span class="dk-chip status-${esc(d.status)}">${esc(STATUS_LABEL[d.status] || d.status)}</span></td></tr>`;
      }).join('');
    } catch (e) { body.innerHTML = '<tr><td colspan="8" class="dk-empty">' + esc(e.message || 'Unable to load logs') + '</td></tr>'; }
  }
  async function loadCalendar() {
    const grid = $id('dkCalendarGrid'); if (!grid) return;
    if (DEMO()) { grid.innerHTML = '<div class="dk-empty">Demo preview — calendar is not loaded.</div>'; return; }
    grid.innerHTML = '<div class="dk-empty">Loading…</div>';
    try {
      const m = state.calendarMonth || localDate().slice(0, 7);
      const { data, error } = await ctx().client.rpc('attendance_calendar', { p_company: companyId(), p_month: m + '-01' });
      if (error) throw error;
      const days = (data && data.days) || [];
      const first = days.length ? new Date(days[0].date + 'T00:00:00').getDay() : 0;
      const labels = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
      grid.innerHTML = labels.map(l => `<div class="dk-cal-head">${l}</div>`).join('') + '<div style="grid-column:span ' + first + '"></div>' +
        days.map(d => `<button type="button" class="dk-cal-day status-${esc(d.status)}" data-cal-date="${esc(d.date)}" title="${esc(STATUS_LABEL[d.status] || d.status)} · ${hm(d.worked_minutes)}"><strong>${new Date(d.date + 'T00:00:00').getDate()}</strong><span>${esc((STATUS_LABEL[d.status] || d.status || '').split(' · ')[0])}</span><small>${d.worked_minutes ? hm(d.worked_minutes) : ''}</small></button>`).join('');
      grid.querySelectorAll('[data-cal-date]').forEach(b => b.onclick = () => { state.selectedDate = b.dataset.calDate; renderWeekStrip(); loadDay(state.selectedDate); window.scrollTo({ top: 0, behavior: 'smooth' }); });
    } catch (e) { grid.innerHTML = '<div class="dk-empty">' + esc(e.message || 'Unable to load calendar') + '</div>'; }
  }
  async function loadRequests() {
    const c = ctx();
    if (DEMO()) {
      $id('dkMyReqList').innerHTML = '<div class="dk-empty">Demo preview.</div>'; $id('dkCorrMyList').innerHTML = '<div class="dk-empty">Demo preview.</div>'; $id('dkShiftSwapList').innerHTML = '<div class="dk-empty">Demo preview.</div>'; return;
    }
    try {
      const [reqs, corr, openSessions] = await Promise.all([
        c.client.from('attendance_requests').select('id,request_type,start_date,end_date,from_time,to_time,reason,status,created_at').eq('company_id', companyId()).eq('user_id', c.currentUser.id).order('created_at', { ascending: false }).limit(50),
        c.client.from('attendance_corrections').select('id,work_date,session_id,requested_in_at,requested_out_at,reason,status,created_at').eq('company_id', companyId()).eq('user_id', c.currentUser.id).order('created_at', { ascending: false }).limit(30),
        c.client.from('attendance_sessions').select('id,work_date,clock_in_at').eq('company_id', companyId()).eq('user_id', c.currentUser.id).is('clock_out_at', null)
      ]);
      const reqRows = reqs.data || [];
      const rowHtml = (r) => {
        const label = REQ_TYPE_LABEL[r.request_type] || r.request_type;
        const detail = r.request_type === 'partial_day' ? `${esc(r.start_date)} ${esc(String(r.from_time || '').slice(0, 5))}–${esc(String(r.to_time || '').slice(0, 5))}`
          : `${esc(r.start_date)}${r.end_date && r.end_date !== r.start_date ? ' → ' + esc(r.end_date) : ''}`;
        return `<div class="dk-list-row"><div><strong>${esc(label)}</strong> · ${detail} <span class="dk-muted">${esc(r.reason || '')}</span></div><span class="dk-chip status-${esc(r.status)}">${esc(r.status)}</span>${r.status === 'pending' ? `<button type="button" class="dk-btn ghost small" data-cancel-req="${esc(r.id)}">Cancel</button>` : ''}</div>`;
      };
      $id('dkMyReqList').innerHTML = reqRows.map(rowHtml).join('') || '<div class="dk-empty">No attendance requests yet.</div>';
      $id('dkMyReqList').querySelectorAll('[data-cancel-req]').forEach(b => b.onclick = async () => { try { const { error } = await c.client.rpc('cancel_attendance_request', { p_request_id: b.dataset.cancelReq }); if (error) throw error; refresh(); } catch (e) { toast(e.message, true); } });
      const swapRows = reqRows.filter(r => r.request_type === 'shift_swap');
      $id('dkShiftSwapList').innerHTML = swapRows.map(rowHtml).join('') || '<div class="dk-empty">No shift / weekly-off requests yet.</div>';
      $id('dkCorrMyList').innerHTML = (corr.data || []).map(r => `<div class="dk-list-row"><div><strong>Correction · ${esc(r.work_date)}</strong> <span class="dk-muted">In ${esc(timeInTz(r.requested_in_at, state.tz))} · Out ${esc(timeInTz(r.requested_out_at, state.tz))} · ${esc(r.reason || '')}</span></div><span class="dk-chip status-${esc(r.status)}">${esc(r.status)}</span>${r.status === 'pending' ? `<button type="button" class="dk-btn ghost small" data-cancel-corr="${esc(r.id)}">Cancel</button>` : ''}</div>`).join('') || '<div class="dk-empty">No correction requests yet.</div>';
      $id('dkCorrMyList').querySelectorAll('[data-cancel-corr]').forEach(b => b.onclick = async () => { try { const { error } = await c.client.rpc('cancel_attendance_correction', { p_correction_id: b.dataset.cancelCorr }); if (error) throw error; refresh(); } catch (e) { toast(e.message, true); } });
      const sessSel = $id('dkCorrSession');
      if (sessSel) { const cur = sessSel.value; sessSel.innerHTML = '<option value="">No existing session — add a missing punch</option>' + (openSessions.data || []).map(s => `<option value="${esc(s.id)}">Open session · ${esc(s.work_date)} · in ${esc(timeInTz(s.clock_in_at, state.tz))}</option>`).join(''); if (cur) sessSel.value = cur; }
    } catch (e) { /* RLS/offline */ }
    loadApprovals();
  }
  async function loadApprovals() {
    const wrap = $id('dkApprovalsWrap'); if (!wrap) return;
    wrap.classList.toggle('hidden', !(MANAGER() && !DEMO()));
    if (!MANAGER() || DEMO()) return;
    const c = ctx();
    const [reqs, corr] = await Promise.all([
      c.client.from('attendance_requests').select('id,user_id,request_type,start_date,end_date,from_time,to_time,reason,status').eq('company_id', companyId()).eq('status', 'pending').order('created_at', { ascending: false }).limit(50),
      c.client.from('attendance_corrections').select('id,user_id,work_date,requested_in_at,requested_out_at,reason,status').eq('company_id', companyId()).eq('status', 'pending').order('created_at', { ascending: false }).limit(50)
    ]);
    const reqRows = (reqs.data || []).filter(r => r.user_id !== c.currentUser.id);
    const corrRows = (corr.data || []).filter(r => r.user_id !== c.currentUser.id);
    const empName = (id) => { const e = state.employees.find(x => x.id === id); return (e && (e.full_name || e.email)) || 'Employee'; };
    const html = [
      ...reqRows.map(r => `<div class="dk-list-row"><div><strong>${esc(empName(r.user_id))}</strong> · ${esc(REQ_TYPE_LABEL[r.request_type] || r.request_type)} · ${esc(r.start_date)}${r.end_date && r.end_date !== r.start_date ? ' → ' + esc(r.end_date) : ''}<div class="dk-muted">${esc(r.reason)}</div></div><div class="dk-row-actions"><button type="button" class="dk-btn primary small" data-req-ok="${esc(r.id)}">Approve</button><button type="button" class="dk-btn ghost small" data-req-no="${esc(r.id)}">Reject</button></div></div>`),
      ...corrRows.map(r => `<div class="dk-list-row"><div><strong>${esc(empName(r.user_id))}</strong> · Correction ${esc(r.work_date)}<div class="dk-muted">${esc(r.reason)} · In ${esc(timeInTz(r.requested_in_at, state.tz))} Out ${esc(timeInTz(r.requested_out_at, state.tz))}</div></div><div class="dk-row-actions"><button type="button" class="dk-btn primary small" data-corr-ok="${esc(r.id)}">Approve</button><button type="button" class="dk-btn ghost small" data-corr-no="${esc(r.id)}">Reject</button></div></div>`)
    ].join('');
    $id('dkApprovalsList').innerHTML = html || '<div class="dk-empty">No pending requests.</div>';
    $id('dkApprovalsList').querySelectorAll('[data-req-ok],[data-req-no]').forEach(b => b.onclick = async () => {
      const id = b.dataset.reqOk || b.dataset.reqNo, ok = !!b.dataset.reqOk;
      try { const { error } = await c.client.rpc('review_attendance_request', { p_request_id: id, p_approve: ok, p_note: ok ? 'Approved' : 'Rejected' }); if (error) throw error; toast(ok ? 'Request approved.' : 'Request rejected.'); refresh(); } catch (e) { toast(e.message, true); }
    });
    $id('dkApprovalsList').querySelectorAll('[data-corr-ok],[data-corr-no]').forEach(b => b.onclick = async () => {
      const id = b.dataset.corrOk || b.dataset.corrNo, ok = !!b.dataset.corrOk;
      try { const { error } = await c.client.rpc('review_attendance_correction', { p_correction_id: id, p_approve: ok, p_note: ok ? 'Approved' : 'Rejected' }); if (error) throw error; toast(ok ? 'Correction approved.' : 'Correction rejected.'); refresh(); } catch (e) { toast(e.message, true); }
    });
  }

  /* ---------------- HR: shifts, offices, toggles, suspicious ---------------- */
  async function loadEmployees() {
    if (!HR() || DEMO()) return;
    try {
      const { data, error } = await ctx().client.rpc('company_employee_directory', { p_company_id: companyId() });
      if (error) throw error;
      state.employees = data || [];
      if (!state.employees.length) {
        try {
          const alt = await ctx().client.rpc('company_org_directory', { p_company: companyId() });
          state.employees = (alt.data || []).map(e => ({ id: e.user_id, full_name: e.full_name || e.email || e.user_id }));
        } catch (e2) {}
      }
      const opts = '<option value="">Select employee…</option>' + state.employees.map(e => `<option value="${esc(e.id)}">${esc(e.full_name || e.email || e.id)}</option>`).join('');
      ['dkAssignUser', 'dkOffAssignUser'].forEach(id => { const sel = $id(id); if (sel) { const cur = sel.value; sel.innerHTML = opts; if (cur) sel.value = cur; } });
    } catch (e) {}
  }
  async function loadShifts() {
    const card = $id('dkShiftCard'); if (card) card.classList.toggle('hidden', !(HR() && !DEMO()));
    if (!HR() || DEMO()) return;
    try {
      const { data, error } = await ctx().client.rpc('company_list_shifts', { p_company: companyId() });
      if (error) throw error;
      state.shifts = Array.isArray(data) ? data : [];
      $id('dkShiftList').innerHTML = state.shifts.filter(s => s.is_active !== false).map(s => `<div class="dk-list-row"><div><strong>${esc(s.name)}</strong> <span class="dk-muted">${esc(String(s.start_time).slice(0, 5))} – ${esc(String(s.end_time).slice(0, 5))} · break ${s.break_minutes}m · required ${hm(s.required_minutes)} · grace ${s.grace_minutes}m${s.is_default ? ' · Default' : ''}</span></div><button type="button" class="dk-btn ghost small" data-disable-shift="${esc(s.id)}">Disable</button></div>`).join('') || '<div class="dk-empty">No shifts yet. Create GENERAL as the default shift.</div>';
      $id('dkShiftList').querySelectorAll('[data-disable-shift]').forEach(b => b.onclick = async () => { try { const { error } = await ctx().client.rpc('company_delete_shift', { p_shift_id: b.dataset.disableShift }); if (error) throw error; toast('Shift disabled.'); refresh(); } catch (e) { toast(e.message, true); } });
      const activeShifts = state.shifts.filter(s => s.is_active !== false);
      const opts = activeShifts.length
        ? activeShifts.map(s => `<option value="${esc(s.id)}">${esc(s.name)} (${esc(String(s.start_time).slice(0, 5))}–${esc(String(s.end_time).slice(0, 5))})</option>`).join('')
        : '<option value="">No shifts yet — create a shift first (e.g. GENERAL)</option>';
      ['dkAssignShift', 'dkSwapShift'].forEach(id => { const sel = $id(id); if (sel) { const cur = sel.value; sel.innerHTML = opts; if (cur && activeShifts.some(x => x.id === cur)) sel.value = cur; } });
    } catch (e) { $id('dkShiftList').innerHTML = '<div class="dk-empty">' + esc(e.message || 'Unable to load shifts') + '</div>'; }
  }
  async function loadGeoAdmin() {
    const card = $id('dkGeoAdminCard'); if (card) card.classList.toggle('hidden', !(HR() && !DEMO()));
    if (!HR() || DEMO()) return;
    const c = ctx();
    try {
      const [offRes, asgRes, setRes, polRes] = await Promise.all([
        c.client.rpc('company_list_offices', { p_company: companyId() }),
        c.client.rpc('company_list_office_assignments', { p_company: companyId() }),
        c.client.rpc('company_list_geolocation_settings', { p_company: companyId() }),
        c.client.rpc('attendance_policy_get', { p_company: companyId() })
      ]);
      state.offices = Array.isArray(offRes.data) ? offRes.data : [];
      state.geoAssignments = Array.isArray(asgRes.data) ? asgRes.data : [];
      state.geoSettings = Array.isArray(setRes.data) ? setRes.data : [];
      state.policy = polRes.data || state.policy;
      renderOffices(); renderGeoSettings(); renderGeoMap(); renderPolicyText();
    } catch (e) { /* fallback older schema */ }
  }
  function renderOffices() {
    const list = $id('dkOfficeList'); if (!list) return;
    list.innerHTML = state.offices.map(o => `<div class="dk-list-row"><div><strong>${esc(o.name)}</strong> <span class="dk-muted">${o.latitude}, ${o.longitude} · office radius ${o.radius_m} m · accuracy limit ±${o.accuracy_limit_m || 150} m (max ±${o.accuracy_max_m || 250} m) · ${o.assigned_count || 0} employee(s)${o.active === false ? ' · archived' : ''}</span></div><div class="dk-row-actions"><button type="button" class="dk-btn ghost small" data-edit-office="${esc(o.id)}">Edit</button>${o.active !== false ? `<button type="button" class="dk-btn ghost small" data-archive-office="${esc(o.id)}">Archive</button>` : ''}</div></div>`).join('') || '<div class="dk-empty">No office locations yet. Add one with coordinates and radius (default 200 m).</div>';
    list.querySelectorAll('[data-edit-office]').forEach(b => b.onclick = () => {
      const o = state.offices.find(x => x.id === b.dataset.editOffice); if (!o) return;
      $id('dkOfficeId').value = o.id; $id('dkOfficeName').value = o.name; $id('dkOfficeLat').value = o.latitude; $id('dkOfficeLng').value = o.longitude; $id('dkOfficeRadius').value = o.radius_m; $id('dkOfficeAccLimit').value = o.accuracy_limit_m || 150; $id('dkOfficeAccMax').value = o.accuracy_max_m || 250; updatePinPreview(Number(o.latitude), Number(o.longitude)); if (state.map) state.map.map.panTo([Number(o.latitude), Number(o.longitude)]);
    });
    list.querySelectorAll('[data-archive-office]').forEach(b => b.onclick = async () => {
      try { const { error } = await ctx().client.rpc('company_archive_office', { p_office_id: b.dataset.archiveOffice }); if (error) throw error; toast('Office archived.'); refresh(); } catch (e) { toast(e.message, true); }
    });
    const sel = $id('dkOffAssignOffice'); if (sel) { const cur = sel.value; sel.innerHTML = state.offices.filter(o => o.active !== false).map(o => `<option value="${esc(o.id)}">${esc(o.name)} (${o.radius_m} m)</option>`).join(''); if (cur) sel.value = cur; }
    const asgList = $id('dkOfficeAssignList');
    if (asgList) {
      const officeName = (id) => (state.offices.find(o => o.id === id) || {}).name || id;
      const rows = state.geoAssignments.filter(a => (a.office_ids || []).length);
      asgList.innerHTML = rows.map(a => `<div class="dk-list-row"><div><strong>${esc(a.full_name)}</strong> <span class="dk-muted">${(a.office_ids || []).map(id => esc(officeName(id))).join(', ')}</span></div></div>`).join('') || '<div class="dk-empty">No office assignments yet.</div>';
    }
  }
  function renderGeoSettings() {
    const body = $id('dkGeoSettingsBody'); if (!body) return;
    body.innerHTML = state.geoSettings.map(g => `<tr>
      <td><input type="checkbox" data-geo-check="${esc(g.user_id)}" style="width:auto"></td>
      <td>${esc(g.full_name || g.user_id)}</td>
      <td><span class="dk-chip ${g.geolocation_required ? 'status-present' : 'status-rejected'}">${g.geolocation_required ? 'ON' : 'OFF'}</span></td>
      <td>${g.updated_at ? new Date(g.updated_at).toLocaleString('en-IN') : 'Default'}</td></tr>`).join('') || '<tr><td colspan="4" class="dk-empty">No employees.</td></tr>';
  }
  function renderGeoMap() {
    const el = $id('dkGeoMap'); if (!el) return;
    if (!window.DKMapView || !window.L) { el.innerHTML = '<div class="dk-empty">Map library unavailable.</div>'; return; }
    const offices = state.offices.filter(o => o.active !== false).map(o => ({ id: o.id, name: o.name, latitude: Number(o.latitude), longitude: Number(o.longitude), radius_m: Number(o.radius_m) }));
    if (state.map) { try { state.map.destroy(); } catch (e) {} state.map = null; }
    void el.offsetWidth;
    const center = offices.length ? { lat: offices[0].latitude, lng: offices[0].longitude } : { lat: 20.5937, lng: 78.9629 };
    try {
      state.map = window.DKMapView.create(el, {
        center, zoom: offices.length ? 15 : 5, offices: offices,
        onMapClick: (ll) => { $id('dkOfficeLat').value = ll.lat.toFixed(7); $id('dkOfficeLng').value = ll.lng.toFixed(7); updatePinPreview(ll.lat, ll.lng); toast('Picked coordinates from map: ' + ll.lat.toFixed(6) + ', ' + ll.lng.toFixed(6)); }
      });
      // Editable draggable pin for the office form coordinates (HR can adjust saved pin on map)
      const tl = Number($id('dkOfficeLat').value), tg = Number($id('dkOfficeLng').value);
      updatePinPreview(tl, tg);
      updateGeoMapUser();
    } catch (e) { el.innerHTML = '<div class="dk-empty">Map unavailable: ' + esc(e.message) + '</div>'; }
  }
  function clearPinPreview() {
    if (state.pinMarker && state.map) { try { state.map.map.removeLayer(state.pinMarker); } catch (e) {} }
    if (state.pinCircle && state.map) { try { state.map.map.removeLayer(state.pinCircle); } catch (e) {} }
    state.pinMarker = null; state.pinCircle = null;
  }
  function updatePinPreview(lat, lng) {
    if (!state.map || !window.L || !isFinite(lat) || !isFinite(lng)) { clearPinPreview(); return; }
    const L = window.L, map = state.map.map;
    const radius = Number($id('dkOfficeRadius') && $id('dkOfficeRadius').value) || 200;
    if (!state.pinMarker) {
      state.pinMarker = L.marker([lat, lng], { draggable: true, zIndexOffset: 1000 }).addTo(map).bindTooltip('Drag pin to adjust office location');
      state.pinCircle = L.circle([lat, lng], { radius, color: '#0b3a6f', weight: 2, dashArray: '4 4', fillOpacity: 0.08 }).addTo(map);
      state.pinMarker.on('dragend', (ev) => {
        const ll = ev.target.getLatLng();
        $id('dkOfficeLat').value = ll.lat.toFixed(7); $id('dkOfficeLng').value = ll.lng.toFixed(7);
        if (state.pinCircle) state.pinCircle.setLatLng(ll);
        toast('Pin moved to ' + ll.lat.toFixed(6) + ', ' + ll.lng.toFixed(6) + (($id('dkOfficeId').value) ? ' — click Save Office to update the saved pin.' : ' — click Save Office to create it.'));
      });
    } else { state.pinMarker.setLatLng([lat, lng]); if (state.pinCircle) { state.pinCircle.setLatLng([lat, lng]); state.pinCircle.setRadius(radius); } }
    map.setView([lat, lng], Math.max(map.getZoom(), officesZoom()));
  }
  function officesZoom() { return 16; }
  function updateGeoMapUser() {
    if (!state.map) return;
    const p = window.DKGeoService && window.DKGeoService.getLastPosition ? window.DKGeoService.getLastPosition() : null;
    if (p) state.map.setUserPosition({ lat: p.lat, lng: p.lng, accuracy: p.accuracy });
  }
  async function loadSuspicious() {
    const box = $id('dkSuspiciousList'); if (!box || DEMO()) return;
    box.innerHTML = '<div class="dk-empty">Loading…</div>';
    const today = new Date(); const f = new Date(today); f.setDate(f.getDate() - 29);
    try {
      const { data, error } = await ctx().client.rpc('company_suspicious_punches', { p_company: companyId(), p_from: localDate(f), p_to: localDate(today) });
      if (error) throw error;
      const rows = Array.isArray(data) ? data : [];
      box.innerHTML = rows.map(s => `<div class="dk-list-row dk-overdue"><div><strong>${esc(s.employee_name)}</strong> · ${esc(s.work_date)} <span class="dk-muted">In ${esc(timeInTz(s.clock_in_at, state.tz))} (${esc(s.clock_in_result || '—')}${s.clock_in_distance_m != null ? ', ' + Math.round(s.clock_in_distance_m) + ' m' : ''})${s.suspicious_in ? ' ⚠ ' + esc(s.suspicious_in_reason || 'flagged') : ''}${s.suspicious_out ? ' · Out ⚠ ' + esc(s.suspicious_out_reason || 'flagged') : ''}</span></div></div>`).join('') || '<div class="dk-empty">No suspicious punches in the last 30 days.</div>';
    } catch (e) { box.innerHTML = '<div class="dk-empty">' + esc(e.message || 'Unable to load suspicious punches') + '</div>'; }
  }

  /* ---------------- Refresh + public ---------------- */
  async function refresh() {
    if (!isOrg()) return;
    const box = ensureBox(); buildShell(box);
    await Promise.all([loadDay(null), loadGeoStatus(), loadStats(), loadLog(), loadRequests(), loadEmployees()]);
    if (HR()) { loadShifts(); loadGeoAdmin(); } else {
      const sc = $id('dkShiftCard'); if (sc) sc.classList.add('hidden');
      const gc = $id('dkGeoAdminCard'); if (gc) gc.classList.add('hidden');
    }
    if (state.logTab === 'calendar') loadCalendar();
    startLiveClockTick();
  }
  function focus(section) {
    let box = $id('dkAttendancePro');
    if (!box || !box._built) {
      const dash = $id('dkDashAttendanceMount');
      if (dash && dash.offsetParent !== null) mountDashboard(); else mountPage();
      box = $id('dkAttendancePro');
    }
    setTimeout(() => {
      if (!box) return;
      if (section === 'wfh') { openForm('wfh'); box.scrollIntoView({ behavior: 'smooth', block: 'start' }); }
      else if (section === 'balance') {
        const b = document.querySelector('#appTabs [data-tab="attendance"]');
        if (b && !DEMO()) b.click();
        setTimeout(() => { const el = $id('dkLeaveBalancePanel'); if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' }); }, 220);
      } else box.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 180);
  }
  if (window.DKShell && window.DKShell.register) {
    window.DKShell.register({
      afterTab(tab) {
        if (tab === 'attendance') { mountPage(); }
      }
    });
  }
  // If a preview session lands directly on dashboard/attendance before this script initialises
  document.addEventListener('DOMContentLoaded', () => {
    if (isOrg() && !window.DKDash) { /* wait for DK */ }
    if (isOrg() && $id('dashboardTab') && !$id('dashboardTab').classList.contains('hidden')) setTimeout(mountDashboard, 300);
  });
  window.DKAttendance = { refresh, focus, mountDashboard, mountPage };
})();
