# MG-04 Operations Foundation handoff

Status: implemented locally on `codex/mg04-operations-foundation` from approved
base `c0d9eaa922824d5eb1010e2facc5b75ddaefda51`. Independent Foundation QA and
merge approval remain required. This handoff does not authorize a push, pull
request, merge, deployment, BM-012 application/API work, or a later MG-04 slice.

This slice establishes only the Foundation prerequisite for BM-012 Safe Drops.
It covers the persistence and typed database portions of AT-08 and AT-11 plus the
Operations access handoff from MX-02. It creates no HTTP route, UI, worker,
payout/workforce/allocation/advance behavior, PNC reconciliation, accounting
mapping, journal, ledger, P&L behavior, or physical-attendance claim.

## Forward migration and schema

`032_mg04_operations_safe_drops.sql` is the only forward migration. Its canonical
SHA-256 is `05cd965886f3f0c21906c475485ef6c7cbd568c3b4f0c7d416763f527e1ad76c`.
Migrations 001-031 are byte-for-byte identical to the approved base; migration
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
one revision while immutable identity, first save, original author, economic event,
and retention facts remain fixed. No destructive rollback or history rewrite is
defined.

## Business date and exact money

`business_date = D` is the start label for the half-open location interval
`[D at the configured local business cutoff, D+1 at that next local date's
independently resolved cutoff)`. An occurrence before the cutoff belongs to the
previous label; an occurrence at the cutoff belongs to the new label. Midnight
does not define the boundary. The location's PNC window cutoff is deliberately not
consulted. New York spring/fall transition tests prove 23- and 25-elapsed-hour
business days rather than a `+24 hours` approximation.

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
Safe requires a stable configured same-location machine active at the occurrence;
the other categories require null machine identity. The stored machine snapshot
survives later label/version changes. Liquid Cash remains movement/classification
of existing cash, not new revenue or operating expense.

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
Employees additionally require current BM-010 live work authority. Historical
membership or an occurrence timestamp is not authority. A supplied shift ID must
equal the server-resolved current published-assignment authority; it cannot act as
a bearer token. Temporary coverage may authorize a null public shift ID, while its
actual grant and employee-location identities are retained internally. No schedule
or coverage fact is treated as geolocation, physical presence, or attendance.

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
   business-day facts, snapshot ID/as-of, and complete authorized current/active
   category totals independent of page size and rows.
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
revision-head fence as of that instant. Ordering/keyset is
`(occurred_at, operation_record_id)` ascending. Continuation supplies the same
snapshot ID/as-of plus the prior key. A mismatch returns `BM409`; a fresh request
selects a newer snapshot. Later creates/corrections/cancellations cannot mix newer
rows with older totals. Totals include all authorized active/current records for
the day, not just page rows; an empty day returns four explicit USD-equivalent
zero-money objects in the day currency.

The command reservation is tenant/actual-actor/operation/key scoped and hashes the
normalized command. Same key plus same payload, including parallel attempts,
returns the same record, economic event, command, audit, and outbox result. Same key
with changed payload conflicts. Different keys with identical business facts create
distinct records and economic events. Replay writes no duplicate audit or outbox
row.

Create writes one immutable audit row with the actual actor, internal origin kind,
permission/work authority and versions, submitted source offset, business date,
evidence IDs, and hashed idempotency identity. It emits the already-frozen
`operation.changed.v1` with record ID/kind, previous/new version, `created`, and one
affected period containing location, business date, null PNC window ID, and the
exact PNC machine list. PNC business-window calculation remains a later consumer;
the business-day and PNC cutoffs are not conflated here.

## Query strategy and later boundaries

List/head reconstruction is set-based and bounded by one business day and snapshot.
The day-snapshot index matches tenant/location/day plus operation/version head
ordering; the personal-history index supports later record-bound author history.
The partial PNC index supports a future selector by tenant/location/machine and
half-open occurrence interval. EXPLAIN tests with sequential scans disabled prove
the day-head and PNC interval shapes use their intended indexes. No unbounded
calendar scan, row-by-row application query, or PNC reconciliation query was added.

After independent approval and merge, BM-012 may add the authenticated HTTP/API
mapping, opaque signed cursor, contract serialization, response/error mapping, and
application acceptance evidence using only these typed capabilities. That task
must not expose internal revision/business-day/work-authority facts or raw rows.

Later MG-04 slices separately own payout persistence/authorization and workforce
integration. Allocation, advance, accounting destination, PNC reconciliation,
journal, ledger, and reporting work also remain deferred. No schema or semantic
placeholder in this slice authorizes those implementations.

## Verification and rollback

Verified locally with Node 24.21.0, pnpm 12.3.4, and PostgreSQL 18.6. Focused
Operations tests pass: 17/17 unit and 17/17 integration. Migration coverage includes
clean 001-032 application, unchanged replay, exact approved-base 001-031 byte
identity, populated 031-to-032 upgrade, pinned migration checksum, and explicit
migration-033 absence. The full migration file passes 42/42 tests. Full repository
results are 19 unit files / 257 tests, 18 integration files / 379 tests, production
build, 15/15 browser tests, frozen contracts, lint, typecheck, frozen install, and
the aggregate `corepack pnpm check`; `git diff --check` also passes.

Environment-only first attempts are retained honestly: restricted native PostgreSQL
startup could initialize but not launch until the approved host retry; the first
frozen install could not remove pnpm's modules directory until its approved retry;
one full-unit authentication import timed out once at 20 seconds and passed on the
identical retry; and the first browser run found its BM-010 live-coverage fixture
overlapping a date hard-coded as today. That fixture now derives history/future
dates around the test clock, and the complete browser suite plus aggregate check
pass. The build emits the repository's existing Better Auth schema diagnostic
during static page collection, but compilation and page generation complete.

Before merge, rollback is a narrow revert of the new commits. Once migration 032
is shared, rollback is operational: disable/revert consumers while retaining
migration 032, business-day snapshots, operation/economic/revision/evidence history,
audit, outbox, and idempotency records. Any schema reversal requires a separately
reviewed compensating forward migration. Never rewrite migrations 001-032 or hard
delete retained Operations history.
