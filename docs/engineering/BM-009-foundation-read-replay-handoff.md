# BM-009 Foundation read and replay hardening handoff

Status: implemented on `codex/bm009-foundation-read-replay` from approved starting
SHA `97d04fd7beeaa8b3e51e61ed19fdadd34b29254b`. The latest HIGH authorization
remediation starts at `c9865e9749f1997f616ce19f3d5777a36ada5f88`. Independent Foundation QA is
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

Migration 029 leaves the execution TimeZone unchanged. Each of the four resolved
instant fields uses `AT TIME ZONE 'UTC'` followed by the fixed
`to_char(..., 'YYYY-MM-DD"T"HH24:MI:SS.US')` pattern, trims trailing fractional
zeroes and then an empty decimal point, and appends `+00:00`. The six-digit `US`
component ensures trimming cannot consume whole-second digits. Numeric patterns
do not depend on DateStyle or locale. Local dates/timestamps use their existing
JSON encoding. No helper, new privilege, or JavaScript conversion is introduced.

The rejected function-level UTC setting also changed `CURRENT_DATE` inside
`schedule_action_authorized`, changing manager assignment effective dates.
Restoring TimeZone on return was insufficient: nested authorization had already
used the wrong date. Neither these reads nor any other installed `bm` function
now has a TimeZone GUC. `SET search_path = pg_catalog` remains. No role, database,
connection bootstrap, host, CI, or environment timezone override is needed. The
native Windows PostgreSQL 18.6 gates use `America/New_York` defaults.

Every JSON construction introduced/replaced by 029 was inspected:

| Function / JSON structure | Timestamp audit |
|---|---|
| `get_current_published_schedule_projection`: empty projection | No instant fields. |
| Same function: populated projection / assignment aggregate | Only `resolvedStartAt` and `resolvedEndAt` are `timestamptz`; both have explicit field-local UTC formatting. Range/local dates and local timestamps remain wall-clock facts. Responsibility aggregate contains text only. |
| `get_schedule_assignment_context`: returned context | Only `resolvedStartAt` and `resolvedEndAt` are `timestamptz`; both have explicit field-local UTC formatting. All other time facts are local dates/timestamps or integer offsets/grace. Responsibility aggregate contains text only. |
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

## Historical timestamp remediation evidence (superseded by HIGH remediation below)

This section records the prior run at `c9865e9`, which independent QA subsequently
rejected for authorization/date coupling. Its passing gates did not cover manager
date boundaries. References below to function-local UTC and the old checksum are
historical only; they are not the current implementation or acceptance evidence.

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

## Latest HIGH authorization remediation (2026-09-16 local)

Task: **BM-009 Foundation Read + Replay Hardening**. Starting SHA:
`c9865e9749f1997f616ce19f3d5777a36ada5f88`; approved main/base:
`97d04fd7beeaa8b3e51e61ed19fdadd34b29254b`. This section supersedes the rejected
timestamp evidence above. Requirements: current remediation sections 1-39;
P1-01/03/04/06/19/21 and INV-01/02/05. Only migration 029, the Foundation bridge
integration tests, migration checksum test, and this handoff change. No table
schema, public API, event, example, dependency, lockfile, or Workforce route changes.

The HIGH root cause was changing function execution TimeZone while calling the
existing MG-03 authorization helper, which compares assignment dates with
`CURRENT_DATE`. UTC serialization and session-local manager authorization must
use independent clocks. Both reads now format only `resolvedStartAt` and
`resolvedEndAt` using the explicit SQL conversion described above. The override
command, hash algorithm, authorization helpers, policy dates, RLS, ACLs and all
local scheduling facts are unchanged.

### Boundary, timestamp and replay evidence

Two separate permanent regressions invoke both real SECURITY DEFINER reads under
the application role. A SQL query selects a differing-date zone from
`Etc/GMT+12` and `Pacific/Kiritimati` (26 hours apart), without depending on a
particular hour or changing process/role/database defaults. Dates are derived
from the same application transaction, never JavaScript Date. Each manager has
an exact-location assignment and an explicit scheduling grant. The today fixture
uses an inclusive one-day interval, detecting substitution of either an earlier
or later UTC date. Both tomorrow and through-today tests run independently.

Fixture development first hit a misspelled table name, then exposed the existing
date-edit authority-reconciliation trigger. The final tests delegate after the
fixture date update and assert exactly one assignment row was updated. Against
the rejected 029, both final cases failed for the actual authorization bug:
tomorrow's manager received a populated projection, and today's manager received
null. After the SQL fix both reads pass both boundaries.

| Measurement | Actual result |
|---|---|
| Selected session zone | `Etc/GMT+12` |
| Session CURRENT_DATE / UTC date | `2026-09-16` / `2026-09-17` |
| Manager active_from = tomorrow | `2026-09-17`: projection/context denied (`null`) |
| Manager active_from / active_until = today | `2026-09-16` / `2026-09-16`: projection/context allowed |
| Same-session CURRENT_DATE before / after | `2026-09-16` / `2026-09-16` |
| Same-session TimeZone before / after | `Etc/GMT+12` / `Etc/GMT+12` |
| Populated, empty/missing, denied read paths | Settings unchanged for projection and context; context has nullable missing/denied output |
| Installed `bm` function TimeZone configurations | Zero; inspected all `bm` function configs, including nested helpers |

Exact projection **and** retained-context values:

| Session zone | Whole-second start / end | Microsecond start / end |
|---|---|---|
| UTC | `2026-09-14T11:00:00+00:00` / `2026-09-14T19:00:00+00:00` | `2026-09-14T11:00:00.123456+00:00` / `2026-09-14T19:00:00.654321+00:00` |
| America/New_York | `2026-09-14T11:00:00+00:00` / `2026-09-14T19:00:00+00:00` | `2026-09-14T11:00:00.123456+00:00` / `2026-09-14T19:00:00.654321+00:00` |
| Asia/Kathmandu | `2026-09-14T11:00:00+00:00` / `2026-09-14T19:00:00+00:00` | `2026-09-14T11:00:00.123456+00:00` / `2026-09-14T19:00:00.654321+00:00` |

All strings and complete serialized projections/contexts compare exactly.
Non-default `SQL, DMY` DateStyle passes; independent probes also compare
`ISO, MDY` to `SQL, DMY`. An added `.12` / `.000001` case checks fractional
trimming and leading fractional zeroes. Whole seconds omit the decimal point;
no `.000000`, `Z`, `+00`, millisecond truncation, or epoch-only comparison.

Permanent tests compare the original replacement JSON with reconstruction from
retained context and compare **original hash = reconstructed hash = stored hash**
using the real `bm.schedule_command_hash`. They replay the stored result after
subject membership or employee-location revocation, without changing any retained
table snapshots. The independent microsecond fixture's three hashes were all
`8710e609fe773023b1ecb12bd9eadefeaee6efa598d602dad7b08b0dd3882fb2`.
This proves Foundation compatibility for the prescribed first-command `+00:00`
spelling; it does not claim Workforce routes were resumed or tested. A first
command using `Z` still has a different payload hash, as documented above.

### Independent temporary probes

The separate `bm009-temporary-probes.test.ts` created its own synthetic tenant,
actors, real sessions, grants and schedule. It was executed successfully and then
removed. The runner asserted 32 successful numbered probes; evidence is retained
in ignored `.local/bm009-timezone-evidence/probes.json` and `probes.log`.

| Probe IDs | Result |
|---|---|
| 1-3 | Different session/UTC dates; tomorrow denied; today allowed. |
| 4-6 | Owner and explicitly delegated partner allowed; manager wrong location denied. |
| 7 | READ_ONLY/FULL active exact-scope support allowed; wrong-scope, expired and revoked support denied; employee, unassigned identity and platform role alone denied. |
| 8-9 | Same-session TimeZone and CURRENT_DATE unchanged. |
| 10-15 | UTC/New York/Kathmandu projection and context strings equal, all microseconds retained, DateStyle independent. |
| 16 | Original, reconstructed and persisted fingerprints equal. |
| 17-18 | Real empty and 1,000-row wrapper calls each issue exactly one Foundation capability query; ordered IDs; no calendar/per-row context queries. |
| 19-20 | Factual projection survives subject membership and employee-location inactivation. |
| 21-23 | Immediate, subject-revoked and employee-location-revoked replay all return the original result. |
| 24 | Revoked current caller authority denies replay with `42501`. |
| 25-27 | Same-key changed payload, new-key stale target and revoked-target new command return `BM409`; revoked-target denial leaves counts unchanged. |
| 28-30 | `daily_pos_report` responsibility, 1020/2580 grace seconds and original location-template lineage preserved. |
| 31-32 | Audit count 22 before/22 after replay probes; outbox count 20 before/20 after. |

Permanent regression coverage additionally verifies current published schedule
selection, prior schedule exclusion, superseded/revoked row exclusion, assignment
ID ordering, foreign-tenant and same-tenant cross-location denial, real exact
manager authority, forced RLS, command-only ACLs and forged-GUC rejection.
All migration-029 functions retain SECURITY DEFINER, owner `bm_queue_executor`,
fixed `search_path = pg_catalog`, static schema-qualified SQL, PUBLIC/worker
execution revocation and `bm_app` capability access. No direct table ACL was added.

### Commands and gate results

All commands run from this worktree. Native PostgreSQL reports **18.6**, x86_64
Windows/MSVC, `TimeZone=America/New_York`, `DateStyle=ISO, MDY`; cluster data is
this worktree's `.local/postgres-data`, loopback port **55440**. No role/database
TimeZone setting exists; `PGOPTIONS`, `PGTZ`, and `TZ` are absent from gate
processes. Test-only transaction-local zone matrices do not alter those defaults.
No test expectation, timeout, skip, schema history, or configuration was weakened.
The separate 60-second temporary probe allowance was not a permanent test change.

| Actual command | Result |
|---|---|
| `node --version` | PASS: `v24.21.0`. |
| `corepack pnpm --version` | PASS: `12.3.4`. |
| `corepack pnpm install --frozen-lockfile` | PASS on access-authorized retry; initial sandbox run failed removing existing modules with access denied. Lockfile unchanged. |
| `node .local/bm009-timezone-evidence/config.mjs` | PASS: native defaults, no persistent/process timezone override; rejected pre-fix definitions recorded separately. |
| `corepack pnpm exec vitest run --config vitest.integration.config.ts --no-file-parallelism tests/integration/bm009-foundation-bridge.test.ts -t 'keeps manager'` | Final pre-fix run: expected FAIL, both authorization boundaries reproduced. Earlier fixture-development runs are recorded above. |
| `corepack pnpm db:reset:test` | PASS: selected disposable test schemas reset; clean 001 through modified 029 applied, no checksum-history edits. |
| `corepack pnpm db:migrate:test` | PASS: all 29 unchanged on replay. |
| `corepack pnpm exec vitest run --config vitest.integration.config.ts --no-file-parallelism tests/integration/bm009-foundation-bridge.test.ts tests/integration/migrations.test.ts` | PASS: 60/60 (27 Foundation bridge, 33 migrations), including clean disposable database and exact byte comparisons for 001-028. |
| `corepack pnpm exec vitest run --config vitest.integration.config.ts --no-file-parallelism tests/integration/bm009-temporary-probes.test.ts` | PASS: 1 runner, all 32 numbered independent probes; temporary file removed. |
| `corepack pnpm env:check` | PASS. |
| `corepack pnpm lint` | PASS. |
| `corepack pnpm typecheck` | PASS. |
| `corepack pnpm contracts:check` | PASS: OpenAPI 3.1, JSON Schema 2020-12, 17 events, 80 examples (51 valid/29 expected invalid). |
| `corepack pnpm test:unit` | First run: 197/198, existing auth-module-load test exceeded its unchanged 20-second timeout. Unchanged rerun PASS: 198/198 across 12 files. Both logs retained. |
| `corepack pnpm test:integration` | PASS: 316/316 across all 13 files. Includes migrations, BM-009 (27), MG-03, BM-007, MG-02 and BM-008. |
| `corepack pnpm build` | PASS on access-authorized retry. Initial sandbox attempt failed with TS5033/EPERM writing existing `packages/contracts/dist` outputs; no source changes were needed. |
| `corepack pnpm test:e2e` | PASS: 11/11 in local headless Google Chrome, covering authentication, private evidence, health and database-outage recovery. |
| `corepack pnpm check` | PASS, exit 0: env/lint/type/contracts, 198 unit, 316 integration, build, and 11 E2E. Access-authorized execution permits generated-file writes; native timezone configuration is unchanged. |
| `git diff --check` | PASS. |

The gate runner invoked the exact commands above sequentially; command timestamps,
exit codes and logs are in ignored `.local/bm009-timezone-evidence/gates.jsonl`.
The final code, including the exact caller-settings assertion, passed the combined
check. Diagnostic and temporary probe scripts are removed after recording results.

Build and check exit successfully but log Better Auth missing-table diagnostics.
A read-only catalog inspection confirmed the isolated local development `bm_dev`
database has no `bm_auth.users`, `bm_auth.sessions` or migration-history table.
The real test database is migrated and all integration/browser gates pass. Running
the development app would require its normal migration setup; this remediation
did not initialize that separate development database or run generated auth SQL.
The earlier unit import timeout is a remaining local test-flakiness observation,
not a change to the test limit. No new security/privacy failure was observed in
the corrected functions. Fresh independent QA remains required before merge.

Migration 029 SHA-256:
`af078938873c854f516f8efd2b23df92d2fdbf2db9be2f2616230eaf1a75106d`.
Migrations 001-028 are byte-identical to approved base; no 030 exists. Approved
databases at 028 apply modified 029 after approval. Existing disposable databases
with an earlier local 029 use the documented test reset. No timezone or other
consumer configuration change is required.

Next dependency-ready action: fresh independent Foundation QA of the exact final
SHA, then Lead/QA-approved merge. Workforce consumption is conditional on that
approval and merge. No Workforce or BM-010 work is authorized by this report.
Rollback remains consumer disable/revert with retained immutable history; after
merge, any database correction requires a reviewed forward migration. Never
reintroduce function-level UTC as a serialization fix.

No prior commit was amended. Nothing was pushed, PR'd, merged or deployed.
Workforce was not resumed and BM-010 was not started. The final task report records
the three new local commits and exact final SHA for independent QA.
