import { PGlite } from '@electric-sql/pglite';
import fs from 'node:fs';

const MIG = new URL('../../sql/migrations/', import.meta.url);
const db = new PGlite();
const exec = async (l, s) => { try { await db.exec(s); console.log('OK   ' + l); } catch (e) { console.error('FAIL ' + l + '\n' + e.message); throw e; } };
const rows = async (s, p = []) => (await db.query(s, p)).rows;
const asUser = async (u) => { await db.query("select set_config('request.uid',$1,false)", [u]); };
const ok = (cond, msg) => { if (!cond) { console.log('FAIL ' + msg); process.exit(1); } console.log('OK   ' + msg); };
const expectError = async (label, sql, params = []) => {
  try { await db.query(sql, params); console.log('FAIL ' + label + ' (no error)'); process.exit(1); }
  catch (e) { console.log('OK   ' + label + ': ' + e.message.split('\n')[0]); }
};

const OWNER = '11111111-1111-1111-1111-111111111111';
const ADM_A = '22222222-2222-2222-2222-222222222222';
const ADM_B = '33333333-3333-3333-3333-333333333333';
const EMP1  = '44444444-4444-4444-4444-444444444444';
const EMP2  = '55555555-5555-5555-5555-555555555555';
const MGR   = '66666666-6666-6666-6666-666666666666';
const MULTI = '77777777-7777-7777-7777-777777777777';

await exec('stubs', `
  create role authenticated; create role anon; create role service_role;
  create schema auth;
  create table auth.users (id uuid primary key, email text);
  create or replace function auth.uid() returns uuid language sql stable as
    $$ select nullif(current_setting('request.uid', true), '')::uuid $$;
  create table public.profiles (
    id uuid primary key references auth.users(id), full_name text, mobile text, designation text,
    account_status text default 'active', is_platform_admin boolean default false, created_at timestamptz default now());
  create table public.companies (
    id uuid primary key default gen_random_uuid(), company_name text not null,
    contact_name text, contact_email text, contact_mobile text, address text, owner_user_id uuid,
    status text not null default 'pending', created_at timestamptz default now());
  create table public.company_memberships (
    id uuid primary key default gen_random_uuid(),
    company_id uuid not null references public.companies(id),
    user_id uuid not null references auth.users(id),
    role text not null, status text not null default 'active', created_at timestamptz default now());
  create table public.company_subscriptions (
    id uuid primary key default gen_random_uuid(), company_id uuid references public.companies(id),
    status text, created_at timestamptz default now());
`);

await exec('0001 company roles', fs.readFileSync(new URL('0001_company_roles.sql', MIG), 'utf8'));
await exec('0003 platform tenancy', fs.readFileSync(new URL('0003_platform_tenancy.sql', MIG), 'utf8'));
await exec('0004 org structure', fs.readFileSync(new URL('0004_org_structure.sql', MIG), 'utf8'));
await exec('0005 role engine v2', fs.readFileSync(new URL('0005_role_engine_v2.sql', MIG), 'utf8'));

await exec('users', `
  insert into auth.users (id,email) values
    ('${OWNER}','owner@dk.test'),('${ADM_A}','admin.a@acme.test'),('${ADM_B}','admin.b@beta.test'),
    ('${EMP1}','emp1@acme.test'),('${EMP2}','emp2@acme.test'),('${MGR}','mgr@acme.test'),
    ('${MULTI}','multi@dk.test');
  insert into public.profiles (id,full_name,is_platform_admin) values ('${OWNER}','Platform Owner',true);
  insert into public.profiles (id,full_name) values
    ('${ADM_A}','Admin A'),('${ADM_B}','Admin B'),('${EMP1}','Employee One'),
    ('${EMP2}','Employee Two'),('${MGR}','Manager One'),('${MULTI}','Multi Org User');
`);

await asUser(OWNER);
const coA = (await rows("select public.platform_create_company('Acme','ACME') as id"))[0].id;
const coB = (await rows("select public.platform_create_company('Beta','BETA') as id"))[0].id;
await exec('activate companies', `update public.companies set status='active' where id in ('${coA}','${coB}')`);
console.log('OK   companies A/B created');

await exec('memberships', `
  insert into public.company_memberships (company_id,user_id,role,status) values
    ('${coA}','${OWNER}','company_owner','active'),
    ('${coA}','${ADM_A}','company_admin','active'),
    ('${coB}','${ADM_B}','company_admin','active'),
    ('${coA}','${EMP1}','employee','active'),
    ('${coA}','${EMP2}','employee','active'),
    ('${coA}','${MGR}','manager','active'),
    ('${coA}','${MULTI}','employee','active'),
    ('${coB}','${MULTI}','employee','active');
`);

// ---------------------------------------------------------------- taxonomy
let roleKeys = (await rows('select role_key from public.company_roles where company_id=$1 order by rank',[coA])).map(r => r.role_key);
for (const key of ['owner','admin','hr','finance_admin','department_head','manager','team_leader','associate','viewer']) {
  ok(roleKeys.includes(key), 'role catalogue has ' + key);
}
const labels = Object.fromEntries((await rows('select role_key,label from public.company_roles where company_id=$1',[coA])).map(r => [r.role_key, r.label]));
ok(labels.admin === 'Company Admin', 'admin relabelled Company Admin');
ok(labels.hr === 'HR Admin', 'hr relabelled HR Admin');
ok(labels.associate === 'Employee', 'associate relabelled Employee');

const permKeys = (await rows("select permission_key from public.permissions where scope='company'")).map(r => r.permission_key);
for (const key of ['organization.view','organization.update','employee.view','employee.delete','expense.create','expense.reject','report.view','report.export','role.manage','invitation.create']) {
  ok(permKeys.includes(key), 'permission catalogue has ' + key);
}

const platformRoles = (await rows("select role_key, count(*)::int n from public.platform_role_permissions group by role_key")).map(r => r.role_key);
for (const key of ['platform_admin','customer_support','security_auditor','developer','finance_admin']) {
  ok(platformRoles.includes(key), 'platform role seeded: ' + key);
}
const supportPerms = (await rows("select permission_key from public.platform_role_permissions where role_key='support'")).map(r => r.permission_key);
ok(supportPerms.length === 1 && supportPerms[0] === 'company.view', 'support role narrowed to company.view');
ok(!(await rows("select 1 from public.platform_role_permissions where role_key='developer' and permission_key='platform.user.manage'")).length,
  'developer cannot manage platform users');

// manager mapping from legacy text
const mgrRole = (await rows("select r.role_key from public.company_memberships m join public.company_roles r on r.id=m.role_id where m.user_id=$1",[MGR]))[0].role_key;
ok(mgrRole === 'manager', 'legacy manager mapped to manager role');

// ------------------------------------------------------- scoped permissions
await asUser(MGR);
ok((await rows("select private.has_permission_scope($1,'employee.view','team') b",[coA]))[0].b === true, 'manager has employee.view at team scope');
ok((await rows("select private.has_permission_scope($1,'employee.view','organization') b",[coA]))[0].b === false, 'manager lacks employee.view at organization scope');
ok((await rows("select private.has_permission_scope($1,'expense.approve','team') b",[coA]))[0].b === true, 'manager can approve at team scope');

await asUser(EMP1);
ok((await rows("select private.has_permission_scope($1,'expense.create','own') b",[coA]))[0].b === true, 'employee can create own expense');
ok((await rows("select private.has_permission_scope($1,'expense.approve','own') b",[coA]))[0].b === false, 'employee cannot approve');

await asUser(ADM_A);
ok((await rows("select private.has_permission_scope($1,'role.manage','organization') b",[coA]))[0].b === true, 'company admin has role.manage');

// department head scope requires the new role to be assigned
const dhRole = (await rows("select id from public.company_roles where company_id=$1 and role_key='department_head'",[coA]))[0].id;
await db.query('update public.company_memberships set role_id=$2, role=$3 where company_id=$1 and user_id=$4',[coA,dhRole,'department_head',EMP2]);
await asUser(EMP2);
ok((await rows("select private.has_permission_scope($1,'employee.view','department') b",[coA]))[0].b === true, 'department head has department-scope employee.view');

// ---------------------------------------------------------- multi-org API
await asUser(MULTI);
let orgs = await rows('select * from public.my_organizations()');
ok(orgs.length === 2, 'my_organizations returns both organizations');
let ctx = (await rows('select public.switch_organization($1) c',[coB]))[0].c;
ok(ctx.company_id === coB && ctx.role_key === 'associate', 'switch_organization returns Beta context');

await asUser(EMP1);
await expectError('non-member cannot switch organization', 'select public.switch_organization($1)',[coB]);
await expectError('non-member cannot read role context', 'select public.my_role_context($1)',[coB]);

// suspended organization rejected
await exec('suspend Beta', `update public.companies set status='suspended' where id='${coB}'`);
await asUser(MULTI);
await expectError('suspended organization cannot be selected', 'select public.switch_organization($1)',[coB]);
await exec('reactivate Beta', `update public.companies set status='active' where id='${coB}'`);

// --------------------------------------------------------- role management
await asUser(ADM_A);
const customRole = (await rows("select public.company_save_role($1,null,'auditor','Auditor',45,$2::jsonb) id",
  [coA, JSON.stringify([{key:'report.view',scope:'organization'},{key:'employee.view',scope:'department'}])]))[0].id;
const customGrants = await rows('select permission_key,scope_level from public.company_role_permissions where role_id=$1 order by permission_key',[customRole]);
ok(customGrants.length === 2 && customGrants[0].scope_level === 'department', 'custom role grants normalized with scopes');

await expectError('admin cannot create role above own rank',
  "select public.company_save_role($1,null,'boss','Boss',5,'[]'::jsonb)",[coA]);

await asUser(ADM_B);
await expectError('cross-company role save denied',
  "select public.company_save_role($1,null,'hack','Hack',10,'[]'::jsonb)",[coA]);

// Assign finance admin role to EMP1
await asUser(ADM_A);
const finRole = (await rows("select id from public.company_roles where company_id=$1 and role_key='finance_admin'",[coA]))[0].id;
await db.query('select public.company_assign_member_role($1,$2,$3)',[coA,EMP1,finRole]);
const emp1Role = (await rows('select role, role_id from public.company_memberships where company_id=$1 and user_id=$2',[coA,EMP1]))[0];
ok(emp1Role.role === 'finance_admin' && emp1Role.role_id === finRole, 'member assigned Finance Admin with legacy role text');

const ownerRole = (await rows("select id from public.company_roles where company_id=$1 and role_key='owner'",[coA]))[0].id;
await expectError('admin cannot assign owner role', 'select public.company_assign_member_role($1,$2,$3)',[coA,EMP1,ownerRole]);

await asUser(OWNER);
await expectError('last owner cannot be demoted', 'select public.company_assign_member_role($1,$2,$3)',[coA,OWNER,finRole]);

// custom role holder cannot grant a higher-authority role
const rmRole = (await rows("select public.company_save_role($1,null,'role_manager','Role Manager',55,$2::jsonb) id",
  [coA, JSON.stringify([{key:'role.manage',scope:'organization'},{key:'employee.view',scope:'organization'}])]))[0].id;
await db.query('select public.company_assign_member_role($1,$2,$3)',[coA,EMP2,rmRole]);
const adminRole = (await rows("select id from public.company_roles where company_id=$1 and role_key='admin'",[coA]))[0].id;
await asUser(EMP2);
await expectError('rank 55 cannot assign rank 10 role', 'select public.company_assign_member_role($1,$2,$3)',[coA,EMP1,adminRole]);

// -------------------------------------------------------- platform roles
await asUser(OWNER);
await db.query('select public.platform_assign_role($1,$2)',[ADM_A,'platform_admin']);
await asUser(ADM_A);
ok((await rows("select private.has_platform_permission('company.create') b"))[0].b === true, 'platform_admin can create companies');
ok((await rows("select private.has_platform_permission('platform.settings.manage') b"))[0].b === false, 'platform_admin cannot change platform settings');

await asUser(ADM_B);
await expectError('non-platform user cannot assign platform role', 'select public.platform_assign_role($1,$2)',[ADM_B,'owner']);

await asUser(ADM_A);
await expectError('platform_admin cannot assign owner', 'select public.platform_assign_role($1,$2)',[ADM_A,'owner']);

// ------------------------------------------------- employee scope helper
// Create departments/teams through the 0004 RPCs as admin for realistic rows
await asUser(ADM_A);
const sales = (await rows("select public.company_save_department($1,null,'Sales 2','S2') id",[coA]))[0].id;
const finance = (await rows("select public.company_save_department($1,null,'Finance 2','F2') id",[coA]))[0].id;
const team = (await rows("select public.company_save_team($1,null,'West 2',$2) id",[coA,sales]))[0].id;
await db.query("update public.company_employees set department_id=$2, team_id=$3 where company_id=$1 and user_id=$4",[coA,sales,team,MGR]);
await db.query("update public.company_employees set department_id=$2, team_id=$3 where company_id=$1 and user_id=$4",[coA,sales,team,EMP1]);
await db.query("update public.company_employees set department_id=$2, team_id=null where company_id=$1 and user_id=$3",[coA,finance,EMP2]);

await asUser(MGR);
ok((await rows("select private.can_access_employee($1,$2,'team') b",[coA,EMP1]))[0].b === true, 'manager sees own-team employee');
ok((await rows("select private.can_access_employee($1,$2,'team') b",[coA,EMP2]))[0].b === false, 'manager does not see other-team employee');
ok((await rows("select private.can_access_employee($1,$2,'own') b",[coA,MGR]))[0].b === true, 'own scope resolves to self');
ok((await rows("select private.can_access_employee($1,$2,'department') b",[coA,EMP1]))[0].b === true, 'department scope covers same department');

// audit rows written by role RPCs
const audits = (await rows("select count(*)::int n from public.company_audit_logs where company_id=$1 and action in ('role_saved','member_role_assigned')",[coA]))[0].n;
ok(audits >= 4, 'role changes audited (' + audits + ' rows)');

console.log('\nALL 0005 CHECKS PASSED');
process.exit(0);
