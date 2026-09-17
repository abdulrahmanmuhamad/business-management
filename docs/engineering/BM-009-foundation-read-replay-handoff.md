# BM-009 Foundation read and replay hardening handoff

Status: implemented on `codex/bm009-foundation-read-replay` from approved starting
SHA `97d04fd7beeaa8b3e51e61ed19fdadd34b29254b`. Timestamp portability remediation
starts at `8778a29f56454430f6fe3d374f7eb291b0dc4754`. Independent Foundation QA is
required before merge. This handoff does not authorize a push, pull request,
merge, deployment, Workforce resumption, or BM-010 work.

## Migration 029 and ownership boundary

`029_bm009_schedule_read_replay_hardening.sql` remains local and unmerged; this
remediation modifies 029 directly and does not add 030. After approval/merge it is
forward-only. Migrations
001-028 remain byte-identical to the approved starting SHA. Public OpenAPI,
JSON Schema, event, and example contracts are unchanged.

Foundation owns the authenticated database read, immutable scheduling lineage,
and schedule-command replay ordering. Workforce continues to own HTTP cursor
encoding/HMAC, snapshot fingerprints, pagination, response mapping, HTTP errors,
rate limiting, and route orchestration. No HTTP cursor semantics were moved into
PostgreSQL.

## Current published schedule projection

Workforce imports `getCurrentPublishedScheduleProjection` from `@bm/database` and
passes only:

- `sessionId`
- optional `supportGrantId`
- `locationId`

The typed result contains the authorized location label/timezone, nullable current
schedule ID/version/status, nullable persisted BM-009 `fromDate`/`throughDate`, and
the complete current assignment array. Every assignment contains its ID/version,
schedule ID, retained subject membership ID, location ID/label, timezone, local
date and local/resolved interval, grace seconds, responsibilities, and published
state.

An authorized location without a current published schedule returns one typed
empty projection with null schedule fields and `assignments: []`. Inaccessible,
foreign-tenant, wrong-location, ordinary employee, unassigned, and
platform-administrator-only requests return generic `null`. Owner/partner and an
explicitly delegated exact-location manager require current `schedules:view`
authority. READ_ONLY and FULL support reads require the current administrator,
approved non-expired exact location, `schedules`, `view`, and `schedule` field
scope.

The projection selects the unique current `published` schedule and only
`published` assignments belonging to that exact schedule. Superseded schedules
and superseded/revoked assignments are excluded. Rows are ordered by assignment
UUID. The assignment-to-employee-location join returns the immutable subject
membership fact without requiring that relationship or membership to remain
active; current caller authority, not subject status, controls visibility.

Both this projection and `getScheduleAssignmentContext` serialize resolved
instants as RFC3339 UTC with `+00:00`, preserving PostgreSQL's fractional precision
(up to six digits, trailing fractional zeros omitted; no decimal point for whole
seconds). For example, the canonical pair is `2026-09-14T11:00:00+00:00` and
`2026-09-14T19:00:00+00:00`. A microsecond pair is
`2026-09-14T11:00:00.123456+00:00` and
`2026-09-14T19:00:00.654321+00:00`. No JavaScript `Date` conversion is involved.
`localDate`, `localStartAt`, `localEndAt`, the IANA location timezone, and persisted
instants retain their original semantics and values.

Migration 029 applies `SET TimeZone = 'UTC'` only to these two read functions,
alongside `SET search_path = pg_catalog`. PostgreSQL's JSON timestamp encoder
therefore produces ISO/RFC3339 output even under a non-ISO caller DateStyle; the
function-local setting restores the caller timezone on return, including empty
and denied reads. No role, database, host, CI, or environment timezone change is
required. The native Windows PostgreSQL 18.6 regression starts with
`America/New_York` and no role/database timezone override.

Every JSON construction introduced/replaced by 029 was inspected:

| Function / JSON structure | Timestamp audit |
|---|---|
| `get_current_published_schedule_projection`: empty projection | No instant fields. |
| Same function: populated projection / assignment aggregate | Only `resolvedStartAt` and `resolvedEndAt` are `timestamptz`; both inherit function-local UTC. Range/local dates and local timestamps remain wall-clock facts. Responsibility aggregate contains text only. |
| `get_schedule_assignment_context`: returned context | Only `resolvedStartAt` and `resolvedEndAt` are `timestamptz`; both inherit function-local UTC. All other time facts are local dates/timestamps or integer offsets/grace. Responsibility aggregate contains text only. |
| `apply_schedule_override`: fingerprint JSON | Copies the supplied replacement JSON unchanged; it does not serialize the parsed `timestamptz` variables. Existing exact-payload identity remains unchanged. |
| Same function: audit, outbox including affected periods, stored result/replay | IDs, strings, versions and a business date; no typed `timestamptz` serialization. Existing stored response and event definitions remain unchanged. |

No unrelated historical function was modified, and the override function body,
authorization/replay order, ACLs, RLS and schema are unchanged.

No new index is required. Schedule discovery uses
`schedule_versions_one_current_published_idx`; assignment selection uses the
existing tenant/schedule-version index and sorts at the known publication cap of
1,000 rows. The responsibility lookup uses its existing tenant/assignment primary
key. There is no calendar scan or date iteration.

## Workforce assignment-list algorithm

Delete the four-digit calendar discovery loop, all date probing, and the
per-assignment `getScheduleAssignmentContext` loop. For every assignment-list HTTP
request, including a cursor page:

1. Call `getCurrentPublishedScheduleProjection` exactly once.
2. Map only the frozen public Assignment fields.
3. Canonically sort by assignment ID.
4. Compute/verify the Workforce-owned signed cursor snapshot.
5. Apply Workforce-owned keyset pagination.

A cursor request re-fetches this one bounded projection. If the current schedule
or assignment versions no longer match the signed snapshot, Workforce returns the
frozen conflict response. Foundation call count is O(1): one transaction/capability
for authorized-empty and one for a 1,000-assignment schedule.

## Assignment context lineage

`ScheduleAssignmentContext` now includes nullable `supersededByAssignmentId`.
The exact context read continues to require current caller schedule-view authority,
but it does not require the assignment subject membership or employee-location
relationship to remain active. No email, payroll, support, audit, or other private
fields were added.

## Override replay ordering

Before 029, `bm.apply_schedule_override` validated the replacement's current
membership and employee-location status before reserving/replaying the idempotency
command. A later subject revocation therefore blocked a valid completed replay.

Migration 029 replaces the function with the same signature and this order:

1. Resolve the authenticated session and immutable target/schedule location.
2. Recheck current caller `schedules:approve` mutation authority.
3. Validate and parse the request sufficiently to reproduce the exact command
   fingerprint.
4. Reserve/replay the command.
5. Return the stored response immediately on an identical completed replay.
6. For a new command only, reject stale target/schedule state or versions.
7. For a non-stale first execution only, validate current replacement membership,
   employee-location effectiveness, and overlap state.
8. Perform the existing assignment, override, audit, outbox, and idempotency
   mutation atomically.

This preserves the required distinctions:

- same key plus same payload: stored replay, even after replacement membership or
  employee-location revocation;
- same key plus changed payload: `BM409` idempotency conflict;
- new key after success: `BM409` stale target before mutable replacement checks;
- revoked/non-current target under a new key: `BM409`, no mutation and no retained
  command reservation;
- caller authority revoked after success: `42501`, with no stored response leak.

## Workforce override replay algorithm

For a still-published target, retain the normal first-execution path and resolve
the requested replacement subject through the current resolver.

For a superseded target with `supersededByAssignmentId`:

1. Load the target context under current caller view authority.
2. Load the resulting assignment context using `supersededByAssignmentId`.
3. Verify the resulting context's retained `subjectMembershipId` equals the
   requested public replacement subject membership.
4. Reconstruct the exact original replacement `employeeLocationId`, local/resolved
   interval, UTC offsets, responsibilities, and other fingerprint inputs from the
   immutable resulting assignment fact.
5. Reconstruct the original expected target version from the immutable transition:
   the superseded target's current version is the original expected version plus
   one.
6. Call Foundation with the same public-derived replacement, reason, and
   Idempotency-Key.
7. Foundation rechecks current caller authority and returns the stored result.

Do not cache replay responses in process memory. Do not re-resolve an inactive
subject merely to replay a completed command.

Use the same canonical `+00:00` timestamp spelling on first submission and when
reconstructing a command from context. Foundation fingerprints the supplied JSON;
it does not reinterpret differently spelled timestamps as the same payload.
In particular, an older command submitted with `Z` is not interchangeable with a
reconstructed `+00:00` command under the same key. This remediation does not
rewrite existing idempotency records or add semantic payload normalization.
The portability regression submits canonical facts, revokes membership or
employee-location status, reconstructs those exact facts from context under UTC,
New York and Kathmandu, and verifies the original stored result is replayed.

## Security, rollout, and rollback

All three affected functions are static, schema-qualified `SECURITY DEFINER`
functions with fixed `search_path = pg_catalog`, owned by `bm_queue_executor`.
Execution is granted only to `bm_app` and revoked from `PUBLIC` and `bm_worker`.
No table ACL, RLS policy, package, environment variable, external provider, or
public contract changed.

Deploy migration 029 before a Workforce build imports the new typed function or
uses `supersededByAssignmentId`. Operational rollback is to disable/revert that
consumer while retaining migration 029 and all immutable schedule, assignment,
audit, outbox, and idempotency history. Any database correction must be a later
reviewed forward migration; never remove 029 or rewrite migrations 001-028.

## Timestamp portability remediation evidence (2026-09-16 local)

Task: BM-009 Foundation Read + Replay Hardening, independent-QA timestamp finding.
Requirements: assignment sections 4, 7-10, 12-23, 27-32; retained P1-01, P1-03,
P1-04, P1-06, P1-19, P1-21 and permission invariants INV-01/02/05.
Remediation starting SHA: `8778a29f56454430f6fe3d374f7eb291b0dc4754`.
Approved main/base: `97d04fd7beeaa8b3e51e61ed19fdadd34b29254b`.
Only this handoff, migration 029, its checksum assertion in `migrations.test.ts`,
and `bm009-foundation-bridge.test.ts` change. No dependency, lockfile, public
OpenAPI/schema/event/example, Workforce route or runtime wrapper changes.

The root cause was PostgreSQL's session-sensitive `timestamptz` JSON encoder.
The original 22-test focused suite reproduced 21 passes / 1 failure on native
PostgreSQL: `07:00:00-04:00` / `15:00:00-04:00` instead of the exact expected UTC
strings. Both newly added portability cases also failed against original 029,
then passed with the two function-local settings. The runtime reports PostgreSQL
18.6, x86_64-windows / MSVC; `TimeZone=America/New_York`, `DateStyle=ISO, MDY`.
There are no `TimeZone` entries in `pg_db_role_setting`, and normal gate processes
have no `PGOPTIONS`, `PGTZ`, or `TZ` override. The isolated cluster is this
worktree's `.local/postgres-data`, loopback port 55440. The configured binary path
is shared read-only; no other task's data directory was used.

| Caller setting | Exact projection/context start | Exact projection/context end |
|---|---|---|
| Native America/New_York, ISO DateStyle | `2026-09-14T11:00:00+00:00` | `2026-09-14T19:00:00+00:00` |
| UTC, SQL/DMY DateStyle | `2026-09-14T11:00:00+00:00` | `2026-09-14T19:00:00+00:00` |
| America/New_York, SQL/DMY DateStyle | `2026-09-14T11:00:00+00:00` | `2026-09-14T19:00:00+00:00` |
| Asia/Kathmandu (+05:45), SQL/DMY DateStyle | `2026-09-14T11:00:00+00:00` | `2026-09-14T19:00:00+00:00` |

The same four configurations preserve `.123456` on the start and `.654321` on the
end exactly. Assertions compare complete JSON serialization as strings in
addition to exact fields; they do not parse timestamps into JS Dates or substitute
epoch equality for representation checks. Separate SQL equality assertions check
the persisted instants. Whole-second reconstruction replays after membership
revocation; microsecond reconstruction replays after employee-location
inactivation. Each read is followed by a separate query on the same connection
checking caller TimeZone and DateStyle. Empty projection and denied context paths
also restore settings. Full retained assignment/schedule/override/audit/outbox/
idempotency snapshots remain unchanged by reads and stored replays.

Local evidence logs are retained under ignored
`.local/bm009-portability-evidence/`. Commands below ran from this worktree.
No test expectation, timeout, skip, or environment default was weakened.

| Actual command / gate | Result |
|---|---|
| `node --version` | PASS: v24.21.0. |
| `corepack pnpm --version` | PASS: 12.3.4. |
| `corepack pnpm install --frozen-lockfile` | PASS on access-authorized retry; initial sandbox attempt could not remove existing module contents (access denied). No dependency/lockfile change. |
| `corepack pnpm env:check` | PASS, development configuration. |
| `corepack pnpm dev:infra` | Initial restricted-token native startup failed; authorized retry auto-selected existing worktree Docker service. |
| `corepack pnpm dev:infra:stop` | PASS: stopped only this worktree Docker project and retained volume. |
| `$env:BM_INFRA_MODE='native'; corepack pnpm dev:infra` | PASS: native 18.6 cluster in this worktree; no timezone override. |
| `node .local/bm009-portability-evidence/native-config.mjs` | PASS before/after diagnostic: native New York, no persistent timezone settings or normal-process timezone environment override. |
| `corepack pnpm db:migrate:test` before edit | PASS: clean 001-029 original baseline on native 18.6. |
| `corepack pnpm exec vitest run --config vitest.integration.config.ts --no-file-parallelism tests/integration/bm009-foundation-bridge.test.ts` before fix | Expected FAIL: 21/22; reproduced exact independent-QA finding. |
| Same focused command with `-t 'timestamp portability'`, before fix | Expected FAIL: both new cases fail against original 029 (22 unrelated cases excluded by name filter). |
| `corepack pnpm db:reset:test` after edit | PASS: reset only disposable local test fixture schema/history and applied 001-modified 029. No applied checksum was manually edited. |
| `corepack pnpm db:migrate:test` after edit | PASS: all 29 unchanged on immediate replay. |
| `corepack pnpm exec vitest run --config vitest.integration.config.ts --no-file-parallelism tests/integration/bm009-foundation-bridge.test.ts tests/integration/migrations.test.ts` | PASS: 57/57, comprising BM-009 24 and migrations 33; native configuration. Includes separate clean database 001-029 installation/replay and exact 001-028 byte comparisons to approved base. |
| `corepack pnpm lint` | PASS, including intended lint-diagnostic probe. |
| `corepack pnpm typecheck` | PASS for all workspaces. |
| `corepack pnpm contracts:check` | PASS: OpenAPI 3.1, JSON Schema 2020-12, 17 event bindings, 80 examples (51 valid / 29 expected invalid). |
| `corepack pnpm test:unit` | Initial run: 197/198, unrelated auth-module-load test exceeded existing 20-second timeout while gates overlapped. Unchanged rerun: PASS 198/198 across 12 files. |
| `corepack pnpm test:integration` | PASS: 313/313 across 13 files, normal native configuration. |
| `$env:PGOPTIONS='-c TimeZone=UTC'; node .local/bm009-portability-evidence/native-config.mjs; corepack pnpm exec vitest run --config vitest.integration.config.ts --no-file-parallelism tests/integration/bm009-foundation-bridge.test.ts` | Diagnostic only: verified UTC session startup; PASS 24/24. Environment scoped to this shell/child process only; no role/database/host/.env change. Subsequent normal connection verified New York again. |
| `corepack pnpm build` | PASS on access-authorized retry; initial sandbox attempt hit EPERM on existing `packages/contracts/dist` files. |
| `corepack pnpm test:e2e` | PASS: 11/11 on local headless Chrome, including auth, evidence, health and database-outage recovery. |
| `corepack pnpm check` | PASS, exit 0 under unchanged native configuration: env/lint/type/contracts, 198 unit, 313 integration, build, 11 E2E. Access-authorized execution allows existing build-output writes; no timezone override. Final connection again reports New York and no role/database timezone settings. |
| `git diff --check` | PASS. |

Core acceptance remains green: authorized-empty and 1,000-row wrapper tests each
use exactly one capability; the real database returns 1,000 ordered assignments.
No calendar scan or context-per-assignment loop was introduced. Current-only
filtering, retained membership/location facts, immediate replay, membership-revoked
replay, employee-location-revoked replay, caller-authority-revoked `42501`,
same-key changed-payload `BM409`, new-key stale-target `BM409`, and revoked-target
no-mutation behavior all passed. MG-03 (`schedule-foundation`), BM-007 (`auth-*`),
MG-02 (`evidence-queue`, `capability-confidentiality`) and BM-008
(`evidence-foundation`, `evidence-upload-context`, `bm008-ingestion-foundation`)
passed in the complete native integration run. No new security/privacy failure
was observed; this is local synthetic evidence, not production validation.

Migration 029 SHA-256:
`8d37757ed295bef2d539048e8f3295aac319aa0d932861fedda143aa71086f39`.
Migrations 001-028 remain byte-identical to approved base; no 030 exists.
No configuration change is needed by consumers. Existing disposable databases
with the earlier local 029 checksum need the documented test reset; approved
environments at 028 apply the modified 029 after independent approval.

The next dependency-ready action is independent QA of the final remediation SHA.
Only after approval and merge may the separate Workforce owner consume the
canonical projection/context contract. Workforce has not resumed and BM-010 has
not started. Nothing has been pushed, PR'd, merged or deployed. The rollout and
history-preserving rollback rules above remain unchanged.
