-- Daily Kharcha — migration 0006: live-schema compatibility fixes
--
-- Requires 0001, 0003, 0004, 0005.
--
-- Discovered while preparing the production migration:
--   * The live company_memberships.role CHECK constraint only allows the five
--     original text roles (company_owner, company_admin, hr_admin, manager,
--     employee). Migration 0005 introduces finance_admin, department_head,
--     team_leader, viewer and derives legacy text from role_key on assignment,
--     so both seeding and company_assign_member_role fail against the live
--     constraint. This widens it to every organization role key and alias.
--
-- Additive only: no table, column or row is dropped; existing values remain valid.

begin;

alter table public.company_memberships
  drop constraint if exists company_memberships_role_check;

alter table public.company_memberships
  add constraint company_memberships_role_check
  check (role in (
    -- original live values
    'company_owner', 'company_admin', 'hr_admin', 'manager', 'employee',
    -- 0001 / 0005 organization role keys
    'owner', 'admin', 'hr', 'finance_admin',
    'director', 'department_head', 'managing_director', 'vice_president',
    'senior_manager', 'team_leader', 'deputy_manager', 'associate', 'viewer',
    -- legacy aliases used by the role-key mapper
    'finance', 'accounts', 'team_lead'
  ));

commit;
