# P1-GAP-03 — weekly planned-versus-recorded workforce views

Date: 2026-10-12

Ticket: `P1-GAP-03 — Weekly Planned-versus-Recorded Workforce Views`

Branch: `codex/workforce-weekly-comparison`

Frozen starting SHA: `f2a21017b3bb6f3e05ee10334b9616f3d498b09c`

Required ancestor: `b31d9305d0c9713522009de654a106133cf5d24c`

The final local commit is reported in the handoff because a commit cannot contain
its own SHA. Preflight found the requested branch, a clean tracked and untracked
source state, `origin/main` equal to the frozen starting SHA, the required
ancestor, and migration head 062. The base was not rebased. Nothing was pushed,
merged, deployed, sent externally, or run against staging or production.

## Requirement mapping

| Requirement | GAP-03 evidence |
| --- | --- |
| P1-04 | Explicit location-local Monday–Sunday dates, previous/current/next navigation, and current effective published assignments including one-date overrides |
| P1-15 | Planned/recorded comparison, exact gross/break/net seconds, late/extra/no-log/unscheduled classifications, and separate employee-location scope |
| P1-21 | Responsive browser coverage, deterministic pagination, immutable migration history, conflict-safe snapshot traversal, and local synthetic recovery evidence |
| INV-03 | Exact timestamps and numeric second strings; no displayed decimal hours or time rounding are authoritative |
| INV-04 | The projection adds no mutation path; existing optimistic versions, immutable revisions, idempotency, audit, and cancellation rules remain authoritative |
| INV-06 | Source time-log/request/assignment identities and recorded planning context remain attributable; current schedule changes do not rewrite history |
| INV-07 | Planned presence and submitted records are explicitly not physical-attendance claims |
| AT-22/23 | Canonical 06:00–18:00 versus 06:15–18:30 oracle, exact breaks, overnight/week clipping, effective override, and retained log tests |
| AM-03 | Pending/rejected/cancelled requests add no recorded time; an approved exception is separate until its linked log exists, and that log counts once |
| AM-08 | Comparison remains employee-location and location scoped, exposes no rate/payday/earnings data, and never rounds time |

## Backend inventory and final behavior

The existing timekeeping projections already owned the authoritative time-log
intervals, breaks, immutable revisions, original planned context, flags,
unscheduled review state, and action capabilities. The scheduling schema already
owned published versions, assignments, overrides, replacement history, and
temporary coverage. GAP-03 does not replace those commands or create another
time, payroll, or attendance ledger.

Migration `063_weekly_workforce_comparison.sql` adds three bounded interval
indexes and two read functions:

- `bm.weekly_workforce_rows(...)` is an executor-only internal projection;
- `bm.get_weekly_workforce_comparison(...)` is the only `bm_app`-executable
  boundary. It authenticates the application session, resolves current
  authority, derives location-local week bounds, computes the complete summary,
  and returns one deterministic page.

No table, write command, audit event, outbox event, dependency, environment
variable, broad role grant, or event name/version was added. Ordinary reads have
no write, audit, outbox, or idempotency effect.

The application exposes:

- `GET /api/v1/me/workforce-week` for the authoritative self projection; and
- `GET /api/v1/locations/{locationId}/workforce-week` for the authoritative
  management projection.

Both routes strictly validate a Monday date, statuses, employee selector, limit,
and protected cursor. Canonical/generated OpenAPI, JSON Schema, examples, runtime
types, rate-limit classification, and current migration-head guards are updated.

The existing Workforce page now includes a `Planned versus recorded week`
region. It provides explicit week dates and location timezone, previous/current/
next controls, authorized employee and status selectors, complete totals, exact
row detail, load-more traversal, loading/error/empty states, and links to the
existing authorized time-log or unscheduled-work workflow. Week, employee, and
status selections persist in the URL across reloads. Employees receive a reduced
`My week` navigation entry and no coworker selector.

## Exact week, aggregation, and classification semantics

The database converts the chosen Monday to local midnight in the selected
location's authoritative IANA timezone. The interval is half-open:
`[Monday 00:00, next Monday 00:00)`. Work and each break are intersected with
that interval independently. Source intervals are never changed. An overnight
record can therefore contribute to two weeks without any instant being counted
twice. The same rule naturally produces 23-hour and 25-hour DST days; browser
timezone is not an input.

All durations and differences are elapsed seconds. The API serializes exact
numeric strings and the UI formats those values for display only. There is no
rounding tolerance, scheduled break invention, attendance threshold, or decimal-
hour input.

The complete summary is calculated over every authorized row matching the
selected filters, not the current page. Planned rows come only from the current
effective published schedule; superseded assignments do not add current planned
time. A log linked to a superseded assignment retains its original planned start,
end, employee, source, and revision, and receives `plan_context_changed` instead
of being silently moved to the current employee or dropped.

Rows can carry multiple applicable statuses:

- `upcoming` and `in_progress` describe planned shifts relative to the frozen
  request `as_of` and never imply a missing log;
- `no_submitted_log` applies only to a completed plan with no current submitted
  log and is not an absence claim;
- `recorded`, `late_start`, and `extra_recorded_time` preserve actual intervals;
- `temporary_coverage` and `approved_exception` expose the existing
  authorization basis rather than treating live-access grace as work authority;
- `plan_context_changed` exposes retained historical planning context; and
- `pending`, `approved`, `rejected`, and `cancelled` remain request rows separate
  from recorded totals.

The canonical example is exact: planned 06:00–18:00 and recorded
06:15–18:30 yields start `+900s`, end `+1800s`, and gross duration `+900s`
before breaks. The extra interval still requires existing temporary coverage or
a reviewed exception. `Recorded` means a submitted record, not verified physical
attendance.

An unscheduled request itself always contributes zero recorded seconds.
Pending, rejected, and cancelled requests remain visible but separate. Approval
alone does not add time. When approval materializes a linked log, only that log
contributes recorded time. Existing correction and re-review commands remain the
only way to change actual intervals or review state.

## Authorization and privacy matrix

| Actor/context | Projection | Required authority | Exclusions |
| --- | --- | --- | --- |
| Employee | Self only, including eligible retained personal history | Authenticated tenant membership and applicable own employee-location relationship | No coworker labels, counts, summaries, selectors, cursors, or management route |
| Owner/partner | Exact selected location | Current location access plus Operations `view` and Schedules `view` as resolved by existing policy | No implicit payroll/rate/advance fields |
| Manager | Exact selected location and authorized employee filter | Current exact-location Operations `view` **and** Schedules `view`; Operations defaults alone are insufficient | No permission union across locations and no coworker data without both capabilities |
| READ_ONLY support | Scoped management read only | Active owner-approved location/feature/action/field/time grant and actual support identity | No action capability or mutation |
| FULL support | Only the approved scope, with actual administrator attribution | Active owner-approved FULL grant plus the same requested scope checks | No owner protection bypass, impersonation, self-extension, or out-of-scope data |
| Platform administrator alone | None | Not applicable | No business data |

Action capabilities are projected per row from current authority. View does not
imply correction, cancellation, unscheduled review, schedule management, rate
setting, or payroll access. Tenant, location, employee, week, filters, effective
limit, actor/session/support context, and the relevant authorization/data head
are bound into the encrypted cursor. A concurrent correction, decision,
publication, override, relationship, or permission change makes later-page use
fail with a snapshot conflict instead of mixing totals or skipping/duplicating
rows. Inaccessible and nonexistent management scopes remain nondisclosing.

The response deliberately omits rates, earnings, paydays, payroll state,
payouts, advances, geolocation, and attendance conclusions. `summary.complete`
is true only because both projections fail closed unless the actor can see every
input in the selected scope.

## Pagination and query-plan evidence

The SQL boundary accepts only one week and limits pages to 1–100 rows. Sorting is
stable by interval, kind, and immutable row ID. The first page freezes `as_of`
and an authorization/data head fence; subsequent keys are returned only behind
an AES-GCM cursor bound to the authenticated request scope.

Natural-planner evidence used the final synthetic browser database without
disabling sequential scans or forcing an index. It contained 3,407 published
assignments, of which 28 belonged to the selected location/week. The interval
probe selected those 28 through an `Index Only Scan` on
`shift_assignments_weekly_current_idx`: one index search, 28 actual rows, zero
rows removed by index recheck, 28 heap fetches, 17 shared-hit blocks, zero shared
reads, and 0.184 ms execution. This demonstrates selected-week work amid 3,379
unrelated assignment rows rather than an output-limit-only fixture.

`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` on the authenticated comparison showed
page one returning 25 of 28 rows with a next key while the complete summary still
reported 28; the function call used 876 shared-hit blocks, zero reads, and
34.652 ms. The protected second page returned the remaining 3 rows, retained the
same summary of 28, returned no next key, used 1,032 shared-hit blocks, zero
reads, and 22.169 ms. These are local evidence values, not production latency
claims.

## Migration and preservation evidence

Migration 063 is forward-only and has canonical SHA-256
`023924387530a7b9c5578c2634cecdf78df212bb109b5c6a7f051e525f978ef8`.
The suite compares migrations 001–062 byte-for-byte to frozen starting SHA
`f2a21017b3bb6f3e05ee10334b9616f3d498b09c`; only 063 is new.

Both functions are owned by `bm_queue_executor` with `SECURITY DEFINER` and
`search_path=pg_catalog`. The internal row function is executable by no runtime
role. Only the authenticated public function is executable by `bm_app`; neither
is executable by `PUBLIC` or `bm_worker`. Runtime roles cannot assume the
executor role, and executor schema `CREATE` is revoked at migration end.

Fresh development and test databases applied through 063 and replayed unchanged.
Populated upgrade fixtures preserve tenants, locations, identities,
relationships, permissions, schedules, assignments, override/history, time
logs, operational records, audit, outbox, and idempotency facts. A real-runner
fixture appends a fault to 063 after exact 001–062. The transaction fails with
the ledger still at 62, both functions and the new index absent, executor schema
`CREATE` revoked, and protected tenant data unchanged.

Rollback is application rollback plus database restore/forward remediation; the
migration is not destructively reversed in place. The three added indexes and
two functions can be removed only in a separately reviewed forward migration.
There is no backfill and no business-row conversion.

## Validation evidence

Toolchain: repository-pinned Node 24.21.0, pnpm 12.3.4, and native PostgreSQL
18.6 on isolated loopback port 55552. All accounts and records were synthetic.

| Command / proof | Final result |
| --- | --- |
| base/branch/origin/ancestry/status/migration preflight | PASS; frozen SHA and head 062 confirmed before edits |
| `corepack pnpm install --frozen-lockfile` | PASS; no dependency or lockfile change |
| `corepack pnpm env:check` | PASS |
| `corepack pnpm db:migrate` and `corepack pnpm db:migrate:test` | PASS; 063 applied and replayed |
| `corepack pnpm db:seed:weekly-workforce-review` twice | PASS; first creation and safe idempotent rerun |
| `corepack pnpm lint` | PASS; zero warnings |
| `corepack pnpm typecheck` | PASS; all workspaces |
| `corepack pnpm contracts:check` | PASS; OpenAPI 3.1, JSON Schema 2020-12, 19 event bindings, 134 schema examples (84 valid/50 invalid), and 59 semantic examples |
| `corepack pnpm test:unit` | PASS; 49 files, 590 tests |
| focused GAP-03 integration | PASS; 4/4 canonical, authorization/paging, exception, history/clipping/DST cases |
| `corepack pnpm test:integration` | PASS; 41 files, 669 tests in 667.07 seconds |
| focused faulted-063 migration test | PASS; 1/1 with 95 unrelated migration cases skipped |
| full migration regression | PASS; 96/96 clean apply/replay, populated upgrade, immutable-byte, and rollback cases in 394.28 seconds |
| `corepack pnpm build` | PASS; all workspaces and 46 Next.js routes/pages, including both weekly APIs |
| focused GAP-03 Playwright | PASS; 1/1 desktop/mobile journey in 9.6 seconds, including stale management-filter removal from self view |
| `corepack pnpm test:e2e` | PASS; 78/78 browser tests in 3.6 minutes; outage database removed |
| natural `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` evidence | PASS; 28 selected of 3,407 assignments, exact 25/3 pages, complete 28-row summary |
| `git diff --check` | PASS; no whitespace errors |

Initial/setup failures are separated from final product evidence:

- invoking the system `pnpm` used unpinned Node/pnpm; the repository-required
  `corepack pnpm` toolchain installed and passed;
- the first local PostgreSQL port was occupied and the sandboxed background
  startup returned a restricted-token result; the isolated service started on
  55552 through the approved boundary;
- the initial lint found one unused seed helper and two obsolete checksum
  constants; removing those dead declarations produced the final clean result;
- the first focused cursor unit run accepted an invalid encoder input; encoder
  validation was added and all three focused cases then passed;
- the first full unit run found the expected canonical contract hash and
  employee navigation fixture changes. A shell-chain test crossed its existing
  five-second budget only while a full migration suite was running concurrently;
  it passed in the final serialized unit run with the original timeout. No
  timeout, retry, skip, or assertion was weakened;
- the first focused browser run passed product behavior but used an ambiguous
  pre-existing `Time Log` heading locator; the assertion now requests the exact
  heading and the journey passed;
- the first migration run had 84/95 passes and 11 stale lists ending at 062; the
  second had 94/95 and exposed one stale ledger count. Updating those head-only
  expectations produced the passing populated-upgrade case and final suite;
- two temporary query-plan helper attempts used the migration role and then the
  app role for fixture discovery; the final split inspector/application
  execution respected ACLs and produced the evidence above. The ignored helper
  was deleted.

## Idempotent local review fixture

The development-only seed creates fixed synthetic identities, two
America/New_York locations, an owner, delegated manager, and two employees; 35
published assignments; a canonical late/extra record with an exact break;
cross-location unrelated work; retained plan context; and pending, approved,
rejected, and cancelled unscheduled requests. A complete rerun validates the
fixture and exits without layering duplicate facts. A partial fixture fails
closed and asks for a fresh local database.

From the repository root with the ignored local `.env`:

1. `corepack pnpm dev:infra`
2. `corepack pnpm db:migrate`
3. `corepack pnpm db:seed:weekly-workforce-review`
4. `corepack pnpm dev`
5. Open `http://localhost:3052/sign-in` and request a code for one of:
   `gap03-owner@example.invalid`, `gap03-manager@example.invalid`, or
   `gap03-employee-a@example.invalid`.
6. Read the development-only captured code with
   `Invoke-RestMethod -Headers @{ Authorization = 'Bearer <AUTH_TEST_CAPTURE_TOKEN>' } 'http://localhost:3052/api/test/otp?email=gap03-owner%40example.invalid'`.
7. Open
   `http://localhost:3052/workforce?location=00000000-0000-4000-8000-000000000972&workforce_week=2026-10-05`.
8. Stop task-owned services with `corepack pnpm dev:infra:stop` after stopping
   `corepack pnpm dev` with Ctrl+C.

Owner walkthrough: review the complete two-employee summary, load the later page,
filter by employee/status, inspect exact planned/gross/break/net/variance values,
and open the canonical time log or request.

Delegated-manager walkthrough: sign in as the manager, select either authorized
location, confirm the same non-payroll comparison, then verify that removing
either Operations-view or Schedules-view authority removes the management
projection on the next request.

Employee walkthrough: sign in as Employee A, use `My week`, confirm there is no
employee selector or coworker summary, and open only the employee's own eligible
record/correction flow. The page states that a submitted record is not verified
attendance.

## Changed-file inventory

- Database: migration 063 and `packages/database/src/timekeeping.ts`.
- API/security: the two route files plus `workforce-api.ts`,
  `workforce-routes.ts`, and `business-rate-limit.ts`.
- UI: Workforce page/client, `weekly-workforce-comparison.tsx`, shared styles,
  and employee shell navigation.
- Contracts: canonical and generated OpenAPI, schemas, and examples.
- Operations: current-head build/release/backup/verification guards only.
- Review data: package seed command and `seed-weekly-workforce-review.mjs`.
- Tests: GAP-03 unit/integration/e2e files, migration preservation/rollback,
  contract hash, shell navigation, and current-head guard fixtures.
- Evidence: this acceptance report.

## Known limits, recovery, and next task

This ticket does not add pay, overtime, payroll consolidation/settlement,
attendance/geolocation, reports/exports, notifications, cross-location financial
aggregation, or deployment. It does not infer missing attendance or validate the
truth of submitted work. It does not change schedule replacement/review,
time-log correction, unscheduled review, or live-access policy.

Local PostgreSQL data and the ignored `.env` are review-only plaintext on the
developer machine. No container, external network, cloud resource, remote
repository, account, or provider was created. Final service/process cleanup and
the clean committed status are reported in the handoff.

The next dependency-ready activity is independent focused QA followed by owner
review of the coherent personal-workflow/scheduling/workforce batch. Completion
does not authorize merge, deployment, or declaration that all of Part One is
complete.
