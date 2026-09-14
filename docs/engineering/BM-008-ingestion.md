# BM-008 private evidence / ingestion handoff

Status: partially implemented and blocked on the reviewed Foundation request in `BM-008-foundation-request.md`. No production ingestion claim is made.

## Implemented safe subset

- `@bm/domain` strictly parses the frozen `EvidenceIntake` shape and rejects missing/unknown fields, unsafe filename metadata, non-canonical hashes, unsupported media/purpose, zero bytes, and values above 20 MiB.
- `@bm/integrations` performs one-pass bounded-memory SHA-256, byte counting, UTF-8/control checks, and source-independent PDF/JPEG/PNG/CSV identification. Actual bytes decide type. A valid declared/actual mismatch produces a quarantine result; empty, oversized, hash/size-mismatched, unsupported, or obviously truncated input is rejected.
- The local development/test adapter streams to a mode-0600 sibling temporary file, independently verifies actual size/digest, fsyncs, and atomically hard-links to the canonical MG-02 key without overwrite. Identical retries converge after integrity comparison; different bytes at an occupied key conflict. Reads are streams and re-verify the stored file. There is no URL or delete surface and no production durability claim.
- Metadata and download route handlers implement authentication, tenant/location/sensitivity checks, unknown-sensitivity denial, IDOR-safe not-found behavior, no storage-field serialization, attachment-only disposition, no-cache headers, and an application-proxy stream. The download opens only a clean current object, verifies size/hash before response, and re-resolves authorization/head state before every emitted chunk.
- Start/upload routes validate the frozen request envelope and authority, then return frozen-shaped `503 UNAVAILABLE` without mutating state or consuming upload bytes. This is intentional: creating a slot without its immutable declaration or storing an object without an atomic reviewed transition would create unverifiable state.

Managers deny until an explicit evidence feature exists; `integration_settings` is not treated as a surrogate. Employees deny until BM-009 supplies live/responsible context. Platform administrators receive no business access. Support scope is evaluated in application policy, but actual evidence access returns unavailable because current evidence RLS rejects support; it is never bypassed.

## Storage/database compensation

There is no distributed transaction claim. The intended sequence after Foundation support is:

1. validate authority and immutable intake declaration;
2. stream through the byte inspector into a private temporary object;
3. publish the immutable canonical object only after byte validation succeeds;
4. execute the reviewed database acceptance command;
5. enqueue fixed durable verification through the command's outbox state.

Failure before publication removes only the exact temporary file. Storage failure leaves the database slot awaiting content. A DB failure after publication can leave a private canonical orphan but cannot expose a clean database record; identical retry converges on that object. Different-byte retry cannot overwrite it. The orphan is safe and identity-addressable, but automated reconciliation is blocked on the requested Foundation inventory/marker command. Runtime deletion is intentionally absent.

## Duplicate and lifecycle policy

SHA-256 plus exact byte size identifies tenant-local candidates, not business identity. Separate uploads remain separate logical evidence and separate canonical objects. There is no cross-tenant lookup, physical sharing, or existence response. Same evidence/same bytes may converge; same evidence/different bytes conflicts.

Malformed, unsupported, empty, oversized, or declared-integrity-mismatched input is rejected before canonical publication. A supported and internally valid original whose actual type disagrees with the declaration is retainable but quarantined. Only frozen lifecycle values are used. The current trigger is preserved and no raw lifecycle update is attempted.

## Worker and event boundary

The MG-02 no-op worker remains unchanged because substituting real effects without a reviewed claim/settlement command would violate its zero-table-ACL capability boundary. The required mapping is documented in the Foundation request: fixed `internal.evidence.verify.v1` → closed validator → fixed handler → fixed mediated settlement. Raw bytes, arbitrary names, dynamic imports, and document-selected behavior are prohibited. Document text is never interpreted as an instruction.

## Limits

POST intake and PUT upload cannot succeed, so complete API/E2E, role matrix, crash convergence, operation status, audit/outbox attribution, and clean lifecycle acceptance remain blocked. The metadata/download code can serve only previously committed compatible rows and local-private objects. PostgreSQL integration execution additionally requires this worktree's pinned PostgreSQL 18.6 or Docker.
