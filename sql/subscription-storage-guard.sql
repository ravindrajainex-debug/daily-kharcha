-- REVIEW ONLY; requires subscription-foundation.sql.
-- Existing read policies and unrelated buckets remain unchanged.
begin;
create function private.subscription_storage_writable(p_bucket text,p_name text)
returns boolean language plpgsql stable security definer set search_path='' as $$
declare cid uuid;
begin
 if p_bucket not in ('expense-receipts','order-po-files','sample-images') then return true; end if;
 if auth.uid() is null then return false; end if;
 if split_part(p_name,'/',1) !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then return false; end if;
 cid:=split_part(p_name,'/',1)::uuid;
 return private.has_active_company_role(cid) and private.company_subscription_writable(cid);
end $$;
revoke all on function private.subscription_storage_writable(text,text) from public,anon,authenticated;
grant execute on function private.subscription_storage_writable(text,text) to authenticated;
create policy subscription_storage_insert on storage.objects as restrictive for insert to authenticated
 with check (private.subscription_storage_writable(bucket_id,name));
create policy subscription_storage_update on storage.objects as restrictive for update to authenticated
 using (private.subscription_storage_writable(bucket_id,name))
 with check (private.subscription_storage_writable(bucket_id,name));
create policy subscription_storage_delete on storage.objects as restrictive for delete to authenticated
 using (private.subscription_storage_writable(bucket_id,name));
commit;
-- Runtime checks required: all three buckets, malformed paths, expired/active companies,
-- cross-company access, anonymous and privileged service paths, existing SELECT and slot limits.
-- Membership policies currently reserve direct writes to platform admins; inspect all RPCs
-- before release. Preserve administrative recovery and do not block account suspension.
