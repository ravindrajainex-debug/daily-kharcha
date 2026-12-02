# Unified subscription release
Use company_subscriptions as the sole entitlement source. Do not install free-trial-extension.sql or free-trial-write-control.sql from the divergent 3276a60 history alongside this implementation.
## Before activation
- Confirm existing-company grandfathering and approval dates; no automatic expiry activation until approved.
- Inspect actual database for existing subscription objects and reconcile rather than blindly rerun CREATE statements.
- Keep Razorpay disabled until provider verification is implemented and tested.
## Isolated test order
1. subscription-foundation.sql
2. founder-trial-extension.sql
3. company-entitlement-status.sql
4. payment-renewal.sql (no provider activation)
5. subscription-write-guard.sql
6. subscription-storage-guard.sql
7. subscription-expiry-tests.sql and founder-trial-permission-tests.sql
## Release gates
- Verify owner and founder permissions with authenticated roles; anonymous and unrelated users denied.
- Verify membership invitation acceptance and privileged RPC paths, storage access and receipt slot policy.
- Verify existing company access, timezone boundaries, concurrent renewal and extension, read/export after expiry.
- Verify browser panel integration and error handling; enable founder extension only after tests.
- Back up production, review migration and rollback, and confirm deployment readiness before enabling guards.
No production deployment or runtime test is implied by this checklist.
