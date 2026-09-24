# BM-015 Application/API handoff

Task: BM-015 Application/API Implementation
Required direct parent: `02b8f89dedd366468043b6a07d936ce7afd3b2c0`
(`fix(workforce): repair employee-location creation capability`)
Branch: `codex/bm015-application`

## Result

The Application/API layer composes all 22 contracted operations through the approved
`@bm/database` exports. It adds strict request parsing, allow-listed response projection,
session-derived authority, same-origin checks on reads and writes, bounded operation-isolated
rate limits, private/no-store responses, and AES-256-GCM application cursors bound to actor,
session, tenant, support authority, route mode, family, location, limit, and the Foundation
continuation/fence.

All 22 operations have successful authenticated real-HTTP evidence with their exact contracted
status and allow-listed response schema. Operation 7 additionally verifies its persisted
relationship and the existing command/audit/outbox effects. A separate test temporarily removes
the repaired executor privilege, proves the genuine unexpected PostgreSQL failure becomes a
bounded `503 UNAVAILABLE`, and restores the privilege in cleanup. No handler SQL or direct-table
bypass was introduced.

## Route traceability

Rate policies are application policy, not a new contract: 30 requests per actor/tenant/operation
per 60 seconds. Read keys additionally bind session, support grant, and route location (the tenant
ID is used as the personal/reviewer scope dimension). `tests/e2e/bm015-http-workforce.spec.ts`
is the tracked genuine HTTP journey below; `tests/unit/bm015-workforce-api.test.ts` covers strict
parsers plus cursor confidentiality, tampering, and scope substitution.

| # | Method/path | operationId | Request | Success | Foundation export | Authority mode | Rate policy | HTTP evidence |
|---:|---|---|---|---|---|---|---|---|
| 1 | POST `/me/time-logs` | `createOwnTimeLog` | `TimeLogCreate` | 201 `TimeLog` | `createOwnTimeLog` | transactional self/original subject | mutation/create | success |
| 2 | GET `/me/time-logs` | `listOwnTimeLogs` | — | 200 `TimeLogPage` | `listOwnTimeLogs` | self + stable fence | read/time-log | success |
| 3 | POST `/me/time-logs/{logId}/corrections` | `correctOwnTimeLog` | `TimeLogCorrection` | 200 `MutationReceipt` | `correctOwnTimeLog` | exact-ID transactional self | mutation/correct | success |
| 4 | GET `/locations/{locationId}/time-logs` | `listLocationTimeLogs` | — | 200 `TimeLogPage` | `listLocationTimeLogsBridge` | location reviewer + stable fence | read/time-log | success |
| 5 | POST `/locations/{locationId}/time-logs` | `recordEmployeeTimeLog` | `ManagerTimeLogCreate` | 201 `TimeLog` | `createTimeLog` | selected employee + location workforce | mutation/create | success |
| 6 | POST `/locations/{locationId}/time-logs/{logId}/corrections` | `correctEmployeeTimeLog` | `TimeLogCorrection` | 200 `MutationReceipt` | `correctTimeLog` | exact-ID location workforce | mutation/correct | success |
| 7 | POST `/locations/{locationId}/employee-locations` | `createEmployeeLocation` | `EmployeeLocationCreate` | 200 `EmployeeLocation` | `createEmployeeLocation` | owner/delegated employee admin | mutation/relationship-create | success + persisted effects |
| 8 | GET `/locations/{locationId}/employee-locations` | `listEmployeeLocations` | — | 200 `EmployeeLocationPage` | `listLocationEmployeeLocationsBridge` | location employee admin + stable fence | read/relationship | success |
| 9 | PATCH `/locations/{locationId}/employee-locations/{employeeLocationId}` | `updateEmployeeLocation` | `EmployeeLocationChange` | 200 `EmployeeLocation` | `updateEmployeeLocation` | exact-ID location employee admin | mutation/relationship-update | success |
| 10 | GET `/me/employee-locations` | `listOwnEmployeeLocations` | — | 200 `OwnEmployeeLocationPage` | `listOwnEmployeeLocationsBridge` | self/minimal projection + stable fence | read/relationship | success |
| 11 | POST `/locations/{locationId}/rates` | `setEffectiveRate` | `RateInput` | 200 `MutationReceipt` | `setEffectiveRate` | location payroll/workforce | mutation/rate | success |
| 12 | POST `/locations/{locationId}/paydays` | `setPayday` | `PaydayInput` | 200 `MutationReceipt` | `setPayday` | location payroll/workforce | mutation/payday | success |
| 13 | POST `/me/unscheduled-work` | `submitOwnUnscheduledWork` | `UnscheduledWorkCreate` | 201 `UnscheduledWork` | `submitOwnUnscheduledWork` | transactional self | mutation/submit | success |
| 14 | GET `/me/unscheduled-work` | `listOwnUnscheduledWork` | — | 200 `UnscheduledWorkPage` | `listOwnUnscheduledWork` | self + stable fence | read/unscheduled | success |
| 15 | GET `/me/unscheduled-work/{exceptionId}` | `getOwnUnscheduledWork` | — | 200 `UnscheduledWork` | `getOwnUnscheduledWork` | exact-ID self | read/unscheduled | success |
| 16 | POST `/me/unscheduled-work/{exceptionId}/corrections` | `correctOwnUnscheduledWork` | `UnscheduledWorkCorrection` | 200 `UnscheduledWork` | `correctOwnUnscheduledWork` | transactional self/original author | mutation/correct | success |
| 17 | POST `/me/unscheduled-work/{exceptionId}/cancellation` | `cancelOwnUnscheduledWork` | `Cancellation` | 200 `MutationReceipt` | `cancelOwnUnscheduledWork` | transactional self/original author | mutation/cancel | success |
| 18 | POST `/locations/{locationId}/unscheduled-work` | `submitEmployeeUnscheduledWork` | `UnscheduledWorkCreate` | 201 `UnscheduledWork` | `submitUnscheduledWork` | selected employee + location workforce | mutation/submit | success |
| 19 | GET `/unscheduled-work` | `listReviewableUnscheduledWork` | — | 200 `UnscheduledWorkPage` | `listReviewableUnscheduledWork` | reviewer + per-row authority fence | read/unscheduled | success |
| 20 | GET `/unscheduled-work/{exceptionId}` | `getReviewableUnscheduledWork` | — | 200 `UnscheduledWork` | `getReviewableUnscheduledWork` | exact-ID reviewer | read/unscheduled | success |
| 21 | POST `/unscheduled-work/{exceptionId}/decision` | `reviewUnscheduledWork` | `UnscheduledWorkDecision` | 200 `UnscheduledWork` | `reviewUnscheduledWork` | exact-ID reviewer/approve | mutation/review | success |
| 22 | POST `/unscheduled-work/{exceptionId}/corrections` | `correctReviewedUnscheduledWork` | `UnscheduledWorkCorrection` | 200 `UnscheduledWork` | `correctUnscheduledWork` | exact-ID reviewer/edit | mutation/correct | success |

## Requirements and behavior

- P1-15, AT-22/23, and AM-03: exact work intervals/breaks, published coverage, personal
  correction, explicit unscheduled submission, manager correction/review, and
  `grants_live_access=false` are exercised through HTTP.
- AT-24/26 and AM-08: exact string hourly rate and employee-location payday inputs are preserved;
  the application performs no JavaScript monetary arithmetic or cross-location aggregation.
- Personal commands call only the transactional bridge exports. General creation uses the
  corrected selected-employee export. Exact-ID detail uses the bridge export and never scans a
  page. Lists pass only the stable Foundation continuation.
- Cursors are encrypted as well as authenticated. Authentic Foundation fence invalidation
  remains `STATE_CONFLICT`; malformed, substituted, or tampered application cursors are
  `INVALID_REQUEST`.
- `BM403`/`TimekeepingAuthorizationError` is intentional `FORBIDDEN`; raw PostgreSQL `42501`
  and all unknown database errors are bounded `UNAVAILABLE`. SQLSTATE, SQL, relation, routine,
  constraint, response payload, and private fields are not serialized.
- All request bodies reject unknown fields, malformed/oversized/non-JSON input, non-UUID IDs,
  invalid versions, invalid exact quantities/dates/instants, and ambiguous list query keys.
- Every operation has table-driven HTTP checks for authentication, hostile Origin/Sec-Fetch-Site,
  uncontracted query parameters, private no-store errors, and bounded canonical envelopes.
  Mutations additionally cover unknown fields; representative HTTP tests cover malformed JSON,
  content type, body limit, exact rate-limit allowance/exhaustion, Retry-After, actor/operation
  isolation, same-key replay, changed-payload conflict, stale preconditions, authority loss,
  personal-subject substitution, unauthorized manager, wrong location, stable pagination and
  cursor tampering/session/location/limit substitution.

## Change, configuration, rollback, and next dependency

The Application commit changes no schema, migration, Foundation database source, public/generated
contract, event, dependency, lockfile, worker, UI, auth, workflow, or shared test configuration.
Local ignored `.env`, PostgreSQL data, dependency store, probe, and Playwright output are synthetic
validation residue only. The exact Application inventory is 18 route files,
`apps/web/lib/business-rate-limit.ts`, `apps/web/lib/workforce-api.ts`,
`apps/web/lib/workforce-routes.ts`, `tests/e2e/bm015-http-workforce.spec.ts`,
`tests/unit/bm015-workforce-api.test.ts`, and this handoff (24 files total). Application rollback
removes those files and changes; the preceding Foundation
repair remains independently revertible. Independent QA must review both commits together before
merge. This slice does not include BM-016 or UI.

## Validation record

- Fresh `git fetch origin` succeeded; `origin/main` and starting HEAD were both
  `443b4e8c2eb8f5c0108d8a6ebb5caaff7e1ac6eb` (0 behind/0 ahead before any commit).
- `corepack pnpm install --frozen-lockfile --virtual-store-dir=node_modules/.pnpm` passed with
  the lockfile unchanged and the virtual store inside this checkout.
- Focused `corepack pnpm vitest run --config vitest.unit.config.ts
  tests/unit/bm015-workforce-api.test.ts`: 1 file / 3 tests passed.
- Focused Foundation repair validation (`tests/integration/bm015-employee-location-creation.test.ts`
  and `tests/integration/migrations.test.ts`): 2 files / 64 tests passed against migrations 001–041.
- Focused `corepack pnpm test:e2e -- tests/e2e/bm015-http-workforce.spec.ts`: final run 5/5
  passed. The preceding focused run passed 4/5; operation 7's HTTP request already returned its
  contracted 200, but the new persistence assertion queried a test-only column name that does not
  exist (`subject_membership_id`). Changing that assertion to select the canonical
  `employee_membership_id` under the contracted alias resolved the only failure; no production
  behavior or coverage was weakened.
- One normal final `corepack pnpm check` passed: environment, lint, all package typechecks,
  contracts, 27 unit files / **432 tests**, migration replay, 26 integration files / **535 tests**,
  build, and **50 browser tests**. The build emitted the baseline nonfatal Better Auth static-page
  schema diagnostics; browser tests emitted expected negative-auth and client-IP warnings.
- `git diff --check` passed. No skip/todo/focused declaration was introduced. Contract inventory
  recount found exactly 22 target operations.
- No protected Foundation repair file or migration 001–041 differs from required direct parent
  `02b8f89dedd366468043b6a07d936ce7afd3b2c0`. No public/generated contract, event, dependency,
  lockfile, worker, auth, workflow, shared test configuration, or UI file is in Application scope.
  Migration SHA-256 values are: 038
  `e806fb37adbf204f821a453c7699640728080d327857fbeecd6790c9a4552865`; 039
  `f15f0ac6caddb55b3d8b417c7ad2bf49e45f93e9d0c9d2a7cd51d6decaeda0d6`; 040
  `cab4062e60cac3bd04d3bc0e69df10c99b3cd5e15db7c9bb419adcee29a8cd68`; 041
  `00b1dae4b25b4ac23d45665c6dfed81736daee6d9b1e396b610a77b460385f45`.
- The first preconfiguration `env:check`/build attempt failed closed because `BM_ENV` was unset;
  the first infrastructure start failed because the documented PostgreSQL binary path was not
  configured. An ignored synthetic `.env` then selected the isolated native PostgreSQL 18.6
  cluster at loopback port 55650. These were environment setup failures, not product findings.
- Foundation repair commit `02b8f89dedd366468043b6a07d936ce7afd3b2c0` is the required direct
  parent. The Application commit is intentionally separate. No push, PR, merge, deployment,
  external account change, additional worktree, or subagent occurred.
