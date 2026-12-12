# Daily Kharcha — Enterprise Upgrade: Architecture Findings & Implementation Plan

**Date:** 2026-12-11
**Scope:** Seven-feature upgrade (approval workflow, GPS/beat plan, OCR, GST/ITC, wallet, accounting export, WhatsApp)
**Status:** Phase A complete (analysis + plan). No schema, code, or production data changed.

> Verification note: this analysis is based on the **local working copy**
> (`D:\Claude_Code\Projects\daily-kharcha`) and the handover in
> `docs/SESSION-HANDOVER.md`. The live database schema, RLS policies, RPC bodies
> and Edge Function source are **not** in the repository, so every DB statement
> below must be reconciled against the live project before execution.

---

## 1. Verified current architecture

### 1.1 Frontend

| Item | Finding |
|---|---|
| Files | `index.html` (2,261 lines, single-file SPA), `privacy.html`, `orders-excel-worker.js`, `founder-trial-extension-panel.js`, `billing-dashboard.js` |
| Framework | None. Vanilla HTML/CSS/JS, no build step, no bundler, no TypeScript |
| SPA model | Tab sections inside one document; `showTab()` toggles sections; dynamic renders via `document.createElement` |
| Supabase SDK | `@supabase/supabase-js` v2 loaded from jsDelivr at runtime |
| Excel | ExcelJS in a Web Worker (`orders-excel-worker.js`) |
| i18n | Inline dictionary, six languages: en, hi, mr, gu, kn, ur; `translateUiMessage()` + `MutationObserver` |
| Auth | Supabase Auth (email/password, verification, recovery, invitations) |
| Config | Publishable Supabase key only; no server secrets in the bundle |

### 1.2 Backend (Supabase project `hgohkyzjlqpmzruxymqu`)

- **PostgreSQL + RLS** on 20 public tables (handover §5).
- **RPC** (`SECURITY DEFINER`, empty `search_path`, no anon execute): 17 signatures listed in handover §6; 16 called from the frontend.
- **Storage**: three private buckets — `expense-receipts` (5 MiB), `order-po-files` (10 MiB), `sample-images` (5 MiB); 13 policies.
- **Edge Functions**: `employee-invitation-email`, `employee-approval-email` (v2, JWT verification on) → Resend SMTP.
- **No ORM, no migrations directory, no backend source in the repo.** `sql/` holds nine handwritten subscription/trial drafts, not applied automatically.

### 1.3 Known tables (handover §5)

`attendance_records`, `audit_logs`, `billing_payments`, `billing_plans`, `companies`,
`company_attendance_settings`, `company_holidays`, `company_memberships`,
`company_orders_received`, `company_subscriptions`, `company_trial_extension_audit`,
`employee_accessory_issues`, `employee_incentive_rates`, `employee_invitations`,
`employee_leave_requests`, `employee_sample_issues`, `expenses`, `profiles`,
`salary_slips`, `user_access_events`.

### 1.4 Roles today

- Platform: `is_platform_admin` (founder).
- Company membership roles observed: `company_owner` (legacy `owner`), `company_admin`, `hr_admin`, `manager`, `employee`.
- **`team_lead` and `accounts`/CA do not exist** — required by Feature 1 and Feature 4/5/6.

### 1.5 Current approval and financial behavior

| Flow | Current implementation | Gap for Feature 1 |
|---|---|---|
| Expense | `expenses.status`: `draft` → `submitted` → `approved`/`rejected` via `review_company_expense(p_expense_id, p_decision)` | Single step, no hierarchy, no amount limits, no payment status, no revision-triggered reapproval |
| Leave | `employee_leave_requests.status` (`pending` default) → `approved`/`rejected` via `review_employee_leave(p_leave_id, p_status)`; reviewer roles owner/admin/HR/manager | Single step, no hierarchy, no mandatory remarks, no self-approval guard at DB level |
| Membership | `invited` → `approved`/`rejected` via `review_employee_membership` | LOCKED workflow — do not modify |
| Orders | `approval_status` + `delivery_status` via `review_company_order`, `advance_company_order`, `update_order_delivery_status` | Out of scope except notification events |
| Salary | draft → approval via `prepare_bulk_salary_drafts` | Out of scope except secure slip links |
| Payments | none; "approved" means reimbursable | Need separate payment status + idempotent payment records |

### 1.6 Current GPS, OCR, GST, wallet, export, notification capability

| Capability | Today |
|---|---|
| GPS | Punch in/out optionally stores `punch_in_latitude/longitude`, `punch_out_latitude/longitude`, `location_consent`. No accuracy, geofence, distance check, exceptions, offline queue |
| OCR | None |
| GST | Expense has `receipt_number`, `amount`, `category` only. Orders have GST fields; expenses do not |
| Wallet/advance | None |
| Accounting export | Client-side CSV, A4 print, ExcelJS worker; no Tally/Zoho, no mappings, no export history |
| Notifications | Email only (Resend), two Edge Functions; no WhatsApp, no in-app notification store, no delivery log |

---

## 2. Feature-by-feature fit/gap

| # | Feature | Reuse | New backend | New frontend | External dependency |
|---|---|---|---|---|---|
| 1 | Multi-level approvals | `expenses`, `employee_leave_requests`, `audit_logs`, review RPC pattern | workflow/level/request/history tables, level RPCs, payment status | Expenses + Leave status trails, approval inbox, workflow settings | none |
| 2 | GPS + beat plan | `attendance_records` lat/lng, `company_attendance_settings`, `company_orders_received` | locations, location_events, exceptions, consents, beat plans/visits | Beat Plan module, manager map, exception review | map tiles/provider |
| 3 | OCR | `expense-receipts` bucket, expense form | extraction + fingerprint tables, server OCR Edge Function | scan/review UI, duplicate flags | OCR provider + server key |
| 4 | GST/ITC | expenses, CSV/PDF reporting | `expense_gst_details`, validation RPC, report view | GST fields in expense form, ITC review, reports | none (GST rules validation) |
| 5 | Wallet | employees, expenses, approval requests | wallets, immutable ledger, advance requests, adjustment RPCs | wallet dashboard, statements, approvals | none |
| 6 | Accounting export | ExcelJS (client), orders worker pattern | mappings, export jobs/items, server export function | mapping settings, export wizard, history | Tally version, Zoho region |
| 7 | WhatsApp | Edge Function pattern, Resend fallback | settings, templates, consents, logs, send/status functions | notification settings/log, in-app notifications | WhatsApp BSP + Meta verification |

---

## 3. Proposed database changes

All new business tables carry `company_id uuid not null references public.companies(id)`,
`created_at`, `created_by`, and have RLS enabled with company-scoped policies.
Financial and approval tables are **RPC-write-only** (direct INSERT/UPDATE revoked).

### 3.1 Roles and reporting — DECIDED: fully configurable per company

Implemented in `sql/migrations/0001_company_roles.sql`:

```text
company_roles (id, company_id, role_key, label, rank, approval_authority,
               is_system, permissions jsonb, active)
company_memberships.role_id -> company_roles(id)   -- legacy .role text preserved
```

- `rank`: lower = higher authority. Default hierarchy seeded per company:
  Owner (0) > Admin (10) > HR (20) > Director (30) > Managing Director (40) >
  Vice President (50) > Senior Manager (60) > Manager (70) > Dy Manager (80) >
  Associate (90).
- `permissions` keys: `admin_panel`, `employees`, `expense_approve`,
  `leave_approve`, `finance`, `itc_review`, `exports`, `configure`,
  `notifications`, `max_approval_amount`.
- A trigger maps legacy `company_memberships.role` values to `role_id` on insert
  and update, so existing invitation/approval code keeps working.
- Role snapshots are stored in approval history; later role edits do not rewrite
  historical approvals.
- `reports_to` / `employee_code` deferred to Phase C (beat plan ownership).

### 3.2 Feature 1 — approvals

```text
approval_workflows   (id, company_id, module expense|leave, name, is_default,
                      min_amount, max_amount, require_accounts, active)
approval_levels      (id, workflow_id, level_no, approver_kind role|user,
                      approver_role, approver_user_id, amount_limit, required, can_skip)
approval_requests    (id, company_id, module, entity_id, employee_id, workflow_id,
                      current_level, status, amount, submitted_at, completed_at)
approval_history     (id, request_id, company_id, level_no, approver_user_id,
                      approver_role_snapshot, action approve|reject|return,
                      from_status, to_status, remarks, acted_at)
expense_revisions    (id, company_id, expense_id, revision, changed_fields jsonb,
                      changed_by, changed_at, requires_reapproval)
expense_payments     (id, company_id, expense_id, amount, method, reference,
                      paid_by, paid_at, idempotency_key unique)
```

- Modify `expenses`: add `payment_status` (`pending|partially_paid|paid`), `current_approval_request_id`, `revision int default 0`.
- Status set: `submitted`, `pending_team_lead`, `pending_manager`, `pending_accounts`, `approved`, `rejected`, `returned`.
- Rejection/return requires non-empty `remarks` (DB CHECK + RPC).
- RPCs: `configure_approval_workflow`, `submit_expense`, `resubmit_expense`, `review_expense_level`, `submit_leave`, `review_leave_level`, `record_expense_payment`, `pending_approvals`.
- Enforce: `auth.uid() <> employee_id`; level must equal `current_level`; approver role/user must match; `amount` within limits; all mandatory levels before `approved`.

### 3.3 Feature 2 — GPS / beat plan

```text
company_locations    (id, company_id, name, kind office|client, lat, lng, radius_m,
                      address, active, created_by)
location_events      (id, company_id, user_id, activity_type punch_in|punch_out|order|
                      visit_checkin|visit_checkout, activity_id, lat, lng, accuracy_m,
                      captured_at, location_id, distance_m, inside_geofence,
                      source online|offline, sync_status pending|synced,
                      client_generated_id unique, device_info)
gps_exceptions       (id, company_id, user_id, event_id, reason, status,
                      reviewed_by, reviewed_at, remarks)
tracking_consents    (company_id, user_id, consent, consented_at, revoked_at,
                      primary key (company_id, user_id))
beat_plans           (id, company_id, employee_id, plan_date, status, created_by)
beat_plan_visits     (id, plan_id, company_id, client_name, client_location_id,
                      sequence_no, planned_time, status, checkin_at, checkout_at,
                      duration_min, notes, outcome, order_id, location_event_id)
```

- Extend `company_attendance_settings`: `geofence_enforced bool`, `continuous_tracking bool`,
  `work_start time`, `work_end time`.
- Offline: client-generated UUID + `unique(company_id, client_generated_id)` makes sync idempotent.
- RPCs: `punch_in`, `punch_out`, `submit_order_location`, `visit_checkin`, `visit_checkout`,
  `request_gps_exception`, `review_gps_exception`, `save_beat_plan`, `manager_visit_summary`.
- Continuous tracking is opt-in per employee, working-hours-only, and **off by default**.

### 3.4 Feature 3 — OCR

```text
expense_ocr_extractions (id, company_id, expense_id, file_path, provider,
                         provider_request_id, raw_response jsonb, vendor_name,
                         bill_number, bill_date, total_amount, taxable_value,
                         supplier_gstin, cgst, sgst, igst, cess, confidence jsonb,
                         status pending|confirmed|corrected, corrected_by, corrected_at)
receipt_fingerprints    (id, company_id, expense_id, file_path, sha256,
                         bill_number, vendor_name, invoice_date, amount, gstin,
                         duplicate_of uuid, review_status)
```

- Original receipt stays in `expense-receipts`; OCR never replaces it.
- Duplicate detection runs on upload and flags `duplicate_of`; it does **not** auto-reject.
- Server-side Edge Function `ocr-receipt` holds provider credentials; client receives extracted fields only.
- File validation: MIME allowlist, size, magic-byte check server-side.

### 3.5 Feature 4 — GST / ITC

```text
expense_gst_details (expense_id primary key, company_id,
                     gst_bill_available bool, supplier_gstin, recipient_gstin,
                     supplier_name, invoice_number, invoice_date,
                     taxable_value, cgst, sgst, igst, cess, total_invoice_value,
                     itc_status pending_review|potentially_eligible|ineligible|claimed,
                     itc_review_remarks, reviewed_by, reviewer_role_snapshot,
                     reviewed_at, claim_reference)
```

- Validation in a DB function + RPC: GSTIN regex **and checksum**, tax math
  (`taxable + cgst + sgst + igst + cess = total`), CGST/SGST vs IGST exclusivity,
  invoice-date sanity.
- `itc_status` defaults to `pending_review`; only `accounts` / `company_owner` may review.
- Report: view `v_company_gst_monthly` (company, month, vendor, GSTIN, taxable, tax split,
  invoice total, missing-GST flags, ITC status/reviewer) + filters in UI.

### 3.6 Feature 5 — wallet

```text
employee_wallets      (id, company_id, employee_id unique, opening_balance,
                       balance, updated_at)
advance_requests      (id, company_id, employee_id, amount, reason, status,
                       approval_request_id, disbursed_at, disbursed_by, notes)
wallet_transactions   (id, company_id, wallet_id, employee_id, type, direction,
                       amount, expense_id, advance_request_id, approval_request_id,
                       reference, status posted|reversed, reverses_id,
                       idempotency_key unique, created_by, created_at, notes)
```

- Ledger is append-only. Corrections are reversal + new entry; no UPDATE of posted rows.
- Balance updates happen inside a transaction with `SELECT ... FOR UPDATE` on the wallet row.
- Provisional deduction recorded with `status='provisional'`; finalized only when the linked
  approval request reaches final approval; released on rejection/withdrawal (reversal entry).
- Idempotency: unique `idempotency_key` derived from `(type, expense_id, approval_request_id)`.
- RPCs: `request_advance`, `review_advance`, `record_disbursement`, `post_expense_adjustment`,
  `finalize_adjustment`, `reverse_adjustment`, `refund_advance`, `manual_correction` (owner/admin),
  `wallet_statement`.

### 3.7 Feature 6 — accounting export

```text
accounting_mappings (id, company_id, mapping_type category|employee|cost_centre|
                      gst_ledger|advance|reimbursement, source_key, ledger_name,
                      cost_centre, gst_ledger, active, unique(company_id, mapping_type, source_key))
export_jobs         (id, company_id, export_type, format csv|xlsx|tally_xml|zoho_csv,
                      filters jsonb, status queued|running|done|failed, record_count,
                      total_amount, tax_breakdown jsonb, error, created_by, created_at, completed_at)
export_items        (id, export_id, source_table, source_id, amount, tax_breakdown jsonb,
                      previously_exported bool)
```

- Generation runs in a server-side Edge Function so mappings, large datasets, and
  credentials stay off the client. CSV/XLSX can fall back to client generation if
  the function is unavailable, but export history still records server-side.
- Preview endpoint returns record count, totals, tax breakdown, missing mappings,
  validation errors, and duplicate-export warnings before the job is created.
- Tally adapter is version-specific; compatibility is **unverified** until tested against
  the target Tally Prime version with a sample import.

### 3.8 Feature 7 — notifications

```text
notification_settings   (company_id, event_key, whatsapp_enabled, email_enabled,
                         in_app_enabled, primary key (company_id, event_key))
notification_templates  (id, company_id null=platform, event_key, channel,
                         language, provider_template_name, body_preview, approved)
notification_consents   (user_id, company_id, channel whatsapp, opted_in,
                         opted_in_at, source, primary key (user_id, company_id, channel))
notification_log        (id, company_id, user_id, event_key, channel,
                         recipient_masked, provider_message_id, status queued|sent|
                         delivered|read|failed, failure_reason, attempts,
                         idempotency_key unique, payload_ref, created_at, updated_at)
in_app_notifications    (id, company_id, user_id, title, body, link, read_at, created_at)
```

- Events: leave approved/rejected, expense returned/approved, reimbursement paid,
  salary slip available, advance approved/disbursed, order confirmed, delivery status changed.
- Provider adapter in Edge Function `whatsapp-send`; webhook `whatsapp-status` updates logs.
- Test mode: no live send unless `company.notifications_live` + provider config are set.
- Salary slips: short-lived signed URL or one-time token RPC; never a public URL.
- On failure: in-app notification + logged failure; controlled retry with backoff and dedupe key.

### 3.9 Audit

Reuse `audit_logs` with a consistent shape (`actor_id`, `company_id`, `action`,
`entity_table`, `entity_id`, `before jsonb`, `after jsonb`, `at`). Write from RPCs only.
Cover: approval transitions, expense edits, wallet transactions, GPS exceptions,
GST reviews, exports, integration config, notification sends, permission changes.

---

## 4. Backend / API design

| Area | Endpoint | Notes |
|---|---|---|
| Approvals | RPCs above | All authorization server-side; direct table writes revoked |
| GPS | RPCs above | Location validation server-side against `company_locations` |
| OCR | Edge Function `ocr-receipt` | Provider adapter; credentials in Supabase secrets |
| GST | RPC + DB function | Validation + ITC transitions |
| Wallet | RPCs above | Transactional, idempotent |
| Export | Edge Function `accounting-export` | Preview + generate; history in DB |
| WhatsApp | Edge Functions `whatsapp-send`, `whatsapp-status` | Provider adapter + webhook + retry |
| Notifications | DB triggers/RPC calls | Server-originated; client never creates notification rows directly |

Background jobs:
- `whatsapp-retry` (scheduled), `export-cleanup`, `pending-verification-sync` only if server-side sync is needed.
- Prefer Supabase Cron / `pg_cron` if available on the plan; otherwise Edge Function scheduled invocations.

---

## 5. Security model

1. **Company isolation:** `company_id` on every row; RLS policy compares against active
   membership; RPCs re-check; never trust client filters.
2. **RBAC:** add `team_lead` and `accounts`; every sensitive RPC checks role + level + company.
3. **Approval integrity:** self-approval blocked; level skipping blocked; reject/return remarks required;
   revision creates a new approval request instead of mutating an approved record.
4. **Financial integrity:** wallet writes transactional + idempotent; ledger append-only;
   payment records idempotent; no client-side balance updates.
5. **Document security:** private buckets, signed short-lived URLs, company-scoped policies,
   server-side MIME/size validation, OCR keys server-only.
6. **Subscription:** extend existing write-guard functions to every new operational table;
   expired companies can read/export but not create/approve/pay (matches current policy).
7. **Audit:** all state-changing RPCs append to `audit_logs`.
8. **Rate limiting:** Edge Functions per-user/per-company quotas; DB statement timeout;
   export and OCR job caps.

---

## 6. Migration and data safety

1. Obtain a **schema-only dump + RPC definitions** from the live project before writing migrations.
2. Take a verified full backup (schema + data) before any DDL.
3. Add migrations as ordered, idempotent files under `sql/migrations/`:
   `0001_roles.sql`, `0002_approvals.sql`, `0003_gps.sql`, `0004_ocr.sql`,
   `0005_gst_itc.sql`, `0006_wallet.sql`, `0007_exports.sql`, `0008_notifications.sql`.
4. Additive only: new tables/columns; no drops; default-safe for existing rows.
5. Feature flags default **off** until each phase's tests pass.
6. Never run destructive SQL against production from this workspace; the user applies migrations
   and provides evidence.

---

## 7. Phased delivery

| Phase | Deliverable | Depends on | Exit criteria |
|---|---|---|---|
| A | This plan + schema dump review | DB schema access | Plan approved; unknowns resolved |
| B | Multi-level approvals (Expenses + Leave) | A | Sequence, amount limits, rejection/return, reapproval, self-approval and bypass tests pass |
| C | GPS geofencing + beat plan | B (roles), map decision | Geofence/outside/denied/poor-accuracy/offline/exceptions tests pass |
| D | OCR scanning | B, provider key | Extraction, correction, dedupe, PDF, unauthorized-access tests pass |
| E | GST/ITC | B | GSTIN/tax/reconciliation/ITC tests pass |
| F | Wallet | B + E (GST not strictly required) | Advance→disbursement→provisional→final/reversal, idempotency tests pass |
| G | Accounting export | E, F | CSV/XLSX/Tally/Zoho outputs validated against samples; duplicate detection works |
| H | WhatsApp | B + F (slip links) | Test-mode, consent, template, retry, dedupe, fallback tests pass |
| I | Security validation + UI polish | all | Isolation, IDOR/BOLA, privilege escalation, approval bypass, export/notification audit |

Each phase: migration draft → RPC/Edge Function → UI → tests → report. No phase is
marked complete while external configuration is pending.

---

## 8. Decisions and blockers

**Resolved 2026-12-11:**

1. **Database access** — local-first for now. Migrations are written and tested locally;
   the user provides GitHub and Supabase access next session to apply and verify them.
2. **Role model** — fully configurable per company (`company_roles`), seeded with the
   requested nine-level hierarchy plus Owner. See §3.1.
3. **Scope** — all seven features, delivered strictly phase by phase (their own rule:
   complete and test each phase before the next).

**Still open (needed before the relevant phase):**

4. **OCR provider** — Mindee/Veryfi, Google Document AI, AWS Textract, or Azure Document
   Intelligence. Requires a server-side key and per-page cost approval before Phase D.
5. **WhatsApp provider** — Meta Cloud API directly or a BSP (Twilio, 360dialog, Gupshup,
   Interakt). Requires Meta Business verification, a phone number, and template approval
   before Phase H. Test mode is built first.
6. **Map provider** — Leaflet + OpenStreetMap (free, no key) vs Google Maps (key, billing)
   before Phase C.
7. **Tally version** (e.g. Tally Prime 4.x/5.x) plus a sample import the user validates;
   **Zoho Books region** (in./com./eu) and import format (CSV vs API) before Phase G.
8. **Continuous tracking policy** — legal/privacy sign-off and default-off confirmation.
   Visit check-ins are not blocked by this; continuous tracking can ship later.

---

## 9. Current known risks

- No live schema or RPC source in the repo → every migration must be reconciled first.
- `privacy.html` is effectively empty (0 non-blank lines found); privacy publication is already pending.
- Locked registration/email/approval workflow must not be touched; new approval work applies to
  **Expenses and Leave only**.
- One-file frontend will grow substantially; recommend extracting new modules into separate JS files
  served alongside `index.html` in a later phase (deployment-affecting, needs approval).
- No automated test harness exists; each phase needs a test plan and repeatable fixtures.
- External services (OCR/WhatsApp/Tally/Zoho) cannot be claimed working until configured and tested.

---

## 10. Recommended first implementation slice

**Phase B — Multi-level approval workflow**, because:
- No external credentials required.
- It is foundational for wallet adjustments and notification events.
- It changes only Expense and Leave, leaving the locked registration flow untouched.

Phase B deliverables: configurable roles migration, approval tables/RPCs,
workflow settings UI, status timeline on Expenses/Leave, approval inbox, and a
test script covering all Phase-6 approval cases.

---

## 11. Phase B status (2026-12-11)

**Backend drafted and validated locally. Not applied to Supabase; no production data touched.**

| File | Purpose |
|---|---|
| `sql/migrations/0001_company_roles.sql` | Configurable roles, permissions, rank, seeding, legacy mapping, RLS |
| `sql/migrations/0002_approval_workflow.sql` | Workflows, levels, requests, history, payments, RPCs, views, RLS |
| `tests/sql/phase-b-pglite.mjs` | PGlite harness: migrations + end-to-end approval/payment tests |
| `tests/sql/README.md` | How to run the harness |

Validated against PostgreSQL (PGlite):

- Both migrations apply cleanly; 10 default roles seeded; legacy role → role_id mapping works.
- Expense flow: submit → manager → admin → approved; leave flow end-to-end.
- Self-approval blocked; lower-ranked role cannot approve a higher level; higher-ranked
  role can cover a lower level; duplicate approver on one request blocked.
- Rejection/return require remarks; return → resubmit works.
- Modifying an approved expense bumps revision and re-enters approval.
- Payment is idempotent and sets `payment_status = paid`; overpayment is rejected.
- Approval history and `v_pending_approvals` verified.

**Not done yet (must not be claimed as working):**

1. Apply 0001 + 0002 to Supabase and verify RLS/RPC behavior with real JWTs.
2. Phase B frontend: workflow settings UI, submit/review wiring, status timeline,
   approval inbox, payment recording.
3. Live tests with real Employee/Manager/Admin accounts.
4. Extend the subscription write guard to the new tables.

**Note on a bug found and fixed during validation:** the approver check originally used
`approver_user_id = uid OR role_id = member_role`; when the user column was NULL the whole
expression was NULL and the guard did not fire. It now uses explicit `coalesce(..., false)`
branches plus rank-based escalation and a duplicate-approver guard.
