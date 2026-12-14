# Daily Kharcha — Multi-Tenant Role & Permission Architecture

**Date:** 2026-12-14
**Scope:** Platform/organization role separation, scoped RBAC, multi-organization
sessions, role management UI, tenant isolation
**Status:** Backend migration `0005_role_engine_v2.sql` and frontend role engine
implemented locally and validated with PGlite. **Not applied to production.**
No production data changed.

> Verification basis: local working copy (`D:\Claude_Code\Projects\daily-kharcha`)
plus read-only probes of the live Supabase project. Live RLS/JWT behaviour and
the production schema are still unverified from inside the repository.

---

## 1. Read-only assessment (what exists today)

### 1.1 Stack

| Layer | Finding |
|---|---|
| Frontend | Static `index.html` (vanilla JS SPA), `tenant-admin.js`, `role-engine.js`, no build step |
| Auth | Supabase Auth (email/password, verification, recovery, invitations) |
| Database | PostgreSQL + RLS, project `hgohkyzjlqpmzruxymqu` |
| Existing tenant table | `companies` (used as the organization) |
| Existing membership | `company_memberships(company_id, user_id, role text, status)` |
| Platform flag | `profiles.is_platform_admin` (boolean, founder only) |
| Existing drafts | `sql/migrations/0001`–`0004` (not applied to production) |

### 1.2 Live database probe (2026-12-14, publishable key, read-only)

| Table | Live |
|---|---|
| `companies`, `profiles`, `company_memberships` | exists |
| `company_roles`, `permissions`, `platform_role_permissions` | **missing** |
| `platform_audit_logs`, `company_audit_logs` | **missing** |
| `departments`, `designations`, `teams`, `employees` | **missing** |
| approval tables (`approval_*`, `expense_payments`) | **missing** |

Conclusion: none of 0001–0004 has been applied. Migration 0005 therefore depends
on 0001, 0003 and 0004 in that order (0002 is only needed for the approval
workflow, not for roles).

### 1.3 Weaknesses found

1. **Single-organization assumption.** `loadApp()` took `company_memberships[0]`;
   a user in two organizations could never choose the second, and the first row
   was arbitrary.
2. **Frontend-only role checks.** `index.html` decides visibility with hardcoded
   role strings (`membership.role`), and the same values gate RPC calls only
   indirectly. A manipulated client could call any RPC the JWT allows.
3. **Coarse platform role.** One boolean (`is_platform_admin`) grants the whole
   platform console; there is no separation between support, audit, developer
   and finance staff.
4. **No scoped permissions.** Permissions were JSONB booleans on the role; there
   was no notion of “own / team / department / organization”.
5. **Role catalogue incomplete.** No Finance Admin, Department Head, Team
   Leader or Viewer; HR/Admin/Associate labels did not match the requested
   taxonomy.
6. **Invitation role text** could not represent the new roles.
7. **Direct writes to role tables** were allowed by 0001/0003 RLS to any holder
   of `configure`, bypassing server-side rank checks.

---

## 2. Role model

### 2.1 Platform roles (separate from organizations)

| Role | Purpose | Key permissions |
|---|---|---|
| `owner` | Platform founder | everything, including settings and user management |
| `super_admin` | Platform operations | everything except `platform.settings.manage` |
| `platform_admin` | Company onboarding/status | create/update/suspend/activate companies, modules, subscriptions, audit view |
| `customer_support` | Helpdesk | `company.view` only |
| `security_auditor` | Read-only audit | `company.view`, `platform.audit.view` |
| `developer` | Technical operations | `company.view`, `platform.settings.manage`; **no** user management, **no** organization data access |
| `finance_admin` | Platform billing | `company.view`, `subscription.manage` |
| `support` (legacy) | Kept for compatibility | `company.view` only (0003 over-grant corrected) |

Platform permissions never grant access to another tenant's operational data.
`platform_user_directory` and `platform_assign_role` are permission-checked
`SECURITY DEFINER` RPCs; only `owner` may assign `owner`.

### 2.2 Organization roles

| Role key | Label | Rank | Scope of grants |
|---|---|---|---|
| `owner` | Company Owner | 0 | organization |
| `admin` | Company Admin | 10 | organization |
| `hr` | HR Admin | 20 | organization |
| `finance_admin` | Finance Admin | 25 | organization |
| `director` | Director | 30 | organization |
| `department_head` | Department Head | 35 | department |
| `managing_director` | Managing Director | 40 | organization |
| `vice_president` | Vice President | 50 | organization |
| `senior_manager` | Senior Manager | 60 | organization |
| `team_leader` | Team Leader | 65 | team |
| `manager` | Manager | 70 | team |
| `deputy_manager` | Dy Manager | 80 | team |
| `associate` | **Employee** | 90 | own |
| `viewer` | Viewer | 95 | organization (read-only) |

Lower rank = higher authority. Ranks are unique per company, so approval routing
stays deterministic. Custom roles use the same table (`is_system = false`).

**Legacy compatibility.** `company_memberships.role` text is preserved and
mapped: `company_owner→owner`, `company_admin→admin`, `hr_admin→hr`,
`employee→associate`, `finance/admin/accounts→finance_admin`,
`team_lead→team_leader`. Existing rows and approval history are untouched.

### 2.3 Permission catalogue and scopes

Permission keys are `module.action`. Each grant carries a scope:
`own (1) < team (2) < department (3) < organization (4) < platform (5)`.

| Key | Default scope | Typical holders |
|---|---|---|
| `organization.view` | organization | everyone (own/team/department variants for staff) |
| `organization.update` | organization | owner, admin |
| `employee.view` | scoped | owner/admin (org), HR, dept head (dept), manager/team leader (team), employee (self) |
| `employee.create/update/deactivate/delete` | organization | owner, admin |
| `department.manage`, `hierarchy.manage` | organization | owner, admin |
| `invitation.create` | organization | owner, admin, HR |
| `expense.create` | own | every employee |
| `expense.view` | scoped | own/team/department/organization by role |
| `expense.approve`, `expense.reject` | scoped | manager (team), dept head (dept), finance/admin (org) |
| `leave.approve` | scoped | manager, dept head, HR, admin, owner |
| `salary.view`, `salary.manage` | organization | owner, admin, finance |
| `report.view`, `report.export` | scoped/organization | managers and above |
| `role.manage` | organization | owner, admin |
| `settings.manage`, `notification.manage`, `itc.review` | organization | owner, admin, finance |

Legacy JSONB keys (`expense_approve`, `leave_approve`, `finance`, `exports`,
`configure`, `notifications`, `itc_review`) are bridged to the dotted catalogue by
a trigger, so old role rows keep working.

---

## 3. Enforcement design (defence in depth)

1. **Database is authoritative.**
   - `private.has_permission(company, key, user)` — membership + grant (JSONB or
     normalized row). Replaces the 0001 helper with the same signature.
   - `private.has_permission_scope(company, key, min_scope, user)` — scope-aware
     check used by RPCs that need team/department semantics.
   - `private.can_access_employee(company, target, scope, user)` — own/team/
     department/organization record visibility.
2. **RLS stays tenant-scoped.** Existing company RLS policies compare against
   `private.is_company_member`; role tables keep membership-scoped reads.
3. **Direct writes revoked.** `INSERT/UPDATE/DELETE` on `company_roles` and
   `company_role_permissions` are revoked from `authenticated`/`anon`. Writes go
   through permission-checked, audited RPCs only:
   - `company_save_role`, `company_delete_role`, `company_assign_member_role`
4. **Rank guards.**
   - A role manager cannot create/assign a role with higher authority (lower
     rank) than their own.
   - Only a Company Owner can assign `owner`.
   - The last active Company Owner cannot be demoted.
   - `Company Admin` cannot assign platform roles — those live in
     `profiles.platform_role` and are written only by `platform_assign_role`.
5. **Audit.** Every role change writes to `company_audit_logs`; platform role
   changes write to `platform_audit_logs`.
6. **No trust in the client.** The organization chosen in the browser is only a
   convenience; `switch_organization`, `my_role_context` and every RPC re-check
   `auth.uid()` membership and company status.

### 3.1 Multi-organization login flow

```
email/password ─► Supabase Auth ─► active memberships
  ├─ 0 active → existing approval / invitation handling (LOCKED flow, unchanged)
  ├─ 1 active → open that organization
  └─ 2+ active → organization chooser (validated server-side on first RPC)
                   └─ selection stored in sessionStorage only
```

`my_organizations()` returns every active membership with company status and
role. Suspended organizations are shown but cannot be selected
(`switch_organization` raises). The header switcher reloads the SPA with the
selected `company_id`.

---

## 4. Migration

### 4.1 Order

```
0001_company_roles.sql
0003_platform_tenancy.sql
0004_org_structure.sql
0005_role_engine_v2.sql        ← this change
0002_approval_workflow.sql     ← independent; required before approvals
```

0005 fails closed if 0001/0003/0004 are absent (missing tables/columns).

### 4.2 What 0005 changes

- Expands the platform role constraint and seeds platform permission sets;
  narrows legacy `support` to `company.view`.
- Adds `permissions.scope_level`, `company_role_permissions.scope_level`.
- Seeds four new organization roles and relabels Admin/HR/Associate.
- Replaces the role-id sync trigger mapping with the new keys.
- Adds scoped grants and a JSONB→normalized mirror trigger.
- Revokes direct role-table writes; adds eight RPCs.
- **No DROP of business data, no column removal, no row deletion.**

### 4.3 Risks

| Risk | Mitigation |
|---|---|
| Migrations not applied in production | 0005 is local-only until the SQL is run; the UI degrades to legacy role checks |
| Revoking direct writes breaks unknown code | Repo scan found no direct writes to `company_roles`/`company_role_permissions`; all UI is read-only |
| Rank collisions when creating custom roles | `unique(company_id, rank)` plus RPC rank guard |
| Last owner removed | explicit count guard in `company_assign_member_role` |
| `is_platform_admin` now true for any platform role | UI gate hides the platform console except owner/super/platform/support/auditor |
| Legacy role text vs role_id divergence | trigger keeps both in sync; text preserved |
| PGlite ≠ live RLS/JWT | live verification still required before relying on it |

### 4.4 Rollback sketch (do not run automatically)

```sql
-- 1. Restore direct writes
drop trigger if exists mirror_role_permissions on public.company_roles;
grant insert, update, delete on public.company_roles to authenticated;
grant insert, update, delete on public.company_role_permissions to authenticated;
-- 2. Drop RPCs added by 0005
drop function if exists public.platform_assign_role(uuid, text);
drop function if exists public.platform_user_directory();
drop function if exists public.company_assign_member_role(uuid, uuid, uuid);
drop function if exists public.company_delete_role(uuid, uuid);
drop function if exists public.company_save_role(uuid, uuid, text, text, integer, jsonb);
drop function if exists public.switch_organization(uuid);
drop function if exists public.my_role_context(uuid);
drop function if exists public.my_organizations();
-- 3. Remove the new catalogue entries / roles (only if unused)
-- 4. Restore 0001 trigger mapping if needed.
```

Data is additive, so rollback is safe without touching business rows.

---

## 5. Tests

`tests/sql/phase-mt-0005-pglite.mjs` — 46 assertions, all passing:

- 0001/0003/0004/0005 apply cleanly; 14 roles seeded per company.
- New permission keys and platform role seeds present; `support` narrowed;
  `developer` cannot manage platform users.
- Legacy role text maps to the new catalogue.
- Scoped checks: manager = team, department head = department, employee = own.
- `my_organizations` returns both memberships; `switch_organization` rejects
  non-members and suspended organizations.
- Custom role creation with scoped grants.
- Rank escalation blocked; cross-company role writes denied.
- Finance Admin assignment updates both `role_id` and legacy text.
- Admin cannot assign owner; last owner cannot be demoted; rank-55 role cannot
  assign rank-10.
- Platform role assignment works; non-platform users are denied.
- `can_access_employee` resolves own/team/department correctly.
- Role changes produce audit rows.

Browser checks (headless Edge, local preview):
- Owner sees the Roles & permissions panel with 24 permission toggles and 5
  member rows.
- Viewer/manager get no role-management UI.
- Founder sees the Platform roles table; Organization tab is hidden.
- Save permissions and create-role flows work in demo mode; no console errors.

---

## 6. Acceptance criteria status

| Criterion | Status |
|---|---|
| 1. No organization access without verified membership | Backend enforced (`my_role_context`, `switch_organization`, RLS); live JWT test pending |
| 2. Cross-organization record isolation | Enforced by company_id RLS + RPC checks; PGlite cross-company tests pass; live test pending |
| 3. Frontend-only permission checks unacceptable | DB permission functions + RPCs are authoritative |
| 4. Company Admin cannot assign platform roles | Role tables are company-scoped; platform roles only via owner-controlled RPC |
| 5. Dynamically configurable hierarchy | `company_roles` + departments/teams/reporting already exists; custom roles/ranks supported |
| 6. Multiple organizations on one domain | Organization chooser + switcher implemented |
| 7. Every protected API enforces authorization | New RPCs check membership/permission; legacy RPCs still need an audit |
| 8. No production data lost | 0005 is additive; nothing applied yet |

---

## 7. What is done / what is pending

**Done locally**

- Assessment and this plan.
- `sql/migrations/0005_role_engine_v2.sql` (14 org roles, 8 platform roles,
  scoped permissions, 8 RPCs, audit, rank guards, RLS/grants tightening).
- `tests/sql/phase-mt-0005-pglite.mjs` — all checks pass.
- `role-engine.js` — organization chooser/switcher, scoped `can()`, role and
  permission management UI, platform role assignment, navigation gates.
- Integration edits in `index.html` and `tenant-admin.js` (Roles tab, platform
  roles panel, multi-membership selection, demo roles).
- Browser verification with headless Edge.

**Pending / blocked**

1. **Apply 0001–0005 to Supabase** — needs the access token (or SQL editor run)
   and a backup. Nothing is live yet.
2. **Live RLS/JWT verification** — create test users for each role in two
   companies and attempt direct PostgREST calls with manipulated ids.
3. **Legacy RPC audit** — existing RPCs (`review_company_expense`,
   `review_employee_leave`, salary, orders) still use legacy role checks; they
   should call `private.has_permission_scope` before this is called complete.
4. **Platform role UI hardening** — hide the console server-side for roles
   without permission (currently loadPlatform returns an error message).
5. **Invitation integration** — the invite form now offers new role labels, but
   the approval flow must map them to `role_id` (0001 trigger does) and the UI
   must show the catalogue label.
6. **MFA, session expiry, login history, brute-force protection** — not part of
   this change; require Supabase Auth settings and an Edge Function/rate-limit
   layer.
7. **CSV/export/attachment tenant checks** — storage policies already scope by
   company; re-verify after the migrations are applied.
