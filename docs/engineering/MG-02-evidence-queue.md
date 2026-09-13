# MG-02 evidence storage and durable queue handoff

Status: implemented on `codex/mg-02-evidence-queue`. This document defines only the Foundation-owned persistence, private-storage boundary, and durable-job mechanics required before BM-008. It does not define an upload/download API, ingestion command, parser, OCR flow, provider integration, UI, schedule, or operational workflow.

## Evidence metadata

`bm.evidence_objects` is the mutable logical record. It owns the tenant, optional tenant-consistent location, frozen M0 purpose/source/sensitivity values, lifecycle state, current immutable version pointer, creating actor, optimistic metadata version, and retention/archive/legal-hold metadata. Identity, ownership, location, provenance, and sensitivity are immutable; a metadata update must advance `version` by exactly one. The current head may remain unchanged or advance to an existing version of the same object, but it may never become null after selection or move backward. Generic lifecycle mutation now fails closed; BM-008 must introduce any reviewed transition command later.

`bm.evidence_object_versions` is the immutable original-object record. It retains the original filename, declared media type, exact byte size, canonical lower-case SHA-256 digest, provider name, opaque private storage key, optional provider object version, creator, and timestamp. Content is not stored in PostgreSQL. Each logical evidence object may have immutable versions without treating a repeated binary as the same business record.

The frozen lifecycle values are `awaiting_content`, `quarantined`, `clean`, and `rejected`. Only `awaiting_content` may omit a current object version. Quarantine is an explicit durable state; ambiguous or invalid future input can remain there without a guessed interpretation. Retention fields reuse the existing retention-record identity and retain policy version, archive time, actual archive time, and legal hold.

Constraints limit filenames, identifiers, content types, metadata, payloads, sizes, states, attempts, and timestamps. Original filenames cannot contain path separators, traversal segments, or control characters. Accepted media types are the frozen PDF/JPEG/PNG/CSV set, and object size is 1 byte through 20 MiB. A declared content type is metadata only and must not be trusted by BM-008 as proof of file format.

## Private object boundary

`@bm/integrations` exposes a provider-independent `PrivateObjectStorage` stream contract. It can put or open private bytes using opaque provider references; it has no public-URL, unauthenticated-download, or delete surface. Storage keys are derived only from canonical tenant/evidence UUIDs and a positive object version:

```text
tenants/<tenant-id>/evidence/<evidence-id>/versions/<version>/original
```

Callers cannot inject filenames or arbitrary paths into a key. PostgreSQL requires the exact key derived from the row's canonical tenant/evidence/version identity and globally prevents the same provider/key pair from being referenced twice. The validating storage wrapper parses and rechecks that identity immediately before every adapter `put` and `open`; the raw adapter type is not exported. Traversal, encoded traversal, absolute paths, Windows drive paths, control characters, leading-zero versions, and identity mismatches fail before provider access. The helpers calculate SHA-256 from the actual byte sequence, return canonical lower-case hexadecimal digests, and preserve byte size as `bigint`. No production provider or durability claim is included. A future stream must authenticate and authorize access before opening an object.

## Tenant security and duplicate detection

Every new business table has `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY`. Evidence policies no longer trust the tenant GUC alone: the current actor must be an active identity with an active membership, and must be an owner/partner or have a current active assignment for the row's location. Platform-administrator status does not grant evidence access, and any support-grant context explicitly denies it. The business-facing transaction boundary performs a current membership check before evidence work and row policies recheck authority on each statement. The low-level policy transaction remains internal plumbing for BM-007 operations and is no longer exported from the database package's public entry point; it is not an evidence authorization primitive.

Background work is structurally separate. `bm_worker` is a NOLOGIN role with zero privileges on every `bm` table and sequence. It can execute only seven fixed-purpose queue commands. A separate `bm_queue_executor` NOLOGIN/NOINHERIT role owns those SECURITY DEFINER commands and has only their required table privileges; its temporary schema CREATE grant is revoked at the end of migration 017. Neither application nor worker runtime can assume it. Dedicated worker login credentials may assume only `bm_worker`; business runtime credentials may assume only `bm_app`.

Worker tenant and service GUCs are not authority. The commands require `SET LOCAL ROLE bm_worker`, reject actor/support context, authenticate the immutable `session_user`, lock the next eligible global row, and derive tenant, location, event/job type, payload, and claimant principal from the database. A caller-supplied `app.tenant_id` or `app.worker_service` is ignored. The business runtime also cannot browse or settle a delivery directly: it retains only delivery INSERT for the production enqueue path, while base-table SELECT/UPDATE and consumer-effect INSERT are revoked. No production application caller reads delivery rows, so no safe read projection is exposed. Optional locations continue to use composite tenant/location foreign keys.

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

Database constraints correlate every state with its required fields. The mutation trigger permits only those transitions, makes ownership/source/handler/payload/max-attempt fields immutable, and requires every job update to advance the row version exactly once. The registered `internal.evidence.noop.v1` type has a closed database constraint and TypeScript validator containing exactly `evidence_id` and `evidence_object_version`, both equal to the authoritative job columns. Application and worker runtimes have no direct job/receipt/attempt privileges. Dispatch uses a fixed type/version registry whose validator and handler cannot be selected by payload. Attempts are capped from 1 through 10. Failure backoff is 1, 2, 4, and so on, capped at 60 seconds.

`bm.job_enqueue_receipts` provides the immutable outbox-delivery-to-job link. `bm.job_attempts` records each claimed lease and its eventual `succeeded`, `retryable`, `quarantined`, or `lease_expired` outcome. Both are tenant scoped, forced-RLS, append-only to runtime roles, and protected against ownership changes.

## Outbox, claims, and crash safety

`queue_enqueue_next_evidence_noop()` selects the next eligible delivery globally, derives its tenant, validates the versioned event payload against the authoritative current evidence row, inserts or reuses a tenant-local deduplicated job, records a receipt and exact consumer effect, and marks the delivery processed in one transaction. It accepts no event or tenant selector. A crash before commit changes nothing. A crash after commit leaves both the durable job and its receipt. Duplicate delivery replay converges on the same job. Unsupported or malformed internal events are quarantined inside the command and cannot select an arbitrary job type or handler.

`queue_claim_next_evidence_noop_job(lease_seconds)` uses `FOR UPDATE SKIP LOCKED` and atomically selects eligible work across tenants, reclaims an expired attempt when applicable, increments version/attempt count, creates exactly one new attempt, and returns the authoritative tenant plus a database-generated UUID capability. The worker has no SELECT privilege on the job or attempt tables, so another session cannot discover the token or stored claimant. Reclaim closes the abandoned attempt as `lease_expired`; reaching the maximum becomes terminal quarantine. Settlement locates the row by job ID and globally unique capability, then re-derives tenant, type, payload, principal, version, attempt, and half-open database-time expiry. If expiry occurs during the handler or command, the transaction rolls back its effect and partial settlement.

The synthetic `internal.evidence.noop.v1` handler is infrastructure-only. It runs under a savepoint. Failed work is rolled back before `queue_settle_evidence_noop_failure` derives retryable versus quarantined state from the stored job type/payload and attempt limit. The caller cannot choose a terminal state or error code. `queue_settle_evidence_noop_success` validates and commits the fixed idempotent consumer effect, attempt completion, and job completion together. None of these routines accepts a tenant, service, table/schema name, handler, or arbitrary resulting state. A stale claimant cannot complete a renewed lease.

Foundation outbox work uses the same boundary. Claim returns an opaque delivery capability and DB-derived tenant; success inserts or verifies the exact fixed effect and marks processed; failure derives retry/quarantine/backoff from the stored event and attempt count. Delivery failure evidence is retained after later success. Capabilities are bearer credentials scoped to the authenticated worker principal: a second session cannot read or feasibly guess one, while a deliberately copied still-valid token can settle for the same database principal. Logs, readiness responses, errors, and ordinary business/worker table reads never expose tokens; the application and worker roles have no delivery-row SELECT privilege.

## Indexes

- `evidence_object_versions_checksum_idx`: tenant-local checksum and size candidate lookup, followed by stable evidence/version identity.
- `evidence_objects_location_created_idx`: authorized tenant/location browsing ordered by creation time.
- `durable_jobs_available_idx`: tenant/status/availability ordering for pending and retryable claim scans.
- `durable_jobs_expired_lease_idx`: tenant/lease-expiry ordering for abandoned running work.
- `durable_jobs_evidence_idx`: tenant/evidence/version job history lookup.
- Unique source-event/consumer and tenant/consumer/dedup constraints: replay convergence without cross-tenant coupling.
- Unique enqueue-receipt delivery identity and attempt-number identity: one durable linkage per delivery and one row per job attempt.
- Global partial uniqueness for active delivery/job UUID capabilities: one live row per opaque token.

No parser-field or speculative workflow indexes were added.

## Migration and rollback

Migrations are forward-only:

1. `012_evidence_metadata.sql`
2. `013_durable_jobs.sql`
3. `014_evidence_storage_key_constraint.sql`
4. `015_mg02_security_remediation.sql`
5. `016_worker_queue_command_boundary.sql`
6. `017_worker_capability_authority.sql`
7. `018_app_delivery_capability_confidentiality.sql`

Migration 014 replaces only the storage-key character check introduced by 012. Migration 015 introduces database-authoritative evidence actor checks, physical-key uniqueness, the closed registered-job payload, and lifecycle guards. Migration 016 first mediates durable queue mutation. Migration 017 replaces its mutable tenant/service authority with authenticated-principal capabilities, removes every worker table policy and ACL, replaces permissive outbox policies with explicit app/executor policies, revokes app delivery UPDATE/effect INSERT, mediates foundation and enqueue transitions, and gives active tokens global partial uniqueness. Migration 018 revokes table-wide and existing column-level delivery SELECT from `bm_app` and PUBLIC without changing data, RLS, commands, or the application enqueue INSERT. Clean 001-to-018, exact representative 001-to-017 upgrade without reset, unchanged replay/checksum enforcement, invalid upgrade rejection, row/state/history/capability preservation, and source-byte preservation for 001-017 are tested.

A deployed rollback requires stopping new evidence/job writers and applying a reviewed compensating forward migration. Do not edit migration history, drop evidence/queue rows, expose stored objects, or run an old worker against a schema whose job invariants it does not understand.

## BM-008 handoff

BM-008 may build authorization-mediated original-byte ingestion and streaming on these primitives. It must create evidence, audit, outbox event, and delivery atomically; write and verify actual private bytes; use tenant-local SHA-256/size candidates without collapsing logical records; map only reviewed versioned internal events to fixed handlers; preserve quarantine; and make every authoritative downstream effect idempotent.

BM-008 still owns its public API and Lead-owned contract changes, content sniffing/validation, provider adapter selection, object/database compensation policy, parser/OCR routing, user-visible error policy, and business semantics. None of those were started by MG-02.
