# BM-017 Application handoff

Prepared: 2026-09-25

## Scope

Implemented only the BM-017 Application/API consumer for the approved Foundation exports:

| Operation | Contract input/output | Foundation export | HTTP/security/test evidence |
|---|---|---|---|
| `POST /api/v1/locations/{locationId}/pos-reports` / `submitPosReport` | `ReportSubmissionCreate`; `201 PosReport` | `submitPosReport` | Strict path/body/idempotency validation, same-origin enforcement, operation rate bucket, real HTTP responsible shift and override replacement coverage. |
| `GET /api/v1/locations/{locationId}/pos-reports/{reportId}` / `getPosReport` | Path IDs only; `200 PosReport` | `getPosReport` | No query/body surface, same-origin enforcement, read rate bucket, exact historical read and nondisclosing inaccessible/nonexistent target coverage. |
| `POST /api/v1/locations/{locationId}/sales` / `recordEvidencedSales` | `SalesCreate`; `201 MutationReceipt` | `recordEvidencedSales` | Strict exact money/category/source validation, same-origin enforcement, operation rate bucket, real HTTP source deduplication, state conflict, replay and receipt coverage. |

## Notes

- No migrations, generated/canonical contracts, dependencies, lockfiles, auth/session code, worker, UI, workflows or infrastructure were changed.
- HTTP idempotency follows the merged OpenAPI header bound of 1-128 characters. The BM-017 application parser is local to `apps/web/lib/pos-api.ts`, rejects HTTP control characters, accepts contract-valid punctuation and interior spaces, and preserves accepted header values as received from the HTTP framework.
- POS report and sales serializers are explicit allow-lists. Evidence storage/provider metadata is not exposed.
- Raw database/ACL failures are bounded as unavailable/internal responses. Structured BM-017 conflict and nondisclosure cases stay distinct.

## Validation record

- Starting base: `a4401d40eb5dd33b430be069379beb8543017c53`; branch `codex/bm017-application`; clean tracked/untracked source before implementation; `HEAD == origin/main`; required Foundation ancestor `b95e01088b247aa3bf4c600ef66eb3b98c552196` verified.
- `corepack pnpm install --frozen-lockfile --virtual-store-dir=node_modules/.pnpm`: passed after the first sandboxed test/typecheck attempts hit blocked registry access. Lockfile unchanged; dependencies hydrated into the checkout-local virtual store.
- `corepack pnpm env:check`: passed with task-local Docker PostgreSQL on `127.0.0.1:55440`, web port `3100`, worker ports `3217`/E2E-reserved ports, and isolated private object storage under this worktree.
- `corepack pnpm dev:infra`: passed for Compose project `bm017_pos_app`.
- `corepack pnpm db:init:local`: passed.
- `corepack pnpm db:migrate`: passed through migration `044`.
- `corepack pnpm db:migrate:test`: passed through migration `044`.
- `corepack pnpm --filter @bm/database build`: passed.
- Focused `corepack pnpm vitest run --config vitest.unit.config.ts tests/unit/bm017-pos-api.test.ts`: passed, 1 file / 4 tests.
- Focused `corepack pnpm --filter @bm/web typecheck`: passed.
- Focused `corepack pnpm build`: passed; Next route inventory included `/api/v1/locations/[locationId]/pos-reports`, `/api/v1/locations/[locationId]/pos-reports/[reportId]`, and `/api/v1/locations/[locationId]/sales`.
- Focused `corepack pnpm test:e2e -- tests/e2e/bm017-http-pos.spec.ts`: final run passed, 5 tests. Initial focused run passed 4/5 and failed the responsible-shift success fixture with HTTP 503 because the test employee had a published `pos_report` assignment but lacked the Foundation-required operations `create` grant. The fixture was corrected to match the approved Foundation authority model; no product behavior was weakened.
- `corepack pnpm lint`: passed.
- `corepack pnpm contracts:check`: passed.
- Final normal `corepack pnpm check`: passed env, lint, all workspace typechecks, contracts, 29 unit files / 445 tests, migration replay plus 29 integration files / 571 tests, production build, and 59 E2E tests. The E2E outage database was removed and absence verified.
- `git diff --check`: passed. It emitted only the existing Windows working-copy warning that `apps/web/lib/business-rate-limit.ts` will be normalized from LF to CRLF when Git touches it.
- `git diff --cached --check`: passed.
- Protected diff check found no changes under `packages/database/migrations`, generated contracts, `docs/m0/contracts`, dependency/lockfile, workflow/infra, or worker paths.
- Migration `044_bm017_pos_reports_sales.sql` SHA-256 verified as `3f319070263a54ee5dc4cca8dab570302c3089c0ec21384f38ba11d5ee15f78f`.

## R1 idempotency follow-up

Implemented only the independently reported BM-017 `Idempotency-Key` mismatch for:

- `POST /api/v1/locations/{locationId}/pos-reports`
- `POST /api/v1/locations/{locationId}/sales`

Validation and evidence:

- Preflight verified branch `codex/bm017-application`, required HEAD `948fcfb16bd0456c4ddfe633f5bc3cac952df81a`, direct parent `a4401d40eb5dd33b430be069379beb8543017c53`, and clean tracked/untracked source state before edits.
- `git fetch origin`: passed after sandbox escalation; `origin/main` and merge-base remained `a4401d40eb5dd33b430be069379beb8543017c53`, so no base drift was present.
- Read the canonical and generated OpenAPI `Idempotency-Key` header definitions and the schedule-style parser before editing.
- `corepack pnpm vitest run --config vitest.unit.config.ts tests/unit/bm017-pos-api.test.ts`: passed, 1 file / 5 tests. Direct parser coverage includes missing, empty, lengths 1/7/128 accepted, lengths 129/200 rejected, punctuation/interior spaces accepted, controls rejected directly, and accepted values unchanged.
- Initial `corepack pnpm test:e2e -- tests/e2e/bm017-http-pos.spec.ts`: failed before product execution because PostgreSQL on `127.0.0.1:55440` was not running.
- `corepack pnpm env:check`: passed.
- `corepack pnpm --filter @bm/database build`: passed.
- `corepack pnpm dev:infra`: first sandboxed run failed with a spawn error; escalated documented run passed for Compose project `bm017_pos_app`.
- `corepack pnpm db:migrate:test`: passed through migration `044`.
- `corepack pnpm db:init:local`: first sandboxed run failed with a spawn error; escalated documented run passed.
- `corepack pnpm db:migrate`: passed through migration `044`.
- `corepack pnpm build`: passed; route inventory included both BM-017 POST routes and POS report read route.
- Focused HTTP rerun before rebuilding had failed with the previous production build rejecting a one-character POS report key; after rebuilding, a second focused run exposed a sales fixture error where sales used evidence independent from its report and returned `404`. The fixture was corrected to match the existing successful Foundation path; no product behavior was weakened.
- Final focused `corepack pnpm test:e2e -- tests/e2e/bm017-http-pos.spec.ts`: passed, 6 tests. Coverage includes both POST operations for one-character and 128-character accepted keys, 129-character canonical `INVALID_REQUEST`, representative punctuation/interior-space keys excluded by the old regex, same-key/same-payload replay without duplicate economic/audit/outbox/idempotency effects, same-key/changed-payload `IDEMPOTENCY_CONFLICT`, and invalid-key no-effect checks.
- Final normal `corepack pnpm check`: passed env, lint, all workspace typechecks, contracts, 29 unit files / 446 tests, migration replay plus 29 integration files / 571 tests, production build, and 60 E2E tests. The E2E outage database was removed and absence verified.
- Migration `044_bm017_pos_reports_sales.sql` SHA-256 verified as `3f319070263a54ee5dc4cca8dab570302c3089c0ec21384f38ba11d5ee15f78f`.

R1 changed files:

- `apps/web/lib/pos-api.ts`
- `tests/unit/bm017-pos-api.test.ts`
- `tests/e2e/bm017-http-pos.spec.ts`
- `docs/engineering/BM-017-application-handoff.md`

## Original changed files

- `apps/web/app/api/v1/locations/[locationId]/pos-reports/route.ts`
- `apps/web/app/api/v1/locations/[locationId]/pos-reports/[reportId]/route.ts`
- `apps/web/app/api/v1/locations/[locationId]/sales/route.ts`
- `apps/web/lib/business-rate-limit.ts`
- `apps/web/lib/pos-api.ts`
- `apps/web/lib/pos-routes.ts`
- `tests/unit/bm017-pos-api.test.ts`
- `tests/e2e/bm017-http-pos.spec.ts`
- `docs/engineering/BM-017-application-handoff.md`

## Rollback and next step

Rollback is application-code-only: remove the three route files, POS parser/route helpers, BM-017 rate-limit operation entries, tests, and this handoff. Foundation migration `044` and all generated contracts remain untouched. Independent QA should review this completed candidate before merge; no push, PR, deployment, production access, external account change, or subagent occurred.
