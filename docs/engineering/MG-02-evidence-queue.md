# MG-02 evidence storage and durable queue handoff

Status: implemented on `codex/mg-02-evidence-queue`. This document defines only the Foundation-owned persistence, private-storage boundary, and durable-job mechanics required before BM-008. It does not define an upload/download API, ingestion command, parser, OCR flow, provider integration, UI, schedule, or operational workflow.

## Evidence metadata

`bm.evidence_objects` is the mutable logical record. It owns the tenant, optional tenant-consistent location, frozen M0 purpose/source/sensitivity values, lifecycle state, current immutable version pointer, creating actor, optimistic metadata version, and retention/archive/legal-hold metadata. Identity, ownership, location, provenance, and sensitivity are immutable; a metadata update must advance `version` by exactly one.

`bm.evidence_object_versions` is the immutable original-object record. It retains the original filename, declared media type, exact byte size, canonical lower-case SHA-256 digest, provider name, opaque private storage key, optional provider object version, creator, and timestamp. Content is not stored in PostgreSQL. Each logical evidence object may have immutable versions without treating a repeated binary as the same business record.

The frozen lifecycle values are `awaiting_content`, `quarantined`, `clean`, and `rejected`. Only `awaiting_content` may omit a current object version. Quarantine is an explicit durable state; ambiguous or invalid future input can remain there without a guessed interpretation. Retention fields reuse the existing retention-record identity and retain policy version, archive time, actual archive time, and legal hold.

Constraints limit filenames, identifiers, content types, metadata, payloads, sizes, states, attempts, and timestamps. Original filenames cannot contain path separators, traversal segments, or control characters. Accepted media types are the frozen PDF/JPEG/PNG/CSV set, and object size is 1 byte through 20 MiB. A declared content type is metadata only and must not be trusted by BM-008 as proof of file format.

## Private object boundary

`@bm/integrations` exposes a provider-independent `PrivateObjectStorage` stream contract. It can put or open private bytes using opaque provider references; it has no public-URL, unauthenticated-download, or delete surface. Storage keys are derived only from canonical tenant/evidence UUIDs and a positive object version:

```text
tenants/<tenant-id>/evidence/<evidence-id>/versions/<version>/original
```

Callers cannot inject filenames or arbitrary paths into a key. The helpers calculate SHA-256 from the actual byte sequence, return canonical lower-case hexadecimal digests, and preserve byte size as `bigint`. No production provider or durability claim is included. A future stream must authenticate and authorize access before opening an object.

## Tenant security and duplicate detection

Every new business table has `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY`. Policies require the existing transaction-local tenant context and also require no active support-grant context. Runtime grants remain non-owner and non-`BYPASSRLS`; there is no support or migration-owner bypass available to application code. Optional locations use composite tenant/location foreign keys.

The checksum lookup index begins with tenant ID, SHA-256, and byte size. It supports a tenant-local duplicate candidate query but is deliberately non-unique: a re-upload can be separate logical evidence or another immutable version. There is no cross-tenant lookup, object sharing, uniqueness conflict, or observable dedup result. BM-008 must still authorize the request, validate actual bytes, and decide its business-level duplicate policy.

## Durable job model

`bm.durable_jobs` retains tenant and optional location ownership, source outbox identity, consumer/dedup identities, versioned internal job/handler names, bounded JSON payload, optional evidence/version reference, lifecycle, attempt limit and count, availability, lease token/owner/expiry, completion/failure/quarantine fields, bounded error detail, optimistic row version, and timestamps.

The state machine is:

```text
pending or retryable -> running -> succeeded
                              \-> retryable -> running
                              \-> quarantined
expired running      -> running under a new lease, or quarantined at max attempts
```

Database constraints correlate every state with its required fields. The mutation trigger permits only those transitions, makes ownership/source/handler/payload/max-attempt fields immutable, and requires every job update to advance the row version exactly once. Attempts are capped from 1 through 10. Failure backoff is 1, 2, 4, and so on, capped at 60 seconds.

`bm.job_enqueue_receipts` provides the immutable outbox-delivery-to-job link. `bm.job_attempts` records each claimed lease and its eventual `succeeded`, `retryable`, `quarantined`, or `lease_expired` outcome. Both are tenant scoped, forced-RLS, append-only to runtime roles, and protected against ownership changes.

## Outbox, claims, and crash safety

The internal enqueuer locks an existing outbox delivery, validates the versioned internal event payload against the authoritative current evidence row, inserts or reuses a tenant-local deduplicated job, records a receipt and the existing consumer effect, and marks the delivery processed in one transaction. A crash before commit changes nothing. A crash after commit leaves both the durable job and its receipt. Duplicate deliveries receive receipts but converge on the same job. Unsupported or malformed internal events are quarantined through the existing delivery lifecycle and cannot select an arbitrary job type or handler.

Claiming uses a tenant transaction and `FOR UPDATE SKIP LOCKED`. It commits a lease and a running attempt before handler execution, so an abandoned lease remains observable and reclaimable. Reclaim closes the abandoned attempt as `lease_expired`; reaching the maximum becomes terminal quarantine. The execution transaction revalidates tenant, job identity, handler, payload, attempt, lease token, service identity, and lease expiry.

The synthetic `internal.evidence.noop.v1` handler is infrastructure-only. It runs under a savepoint. Failed work is rolled back before durable retry/quarantine state is written. Success, attempt completion, and the existing deduplicated consumer effect commit together. A stale claimant cannot complete a renewed lease. Operational at-least-once execution is therefore compatible with idempotent authoritative effects.

Business actor identity remains on evidence/audit/outbox records. Lease ownership is a separate bounded worker service identity; a support grant never confers worker authority. All queue access requires an explicit tenant transaction, and commit/rollback pool-reuse tests prove that tenant settings do not leak.

## Indexes

- `evidence_object_versions_checksum_idx`: tenant-local checksum and size candidate lookup, followed by stable evidence/version identity.
- `evidence_objects_location_created_idx`: authorized tenant/location browsing ordered by creation time.
- `durable_jobs_available_idx`: tenant/status/availability ordering for pending and retryable claim scans.
- `durable_jobs_expired_lease_idx`: tenant/lease-expiry ordering for abandoned running work.
- `durable_jobs_evidence_idx`: tenant/evidence/version job history lookup.
- Unique source-event/consumer and tenant/consumer/dedup constraints: replay convergence without cross-tenant coupling.
- Unique enqueue-receipt delivery identity and attempt-number identity: one durable linkage per delivery and one row per job attempt.

No parser-field or speculative workflow indexes were added.

## Migration and rollback

Migrations are forward-only:

1. `012_evidence_metadata.sql`
2. `013_durable_jobs.sql`
3. `014_evidence_storage_key_constraint.sql`

Migration 014 replaces only the storage-key character check introduced by 012. PostgreSQL rejects the original large bounded repetition in its regular-expression engine, while a separate length constraint already supplies the bound. The correction is forward-only because the locally applied 012 checksum must not be rewritten. Clean 001-to-latest, exact valid 001-011 upgrade without reset, unchanged replay, and source-byte preservation are tested.

A deployed rollback requires stopping new evidence/job writers and applying a reviewed compensating forward migration. Do not edit migration history, drop evidence/queue rows, expose stored objects, or run an old worker against a schema whose job invariants it does not understand.

## BM-008 handoff

BM-008 may build authorization-mediated original-byte ingestion and streaming on these primitives. It must create evidence, audit, outbox event, and delivery atomically; write and verify actual private bytes; use tenant-local SHA-256/size candidates without collapsing logical records; map only reviewed versioned internal events to fixed handlers; preserve quarantine; and make every authoritative downstream effect idempotent.

BM-008 still owns its public API and Lead-owned contract changes, content sniffing/validation, provider adapter selection, object/database compensation policy, parser/OCR routing, user-visible error policy, and business semantics. None of those were started by MG-02.
