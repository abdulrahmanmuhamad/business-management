# BM-016 readiness and implementation plan

Prepared: 2026-09-24

Task boundary: prerequisite verification and planning only. No production code, migrations, contracts, tests, commits, push, PR, deploy, reset, stash, rebase, merge, or additional worktree creation was authorized or performed.

## 1. Base and prerequisite ancestry

- Worktree root verified: `D:\bm016-payroll`.
- Required branch verified: `codex/bm016-payroll`.
- Clean initial source verified by `git status --short --branch`: only `## codex/bm016-payroll` before creating this document.
- Fresh remote check: `git fetch origin main` succeeded after sandbox escalation because the worktree metadata is stored under `D:/business-management/.git/worktrees/bm016-payroll/FETCH_HEAD`.
- Proposed BM-016 base SHA: `3f9234a1efb5580128de63bd56429cf7db38cce1`.
- Fresh `origin/main` after fetch: `3f9234a1efb5580128de63bd56429cf7db38cce1`.
- Required BM-015 ancestor `956a9259c8c5fe24a96a265414a209902d401235`: verified ancestor of HEAD.

## 2. Operation, requirement, and capability matrix

| Contracted operation | Request and response | Authority and privacy | Required Foundation capability | Exists now? | Idempotency / concurrency / replay | Pagination | Audit / event behavior | Evidence and tests | Proposed owner |
|---|---|---|---|---|---|---|---|---|---|
| `GET /me/pay`, `getOwnPay` | Success `200 OwnPayPage`; no body. Each `OwnPay` row has one employee-location, period dates, status, earned/paid/due, rates, payday, worked seconds, exact earning segments, pending exception IDs, precision and rounding policy ID. | Subject self only. Accessible outside live window. Must not combine locations. | Read separate employee-location pay rows from approved work, effective rates, paydays, payroll state, paid allocations, advance effects, and exact operands. | Partial. `bm.get_own_pay(session, after_employee_location_id, limit)` and TS wrapper exist. It currently calculates earned/due from BM-015 timekeeping and returns paid `0`; no allocation/advance storage exists. | Replay is read-only/current-state. BM-015 tests cover revoked/superseded access and pending exception exclusion. Paid/due replay with allocations not possible yet. | Contract page is `items` only; DB wrapper supports `afterEmployeeLocationId` and `limit`. | No mutation event. Later pay invalidation is emitted by rate/payday/timekeeping mutations as `workforce.pay.changed.v1`. | `packages/database/migrations/038_bm015_timekeeping_foundation.sql`; `packages/database/src/timekeeping.ts`; `tests/integration/bm015-timekeeping-foundation.test.ts`. Missing BM-016 allocation/advance paid/due tests. | Workforce/Application after Foundation adds allocation/advance primitives. |
| `POST /me/advances`, `requestOwnAdvance` | Body `AdvanceCreate`; success `201 Advance`. Required `requested_amount`, `requested_date`, `employee_location_id`; optional `notes`. | Subject self. Private employee request. Owner authority may read/decide; manager must not discover pending private requests. | Transactional private advance create anchored to tenant and employee-location; exact-ID read; private projection; owner notification/event; idempotency. | Missing. No advance tables, DB functions, wrappers, or routes were found. Support feature labels include `advances`, but no economic advance persistence capability exists. | Must be same-key/same-payload replay with current authority recheck and changed-payload `IDEMPOTENCY_CONFLICT`. | N/A for create. | Needs reference-only audit/outbox; `advance.changed.v1` contract exists. | Contract schemas/events exist. No source/test implementation evidence. | Foundation first; then Workforce/API. |
| `GET /me/advances`, `listOwnAdvances` | Success `200 AdvancePage`; no body. Items max 100, `next_cursor`. | Subject self only. Private own history, including request state, without exposing others. | Stable private list with cursor bound to subject/tenant/authorization/projection; nondisclosing inaccessible rows. | Missing. | Read replay current-authority checked. | Required: stable opaque cursor, max 100. | No mutation event. | Contract only. | Foundation first; then Workforce/API. |
| `POST /advances/{advanceId}/decision`, `decideEmployeeAdvance` | Body `AdvanceDecision`; success `200 Advance`. Required `expected_version`, `decision=approve|reject`; optional `notes`. | Owner-authority private decision. Manager cannot discover pending request. | Exact-ID private advance lock, version precondition, owner/delegated-owner authority, state transition requested -> approved/rejected, nondisclosing not found, audit/outbox. | Missing. | Optimistic concurrency via `expected_version`; current-authority replay required. | N/A. | Needs reference-only audit/outbox and `advance.changed.v1`. | Contract only. | Foundation first; then Workforce/API. |
| `POST /locations/{locationId}/manager-advances`, `recordManagerAdvance` | Body `ManagerAdvanceCreate`; success `201 Advance`. Required `amount`, `employee_location_id`; optional `notes`. | Distinct authorized manager-created workflow. Does not consume or reveal private employee requests. Owner notified. | Create manager-recorded advance with explicit location/employee-location authority, tenant/currency checks, separate source, audit/outbox. | Missing. | Idempotent create; changed-payload conflict; replay rechecks authority. | N/A. | Needs reference-only audit/outbox and `advance.changed.v1`. | Contract only. | Foundation first; then Workforce/API. |
| `POST /locations/{locationId}/pay-allocations`, `allocateRecordedPayment` | Body `PayAllocationCreate`; success `201 MutationReceipt`. Required `payment_event_id`, `expected_payment_version`, exactly one of `pay_period_id` or `advance_id`, `amount`, `employee_location_id`. | Authorized payroll/payment allocation scope only. Existing economic payment; app records business activity and does not initiate money transfer. | Transactional allocation against one economic payment, same tenant/currency/employee-location, atomic cap on active payment, no duplicate economic payment, concurrent allocation lock, cancellation/revision interaction with BM-013/014 payout payments. | Missing. No `pay_allocation` tables/functions/wrappers/routes. Payout economic records exist, but allocation layer does not. | Required optimistic concurrency on payment version; allocation cap under concurrent attempts; replay rechecks authority. | N/A. | Needs reference-only audit/outbox. Event payload contract includes `pay_allocation` and `employee_location_payroll_state` record kinds. | Contract examples only; no implementation tests. | Foundation first; then Workforce/API. |
| `GET /advances`, `listAuthorizedAdvances` | Success `200 AdvancePage`; no body. | Owner-authority sees private pending requests. Manager sees only owner-approved records with explicit scope. No hidden counts or pagination leaks. | Projection-aware stable list with private pending visibility only for owner authority and approved-only manager projection. | Missing. | Read current authority. | Required opaque stable cursor, max 100, no private count leaks. | No mutation event. | Contract only. | Foundation first; then Workforce/API. |
| `GET /advances/{advanceId}`, `getAuthorizedAdvance` | Success `200 Advance`; no body. | Employee self or owner authority. Manager only after owner approval plus explicit grant. Unknown/inaccessible returns generic not found. | Exact-ID read with nondisclosing cross-tenant/location/private boundaries and projection rules. | Missing. | Read current authority. | N/A. | No mutation event. | Contract only. | Foundation first; then Workforce/API. |
| `POST /me/advances/{advanceId}/cancellation`, `cancelOwnAdvance` | Body `Cancellation`; success `200 MutationReceipt`. | Own still-requested unpaid request only. Approved/paid request cannot be erased; private state/history retained. | Lock advance, verify self, requested/unpaid state, expected version, immutable cancellation history, audit/outbox. | Missing. | Optimistic concurrency through cancellation schema precondition; replay current-authority checked. | N/A. | Needs reference-only audit/outbox and `advance.changed.v1`. | Contract only. | Foundation first; then Workforce/API. |

## 3. Existing versus missing Foundation capabilities

Existing and usable:

- BM-013 payout Foundation and application capabilities exist for payout/vendor/payroll records, payroll privacy projection, snapshot list semantics, evidence sensitivity checks, and runtime grants.
- BM-014 payout revision/cancellation Foundation and application capabilities exist for immutable payout corrections, cancellation, current-authority replay, cancellation reason privacy, and active-total exclusion.
- BM-015 timekeeping Foundation exists for employee-location identities, rates, paydays, payroll state, normal time logs, unscheduled work review/re-review, exact worked seconds, earning segments, pending exception exclusion, own-pay reads, and relevant wrappers in `packages/database/src/timekeeping.ts`.
- `bm.get_own_pay` is exported through the application role and covered by BM-015 integration tests, including approved work/rate/payday paths and pending/rejected/cancelled/re-review interactions.

Missing for BM-016:

- No advance storage tables, current-head/version model, immutable history, SQL functions, runtime grants, TypeScript wrappers, routes, or tests.
- No payment allocation storage, cap/remaining calculation, SQL functions, runtime grants, TypeScript wrappers, routes, or tests.
- No Foundation function that atomically references one existing economic payment and allocates it to a pay period or advance with same tenant/currency/employee-location enforcement.
- No Foundation behavior for concurrent allocation/decision races.
- No exact-ID advance read/list projection boundary implementation.
- No bridge from BM-014 payout correction/cancellation to paid/due recomputation or allocation invalidation/reversal behavior.
- No application error mapping for BM-016-specific conflicts beyond reusable BM-013/BM-015 patterns.

Therefore BM-016 cannot start as Application-only work without repeating the BM-015 failure pattern. Handler SQL, list scanning, or application prechecks would violate the requested transactional Foundation boundary.

Resume finding:

The rounding decision does not replace BM-016 Foundation, but it also does not resolve the remaining money-movement semantics required to write safe SQL. Existing BM-013/BM-014 payout records expose one `economic_event_id` and operation current versions, while `bm.economic_events` is not versioned. Existing BM-015 paydays and OwnPay rows expose pay schedule/period dates, but there is no first-class `pay_periods` table or explicit mapping from `PayAllocationCreate.pay_period_id` to `employee_location_paydays.id`. The contracts require allocation against one `payment_event_id` plus `expected_payment_version` and exactly one pay-period or advance target, but do not define source payout correction/cancellation behavior after allocation, multiple partial advance payments against a singular `Advance.payment_event_id`, or the precise initial state/payment status for manager-created advances.

These are material contract gaps, not ordinary implementation choices. Implementing allocation caps, paid/due recomputation, advance payment status and correction/cancellation effects without them would invent repayment, reversal, overpayment or deduction rules that BM-016 has not authorized.

## 4. Contract decisions

Resolved:

- Employee-location pay administration is accepted by D-08 and M0 amendment item 7. Rates, pay schedules, paydays, pay state and pay results belong to one employee-location. P1 does not automatically consolidate payroll across locations.
- Exact arithmetic is accepted: exact worked intervals/minutes and fixed/exact decimal rates; no default time rounding and no per-segment monetary rounding.
- Display/settlement rounding is only at configured currency precision using `half_away_from_zero_v1`: round to nearest, with exact halfway ties rounded away from zero for both positive and negative values.
- Pending/rejected/cancelled unscheduled work does not contribute to approved earnings; approved-work interval changes require re-review and suspend earnings until reapproved.
- Payout corrections/cancellations are immutable and cancelled payouts are excluded from active operational totals/current calculations.
- Payroll privacy and support access are current-authority checked and projection-based; broad audit/outbox payloads cannot include payroll/private values.

Resolved by D-39:

- The prior half-minor-unit tie-policy blocker is closed. USD examples: `10.005 -> 10.01`, `-10.005 -> -10.01`, `10.004 -> 10.00`, `-10.004 -> -10.00`, `10.006 -> 10.01`, `-10.006 -> -10.01`.
- The stable policy identifier is `half_away_from_zero_v1`. The former `monetary_rounding_policy_id` UUID schema was incompatible with this identifier, so the directly affected OwnPay schema field now accepts the string policy ID.
- The missing tie policy must no longer cause `configuration_required`; that status remains valid for genuinely missing rates, pay schedules or other required configuration.

## 5. Ordered implementation plan

Final verdict for this readiness task: **BM-016 FOUNDATION PREREQUISITE REQUIRED**.

Contract-resolution prerequisite before writing the BM-016 SQL migration:

1. Define whether `payment_event_id` is the `operation_records.economic_event_id` of an active payroll payout, and whether `expected_payment_version` is the matching payout operation record `current_version`.
2. Define the canonical `pay_period_id` source, especially whether BM-015 `employee_location_paydays.id` is the pay-period identity or whether a new period/snapshot table must exist.
3. Define what happens to active allocations when the source payout is corrected or cancelled, including whether correction is blocked while allocated, allocations become inactive, or manual reallocation is required.
4. Define how `Advance.payment_event_id` projects when an advance can be partly recorded by more than one allocation, and how cancelled/corrected source payouts affect `payment_status`.
5. Define the initial state/payment status/version behavior for manager-created advances.
6. Define the exact authority feature/action needed for manager-created advances and pay allocations, preserving owner/private-request and manager-approved-only visibility.

1. Foundation migration:
   - Add `employee_advances` with tenant, employee-location, location, subject membership, source, amount, state, requested date, requested_by, payment status/reference, version, current/history metadata.
   - Add immutable advance history/revision/audit rows if not folded into an existing generic revision primitive.
   - Add `pay_allocations` referencing one existing economic payment/payout/payment event and either one pay period or one advance, with amount, employee-location, currency, active/cancelled status, idempotency key and version.
   - Add constraints/indexes for tenant/location/employee-location anchoring, same-currency checks, exact-ID reads, stable list pagination, idempotency, allocation uniqueness/cap enforcement and concurrent locking.
   - Add `SECURITY DEFINER` functions with safe `search_path`, owned by the executor role, no direct table privileges for application runtimes, and grants only to the intended runtime role.
   - Implement private advance create/list/read/decision/manager-create/cancel and allocation commands in SQL.
   - Emit reference-only audit/outbox rows, including `advance.changed.v1` and pay invalidation events where appropriate.
   - Add compatibility behavior for BM-013/BM-014 payout correction/cancellation so paid/due/allocation status never references a cancelled active payment as still paid.
2. Database wrappers and domain/API:
   - Add `packages/database/src/payroll.ts` or a clearly named BM-016 module for wrappers and error classification.
   - Add domain validators using generated contract shapes; preserve decimal/money strings beyond JavaScript safe-integer range.
   - Add Next route handlers for all BM-016 operations under the existing route conventions.
   - Add cursor encoding/decoding for advance pages with no private count leaks.
3. UI handoff:
   - Handoff to BM-024A for own pay, private advance request/status, owner decision, manager-created advance and allocation workflows after real APIs pass tests.

## 6. Proposed file ownership

- Foundation: `packages/database/migrations/042_bm016_payroll_advances_allocations.sql`, `packages/database/src/payroll.ts`, `tests/integration/bm016-payroll-foundation.test.ts`, migration checksum updates if applicable.
- Workforce/Application: `apps/web/app/api/v1/me/pay/route.ts`, `apps/web/app/api/v1/me/advances/route.ts`, `apps/web/app/api/v1/me/advances/[advanceId]/cancellation/route.ts`, `apps/web/app/api/v1/advances/route.ts`, `apps/web/app/api/v1/advances/[advanceId]/route.ts`, `apps/web/app/api/v1/advances/[advanceId]/decision/route.ts`, `apps/web/app/api/v1/locations/[locationId]/manager-advances/route.ts`, `apps/web/app/api/v1/locations/[locationId]/pay-allocations/route.ts`, `apps/web/lib/payroll-api.ts`, `apps/web/lib/payroll-routes.ts`, route unit/e2e tests.
- Contracts: no endpoint/name guesswork needed; generated contracts already include the BM-016 surface. Only rounding-policy clarification should touch contracts if required.
- UI later: BM-024A owns actual UI screens/components after API completion.

## 7. Acceptance tests

Foundation tests:

- Own pay remains separated by employee-location and never produces a combined employee total.
- Approved scheduled work contributes exact operands; pending/rejected/cancelled unscheduled work does not.
- Rate changes split earning segments within a worked interval without per-segment monetary rounding.
- Approved unscheduled-work correction returning to pending suspends earnings until re-review and then restores/updates the same linked economic work record.
- Self advance request is private from managers, readable by self and owner-authority, and cancellable only while requested/unpaid.
- Owner decision uses `expected_version`; stale and concurrent decisions fail deterministically.
- Manager-created advance requires explicit manager authority and cannot consume/discover private employee requests.
- Authorized advance list pagination is stable and does not leak hidden counts.
- Pay allocation accepts exactly one target, uses one existing economic payment, enforces same tenant/location/employee-location/currency, caps allocation atomically under concurrency, and preserves payment identity.
- Idempotent replay rechecks current authority for every mutation.
- Cross-tenant/cross-location/inaccessible IDs are nondisclosing.
- Audit/outbox payloads are reference-only and omit payroll/private values.

Application/e2e tests:

- HTTP schemas/statuses for every BM-016 operation, including `400/401/403/404/409/422/429/503` mappings.
- Private advance user journey: employee request, owner approve/reject, manager non-discovery, self cancellation denial after approval/payment.
- Allocation journey: payroll payout exists, allocation references it, own pay shows paid/due separately per employee-location.
- JavaScript safe-integer protection: money/quantity strings above safe integer range serialize and validate without numeric coercion.

Cross-ticket compatibility:

- BM-013 payroll payout privacy remains intact when a payment becomes allocatable.
- BM-014 cancelled/corrected payout cannot continue to count as active paid allocation without explicit valid state.
- BM-015 timekeeping re-review and payroll-state invalidation continue to affect earned/due without breaking existing tests.

## 8. Migration and rollback implications

A new migration is necessary for advances and payment allocations. It should be forward-only, preserve all existing BM-013 to BM-015 migrations, add no production data rewrite, and fail closed for inconsistent legacy state. Rollback posture should be restore-forward rather than destructive rollback: disable new routes, leave immutable records/audit intact, and apply a forward corrective migration if a defect is found. No external payment execution or accounting ledger semantics should be introduced.

## 9. Environmental readiness and probes executed

Actual probes executed:

- `Get-Content` on `AGENTS.md`-required scope docs and task paste.
- `git status --short --branch`
- `git rev-parse HEAD`
- `git rev-parse origin/main`
- `git branch --show-current`
- `git merge-base --is-ancestor 956a9259c8c5fe24a96a265414a209902d401235 HEAD`
- `git fetch origin main`
- `rg --files`
- `rg` inspections for BM-013/014/015/016, advances, allocations, own pay, generated contracts and migrations.
- Node JSON extraction from generated OpenAPI/schemas.
- `node --version`: `v24.21.0`.
- `corepack pnpm --version`: `12.3.4`.
- `Get-PSDrive -Name D,C`: D free `7423008768` bytes; C free `8735145984` bytes.
- `Test-Path node_modules/.pnpm`: `False`.
- `Get-Content compose.yaml`: PostgreSQL 18.6 image on `127.0.0.1:${BM_POSTGRES_PORT:-55432}:5432` with named volume `bm-postgres-data`.

Readiness:

- Node and pnpm match pinned versions in `package.json`.
- Frozen checkout-local dependencies are not installed because `node_modules/.pnpm` is absent.
- Local PostgreSQL setup is defined but was not started or reset for this planning task.
- Proposed isolated BM-016 infrastructure for implementation: PostgreSQL port `55433`, volume `bm016-postgres-data`, database `bm016_payroll_test`, queue prefix `bm016_payroll`, web port `3106`, worker health port `3206`, object/storage prefix `bm016/`.

Blocked or intentionally not run:

- No full aggregate, install, database reset, service start, browser test, production probe, or broad test run was executed. The task asked to use existing tests/source first and avoid full aggregate for the planning document.

## 10. Next task and bounded scope

Next task: BM-016 contract resolution for payroll payment allocation and advance payment semantics, followed by the BM-016 Foundation prerequisite for payroll advances and payment allocations.

Bounded implementation brief:

Implement only the transactional Foundation primitives required by BM-016: private employee advances, owner decisions, manager-created advances, authorized exact/list reads, own cancellation of requested unpaid advances, and payment allocations against one existing economic payment. Preserve BM-013 payout privacy, BM-014 immutable payout correction/cancellation behavior, and BM-015 employee-location/timekeeping exact earning operands. Do not implement UI, external money transfer, accounting ledger semantics, taxes, automatic deductions, cross-location payroll consolidation, BM-017 ingestion, or production deployment. Return a handoff with exact migrations, functions, grants, tests and any remaining Application blockers.

Current verdict after R1 remediation: **BM-016 FOUNDATION ROUNDING AND REPAYMENT CONTRACT QA PASSED LOCALLY**.

This branch records D-40 and includes migration 042 plus TypeScript Foundation wrappers for advances, allocations, manual repayments and repayment reversal. R1 adds final-boundary OwnPay half-away-from-zero rounding in SQL, repayment record/reversal/history contracts, contract validation guards, focused live PostgreSQL integration coverage, and the updated migration checksum. The aggregate `corepack pnpm check` passed locally on 2026-09-24 against the disposable PostgreSQL setup.
