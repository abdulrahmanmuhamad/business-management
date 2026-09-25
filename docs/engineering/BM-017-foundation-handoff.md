# BM-017 Foundation handoff

Prepared: 2026-09-25

## Consumer matrix

| Operation | Canonical schema | Foundation export | Server-derived fields and authority | Persistence and effects |
|---|---|---|---|---|
| `POST /locations/{locationId}/pos-reports` / `submitPosReport` | Request `ReportSubmissionCreate`; response `PosReport`. Replacement requires `replaces_report_id` plus `expected_replaced_version`; initial submission omits the replacement version. | `submitPosReport(pool, input): Promise<PosReport>` in `@bm/database`. | Session, tenant, actor, support grant and membership are resolved from Better Auth session context in PostgreSQL. Evidence must be current clean `pos_report` evidence for the same tenant/location and exact immutable object version. A provided shift assignment must be a current published assignment for the same business date with `pos_report` responsibility and the submitting non-support actor must be the assigned employee. Missing shift assignment requires an override note and location operations approval authority. | Adds immutable POS report rows, current-head replacement lineage, audit row and reference-only `pos.report.submitted.v1` outbox event. Prior reports are retained and marked `replaced`; receipt remains separate from review, completion, PNC reconciliation and publication. |
| `GET /locations/{locationId}/pos-reports/{reportId}` / `getPosReport` | Response `PosReport`; missing or unauthorized returns `null` for nondisclosing HTTP 404 mapping. | `getPosReport(pool, input): Promise<PosReport \| null>`. | Resolves current session authority and requires location operations view authority. It does not expose original storage/provider metadata. | Reads the exact historical report row under current authority. No list endpoint or page scan is introduced. |
| `POST /locations/{locationId}/sales` / `recordEvidencedSales` | Request `SalesCreate`; response `MutationReceipt` shape exported as `SalesMutationReceipt`. | `recordEvidencedSales(pool, input): Promise<SalesMutationReceipt>`. | Resolves current session authority and requires location operations create authority. Sales must reference the current received POS report/version for the same tenant/location/business date and the matching current clean POS evidence source. Money stays as decimal integer strings until PostgreSQL numeric storage; no JavaScript number arithmetic is used. Gross, void and category minor units are bounded to `0..9223372036854775807` in the wrapper, SQL command and table constraints. | Adds one accepted evidenced-sales row per canonical tenant/location/report/version/evidence-version source identity, audit row and reference-only `operation.changed.v1` invalidation signal. `MutationReceipt.request_id` is the generated command UUID persisted with the successful response, not the caller's idempotency key. Duplicate source identity returns the existing economic row/receipt only when stored economic inputs match; conflicting gross, void or category values raise canonical state conflict with no new effects. |

## Contract and schema notes

- No generated contracts or canonical event definitions were changed.
- `PosReport` fields match the generated schema: `id`, `version`, `business_date`, `evidence_id`, `evidence_version`, `submitted_by`, `submitted_at`, `shift_assignment_id`, `receipt`, `review`, `supersedes_id`.
- `SalesCreate` optional/null behavior is preserved for `void_total`; categories are accepted as supplied after UUID, duplicate, money-currency and canonical money-bound validation.
- EBT is not modeled or added to gross sales in this Foundation slice.
- Category catalog semantics were not present in the contract; Foundation validates identifiers and duplicate category IDs but does not invent accounting formulas or category-total equations.

## Migration

- Added `packages/database/migrations/044_bm017_pos_reports_sales.sql`.
- Migration checksum: `3f319070263a54ee5dc4cca8dab570302c3089c0ec21384f38ba11d5ee15f78f`.
- Existing migrations `001` through `043` were left byte-identical.
- New tables are RLS/FORCE RLS protected and writable only by `bm_queue_executor`; `bm_app` receives execute-only access to fixed `SECURITY DEFINER` functions.
- Direct application/worker table access remains revoked.

## Validation evidence

- `git fetch origin main`: passed after sandbox escalation; `origin/main` resolved to `5d4dcbdeb3b3b826dffe99ad9b60fb58934b82c8`.
- Starting root/branch/HEAD/ancestor: verified as `D:/bm017-foundation`, `codex/bm017-foundation`, `5d4dcbdeb3b3b826dffe99ad9b60fb58934b82c8`, ancestor `e2429a7106aa48f3d8a157767470880c35c12b52`.
- Initial worktree: only authorized `docs/engineering/BM-017-readiness-and-implementation-plan.md`.
- `corepack pnpm install --frozen-lockfile --virtual-store-dir=node_modules/.pnpm`: sandbox attempt was network-blocked; approved rerun passed.
- `corepack pnpm --filter @bm/database typecheck`: passed.
- `corepack pnpm --filter @bm/database build`: passed.
- `git diff --check`: passed.
- `corepack pnpm env:check`: passed.
- `corepack pnpm dev:infra`: sandbox/native attempt failed; approved Docker-backed rerun passed on isolated project `bm017_pos`.
- `corepack pnpm db:init:local`: sandbox visibility failed; approved rerun passed.
- `corepack pnpm db:migrate`: initial `044` failed atomically before application because the migration missed the schema CREATE grant; after the fix, replayed `001`-`043` unchanged and applied `044`.
- `corepack pnpm db:migrate:test`: same initial atomic failure and fixed replay outcome as development migrations.
- `corepack pnpm vitest run --config vitest.integration.config.ts tests/integration/migrations.test.ts`: first run failed 5 expected-output assertions that still stopped at `043`; after updating them for `044`, rerun passed 64/64.
- `corepack pnpm check`: passed. Gates included env check, lint, all package typechecks, contract validation, 441 unit tests, migration replay, 557 integration tests, build, and 54 E2E tests. The E2E outage database was removed and absence verified.
- Follow-up evidence task:
  - `tests/integration/bm017-pos-foundation.test.ts` added dedicated exported-boundary and two-session BM-017 coverage.
  - Initial focused run exposed a real `record_evidenced_sales` defect: source-dedup replay used `ON CONFLICT DO UPDATE`, requiring a table permission not granted to the function owner and producing duplicate audit/outbox effects. Migration `044` now uses insert-or-select source dedup and emits audit/outbox only for the first economic sales row.
  - R1 follow-up fixed the duplicate-source semantic comparison. The insert-or-select path now compares gross currency/minor units, void currency/minor units and categories before command completion. Exact money is normalized by PostgreSQL `numeric(19,0)`; no JavaScript `Number` or floating point is used. `jsonb` equality ignores JSON object key order inside category entries, while category array order, identity/composition, missing/null/value distinctions and duplicate-category validation remain meaningful.
  - First R1 focused run exposed an over-locking attempt: `SELECT ... FOR UPDATE` on `evidenced_sales` required `UPDATE` privileges. The final fix relies on the unique insert-conflict wait, then performs a read-only comparison under the existing owner privileges.
  - R2 follow-up enforced the canonical signed-64-bit money domain for accepted gross, void and category minor units in the TypeScript wrapper, SQL command validation and `evidenced_sales` persistence constraints, including the JSONB category constraint helper.
  - R2 also changed sales `MutationReceipt.request_id` from the caller idempotency key to the generated command UUID. Idempotency keys remain accepted up to the canonical 200-character limit and are stored in `bm.idempotency_records`; same-key replay returns the persisted response, and distinct valid keys with the same 100-character prefix remain distinct commands.
  - `corepack pnpm db:reset:test`: passed after the migration correction and applied `044` with checksum `3f319070263a54ee5dc4cca8dab570302c3089c0ec21384f38ba11d5ee15f78f`.
- `corepack pnpm vitest run --config vitest.integration.config.ts tests/integration/bm017-pos-foundation.test.ts`: passed 14/14.
- `corepack pnpm vitest run --config vitest.integration.config.ts tests/integration/migrations.test.ts`: passed 64/64 after checksum update.
- `corepack pnpm --filter @bm/database typecheck`: passed.
- `corepack pnpm contracts:check`: passed.
- `git diff --check`: passed.
- Final `corepack pnpm check`: passed. Gates included env check, lint, all package typechecks, contract validation, 441 unit tests, migration replay, 566 integration tests across 29 files, build and 54 E2E tests. The E2E outage database was removed and absence verified.

## BM-017 test-to-requirement evidence

| Area | Dedicated evidence |
|---|---|
| Authority | Responsible `pos_report` assignment submit succeeds; wrong-responsibility assignment denies; owner/manager override succeeds only with operations approval authority and true `submitted_by`; manager role without grant denies; foreign/wrong-location exact reads return `null`; replay after operations grant revocation denies before disclosure. |
| Evidence | Clean same-tenant/location `pos_report` evidence/version succeeds; wrong purpose, wrong version, rejected, quarantined and wrong-location evidence deny with no partial reports, sales, audit, outbox or command effects; historical report projection retains original evidence/version after replacement. |
| Reports | Initial submit returns canonical `received`/`not_reviewed`; same-key replay returns the same report; changed same-key payload conflicts; replacement requires current head/version, preserves old projection as `replaced`, and leaves exactly one current head. |
| Sales | Current report/version/evidence/date/currency succeeds with `void_total: null`, empty-category concurrency path and exact money above JavaScript safe integer; zero and `9223372036854775807` are accepted, while `9223372036854775808` and larger 19-digit gross, void and category amounts reject before effects. Duplicate category IDs reject at wrapper validation; repeated source under distinct keys returns the same sales ID/receipt and does not duplicate audit/outbox; stale report version denies. Same source plus changed gross amount, void amount, category amount or category composition raises `STATE_CONFLICT`; same source plus equivalent JSON object key order converges without a false conflict; same key plus changed payload remains `IDEMPOTENCY_CONFLICT`. Rejection snapshots prove unchanged sales content/row count, report head/version, sales command count, audit/outbox effects and active stored economic representation. |
| Security/effects | Success responses validate against canonical `PosReport` and `MutationReceipt`; direct `bm_app` table write is denied; POS functions are owned by `bm_queue_executor`, `SECURITY DEFINER`, fixed `search_path=pg_catalog`, executable by `bm_app`, not PUBLIC; events remain reference-only in asserted counts and payload shape. |
| Concurrency | Two genuine sessions prove blocking for competing replacements, equal competing sales for one source, conflicting competing sales in both writer orders, sales-before-replacement, replacement-before-sales and evidence-state invalidation. Outcomes assert one winner/replay/conflict, stored sales values equal the winner payload, no duplicate current head/source effects, no loser command/audit/outbox/economic effects and no deadlock. |

## Remaining gaps

The future HTTP consumer can call the three exports without handler SQL, fabricated fields, new client inputs or page scanning. BM-017 still does not implement HTTP routes, UI, PNC extraction/comparison, report exports or accounting policy.
