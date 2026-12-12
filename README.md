# Daily Kharcha

Company expense, attendance, leave, salary, assets, samples and orders management.
Single-page front end on Vercel, backed by Supabase (Auth, Postgres + RLS, Storage,
RPC, Edge Functions).

## Status (2026-12-11)

- **Enterprise upgrade (7 features):** architecture findings and phased plan in
  `docs/IMPLEMENTATION-PLAN-2026-12-11.md`. Phase B backend (configurable roles +
  multi-level Expense/Leave approvals) is drafted in `sql/migrations/` and tested
  locally with `tests/sql/phase-b-pglite.mjs` (PGlite). **Not applied to Supabase
  yet**; the frontend is not wired to it.
- **Multi-tenant onboarding & org hierarchy:** inspection report and 10-phase plan
  in `docs/MULTITENANT-ONBOARDING-PLAN-2026-12-11.md`. Local implementation:
  `sql/migrations/0003_platform_tenancy.sql` (platform roles, permissions,
  companies lifecycle, module settings, onboarding, admin invitations, audit) and
  `0004_org_structure.sql` (departments, designations, teams, employees, reporting,
  CSV import). Both validated with PGlite. UI in `tenant-admin.js` adds
  **Platform Admin** and **Organization** tabs (demo fixtures + live RPCs).
  **Not applied to Supabase**; Phases 9–10 and live JWT/RLS/storage tests remain.

- **Employee Management / Company Settings** are now separate views inside the
  Company tab; the dashboard cards deep-link to each. Employee Management shows
  the member directory with search and All / Pending approval / Active / Inactive
  filters and keeps the existing approve/reject RPC + notification flow unchanged.
- **Profile photo** is self-service for every employee (account menu, top right).
  **Company logo** can be changed only by a Company Owner or Company Admin and is
  shown company-wide (dashboard banner, Employee Management, Company Settings).
  The Daily Kharcha brand at top left is fixed.
- Both images are resized client-side to 256 px PNG data URLs and stored on
  `profiles.avatar_url` / `companies.logo_url`. Run `sql/company-branding.sql`
  once in Supabase before using them against the live database. The local
  `?preview=...` demo works without it (stored in localStorage).

## Status (2026-12-05)

- Baseline imported from the ChatGPT-built snapshot at
  `D:\Daily kharcha\daily-kharcha-registration-approval-login-gate` (formerly
  `D:\New folder (2)`). The source folder was left untouched.
- Batch 1 repairs applied here. Statically verified only — not deployed, and not
  exercised against Supabase.
- **LOCKED:** employee/company registration, email verification and approval
  flows. See `docs/SESSION-HANDOVER.md` §7. Do not change without explicit
  approval.
- The older duplicate entry files are preserved in `_archive/`.

## Layout

| Path | Purpose |
|---|---|
| `index.html` | Main SPA (HTML + CSS + app JS + translations) |
| `privacy.html` | Privacy page |
| `assets/` | Optimized logo and favicon PNGs |
| `orders-excel-worker.js` | Web Worker for XLSX export (must stay at root) |
| `founder-trial-extension-panel.js` | Dynamically imported founder panel (must stay at root) |
| `billing-dashboard.js` | Prototype module, not wired in |
| `sql/` | Subscription/trial migration drafts (not auto-run) |
| `docs/` | Handover, release order, legal draft, audit log |
| `_archive/` | Pre-takeover duplicates and the original 1.6 MB logo SVG |
| `vercel.json` | Security headers (CSP is Report-Only) |
| `.github/workflows/deploy.yml` | GitHub Pages workflow (Vercel is the production host) |

## Run locally

```powershell
cd D:\Claude_Code\Projects\daily-kharcha
python -m http.server 8765
# open http://127.0.0.1:8765/
```

The page needs network access to the Supabase project and jsDelivr (Supabase JS
and ExcelJS). `vercel.json` headers do not apply to the local Python server.

## Verify a change

```powershell
# Parse the inline app script
$html = Get-Content index.html -Raw
$script = [regex]::Match($html, '(?s)<script>\r?\n(.*?)\r?\n</script>').Groups[1].Value
$script | Set-Content -Encoding utf8 $env:TEMP\dk_app.js
node --check $env:TEMP\dk_app.js
```

There is no automated test suite in this snapshot.

## Rules carried over from the handover

- One task at a time; do not repeat already-completed backend tests.
- Never store API keys, DB passwords or service-role keys in this folder.
- Production and testing branches stay separate.
- Verify live state before deploying; this copy is not production.
