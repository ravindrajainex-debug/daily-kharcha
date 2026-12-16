// Attendance v2 (migration 0007) PGlite behaviour tests.
// Covers: shift CRUD/permissions, hour calculations with breaks, grace/late,
// overnight shifts, weekly off/holiday/leave/WFH, corrections, WFH approval,
// self-approval denial, colleague search tenant scoping, RLS read isolation.
import { PGlite } from '@electric-sql/pglite';
import fs from 'node:fs';

const MIG = new URL('../../sql/migrations/', import.meta.url);
const db = new PGlite();
let fails = 0;
const rows = async (s, p = []) => (await db.query(s, p)).rows;
const ok = (cond, msg) => { if (!cond) { fails++; console.log('FAIL ' + msg); } else { console.log('OK   ' + msg); } };
const asUser = async (u) => { await db.query("select set_config('request.uid',$1,false)", [u]); };
async function expectError(label, sql, params = []) {
  try { await db.query(sql, params); ok(false, label + ' (expected error)'); }
  catch (e) { ok(true, label + ': ' + e.message.split('\n')[0]); }
}
const OWNER = '11111111-1111-1111-1111-111111111111';
const HR    = '22222222-2222-2222-2222-222222222222';
const MGR   = '33333333-3333-3333-3333-333333333333';
const EMP1  = '44444444-4444-4444-4444-444444444444';
const EMP2  = '55555555-5555-5555-5555-555555555555';
const OUT   = '66666666-6666-6666-6666-666666666666';
const CO_A  = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const CO_B  = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';

await db.exec(`
  create role authenticated; create role anon; create role service_role;
  create schema if not exists private;
  create schema auth;
  create table auth.users (id uuid primary key, email text);
  create or replace function auth.uid() returns uuid language sql stable as
    $$ select nullif(current_setting('request.uid', true), '')::uuid $$;
  create table public.profiles (
    id uuid primary key references auth.users(id), full_name text, designation text,
    account_status text default 'active', is_platform_admin boolean default false,
    platform_role text, created_at timestamptz default now());
  create table public.companies (
    id uuid primary key default gen_random_uuid(), company_name text not null,
    status text not null default 'active', contact_name text, contact_email text,
    created_at timestamptz default now());
  create table public.company_roles (
    id uuid primary key default gen_random_uuid(), company_id uuid, role_key text,
    label text, rank integer, active boolean default true);
  create table public.company_memberships (
    id uuid primary key default gen_random_uuid(), company_id uuid not null, user_id uuid not null,
    role text not null, role_id uuid, status text not null default 'active');
  create table public.company_departments (
    id uuid primary key default gen_random_uuid(), company_id uuid, name text);
  create table public.company_employees (
    id uuid primary key default gen_random_uuid(), company_id uuid, user_id uuid,
    full_name text, email text, department_id uuid, team_id uuid, team_lead_user_id uuid);
  create table public.company_attendance_settings (
    company_id uuid primary key, weekly_off_days smallint[] default '{0}',
    saturday_off_weeks integer[] default '{}');
  create table public.company_holidays (
    id uuid primary key default gen_random_uuid(), company_id uuid,
    holiday_date date, holiday_name text);
  create table public.employee_leave_requests (
    id uuid primary key default gen_random_uuid(), company_id uuid, employee_id uuid,
    leave_type text, start_date date, end_date date, reason text, status text);
  create table public.company_audit_logs (
    id bigserial primary key, company_id uuid, actor_id uuid, action text,
    entity_table text, entity_id uuid, detail jsonb default '{}', created_at timestamptz default now());
`);

await db.exec(fs.readFileSync(new URL('0007_attendance_v2.sql', MIG), 'utf8'));
console.log('OK   0007 applied');

await db.exec(`
  insert into auth.users (id, email) values
    ('${OWNER}','owner@a.test'),('${HR}','hr@a.test'),('${MGR}','mgr@a.test'),
    ('${EMP1}','emp1@a.test'),('${EMP2}','emp2@a.test'),('${OUT}','out@b.test');
  insert into public.profiles (id, full_name, designation) values
    ('${OWNER}','Owner A','Owner'),('${HR}','HR A','HR'),('${MGR}','Manager A','Manager'),
    ('${EMP1}','Emp One','Developer'),('${EMP2}','Emp Two','Developer'),('${OUT}','Outsider B','Dev');
  insert into public.companies (id, company_name, contact_name, contact_email) values
    ('${CO_A}','Company A','x','x@a.test'),('${CO_B}','Company B','y','y@b.test');
  insert into public.company_memberships (company_id, user_id, role) values
    ('${CO_A}','${OWNER}','company_owner'),('${CO_A}','${HR}','hr_admin'),('${CO_A}','${MGR}','manager'),
    ('${CO_A}','${EMP1}','employee'),('${CO_A}','${EMP2}','employee'),('${CO_B}','${OUT}','company_owner');
  insert into public.company_employees (company_id, user_id, full_name, email) values
    ('${CO_A}','${EMP1}','Emp One','emp1@a.test'),('${CO_A}','${EMP2}','Emp Two','emp2@a.test'),
    ('${CO_B}','${OUT}','Outsider B','out@b.test');
  insert into public.company_holidays (company_id, holiday_date, holiday_name) values
    ('${CO_A}','2026-12-25','Christmas');
`);
const tz = (await rows("select timezone from public.companies where id=$1", [CO_A]))[0].timezone;
ok(tz === 'Asia/Kolkata', 'companies.timezone defaults to Asia/Kolkata');

// ---- shift permissions & CRUD ----
await asUser(EMP1);
await expectError('employee cannot create shift',
  "select public.company_save_shift($1, null, 'X', '10:00', '19:00', 60, 480, 10, '{0}', '2026-12-01', null, true)", [CO_A]);

await asUser(HR);
const general = (await rows(
  "select public.company_save_shift($1, null, 'GENERAL', '10:00', '19:00', 60, 480, 10, '{0}', '2026-12-01', null, true) as j", [CO_A]))[0].j;
ok(general.name === 'GENERAL' && general.required_minutes === 480 && general.is_default === true, 'HR creates GENERAL default shift');
const night = (await rows(
  "select public.company_save_shift($1, null, 'NIGHT', '22:00', '06:00', 30, 480, 10, '{0}', '2026-12-01', null, false) as j", [CO_A]))[0].j;
ok(night.name === 'NIGHT', 'HR creates overnight NIGHT shift');

await asUser(OUT);
await expectError('outsider cannot assign shift in company A',
  "select public.company_assign_shift($1, $2, $3)", [CO_A, EMP1, general.id]);

await asUser(HR);
const ass1 = (await rows("select public.company_assign_shift($1,$2,$3,'2026-12-01') as j", [CO_A, EMP1, general.id]))[0].j;
const ass2 = (await rows("select public.company_assign_shift($1,$2,$3,'2026-12-01') as j", [CO_A, EMP2, night.id]))[0].j;
ok(ass1.shift_id === general.id && ass2.shift_id === night.id, 'HR assigns GENERAL to Emp1 and NIGHT to Emp2');

// ---- hour calculations (breaks between sessions don't count) ----
await db.exec(`
  insert into public.attendance_sessions (company_id,user_id,work_date,shift_id,clock_in_at,clock_out_at) values
    ('${CO_A}','${EMP1}','2026-12-14','${general.id}','2026-12-14 04:30:00+00','2026-12-14 07:30:00+00'),
    ('${CO_A}','${EMP1}','2026-12-14','${general.id}','2026-12-14 08:00:00+00','2026-12-14 13:00:00+00'),
    ('${CO_A}','${EMP1}','2026-12-15','${general.id}','2026-12-15 05:00:00+00','2026-12-15 13:30:00+00'),
    ('${CO_A}','${EMP2}','2026-12-15','${night.id}','2026-12-15 16:30:00+00','2026-12-16 00:30:00+00');
`);
await asUser(EMP1);
const d14 = (await rows("select public.my_attendance_day($1,'2026-12-14') as j", [CO_A]))[0].j;
ok(d14.worked_minutes === 480, 'two sessions: effective minutes = 480 (8h)');
ok(d14.gross_minutes === 510 && d14.break_minutes === 30, 'gross 510 min, break 30 min excluded');
ok(d14.on_time === true && d14.status === 'present', 'on time within 10 min grace -> present');
const d15 = (await rows("select public.my_attendance_day($1,'2026-12-15') as j", [CO_A]))[0].j;
ok(d15.on_time === false && d15.status === 'late', '25 min late -> late status');

await asUser(EMP2);
const dNight = (await rows("select public.my_attendance_day($1,'2026-12-15') as j", [CO_A]))[0].j;
ok(dNight.worked_minutes === 480 && dNight.on_time === true, 'overnight shift computes 8h and on-time');

// flags: weekly off (Sunday 2026-12-20), holiday (2026-12-25), approved leave (2026-12-22)
const dSun = (await rows("select public.my_attendance_day($1,'2026-12-20') as j", [CO_A]))[0].j;
ok(dSun.is_weekly_off === true && dSun.status === 'weekly_off', 'Sunday flagged weekly_off');
const dHol = (await rows("select public.my_attendance_day($1,'2026-12-25') as j", [CO_A]))[0].j;
ok(dHol.is_holiday === true && dHol.status === 'holiday', 'holiday flagged');
await db.exec(`insert into public.employee_leave_requests (company_id,employee_id,leave_type,start_date,end_date,reason,status)
  values ('${CO_A}','${EMP1}','Casual','2026-12-22','2026-12-22','x','approved')`);
await asUser(EMP1);
const dLev = (await rows("select public.my_attendance_day($1,'2026-12-22') as j", [CO_A]))[0].j;
ok(dLev.is_leave === true && dLev.status === 'leave', 'approved leave flagged');

// ---- history & stats ----
const hist = (await rows("select public.my_attendance_history($1,'2026-12-14','2026-12-16') as j", [CO_A]))[0].j;
ok(Array.isArray(hist.days) && hist.days.length === 3, 'history returns one row per day');
const stats = (await rows("select public.my_attendance_stats($1,'2026-12-01') as j", [CO_A]))[0].j;
ok(stats.my_avg_minutes === 495, 'monthly average minutes over 2 worked days = (480+510)/2 = 495');
ok(stats.on_time_percent === 50, 'on-time percent = 50% (1 early, 1 late)');

// ---- clock in/out RPC ----
await asUser(EMP1);
const cin = (await rows("select public.attendance_clock_in($1) as j", [CO_A]))[0].j;
ok(cin.status === 'working' && cin.open_sessions === 1, 'clock in creates open session');
await expectError('second clock in blocked while open session exists', "select public.attendance_clock_in($1)", [CO_A]);
const cout = (await rows("select public.attendance_clock_out(null) as j"))[0].j;
ok(cout.open_sessions === 0 && cout.session_count >= 1, 'clock out closes the open session');

// ---- missed punch correction + manager approval + no self approval ----
await db.exec(`insert into public.attendance_sessions (company_id,user_id,work_date,shift_id,clock_in_at,clock_out_at)
  values ('${CO_A}','${EMP1}','2026-12-16','${general.id}','2026-12-16 04:30:00+00',null)`);
const openSess = (await rows("select id from public.attendance_sessions where company_id=$1 and user_id=$2 and work_date='2026-12-16'", [CO_A, EMP1]))[0].id;
const corr = (await rows("select public.request_attendance_correction($1,$2,null,null,'2026-12-16 13:00:00+00','Forgot to punch out') as j", [CO_A, openSess]))[0].j;
ok(corr.status === 'pending', 'missed clock-out correction created');
await asUser(EMP1);
await expectError('employee cannot review own correction', "select public.review_attendance_correction($1,true,'ok')", [corr.id]);
await asUser(MGR);
const rev = (await rows("select public.review_attendance_correction($1,true,'approved') as j", [corr.id]))[0].j;
ok(rev.status === 'approved', 'manager approves correction');
const fixed = (await rows("select clock_out_at from public.attendance_sessions where id=$1", [openSess]))[0];
ok(fixed.clock_out_at !== null, 'approved correction fills missing clock_out_at');

// ---- WFH + approval ----
await asUser(EMP1);
const wfh = (await rows("select public.apply_wfh($1,'2026-12-23','2026-12-23','Work from home') as j", [CO_A]))[0].j;
ok(wfh.status === 'pending', 'WFH request created pending');
await expectError('employee cannot approve own WFH',
  "select public.review_attendance_request($1,true,'ok')", [wfh.id]);
await asUser(MGR);
const wfhOk = (await rows("select public.review_attendance_request($1,true,'ok') as j", [wfh.id]))[0].j;
ok(wfhOk.status === 'approved', 'manager approves WFH');
await asUser(EMP1);
const dWfh = (await rows("select public.my_attendance_day($1,'2026-12-23') as j", [CO_A]))[0].j;
ok(dWfh.is_wfh === true && dWfh.status === 'wfh', 'approved WFH day flagged wfh');

// ---- tenant scoping + colleague search ----
await asUser(OUT);
await expectError('outsider cannot clock in to company A', "select public.attendance_clock_in($1)", [CO_A]);
await expectError('outsider cannot save shift in company A',
  "select public.company_save_shift($1, null, 'X', '10:00', '19:00', 60, 480, 10, '{0}', '2026-12-01', null, true)", [CO_A]);
await expectError('cross-tenant colleague search denied',
  "select * from public.dashboard_colleague_search($1,'Emp')", [CO_A]);
await asUser(EMP1);
const srchA = await rows("select * from public.dashboard_colleague_search($1,'Dev')", [CO_A]);
ok(srchA.length >= 2 && srchA.every(r => r.full_name !== 'Outsider B'), 'colleague search scoped to company A');

// ---- RLS isolation (as authenticated role) ----
await db.exec("set role authenticated");
const visible = await rows("select count(*)::int n from public.attendance_sessions where user_id=$1", [EMP2]);
ok(visible[0].n === 0, 'RLS: Emp1 cannot select Emp2 attendance sessions');
await db.exec("reset role");

console.log(fails === 0 ? 'ALL CHECKS PASSED' : fails + ' CHECK(S) FAILED');
process.exit(fails === 0 ? 0 : 1);
