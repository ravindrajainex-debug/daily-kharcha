# Daily Kharcha — Project Session & Architecture
**Checkpoint:** 05 December 2026 | **Purpose:** Developer / AI handover

This is a session-derived architecture and progress record, not a fresh repository or production audit. Verify implementation against GitHub and Supabase before making changes.

## 1. Project identity
- Product: Daily Kharcha, multi-company employee and business management web application.
- Production domain: https://www.dailykharcha.in/
- GitHub: https://github.com/ravindrajainex-debug/daily-kharcha
- Production branch: main. Latest known testing branch: registration-approval-login-gate.
- PR #20: https://github.com/ravindrajainex-debug/daily-kharcha/pull/20 — last known unmerged; verify current status.
- Latest known approved workflow commit: 6b0b7eb12fc83d885c1071ec595f5fed68a6e286.
- Hosting: Vercel; backend: Supabase PostgreSQL, Auth, Storage, RPC and Edge Functions.
- Supabase project reference: hgohkyzjlqpmzruxymqu.

## 2. Architecture
Browser (HTML/CSS/JavaScript, main entry index.html) → Vercel HTTPS → Supabase Auth session → PostgreSQL API / RPC with RLS → company-scoped data. Private Storage handles receipts, PO files and sample images. Edge Functions handle employee invitation and approval email delivery through Resend. Exact frontend dependencies and deployment settings require repository verification.

## 3. Roles and tenant isolation
Founder platform administrator; company_owner; company_admin; hr_admin; manager; employee. Company memberships link users to companies, with invited/active/disabled statuses. Active account and company membership checks must be enforced server-side, not only in the UI. Company owners manage their own company; employees access permitted own records. Founder has platform-level administrative authority. Test companies include TESLA and DEMO TECHNOLOGIES. Avoid exposing test account credentials or personal identifiers.

## 4. Functional modules
| Module | Features / known state |
|---|---|
| Expenses | Entry, approval/rejection/resubmission, edit/delete, CSV/PDF, receipts |
| Attendance | Punch in/out, optional location consent, summary; automatic refresh and working-hour rules pending |
| Leave | Requests, approval/rejection, balances, weekly-off/holiday deduction setting |
| Salary | Draft, bulk preparation, approval, A4 salary slip |
| Assigned Assets | Issue/return, duplicate serial protection; formerly Accessories |
| Samples | Employee submission, approval, return request/confirmation, exports |
| Orders Received | PO details, approval/rejection, delivery status, CSV/PDF |
| Sales & Incentive | Monthly/yearly/all views, percentage/fixed rate, visibility control |
| Company Administration | Employee invitations, role and membership approval, company settings |
| Founder Administration | Company approval, account suspension, trial extension |
| About / Privacy / Support | About content partly updated; privacy publication and translations pending |

## 5. Database inventory
Latest CMD screenshot confirmed RLS enabled and policies present on all 20 public tables. Policy counts below are from that screenshot.

| Table | Policies |
|---|---:|
| attendance_records | 4 |
| audit_logs | 2 |
| billing_payments | 2 |
| billing_plans | 1 |
| companies | 6 |
| company_attendance_settings | 4 |
| company_holidays | 5 |
| company_memberships | 5 |
| company_orders_received | 3 |
| company_subscriptions | 2 |
| company_trial_extension_audit | 2 |
| employee_accessory_issues | 4 |
| employee_incentive_rates | 2 |
| employee_invitations | 4 |
| employee_leave_requests | 4 |
| employee_sample_issues | 5 |
| expenses | 5 |
| profiles | 3 |
| salary_slips | 7 |
| user_access_events | 2 |

Company ID is the principal tenant key for operational tables; employee_id or user_id identifies the relevant employee. Exact columns, foreign keys, indexes and constraints must be exported from the database; this is not executable DDL.

## 6. RPC and security design
Reviewed public SECURITY DEFINER RPCs (17 signatures): accept_employee_invitation; admin_edit_company_order; advance_company_order; approve_company_application; confirm_sample_return; founder_extend_company_trial; my_company_entitlement; prepare_bulk_salary_drafts; request_sample_return; review_company_expense; review_company_order; review_employee_membership; sample_company_employee_names; set_employee_incentive_rate (two overloads); set_employee_incentive_visibility; update_order_delivery_status.
Private helpers include is_platform_admin and has_active_company_role. Reviewed functions had empty search paths and no anonymous execute grants in prior checks. Runtime negative tests shown in CMD blocked unauthorized order edit/advance/approval/delivery, sample confirmation/return, expense approval and wrong-email invitation acceptance. Membership approval returned not found or not authorized; ensure a valid pending fixture for definitive coverage. Do not treat code review as exhaustive runtime verification.
Known review items: admin_edit_company_order may distinguish missing and unauthorized IDs; approve_company_application lacks an explicit verified-owner-email guard in the reviewed function. Check other backend enforcement and obtain user approval before changing locked workflows.

## 7. LOCKED registration and email workflow
User explicitly approved and locked employee and company registration, email verification and approval behavior. Do not modify without explicit permission.
- Employee invitation link selects invitation; email must match verified signed-in account. Acceptance creates invited membership, not active access. Authorized owner/admin or founder approves; then employee can log in. Approval notification email sent. Company admin cannot approve another company admin.
- Company signup → email verification → pending application → founder approval → active owner membership → login. Pending registration must not automatically open dashboard.
- Actual preview employee and company signup/approval/login tests were reported successful. Latest PR still requires production verification; actual v2 invitation email link delivery needs confirmation.
- Edge Functions: employee-invitation-email and employee-approval-email, last known v2, JWT verification enabled. Resend sender noreply@notify.dailykharcha.in; SMTP smtp.resend.com port 587. Password recovery email received and login verified. Do not change working SMTP settings. Never store API keys, database passwords or service-role keys in this handover.

## 8. Trial and company policies
Three-month free trial; payment gateway and future company structure deferred by user. Trial expiry allows login, old record viewing and PDF/Excel export; blocks new entries, edits/deletes and approvals. Founder can extend trial with audit. Prior session reported guards on 11 operational tables and successful expired-company write tests. Weekly off: Sunday plus second/fourth Saturday. Leave allowances: casual 12, sick 6, earned 15; verify per-company settings.

## 9. Storage architecture and latest checkpoint
| Bucket | Private | Limit | Existing objects |
|---|---|---:|---:|
| expense-receipts | Yes | 5 MiB | 3 |
| order-po-files | Yes | 10 MiB | 0 |
| sample-images | Yes | 5 MiB | 2 |
Storage.objects RLS enabled; 13 policies observed, including active_account_file_guard, expense_receipts_delete/read/slot_limit/upload, order_po_read/upload, sample_images_employee_upload/read/upload, subscription_storage_delete/insert/update. Policy names alone do not prove correct access enforcement.
**Resume exactly at Step 2P — anonymous storage metadata access test.** User has not yet supplied its result. Run in existing psql session:
```sql
BEGIN READ ONLY;
SET LOCAL ROLE anon;
SELECT current_user AS tested_role;
SELECT 'Expense Receipts' AS module, COUNT(*) AS unauthorized_files FROM storage.objects WHERE bucket_id='expense-receipts'
UNION ALL SELECT 'Order PO Files', COUNT(*) FROM storage.objects WHERE bucket_id='order-po-files'
UNION ALL SELECT 'Sample Images', COUNT(*) FROM storage.objects WHERE bucket_id='sample-images';
ROLLBACK;
```
Expected zero visible rows or permission denied. Empty PO bucket cannot prove isolation. Next verify authenticated cross-company and same-company file access, actual authorized/unauthorized downloads and uploads via Storage API, and inactive/expired restrictions. Use safe test fixtures and clean up. SQL metadata tests are not actual file download tests.

## 10. Testing evidence and limitations
- CMD PostgreSQL 17.11 psql and pg_dump available from extracted Windows binaries; SSL session pooler connection successful. Use existing postgres=> prompt for SQL. Never paste passwords into chat.
- Public RLS: 20/20 enabled, none without policies (latest screenshot).
- Employee privacy: eight module queries returned zero unauthorized rows; baseline other-employee records totaled 50 (5 expenses, 5 attendance, 10 salary, 4 leave, 13 assets, 5 samples, 6 orders, 2 incentives).
- Cross-company tests showed zero unauthorized reads and blocked update/delete/insert attempts for tested directions. Six modules had records in only one company; reverse-direction read/update/delete tests need fixtures.
- Storage: 3 private buckets, 13 policies, 5 objects; runtime testing pending.
- Earlier session reports suspension and trial expiry tests passed; verify recorded evidence before final sign-off.
- Prior security advisor: 0 errors, 17 authenticated SECURITY DEFINER warnings and leaked password protection warning. Leaked password protection deferred due to plan availability; verify current advisor and plan. No claim of complete security clearance.

## 11. Pending work in order
1. Finish storage runtime tests and remaining privacy/RPC coverage, including rejected/inactive employee access and reverse-direction fixtures.
2. Final security audit: RLS, RPC authorization, storage, Auth, HTTP headers/CSP, 404 route, production configuration.
3. Verify fresh database backup and restore readiness; prior local pg_dump reported but current backup not independently verified. Export database schema/data, migrations, Edge Functions and private storage separately. Do not expose secrets.
4. Verify PR #20 status, preview tests, user approval and merge to main; confirm Vercel production deployment.
5. Live verification at www.dailykharcha.in: registration, approvals, email, password recovery, all role access, exports and file handling. Review temporary preview redirect URLs only with permission.
6. Remaining UI/product work: six-language translation (English, Hindi, Marathi, Gujarati, Kannada, Urdu), DD-MM-YYYY throughout UI and Excel, PDF browser header/footer removal, receipt filename, attendance automatic summary and working-hour rules, Privacy Policy publication.
7. Final completion report with evidence and unresolved risks. Do not mark pending items complete without actual verification.

## 12. Product requirements and handover rules
Expense PDF filename example: Daily_Kharcha_TESLA_JOHN_POUL_December_2026.pdf. Privacy operator: individual, Daily Kharcha technologies, admin@dailykharcha.in, Mulund Mumbai – 80; retention policy undecided. User wants one task at a time, no repeated completed tests, and prefers batch CMD checks where practical. Keep production and testing branches separate. Use transactions and ROLLBACK for SQL mutation tests; never alter real data unnecessarily. No changes to locked registration/email settings without approval. Verify live state before deployment.

## 13. Source archive links
- Main: https://github.com/ravindrajainex-debug/daily-kharcha/archive/refs/heads/main.zip
- Testing: https://github.com/ravindrajainex-debug/daily-kharcha/archive/refs/heads/registration-approval-login-gate.zip
These are known repository links, not independently downloaded archives. This session file contains no actual source code, database dump, storage objects or credentials.
