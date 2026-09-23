# BM-015 Timekeeping Foundation Handoff

Task: BM-015 Timekeeping Foundation Implementation

Branch: `codex/bm015-foundation`

Starting SHA verified before edits: `912c2747805a1665aee35d18101e84826fcaf700`

R3 remediation starting SHA verified before edits: `304e150949880ee5bfa554394f9a828f0788a68b`

R4 replay-authority remediation starting SHA verified before edits: `e52256c33e3ae81ad6c567753950b3aa791700bf`

R5 authority-serialization remediation starting SHA verified before edits: `f466c1732497969edd980cae3c5402b0495e1b18`

R7 real-database merge-gate evidence starting SHA verified before edits: `81466c52eda34076b4a11a172b93fcc4f4f8eaf0`

Approved base: `493fff8720849bf3245ca4b00bde78d89f07ff8e`

## R8 test-only snapshot and cleanup repair

- Starting HEAD `fca12ef5975272fac16dcc19e5ed2b3a69b15263`, parent `81466c52eda34076b4a11a172b93fcc4f4f8eaf0`, clean tracked/untracked tree, and eight commits after the approved base were verified before editing. Native `git merge-base --is-ancestor` exit code was zero. Available `origin/main` is the approved base; its recorded fetch was September 22, 2026, and it was **not freshly fetched** for R8.
- The real exported `42501` probe now constructs one valid `correctionInput`, takes its generated `idempotencyKey`, and uses that same input for `correctTimeLog` and that exact key for both tenant/operation/actor-scoped side-effect snapshots. The snapshot projects the queried key and includes idempotency stored responses. It asserts the fresh key has no baseline record and that both snapshots use the request key. Existing head, revision, break, audit, outbox, worked-seconds, and own-pay equality checks remain.
- Test-local cleanup now starts before role creation. It tracks successful role creation and independently attempts applicable pool close, exact-role session termination, exact-role drop, exact-role/session absence verification, and catalog-baseline verification. A body failure and all cleanup failures remain in an `AggregateError`; a lone body failure remains unchanged. Four in-memory fault cases prove later stages run after close or termination failure, original and cleanup errors coexist, and drop or verification failure is reported. The real test still uses a unique no-`bm_app` login, random password, real `pg.Pool`, exported `correctTimeLog`, and genuine PostgreSQL SQLSTATE `42501`.
- Preflight: `corepack pnpm env:check` passed with Node 24.21.0/pnpm 12.3.4. The configured migration connection reached disposable loopback `bm_test` as `bm_test`; `rolcreaterole=true` and no other test-database sessions were observed before reset. No concurrent QA/test use was observed. The role/session query after the probe and after the final gate found zero `bm015_acl_` roles and zero sessions; the test also checks its exact generated role and sessions and unchanged database ACL, policy, and role-membership catalog snapshot.
- Focused `corepack pnpm vitest run --config vitest.integration.config.ts tests/integration/bm015-timekeeping-foundation.test.ts --no-file-parallelism -t cleanup`: 4 passed, 25 excluded by the filter. The separate `-t 42501` run: 1 passed, 28 excluded by the filter; it actually executed the PostgreSQL probe. The complete focused file passed 29/29 twice on final code, with `corepack pnpm db:reset:test` and `corepack pnpm db:migrate:test` between runs against the confirmed disposable target; reset applied migrations 001-038 and replay reported 001-038 unchanged. Earlier pre-guard focused runs also passed 29/29 twice, including after a fresh reset.
- Final-code `corepack pnpm check` passed: environment, lint, all package typechecks, contract validation, 26 unit files/429 passed, migration replay and 23 integration files/494 passed, build, and 45 E2E passed. The earlier pre-guard `check` also passed the same counts. Browser coverage is the existing application E2E suite; BM-015 Foundation has no HTTP route. No test failures, new skips/todos, unhandled or handled-late rejection warnings occurred. Build emitted the previously documented nonfatal Better Auth static-page schema diagnostics.
- Initial command-discovery errors did not run tests: the first checksum command used the wrong migration directory, the first standalone connectivity probe imported `pg` from the root instead of the package dependency, and two filtered Vitest attempts with a shell-interpreted `|` were replaced by separate `-t` runs. No application or fixture change was made for these command errors.
- Migration 038 SHA-256 before and after: `e806fb37adbf204f821a453c7699640728080d327857fbeecd6790c9a4552865`. Migrations 001-037 match the approved base; no 039 exists. No schema, API, event, production authorization, BM403/BM409 behavior, shared privilege, or test-framework change. The seven existing authority-race cases remain in the complete focused run. This repair changes only the integration test and this handoff; rollback is a revert of the test/documentation commit. Lead/QA review is still required before merge.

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
- R5 closes the observation-to-disclosure race. A replay now identifies the completed same-key command without returning it, locks the authenticated session/user/location and the exact selected actor-authority provenance with `FOR SHARE`, re-runs the same authority decision after those locks are held, locks and revalidates the exact stored work basis, and only then returns the stored response. `FOR SHARE` is the weakest PostgreSQL row lock that conflicts with ordinary non-key invalidation updates (`FOR NO KEY UPDATE`); the prior `FOR KEY SHARE` stored-basis locks did not.
- Permission authority now carries a deterministic internal provenance path from the protected-primary role-template grant through each selected delegation. Replay locks only those permission and membership primary keys plus the exact resolved employee-location row; it does not lock every grant or relationship in the tenant. Support replay locks only the selected support grant and its exact active platform-administrator row.
- Global replay lock order is session, user, location, support administrator, support grant, sorted membership path, sorted permission path, employee-location, then the exact stored assignment/schedule or temporary grant relationship. Every successful observation is repeated after lock acquisition. Locks remain owned by the outer `correct_time_log` transaction through response disclosure and commit.
- Deterministic two-session tests prove both linearization orders for session deletion, user suspension, permission revocation, support-grant revocation, employee-location invalidation, exact temporary-grant revocation, and exact published-schedule supersession. `pg_blocking_pids` must identify the intended blocker before either test transaction is released; a test fails if blocking never occurs. Both directions complete without deadlock.
- The exported TypeScript timekeeping boundary maps only reviewed SQLSTATE `BM403` domain-authorization outcomes to `TimekeepingAuthorizationError` with canonical code `FORBIDDEN` and the fixed message `Timekeeping access is not authorized.` PostgreSQL `42501` ACL, RLS, and executor failures remain on the internal/unexpected path. The classifier does not parse PostgreSQL messages and does not copy SQLSTATE, detail, hint, schema, table, column, function, constraint, routine, query, SQL, identifiers, or stored response data onto the public error.
- Runtime grant rebinding is denied by the executor-only capability boundary and immutable `time_logs.schedule_authority_id`; no API accepts a replacement schedule authority.
- Stable linked unscheduled-work economic identity: correction after approval cancels the linked time-log head, preserves `approved_time_log_id`, and reapproval reactivates the same log without multiplying work.
- Non-self unscheduled submit/correct/cancel paths enforce exact current operations authority before idempotency reservation.
- Time-log, unscheduled-work, and employee-location list reads filter inside SQL by exact current per-row location authority when no location selector is supplied.
- Employee-location rate writes reject overlaps under an employee-location advisory lock and map them to `STATE_CONFLICT`.
- Own-pay reads calculate active current-week approved work from time logs, breaks, rates, payday coverage, and per-location payroll configuration.

## R5 authority invalidation graph and lock contract

| Selected authority fact | Mutable rows retained through replay commit | Canonical invalidation covered |
|---|---|---|
| Authenticated caller | Exact `bm_auth.sessions` and `bm_auth.users` rows, plus exact `bm.locations` policy row | Session selection/expiry-field update, user disable/suspension, location policy/time-zone change |
| Operations permission | Deterministic role-template/delegation `bm.permission_grants` path; every corresponding `bm.tenant_memberships` row; exact resolved actor `bm.employee_location_assignments` row when location-scoped | Grant revoke/expiry/scope update; membership suspend/revoke/role change; location assignment disable/date/role change; protected-primary/current-owner chain change |
| Support authority | Exact `bm_auth.platform_administrators` and `bm.support_grants` rows | Administrator disable/suspension; support revoke, successor/expiry-window or scope update |
| Published stored basis | Exact subject membership, employee-location, `bm.shift_assignments`, and `bm.schedule_versions` rows recorded by the log | Assignment revoke/supersession, schedule supersession, relationship invalidation; another assignment cannot substitute |
| Temporary stored basis | Exact subject membership, employee-location, and immutable `time_logs.schedule_authority_id` `bm.temporary_coverage_grants` row | Revoke/supersession/expiry-window or scope update; covering grant B cannot substitute |

Invalidation-first is safe because replay waits for the conflicting row update, then its locked re-read/final resolver sees the committed invalid state and returns `FORBIDDEN` without the response. Replay-first is safe because the invalidator waits behind `FOR SHARE`; replay returns the already-stored response and commits before invalidation. Neither order creates a new revision, break, audit row, outbox row, idempotency row, worked-time value, or pay value.

## R6 merge-blocker remediation

- Every explicit authorization denial owned by migration 038 now raises the dedicated `BM403` discriminator. These are reviewed no-session/no-membership, unavailable subject or employee-location, failed current operations authority, correction-window, approved-work-coverage, and timekeeping mutation authorization outcomes. Pre-038 resolvers continue to return no row or `allowed=false`; migration 038 raises `BM403` at the reviewed call site and does not catch or relabel `42501`.
- Direct classifier and exported-boundary tests prove `BM403` becomes the bounded canonical authorization error, while table ACL, RLS, and executor-role `42501` examples remain the original internal error. Existing `BM409` state/idempotency behavior and unrelated database failures remain unchanged.
- The existing `ReplayRaceCase` / `proveBothSerializationOrders` barrier harness now covers canonical session invalidation (`DELETE FROM bm_auth.sessions`) and the user-status fact consulted by replay (`UPDATE bm_auth.users SET status='suspended'`). Invalidation-first and replay-first both require `pg_blocking_pids` evidence. Rejected and later replays preserve the time-log head, revision/break/audit/outbox/idempotency snapshots, worked seconds, and pay snapshot; replay-first returns the exact stored response once before later denial.

## R7 real PostgreSQL 42501 boundary proof

- One focused integration case creates a unique `bm015_acl_` login role from random hexadecimal material, with a random test-local password and no membership in `bm_app` or any executor role. The test connects to the disposable database through a real `pg.Pool` using that role and invokes the actual exported `correctTimeLog` boundary with an otherwise valid scheduled-log correction.
- The production transaction path reaches PostgreSQL and its real `SET LOCAL ROLE bm_app` fails with SQLSTATE `42501`. The original database error remains internal/unexpected: it is not a `TimekeepingAuthorizationError`, `FORBIDDEN`, or `BM403`. No HTTP route or serializer exists in BM-015 Foundation scope, so R7 does not add one merely to test public serialization.
- Before and after the rejected call, the test equality-checks the time-log head/version/revision, breaks, audit events, outbox events, matching idempotency records including stored responses, worked seconds, and own-pay projection. Every value remains unchanged.
- Cleanup always ends the ephemeral pool, relies on the production boundary's rollback path for its failed transaction, terminates only sessions for the exact generated role, and drops that exact role. Post-cleanup assertions prove the role is absent and the database ACL, policy count, and role-membership count equal their pre-test snapshots. No shared role privilege or RLS policy is revoked or changed.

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
- `corepack pnpm vitest run --config vitest.unit.config.ts tests/unit/timekeeping-errors.test.ts` -> 1 file / 7 passed / 0 failed / 0 skipped / 0 todo
- `corepack pnpm vitest run --config vitest.integration.config.ts tests/integration/bm015-timekeeping-foundation.test.ts --no-file-parallelism` -> 1 file / 25 passed / 0 failed / 0 skipped / 0 todo
- R7 adds exactly one genuine integration case to the prior 24-case focused BM-015 suite; no existing case was removed, combined, skipped, or changed.
- `corepack pnpm vitest run --config vitest.integration.config.ts tests/integration/migrations.test.ts --no-file-parallelism` -> 1 file / 54 passed / 0 failed / 0 skipped / 0 todo
- `corepack pnpm test:unit` -> 26 files / 429 tests passed
- `corepack pnpm test:integration` -> 23 files / 490 tests passed
- `corepack pnpm build` -> passed; Better Auth emitted expected local schema-mismatch diagnostics during static page collection.
- `corepack pnpm test:e2e` -> 45 tests passed
- `corepack pnpm check` -> passed; repeated env, lint, typecheck, contracts, unit, integration, build, and e2e gates.
- `git diff --check f466c1732497969edd980cae3c5402b0495e1b18..HEAD`
- `git diff --check 493fff8720849bf3245ca4b00bde78d89f07ff8e..HEAD`
- Skipped/todo scan over touched/relevant BM-015 suites -> 0 declarations; all final focused/broad suites report 0 skipped and 0 todo.
- Migration discipline proves migrations 001-037 byte-identical to approved base `493fff8720849bf3245ca4b00bde78d89f07ff8e`; no migration 039 exists.
- Representative `EXPLAIN (ANALYZE, BUFFERS)` lock lookups returned one-row `Index Scan` plans: `permission_grants_pkey` for exact permission provenance and `employee_location_subject_location_effective_idx` for the exact relationship row.
- Runtime catalog inspection: both functions are `SECURITY DEFINER`, owned by `bm_queue_executor`, and fixed to `search_path=pg_catalog`; `bm_app` can execute only `correct_time_log`, while `bm_worker` and `PUBLIC` can execute neither helper nor command. Column-limited executor privileges required for row locks are present on exact identity columns only.
- Final residue inspection found zero other test-database connections and no listeners on ports 3100-3102.

R5 candidate/environment failures repaired or cleared:

- The first frozen install attempt failed with Windows `ERR_PNPM_PACKAGE_MANAGER_REMOVE_MODULES_DIR` / access denied; the approved elevated rerun passed with the lockfile unchanged.
- The first broad unit run timed out in the unrelated BM-007 authentication module-load test after 421/422 passes. The unchanged test passed 10/10 in isolation, and the unchanged complete unit gate then passed 422/422. No timeout or assertion was weakened.
- The first repeated barrier run exposed a test-harness `PromiseRejectionHandledWarning`: the database outcome was correct, but a blocked replay could reject before the harness attached its observer. The harness now attaches both outcome handlers at query creation; three fresh independent repetitions passed with no unhandled errors.

R6 initial environment/test-only failures repaired or cleared:

- The first frozen install attempt hit the same Windows `ERR_PNPM_PACKAGE_MANAGER_REMOVE_MODULES_DIR` access-denied condition and partially removed local tool links. The approved elevated frozen reinstall passed with the lockfile unchanged; every affected typecheck, lint, unit, and migration gate was then rerun successfully.
- The first direct classifier run had one test-only expectation mismatch because `Error.name` is enumerable alongside `code`; the bounded-field assertion was corrected and the suite passed 7/7 without a production change.
- The first broad unit run timed out in the unchanged BM-007 authentication module-load test after 428/429 passes. The unchanged file passed 10/10 in isolation, and the complete unchanged-timeout unit gate then passed 429/429. No timeout or assertion was weakened.

R4 initial failures repaired:

- `corepack pnpm install --frozen-lockfile` initially failed inside the sandbox with Windows `Access is denied` while removing `node_modules`; rerun with approved escalation passed.
- Focused replay suite initially failed because test-only attempts to mutate immutable temporary coverage interval/action/field facts were correctly rejected by the migration guards. The replay coverage was corrected to use supported revocation/supersession and authority-loss paths.

Earlier failures repaired:

- Focused suite initially failed because migration 038 dropped the existing `operations` permission feature.
- Focused suite then failed because row locks were inside a `STABLE` function and attempted to lock read-only reference rows.
- Focused suite then failed because approved-exception time-log creation dereferenced an unassigned schedule record.
- Own-pay SQL initially had ambiguous `id` references in the final projection.
- R3 focused suite initially failed before the edited migration was replayed on the isolated test database; after `corepack pnpm db:reset:test`, the same focused suite passed with the stored-grant binding behavior.

Final migration 038 SHA-256: `e806fb37adbf204f821a453c7699640728080d327857fbeecd6790c9a4552865`.

## Configuration And Migration Needs

- Apply migrations 001-038 in order on an isolated PostgreSQL database before BM-015 application routes consume these capabilities.
- Runtime still needs BM-015 HTTP route handlers, application-level cursor encoding, request parsers/serializers, rate limiting, UI, and browser/API regression in later approved stages.

## Rollback Impact

Migration 038 is forward-only and introduces new BM-015 objects. Rollback requires restoring the database to a pre-038 backup/snapshot; no destructive rollback SQL is provided.

## Outstanding Risks

- The database serializer protects the reviewed canonical authority and invalidation rows; any future authority source or out-of-band mutation path must join the same lock/revalidation contract before it can authorize stored-response disclosure.
- Advanced settlement, advances, payroll tax, exports, reports, notifications, HTTP routes, and UI remain explicitly out of BM-015 Foundation scope.

## Next Dependency-Ready Task

After Foundation R5 lead/QA approval, the BM-015 application route layer can consume the exported database functions.
