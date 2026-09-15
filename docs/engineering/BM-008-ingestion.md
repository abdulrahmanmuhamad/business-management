# BM-008 private evidence / ingestion handoff

Status: final BM-008 application integration is complete on Foundation merge
`593e2823c63fe8d15d1408151ffda33c02b1e8e7` and migrations 001–026. The
development/test provider remains synthetic local private storage, not a
production storage selection. BM-009 employee schedule/responsibility authority
has not started.

## Implemented path

- `POST /api/v1/locations/{locationId}/evidence` parses the frozen `EvidenceIntake`, derives tenant/actor/support identity on the server, checks the current application policy, and invokes `startEvidenceIntake`. The Foundation command remains authoritative for active identity, tenant, location, action, field, support scope, declaration immutability, attribution, and idempotency.
- `PUT /api/v1/evidence/{evidenceId}/content` accepts only same-origin `application/octet-stream` with a bounded idempotency key. It prepares the upload through `getEvidenceUploadContext` using the authenticated Better Auth session ID, the server-resolved optional support grant, and the route evidence UUID. It then streams the request once through actual-byte validation into the local private adapter and invokes `commitEvidenceContent`. Only the first immutable original is accepted; an exact replay converges through the original command parameters and any changed replay conflicts.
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

## Final authenticated upload-context integration

The obsolete upload preparation path—`loadAuthorizedEvidenceRecord` followed by
an application `evidenceLocationActionAllowed(..., "create")` check—has been
removed only from the content PUT route. Ordinary metadata/download reads still
use view authorization and sensitivity checks.

The route now calls exactly:

```ts
getEvidenceUploadContext(policyPool(), {
  sessionId: current.session.session.id,
  supportGrantId: current.policy.supportGrantId, // omitted when absent
  evidenceId
})
```

`tenantId` and `actorId` are not supplied. The session ID is obtained from the
server-side Better Auth result and cannot be selected through the request body,
query, headers, or route parameters. A single active membership selected by the
server policy resolver is persisted into the same session with a guarded
ID/user/null-selection update; concurrent identical server renders converge,
while deletion or a different tenant/support selection fails closed. Explicit
multi-tenant and support selections continue through their existing server
routes.

The exact eight returned fields are mapped without reconstruction:

- `metadataVersion` → first-upload expected evidence version;
- `currentObjectVersion` and `nextObjectVersion` → replay-only versus first-upload object boundary;
- `purpose`, `originalFilename`, `declaredMediaType`, `declaredByteSize`, and `declaredChecksumSha256` → the existing streamed inspector/private write.

Canonical storage-key tenant/evidence inputs continue to come from the already
authenticated policy context and validated route ID. Replay lookup, immutable
private publication, Foundation commit checks, bounded reconciliation markers,
verification worker, download authorization, and input validation are unchanged.

The application browser test proves the same `entry_attachment` remains denied
through ordinary metadata view before content, succeeds through create-authorized
upload context, and verifies to lifecycle `clean` while sensitivity remains
`unknown`. It also proves foreign/random actor, tenant, session, and support query
or header values are inert and that a real second-tenant owner cannot use them to
upload the valid foreign evidence ID. Foundation tests retain the complete
owner/partner/manager/employee/admin/support, session/membership revocation,
replay, corruption, legacy-signature, GUC-substitution, and ACL matrix.

No migration, public OpenAPI/schema/event/example, OCR/POS/PNC extraction,
scheduling, operations module, production provider, push, merge, or deployment
was added by this integration.
