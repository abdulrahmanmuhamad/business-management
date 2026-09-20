# MG-04 Payout Foundation handoff

Status: R1 remediation and developer validation complete locally on
`codex/mg04-payout-foundation`. The approved base is
`d5b024b7538fa144db244087f3a51dfc07cd6aa2`. Independent R1 rejected
`3e839fe857847830d4203ea9d45d7b2736c13a49`; that SHA remains an ancestor.
The new remediation commits before this handoff update are `99daf4f` (database
authorization) and `30d612f` (regressions). The final branch SHA including this
document is reported in the final developer report; a Git commit cannot embed
its own SHA in its contents.

Fresh detached exact-SHA independent Foundation QA and approval remain required.
This handoff does not authorize a push, pull request, merge, deployment, BM-013
application/API work, BM-014 correction/cancellation work, BM-015/016 payroll
settlement work, payout UI, or client demo seed work.

## R1 rejection and remediation disposition

Independent R1 returned **DO NOT PROCEED** with 0 blockers, 2 HIGH, 1 MEDIUM,
and 3 LOW findings. HIGH-1 was an evidence existence/authorization oracle:
`create_payout` validated evidence lifecycle and location but did not call the
approved `bm.evidence_action_authorized(...)` control, and replay returned before
an evidence recheck. HIGH-2 was an employee direct-GET history bypass: GET
rechecked live authority but never bounded the persisted current-head business
date, unlike LIST.

The MEDIUM finding was this handoff's inaccurate green/security claim. The LOW
findings were a substring-based privacy assertion, an exact-index-name planner
oracle, and missing permanent-vendor concurrency coverage. All six have local
remediations and regression evidence described below. This is developer evidence,
not independent approval; fresh detached exact-SHA R2 remains mandatory and
BM-013 remains blocked until R2 and lead/QA approval.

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
`66cb651474fc700fa329de0b73a30b7e02faffb23d497a6747d6c60140849976`.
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

The concurrency regression uses parallel PostgreSQL-backed application
transactions. Twenty fresh same-actor/same-key/same-normalized-payload rounds
each converge on one vendor, one exact location-link set, and one completed
idempotency record. A concurrent same-key/different-name-and-location payload
race produces one valid winner and one bounded BM409; the persisted vendor name
and link set exactly match the winner, with no mixed/partial state.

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

Payout evidence now reuses `bm.evidence_action_authorized(...)` for the exact
row's immutable sensitivity. The payout entry resolves the caller from its
authoritative session and temporarily bridges that result into the approved
evidence policy context; caller-authored GUCs are neither trusted nor retained.
An evidence row must be same-tenant, exact-location, `entry_attachment`, clean,
backed by its exact current object version, and authorized for Evidence `view`.
Payroll and mixed rows additionally require Payroll authority. Migration 034
updates the existing evidence permission-chain helper so an owner's tenant-wide
Payroll root can narrow to an active manager's exact location under the same
delegation checks already used for Evidence; it does not add a second evidence
authorization model.

Operations permission alone cannot attach operational evidence. Evidence without
Payroll cannot attach payroll or mixed evidence, and Payroll without Evidence
cannot attach any evidence. Evidence/Payroll authority at location A grants no
right at B. Support must independently include the Evidence record type/action/
field, and payroll/mixed also requires Payroll scope. Random, real inaccessible,
foreign-tenant, wrong-location, wrong-purpose, revoked, and expired-scope evidence
all converge on the same bounded BM404 evidence-unavailable behavior after payout
authority succeeds.

The authorized IDs and their reviewed current object versions are captured once
as parallel normalized arrays. `operation_revision_evidence` inserts only from
that validated set—there is no broader second evidence lookup. A later current
object version therefore does not retarget an existing payout link. Validation
runs before idempotency reservation/replay, so revoking Evidence, Payroll, or
support authority prevents an identical retry from returning stale privileged
data while the original business effect remains exactly once.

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

Restricted payroll privacy is now asserted structurally: the exact seven-key
projection is checked, and two otherwise equivalent hidden payouts with different
amount, pay subject, notes, and evidence produce identical visible fields except
their intentional stable record IDs. Audit and Event1 tests assert exact key sets
instead of searching serialized JSON for incidental numeric/string substrings.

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
Replay performs current Operations, Evidence, sensitivity, support, and payroll
projection authorization before returning. Evidence is exact-tenant/location,
clean, current-version-frozen, revision-linked, and deduplicated; no amount
threshold makes evidence mandatory. The public projection contains evidence IDs
only, never storage provider/key details.

GET resolves the stable record's global current head before projection and uses
null/non-disclosing semantics for unavailable records. LIST requires business
date, uses global current heads before filtering the selected day, returns only
active heads, applies server-side projection per row, accepts limit 1-100, and
returns a deterministic `(occurred_at, record_id)` continuation key for BM-013 to
wrap in its opaque cursor. It returns no totals.

For an ordinary employee, direct GET now joins the stable record to its exact
current revision and frozen business day before any payout projection. It then
requires the existing current live-view fact and derives the authoritative current
business date through the D-19/D-20 helper. Only current or immediately prior
business day can reach projection. Older real IDs, random IDs, foreign IDs, and
wrong-location IDs all return null. Manager, owner/partner, and properly scoped
support reads retain their prior historical policy. If a privileged fixture moves
a stable record's current head from an old day to the current day, the employee
decision follows the new current head; historical revisions never drive it.

Indexes cover current operation heads, payout day/order continuation, payroll
subject/location, vendor/location validation, and normalized vendor name. The
planner regression now proves the invariant rather than naming an allowed-index
list: no sequential scan of the target relation, indexed/index-only/bitmap access,
no explicit day-page Sort, and at most 64 actual-plus-filtered relation rows on
the representative population. PostgreSQL 18.6 actually chose an `Index Scan`
on `operation_records_current_location_idx` (12 rows, 0 filtered, 7 shared hits,
0 reads) and an `Index Only Scan` on `payout_revisions_business_day_idx` (12 rows,
3 shared hits, 0 reads, no Sort). Equivalent efficient planner choices remain
accepted. No reporting index was added and `enable_seqscan` was not disabled.

## Migration and regression evidence

Validation used native PostgreSQL 18.6 on loopback isolated `*_test` databases.
The migration suite proves clean 001-034 apply, replay with all migrations
unchanged, populated exact 033 to 034 upgrade, unchanged pre-existing Safe Drop
record/revision/subtype/audit/outbox state, and exact base identity for 001-033.

Final developer results before this handoff commit:

- payout unit: 1 file, 18 passed;
- payout Foundation: 1 file, 17 passed;
- evidence and employee-GET attack batch: 10/10 fresh runs, 2 passed per run;
- permanent-vendor same-key concurrency: 20 fresh two-caller rounds passed;
- migration + MG-04 Operations + Safe Drop application batch: 3 files, 97 passed;
- post-full Safe Drop application/Foundation: 2 files, 49 passed;
- core MG-04 Safe Drop Foundation: 1 file, 37 passed;
- full unit: 23 files, 327 passed;
- full integration: 20 files, 434 passed;
- full E2E: 26 passed;
- lint, monorepo typecheck, contract validation, production build: passed;
- contract validation: OpenAPI 3.1, JSON Schema 2020-12, 17 event bindings,
  83 examples (53 valid, 30 expected invalid);
- aggregate `corepack pnpm check`: passed end-to-end unchanged;
- post-full payout unit/Foundation, evidence attack, GET attack, vendor race,
  Safe Drop, and business-day concurrency reruns: passed;
- AT-09 and AT-10 remain green;
- Node `v24.21.0`, pnpm `12.3.4`, frozen install: passed after the initial
  sandbox failure recorded below.

The production build exited successfully. Better Auth emitted its known build-time
schema-mismatch diagnostics while static page workers had no application request
context; the build still compiled, typechecked, generated all pages, and exited
zero. E2E emitted expected negative-authentication and client-IP fallback log
messages while all 26 journeys passed. No payout browser route exists by design.

Initial failures are retained honestly. In R1, the exact-name query-plan assertion
made full `pnpm check` fail 430/431 despite an efficient plan, and independent QA
then found the two HIGH authorization defects above. During remediation, the first
focused evidence run denied even the owner because the session-based payout entry
had not yet bridged its authoritative principal into the evidence policy context;
the next run exposed that the existing evidence helper did not permit exact-
location Payroll delegation to a manager. Both causes were fixed and covered.

The first exact frozen install attempt failed with Windows access denied while the
sandbox tried to clean `node_modules`; the immediately following lint could not
find ESLint. An approved unrestricted frozen-install retry reported the lockfile
unchanged/already up to date, and lint then passed. An accidentally broad early
unit invocation passed 326/327 with one authentication module-load timeout; the
exact full unit gate later passed 327/327. The first full integration gate passed
433/434 but a pre-existing absolute-session expiry timing assertion briefly saw a
session; its unchanged isolated rerun passed 8/8 and the unchanged full rerun and
aggregate check both passed 434/434. The first local commit attempt could not write
the shared worktree Git metadata from the sandbox; approved execution then created
new commits without amend/rebase. All final and post-full gates are green.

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

R1's two HIGH security defects, privacy assertion defect, planner defect, and
vendor-race gap are remediated in local developer evidence. They are not declared
independently closed. Fresh detached exact-SHA R2, lead/QA merge approval, and
human production approval remain blockers. BM-013 is **not ready to start** until
R2 approves this SHA; after those gates it becomes dependency-ready for the
already-frozen application/API work. BM-014 and BM-015/016 remain out of scope.
