import { PGlite } from '@electric-sql/pglite';
import fs from 'node:fs';

const MIG = new URL('../../sql/migrations/', import.meta.url);
const db = new PGlite();
const exec = async (l, s) => { try { await db.exec(s); console.log('OK   ' + l); } catch (e) { console.error('FAIL ' + l + '\n' + e.message); throw e; } };
const rows = async (s, p = []) => (await db.query(s, p)).rows;
const asUser = async (u) => { await db.query("select set_config('request.uid',$1,false)", [u]); };

const OWNER='11111111-1111-1111-1111-111111111111';
const ADM_A='22222222-2222-2222-2222-222222222222';
const ADM_B='33333333-3333-3333-3333-333333333333';
const EMP1='44444444-4444-4444-4444-444444444444';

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

await exec('0001', fs.readFileSync(new URL('0001_company_roles.sql', MIG), 'utf8'));
await exec('0003', fs.readFileSync(new URL('0003_platform_tenancy.sql', MIG), 'utf8'));
await exec('0004', fs.readFileSync(new URL('0004_org_structure.sql', MIG), 'utf8'));

await exec('users', `
  insert into auth.users (id,email) values
    ('${OWNER}','owner@dk.test'),('${ADM_A}','admin.a@acme.test'),
    ('${ADM_B}','admin.b@beta.test'),('${EMP1}','emp1@acme.test');
  insert into public.profiles (id,full_name,is_platform_admin) values ('${OWNER}','Platform Owner',true);
  insert into public.profiles (id,full_name) values
    ('${ADM_A}','Admin A'),('${ADM_B}','Admin B'),('${EMP1}','Employee One');
`);

await asUser(OWNER);
const coA = (await rows("select public.platform_create_company('Acme','ACME') as id"))[0].id;
const coB = (await rows("select public.platform_create_company('Beta','BETA') as id"))[0].id;
console.log('OK   companies A/B created');

// Admins join their own companies directly (trigger creates employee records)
await exec('memberships A/B', `
  insert into public.company_memberships (company_id,user_id,role,status) values
    ('${coA}','${ADM_A}','company_admin','active'),
    ('${coB}','${ADM_B}','company_admin','active'),
    ('${coA}','${EMP1}','employee','active');
`);
let empCount = (await rows('select count(*)::int n from public.company_employees'))[0].n;
if (empCount !== 3) { console.log('FAIL membership trigger employees=' + empCount); process.exit(1); }
console.log('OK   membership trigger created employees=' + empCount);

await asUser(ADM_A);
const dept = (await rows("select public.company_save_department($1,null,'Sales','SALES') as id",[coA]))[0].id;
const desig = (await rows("select public.company_save_designation($1,null,'Sales Manager',30) as id",[coA]))[0].id;
const team = (await rows("select public.company_save_team($1,null,'West', $2) as id",[coA,dept]))[0].id;
console.log('OK   department/designation/team saved');

const emp = (await rows("select public.company_save_employee($1,null,'emp1@acme.test','Employee One','E001',$2,$3,$4,$5,null,null,'active') as id",[coA,dept,desig,team,ADM_A]))[0].id;
let dir = await rows('select * from public.company_org_directory($1)',[coA]);
if (dir.length !== 2) { console.log('FAIL directory rows=' + dir.length); process.exit(1); }
console.log('OK   directory rows=' + dir.length + ' employee=' + emp);

// Self-reporting blocked
try {
  await db.query("select public.company_save_employee($1,$2,'emp1@acme.test','Employee One','E001',$3,$4,$5,$6,null,null,'active')",[coA,emp,dept,desig,team,EMP1]);
  console.log('FAIL self-reporting allowed'); process.exit(1);
} catch (e) { console.log('OK   self-reporting blocked: ' + e.message.split('\n')[0]); }

// Import
const imp = (await rows("select public.company_employee_import($1,$2::jsonb) as r",[coA, JSON.stringify([
  {email:'imp1@acme.test', full_name:'Import One', department:'Finance', designation:'Accounts Executive', reporting_email:'emp1@acme.test'},
  {email:'imp2@acme.test', full_name:'Import Two', department:'Finance', designation:'Accounts Executive'}
])]))[0].r;
if (imp.imported !== 2 || imp.failed !== 0) { console.log('FAIL import=' + JSON.stringify(imp)); process.exit(1); }
console.log('OK   import=' + JSON.stringify(imp));
const deptCount = (await rows('select count(*)::int n from public.company_departments where company_id=$1',[coA]))[0].n;
if (deptCount !== 2) { console.log('FAIL auto-created departments=' + deptCount); process.exit(1); }
console.log('OK   auto-created departments=' + deptCount);

// Cross-company write denied
await asUser(ADM_B);
try {
  await db.query("select public.company_save_department($1,null,'Hack','HACK')",[coA]);
  console.log('FAIL cross-company write allowed'); process.exit(1);
} catch (e) { console.log('OK   cross-company write blocked: ' + e.message.split('\n')[0]); }

// Cross-company directory denied
try {
  await db.query('select * from public.company_org_directory($1)',[coA]);
  console.log('FAIL cross-company directory allowed'); process.exit(1);
} catch (e) { console.log('OK   cross-company read blocked: ' + e.message.split('\n')[0]); }

const audits = (await rows('select count(*)::int n from public.company_audit_logs where company_id=$1',[coA]))[0].n;
if (audits < 4) { console.log('FAIL company audit rows=' + audits); process.exit(1); }
console.log('OK   company audit rows=' + audits);

console.log('\nALL 0004 CHECKS PASSED');
process.exit(0);
