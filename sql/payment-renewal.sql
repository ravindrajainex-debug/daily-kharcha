-- Review draft. Call only from trusted server after provider signature and capture verification.
begin;
create function public.apply_verified_billing_payment(p_order text,p_payment text,p_amount bigint)
returns boolean language plpgsql security invoker set search_path='' as $$
declare r public.billing_payments%rowtype; base_date timestamptz;
begin
 select * into strict r from public.billing_payments where provider_order_id=p_order for update;
 if r.amount_paise<>p_amount or p_payment is null or p_payment='' then raise exception 'Payment mismatch'; end if;
 if r.verified_at is not null then
  if r.provider_payment_id=p_payment then return false; end if;
  raise exception 'Already settled';
 end if;
 insert into public.company_subscriptions(company_id) values(r.company_id) on conflict(company_id) do nothing;
 select greatest(now(),s.paid_until,s.extension_until,c.approved_at+interval '3 months') into strict base_date
 from public.company_subscriptions s join public.companies c on c.id=s.company_id
 where s.company_id=r.company_id for update of s;
 update public.billing_payments set provider_payment_id=p_payment,verified_at=now() where id=r.id;
 update public.company_subscriptions set plan_code=r.plan_code,paid_until=base_date+case when r.period='monthly' then interval '1 month' else interval '1 year' end where company_id=r.company_id;
 return true;
end $$;
revoke all on function public.apply_verified_billing_payment(text,text,bigint) from public,anon,authenticated;
grant execute on function public.apply_verified_billing_payment(text,text,bigint) to service_role;
commit;
-- Pending: provider webhook, currency/capture validation, plan-change policy,
-- refund handling, concurrency tests and deployment verification.
