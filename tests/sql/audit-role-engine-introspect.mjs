import { PGlite } from '@electric-sql/pglite';
import fs from 'node:fs';
const MIG = new URL('file:///D:/Claude_Code/Projects/daily-kharcha/sql/migrations/');
const db = new PGlite();
await db.exec(`
  create role authenticated; create role anon; create role service_role;
  create schema auth;
  create table auth.users (id uuid primary key, email text);
  create or replace function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.uid', true), '')::uuid $$;
  create table public.profiles (id uuid primary key references auth.users(id), full_name text, mobile text, designation text, account_status text default 'active', is_platform_admin boolean default false, created_at timestamptz default now());
  create table public.companies (id uuid primary key default gen_random_uuid(), company_name text not null, contact_name text, contact_email text, contact_mobile text, address text, owner_user_id uuid, status text not null default 'pending', created_at timestamptz default now());
  create table public.company_memberships (id uuid primary key default gen_random_uuid(), company_id uuid not null references public.companies(id), user_id uuid not null references auth.users(id), role text not null, status text not null default 'active', created_at timestamptz default now());
  create table public.company_subscriptions (id uuid primary key default gen_random_uuid(), company_id uuid references public.companies(id), status text, created_at timestamptz default now());
  create table public.expenses (id uuid primary key default gen_random_uuid(), company_id uuid not null references public.companies(id), user_id uuid not null references auth.users(id), expense_date date, category text, travel_mode text, from_location text, to_location text, description text, receipt_number text, amount numeric(14,2), status text not null default 'draft', created_at timestamptz default now());
  create table public.employee_leave_requests (id uuid primary key default gen_random_uuid(), company_id uuid not null references public.companies(id), employee_id uuid not null references auth.users(id), leave_type text, start_date date, end_date date, status text not null default 'pending', created_at timestamptz default now());
`);
for (const f of ['0001_company_roles.sql','0002_approval_workflow.sql','0003_platform_tenancy.sql','0004_org_structure.sql','0005_role_engine_v2.sql']) await db.exec(fs.readFileSync(new URL(f,MIG),'utf8'));
const q = async (s) => (await db.query(s)).rows;
console.log('CURRENT USER', (await q('select current_user, session_user'))[0]);
console.log('\n== TABLES ==');
console.log((await q(`select tablename, rowsecurity from pg_tables where schemaname='public' order by tablename`)).map(r=>r.tablename+(r.rowsecurity?' [RLS]':' [NO RLS]')).join('\n'));
console.log('\n== POLICIES ==');
for (const r of await q(`select tablename, policyname, cmd, qual from pg_policies where schemaname='public' order by tablename, policyname`)) console.log(`${r.tablename} | ${r.policyname} | ${r.cmd} | ${String(r.qual).slice(0,110)}`);
console.log('\n== PUBLIC FUNCTIONS (security definer / search_path) ==');
for (const r of await q(`select n.nspname, p.proname, p.prosecdef, p.proconfig, pg_get_function_identity_arguments(p.oid) args from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname in ('public','private') order by n.nspname, p.proname`)) console.log(`${r.nspname}.${r.proname}(${r.args}) definer=${r.prosecdef} cfg=${JSON.stringify(r.proconfig)}`);
console.log('\n== TRIGGERS ==');
for (const r of await q(`select tgname, tgrelid::regclass tbl, pg_get_triggerdef(oid) def from pg_trigger where not tgisinternal order by tgname`)) console.log(`${r.tgname} on ${r.tbl}`);
console.log('\n== AUTHENTICATED TABLE PRIVILEGES ==');
for (const r of await q(`select t.tablename, has_table_privilege('authenticated', format('public.%I',t.tablename), 'SELECT') sel, has_table_privilege('authenticated', format('public.%I',t.tablename), 'INSERT') ins, has_table_privilege('authenticated', format('public.%I',t.tablename), 'UPDATE') upd, has_table_privilege('authenticated', format('public.%I',t.tablename), 'DELETE') del from pg_tables t where schemaname='public' order by tablename`)) console.log(`${r.tablename}: S=${r.sel} I=${r.ins} U=${r.upd} D=${r.del}`);
console.log('\n== PLATFORM CONSTRAINT NAMES ==');
for (const r of await q(`select conname, pg_get_constraintdef(oid) def from pg_constraint where conname ilike '%platform%' order by conname`)) console.log(`${r.conname}: ${r.def.slice(0,160)}`);
console.log('\n== FUNCTIONS MENTIONING LEGACY ROLE TEXT / LEGACY PERM KEYS ==');
for (const r of await q(`select n.nspname||'.'||p.proname f, p.prosrc from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and (p.prosrc ~* 'company_owner|hr_admin|company_admin|''employees''|''configure''|''finance''|''expense_approve''|''leave_approve''') order by f`)) {
  const hits = [...new Set((r.prosrc.match(/'company_owner'|'hr_admin'|'company_admin'|'employees'|'configure'|'finance'|'expense_approve'|'leave_approve'/g)||[]))];
  console.log(`${r.f}: ${hits.join(', ')}`);
}
console.log('\n== VIEWS ==');
for (const r of await q(`select viewname, definition from pg_views where schemaname='public'`)) console.log(r.viewname + ' :: ' + String(r.definition).replace(/\s+/g,' ').slice(0,120));
