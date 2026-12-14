# SQL migration tests

Local behavior check for the SQL migrations. Uses PGlite (PostgreSQL compiled to
WebAssembly) with stubbed `auth`/`companies`/`expenses`/`leave` tables. It does
**not** touch Supabase and does not prove live RLS behavior.

## Run

```powershell
cd D:\Claude_Code\Projects\daily-kharcha\tests\sql
npm init -y
npm i @electric-sql/pglite
node phase-b-pglite.mjs
```

Expected final line: `ALL CHECKS PASSED`.

Other harnesses:

- `phase-mt-0003-pglite.mjs` — platform tenancy, permissions, company creation,
  admin invitation/acceptance, status changes, module toggles, audit.
- `phase-mt-0004-pglite.mjs` — departments/designations/teams/employees, CSV
  import, reporting hierarchy, cross-company write/read denial.
- `phase-mt-0005-pglite.mjs` — role engine v2: platform roles, organization
  role taxonomy, scoped permissions, multi-organization session RPCs, role
  management/rank guards, platform role assignment, cross-company denial.


## What phase-b-pglite.mjs covers

- 0001 + 0002 apply cleanly.
- 10 default roles seeded per company; legacy role → role_id mapping.
- Expense workflow: submit → manager level → admin level → approved.
- Self-approval blocked; lower-ranked role cannot approve a higher level;
  higher-ranked role can cover a lower level; duplicate approval blocked.
- Rejection without remarks blocked; return → resubmit works.
- Modifying an approved expense bumps revision and re-enters approval.
- Payment idempotency and final `payment_status = paid`.
- Leave workflow end-to-end.
- Approval history completeness and `v_pending_approvals` view.

Add similar harnesses for later phases (GPS, OCR, GST, wallet, exports,
notifications) before applying their migrations to Supabase.
