-- REVIEW DRAFT ONLY. Do not deploy before integration tests and pricing approval.
begin;
create table public.billing_plans (
 code text primary key, employee_limit integer check(employee_limit > 0),
 monthly_paise bigint not null check(monthly_paise >= 0),
 yearly_paise bigint not null check(yearly_paise >= 0), enabled boolean not null default false
);
create table public.company_subscriptions (
 company_id uuid primary key references public.companies(id),
 plan_code text references public.billing_plans(code),
 paid_until timestamptz, extension_until timestamptz,
 lifetime_free boolean not null default false
);
create table public.billing_payments (
 id uuid primary key default gen_random_uuid(),
 company_id uuid not null references public.companies(id),
 plan_code text not null references public.billing_plans(code),
 period text not null check(period in ('monthly','yearly')),
 amount_paise bigint not null check(amount_paise > 0),
 provider_order_id text not null unique,
 provider_payment_id text unique,
 verified_at timestamptz,
 created_at timestamptz not null default now(),
 check ((verified_at is null) = (provider_payment_id is null))
);
alter table public.billing_plans enable row level security;
alter table public.company_subscriptions enable row level security;
alter table public.billing_payments enable row level security;
revoke all on public.billing_plans, public.company_subscriptions, public.billing_payments from public, anon, authenticated;
grant select on public.billing_plans, public.company_subscriptions, public.billing_payments to authenticated;
grant select,insert,update on public.billing_plans, public.company_subscriptions, public.billing_payments to service_role;
create policy plans_read on public.billing_plans for select to authenticated using (enabled or private.is_platform_admin());
create policy subscription_read on public.company_subscriptions for select to authenticated using (
 private.is_platform_admin() or exists(select 1 from public.company_memberships m where m.company_id=company_subscriptions.company_id and m.user_id=(select auth.uid()) and m.status='active' and m.role='company_owner'));
create policy payment_read on public.billing_payments for select to authenticated using (
 private.is_platform_admin() or exists(select 1 from public.company_memberships m where m.company_id=billing_payments.company_id and m.user_id=(select auth.uid()) and m.status='active' and m.role='company_owner'));
-- Server-side predicate for future enforcement. Do not attach until rollout and grandfathering are approved.
create function private.company_subscription_writable(p_company uuid) returns boolean
language sql stable security definer set search_path='' as $$
 select coalesce((select c.status='active' and (coalesce(s.lifetime_free,false) or
 greatest(c.approved_at + interval '3 months',s.paid_until,s.extension_until)>now())
 from public.companies c left join public.company_subscriptions s on s.company_id=c.id
 where c.id=p_company and c.approved_at is not null),false)
$$;
revoke all on function private.company_subscription_writable(uuid) from public,anon,authenticated;
-- No payment activation RPC exposed. Verified webhook, atomic renewal, deduplication,
-- immutable trial eligibility, write guards including SECURITY DEFINER functions,
-- storage restrictions and employee limits remain release blockers.
commit;
