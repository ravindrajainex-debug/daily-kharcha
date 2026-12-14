/* Daily Kharcha — platform tenancy + organization management UI.
   Loads after index.html. Uses window.DK for state; live Supabase RPCs when
   signed in, local fixtures in the localhost demo. No secrets here. */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const esc = (v) => window.DK.esc(String(v == null ? '' : v));
  const ctx = () => window.DK.getContext();
  const notice = (m) => window.DK.notice(m);
  const fmt = (v) => (v ? window.DK.fmtDate(v) : '—');

  const demo = {
    companies: [
      { company_id: 'c-a', company_name: 'Acme Industries', organization_code: 'ACME', admin_name: 'Aarav Sharma', admin_email: 'admin@acme.test', employee_count: 24, onboarding_status: 'active', legacy_status: 'active', registered_email: 'ops@acme.test', contact_number: '+91 90000 11111', created_at: '2026-11-18' },
      { company_id: 'c-b', company_name: 'Beta Logistics', organization_code: 'BETA', admin_name: 'Meera Iyer', admin_email: 'admin@beta.test', employee_count: 12, onboarding_status: 'pending_activation', legacy_status: 'pending', registered_email: 'ops@beta.test', contact_number: '+91 90000 22222', created_at: '2026-12-02' },
      { company_id: 'c-c', company_name: 'Gamma Pharma', organization_code: 'GAMMA', admin_name: 'Rohan Verma', admin_email: 'admin@gamma.test', employee_count: 41, onboarding_status: 'suspended', legacy_status: 'active', registered_email: 'ops@gamma.test', contact_number: '+91 90000 33333', created_at: '2026-10-09' }
    ],
    departments: [
      { id: 'd-sales', name: 'Sales', code: 'SALES' },
      { id: 'd-hr', name: 'HR', code: 'HR' },
      { id: 'd-fin', name: 'Finance', code: 'FIN' }
    ],
    designations: [
      { id: 'g-mgr', name: 'Manager', level_rank: 30 },
      { id: 'g-exec', name: 'Executive', level_rank: 70 },
      { id: 'g-hr', name: 'HR Executive', level_rank: 60 }
    ],
    employees: [
      { employee_id: 'e-1', user_id: 'u-1', full_name: 'Demo Company Owner', email: 'owner@demo.local', employee_code: 'EMP-0001', department: 'Sales', designation: 'Manager', reporting_to_user_id: null, reporting_to_name: null, employment_status: 'active' },
      { employee_id: 'e-2', user_id: 'u-2', full_name: 'Aarav Sharma', email: 'aarav@demo.local', employee_code: 'EMP-0002', department: 'Sales', designation: 'Manager', reporting_to_user_id: 'u-1', reporting_to_name: 'Demo Company Owner', employment_status: 'active' },
      { employee_id: 'e-3', user_id: 'u-3', full_name: 'Meera Iyer', email: 'meera@demo.local', employee_code: 'EMP-0003', department: 'HR', designation: 'HR Executive', reporting_to_user_id: 'u-1', reporting_to_name: 'Demo Company Owner', employment_status: 'active' },
      { employee_id: 'e-4', user_id: 'u-4', full_name: 'Sana Khan', email: 'sana@demo.local', employee_code: 'EMP-0004', department: 'Sales', designation: 'Executive', reporting_to_user_id: 'u-2', reporting_to_name: 'Aarav Sharma', employment_status: 'invited' },
      { employee_id: 'e-5', user_id: 'u-5', full_name: 'Vikram Singh', email: 'vikram@demo.local', employee_code: 'EMP-0005', department: 'Finance', designation: 'Executive', reporting_to_user_id: 'u-1', reporting_to_name: 'Demo Company Owner', employment_status: 'active' }
    ],
    workflows: [],
    approvals: [
      { id: 'ap-1', module: 'expense', amount: 4200, expense_category: 'Travel', employee_id: 'u-4', approver_role_label: 'Manager', submitted_at: '2026-12-10' },
      { id: 'ap-2', module: 'leave', employee_id: 'u-3', approver_role_label: 'HR', submitted_at: '2026-12-11' }
    ]
  };

  function state() {
    const c = ctx();
    const role = c.demoMode ? c.demoRole : (c.isAdmin ? 'founder' : String(c.membership?.role || '').replace(/^owner$/, 'company_owner'));
    return { c, role, company: c.activeCompany };
  }

  function isPlatform() {
    const s = state();
    return s.c.isAdmin || s.role === 'founder';
  }

  function canOrg() {
    const s = state();
    if (['company_owner', 'company_admin', 'hr_admin', 'founder'].includes(s.role)) return true;
    return !!(window.DKRole && window.DKRole.canManageRoles && window.DKRole.canManageRoles());
  }

  /* ------------------------------------------------------------------ */
  /* Shared styles                                                       */
  /* ------------------------------------------------------------------ */
  function injectStyles() {
    if ($('dkTenantStyles')) return;
    const style = document.createElement('style');
    style.id = 'dkTenantStyles';
    style.textContent = `
      .tenant-subtabs{display:flex;gap:8px;flex-wrap:wrap;margin:0 0 16px}
      .tenant-subtab{background:#e8eee9;color:#173b32;border:0;padding:8px 13px;border-radius:9px;font-weight:650}
      .tenant-subtab.active{background:#173b32;color:#fff}
      .tenant-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:12px;margin:14px 0}
      .tenant-card{background:#fff;border:1px solid #e3e8e3;border-radius:12px;padding:14px}
      .tenant-card small{display:block;color:#6b756e;font-size:12px;text-transform:uppercase;letter-spacing:.05em}
      .tenant-card strong{display:block;font-size:22px;margin-top:4px}
      .tenant-form{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:10px;margin:12px 0}
      .tenant-form input,.tenant-form select{padding:9px 11px;border:1px solid #d7dfd8;border-radius:9px;width:100%}
      .tenant-actions{display:flex;gap:6px;flex-wrap:wrap}
      .tenant-pill{font-size:11px;padding:3px 8px;border-radius:20px;background:#edf3ee;color:#173b32;font-weight:700;text-transform:uppercase;letter-spacing:.04em}
      .tenant-pill.active{background:#e3f5ea;color:#17613c}
      .tenant-pill.pending{background:#fff4dc;color:#8a5a00}
      .tenant-pill.suspended,.tenant-pill.deactivated,.tenant-pill.expired{background:#fdeceb;color:#a53b32}
      .org-tree{list-style:none;padding-left:18px;margin:6px 0}
      .org-tree li{margin:6px 0;padding:8px 10px;background:#fff;border:1px solid #e3e8e3;border-radius:9px}
      .org-tree .who{font-weight:650}
      .org-tree .meta{color:#6b756e;font-size:12px}
      .tenant-note{font-size:12px;color:#6b756e;margin:8px 0}
      .tenant-msg{font-size:13px;color:#17613c;min-height:18px;margin:8px 0}
      .tenant-msg.error{color:#a53b32}
    `;
    document.head.appendChild(style);
  }

  /* ------------------------------------------------------------------ */
  /* Platform administration                                             */
  /* ------------------------------------------------------------------ */
  async function loadPlatform() {
    const { c } = state();
    if (!isPlatform()) { renderMessage('platformTab', 'Platform administration is restricted to Daily Kharcha owners.'); return; }
    if (c.demoMode) return renderPlatform(demo.companies);
    try {
      const { data, error } = await c.client.rpc('platform_company_overview');
      if (error) throw error;
      renderPlatform(data || []);
    } catch (e) {
      renderMessage('platformTab', 'Company overview unavailable: ' + e.message + '. Run migrations 0001–0004 first.');
    }
  }

  function statusPill(status) {
    const s = String(status || 'pending');
    return '<span class="tenant-pill ' + esc(s) + '">' + esc(s.replace(/_/g, ' ')) + '</span>';
  }

  function renderPlatform(rows) {
    const total = rows.length;
    const active = rows.filter((r) => r.onboarding_status === 'active').length;
    const pending = rows.filter((r) => String(r.onboarding_status || '').indexOf('pending') === 0).length;
    const users = rows.reduce((n, r) => n + Number(r.employee_count || 0), 0);
    $('platformTab').innerHTML = `
      <h3>Platform Administration</h3>
      <p class="muted">Daily Kharcha owns the platform. Each row is an independent company tenant.</p>
      <div class="tenant-grid">
        <div class="tenant-card"><small>Companies</small><strong>${total}</strong></div>
        <div class="tenant-card"><small>Active</small><strong>${active}</strong></div>
        <div class="tenant-card"><small>Pending onboarding</small><strong>${pending}</strong></div>
        <div class="tenant-card"><small>Linked users</small><strong>${users}</strong></div>
      </div>
      <h4>Add company</h4>
      <div class="tenant-form">
        <input id="pcName" placeholder="Company name *" maxlength="120">
        <input id="pcCode" placeholder="Organization code (e.g. ACME)" maxlength="20">
        <input id="pcEmail" type="email" placeholder="Registered email">
        <input id="pcPhone" placeholder="Contact number">
        <input id="pcAddress" placeholder="Address">
        <button class="btn" type="button" id="pcCreate">Create company</button>
      </div>
      <p class="tenant-msg" id="pcMessage"></p>
      <h4>Companies</h4>
      <div class="table-wrap"><table><thead><tr><th>Company</th><th>Code</th><th>Admin</th><th>Employees</th><th>Status</th><th>Created</th><th>Action</th></tr></thead><tbody>
      ${rows.map((r) => `<tr data-company="${esc(r.company_id)}">
        <td><strong>${esc(r.company_name)}</strong><div class="tenant-note">${esc(r.registered_email || '—')}</div></td>
        <td>${esc(r.organization_code || '—')}</td>
        <td>${esc(r.admin_name || '—')}<div class="tenant-note">${esc(r.admin_email || '')}</div></td>
        <td>${esc(r.employee_count == null ? '—' : r.employee_count)}</td>
        <td>${statusPill(r.onboarding_status || r.status)}</td>
        <td>${fmt(r.created_at)}</td>
        <td><div class="tenant-actions">
          <button class="btn light" type="button" data-plat-invite="${esc(r.company_id)}">Invite admin</button>
          <button class="btn light" type="button" data-plat-activate="${esc(r.company_id)}">Activate</button>
          <button class="btn danger" type="button" data-plat-suspend="${esc(r.company_id)}">Suspend</button>
        </div></td>
      </tr>`).join('') || '<tr><td colspan="7" class="muted">No companies yet.</td></tr>'}
      </tbody></table></div>
      <p class="tenant-note">Invitation tokens are returned once by the backend. Send them through the platform email function — never a shared password.</p>
      <div id="dkPlatformRoles"></div>
    `;
    $('pcCreate').onclick = createCompany;
    $('platformTab').querySelectorAll('[data-plat-invite]').forEach((b) => (b.onclick = () => inviteAdmin(b.dataset.platInvite)));
    $('platformTab').querySelectorAll('[data-plat-activate]').forEach((b) => (b.onclick = () => setCompanyStatus(b.dataset.platActivate, 'active')));
    $('platformTab').querySelectorAll('[data-plat-suspend]').forEach((b) => (b.onclick = () => setCompanyStatus(b.dataset.platSuspend, 'suspended')));
    if (window.DKRole) window.DKRole.renderPlatformRoles($('platformTab'));
  }

  async function createCompany() {
    const msg = $('pcMessage');
    const name = $('pcName').value.trim();
    const code = $('pcCode').value.trim();
    const email = $('pcEmail').value.trim();
    const phone = $('pcPhone').value.trim();
    const address = $('pcAddress').value.trim();
    if (name.length < 2) { msg.textContent = 'Company name is required.'; msg.classList.add('error'); return; }
    msg.classList.remove('error'); msg.textContent = 'Creating…';
    const { c } = state();
    try {
      if (c.demoMode) {
        demo.companies.push({ company_id: 'c-' + Date.now(), company_name: name, organization_code: code.toUpperCase(), admin_name: '—', admin_email: email, employee_count: 0, onboarding_status: 'pending_onboarding', registered_email: email, contact_number: phone, created_at: new Date().toISOString() });
        renderPlatform(demo.companies);
        return;
      }
      const { data, error } = await c.client.rpc('platform_create_company', { p_company_name: name, p_org_code: code || null, p_registered_email: email || null, p_contact_number: phone || null, p_address: address || null });
      if (error) throw error;
      msg.textContent = 'Company created. Invite the Company Admin next.';
      loadPlatform();
    } catch (e) { msg.classList.add('error'); msg.textContent = e.message; }
  }

  async function inviteAdmin(companyId) {
    const email = prompt('Company Admin email address');
    if (!email) return;
    const { c } = state();
    try {
      if (c.demoMode) { notice('Demo: invitation generated for ' + email + ' (no email sent).'); return; }
      const { data, error } = await c.client.rpc('platform_invite_company_admin', { p_company: companyId, p_email: email });
      if (error) throw error;
      const link = location.origin + '/?platform_invite=' + encodeURIComponent(data.invitation_id) + '&token=' + encodeURIComponent(data.token);
      notice('Invitation created. Secure link (send via the platform email function): ' + link);
    } catch (e) { notice('Invitation failed: ' + e.message); }
  }

  async function setCompanyStatus(companyId, status) {
    if (!confirm('Set this company to ' + status.replace(/_/g, ' ') + '?')) return;
    const { c } = state();
    try {
      if (c.demoMode) {
        const row = demo.companies.find((x) => x.company_id === companyId);
        if (row) { row.onboarding_status = status; row.legacy_status = status === 'active' ? 'active' : row.legacy_status; }
        renderPlatform(demo.companies);
        notice('Demo: company status set to ' + status + '.');
        return;
      }
      const { error } = await c.client.rpc('platform_set_company_status', { p_company: companyId, p_status: status, p_reason: null });
      if (error) throw error;
      loadPlatform();
    } catch (e) { notice('Status change failed: ' + e.message); }
  }

  /* ------------------------------------------------------------------ */
  /* Organization management                                             */
  /* ------------------------------------------------------------------ */
  let orgView = 'overview';
  let orgRoles = [
    { id: 'r-mgr', label: 'Manager' }, { id: 'r-admin', label: 'Admin' },
    { id: 'r-hr', label: 'HR' }, { id: 'r-dir', label: 'Director' }
  ];
  let orgEmpCache = [];

  async function loadOrganization(view) {
    if (view) orgView = view;
    const { c, role, company } = state();
    if (!canOrg()) { renderMessage('organizationTab', 'Organization management requires a company administrator role.'); return; }
    if (!company && !c.demoMode) { renderMessage('organizationTab', 'No active company selected.'); return; }
    if (orgView === 'roles') { renderOrganization([], [], [], []); return; }

    let depts = demo.departments, desigs = demo.designations, emps = demo.employees, approvals = demo.approvals;
    if (!c.demoMode) {
      try {
        const companyId = company.id;
        const [d, g, e, a, r] = await Promise.all([
          c.client.from('company_departments').select('id,name,code,parent_department_id,active').eq('company_id', companyId).order('name'),
          c.client.from('company_designations').select('id,name,level_rank,active').eq('company_id', companyId).order('level_rank'),
          c.client.rpc('company_org_directory', { p_company: companyId }),
          c.client.from('v_pending_approvals').select('*').eq('company_id', companyId).limit(100),
          c.client.from('company_roles').select('id,label,role_key,rank').eq('company_id', companyId).eq('active', true).order('rank')
        ]);
        if (d.error) throw d.error;
        if (g.error) throw g.error;
        if (e.error) throw e.error;
        depts = d.data || [];
        desigs = g.data || [];
        emps = e.data || [];
        approvals = a.error ? [] : (a.data || []);
        if (!r.error && r.data && r.data.length) orgRoles = r.data;
      } catch (err) {
        renderMessage('organizationTab', 'Organization data unavailable: ' + err.message + '. Apply migrations 0001–0004 first.');
        return;
      }
    }
    orgEmpCache = emps;
    renderOrganization(depts, desigs, emps, approvals);
  }

  function renderMessage(id, text) {
    $(id).innerHTML = '<h3>Administration</h3><div class="statusbox">' + esc(text) + '</div>';
  }

  function renderOrganization(depts, desigs, emps, approvals) {
    const tabs = [['overview', 'Overview'], ['departments', 'Departments'], ['designations', 'Designations'], ['employees', 'Employees'], ['roles', 'Roles & permissions'], ['chart', 'Org chart'], ['approvals', 'Approvals']];
    const head = `<h3>Organization</h3><p class="muted">Company-specific structure, employees and approvals. Other companies are never visible here.</p>
      <div class="tenant-subtabs">${tabs.map(([k, l]) => `<button type="button" class="tenant-subtab${orgView === k ? ' active' : ''}" data-org-view="${k}">${l}</button>`).join('')}</div>`;
    let body = '';
    if (orgView === 'overview') body = orgOverview(depts, desigs, emps, approvals);
    else if (orgView === 'departments') body = orgDepartments(depts, emps);
    else if (orgView === 'designations') body = orgDesignations(desigs);
    else if (orgView === 'employees') body = orgEmployees(depts, desigs, emps);
    else if (orgView === 'roles') body = '<div id="dkRolesPanel">Loading roles…</div>';
    else if (orgView === 'chart') body = orgChart(emps);
    else body = orgApprovals(approvals, desigs);
    $('organizationTab').innerHTML = head + body;
    $('organizationTab').querySelectorAll('[data-org-view]').forEach((b) => (b.onclick = () => loadOrganization(b.dataset.orgView)));
    wireOrganization();
    if (orgView === 'roles' && window.DKRole) window.DKRole.renderRolesPanel();
  }

  function orgOverview(depts, desigs, emps, approvals) {
    const active = emps.filter((e) => e.employment_status === 'active').length;
    return `<div class="tenant-grid">
      <div class="tenant-card"><small>Employees</small><strong>${emps.length}</strong></div>
      <div class="tenant-card"><small>Active</small><strong>${active}</strong></div>
      <div class="tenant-card"><small>Departments</small><strong>${depts.length}</strong></div>
      <div class="tenant-card"><small>Designations</small><strong>${desigs.length}</strong></div>
      <div class="tenant-card"><small>Pending approvals</small><strong>${approvals.length}</strong></div>
    </div>
    <div class="tenant-card"><strong>Hierarchy</strong><p class="tenant-note">Every employee can report to a manager; approval levels can follow this chain. Company A and Company B never share these records.</p></div>`;
  }

  function orgDepartments(depts, emps) {
    return `<h4>Departments</h4>
      <div class="tenant-form">
        <input id="deptName" placeholder="Department name *" maxlength="120">
        <input id="deptCode" placeholder="Code (e.g. SALES)" maxlength="30">
        <select id="deptParent"><option value="">No parent</option>${depts.map((d) => `<option value="${esc(d.id)}">${esc(d.name)}</option>`).join('')}</select>
        <select id="deptManager"><option value="">No manager</option>${emps.filter((e) => e.user_id && e.employment_status === 'active').map((e) => `<option value="${esc(e.user_id)}">${esc(e.full_name)}</option>`).join('')}</select>
        <button class="btn" type="button" id="deptSave">Add department</button>
      </div>
      <p class="tenant-msg" id="deptMsg"></p>
      <div class="table-wrap"><table><thead><tr><th>Department</th><th>Code</th><th>Parent</th><th>Active</th></tr></thead><tbody>
      ${depts.map((d) => `<tr><td>${esc(d.name)}</td><td>${esc(d.code || '—')}</td><td>${esc(depts.find((x) => x.id === d.parent_department_id)?.name || '—')}</td><td>${d.active === false ? 'No' : 'Yes'}</td></tr>`).join('') || '<tr><td colspan="4" class="muted">No departments yet.</td></tr>'}
      </tbody></table></div>`;
  }

  function orgDesignations(desigs) {
    return `<h4>Designations</h4>
      <div class="tenant-form">
        <input id="desigName" placeholder="Designation name *" maxlength="120">
        <input id="desigRank" type="number" min="0" max="1000" placeholder="Rank (lower = senior)">
        <button class="btn" type="button" id="desigSave">Add designation</button>
      </div>
      <p class="tenant-msg" id="desigMsg"></p>
      <div class="table-wrap"><table><thead><tr><th>Designation</th><th>Rank</th><th>Active</th></tr></thead><tbody>
      ${desigs.map((d) => `<tr><td>${esc(d.name)}</td><td>${esc(d.level_rank)}</td><td>${d.active === false ? 'No' : 'Yes'}</td></tr>`).join('') || '<tr><td colspan="3" class="muted">No designations yet.</td></tr>'}
      </tbody></table></div>`;
  }

  function orgEmployees(depts, desigs, emps) {
    const opts = (arr, label, value) => arr.map((x) => `<option value="${esc(x[value])}">${esc(x[label])}</option>`).join('');
    return `<h4>Employees</h4>
      <div class="tenant-form">
        <input id="empName" placeholder="Full name">
        <input id="empEmail" type="email" placeholder="Official email *">
        <input id="empCode" placeholder="Employee ID">
        <select id="empDept"><option value="">Department</option>${opts(depts, 'name', 'id')}</select>
        <select id="empDesig"><option value="">Designation</option>${opts(desigs, 'name', 'id')}</select>
        <select id="empReport"><option value="">Reporting manager</option>${emps.filter((e) => e.user_id).map((e) => `<option value="${esc(e.user_id)}">${esc(e.full_name)}</option>`).join('')}</select>
        <select id="empStatus"><option value="active">Active</option><option value="invited">Invited</option><option value="inactive">Inactive</option></select>
        <button class="btn" type="button" id="empSave">Add / update employee</button>
      </div>
      <div class="row" style="gap:10px;flex-wrap:wrap;margin:10px 0">
        <input id="empCsv" type="file" accept=".csv,text/csv">
        <button class="btn light" type="button" id="empImport">Import CSV</button>
        <span class="tenant-note">Columns: full_name,email,employee_code,department,designation,reporting_email,status</span>
      </div>
      <p class="tenant-msg" id="empMsg"></p>
      <div class="table-wrap"><table><thead><tr><th>Employee</th><th>Email</th><th>ID</th><th>Department</th><th>Designation</th><th>Reports to</th><th>Status</th></tr></thead><tbody>
      ${emps.map((e) => `<tr><td>${esc(e.full_name || '—')}</td><td>${esc(e.email)}</td><td>${esc(e.employee_code || '—')}</td><td>${esc(e.department || '—')}</td><td>${esc(e.designation || '—')}</td><td>${esc(e.reporting_to_name || '—')}</td><td>${esc(e.employment_status)}</td></tr>`).join('') || '<tr><td colspan="7" class="muted">No employees yet.</td></tr>'}
      </tbody></table></div>`;
  }

  function orgChart(emps) {
    const byUser = new Map(emps.filter((e) => e.user_id).map((e) => [e.user_id, e]));
    const children = new Map();
    for (const e of emps) {
      const parent = e.reporting_to_user_id && byUser.has(e.reporting_to_user_id) ? e.reporting_to_user_id : '';
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent).push(e);
    }
    const branch = (key) => {
      const list = children.get(key) || [];
      if (!list.length) return '';
      return '<ul class="org-tree">' + list.map((e) => `<li><div class="who">${esc(e.full_name || e.email)}</div><div class="meta">${esc(e.designation || '—')} · ${esc(e.department || '—')} · ${esc(e.employment_status)}</div>${branch(e.user_id)}</li>`).join('') + '</ul>';
    };
    const roots = children.get('') || [];
    return `<h4>Organization chart</h4>${roots.length ? '<ul class="org-tree">' + roots.map((e) => `<li><div class="who">${esc(e.full_name || e.email)}</div><div class="meta">${esc(e.designation || '—')} · ${esc(e.department || '—')}</div>${branch(e.user_id)}</li>`).join('') + '</ul>' : '<p class="muted">No reporting hierarchy yet.</p>'}`;
  }

  function orgApprovals(approvals) {
    return `<h4>Approval workflow</h4>
      <p class="tenant-note">Each company configures its own levels. Lower rank number = higher authority. Approvers cannot approve their own requests.</p>
      <div class="tenant-form">
        <select id="wfLevel1"><option value="">Level 1 role</option>${roleOptions()}</select>
        <select id="wfLevel2"><option value="">Level 2 role</option>${roleOptions()}</select>
        <input id="wfLimit" type="number" min="0" step="1" placeholder="Amount limit (optional)">
        <button class="btn" type="button" id="wfSave">Save workflow</button>
      </div>
      <p class="tenant-msg" id="wfMsg"></p>
      <h4>Pending approvals</h4>
      <div class="table-wrap"><table><thead><tr><th>Type</th><th>Employee</th><th>Amount</th><th>Current approver</th><th>Submitted</th><th>Action</th></tr></thead><tbody>
      ${approvals.map((a) => `<tr><td>${esc(a.module)}</td><td>${esc(employeeName(a.employee_id))}</td><td>${a.amount == null ? '—' : '₹' + Number(a.amount).toLocaleString('en-IN')}</td><td>${esc(a.approver_role_label || '—')}</td><td>${fmt(a.submitted_at)}</td><td><div class="tenant-actions"><button class="btn" type="button" data-approve="${esc(a.id)}">Approve</button><button class="btn danger" type="button" data-return="${esc(a.id)}">Return</button></div></td></tr>`).join('') || '<tr><td colspan="6" class="muted">No pending approvals.</td></tr>'}
      </tbody></table></div>`;
  }

  function employeeName(id) {
    const e = demo.employees.find((x) => x.user_id === id || x.employee_id === id)
      || orgEmpCache.find((x) => x.user_id === id || x.employee_id === id);
    return e ? (e.full_name || e.email) : String(id || '').slice(0, 8);
  }

  function roleOptions() {
    return orgRoles.map((r) => `<option value="${esc(r.id)}">${esc(r.label || r.role_key)}</option>`).join('');
  }

  function wireOrganization() {
    if ($('deptSave')) $('deptSave').onclick = saveDepartment;
    if ($('desigSave')) $('desigSave').onclick = saveDesignation;
    if ($('empSave')) $('empSave').onclick = saveEmployee;
    if ($('empImport')) $('empImport').onclick = importEmployees;
    if ($('wfSave')) $('wfSave').onclick = saveWorkflow;
    const section = $('organizationTab');
    section.querySelectorAll('[data-approve]').forEach((b) => (b.onclick = () => review(b.dataset.approve, 'approve')));
    section.querySelectorAll('[data-return]').forEach((b) => (b.onclick = () => review(b.dataset.return, 'return')));
  }

  async function saveDepartment() {
    const msg = $('deptMsg');
    const { c, company } = state();
    const name = $('deptName').value.trim();
    if (name.length < 2) { msg.textContent = 'Department name is required.'; msg.classList.add('error'); return; }
    msg.classList.remove('error'); msg.textContent = 'Saving…';
    try {
      if (c.demoMode) {
        demo.departments.push({ id: 'd-' + Date.now(), name, code: $('deptCode').value.trim(), parent_department_id: $('deptParent').value || null, active: true });
        loadOrganization('departments'); return;
      }
      const { error } = await c.client.rpc('company_save_department', { p_company: company.id, p_id: null, p_name: name, p_code: $('deptCode').value.trim() || null, p_parent: $('deptParent').value || null, p_manager: $('deptManager').value || null, p_active: true });
      if (error) throw error;
      loadOrganization('departments');
    } catch (e) { msg.classList.add('error'); msg.textContent = e.message; }
  }

  async function saveDesignation() {
    const msg = $('desigMsg');
    const { c, company } = state();
    const name = $('desigName').value.trim();
    if (name.length < 2) { msg.textContent = 'Designation name is required.'; msg.classList.add('error'); return; }
    msg.classList.remove('error'); msg.textContent = 'Saving…';
    try {
      if (c.demoMode) {
        demo.designations.push({ id: 'g-' + Date.now(), name, level_rank: Number($('desigRank').value || 100), active: true });
        loadOrganization('designations'); return;
      }
      const { error } = await c.client.rpc('company_save_designation', { p_company: company.id, p_id: null, p_name: name, p_level_rank: Number($('desigRank').value || 100), p_active: true });
      if (error) throw error;
      loadOrganization('designations');
    } catch (e) { msg.classList.add('error'); msg.textContent = e.message; }
  }

  async function saveEmployee() {
    const msg = $('empMsg');
    const { c, company } = state();
    const email = $('empEmail').value.trim();
    if (!email) { msg.textContent = 'Employee email is required.'; msg.classList.add('error'); return; }
    msg.classList.remove('error'); msg.textContent = 'Saving…';
    try {
      if (c.demoMode) {
        const existing = demo.employees.find((x) => x.email.toLowerCase() === email.toLowerCase());
        const patch = { full_name: $('empName').value.trim() || existing?.full_name, email, employee_code: $('empCode').value.trim() || existing?.employee_code, employment_status: $('empStatus').value, department: demo.departments.find((d) => d.id === $('empDept').value)?.name || '—', designation: demo.designations.find((d) => d.id === $('empDesig').value)?.name || '—', reporting_to_user_id: $('empReport').value || null, reporting_to_name: demo.employees.find((e) => e.user_id === $('empReport').value)?.full_name || null };
        if (existing) Object.assign(existing, patch);
        else demo.employees.push(Object.assign({ employee_id: 'e-' + Date.now(), user_id: 'u-' + Date.now(), employee_code: 'EMP-' + String(demo.employees.length + 1).padStart(4, '0') }, patch));
        loadOrganization('employees'); return;
      }
      const { error } = await c.client.rpc('company_save_employee', { p_company: company.id, p_id: null, p_email: email, p_full_name: $('empName').value.trim() || null, p_employee_code: $('empCode').value.trim() || null, p_department: $('empDept').value || null, p_designation: $('empDesig').value || null, p_team: null, p_reporting_to: $('empReport').value || null, p_team_lead: null, p_joining_date: null, p_status: $('empStatus').value });
      if (error) throw error;
      loadOrganization('employees');
    } catch (e) { msg.classList.add('error'); msg.textContent = e.message; }
  }

  function parseCsv(text) {
    const lines = text.split(/\r?\n/).filter((l) => l.trim());
    if (!lines.length) return [];
    const headers = lines.shift().split(',').map((h) => h.trim().toLowerCase().replace(/\s+/g, '_'));
    return lines.map((line) => {
      const cells = line.split(',');
      const row = {};
      headers.forEach((h, i) => { row[h] = (cells[i] || '').trim(); });
      return row;
    });
  }

  async function importEmployees() {
    const msg = $('empMsg');
    const file = $('empCsv').files[0];
    if (!file) { msg.textContent = 'Choose a CSV file first.'; msg.classList.add('error'); return; }
    const { c, company } = state();
    try {
      const rows = parseCsv(await file.text());
      if (c.demoMode) {
        for (const r of rows) {
          if (!r.email) continue;
          const existing = demo.employees.find((x) => x.email.toLowerCase() === r.email.toLowerCase());
          if (existing) Object.assign(existing, { full_name: r.full_name || existing.full_name, employment_status: r.status || existing.employment_status, department: r.department || existing.department, designation: r.designation || existing.designation });
          else demo.employees.push({ employee_id: 'e-' + Date.now() + Math.random(), user_id: 'u-' + Date.now() + Math.random(), full_name: r.full_name || r.email, email: r.email, employee_code: r.employee_code || '', employment_status: r.status || 'invited', department: r.department || '—', designation: r.designation || '—', reporting_to_user_id: null, reporting_to_name: r.reporting_email || null });
        }
        notice('Demo: imported ' + rows.length + ' row(s).');
        loadOrganization('employees'); return;
      }
      const { data, error } = await c.client.rpc('company_employee_import', { p_company: company.id, p_rows: rows });
      if (error) throw error;
      msg.textContent = 'Imported ' + data.imported + ' row(s), ' + data.failed + ' failed.';
      if (data.errors && data.errors.length) msg.textContent += ' ' + JSON.stringify(data.errors.slice(0, 3));
      loadOrganization('employees');
    } catch (e) { msg.classList.add('error'); msg.textContent = e.message; }
  }

  async function saveWorkflow() {
    const msg = $('wfMsg');
    const { c, company } = state();
    const level1 = $('wfLevel1').value, level2 = $('wfLevel2').value;
    if (!level1) { msg.textContent = 'Choose at least one approval role.'; msg.classList.add('error'); return; }
    msg.classList.remove('error'); msg.textContent = 'Saving…';
    try {
      if (c.demoMode) {
        demo.savedWorkflow = [level1, level2].filter(Boolean);
        msg.textContent = 'Demo workflow saved with ' + demo.savedWorkflow.length + ' level(s).';
        return;
      }
      const levels = [{ role_id: level1 }];
      if (level2) levels.push({ role_id: level2 });
      const { error } = await c.client.rpc('configure_approval_workflow', { p_company: company.id, p_module: 'expense', p_levels: levels, p_name: 'Default', p_require_accounts: true, p_min_amount: null, p_max_amount: $('wfLimit').value ? Number($('wfLimit').value) : null });
      if (error) throw error;
      msg.textContent = 'Expense approval workflow saved.';
    } catch (e) { msg.classList.add('error'); msg.textContent = e.message; }
  }

  async function review(requestId, action) {
    const remarks = action === 'return' ? prompt('Reason for returning (required)') : null;
    if (action === 'return' && !remarks) return;
    if (!confirm(action === 'approve' ? 'Approve this request?' : 'Return this request for correction?')) return;
    const { c } = state();
    try {
      if (c.demoMode) {
        demo.approvals = demo.approvals.filter((a) => a.id !== requestId);
        renderOrganization(demo.departments, demo.designations, demo.employees, demo.approvals);
        notice('Demo: request ' + action + 'd.');
        return;
      }
      const { error } = await c.client.rpc('review_approval', { p_request_id: requestId, p_action: action, p_remarks: remarks });
      if (error) throw error;
      loadOrganization('approvals');
    } catch (e) { notice('Review failed: ' + e.message); }
  }

  /* ------------------------------------------------------------------ */
  window.DKTenant = {
    show(tab) {
      injectStyles();
      if (tab === 'platform') loadPlatform();
      else if (tab === 'organization') loadOrganization();
    }
  };

  // The preview flow may open these tabs before this file loads.
  try {
    if (!$('appView').classList.contains('hidden')) {
      const active = document.querySelector('#appTabs .tab.active');
      if (active && ['organization', 'platform'].includes(active.dataset.tab)) {
        window.DKTenant.show(active.dataset.tab);
      }
    }
  } catch (e) { /* first paint only */ }
})();
