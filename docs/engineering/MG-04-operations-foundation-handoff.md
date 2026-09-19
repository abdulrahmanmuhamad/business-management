# MG-04 Operations Foundation handoff

Status: remediated locally on `codex/mg04-operations-foundation` with approved
main `a3bbd4680fe9e4d8cbaeecfebb4d569bffd45c07` merged and rejected R1
`379224a07f9124df4a8fcee8ad75dc5806126db9` and rejected R2
`4444eb145700432431e1e6fd5bea1c54ccdbe771` plus rejected R3
`b86eb4f6143131727dd731c1774778fe06f258e5` and rejected R4
`cea1acf788241a663ceeecdb0800cdeaaa7d537f` preserved in ancestry. Fresh
independent exact-SHA R5 QA and merge approval remain required. This handoff does not authorize a push, pull
request, merge, deployment, BM-012 application/API work, or a later MG-04 slice.

This slice establishes only the Foundation prerequisite for BM-012 Safe Drops.
It covers the persistence and typed database portions of AT-08 and AT-11 plus the
precision and invalid-value requirements in MX-02. It creates no HTTP route, UI, worker,
payout/workforce/allocation/advance behavior, PNC reconciliation, accounting
mapping, journal, ledger, P&L behavior, or physical-attendance claim.

## Forward migration and schema

`032_mg04_operations_safe_drops.sql` is the only forward migration. Its canonical
SHA-256 is `7dfb7207aaf627cd7c43989d3dd463405a7c829b3879d60cf348b573981a4731`.
It retires rejected R4 checksum
`6b951143016502eef63d42e8a6c0e69f0a16bcc045891bab54a9a3fbbf5196b8`, rejected R3 checksum
`56363b774867534283b231e95d58ca2c46eb63cf1497f24fb07bf0e3bfb9b2a0`, rejected R2 checksum
`85a02db0feb5ff67887070276500aedcc24c8eca8aa8aa008d1b292dec08bf75`
and rejected R1 checksum `05cd965886f3f0c21906c475485ef6c7cbd568c3b4f0c7d416763f527e1ad76c`.
Migrations 001-031 are byte-for-byte identical to approved main; migration
033 does not exist.

Migration 032 adds six tenant-owned tables:

- `business_days`: one stable tenant/location/business-date identity and an
  immutable snapshot of timezone, business cutoff, currency, precision, location
  configuration version, and independently resolved UTC start/end instants.
- `economic_events`: the minimal shared economic identity for a Safe Drop. This
  slice gives it no accounting, journal, ledger, revenue, expense, or P&L meaning.
- `operation_records`: stable record identity, immutable origin principal and
  first-save facts, economic-event identity, retention snapshot, and the guarded
  current revision head.
- `operation_record_revisions`: append-only version/state/change lineage, actual
  actor and support grant, derived business day and submitted source offset,
  current permission/work authority, optional asserted shift, and command identity.
- `safe_drop_revisions`: exact category/money/occurrence facts and immutable PNC
  machine version/label/external-reference/effective-window snapshots.
- `operation_revision_evidence`: exact evidence object-version links for each
  operation revision.

The migration adds the location-qualified unique key
`pnc_machines(tenant_id, location_id, id)` so PNC attribution has an enforceable
same-tenant/same-location foreign key. It adds no independent source system or
provider endpoint. Existing fixture data is not represented as live integration
evidence.

The existing outbox gains nullable `actor` and `causation_id` envelope columns for
backward compatibility with earlier event families. Migration 032 requires both
for every `operation.changed.v1`, so the persisted relational envelope plus its
inner payload validates against the frozen Event1 schema.

Every new table has ENABLE and FORCE RLS. Its only row policy is for the reviewed
NOLOGIN `bm_queue_executor`; `bm_app`, `bm_worker`, and PUBLIC have no direct table
access. The capability owner has read-only RLS policies on the two pre-existing
catalogs it newly consumes (`pnc_machines` and `retention_policies`), and only the
minimum table privileges needed for atomic commands. All privileged functions use
schema-qualified static SQL, owner `bm_queue_executor`, and
`SET search_path = pg_catalog`. Only `create_safe_drop`, `get_safe_drop`, and
`list_safe_drops` are executable by `bm_app`; `bm_worker` receives no capability.

The migration is expand-only. Operation/economic/business-day/revision/evidence
facts cannot be updated or deleted. The operation head alone can advance exactly
one revision. Its successor must belong to the same tenant/location/stable record,
directly name the old head as predecessor, have exactly the next version, and match
the record's new current state. Revision insertion also requires a direct prior
version. Immutable identity, first save, original author, economic event, and
retention facts remain fixed. No destructive rollback or history rewrite is defined.

Every committed `safe_drop` current head is now structurally required to resolve
to exactly one `safe_drop_revisions` row. The subtype primary key continues to
prove at most one row; deferred constraint trigger
`operation_records_safe_drop_head_complete` supplies the missing at-least-one
guarantee and validates the stable record ID/location/current version/current
state against the generic revision plus subtype record ID/location/business day
and occurrence time. Constraint trigger
`safe_drop_revisions_identity_consistent` independently validates every inserted
subtype, including a complete future revision before it becomes current. Both are
`DEFERRABLE INITIALLY DEFERRED`, so the final transaction state is checked without
forcing an arbitrary generic-revision/subtype/head statement order. Explicit
`SET CONSTRAINTS bm.operation_records_safe_drop_head_complete IMMEDIATE` surfaces
the same incomplete state before commit. A draft generic revision may remain
incomplete while it is not current; once a subtype exists it is internally
consistent and immutable.

The subtype constraint also enforces semantic consistency at commit. Its currency
must equal both the referenced immutable business day's frozen currency and the
stable record's authoritative economic-event currency. A later location currency
change cannot relabel the historical day: a new revision for that day must still
use the frozen day currency. Invalid currency is rejected as state, never repaired
or hidden by projection code.

For `PNC Safe`, the constraint resolves the referenced machine by the subtype's
tenant and location, then compares every duplicated authoritative fact: version,
label, external/provider reference, `active_from`, and nullable `active_until`.
It validates the half-open machine interval against the generic operation
revision's authoritative occurrence: `active_from <= occurred_at < active_until`,
with null `active_until` unbounded. `Reg Safe` and `Liquid Cash` prohibit the
machine ID and every machine snapshot field. These checks run only when the new
immutable subtype revision is established, so a later machine rename, version
change, provider-reference change, or deactivation cannot rewrite or retroactively
invalidate a historical snapshot. A complete future revision is checked against
the machine facts applicable when that new subtype is committed, without mutating
the prior revision.

Tenant, stable-record, revision, location, business-day, occurrence, version,
state, and Safe Drop kind relationships are all covered by the deferred checks
plus the existing composite foreign keys, current-head foreign key, primary key,
and kind check. `safe_drop_revisions` has no redundant version/state columns, so
there is no second copy to compare; the stable head's version/state must match its
generic revision. Category, amount, non-PNC nullness, and PNC minimum completeness
remain enforced by NOT NULL/CHECK/foreign-key constraints; the deferred subtype
trigger adds the cross-table currency, machine snapshot, and effective-window
checks. Evidence remains optional and revision-linked.

Both new trigger functions are static, schema-qualified, security-invoker
functions owned by NOLOGIN `bm_queue_executor` with
`search_path = pg_catalog`. PUBLIC, `bm_app`, and `bm_worker` cannot execute them.
The constraint itself emits no audit, outbox, economic-event, or idempotency side
effect.

Every insert into `operation_record_revisions` that carries a business-day ID and
occurrence time is guarded below the TypeScript command layer. The trigger first
preserves the reviewed direct-predecessor/version/location lineage denial, then
resolves the referenced day by the same tenant and location and requires
`starts_at <= occurred_at < ends_at`. A missing foreign/cross-tenant day fails
with a foreign-key-class database error; a before-start or exact-end occurrence
fails with check-violation `23514`. The generic guard is conditional on both facts
being present so a hypothetical later operation kind is not forced to acquire a
business day merely by this slice. Safe Drops continue to require both columns.

## Business date and exact money

`business_date = D` is the start label for the half-open location interval
`[D at the configured local business cutoff, D+1 at that next local date's
independently resolved cutoff)`. An occurrence before the cutoff belongs to the
previous label; an occurrence at the cutoff belongs to the new label. Midnight
does not define the boundary. The location's PNC window cutoff is deliberately not
consulted. `resolve_local` uses PostgreSQL transition resolution matching D-20:
the unique ordinary instant, the pre-transition offset for a nonexistent wall time
(shifting forward by the exact gap while preserving minute/second), and the
post-transition offset for an overlap (the later absolute occurrence). New York
`02:30` resolves to `03:30 EDT`/`07:30Z`; the repeated `01:30` resolves to the
second `01:30 EST`/`06:30Z`. A Lord Howe 30-minute gap fixture preserves `:15`
as `02:45`, proving the implementation is not hard-coded to a one-hour change.

Assignment is by absolute `starts_at <= occurred_at < ends_at` containment. An
already-persisted containing interval wins before current mutable settings are
consulted. A current-settings label colliding with a non-containing persisted row,
or a new interval that overlaps or leaves a boundary gap beside persisted history,
raises `BM422`; no row is reused, mutated, duplicated, stretched, shrunk, or bridged.
The insert trigger independently enforces that same half-open interval for direct
`bm_queue_executor` revision writes. Exact start and the final PostgreSQL
microsecond before end are accepted; one microsecond before start and exact end
for that day are rejected. Containment is never repaired by reassigning or
mutating an immutable day.

Once persisted, a business day retains the timezone, cutoff, currency, precision,
location version, and exact endpoints that created it. A concurrent first use has
one deterministic day identity and one unique tenant/location/date row.

Money is stored as positive PostgreSQL `bigint` minor units with an uppercase
three-letter currency snapshot. The TypeScript boundary accepts canonical decimal
integer text and never converts it to JavaScript `number`. Create rejects zero,
negative, fractional, exponent, padded, malformed, currency-mismatched, and
out-of-range values. Category and grand totals use exact PostgreSQL aggregation;
any frozen-money overflow fails with `22003` rather than wrapping or coercing.

The exact category labels are `PNC Safe`, `Reg Safe`, and `Liquid Cash`. Only PNC
Safe requires a stable configured same-tenant/same-location machine active at the
generic revision occurrence, with its complete persisted snapshot exactly matching
that machine. The other categories require null machine identity and null machine
snapshot fields. The stored machine snapshot survives later configuration changes.
Liquid Cash remains movement/classification of existing cash, not new revenue or
operating expense.

## Provenance, work authority, and support

Normal tenant-user creation stores the immutable tenant-membership ID as
`original_author_id` with internal kind `tenant_membership`. Support creation stores
the actual platform-administrator user ID with kind `support_user`. Revision and
audit facts separately retain the actual user actor, actor kind, and support grant.
The internal kind prevents UUID collisions across namespaces from creating a false
personal-history relationship. Provenance is never current authority.

The projected version-1 `editableUntil` is exactly `first_saved_at + 36 elapsed
hours`; retries reuse the stored result and deadline. It is record metadata, not a
support-origin personal-correction entitlement.

Ordinary commands consume the existing `operations` permission chain. The shared
delegation helper now recognizes the BM-011 tenant-wide owner Operations root as
able to delegate a bounded location grant, matching the database grant-chain model.
Employees additionally require BM-010 work coverage for the submitted occurrence:
the actual published-assignment interval or current valid temporary coverage with
the requested action/fields. BM-010 live visibility grace is deliberately not work
authority; tests deny creation 15 minutes before and after the actual assignment
while live access remains allowed. Historical membership is not authority. A
supplied shift ID must equal the server-resolved published-assignment work authority;
it cannot act as a bearer token. Temporary coverage may authorize a null public
shift ID, while its actual grant/version and employee-location identities are
retained internally. Expired and revoked coverage deny. No schedule or coverage
fact is treated as geolocation, physical presence, or attendance.

Support authority uses the BM-011 canonical public record type `operations`, exact
public field literal `operations.*`, location, action, mode, grant window/version,
and current active administrator identity. READ_ONLY supports its approved reads
but never creation. FULL supports only approved actions. Expiry, revocation, grant
change, or administrator suspension is evaluated on the next command/read; no
platform role alone bypasses policy.

## Typed database capabilities

BM-012 may import these functions and types from `@bm/database`; it must not issue
raw Operations SQL:

1. `createSafeDrop(pool, input)` accepts authenticated session/optional support
   context, location, RFC 3339 occurrence with explicit source offset, optional
   asserted shift/notes/evidence, exact category/money/machine facts, and an
   Idempotency-Key. It returns the frozen Safe Drop projection plus command, audit,
   and outbox receipt IDs.
2. `getSafeDrop(pool, input)` derives caller context and returns one authorized
   current projection or null for inaccessible/missing identity.
3. `listSafeDrops(pool, input)` returns a bounded 1-100 keyset page, immutable
   business-day facts, snapshot ID/as-of, and complete authorized globally-current,
   active category totals independent of page size and rows.
4. `validateSafeDropCreateInput` and exported exact types preserve integer money,
   category/machine rules, source offset, evidence uniqueness/bounds, and the
   200-character idempotency-key bound before database execution.

The projection contains the frozen SafeDrop facts: record/tenant/location/version,
original author, created/updated/occurred/business date, optional shift,
editable-until, source/status/economic event, notes/evidence, category, exact money,
and optional PNC machine ID. The application layer still owns snake-case DTO
mapping and opaque cursor serialization; this slice adds neither.

Database errors preserve enough distinction for BM-012: `BM422` malformed/semantic
input, `42501` authorization, null from get for inaccessible/missing identity,
`BM409` state/idempotency/snapshot conflict, `BM404` unavailable evidence/identity
inside a protected command, `BM503` unavailable calendar dependency, and `22003`
money overflow. Consumers must not translate these in a way that reveals a foreign
resource.

## Snapshot, idempotency, audit, and event semantics

The first list computes one `asOf` and deterministic snapshot ID bound to tenant,
location, business-day identity/version, actor and current policy fence, and the
revision-head fence as of that instant. A fresh read uses each stable operation
record's authoritative `current_revision_id`; a bound continuation reconstructs
the globally visible revision per stable record under its original `asOf`. Only
after that global head is selected does list/totals apply active state and the
requested business day. Ordering/keyset is
`(occurred_at, operation_record_id)` ascending. Continuation supplies the same
snapshot ID/as-of plus the prior key. A mismatch returns `BM409`; a fresh request
selects a newer snapshot. A coherent old snapshot can therefore retain version 1
on day A after version 2 moves the stable record to day B, while a fresh snapshot
excludes A and includes B exactly once. Later creates/corrections/cancellations
cannot mix newer rows with older totals. Totals include all authorized globally
visible active records whose selected head belongs to the day, not just page rows;
an empty day returns four explicit zero-money objects in the day currency.

The command reservation is tenant/actual-actor/operation/key scoped and hashes the
normalized command. Same key plus same payload, including parallel attempts,
returns the same record, economic event, command, audit, and outbox result. Same key
with changed payload conflicts. Different keys with identical business facts create
distinct records and economic events. Replay writes no duplicate audit or outbox
row.

Create writes one immutable audit row with the actual actor, internal origin kind,
permission/work authority and versions, submitted source offset, business date,
evidence IDs, and hashed idempotency identity. It emits the already-frozen
`operation.changed.v1` with the actual actor object, immutable command causation ID,
server transaction `recorded_at`, record ID/kind, previous/new version, `created`, and one
affected period containing location, business date, null PNC window ID, and the
exact PNC machine list. PNC business-window calculation remains a later consumer;
the business-day and PNC cutoffs are not conflated here.

## Query strategy and later boundaries

List/head reconstruction is set-based. One internal global-visible-head function
is shared by snapshot fencing, page projection, and totals so none can select the
latest revision only within the requested day. The business-day predicate is
applied to that global result. Fresh reads use the authoritative stable-record
head; historical reads apply the existing as-of fence globally before day/state
filtering.
The page query joins records/revisions/Safe Drops once and aggregates all evidence
for selected revision IDs in one grouped batch; it never invokes the single-record
projection/evidence helper per page row. Full-day totals remain a separate set-based
aggregate independent of page limit.
The visible-head index matches tenant/location/stable-record plus descending
version/head ordering and includes the bounded snapshot/day/state/order facts;
the personal-history index supports later record-bound author history.
The partial PNC index supports a future selector by tenant/location/machine and
half-open occurrence interval. Primary EXPLAIN evidence uses default planner settings
after seeding thousands of representative history rows across many business days;
it covers current-record lookup, global-head-first day paging, full-day totals, and
the machine/time PNC selector without forced scan or sort switches. The PNC
selector and single-record GET already join the authoritative stable-record head;
regression coverage proves that an old matching PNC revision is excluded after a
current head changes day/category. No unbounded calendar scan, row-by-row
application query, or PNC reconciliation query was added.

After independent approval and merge, BM-012 may add the authenticated HTTP/API
mapping, opaque signed cursor, contract serialization, response/error mapping, and
application acceptance evidence using only these typed capabilities. That task
must not expose internal revision/business-day/work-authority facts or raw rows.

Later MG-04 slices separately own payout persistence/authorization and workforce
integration. Allocation, advance, accounting destination, PNC reconciliation,
journal, ledger, and reporting work also remain deferred. No schema or semantic
placeholder in this slice authorizes those implementations.

## Verification and rollback

Focused R5 developer validation uses Node 24.21.0, pnpm 12.3.4, and PostgreSQL
18.6. Operations tests pass: 19/19 focused unit and 34/34 MG-04 integration.
Migration coverage passes 42/42, including clean 001-032 application, unchanged
replay, exact approved-base 001-031 byte identity, populated 031-to-032 upgrade,
pinned corrected checksum, and explicit migration-033 absence. The two R2 negative
controls prove that direct privileged before-start/exact-end revision inserts fail
and a legitimate version-1 day-A to version-2 day-B head advance appears only on
the globally current day in fresh rows/totals. The ten documented R1 negative
controls continue to reject or resolve correctly: spring gap, fall overlap,
same-label configuration collision, pre-grace write, post-grace write, wrong
predecessor, record/revision state mismatch, incomplete event envelope, per-row
evidence projection, and forced-plan-only evidence. The dedicated R3 negative
control advances a structurally valid generic Safe Drop revision to current while
omitting its subtype: explicit constraint evaluation and COMMIT both fail with
`23514`, and the complete transaction rolls back without a version-2 revision or
head change. Wrong-record, wrong-business-day, and wrong-occurrence subtypes fail
with `23514`; the wrong-location subtype is rejected by the existing composite
foreign key with `23503`. A complete v2 subtype/head succeeds, appears once in the
fresh list, and contributes once to exact totals. R3 validation results are not
reused as R5 evidence.

Dedicated R4 negative controls now insert through `bm_queue_executor`. A EUR
subtype beside a frozen USD business day/economic event fails at COMMIT with
`23514` and message `safe drop subtype currency must match its frozen business day
and economic event`; its generic revision, subtype, head advancement, audit,
outbox, economic-event rollback witness, and idempotency receipt are absent after
rollback. Every valid projected row and all category/grand totals remain USD. A
later location change to CAD does not alter the historical USD day: a USD successor
commits and a forged EUR successor fails.

Wrong PNC version, label, external/provider reference, `active_from`, and
`active_until` snapshots each fail with `23514`; a matching machine whose
authoritative start is after the generic revision occurrence also fails. Raw
cross-tenant and wrong-location machine references fail structurally. Exact
`active_from`, the final microsecond before `active_until`, and a null upper bound
commit; one microsecond before `active_from` and exact `active_until` fail. A valid
historical snapshot remains fact-for-fact unchanged after the machine is renamed,
versioned, re-referenced, and deactivated, while a later complete revision uses the
new authoritative snapshot. Stray machine snapshot data on Reg Safe and Liquid
Cash, and an ID-only incomplete PNC snapshot, fail structurally.

Catalog controls bind each constraint trigger to its table OID, nonzero matching
`tgconstraint`, intended `tgfoid`, exact `tgtype` bitmask, enabled state,
deferrability, and initially-deferred state. They also re-prove NOLOGIN ownership,
security-invoker mode, fixed `pg_catalog` search path, and absence of direct or
effective EXECUTE for PUBLIC, `bm_app`, and `bm_worker`. Full final-SHA repository
gates are recorded in the exact-SHA
developer report after this handoff commit.

Before merge, rollback is a narrow revert of the R5 remediation commits. Once migration 032
is shared, rollback is operational: disable/revert consumers while retaining
migration 032, business-day snapshots, operation/economic/revision/evidence history,
audit, outbox, and idempotency records. Any schema reversal requires a separately
reviewed compensating forward migration. Never rewrite migrations 001-032 or hard
delete retained Operations history.
