# BM-008 upload-context authenticated-authority remediation

Date: 2026-09-15

Task: BM-008 Foundation upload-context prerequisite remediation

Findings closed: `BMF-UC-QA-001`, `BMF-UC-QA-002`, `BMF-UC-QA-003`

## Root cause and boundary

Migration 025 authorized `bm.get_evidence_upload_context(uuid)` with
`app.actor_id`, `app.tenant_id`, and `app.support_grant_id`. Those values are
installed by `withPolicyTransaction` from caller-provided identifiers, so they
are selectors and cannot establish authenticated identity. Substituting a real
foreign owner and tenant therefore selected that principal's real authority.

Forward migration
`026_evidence_upload_context_authenticated_authority.sql` leaves migrations
001-025 unchanged, revokes `bm_app` from the legacy one-argument signature, and
adds this application-only capability:

```sql
bm.get_evidence_upload_context(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_evidence_id uuid
) RETURNS jsonb
```

It is a fixed-search-path, static-SQL, `STABLE`, `SECURITY DEFINER` function
owned by the existing `bm_queue_executor` NOLOGIN command role. `PUBLIC` and
`bm_worker` cannot execute it. The owner remains `NOSUPERUSER`, `NOCREATEDB`,
`NOCREATEROLE`, `NOINHERIT`, and `NOBYPASSRLS`.

## Authoritative session flow

The first argument is Better Auth's opaque server-side session UUID,
`bm_auth.sessions.id`, obtained after `auth.api.getSession` as
`session.session.id`. The session token/cookie is not accepted by this
function. The function resolves only a session whose authentication method is
BM-007 email OTP or passkey, whose `authenticated_at` is not in the future,
whose expiry satisfies `statement_timestamp() < expires_at`, and whose user is
active. Session deletion is BM-007 revocation and denies immediately.

The evidence row is loaded by evidence UUID before authorization. Its tenant,
location, purpose, lifecycle, metadata version, and current head are
authoritative. The evidence-derived tenant must equal the server-maintained
session tenant selection. This narrows multi-tenant sessions without trusting a
tenant argument or GUC.

For normal business access, the session principal must have a current active
membership. The function applies the existing recursive role-template and
delegation rules and requires exact `evidence/create`, field `evidence`, and
the evidence location. Only primary owner, partner, or assigned delegated
manager can satisfy the final role boundary; employee remains fail-closed.
Membership, assignment, and permission revocation are evaluated on every call.

For support, the optional grant UUID is only a selector. It must equal the
session's server-maintained support selection and belong to the authenticated
active platform administrator. It must target the evidence-derived tenant and
exact location, be approved and `FULL`, include feature `evidence`, action
`create`, and field `evidence`, and be active in the half-open database-time
window. Revocation and expiry deny immediately.

The new function never reads `app.actor_id`, `app.tenant_id`, or
`app.support_grant_id`. Forging any combination of those settings cannot change
the actor, tenant, location, support scope, or result.

## Projection and corruption behavior

The exact output remains:

- `metadataVersion`
- `currentObjectVersion`
- `nextObjectVersion`
- `purpose`
- `originalFilename`
- `declaredMediaType`
- `declaredByteSize`
- `declaredChecksumSha256`

No session, actor, tenant, location, sensitivity, timestamp, storage, queue,
capability, audit, or support value is returned. Awaiting-content evidence must
have metadata version 1, no current head, no hidden version, and an immutable
declaration. Quarantined or clean evidence must have canonical current version
1, the lifecycle's minimum metadata revision, exactly one stored version, and
head metadata identical to the declaration. Those content-bearing cases are
replay-only. Rejected or inconsistent state returns null. The existing foreign
key and lifecycle/head check reject nonexistent heads and impossible
lifecycle/head pairs.

Unknown-sensitivity evidence remains intentionally available to an
`evidence/create` session through this narrow projection while ordinary
metadata/declaration RLS continues to deny the same record.

## TypeScript contract and BM-008 compatibility

`@bm/database` now exports:

```ts
getEvidenceUploadContext(pool, {
  sessionId,
  supportGrantId?,
  evidenceId
}): Promise<EvidenceUploadContext | null>
```

`tenantId` and `actorId` are absent. The wrapper uses an application-role
transaction that installs no policy GUCs. Other RLS and command paths retain
`withPolicyTransaction`; this remediation does not change its global semantics.

Paused BM-008 SHA `9fa7b62299ef6ef64378c3bf5a88e1565b7da640`
already obtains `current.session.session.id` from `authenticatedContext`.
After Foundation approval, its PUT route can pass that value, the already
resolved optional `current.policy.supportGrantId`, and the route evidence UUID.
Because the function also binds the evidence-derived tenant to the session's
selected tenant, BM-008 may continue using `current.policy.tenantId` for its
canonical private key. No tenant or actor input needs to be restored.

## ACL, migration, and rollback

Migration 026 grants the command executor column-level SELECT only for the
session fields needed to resolve authentication. It grants no raw session-table
access to `bm_app` or `bm_worker` and does not alter existing `bm_app` evidence
table ACL. `bm_worker` retains zero `bm` table/sequence ACL. No row, declaration,
sensitivity, storage, queue, capability, public contract, or event is rewritten.

Fresh 001-026, exact 001-025 upgrade, unchanged replay/checksum, and 001-025
byte identity from starting SHA
`2d28bb2d38bdd49d7beb3728373d130a245a86b5` are tested. Rollback is forward-fix
only: stop dependent callers, revoke the new signature, and apply a reviewed
compensating migration. No data rewrite is required.
