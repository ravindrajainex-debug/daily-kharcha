-- Review draft; not applied to production.
begin;
create table public.company_trial_extensions (
 company_id uuid primary key references public.companies(id),
 valid_until timestamptz not null,
 updated_by uuid not null,
 updated_at timestamptz not null default now()
);
alter table public.company_trial_extensions enable row level security;
revoke all on public.company_trial_extensions from public,anon,authenticated;
grant select on public.company_trial_extensions to authenticated;
create policy trial_extension_read on public.company_trial_extensions for select to authenticated using (
 private.is_platform_admin() or private.has_active_company_role(company_id)
);
create function public.extend_company_trial(p_company uuid,p_until timestamptz)
returns void language plpgsql security definer set search_path='' as $$
begin
 if auth.uid() is null or not private.is_platform_admin() then raise exception 'Founder permission required' using errcode='42501'; end if;
 if p_until is null or p_until<=now() then raise exception 'Future expiry required'; end if;
 perform 1 from public.companies where id=p_company and status='active' and approved_at is not null for update;
 if not found then raise exception 'Active approved company required'; end if;
 insert into public.company_trial_extensions(company_id,valid_until,updated_by)
 values(p_company,p_until,auth.uid())
 on conflict(company_id) do update set valid_until=greatest(public.company_trial_extensions.valid_until,excluded.valid_until),updated_by=auth.uid(),updated_at=now();
end $$;
revoke all on function public.extend_company_trial(uuid,timestamptz) from public,anon,authenticated;
grant execute on function public.extend_company_trial(uuid,timestamptz) to authenticated;
commit;
-- Pending: runtime permission tests, UI, authoritative effective expiry,
-- audit history and write/storage enforcement. Reconcile with future billing schema.
