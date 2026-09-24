# BM-016 Foundation handoff

Prepared: 2026-09-24

Status: BM-016 Foundation R2 remediation passed locally on 2026-09-24. Migration 042, frozen contracts and focused tests now honor configured OwnPay precision 0-9 and prove the required deterministic concurrency matrix. The work remains scoped to Foundation contracts/database/tests; no HTTP handlers, UI, automatic wage deductions, allocation reversal, BM-017 behavior, deployment or production access was introduced.

## R2 concurrency model recorded before implementation

Mutable financial facts are the payout operation head/current revision, active payment allocations, advance state/version/approved amount, active repayments and repayment reversal state. Mutable authority facts are the authenticated session, user status, tenant membership status/role, exact location assignment and its payroll permission grants. Every race below uses two genuine PostgreSQL sessions, restricted `bm_app` execution for commands, and an inspector-observed `pg_blocking_pids` barrier before releasing either transaction.

The current acquisition order is: allocation locks payout operation then advance when present; payout correction/cancellation locks the payout operation before allocation-sensitive trigger checks; decision, own cancellation and repayment lock advance; reversal locks repayment then advance; authority context locks the canonical session/user/membership facts before command replay. Competing commands must retain this order. A command that linearizes first may succeed when its preconditions permit it; the follower must re-read the locked canonical state and either succeed under the resulting valid state or return the canonical conflict/authorization denial without partial effects.

| Race | Competing lock order | Expected outcomes by ordering |
|---|---|---|
| Two allocations / one payout | payout -> target | First allocation may commit; second conflicts when remaining payout capacity is insufficient. |
| Two payouts / one advance | each payout -> shared advance | First allocation may commit; second conflicts when remaining approved advance capacity is insufficient. |
| Allocation / payout correction | shared payout; allocation then optional advance | Allocation-first rejects a reduction below allocated value or incompatible subject/currency/location; correction-first makes allocation fail its version/identity checks. Compatible correction remains permitted. |
| Allocation / payout cancellation | shared payout | Allocation-first prevents cancellation; cancellation-first prevents allocation. |
| Two repayments | shared advance | First may commit; second conflicts when net repayments would exceed disbursed outstanding principal. |
| Two reversals | shared repayment -> shared advance | Exactly one reversal commits; the follower conflicts; principal is restored once. |
| Advance decision / own cancellation | shared advance | Decision-first leaves approved/rejected; cancellation-first leaves cancelled; follower conflicts. |
| Decision / allocation | payout -> shared advance for allocation; shared advance for decision | Allocation cannot commit before approval; approval-first may then permit allocation; no unapproved allocation survives. |
| Replay / authority invalidation | canonical authority row(s) before idempotency replay | Replay-first may return the stored result before invalidation commits; invalidation-first denies replay. Owner session/user/membership and delegated-manager membership/assignment/permission facts are the applicable authority inputs. |

## R2 executed concurrency matrix

| Race | Production functions | Sessions / barrier | Observed ordering and result | Effect assertions |
|---|---|---|---|---|
| One payout capacity | `allocate_recorded_payment` x2 | Two `bm_app` sessions; second blocked by first payout lock | Both caller orders: one allocation committed, insufficient remainder rejected | Active allocation count/amount exactly one winner; rejected transaction rolled back |
| One advance capacity | `allocate_recorded_payment` from two payouts | Two `bm_app` sessions; second blocked by first advance lock | Both payout orders: first 60 committed, competing 50 rejected against approved 100 | Advance allocation total exactly 60; no second allocation |
| Allocation / correction | `allocate_recorded_payment`, `correct_payout` | Two `bm_app` sessions; shared payout lock observed | Allocation-first rejects reduction below 60; correction-first makes stale allocation reject | Exactly one allocation only in allocation-first ordering; correction cannot invalidate it |
| Allocation / cancellation | `allocate_recorded_payment`, `cancel_payout` | Two `bm_app` sessions; shared payout lock observed | Allocation-first rejects cancellation; cancellation-first rejects allocation | Cancelled payout has no allocation; allocated payout remains active |
| Competing repayments | `record_advance_repayment` x2 | Two `bm_app` sessions; second blocked by advance lock | Both amount orders: first commits and over-cap follower rejects | One repayment; exact net repaid amount 50 or 60 |
| Competing reversals | `reverse_advance_repayment` x2 | Two `bm_app` sessions; second blocked by repayment lock | First reversal commits, follower conflicts | One immutable repayment row; net repaid restored to zero once |
| Decision / own cancellation | `decide_employee_advance`, `cancel_own_advance` | Two `bm_app` sessions; follower blocked by advance lock | Both orders: first valid transition wins; follower conflicts | Final state approved or cancelled at version 2; exactly two advance revisions |
| Decision / allocation | `decide_employee_advance`, `allocate_recorded_payment` | Decision-first allocation visibly blocked; unapproved allocation rejects before a durable blocking phase | Decision-first permits either a valid serialized allocation or a clean rejection followed by fresh success; allocation-first has zero effects before approval | No unapproved allocation commits; final approved target receives exactly one allocation |
| Replay / authority invalidation | `allocate_recorded_payment` replay; owner user suspension; resolver-selected manager permission revocation | One `bm_app` replay session plus one inspector invalidator; blocking observed in both directions | Invalidation-first denies replay; replay-first returns the stored receipt before invalidation commits | Exactly one allocation/40 total; no replay duplicate or invalidation-first partial financial effect |

R2 reproduced two production defects. First, payout correction/cancellation trigger reads could miss an allocation that committed while the payout command waited because the old trigger depended on an allocation-table snapshot and lacked tenant-scoped RLS context. Migration 042 now creates one tenant-scoped `payroll_payout_allocation_state` row per payout, updates it atomically after the payout lock, and lock-reads it from tenant-scoped correction/cancellation guards. Second, BM-016 mutation replay used non-locking authority resolution. `payroll_lock_authority` now locks and rechecks session, user, location, membership, and the resolver-selected membership/permission chains in the established order before mutation or successful replay.

## R2 validation evidence

- `corepack pnpm db:reset:test`: passed repeatedly against the checkout-owned PostgreSQL 18.6 target; clean application reached migration 042.
- Focused precision/sequential suite: 1 file, 8 tests passed. This covers exported OwnPay precision 0-9, precision 7/8/9 below/tie/above boundaries, allocation-backed paid/due, aggregation before rounding, a large exact value, negative helper behavior, privacy, repayment and replay.
- Focused deterministic concurrency suite: 1 file, 5 matrix tests passed. Every applicable blocking phase was observed through `pg_blocking_pids`; both meaningful operation orders were exercised.
- Combined BM-016 focused run: 2 files, 13 tests passed.
- Contract validation: OpenAPI 3.1, JSON Schema 2020-12, 17 event bindings, 126 schema examples and 55 semantic examples passed; generated/source schema copies remain byte-identical.
- Historical R2 validation at commit `719a65ef6f99c3ac989cec23b61ba82d7ab87f4e` passed 62 migration tests with the pre-normalization migration 042 raw-byte checksum `df45b05cf59458a0e1a7e432c5b17f7fd3178e55d3ed0bd3aaf318ad0fe11ab3`.
- Current normalized migration 042 raw-byte checksum: `5a1ef6f1d9c2ef4189ff4fce810f3e221a0f94a6a65fb055e5b3d50192f13aca`. The only SQL byte change from `719a65ef6f99c3ac989cec23b61ba82d7ab87f4e` is removal of the surplus final LF; SQL content and behavior are unchanged.
- First aggregate `corepack pnpm check`: stopped at lint because the new concurrency test had one unused type import. The import was removed; no behavior, timeout or assertion changed.
- Final normal `corepack pnpm check`: passed environment, lint, all workspace typechecks, contracts, 27 unit files / 437 tests, 28 integration files / 553 tests, production build and 50 E2E browser tests. Next build logged the existing Better Auth schema-discovery warnings during static generation and still completed successfully.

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
