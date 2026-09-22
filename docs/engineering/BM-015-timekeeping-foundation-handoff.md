# BM-015 Timekeeping Foundation Handoff

Task: BM-015 Timekeeping Foundation Implementation

Branch: `codex/bm015-foundation`

Starting SHA verified before edits: `493fff8720849bf3245ca4b00bde78d89f07ff8e`

## Scope Implemented

- Added forward-only migration `038_bm015_timekeeping_foundation.sql`.
- Added executor-owned tables and functions for time logs, break intervals, unscheduled-work exceptions/review/correction/cancellation, employee-location rates, paydays, own pay reads, and employee-location reads/admin mutations.
- Added TypeScript database boundary in `packages/database/src/timekeeping.ts`.
- Exported timekeeping operations from `@bm/database`.
- Added migration 038 to migration regression ordering and checksum pinning.

## Contract Surface Covered

- `createOwnTimeLog`, `recordEmployeeTimeLog`, `listOwnTimeLogs`, `listLocationTimeLogs`, `correctOwnTimeLog`, `correctEmployeeTimeLog`
- `submitOwnUnscheduledWork`, `submitEmployeeUnscheduledWork`, `listOwnUnscheduledWork`, `listReviewableUnscheduledWork`, `reviewUnscheduledWork`, `correctOwnUnscheduledWork`, `correctReviewedUnscheduledWork`, `cancelOwnUnscheduledWork`
- `setEffectiveRate`, `setPayday`, `getOwnPay`
- `createEmployeeLocation`, `updateEmployeeLocation`, `listEmployeeLocations`, `listOwnEmployeeLocations`

## Requirement IDs

- P1-05, P1-09, P1-15
- INV-02, INV-03
- D-03, D-06, D-08
- AT-22, AT-23, AT-24, AT-26
- AM-03, AM-08

## Schema/API/Event Changes

- New tables: `bm.time_logs`, `bm.time_log_revisions`, `bm.time_log_breaks`, `bm.unscheduled_work`, `bm.unscheduled_work_revisions`, `bm.unscheduled_work_breaks`, `bm.employee_location_rates`, `bm.employee_location_paydays`.
- New database functions are exposed to `bm_app` only through executor-owned `SECURITY DEFINER` capabilities.
- Existing canonical event schemas were not changed.
- Emits existing event types: `workforce.time_log.changed.v1`, `workforce.unscheduled_work.changed.v1`, `workforce.pay.changed.v1`.
- No HTTP routes, serializers, cursors, UI, deployment, PR, push, merge, or external account actions were added.

## Validation

Attempted: `corepack pnpm db:migrate:test`

Result: blocked before test execution. `pnpm` tried to fetch missing packages from `registry.npmjs.org`; sandboxed network denied the connections with `os error 10013`. PostgreSQL migrations did not run.

Static local checks completed:

- Verified branch/HEAD/origin/main/worktree cleanliness before edits.
- Read `AGENTS.md`, `README.md`, `docs/01_SCOPE_AND_RULES.md`, BM-015 contract/permission/decision/acceptance sources.
- Verified migration head was 037 before adding 038.
- Extracted BM-015 operation IDs from generated OpenAPI.
- Recomputed and pinned migration 038 SHA-256: `5a0c36c6255e34aa1e3fc660b51e4eb0259b79868ef02f495c23a1f53ab92d04`.

## Configuration And Migration Needs

- Apply migrations 001-038 in order on an isolated PostgreSQL database before application work consumes BM-015.
- Runtime still needs BM-015 HTTP route handlers, application-level cursor encoding, request serializers, rate limiting, and browser/UI work in later tasks.

## Rollback Impact

Migration 038 is forward-only and introduces new BM-015 objects. Rollback would require restoring the database to a pre-038 backup/snapshot; no destructive rollback SQL is provided.

## Outstanding Risks

- PostgreSQL migration execution and integration tests are blocked until local dependencies are available without network fetch or the fetch is approved.
- Advanced earned-pay arithmetic intentionally avoids selecting the unresolved monetary half-minor-unit tie policy; own-pay returns configuration/relationship foundations and exact input records, not final settlement reliance.
- This stage does not implement HTTP routes or app cursor serialization, by scope.

## Next Dependency-Ready Task

BM-015 application route layer can consume the exported database functions after migration/test verification passes locally.
