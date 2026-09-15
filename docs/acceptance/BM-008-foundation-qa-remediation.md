# BM-008 Foundation QA remediation evidence

Date: 2026-09-14

Branch: `codex/m1-evidence-foundation`

Starting SHA: `f1d0f63e7a54df29cd6d891cafac8520f2740237`

Scope: BMF-QA-001 and BMF-QA-002 only. Lead/independent QA approval is still required before merge, and human approval is required before production release.

## Remediation contract

| Finding | Result |
| --- | --- |
| BMF-QA-001 producer boundary | `bm.commit_evidence_content(...)` locks the evidence and rejects a new head while the current head has a `queued` or `running` verification operation. Retryable work is represented by a queued operation. The conflict transaction leaves no partial version, head, operation, audit, outbox, or idempotency completion. Terminal `succeeded`, `needs_attention`, and `failed` operations permit the next monotonic version. |
| BMF-QA-001 consumer boundary | The fixed claim command scans at most 100 candidates per poll. Stale pending/retryable/expired-running work becomes terminal `quarantined` with `VERIFICATION_SUPERSEDED`; open attempt/capability state is closed, the active operation becomes `failed` with the same code, history is preserved, no success/effect is fabricated, and scanning continues to later cross-tenant work. |
| BMF-QA-002 validation | The closed JSON number is checked for strict positive-decimal frozen shape and accepted by `pg_input_is_valid(value, 'pg_catalog.int4')` before the only integer cast. The valid range is 1 through 2147483647. |
| BMF-QA-002 delivery outcome | Invalid/oversized values atomically quarantine the delivery with the existing fixed bounded diagnostic, create no job/effect, and cannot repeat or block later same-/cross-tenant deliveries. |

The operation state vocabulary is unchanged. Successful work is `succeeded`; a reviewed verification quarantine is `needs_attention`; handler/lease terminal failure is `failed` with its existing error; superseded work is `failed` with the explicit `VERIFICATION_SUPERSEDED` error.

## Migration evidence

The only schema delivery is `022_evidence_verification_queue_poisoning_remediation.sql`; migrations 001-021 are unchanged from the starting SHA. The clean migration test applies 001-022. The upgrade test creates a real 001-021 database with normal evidence, active operations, pending/retryable/expired-running stale jobs, receipts, attempts, consumer effects, a giant-number pending delivery, and later valid Tenant B work. Applying 022 changes no seeded row. The mediated claim/enqueue commands then terminally drain the poison rows and process the later valid work. Exact replay reports every migration unchanged.

## Validation ledger

| Command | Result |
| --- | --- |
| `node --version` | PASS: `v24.21.0` |
| `corepack pnpm --version` | PASS: `12.3.4` |
| `corepack pnpm install --frozen-lockfile` | First restricted run hit Windows access denial while replacing package links; scoped host retry PASS, lockfile current, already up to date |
| `corepack pnpm env:check` | PASS |
| `corepack pnpm dev:infra` | Restricted process could not inspect the host postmaster; scoped host retry PASS |
| `corepack pnpm db:init:local` | Restricted process could not inspect the host postmaster; scoped host retry PASS |
| PostgreSQL version probe | PASS: `18.6` |
| `corepack pnpm db:migrate` | PASS: applied 022 to the isolated development database |
| `corepack pnpm db:migrate:test` | PASS: 001-022 unchanged after the final isolated test reset |
| `corepack pnpm lint` | PASS |
| `corepack pnpm typecheck` | PASS |
| `corepack pnpm contracts:check` | PASS: OpenAPI 3.1, JSON Schema 2020-12, 17 bindings, 80 examples |
| `corepack pnpm test:unit` | First concurrent run: 129 pass and one unchanged BM-007 import timeout; focused rerun PASS 1/1; standalone final PASS: 8 files, 130 tests |
| focused Foundation suite | PASS: 1 file, 32 tests |
| focused remediation selection | PASS: 12 tests; 20 skipped |
| focused migration suite | PASS: 1 file, 21 tests |
| `corepack pnpm test:integration` | PASS: 9 files, 178 tests |
| `corepack pnpm build` | PASS |
| `corepack pnpm test:e2e` | PASS: 8 Chromium tests |
| temporary ignored adversarial probe | PASS: 8 exact attack tests; probe file removed |
| `corepack pnpm check` | PASS: lint/type/contracts, 130 unit tests, 178 integration tests, build, and 8 Chromium tests |
| `git diff --check` | PASS |

The isolated test database was reset only because draft migration 022 had already been applied before its PostgreSQL 18.6 function-signature correction. The required upgrade proof itself uses a fresh disposable 001-021 database and applies 022 without reset.

## Security and scope review

The replaced application/worker commands remain fixed-search-path SECURITY DEFINER functions owned by the NOLOGIN `bm_queue_executor`; PUBLIC execute remains revoked and only the intended runtime role can execute each entry point. `bm_worker` retains zero table/sequence privileges. No dynamic SQL, caller-selected tenant/service/handler, generic state mutator, raw bytes, path, provider credential, or active capability is introduced. Existing capability rotation, strict lease expiry, settlement atomicity, duplicate convergence, BM-007 access behavior, and MG-02 authority/storage/payload/ACL/privacy boundaries pass in the full suites.

No package, lockfile, public contract, configuration, environment variable, secret, or production migration procedure changed. No BM-008 application work, BM-009, schedules, operations domain, storage/file handling, OCR/POS/PNC, external provider, push, merge, deployment, or external-account mutation was performed.

BM-008 application work may resume only after Lead/independent QA approves and merges this Foundation prerequisite. Employee evidence remains blocked on BM-009 exactly as before.
