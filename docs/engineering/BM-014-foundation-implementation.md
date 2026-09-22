# BM-014 Foundation Implementation Handoff

Date: 2026-09-22
Task: BM-014 Foundation Implementation
Branch: codex/bm014-foundation
Base: b04c0de5f4bc2beef44982bd8d7011a45f4b86dd

## Scope

Implemented Foundation/database and TypeScript database-wrapper support for payout
correction revisions, retained cancellation transitions and authorized payout
revision-history reads. No public HTTP routes, UI, generated contracts,
dependency manifests, lockfiles, workflows or deployment files were changed.

## Storage Model

Migration `036_bm014_payout_revisions.sql` extends the existing MG-04/BM-013
operation model:

- `bm.operation_records` remains the stable payout aggregate and current-head
  fence with `current_revision_id`, `current_version` and `current_state`.
- `bm.operation_record_revisions` remains the immutable ordered revision chain.
- `bm.payout_revisions` stores immutable payout economic facts for each
  revision.
- New `bm.payout_cancellations` stores one immutable cancellation transition per
  payout and retains the private cancellation reason. Migration
  `037_bm014_cancellation_reason_visibility.sql` aligns projection visibility so
  the retained reason is returned only through the authorized full payout
  projection; creator-amount and restricted projections omit it.

The original save instant stays `operation_records.first_saved_at`.
`correction_deadline_at` is projected as `first_saved_at + interval '36 hours'`
and is not updated by correction or cancellation.

## Foundation Commands

New executor-owned, fixed-search-path database functions:

- `bm.correct_payout(...)`
- `bm.cancel_payout(...)`
- `bm.list_payout_revisions(...)`

The TypeScript database package exposes matching wrappers:

- `correctPayout`
- `cancelPayout`
- `listPayoutRevisions`

Current-head preconditions require exactly one of `expectedVersion` or
`expectedRevisionId`, matching the merged BM-014 public contract. Stale or
cancelled-head attempts raise `BM409` with the stable
`payout_current_head_state_conflict` constraint discriminator. Changed
idempotency payloads continue to use `operations_idempotency_conflict`.

## Privacy And Side Effects

Full and creator-amount payout projections include revision identity, revision
number, correction deadline and active-total status. Restricted Payroll
projection remains the accepted seven-field stub and does not receive revision
history rows.

Audit and outbox events remain reference-only: no amount, Payroll subject,
Evidence details, vendor identity, notes, invoice/check number or private
cancellation reason is written into public event payloads. Payout cancellation
projections expose the reason only when the caller's current authority resolves
to the full projection; creator-amount mutation/replay/detail/history and
restricted detail/history do not include a `reason` property.

## Validation

Validated locally with the documented synthetic development/test environment:

- `corepack pnpm env:check`
- `corepack pnpm lint`
- `corepack pnpm typecheck`
- `corepack pnpm contracts:check`
- `corepack pnpm test:unit`
- `corepack pnpm test:integration`
- `corepack pnpm build`
- `corepack pnpm test:e2e`
- `corepack pnpm check` after resetting the disposable test database
- `git diff --check`

Focused coverage added in `tests/integration/mg04-payout-foundation.test.ts`
for correction, cancellation, private reason retention, recursive projection
redaction, idempotent replay, state conflict, history pagination, active-list
exclusion and catalog security. Migration discipline coverage in
`tests/integration/migrations.test.ts` now pins migrations 036 and 037 and
verifies current upgrade/replay behavior.

## Operational Notes

Rollback is forward-only database rollback: restore from backup or apply an
approved forward remediation migration. Migration 036 creates new objects and
migration 037 replaces only the executor-owned projection function; neither
rewrites migrations 001-035 or stored payout/revision/cancellation rows.
Existing BM-013 payout rows remain valid as baseline revision 1 rows in the
existing operation/payout revision model.
