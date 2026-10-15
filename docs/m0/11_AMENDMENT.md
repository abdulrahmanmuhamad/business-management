# M0 authoritative amendment

Version 0.2.0-amended. The user approved M0 direction and then supplied 14 authoritative decisions with a documentation-only amendment request. Source: the user attachment named pasted-text.txt, attachment ID c31c2acb-91d0-4b9e-8c7b-c3851cf32c2b. The accepted decisions below take precedence over conflicting original-pack and M0 0.1.0 proposals. Original source files remain unchanged. BM-005 has not started; this amendment does not authorize M1.

Current-policy supersession (2026-10-14): [D-41](05_DECISIONS.md) replaces the initial multi-machine employee rollout in item 5 with one PNC Safe per location and no employee selector. The text below retains the historical amendment record and does not require deferred multi-machine product acceptance. Internal extensibility and historical identities remain.

## Accepted decisions and traceability

| User item | Accepted requirement/default | Canonical mapping / checks |
|---|---|---|
| 1 | Liquid Cash remains Safe Drop, movement/classification of existing cash, neither revenue nor operating expense; final accounting destination deferred/configurable in P2. | P1-07; D-04; AT-08 |
| 2 | First successful server save +36h immutable deadline; own eligible employee E/X, delegated manager same deadline on others with author/audit/owner notice, owner-authority afterward; cancellation retains history. | P1-09; D-03; AM-02 |
| 3 | Live published/temporary assignment access defaults [start−30m,end+60m). Restricted own history/pay/time does not reopen live operational information. | P1-03,05; D-02; AM-01,02 |
| 4 | Covering temporary assignment or explicit reviewed unscheduled-work exception required outside schedule; prior membership/history alone is insufficient; no automatic live grant. | P1-15; D-06; AM-03 |
| 5 | Multiple stable configured PNC machines from initial model; specific-machine or evidenced all-applicable coverage, ambiguity/partial coverage NEEDS_ATTENTION; P1 zero difference, future tolerance field; configurable half-open reporting cutoff. | P1-11; D-07,13; AM-04,05,06 |
| 6 | Explicit per-location timezone/currency and operational settings; Maryland America/New_York/USD setup values; gas Regular/Premium defaults and authorized supported additions. | P1-02,04,12; D-05; MX-01, AM-05 |
| 7 | Employee-location rate/payday/pay state; separate P1 payroll with future employer/workweek grouping preserved; exact worked intervals/minutes and decimal money, no time rounding; monetary display/settlement to currency precision. | P1-15; INV-03; D-08; AM-08 |
| 8 | Vendor Invoice Number required, Cash/Check, optional Check Number by default, configurable later; evidence uploads supported without universal dollar threshold. | P1-08; D-12; AM-09 |
| 9 | No routine admin business visibility; owner-approved READ_ONLY/FULL scope with start/end/revoke/new extension approval. FULL owner-equivalent only in scope, actual admin attribution, protected owner/impersonation/self-extension/audit exclusions. | P1-19; D-09; AM-07 |
| 10 | Three-year active/search-optimized window then archive, not automatic deletion; longer record-type retention/deletion policy remains configurable. | P1-21; D-16; AT-30 and amendment archive gate |
| 11 | UUID immutable identity, optimistic versions, idempotency, audited cancellation, exact decimals and versioned contracts/events; no authoritative binary-float money. | INV-03,04; D-18; MX-02, AT-27 |
| 12 | Maximum 15-minute RPO/four-hour RTO production engineering targets, not implementation or restore evidence. | P1-21; D-11; AT-30/BM-029 |
| 13 | Production-provider selection does not block BM-005 absent a specific foundation need. Independent interfaces/local adapters; genuine integrations evidence/access gated; targeted PNC remains P1. | P1-11,17,21; D-17; B-01,04,07 |
| 14 | Accounting basis/opening balances/ledger, transfer/lending review, advanced payroll settlement, fuel valuation/margins, bank reconciliation and conflicting external-source priority stay deferred. | P2-A–E; D-14; no M1 business semantics invented |

## Contract changes

The [contract narrative](04_CONTRACTS.md) and four JSON contract files now specify employee-location identity/discovery, rates/paydays/pay state and separate personal pay; reviewed unscheduled-work submission/review/correction with exact original-clock preservation; multiple PNC machines, required PNC drop attribution, coverage evidence, configurable cutoff and zero-tolerance snapshots; scope-selectable current and exact-run PNC reads; explicit READ_ONLY/FULL support; and record-type retention configuration. New events cover unscheduled review, support grant changes and PNC machine changes; existing PNC/pay events carry the revised scope references. Unpublished v1 definitions were refined under M0 package version 0.2.0-amended; there are no deployed consumers to migrate.

These are contracts under docs, not SQL or running endpoints. Pending exceptions cannot contribute approved pay or create a live grant. Complete per-machine comparisons cannot become a false match by cancelling opposite discrepancies. Personal relationship discovery before payroll setup does not expose live location data. Support resolves tenant scope from its approved grant without creating an owner membership.

BM-014 further amends the unpublished payout contract only. Payout correction and cancellation now return a canonical authorized payout projection plus the immutable revision row, require `Idempotency-Key`, and require exactly one current-head precondition: `expected_version` or `expected_revision_id`. `GET /locations/{locationId}/payouts/{recordId}/revisions` exposes authorized immutable history without audit/outbox/storage internals for full and creator-amount viewers; restricted-only Payroll viewers receive nondisclosing behavior because revision metadata would exceed the accepted restricted stub. Full and creator-amount payout projections carry immutable revision identity and `correction_deadline_at`; the exact seven-field `PayoutRestricted` projection remains unchanged and does not expose revision identity, revision number, correction deadline, cancellation metadata or active-total status. The deadline is exactly initial server save +36 hours and the exact boundary instant is denied for employee/manager self-service correction. Cancellation is retained history, not deletion, excludes the payout from active/current calculations, and preserves Evidence relationships. The event contract remains unchanged because existing reference-only `operation.changed.v1` can reference the payout aggregate without exposing amounts, Payroll fields, Evidence detail or cancellation reason.

## Post-M0 implementation policy reconciliation (P1-GAP-01)

The later owner-approved Operations default in migration 058 supersedes the old
schedule-window prerequisite only for current, date-effective employee location
assignments and the Operations View/Create/Edit/Cancel defaults they establish.
Schedules continue to govern scheduled work, timekeeping, POS responsibility and
every other contract that expressly requires schedule coverage. Retained personal
Safe Drop and payout history after an assignment becomes inactive is a separate
record-bound authority: it never restores the former location's live Operations
feed or permits new records there. Current membership/session revocation and
applicable explicit restrictions still deny both personal reads and mutations.
Personal evidence intake is record-bound and action-bound: an eligible employee
may add a newly verified operational attachment to that one own manual record,
while every existing link is retained. This does not grant former-location
evidence discovery, arbitrary linking, attachment removal or hidden Payroll/mixed
evidence access, and authority is rechecked for intake, content and linking.
The implemented slice and its limits are recorded in
[the P1-GAP-01 acceptance report](../acceptance/P1-GAP-01.md).

## Remaining inputs and explicit design assumptions

The [blocker register](08_SCHEDULE_AND_BLOCKERS.md) preserves genuine missing names/LLCs, real employee/location setup and schedules/rates/paydays, real machine mappings/report originals, source annotations, provider access and authorized integrations, and future measured compatibility/load/restore evidence. They block their relevant site/adapter/release gates, not a synthetic local BM-005 foundation. BM-005 is explicitly unstarted and awaits the user's next instruction; dependency resolution and full standards validation are its own future deliverables.

Technical design choices, rather than additional user business decisions: daily consecutive local PNC cutoffs model the supplied reporting-window example; each window snapshots all machines applicable during it; location coverage is distinct from individual-machine comparison; normal time logs require covering assignment and review creates/updates an exception-linked log atomically. Pending/cancelled/rejected exceptions do not count in approved earnings, changed actual intervals require re-review, and original identity/save/deadline remains traceable. These choices enforce the accepted rules; they do not implement an overtime or advanced settlement policy. D-39 now selects monetary half-minor-unit tie handling as `half_away_from_zero_v1`, with no time rounding or per-segment rounding default. Existing performance/file-envelope/dependency technical proposals remain labeled and unproven.

All P1-01–21 and INV-01–07 remain covered as specifications. All P2-A–E and EX-01–10 remain preserved; Liquid Cash accounting destination has no invented P1 mapping. BM-014 does not implement payout revision storage, HTTP handlers, database operations, UI, worker behavior, migration or reporting totals. No owner-specific identifiers, source evidence or integration success is fabricated.

## Verification and stop boundary

Amendment status: complete. Targeted documentation validation passed 80 examples, 2,230 local references, 104 paths/115 operations, 174 schemas and 17 event bindings; both read-only reviewers confirmed their reported issues resolved. Original tracked files remain unchanged. See [10_COMPLETION.md](10_COMPLETION.md) for the complete file manifest, actual commands/results, review corrections and validation limits. AM-01–09 in [07_ACCEPTANCE.md](07_ACCEPTANCE.md) cover every requested amendment scenario. Only documentation checks can pass in M0; application, database, browser, OCR integration, load and restore acceptance remain future work. No package scaffold, SQL migration, runtime, application test, service installation or deployment is created by this amendment.

Proposed next sequence remains BM-005 local Foundation, then prerequisite-ready BM-006 environment/CI, BM-007 identity and BM-008 evidence/queue with Foundation schema handoffs. This is a dependency plan only. Stop after the amended M0 package; do not begin BM-005.
