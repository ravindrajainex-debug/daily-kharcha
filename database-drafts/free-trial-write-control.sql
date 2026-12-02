-- Review only. Requires free-trial-extension.sql first.
begin;
create function private.enforce_free_trial_write() returns trigger
language plpgsql security definer set search_path='' as $$
declare cid uuid; expiry timestamptz;
begin
 for cid in select distinct x from unnest(array[
 case when TG_OP <> 'INSERT' then OLD.company_id else null end,
 case when TG_OP <> 'DELETE' then NEW.company_id else null end
 ]) as t(x) where x is not null
 loop
 select greatest(c.approved_at + interval '3 months', e.valid_until)
 into expiry from public.companies c
 left join public.company_trial_extensions e on e.company_id=c.id
 where c.id=cid and c.status='active' and c.approved_at is not null;
 if expiry is null or expiry <= statement_timestamp() then
 raise exception 'Company trial expired or unavailable. Contact Daily Kharcha.' using errcode='42501';
 end if;
 end loop;
 if TG_OP='DELETE' then return OLD; end if;
 return NEW;
end $$;
revoke all on function private.enforce_free_trial_write() from public,anon,authenticated;
do $$
declare t text;
begin
 foreach t in array array['attendance_records','company_attendance_settings','company_holidays','company_orders_received','employee_accessory_issues','employee_incentive_rates','employee_invitations','employee_leave_requests','employee_sample_issues','expenses','salary_slips']
 loop
 execute format('create trigger enforce_free_trial_write before insert or update or delete on public.%I for each row execute function private.enforce_free_trial_write()',t);
 end loop;
end $$;
commit;
-- Pending before deployment: nullable company_id review, membership/invitation acceptance,
-- storage write policies, runtime rollback tests, timezone alignment, frontend errors.
-- Existing SELECT policies remain unchanged. No automatic deletion.
