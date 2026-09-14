# BM-008 Foundation request

Status: blocking request. BM-008 did not change `packages/database/**` or migrations 001–018.

## Verified blockers

The merged MG-02 boundary correctly fails closed, but it does not yet expose the reviewed commands needed to complete ingestion:

1. `evidence_objects` requires `awaiting_content` exactly when `current_object_version` is null, while migration 015 rejects every lifecycle change with SQLSTATE `42501`. There is no reviewed command that can insert an immutable version, advance the current head, and transition to `quarantined`, `clean`, or `rejected`.
2. `EvidenceIntake` declares filename, media type, byte size, and SHA-256 before bytes exist. Those values have no immutable authoritative persistence location until `evidence_object_versions` is inserted, so an intake row cannot later verify the upload declaration.
3. MG-02 evidence RLS deliberately denies every support context, including an active, exact-location `READ_ONLY` or `FULL` grant. The frozen evidence API requires approved support access to work and be rechecked at fetch/stream time.
4. The BM-007 permission feature domain has no `evidence` feature. A manager-with-evidence-permission cannot be represented without misusing an unrelated feature.
5. The only registered evidence job is infrastructure-only `internal.evidence.noop.v1`; worker settlement can write only its synthetic consumer effect. It cannot record actual object verification or an evidence lifecycle result.
6. The frozen upload response returns an operation ID and `/operations/{operationId}` is the status authority, but no authorized operation projection/persistence primitive exists.

The focused PostgreSQL test `tests/integration/bm008-ingestion-foundation.test.ts` demonstrates items 1 and 2 against migrations 001–018. Existing MG-02 tests demonstrate item 3.

## Requested forward migration and command surface

Foundation should add a reviewed forward migration (do not edit 001–018) and database-package commands with these semantics:

- Persist an immutable intake declaration keyed by `(tenant_id, evidence_id)` containing original filename metadata, declared media type, declared byte size, declared lower-case SHA-256, creating actor, and creation time. Tenant/evidence/actor/location consistency must be database-enforced. Runtime update/delete must be denied.
- Add fixed `evidence` permission feature support for explicit manager grants and database-authoritative support evaluation. Evidence RLS must accept only a current active identity plus either current ordinary authority or an active support grant whose database-time window, exact location, action, feature, fields, and mode allow the statement. `READ_ONLY` must remain transaction read-only. Platform-admin status alone must remain insufficient.
- Add `start_evidence_intake` application command semantics: derive tenant/actor from the mediated context; validate current location authority; insert `evidence_objects` in `awaiting_content`; insert the immutable declaration and audit; reserve/complete command idempotency atomically; and emit only a Lead-approved event if intake creation requires one. Do not misuse `evidence.accepted.v1` for a content-less slot.
- Add a content-acceptance command that locks the evidence and declaration, checks expected metadata version and command idempotency, compares actual byte size/SHA-256, validates the canonical tenant/evidence/version storage key, inserts exactly one immutable `evidence_object_versions` row, advances the head only forward, sets the reviewed lifecycle result, writes audit, writes the fixed internal outbox event and delivery, and creates an authorized async operation in one transaction. Identical retry must converge; changed payload/bytes or an occupied version must conflict without replacement.
- Preserve distinct logical evidence for same-tenant duplicate candidates. Expose only an authorization-mediated tenant-local `(sha256, byte_size)` candidate query to the command; never return a cross-tenant existence signal and never share physical objects across tenants.
- Register a fixed internal `internal.evidence.verify.v1` event/job with a closed payload of evidence ID and object version. Queue claim must return only the database-derived immutable object identity and bounded integrity/type metadata required by the fixed handler; no table ACL, caller-selected tenant/type/handler, raw bytes, storage credential, or generic lifecycle state.
- Add fixed success/failure settlement commands. Settlement must re-lock/revalidate the authoritative evidence head and lease, atomically record an idempotent verification effect, attempt outcome, job/operation outcome, reviewed lifecycle result, audit, and the frozen public `evidence.accepted.v1` event when applicable. A missing/hash-mismatched object must never yield `clean`. Declared/actual type mismatch remains `quarantined`; unsupported/malformed request bytes are rejected before canonical publication.
- Add tenant-scoped async-operation persistence and an authorization-mediated projection for `/operations/{operationId}`. It must recheck the original actor or current permitted management/support scope and result-resource authorization at every read.
- Add an orphan-reconciliation marker or authorized inventory command sufficient to compare immutable canonical object identities with committed version rows. It must detect safe private orphans after post-storage DB failure without introducing runtime deletion.

All commands must retain actual actor attribution, bounded metadata only, exact idempotency request hashes, optimistic conflicts, FORCE RLS, immutable audit/outbox history, and existing worker capability confidentiality. Add clean-replay and representative upgrade tests from 001–018.

## Separate dependency, not a Foundation shortcut

BM-009 must later supply the frozen published/temporary assignment and responsible-report context for employee evidence submission. BM-008 denies employee start/upload while that context is `not_evaluated`; this request does not authorize starting scheduling work.
