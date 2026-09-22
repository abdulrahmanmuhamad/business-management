# BM-014 contract-amendment prerequisite

Date: 2026-09-22
Ticket: BM-014 contract prerequisite
Approved base: `53e344b35099128311a710db3bfbf6a81b1e2914`
Contract version: `0.2.0-amended` (unchanged)

## Boundary and source of truth

This change amends the unpublished public contract package for payout
corrections, immutable payout revisions and payout cancellation. Canonical files
remain in `docs/m0/contracts`; generated copies in
`packages/contracts/src/generated` are byte-identical outputs of contract sync.

This prerequisite does not implement HTTP routes, database migrations, database
operations, domain logic, application handlers, UI, worker behavior, report
totals or deployment. It defines the public behavior required before BM-014
Foundation and application tasks.

The API package version remains `0.2.0-amended` because `/api/v1` is still
unpublished and no deployed consumer needs migration. Event definitions remain
unchanged: the existing reference-only `operation.changed.v1` can identify the
payout aggregate/revision without publishing amounts, Payroll-private fields,
Evidence details, cancellation reasons, authority data, audit internals or
outbox internals.

## Approved BM-014 behavior represented

1. Payout correction creates a new immutable revision and never overwrites an
   existing revision.
2. `correction_deadline_at` is exactly the first successful server save plus 36
   elapsed hours; the exact boundary instant is closed for employee and manager
   self-service correction.
3. A correction does not reset, extend or recalculate that deadline.
4. Employee own correction and authorized manager correction require current
   authority and are limited to the original window.
5. After the original window closes, correction is restricted to the primary
   owner.
6. Correction/cancellation requests require exactly one current-head
   precondition: `expected_version` or `expected_revision_id`.
7. Employee cancellation requires separate explicit cancellation permission.
8. Primary-owner cancellation requires a nonblank reason.
9. Cancellation is a retained immutable state transition, not deletion.
10. Cancelled payouts are excluded from active/current operational totals and
    calculations while authorized history remains available.
11. Current authority is rechecked for correction, cancellation and idempotent
    replay.
12. Same-key/same-payload replay returns the canonical committed result only
    after current-authority revalidation; same-key/changed-payload remains
    `IDEMPOTENCY_CONFLICT`.
13. Stale preconditions and concurrent competitors fail deterministically
    without partial state.
14. Payroll full, creator-amount and restricted projections stay structurally
    separate. `PayoutRestricted` remains the exact accepted seven-field stub for
    current and historical views, and hidden Payroll revisions do not create
    observable restricted-payload changes.
15. Restricted-only Payroll viewers receive nondisclosing revision-history
    behavior instead of revision rows, cursors, actor/timing metadata or wrapper
    fields that would exceed the seven-field boundary.
16. Public errors, cursors, creator-amount/restricted revision rows, events and examples remain
    nondisclosing for cross-tenant, cross-location, Payroll, Evidence,
    cancellation reason, authority, audit and storage details.
17. Current full projection authority may expose the normalized cancellation
    reason on cancelled payout mutation, detail and history projections; creator
    and restricted projections never expose it.

## Public operations added or amended

- Amended `POST /locations/{locationId}/payouts/{recordId}/corrections` to
  return `PayoutMutationResult` and require current-head version/revision
  semantics.
- Amended `POST /locations/{locationId}/payouts/{recordId}/cancellation` to use
  `PayoutCancellation` and return `PayoutMutationResult`.
- Added `GET /locations/{locationId}/payouts/{recordId}/revisions` for
  authorized immutable revision history.
- Amended payout list/detail descriptions to preserve cancelled-record history
  while excluding cancelled records from active/current calculations.

## Schemas and examples

Added or amended payout schemas include `PayoutExpectedCurrent`,
`PayoutCancellation`, `PayoutCancellationFullSummary`,
`PayoutCancellationRedactedSummary`, `PayoutCancellationSummary`,
`PayoutRevisionActor`, `PayoutRevision`, `PayoutRevisionPage` and
`PayoutMutationResult`, plus revision identity/deadline/active-total fields on
the full and creator-amount payout projection variants. The full cancellation
summary requires `reason`; the redacted creator-amount summary forbids it. The
restricted Payroll projection remains the exact seven-field `PayoutRestricted`
stub and does not add revision identity, revision number, correction deadline,
cancellation metadata or active-total status.

The canonical examples now cover 120 schema cases: 75 valid and 45 expected
invalid. Semantic fixtures now cover 55 cases: 34 valid and 21 expected invalid
with exact rejection reasons. BM-014 coverage includes boundary timing,
authority loss, another-actor denial, manager exact-location authority,
primary-owner after-window correction, cancellation permission/reason rules,
unknown properties, malformed payout purpose/method combinations, signed-bigint
money limits, stale preconditions, correction/cancellation concurrency,
idempotent replay, cancelled-record mutation denial, active-total exclusion,
revision ordering/Evidence retention, restricted Payroll revision-history
nondisclosure and nondisclosing privacy envelopes.

## Foundation and application follow-up

BM-014 Foundation must add forward-only storage and commands for immutable payout
revision heads, current-head precondition locking, cancellation state, active
calculation exclusion, evidence-retention guarantees and deterministic
concurrency/idempotency outcomes. Application work must then expose the amended
routes with current-authority projection and nondisclosing errors. Neither layer
may weaken BM-013 vendor, payout cursor, Payroll privacy, idempotency or exact
money rules.

Recommended isolated follow-up: branch `codex/bm014-foundation` from this
contract commit after lead/QA approval.
