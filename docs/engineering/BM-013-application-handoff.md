# BM-013 application handoff

Date: 2026-09-20

Ticket: BM-013 HTTP/Application layer

Remediation: QA R1; the final remediation SHA is recorded in the delivery report.

Branch: `codex/bm013-application`

Approved base: `2aeb05e19f2fc12cad78154aa43b9e6a09f94ac5`

Final SHA: the local commit containing this handoff; recorded in the delivery report because a commit cannot embed its own SHA.

## Delivered boundary

The application exposes exactly six operations under `/api/v1`:

- `POST /locations/{locationId}/payouts`
- `GET /locations/{locationId}/payouts`
- `GET /locations/{locationId}/payouts/{recordId}`
- `POST /locations/{locationId}/vendors`
- `GET /locations/{locationId}/vendors`
- `GET /locations/{locationId}/vendors/{vendorId}`

No correction, cancellation, lifecycle, binding-management, totals, export, UI,
demo, deployment, BM-014, or Owner Demo scope was added.

## Controls and validation

Every route resolves the Better Auth session and server-owned policy/support
context, passes only session/support IDs into the tenant-scoped Foundation, uses
path-location isolation, nondisclosing detail outcomes, private/no-store
responses, and the canonical `code`, `request_id`, `message` error envelope.
Mutation routes reuse `requireSameOrigin`, the existing strict JSON reader and
65,536-byte ceiling, the one-to-128 non-control-character idempotency key, and
separate 30/minute `operations.payout.create` and `operations.vendor.create`
buckets with `Retry-After`.

Payout parsing is an exact snake-case allow list. It enforces Vendor invoice and
exactly-one vendor/Other, Payroll subject-only identity, Owner Expense identity
exclusion, Cash check-number exclusion, normalized nonblank conditional text,
unique optional evidence IDs, and positive decimal-integer money text through
the signed-bigint ceiling without JavaScript number conversion. Permanent-vendor
input accepts only `name` and unique `location_ids`, requires the path location,
and delegates exact NFKC identity and database uniqueness to Foundation without
an application duplicate precheck.

Payout list uses Foundation's immutable snapshot and ascending
`(occurred_at, record_id)` traversal. The public page contains only `items` and
`next_cursor`. Vendor discovery uses the stable vendor-ID keyset and is not a
frozen snapshot. Detail routes converge inaccessible IDs on 404.

Payout and vendor cursors use separate HMAC-SHA-256 domain-derived keys from
`BETTER_AUTH_SECRET`, canonical fixed-key JSON, canonical base64url, exact
32-byte tags, `timingSafeEqual`, a 2,000-character ceiling, and no expiry/grace.
They bind actor, session, tenant, path location, support grant, effective limit,
projection/authority hashes, and their operation-specific date/filter/snapshot/
as-of/keyset state. Cryptographic/scope/key rotation failures are 400; a signed
cursor whose current authority hash changed is 409, followed by Foundation's
current-authority recheck for every continuation.

Public serializers explicitly allow-list the amended `PayoutFull`,
`PayoutCreatorAmount`, exact seven-field `PayoutRestricted`, `PayoutPage`,
`PermanentVendor`, and `PermanentVendorPage` shapes. Inconsistent Foundation
projections fail closed as 503. Evidence output is IDs only. No provider/storage,
normalized vendor identity, count, snapshot, audit, command, support, or hidden
Payroll metadata is serialized.

Typed `OperationsConflictError` values alone map vendor duplicate state and
idempotency conflicts to their two 409 codes. No database message is parsed.
Unknown SQL, unrelated `23505`, unclassified `BM409`, projection failures, and
outages map to bounded 503 responses.

## Foundation integration and privacy

The application delegates occurrence-time employee coverage, historical Payroll
subject eligibility, location business date/currency/check policy, Evidence
verification, replay authorization, concurrency/idempotency, frozen revisions,
audit/outbox/economic-event effects, vendor normalization/atomic uniqueness, and
current projections to the merged Foundation. Foundation regression tests cover
FULL/READ_ONLY/expired/revoked support, no-grant platform administration,
cross-tenant/location probes, actual coverage versus grace, Evidence/Payroll
authority combinations, replay after authority loss, parallel keys, frozen
pagination, Payroll projection privacy, audit/outbox/reference-event privacy,
and bounded generic errors.

## Changed files

- `apps/web/lib/business-rate-limit.ts`
- `apps/web/lib/operations.ts`
- `apps/web/lib/operations-api.ts`
- `apps/web/lib/payout-cursor.ts`
- `apps/web/lib/permanent-vendor-cursor.ts`
- `packages/domain/src/operations.ts`
- `apps/web/app/api/v1/locations/[locationId]/payouts/route.ts`
- `apps/web/app/api/v1/locations/[locationId]/payouts/[recordId]/route.ts`
- `apps/web/app/api/v1/locations/[locationId]/vendors/route.ts`
- `apps/web/app/api/v1/locations/[locationId]/vendors/[vendorId]/route.ts`
- `tests/unit/bm013-application.test.ts`
- `tests/integration/bm013-application.test.ts`
- `tests/e2e/payouts.spec.ts`
- `docs/engineering/BM-013-application-handoff.md`

## Validation evidence

- frozen dependency install: passed; existing lockfile, no manifest/lock change;
- environment validation: passed with isolated native PostgreSQL 18.6 on 55436;
- contract validation: passed (OpenAPI 3.1, JSON Schema 2020-12, 17 events,
  104 schema examples, 20 semantic examples);
- lint: passed;
- typecheck: passed across all workspaces;
- focused BM-013 unit: 16/16 passed;
- complete unit: 24 files, 380 passed, 0 skipped;
- clean migration replay through 035: passed;
- complete PostgreSQL integration: 22 files, 457 passed, 0 skipped;
- production build: passed; expected non-fatal Better Auth public-schema probe
  diagnostics appeared during static generation;
- focused BM-013 browser/API: 1/1 passed;
- complete browser/API: 27 passed, 0 skipped;
- complete aggregate `pnpm check`: passed end-to-end on the second run. The first
  run had one unchanged 100ms absolute-session expiry timing failure; its isolated
  rerun passed 8/8 before the complete aggregate rerun passed;
- canonical/generated contract identity, dependency/lockfile identity,
  migration identity, tracked drift, and `git diff --check` are recorded in the
  final delivery report after the final commit.

## Configuration, rollback, and deferred work

No migration, contract amendment, dependency, manifest, lockfile, environment
variable, worker, infrastructure, UI, or demo change is required. Migration 035
remains the approved forward-only Foundation migration. Application rollback is
the local BM-013 commit; it removes only these HTTP/application routes and tests
and does not roll back Foundation data or schema.

Deferred: UI, Owner Demo, demo data/accounts, deployment, lifecycle/binding
management, correction/cancellation, totals/exports, BM-014+, push, pull request,
merge, and production release. Lead or QA approval remains required before merge,
and human approval remains required before production release.

## QA remediation R1

R1 adds application-boundary matrices without changing the six-route surface.
Unit coverage now exercises all conditional payout forms, exact signed-bigint
limits, malformed nested values, duplicate evidence identifiers, identity-isolated
rate buckets, strict JSON/body/idempotency boundaries, and systematic payout and
vendor cursor scope, authority, domain, encoding, truncation, extension, signing,
key-rotation, keyset and length failures. PostgreSQL application coverage proves
vendor and payout replay, changed-payload conflicts, concurrent normalized vendor
uniqueness, exact committed side-effect counts, reference-only event privacy and
frozen payout traversal. The browser/API journey proves authentication, origin,
content-type, malformed JSON, idempotency-key, public conflict mapping, no-store,
request-ID error envelopes, cursor rejection, signed-bigint rejection and canonical
vendor/payout projections through the built application.

The new adversarial money case found one production defect: payout parsing accepted
a positive decimal string above PostgreSQL's signed-bigint ceiling and deferred the
failure to Foundation. The request parser now rejects such values before database
access; the shared Safe Drop behavior is unchanged. No contract, migration,
database Foundation operation, dependency, lockfile, workflow, worker, UI or later
ticket file changed.
