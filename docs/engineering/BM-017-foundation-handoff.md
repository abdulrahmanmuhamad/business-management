# BM-017 Foundation handoff

Prepared: 2026-09-25

## Consumer matrix

| Operation | Canonical schema | Foundation export | Server-derived fields and authority | Persistence and effects |
|---|---|---|---|---|
| `POST /locations/{locationId}/pos-reports` / `submitPosReport` | Request `ReportSubmissionCreate`; response `PosReport`. Replacement requires `replaces_report_id` plus `expected_replaced_version`; initial submission omits the replacement version. | `submitPosReport(pool, input): Promise<PosReport>` in `@bm/database`. | Session, tenant, actor, support grant and membership are resolved from Better Auth session context in PostgreSQL. Evidence must be current clean `pos_report` evidence for the same tenant/location and exact immutable object version. A provided shift assignment must be a current published assignment for the same business date with `pos_report` responsibility and the submitting non-support actor must be the assigned employee. Missing shift assignment requires an override note and location operations approval authority. | Adds immutable POS report rows, current-head replacement lineage, audit row and reference-only `pos.report.submitted.v1` outbox event. Prior reports are retained and marked `replaced`; receipt remains separate from review, completion, PNC reconciliation and publication. |
| `GET /locations/{locationId}/pos-reports/{reportId}` / `getPosReport` | Response `PosReport`; missing or unauthorized returns `null` for nondisclosing HTTP 404 mapping. | `getPosReport(pool, input): Promise<PosReport \| null>`. | Resolves current session authority and requires location operations view authority. It does not expose original storage/provider metadata. | Reads the exact historical report row under current authority. No list endpoint or page scan is introduced. |
| `POST /locations/{locationId}/sales` / `recordEvidencedSales` | Request `SalesCreate`; response `MutationReceipt` shape exported as `SalesMutationReceipt`. | `recordEvidencedSales(pool, input): Promise<SalesMutationReceipt>`. | Resolves current session authority and requires location operations create authority. Sales must reference the current received POS report/version for the same tenant/location/business date and the matching current clean POS evidence source. Money stays as decimal integer strings until PostgreSQL numeric storage; no JavaScript number arithmetic is used. | Adds one accepted evidenced-sales row per canonical report/version/evidence-version source identity, audit row and reference-only `operation.changed.v1` invalidation signal. Duplicate source identity returns the existing economic row rather than creating a second contribution. |

## Contract and schema notes

- No generated contracts or canonical event definitions were changed.
- `PosReport` fields match the generated schema: `id`, `version`, `business_date`, `evidence_id`, `evidence_version`, `submitted_by`, `submitted_at`, `shift_assignment_id`, `receipt`, `review`, `supersedes_id`.
- `SalesCreate` optional/null behavior is preserved for `void_total`; categories are accepted as supplied after UUID, duplicate and money-currency validation.
- EBT is not modeled or added to gross sales in this Foundation slice.
- Category catalog semantics were not present in the contract; Foundation validates identifiers and duplicate category IDs but does not invent accounting formulas or category-total equations.

## Migration

- Added `packages/database/migrations/044_bm017_pos_reports_sales.sql`.
- Migration checksum: `fb50d4fdee8f4eb789b15bc4d2332bc7e139ebe6ed8d1497bd7ac61eec0d1c3b`.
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

## Remaining gaps

This delivery adds Foundation persistence and wrappers, but it does not yet include the full requested BM-017 integration/concurrency suite. In particular, there is no dedicated `tests/integration/bm017-pos*.test.ts` coverage yet for two-session replacement races, authority-loss replay, evidence invalidation races or canonical schema validation of every success response. The future HTTP consumer can call the three exports without handler SQL, fabricated fields, new client inputs or page scanning, but QA should require the missing focused BM-017 tests before merge approval.
