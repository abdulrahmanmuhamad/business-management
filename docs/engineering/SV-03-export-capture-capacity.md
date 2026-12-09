# Complete customer export capture capacity

Migration257 bounds logical database materialization before each row is
inserted. The fixed table/column registry is the projection; excluded fields
never enter the captured JSON. Exact PostgreSQL numeric conversion and stable
snapshot ordering remain unchanged. Immutable original-file payload bytes are
counted first, then each actual UTF-8 NDJSON row consumes the remaining budget.
Exceeding the configured ceiling rolls back the whole capture, including any
already staged prefix. No financial history or previously captured attempt is
deleted or rewritten.

The worker sends its existing `BM_CUSTOMER_EXPORT_MAX_ARTIFACT_BYTES` ceiling to
the narrow three-argument capture RPC. The two-argument RPC remains supported
with the existing2147483648-byte default. New committed captures record
`maximum_bytes` in the attempt and `maximum_payload_bytes` in the manifest.
Historical or rolled-back captures keep NULL rather than an invented measured
limit. Completion verifies any supplied limit against the captured attempt;
older manifests may omit this additive metadata.

The logical limit counts table text plus original-file bytes. It is not a claim
that PostgreSQL tuple/index/WAL overhead equals that number, nor a measured
production scale claim. Database free space, retained attempts, coordinated
backup aggregate capacity and load qualification remain operational checks.
The existing worker also bounds filesystem staging and final archive bytes,
leaving its configured free-space floor. Over-cap captures report the existing
`CAPACITY_UNAVAILABLE` state and preserve the original owner receipt.

Resuming a failed or authorization-lost receipt now takes the same tenant queue
admission mutex as a new request. Three queued/preparing requests produce a
temporary busy refusal; the original receipt and its original allowance unit
remain unchanged. After a slot frees, the same key resumes without recharging.
Shared heavy-work leases continue to allow one customer slot and two globally.

The ordinary synthetic matrix extends complete two-customer archive checks
with an observed staging-byte counter, whole-transaction rollback, a configured
worker refusal before artifact creation and a busy/resumable original receipt.
Only fixture polling time is advanced for ordinary logout cleanup. Corrected
pinned PostgreSQL18.6/Node24.21.0/pnpm12.3.4 validation passed9/9 real integration
cases (9.73seconds), including the old RPC and all complete-archive checks.
Scoped ESLint and diff checks pass. TypeScript, hosted/default build, browser
and staging gates remain pending with this source.

The first run passed4/9; private metadata assertions incorrectly used the queue
executor and failed as that role should. Incomplete fixture cleanup then caused
later busy refusals. Fixed, scoped fixture reads/poll-time adjustment now use
the existing migration/bootstrap owner. Production ACLs and application SQL
were not widened or changed to accommodate those failed assertions. That first
run is retained as failed evidence and is not counted as a pass.

Apply the additive migration before the new worker through the existing
deployment process. Retain257 and all records during an application revert;
build the compatible revert candidate with the retained migration inventory.
Do not downgrade the database or edit applied migrations. Later fixes use a
reviewed restore-forward migration.
