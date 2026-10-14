# BM-022 Lottery contract amendment

User-approved during the BM-022 implementation on October 14, 2026: one active
cell per tenant/location/business date/component/field; optional shift
attribution; employees may correct only their own cells. The previous design
required a shift ID but supplied neither a shift aggregation rule nor a way to
use migration-058 assignment-only Operations access. This approval resolves
that ambiguity without introducing an aggregation or accounting rule.

Exactly three comparisons remain: Lottery Sales, Lottery Payouts and Scratch-Off
Sales. Every Actual and Registered cell is independently authored. A cancelled
cell leaves its row incomplete until another authorized contribution is saved.
Missing is null; explicit zero is an entered value. Differences use exact signed
minor-unit strings, Actual minus Registered. There is no combined difference,
profit interpretation, POS gross adjustment, payment or accounting entry.

Optional shift IDs are validated as attribution in the same tenant, location and
business date, with employee attribution restricted to their own relationship.
They never grant access or impose a live schedule window. Normal shared reads
and creation use current Operations action/field authority and effective
employee-location assignment. Employee shared dates remain the current and
previous business date. Personal reads and own corrections use the existing
personal Operations permission exception after assignment loss, with active
membership and unrevoked exact-location permission still required.

Routine implementation choices reuse BM-020/BM-021: default disabled settings,
versioned settings authority, expected-version commands, nonblank correction and
cancellation reasons retained in immutable revisions, and the original server
save plus 36-hour deadline. Authorized managers share that deadline; delegated
owner-authority partners and exactly scoped FULL support retain the established
owner-authority path. The payout-specific BM-014 primary-owner-only amendment
does not silently redefine the general contribution owner-authority contract.

The unpublished contract version stays `0.2.0-amended`. Closed contribution
projections add actor, recorded time, location label, precision and current
capabilities. Detail may include the correction/cancellation reason; summaries,
revision lists, audit/outbox payloads and canonical command results omit it.
Discovery/history are bounded to 100 records per page. Cursor continuation is
bound to actor, session, tenant, location/personal scope, resource, support grant,
limit, snapshot and current authority. Events remain reference-only
`operation.changed.v1`; the event catalog is unchanged.

No unresolved shift aggregation or sign policy is activated. Responsible-shift
workflows, extraction, notifications, broader reporting and dashboard integration
remain their separately assigned tickets. See the local validation and review
instructions in [BM-022 acceptance](../acceptance/BM-022.md).
