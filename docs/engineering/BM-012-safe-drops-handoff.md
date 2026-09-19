# BM-012 Operations / Safe Drops handoff

Status: developer-revalidated candidate on `codex/bm012-safe-drops`. Original
frozen application candidate `d867930455cef73051a990c12ef44c4a81a5cdf5`
and approved repaired main `33ef3e80d9440f99eca1d3e862f742a7136b7382`
are preserved as parents of merge commit
`a1f39022f809c417df9e95a5d9d7e76e14302d51`. Fresh independent exact-SHA QA
and merge approval remain required. This handoff does not authorize a push, pull
request, merge, deployment, BM-014, BM-024A, or another MG-04 consumer slice.

## Delivered public boundary

BM-012 adds only the three frozen application routes:

- `POST /api/v1/locations/{locationId}/safe-drops`;
- `GET /api/v1/locations/{locationId}/safe-drops`;
- `GET /api/v1/locations/{locationId}/safe-drops/{recordId}`.

Corrections, cancellation, totals-only APIs, validated import, accounting
destinations, PNC reconciliation, and UI are deliberately absent. `Liquid Cash`
is passed through only as the approved existing-cash movement classification.

The web layer calls the approved `createSafeDrop`, `getSafeDrop`, and
`listSafeDrops` Foundation exports through `apps/web/lib/operations.ts`. It has
no Safe Drop SQL and does not reproduce schedule, live-access, temporary
coverage, role/delegation, support, business-calendar, money, evidence, or PNC
machine policy. Migration 032 remains immutable. BM-012 now depends on approved
Foundation migration `033_mg04_business_day_concurrency.sql`, SHA-256
`26a36da3b4d79999481460872759cfa3a34904475c4b43da3231189003e1ae10`.
No migration 034 exists, and no BM-012 application code changed after the main
merge.

## Request and response boundary

`packages/domain/src/operations.ts` accepts exactly the frozen
`SafeDropCreate` properties, rejects every unknown property, preserves money as
a decimal integer string, enforces the category-dependent public machine shape,
and projects only the exact frozen `SafeDrop`, `SafeDropPage`, and
`SafeDropTotals` keys. It never accepts tenant, actor, author/provenance,
business-date, authority, support, machine snapshot, version, status, audit, or
snapshot authority from the client.

POST requires the established same-origin check, authenticated current session,
selected tenant, per-actor/tenant/operation rate limit, strict JSON body, and a
1-128 character `Idempotency-Key`. Success and replay return HTTP 201 with the
same exact public record; a changed payload maps to 409 only after Foundation
rechecks current authority. All three routes return `no-store, private` with the
existing bounded error shape. Foundation failures are mapped narrowly to
400/401/403/404/409/422/429/503; database messages are not serialized. In
particular, D-20 `BM422` remains HTTP 422.

List requires one strict `business_date`, accepts only `limit` 1-100 (default
50) and an optional signed cursor, and returns Foundation full-day totals rather
than page-derived totals. The HMAC cursor is versioned and bound to actual actor,
session, tenant, location, selected support grant, business date, projection,
snapshot ID, as-of time, limit, and the Foundation keyset. A malformed, modified,
cross-session, cross-actor, or scope-rebound cursor is 400. A valid continuation
whose returned Foundation snapshot no longer matches is 409; it never silently
starts a fresh sequence.

## Privacy and authority properties

The public projection exposes `original_author_id`, `pnc_machine_id`, and
`evidence_ids` only as frozen. It omits author kind, actual actor/support grant,
employee-location and authority context, machine label/provider/version/effective
snapshot, evidence object versions/storage, head/revision IDs, command or audit
receipts, and idempotency internals. Unknown, cross-tenant, and wrong-location
detail reads use the same non-disclosing 404 result.

Current session and Foundation authority are evaluated on every create, replay,
get, and list. A shift assignment UUID is never treated as bearer authority,
pre/post live grace is not Safe Drop write coverage, READ_ONLY support cannot
create, and FULL support remains limited by the current selected grant and
platform-administrator state. No application logging was added.

## Validation coverage

Focused tests cover strict parsing/injection rejection, exact projections,
string money above JavaScript's safe-integer range, bounded error mapping,
cursor signatures and every scope binding, real PostgreSQL create/get/list
authorization, temporary coverage, owner/delegated manager/support matrices,
evidence and machine isolation, idempotency residue, full-day pagination,
same-timestamp keysets, old/fresh snapshots, explicit empty-day zero totals,
and authoritative JSON Schema validation.

The route-level Playwright journey exercises the deployed Next handlers for
origin failure, authentication, missing idempotency, body injection, malformed
machine shape, 201 create/replay, 409 changed payload, 422 exact-storage
overflow, list query bounds, private caching, signed cursor continuation and
tampering, exact public shapes, GET, and non-disclosing 404 behavior.

Repaired-Foundation validation evidence:

| Scope | Result |
|---|---|
| Operations/cursor unit | PASS: 2 files / 40 tests |
| Safe Drop PostgreSQL application integration | PASS: 1 file / 12 tests on PostgreSQL 18.6 |
| Safe Drop browser/API journey | PASS: 1 test |
| Original BM-012 two-create race | PASS: Reg and Liquid both succeeded; one business day and two distinct operation records |
| Repeated BM-012 race before broad gates | PASS: 25/25 fresh randomized fixtures; no 23505, false BM409, or false BM422 |
| MG-04 Foundation regression | PASS: 1 file / 37 tests before and after aggregate validation |
| BM-011 through BM-007, MG-03/MG-02, access/auth/evidence/scheduling sweep | PASS: 16 files / 320 tests |
| Clean install and replay | PASS: PostgreSQL 18.6 migrations 001-033 applied, then replayed unchanged |
| Populated upgrade | PASS: exact 032 state upgraded through only 033 without data or function-security drift |
| Full unit | PASS: 21 files / 300 tests |
| Full integration | PASS: 19 files / 414 tests |
| Full E2E | PASS: 16 tests |
| Contracts | PASS: OpenAPI 3.1, JSON Schema 2020-12, 17 events, 83 examples |
| Aggregate `pnpm check` | PASS |
| Post-aggregate BM-012 race | PASS: 10/10 fresh randomized fixtures |

The exact final-SHA individual and aggregate gate evidence is reported in the
terminal handoff. The first broad unit invocation found a test-fixture attempt
to construct an invalid newline HTTP header; the fixture was corrected to call
the parser with a synthetic header interface, after which the focused suite
passed. The first Safe Drop integration invocation exposed a synchronous
Foundation overflow throw in the test harness; wrapping that invocation at the
route-equivalent async boundary corrected the harness, and the suite passed.
The first lint invocation found one unused test type import; removing it made
lint pass. These were test-only corrections, not weakened production behavior.

The former completion blocker was reproduced by the original candidate as an
intermittent `business_days_pkey` conflict during two distinct valid creates for
one previously unmaterialized day. Approved Foundation commit
`35db2d44883b1d8bc559cff8dd5ec5dc8a19d726` and migration 033 converge every
equivalent uniqueness race before re-reading and validating the authoritative
day. Revalidation observed one shared business-day row, two operation records,
and no false 23505/BM409/BM422 across the original probe, 25 pre-gate repetitions,
the complete suites, and 10 post-check repetitions. The blocker is resolved.

Initial revalidation environment failures are retained: Windows denied the
native PostgreSQL background start under the restricted token, while the same
documented worktree-scoped start succeeded under the approved host token. The
first frozen install attempt hit the recurring restricted-token
`ERR_PNPM_PACKAGE_MANAGER_REMOVE_MODULES_DIR`; the unchanged out-of-sandbox
rerun passed with an up-to-date lockfile. Neither failure changed source or test
expectations.

## Configuration, deployment, and rollback

BM-012 adds no dependencies, environment variables, event versions, contract
changes, background jobs, or production service requirements. The only new
database prerequisite is the already-approved Foundation migration 033; BM-012
does not own or modify it. Tests used the repository-documented portable
PostgreSQL 18.6 runtime in ignored `.local` state on an isolated loopback port;
this is not a deployable artifact.

Deployment requires approved MG-04 migrations 032 and 033 before the normal web
application release. Rollback is application-code revert/disable of these three
routes; migration 033 should be retained because restoring the 032 function
bodies would reintroduce the concurrency race. Do not delete Safe Drop records,
rewrite migrations 032/033, or remove retained audit/outbox history. Any later
database semantic gap requires a separately reviewed Foundation follow-up.
