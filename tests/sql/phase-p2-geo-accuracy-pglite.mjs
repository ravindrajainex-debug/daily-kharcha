// Geofence accuracy rules (0012): 50/115/200/300 m accuracy inside/outside radius,
// per-office configurable limit+max, accuracy-above-limit HR flag, manual punch.
import { PGlite } from '@electric-sql/pglite';
import fs from 'node:fs';
const MIG = new URL('../../sql/migrations/', import.meta.url);
const db = new PGlite(); let fails = 0;
const rows = async (s, p = []) => (await db.query(s, p)).rows;
const ok = (c, m) => { if (!c) { fails++; console.log('FAIL ' + m); } else console.log('OK   ' + m); };
const asUser = async (u) => db.query("select set_config('request.uid',$1,false)", [u]);
const U = { OWNER:'11111111-1111-1111-1111-111111111111', HR:'22222222-2222-2222-2222-222222222222', MGR:'33333333-3333-3333-3333-333333333333', EMP:'44444444-4444-4444-4444-444444444444' };
const CO='aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
await db.exec(`
  create role authenticated; create role anon; create role service_role;
  create schema if not exists private; create schema auth;
  create table auth.users(id uuid primary key,email text);
  create or replace function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.uid',true),'')::uuid $$;
  create table public.profiles(id uuid primary key references auth.users(id),full_name text,designation text,account_status text default 'active',is_platform_admin boolean default false,platform_role text,created_at timestamptz default now());
  create table public.companies(id uuid primary key default gen_random_uuid(),company_name text,status text default 'active',contact_name text,contact_email text,created_at timestamptz default now());
  create table public.company_roles(id uuid primary key default gen_random_uuid(),company_id uuid,role_key text,label text,rank integer,active boolean default true);
  create table public.company_memberships(id uuid primary key default gen_random_uuid(),company_id uuid,user_id uuid,role text,role_id uuid,status text default 'active');
  create table public.company_departments(id uuid primary key default gen_random_uuid(),company_id uuid,name text);
  create table public.company_employees(id uuid primary key default gen_random_uuid(),company_id uuid,user_id uuid,full_name text,email text,department_id uuid,team_id uuid,team_lead_user_id uuid,reporting_to_user_id uuid,joining_date date);
  create table public.company_attendance_settings(company_id uuid primary key,weekly_off_days smallint[] default '{0}',saturday_off_weeks integer[] default '{}');
  create table public.company_holidays(id uuid primary key default gen_random_uuid(),company_id uuid,holiday_date date,holiday_name text);
  create table public.employee_leave_requests(id uuid primary key default gen_random_uuid(),company_id uuid,employee_id uuid,leave_type text,start_date date,end_date date,reason text,status text);
  create table public.company_audit_logs(id bigserial primary key,company_id uuid,actor_id uuid,action text,entity_table text,entity_id uuid,detail jsonb default '{}',created_at timestamptz default now());
`);
await db.exec(fs.readFileSync(new URL('0007_attendance_v2.sql', MIG), 'utf8'));
await db.exec(fs.readFileSync(new URL('0010_geofence_attendance.sql', MIG), 'utf8'));
await db.exec("create or replace function private.dk_require(p_company uuid, p_perm text, p_user uuid default auth.uid()) returns void language sql stable as $$ select 1 $$;");
await db.exec(fs.readFileSync(new URL('0012_geofence_accuracy.sql', MIG), 'utf8'));
console.log('OK   0007+0010+0012 applied');
await db.exec(`
  insert into auth.users values ('${U.OWNER}','o@t'),('${U.HR}','h@t'),('${U.MGR}','m@t'),('${U.EMP}','e@t');
  insert into public.profiles(id,full_name,designation) values ('${U.OWNER}','Owner','Owner'),('${U.HR}','HR','HR'),('${U.MGR}','Manager','Manager'),('${U.EMP}','Emp','Dev');
  insert into public.companies(id,company_name,contact_name,contact_email) values ('${CO}','Co','x','x@t');
  insert into public.company_memberships(company_id,user_id,role) values ('${CO}','${U.OWNER}','company_owner'),('${CO}','${U.HR}','hr_admin'),('${CO}','${U.MGR}','manager'),('${CO}','${U.EMP}','employee');
  insert into public.company_employees(company_id,user_id,full_name,email) values ('${CO}','${U.EMP}','Emp','e@t');
`);
await asUser(U.HR);
const office = (await rows("select public.company_save_office($1,null,'HQ',0,0,200,true,null,null) as j",[CO]))[0].j;
ok(office.accuracy_limit_m === 150 && office.accuracy_max_m === 250 && office.radius_m === 200, 'new office defaults: limit 150, max 250, radius 200');
await rows("select public.company_assign_office($1,$2,$3,true)",[CO,U.EMP,office.id]);
// inside point ≈ 100m north (0,0.0009), outside ≈ 333m (0,0.003)
const inside = [0, 0.0009], outside = [0, 0.003];
async function chk(lat,lng,acc){ return (await rows("select private.dk_geo_check($1,$2,current_date::date,$3,$4,$5) as j",[CO,U.EMP,lat,lng,acc]))[0].j; }
let g;
g = await chk(...inside, 50); ok(g.ok === true && g.result === 'inside' && !g.suspicious, 'accuracy 50 m inside radius -> allowed, no flag');
g = await chk(...inside, 115); ok(g.ok === true && g.result === 'inside' && !g.suspicious, 'accuracy 115 m inside radius (within 150 limit) -> allowed, no flag');
g = await chk(...inside, 200); ok(g.ok === true && g.result === 'inside' && g.suspicious === true && g.reason.includes('accuracy_above_limit'), 'accuracy 200 m inside radius (above limit, <=250) -> allowed + flagged for HR review');
g = await chk(...inside, 300); ok(g.ok === false && g.error_code === 'LOW_ACCURACY' && /Maximum allowed is ±250 m/.test(g.message), 'accuracy 300 m inside radius -> rejected (LOW_ACCURACY, max 250)');
g = await chk(...outside, 50); ok(g.ok === false && g.error_code === 'OUTSIDE_RADIUS' && /allowed office radius 200 m/.test(g.message) && g.distance_m > 330, 'accuracy 50 m outside radius -> rejected with distance');
g = await chk(...outside, 115); ok(g.ok === false && g.error_code === 'OUTSIDE_RADIUS', 'accuracy 115 m outside radius -> rejected with distance');
g = await chk(...outside, 200); ok(g.ok === false && g.error_code === 'OUTSIDE_RADIUS', 'accuracy 200 m outside radius -> rejected with distance');
g = await chk(...outside, 300); ok(g.ok === false && g.error_code === 'LOW_ACCURACY', 'accuracy 300 m outside radius -> rejected');
// per-office configurable limits
const cust = (await rows("select public.company_save_office($1,$2,'HQ',0,0,200,true,100,180) as j",[CO,office.id]))[0].j;
ok(cust.accuracy_limit_m === 100 && cust.accuracy_max_m === 180, 'HR configures per-office limit 100 / max 180');
g = await chk(...inside, 115); ok(g.ok === true && g.suspicious === true && g.reason.includes('accuracy_above_limit'), 'custom limit 100: 115 m inside -> allowed + flagged');
g = await chk(...inside, 200); ok(g.ok === false && g.error_code === 'LOW_ACCURACY', 'custom max 180: 200 m inside -> rejected');
await rows("select public.company_save_office($1,$2,'HQ',0,0,200,true,150,250) as j",[CO,office.id]);
// manual punch
await asUser(U.EMP);
const mp = (await rows("select public.request_manual_punch($1,'in',now(),0,0.003,300,'GPS weak near office') as j",[CO]))[0].j;
ok(mp.status === 'pending' && mp.attempted_result === 'low_accuracy' && Number(mp.attempted_distance_m) > 300, 'manual punch request stores attempted time/location/result');
const corr = (await rows("select attempted_at,attempted_lat,attempted_lng,attempted_accuracy_m,attempted_distance_m,attempted_result from public.attendance_corrections where id=$1",[mp.id]))[0];
ok(corr.attempted_at !== null && Number(corr.attempted_accuracy_m) === 300 && corr.attempted_result === 'low_accuracy', 'attempted details persisted for manager approval');
// manager approves manual punch -> session created
await asUser(U.MGR);
const rev = (await rows("select public.review_attendance_correction($1,true,'approved') as j",[mp.id]))[0].j;
ok(rev.status === 'approved', 'manager approves manual punch');
const sess = (await rows("select count(*)::int n from public.attendance_sessions where company_id=$1 and user_id=$2",[CO,U.EMP]))[0].n;
ok(sess === 1, 'approved manual punch creates attendance session');
console.log(fails===0?'ALL CHECKS PASSED':fails+' CHECK(S) FAILED'); process.exit(fails===0?0:1);
