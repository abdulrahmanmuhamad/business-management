# P1-GAP-02 schedule overrides and temporary coverage UX

Date: 2026-10-11

Ticket: `P1-GAP-02 — Schedule Overrides and Temporary Coverage UX`

Branch: `codex/schedule-overrides-coverage-ux`

Approved and verified starting SHA:
`124b4afc778e971295e8b6e8675bf3dc94641dd6`

Included personal-entries candidate:
`15b0b600c17ec854befb0b536d8463d71d2c9883` (verified ancestor)

The final local commit SHA is supplied in the handoff because a commit cannot
contain its own SHA. The starting source tree was clean and migration 060 was
free. Nothing was pushed, merged or deployed.

## Requirement and acceptance mapping

This gap closes the implemented UX/read-projection portions of BM-009 and BM-010.
It maps to P1-03 (server action/field/window and delegation policy), P1-04
(one-date overrides and temporary coverage), P1-05 (live-window and personal
schedule access), P1-06 (independent location scope), P1-15 (planned and actual
time remain separate), and P1-21 (concurrency, retry and environment safety).
The preserved invariants are INV-01, INV-02, INV-04, INV-06 and INV-07.

The directly exercised canonical acceptance IDs are AT-03, AT-05, AT-06, AT-07,
AT-22, AT-23 and AT-27. AM-01 and AM-03 remain applicable to schedule/temporary
work coverage. The later owner-approved Operations default in
`docs/m0/11_AMENDMENT.md` remains authoritative: an active, date-effective
employee assignment provides Operations View/Create/Edit/Cancel defaults without
a schedule or coverage grant. This ticket does not restore schedule gating for
Safe Drops or payouts.

## Existing backend inventory and changed behavior

Before this ticket, the database and HTTP layer already supplied authoritative,
transactional commands for creating a single-date schedule override, creating a
temporary coverage grant and revoking one. Those commands already enforced
session-derived identity, exact tenant/location scope, delegation ceilings,
self-grant denial, overlap handling, expected versions, payload-bound
idempotency, immutable assignment history, audit and reference-only outbox
events. The implementation reuses them.

The completed behavior is:

- An authorized published assignment now has **Change This Shift**. The form is
  bound to the current published schedule and exact assignment identity/version,
  accepts an authorized replacement employee and/or local interval, requires an
  explanatory note, and provides a before/after confirmation. A 409 retains the
  proposal and offers an explicit current-schedule refresh. Success reloads the
  authoritative schedule; it never edits actual time logs or earned-pay facts.
- The Schedule workflow has a temporary-coverage form with authorized employee
  selection, the exact selected location, strict location-local start/end values,
  supported Operations presets, a required purpose and an explicit review step.
  It does not expose Payroll, settings, export or approve scope. Responsibility
  labels remain descriptive and separate grants do not implicitly union.
- Authorized management can reload, filter and page persisted grants and revoke
  a currently revocable grant with its current version, confirmation, reason and
  idempotency key. Status is derived as scheduled, active, expired or revoked.
  Revocation is retained history and the UI does not claim that it removes other
  independent authority.
- Employees have a separate self-only coverage projection next to their effective
  published shifts. It returns minimal location/time/scope/status data and never
  permits coworker or location-management browsing. Superseded/revoked assignment
  history remains in the existing authorized historical projections rather than
  being presented as upcoming work.
- Schedule UI controls are projected per action: location view, schedule build,
  publish, assignment override, coverage grant, coverage management and coverage
  revoke. Hiding a control is supplementary; database and direct HTTP checks are
  authoritative for owner, delegated manager, ordinary manager, employee,
  read-only viewer, revoked/wrong-location actor and platform administrator
  without an active support grant.

Schedules describe planned work. Coverage describes bounded authority. Neither
is a physical-attendance assertion, automatic unscheduled-work approval, or
payment record.

## Schema, API, contract and event impact

Migration `060_schedule_override_coverage_ux.sql` is additive and forward-only.
Its SHA-256 is
`c1a9fc3d740c4321f43529c456232a27646d9fa6a899356cf092420f24024bf0`.
Migrations 001–059 are byte-identical to approved SHA
`124b4afc778e971295e8b6e8675bf3dc94641dd6`.

Migration 060 adds deterministic tenant/location/id and
tenant/employee-assignment/id list indexes, a personal-projection invalidation
trigger, a bounded management list function and a self-only personal list
function. The list functions are `SECURITY DEFINER`, owned by
`bm_queue_executor`, fixed to `search_path=pg_catalog`, executable only by
`bm_app`, and leave the schema CREATE privilege revoked. The existing temporary
coverage table keeps enabled and forced RLS; runtime roles cannot assume the
executor role.

HTTP and contract changes:

- `GET /api/v1/locations/{locationId}/coverage-grants` adds authorized management
  discovery with `all|scheduled|active|expired|revoked` filter and 1–100 keyset
  pages.
- `GET /api/v1/me/coverage-grants` adds self-only personal discovery with 1–100
  keyset pages and a personal membership/projection snapshot.
- Existing `POST /api/v1/locations/{locationId}/coverage-grants` remains backward
  compatible and now accepts optional nonblank `notes` up to 4,000 characters as
  its persisted reason.
- Both reads are private/no-store. HMAC cursors bind actor, tenant, collection,
  effective limit and keyset; management additionally binds location, support
  context and filter, while personal continuation validates its authority
  snapshot.
- Canonical and generated OpenAPI/JSON Schema artifacts contain the new reads and
  projections. The generated files are byte-synchronized. No event name, event
  version or payload was added or broadened; existing `access.changed.v1` and
  schedule event behavior remains unchanged.
- Staging build, release-record, backup-manifest, restore-verification and
  read-only migration-verification head guards now recognize 060 as the current
  candidate while retaining their explicitly supported historical recovery heads.

Dependencies, lockfile and required environment variables are unchanged.

## Authorization matrix

| Actor | Own schedule/coverage | Location schedule | Override | Grant coverage | Manage/revoke coverage |
|---|---:|---:|---:|---:|---:|
| Primary owner | Yes | All owned locations | Yes | Yes, bounded to current authority | Yes |
| Delegated manager | Yes | Exact current `schedules/view` grant | Exact `edit` | Exact `approve` plus delegable action/field ceiling | View requires current delegable schedule scope; revoke also requires `cancel` |
| Ordinary manager by role alone | Yes | No | No | No | No |
| Employee | Own only | No management projection | No | Cannot self-grant | No |
| Read-only viewer | Own only | View only when expressly granted | No | No | No |
| Revoked/expired/wrong-location delegation | Own active membership only | Denied | Denied | Denied | Denied |
| Platform administrator without support grant | No business projection | Denied | Denied | Denied | Denied |
| Scoped support | Only through normal personal membership, not impersonation | Exact active approved scope | FULL exact scope only | FULL exact scope and delegation ceiling; never own access | Exact active approved scope |

## Timezone, concurrency, pagination and migration evidence

All form inputs and displays use the selected location's authoritative IANA
timezone. The strict converter rejects invalid dates, reversed or zero-length
intervals, spring-forward gaps and fall-back ambiguities instead of guessing.
Overnight intervals use an explicit next local date. Stored values are RFC3339
instants and do not depend on the browser timezone. Existing database commands
retain assignment effective-date, duration, overlap, cross-location and
eligibility validation.

Override tests retain only one effective assignment, preserve the original and
unrelated rows, reject a stale/superseded/concurrent target, prove same-payload
replay, deny replay after authority loss, and keep the replacement-builder
baseline fence. Coverage tests prove creation, active/outside-window workforce
evaluation, ceilings, self-grant denial, noncomposable partial grants, persisted
listing/status, self-only visibility and effective revocation.

SQL pagination is keyset-based and limited to 100. Representative first-page and
later-page `EXPLAIN (FORMAT JSON)` plans, with sequential scans disabled for a
deterministic small-fixture assertion, use
`temporary_coverage_location_list_idx`.

Migration tests prove a clean 001–060 install, unchanged replay, exact protected
001–059 bytes, populated exact-059 upgrade with coverage/assignment/permission
rows unchanged, real-runner rollback after an injected 060 failure with no
ledger/schema/data residue, and the ownership/ACL/RLS/search-path facts described
above.

## Local startup and idempotent synthetic review fixture

The verified isolated runtime is Node 24.21.0, pnpm 12.3.4 and native PostgreSQL
18.6 on `127.0.0.1:55452`, with web port 3120 and worker port 3121. The ignored
`.env` uses `BM_ENV=development`, `BM_INFRA_MODE=native`,
`BM_POSTGRES_BIN=D:/business-management/.local/postgresql-18.6/pgsql/bin`, local
development/test database URLs, capture mail, and the worktree-private object
root `D:/bm-schedule-coverage-ux/.local/private-evidence`.

From PowerShell in `D:\bm-schedule-coverage-ux`:

```powershell
$env:Path = 'D:\business-management\.local\node-v24.21.0-win-x64;' + $env:Path
node --version
corepack pnpm --version
corepack pnpm install --frozen-lockfile
corepack pnpm env:check
corepack pnpm dev:infra
corepack pnpm db:init:local
corepack pnpm db:migrate
corepack pnpm db:seed:schedule-coverage-review
$env:BM_ENV = 'test'
corepack pnpm dev
```

The seed is development-only and idempotent. It creates two locations, two
employees, an owner, a precisely delegated manager, a published overnight shift
at GAP02 Harbor Station from 2026-10-12 22:00 through 2026-10-13 06:00
America/New_York, and active/scheduled/expired/revoked coverage examples.
Running the seed twice completes without duplicate business records.

Synthetic accounts:

| Perspective | Email | Review state |
|---|---|---|
| Owner | `gap02-owner@example.invalid` | All synthetic tenant/location schedule actions |
| Delegated manager | `gap02-manager@example.invalid` | Harbor Station schedule view/create/edit/cancel/approve, Operations scope, delegation enabled |
| Employee A | `gap02-employee-a@example.invalid` | Original overnight-shift employee at Harbor Station |
| Employee B | `gap02-employee-b@example.invalid` | Eligible at both locations; seeded coverage at Harbor Station |

Open `http://localhost:3120/sign-in`, enter a synthetic email and request an email
code. In a second PowerShell, read only that local captured OTP:

```powershell
Invoke-RestMethod -Headers @{ Authorization = 'Bearer bm-gap02-capture-token-00000000000000' } 'http://localhost:3120/api/test/otp?email=gap02-owner%40example.invalid'
```

Replace only the encoded synthetic email for another account. The capture route
is enabled by the local `BM_ENV=test` shell override, uses no real mail, and must
never be deployed. To stop, press Ctrl+C in the dev terminal, then run:

```powershell
corepack pnpm dev:infra:stop
```

Routine stop retains the isolated review database; do not reset it during owner
review.

## UX walkthrough without console scripts

1. Sign in as the owner and choose **GAP02 Harbor Station**. Open **Schedule**.
   Confirm the overnight published assignment and its New York timezone.
2. Choose **Change This Shift**, select Employee B and/or adjust its explicit
   local interval, add a note, review the before/after values and confirm. Reload
   Schedule: Employee B sees the replacement as effective; Employee A no longer
   sees that assignment as upcoming. Existing history remains retained.
3. In **Temporary Coverage**, choose Employee B, enter location-local dates,
   select a supported Operations preset, add a purpose, review the actual
   actions/fields and confirm. Reload and filter Scheduled/Active/Expired/Revoked.
4. Revoke a still-current synthetic grant with a reason. Reload and confirm its
   revoked status. Sign in as Employee B and confirm the own coverage projection
   shows the same location/interval/status without coworker or management data.
5. Sign in as the delegated manager and confirm the same Harbor-only actions.
   Switch location and confirm the grant does not broaden across locations.
   Employee and role-only manager controls remain absent; direct-request denials
   are covered by browser/integration tests.

## Validation evidence

Focused checks performed while implementing the final candidate:

| Command | Result |
|---|---|
| `corepack pnpm contracts:check` | Pass: OpenAPI 3.1, JSON Schema 2020-12, 19 event bindings, 132 schema examples and 59 semantic examples |
| `corepack pnpm vitest run --config vitest.unit.config.ts tests/unit/access-windows.test.ts tests/unit/enrollment-contract.test.ts tests/unit/contracts.test.ts tests/unit/scheduling.test.ts` | Pass: 35 tests in 3 discovered files |
| `corepack pnpm vitest run --config vitest.integration.config.ts --no-file-parallelism tests/integration/access-windows-application.test.ts tests/integration/scheduling-application.test.ts` | Pass: 15 tests |
| Focused migration 060 populated-upgrade/fault-rollback cases | Pass: 2 tests (87 skipped by name filter) |
| Focused migration-head regression cases after adding 060 | Pass: 8 tests (81 skipped by name filter) |
| Focused schedule/access browser files | Initial strict locators failed; corrected locators then passed: coverage journey plus both scheduling tests |
| `corepack pnpm build` on the final source | Pass; all package builds and the 45-route Next.js production build completed |
| `corepack pnpm test:e2e` on the rebuilt final source | Pass: 76/76; disposable outage database removed and absence verified |
| `corepack pnpm db:seed:schedule-coverage-review` twice | Pass; idempotent synthetic fixture |

Integrated `corepack pnpm check` history is retained rather than relabeled green:

1. The first run passed environment/lint/type/contracts, then unit was 585/586;
   the only failure was the staging migration inventory still expecting head 059.
   The current/recovery head guards and tests were updated for 060; the affected
   four unit files then passed 57/57.
2. The next run passed environment/lint/type/contracts and unit 586/586. Its
   integration stage was 645/653 because eight historical upgrade assertions
   expected their output to end at 059. After appending 060 to those explicit
   expectations, all eight focused cases passed.
3. The final integrated run passed environment, lint, all typechecks, contracts,
   unit 586/586, integration 653/653, migration replay through 060 and production
   build. Its browser stage passed 73/76: one existing outage timing assertion was
   transient, while two schedule tests exposed a real compatibility class removed
   from assignment rows. The class was restored without removing the new action.
   Final focused lint and web typecheck passed, a fresh full production build
   passed, and the complete rebuilt browser suite then passed 76/76 including the
   outage test and both assignment workflows. No timeout, retry setting, skipped
   case or weakened assertion was introduced.

## Rollback, recovery and remaining work

Migration 060 is expand-only and intentionally has no destructive down migration.
An application rollback may leave its indexes/functions/trigger unused; do not
drop them during an incident without a separately reviewed forward migration.
Coverage records are retained and should be revoked, not deleted. Schedule
override and grant/revoke commands remain transactionally recoverable through
idempotent replay and current-authority rechecks. The ticket adds no production
configuration and performs no deployment.

Independent focused QA, owner local review, PR creation/checks and batch release
approval remain outstanding. Weekly planned-versus-recorded dashboards,
notifications/exports, template lifecycle redesign, new payroll rules and
staging/production work are out of scope.
