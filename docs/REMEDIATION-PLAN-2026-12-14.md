# Daily Kharcha — Security Remediation Plan (Sprint 1)

**Status:** proposed, awaiting approval. No code or migration changed by this plan.
**Basis:** `docs/AUDIT-MIGRATIONS-SECURITY-2026-12-14.md` and `docs/audit-2026-12-14.html`.

## Guardrails

- No production migration, credential access or data change without explicit approval.
- All DB work happens on a **staging** Supabase project or local PGlite.
- Migrations `0006`–`0009` are additive; existing function signatures are preserved
  with `create or replace`; no table or column is dropped.
- Legacy permission keys (`employees`, `configure`, `expense_approve`,
  `leave_approve`, `finance`) remain as a fallback for roles without `role_id`, so
  the live app keeps working while the new engine rolls out.
- A finding is only marked fixed when its named test passes.

## Missing audit references

- **H5** was reclassified as **C3** (platform role conflation grants cross-tenant
  reads, not just UI exposure).
- **M6** (“role/permission matrix readable by every authenticated user”) exists in
  the audit register but was omitted from the Priority 3 list; it is included here.

## Phase 0 — Priority 1

### C1 — Legacy RPC inventory

- `tools/export-legacy-rpcs.sql` (read-only `pg_proc`/`proacl`/`pg_get_functiondef`).
- `docs/LEGACY-RPC-INVENTORY.md` covering the 16 live-only functions:
  `accept_employee_invitation`, `admin_edit_company_order`, `advance_company_order`,
  `approve_company_application`, `company_employee_directory`,
  `my_company_entitlement`, `pending_employee_identity`,
  `prepare_bulk_salary_drafts`, `review_company_expense`, `review_company_order`,
  `review_employee_leave`, `review_employee_membership`,
  `sample_company_employee_names`, `set_employee_incentive_rate`,
  `set_employee_incentive_visibility`, `update_order_delivery_status`.
- `docs/LEGACY-RPC-REVIEW-CHECKLIST.md`.
- Acceptance: all 16 reviewed and classified SAFE / NEEDS FIX / REPLACE.
- **Blocker:** requires staging DB export; cannot be closed from the repo alone.

### C2 — Real RLS tests

- `tests/sql/rls-harness.mjs`: non-superuser `authenticated` role, `SET ROLE`,
  `request.jwt.claims`, assert `current_user <> 'postgres'`.
- `tests/security/rls-jwt.mjs`: staging-only, env vars, two organizations, user JWTs,
  direct PostgREST. 36-case matrix (cross-tenant read/write, IDOR, JWT tamper,
  revoked membership, suspended org, storage).

### C3 — Founder ownership separated from platform roles

`0007_platform_identity.sql`:
- `private.is_platform_owner()`; backfill `is_platform_admin` to owner only;
  `platform_assign_role` stops flipping the legacy boolean.
- `my_platform_context()` returns role, owner flag, permissions.
- `platform_account_overview()` replaces the unfiltered selects in
  `loadApplications()`.
- `platform_role_permissions` select restricted (M6).

Frontend: owner-only Owner Admin tab; permission-based Platform tab; remove
`isAdmin` as founder identity.

## Phase 1 — Priority 2

`0006_scope_enforcement.sql`:
- Helpers `company_is_active`, `can_view_employee`, `can_manage_employee`,
  `can_review_approval`, `assert_company_active`.
- **H1/H2:** 0004 RPCs use target-aware employee scope; department heads limited to
  their department; managers/team leaders to their team; directory filtered.
- **H1/H3:** `review_approval` and approval RLS limited to level approver / matching
  role / higher-ranked covering role with employee scope.
- **H4:** active-company guard on every write RPC.
- **M5:** role grants limited to actor's own permissions; no editing at/above rank.
- **M7:** active employee status requires an auth user and accepted invitation.

**H7:** replace hardcoded frontend checks with `DKRole.can(key, scope)`.

**H6:** `sql/storage/0001_storage_isolation.sql` draft policies,
`tools/export-storage-policies.sql`, staging `storage-isolation.mjs`.

## Phase 2 — Priority 3

`0008_invitation_auth.sql`:
- **M2:** SHA-256 token (dual-verify MD5 during transition), 72 h expiry, attempt
  lockout, POST-only token.
- **M3/M4:** company-status checks in role context and invitation RPCs.
- **M8:** login events, lockouts, session registry and revocation RPCs; MFA/AAL2,
  session lifetime and password-reset requirements documented in
  `docs/AUTH-HARDENING.md`.
- **M1** ships in 0006; **M6** in 0007.

## Test matrix

| Area | File |
|---|---|
| Cross-tenant | `rls-harness.mjs`, `rls-jwt.mjs` |
| Role escalation | `phase-sec-0006-scope.mjs` |
| Department/team scope | `phase-sec-0006-scope.mjs` |
| Suspended organization | `phase-sec-0006-scope.mjs` |
| Platform separation | `phase-sec-0007-platform.mjs` |
| Invitation misuse | `phase-sec-0008-invitations.mjs` |
| Storage isolation | `storage-isolation.mjs` |
| Session revocation | `phase-sec-0008-invitations.mjs` |

## Delivery gates

1. Phase 0 implemented, tests pass, report issued.
2. Phase 1 implemented, scope matrix passes.
3. Phase 2 implemented, invitation/session tests pass.
4. Staging 0001–0008 applied; legacy RPC export reviewed; 36-case matrix and
   storage tests pass; rollback rehearsed.
5. Production readiness report approved before deployment.

## Open decisions

1. Staging access method: separate staging project (recommended) or schema dump.
2. Viewer directory visibility: organization-wide read-only or department-only.
3. MFA scope: privileged roles only or all users.
