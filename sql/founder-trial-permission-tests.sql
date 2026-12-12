-- TEST DATABASE ONLY. Requires subscription-foundation and founder-trial-extension drafts.
-- Run as postgres with psql -v ON_ERROR_STOP=1.
-- Uses existing test fixtures; no persistent changes.
begin;
do $$
declare founder uuid; ordinary uuid; cid uuid; actual timestamptz; requested timestamptz := now()+interval '1 year'; denied boolean;
begin
 select id into founder from public.profiles where is_platform_admin and account_status='active' limit 1;
 select id into ordinary from public.profiles where not is_platform_admin and account_status='active' limit 1;
 select id into cid from public.companies where status='active' and approved_at is not null limit 1;
 if founder is null or ordinary is null or cid is null then raise exception 'Missing test fixtures'; end if;
 perform set_config('request.jwt.claim.sub',ordinary::text,true);
 perform set_config('request.jwt.claims',json_build_object('sub',ordinary,'role','authenticated')::text,true);
 denied:=false;
 begin perform public.founder_extend_company_trial(cid,requested,'Unauthorized test'); exception when insufficient_privilege then denied:=true; end;
 if not denied then raise exception 'FAIL: ordinary user permitted'; end if;
 perform set_config('request.jwt.claim.sub',founder::text,true);
 perform set_config('request.jwt.claims',json_build_object('sub',founder,'role','authenticated')::text,true);
 actual:=public.founder_extend_company_trial(cid,requested,'Authorized regression test');
 if actual is null or actual<requested then raise exception 'FAIL: expiry not extended'; end if;
 if public.founder_extend_company_trial(cid,requested-interval '1 day','No shortening test')<actual then raise exception 'FAIL: expiry shortened'; end if;
 if not exists(select 1 from public.company_trial_extension_audit where company_id=cid and changed_by=founder and reason='Authorized regression test') then raise exception 'FAIL: audit missing'; end if;
 denied:=false;
 begin perform public.founder_extend_company_trial(cid,now()-interval '1 day','Past date test'); exception when raise_exception then denied:=true; end;
 if not denied then raise exception 'FAIL: past date accepted'; end if;
 raise notice 'Founder extension core assertions passed';
end $$;
rollback;
-- Additional authenticated-role, suspended admin, storage, concurrency and cross-company tests required.
