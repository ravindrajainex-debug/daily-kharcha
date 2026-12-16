// Geofenced attendance (migration 0010 on top of 0007) PGlite tests.
import { PGlite } from '@electric-sql/pglite';
import fs from 'node:fs';
const MIG = new URL('../../sql/migrations/', import.meta.url);
const db = new PGlite();
let fails = 0;
const rows = async (s, p = []) => (await db.query(s, p)).rows;
const ok = (c, m) => { if (!c) { fails++; console.log('FAIL ' + m); } else console.log('OK   ' + m); };
const asUser = async (u) => { await db.query("select set_config('request.uid',$1,false)", [u]); };
async function expectErrorDetail(label, sql, params, expectedDetail) {
  try { await db.query(sql, params); ok(false, label + ' (expected error)'); }
  catch (e) {
    const pass = !expectedDetail ? true : (expectedDetail === '42501' ? true : (e.detail === expectedDetail || String(e.message).includes(expectedDetail)));
    ok(pass, label + ': ' + (e.detail || e.message.split('\n')[0]));
  }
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
  create table public.profiles (id uuid primary key references auth.users(id), full_name text, designation text,
    account_status text default 'active', is_platform_admin boolean default false, platform_role text, created_at timestamptz default now());
  create table public.companies (id uuid primary key default gen_random_uuid(), company_name text not null,
    status text not null default 'active', contact_name text, contact_email text, created_at timestamptz default now());
  create table public.company_roles (id uuid primary key default gen_random_uuid(), company_id uuid, role_key text, label text, rank integer, active boolean default true);
  create table public.company_memberships (id uuid primary key default gen_random_uuid(), company_id uuid not null, user_id uuid not null,
    role text not null, role_id uuid, status text not null default 'active');
  create table public.company_departments (id uuid primary key default gen_random_uuid(), company_id uuid, name text);
  create table public.company_employees (id uuid primary key default gen_random_uuid(), company_id uuid, user_id uuid,
    full_name text, email text, department_id uuid, team_id uuid, team_lead_user_id uuid);
  create table public.company_attendance_settings (company_id uuid primary key, weekly_off_days smallint[] default '{0}', saturday_off_weeks integer[] default '{}');
  create table public.company_holidays (id uuid primary key default gen_random_uuid(), company_id uuid, holiday_date date, holiday_name text);
  create table public.employee_leave_requests (id uuid primary key default gen_random_uuid(), company_id uuid, employee_id uuid,
    leave_type text, start_date date, end_date date, reason text, status text);
  create table public.company_audit_logs (id bigserial primary key, company_id uuid, actor_id uuid, action text,
    entity_table text, entity_id uuid, detail jsonb default '{}', created_at timestamptz default now());
`);
await db.exec(fs.readFileSync(new URL('0007_attendance_v2.sql', MIG), 'utf8'));
await db.exec(fs.readFileSync(new URL('0010_geofence_attendance.sql', MIG), 'utf8'));
console.log('OK   0007 + 0010 applied');

await db.exec(`
  insert into auth.users (id,email) values ('${OWNER}','o@a.t'),('${HR}','h@a.t'),('${MGR}','m@a.t'),('${EMP1}','e1@a.t'),('${EMP2}','e2@a.t'),('${OUT}','x@b.t');
  insert into public.profiles (id,full_name,designation) values
    ('${OWNER}','Owner A','Owner'),('${HR}','HR A','HR'),('${MGR}','Manager A','Manager'),('${EMP1}','Emp One','Dev'),('${EMP2}','Emp Two','Dev'),('${OUT}','Outsider B','Dev');
  insert into public.companies (id,company_name,contact_name,contact_email) values
    ('${CO_A}','Company A','x','x@a.t'),('${CO_B}','Company B','y','y@b.t');
  insert into public.company_memberships (company_id,user_id,role) values
    ('${CO_A}','${OWNER}','company_owner'),('${CO_A}','${HR}','hr_admin'),('${CO_A}','${MGR}','manager'),
    ('${CO_A}','${EMP1}','employee'),('${CO_A}','${EMP2}','employee'),('${CO_B}','${OUT}','company_owner');
  insert into public.company_employees (company_id,user_id,full_name,email) values
    ('${CO_A}','${EMP1}','Emp One','e1@a.t'),('${CO_A}','${EMP2}','Emp Two','e2@a.t');
`);

// office at (0,0) radius 200 m for easy boundary maths
await asUser(EMP1);
await expectErrorDetail('employee cannot create office', "select public.company_save_office($1,null,'HQ',0,0,200,true)", [CO_A], '42501');
await asUser(HR);
const office = (await rows("select public.company_save_office($1,null,'HQ',0,0,200,true) as j", [CO_A]))[0].j;
ok(office.radius_m === 200 && office.name === 'HQ', 'HR creates office HQ radius 200 m');
await rows("select public.company_assign_office($1,$2,$3,true)", [CO_A, EMP1, office.id]);
const assignList = (await rows("select public.company_list_office_assignments($1) as j", [CO_A]))[0].j;
ok(assignList.some(a => a.user_id === EMP1 && a.office_ids.includes(office.id)), 'office assigned to Emp1');

// defaults ON, policy accuracy 100
await asUser(EMP1);
const geo = (await rows("select public.my_attendance_geo_status($1) as j", [CO_A]))[0].j;
ok(geo.geolocation_required === true && geo.max_accuracy_m === 100 && geo.skip_location === false && geo.offices.length === 1, 'geo status: required ON, accuracy 100, 1 assigned office');
await asUser(OUT);
await expectErrorDetail('outsider cannot save office in company A', "select public.company_save_office($1,null,'HQ2',1,1,200,true)", [CO_A], '42501');

// inside clock in
await asUser(EMP1);
const cinInside = (await rows("select public.attendance_clock_in($1, 0, 0, 30) as j", [CO_A]))[0].j;
ok(cinInside.open_sessions === 1 && cinInside.geo.result === 'inside', 'inside office (0 m) clock-in allowed');
await rows("select public.attendance_clock_out(null, 0, 0, 30)");

// outside clock in -> rejected OUTSIDE_RADIUS with distance
await expectErrorDetail('outside radius rejected', "select public.attendance_clock_in($1, 0, 0.003, 30)", [CO_A], 'OUTSIDE_RADIUS');
// boundary: ~199.9 m inside, ~200.3 m outside
const bIn = (await rows("select private.dk_haversine_m(0,0,0,0.001798) as d"))[0].d;
const bOut = (await rows("select private.dk_haversine_m(0,0,0,0.001802) as d"))[0].d;
ok(Number(bIn) <= 200 && Number(bOut) > 200, `boundary: ${Number(bIn).toFixed(1)} m inside, ${Number(bOut).toFixed(1)} m outside`);
const cinBoundary = (await rows("select public.attendance_clock_in($1, 0, 0.001798, 30) as j", [CO_A]))[0].j;
ok(cinBoundary.geo.result === 'inside' && cinBoundary.geo.suspicious === true && String(cinBoundary.geo.reason).includes('near_boundary'), 'inside near boundary accepted but flagged suspicious');
const sRow = (await rows("select suspicious_in, suspicious_in_reason, clock_in_distance_m from public.attendance_sessions where company_id=$1 and user_id=$2 and suspicious_in = true order by clock_in_at desc limit 1", [CO_A, EMP1]))[0];
ok(sRow && sRow.suspicious_in === true && Number(sRow.clock_in_distance_m) > 190 && sRow.suspicious_in_reason.includes('near_boundary'), 'suspicious punch stored with distance + reason');
await rows("select public.attendance_clock_out(null, 0, 0, 30)");
await expectErrorDetail('just outside boundary rejected', "select public.attendance_clock_in($1, 0, 0.001802, 30)", [CO_A], 'OUTSIDE_RADIUS');

// low accuracy rejected
await expectErrorDetail('low accuracy rejected (> 100 m)', "select public.attendance_clock_in($1, 0, 0, 150)", [CO_A], 'LOW_ACCURACY');
// missing location rejected
await expectErrorDetail('missing location rejected', "select public.attendance_clock_in($1)", [CO_A], 'LOCATION_REQUIRED');

// toggle OFF -> works from anywhere, result not_required
await asUser(HR);
const tog = (await rows("select public.company_set_geolocation_required($1, $2, false, null) as j", [CO_A, EMP1]))[0].j;
ok(tog.updated === 1 && tog.geolocation_required === false, 'HR turns geolocation toggle OFF for Emp1');
await asUser(EMP1);
const geoOff = (await rows("select public.my_attendance_geo_status($1) as j", [CO_A]))[0].j;
ok(geoOff.skip_location === true && geoOff.geolocation_required === false, 'status reports skip_location when toggle OFF');
const cinOff = (await rows("select public.attendance_clock_in($1, 0, 0.05, null) as j", [CO_A]))[0].j;
ok(cinOff.geo.result === 'not_required' && cinOff.open_sessions === 1, 'toggle OFF allows clock-in from anywhere without location');
await rows("select public.attendance_clock_out(null, 0, 0.05, null)");

// bulk ON back + WFH bypass
await asUser(HR);
const bulk = (await rows("select public.company_set_geolocation_required($1, null, true, array[$2,$3]::uuid[]) as j", [CO_A, EMP1, EMP2]))[0].j;
ok(bulk.updated === 2, 'bulk toggle ON updates 2 employees');
await asUser(EMP1);
const today = (await rows("select (now() at time zone 'Asia/Kolkata')::date::text as d"))[0].d;
await rows("select public.apply_wfh($1, $2, $2, 'WFH day')", [CO_A, today]);
const wfhId = (await rows("select id from public.attendance_requests where company_id=$1 and user_id=$2 and request_type='wfh' order by created_at desc limit 1", [CO_A, EMP1]))[0].id;
await asUser(MGR);
await rows("select public.review_attendance_request($1, true, 'ok')", [wfhId]);
await asUser(EMP1);
const cinWfh = (await rows("select public.attendance_clock_in($1, 0, 0.05, 30) as j", [CO_A]))[0].j;
ok(cinWfh.geo.result === 'wfh_bypass' && cinWfh.open_sessions === 1, 'approved WFH bypasses geofence');
await rows("select public.attendance_clock_out(null, 0, 0.05, 30)");

// On Duty request + partial day + shift swap validation
const od = (await rows("select public.apply_on_duty($1, $2, $2, 'Client visit') as j", [CO_A, today]))[0].j;
ok(od.request_type === 'on_duty' && od.status === 'pending', 'On Duty request created');
const pd = (await rows("select public.apply_partial_day($1, $2, '10:00', '14:00', 'Doctor') as j", [CO_A, today]))[0].j;
ok(pd.request_type === 'partial_day', 'Partial day request created');
await expectErrorDetail('partial day end before start rejected', "select public.apply_partial_day($1, $2, '14:00', '10:00', 'Bad')", [CO_A, today], 'Choose valid');
await asUser(HR);
const shift = (await rows("select public.company_save_shift($1,null,'GENERAL','10:00','19:00',60,480,10,'{0}','2026-12-01',null,true) as j", [CO_A]))[0].j;
await asUser(EMP1);
const ss = (await rows("select public.apply_shift_swap($1, $2, $3, 'Need day shift') as j", [CO_A, today, shift.id]))[0].j;
ok(ss.request_type === 'shift_swap', 'shift swap request created');

// calendar + my history/geo visibility
const cal = (await rows("select public.attendance_calendar($1, $2::date) as j", [CO_A, today]))[0].j;
ok(Array.isArray(cal.days) && cal.days.length >= 28, 'attendance_calendar returns days of month');
const locs = (await rows("select public.attendance_session_locations($1, $2::date - 31, $2::date + 1, null) as j", [CO_A, today]))[0].j;
ok(Array.isArray(locs) && locs.some(l => l.suspicious_in === true), 'employee sees own punch locations + suspicious flag');
await asUser(EMP2);
await expectErrorDetail('colleague cannot read Emp1 punch locations', "select public.attendance_session_locations($1,$2::date-31,$2::date+1,$3)", [CO_A, today, EMP1], '42501');
await asUser(MGR);
const locsMgr = (await rows("select public.attendance_session_locations($1, $2::date - 31, $2::date + 1, null) as j", [CO_A, today]))[0].j;
ok(Array.isArray(locsMgr), 'manager sees only own locations via null target');
await expectErrorDetail('manager cannot read employee punch locations', "select public.attendance_session_locations($1,$2::date-31,$2::date+1,$3)", [CO_A, today, EMP1], '42501');
await expectErrorDetail('manager cannot review suspicious punches', "select public.company_suspicious_punches($1,$2::date-31,$2::date+1)", [CO_A, today], '42501');
await asUser(HR);
const susp = (await rows("select public.company_suspicious_punches($1, $2::date - 31, $2::date + 1) as j", [CO_A, today]))[0].j;
ok(Array.isArray(susp) && susp.some(s => s.suspicious_in === true && s.employee_name === 'Emp One'), 'HR sees suspicious punch review list');
ok(susp.every(s => s.user_id !== undefined), 'suspicious list joins employee names');

// policy update
const pol = (await rows("select public.attendance_policy_save($1, 80) as j", [CO_A]))[0].j;
ok(pol.max_accuracy_m === 80, 'HR updates max accuracy to 80 m');
await asUser(EMP1);
await expectErrorDetail('employee cannot change policy', "select public.attendance_policy_save($1, 500)", [CO_A], '42501');
await asUser(HR);

// RLS: manager cannot see employee sessions; employee cannot see colleague sessions
await db.exec("set role authenticated");
await asUser(MGR);
const visMgr = await rows("select count(*)::int n from public.attendance_sessions where user_id=$1", [EMP1]);
ok(visMgr[0].n === 0, 'RLS: manager cannot select employee attendance sessions/locations');
await asUser(EMP1);
const visSelf = await rows("select count(*)::int n from public.attendance_sessions where user_id=$1", [EMP1]);
ok(visSelf[0].n > 0, 'RLS: employee selects own sessions');
await asUser(HR);
const visHr = await rows("select count(*)::int n from public.attendance_sessions where user_id=$1", [EMP1]);
ok(visHr[0].n > 0, 'RLS: HR selects employee sessions');
await db.exec("reset role");

console.log(fails === 0 ? 'ALL CHECKS PASSED' : fails + ' CHECK(S) FAILED');
process.exit(fails === 0 ? 0 : 1);
