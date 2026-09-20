# BM-013 Foundation follow-up handoff

Ticket: BM-013 Foundation follow-up (database/domain only)
Branch: `codex/bm013-foundation-followup`
Approved base: `42bef6c3330c4b67d398fc4e666e2050bd8a800e`
Final SHA: recorded in the required delivery report after the commit is created (a commit cannot embed its own SHA).

## Scope and accepted owner decisions

This change implements the Foundation boundary only: exact permanent-vendor
identity, database uniqueness, effective-dated location/vendor/binding lifecycle,
internal vendor reads, payout-time Payroll-subject eligibility, purpose-neutral
create authority, frozen payout traversal, privacy-safe outcomes, and regression
coverage. It implements D-21–D-32 and AM-10–AM-21.

Migration 035 rejects any nonempty migration-034 `permanent_vendors` state before
alteration. The diagnostic is fixed and contains no vendor or tenant values. There
is no Node hook and no SQL normalization approximation. Existing locations are
backfilled from authoritative `locations.created_at`; later locations receive the
same initial active fact from a database trigger. Vendor and binding active facts
are inserted in the vendor-create transaction. Lifecycle tables are append-only,
and primary keys prohibit equal effective instants for one target.

## Normalization and uniqueness

The sole canonical helper is `normalizePermanentVendorName` in the domain package:

```text
name.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase()
```

The approved trimmed display name remains separate. Empty and over-200-code-unit
display/identity values reject. The server passes the internal identity to the
database; named constraint
`permanent_vendors_tenant_normalized_name_key` enforces exact
`(tenant_id, normalized_name)` uniqueness. Only that constraint's PostgreSQL
`23505` is converted inside the command to bounded `BM409` state conflict. The
transaction rolls back vendor, lifecycle, links, idempotency and audit together.
No public/internal selection projection, audit detail, event, error, or
continuation returns `normalized_name`.

## Lifecycle, reads, Payroll, and traversal

The latest fact at or before the authoritative instant controls lifecycle;
missing facts are inactive. Location state is checked at command/read time.
Vendor and exact path-binding state are checked at selection/read time. Vendor
detail/list use stable vendor-ID keysets and project only `id`, `version`, `name`
and currently authorized `locationBindings`. Unknown, foreign, inactive,
wrong-location and unauthorized vendor identities return the same null/empty
outcome. Separate partial grants cannot compose for multi-location creation.

The payout eligibility trigger locks the authoritative employee-location
assignment and evaluates its employee role, tenant, exact location, membership,
status and inclusive date range on the local date derived from payout
`occurred_at` in the location timezone. Ordinary Operations create authority is
still resolved before purpose; no Payroll-create permission was introduced.
Payroll-view authority remains an independent projection fence.

Frozen traversal stores an internal snapshot ID, `asOf`/head fence, tenant,
location, business day, complete-filter value, effective limit, actor/support
identity, Operations authority ID/version, Payroll projection authority
ID/version, employee authority where applicable, and the selected revision for
each stable record. Rows and revisions saved after `asOf` cannot enter a
continuation. `(occurredAt, recordId)` remains the internal keyset. Every
continuation re-resolves and compares current authority. Public HMAC cursor
encoding remains deferred.

## Privacy, money, audit, and events

Payout amounts remain signed `bigint` in PostgreSQL and decimal integer text in
TypeScript/JSON; `9007199254740993` and the signed-bigint ceiling are covered
without JavaScript `number`. Existing full/creator-amount/restricted Payroll
projections remain disjoint. Vendor audit metadata excludes normalized identity.
`operation.changed.v1` remains reference-only. No event or event version was
added, and frozen public contracts/generated copies are unchanged.

## Migration and files

Migration: `035_bm013_foundation_followup.sql`
SHA-256: `d8254bae1761b6947fe0c019373e818c49ee6aac388fc1bb0fa0cd46d55aaad7`
Migration 034 remains `66cb651474fc700fa329de0b73a30b7e02faffb23d497a6747d6c60140849976`.
Migrations 001–034 are byte-identical to the approved base.

Changed implementation/test/governance files:

- `packages/database/migrations/035_bm013_foundation_followup.sql`
- `packages/database/src/operations.ts`
- `packages/domain/src/operations.ts`
- `tests/unit/payout-foundation.test.ts`
- `tests/integration/mg04-payout-foundation.test.ts`
- `tests/integration/bm013-foundation.test.ts`
- `tests/integration/migrations.test.ts`
- `docs/m0/05_DECISIONS.md`
- `docs/m0/07_ACCEPTANCE.md`
- this handoff

## Validation evidence

- Environment validation: pass on Node 24.21.0, pnpm 12.3.4, isolated native PostgreSQL 18.6.
- Contract validation: pass; OpenAPI 3.1, JSON Schema 2020-12, 17 event bindings, 104 schema examples and 20 semantic examples.
- Lint: pass.
- Typecheck: pass across all workspace projects.
- Unit: 23 files, 337 tests passed, 0 skipped.
- Focused BM-013/MG-04: 2 files, 21 tests passed, 0 skipped.
- Full PostgreSQL integration: 21 files, 440 tests passed, 0 skipped.
- Migration discipline: 50 tests passed after adding the 035 guard/identity checks.
- Production build: pass. Known non-fatal static-generation diagnostics report
  Better Auth's `public`-schema table probe; runtime uses the reviewed
  `bm_auth` search path and all build outputs complete.
- Browser/API: 26 tests passed, 0 skipped. Existing expected Better Auth negative
  WebAuthn diagnostics and loopback-IP rate-limit warning remain non-fatal.
- Query plans: existing representative payout head/day plans remain bounded and
  index-backed; lifecycle/vendor/frozen traversal indexes are installed and
  catalog/ACL coverage passes.
- `git diff --check`: pass (Git emits only Windows LF-to-CRLF checkout notices).

## Configuration, rollback, risks, and next boundary

Deploy migration 035 only where migration-034 permanent-vendor state is empty.
If the guard rejects, restore/forward-fix the environment under separate review;
do not edit historical migrations or silently transform rows. This is a
forward-only migration with no destructive down migration. The principal
remaining risk is operational coordination of that empty-state precondition.

Deferred: BM-013 HTTP routes, public cursor signing/encoding, application
serialization, UI/demo seed, lifecycle-management routes, correction APIs,
exports, deployment, and BM-014+. The next dependency-ready ticket is the
separate BM-013 application/API slice consuming these internal capabilities.
Lead/QA approval is required before merge; human approval is required before
production release.
