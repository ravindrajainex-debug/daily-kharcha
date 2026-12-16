// Finance core + Petty Cash/Advance (migrations 0008, 0009) PGlite tests.
// Covers: permissions, compensation revisions, encrypted/masked PAN & bank
// details with audit on reveal, salary-slip access audit + summary, advance
// workflow state machine, no self-approval, overdue blocking, ledger/overdue.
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
const FIN   = '33333333-3333-3333-3333-333333333333';
const MGR   = '44444444-4444-4444-4444-444444444444';
const EMP1  = '55555555-5555-5555-5555-555555555555';
const EMP2  = '66666666-6666-6666-6666-666666666666';
const OUT   = '77777777-7777-7777-7777-777777777777';
const CO_A  = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const CO_B  = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';

await db.exec(`
  create role authenticated; create role anon; create role service_role;
  create schema if not exists private;
  create schema auth;
  create schema extensions;
  create or replace function extensions.pgp_sym_encrypt(p text, k text) returns bytea language sql immutable as
    $$ select convert_to(k || ':' || p, 'UTF8') $$;
  create or replace function extensions.pgp_sym_decrypt(p bytea, k text) returns text language sql immutable as
    $$ select substring(convert_from(p, 'UTF8') from length(k) + 2) $$;
  create schema vault;
  create table vault.decrypted_secrets (name text, decrypted_secret text);
  insert into vault.decrypted_secrets values ('dk_pii_key', 'unit-test-key');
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
    timezone text default 'Asia/Kolkata', created_at timestamptz default now());
  create table public.company_roles (
    id uuid primary key default gen_random_uuid(), company_id uuid, role_key text,
    label text, rank integer, active boolean default true);
  create table public.company_memberships (
    id uuid primary key default gen_random_uuid(), company_id uuid not null, user_id uuid not null,
    role text not null, role_id uuid, status text not null default 'active');
  create table public.company_employees (
    id uuid primary key default gen_random_uuid(), company_id uuid, user_id uuid,
    full_name text, email text, department_id uuid, team_id uuid, team_lead_user_id uuid);
  create table public.company_departments (id uuid primary key default gen_random_uuid(), company_id uuid, name text);
  create table public.salary_slips (
    id uuid primary key default gen_random_uuid(), company_id uuid not null, user_id uuid not null,
    salary_month text not null, details jsonb not null default '{}'::jsonb,
    status text not null default 'draft', created_at timestamptz default now(), updated_at timestamptz default now());
  create table public.expenses (
    id uuid primary key default gen_random_uuid(), company_id uuid, user_id uuid, status text);
  create table public.employee_leave_requests (
    id uuid primary key default gen_random_uuid(), company_id uuid, employee_id uuid, status text);
  create table public.attendance_corrections (id uuid primary key default gen_random_uuid(), company_id uuid, user_id uuid, status text);
  create table public.attendance_requests (id uuid primary key default gen_random_uuid(), company_id uuid, user_id uuid, status text);
  create table public.company_audit_logs (
    id bigserial primary key, company_id uuid, actor_id uuid, action text,
    entity_table text, entity_id uuid, detail jsonb default '{}', created_at timestamptz default now());
`);

await db.exec(fs.readFileSync(new URL('0008_finance_core.sql', MIG), 'utf8'));
console.log('OK   0008 applied');
await db.exec(fs.readFileSync(new URL('0009_petty_cash_advance.sql', MIG), 'utf8'));
console.log('OK   0009 applied');

await db.exec(`
  insert into auth.users (id, email) values
    ('${OWNER}','owner@a.test'),('${HR}','hr@a.test'),('${FIN}','fin@a.test'),('${MGR}','mgr@a.test'),
    ('${EMP1}','emp1@a.test'),('${EMP2}','emp2@a.test'),('${OUT}','out@b.test');
  insert into public.profiles (id, full_name, designation) values
    ('${OWNER}','Owner A','Owner'),('${HR}','HR A','HR'),('${FIN}','Finance A','Finance'),
    ('${MGR}','Manager A','Manager'),('${EMP1}','Emp One','Developer'),('${EMP2}','Emp Two','Developer'),
    ('${OUT}','Outsider B','Dev');
  insert into public.companies (id, company_name, contact_name, contact_email) values
    ('${CO_A}','Company A','x','x@a.test'),('${CO_B}','Company B','y','y@b.test');
  insert into public.company_memberships (company_id, user_id, role) values
    ('${CO_A}','${OWNER}','company_owner'),('${CO_A}','${HR}','hr_admin'),('${CO_A}','${FIN}','finance_admin'),
    ('${CO_A}','${MGR}','manager'),('${CO_A}','${EMP1}','employee'),('${CO_A}','${EMP2}','employee'),
    ('${CO_B}','${OUT}','company_owner');
  insert into public.company_employees (company_id, user_id, full_name, email) values
    ('${CO_A}','${EMP1}','Emp One','emp1@a.test'),('${CO_A}','${EMP2}','Emp Two','emp2@a.test');
`);

// ---------------- compensation ----------------
await asUser(FIN);
const comp1 = (await rows(
  "select public.company_save_compensation($1,$2,'2026-04-01',30000,12000,2000,3000,1000,0,540000,'initial') as j", [CO_A, EMP1]))[0].j;
ok(Number(comp1.monthly_gross) === 48000 && comp1.revision_no === 1, 'Finance saves compensation; gross auto-summed = 48000');
const comp2 = (await rows(
  "select public.company_save_compensation($1,$2,'2026-10-01',35000,14000,2000,4000,1000,0,672000,'hike') as j", [CO_A, EMP1]))[0].j;
ok(comp2.revision_no === 2, 'second compensation revision numbered 2');
await asUser(EMP2);
await expectError('employee cannot save compensation',
  "select public.company_save_compensation($1,$2,current_date,1,0,0,0,0,1000,12000,null)", [CO_A, EMP1]);
await asUser(EMP1);
const myComp = (await rows("select public.my_compensation($1) as j", [CO_A]))[0].j;
ok(Number(myComp.current.monthly_gross) === 56000 && myComp.history.length === 2, 'employee sees current compensation + 2 revisions');
await asUser(OUT);
await expectError('outsider cannot read company A compensation via finance list',
  "select public.company_compensation_list($1)", [CO_A]);

// ---------------- encrypted PAN / bank details ----------------
await asUser(EMP1);
const saved = (await rows("select public.company_save_bank_details($1,'abcde1234f','123456789012','hdfc0001234','HDFC Bank','Emp One') as j", [CO_A]))[0].j;
ok(typeof saved.pan_masked === 'string' && !saved.pan_masked.includes('ABCDE1234F') && saved.pan_masked.endsWith('34F'), 'PAN returned masked');
ok(saved.bank_account_masked.endsWith('9012') && saved.ifsc === 'HDFC0001234', 'account masked, IFSC normalised');
const raw = (await rows("select pan_enc::text as p, bank_account_enc::text as b from public.employee_bank_details where company_id=$1 and user_id=$2", [CO_A, EMP1]))[0];
ok(!raw.p.includes('ABCDE1234F') && !raw.b.includes('123456789012'), 'stored values are encrypted, not plaintext');
await expectError('invalid PAN rejected',
  "select public.company_save_bank_details($1,'BADPAN',null,null,null,null)", [CO_A]);
const maskedSelf = (await rows("select public.my_bank_details_masked($1) as j", [CO_A]))[0].j;
ok(maskedSelf.has_details === true && maskedSelf.bank_account_masked.endsWith('9012'), 'employee gets own masked details');
await asUser(EMP2);
await expectError('colleague cannot reveal another employee bank details',
  "select public.employee_bank_details_reveal($1,$2)", [CO_A, EMP1]);
await asUser(FIN);
const finMasked = (await rows("select public.company_bank_details_masked($1) as j", [CO_A]))[0].j;
ok(Array.isArray(finMasked) && finMasked.length === 1 && finMasked[0].pan_masked.endsWith('34F'), 'finance sees company masked list');
const revealed = (await rows("select public.employee_bank_details_reveal($1,$2) as j", [CO_A, EMP1]))[0].j;
ok(revealed.pan === 'ABCDE1234F' && revealed.bank_account === '123456789012', 'finance reveal returns decrypted values');
const revealAudit = (await rows("select count(*)::int n from public.company_audit_logs where company_id=$1 and action='bank_details_revealed'", [CO_A]))[0].n;
ok(revealAudit === 1, 'bank details reveal is audit-logged');
await asUser(EMP1);
await db.exec("set role authenticated");
await expectError('regular employee cannot read bank details table directly', "select * from public.employee_bank_details");
await db.exec("reset role");

// ---------------- salary slips + finance summary ----------------
const slipId = (await rows(`
  insert into public.salary_slips (company_id, user_id, salary_month, details, status)
  values ($1,$2,'2026-11','{"salaryBasic":"30000","salaryHra":"12000","salaryConveyance":"2000","salaryTa":"0","salarySpecial":"3000","salaryLeave":"0","salaryTds":"2500","salaryPf":"1800","salaryEsic":"0"}','approved')
  returning id`, [CO_A, EMP1]))[0].id;
await asUser(EMP1);
const mySlips = (await rows("select public.my_salary_slips($1, 2026) as j", [CO_A]))[0].j;
ok(Array.isArray(mySlips) && mySlips.length === 1 && mySlips[0].salary_month === '2026-11', 'employee lists own approved salary slips');
const detail = (await rows("select public.salary_slip_detail($1) as j", [slipId]))[0].j;
ok(detail.id === slipId && detail.salary_month === '2026-11', 'employee views own approved slip (audited)');
const audit0 = (await rows("select count(*)::int n from public.company_audit_logs where action='salary_accessed' and entity_id=$1", [slipId]))[0].n;
ok(audit0 === 1, 'salary slip access logged');
await asUser(EMP2);
await expectError('colleague cannot view another employee salary slip', "select public.salary_slip_detail($1)", [slipId]);
const sum1 = (await rows("select public.finance_summary($1) as j", [CO_A]))[0].j;
ok(sum1.has_slip === false && sum1.payment_status === 'pending', 'finance summary for employee with no slip is empty');
await asUser(FIN);
const meta = (await rows(
  "select public.company_save_salary_meta($1, 22, 1, 21, '2026-11-01', '2026-11-30', '{\"tds\":2500,\"pf\":1800}'::jsonb, null, true) as j", [slipId]))[0].j;
ok(meta.payment_status === 'paid' && meta.paid_at !== null, 'finance marks salary slip paid with metadata');
const sumEmp = (await rows("select public.finance_summary($1,$2) as j", [CO_A, EMP1]))[0].j;
ok(sumEmp.has_slip === true && Number(sumEmp.working_days) === 22 && Number(sumEmp.lop_days) === 1
   && sumEmp.payment_status === 'paid' && Number(sumEmp.statutory.tds) === 2500
   && sumEmp.compensation && Number(sumEmp.compensation.monthly_gross) === 56000, 'finance summary combines cycle, LOP, statutory, compensation');
await asUser(EMP1);
await expectError('employee cannot update salary metadata',
  "select public.company_save_salary_meta($1, 20, 0, 20, null, null, null, 'paid', true)", [slipId]);

// ---------------- advances: policy + full workflow ----------------
const polDefault = (await rows("select public.advance_policy_get($1) as j", [CO_A]))[0].j;
ok(Number(polDefault.max_advance_amount) === 5000 && polDefault.max_open_advances === 1, 'default advance policy returned');
await expectError('employee cannot change advance policy',
  "select public.advance_policy_save($1, 99999, 5, 30)", [CO_A]);
await asUser(FIN);
const pol = (await rows("select public.advance_policy_save($1, 1000, 2, 5) as j", [CO_A]))[0].j;
ok(Number(pol.max_advance_amount) === 1000 && Number(pol.settlement_due_days) === 5, 'finance configures advance policy');

await asUser(EMP1);
const draft = (await rows(
  "select public.advance_save_draft($1, null, 800, 'Client visit travel', '2026-12-30', 'emp1/receipt.jpg') as j", [CO_A]))[0].j;
ok(draft.status === 'draft' && Number(draft.amount) === 800, 'employee creates advance draft');
const sub = (await rows("select public.advance_submit($1) as j", [draft.id]))[0].j;
ok(sub.status === 'submitted', 'advance submitted');
await expectError('employee cannot manager-approve own advance',
  "select public.advance_manager_review($1, true, 'ok')", [draft.id]);
await asUser(MGR);
await expectError('manager cannot finance-approve before manager step',
  "select public.advance_finance_review($1, true, 'ok')", [draft.id]);
const mr = (await rows("select public.advance_manager_review($1, true, 'ok') as j", [draft.id]))[0].j;
ok(mr.status === 'manager_approved', 'manager approves advance');
await asUser(FIN);
const fr = (await rows("select public.advance_finance_review($1, true, 'ok') as j", [draft.id]))[0].j;
ok(fr.status === 'finance_approved', 'finance approves advance');
const paid = (await rows("select public.advance_mark_paid($1) as j", [draft.id]))[0].j;
ok(paid.status === 'paid' && paid.settlement_due_date !== null, 'finance marks advance paid and sets due date');
await asUser(EMP1);
const settle = (await rows(
  "select public.advance_submit_settlement($1, 600, 200, 0, 'bills attached', '[\"emp1/bill1.jpg\"]'::jsonb) as j", [draft.id]))[0].j;
ok(settle.status === 'settlement_submitted' && settle.settlement_id, 'employee submits settlement with bills');
await expectError('employee cannot close own settlement',
  "select public.advance_close_settlement($1, true, 'ok')", [draft.id]);
await asUser(FIN);
const closed = (await rows("select public.advance_close_settlement($1, true, 'verified') as j", [draft.id]))[0].j;
ok(closed.status === 'closed' && closed.closed_at !== null, 'finance closes settlement');

// ---------------- no self-approval for finance user ----------------
await asUser(FIN);
const finDraft = (await rows(
  "select public.advance_save_draft($1, null, 300, 'Team lunch', '2026-12-30', null) as j", [CO_A]))[0].j;
await rows("select public.advance_submit($1)", [finDraft.id]);
await expectError('finance user cannot approve own advance',
  "select public.advance_manager_review($1, true, 'self')", [finDraft.id]);
await rows("select public.advance_cancel($1)", [finDraft.id]);

// ---------------- amount limit + overdue blocking + ledger ----------------
await asUser(EMP1);
const big = (await rows("select public.advance_save_draft($1, null, 1500, 'Too big request', '2026-12-30', null) as j", [CO_A]))[0].j;
await expectError('advance above policy max rejected on submit', "select public.advance_submit($1)", [big.id]);
await rows("select public.advance_cancel($1)", [big.id]);

const second = (await rows("select public.advance_save_draft($1, null, 500, 'Second advance', '2026-12-30', null) as j", [CO_A]))[0].j;
await rows("select public.advance_submit($1)", [second.id]);
await asUser(MGR); await rows("select public.advance_manager_review($1, true, 'ok')", [second.id]);
await asUser(FIN); await rows("select public.advance_finance_review($1, true, 'ok')", [second.id]);
await rows("select public.advance_mark_paid($1)", [second.id]);
// simulate the due date having passed
await db.query("update public.advance_requests set settlement_due_date = current_date - 2 where id=$1", [second.id]);
await asUser(EMP1);
const third = (await rows("select public.advance_save_draft($1, null, 200, 'Third advance', '2026-12-30', null) as j", [CO_A]))[0].j;
await expectError('overdue advance blocks new submission', "select public.advance_submit($1)", [third.id]);
const myAdv = (await rows("select public.my_advances($1) as j", [CO_A]))[0].j;
ok(myAdv.find(a => a.id === second.id)?.is_overdue === true, 'employee sees overdue flag on advance');
await expectError('employee cannot read finance ledger', "select public.advance_ledger($1)", [CO_A]);
await asUser(FIN);
const ledger = (await rows("select public.advance_ledger($1) as j", [CO_A]))[0].j;
ok(Array.isArray(ledger) && ledger.length >= 2 && ledger.some(r => r.id === second.id && r.is_overdue === true && r.employee_name === 'Emp One'), 'finance ledger lists all with overdue + employee names');
const pend = (await rows("select public.advance_pending_overdue($1) as j", [CO_A]))[0].j;
ok(Array.isArray(pend) && pend.some(r => r.id === second.id) && !pend.some(r => r.id === closed.id), 'pending/overdue list excludes closed advances');
const notif = (await rows("select public.dashboard_notifications($1) as j", [CO_A]))[0].j;
ok(Array.isArray(notif), 'dashboard_notifications returns an array');
await asUser(OUT);
await expectError('outsider cannot read company A ledger', "select public.advance_ledger($1)", [CO_A]);

console.log(fails === 0 ? 'ALL CHECKS PASSED' : fails + ' CHECK(S) FAILED');
process.exit(fails === 0 ? 0 : 1);
