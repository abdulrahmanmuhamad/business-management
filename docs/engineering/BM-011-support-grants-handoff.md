# BM-011 Support Grant Management Foundation handoff

Status: R1-remediated and developer-validated locally on
`codex/bm-011-support-grants` from approved base
`172cbd5a565472d584bd3e49129f923fbb190567`. R1 rejected SHA
`ab1caceb5c59cb5e9e47f7c6d514eb13300a5b3a` for the HIGH legacy canonical-scope
bypass. Remediation commits are `2c2c622` and `2b4dbaa`.
Independent Foundation QA and merge approval remain required. This handoff does
not authorize a push, pull request, merge, deployment, BM-012, or later work.

## Consumer contract

Import these fixed capabilities and public types from `@bm/database` and
`@bm/domain`; do not issue raw support SQL:

```ts
resolveSupportRequestTenant(
  pool,
  { sessionId, locationIds }
): Promise<string>

requestSupportGrant(
  pool,
  {
    sessionId, administratorId, locationIds, actions, fields,
    startsAt, endsAt, notes?, mode, recordTypes, idempotencyKey
  }
): Promise<PublicSupportGrant>

approveOrExtendSupportGrant(
  pool,
  {
    sessionId, grantId, expectedVersion, startsAt, endsAt,
    actions, fields, mode, recordTypes, idempotencyKey
  }
): Promise<PublicSupportGrant>

revokeSupportGrant(
  pool,
  { sessionId, grantId, expectedVersion, notes?, idempotencyKey }
): Promise<SupportMutationReceipt>
```

`approveSupportGrant` is a deprecated alias for
`approveOrExtendSupportGrant`; new consumers should use the explicit name.
Inputs are camelCase internal adapters for the exact frozen snake_case HTTP
bodies. Session, actor, tenant, membership, current platform-administrator state,
owner authority, support context, and timestamps are independently resolved or
checked by the database command. Never substitute a user, tenant, internal
feature, membership, grant state, approval identity, or clock from a client.

## Public scope and response

Use `SupportMode`, `SupportAction`, `SupportRecordType`, `PublicSupportGrant`, and
`SupportMutationReceipt` from `@bm/domain`. Public record types are authoritative:

`operations`, `payroll`, `advances`, `scheduling`, `locations`,
`business_roles`, `reports`, `evidence`, and `retention`.

Actions are `view`, `create`, `edit`, `cancel`, `approve`, `export`, and
`settings`. READ_ONLY may contain only view/export. `fields` is an exact literal
set: public `"*"` is not a wildcard. Do not expose the internal compatibility
features, `manage_settings`, `public-literal:*`, tenant ID, membership IDs,
lineage, audit/outbox data, idempotency records, or database state in a public
response.

`PublicSupportGrant.state` is requested/approved/revoked/expired. Expired is a
dynamic half-open-window projection; do not persist or schedule an expiration
transition. Revocation returns a `SupportMutationReceipt` with public status
`cancelled` and does not delete the grant.

## Required consuming behavior

Always evaluate the selected support grant on the next operation. A cached DTO,
route session, or previous success is not authorization. Current active platform
administrator, exact grant ID, tenant, location, record type/internal mapping,
action, literal field set, `[starts_at, ends_at)`, mode, and protected-owner rule
must all remain true. One complete grant must cover the request; never union
partial grants.

Only recognized `scope_contract_version = 1` grants can be approved, selected,
loaded, or used. All pre-v1 rows fail closed. Migration 031 intentionally does
not partially promote even apparently safe legacy rows: formerly approved
legacy rows become internal `rejected` and project only as public `revoked`,
while raw legacy columns remain retained history. Unknown, known+unknown,
wildcard, empty canonical, and unknown-version cases authorize nothing.

For v1 rows the database requires internal compatibility arrays to equal the
canonical public projection. `loadCurrentSupportAccess` reads canonical scope
only, and domain authorization derives internal meaning from that scope. Do not
restore a fallback from empty `record_types` to `features`, from public fields to
raw `fields`, or from unrecognized versions to legacy authorization.

READ_ONLY denies every mutation even if its action text otherwise appears in a
legacy feature. FULL is owner-equivalent only for the exact approved scope. It
never authorizes impersonation, primary-owner replacement/demotion/removal,
self-approval, self-extension, audit bypass, or an enduring membership/role.
Downstream capabilities must continue recording the actual platform
administrator and selected support grant rather than an owner surrogate.

Request, approval/extension, and revoke all require `Idempotency-Key`. Replay is
only returned after current session and authority checks. Same canonical payload
returns the stored result; changed payload conflicts; no replay may duplicate a
successor, version, audit row, history snapshot, or outbox event.

## Persistence and operations

Apply `031_bm011_support_grants.sql` before deploying consumers. Its SHA-256 is
`9c982a7575b766d41f8fa655434cfd25fa7e3f7a2e0826757d7f4d125cad2c73`.
The rejected R1 checksum was
`81791f1f68daa1e9e1fdaf04111edfb0be6b899fbadc94e744e4d9aba7b499ee`.
Migrations 001-030 and generated contracts are unchanged.

Only `bm_app` may execute the reviewed public command functions. Runtime roles
must not receive support/history DML or assume `bm_queue_executor`; PUBLIC and
`bm_worker` receive no new execute capability. Do not create a production fixture
path equivalent to the compatibility helper under `tests/`.

The event remains `support.grant.changed.v1` with exactly its frozen payload.
There is no expiry event. The lineage index enforces at most one successor per
predecessor. Approved v1 scope is immutable; create an extension successor.

There are no new configuration values or dependencies. After migration sharing,
rollback is consumer disable/revert plus a separately reviewed forward migration,
never history deletion or rewriting migration 031.

See `docs/acceptance/BM-011.md` for the exact security matrix, AT/AM mapping,
validation results, deferred BM-025 UI, and known test-harness warnings.
