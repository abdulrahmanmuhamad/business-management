# BM-008 create-authorized upload-context handoff

> Superseded security model: independent QA rejected the GUC-authorized
> migration-025 boundary documented below. Use
> `BM-008-upload-context-auth-remediation.md` and migration 026. This file is
> retained only as the historical handoff that explains the failed design.

Status: the narrow Foundation prerequisite is implemented on
`codex/bm008-upload-context-foundation` from base
`433f4fc462a7dd9c0ce8ddcdde6f36d0606492da`. Lead/QA approval is required
before merge. This change does not modify the paused BM-008 application commit
`9fa7b62299ef6ef64378c3bf5a88e1565b7da640`.

## Root cause and boundary

Migration 019 deliberately assigns `unknown` sensitivity to an
`entry_attachment`. Ordinary evidence metadata/declaration SELECT is view-based
and correctly hides that row, including from a creator who has
`evidence/create` but not a permissible unknown-sensitivity `evidence/view`.
BM-008 nevertheless needs the immutable intake declaration and optimistic head
context before it can inspect and privately publish the original bytes.

Migration `025_evidence_upload_context.sql` adds one projection-only database
function, `bm.get_evidence_upload_context(uuid)`. It does not alter sensitivity,
RLS, tables, rows, public contracts, or evidence commands. The function uses
the existing application-command executor pattern because the protected row is
intentionally invisible to the invoker's ordinary view policy.

## Authority and security model

The function is `SECURITY DEFINER`, owned by the existing NOLOGIN
`bm_queue_executor`, has fixed `search_path=pg_catalog`, and uses only
schema-qualified static SQL. `PUBLIC` and `bm_worker` cannot execute it;
`bm_app` can. It additionally rejects a session unless its effective role is
`bm_app`, its login is a member of `bm_app`, and its login is not worker- or
executor-capable. Definer ownership supplies row access only and is never the
authorization decision.

The function derives tenant, actor, and optional support grant from the current
transaction. It requires a current tenant and actor, finds only an evidence row
owned by that tenant, and invokes the existing
`bm.require_evidence_command_context` with exact action `create`, feature
`evidence`, field `evidence`, the authoritative row location, and the row's
sensitivity. That helper independently enforces active identity, active tenant
membership, owner/partner or delegated-manager authority, active manager
assignment, recursive grant validity, and exact support mode/location/action/
field/time scope. The current permission contract has no separate
purpose-specific grant dimension; migration 025 does not invent one. Purpose is
read from the immutable row only because BM-008's content inspector requires it.

This create check deliberately does not require `evidence/view`. Existing view
authorization still denies `unknown`, and ordinary table queries continue to
return no such metadata or declaration row.

Missing, foreign-tenant, unauthorized, or ineligible evidence returns SQL NULL,
which the package wrapper returns as `null`. A malformed or inactive explicitly
selected support context is rejected while establishing the policy transaction;
other database/transaction failures also propagate. Thus BM-008 can retain its
indistinguishable 404 mapping for a `null` inaccessible object and its 503
mapping for an unavailable/invalid database context.

## Projection and lifecycle

The exact return object contains only:

- `metadataVersion`
- `currentObjectVersion`
- `nextObjectVersion`
- `purpose`
- `originalFilename`
- `declaredMediaType`
- `declaredByteSize`
- `declaredChecksumSha256`

Tenant ID is already in the authenticated policy transaction and is the safe
source for canonical key derivation. Evidence ID is the function input. Location
is resolved and enforced inside the database. Returning any of those three would
not help the paused caller after it replaces its redundant application-side
location check, so they are omitted.

The function also omits sensitivity, author/timestamps, storage root/path/key,
provider or credentials, file bytes, historical versions, capability/lease,
job/attempt, support, audit, and unrelated evidence metadata.

Eligible results form a typed two-case head boundary:

- `awaiting_content` with no head returns `currentObjectVersion: null` and
  `nextObjectVersion: 1`.
- a content-bearing `quarantined` or `clean` row returns its current head and
  `nextObjectVersion: null`; this is replay-only context and advertises no fresh
  immutable version.

Rejected and internally inconsistent lifecycle/head combinations return null.
The projection cannot write, advance a head, overwrite clean content, resurrect
rejected content, or browse history. Exact replay identity still comes from the
existing idempotency-bound `getEvidenceContentReplay`; actual mutation and the
final authorization/version/head checks remain in `commitEvidenceContent`.

No row lock is held by this projection. Its wrapper transaction ends before the
application streams bytes, so a lock would not protect the storage interval and
would imply a guarantee it cannot provide. Instead, the single SQL statement
uses one PostgreSQL snapshot; immutable publication uses the canonical private
key; and the existing content command rechecks authorization, declaration,
expected metadata version, and head. A failed or uncertain later commit remains
bounded by BM-008's existing reconciliation-marker behavior.

## Typed package API

`@bm/database` exports:

```ts
getEvidenceUploadContext(
  pool: DatabasePool,
  input: {
    tenantId: string;
    actorId: string;
    supportGrantId?: string;
    evidenceId: string;
  }
): Promise<EvidenceUploadContext | null>
```

The wrapper opens the standard policy transaction. Tenant, actor, and optional
support grant are installed as transaction-local authenticated context rather
than accepted by the SQL function as authority parameters. The exported union
encodes first-upload versus replay-only head state. Database errors are not
converted to null.

## Exact BM-008 resume change

After this prerequisite is approved and merged, rebase the paused BM-008 branch
and make only the caller substitution in its PUT content route/shared loader:

1. Replace `loadAuthorizedEvidenceRecord` plus
   `evidenceLocationActionAllowed(..., "create")` with
   `getEvidenceUploadContext(policyPool(), { ...actor, evidenceId })`.
2. Map null to the existing inaccessible-object 404 and thrown database errors
   to the existing database-unavailable handling.
3. Map `metadataVersion` to the non-replay `expectedEvidenceVersion`,
   `currentObjectVersion` to the existing-content conflict check, and
   `nextObjectVersion` to the first-upload object version.
4. Map `originalFilename`, `declaredMediaType`, `declaredByteSize`,
   `declaredChecksumSha256`, and `purpose` directly into the existing inspector
   and private-storage validation.
5. Continue deriving canonical key tenant/evidence components from
   `current.policy.tenantId` and the validated route `evidenceId`. Keep
   `getEvidenceContentReplay`, immutable storage, commit, and reconciliation
   behavior unchanged.

The paused SHA's route uses no other property from its blocked declaration
record. No BM-008 route, adapter, worker, byte-stream, MIME, or public-contract
change belongs on this Foundation branch.

## Migration and rollback

Fresh 001→025, exact 001–024→025, and unchanged 001–025 replay are covered by
real PostgreSQL tests. Migration 025 creates only the function and its ACL; it
does not rewrite evidence or declarations. Migrations 001–024 are asserted
byte-for-byte against the requested base SHA.

No configuration, dependency, secret, or public API/event change is required.
A rollback would be a reviewed forward compensating migration after BM-008
callers stop using the wrapper: revoke/drop this function, then remove the
package wrapper in coordinated application code. No evidence row, version,
declaration, audit, outbox, operation, job, or idempotency history should be
rewritten.
