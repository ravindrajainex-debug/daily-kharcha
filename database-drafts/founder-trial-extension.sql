-- Founder trial extension draft for subscription-testing.
-- REVIEW ONLY: do not execute on production before schema/role integration tests.
-- This draft integrates with company_subscriptions.extension_until.
begin;

create table if not exists public.company_trial_extension_audit (
 id uuid primary key default gen_random_uuid(),
 company_id uuid not null references public.companies(id),
 previous_until timestamptz,
 requested_until timestamptz not null,
 effective_until timestamptz not null,
 changed_by uuid not null,
 reason text not null check(length(btrim(reason)) between 5 and 500),
 created_at timestamptz not null default now()
);
create index if not exists company_trial_extension_audit_company_created_idx
 on public.company_trial_extension_audit(company_id,created_at desc);
alter table public.company_trial_extension_audit enable row level security;
revoke all on public.company_trial_extension_audit from public,anon,authenticated;
grant select on public.company_trial_extension_audit to authenticated;
create policy founder_trial_audit_read on public.company_trial_extension_audit
 for select to authenticated using (private.is_platform_admin());

create or replace function public.founder_extend_company_trial(
 p_company uuid,p_until timestamptz,p_reason text
) returns timestamptz
language plpgsql security definer set search_path='' as $$
declare old_until timestamptz; next_until timestamptz; approved timestamptz;
begin
 if (select auth.uid()) is null or not private.is_platform_admin() then
  raise exception 'Founder permission required' using errcode='42501';
 end if;
 if p_company is null or p_until is null or p_until<=statement_timestamp()
    or p_until>statement_timestamp()+interval '5 years' then
  raise exception 'Select an expiry in the future and within five years';
 end if;
 if p_reason is null or length(btrim(p_reason)) not between 5 and 500 then
  raise exception 'Reason must contain 5 to 500 characters';
 end if;
 select c.approved_at into approved from public.companies c
  where c.id=p_company and c.status='active' and c.approved_at is not null for update;
 if not found then raise exception 'Active approved company required'; end if;
 select s.extension_until into old_until from public.company_subscriptions s where s.company_id=p_company for update;
 insert into public.company_subscriptions(company_id,extension_until)
  values (p_company,greatest(approved+interval '3 months',p_until))
  on conflict(company_id) do update set extension_until=
   greatest(coalesce(public.company_subscriptions.extension_until, '-infinity'::timestamptz),excluded.extension_until)
  returning extension_until into next_until;
 insert into public.company_trial_extension_audit
  (company_id,previous_until,requested_until,effective_until,changed_by,reason)
 values(p_company,old_until,p_until,next_until,(select auth.uid()),btrim(p_reason));
 return next_until;
end $$;
revoke all on function public.founder_extend_company_trial(uuid,timestamptz,text) from public,anon,authenticated;
grant execute on function public.founder_extend_company_trial(uuid,timestamptz,text) to authenticated;
commit;
-- Blockers: exact schema check, verified role function, runtime tests, existing-company entitlement reconciliation.
