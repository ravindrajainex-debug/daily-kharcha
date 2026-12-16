-- Daily Kharcha — migration 0008: Finance core
--
-- Compensation structure + revisions, encrypted PAN/bank details, salary-slip
-- metadata (pay cycle, working days, LOP, payment, statutory), finance summary
-- and salary-access audit. Additive and reversible (0008_finance_core.down.sql).
-- PAN and bank account numbers are encrypted at rest with pgcrypto using a key
-- held in Supabase Vault (secret name 'dk_pii_key') and always returned masked
-- except through employee_bank_details_reveal, which is finance/HR-only and
-- audit-logged.

begin;

-- ---------------------------------------------------------------------------
-- Reuse helpers from 0007 if this migration is applied standalone in tests
-- ---------------------------------------------------------------------------
create or replace function private.dk_audit(
  p_company uuid, p_action text, p_table text default null,
  p_entity uuid default null, p_detail jsonb default '{}'::jsonb
) returns void language sql security definer set search_path = '' as $$
  insert into public.company_audit_logs (company_id, actor_id, action, entity_table, entity_id, detail)
  values (p_company, auth.uid(), p_action, p_table, p_entity, coalesce(p_detail, '{}'::jsonb));
$$;

create or replace function private.dk_has_role(
  p_company uuid, p_roles text[], p_user uuid default auth.uid())
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.company_memberships m
    left join public.company_roles r on r.id = m.role_id and r.active
    where m.company_id = p_company and m.user_id = p_user and m.status = 'active'
      and (lower(m.role) = any(p_roles)
           or (r.id is not null and lower(r.role_key) = any(p_roles)))
  );
$$;

create or replace function private.dk_is_member(p_company uuid, p_user uuid default auth.uid())
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.company_memberships m
    where m.company_id = p_company and m.user_id = p_user and m.status = 'active');
$$;

create or replace function private.dk_is_hr(p_company uuid, p_user uuid default auth.uid())
returns boolean language sql stable security definer set search_path = '' as $$
  select private.dk_has_role(p_company,
    array['company_owner','owner','company_admin','admin','hr_admin','hr'], p_user);
$$;

create or replace function private.dk_is_finance(p_company uuid, p_user uuid default auth.uid())
returns boolean language sql stable security definer set search_path = '' as $$
  select private.dk_is_hr(p_company, p_user)
      or private.dk_has_role(p_company, array['finance_admin','finance','accounts'], p_user);
$$;

-- ---------------------------------------------------------------------------
-- PII key (Supabase Vault) + encryption helpers
-- ---------------------------------------------------------------------------
do $$
begin
  if exists (select 1 from pg_extension where extname = 'supabase_vault') then
    if to_regclass('vault.secrets') is not null then
      if not exists (select 1 from vault.secrets where name = 'dk_pii_key') then
        perform vault.create_secret(encode(extensions.gen_random_bytes(32), 'hex'), 'dk_pii_key');
      end if;
    end if;
  end if;
end $$;

create or replace function private.dk_pii_key()
returns text language plpgsql stable security definer set search_path = '' as $$
declare k text;
begin
  begin
    select decrypted_secret into k from vault.decrypted_secrets where name = 'dk_pii_key' limit 1;
  exception when others then
    k := null;
  end;
  if k is null then
    raise exception 'PII encryption key (dk_pii_key) is not configured in Supabase Vault.';
  end if;
  return k;
end;
$$;

create or replace function private.dk_encrypt_text(p_value text)
returns bytea language sql stable security definer set search_path = '' as $$
  select case when p_value is null or btrim(p_value) = '' then null
              else extensions.pgp_sym_encrypt(btrim(p_value), private.dk_pii_key()) end;
$$;

create or replace function private.dk_decrypt_text(p_value bytea)
returns text language sql stable security definer set search_path = '' as $$
  select case when p_value is null then null
              else extensions.pgp_sym_decrypt(p_value, private.dk_pii_key()) end;
$$;

create or replace function private.dk_mask(p_value text)
returns text language sql immutable as $$
  select case
    when p_value is null or p_value = '' then null
    when length(p_value) <= 4 then repeat('•', length(p_value))
    else repeat('•', greatest(4, length(p_value) - 4)) || right(p_value, 4)
  end;
$$;

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------
create table if not exists public.employee_compensation (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  user_id uuid not null references public.profiles(id) on delete cascade,
  effective_from date not null default current_date,
  basic numeric(14,2) not null default 0 check (basic >= 0),
  hra numeric(14,2) not null default 0 check (hra >= 0),
  conveyance numeric(14,2) not null default 0 check (conveyance >= 0),
  special_allowance numeric(14,2) not null default 0 check (special_allowance >= 0),
  other_allowance numeric(14,2) not null default 0 check (other_allowance >= 0),
  monthly_gross numeric(14,2) not null default 0 check (monthly_gross >= 0),
  annual_ctc numeric(14,2) check (annual_ctc is null or annual_ctc >= 0),
  currency text not null default 'INR' check (currency = 'INR'),
  notes text,
  created_by uuid,
  updated_by uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (company_id, user_id, effective_from)
);
create index if not exists employee_compensation_user_idx
  on public.employee_compensation(company_id, user_id, effective_from desc);

create table if not exists public.employee_compensation_revisions (
  id bigserial primary key,
  company_id uuid not null references public.companies(id) on delete cascade,
  user_id uuid not null references public.profiles(id) on delete cascade,
  revision_no integer not null,
  effective_from date not null,
  basic numeric(14,2) not null default 0,
  hra numeric(14,2) not null default 0,
  conveyance numeric(14,2) not null default 0,
  special_allowance numeric(14,2) not null default 0,
  other_allowance numeric(14,2) not null default 0,
  monthly_gross numeric(14,2) not null default 0,
  annual_ctc numeric(14,2),
  currency text not null default 'INR',
  notes text,
  changed_by uuid,
  changed_at timestamptz not null default now()
);
create index if not exists employee_compensation_revisions_idx
  on public.employee_compensation_revisions(company_id, user_id, changed_at desc);

create table if not exists public.employee_bank_details (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  user_id uuid not null references public.profiles(id) on delete cascade,
  pan_enc bytea,
  bank_account_enc bytea,
  ifsc text,
  bank_name text,
  account_holder text,
  updated_by uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (company_id, user_id)
);

alter table public.salary_slips
  add column if not exists pay_cycle_start date,
  add column if not exists pay_cycle_end date,
  add column if not exists working_days numeric(6,2),
  add column if not exists lop_days numeric(6,2) not null default 0,
  add column if not exists paid_days numeric(6,2),
  add column if not exists payment_status text not null default 'pending',
  add column if not exists paid_at timestamptz,
  add column if not exists paid_by uuid,
  add column if not exists statutory jsonb not null default '{}'::jsonb;

do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'salary_slips_payment_status_chk') then
    alter table public.salary_slips
      add constraint salary_slips_payment_status_chk
      check (payment_status in ('pending','processing','paid'));
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- Compensation RPCs
-- ---------------------------------------------------------------------------
create or replace function public.my_compensation(p_company uuid)
returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  current_row jsonb;
  hist jsonb;
begin
  if not private.dk_is_member(p_company) then raise exception 'Not an active company member' using errcode = '42501'; end if;
  select to_jsonb(c) into current_row
  from public.employee_compensation c
  where c.company_id = p_company and c.user_id = auth.uid() and c.effective_from <= current_date
  order by c.effective_from desc limit 1;
  select coalesce(jsonb_agg(to_jsonb(r) order by r.changed_at desc, r.revision_no desc), '[]'::jsonb)
  into hist
  from public.employee_compensation_revisions r
  where r.company_id = p_company and r.user_id = auth.uid();
  return jsonb_build_object('current', current_row, 'history', hist);
end;
$$;

create or replace function public.company_compensation_list(p_company uuid)
returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  if not private.dk_is_finance(p_company) then raise exception 'Only Finance/HR can view compensation.' using errcode = '42501'; end if;
  return (
    select coalesce(jsonb_agg(jsonb_build_object(
      'user_id', m.user_id,
      'full_name', p.full_name,
      'designation', p.designation,
      'role', m.role,
      'current', (
        select to_jsonb(c) from public.employee_compensation c
        where c.company_id = p_company and c.user_id = m.user_id and c.effective_from <= current_date
        order by c.effective_from desc limit 1
      )
    ) order by p.full_name), '[]'::jsonb)
    from public.company_memberships m
    join public.profiles p on p.id = m.user_id
    where m.company_id = p_company and m.status = 'active'
  );
end;
$$;

create or replace function public.company_save_compensation(
  p_company uuid,
  p_user uuid,
  p_effective_from date default current_date,
  p_basic numeric default 0,
  p_hra numeric default 0,
  p_conveyance numeric default 0,
  p_special_allowance numeric default 0,
  p_other_allowance numeric default 0,
  p_monthly_gross numeric default 0,
  p_annual_ctc numeric default null,
  p_notes text default null)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v public.employee_compensation%rowtype;
  rev int;
  eff date := coalesce(p_effective_from, current_date);
  gross numeric := coalesce(p_monthly_gross, 0);
begin
  if not private.dk_is_finance(p_company) then raise exception 'Only Finance/HR can update compensation.' using errcode = '42501'; end if;
  if not private.dk_is_member(p_company, p_user) then raise exception 'Employee is not an active member.'; end if;
  if coalesce(p_basic,0) < 0 or coalesce(p_hra,0) < 0 or coalesce(p_conveyance,0) < 0
     or coalesce(p_special_allowance,0) < 0 or coalesce(p_other_allowance,0) < 0 or gross < 0 then
    raise exception 'Compensation amounts cannot be negative.';
  end if;
  if gross = 0 then
    gross := coalesce(p_basic,0) + coalesce(p_hra,0) + coalesce(p_conveyance,0)
           + coalesce(p_special_allowance,0) + coalesce(p_other_allowance,0);
  end if;

  insert into public.employee_compensation
    (company_id, user_id, effective_from, basic, hra, conveyance, special_allowance, other_allowance,
     monthly_gross, annual_ctc, notes, created_by, updated_by, updated_at)
  values
    (p_company, p_user, eff, coalesce(p_basic,0), coalesce(p_hra,0), coalesce(p_conveyance,0),
     coalesce(p_special_allowance,0), coalesce(p_other_allowance,0), gross,
     coalesce(p_annual_ctc, gross * 12), p_notes, auth.uid(), auth.uid(), now())
  on conflict (company_id, user_id, effective_from) do update
    set basic = excluded.basic, hra = excluded.hra, conveyance = excluded.conveyance,
        special_allowance = excluded.special_allowance, other_allowance = excluded.other_allowance,
        monthly_gross = excluded.monthly_gross, annual_ctc = excluded.annual_ctc,
        notes = excluded.notes, updated_by = auth.uid(), updated_at = now()
  returning * into v;

  select coalesce(max(revision_no), 0) + 1 into rev
  from public.employee_compensation_revisions
  where company_id = p_company and user_id = p_user;

  insert into public.employee_compensation_revisions
    (company_id, user_id, revision_no, effective_from, basic, hra, conveyance, special_allowance,
     other_allowance, monthly_gross, annual_ctc, notes, changed_by)
  values
    (p_company, p_user, rev, eff, v.basic, v.hra, v.conveyance, v.special_allowance,
     v.other_allowance, v.monthly_gross, v.annual_ctc, p_notes, auth.uid());

  perform private.dk_audit(p_company, 'compensation_saved', 'employee_compensation', v.id,
    jsonb_build_object('user_id', p_user, 'effective_from', eff, 'revision_no', rev));
  return to_jsonb(v) || jsonb_build_object('revision_no', rev);
end;
$$;

-- ---------------------------------------------------------------------------
-- Encrypted PAN / bank details
-- ---------------------------------------------------------------------------
create or replace function public.company_save_bank_details(
  p_company uuid,
  p_pan text default null,
  p_bank_account text default null,
  p_ifsc text default null,
  p_bank_name text default null,
  p_account_holder text default null,
  p_user uuid default null)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  target uuid := coalesce(p_user, auth.uid());
  old public.employee_bank_details%rowtype;
  v_pan text;
  v_acct text;
  v_ifsc text;
  v_bank text;
  v_holder text;
  v_id uuid;
begin
  if target <> auth.uid() then
    if not private.dk_is_finance(p_company) then raise exception 'Only Finance/HR can update another employee''s bank details.' using errcode = '42501'; end if;
  elsif not private.dk_is_member(p_company) then
    raise exception 'Not an active company member' using errcode = '42501';
  end if;

  select * into old from public.employee_bank_details where company_id = p_company and user_id = target;

  v_pan := nullif(upper(btrim(coalesce(p_pan, private.dk_decrypt_text(old.pan_enc), ''))), '');
  v_acct := nullif(btrim(coalesce(p_bank_account, private.dk_decrypt_text(old.bank_account_enc), '')), '');
  v_ifsc := nullif(upper(btrim(coalesce(p_ifsc, old.ifsc, ''))), '');
  v_bank := nullif(btrim(coalesce(p_bank_name, old.bank_name, '')), '');
  v_holder := nullif(btrim(coalesce(p_account_holder, old.account_holder, '')), '');

  if v_pan is not null and v_pan !~ '^[A-Z]{5}[0-9]{4}[A-Z]$' then
    raise exception 'PAN must be in the format ABCDE1234F.';
  end if;
  if v_acct is not null and (length(v_acct) < 4 or length(v_acct) > 34 or v_acct !~ '^[0-9A-Za-z-]+$') then
    raise exception 'Enter a valid bank account number (4-34 characters).';
  end if;
  if v_ifsc is not null and v_ifsc !~ '^[A-Z]{4}0[A-Z0-9]{6}$' then
    raise exception 'IFSC must be in the format ABCD0123456.';
  end if;

  insert into public.employee_bank_details
    (company_id, user_id, pan_enc, bank_account_enc, ifsc, bank_name, account_holder, updated_by, updated_at)
  values
    (p_company, target, private.dk_encrypt_text(v_pan), private.dk_encrypt_text(v_acct),
     v_ifsc, v_bank, v_holder, auth.uid(), now())
  on conflict (company_id, user_id) do update
    set pan_enc = excluded.pan_enc, bank_account_enc = excluded.bank_account_enc,
        ifsc = excluded.ifsc, bank_name = excluded.bank_name, account_holder = excluded.account_holder,
        updated_by = auth.uid(), updated_at = now()
  returning id into v_id;

  perform private.dk_audit(p_company, 'bank_details_updated', 'employee_bank_details', v_id,
    jsonb_build_object('user_id', target, 'pan_changed', p_pan is not null, 'account_changed', p_bank_account is not null));

  return jsonb_build_object(
    'user_id', target,
    'pan_masked', private.dk_mask(v_pan),
    'bank_account_masked', private.dk_mask(v_acct),
    'ifsc', v_ifsc,
    'bank_name', v_bank,
    'account_holder', v_holder,
    'updated_at', now()
  );
end;
$$;

create or replace function public.my_bank_details_masked(p_company uuid)
returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare r public.employee_bank_details%rowtype;
begin
  if not private.dk_is_member(p_company) then raise exception 'Not an active company member' using errcode = '42501'; end if;
  select * into r from public.employee_bank_details where company_id = p_company and user_id = auth.uid();
  if not found then
    return jsonb_build_object('has_details', false);
  end if;
  return jsonb_build_object(
    'has_details', true,
    'user_id', r.user_id,
    'pan_masked', private.dk_mask(private.dk_decrypt_text(r.pan_enc)),
    'bank_account_masked', private.dk_mask(private.dk_decrypt_text(r.bank_account_enc)),
    'ifsc', r.ifsc,
    'bank_name', r.bank_name,
    'account_holder', r.account_holder,
    'updated_at', r.updated_at
  );
end;
$$;

create or replace function public.company_bank_details_masked(p_company uuid)
returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  if not private.dk_is_finance(p_company) then raise exception 'Only Finance/HR can view bank details.' using errcode = '42501'; end if;
  return (
    select coalesce(jsonb_agg(jsonb_build_object(
      'user_id', b.user_id,
      'full_name', p.full_name,
      'pan_masked', private.dk_mask(private.dk_decrypt_text(b.pan_enc)),
      'bank_account_masked', private.dk_mask(private.dk_decrypt_text(b.bank_account_enc)),
      'ifsc', b.ifsc,
      'bank_name', b.bank_name,
      'account_holder', b.account_holder,
      'updated_at', b.updated_at
    ) order by p.full_name), '[]'::jsonb)
    from public.employee_bank_details b
    join public.profiles p on p.id = b.user_id
    where b.company_id = p_company
  );
end;
$$;

create or replace function public.employee_bank_details_reveal(p_company uuid, p_user uuid default null)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  target uuid := coalesce(p_user, auth.uid());
  r public.employee_bank_details%rowtype;
begin
  if target <> auth.uid() and not private.dk_is_finance(p_company) then
    raise exception 'Only Finance/HR can reveal bank details.' using errcode = '42501';
  end if;
  select * into r from public.employee_bank_details where company_id = p_company and user_id = target;
  if not found then raise exception 'No bank details on record.'; end if;
  perform private.dk_audit(p_company, 'bank_details_revealed', 'employee_bank_details', r.id,
    jsonb_build_object('user_id', target));
  return jsonb_build_object(
    'user_id', target,
    'pan', private.dk_decrypt_text(r.pan_enc),
    'bank_account', private.dk_decrypt_text(r.bank_account_enc),
    'ifsc', r.ifsc,
    'bank_name', r.bank_name,
    'account_holder', r.account_holder
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- Salary slip access (audited) + finance summary
-- ---------------------------------------------------------------------------
create or replace function public.salary_slip_detail(p_slip_id uuid)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  s public.salary_slips%rowtype;
  allowed boolean := false;
begin
  select * into s from public.salary_slips where id = p_slip_id;
  if not found then raise exception 'Salary slip not found.'; end if;
  if s.user_id = auth.uid() and s.status = 'approved' then
    allowed := true;
  elsif private.dk_is_finance(s.company_id) then
    allowed := true;
  end if;
  if not allowed then raise exception 'Not allowed to view this salary slip.' using errcode = '42501'; end if;
  perform private.dk_audit(s.company_id, 'salary_accessed', 'salary_slips', s.id,
    jsonb_build_object('viewer', auth.uid(), 'employee', s.user_id, 'month', s.salary_month));
  return to_jsonb(s) || jsonb_build_object('employee_name', (select full_name from public.profiles where id = s.user_id));
end;
$$;

create or replace function public.my_salary_slips(p_company uuid, p_year integer default null)
returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare out_arr jsonb;
begin
  if not private.dk_is_member(p_company) then raise exception 'Not an active company member' using errcode = '42501'; end if;
  select coalesce(jsonb_agg(to_jsonb(s) order by s.salary_month desc), '[]'::jsonb)
  into out_arr
  from public.salary_slips s
  where s.company_id = p_company and s.user_id = auth.uid() and s.status = 'approved'
    and (p_year is null or s.salary_month like (p_year::text || '-%'))
    and s.salary_month in (select salary_month from public.salary_slips
                            where company_id = p_company and user_id = auth.uid() and status = 'approved'
                            order by salary_month desc limit 24);
  perform private.dk_audit(p_company, 'salary_slips_listed', 'salary_slips', null,
    jsonb_build_object('year', p_year, 'scope', 'own'));
  return out_arr;
end;
$$;

create or replace function public.company_salary_slips(p_company uuid, p_year integer default null)
returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare out_arr jsonb;
begin
  if not private.dk_is_finance(p_company) then raise exception 'Only Finance/HR can view company salary slips.' using errcode = '42501'; end if;
  select coalesce(jsonb_agg(row_obj order by created_at desc), '[]'::jsonb) into out_arr
  from (
    select jsonb_build_object(
      'id', s.id, 'user_id', s.user_id,
      'employee_name', coalesce(p.full_name, ''),
      'salary_month', s.salary_month, 'status', s.status,
      'payment_status', s.payment_status,
      'working_days', s.working_days, 'lop_days', s.lop_days, 'paid_days', s.paid_days,
      'pay_cycle_start', s.pay_cycle_start, 'pay_cycle_end', s.pay_cycle_end,
      'paid_at', s.paid_at, 'statutory', s.statutory,
      'monthly_gross', case when (s.details->>'salaryBasic') ~ '^-?[0-9.]+$' then
        (coalesce((s.details->>'salaryBasic')::numeric,0) + coalesce((s.details->>'salaryHra')::numeric,0)
         + coalesce((s.details->>'salaryConveyance')::numeric,0) + coalesce((s.details->>'salaryTa')::numeric,0)
         + coalesce((s.details->>'salarySpecial')::numeric,0) + coalesce((s.details->>'salaryLeave')::numeric,0))
        else null end
    ) as row_obj, s.created_at
    from public.salary_slips s
    left join public.profiles p on p.id = s.user_id
    where s.company_id = p_company
      and (p_year is null or s.salary_month like (p_year::text || '-%'))
    order by s.salary_month desc
    limit 200
  ) q;
  perform private.dk_audit(p_company, 'salary_slips_listed', 'salary_slips', null,
    jsonb_build_object('year', p_year, 'scope', 'company'));
  return out_arr;
end;
$$;

create or replace function public.company_save_salary_meta(
  p_slip_id uuid,
  p_working_days numeric default null,
  p_lop_days numeric default null,
  p_paid_days numeric default null,
  p_pay_cycle_start date default null,
  p_pay_cycle_end date default null,
  p_statutory jsonb default null,
  p_payment_status text default null,
  p_mark_paid boolean default false)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare s public.salary_slips%rowtype;
begin
  select * into s from public.salary_slips where id = p_slip_id for update;
  if not found then raise exception 'Salary slip not found.'; end if;
  if not private.dk_is_finance(s.company_id) then raise exception 'Only Finance/HR can update salary metadata.' using errcode = '42501'; end if;
  if p_payment_status is not null and p_payment_status not in ('pending','processing','paid') then
    raise exception 'Invalid payment status.';
  end if;
  update public.salary_slips
    set working_days = coalesce(p_working_days, working_days),
        lop_days = coalesce(p_lop_days, lop_days),
        paid_days = coalesce(p_paid_days, paid_days),
        pay_cycle_start = coalesce(p_pay_cycle_start, pay_cycle_start),
        pay_cycle_end = coalesce(p_pay_cycle_end, pay_cycle_end),
        statutory = coalesce(p_statutory, statutory),
        payment_status = case when p_mark_paid then 'paid' else coalesce(p_payment_status, payment_status) end,
        paid_at = case when p_mark_paid then now() else paid_at end,
        paid_by = case when p_mark_paid then auth.uid() else paid_by end,
        updated_at = now()
  where id = s.id;
  perform private.dk_audit(s.company_id,
    case when p_mark_paid then 'salary_payment_recorded' else 'salary_meta_updated' end,
    'salary_slips', s.id,
    jsonb_build_object('employee', s.user_id, 'month', s.salary_month,
                       'payment_status', case when p_mark_paid then 'paid' else coalesce(p_payment_status, s.payment_status) end));
  return public.salary_slip_detail(s.id);
end;
$$;

create or replace function public.finance_summary(p_company uuid, p_user uuid default null)
returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  target uuid := coalesce(p_user, auth.uid());
  s public.salary_slips%rowtype;
  c public.employee_compensation%rowtype;
  v_tds numeric := 0;
  v_pf numeric := 0;
  v_esic numeric := 0;
begin
  if target <> auth.uid() then
    if not private.dk_is_finance(p_company) then raise exception 'Not allowed to view another employee''s finance summary.' using errcode = '42501'; end if;
  elsif not private.dk_is_member(p_company) then
    raise exception 'Not an active company member' using errcode = '42501';
  end if;

  select * into s from public.salary_slips
  where company_id = p_company and user_id = target and status = 'approved'
  order by salary_month desc limit 1;
  select * into c from public.employee_compensation
  where company_id = p_company and user_id = target and effective_from <= current_date
  order by effective_from desc limit 1;

  if s.id is not null then
    begin v_tds := coalesce(nullif((s.details->>'salaryTds')::numeric, 0), 0); exception when others then v_tds := 0; end;
    begin v_pf := coalesce(nullif((s.details->>'salaryPf')::numeric, 0), 0); exception when others then v_pf := 0; end;
    begin v_esic := coalesce(nullif((s.details->>'salaryEsic')::numeric, 0), 0); exception when others then v_esic := 0; end;
  end if;

  return jsonb_build_object(
    'user_id', target,
    'has_slip', s.id is not null,
    'slip_id', s.id,
    'salary_month', s.salary_month,
    'pay_cycle_start', coalesce(s.pay_cycle_start, case when s.salary_month ~ '^[0-9]{4}-[0-9]{2}$' then (s.salary_month || '-01')::date else null end),
    'pay_cycle_end', s.pay_cycle_end,
    'working_days', s.working_days,
    'lop_days', coalesce(s.lop_days, 0),
    'paid_days', s.paid_days,
    'payment_status', coalesce(s.payment_status, 'pending'),
    'paid_at', s.paid_at,
    'statutory', coalesce(s.statutory, '{}'::jsonb) || jsonb_build_object('tds', v_tds, 'pf', v_pf, 'esic', v_esic),
    'compensation', case when c.id is not null then jsonb_build_object(
      'effective_from', c.effective_from, 'basic', c.basic, 'hra', c.hra,
      'conveyance', c.conveyance, 'special_allowance', c.special_allowance,
      'other_allowance', c.other_allowance, 'monthly_gross', c.monthly_gross,
      'annual_ctc', c.annual_ctc, 'currency', c.currency) else null end,
    'generated_at', now()
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- RLS & grants
-- ---------------------------------------------------------------------------
alter table public.employee_compensation enable row level security;
alter table public.employee_compensation_revisions enable row level security;
alter table public.employee_bank_details enable row level security;

drop policy if exists employee_compensation_select on public.employee_compensation;
create policy employee_compensation_select on public.employee_compensation for select to authenticated
  using (user_id = auth.uid() or private.dk_is_finance(company_id));

drop policy if exists employee_compensation_revisions_select on public.employee_compensation_revisions;
create policy employee_compensation_revisions_select on public.employee_compensation_revisions for select to authenticated
  using (user_id = auth.uid() or private.dk_is_finance(company_id));

-- bank details: no direct policies (RPC-only, deny-all for API roles)
revoke all on public.employee_bank_details from authenticated, anon;
revoke insert, update, delete on public.employee_compensation from authenticated, anon;
revoke insert, update, delete on public.employee_compensation_revisions from authenticated, anon;
grant select on public.employee_compensation, public.employee_compensation_revisions to authenticated;

grant execute on function public.my_compensation(uuid) to authenticated;
grant execute on function public.company_compensation_list(uuid) to authenticated;
grant execute on function public.company_save_compensation(uuid, uuid, date, numeric, numeric, numeric, numeric, numeric, numeric, numeric, text) to authenticated;
grant execute on function public.company_save_bank_details(uuid, text, text, text, text, text, uuid) to authenticated;
grant execute on function public.my_bank_details_masked(uuid) to authenticated;
grant execute on function public.company_bank_details_masked(uuid) to authenticated;
grant execute on function public.employee_bank_details_reveal(uuid, uuid) to authenticated;
grant execute on function public.salary_slip_detail(uuid) to authenticated;
grant execute on function public.my_salary_slips(uuid, integer) to authenticated;
grant execute on function public.company_salary_slips(uuid, integer) to authenticated;
grant execute on function public.company_save_salary_meta(uuid, numeric, numeric, numeric, date, date, jsonb, text, boolean) to authenticated;
grant execute on function public.finance_summary(uuid, uuid) to authenticated;

commit;
