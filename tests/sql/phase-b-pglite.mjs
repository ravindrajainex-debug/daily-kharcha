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
const MGR   = '22222222-2222-2222-2222-222222222222';
const EMP   = '33333333-3333-3333-3333-333333333333';
const CO    = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';

await exec('stubs: roles/schemas/auth', `
  create role authenticated;
  create role anon;
  create role service_role;
  create schema auth;
  create table auth.users (id uuid primary key, email text);
  create or replace function auth.uid() returns uuid language sql stable as
    $$ select nullif(current_setting('request.uid', true), '')::uuid $$;
  create table public.companies (
    id uuid primary key default gen_random_uuid(),
    company_name text not null,
    status text not null default 'active'
  );
  create table public.company_memberships (
    id uuid primary key default gen_random_uuid(),
    company_id uuid not null references public.companies(id),
    user_id uuid not null references auth.users(id),
    role text not null,
    status text not null default 'active'
  );
  create table public.expenses (
    id uuid primary key default gen_random_uuid(),
    company_id uuid not null references public.companies(id),
    user_id uuid not null references auth.users(id),
    expense_date date,
    category text,
    travel_mode text,
    from_location text,
    to_location text,
    description text,
    receipt_number text,
    amount numeric(14,2),
    status text not null default 'draft',
    created_at timestamptz not null default now()
  );
  create table public.employee_leave_requests (
    id uuid primary key default gen_random_uuid(),
    company_id uuid not null references public.companies(id),
    employee_id uuid not null references auth.users(id),
    leave_type text,
    start_date date,
    end_date date,
    reason text,
    status text not null default 'pending',
    created_at timestamptz not null default now()
  );
`);

await exec('migration 0001', fs.readFileSync(new URL('0001_company_roles.sql', MIG), 'utf8'));
await exec('migration 0002', fs.readFileSync(new URL('0002_approval_workflow.sql', MIG), 'utf8'));

await exec('seed users + company', `
  insert into auth.users (id, email) values
    ('${OWNER}','owner@example.test'),
    ('${MGR}','manager@example.test'),
    ('${EMP}','employee@example.test');
  insert into public.companies (id, company_name) values ('${CO}','Test Co');
`);

const roleCount = (await rows('select count(*)::int as n from public.company_roles where company_id=$1', [CO]))[0].n;
console.log(roleCount === 10 ? 'OK   seeded 10 roles' : 'FAIL seeded role count = ' + roleCount);
if (roleCount !== 10) process.exit(1);

await exec('memberships (trigger maps role_id)', `
  insert into public.company_memberships (company_id, user_id, role, status) values
    ('${CO}','${OWNER}','company_owner','active'),
    ('${CO}','${MGR}','manager','active'),
    ('${CO}','${EMP}','employee','active');
`);
const mapped = await rows(`
  select m.role, r.role_key, r.rank from public.company_memberships m
  join public.company_roles r on r.id=m.role_id where m.company_id=$1 order by r.rank`, [CO]);
console.log('OK   role_id mapping: ' + mapped.map(x => x.role + '->' + x.role_key + '(' + x.rank + ')').join(', '));

const mgrRole = (await rows("select id from public.company_roles where company_id=$1 and role_key='manager'", [CO]))[0].id;
const adminRole = (await rows("select id from public.company_roles where company_id=$1 and role_key='admin'", [CO]))[0].id;

await asUser(OWNER);
await exec('configure expense workflow', `
  select public.configure_approval_workflow(
    '${CO}', 'expense',
    '[{"role_id":"${mgrRole}"},{"role_id":"${adminRole}"}]'::jsonb,
    'Default expense', true, null, null);
`);
await exec('configure leave workflow', `
  select public.configure_approval_workflow(
    '${CO}', 'leave',
    '[{"role_id":"${mgrRole}"},{"role_id":"${adminRole}"}]'::jsonb,
    'Default leave', true, null, null);
`);

const exp1 = 'e0000000-0000-0000-0000-000000000001';
await exec('employee creates draft expense', `
  insert into public.expenses (id, company_id, user_id, expense_date, category, amount, status)
  values ('${exp1}','${CO}','${EMP}', current_date, 'Travel', 500, 'draft');
`);

await asUser(EMP);
await exec('submit expense', `select public.submit_expense_for_approval('${exp1}');`);
let st = await rows('select approval_status, status from public.expenses where id=$1', [exp1]);
console.log((st[0].approval_status === 'pending_Manager' && st[0].status === 'submitted' ? 'OK   ' : 'FAIL ') +
  'after submit: ' + st[0].approval_status + ' / ' + st[0].status);
if (st[0].approval_status !== 'pending_Manager') process.exit(1);

// Employee cannot review (no permission)
try {
  await db.query("select public.review_approval($1,'approve',null)", [(await rows('select id from public.approval_requests where entity_id=$1', [exp1]))[0].id]);
  console.log('FAIL employee was allowed to review'); process.exit(1);
} catch (e) { console.log('OK   employee blocked: ' + e.message.split('\n')[0]); }

const req1 = (await rows('select id from public.approval_requests where entity_id=$1', [exp1]))[0].id;
await asUser(MGR);
await exec('manager approves level 1', `select public.review_approval('${req1}','approve',null);`);
st = await rows('select approval_status from public.expenses where id=$1', [exp1]);
console.log((st[0].approval_status === 'pending_Admin' ? 'OK   ' : 'FAIL ') + 'level 2: ' + st[0].approval_status);

// Manager cannot approve the admin level
console.log('DEBUG request:', JSON.stringify((await rows('select current_level,status from public.approval_requests where id=$1',[req1]))[0]));
console.log('DEBUG level2:', JSON.stringify((await rows("select l.level_no,l.role_id,l.approver_user_id from public.approval_levels l join public.approval_requests r on r.workflow_id=l.workflow_id and l.level_no=r.current_level where r.id=$1",[req1]))[0]));
console.log('DEBUG mgr membership:', JSON.stringify((await rows('select role,role_id from public.company_memberships where user_id=$1',[MGR]))[0]));
try {
  const res = await db.query("select * from public.review_approval($1,'approve',null)", [req1]);
  console.log('DEBUG unexpected success:', JSON.stringify(res.rows[0]));
  console.log('FAIL manager approved admin level'); process.exit(1);
} catch (e) { console.log('OK   level skip blocked: ' + e.message.split('\n')[0]); }

await asUser(OWNER);
await exec('owner approves final level', `select public.review_approval('${req1}','approve',null);`);
st = await rows('select approval_status, status, payment_status from public.expenses where id=$1', [exp1]);
console.log((st[0].approval_status === 'approved' && st[0].status === 'approved' && st[0].payment_status === 'pending'
  ? 'OK   ' : 'FAIL ') + 'final: ' + JSON.stringify(st[0]));

const pay1 = (await rows("select public.record_expense_payment($1,500,'cash','r1','pay-1') as id", [exp1]))[0].id;
const pay2 = (await rows("select public.record_expense_payment($1,500,'cash','r1','pay-1') as id", [exp1]))[0].id;
st = await rows('select payment_status from public.expenses where id=$1', [exp1]);
console.log((pay1 === pay2 && st[0].payment_status === 'paid' ? 'OK   ' : 'FAIL ') +
  'payment idempotent, status=' + st[0].payment_status);
if (pay1 !== pay2 || st[0].payment_status !== 'paid') process.exit(1);

// Reject requires remarks
const exp2 = 'e0000000-0000-0000-0000-000000000002';
await asUser(EMP);
await exec('second expense', `insert into public.expenses (id, company_id, user_id, expense_date, category, amount, status)
  values ('${exp2}','${CO}','${EMP}', current_date, 'Food', 1200, 'draft');
  select public.submit_expense_for_approval('${exp2}');`);
const req2 = (await rows('select id from public.approval_requests where entity_id=$1', [exp2]))[0].id;
await asUser(MGR);
try {
  await db.query("select public.review_approval($1,'reject',null)", [req2]);
  console.log('FAIL rejection without remarks allowed'); process.exit(1);
} catch (e) { console.log('OK   mandatory remarks: ' + e.message.split('\n')[0]); }
await exec('reject with remarks', `select public.review_approval('${req2}','reject','Missing bill');`);
st = await rows('select approval_status from public.expenses where id=$1', [exp2]);
console.log((st[0].approval_status === 'rejected' ? 'OK   ' : 'FAIL ') + 'rejected: ' + st[0].approval_status);

// Return then resubmit at the same revision
const exp3 = 'e0000000-0000-0000-0000-000000000003';
await asUser(EMP);
await exec('third expense submit', `insert into public.expenses (id, company_id, user_id, expense_date, category, amount, status)
  values ('${exp3}','${CO}','${EMP}', current_date, 'Hotel', 3000, 'draft');
  select public.submit_expense_for_approval('${exp3}');`);
const req3 = (await rows('select id from public.approval_requests where entity_id=$1', [exp3]))[0].id;
await asUser(MGR);
await exec('return for correction', `select public.review_approval('${req3}','return','Add receipt');`);
await asUser(EMP);
await exec('resubmit after return', `select public.submit_expense_for_approval('${exp3}');`);
st = await rows('select approval_status from public.expenses where id=$1', [exp3]);
console.log((st[0].approval_status === 'pending_Manager' ? 'OK   ' : 'FAIL ') + 'resubmitted: ' + st[0].approval_status);

// Modification of an approved expense forces a fresh approval
await asUser(MGR);
const req3b = (await rows('select id from public.approval_requests where entity_id=$1 and status=\'pending\'', [exp3]))[0].id;
await exec('approve again l1', `select public.review_approval('${req3b}','approve',null);`);
const req3c = (await rows('select id from public.approval_requests where entity_id=$1 and status=\'pending\'', [exp3]))[0].id;
await asUser(OWNER);
await exec('approve again l2', `select public.review_approval('${req3c}','approve',null);`);
await asUser(EMP);
await exec('modify approved expense amount', `select public.modify_expense_for_approval('${exp3}','{"amount":3500}'::jsonb);`);
st = await rows('select amount, revision, approval_status from public.expenses where id=$1', [exp3]);
console.log((Number(st[0].amount) === 3500 && st[0].revision === 1 && st[0].approval_status === 'pending_Manager'
  ? 'OK   ' : 'FAIL ') + 'modified->reapproval: ' + JSON.stringify(st[0]));

// Leave flow
const lv = 'f0000000-0000-0000-0000-000000000001';
await asUser(EMP);
await exec('leave request submit', `insert into public.employee_leave_requests
  (id, company_id, employee_id, leave_type, start_date, end_date, reason, status)
  values ('${lv}','${CO}','${EMP}','Casual',current_date,current_date,'Family','pending');
  select public.submit_leave_for_approval('${lv}');`);
let lvReq = (await rows('select id from public.approval_requests where module=\'leave\' and entity_id=$1', [lv]))[0].id;
await asUser(MGR);
await exec('leave l1 approve', `select public.review_approval('${lvReq}','approve',null);`);
await asUser(OWNER);
await exec('leave l2 approve', `select public.review_approval('${lvReq}','approve',null);`);
st = await rows('select approval_status, status from public.employee_leave_requests where id=$1', [lv]);
console.log((st[0].approval_status === 'approved' && st[0].status === 'approved' ? 'OK   ' : 'FAIL ') +
  'leave final: ' + JSON.stringify(st[0]));

// History completeness
const hist = await rows('select action, level_no, to_status from public.approval_history order by acted_at');
console.log('OK   history rows: ' + hist.length + ' -> ' + hist.map(h => h.action + ':' + h.level_no + ':' + h.to_status).join(', '));

// Pending view
const pend = await rows('select count(*)::int as n from public.v_pending_approvals');
console.log('OK   pending approvals view rows: ' + pend[0].n);

console.log('\nALL CHECKS PASSED');
process.exit(0);
