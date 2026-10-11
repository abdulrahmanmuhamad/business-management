# P1-GAP-01 personal entries and capability-aware UX

Date: 2026-10-11

Ticket: `P1-GAP-01 — Personal Entries and Capability-Aware UX Completion`

Requirement links: BM-010, BM-014, BM-024A, and the affected BM-015/BM-017 UI
workflows; P1-03, P1-05, P1-08–10, P1-21; AT-03–05, AT-08–13, AT-27 and AT-31;
AM-01 and AM-02.

Branch: `codex/personal-entries-capability-ux`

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

The verified isolated runtime is Node 24.21.0, pnpm 12.3.4 and native PostgreSQL
18.6 on `127.0.0.1:55461`, with web port 3061 and worker port 3161. The ignored
root `.env` in this worktree uses `BM_INFRA_MODE=native`,
`BM_POSTGRES_BIN=D:/business-management/.local/postgresql-18.6/pgsql/bin`, all six
development/test database URLs on port 55461, and the absolute private object root
`D:/bm-personal-entries-ux/.local/private-evidence`. Copy `.env.example` only when
the ignored `.env` is absent, then apply those exact substitutions.

From PowerShell in `D:\bm-personal-entries-ux`:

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

Open `http://localhost:3061/sign-in`. Enter one synthetic email and choose the
email-code flow. In a second PowerShell, read its local-only captured OTP:

```powershell
Invoke-RestMethod -Headers @{ Authorization = 'Bearer bm-personal-entries-test-capture-token-00000000' } 'http://localhost:3061/api/test/otp?email=review-employee%40example.invalid'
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

## Validation evidence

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
- Tests: personal cursor unit, personal PostgreSQL integration, personal
  capability browser test, and the affected shell/migration/release-validator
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

Independent focused QA of P1-GAP-01 is the next dependency-ready task. It should
run the final committed SHA and may report findings, but it must not silently fix
application files or deploy the batch.
