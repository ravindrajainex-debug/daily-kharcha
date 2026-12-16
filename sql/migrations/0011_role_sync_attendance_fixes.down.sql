-- Rollback for 0011_role_sync_attendance_fixes.sql.
-- Restores wrapped RPC names/signatures and drops new helper/RPC objects and
-- restrictive viewer policies. Function bodies for restored 0007/0010 logic
-- are the originals already in this repository (re-apply 0007/0010 bodies if
-- rolling back the behaviour changes themselves).
begin;
drop policy if exists viewer_no_expense_writes_insert on public.expenses;
drop policy if exists viewer_no_expense_writes_update on public.expenses;
drop policy if exists viewer_no_expense_writes_delete on public.expenses;
drop policy if exists viewer_no_leave_writes_insert on public.employee_leave_requests;
drop policy if exists viewer_no_leave_writes_update on public.employee_leave_requests;

-- Drop wrappers, rename *_impl back (do for functions that were wrapped)
do $$
declare r record;
begin
  for r in select * from (values
    ('company_list_geolocation_settings','dk_impl_geo_settings', 'uuid'),
    ('company_list_office_assignments','dk_impl_office_assign','uuid'),
    ('company_compensation_list','dk_impl_comp_list','uuid'),
    ('company_bank_details_masked','dk_impl_bank_masked','uuid'),
    ('attendance_clock_in','dk_impl_clock_in','uuid, numeric, numeric, numeric'),
    ('attendance_clock_out','dk_impl_clock_out','uuid, numeric, numeric, numeric'),
    ('apply_wfh','dk_impl_apply_wfh','uuid, date, date, text'),
    ('apply_on_duty','dk_impl_apply_on_duty','uuid, date, date, text'),
    ('apply_partial_day','dk_impl_apply_partial_day','uuid, date, time, time, text'),
    ('apply_shift_swap','dk_impl_apply_shift_swap','uuid, date, uuid, text'),
    ('request_attendance_correction','dk_impl_req_corr','uuid, uuid, date, timestamptz, timestamptz, text'),
    ('review_attendance_request','dk_impl_review_req','uuid, boolean, text'),
    ('review_attendance_correction','dk_impl_review_corr','uuid, boolean, text'),
    ('advance_save_draft','dk_impl_adv_save','uuid, uuid, numeric, text, date, text'),
    ('advance_submit','dk_impl_adv_submit','uuid'),
    ('advance_cancel','dk_impl_adv_cancel','uuid'),
    ('advance_submit_settlement','dk_impl_adv_settle','uuid, numeric, numeric, numeric, text, jsonb'),
    ('advance_manager_review','dk_impl_adv_mgr','uuid, boolean, text'),
    ('advance_ledger','dk_impl_adv_ledger','uuid'),
    ('advance_pending_approvals','dk_impl_adv_pending_appr','uuid'),
    ('advance_policy_save','dk_impl_adv_policy','uuid, numeric, integer, integer'),
    ('company_assign_shift','dk_impl_assign_shift','uuid, uuid, uuid, date'),
    ('company_assign_office','dk_impl_assign_office','uuid, uuid, uuid, boolean'),
    ('company_set_geolocation_required','dk_impl_set_geo_req','uuid, uuid, boolean, uuid[]'),
    ('company_save_compensation','dk_impl_save_comp','uuid, uuid, date, numeric, numeric, numeric, numeric, numeric, numeric, numeric, text'),
    ('company_save_bank_details','dk_impl_save_bank','uuid, text, text, text, text, text, uuid'),
    ('company_save_salary_meta','dk_impl_save_salary_meta','uuid, numeric, numeric, numeric, date, date, jsonb, text, boolean')
  ) as v(pub, impl, args)
  loop
    execute format('drop function if exists public.%I(%s) cascade', r.pub, r.args);
    execute format('alter function public.%I(%s) rename to %I', r.impl, r.args, r.pub);
  end loop;
end $$;

drop function if exists public.team_attendance_list(uuid, date, date);
drop function if exists public.team_pending_attendance(uuid);
drop function if exists public.my_permission_context(uuid);
drop function if exists private.dk_day_json_v2(uuid, uuid, date);
drop function if exists private.dk_employee_joining_date(uuid, uuid);
drop function if exists private.dk_filter_platform_rows(jsonb);
drop function if exists private.dk_assert_not_platform(uuid);
drop function if exists private.dk_can_review_user(uuid, uuid, uuid);
drop function if exists private.dk_require(uuid, text, uuid);
drop function if exists private.dk_can(uuid, text, uuid);
drop function if exists private.dk_is_viewer_only(uuid, uuid);
drop function if exists private.dk_role_keys(uuid, uuid);
drop function if exists private.dk_is_platform_user(uuid);
commit;
