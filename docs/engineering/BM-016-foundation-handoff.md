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

## Application Contract Alignment Follow-up

Prepared: 2026-09-24 on `codex/bm016-application-alignment` from `20ee56f4debc0e067689a0a73a12ffcaa1ca46c8`.

Additive migration `043_bm016_application_contract_alignment.sql` repairs the concrete Application preflight mismatches without changing migration 042 or adding handlers/UI/BM-017 behavior.

- Advance projections now expose `requested_by` from persisted `payroll_advances.requested_by_actor_id`; employee requests project the employee actor and manager-recorded advances project the creating manager/owner actor. Replay returns the same persisted provenance and never substitutes the current reader.
- The public `source` discriminator maps internal `manager_created` to canonical `manager_recorded` at `bm.payroll_project_advance`; internal storage and revision action remain unchanged for financial semantics and existing rows.
- `payment_event_id` remains nullable and singular for compatibility only: unpaid returns `null`, exactly one active payout allocation returns that ID, and multiple active payout allocations return `null`. The authoritative complete set is `payment_event_ids`, which returns every distinct active payout event ID in stable order. It is bounded by persisted positive active allocation rows under the approved advance amount and is never silently truncated.
- `createManagerAdvance` no longer requires a client `requestedDate`. Migration 043 replaces the SQL wrapper with a contracted-input overload and derives `requested_date` once from `transaction_timestamp()` in the location timezone at first successful creation. The derived date is excluded from the idempotency payload and same-key replay returns the original row, preserving the date across later replay.
- Canonical/generated schemas and semantic examples document unpaid, single-payout and multi-payout advance representation.

Validation evidence for this follow-up:

- Starting state verified clean on `codex/bm016-application-alignment`, exact HEAD `20ee56f4debc0e067689a0a73a12ffcaa1ca46c8`, required ancestor `42cc8f0b96c0b4e59baebf23855b86eed474fc27`, and read-only `git fetch --dry-run origin` reported no remote updates.
- Protected migration 042 SHA-256 remained `5a1ef6f1d9c2ef4189ff4fce810f3e221a0f94a6a65fb055e5b3d50192f13aca`.
- Migration 043 canonical checksum: `e1e401b9891d734c2c622cd01d63e723db128ecb0e738a1157ca824627c7f029`.
- `corepack pnpm --filter @bm/contracts validate`: passed; 17 event bindings, 126 schema examples and 59 semantic examples.
- `corepack pnpm db:reset:test`: passed through migration 043 on the checkout-owned PostgreSQL 18.6 cluster.
- `corepack pnpm exec vitest run --config vitest.integration.config.ts tests/integration/bm016-payroll-foundation.test.ts --no-file-parallelism`: passed, 10 tests. Covers requested/approved manager-recorded/unpaid, single payout, multiple payout, partial/full disbursement, partial repayment, reversal, exact public Advance schema validation, requested_by provenance, same-key manager-create replay preserving derived date, and pre-043 completed manager-create idempotency replay compatibility.
- `corepack pnpm exec vitest run --config vitest.integration.config.ts tests/integration/bm016-payroll-concurrency.test.ts --no-file-parallelism`: passed, 5 tests.
- `corepack pnpm exec vitest run --config vitest.integration.config.ts tests/integration/migrations.test.ts --no-file-parallelism`: passed, 63 tests.
- Initial aggregate `corepack pnpm check`: environment, lint, typecheck, contracts and unit tests passed; integration reached 554 passed / 555 total and then stopped at `tests/integration/mg04-operations-foundation.test.ts` while `seedRepresentativePlanRows` inserted `bm.safe_drop_revisions`, with `Query read timeout`. Build and E2E did not run after that failure. No assertion was weakened, skipped, retried to green or timeout-inflated.
- Focused unchanged MG-04 diagnostic after inspecting sessions/blocking/resource state: `corepack pnpm exec vitest run --config vitest.integration.config.ts tests/integration/mg04-operations-foundation.test.ts --no-file-parallelism` passed, 37 tests.
- Final normal `corepack pnpm check`: passed environment, lint, all workspace typechecks, contracts, 27 unit files / 437 tests, 28 integration files / 556 tests, production build and 50 E2E browser tests. Next build logged the existing Better Auth schema-discovery warnings during static generation and still completed successfully.

### BM-016 consumer compatibility matrix

| # | Operation | Contract input | Foundation input/source for derived fields | Response/export | Authority/privacy | Proof |
|---|---|---|---|---|---|---|
| 1 | `GET /me/pay` / `getOwnPay` | `after_employee_location_id`, `limit` query only | `bm.get_own_pay(session, after, limit)` derives pay periods from employee-location paydays, approved work, rates and active allocations | `OwnPayPage`; paid/due and `payment_event_ids` are allocation-backed | Self only, per employee-location | BM-016 foundation test validates allocation-backed OwnPay schema; migration tests preserve populated pay state. |
| 2 | `POST /me/advances` / `requestOwnAdvance` | `employee_location_id`, `requested_amount`, `requested_date`, optional notes | `bm.request_own_advance`; `requested_by` is persisted actor provenance | `201 Advance`-compatible projection with `employee_request`, `requested_by`, no payment references while unpaid | Self private request | BM-016 foundation test validates requested advance schema and provenance; privacy test denies unrelated employee list/detail. |
| 3 | `GET /me/advances` / `listOwnAdvances` | cursor/limit | `bm.list_own_advances`; stable own subject filter | `AdvancePage` | Self own history only | BM-016 foundation test asserts own list contains own request and privacy test denies outsider authorized list. |
| 4 | `POST /advances/{advanceId}/decision` / `decideEmployeeAdvance` | `expected_version`, approve/reject, optional reason | `bm.decide_employee_advance`; approval amount derives from requested amount; approval does not create payment | `Advance` with separate state and payment status | Owner/partner authority; private pending not manager-visible | BM-016 foundation test approves request and verifies unpaid approved state; concurrency suite covers decision/cancel and decision/allocation races. |
| 5 | `POST /locations/{locationId}/manager-advances` / `recordManagerAdvance` | `amount`, `employee_location_id`, optional notes; no `requestedDate` | 043 `bm.create_manager_advance` derives `requested_date` once from `transaction_timestamp()` in location timezone, excludes it from new payload identity, maps internal `manager_created` to public `manager_recorded` | `201 Advance` with persisted `requested_by`, approved/unpaid, no payment references | Exact location payroll/advance create authority | BM-016 foundation test validates contracted input, public source, persisted internal source/provenance, same-key replay date preservation and pre-043 replay compatibility. |
| 6 | `POST /locations/{locationId}/pay-allocations` / `allocateRecordedPayment` | `payment_event_id`, `expected_payment_version`, amount, employee-location, exactly one pay period or advance | `bm.allocate_recorded_payment` locks payout, validates active Payroll same tenant/location/employee-location/currency/version, then locks target | `MutationReceipt` | Authorized payroll allocation scope | BM-016 foundation test allocates ordinary pay and two advance payouts; concurrency suite covers payout/advance caps, correction/cancel guards and authority-loss replay. |
| 7 | `GET /advances` / `listAuthorizedAdvances` | cursor/limit | `bm.list_authorized_advances`; owner sees private pending, non-owner views only approved with authority | `AdvancePage` | No hidden private counts for unauthorized employee/manager | Privacy test confirms unrelated employee authorized list is empty for pending private request. |
| 8 | `GET /advances/{advanceId}` / `getAuthorizedAdvance` | exact advance ID | `bm.get_authorized_advance`; projects through `payroll_project_advance` | `Advance` with complete `payment_event_ids`; singular field null for unpaid/multi-payout | Self, owner/partner, or approved manager scope; inaccessible returns null | BM-016 foundation test validates exact authorized reads for unpaid, single-payout, multi-payout, repayment and reversal states plus public schema serialization. |
| 9 | `POST /me/advances/{advanceId}/cancellation` / `cancelOwnAdvance` | `expected_version`, reason, idempotency key | `bm.cancel_own_advance` locks own requested advance | `MutationReceipt`/projection-compatible Foundation result | Own requested/unpaid only | Concurrency suite covers own cancellation racing decision and state conflicts; existing wrapper remains scoped. |
| 10 | `POST /advances/{advanceId}/repayments` / `recordAdvanceRepayment` | amount, actual repayment instant | `bm.record_advance_repayment` records actual returned money under outstanding disbursed principal cap | `MutationReceipt` | Authorized repayment create; no automatic deductions | BM-016 foundation test records partial repayment, same-key replay, over-repayment rejection and schema validation. |
| 11 | `POST /repayments/{repaymentId}/reversal` / `reverseAdvanceRepayment` | reason, idempotency key | `bm.reverse_advance_repayment` locks repayment then advance; appends reversal once | `MutationReceipt` | Authorized reversal; private reason not exposed in history | BM-016 foundation test reverses once, rejects duplicate reversal; concurrency suite covers competing reversals. |
| 12 | `GET /advances/{advanceId}/repayments` / `listAdvanceRepaymentHistory` | `after_repayment_id`, `limit` | `bm.list_advance_repayment_history`; current authority checked against advance | `AdvanceRepaymentPage` without reversal reason text | Self/authorized read, no private reason leak | BM-016 foundation test validates repayment history schema with reversal markers. |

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
