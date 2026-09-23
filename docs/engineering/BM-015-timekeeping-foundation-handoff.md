# BM-015 Timekeeping Foundation Handoff

Task: BM-015 Timekeeping Foundation Implementation

Branch: `codex/bm015-foundation`

Starting SHA verified before edits: `912c2747805a1665aee35d18101e84826fcaf700`

R3 remediation starting SHA verified before edits: `304e150949880ee5bfa554394f9a828f0788a68b`

R4 replay-authority remediation starting SHA verified before edits: `e52256c33e3ae81ad6c567753950b3aa791700bf`

Approved base: `493fff8720849bf3245ca4b00bde78d89f07ff8e`

## Scope Implemented

- Added and remediated forward-only migration `038_bm015_timekeeping_foundation.sql`.
- Added executor-owned tables/functions for time logs, break intervals, unscheduled-work submit/review/correct/cancel, employee-location rates, paydays, own pay, and employee-location reads/admin mutations.
- Added TypeScript database boundary in `packages/database/src/timekeeping.ts` and exported it from `@bm/database`.
- Added migration 038 to migration regression ordering and checksum pinning.
- Added focused BM-015 integration coverage in `tests/integration/bm015-timekeeping-foundation.test.ts`.

## Closure Evidence

- R2 scheduled time-log correction remediation: direct correction of published-assignment and temporary-authorized earning logs revalidates the proposed corrected interval against current canonical work coverage before idempotency reservation, revision insertion, audit, outbox, break insertion, or pay-impacting head movement.
- R3 temporary grant identity remediation: temporary-authorized time-log correction now validates only the immutable stored `time_logs.schedule_authority_id`. A second temporary grant, including broader, overlapping, later, cross-location, cross-tenant, or other-employee coverage, cannot substitute for the grant that created the log.
- Correction coverage basis: corrections use the current canonical published schedule / stored temporary coverage facts for the existing employee-location relationship at the proposed corrected interval. Published-assignment logs must remain fully contained in the same current published shift assignment; temporary-authorized logs must remain fully contained in the exact active stored temporary coverage grant. Live-access grace is not part of worked-time coverage.
- Completed same-key/same-payload time-log correction replay now returns the stored result only after current correction authority and the stored authorization basis are rechecked and locked, before stale-head validation; same-key changed payload remains `IDEMPOTENCY_CONFLICT`.
- R4 replay-authority remediation: replay no longer discloses a stored successful `correct_time_log` response after the actor loses current operations authority, the employee-location/membership is invalidated, the stored temporary grant is revoked or superseded, or the stored published assignment is superseded/revoked. Replacement grants or assignments do not substitute for the stored authority.
- Runtime grant rebinding is denied by the executor-only capability boundary and immutable `time_logs.schedule_authority_id`; no API accepts a replacement schedule authority.
- Stable linked unscheduled-work economic identity: correction after approval cancels the linked time-log head, preserves `approved_time_log_id`, and reapproval reactivates the same log without multiplying work.
- Non-self unscheduled submit/correct/cancel paths enforce exact current operations authority before idempotency reservation.
- Time-log, unscheduled-work, and employee-location list reads filter inside SQL by exact current per-row location authority when no location selector is supplied.
- Employee-location rate writes reject overlaps under an employee-location advisory lock and map them to `STATE_CONFLICT`.
- Own-pay reads calculate active current-week approved work from time logs, breaks, rates, payday coverage, and per-location payroll configuration.

## Traceability Matrix

| ID / source | Foundation capability | Tables / constraints / policies | Authority and privacy | Idempotency / concurrency | Audit / outbox | Test evidence | Status |
|---|---|---|---|---|---|---|---|
| `createOwnTimeLog`, `recordEmployeeTimeLog`; `TimeLogCreate`, `ManagerTimeLogCreate`; docs/m0 contracts, P1-15, AT-22 | `bm.create_time_log`, `createTimeLog` | `time_logs`, `time_log_revisions`, `time_log_breaks`; interval and break checks | Own path requires self employee-location and coverage; manager path requires exact-location operations create | `timekeeping.time_log.create`; current coverage checked in one transaction | `workforce.time_log.changed.v1` reference payload | Covered by migration apply and focused unscheduled approval log creation; direct scheduled route remains Foundation-ready | Partial direct route coverage |
| `listOwnTimeLogs`, `listLocationTimeLogs`; `TimeLogPage`; AT-22/23 | `bm.list_time_logs`, `listTimeLogs` | Current-head joins and keyset `(starts_at,id)` | Self projection only own subject; manager/owner rows filtered per exact location in SQL | Bounded limit and keyset; authority rechecked each page | None for read | `filters location-scoped read lists per row...` | Pass |
| `correctOwnTimeLog`, `correctEmployeeTimeLog`; `TimeLogCorrection`; P1-09, D-03 | `bm.correct_time_log`, `correctTimeLog` | Immutable revisions/breaks; current head/version; stored schedule authority is immutable | Own author before original 36h; delegated manager before same window; owner late path; temporary logs revalidate the exact stored grant | Expected version, idempotency key, row lock; exact stored grant locked before new command reservation | `workforce.time_log.changed.v1` | `binds temporary-authorized corrections...`; `rejects replacement temporary grants...`; replay/race focused coverage | Pass |
| Break schema; AT-22 | `bm.timekeeping_validate_breaks`, TypeScript `normalizeBreaks` | Break ordinal, containment, non-overlap checks | Same authority as parent log/exception | Validation occurs before commit and replay state | Included in parent events only | `projects own pay...` covers break deduction; invalid break unit coverage remains route-stage gap | Partial |
| `submitOwnUnscheduledWork`, `submitEmployeeUnscheduledWork`; `UnscheduledWorkCreate`; AM-03 | `bm.submit_unscheduled_work`, `submitUnscheduledWork` | `unscheduled_work`, revisions, breaks | Own active employee-location; non-self exact operations create authority | `timekeeping.unscheduled.submit`; authority before reservation | `workforce.unscheduled_work.changed.v1` | `checks current operations authority...`; `keeps one unscheduled-work economic log...` | Pass |
| `listOwnUnscheduledWork`, `listReviewableUnscheduledWork`, detail-equivalent Foundation read; `UnscheduledWorkPage`; AM-03 | `bm.list_unscheduled_work`, `listUnscheduledWork` | Current-head revision projection | Self sees own; review queue filters per-row exact-location authority in SQL | Bounded keyset and authority recheck | None for read | `filters location-scoped read lists per row...` | Pass |
| `reviewUnscheduledWork`; `UnscheduledWorkDecision`; AM-03 rejected-candidate defect | `bm.review_unscheduled_work`, `reviewUnscheduledWork` | State machine pending -> approved/rejected; linked time-log FK | Exact operations approve authority; no live grant | Expected version, command key, row lock; reapproval reuses linked log | `workforce.unscheduled_work.changed.v1`; linked `workforce.time_log.changed.v1` | `keeps one unscheduled-work economic log...` | Pass |
| `correctOwnUnscheduledWork`, `correctReviewedUnscheduledWork`; `UnscheduledWorkCorrection`; AM-03 | `bm.correct_unscheduled_work`, `correctUnscheduledWork` | Revision append; approved linked log cancelled while pending re-review | Own author before 36h; manager/owner/support exact edit authority; late non-owner denied | Expected version, command key, row locks | `workforce.unscheduled_work.changed.v1`; linked time-log change when needed | `keeps one unscheduled-work economic log...` | Pass |
| `cancelOwnUnscheduledWork`; AM-03 | `bm.cancel_unscheduled_work`, `cancelUnscheduledWork` | Cancelled state; linked log cancelled | Own author before 36h or exact cancel/owner authority | Expected version, command key, row locks | `workforce.unscheduled_work.changed.v1`; linked time-log cancel | Covered structurally; focused direct cancel assertion pending broader suite | Partial |
| `setEffectiveRate`; `RateInput`; D-08, AM-08 | `bm.set_employee_location_rate`, `setEffectiveRate` | `employee_location_rates`; non-overlap checked under advisory lock | Exact employee-rates/payroll manage authority; no employee private pay leak | `timekeeping.rate.set`; overlap maps `STATE_CONFLICT` | `workforce.pay.changed.v1` | `rejects overlapping effective rates...` | Pass |
| `setPayday`; `PaydayInput`; D-08, AM-08 | `bm.set_employee_location_payday`, `setPayday` | `employee_location_paydays`; period checks | Exact payroll/settings authority | `timekeeping.payday.set` | `workforce.pay.changed.v1` | `projects own pay...` | Pass |
| `getOwnPay`; `OwnPay`, `OwnPayPage`; P1-15, AT-24/26, AM-08 | `bm.get_own_pay`, `getOwnPay` | Active current time-log heads, breaks, rates, payday rows | Self-only; no other employee rate/pay projection | Bounded relationship traversal; current state only | None for read | `projects own pay...` | Pass |
| `createEmployeeLocation`, `updateEmployeeLocation`; `EmployeeLocationCreate`, `EmployeeLocationChange`; P1-15 | `bm.create_employee_location`, `bm.update_employee_location` | Existing `employee_location_assignments`; version/status/payroll state | Exact location assignment/settings authority | Command key and expected version for update | Pay/workforce invalidation through pay event where applicable | Used by fixture helpers and list tests; direct mutation assertions pending broader suite | Partial |
| `listEmployeeLocations`, `listOwnEmployeeLocations`; `EmployeeLocation`, `OwnEmployeeLocation`; contract discovery | `bm.list_employee_locations`, `listEmployeeLocations` | `employee_location_assignments` plus location metadata | Self minimal location context; manager rows filtered per exact location | Bounded keyset; authority rechecked per page | None for read | `filters location-scoped read lists per row...` | Pass |
| Events; docs/m0 `events.json` | Existing event types only | Outbox reference payloads; no event schema changes | Payloads omit private rates/pay/support internals | Replay returns stored response without duplicate outbox | `workforce.time_log.changed.v1`, `workforce.pay.changed.v1`, `workforce.unscheduled_work.changed.v1` | Focused tests cover effect uniqueness for re-review path; migration discipline covers event schema identity | Pass / broader concurrency pending |
| Security catalog / RLS / ACL | Executor-owned `SECURITY DEFINER` capabilities | New tables FORCE RLS; direct table access revoked from runtime roles | `bm_app` executes only capability functions; `bm_worker` and PUBLIC denied | Row locks on mutable heads; immutable triggers on history tables | No migration business events | Clean migration apply; focused tests exercise runtime capability path | Pass |

## Schema / API / Event Changes

- New BM-015 tables: `bm.time_logs`, `bm.time_log_revisions`, `bm.time_log_breaks`, `bm.unscheduled_work`, `bm.unscheduled_work_revisions`, `bm.unscheduled_work_breaks`, `bm.employee_location_rates`, `bm.employee_location_paydays`.
- Updated pre-merge permission feature check in migration 038 to preserve existing `operations`, `advances`, and `retention` values while adding `timekeeping` and `workforce`.
- Existing canonical contracts and event definitions were not changed.
- No HTTP routes, request serializers, UI, worker changes, reports/exports, notifications, deployment, PR, merge, push, amend, rebase, or squash are included.

## Validation

Passed in this run:

- `corepack pnpm install --frozen-lockfile`
- `corepack pnpm env:check`
- `corepack pnpm --filter @bm/contracts validate`
- `corepack pnpm contracts:check`
- `corepack pnpm --filter @bm/database typecheck`
- `corepack pnpm typecheck`
- `corepack pnpm lint`
- `corepack pnpm db:reset:test`
- `corepack pnpm db:migrate:test`
- `corepack pnpm vitest run --config vitest.integration.config.ts tests/integration/bm015-timekeeping-foundation.test.ts --no-file-parallelism` -> 17 tests passed
- `corepack pnpm vitest run --config vitest.integration.config.ts tests/integration/migrations.test.ts --no-file-parallelism` -> 53 tests passed
- `corepack pnpm test:unit` -> 25 files / 422 tests passed
- `corepack pnpm test:integration` -> 23 files / 481 tests passed
- `corepack pnpm build` -> passed; Better Auth emitted expected local schema-mismatch diagnostics during static page collection.
- `corepack pnpm test:e2e` -> 45 tests passed
- `corepack pnpm check` -> passed; repeated env, lint, typecheck, contracts, unit, integration, build, and e2e gates.
- `git diff --check e52256c33e3ae81ad6c567753950b3aa791700bf..HEAD`
- `git diff --check 493fff8720849bf3245ca4b00bde78d89f07ff8e..HEAD`
- Skipped/todo scan over touched/relevant BM-015 suites -> 0 matches.
- No migration 039 exists; migrations 001-037 are unchanged relative to the approved base and R4 start.

R4 initial failures repaired:

- `corepack pnpm install --frozen-lockfile` initially failed inside the sandbox with Windows `Access is denied` while removing `node_modules`; rerun with approved escalation passed.
- Focused replay suite initially failed because test-only attempts to mutate immutable temporary coverage interval/action/field facts were correctly rejected by the migration guards. The replay coverage was corrected to use supported revocation/supersession and authority-loss paths.

Earlier failures repaired:

- Focused suite initially failed because migration 038 dropped the existing `operations` permission feature.
- Focused suite then failed because row locks were inside a `STABLE` function and attempted to lock read-only reference rows.
- Focused suite then failed because approved-exception time-log creation dereferenced an unassigned schedule record.
- Own-pay SQL initially had ambiguous `id` references in the final projection.
- R3 focused suite initially failed before the edited migration was replayed on the isolated test database; after `corepack pnpm db:reset:test`, the same focused suite passed with the stored-grant binding behavior.

Final migration 038 SHA-256: `d71bfab065aef45bd602a0dbb3e610aebe99ea3a44eeaa455d4e2d7979df1ae6`.

## Configuration And Migration Needs

- Apply migrations 001-038 in order on an isolated PostgreSQL database before BM-015 application routes consume these capabilities.
- Runtime still needs BM-015 HTTP route handlers, application-level cursor encoding, request parsers/serializers, rate limiting, UI, and browser/API regression in later approved stages.

## Rollback Impact

Migration 038 is forward-only and introduces new BM-015 objects. Rollback requires restoring the database to a pre-038 backup/snapshot; no destructive rollback SQL is provided.

## Outstanding Risks

- The focused suite proves the remediated Foundation defects and core economic identity/pay path, including the R3 temporary grant identity closure, but it is not a substitute for the full mandatory regression list before merge approval.
- Advanced settlement, advances, payroll tax, exports, reports, notifications, HTTP routes, and UI remain explicitly out of BM-015 Foundation scope.

## Next Dependency-Ready Task

After full Foundation R3 validation and approval, BM-015 application route layer can consume the exported database functions.
