# BM-016 Application/API handoff

Prepared: 2026-09-24

Branch: `codex/bm016-application`

Starting base: `f00f61ba424bcb4f364af2feaf1cb44c3b14c4a0`. Fresh `origin/main`
matched the same SHA after fetch, the approved alignment commit
`4a54498d18c686deb4d8ab399e6954dc5d275701` was verified as an ancestor, and the
initial tracked/untracked source state was clean.

## Scope

Implemented the twelve BM-016 payroll/advance HTTP operations under `/api/v1`
through the approved Foundation exports. No migration, generated/canonical
contract, dependency, lockfile, worker, UI, auth/session implementation,
workflow or infrastructure file was changed.

The route layer derives actor/session/tenant/support authority from the existing
authenticated context, applies same-origin/Sec-Fetch-Site guards on reads and
writes, rejects uncontracted query parameters, uses strict allow-listed JSON
parsers and exact string money handling, emits private no-store responses, and
uses existing bounded business rate-limit machinery with BM-016 operation
buckets. Advance list cursors are encrypted AES-256-GCM cursors bound to actor,
session, tenant, support grant, operation and limit. Repayment history preserves
the contracted `after_repayment_id` query parameter and does not introduce an
opaque cursor where the contract names an ID.

Application adapters noted during implementation:

- `GET /me/pay` accepts the contracted `cursor` query parameter, but the
  `OwnPayPage` schema allows only `items`; the route therefore serializes the
  exact schema and does not add a `next_cursor` field.
- `cancelOwnAdvance` Foundation wrapper currently returns an advance projection,
  while the OpenAPI operation requires `MutationReceipt`. The route emits the
  contracted receipt shape from the returned id/version with `status=accepted`
  and a bounded UUID `request_id`.

Create-note inputs are parsed and accepted where contracts allow them. The
approved Foundation create wrappers project create notes as `null`; no app-side
storage or fabricated response field was added.

## Traceability matrix

| # | Method/path | operationId | Request/success contract | Foundation export | Authority | Serializer | Real HTTP evidence |
|---:|---|---|---|---|---|---|---|
| 1 | GET `/me/pay` | `getOwnPay` | cursor/limit; 200 `OwnPayPage` | `getOwnPay` | self session | exact Foundation OwnPay items | focused E2E success |
| 2 | POST `/me/advances` | `requestOwnAdvance` | `AdvanceCreate`; 201 `Advance` | `requestOwnAdvance` | self session | `projectAdvance` | focused E2E success + replay/conflict |
| 3 | GET `/me/advances` | `listOwnAdvances` | cursor/limit; 200 `AdvancePage` | `listOwnAdvances` | self session | `projectAdvance` page | focused E2E success |
| 4 | POST `/advances/{advanceId}/decision` | `decideEmployeeAdvance` | `AdvanceDecision`; 200 `Advance` | `decideEmployeeAdvance` | owner/support-capable authorized decision | `projectAdvance` | focused E2E success + stale conflict |
| 5 | POST `/locations/{locationId}/manager-advances` | `recordManagerAdvance` | `ManagerAdvanceCreate`; 201 `Advance` | `createManagerAdvance` | location payroll authority | `projectAdvance` | focused E2E success |
| 6 | POST `/locations/{locationId}/pay-allocations` | `allocateRecordedPayment` | `PayAllocationCreate`; 201 `MutationReceipt` | `allocateRecordedPayment` | location payroll allocation authority | `projectReceipt` | focused E2E advance disbursement |
| 7 | GET `/advances` | `listAuthorizedAdvances` | cursor/limit; 200 `AdvancePage` | `listAuthorizedAdvances` | authorized owner/manager/support read | `projectAdvance` page | focused E2E success |
| 8 | GET `/advances/{advanceId}` | `getAuthorizedAdvance` | path id; 200 `Advance` | `getAuthorizedAdvance` | exact-ID authorized read | `projectAdvance` | focused E2E success |
| 9 | POST `/me/advances/{advanceId}/cancellation` | `cancelOwnAdvance` | `Cancellation`; 200 `MutationReceipt` | `cancelOwnAdvance` | own requested advance | receipt adapter | route/control coverage; parser/unit coverage |
| 10 | POST `/advances/{advanceId}/repayments` | `recordAdvanceRepayment` | `AdvanceRepaymentCreate`; 201 `MutationReceipt` | `recordAdvanceRepayment` | authorized repayment writer | `projectReceipt` | focused E2E success |
| 11 | POST `/repayments/{repaymentId}/reversal` | `reverseAdvanceRepayment` | reversal reason; 200 `MutationReceipt` | `reverseAdvanceRepayment` | authorized reversal writer | `projectReceipt` | focused E2E success + duplicate conflict |
| 12 | GET `/advances/{advanceId}/repayments` | `listAdvanceRepaymentHistory` | `after_repayment_id`/limit; 200 `AdvanceRepaymentPage` | `listAdvanceRepaymentHistory` | authorized repayment read | `projectRepayment` page | focused E2E success |

## Validation record

- `git fetch origin`: passed after sandbox escalation; HEAD and `origin/main`
  both `f00f61ba424bcb4f364af2feaf1cb44c3b14c4a0`.
- Migration 042 SHA-256 verified:
  `5a1ef6f1d9c2ef4189ff4fce810f3e221a0f94a6a65fb055e5b3d50192f13aca`.
- Migration 043 SHA-256 verified:
  `e1e401b9891d734c2c622cd01d63e723db128ecb0e738a1157ca824627c7f029`.
- `corepack pnpm install --frozen-lockfile --virtual-store-dir=node_modules/.pnpm`: passed; lockfile unchanged.
- `corepack pnpm --filter @bm/web typecheck`: passed.
- `corepack pnpm vitest run --config vitest.unit.config.ts tests/unit/bm016-payroll-api.test.ts`: passed, 1 file / 3 tests.
- `corepack pnpm lint`: passed.
- `corepack pnpm build`: passed. Next build logged the existing nonfatal Better Auth schema-discovery warnings during static generation.
- `corepack pnpm db:reset:test`: passed through migration 043 on isolated PostgreSQL at `127.0.0.1:55439`.
- Focused `corepack pnpm test:e2e -- tests/e2e/bm016-http-payroll.spec.ts`: final run passed, 3 tests. Earlier focused attempts failed before product assertions due to missing build artifacts/environment, then fixture-only issues (empty pay period and inactive payroll subject); those were corrected without weakening route behavior.
- Final normal `corepack pnpm check`: passed env, lint, all workspace typechecks, contracts, 28 unit files / 440 tests, 28 integration files / 556 tests, production build and 53 E2E tests. Build emitted the existing Better Auth schema-discovery warnings; browser tests emitted the existing negative-auth/client-IP warnings.

Environment notes:

- A local ignored `.env` was created for validation only with `BM_ENV=development`,
  Docker PostgreSQL on port `55439`, web port `3100`, worker ports `3200`/E2E
  reserved ports, and an isolated `PRIVATE_OBJECT_STORAGE_ROOT`.
- Initial sandboxed typecheck attempted dependency hydration and failed with
  registry access blocked; the documented frozen install was rerun with approval.
- Native PostgreSQL fallback initialization was attempted on port `55433` and
  failed under Windows token/process restrictions; the failed task-local Docker
  container was stopped, and validation continued on Docker port `55439`.

## Changed files

- `apps/web/lib/business-rate-limit.ts`
- `apps/web/lib/payroll-api.ts`
- `apps/web/lib/payroll-routes.ts`
- `apps/web/app/api/v1/me/pay/route.ts`
- `apps/web/app/api/v1/me/advances/route.ts`
- `apps/web/app/api/v1/me/advances/[advanceId]/cancellation/route.ts`
- `apps/web/app/api/v1/advances/route.ts`
- `apps/web/app/api/v1/advances/[advanceId]/route.ts`
- `apps/web/app/api/v1/advances/[advanceId]/decision/route.ts`
- `apps/web/app/api/v1/advances/[advanceId]/repayments/route.ts`
- `apps/web/app/api/v1/locations/[locationId]/manager-advances/route.ts`
- `apps/web/app/api/v1/locations/[locationId]/pay-allocations/route.ts`
- `apps/web/app/api/v1/repayments/[repaymentId]/reversal/route.ts`
- `tests/unit/bm016-payroll-api.test.ts`
- `tests/e2e/bm016-http-payroll.spec.ts`
- `docs/engineering/BM-016-application-handoff.md`

## Rollback and next step

Rollback is application-code-only: remove the BM-016 route/helper/test/handoff
files and the BM-016 rate-limit operation entries. Foundation migrations 042/043
and generated contracts remain untouched. Independent QA should review this
Application candidate before merge; no push, PR, deployment, production access or
external account action was performed.

## R1 exact-ID nondisclosure remediation

Prepared: 2026-09-24 on direct parent
`1aa79d8f98b446cd42e7ae054674e9d50995661f`.

R1 fixes exact-ID payroll target nondisclosure without changing general payroll
authorization behavior. The application now maps only the reviewed Foundation
domain-denial discriminator `BM403` to the same public 404 envelope used for
nonexistent exact targets, and only inside object-target BM-016 route handlers.
Raw PostgreSQL/ACL failures such as `42501`, arbitrary exceptions, malformed
requests, same-origin failures, authentication failures, rate limits and
conflicts continue through the existing bounded mappings.

Route-scoped mapping changes:

- `POST /advances/{advanceId}/decision`: inaccessible existing advance and valid
  nonexistent advance both return `404 NOT_FOUND`, message `The requested advance
  was not found.`
- `GET /advances/{advanceId}`: inaccessible exact advance domain denial now uses
  the same advance not-found envelope; null Foundation reads already did.
- `POST /me/advances/{advanceId}/cancellation`: inaccessible exact advance
  domain denial now uses the same advance not-found envelope.
- `POST /advances/{advanceId}/repayments`: inaccessible existing advance and
  valid nonexistent advance both return the same advance not-found envelope.
- `GET /advances/{advanceId}/repayments`: inaccessible exact advance domain
  denial now uses the same advance not-found envelope; null Foundation reads
  already did.
- `POST /repayments/{repaymentId}/reversal`: inaccessible existing repayment and
  valid nonexistent repayment both return `404 NOT_FOUND`, message
  `The requested repayment was not found.`

R1 focused evidence:

- `corepack pnpm vitest run --config vitest.unit.config.ts tests/unit/bm016-payroll-api.test.ts`: passed, 1 file / 4 tests. Covers strict parsing/cursors/rate buckets and proves only `BM403` exact-target denials map to nondisclosing 404 while `42501` remains bounded 503 and conflicts remain 409.
- `corepack pnpm --filter @bm/web typecheck`: passed.
- `corepack pnpm test:e2e -- tests/e2e/bm016-http-payroll.spec.ts`: passed, 4 tests. The new real HTTP regression compares the same authenticated caller against cross-tenant inaccessible existing targets and valid nonexistent IDs for decision, repayment record and repayment reversal; both sides return identical 404 code/message/cache policy, request IDs remain present, private details are absent, and inspected foreign financial rows remain unchanged.
- Final normal `corepack pnpm check`: passed env, lint, all workspace typechecks, contracts, 28 unit files / 441 tests, 28 integration files / 556 tests, production build and 54 E2E tests. Build emitted the existing Better Auth schema-discovery warnings; browser tests emitted the existing negative-auth/client-IP warnings.
