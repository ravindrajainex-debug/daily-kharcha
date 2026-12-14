/* Daily Kharcha — role engine v2 frontend.
   Organization switching, scoped permission checks, role/permission management
   and platform-role assignment. All authorization decisions are re-checked by
   the database RPCs; this file only decides what to show and what to call. */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const esc = (v) => window.DK.esc(String(v == null ? '' : v));
  const ctx = () => window.DK.getContext();
  const notice = (m) => window.DK.notice(m);

  const SCOPE_RANK = { own: 1, team: 2, department: 3, organization: 4, platform: 5 };
  const ORG_ROLE_KEYS = [
    'owner', 'admin', 'hr', 'finance_admin', 'director', 'department_head',
    'managing_director', 'vice_president', 'senior_manager', 'team_leader',
    'manager', 'deputy_manager', 'associate', 'viewer'
  ];
  const PLATFORM_ROLES = [
    ['', 'No platform access'], ['owner', 'Owner'], ['super_admin', 'Super Admin'],
    ['platform_admin', 'Platform Admin'], ['customer_support', 'Customer Support'],
    ['security_auditor', 'Security Auditor'], ['developer', 'Developer'],
    ['finance_admin', 'Finance Admin']
  ];

  const PERMISSION_LABELS = {
    'organization.view': 'View organization', 'organization.update': 'Update organization',
    'employee.view': 'View employees', 'employee.create': 'Add employees',
    'employee.update': 'Update employees', 'employee.deactivate': 'Deactivate employees',
    'employee.delete': 'Remove employees', 'department.manage': 'Manage departments',
    'hierarchy.manage': 'Manage reporting hierarchy', 'invitation.create': 'Invite employees',
    'expense.create': 'Create expenses', 'expense.view': 'View expenses',
    'expense.approve': 'Approve expenses', 'expense.reject': 'Reject expenses',
    'leave.approve': 'Approve leave', 'salary.view': 'View salary',
    'salary.manage': 'Manage salary', 'report.view': 'View reports',
    'report.export': 'Export reports', 'reports.export': 'Export reports (legacy)',
    'role.manage': 'Manage roles and permissions', 'settings.manage': 'Manage company settings',
    'itc.review': 'Review GST ITC', 'notification.manage': 'Manage notifications'
  };

  /* ------------------------------------------------------------------ */
  /* Demo fixtures                                                       */
  /* ------------------------------------------------------------------ */
  const demoPerms = () => {
    const all = ['organization.view', 'organization.update', 'employee.view', 'employee.create',
      'employee.update', 'employee.deactivate', 'employee.delete', 'department.manage',
      'hierarchy.manage', 'invitation.create', 'expense.create', 'expense.view',
      'expense.approve', 'expense.reject', 'leave.approve', 'salary.view', 'salary.manage',
      'report.view', 'report.export', 'role.manage', 'settings.manage', 'itc.review',
      'notification.manage'];
    return all.map((k) => ({ key: k, scope: 'organization' }));
  };
  const demoRolePerms = {
    owner: demoPerms(),
    admin: demoPerms(),
    hr: ['organization.view', 'employee.view', 'invitation.create', 'report.view', 'report.export',
      'expense.approve', 'leave.approve', 'notification.manage']
      .map((k) => ({ key: k, scope: 'organization' })),
    finance_admin: ['organization.view', 'employee.view', 'expense.create', 'expense.view',
      'expense.approve', 'expense.reject', 'salary.view', 'salary.manage', 'report.view',
      'report.export', 'itc.review']
      .map((k) => ({ key: k, scope: k === 'expense.create' ? 'own' : 'organization' })),
    department_head: ['organization.view', 'employee.view', 'expense.create', 'expense.view',
      'expense.approve', 'expense.reject', 'leave.approve', 'report.view']
      .map((k) => ({ key: k, scope: k === 'expense.create' ? 'own' : 'department' })),
    manager: ['employee.view', 'expense.create', 'expense.view', 'expense.approve',
      'expense.reject', 'leave.approve', 'report.view']
      .map((k) => ({ key: k, scope: k === 'expense.create' ? 'own' : 'team' })),
    team_leader: ['employee.view', 'expense.create', 'expense.view', 'expense.approve',
      'expense.reject', 'leave.approve', 'report.view']
      .map((k) => ({ key: k, scope: k === 'expense.create' ? 'own' : 'team' })),
    director: ['organization.view', 'employee.view', 'expense.create', 'expense.view',
      'expense.approve', 'expense.reject', 'leave.approve', 'report.view']
      .map((k) => ({ key: k, scope: k === 'expense.create' ? 'own' : 'organization' })),
    associate: ['organization.view', 'expense.create', 'expense.view', 'report.view']
      .map((k) => ({ key: k, scope: 'own' })),
    employee: ['organization.view', 'expense.create', 'expense.view', 'report.view']
      .map((k) => ({ key: k, scope: 'own' })),
    viewer: ['organization.view', 'employee.view', 'expense.view', 'report.view', 'salary.view']
      .map((k) => ({ key: k, scope: 'organization' }))
  };
  const demoRoleRows = () => ORG_ROLE_KEYS.map((key, i) => ({
    id: 'dr-' + key,
    role_key: key,
    label: ({ owner: 'Company Owner', admin: 'Company Admin', hr: 'HR Admin',
      finance_admin: 'Finance Admin', department_head: 'Department Head',
      team_leader: 'Team Leader', associate: 'Employee', manager: 'Manager',
      viewer: 'Viewer' })[key] || key.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()),
    rank: [0, 10, 20, 25, 30, 35, 40, 50, 60, 65, 70, 80, 90, 95][i],
    is_system: true,
    permissions: demoRolePerms[key] || []
  }));
  let demoRoles = demoRoleRows();
  let demoMembers = [
    { user_id: 'u-1', full_name: 'Demo Company Owner', email: 'owner@demo.local', role: 'owner' },
    { user_id: 'u-2', full_name: 'Aarav Sharma', email: 'aarav@demo.local', role: 'admin' },
    { user_id: 'u-3', full_name: 'Meera Iyer', email: 'meera@demo.local', role: 'hr' },
    { user_id: 'u-4', full_name: 'Sana Khan', email: 'sana@demo.local', role: 'associate' },
    { user_id: 'u-5', full_name: 'Vikram Singh', email: 'vikram@demo.local', role: 'finance_admin' }
  ];

  /* ------------------------------------------------------------------ */
  /* Session context                                                     */
  /* ------------------------------------------------------------------ */
  let roleCtx = null;         // {role_key, role_label, role_rank, permissions:[{key,scope}], platform_role}
  let orgMemberships = [];
  let currentMembership = null;

  const LEGACY_PERMS = {
    company_owner: demoPerms(),
    company_admin: demoPerms(),
    owner: demoPerms(),
    admin: demoPerms(),
    hr_admin: demoRolePerms.hr,
    employee: demoRolePerms.associate,
    manager: demoRolePerms.manager
  };

  function legacyContext(membership, profile) {
    const role = String(membership && membership.role || '').toLowerCase().replace(/^owner$/, 'company_owner');
    const perms = LEGACY_PERMS[role] || [];
    return {
      role_key: role, role_label: role.replace(/_/g, ' '),
      role_rank: null, permissions: perms,
      platform_role: profile && profile.platform_role || null
    };
  }

  async function loadContext() {
    const c = ctx();
    if (c.demoMode) {
      const demoMap = { company_owner: 'owner', company_admin: 'admin', hr_admin: 'hr' };
      const role = c.demoRole === 'founder' ? 'owner' : (demoMap[c.demoRole] || c.demoRole);
      roleCtx = {
        role_key: role,
        role_label: (demoRoles.find((r) => r.role_key === role) || {}).label || role,
        role_rank: (demoRoles.find((r) => r.role_key === role) || {}).rank,
        permissions: demoRolePerms[role] || [],
        platform_role: c.demoRole === 'founder' ? 'owner' : null
      };
      return roleCtx;
    }
    if (!c.client || !c.activeCompany || !c.membership) {
      roleCtx = legacyContext(c.membership, c.profile);
      return roleCtx;
    }
    try {
      const { data, error } = await c.client.rpc('my_role_context', { p_company: c.activeCompany.id });
      if (error) throw error;
      roleCtx = data;
    } catch (e) {
      // Migrations not applied yet: fall back to the legacy role map.
      roleCtx = legacyContext(c.membership, c.profile);
      roleCtx.degraded = true;
      roleCtx.error = e.message;
    }
    return roleCtx;
  }

  function can(key, minScope) {
    if (!roleCtx) return false;
    const needed = SCOPE_RANK[minScope || 'own'] || 1;
    const hit = (roleCtx.permissions || []).find((p) => p.key === key);
    if (!hit) return false;
    return (SCOPE_RANK[hit.scope] || 1) >= needed;
  }

  function canManageRoles() {
    return can('role.manage', 'organization') || can('settings.manage', 'organization');
  }

  function canManagePlatform() {
    const c = ctx();
    if (c.demoMode) return c.demoRole === 'founder';
    const p = c.profile || {};
    if (p.platform_role === 'owner') return true;
    if (!p.platform_role && p.is_platform_admin) return true;
    return false;
  }

  /* ------------------------------------------------------------------ */
  /* Organization chooser (multiple memberships)                         */
  /* ------------------------------------------------------------------ */
  function chooseOrganization(memberships) {
    return new Promise(async (resolve) => {
      if (!memberships || !memberships.length) { resolve(null); return; }
      if (memberships.length === 1) { resolve(memberships[0]); return; }
      const c = ctx();
      let names = {};
      try {
        const ids = memberships.map((m) => m.company_id);
        const { data } = await c.client.from('companies').select('id,company_name,status').in('id', ids);
        for (const row of data || []) names[row.id] = row;
      } catch (e) { /* names are cosmetic; the choice is validated server-side */ }

      const overlay = document.createElement('div');
      overlay.id = 'dkOrgChooser';
      overlay.style.cssText = 'position:fixed;inset:0;background:rgba(15,32,26,.55);display:flex;align-items:center;justify-content:center;z-index:9999;padding:18px';
      overlay.innerHTML = `
        <div style="background:#fff;border-radius:16px;max-width:520px;width:100%;padding:22px;box-shadow:0 20px 60px rgba(0,0,0,.25)">
          <h2 style="margin:0 0 6px;color:#173b32">Choose your organization</h2>
          <p class="muted" style="margin:0 0 14px">Your account belongs to more than one organization. Pick the workspace to open.</p>
          <div id="dkOrgChooserList"></div>
        </div>`;
      document.body.appendChild(overlay);
      const list = overlay.querySelector('#dkOrgChooserList');
      for (const m of memberships) {
        const info = names[m.company_id] || {};
        const suspended = String(info.status || '').toLowerCase() !== 'active' && info.status;
        const button = document.createElement('button');
        button.type = 'button';
        button.disabled = !!suspended;
        button.style.cssText = 'display:block;width:100%;text-align:left;margin:0 0 8px;padding:12px 14px;border:1px solid #d7dfd8;border-radius:10px;background:#f8faf8;font:inherit;cursor:pointer';
        button.innerHTML = `<strong>${esc(info.company_name || m.company_name || m.company_id)}</strong>
          <div style="color:#6b756e;font-size:12px;margin-top:2px">${esc(m.role || m.role_key || 'member')}${suspended ? ' · ' + esc(String(info.status)) : ''}</div>`;
        button.onclick = () => {
          sessionStorage.setItem('dk.activeCompany', m.company_id);
          overlay.remove();
          resolve(m);
        };
        list.appendChild(button);
      }
    });
  }

  /* ------------------------------------------------------------------ */
  /* Organization switcher                                               */
  /* ------------------------------------------------------------------ */
  function renderOrgSwitcher(memberships) {
    const c = ctx();
    const existing = $('dkOrgSwitcher');
    if (existing) existing.remove();
    if (c.demoMode || !memberships || memberships.length < 2) return;
    const select = document.createElement('select');
    select.id = 'dkOrgSwitcher';
    select.className = 'btn outline';
    select.setAttribute('aria-label', 'Switch organization');
    select.title = 'Switch organization';
    for (const m of memberships) {
      const option = document.createElement('option');
      option.value = m.company_id;
      option.textContent = m.company_name || m.company_id;
      select.appendChild(option);
    }
    select.value = c.activeCompany && c.activeCompany.id || '';
    select.onchange = () => {
      sessionStorage.setItem('dk.activeCompany', select.value);
      location.reload();
    };
    const actions = document.querySelector('.header-actions');
    if (actions) actions.insertBefore(select, actions.querySelector('.profile-menu') || null);
  }

  /* ------------------------------------------------------------------ */
  /* Role / permission management panel                                  */
  /* ------------------------------------------------------------------ */
  let panelState = { roles: [], grants: [], permissions: [], members: [], selected: null, msg: '' };
  let panelLoading = false;

  function roleScope(roleKey) {
    if (roleKey === 'associate' || roleKey === 'employee') return 'own';
    if (['manager', 'deputy_manager', 'team_leader'].includes(roleKey)) return 'team';
    if (roleKey === 'department_head') return 'department';
    return 'organization';
  }

  async function roleData() {
    const c = ctx();
    if (c.demoMode) {
      panelState.roles = demoRoles;
      panelState.permissions = Object.keys(PERMISSION_LABELS).map((k) => ({ permission_key: k, label: PERMISSION_LABELS[k] }));
      panelState.members = demoMembers;
      panelState.grants = demoRoles.flatMap((r) => (r.permissions || []).map((p) => ({ role_id: r.id, permission_key: p.key, scope_level: p.scope })));
      return;
    }
    const company = c.activeCompany;
    if (!company) throw new Error('No active company selected.');
    const [roles, perms, grants, dir, mem] = await Promise.all([
      c.client.from('company_roles').select('id,role_key,label,rank,is_system,approval_authority,permissions').eq('company_id', company.id).order('rank'),
      c.client.from('permissions').select('permission_key,label,scope').eq('scope', 'company').order('permission_key'),
      c.client.from('company_role_permissions').select('role_id,permission_key,scope_level'),
      c.client.rpc('company_org_directory', { p_company: company.id }),
      c.client.from('company_memberships').select('user_id,role,status').eq('company_id', company.id)
    ]);
    if (roles.error) throw roles.error;
    if (perms.error) throw perms.error;
    if (grants.error) throw grants.error;
    const roleIds = new Set((roles.data || []).map((r) => r.id));
    panelState.roles = roles.data || [];
    panelState.permissions = (perms.data || []).map((p) => ({
      permission_key: p.permission_key,
      label: PERMISSION_LABELS[p.permission_key] || p.label || p.permission_key
    }));
    panelState.grants = (grants.data || []).filter((g) => roleIds.has(g.role_id));
    if (!mem.error && mem.data) {
      const byUser = new Map((dir.data || []).map((e) => [e.user_id, e]));
      panelState.members = mem.data.map((m) => {
        const e = byUser.get(m.user_id) || {};
        return { user_id: m.user_id, full_name: e.full_name, email: e.email, role: m.role, status: m.status };
      });
    } else {
      panelState.members = (dir.data || []).map((e) => ({ user_id: e.user_id, full_name: e.full_name, email: e.email, role: '', status: e.employment_status }));
    }
  }

  function roleLabelFor(roleKey) {
    const hit = panelState.roles.find((r) => r.role_key === roleKey || r.id === roleKey);
    return hit ? hit.label : roleKey;
  }

  async function renderRolesPanel() {
    const host = $('dkRolesPanel') || $('organizationTab');
    if (!host) return;
    const c = ctx();
    if (panelLoading) { host.querySelector('#dkRolesPanel') && (host.querySelector('#dkRolesPanel').textContent = 'Loading roles…'); return; }
    panelLoading = true;
    try {
      await roleData();
    } catch (e) {
      host.innerHTML = `<h3>Roles &amp; permissions</h3><div class="statusbox">${esc(e.message)}${c.demoMode ? '' : ' Run migrations 0001–0005 first.'}</div>`;
      panelLoading = false;
      return;
    }
    panelLoading = false;
    if (!panelState.selected || !panelState.roles.some((r) => r.id === panelState.selected)) {
      panelState.selected = (panelState.roles[0] || {}).id || null;
    }
    drawRolesPanel();
  }

  function drawRolesPanel() {
    const host = $('dkRolesPanel') || $('organizationTab');
    if (!host) return;
    const readonly = !canManageRoles();
    const selected = panelState.roles.find((r) => r.id === panelState.selected) || panelState.roles[0] || null;
    const grants = selected ? panelState.grants.filter((g) => g.role_id === selected.id) : [];
    const scopeOf = (key) => {
      const g = grants.find((x) => x.permission_key === key);
      return g ? g.scope_level : '';
    };
    const permissionRows = panelState.permissions.map((p) => {
      const scope = scopeOf(p.permission_key);
      return `<label style="display:flex;align-items:center;gap:8px;padding:6px 8px;border:1px solid #e3e8e3;border-radius:8px;background:#fff">
        <input type="checkbox" data-dk-perm="${esc(p.permission_key)}" ${scope ? 'checked' : ''} ${readonly ? 'disabled' : ''}>
        <span style="flex:1;font-size:13px">${esc(p.label)}</span>
        <select data-dk-scope="${esc(p.permission_key)}" ${readonly ? 'disabled' : ''} style="font-size:12px;padding:4px 6px;border:1px solid #d7dfd8;border-radius:6px">
          <option value="own" ${scope === 'own' ? 'selected' : ''}>Own</option>
          <option value="team" ${scope === 'team' ? 'selected' : ''}>Team</option>
          <option value="department" ${scope === 'department' ? 'selected' : ''}>Department</option>
          <option value="organization" ${scope === 'organization' ? 'selected' : ''}>Organization</option>
        </select>
      </label>`;
    }).join('');

    const memberRows = panelState.members.map((m, i) => {
      const current = panelState.roles.find((r) => r.role_key === m.role || r.id === m.role);
      return `<tr>
        <td>${esc(m.full_name || m.email || m.user_id)}<div class="tenant-note">${esc(m.email || '')}</div></td>
        <td>${esc(m.status || '—')}</td>
        <td><select data-dk-member="${esc(m.user_id)}" ${readonly ? 'disabled' : ''}>
          ${panelState.roles.map((r) => `<option value="${esc(r.id)}" ${current && current.id === r.id ? 'selected' : ''}>${esc(r.label)}</option>`).join('')}
        </select></td>
        <td><button class="btn light" type="button" data-dk-assign="${esc(m.user_id)}" ${readonly ? 'disabled' : ''}>Assign</button></td>
      </tr>`;
    }).join('');

    host.innerHTML = `
      <h3>Roles &amp; permissions</h3>
      <p class="muted">Each organization defines its own roles. Lower rank = higher authority. Permissions are scoped to own records, team, department or the whole organization. All checks run again in the database.</p>
      ${roleCtx && roleCtx.degraded ? `<div class="statusbox">Role context is running in legacy mode: ${esc(roleCtx.error || '')}. Apply migration 0005 to enable scoped permissions.</div>` : ''}
      <div class="tenant-subtabs">
        <select id="dkRoleSelect" aria-label="Role">
          ${panelState.roles.map((r) => `<option value="${esc(r.id)}" ${selected && r.id === selected.id ? 'selected' : ''}>${esc(r.label)} · rank ${esc(r.rank)}${r.is_system ? ' · system' : ''}</option>`).join('')}
        </select>
        ${selected && !selected.is_system && !readonly ? `<button class="btn danger" type="button" id="dkRoleDelete">Delete role</button>` : ''}
      </div>
      <div class="tenant-card" style="margin-bottom:14px">
        <strong>${selected ? esc(selected.label) : 'No roles'}</strong>
        <div class="tenant-note">Key: ${selected ? esc(selected.role_key) : '—'} · Rank: ${selected ? esc(selected.rank) : '—'}</div>
      </div>
      <h4>Permissions</h4>
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:8px">${permissionRows || '<p class="muted">No permissions loaded.</p>'}</div>
      ${readonly ? '<p class="tenant-note">You can view but not change roles. Requires role.manage.</p>' : '<p class="tenant-msg" id="dkRoleMsg"></p><button class="btn" type="button" id="dkRoleSavePermissions">Save permissions</button>'}
      <h4 style="margin-top:22px">Add a custom role</h4>
      <div class="tenant-form">
        <input id="dkNewRoleLabel" placeholder="Role name (e.g. Regional Manager)" maxlength="80" ${readonly ? 'disabled' : ''}>
        <input id="dkNewRoleKey" placeholder="key (regional_manager)" maxlength="41" ${readonly ? 'disabled' : ''}>
        <input id="dkNewRoleRank" type="number" min="0" max="1000" placeholder="Rank (lower = senior)" ${readonly ? 'disabled' : ''}>
        <button class="btn" type="button" id="dkRoleCreate" ${readonly ? 'disabled' : ''}>Create role</button>
      </div>
      <p class="tenant-msg" id="dkRoleCreateMsg"></p>
      <h4 style="margin-top:22px">Member roles</h4>
      <div class="table-wrap"><table><thead><tr><th>Member</th><th>Status</th><th>Role</th><th>Action</th></tr></thead><tbody>
      ${memberRows || '<tr><td colspan="4" class="muted">No members.</td></tr>'}
      </tbody></table></div>`;

    const select = $('dkRoleSelect');
    if (select) select.onchange = () => { panelState.selected = select.value; drawRolesPanel(); };
    if ($('dkRoleSavePermissions')) $('dkRoleSavePermissions').onclick = savePermissions;
    if ($('dkRoleCreate')) $('dkRoleCreate').onclick = createRole;
    if ($('dkRoleDelete')) $('dkRoleDelete').onclick = deleteRole;
    host.querySelectorAll('[data-dk-assign]').forEach((b) => (b.onclick = () => assignMember(b.dataset.dkAssign)));
    const createLabel = $('dkNewRoleLabel');
    if (createLabel) createLabel.oninput = () => {
      const key = $('dkNewRoleKey');
      if (key && !key.dataset.touched) key.value = createLabel.value.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40);
    };
    const keyInput = $('dkNewRoleKey');
    if (keyInput) keyInput.oninput = () => { keyInput.dataset.touched = '1'; };
  }

  async function savePermissions() {
    const msg = $('dkRoleMsg');
    const c = ctx();
    const role = panelState.roles.find((r) => r.id === panelState.selected);
    if (!role) return;
    const perms = [];
    for (const box of document.querySelectorAll('[data-dk-perm]')) {
      if (!box.checked) continue;
      const select = document.querySelector('[data-dk-scope="' + box.dataset.dkPerm + '"]');
      perms.push({ key: box.dataset.dkPerm, scope: select ? select.value : 'organization' });
    }
    msg.classList.remove('error'); msg.textContent = 'Saving…';
    try {
      if (c.demoMode) {
        role.permissions = perms;
        notice('Permissions saved (demo).');
        await roleData();
        drawRolesPanel();
        return;
      }
      const company = c.activeCompany;
      const { error } = await c.client.rpc('company_save_role', {
        p_company: company.id, p_role_id: role.id, p_role_key: null,
        p_label: role.label, p_rank: null, p_permissions: perms
      });
      if (error) throw error;
      notice('Permissions saved. The database enforces them on the next request.');
      await renderRolesPanel();
    } catch (e) { msg.classList.add('error'); msg.textContent = e.message; }
  }

  async function createRole() {
    const msg = $('dkRoleCreateMsg');
    const c = ctx();
    const label = $('dkNewRoleLabel').value.trim();
    const key = $('dkNewRoleKey').value.trim();
    const rank = Number($('dkNewRoleRank').value);
    if (!label || !key || !Number.isFinite(rank)) { msg.classList.add('error'); msg.textContent = 'Name, key and rank are required.'; return; }
    msg.classList.remove('error'); msg.textContent = 'Creating…';
    try {
      if (c.demoMode) {
        demoRoles.push({ id: 'dr-' + Date.now(), role_key: key, label, rank, is_system: false, permissions: [] });
        panelState.selected = demoRoles[demoRoles.length - 1].id;
        await roleData(); drawRolesPanel(); return;
      }
      const { data, error } = await c.client.rpc('company_save_role', {
        p_company: c.activeCompany.id, p_role_id: null, p_role_key: key,
        p_label: label, p_rank: rank, p_permissions: []
      });
      if (error) throw error;
      panelState.selected = data;
      await renderRolesPanel();
    } catch (e) { msg.classList.add('error'); msg.textContent = e.message; }
  }

  async function deleteRole() {
    const c = ctx();
    const role = panelState.roles.find((r) => r.id === panelState.selected);
    if (!role || !confirm('Delete role "' + role.label + '"?')) return;
    try {
      if (c.demoMode) {
        demoRoles = demoRoles.filter((r) => r.id !== role.id);
        panelState.selected = null;
        await roleData(); drawRolesPanel(); return;
      }
      const { error } = await c.client.rpc('company_delete_role', { p_company: c.activeCompany.id, p_role_id: role.id });
      if (error) throw error;
      panelState.selected = null;
      await renderRolesPanel();
    } catch (e) { notice('Delete failed: ' + e.message); }
  }

  async function assignMember(userId) {
    const c = ctx();
    const select = document.querySelector('[data-dk-member="' + userId + '"]');
    const roleId = select && select.value;
    if (!roleId) return;
    try {
      if (c.demoMode) {
        const m = demoMembers.find((x) => x.user_id === userId);
        const role = demoRoles.find((r) => r.id === roleId);
        if (m && role) m.role = role.role_key;
        drawRolesPanel();
        notice('Demo: role updated.');
        return;
      }
      const { error } = await c.client.rpc('company_assign_member_role', {
        p_company: c.activeCompany.id, p_user: userId, p_role_id: roleId
      });
      if (error) throw error;
      notice('Role updated.');
      await renderRolesPanel();
    } catch (e) { notice('Role assignment failed: ' + e.message); }
  }

  /* ------------------------------------------------------------------ */
  /* Platform roles (owner-controlled)                                   */
  /* ------------------------------------------------------------------ */
  let platformUsers = null;

  async function renderPlatformRoles(host) {
    host = host || $('platformTab');
    const slot = host && host.querySelector('#dkPlatformRoles');
    if (!slot) return;
    const c = ctx();
    const manage = canManagePlatform();
    if (c.demoMode) {
      platformUsers = platformUsers || [
        { user_id: 'u-owner', email: 'founder@demo.local', full_name: 'Platform Owner', platform_role: 'owner' },
        { user_id: 'u-dev', email: 'dev@demo.local', full_name: 'Developer', platform_role: 'developer' }
      ];
    } else if (!platformUsers) {
      try {
        const { data, error } = await c.client.rpc('platform_user_directory');
        if (error) throw error;
        platformUsers = data || [];
      } catch (e) {
        slot.innerHTML = `<p class="tenant-note">Platform user directory unavailable: ${esc(e.message)}</p>`;
        return;
      }
    }
    slot.innerHTML = `
      <h4>Platform roles</h4>
      <p class="tenant-note">Platform roles are separate from organization roles. A Company Admin can never assign these.</p>
      <div class="table-wrap"><table><thead><tr><th>User</th><th>Platform role</th><th>Action</th></tr></thead><tbody>
      ${platformUsers.map((u) => `<tr>
        <td>${esc(u.full_name || u.email || u.user_id)}<div class="tenant-note">${esc(u.email || '')}</div></td>
        <td><select data-dk-plat-user="${esc(u.user_id)}" ${manage ? '' : 'disabled'}>
          ${PLATFORM_ROLES.map(([v, l]) => `<option value="${esc(v)}" ${(u.platform_role || '') === v ? 'selected' : ''}>${esc(l)}</option>`).join('')}
        </select></td>
        <td><button class="btn light" type="button" data-dk-plat-save="${esc(u.user_id)}" ${manage ? '' : 'disabled'}>Save</button></td>
      </tr>`).join('') || '<tr><td colspan="3" class="muted">No users.</td></tr>'}
      </tbody></table></div>`;
    slot.querySelectorAll('[data-dk-plat-save]').forEach((b) => (b.onclick = () => savePlatformRole(b.dataset.dkPlatSave)));
  }

  async function savePlatformRole(userId) {
    const c = ctx();
    const select = document.querySelector('[data-dk-plat-user="' + userId + '"]');
    if (!select) return;
    const role = select.value || null;
    try {
      if (c.demoMode) {
        const u = platformUsers.find((x) => x.user_id === userId);
        if (u) u.platform_role = role;
        notice('Demo: platform role updated.');
        return;
      }
      const { error } = await c.client.rpc('platform_assign_role', { p_user: userId, p_role: role });
      if (error) throw error;
      notice('Platform role updated.');
      platformUsers = null;
      renderPlatformRoles();
    } catch (e) { notice('Platform role update failed: ' + e.message); }
  }

  /* ------------------------------------------------------------------ */
  /* Navigation gates                                                    */
  /* ------------------------------------------------------------------ */
  function applyGates() {
    const c = ctx();
    if (c.demoMode) return;
    const role = roleCtx && roleCtx.platform_role;
    const platformTab = $('platformTabButton');
    if (platformTab && role && !['owner', 'super_admin', 'platform_admin', 'customer_support', 'security_auditor'].includes(role)) {
      platformTab.classList.add('hidden');
    }
    const orgTab = $('orgTabButton');
    if (orgTab && roleCtx) {
      if (canManageRoles()) orgTab.classList.remove('hidden');
      else if (!can('employee.view', 'department')) orgTab.classList.add('hidden');
    }
  }

  /* ------------------------------------------------------------------ */
  /* Public API                                                          */
  /* ------------------------------------------------------------------ */
  async function onSignedIn(info) {
    try {
      const c = ctx();
      orgMemberships = (info && info.memberships) || [];
      currentMembership = info && info.membership;
      await loadContext();
      let rows = orgMemberships.map((m) => ({
        company_id: m.company_id,
        company_name: (c.activeCompany && m.company_id === c.activeCompany.id)
          ? c.activeCompany.company_name : null,
        role: m.role
      }));
      try {
        const { data } = await c.client.rpc('my_organizations');
        if (data && data.length) {
          rows = data.map((r) => ({
            company_id: r.company_id, company_name: r.company_name,
            role: r.role_label || r.role_key
          }));
        }
      } catch (e) { /* fall back to membership rows */ }
      renderOrgSwitcher(rows);
      applyGates();
    } catch (e) { console.warn('Role engine:', e); }
  }

  function onDemo() {
    loadContext().then(() => { renderOrgSwitcher([]); applyGates(); });
  }

  window.DKRole = {
    chooseOrganization,
    onSignedIn,
    onDemo,
    can,
    canManageRoles,
    canManagePlatform,
    getContext: () => roleCtx,
    renderRolesPanel,
    renderPlatformRoles,
    refresh: async () => { await loadContext(); applyGates(); return roleCtx; }
  };

  // The main script starts the local preview before this file loads, so finish
  // initialization here when a demo session is already active.
  try {
    if (window.DK.getContext().demoMode) onDemo();
    if (window.DKTenant) {
      const active = document.querySelector('#appTabs .tab.active');
      if (active && ['organization', 'platform'].includes(active.dataset.tab)) {
        window.DKTenant.show(active.dataset.tab);
      }
    }
  } catch (e) { console.warn('Role engine init:', e); }
})();
