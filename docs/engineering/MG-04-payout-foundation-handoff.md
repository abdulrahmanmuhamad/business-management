# MG-04 Payout Foundation handoff

Status: developer implementation and validation complete locally on
`codex/mg04-payout-foundation`. The approved base is
`d5b024b7538fa144db244087f3a51dfc07cd6aa2`. The developer-validated
implementation commit before this handoff document is
`9db9cbd84712cdc76d5f8d9fbb5cfd65b0350e2e`. The final branch SHA including
this document is reported in the final developer report; a Git commit cannot
embed its own SHA in its contents.

Fresh detached exact-SHA independent Foundation QA and approval remain required.
This handoff does not authorize a push, pull request, merge, deployment, BM-013
application/API work, BM-014 correction/cancellation work, BM-015/016 payroll
settlement work, payout UI, or client demo seed work.

## Scope and contract identity

This slice implements the database/migration and typed database capability
prerequisite for BM-013 under P1-08, the structural portion of P1-09, P1-15,
INV-05, D-08, D-12, AT-09, AT-10, and the AT-24/26 economic-event boundary.
It adds no HTTP route, domain HTTP projection, signed cursor, application error
mapping, browser payout flow, journal, ledger, accounts payable, cash balance,
payroll calculation, paid/due calculation, advance, or allocation behavior.

The approved OpenAPI, JSON Schemas, generated contracts, event schemas, examples,
and `pnpm-lock.yaml` are unchanged from the approved base. No dependency was
added or upgraded. The frozen purposes remain exactly `Vendor`, `Payroll`, and
`Owner Expense`; methods remain exactly `Cash` and `Check`.

## Migration 034 and schema

The only new migration is `034_mg04_operations_payouts.sql`. Its canonical
SHA-256 is
`4549acd22e27753f1e9d7177e294fd9a66ef29aa5e700a976a1f656df4aa5c8d`.
Migration regression tests compare migrations 001-033 byte-for-byte with the
approved base SHA. Migration 034 is expand-only and safely upgrades populated
033 state.

`operation_records.kind` and `retention_record_type` are widened only from the
single `safe_drop` value to the reviewed `safe_drop`/`payout` set. The existing
deferred current-head trigger is generalized in place and remains kind-aware:
every Safe Drop head has exactly one consistent Safe Drop subtype and no payout
subtype; every payout head has exactly one consistent payout subtype and no Safe
Drop subtype. Generic/subtype record, location, business day, occurrence,
version, state, and currency mismatches fail at commit. Existing Safe Drop rows,
functions, identities, and behavior remain unchanged.

Migration 034 adds four tenant-owned tables:

- `payout_revisions`: immutable exact version facts for method, purpose, positive
  signed-`bigint` minor units, frozen currency, permanent/Other vendor identity,
  invoice, optional check number, and employee-location pay subject.
- `permanent_vendors`: tenant-scoped immutable vendor identity and name.
- `permanent_vendor_locations`: explicit same-tenant location validity for each
  permanent vendor.
- `location_payout_policies`: narrow tenant/location policy with
  `check_number_required` defaulting to false.

Vendor payouts require a nonblank invoice and exactly one permanent vendor or
immutable transaction-only Other name. Invoice numbers are not unique; distinct
partial payments produce distinct operation and economic-event identities.
Other never creates vendor-master state. A permanent vendor can be referenced
only at a linked same-tenant location. Vendor creation checks explicit settings
authority for every selected location and is independently idempotent.

`pay_subject_id` is exactly `bm.employee_location_assignments.id`, enforced with
a same-tenant/same-location composite foreign key. It is not a user ID,
membership ID, email, or free-form identifier. An inactive historical identity
remains referenceable; this slice adds no payroll eligibility or settlement
policy.

Every payout creates exactly one `economic_events` row and reuses the existing
persisted business-day authority. Currency must equal both the business-day
snapshot and economic event. Same-key replay creates no new event. A record keeps
`first_saved_at`, allowing `editableUntil = first_saved_at + 36 elapsed hours`.
No correction or cancellation command is added.

## Authorization and privacy

The public database entries are `bm.create_payout`, `bm.get_payout`,
`bm.list_payouts`, and `bm.create_permanent_vendor`. Each is a fixed
`search_path=pg_catalog` SECURITY DEFINER function owned by NOLOGIN
`bm_queue_executor`. Only `bm_app` can execute those entries. `bm_app`,
`bm_worker`, and PUBLIC have no payout/vendor table access, and `bm_worker`
receives no payout capability. All four new tables have ENABLE and FORCE RLS.

Tenant business creation preserves membership identity as immutable original
author. Support creation preserves the actual administrator user and support
origin; revision and audit retain actual actor and grant. No impersonation or
identifier-collision creator shortcut exists.

Owner create/read authority follows the existing protected root. Manager/partner
creation requires a current delegated per-location Operations grant. Employee
creation additionally requires actual occurrence-time published assignment or
valid temporary coverage. Live-access grace is not write authority, and a
submitted shift ID must equal the server-resolved assignment rather than acting
as a bearer credential. Revoked/expired coverage fails.

Support READ_ONLY cannot create. FULL is constrained by current active
administrator, approved grant, half-open grant window, exact location, record
type, action, and fields. Every create, read, and replay re-evaluates current
authority. Explicit tenant/location anchors prevent a foreign-tenant owner from
reaching calendar or mutation behavior.

Payroll privacy is projected inside the database before serialization:

- `authorized` is the full projection and requires current payroll-private view
  authority at the exact location (or the protected owner root).
- `restricted` is the exact seven-field Payroll stub: ID, version, immutable
  original author, business date, status, purpose, and discriminator.
- `creator_amount` is the frozen ordinary metadata plus method/amount for the
  immutable original tenant-member creator only. It excludes pay subject, notes,
  evidence, invoice, check, and vendor data. Support origin can never qualify.

Ordinary Operations view is not payroll authority. Location A payroll authority
does not union into B. Unauthorized list output has no total or subtotal, and
hidden payroll differences do not affect cursor metadata. Generic audit details
and `operation.changed.v1` payloads omit amount, pay subject, notes, evidence,
vendor, invoice, and check number.

## Commands, evidence, reads, and indexes

`createPayout`, `getPayout`, `listPayouts`, and `createPermanentVendor` extend
`packages/database/src/operations.ts`. The three payout projections are separate
discriminated TypeScript types rather than one optional-sensitive-field shape.
Inputs preserve money as canonical decimal text and enforce RFC 3339 occurrence
offsets, exact labels, bounded notes/evidence, vendor/invoice/check/pay-subject
semantics, UUIDs, page bounds, and idempotency keys before calling the database.

Payout creation uses the existing operation command reservation. Same actor/key
and normalized payload returns the same record, revision, and economic event;
changed payload returns BM409; parallel same-key requests commit one effect.
Replay performs current authorization and current payroll projection before
returning. Evidence is same-tenant/same-location, clean, revision-linked, and
deduplicated; no amount threshold makes evidence mandatory. The public projection
contains evidence IDs only, never storage provider/key details.

GET resolves the stable record's global current head before projection and uses
null/non-disclosing semantics for unavailable records. LIST requires business
date, uses global current heads before filtering the selected day, returns only
active heads, applies server-side projection per row, accepts limit 1-100, and
returns a deterministic `(occurred_at, record_id)` continuation key for BM-013 to
wrap in its opaque cursor. It returns no totals.

Indexes cover current operation heads, payout day/order continuation, payroll
subject/location, vendor/location validation, and normalized vendor name. An
unforced `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` test with 252 payout rows chose
`operation_records_current_location_idx` for global heads and
`payout_revisions_business_day_idx` for the day page; the payout-specific partial
current-head index is also available as the payout population grows. No reporting
index was added.

## Migration and regression evidence

Validation used native PostgreSQL 18.6 on loopback isolated `*_test` databases.
The migration suite proves clean 001-034 apply, replay with all migrations
unchanged, populated exact 033 to 034 upgrade, unchanged pre-existing Safe Drop
record/revision/subtype/audit/outbox state, and exact base identity for 001-033.

Focused final results before this handoff commit:

- payout unit: 1 file, 18 passed;
- payout + legacy MG-04 Operations + migration integration: 3 files, 99 passed;
- full unit: 23 files, 327 passed;
- full integration: 20 files, 431 passed;
- full E2E: 26 passed;
- lint, monorepo typecheck, contract validation, production build: passed;
- contract validation: OpenAPI 3.1, JSON Schema 2020-12, 17 event bindings,
  83 examples (53 valid, 30 expected invalid);
- Node `v24.21.0`, pnpm `12.3.4`, frozen install: passed.

The production build exited successfully. Better Auth emitted its known build-time
schema-mismatch diagnostics while static page workers had no application request
context; the build still compiled, typechecked, generated all pages, and exited
zero. E2E emitted expected negative-authentication and client-IP fallback log
messages while all 26 journeys passed. No payout browser route exists by design.

Initial development failures are retained honestly: the first frozen install was
blocked by sandbox network policy and passed after approved execution; an initial
unit test syntax error was corrected; early payout fixtures exposed PostgreSQL
version-column naming, deferred evidence transaction, employee-assignment
privilege, and payroll-grant fixture issues; migration tests initially encoded
033 as the final migration; the schedule fixture initially requested the wrong
field; and the first cross-tenant list negative reached BM503. That last result
caused explicit tenant/location anchoring in all payout/vendor entries. The first
query-plan assertion expected the new partial index, while PostgreSQL correctly
selected the smaller-cost existing global-head index; the final assertion accepts
either reviewed current-head index and still requires the payout day index. All
corrected focused and full suites are green.

## Configuration, rollback, risks, and next dependency

Deployment requires applying migration 034 after an independently approved
backup/restore plan. It adds no environment variable, external service, provider
endpoint, production credential, or worker configuration. PostgreSQL 18.6 is the
validated engine.

Rollback is not a down migration. Once payout rows exist, dropping these tables
or narrowing `operation_records` would destroy or orphan immutable history. If
034 must be backed out before any payout/vendor data is accepted, operators must
first prove the new tables and payout operation kind are empty, then use a
separately reviewed forward remediation. After use, recovery is restore/forward
fix only.

No known Foundation security or payroll-privacy blocker remains from developer
validation. Remaining release gates are fresh detached exact-SHA Foundation QA,
lead/QA merge approval, and human production approval. After those gates, BM-013
is dependency-ready to add the already-frozen domain/API parsing, HTTP projection,
error mapping, signed cursor, routes, and browser acceptance without direct SQL.
BM-014 and BM-015/016 remain out of scope.
