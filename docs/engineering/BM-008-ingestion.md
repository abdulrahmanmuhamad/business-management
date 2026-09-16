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

## Robust format-validation remediation

`BM008-FINAL-01`, `BM008-FINAL-02`, and `BM008-FINAL-03` are remediated by one asynchronous
`EvidenceContentInspector` used unchanged by content PUT ingress and the
independent stored-object worker. The old prefix/tail decision is no longer an
integrity decision. A recognized PDF/JPEG/PNG signature selects a bounded real
parser/decoder; supported-looking bytes that fail structure produce the existing
`MALFORMED_CONTENT` category. Other valid UTF-8/control-safe bytes retain the
existing CSV behavior. Declared MIME remains advisory: valid detected bytes can
produce the existing mismatch quarantine, but a declaration cannot rescue
structurally invalid content.

The request continues to stream into the local provider's mode-0600 sibling
temporary file. Binary parser candidates are also retained in chunk form up to
the existing 20 MiB compressed-input ceiling because the selected parsers need
whole-file random access. Validation is awaited before the body iterator reports
end-of-stream, so an error makes the adapter close and unlink the temporary file
before its atomic hard-link publication. CSV retains streaming UTF-8 validation
without a whole-body parser buffer. The worker repeats the same validator over
private stored bytes; it still requires independent digest, exact size, and
detected type before Foundation success settlement. Supported-looking bytes
that fail structural validation never call that success command: they use the
fixed Foundation failure settlement with a normalized message, follow its
three-attempt retry policy, and terminate with the durable job quarantined and
the operation failed.

- PDF: the final `startxref`/`%%EOF` structure and bounded target are checked;
  classic xref entries must resolve to the declared indirect object/generation,
  while PDF 1.5 cross-reference streams remain supported. PDF.js then opens the
  document with error-stop behavior and resolves the catalog plus first/last
  page tree without rendering or extracting content. Repairable missing/bogus
  xref, missing root/trailer, invalid/out-of-range `startxref`, truncation, and
  marker-wrapped random data fail.
- JPEG: a linear, allocation-bounded structural preflight walks only real marker
  boundaries from SOI through terminal EOI. It skips length-delimited APP/COM,
  table, and metadata payloads; accepts only jpeg-js-supported SOF0/SOF1/SOF2;
  validates one 8-bit frame's dimensions, unique component identifiers, sampling
  factors, and table selectors; and requires every SOS header to have the exact
  component-derived length and reference only active-frame components. Entropy
  walking treats `FF 00` as byte-stuffed scan data, accepts `FF D0`–`FF D7`
  restart markers without counting them as payload, handles repeated `FF` marker
  fill, and permits multiple progressive scans. At least one scan must contain
  entropy bytes before a final, no-trailing-data EOI. The non-tolerant jpeg-js
  decode remains mandatory after preflight, and decoded dimensions must equal
  the parsed SOF dimensions. Decoder allocation is limited to 128 MiB, each axis
  to 8,192, and total pixels to 16,000,000.
- PNG: a bounded chunk envelope requires one first-position 13-byte IHDR,
  legal IHDR fields, consecutive IDAT data, exact boundaries, one terminal IEND,
  and no unknown critical chunks. `node:zlib` inflates the complete IDAT stream
  with an exact non-interlaced/Adam7 scanline-size check and a 128 MiB output cap.
  pngjs then verifies every chunk CRC and performs the actual pixel decode.
  Dimensions use the same 8,192-axis/16,000,000-pixel ceiling.

Parser/decompressor failures are reduced to bounded format categories. API
clients receive only the frozen 422 response; dependency errors, versions,
staging/storage paths, stacks, and raw bytes are not exposed or logged by this
path. A malformed object placed into controlled private storage with matching
authoritative SHA-256 and size follows the existing Foundation failure path:
attempts one and two become `retryable`, attempt three quarantines the job and
fails the operation with `HANDLER_FAILED`. The evidence remains in its
pre-verification `quarantined` state; there is no success consumer effect or
`evidence.accepted.v1` event, and it never becomes `clean`.

Pinned additions are `pdfjs-dist@6.3.289` (Apache-2.0), `jpeg-js@0.4.4`
(BSD-3-Clause), `pngjs@7.0.0` (MIT), and development declarations
`@types/pngjs@6.0.5` (MIT). jpeg-js and pngjs have no runtime dependencies.
PDF.js declares optional `@napi-rs/canvas@1.0.9` (MIT) with platform-specific
prebuilt native binaries for its Node rendering/polyfill surface; validation
does not render, and none of these additions has an install/postinstall script.
The pnpm lockfile records the transitive optional packages and passed the
repository supply-chain policy plus frozen install. This is not a claim of an
independent third-party vulnerability audit.
