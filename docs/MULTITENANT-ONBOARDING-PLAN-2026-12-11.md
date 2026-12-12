# Daily Kharcha — Multi-Tenant Onboarding & Organization Hierarchy
## Architecture Inspection & Implementation Plan

**Date:** 2026-12-11
**Status:** Inspection + plan only. No schema, code, or production data changed.
**Companion docs:** `IMPLEMENTATION-PLAN-2026-12-11.md` (seven enterprise features; Phase B migrations exist),
`SESSION-HANDOVER.md` (live project facts), `sql/migrations/0001_company_roles.sql`, `0002_approval_workflow.sql`.

> All database statements below must be reconciled against the live Supabase schema
> before execution. The live schema, RLS policy bodies, RPC source and Edge Function
> source are not in this repository.

---

## 1. Current architecture (verified in code)

| Layer | Reality |
|---|---|
| Frontend | Single-file vanilla JS SPA (`index.html`, 2,261 lines). No framework/build step. Supabase JS v2 + ExcelJS via CDN. |
| Backend | Supabase Postgres + RLS, Auth, Storage, `SECURITY DEFINER` RPCs, two Resend Edge Functions. |
| Tenant key | `company_id` on operational tables; `company_memberships` links `user_id ↔ company_id ↔ role ↔ status`. |
| Login context | `loadApp()` queries `company_memberships` for the signed-in user where `status='active'`, takes the **first** row, then loads `companies.select('*')` for that id. The company is not taken from user input. |
| Platform admin | `profiles.is_platform_admin` boolean. The single "Owner Admin" tab loads **all** profiles, all companies, all memberships. |
| Company status | `companies.status` values seen in code: `pending`, `active`, `rejected`. A `suspended` state is implied by handover, not visibly handled in the frontend beyond user `account_status`. |
| Onboarding | Self-signup → email verification → `companies` row `status='pending'` → founder approves via `approve_company_application` (or rejects with a direct table update). No platform-created company, no initial-admin invitation, no onboarding checklist. |
| Registration/email/approval | **LOCKED** per handover §7. Must not be modified. |
| Roles | `company_memberships.role` text: `company_owner`, `company_admin`, `hr_admin`, `manager`, `employee` (+ legacy `owner`). Hardcoded role arrays throughout the SPA. `0001_company_roles.sql` (local, not applied) adds configurable roles. |
| Permissions | None. All gating is role-name checks in JavaScript plus RLS/RPC server-side. |
| Org structure | **Does not exist.** `profiles.designation` is a free-text global field. No departments, designations, teams, reporting lines, or employee codes. |
| Storage | Three private buckets: `expense-receipts`, `order-po-files`, `sample-images`. Paths are `company_id/<uuid>.<ext>` for orders/samples; receipts use `company_id/expense_id/receipt-N`. |
| Audit | `audit_logs` table exists (2 policies) but the SPA does not write to it. |
| Subscriptions | `company_subscriptions`, `billing_plans`, `billing_payments`, `my_company_entitlement` RPC; handover claims write guards on 11 operational tables. Migrations are drafts only. |

### 1.1 Tenant isolation — what is already strong

1. **Company context is server-derived.** The SPA never lets a user type a company id to switch context; `activeCompany` comes from an active membership row fetched by the authenticated user.
2. **Every operational query filters by `company_id`**, and RLS is enabled on all 20 public tables (handover §5).
3. **Prior runtime tests** (handover §10): eight module queries returned zero unauthorized rows; cross-company read/update/delete attempts were blocked in the tested directions.
4. **Private storage with company-prefixed paths** and 13 policies.
5. **Locked invitation flow** verifies the invited email against the signed-in account.

### 1.2 Tenant isolation — gaps and unknowns

| Gap | Evidence | Risk |
|---|---|---|
| Some privileged writes are direct table updates | Company rejection: `client.from('companies').update({status:'rejected'})`; user suspension: `client.from('profiles').update({account_status:...})` | Only RLS protects them; no RPC audit trail |
| Platform reads all users/companies client-side | `loadApplications()` selects all profiles and companies | Correct only if RLS restricts this to `is_platform_admin`; must be verified |
| Company status is enforced in the frontend | `activeCompany.status==='active'` gates the company dashboard | Direct API writes may bypass an expired/suspended company if write guards are incomplete |
| Reverse-direction cross-company tests missing | Handover §10: six modules had records in only one company | Unproven isolation in those directions |
| Storage runtime tests pending | Handover §9, Step 2P | Anonymous/cross-company file access unproven |
| No employee/org tables | Only `profiles.designation` text | Cannot model departments, reporting lines, or company-specific employment |
| No permission model | Hardcoded role names | Cannot grant granular module permissions per company |
| One active membership assumed | Login takes `m.data[0]` | Multi-company users have no switcher and ambiguous context |
| Platform roles collapsed to one boolean | `is_platform_admin` | No separation of Owner / Super Admin / Support |

**Conclusion:** isolation is structurally sound (company_id everywhere + RLS) but relies on policies that are not fully proven, and several platform operations bypass RPCs. This program must *prove* isolation and move privileged mutations behind audited RPCs.

---

## 2. Gap analysis against the requested program

| Requested area | Current state | Work required |
|---|---|---|
| Platform Owner panel | One "Owner Admin" tab: user list, employee approvals, company applications, trial panel | Companies management, onboarding, status lifecycle, module settings, platform audit, dashboards |
| Company onboarding | Self-signup + approve/reject | Platform-created company, initial-admin invitation, activation steps, onboarding statuses |
| Company Admin org control | Company dashboard, employees, attendance settings | Departments, designations, teams, reporting lines, employee records, permissions, org chart |
| Organization hierarchy | None | New schema + module + chart + search |
| Employee onboarding | Invite by email; no import | Manual add, invite, CSV/XLSX import, employee ID/code, department/designation/reporting assignment |
| Company-specific approvals | `0002` static workflows (local) | Connect levels to reporting hierarchy; per-company config already designed |
| Tenant isolation | RLS + company_id; gaps above | Enforce in RPCs; verify RLS; storage/bucket policies; notification scoping |
| Platform vs company roles | One boolean + text roles | `platform_role`, permission catalogue, role-permission tables, separate guards |
| Onboarding lifecycle | `pending/active/rejected` | `pending_onboarding → pending_activation → active → suspended/expired/deactivated` + step tracking |
| Company Admin dashboard | Module grid only | Org/admin dashboard with counts, quick actions |
| Platform dashboard | Three counters | Company/user/subscription statistics + quick actions |
| Acceptance testing | None for cross-company | Company A/B fixtures + 20-scenario matrix |

---

## 3. Proposed multi-tenant model

### 3.1 Platform layer (Daily Kharcha only)

```text
profiles.platform_role          -- null | owner | super_admin | support
platform_role_permissions       -- role_key, permission_key
platform_permissions            -- permission_key, label, description
companies                       -- extended (below)
company_module_settings         -- company_id, module_key, enabled, limits jsonb
company_onboarding_steps        -- company_id, step_key, status, completed_at/by, notes
platform_company_invitations    -- separate from the LOCKED employee invitation flow
platform_audit_logs             -- actor, action, target, before/after, at
```

`companies` additions (additive only):

```text
organization_code text unique
registered_email text
contact_number text
address text
logo_url text                    -- from 0003 branding draft, if applied
onboarding_status text           -- pending_onboarding | pending_activation | active | suspended | expired | deactivated
status_reason text
status_changed_at timestamptz
status_changed_by uuid
created_by_platform uuid
approved_at timestamptz
activated_at timestamptz
```

Keep the existing `status` column for backward compatibility and mirror terminal states into it.

### 3.2 Organization layer (per company)

```text
company_departments   (id, company_id, name, code, parent_department_id,
                       manager_user_id, active, created_by, created_at, updated_at)
                       unique(company_id, name), unique(company_id, code)

company_designations  (id, company_id, name, level_rank, active, created_at)
                       unique(company_id, name)

company_teams         (id, company_id, department_id, name, team_lead_user_id,
                       active, created_at)
                       unique(company_id, name)

company_employees     (id, company_id, user_id, employee_code,
                       department_id, designation_id,
                       reporting_to_user_id, team_lead_user_id,
                       joining_date, employment_status,
                       invited_at, activated_at, created_by, timestamps)
                       unique(company_id, user_id)
                       unique(company_id, employee_code)
```

- `company_memberships` remains the authorization/role record; `company_employees` is the HR/org record, 1:1 per company+user.
- `employment_status`: `invited | pending_activation | active | inactive | suspended | resigned`.
- Reporting lines use `auth.users(id)` references, not profile ids, matching the approval tables.
- `company_teams` is included because the prompt names teams explicitly; it can be lightly used at first.

### 3.3 Permissions (normalized)

```text
permissions              (permission_key pk, scope platform|company, label, description)
company_role_permissions (role_id -> company_roles, permission_key)
```

- `company_roles.permissions` JSONB from `0001` stays as a fast cache during transition.
- Phase 7 backfills normalized rows from the JSONB and makes the normalized table authoritative; `private.has_permission()` reads normalized rows, falling back to the JSONB.
- Suggested company permission keys: `employee.create`, `employee.update`, `employee.deactivate`, `department.manage`, `hierarchy.manage`, `expense.view`, `expense.approve`, `leave.approve`, `salary.view`, `salary.manage`, `reports.export`, `settings.manage`, `itc.review`, `notification.manage`.
- Suggested platform keys: `company.create`, `company.update`, `company.suspend`, `company.activate`, `company.module.manage`, `subscription.manage`, `platform.user.manage`, `platform.audit.view`, `platform.settings.manage`.

### 3.4 Approval integration

`0002` already supports role- or user-targeted levels plus amount limits. Add:

```text
approval_workflows.mode       -- static | reporting_chain
company_employees.reports_to  -- drives dynamic routing
```

- `reporting_chain` resolves the approver at **submission time** by walking `reporting_to_user_id` upward, skipping inactive members, and stopping at Company Admin.
- In-flight requests keep their snapshot (request + current level + role/user), so a later reporting change does not silently reroute them. A company setting decides whether pending requests are reassigned on hierarchy change.
- Existing self-approval, level-skip, remarks and duplicate-approver guards in `0002` remain.

### 3.5 Storage

| Bucket | Contents | Path | Access |
|---|---|---|---|
| `expense-receipts` (existing) | receipts | `company_id/expense_id/receipt-N` | owner + approvers |
| `order-po-files` (existing) | PO files | `company_id/uuid.ext` | owner/admin/manager |
| `sample-images` (existing) | sample photos | `company_id/uuid.ext` | owner/admin/manager |
| `company-branding` (new) | company logo | `company_id/logo.ext` | owner/admin write; members read |
| `employee-documents` (new) | ID/offer letters | `company_id/employee_id/uuid.ext` | owner/admin/HR + employee own |
| `salary-slips` (new) | final slips | `company_id/employee_id/period.pdf` | employee own + HR/admin |
| `gst-invoices` (new) | GST bills | `company_id/expense_id/uuid.ext` | finance/accounts + owner |

Rules: private buckets, no public URLs, short-lived signed URLs, MIME/size validation server-side, path segment 1 must equal the caller's company. Cross-company access tests are mandatory.

### 3.6 Onboarding lifecycle

```text
Platform Owner creates company            -> pending_onboarding
Initial Company Admin invited             -> invitation pending
Admin activates account + accepts invite  -> pending_activation
Admin completes required onboarding steps -> active
Platform suspends / expiry / deactivation -> suspended | expired | deactivated
```

`company_onboarding_steps` suggested keys: `admin_activated`, `logo_set`, `departments_created`, `designations_created`, `first_employee_invited`, `approval_workflow_configured`, `attendance_settings_set`.

The existing employee invitation and company self-signup flows remain untouched. The platform onboarding flow uses **new** tables/RPCs/Edge Function:

- `platform_create_company(...)`
- `platform_invite_company_admin(company_id, email, ...)`
- `platform_activate_company(company_id)`
- `platform_set_company_status(company_id, status, reason)`
- `complete_onboarding_step(step_key)`
- Edge Function `platform-admin-invitation-email`

No shared/default passwords: the invitation uses Supabase Auth's secure invite/recovery mechanism, and the admin sets the password themselves.

---

## 4. Isolation enforcement design

### 4.1 Database

- Every new table: `company_id uuid not null references companies(id)`, index on `(company_id, ...)`, RLS enabled.
- Policies use `private.is_company_member(company_id)` (from `0001`) and permission helpers, never client-supplied ids alone.
- Platform tables/policies use `private.has_platform_permission(...)`, not `is_platform_admin` alone.
- Privileged mutations move to `SECURITY DEFINER` RPCs with `set search_path=''`, `auth.uid()` checks, explicit `company_id` validation.
- Direct INSERT/UPDATE/DELETE revoked on approval, onboarding, org, wallet, export and notification tables.
- Add `private.assert_company_member(p_company uuid)` and use it at the top of every company RPC.
- Unique constraints prevent duplicate employees, departments, designations, codes.

### 4.2 Application / API

- The SPA keeps deriving `activeCompany` from the authenticated membership; it must never accept a company id from a query string/body as authority.
- Every new RPC re-validates membership and permission server-side.
- Company switching (if allowed) gets an explicit `switch_company` RPC that returns a new membership context; the client cannot simply change an id.
- All list/search/export endpoints are company-scoped; pagination server-side.

### 4.3 Storage

- Policies parse `(storage.foldername(name))[1]::uuid` and compare to the caller's active membership.
- Signed URLs only; no public buckets.
- Upload validates MIME, size, extension, and path company match.

### 4.4 Reports / notifications

- Reports read through company-scoped views/RPCs; exports record `company_id` and `exported_by`.
- Notification recipients are resolved from company membership rows inside the same transaction as the event; logs store `company_id` and masked recipient.

---

## 5. Implementation phases

| Phase | Deliverable | Depends on | Exit criteria |
|---|---|---|---|
| 1 | Schema snapshot + isolation audit | Supabase access | Real policies/RPCs documented; gaps confirmed |
| 2 | Platform company management (migration 0003) | 1 | Create/list/search/filter/paginate companies; status lifecycle RPCs |
| 3 | Secure onboarding + initial admin invitation | 2 | Invite → activate → pending_activation → active; no shared password |
| 4 | Tenant isolation hardening | 2 | Company A/B isolation tests pass at DB/API/storage |
| 5 | Organization management | 4 | Departments/designations/teams CRUD; org chart; search |
| 6 | Employee management + import | 5 | Manual add, invite, CSV/XLSX import, reporting assignment, duplicate prevention |
| 7 | Roles & permissions | 5 | Platform/company separation; normalized permissions; guards |
| 8 | Approval integration | 6,7 | Reporting-chain workflows; per-company config; A/B different chains |
| 9 | Existing module integration | 4,7 | Every module derives company server-side; no regressions |
| 10 | Cross-company security testing | all | 20-scenario acceptance matrix passes; evidence recorded |

---

## 6. Acceptance test matrix (Company A vs Company B)

1. Platform Owner creates A and B.
2. Admin A activates A.
3. Admin B activates B.
4. Admin A creates departments/employees.
5. Admin B creates a different hierarchy.
6. A configures its approval workflow.
7. B configures a different workflow.
8. Employees see only their own company records.
9. Admin A cannot read B employees.
10. Admin B cannot read A expenses.
11. Changing `company_id` in requests grants nothing.
12. Direct record-id access across companies is denied.
13. Company Admin cannot reach platform controls.
14. Subscription limits apply per company.
15. Suspending A does not affect B.
16. Reports/exports remain isolated.
17. Uploaded files cannot be read across companies.
18. Notifications stay within the intended company.
19. Hierarchy changes are audited.
20. Unauthorized users cannot change reporting managers or approval permissions.

Each scenario is tested at: SQL/RLS, RPC/API, Storage, and SPA level. UI separation alone is not evidence.

---

## 7. Migration and safety

1. Obtain the live schema (read-only) and a verified backup first.
2. Apply `0001` + `0002` from the seven-feature program only after review and backup.
3. Add `0003_platform_tenancy.sql` (platform functions, companies fields, module settings, onboarding, audit).
4. Add `0004_org_structure.sql` (departments, designations, teams, employees, reporting).
5. Add `0005_permissions.sql` (catalog, role-permission mapping, helper updates).
6. Additive only; no drops; feature flags default off until each phase's tests pass.
7. Validate each migration with a PGlite harness before touching Supabase, then with real JWTs after.

---

## 8. Open decisions / blockers

1. **Supabase + GitHub access** — needed for the schema snapshot, backup, applying migrations, Edge Functions and live JWT tests. Until then all work is local and unapplied.
2. **Multi-company membership** — currently a user could have several active memberships but login takes the first. Recommend enforcing **one active company per user** for v1 (partial unique index), with a platform-authorized transfer RPC. Confirm before Phase 2.
3. **Platform roles** — confirm `owner`, `super_admin`, `support` and that only Owner/Super Admin can onboard/suspend companies; Support is read-only + audited.
4. **Initial admin invitation** — confirm reusing Supabase's secure invite/recovery flow (recommended) rather than a custom token table.
5. **Employee import** — confirm CSV + XLSX (ExcelJS already present) and the required columns.
6. **Storage buckets** — confirm creating the four new private buckets and their size/MIME limits.
7. **Pending approvals on hierarchy change** — keep the submitted snapshot (recommended) or reassign to the new manager (company setting).

---

## 9. Current status of prior work

- `0001_company_roles.sql` and `0002_approval_workflow.sql` are **drafted and validated locally** with `tests/sql/phase-b-pglite.mjs` (all checks pass). They are **not applied** to Supabase.
- This multi-tenant plan builds on them: configurable roles become the org role layer; approval levels gain a reporting-chain mode.
- No production data, schema or deployment was modified. No external integrations were claimed working.
