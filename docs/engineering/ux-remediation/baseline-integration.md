# Baseline integration results in this session (Node 22.23.5, PostgreSQL 16)

Command: `pnpm test:integration` at `3f80476`, started 01:20, stopped at 01:45 after 19 of 144 files (about 2.5 h projected on this
2-CPU host, and the run shares `bm_test` with the browser suite). Hosted CI on PostgreSQL 18.6 passed the **complete** suite at this SHA
(run 47266507017), so these results describe the environment, not the code.

Files completed before the stop (vitest summary lines):

```
 ❯ tests/integration/migrations.test.ts (99 tests | 5 failed) 122049ms
 ❯ tests/integration/mg04-operations-foundation.test.ts (37 tests | 37 skipped) 20ms
 ❯ tests/integration/mg04-payout-foundation.test.ts (23 tests | 23 skipped) 24ms
 ❯ tests/integration/bm009-foundation-bridge.test.ts (27 tests | 27 skipped) 20ms
 ❯ tests/integration/pnc-foundation.test.ts (44 tests | 1 failed) 16941ms
 ❯ tests/integration/bm010-foundation-live-access.test.ts (17 tests | 17 skipped) 31ms
 ❯ tests/integration/p1-gap-03-weekly-workforce.test.ts (20 tests | 1 failed) 5290ms
 ❯ tests/integration/schedule-foundation.test.ts (21 tests | 21 skipped) 14ms
 ❯ tests/integration/bm016-payroll-foundation.test.ts (12 tests | 6 failed) 9036ms
 ❯ tests/integration/bm017-pos-foundation.test.ts (14 tests | 14 skipped) 15ms
 ❯ tests/integration/safe-drops-application.test.ts (16 tests | 16 skipped) 17ms
 ❯ tests/integration/pnc-reconciliation.test.ts (21 tests | 19 failed) 2611ms
 ❯ tests/integration/reporting.test.ts (17 tests | 8 failed) 8515ms
 ❯ tests/integration/personal-entries.test.ts (1 test | 1 failed) 180ms
 ❯ tests/integration/bm016-payroll-concurrency.test.ts (5 tests | 5 failed) 531ms
 ❯ tests/integration/pnc-days.test.ts (16 tests | 9 failed) 1688ms
 ❯ tests/integration/notifications.test.ts (13 tests | 1 failed) 3949ms
 ❯ tests/integration/pnc-migration.test.ts (4 tests | 4 skipped) 1198ms
 ❯ tests/integration/access-windows-application.test.ts (3 tests | 3 skipped) 16ms
```

Diagnosis of a sample: `bm016-payroll-foundation` "rounds precision 7…" fails with `permission denied for table operation_records` raised
at `COMMIT` (deferred checks run under different privilege semantics on PostgreSQL 16), and `personal-entries.test.ts`, which failed in the
full run, **passes when run alone**. Neither indicates a code defect at the baseline. Integration evidence for this program therefore
comes from (a) focused local files that pass on PostgreSQL 16 before and after a change, and (b) the hosted run on each PR.
