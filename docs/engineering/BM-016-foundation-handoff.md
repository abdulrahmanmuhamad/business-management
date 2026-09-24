# BM-016 Foundation handoff

Prepared: 2026-09-24

Status: BM-016 Foundation R1 remediation in progress. Migration 042, database wrappers, frozen contracts and focused tests now address the two substantiated QA findings: OwnPay final monetary rounding and missing repayment record/reversal/history contracts. The work remains scoped to Foundation contracts/database/tests; no HTTP handlers, UI, automatic wage deductions, allocation reversal, BM-017 behavior, deployment or production access was introduced.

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

R1 remediation changes:

- `packages/database/migrations/042_bm016_payroll_advances_allocations.sql`: added `bm.payroll_round_fractional_minor_units(numeric)` and routed OwnPay earned/due through final-boundary half-away-from-zero rounding instead of truncation.
- `tests/integration/bm016-payroll-foundation.test.ts`: added live PostgreSQL OwnPay coverage for below-half, exact-half, above-half, aggregate-before-final-rounding, large exact amounts, 0-decimal currency precision and allocation-backed paid/due; validates live OwnPay and repayment responses against contract schemas.
- `docs/m0/contracts/openapi.json`, `docs/m0/contracts/schemas.json`, `docs/m0/contracts/examples.json` and generated copies: added repayment record, once-only reversal and repayment history contracts.
- `packages/contracts/scripts/validate-contracts.mjs`: added semantic guard that fails if the three BM-016 repayment operations are removed or renamed.
- `packages/database/src/payroll.ts`: typed the repayment history projection returned by the existing wrapper.

## Foundation Slice Added

Migration 042 adds:

- `bm.payroll_advances`, immutable advance revisions, payment allocations and repayment records.
- Employee own advance request/list/cancellation.
- Owner/authorized decision, manager-created approved-unpaid advances, authorized list/detail reads.
- Allocation of one existing active Payroll payout economic event to exactly one pay period or one approved advance.
- Manual partial repayment, owner repayment reversal and bounded repayment history.
- Trigger guards that keep allocated payout corrections on the same Payroll employee-location/currency with amount at least allocated, and block allocated payout cancellation.
- Runtime wrappers exported from `packages/database/src/payroll.ts`.

The consumer operations now have callable Foundation exports. R1 specifically proves the rounded OwnPay monetary boundary and the repayment contract surface; broader Application route work remains a later task.

## Remaining Foundation Scope

The nine original BM-016 consumer operations remain the Application dependency surface:

1. `GET /me/pay`
2. `POST /me/advances`
3. `GET /me/advances`
4. `POST /advances/{advanceId}/decision`
5. `POST /locations/{locationId}/manager-advances`
6. `POST /locations/{locationId}/pay-allocations`
7. `GET /advances`
8. `GET /advances/{advanceId}`
9. `POST /me/advances/{advanceId}/cancellation`

R1 also documents these repayment operations for the existing database wrappers:

10. `POST /advances/{advanceId}/repayments`
11. `POST /repayments/{repaymentId}/reversal`
12. `GET /advances/{advanceId}/repayments`

`GET /me/pay` now uses allocation-backed paid/due in migration 042 and rounds earned/due only at the final configured currency precision boundary with `half_away_from_zero_v1`.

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
- BM-015 introduced employee-location rates, paydays and `bm.get_own_pay`; migration 042 extends that projection with allocation-backed paid/due and payment event IDs.

The prior blocker list is closed by D-40 for this Foundation slice. Remaining work is normal downstream Application/API integration and broader QA, not new settlement policy invention.

## Validation To Run

- `corepack pnpm --filter @bm/contracts validate`
- `corepack pnpm test:unit -- tests/unit/money.test.ts`
- `corepack pnpm --filter @bm/database typecheck`
- `corepack pnpm db:reset:test`
- `corepack pnpm exec vitest run --config vitest.integration.config.ts tests/integration/bm016-payroll-foundation.test.ts --no-file-parallelism`
- `corepack pnpm exec vitest run --config vitest.integration.config.ts tests/integration/migrations.test.ts --no-file-parallelism`
- `corepack pnpm check`

Record pass/fail evidence in the final task response. Migration 042 checksum must be updated only after final SQL changes settle.
