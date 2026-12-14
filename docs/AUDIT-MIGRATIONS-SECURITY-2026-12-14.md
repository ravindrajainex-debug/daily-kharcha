# Daily Kharcha — Migration & Security Audit (Read-Only)

**Date:** 2026-12-14
**Auditor scope:** `sql/migrations/0001`–`0005`, frontend (`index.html`,
`tenant-admin.js`, `role-engine.js`), tenant isolation design, auth gaps
**Production changes made:** none. **Migrations applied:** none.
**Credentials requested or exposed:** none.

> Evidence base: full local source review, PGlite execution of 0001–0005 with
> schema introspection (`tests/sql/_audit_introspect.out`), and read-only
> PostgREST probes of table existence. Live RLS/JWT behaviour, legacy RPC bodies
> and Storage policies are **not present in the repository** and remain
> unverified. PGlite runs as `postgres`, so **it cannot prove RLS**.

---

## 1. Verdict

**NOT production-ready.** The new role engine is well structured and the local
tests pass, but three blockers prevent a safe production migration:

1. **CRITICAL — legacy RPC authorization is unauditable.** The live functions the
   app actually uses for expense/leave/salary/order approval
   (`review_company_expense`, `review_employee_leave`,
   `review_employee_membership`, `prepare_bulk_salary_drafts`,
   `review_company_order`, `accept_employee_invitation`, …) are not in the repo.
   Their tenant checks and `SECURITY DEFINER`/`search_path` settings cannot be
   certified.
2. **CRITICAL — RLS is unproven.** All local tests run as `postgres` and bypass
   RLS. No test executes as `authenticated` with a real JWT against the live
   schema.
3. **HIGH — scoped permissions are dead code.** `has_permission_scope()` exists
   but no RPC, policy or view calls it. Every 0002/0004 RPC and RLS policy still
   checks legacy JSONB keys (`configure`, `employees`, `finance`,
   `expense_approve`, `leave_approve`), so team/department scope is not enforced.
4. **CRITICAL — platform role conflation.** `platform_assign_role()` sets
   `profiles.is_platform_admin = true` for **every** platform role. The SPA uses
   that boolean to show the Founder **Owner Admin** tab, whose
   `loadApplications()` reads `profiles`, `companies`, `expenses` and
   `company_memberships` directly with no company filter. A `developer`,
   `finance_admin` or `customer_support` account would therefore see the founder
   console and whatever those live RLS policies allow — directly contradicting
   “Developers must not automatically receive unrestricted production
   organization-data access.”

A staging clone with real JWTs is required before any production decision.

---

## 2. Migration inventory

### 2.1 Objects created or modified

| Migration | Tables | Key columns / types | Functions | Triggers | RLS |
|---|---|---|---|---|---|
| **0001** | `company_roles` (new); `company_memberships` (+`role_id`) | `role_key`, `label`, `rank`, `permissions jsonb`, unique `(company_id, role_key|rank)` | `private.is_company_member`, `has_permission`, `role_label`, `seed_company_roles`, `sync_membership_role_id`, `protect_system_roles` | `seed_company_roles_after_insert` on `companies`; `sync_membership_role_id` on memberships; `protect_system_roles` on roles | `company_roles`: select member; insert/update/delete `configure` (later revoked by 0005) |
| **0002** | `approval_workflows`, `approval_levels`, `approval_requests`, `approval_history`, `expense_payments` (new); `expenses`, `employee_leave_requests` (+columns) | `approval_status`, `approval_request_id`, `revision`, `payment_status`, `paid_at/by`; enums `approval_module/request_status/action` | `configure_approval_workflow`, `submit_expense_for_approval`, `submit_leave_for_approval`, `review_approval`, `withdraw_approval`, `modify_expense_for_approval`, `record_expense_payment` | none | select policies scoped to membership; writes revoked |
| **0003** | `permissions`, `company_role_permissions`, `platform_role_permissions`, `company_module_settings`, `company_onboarding_steps`, `platform_company_invitations`, `platform_audit_logs` (new); `profiles` (+`platform_role`); `companies` (+12 onboarding/branding columns) | `scope`, permission catalogue; `role_key`, `token_hash`, `expires_at`; company `onboarding_status` backfill | `private.has_platform_permission`, `log_platform_action`; `platform_create_company`, `platform_invite_company_admin`, `accept_platform_company_invitation`, `platform_set_company_status`, `platform_set_module`, `complete_onboarding_step`, `platform_company_overview` | none | all new tables RLS; platform audit gated by permission |
| **0004** | `company_departments`, `company_designations`, `company_teams`, `company_employees`, `company_audit_logs` (new) | org-unit columns; employee `department_id/designation_id/team_id/reporting_to_user_id/team_lead_user_id/employment_status` | `private.sync_company_employee`, `log_company_action`; `company_save_department/designation/team/employee`, `company_employee_import`, `company_org_directory` | `sync_company_employee` on memberships | all new tables RLS; writes revoked, RPC-only |
| **0005** | alters `profiles`, `permissions`, `company_role_permissions`, `company_roles`, `platform_role_permissions`; `company_audit_logs` reused | `scope_level`; 8 platform roles; 14 org roles; new permission keys | `permission_scope_rank`, `has_permission` (replaced), `has_permission_scope`, `can_access_employee`, `is_company_owner`, `seed_company_roles` (replaced), `sync_membership_role_id` (replaced), `mirror_role_permissions`; RPCs `my_organizations`, `my_role_context`, `switch_organization`, `company_save_role`, `company_delete_role`, `company_assign_member_role`, `platform_user_directory`, `platform_assign_role` | `mirror_role_permissions` on `company_roles` | role tables: select only, writes revoked; RPC-only |

### 2.2 Foreign keys and constraints (new tables)

- Every tenant table carries `company_id uuid not null references companies(id) on delete cascade`
  (approvals, expenses payments, org units, employees, audit logs, invitations).
- `company_memberships.role_id → company_roles(id) on delete restrict`.
- `company_role_permissions.role_id → company_roles(id) cascade`, `permission_key → permissions` cascade.
- `platform_role_permissions.role_key` check expanded by 0005 (owner, super_admin,
  platform_admin, customer_support, security_auditor, developer, finance_admin, support).
- `profiles.platform_role` check replaced by 0005 with the same list (plus null).
- Unique: `company_roles(company_id, role_key)`, `company_roles(company_id, rank)`,
  `company_employees(company_id,user_id)` partial, `(company_id, lower(email))`,
  `(company_id, lower(employee_code))`, department/team/designation name uniqueness,
  `platform_role_permissions(role_key,permission_key)`, invitation `token_hash`.

### 2.3 Indexes

`company_memberships(role_id)`; approval request `(company_id,status)`,
`(employee_id)`; payment `(expense_id,paid_at)`; `(company_id,idempotency_key)`;
org unit/employee company indexes; employee manager index; audit company indexes;
invitation company index; platform audit company index; unique `organization_code`.

### 2.4 RLS / grants summary

- Writes on all new operational tables revoked from `authenticated`/`anon`, granted
  to `service_role`; reads granted with membership policies.
- `company_roles` and `company_role_permissions` become **select-only** for
  authenticated in 0005.
- `platform_company_invitations` is RPC-only (no authenticated grants).
- Views `v_pending_approvals`, `v_expense_approval` are `security_invoker = true`
  (RLS applies) — verified in source and introspection.

### 2.5 Dependencies

```
0001 ──► 0002   (roles, helpers, role_label)
0001 ──► 0003   (roles, has_permission, is_company_member)
0001 ──► 0004   (roles, has_permission)
0003 ──► 0005   (permissions, platform_role_permissions, profiles.platform_role,
                 platform_audit_logs, log_platform_action)
0004 ──► 0005   (company_employees, company_audit_logs, log_company_action)
0002 is independent of 0003–0005; recommended order is numeric 0001→0005.
```

Verified in PGlite: all five apply cleanly in numeric order; the constraint names
0005 assumes exist (`platform_role_permissions_role_key_check`,
`profiles_platform_role_chk`) are the real names.

### 2.6 Migration conflicts and idempotency

| Item | Assessment |
|---|---|
| Re-running 0005 | Mostly idempotent (constraints dropped/re-added, `create table if not exists`, `on conflict`, `create or replace`). The role seed is idempotent. |
| Re-running 0002 | Enum creation is guarded by `DO` blocks; column adds use `if not exists`. `configure_approval_workflow` deactivates previous default workflows on each call — expected. |
| 0003 backfill | `update companies set onboarding_status = …` runs for every company on re-run; it overwrites manual onboarding status with the legacy `status` mapping. **Do not re-run 0003 after go-live.** |
| 0005 platform-role narrowing | Deletes `support` grants except `company.view`; deliberate but destructive to that mapping if reverted. |
| 0005 trigger mirror | Rebuilds normalized grants from JSONB for system roles. RPC-created roles store an array, so the trigger skips them (intended). |
| 0004 backfill | Inserts employee rows for active memberships; `on conflict do nothing`. Safe to re-run. |
| Ordering | Applying 0005 before 0003/0004 fails on missing tables/columns. |

### 2.7 Rollback risk

| Migration | Risk |
|---|---|
| 0001 | Low: drop new table/column/triggers; membership `role_id` lost but `role` text preserved |
| 0002 | Medium: new approval/ payment data would be lost if columns/tables dropped; no down migration exists |
| 0003 | Medium: onboarding/branding columns and platform audit data lost on drop; company status backfill not reversible |
| 0004 | Medium: employee/department/team/audit data lost (new tables only) |
| 0005 | Low-to-medium: role labels/ranks/grants changed; rollback SQL must restore `support` grants and re-grant writes; no business data loss |

All migrations are wrapped in `begin; … commit;` — a failing statement rolls the
whole file back. There are **no down migrations**; rollback is a manual script
(§8).

---

## 3. Legacy RPC audit

### 3.1 In-repo RPCs and their authorization

| RPC | Auth check | Tenant check | Company-status check | Scoped? | Verdict |
|---|---|---|---|---|---|
| `configure_approval_workflow` | `has_permission(configure)` | yes | **no** | no | Legacy key; suspended org can reconfigure |
| `submit_expense_for_approval` | ownership of expense | `is_company_member` | **no** | n/a | Good identity check; status gap |
| `submit_leave_for_approval` | ownership | membership | **no** | n/a | same |
| `review_approval` | `expense_approve`/`leave_approve`, rank vs level | membership | **no** | **no** | Any approver can cover any level company-wide |
| `withdraw_approval` | requester | membership | no | n/a | OK |
| `modify_expense_for_approval` | owner + revision | membership | no | n/a | OK |
| `record_expense_payment` | `has_permission(finance)` | membership | no | no | Legacy key |
| `company_save_department/designation/team/employee/import` | `employees` or `configure` | implicit via permission | **no** | **no** | Department Head has `employees=true` → company-wide writes |
| `company_org_directory` | **membership only** | yes | no | no | Any employee/viewer reads the full directory |
| Platform RPCs (0003/0005) | platform permission | target company exists | partial | n/a | `platform_invite` does not check company status |
| New 0005 RPCs | `role.manage`/`configure`, rank guards | membership | `switch_organization` only | partially | Good, but `has_permission_scope` unused |

### 3.2 Legacy live-only RPCs — cannot audit

Not in the repository; used by `index.html`:

```
review_company_expense        review_employee_membership
review_employee_leave         accept_employee_invitation
prepare_bulk_salary_drafts    review_company_order
advance_company_order         update_order_delivery_status
company_employee_directory    pending_employee_identity
my_company_entitlement        (and any others in the live project)
```

For each, the following must be produced from the live database before approval:
`pg_get_functiondef`, `prosecdef`, `proconfig`, owner, execute grants, and every
`company_memberships` / `role` reference. Without that, tenant isolation and
privilege checks for the app's primary workflows are **unverified**.

### 3.3 `has_permission_scope()` integration

- Defined at `0005_role_engine_v2.sql:174`.
- **Zero callers** in migrations, RLS policies, views or frontend.
- `has_permission()` was replaced in 0005 to recognize normalized grants, but it
  still ignores scope. Consequently:
  - Manager/Team Leader `employee.view` at team scope is not consulted by
    `company_employees_select`; the policy uses legacy `expense_approve`, so any
    approver sees all employees.
  - Department Head `employees=true` lets 0004 RPCs manage every employee
    company-wide.
  - Approval RLS lets any approver read every request in the company.
- This is the single largest functional gap in the role engine.

### 3.4 SECURITY DEFINER / search_path

- Every `SECURITY DEFINER` function in 0001–0005 sets `search_path = ''` —
  verified by introspection (15 in 0005, 8 in 0004, 9 in 0003, 7 in 0002, 6 in
  0001). No function lacks it.
- `private.permission_scope_rank` is not `SECURITY DEFINER` (immutable helper),
  lives in the unexposed `private` schema.
- Execute grants: every new RPC is revoked from `public, anon` and granted to
  `authenticated, service_role`. Verified in source.
- Legacy live RPCs: grants/config unknown (see 3.2).

---

## 4. Tenant isolation audit

### 4.1 In-repo tables

| Table | Tenant key | RLS | Read policy | Cross-tenant read | Cross-tenant write |
|---|---|---|---|---|---|
| `company_roles` | `company_id` | yes | member | blocked (membership) | revoked (RPC-only) |
| `company_role_permissions` | via role → company | yes | member of role's company | blocked | revoked |
| `departments/designations/teams/employees` | `company_id` | yes | member (+ legacy approver) | blocked at row level | revoked; RPC checks permission |
| `company_audit_logs` | `company_id` | yes | member + `configure` | blocked | revoked |
| approval tables | `company_id` | yes | member + employee/approver | blocked at row level | revoked |
| `expense_payments` | `company_id` | yes | finance or owner of expense | blocked | revoked |
| `company_module_settings`, `company_onboarding_steps` | `company_id` | yes | member | blocked | revoked |
| `platform_*` | platform | yes | permission | n/a | RPC-only |

### 4.2 Gaps and caveats

1. **RLS not executed in tests.** PGlite introspection shows
   `current_user = postgres`; `SET request.uid` alone does not switch roles. The
   passing PGlite suite proves function logic, **not** RLS.
2. **Live core tables unknown.** `companies`, `profiles`, `company_memberships`,
   `expenses`, `employee_leave_requests`, attendance, salary, orders, samples,
   assets have live RLS policies that are not in the repo. Their correctness is
   unverified.
3. **Membership revocation:** `is_company_member` requires `status='active'`, so
   revocation takes effect immediately for every function/policy using it. Legacy
   live RPCs may not use it.
4. **Suspended organizations:** only `switch_organization` and the frontend login
   check reject non-active companies. 0002/0004 RPCs and RLS do not, so a
   suspended tenant can keep writing through direct RPC calls.
5. **JWT organization context:** there is none. Organization selection is
   client-side (`sessionStorage`), and every server call re-validates membership.
   This is sound **only if every RPC validates**; legacy RPCs are the risk.
6. **Employee/manager scope:** not enforced (see 3.3). `can_access_employee` is
   also unused.
7. **Storage:** buckets `expense-receipts`, `order-po-files`, `sample-images` and
   their 13 policies are not in the repo. File-level tenant isolation cannot be
   certified. Signed URLs / direct object paths must be tested.
8. **Audit/log leakage:** `platform_role_permissions` and `permissions` are
   readable by every authenticated user (low sensitivity, but reveals the role
   matrix).

---

## 5. Frontend and authentication audit

### 5.1 What is sound

- No secrets in the bundle; only the publishable Supabase key.
- All role-name rendering in `role-engine.js` and `tenant-admin.js` uses `esc()`.
- Organization selection is not trusted: RPCs re-check membership.
- Direct writes to role tables are impossible from the browser.
- Login rejects suspended profiles and inactive companies; invitation links are
  bound to the invited email.
- New role/permission calls are all RPCs with server-side checks.

### 5.2 Weaknesses

| ID | Finding | Severity |
|---|---|---|
| F1 | `platform_assign_role` sets `is_platform_admin = true` for **any** platform role. `index.html:775` uses `isAdmin` to show the Founder **Owner Admin** tab, and `loadApplications()` (`index.html:1158`) then selects all `profiles`, `companies`, `expenses` and `company_memberships` rows with no company filter. Developer/finance/support logins therefore reach the founder console and depend entirely on live RLS to stop cross-tenant reads. Only `platformTab` is role-gated in `role-engine.js`. | **CRITICAL** |
| F2 | `index.html` still enforces salary editor, attendance settings, company dashboard, expense approve buttons and invitation panels with hardcoded role strings. If the corresponding live RPCs are legacy, UI bypass → server bypass. | HIGH (pending live RPC audit) |
| F3 | Organization choice in `sessionStorage` may point at a suspended or removed membership; the page then signs the user out with the wrong “pending approval” message. Server rejects writes, but UX is misleading. | LOW |
| F4 | `role-engine.js` `can()` is used only for navigation; it is not an authorization boundary (documented, acceptable if server checks hold). | INFO |
| F5 | `company_org_directory` returns every employee's email and reporting line to any member, including Viewer/Employee. | MEDIUM |
| F6 | `adminTab`/`platformTab` visibility is UI-only; platform RPCs check permissions, legacy admin RPCs do not (unverified). | HIGH |
| F7 | Invitation token is placed in a URL query string (`?platform_invite=…&token=…`), exposing it to browser history, screenshots and any referrer. | MEDIUM |
| F8 | In demo mode, role data is fixtures; no production data path. Safe. | INFO |

---

## 6. Security test plan (staging, real JWTs)

Run on a **staging Supabase project** with two organizations. Never against
production until approved.

### 6.1 Fixtures

**Organization A:** Company Admin (A-admin), HR Admin (A-hr), Finance Admin
(A-fin), Manager (A-mgr), Employee (A-emp), Viewer (A-view).
**Organization B:** Company Admin (B-admin), Finance Admin (B-fin), Employee
(B-emp).
Add departments Sales/Finance, teams West/East, and reporting lines in each.

### 6.2 Test cases

| # | Test | Method | Expected |
|---|---|---|---|
| T01 | A-user reads B `company_roles` | PostgREST `GET /company_roles?company_id=eq.B` | 0 rows / 401, never B rows |
| T02 | A-user reads B employees/departments/teams/approvals/audit | PostgREST GET per table | 0 rows |
| T03 | A-user INSERT/UPDATE/DELETE B org rows | PostgREST PATCH/POST/DELETE | 401/403 |
| T04 | A-user calls `company_save_department(B, …)` | RPC | exception “not allowed” |
| T05 | A-user calls `company_save_role(B, …)` | RPC | exception |
| T06 | A-user calls `company_assign_member_role(B, …)` | RPC | exception |
| T07 | A-user calls `company_org_directory(B)` | RPC | exception |
| T08 | A-user calls `switch_organization(B)` | RPC | “not an active member” |
| T09 | A-user calls `my_role_context(B)` | RPC | exception |
| T10 | Non-member reads `my_organizations()` | RPC | no B row |
| T11 | A-admin assigns `owner` role to self | RPC | blocked (rank/owner guard) |
| T12 | A-mgr assigns `admin` role | RPC | blocked (no role.manage / rank) |
| T13 | A-dept-head edits an employee in another department | RPC `company_save_employee` | **currently succeeds → must be fixed** |
| T14 | A-mgr approves a request at another team's level | `review_approval` | **currently may succeed → must be fixed** |
| T15 | A-emp reads another employee's row | PostgREST `company_employees` | currently may see all → must be fixed |
| T16 | Direct write to `company_roles` | PostgREST INSERT | 401/permission denied |
| T17 | Direct write to `company_role_permissions` | PostgREST INSERT | 401 |
| T18 | Revoked membership: set `status='inactive'`, retry all A calls | SQL + RPC | all denied |
| T19 | Suspended company: `companies.status='suspended'`, retry writes | SQL + RPC | **currently RPC writes may succeed → must be fixed** |
| T20 | Expired subscription | SQL + RPC | writes denied (needs write-guard verification) |
| T21 | Tampered JWT (`sub`/`role` changed) | Replay request | 401 signature failure |
| T22 | Anon key calls any role RPC | PostgREST RPC | 401/execute revoked |
| T23 | Employee reads approval history of another company | PostgREST | 0 rows |
| T24 | Storage: A-user signs URL for B receipt object | Storage API | 403/not found |
| T25 | Storage: guess object path in other bucket | Storage API | 403 |
| T26 | Invitation: reuse accepted token | RPC | “no longer valid” |
| T27 | Invitation: expired token | RPC | “expired” |
| T28 | Invitation: wrong email account | RPC | “sign in with invited email” |
| T29 | Invitation: brute force token | 1000 RPC calls | rate-limited / no oracle |
| T30 | Platform developer calls `platform_create_company` | RPC | denied |
| T31 | Platform developer opens `/admin` RPCs | RPC | denied (verify legacy RPC) |
| T32 | Platform finance_admin calls `platform_assign_role` | RPC | denied |
| T33 | A-admin reads `platform_audit_logs` | PostgREST | 0 rows/401 |
| T34 | A-user calls `my_role_context(B)` after B suspension | RPC | allowed (read) but `switch` denied |
| T35 | Cross-tenant FK injection: create employee with department UUID from B | RPC | “outside this company” |
| T36 | Duplicate organization code / role rank | RPC | clean unique-violation handling |

### 6.3 How to run safely

- Use staging project only; create users with `auth.admin` API.
- Capture JWT via password login; never log refresh tokens.
- For direct PostgREST tests send both `apikey` and `Authorization: Bearer <JWT>`.
- Record `request_id`, status, row count and response body per case.
- Re-run after each fix; keep evidence with the run date.

---

## 7. Authentication gaps (Task 6 requirements)

| Area | Current | Required implementation |
|---|---|---|
| **MFA** | none | Enable Supabase TOTP MFA; require AAL2 for `owner`, `super_admin`, `platform_admin`, Company Owner/Admin; recovery codes; enforce in RPCs via `auth.jwt()->>'aal'` |
| **Session expiry** | Supabase default JWT 1 h, refresh token 7 d (configurable) | Shorten privileged sessions; set absolute max age; rotate refresh tokens; server-side `session_id` revocation table |
| **Revocation** | `signOut` only | Global sign-out on role change/password reset; `revoked_sessions` check in sensitive RPCs or Edge middleware |
| **Login history** | none | `login_events` table (user, IP hash, UA, result, at); insert via Edge Function on auth webhook; show to user/admin |
| **Brute force** | Supabase built-in rate limits only | Add per-IP + per-account counters (Edge Function / Upstash), exponential lockout, CAPTCHA after N failures, alert on spray pattern |
| **Invitation tokens** | 7-day expiry, single-use, MD5 hash, URL exposure | SHA-256 hash, 24–72 h expiry, POST-only token, one-time consumption, rate limit, revoke on role/email change |
| **Password reset** | Supabase recovery link | Enforce redirect allowlist, invalidate other sessions after reset, min 12 chars (already), breach check, expiry, no user enumeration |
| **Email verification** | Supabase | Keep; block RPC access until `email_confirmed_at` for privileged roles |
| **Account lockout** | none | Lock after repeated failures; admin unlock; notify user |

---

## 8. Production readiness assessment

**READY? NO.** Gate criteria:

| Gate | Status |
|---|---|
| Migration files reviewed line-by-line | ✅ done (this audit) |
| Migrations applied to a staging clone | ❌ not done |
| Legacy RPC source reviewed | ❌ blocked (not in repo) |
| Live RLS/JWT tests passed | ❌ not run |
| Storage policies reviewed/tested | ❌ not in repo |
| Scoped permission enforcement wired | ❌ `has_permission_scope` unused |
| Suspended-org write denial | ❌ missing |
| Backup verified (PITR/snapshot) | ❌ not taken |
| Rollback script rehearsed | ❌ not rehearsed |
| Frontend regression (all modules) | ❌ pending after migration |

**Risk if migrated today:** role data would be created correctly, but scoped
permissions and suspended-org rules would not be enforced, and legacy RPCs could
still allow cross-tenant or over-broad actions. The UI would look correct while
the assurance is incomplete.

---

## 9. Staging deployment checklist

1. Create/restore a staging Supabase project from a production schema **dump**
   (schema + RLS + functions + storage policies). Never point staging at prod.
2. Record baseline: table counts, role counts, RLS policy list,
   `pg_get_functiondef` for every public function.
3. Take a full backup/snapshot; verify restore once.
4. Apply migrations in numeric order, one file per transaction, in the SQL
   editor or `psql`; stop on first error.
5. After each file, run the file’s verification block and record output.
6. Seed the two test organizations and users from §6.1.
7. Run the full test plan (§6), including direct PostgREST and Storage calls.
8. Run the app against staging (point `SUPABASE_URL/KEY` at staging build) and
   smoke every module: login, org chooser, expenses, attendance, leave, salary,
   assets, samples, orders, company, organization, platform.
9. Verify invitation emails, approval emails and salary PDFs in staging.
10. Rehearse rollback on staging (restore snapshot + run §10 script).
11. Produce a signed test evidence bundle (SQL outputs, HTTP logs with tokens
    redacted).

---

## 10. Production rollout and rollback

### 10.1 Rollout

1. Freeze writes or schedule a low-traffic window; announce to admins.
2. Verify PITR/backup restore point.
3. Apply **0001** → verify → **0002** → verify → **0003** → verify → **0004** →
   verify → **0005** → verify. Each file is transactional.
4. Sanity SQL after 0005:
   ```sql
   select count(*) from public.company_roles;                 -- 14 per company
   select company_id, count(*) from public.company_roles group by 1;
   select count(*) from public.permissions where scope='company';
   select * from public.my_organizations();                   -- as a test user
   ```
5. Deploy `index.html`, `tenant-admin.js`, `role-engine.js` together.
6. Monitor: PostgREST 4xx/5xx, RPC errors, login failures, approval errors for
   30–60 min; keep the previous frontend build ready.
7. Announce; collect admin feedback for 48 h.

### 10.2 Rollback

1. **Frontend:** redeploy the previous build (git tag `b84b376` is the new one;
   previous is `3591b3e`).
2. **Database:** restore the pre-migration snapshot. If a full restore is not
   acceptable, run the manual down script (§10.3) — it removes new objects and
   restores grants, but cannot restore data written into new tables.
3. **Verify:** app login, expense/leave create, company dashboard, RLS smoke.
4. **Communicate** downtime and data-window loss (only new-table data written
   after migration).

### 10.3 Manual down script (review before use)

```sql
begin;
drop trigger if exists mirror_role_permissions on public.company_roles;
grant insert, update, delete on public.company_roles to authenticated;
grant insert, update, delete on public.company_role_permissions to authenticated;
drop function if exists public.platform_assign_role(uuid,text);
drop function if exists public.platform_user_directory();
drop function if exists public.company_assign_member_role(uuid,uuid,uuid);
drop function if exists public.company_delete_role(uuid,uuid);
drop function if exists public.company_save_role(uuid,uuid,text,text,integer,jsonb);
drop function if exists public.switch_organization(uuid);
drop function if exists public.my_role_context(uuid);
drop function if exists public.my_organizations();
delete from public.permissions where permission_key in
  ('organization.view','organization.update','employee.view','employee.delete',
   'expense.create','expense.reject','report.view','report.export',
   'role.manage','invitation.create');
-- restore 0001 role mapping if required:
-- drop function private.sync_membership_role_id; (recreate from 0001)
commit;
```

0002–0004 objects should only be removed after exporting their data.

---

## 11. Findings register

| ID | Severity | Finding | Evidence | Required action |
|---|---|---|---|---|
| C1 | **CRITICAL** | Legacy live RPC source absent; authorization unverifiable | Repo scan; live-only function names in `index.html` | Export `pg_get_functiondef` for all public functions from a staging clone; review before approval |
| C2 | **CRITICAL** | RLS never executed in tests; live RLS unverified | PGlite `current_user = postgres` | Run §6 as `authenticated` with real JWTs on staging |
| H1 | **HIGH** | Scoped permissions not enforced; `has_permission_scope` unused | 0 callers; policies use `employees`/`expense_approve` | Wire scoped checks into 0002/0004 RPCs and RLS |
| C3 | **CRITICAL** | Any platform role sets `is_platform_admin`, exposing the Founder Owner Admin console, which scans all tenants directly | `platform_assign_role` (0005:946), `index.html:775`, `loadApplications` (index.html:1158) | Stop setting the legacy boolean; derive admin UI/RPC access from platform permissions; gate `loadApplications` behind `platform.user.manage`/`platform.audit.view` server-side |
| H2 | **HIGH** | Department Head can manage employees company-wide | 0004 checks `employees`, seed sets true | Use `has_permission_scope(...,'department')` + target employee scope check |
| H3 | **HIGH** | Approvers see all company approvals/employees, not their level/team | approval/employee RLS policies | Scope policies by level/team or assigned approver |
| H4 | **HIGH** | Suspended/expired organizations can still write via RPCs | no status check in 0002/0004 | Add `companies.status='active'` guard to write RPCs |
| H6 | **HIGH** | Storage bucket isolation unverified | policies not in repo | Export and test storage policies |
| H7 | **HIGH** | Frontend still hardcodes role checks for salary/attendance/company/approval UI | `index.html` `canApproveSalary`, etc. | Replace with `DKRole.can()` and ensure server RPCs enforce |
| M1 | MEDIUM | `company_org_directory` exposes full directory to every member | 0004 RPC membership-only | Require `employee.view` scope; filter by team/department |
| M2 | MEDIUM | Invitation token in URL query; MD5 hash; 7-day life | 0003 invite/accept | POST token, SHA-256, shorter expiry, rate limit |
| M3 | MEDIUM | `my_role_context` returns context for suspended companies | no status check | Add status check or document read-only |
| M4 | MEDIUM | `platform_invite_company_admin`/accept don't check company status | 0003 | Reject suspended/deactivated |
| M5 | MEDIUM | Role.manage holder can grant own role any company permission | `company_save_role` | Restrict granted permissions to actor's own set, or owner-only |
| M6 | MEDIUM | Audience-wide role/permission matrix readable | select policies `true` | Restrict to admins or accept low sensitivity |
| M7 | MEDIUM | `company_save_employee` can mark arbitrary emails active | 0004 | Require invitation/auth binding for `active` |
| M8 | MEDIUM | No MFA/session expiry/login history/brute-force protection | §7 | Implement per §7 |
| L1 | LOW | RPC-created roles store permission **array** in JSONB | 0005 | Store object map for consistency |
| L2 | LOW | Onboarding rerun overwrites manual status | 0003 backfill | Document “apply once” |
| L3 | LOW | Role audit readable only with `configure` | 0004 policy | Allow `role.manage` too |
| L4 | LOW | `permissions`/`platform_role_permissions` readable by all auth users | policies | Accept or restrict |
| L5 | LOW | Organization switch UX shows approval message for suspended org | `loadApp` | Show “organization suspended” |

---

## 12. Final deliverable checklist

1. **Completed implementation summary** — role engine v2 (0005) + UI; see §2.
2. **Pending implementation list** — scoped enforcement, suspended-org guards,
   legacy RPC migration, storage/RLS proof, MFA/session hardening; see §11.
3. **Critical security vulnerabilities** — C1, C2 (audit blockers); H1–H7.
4. **Migration dependency report** — §2.5–2.7; numeric order required.
5. **Legacy RPC migration report** — §3; source must be exported before sign-off.
6. **Supabase production readiness** — **NOT READY**; §8 gates.
7. **Staging deployment checklist** — §9.
8. **Production rollout and rollback plan** — §10.

No migration, deployment, credential request or production write was performed
during this audit.
