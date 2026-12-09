# LIC-01 final database integration at migration259

Base: `2eae4106209dca428a2a4a9c1a22ed97c71dcaef` (reviewed published PR309).
Migration259 uses the exact source-reviewed license SQL bytes from
`60259f663489e0b1e1fa69c40ca7549ec7059b9d`, under the coordinated final filename
`259_location_licenses.sql`. All existing001–258 migrations remain unchanged.
This is the database/test slice; the Lead composes license web/worker routes,
contracts and release records separately on the same candidate.

The new license tables explicitly participate in complete customer archives,
including confirmed and draft-renewal records, immutable history, reading
candidates, reminder occasions and delivery outcomes. Worker lease `token` and
`principal` values are excluded before capture. Retained original bytes remain
covered by the existing private document catalog. Each table has the established
SELECT-only, exact-tenant export-reader policy; raw app/worker table access stays
denied. No unknown-table or unknown-column coverage guard is relaxed.

Reminder scheduling takes its location's `FOR KEY SHARE` lock before any inbox
advisory lock. The earlier original-scheduler regression reproduced an actual
PostgreSQL location/inbox deadlock; this final composition retains that reviewed
fix and reruns the canonical first-PNC/reminder concurrency regression.

The exact worker-capability inventory adds only eight named license commands.
All existing snapshot RPC overload, argument, owner, SECURITY DEFINER, fixed
search-path and role/PUBLIC ACL assertions from PR309 remain intact.

## Actual final checks

Node24.21.0, pnpm12.3.4, PostgreSQL18.6, a private loopback task cluster and
separate disposable databases. Frozen offline install and dependency builds
passed. Every temporary file uses a task-owned workspace `TMPDIR`; no shared
`/tmp` capacity or private customer source is needed.

```sh
pnpm exec vitest run --config vitest.integration.config.ts --no-file-parallelism \
  tests/integration/licenses.test.ts \
  tests/integration/license-export-lock-order.test.ts \
  tests/integration/evidence-queue.test.ts \
  tests/integration/customer-export.test.ts \
  tests/integration/unscheduled-cancellation-notes.test.ts \
  tests/integration/bm015-timekeeping-foundation.test.ts \
  tests/integration/resource-context-after-wait.test.ts \
  tests/integration/customer-budgets.test.ts \
  tests/integration/accountant-resource-scope.test.ts \
  tests/integration/customer-export-binding.test.ts \
  tests/integration/customer-export-authority.test.ts \
  tests/integration/notification-location-lock-order.test.ts
```

**153/153 passed across12 files in32.71seconds.** Clean001–259 migrations applied;
no test was skipped or retried in this final run. The run includes all16 original
license cases, two dedicated license archive/concurrency cases, both snapshot RPC
signatures and the retained256/257/258 budget/export/cancellation regressions.

The license archive test observes actual snapshot chunks for all six tables,
checks exact license number/renewal instructions/history/original references,
excludes another customer's marker, removes live reading/delivery lease
capabilities and service bindings, and verifies all six reader policies and raw
app/worker refusals. The concurrency test observes canonical location blocking
before any inbox advisory lock, then both acknowledged financial/reminder effects.

Scoped ESLint, database TypeScript, explicit TypeScript coverage of the original
license/new license/archive-security integration files and diff checks passed. Lead must add the two new license integration files to the
maintained repair-test inventory when composing the final application candidate.

No live Haiku/email/push/SMS provider call, browser run, full hosted check,
staging or production deployment is claimed by these database checks. Those
remain separate release gates. SMS remains the separate third plan phase.

## Retention and rollback

Retain all additive schema, original documents, license history, financial facts,
notification outcomes and archive attempts. Application rollback keeps259 and
uses a compatible retained migration inventory; no database downgrade or
historical deletion. Later schema corrections use reviewed restore-forward work.
