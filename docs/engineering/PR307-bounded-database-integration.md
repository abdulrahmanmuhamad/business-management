# PR307 bounded database composition

Base: `23dc0e80552c9cd6ddb4072b36386703cfab0204`.

This composes the independently source-reviewed migration256
`4aff83c8bbfbff447c03482eef04cf283cd2cd3c` and migration257
`4e0ed8910488cc702b15856d4aedc741cf6783f5` corrections. The SQL files retain
those exact reviewed bytes. Migrations001–255 remain unchanged.

The generic reserve/consume/finish/export-lease commands preserve their original
customer and actor after lock waits. Archive capture checks logical payload bytes
before each row insert, includes immutable original-file sizes, and refuses an
over-cap capture atomically. Original-receipt recovery shares normal queue
admission and never charges the receipt twice. The existing configured worker
cap is passed to the narrow new RPC; public HTTP shapes remain unchanged.

The security test inventories exactly both snapshot signatures:
`customer_export_snapshot(uuid,uuid)` and
`customer_export_snapshot(uuid,uuid,bigint)`. It checks exact parameter names,
NOLOGIN bootstrap ownership, SECURITY DEFINER, fixed `pg_catalog` search path,
worker execution and explicit application/bootstrap-executor/PUBLIC refusal.
The complete worker inventory still rejects additional capabilities or overloads;
raw worker table ACL and exact tenant-reader RLS assertions remain intact.

## Executed evidence

Private loopback PostgreSQL18.6, Node24.21.0 and pnpm12.3.4. Frozen offline install,
clean test migrations001–257, no provider or live deployment activity.

```sh
pnpm exec vitest run --config vitest.integration.config.ts --no-file-parallelism \
  tests/integration/evidence-queue.test.ts \
  tests/integration/resource-context-after-wait.test.ts \
  tests/integration/customer-budgets.test.ts \
  tests/integration/accountant-resource-scope.test.ts \
  tests/integration/customer-export.test.ts \
  tests/integration/customer-export-binding.test.ts \
  tests/integration/customer-export-authority.test.ts \
  tests/integration/notification-location-lock-order.test.ts
```

**99/99 cases passed across eight files**, 28.28seconds. This includes actual
held-lock rebinding, rollback of over-cap materialization, old/new snapshot RPCs,
receipt recovery at the queue limit and the existing shared transfer/financial
notification concurrency cases. Scoped ESLint and maintained repair-test
TypeScript passed. Database and worker package typechecks passed. Five unchanged
HTTP contract/budget unit files passed45/45 cases in2.90seconds. Diff checks passed.

Hosted full current-head checks, browser/default build, merged-candidate CI and
staging are separate required gates. This composition does not close the broader
paid-launch program. Retain additive schema/attempts/receipts on application
rollback; no database downgrade or historical deletion. No SMS work.
