# BM-016 Foundation handoff

Prepared: 2026-09-24

Status: rounding decision integrated; D-40 settlement boundary added; first transactional advance/allocation/repayment Foundation slice implemented in migration 042 and `packages/database/src/payroll.ts`. Real PostgreSQL migration/integration validation is still blocked by local test environment configuration before database connection.

## Base

- Branch: `codex/bm016-payroll`.
- Required parent for BM-016 work remains `3f9234a1efb5580128de63bd56429cf7db38cce1`.
- Existing readiness document is intentionally preserved and updated.

## Rounding Decision

D-39 accepts monetary display/settlement rounding to nearest at configured currency precision, with exact halfway ties rounded away from zero for both positive and negative values. Stable policy identifier: `half_away_from_zero_v1`.

The previous OwnPay schema shape used UUID `Id` for `monetary_rounding_policy_id`; that was incompatible with the approved identifier, so the field now accepts the exact string policy ID or null where pay remains genuinely unconfigured. The missing tie policy no longer causes `configuration_required`; missing rates, pay schedules or other required configuration still can.

Implementation keeps exact intermediate operands. It does not round worked time or each earning segment and does not use binary floating point or `Math.round`.

## Direct Changes

- `docs/m0/05_DECISIONS.md`: added D-39 and updated D-08 dependency language.
- `docs/m0/04_CONTRACTS.md`: updated the value convention to name `half_away_from_zero_v1`.
- `docs/m0/contracts/schemas.json` and `packages/contracts/src/generated/schemas.json`: updated OwnPay `monetary_rounding_policy_id` and description.
- `docs/m0/contracts/examples.json` and `packages/contracts/src/generated/examples.json`: configured OwnPay examples now use `half_away_from_zero_v1`.
- `packages/domain/src/money.ts`: canonical rounding result now reports `half_away_from_zero_v1`; legacy `roundDecimalHalfUp` remains an alias for compatibility.
- `tests/unit/money.test.ts`: added exact-arithmetic regressions for positive/negative ties, below/above tie values, carry, zero normalization, large values, and aggregation before final rounding.
- `docs/engineering/BM-016-readiness-and-implementation-plan.md`: updated to remove the rounding-policy blocker while retaining the Foundation prerequisite.

## Foundation Slice Added

Migration 042 adds:

- `bm.payroll_advances`, immutable advance revisions, payment allocations and repayment records.
- Employee own advance request/list/cancellation.
- Owner/authorized decision, manager-created approved-unpaid advances, authorized list/detail reads.
- Allocation of one existing active Payroll payout economic event to exactly one pay period or one approved advance.
- Manual partial repayment, owner repayment reversal and bounded repayment history.
- Trigger guards that keep allocated payout corrections on the same Payroll employee-location/currency with amount at least allocated, and block allocated payout cancellation.
- Runtime wrappers exported from `packages/database/src/payroll.ts`.

The consumer operations now have callable Foundation exports, but they are not independently QA-ready until migration 042 applies cleanly in PostgreSQL and focused restricted-role integration/concurrency tests pass.

## Remaining Foundation Scope

The nine BM-016 consumer operations still require real database proof before Application work is dependency-ready:

1. `GET /me/pay`
2. `POST /me/advances`
3. `GET /me/advances`
4. `POST /advances/{advanceId}/decision`
5. `POST /locations/{locationId}/manager-advances`
6. `POST /locations/{locationId}/pay-allocations`
7. `GET /advances`
8. `GET /advances/{advanceId}`
9. `POST /me/advances/{advanceId}/cancellation`

`GET /me/pay` still has partial BM-015 support through `bm.get_own_pay`; migration 042 does not yet replace that projection with allocation-based paid/due values. The next Foundation step must validate and complete that projection plus restricted-role tests, catalog proofs, and BM-013/BM-014/BM-015 compatibility tests described in the readiness document.

## Contract Resolution

The rounding decision is complete and no longer blocks BM-016. The prior settlement blockers are resolved by D-40:

- `payment_event_id` is the active Payroll payout `operation_records.economic_event_id`.
- `expected_payment_version` is the payout `operation_records.current_version`.
- `pay_period_id` is `employee_location_paydays.id`.
- Allocated payout correction is constrained; cancellation is blocked while allocations exist.
- Partial advance disbursement is the sum of advance allocations.
- Manager-created advances start approved but unpaid.
- Manual repayments and once-only reversals are distinct from allocation reversal.

Sources checked:

- `docs/m0/04_CONTRACTS.md` says rates, pay schedules, payroll state, logs, advances and payment allocations all bind to one employee-location relationship; advance decision state and payment status are separate; approval never records money; ordinary pay allocations emit `workforce.pay.changed.v1`.
- `docs/m0/contracts/schemas.json` defines `PayAllocationCreate` with `payment_event_id`, `expected_payment_version`, `pay_period_id`, `advance_id`, amount and employee-location, and requires exactly one pay-period or advance target.
- `docs/01_SCOPE_AND_RULES.md` keeps the basic earned/paid/due and private advance request/decision flow in P1, while full installment/loan/payroll engine, advanced advance repayment arrangements and separately settled pay corrections remain later scope.
- `docs/m0/06_TICKETS.md` scopes BM-016 to payroll, advances and payment allocations with one economic payment reference.
- Existing BM-013/BM-014 SQL stores payroll payouts as `operation_records` with an `economic_event_id` and current revision version, while `economic_events` itself has no payment version. BM-014 payout correction/cancellation changes operation current state/version and excludes cancelled payouts from active operational totals.
- Existing BM-015 SQL has employee-location rates, paydays and `bm.get_own_pay`, but it returns paid `0`, empty `payment_event_ids`, and no advance/allocation storage.

The unresolved contract questions that block safe SQL are:

1. Payment identity and version: whether `PayAllocationCreate.payment_event_id` is exactly `operation_records.economic_event_id` for an active payroll payout is strongly implied, but not explicitly stated. `expected_payment_version` cannot apply to `bm.economic_events` because that table has no version; applying it to the payout operation record version would be an implementation inference.
2. Pay-period identity: `pay_period_id` is required for pay-period allocations, but no first-class pay-period entity exists. BM-015 has payday/pay-schedule rows and OwnPay `pay_schedule_id`; using that id as `pay_period_id` would define a contract behavior not currently stated.
3. Source payout correction/cancellation behavior: BM-016 requires paid/due to respect allocations, and BM-014 allows payout correction/cancellation. The contract does not define whether allocated payout correction should block, void allocations, require manual reallocation, or emit a new active state. The user explicitly did not authorize inventing reversal, repayment, overpayment or deduction rules.
4. Advance payment projection: `Advance.payment_status` allows unpaid, partly recorded and recorded, while `Advance.payment_event_id` is singular. The contract does not define how multiple partial payment allocations, cancelled source payments or corrected source payments should project into that singular field.
5. Manager-created advance initial semantics: the contract separates approval from payment and says manager-created advances are distinct from private employee requests, but does not define the initial state/payment status/version rules tightly enough to implement the lifecycle without choosing a financial policy.
6. Allocation target eligibility and authority: owner/manager visibility rules are defined at a high level, but the precise SQL authority check for creating allocations and manager-created advances is not specified beyond existing support feature labels.

The old blocker list below is retained as historical context for QA traceability; it should now be read against D-40 rather than treated as open decision work.

## Validation To Run

- `corepack pnpm --filter @bm/contracts validate`
- `corepack pnpm test:unit -- tests/unit/money.test.ts`
- `corepack pnpm --filter @bm/database typecheck`
- After the local test environment has valid `BM_ENV=test` and disposable PostgreSQL URLs: `corepack pnpm db:migrate:test`, focused BM-016 integration/concurrency tests, and then `corepack pnpm check`.
