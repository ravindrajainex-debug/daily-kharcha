#!/usr/bin/env node
/*
 * Daily Kharcha — staging test-account seeder.
 *
 * Creates two organizations and two accounts for every role, assigns the
 * organization/team/department fixtures needed by the security matrix, and
 * writes a local CSV with the generated passwords.
 *
 * SAFETY
 *   - Requires STAGING_SUPABASE_URL and STAGING_SUPABASE_SERVICE_ROLE_KEY.
 *   - Hard-refuses the production project reference unless both
 *     --allow-production and CONFIRM_PRODUCTION_SEED=yes are supplied.
 *   - Requires migrations 0001-0005 (checks company_roles).
 *   - Never prints or writes the service-role key.
 *   - Passwords land only in a git-ignored CSV in the current directory.
 *
 * Usage:
 *   STAGING_SUPABASE_URL=https://<ref>.supabase.co \
 *   STAGING_SUPABASE_SERVICE_ROLE_KEY=<service-role-key> \
 *   node tools/seed-test-users.mjs
 */

import crypto from 'node:crypto';
import fs from 'node:fs';

const PRODUCTION_REF = 'hgohkyzjlqpmzruxymqu';
const DOMAIN = 'qa.dailykharcha.test';
const ORG_A = { name: 'Acme Test A', code: 'QAA' };
const ORG_B = { name: 'Beta Test B', code: 'QAB' };

const args = new Set(process.argv.slice(2));
const allowProduction = args.has('--allow-production');
const url = (process.env.STAGING_SUPABASE_URL || '').replace(/\/+$/, '');
const key = process.env.STAGING_SUPABASE_SERVICE_ROLE_KEY || '';

function fail(msg) { console.error('\nERROR: ' + msg); process.exit(1); }
if (!url || !key) fail('Set STAGING_SUPABASE_URL and STAGING_SUPABASE_SERVICE_ROLE_KEY (staging only).');
if (!/^https:\/\/[a-z0-9]+\.supabase\.co$/i.test(url)) fail('STAGING_SUPABASE_URL must be https://<ref>.supabase.co');
const ref = new URL(url).hostname.split('.')[0];
if (ref === PRODUCTION_REF && !(allowProduction && process.env.CONFIRM_PRODUCTION_SEED === 'yes')) {
  fail('This is the production project. Refusing to seed credentials. Use a staging project, or pass --allow-production and CONFIRM_PRODUCTION_SEED=yes with explicit owner approval.');
}

const headers = {
  apikey: key,
  Authorization: 'Bearer ' + key,
  'Content-Type': 'application/json'
};

async function api(path, { method = 'GET', body, prefer } = {}) {
  const res = await fetch(url + path, {
    method,
    headers: prefer ? { ...headers, Prefer: prefer } : headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) {
    const err = new Error(`${method} ${path} -> ${res.status}: ${typeof data === 'string' ? data : JSON.stringify(data)}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

async function preflight() {
  try {
    await api('/rest/v1/company_roles?select=id&limit=1');
  } catch (e) {
    fail('company_roles is missing (' + e.message + '). Apply migrations 0001-0005 to staging first.');
  }
}

let userCache = null;
async function listUsers() {
  if (userCache) return userCache;
  const out = [];
  for (let page = 1; page <= 20; page++) {
    const rows = await api(`/auth/v1/admin/users?page=${page}&per_page=200`);
    const users = rows?.users || rows || [];
    out.push(...users);
    if (users.length < 200) break;
  }
  userCache = out;
  return out;
}

async function ensureUser(email, password, fullName) {
  const existing = (await listUsers()).find((u) => (u.email || '').toLowerCase() === email.toLowerCase());
  if (existing) {
    await api('/auth/v1/admin/users/' + existing.id, {
      method: 'PUT',
      body: { password, email_confirm: true, user_metadata: { full_name: fullName } }
    });
    return existing.id;
  }
  const created = await api('/auth/v1/admin/users', {
    method: 'POST',
    body: { email, password, email_confirm: true, user_metadata: { full_name: fullName } }
  });
  userCache.push(created);
  return created.id;
}

async function ensureProfile(userId, fullName, designation) {
  // Null auth is null for service-role REST calls, so never send account_status
  // on update: the live log_user_access_change trigger rejects it. Auth signup
  // already creates an active profile row; fall back to an insert if absent.
  const existing = await api('/rest/v1/profiles?id=eq.' + userId + '&select=id');
  if (existing.length) {
    await api('/rest/v1/profiles?id=eq.' + userId, {
      method: 'PATCH',
      body: { full_name: fullName, designation }
    });
    return;
  }
  await api('/rest/v1/profiles', {
    method: 'POST',
    prefer: 'return=minimal',
    body: [{ id: userId, full_name: fullName, designation, account_status: 'active' }]
  });
}

async function ensureCompany(def) {
  const rows = await api(`/rest/v1/companies?select=id,company_name&organization_code=eq.${def.code}`);
  if (rows.length) return rows[0].id;
  const created = await api('/rest/v1/companies', {
    method: 'POST',
    prefer: 'return=representation',
    body: [{
      company_name: def.name,
      organization_code: def.code,
      status: 'active',
      onboarding_status: 'active',
      registered_email: `qa.${def.code.toLowerCase()}@${DOMAIN}`,
      contact_name: `QA ${def.code}`,
      contact_email: `qa.${def.code.toLowerCase()}@${DOMAIN}`,
      contact_mobile: ''
    }]
  });
  return created[0].id;
}

async function ensureDepartment(companyId, name, code) {
  const rows = await api(`/rest/v1/company_departments?select=id,name&company_id=eq.${companyId}&name=eq.${encodeURIComponent(name)}`);
  if (rows.length) return rows[0].id;
  const created = await api('/rest/v1/company_departments', {
    method: 'POST', prefer: 'return=representation',
    body: [{ company_id: companyId, name, code }]
  });
  return created[0].id;
}

async function ensureTeam(companyId, departmentId, name) {
  const rows = await api(`/rest/v1/company_teams?select=id,name&company_id=eq.${companyId}&name=eq.${encodeURIComponent(name)}`);
  if (rows.length) return rows[0].id;
  const created = await api('/rest/v1/company_teams', {
    method: 'POST', prefer: 'return=representation',
    body: [{ company_id: companyId, department_id: departmentId, name }]
  });
  return created[0].id;
}

async function ensureMembership(companyId, userId, role) {
  const rows = await api(`/rest/v1/company_memberships?select=id,role&company_id=eq.${companyId}&user_id=eq.${userId}`);
  if (rows.length) {
    await api(`/rest/v1/company_memberships?company_id=eq.${companyId}&user_id=eq.${userId}`, {
      method: 'PATCH', body: { role, status: 'active' }
    });
    return;
  }
  await api('/rest/v1/company_memberships', {
    method: 'POST',
    body: [{ company_id: companyId, user_id: userId, role, status: 'active' }]
  });
}

async function employeeRow(companyId, userId) {
  for (let i = 0; i < 10; i++) {
    const rows = await api(`/rest/v1/company_employees?select=id&company_id=eq.${companyId}&user_id=eq.${userId}`);
    if (rows.length) return rows[0].id;
    await new Promise((r) => setTimeout(r, 150));
  }
  return null;
}

async function setEmployeeScope(companyId, userId, departmentId, teamId, reportingTo) {
  await employeeRow(companyId, userId);
  const body = { department_id: departmentId, team_id: teamId };
  if (reportingTo !== undefined) body.reporting_to_user_id = reportingTo;
  await api(`/rest/v1/company_employees?company_id=eq.${companyId}&user_id=eq.${userId}`, {
    method: 'PATCH', body
  });
}

async function setPlatformRole(userId, role) {
  await api(`/rest/v1/profiles?id=eq.${userId}`, {
    method: 'PATCH',
    body: { platform_role: role, is_platform_admin: role === 'owner' }
  });
}

function newPassword() {
  return crypto.randomBytes(18).toString('base64url') + '!Aa1';
}

const ORG_ROLES_A = [
  ['company_owner', 'Company Owner'], ['company_admin', 'Company Admin'],
  ['hr_admin', 'HR Admin'], ['finance_admin', 'Finance Admin'],
  ['department_head', 'Department Head'], ['manager', 'Manager'],
  ['team_leader', 'Team Leader'], ['employee', 'Employee'], ['viewer', 'Viewer']
];
const ORG_ROLES_B = [['company_admin', 'Company Admin'], ['finance_admin', 'Finance Admin'], ['employee', 'Employee']];
const PLATFORM_ROLES = ['super_admin', 'platform_admin', 'customer_support', 'security_auditor', 'developer', 'finance_admin'];

const accounts = [];

async function seedOrg(def, rolesPerRole, companyId, suffixes) {
  for (const [role, label] of rolesPerRole) {
    for (const n of suffixes) {
      const email = def === ORG_A ? `qa.${role}.${n}@${DOMAIN}` : `qa.b.${role}.${n}@${DOMAIN}`;
      const password = newPassword();
      const fullName = `${label} ${n} (${def.code})`;
      const userId = await ensureUser(email, password, fullName);
      await ensureProfile(userId, fullName, label);
      await ensureMembership(companyId, userId, role);
      accounts.push({ org: def.code, role, platform: '', email, password, userId, expected: label });
    }
  }
}

await preflight();
console.log('Preflight OK. Seeding staging project ' + ref + ' …');

const companyA = await ensureCompany(ORG_A);
const companyB = await ensureCompany(ORG_B);
const sales = await ensureDepartment(companyA, 'Sales', 'SALES');
const finance = await ensureDepartment(companyA, 'Finance', 'FIN');
const west = await ensureTeam(companyA, sales, 'West');
const east = await ensureTeam(companyA, sales, 'East');

await seedOrg(ORG_A, ORG_ROLES_A, companyA, [1, 2]);
await seedOrg(ORG_B, ORG_ROLES_B, companyB, [1, 2]);

// Platform test users also belong to Org A as employees.
for (const role of PLATFORM_ROLES) {
  for (const n of [1, 2]) {
    const email = `qa.platform.${role}.${n}@${DOMAIN}`;
    const password = newPassword();
    const fullName = `Platform ${role} ${n}`;
    const userId = await ensureUser(email, password, fullName);
    await ensureProfile(userId, fullName, 'Platform QA');
    await ensureMembership(companyA, userId, 'employee');
    await setPlatformRole(userId, role);
    accounts.push({ org: 'PLATFORM', role: 'employee', platform: role, email, password, userId, expected: 'Platform ' + role });
  }
}

// Scope fixtures for Org A: department heads, managers, team leaders, employees.
function idsFor(role, platform = '') {
  return accounts.filter((a) => a.org === ORG_A.code && a.role === role && a.platform === platform).map((a) => a.userId);
}
const owners = idsFor('company_owner');
if (owners[0]) {
  await api(`/rest/v1/companies?id=eq.${companyA}`, { method: 'PATCH', body: { owner_user_id: owners[0] } });
}
for (const id of idsFor('department_head')) await setEmployeeScope(companyA, id, sales, null, owners[0] || null);
for (const id of idsFor('manager', '') .slice(0, 1)) await setEmployeeScope(companyA, id, sales, west, owners[0] || null);
for (const id of idsFor('manager', '') .slice(1)) await setEmployeeScope(companyA, id, sales, east, owners[0] || null);
for (const id of idsFor('team_leader').slice(0, 1)) await setEmployeeScope(companyA, id, sales, west, owners[0] || null);
for (const id of idsFor('team_leader').slice(1)) await setEmployeeScope(companyA, id, sales, east, owners[0] || null);
for (const id of idsFor('employee', '').slice(0, 1)) await setEmployeeScope(companyA, id, sales, west, owners[0] || null);
for (const id of idsFor('employee', '').slice(1)) await setEmployeeScope(companyA, id, sales, east, owners[0] || null);
// Finance department head variant for cross-department denial.
for (const id of idsFor('department_head').slice(1)) await setEmployeeScope(companyA, id, finance, null, owners[0] || null);
// Cross-tenant managers use Org B employees without scope fixtures.

const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '-');
const csvPath = `test-accounts-${ref}-${stamp}.csv`;
const esc = (v) => '"' + String(v ?? '').replace(/"/g, '""') + '"';
fs.writeFileSync(csvPath, [
  'org,role,platform_role,email,password,user_id,expected',
  ...accounts.map((a) => [a.org, a.role, a.platform, a.email, a.password, a.userId, a.expected].map(esc).join(','))
].join('\n') + '\n', { encoding: 'utf8' });

console.log('\nSeeded ' + accounts.length + ' accounts.');
console.log('Passwords written to: ' + csvPath + ' (git-ignored; delete when the sprint ends)');
console.log('\nEMAIL\tROLE\tPLATFORM\tPASSWORD');
for (const a of accounts) console.log(`${a.email}\t${a.role}\t${a.platform || '-'}\t${a.password}`);
console.log('\nNext: run the 36-case matrix from docs/AUDIT-MIGRATIONS-SECURITY-2026-12-14.md §6.');
