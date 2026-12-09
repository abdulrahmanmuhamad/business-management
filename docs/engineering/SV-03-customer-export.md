# SV-03 customer data portability

This slice implements a complete asynchronous export for the currently verified,
protected primary owner. Support sessions and provisioning operators receive no
customer-finance access through it. Customer lifecycle write enforcement,
subscription collection and production acceptance remain separate work.

## Implementation

Migration254 adds an explicit table/column coverage registry, owner-scoped
idempotent receipts, fenced worker attempts and immutable captured rows/file
references. Every current `bm`/`bm_auth` table and column is classified. Capture
refuses a later unclassified schema instead of silently omitting data or adding
a credential field. The registry includes retained revisions/cancellations,
settings, customer lifecycle history, original-command receipts, and legitimate
membership identity projections. Authentication credentials, provider secrets,
other businesses and other people's private form drafts/pending commands are
excluded with explicit coverage reasons. Known nested credential fields are
redacted as well.

Capture uses one repeatable-read transaction. Source rows, schema/checksums and
the complete immutable `evidence_object_versions` and `document_objects` catalogs
come from that snapshot. Numeric values become exact decimal strings recursively
inside PostgreSQL; worker code never parses business rows through JavaScript
number conversion. A fixed table without a primary key (`accountant_scope`)
uses physical row order only inside this materialization, not as a business ID.

The worker receives a database-derived customer claim, checks the actual
originating owner/session during capture and every bounded data/file step, and
uses the shared database export leases. Global concurrency is two and customer
concurrency one, shared with other export producers. Accepted requests consume
one configured export budget unit; concurrent same-key retries and receipt
recovery consume no additional unit. Three pending requests per customer bound
the new queue independently of purchased allowances. Interrupted claims expire,
rotate their fencing token and have at most five attempts. No general worker
table access or caller-selected SQL is introduced.

The archive is standard `tar.gz` and contains:

- `manifest.json`: source snapshot, schema head/migration checksums, format,
  coverage/exclusions, row/file counts and per-table checksums.
- One UTF-8 NDJSON file per included relation, retaining versions and history.
- `files.ndjson`: the complete exported original-file/version/checksum catalog.
- Original evidence versions and document bytes under generated identity paths.
  Submitted filenames remain metadata and cannot overwrite another file.

Original files are checked before and during copying. Source/data and tar output
are streamed with bounded chunks, current authorization, disk-reserve checks,
hashes and a hard technical byte ceiling. Publication links a fully synced
private artifact before the database can mark its historical receipt complete.
The worker's poll loop continues while the separate export consumer runs.
Failures remain in the existing durable readiness/operator-resolution path.

## API and owner UI

The additive contract fragment is
`docs/m0/contracts/customer-export.fragment.json`; Lead composes canonical and
generated OpenAPI with the other program changes.

| Operation | Behavior |
| --- | --- |
| `POST /customer/exports` | Expected `tenant_id`, format1 and original request key;202 receipt. |
| `GET /customer/exports?tenant_id=…` | At most20 receipts; presence-checked completed artifacts show `prepared`, not an unverified ready claim. |
| `GET /customer/exports/{id}?tenant_id=…` | Fresh owner check and full artifact checksum verification before `ready`. |
| `GET /customer/exports/{id}/download?tenant_id=…` | Private attachment, verified archive digest and current authorization before each bounded download chunk. |

The expected customer binds a delayed request to the original business choice;
the server still derives authority from the actual session and refuses a
mismatched selection. Original request keys are returned only to the authorized
owner for recovery. Worker, artifact and authentication tokens never appear in
public JSON.

Explicit full-archive verification and download use the same shared global,
customer and person export slots as preparation and ordinary reports. Their
database admission binds the expected customer and final fenced lease in one
transaction. They consume no second export unit: an accepted owner receipt
remains verifiable/downloadable at an exhausted purchased allowance. Listing
and non-ready receipt reads stay lightweight. Cancellation reaches the checksum
reader and file stream through the actual request signal; current owner checks
and slot renewal continue until the final byte or cancellation.

Settings links the primary owner to `/settings/customer-export`. Preparation is
a fixed-format confirmation action, with no editable fields: FX-06 retention is
not applicable. Only a non-sensitive original request key is retained in a
person/customer-scoped session namespace. Status, ordinary logout/retry,
verification, download and optional checksum details are explicit. No automatic
customer communication or billing action occurs.

## Availability and restore

The immutable completed database receipt is distinct from present file
availability. Listing does a bounded presence check; an explicit detail check
hashes one artifact. Missing, wrong-length or damaged files never produce a
current HTTP `ready` receipt or successful download. An unavailable response
keeps the original receipt, expected digest and business history. Restoring the
exact original bytes makes that same receipt verifiable again, without another
export request, quota unit or financial-history rewrite.

Recovery's coordinated encrypted inventory adds ready artifacts as
`kind=customer_export`, `version=attempts`, with exact bytes/hash and the immutable
`customer-exports/{tenant}/{receipt}/{token}/bundle.tar.gz` path. Recovery owns
that separate automation/restore proof. Its existing256MiB ciphertext-artifact
and768MiB set profile does **not** cover this worker's configurable2GiB ceiling.
The coherent larger streaming/profile/free-space integration remains open
engineering assigned to Recovery. Neither the2GiB ceiling nor this synthetic
test is a qualified production capacity or RPO/RTO claim. This gap must close
before declaring the combined release ready.

## Configuration and deployment

| Setting | Current engineering behavior |
| --- | --- |
| `PRIVATE_OBJECT_STORAGE_ROOT` | Existing absolute private root, shared by the web and worker; artifacts use its `customer-exports` subtree. |
| `BM_CUSTOMER_EXPORT_MAX_ARTIFACT_BYTES` | Optional exact integer, default2147483648; bounds staged payload and final artifact. The coordinated backup profile must accept the same ceiling plus envelope/aggregate overhead. |
| `CUSTOMER_EXPORT_MINIMUM_FREE_BYTES` | Optional exact integer, default268435456; retained free-space floor, with source staging/archive headroom checked before work. |

Only the existing local-private evidence/document provider is supported here.
An unavailable or unsupported provider cannot produce a completed export. The
worker image checks `tar` and `gzip` availability. Multiple replicas require the
same private storage with atomic link/fsync behavior; SQL coordination alone does
not make separate disks a shared store. Pricing and purchased entitlements are
not defined by these technical limits.

No destructive retention policy is invented. Receipts, attempts, snapshots,
originals and published artifacts are retained. Temporary staging folders alone
are removed after processing. Retention/offboarding policy approval and its
explicit configuration remain part of the wider customer-lifecycle program.

Database snapshot materialization capacity remains separate open SV-05
engineering (reserved migration257); the current filesystem cap is not a claim
that database staging is already bounded by that same cap. The generic quota
context-after-wait invariant is also tracked separately (reserved migration256).

Deploy the additive migration with the new web/worker code through the existing
workflow. A code rollback retains migration254 and all records; pause the new
consumer if necessary. Database corrections use a reviewed restore-forward
migration, never edits to applied migrations or deletion of original history.

## Verification

The frozen254 local PostgreSQL18.6/Node24.21.0/pnpm12.3.4 run passed5/5 real
database/worker cases and7/7 HTTP unit cases, including owned archive loss,
restoration and same-size damage availability assertions. Scoped database,
integrations, worker, web and explicit test type checks passed. Scoped ESLint
and `git diff --check` passed. These results do not claim hosted, staging,
browser, real-email or provider acceptance.

The separate lease-only/cancellation follow-up passed25/25 focused helper/HTTP
unit cases (2.87seconds) and5/5 real database/worker cases (5.19seconds). These
include shared busy admission, a canceled checksum reader, transfer cleanup and
unchanged usage at the allowance limit while a second customer keeps its slot.
Scoped ESLint and diff checks pass. Its coordinated type checks and hosted/
browser/staging acceptance remain pending; they are not inferred from those
focused results or the earlier254 checks.

The tests create two unrelated synthetic provisioned customers and a person
with different roles in both. They use actual local original files and extract
actual completed archives; assert every classified relation's row count/hash,
exact amounts above JavaScript's safe integer range, retained revision and
cancellation history, payroll content allowed to the primary owner, all file
versions and document bytes/checksums, original-key convergence, quota
completion/recovery and ordinary logout/resume. HTTP tests exercise actual
private artifact bytes with a synthetic session adapter; they do not represent
a real browser sign-in or live provider validation.

During unpublished development, ordinary probes caught an invalid lifecycle
fixture, a private test-helper import, an assumed primary key, a missing internal
RLS-predicate execution grant and a whole-row alias that conflicted with a
`source` column. Each was corrected before a passing worker/archive case. A
first-row ordering assertion was changed to scan the complete captured stream,
retaining both exact-value assertions. Failed probes are not counted as passes.
Only the disposable synthetic test database was recreated while iterating the
unpublished migration; deployed migrations and customer history were untouched.
The first scoped lint check found synchronous effect state updates in the new
client. Session-storage recovery now uses React's external-store subscription;
the corrected lint check passed without a rule exception.
