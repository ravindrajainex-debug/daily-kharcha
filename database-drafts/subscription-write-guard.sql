-- REVIEW ONLY. Requires subscription-foundation.sql and approved rollout policy.
begin;
create function private.enforce_subscription_write() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 if TG_OP <> 'INSERT' then
   if not private.company_subscription_writable(OLD.company_id) then
     raise exception 'Subscription expired: read-only access' using errcode='42501';
   end if;
 end if;
 if TG_OP <> 'DELETE' then
   if not private.company_subscription_writable(NEW.company_id) then
     raise exception 'Subscription expired: read-only access' using errcode='42501';
   end if;
 end if;
 if TG_OP='DELETE' then return OLD; end if;
 return NEW;
end;
$$;
revoke all on function private.enforce_subscription_write() from public,anon,authenticated;
-- Triggers cover direct writes and privileged RPC writes, without bypass for ordinary users.
do $$
declare t text;
begin
 foreach t in array array['attendance_records','company_attendance_settings','company_holidays','company_orders_received','employee_accessory_issues','employee_incentive_rates','employee_invitations','employee_leave_requests','employee_sample_issues','expenses','salary_slips'] loop
 execute format('create trigger subscription_write_guard before insert or update or delete on public.%I for each row execute function private.enforce_subscription_write()',t);
 end loop;
end $$;
-- Membership activation, storage operations, billing, audit logs and account recovery
-- require separate rules. Do not deploy until existing companies are grandfathered,
-- all table columns and cascading deletes are checked, and integration tests pass.
commit;
