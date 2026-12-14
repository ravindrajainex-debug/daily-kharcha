# Daily Kharcha — Test Account Matrix

**Purpose:** two accounts per role for staging verification of the role engine.
**Never seed these into production.** `tools/seed-test-users.mjs` refuses the
production project reference unless `--allow-production` is passed explicitly.

Passwords are generated at seed time and written only to a local CSV
(`test-accounts-*.csv`, git-ignored). They are not stored in this repository.

## Organizations

| Organization | Code | Purpose |
|---|---|---|
| Acme Test A | `QAA` | Full role coverage and scope boundaries |
| Beta Test B | `QAB` | Cross-tenant denial and organization switching |

## Organization A — 18 accounts

| # | Role (membership text) | Email | Expected access |
|---|---|---|---|
| 1–2 | `company_owner` | `qa.company_owner.1@qa.dailykharcha.test`, `.2@…` | Everything in Org A; role management; cannot create platform roles |
| 3–4 | `company_admin` | `qa.company_admin.1@…`, `.2@…` | Company admin, employees, approvals, role management; no platform console |
| 5–6 | `hr_admin` | `qa.hr_admin.1@…`, `.2@…` | Employees, invitations, leave approvals; no salary or role management |
| 7–8 | `finance_admin` | `qa.finance_admin.1@…`, `.2@…` | Finance, salary, expense approval/rejection, ITC; no employee administration |
| 9–10 | `department_head` | `qa.department_head.1@…`, `.2@…` | Employees and approvals **within own department only** |
| 11–12 | `manager` | `qa.manager.1@…`, `.2@…` | Team employees and approvals **within own team only** |
| 13–14 | `team_leader` | `qa.team_leader.1@…`, `.2@…` | Team view and first-level approvals; no employee administration |
| 15–16 | `employee` | `qa.employee.1@…`, `.2@…` | Own expenses, attendance, leave, profile; no directory |
| 17–18 | `viewer` | `qa.viewer.1@…`, `.2@…` | Read-only organization view; no writes, no approvals |

## Organization B — 6 accounts

| # | Role | Email | Expected access |
|---|---|---|---|
| 19–20 | `company_admin` | `qa.b.company_admin.1@…`, `.2@…` | Org B administration only |
| 21–22 | `finance_admin` | `qa.b.finance_admin.1@…`, `.2@…` | Org B finance only |
| 23–24 | `employee` | `qa.b.employee.1@…`, `.2@…` | Own records in Org B only |

## Platform roles — 12 accounts

Test accounts live in Org A so they also exercise organization isolation.

| # | Platform role (`profiles.platform_role`) | Email | Expected access |
|---|---|---|---|
| 25–26 | `super_admin` | `qa.platform.super_admin.1@…`, `.2@…` | All platform permissions except global platform settings |
| 27–28 | `platform_admin` | `qa.platform.platform_admin.1@…`, `.2@…` | Company onboarding/status, modules, subscriptions, audit |
| 29–30 | `customer_support` | `qa.platform.customer_support.1@…`, `.2@…` | Company metadata view only; no founder console |
| 31–32 | `security_auditor` | `qa.platform.security_auditor.1@…`, `.2@…` | Company view and platform audit; no writes |
| 33–34 | `developer` | `qa.platform.developer.1@…`, `.2@…` | Platform settings only; **no company data, no founder console** |
| 35–36 | `finance_admin` | `qa.platform.finance_admin.1@…`, `.2@…` | Company view and subscription management; no founder console |

**Platform owner is not seeded.** The existing founder account remains the only
owner; a second owner should be created manually in staging if needed.

## Login and check table

| What to check | Owner / Company Admin | HR Admin | Finance Admin | Department Head | Manager | Team Leader | Employee | Viewer |
|---|---|---|---|---|---|---|---|---|
| Login and organization chooser | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Dashboard modules | all | all | finance set | dept set | team set | team set | own set | read-only |
| Company Dashboard tab | ✓ | ✓ | — | — | — | — | — | — |
| Organization tab | ✓ | ✓ | — | own dept (after H2) | — | — | — | — |
| Roles & permissions | ✓ | — | — | — | — | — | — | — |
| Employee directory | all | all | view | own dept (after H2) | own team (after H1) | own team (after H1) | self only (after M1) | read-only (decision) |
| Approve expense / leave | ✓ | ✓ | ✓ | own dept (after H1) | own team (after H1) | own team (after H1) | — | — |
| Salary editor | ✓ | ✓ | ✓ | — | — | — | — | — |
| Platform Admin tab | — | — | — | — | — | — | — | — |
| Founder Owner Admin tab | owner only | — | — | — | — | — | — | — |

Platform accounts: none should see the Founder Owner Admin tab; only
`super_admin`/`platform_admin` should see Platform Admin after C3.

## Immediate UI checks without accounts

The local preview needs no database. Start the server in the project folder and
open:

```
http://127.0.0.1:8765/?preview=<role>&tab=organization
http://127.0.0.1:8765/?preview=founder&tab=platform
```

| Role | Preview URL |
|---|---|
| Company Owner | `?preview=company_owner&tab=organization` |
| Company Admin | `?preview=company_admin&tab=organization` |
| HR Admin | `?preview=hr_admin&tab=organization` |
| Finance Admin | `?preview=finance_admin&tab=organization` |
| Department Head | `?preview=department_head&tab=organization` |
| Manager | `?preview=manager&tab=organization` |
| Team Leader | `?preview=team_leader&tab=organization` |
| Employee | `?preview=employee&tab=organization` |
| Viewer | `?preview=viewer&tab=organization` |
| Founder | `?preview=founder&tab=platform` |

## Seeding procedure

1. Apply migrations `0001`–`0005` to **staging** and verify `company_roles` exists.
2. Set staging environment variables in the shell only:
   `STAGING_SUPABASE_URL`, `STAGING_SUPABASE_SERVICE_ROLE_KEY`.
3. Run `node tools/seed-test-users.mjs`.
4. Open `test-accounts-<ref>.csv` locally for the generated passwords.
5. Run the security matrix in `docs/AUDIT-MIGRATIONS-SECURITY-2026-12-14.md` §6.
6. Delete the accounts and CSV when the sprint ends.

Expected result: 36 users, 2 organizations, 18 Organization A memberships, 6
Organization B memberships, 12 platform roles, departments and teams for scope
tests.
