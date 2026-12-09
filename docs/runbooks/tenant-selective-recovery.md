# Owner-approved tenant restore-forward

This implements a bounded recovery operation for missing historical rows and
missing/corrupt original private files. It preserves existing financial rows,
revisions, authors, current access and other customers. It does not roll a tenant
back to an old point, reconcile changed financial values, revive authentication,
or execute old jobs, customer messages, payments or provider calls. These limits
are intentional conflict refusals, not completed full-tenant recovery claims.

## Implemented boundary

`ops/run-selective-recovery.mjs` has `plan` and `apply` modes and is held unless
`BM_SELECTIVE_RECOVERY_ENABLED=true`. The optional
`infra/staging/selective-recovery.compose.yaml` runs the exact reviewed ops image
with no new network/resource creation. It is absent from normal deploys/timers.
An existing isolated recovery PostgreSQL18.6 server, approved private network,
received signed backup, separately pinned public key and owner-unlocked offline
age identity are required. Never put actual values in Git, logs, CI artifacts or
chat. Actual target recovery requires the business owner's specific approval.

The preparation path verifies the signed nine-artifact inventory and every
ciphertext checksum, authenticates/decrypts the dump, boundary and original-file
archive, restores to a new random `bm_recovery_<UUID>_test` database, runs
`ANALYZE`, reconciles original payload checksums, and makes the source read-only.
Tar entries are read through stdout into validated canonical paths; archive
symlinks/hardlinks cannot create filesystem links. Only the database, policy
roles and private tmpfs scratch created by this invocation are cleaned up.

Policy names survive `pg_restore --no-owner --no-privileges`. On a blank isolated
source server the tool creates only the fixed reviewed policy identities as
NOLOGIN/NOSUPERUSER/NOBYPASSRLS/NOCREATEDB/NOCREATEROLE/NOREPLICATION/NOINHERIT.
Dangerous existing flags refuse preparation. Existing roles are never altered
or dropped. The encrypted `globals.sql` is not executed and passwords/login
grants are not recreated. This is not a deployed-runtime role audit substitute.

The target must have the exact same migration names/checksums and catalog
structure, function definitions, policies, indexes and trigger states as the
source. Use a separately reviewed restore-forward release first if schema heads
differ. Source database OIDs/ownership are deliberately excluded because an
isolated restore legitimately changes those identities.

`tenant-recovery-plan.mjs:missingRowRecoveryTables` is the fixed coverage list.
The generated plan/receipt lists every actual application table as either
`missing-history-rows` or `preserved-current-state`. Unknown future tables are
preserved until explicitly reviewed. Current coverage includes the canonical
operation/revision/subtype/evidence spine, completed original-command receipts,
audit/outbox facts, original evidence/document metadata, and the listed
cash/fuel/EBT/lottery/time/pay/report histories. It does not promise every business
workflow can be repaired automatically.

Preserved state includes tenant lifecycle and billing, membership/permissions,
shared identities/sessions, support grants, bank-account configuration, location
configuration, provider credentials/connections, queues, notification delivery,
drafts and pending submissions. Pending original commands still use the existing
authorized original-command recovery flow. Completed/refused/dismissed
submission history and completed idempotency receipts can be restored; prepared
commands are not resurrected or automatically sent. Missing current security or
configuration parents cause native FK failure and require explicit owner review.

## Authorization and concrete approval

The actual operator needs an active verified platform identity and a genuine
email-OTP/passkey session authenticated in the previous15 minutes. Platform role
alone authorizes nothing here. A current owner-approved FULL support grant must
cover every current customer location, all nine existing history record types,
view/export/create/edit, and these literal fields:

`operations.*`, `payroll.*`, `advances.*`, `schedules.*`, `locations.settings`,
`memberships.*`, `reports.*`, `evidence.*`, `retention.*`.

Public `*` alone is a literal label and is insufficient, especially for payroll.
The owner/partner approver must remain an active verified user/membership.
This existing support grant is necessary but is not the recovery authority by
itself. The business owner's separate explicit approval of the exact fixed-scope
recovery plan authorizes the maintenance operation. No new canonical support
field is invented, no online finance/sales permission is added, and no current
application API obtains broader support access from this tool.
Authorization is checked before export, after preparation, during target work
and immediately before commit. Grant expiry or session loss refuses the action.
Apply uses READ COMMITTED and acquires the complete application-table write locks
before inspecting authorization/data; a logout or revocation committed before
lock acquisition is visible. Planning is optimistic READ COMMITTED/read-only,
with a final current-authority check; apply must reproduce the exact plan hash
under its stable locks. Database locks serialize later concurrent revocation;
no support authority is restored from backup and no owner session is impersonated.

1. Select the exact received set, tenant, recovery request UUID, current actual
   operator/support grant and an owner approval reference. Stop/quiesce writers
   and file upload/GC on the target using its approved maintenance procedure.
   The database transaction additionally locks all existing application tables
   against writes; this is a bounded shared-database maintenance window, not an
   online tenant-only availability promise. Keep the original backups intact.
2. Create a private `/opt/laila26/config/selective-recovery/` operator tree and
   root-readable0600 environment file outside the repository. In the optional
   container, stage the operator tree as UID/GID10001 with0700 directories and
   0600 files, mounted only into the maintenance container. Stage the offline
   identity read-only so that UID10001 can read it; never persist it in the
   operator profile, source publication, online signer tree or bundle.
3. Configure `BM_OPS_IMAGE` by reviewed digest and the explicit existing
   `BM_RECOVERY_AUTHORIZED_NETWORK`. The private environment supplies
   `BM_RECOVERY_TARGET_DATABASE_URL`,
   `BM_RECOVERY_SOURCE_ADMIN_DATABASE_URL` (isolated source `/postgres`), and
   `BM_RECOVERY_OPERATOR_SESSION_ID`. These privileged credentials never become
   application runtime roles. Host bind variables are documented in the compose
   file and must point to the exact selected private directories/files.
4. Write `profile.json` in the operator tree using the shape below. It contains
   references/IDs only. Replace every synthetic placeholder from approved facts.
   `writersQuiesced` records the operator assertion; it is not synthetic proof
   that a live host was actually stopped.

```json
{
  "format": "bm-tenant-recovery-operator-v1",
  "writersQuiesced": true,
  "receivedRoot": "/received",
  "setId": "REVIEWED_RECEIVED_SET_ID",
  "sourceSha": "REVIEWED_40_HEX_SOURCE_SHA",
  "publicKeyPath": "/run/secrets/online-public-key",
  "offlineIdentityPath": "/run/secrets/offline-age-identity",
  "scratchRoot": "/scratch",
  "targetEvidenceRoot": "/target-evidence",
  "receiptRoot": "/operator/receipts",
  "planPath": "/operator/plan.json",
  "approvalPath": "/operator/approval.json",
  "fileOwner": { "uid": 10001, "gid": 10001 },
  "request": {
    "tenantId": "EXACT_CUSTOMER_UUID",
    "requestKey": "NEW_RECOVERY_UUID",
    "supportGrantId": "CURRENT_OWNER_APPROVED_GRANT_UUID",
    "approvalReference": "OWNER_REVIEW_REFERENCE"
  }
}
```

5. Run the standalone composition with `BM_SELECTIVE_RECOVERY_MODE=plan` and the
   private env file. Review `/operator/plan.json`: source provenance, schema/hash,
   table coverage/counts, before fingerprints and original-file effects. It
   contains no raw financial rows or credentials. The owner reviews this
   concrete plan and authorizes its exact SHA256, tenant and request UUID.
6. Write private0600 `approval.json` with format
   `bm-owner-recovery-approval-v1`, `requestKey`, `tenantId`, `planSha256`,
   `approvalReference`, ISO8601 `approvedAt` and `expiresAt`. Expiry must be in
   the future and no more than four hours after approval. The reference must
   resolve to the actual owner's reviewed action; file existence alone does not
   manufacture an owner decision. Reauthenticate the real operator if needed.
7. Run the same composition with `BM_SELECTIVE_RECOVERY_MODE=apply`. Any changed
   source, current row, grant, file or plan requires refusal/new review. No
   redirect, retry key, public header or absent Origin grants recovery access.
8. Reconcile the immutable `bm.audit_events` receipt, private receipt copy and
   quarantine. Through normal user sessions verify authorized read, original
   command recovery, one new idempotent write and the necessary worker behavior.
   Verify other customers and shared security remain unchanged before resuming
   writers. A successful SQL commit alone is not a full-service acceptance result.

## Integrity, concurrency and failure behavior

Existing same-primary-key values that differ refuse the whole transaction. No
UPDATE/DELETE of existing financial rows occurs. PostgreSQL JSON text is carried
through `jsonb_populate_recordset`; exact bigint/money values never pass through
JavaScript Number serialization. Immediate FK parents are ordered before child
tables; unsupported nondeferrable cross-table cycles refuse. Native FK, check,
unique and deferred business constraint triggers remain active. Only ordinary
USER side-effect triggers on the fixed supported tables are disabled and restored
to their exact prior state within the transaction. This prevents old notices,
derived defaults and provider work from firing again. Existing forced-RLS
consistency functions run with RLS enabled and the exact tenant context; no owner
identity or session is selected for them.

The completed recovery receipt is a new immutable tenant audit event keyed by
the request UUID, attributed to the actual operator and approved support grant.
Its plan/source hashes and counts commit atomically with restored rows. A retry
with the same intent returns that receipt without adding rows/effects. Changed
intent refuses; changed state after a completed recovery requires a new reviewed
request. If the private receipt copy fails after commit, use the durable audit
receipt and repeat the same request to recover the copy.

Files are staged/checksummed before atomic canonical-path replacement. Corrupt
originals are retained in private `.recovery-<request>-<UUID>/quarantine` with a
hash/reference journal. They are never served by application canonical paths.
Ordinary pre-COMMIT failure rolls back the DB and restores the exact former files.
Quarantine and canonical parent directories are fsynced after moves, and restored
parent directories are fsynced during rollback. Before sending COMMIT, the tool
fsyncs a `commit-attempted.json` marker. If its acknowledgement is lost, it keeps
the authenticated installed files, quarantine and journal because the DB/audit
receipt may already be durable. A fresh authorized same-key invocation reconciles
that immutable receipt; if no receipt exists, inspect the journal and obtain a
fresh reviewed plan before another repair. Never restore corrupt prior bytes
merely because a COMMIT reply was lost. Host or
process loss cannot make a database/filesystem distributed transaction atomic:
it can leave valid repaired bytes plus a private quarantine while the database
rolls back. Inspect the journal and durable audit receipt, make a fresh plan, and
obtain renewed approval before continuing. Do not automatically delete or replay
these remnants. No destructive quarantine retention default is invented.

Limits are100000 rows/table,64MiB JSON/table,256MiB covered JSON/export,50MiB per
original file and the signed-set limits. The optional container uses2GiB private
tmpfs; capacity/free space must be verified on the actual recovery host. Four
minutes bounds the active command; child work and target/source connections are
aborted on deadline, with bounded cleanup. Oversize inputs refuse rather than
becoming an unbounded restore promise.

## Reproducible engineering evidence and remaining gates

`node --test tests/recovery/*.test.mjs` covers bounded processes, fixed scope,
exact JSON comparison, FK ordering, source-file scope and held activation.
`tests/recovery/tenant-recovery-probe.mjs` requires an explicit isolated-synthetic
ack, loopback `_admin` connection and a clean task-owned PostgreSQL18.6 cluster.
It applies the exact current migration inventory, creates two unrelated
synthetic customers with a shared verified owner, records canonical Safe Drops,
captures a real encrypted signed set, and deliberately removes five rows and
corrupts one original using a test-only fixture path. The real tool recovers
them, proves unchanged other-tenant/shared-security fingerprints and other
original bytes, preserves a post-backup revocation, refuses changed history/
intent/expired support/literal-star grants, rolls back after a simulated
receipt-write failure, denies a logout committed between catalog inspection and
maintenance lock acquisition, and preserves/reconciles actual committed rows and
files when a proxy discards the COMMIT acknowledgement. It reads the restored
record through the canonical runtime role, returns the original saved command
response, and accepts a new authorized write.
It cleans only its created databases/roles/scratch and stops its cluster.

This is same-host synthetic engineering evidence. Hosted CI, optional-container
execution, real owner approval, separate-server working sign-in/read/write/worker,
actual offhost/key custody, storage capacity and measured RPO/RTO remain gates.
Do not advertise≤15-minute RPO/≤4-hour RTO or sale readiness from this rehearsal.

Migration254 customer exports add derived bundles under `customer-exports/`.
These are not original evidence/document versions. The coordinated snapshot now
includes each ready bundle as a distinct `kind:customer_export` reference bound
to tenant/export/lease-token path, attempt version, bytes and SHA256. Its file is
copied under the same snapshot and encrypted into the existing signed archive;
isolated preparation authenticates/extracts it as well. The synthetic inventory
probe proves inclusion and excludes a ready export committed after the snapshot.
Selective history repair deliberately preserves current export request/access
state; full-service restore uses the backed-up artifact with its DB receipt.

There remains a real engineering capacity mismatch: the export producer accepts
up to2GiB, while the current encrypted archive is limited to256MiB and the whole
set768MiB, with1GiB capture scratch. An oversized bundle fails the entire capture
and raises the configured failure path; it is never silently omitted, and the
last recoverable set is preserved. Streaming/configurable coherent limits and a
large-fixture memory/space/interruption proof must be completed before qualifying
the accepted export profile for operational recovery. This is engineering work,
not a provider-credential or merely live-evidence blocker.

## Pinned age runtime provenance

The ops image now installs the exact same age1.2.1 used in the real probes instead
of the floating Debian `age` package. PostgreSQL18.6/Node24.21.0 base pins remain.
Source is the author's [v1.2.1 release](https://github.com/FiloSottile/age/releases/tag/v1.2.1)
and its [official API inventory](https://api.github.com/repos/FiloSottile/age/releases/tags/v1.2.1).

| Official asset | Asset ID | Bytes | SHA256 of downloaded official asset |
| --- | --- | --- | --- |
| age-v1.2.1-linux-amd64.tar.gz |214229061|5194720|7df45a6cc87d4da11cc03a539a7470c15b1041ab2b396af088fe9990f7c79d50|
| age-v1.2.1-linux-arm64.tar.gz |214229067|4879993|57fd79a7ece5fe501f351b9dd51a82fbee1ea8db65a8839db17f5c080245e99f|

Both were retrieved directly from those official HTTPS asset URLs; the amd64
hash was also compared with the independently fetched earlier tool archive.
The API returns `digest:null` for these older assets: these pins are observed
upstream bytes, not a claim that GitHub supplied a publisher digest. The release
also offers Sigsum `.proof` files; they were downloaded but their signatures/log
proofs have not been verified in this environment. ARM64 archive hash verification
is not ARM64 execution evidence. The Docker build checks the pinned SHA256 and
`age --version`; actual image build/runtime verification remains required in CI.
