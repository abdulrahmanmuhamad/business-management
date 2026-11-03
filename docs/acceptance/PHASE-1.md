# Phase 1 and 1c acceptance (correctness and pay protection)

Date: 2026-11-03
Branches: `phase-1-correctness` (PR #66), `phase-1c-completion`
Migrations: 100–109 (append-only)
Decision: D-46 (`docs/m0/05_DECISIONS.md`)

## Items

| Item | Result | Evidence |
| --- | --- | --- |
| 1.1 Payroll attachments follow the Payroll grant, not the role name | Done | `apps/web/lib/evidence-security.ts`; mg04 integration tests |
| 1.2 Location-local business date | Done on every screen that defaults a date: Operations, POS, Pay, Schedule, Workforce, Administration (the personal Pay view has no location and uses the device date) | `today(timezone)`; `WithLocationTimezone`, `useLocationTimezone`; unit test |
| 1.3 Amount limit, confirmation, future times | Done: Safe Drops, Payouts (create and correct), EBT, Lottery refuse amounts above the location limit unless a manager, partner or owner confirms; Fuel (gallons) and the Payout correction refuse times more than 15 minutes ahead; high pay rate (> $100/h) asks for confirmation | migrations 100, 103, 106, 108; ebt, lottery, fuel and mg04 integration tests; unit tests |
| 1.4 PNC JPEG only, camera | Done: form and server (`parseEvidenceIntake`) accept only JPEG for PNC originals; separate camera input (`capture=environment`) | `packages/domain/src/evidence/intake.ts`; e2e specs |
| 1.5 PNC Safe only where configured | Done | `pncSafe` prop |
| 1.6 Owner confirmation queue (D-46) | Done: queue for own unscheduled hours, own rate, own advance, Payroll payouts and allocations; inbox notice; Overview list; My Pay banner; Confirm; Reverse with reason runs the existing undo (payout, unscheduled hours, advance) | migrations 102, 104, 107, 109; mg04 and bm016 integration tests |
| 1.7 Manager preset | Done: Evidence, Operations approve, Reports view/export, Payroll and rates opt-in with a switch, plain preview | migrations 101, 105; operations-admin test |
| 1.8 Support menu Schedule/Hours | Done | `ui-shell.ts` |

## Known limits (recorded, not hidden)

- A saved pay rate cannot be changed or ended (rates are immutable and non-overlapping), so a self-set rate can only be Confirmed. A rate-change workflow needs its own design.
- A Payroll allocation has no undo path; it can only be Confirmed. A payout that already has allocations cannot be cancelled (existing rule).
- Fuel entries are in gallons; the dollar limit does not apply to them.
- Lottery and EBT daily totals can legitimately exceed $2,000 at busy sites; the owner can raise the limit per location in Administration.
- The reversal of an advance refuses once a repayment or payment allocation exists.

## Owner steps after merge

Deploy to staging (backup first), then the post-deploy role check: owner, manager, employee and support test accounts, one denied action each, plus one large-amount confirmation and one queued item confirmed and one reversed.
