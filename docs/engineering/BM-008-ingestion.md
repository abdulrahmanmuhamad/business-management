# BM-008 private evidence / ingestion handoff

Status: operational evidence intake is implemented on the merged Foundation migrations 019–024. The development/test provider is synthetic local private storage, not a production storage selection. One post-merge Foundation projection gap remains for unknown-sensitivity `entry_attachment` upload contexts, described below.

## Implemented path

- `POST /api/v1/locations/{locationId}/evidence` parses the frozen `EvidenceIntake`, derives tenant/actor/support identity on the server, checks the current application policy, and invokes `startEvidenceIntake`. The Foundation command remains authoritative for active identity, tenant, location, action, field, support scope, declaration immutability, attribution, and idempotency.
- `PUT /api/v1/evidence/{evidenceId}/content` accepts only same-origin `application/octet-stream` with a bounded idempotency key. For an authorized operational evidence row it loads the immutable declaration, streams the request once through actual-byte validation into the local private adapter, and invokes `commitEvidenceContent`. Only the first immutable original is accepted; an exact replay converges through the original command parameters and any changed replay conflicts.
- The application maps inaccessible/authorization failures to indistinguishable `404`, validation to `400`/`422`, idempotency/version/state conflicts to `409`, and storage or unknown database outcomes to `503`. SQL text, foreign IDs, storage paths/keys, provider internals, lease capabilities, and database details are not serialized.
- `GET /api/v1/evidence/{evidenceId}` returns only the frozen safe metadata projection. `GET /download` proxies a clean current object, verifies stored size/digest before returning it, applies private/no-store and attachment/nosniff headers, and refreshes policy plus authoritative head state before every emitted chunk.

## Storage and compensation

The local development/test adapter uses canonical `tenants/{tenant}/evidence/{evidence}/versions/{version}/original` keys only. Filenames never form paths. It streams to a mode-0600 temporary sibling, enforces the 20 MiB bound, calculates actual SHA-256 and exact size, fsyncs, and atomically hard-links without replacement. Reads remain private streams; there is no URL or delete API and no durability/backup claim.

There is no object/PostgreSQL transaction claim:

1. A validation or storage failure before immutable publication creates no evidence version.
2. A published object followed by a successful Foundation commit creates one version, head advance, operation, audit, v2 outbox delivery, and verification path atomically in PostgreSQL.
3. If the commit fails or its outcome is unknown, the private object is retained and the route best-effort records its bounded canonical identity with `recordEvidenceReconciliationMarker`. It is never represented as clean evidence.
4. An identical retry reuses the immutable object and converges through Foundation command idempotency. Different bytes cannot overwrite the key.

## Verification worker

The enabled worker requires an absolute `PRIVATE_OBJECT_STORAGE_ROOT`. Its normal mediated poll performs the Foundation delivery/enqueue passes, claims fixed evidence verification work, validates only the Foundation-supplied canonical object identity, streams the private original through an independent size/digest/type inspection, and uses only the fixed success/failure settlement APIs.

New ingress remains `internal.evidence.verify.v2`; the Foundation converts the canonical string version to its compatibility v1 job internally. The application neither constructs internal verification events nor consumes caller-selected tenant, handler, service, capability, path, or bytes from a payload. Migration 024 remains the sole owner of same-operation malformed-event recovery. Missing/integrity-mismatched data is rejected by Foundation settlement; type ambiguity remains quarantined/needs-attention; transient provider/stream failures use retryable failure settlement. No OCR, parser, extraction, or future operation behavior is present.

## Authorization and milestone boundaries

Owner and partner paths rely on their effective Foundation evidence grants. A manager needs an exact active location evidence grant. READ_ONLY support can perform only granted reads; FULL support requires exact tenant/location/action/field scope. Expired/revoked support and platform-admin identity alone deny. Employees remain fail-closed because BM-009 has not supplied a schedule/responsibility authority; no shift responsibility is inferred.

SHA-256 plus exact size is tenant-local duplicate-candidate information only. Same bytes remain distinct logical evidence with distinct per-tenant/per-evidence physical keys. There is no cross-tenant checksum oracle or shared object.

## Post-merge Foundation request

Migration 019 deliberately makes `entry_attachment` sensitivity `unknown`, and `bm.evidence_action_authorized(..., 'view', ...)` deliberately denies unknown sensitivity. The only application `SELECT` policies for `bm.evidence_objects` and `bm.evidence_intake_declarations` are view-based. Consequently, even an owner who has just successfully created an `entry_attachment` cannot load its immutable declaration for the pre-storage upload check. The same limitation affects a legitimate create-only evidence grant that does not also include view. Application code cannot safely bypass FORCE RLS or publish bytes before resolving authoritative evidence location/declaration scope.

Foundation should add a least-privilege, SECURITY DEFINER database-package command such as `getEvidenceUploadContext(evidenceId)` with these exact semantics:

- derive tenant, actor, and support grant from the mediated transaction;
- lock/read the named evidence plus immutable intake declaration without granting table access;
- require current active identity and exact `evidence/create/evidence` authority for the evidence location and sensitivity, including FULL support rules; READ_ONLY support must deny;
- return only evidence ID, location ID, metadata version, current object version/status, purpose, declared filename/media type/exact size/SHA-256, and the next allowed object version;
- return inaccessible and unauthorized IDs identically, expose no storage identity or private original, and retain employee fail-closed behavior;
- provide a stable command/replay boundary sufficient to prevent authorization changes between context resolution and publication from becoming anything more than a bounded private reconciliation marker.

Until that reviewed primitive exists, operational `pos_report`/`pnc_report` owner/partner/authorized-manager/FULL-support paths are acceptance-tested, while unknown-sensitivity `entry_attachment` and create-only-without-view upload stop before byte consumption with inaccessible-object behavior. No migration or public contract was changed in BM-008.
