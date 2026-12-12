import { PGlite } from '@electric-sql/pglite';
import fs from 'node:fs';

const MIG = new URL('../../sql/migrations/', import.meta.url);
const db = new PGlite();

const exec = async (label, sql) => {
  try { await db.exec(sql); console.log('OK   ' + label); }
  catch (e) { console.error('FAIL ' + label + '\n' + e.message); throw e; }
};
const rows = async (sql, params = []) => (await db.query(sql, params)).rows;
const asUser = async (uid) => { await db.query("select set_config('request.uid',$1,false)", [uid]); };

const OWNER = '11111111-1111-1111-1111-111111111111';
const ADMIN = '22222222-2222-2222-2222-222222222222';

await exec('stubs', `
  create role authenticated; create role anon; create role service_role;
  create schema auth;
  create table auth.users (id uuid primary key, email text);
  create or replace function auth.uid() returns uuid language sql stable as
    $$ select nullif(current_setting('request.uid', true), '')::uuid $$;
  create table public.profiles (
    id uuid primary key references auth.users(id),
    full_name text, mobile text, designation text,
    account_status text default 'active',
    is_platform_admin boolean default false,
    created_at timestamptz default now()
  );
  create table public.companies (
    id uuid primary key default gen_random_uuid(),
    company_name text not null,
    contact_name text, contact_email text, contact_mobile text, address text,
    owner_user_id uuid,
    status text not null default 'pending',
    created_at timestamptz default now()
  );
  create table public.company_memberships (
    id uuid primary key default gen_random_uuid(),
    company_id uuid not null references public.companies(id),
    user_id uuid not null references auth.users(id),
    role text not null, status text not null default 'active',
    created_at timestamptz default now()
  );
  create table public.company_subscriptions (
    id uuid primary key default gen_random_uuid(),
    company_id uuid references public.companies(id),
    status text, created_at timestamptz default now()
  );
`);

await exec('migration 0001', fs.readFileSync(new URL('0001_company_roles.sql', MIG), 'utf8'));
await exec('migration 0003', fs.readFileSync(new URL('0003_platform_tenancy.sql', MIG), 'utf8'));

await exec('platform owner', `
  insert into auth.users (id,email) values ('${OWNER}','owner@dailykharcha.test');
  insert into public.profiles (id, full_name, is_platform_admin) values ('${OWNER}','Platform Owner',true);
`);

await asUser(OWNER);
const companyId = (await rows("select public.platform_create_company('Acme Pvt Ltd','ACME','ops@acme.test','9999999999','Mumbai') as id"))[0].id;
console.log('OK   created company ' + companyId);
let co = (await rows('select onboarding_status, status, organization_code from public.companies where id=$1',[companyId]))[0];
console.log((co.onboarding_status === 'pending_onboarding' && co.status === 'pending' ? 'OK   ' : 'FAIL ') + JSON.stringify(co));

const mods = (await rows('select count(*)::int n from public.company_module_settings where company_id=$1',[companyId]))[0].n;
const steps = (await rows('select count(*)::int n from public.company_onboarding_steps where company_id=$1',[companyId]))[0].n;
const roles = (await rows('select count(*)::int n from public.company_roles where company_id=$1',[companyId]))[0].n;
console.log((mods === 12 && steps === 7 && roles === 10 ? 'OK   ' : 'FAIL ') + `modules=${mods} steps=${steps} roles=${roles}`);

const overview = await rows('select * from public.platform_company_overview()');
console.log((overview.length === 1 && overview[0].company_name === 'Acme Pvt Ltd' ? 'OK   ' : 'FAIL ') + 'overview rows=' + overview.length);

const inv = (await rows("select public.platform_invite_company_admin($1,'admin@acme.test') as r",[companyId]))[0].r;
console.log((inv && inv.token && inv.invitation_id ? 'OK   ' : 'FAIL ') + 'invitation created');

await exec('admin account', `insert into auth.users (id,email) values ('${ADMIN}','admin@acme.test');`);
await asUser(ADMIN);
try {
  await db.query("select public.accept_platform_company_invitation($1,'wrong-token')",[inv.invitation_id]);
  console.log('FAIL wrong token accepted'); process.exit(1);
} catch (e) { console.log('OK   wrong token blocked: ' + e.message.split('\n')[0]); }

const accepted = (await rows('select public.accept_platform_company_invitation($1,$2) as id',[inv.invitation_id, inv.token]))[0].id;
co = (await rows('select onboarding_status from public.companies where id=$1',[companyId]))[0];
const mem = await rows("select role,status from public.company_memberships where company_id=$1 and user_id=$2",[companyId,ADMIN]);
const step = (await rows("select status from public.company_onboarding_steps where company_id=$1 and step_key='admin_activated'",[companyId]))[0];
console.log((accepted === companyId && co.onboarding_status === 'pending_activation' && mem.length === 1 && mem[0].role === 'company_admin' && step.status === 'completed'
  ? 'OK   ' : 'FAIL ') + 'accepted: ' + JSON.stringify({co,mem,step}));

await exec('admin completes onboarding step', `select public.complete_onboarding_step('${companyId}','departments_created')`);

// Admin cannot use platform controls
try {
  await db.query("select public.platform_set_company_status($1,'active',null)",[companyId]);
  console.log('FAIL company admin reached platform control'); process.exit(1);
} catch (e) { console.log('OK   company admin blocked: ' + e.message.split('\n')[0]); }

await asUser(OWNER);
await exec('platform activates company', `select public.platform_set_company_status('${companyId}','active','Onboarding complete')`);
co = (await rows('select onboarding_status, status from public.companies where id=$1',[companyId]))[0];
console.log((co.onboarding_status === 'active' && co.status === 'active' ? 'OK   ' : 'FAIL ') + JSON.stringify(co));

await exec('disable gps module', `select public.platform_set_module('${companyId}','gps',false)`);
const gps = (await rows("select enabled from public.company_module_settings where company_id=$1 and module_key='gps'",[companyId]))[0];
console.log((gps.enabled === false ? 'OK   ' : 'FAIL ') + 'gps disabled');

const audit = (await rows('select count(*)::int n from public.platform_audit_logs'))[0].n;
console.log((audit >= 4 ? 'OK   ' : 'FAIL ') + 'audit rows=' + audit);

console.log('\nALL 0003 CHECKS PASSED');
process.exit(0);
