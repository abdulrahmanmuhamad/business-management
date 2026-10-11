# P1-GAP-01 personal entries and capability-aware UX

Date: 2026-10-11

Ticket: `P1-GAP-01 — Personal Entries and Capability-Aware UX Completion`

Requirement links: BM-010, BM-014, BM-024A, and the affected BM-015/BM-017 UI
workflows; P1-03, P1-05, P1-08–10, P1-21; AT-03–05, AT-08–13, AT-27 and AT-31;
AM-01 and AM-02.

Branch: `codex/personal-entries-capability-ux-r1`

Approved and verified starting SHA:
`90166d26b77a97f690fb127a16ed783bc26eff5c`

The exact final HEAD including this report is supplied in the final handoff
because a commit cannot contain its own SHA. The approved base was an ancestor,
the starting tracked and untracked tree was clean, and the initial migration head
was `058_employee_operations_defaults_and_schedule_picker.sql`. Nothing was
pushed, merged or deployed. This ticket is one batch-release input and does not
authorize staging or production deployment.

## Outcome and user-visible change

Before this slice, `/me/entries` existed in the contract but had no HTTP route or
usable UI. An employee whose assignment became inactive lost the location from
live Operations and also lacked a supported way to find their own still-eligible
Safe Drops or payouts. Workforce and POS also rendered several actions from role
labels or eagerly made optional discovery requests instead of first applying the
server command policy.

After this slice:

- `My entries` is a separate employee navigation item and remains usable without
  former-location live access. It lists only the authenticated actor's immutable
  original-author Safe Drops and payouts, including active/cancelled state,
  minimal location context, exact amount when authorized, deadline, action
  capabilities, detail and immutable revision history.
- Deterministic SQL keyset pages have a 100-record maximum. HMAC cursors bind the
  actor, tenant, collection, filters, limit, authority fence, snapshot and keyset
  (or record/revision scope), so tampering and cross-scope reuse fail.
- Eligible manual corrections and cancellation reuse the existing operation
  commands, optimistic versions, idempotency, audit, revision, evidence-link and
  outbox behavior. Exact `original_saved_at + 36 hours` is denied and a correction
  never moves the deadline.
- Personal evidence intake is bound immutably to one eligible own record. The
  existing private upload and verification worker is reused; only a clean bound
  upload may be added, current links cannot be removed, and authorized linked
  files can be downloaded without opening former-location evidence discovery.
- Inactivating location A removes A from live Operations and denies new/read-feed
  activity there. It does not silently restore an assignment or authorize former
  location totals, coworker data, attachment discovery, or new records.
- Workforce and POS receive server-derived action/field capabilities. Management
  forms and optional discovery requests are absent when the exact capability is
  absent; direct unauthorized requests remain denied.
- The owner sees corrections/cancellations and active totals through the existing
  authorized Operations workflow. No new owner or support authority was added.

## Authority and privacy mapping

Migration 059 adds fixed database capabilities rather than a client-controlled
entitlement. A retained personal Operations grant must be an unrevoked grant in
the original owner-delegation chain for the exact location, action and field; the
actor must still have an active tenant membership. Assignment inactivity is not
itself a revocation. Membership/session revocation, grant revocation, and an
applicable explicit restriction deny the next read, mutation and idempotent replay.
Every request re-evaluates authority and embeds an authority fence in later-page
cursors.

Personal projection uses the existing safe Safe Drop/payout projectors. Payroll
creator-only amount privacy remains bounded; hidden payroll values, live totals,
coworker records, internal permission rows and unrestricted evidence metadata are
not returned. Existing evidence relationships survive correction/cancellation.
New evidence uses an immutable record/actor binding, rechecks personal edit
authority for intake and content, requires the existing worker to reach `clean`,
and can then only be added to that same record. General former-location evidence
search/upload and attachment removal remain denied. Creator-only Payroll and
mixed/private evidence do not become visible through this path. Unsupported
future entry types receive no fabricated records or handlers.

## Database, HTTP and contract changes

- Additive forward-only migration
  `059_personal_entries_capability_ux.sql` has SHA-256
  `29a52d1d73963a920996df36ea5633031156753762a5d7748a774163670f659c`.
  Migrations 001–058 are unchanged. It adds tenant-isolated personal
  list/detail/history and authority functions with fixed `pg_catalog` search path,
  narrow ACLs, enforced immutable authorship and SQL keyset pagination. It also
  adds the tenant-scoped immutable personal-entry/evidence binding and bounded
  intake, upload, reconciliation, read/download and correction-link checks.
- Database wrappers are exported from `@bm/database`; the web layer supplies only
  authenticated session context and frozen request data.
- New private/no-store routes are `GET /api/v1/me/entries`,
  `GET /api/v1/me/entries/{entryId}`,
  `GET /api/v1/me/entries/{entryId}/revisions`,
  `POST /api/v1/me/entries/{entryId}/evidence`,
  `POST /api/v1/me/entries/{entryId}/corrections`, and
  `POST /api/v1/me/entries/{entryId}/cancellation`.
- The OpenAPI source, generated artifact, schemas and examples now describe the
  bounded direct Safe Drop/payout union, page snapshot, revision pages and mutation
  receipts and the already-approved record-bound evidence intake. Existing event
  names and payload privacy are unchanged; personal upload emits the existing
  internal evidence-verification event and no event name was added or broadened.
- POS direct sales creation now also requires exact `sales_categories/create`
  authority, closing a UI-bypass path without changing default Operations grants.
- Release, backup and migration validators now expect head 059. The approved
  migration-058 historical recovery wrapper remains accepted and unchanged in
  meaning.
- Dependencies and lockfile are unchanged. No configuration variable is added.

## Exact local startup and synthetic review accounts

The R1 verified isolated runtime is Node 24.21.0, pnpm 12.3.4 and native PostgreSQL
18.6 on `127.0.0.1:55462`, with web port 3062 and worker port 3162. The ignored
root `.env` in this worktree uses `BM_INFRA_MODE=native`,
`BM_POSTGRES_BIN=D:/business-management/.local/postgresql-18.6/pgsql/bin`, all six
development/test database URLs on port 55462, and the absolute private object root
`D:/bm-personal-entries-ux-r1/.local/private-evidence`. Copy `.env.example` only when
the ignored `.env` is absent, then apply those exact substitutions.

From PowerShell in `D:\bm-personal-entries-ux-r1`:

```powershell
$env:Path = 'D:\business-management\.local\node-v24.21.0-win-x64;' + $env:Path
node --version
corepack pnpm --version
corepack pnpm install --frozen-lockfile
corepack pnpm env:check
corepack pnpm dev:infra
corepack pnpm db:init:local
corepack pnpm db:migrate
corepack pnpm db:seed:personal-entries-review
$env:BM_ENV = 'test'
corepack pnpm dev
```

Open `http://localhost:3062/sign-in`. Enter one synthetic email and choose the
email-code flow. In a second PowerShell, read its local-only captured OTP:

```powershell
Invoke-RestMethod -Headers @{ Authorization = 'Bearer bm-personal-entries-test-capture-token-00000000' } 'http://localhost:3062/api/test/otp?email=review-employee%40example.invalid'
```

Replace the encoded email for the other accounts. The accounts are:

| Perspective | Synthetic email | Seeded review state |
|---|---|---|
| Owner | `review-owner@example.invalid` | Primary owner of the synthetic tenant |
| Manager | `review-manager@example.invalid` | Exact Operations view/edit and schedule-view fields at Former Location A; no POS evidence/override/sales capability |
| Employee | `review-employee@example.invalid` | Former Location A inactive; Current Location B active; own A Safe Drop USD 125.00 and payout USD 42.50 |

The capture endpoint is enabled only by the local `BM_ENV=test` shell override and
must never be deployed. The fixture command itself requires the `.env` development
mode and is idempotent. To stop, press Ctrl+C in the dev terminal and run:

```powershell
corepack pnpm dev:infra:stop
```

Routine stop retains this worktree's local database. Do not use a volume/data
reset for review.

## Short owner, manager and employee walkthrough

1. Employee: sign in as `review-employee@example.invalid`. Confirm the location
   switcher offers Current Location B but not Former Location A. Open **Live
   operations** and confirm no A feed or A creation path exists. Open **My entries**,
   select the A Safe Drop, inspect its history, choose a small synthetic PDF as an
   attachment, and wait for the private worker-verification status to become clean.
   Correct the amount/notes while retaining that attachment, download it again,
   refresh, then cancel the payout with a reason. Reload and repeat in a
   narrow/mobile browser width; use the status filters to reopen the cancelled
   record.
2. Owner: sign out, sign in as `review-owner@example.invalid`, select Former
   Location A, and open **Operations**. Use Active/Cancelled/All filters to confirm
   the employee's corrected value, cancelled payout, retained revisions and active
   totals. The owner view is the existing location-authorized workflow, not a
   personal-data back door.
3. Manager: sign out, sign in as `review-manager@example.invalid`, select Former
   Location A, and open **Workforce** and **POS reports**. Confirm only the precisely
   delegated Workforce controls appear and that POS evidence upload, responsible
   submission/override, replacement and sales-management controls are absent. A
   direct unauthorized sales request remains 403 in the browser acceptance test.

## R1 focused QA gap closure

R1 started from clean SHA `d392300201a4d684bcc2d5169df5834fb52b2cbf`,
whose sole parent is the approved base above. It made no production-code,
contract, schema, migration, dependency or configuration change. The protected
059 SHA-256 remains
`29a52d1d73963a920996df36ea5633031156753762a5d7748a774163670f659c`,
and an integration assertion compares every migration 001–059 byte-for-byte with
the starting commit.

The two focused QA findings are closed as follows:

- **R1-01, populated 058→059 preservation and atomic failure:** a representative
  PostgreSQL 18.6 database at exact head 058 now includes multiple tenants,
  actors and locations; corrected and cancelled Safe Drops/payouts; Payroll
  privacy; authoritative clean evidence/link data; exact values beyond the
  JavaScript safe-integer range; and assignment loss. Full operation, revision,
  subtype, evidence, audit, outbox, idempotency and deadline snapshots are equal
  after the real migration runner applies 059. Personal access/projection and
  former/current-location policy are then exercised. Replay remains unchanged.
  A temporary byte-for-byte migration set with a failing final statement proves
  the runner leaves the ledger at 058, creates no 059 objects and preserves the
  protected row. The production migration is not edited for fault injection.
- **R1-02, representative pagination:** 172 representative records span both
  supported kinds, own/coworker/foreign authors, cancelled rows, multiple dates,
  and identical ordering timestamps. Eight pages at limit 17 return every one of
  the 120 eligible own records exactly once with stable kind/ID ordering and
  correct filters. First- and later-page `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)`
  plans use bounded `Limit`/top-N `Sort`/`Nested Loop`/bitmap and ordinary index
  scan paths, the author index and revision version-key index, no materialization,
  and at most 18 rows from the candidate/function page (`limit + 1`).
  Cursor tampering, filter/actor reuse, authority loss between pages and random,
  cross-tenant or former-location live-route access are denied.

The R1-03 coverage matrix is complete:

| Required proof | Direct evidence |
|---|---|
| Cross-tenant/forged personal and live-route reads | Browser direct-request checks: 404 personal nondisclosure and 403 live-route denial |
| Platform support/admin without membership; bounded, expired and revoked support | PostgreSQL personal-entry, support-session and confidentiality suites |
| Immediately-before and exact correction deadline | PostgreSQL database-time boundary checks |
| Correction versus cancellation concurrency | Genuine parallel database commands with exactly one winner |
| Changed-payload idempotency and replay after authority loss | PostgreSQL command/replay checks |
| No extra revisions, financial rows, links, audit, outbox or idempotency effects on denial | Before/after database side-effect snapshot |
| Payroll list/detail/history projection | Creator-only projection and hidden-field assertions at every endpoint |
| Evidence authority loss during intake, verification, link and content stages | PostgreSQL staged revocation/restriction/membership checks |
| Workforce/POS capability mapping and direct-request denial | Browser capability journey plus direct 403 |
| Stale-version handling without form loss | Browser conflict path and preserved-value alert |
| Cursor tamper, filter/actor reuse and authority loss between pages | Browser 400 checks and PostgreSQL authority-fence check |

### R1 commands and observed results

All R1 commands used the pinned runtime above. The final production tree was
unchanged after the production build; subsequent edits were test/documentation
only.

| Command/gate | Observed result |
|---|---|
| Git/base/hash preflight | PASS: exact R1 branch and starting SHA, clean tree, approved base ancestry and sole parent; migration 059 protected hash exact |
| `corepack pnpm install --frozen-lockfile` | PASS after approved network execution: 456 packages reused; lockfile unchanged |
| `corepack pnpm env:check` | PASS |
| Native PostgreSQL 18.6 clean migrate and `corepack pnpm db:migrate:test` | PASS: 001–059 applied and replay unchanged |
| `corepack pnpm exec vitest run --config vitest.integration.config.ts --no-file-parallelism tests/integration/migrations.test.ts -t "preserves exact populated 058\|faulted 059\|001-059 byte-for-byte"` | PASS post-commit: 3 passed / 83 intentionally unselected |
| `corepack pnpm exec vitest run --config vitest.integration.config.ts --no-file-parallelism --disableConsoleIntercept --reporter=verbose tests/integration/personal-entries-pagination.test.ts tests/integration/personal-entries.test.ts` | PASS: 2 files / 2 tests |
| `corepack pnpm exec vitest run --config vitest.unit.config.ts tests/unit/personal-entry-cursor.test.ts` | PASS: 1 file / 3 tests |
| `corepack pnpm exec vitest run --config vitest.integration.config.ts --no-file-parallelism tests/integration/bm011-support-grants.test.ts tests/integration/capability-confidentiality.test.ts` | PASS: 2 files / 19 tests |
| `corepack pnpm test:e2e -- tests/e2e/personal-entries-capabilities.spec.ts` | PASS: Chromium 1/1; 12.0 s test, 19.3 s command; no accepted unexpected error |
| `corepack pnpm contracts:check` | PASS: OpenAPI 3.1, JSON Schema 2020-12, 19 bindings, 132 schema examples and 59 semantic examples |
| `corepack pnpm lint` | PASS: zero warnings |
| `corepack pnpm typecheck` | PASS: all 9 workspaces |
| `corepack pnpm build` | PASS: all workspaces and route tree; nonfatal Better Auth development-database schema diagnostics did not fail the build |
| `git diff --check` | PASS; only informational line-ending notices |

The final measured first-page plan reported author and revision version-key index
scans, a 29 KiB top-N heapsort returning 18 candidate rows, zero materialization,
maximum internal node rows 134, zero rows removed by filter, and 13,308 shared
hits. The later-page plan reported the same node/index shape and 29 KiB/18-row
top-N heapsort, zero materialization, maximum internal node rows 118, one row
removed by filter, and 8,589 shared hits. Both real function-call plan roots
returned one composite result row. These are local synthetic measurements, not a
production load claim.

### R1 historical recovery proof

The retained WSL2 distribution `BM-QA-R2-ExactRuntime` ran Docker 29.8.1,
Compose 5.5.1 and PostgreSQL 18.6. No staging, production, mail, web or worker
service was contacted or started. Authenticated source archives were produced for
historical SHA `90166d26b77a97f690fb127a16ed783bc26eff5c` (SHA-256
`c570dfda8c44c0a7ec7b4df6aa9cae607949f9c90d2de7f2ae01deed4e29d600`)
and candidate SHA `d392300201a4d684bcc2d5169df5834fb52b2cbf` (SHA-256
`8f19c0827b3a58dc479e4d36ae398beb8d530ee73c1132c33839ee6e739329a8`).

An exact historical release at migration head 058 was built and seeded with two
operations, four revisions, one authoritative evidence row and its 43-byte
object. The task-only age recipient was
`age1yx6y7x5vven2x3a6hpyw08je764lxpxjmmay4c2fr7sxx43423gqtgnhn2`.
Encrypted backup set `20261011T195415Z-90166d26b77a` under sanitized location
`/opt/laila26/p1-gap-01-r1/backups/` authenticated and
restored through the candidate historical wrapper. It reproduced migration head
058 and the database/object inventory; the evidence SHA-256 was
`4f0a0c3167653807b3e0f349167deb2bac89a3d4feae3e381f8e9859dcbed7fc`.
The wrapper then removed its disposable database and decrypted evidence. A
wrong release SHA, wrong migration head 057 and wrong restore scope each failed
closed before a false success. A separately authenticated backup with an
intentionally missing authoritative object failed reconciliation after restore;
its disposable database and plaintext restore directory were removed and it did
not print the success marker.

The task retained only useful encrypted backup evidence, the task-owned age
identity needed to inspect it, sanitized release records and immutable local
image records. Task containers, volumes, networks, listeners, synthetic database
and decrypted evidence were removed. No unrelated Docker or WSL resource was
changed.

### R1 cleanup inventory

- The Windows PostgreSQL 18.6 cluster contained only `bm_dev`, `bm_test` and the
  maintenance database `postgres`. Its exact worktree data directory
  `.local/postgres-data` is retained for local review, but its task process is
  stopped. The private-evidence directory contains zero files.
- Loopback ports 3062, 3162 and 55462 are closed. WSL QA ports 18080 and 18443
  are also closed.
- Docker project `bm_p1_gap_01_r1` has zero remaining containers, volumes or
  networks. Its PostgreSQL volume, synthetic historical database, source
  evidence object and decrypted restore directory were removed.
- The two retained encrypted sets are `20261011T195415Z-90166d26b77a` (successful
  reconciliation) and `20261011T195904Z-90166d26b77a` (intentional missing-object
  failure). Each contains only `database.dump.age`, `manifest.json.age` and
  `private-evidence.tar.gz.age`. The retained private age identity and release
  records are under `/opt/laila26/p1-gap-01-r1/config/`; plaintext synthetic
  staging credential files were removed.
- Retained immutable image records identify historical web/worker/ops digests
  `bf9bf9bf…54cb`, `53c52bfe…d0f8`, `a3cc1f41…a9c1` and candidate digests
  `ba05da89…649b`, `e9094c05…bd8d`, `75d4921c…c3ab`. No web, worker, mail or
  recovery container remains running.

## Original implementation validation evidence

All commands used the pinned runtime above and the isolated PostgreSQL 18.6
cluster. Candidate defects and environment setup failures were kept distinct.

| Command/gate | Result |
|---|---|
| Git/base preflight | PASS: exact branch/base ancestry/head 058 and clean initial tree |
| First default-PATH typecheck | ENVIRONMENT FAIL: host Node/pnpm did not satisfy exact engines |
| First pinned typecheck before install | ENVIRONMENT FAIL: dependencies were absent and restricted network fetch was unavailable |
| First environment check | ENVIRONMENT FAIL: ignored `.env` was not yet configured |
| First infrastructure auto selection | ENVIRONMENT FAIL: Docker and a discoverable PostgreSQL 18.6 binary were absent |
| First native infrastructure start | ENVIRONMENT FAIL: restricted Windows token prevented `pg_ctl`; the same scoped command passed under approved execution |
| `corepack pnpm install --frozen-lockfile` | PASS: 456 packages reused; lockfile unchanged |
| `corepack pnpm env:check` | PASS: exact isolated environment |
| `corepack pnpm dev:infra`, `db:init:local`, `db:migrate`, `db:migrate:test` | PASS: genuine PostgreSQL 18.6; clean 001–059 application and replay |
| `corepack pnpm contracts:check` | PASS: OpenAPI 3.1, JSON Schema 2020-12, 19 event bindings, 132 schema examples (83 valid/49 expected invalid), 59 semantic examples (37 valid/22 expected invalid exact) |
| Focused unit command | PASS: 5 files / 42 tests |
| Focused PostgreSQL personal-entry integration | PASS: 1 file / 1 comprehensive test |
| Initial full migration integration | CANDIDATE FAIL: 6 expected-head arrays still ended at 058; validators/tests were updated to 059 |
| Focused migration integration rerun | PASS: 6 passed / 77 skipped |
| First two focused browser candidates | CANDIDATE FAIL: first had a display expectation mismatch; second exposed optional assignment/person discovery requests without the exact field capabilities. Assertions and capability derivation were corrected, not weakened. |
| Evidence completion candidates | CANDIDATE FAILURES: canonical evidence intake was initially contract-only; the first real download exposed string timestamp normalization; and the intended OpenAPI description update changed the pinned checksum. The route/database/UI path, date normalization and intentional checksum expectation were completed and revalidated. |
| Final focused Chrome journey | PASS: 1/1 in 6.8s; real PDF intake and private worker verification/download, employee desktop/mobile, owner visibility, manager Workforce/POS controls, revocation, direct 403, and zero unexpected console/page/network/HTTP errors |
| `corepack pnpm lint` | PASS: zero warnings |
| `corepack pnpm typecheck` | PASS: all 9 workspaces |
| `corepack pnpm build` | PASS: all workspaces and new route tree; an initial successful build printed nonfatal Better Auth collection diagnostics, and a targeted final web rebuild was clean |
| Review seed, repeated | PASS twice and remained idempotent |
| Final local review-state reconciliation | PASS: the exact loopback `bm_dev` database was dropped/recreated, final 001–059 bytes applied, migration replay returned all `unchanged`, and the review seed passed twice. The restricted shell could not observe the already-elevated native PostgreSQL owner via `pg_ctl status`; a scoped approved `pg_ctl ... stop` stopped that exact worktree data directory, and ports 3061/3161/55461 were verified closed. Data is retained. |
| Pre-final aggregate findings | CANDIDATE FAILURES resolved without retries, timeout increases or weakened assertions: intentional OpenAPI checksum/head expectations; migration-058 historical-wrapper inclusion; raw-SQL fixture parsing of an absent migrator-history table; Windows test-only process overhead; millisecond auth-expiry fixture precision; worker-readiness shared-queue isolation; and stale/date-dependent navigation/schedule browser fixtures |
| Final `corepack pnpm check` | PASS: environment, lint, 9 workspace typechecks, contracts, 48 unit files / 585 tests, 39 PostgreSQL integration files / 646 tests, production build, and 76/76 E2E tests; zero skips |
| Final `git diff --check` | PASS; only informational LF-to-CRLF worktree notices were printed |

The PostgreSQL acceptance covers default Operations from an active unscheduled
assignment; A record creation then assignment inactivation; denied A live reads
and creation; personal first/later-page, detail and revision reads; coworker and
cross-tenant nondisclosure; exact money; successful correction/cancellation;
owner active totals; personal intake/content replay; clean-only, same-record
evidence linking for both Safe Drops and payouts; cross-record, coworker,
non-removal and revocation denial; extracted/cancelled/expired/exact-boundary
denial; membership, restriction and authority-fence denial; authority-rechecked
replay; and parallel one-winner atomicity. The exact-boundary fixture
transactionally ages only the synthetic row while the immutable trigger is
disabled and restores the trigger before invoking and asserting real
authorization at the exact boundary.

The final browser aggregate includes the personal desktop/mobile journey, all
affected Workforce/POS/navigation/scheduling workflows, database outage recovery,
evidence privacy, and existing operation/payroll/support regressions. Expected
negative WebAuthn and synthetic enrollment-adapter diagnostics were printed by
passing tests; no new unexpected browser-console or page error was accepted.

## File inventory

- Personal database/API: `packages/database/migrations/059_personal_entries_capability_ux.sql`,
  `packages/database/src/personal-entries.ts`, `packages/database/src/operations.ts`,
  `packages/database/src/index.ts`,
  `apps/web/lib/personal-entry-cursor.ts`, `apps/web/lib/personal-entry-routes.ts`,
  `apps/web/app/api/v1/me/entries/**`, and the personal-evidence branches in
  `apps/web/app/api/v1/evidence/_shared.ts` and
  `apps/web/app/api/v1/evidence/[evidenceId]/content/route.ts`.
- UI/policy: `apps/web/app/my-entries/**`, `apps/web/lib/ui-shell.ts`,
  `apps/web/app/workforce/{page.tsx,workforce-client.tsx}`,
  `apps/web/app/pos/{page.tsx,pos-client.tsx}`, and `apps/web/lib/pos-routes.ts`.
- Contracts: source/generated `openapi.json`, `schemas.json` and `examples.json`.
- Local review: `scripts/seed-personal-entries-review.mjs` and the root package
  script.
- Tests: personal cursor unit; personal PostgreSQL integration;
  `tests/integration/personal-entries-pagination.test.ts`; populated/faulted
  migration-runner proof in `tests/integration/migrations.test.ts`; personal
  capability browser test; and the affected shell/migration/release-validator
  expectations.
- Migration/release compatibility: the five relevant staging build/backup/
  release/migration validator files.
- Documentation: this report plus the bounded policy and ticket-register notes.

## Migration, recovery, rollback and remaining limits

Deployment was not performed or authorized. A future approved batch deployment
must apply migration 059 before this application version. It is forward-only; a
rollback should first disable the new routes/navigation in application code and
preserve all immutable database history. Remove database capabilities only with
a separately reviewed forward corrective migration. Restore is appropriate only
for an explicitly approved whole-batch recovery. The migration-058 historical
release validator remains supported, while new candidate/backup records require
059. No object-storage, queue, auth, dependency or event migration is required.

The personal path currently supports only implemented Safe Drops and payouts.
Personal evidence is limited to operational attachments already linked to the own
record or new clean intake bound to that same record. It does not provide former-
location evidence browsing, arbitrary evidence IDs, attachment removal, hidden
Payroll/mixed evidence or a replacement for the verification worker. No
independent QA, measured load, production restore, real-site data or staging
evidence is claimed. The synthetic fixture is local review evidence only.

Independent focused QA re-review of the committed R1 proof is the next
dependency-ready task. It should verify R1-01 through R1-04 at the final committed
SHA. Lead/QA approval is still required before merge, and human approval is
required before any release. It must not silently fix application files or deploy
the batch.
