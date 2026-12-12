-- REVIEW ONLY. Requires subscription-foundation.sql.
begin;
create function public.my_company_entitlement(p_company uuid)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare result jsonb;
begin
 if auth.uid() is null or not private.has_active_company_role(p_company,array['company_owner']::text[]) then
  raise exception 'Company owner permission required' using errcode='42501';
 end if;
 select jsonb_build_object('effective_until',greatest(c.approved_at+interval '3 months',s.paid_until,s.extension_until),'lifetime_free',coalesce(s.lifetime_free,false),'writable',private.company_subscription_writable(c.id))
 into result from public.companies c left join public.company_subscriptions s on s.company_id=c.id where c.id=p_company;
 return result;
end $$;
revoke all on function public.my_company_entitlement(uuid) from public,anon,authenticated;
grant execute on function public.my_company_entitlement(uuid) to authenticated;
commit;
-- Test owner, unrelated owner, employee, suspended user and anonymous requests before deployment.
