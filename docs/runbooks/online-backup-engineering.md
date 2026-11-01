# Online backup engineering — capture boundary

This component is not a production backup service. It does not install a timer,
change credentials or storage, pause writers, prune backups or send notifications.
Do not wire it into the existing `backup.sh`: that path still requires quiescing.

`infra/staging/ops/online-backup-boundary.mjs` holds a read-only repeatable-read
transaction, exports its snapshot, reads every historical private object version
from that snapshot, and supplies the snapshot to the caller's `pg_dump --snapshot`.
It copies only those immutable objects and verifies declared length/SHA-256.
Later commits and uploads are excluded together; unreferenced temporary files
are not recovered as authoritative objects. Missing, corrupt, unsupported-provider
or excessive references, unsafe paths and dump failures refuse completion.
The timestamp is read from the database before `BEGIN`, conservatively preceding
the recovery point. No copy/publication timestamp substitutes for this boundary.

The local adapter currently publishes immutable canonical objects using a hard
link before database content commit (`local-private-object-storage.ts`). Its
private upload temporaries may be removed, but canonical referenced objects must
not be deleted or rewritten during capture. This is an operating prerequisite,
not a new production durability claim. The reference root must be trusted,
application-owned, and free of symlink/rename races; Linux O_NOFOLLOW also protects
the final object. A future remote provider needs a version-aware adapter, not
silent inclusion. No SQL migration or grant change is part of this component.

Still required before any production installation:

- Bind roles/verifier material, configuration, PostgreSQL settings, runtime image
  identities, migration checksums and snapshot-derived preservation facts to the
  set. Coordinate control-plane changes with capture; do not infer that a
  database MVCC snapshot covers external configuration or all global objects.
- Stream encryption/age authentication, private scratch in encrypted guest tmpfs,
  a full authenticated binding manifest, resource/deadline guards and atomic
  complete-set publication. No plaintext customer dump on this host.
- Durable pinned least-privilege off-host retrieval, independent set validation,
  custody and no-delete policy. Interrupted/partial copies cannot advance the
  accepted point. Verify source clock offset; freshness includes its uncertainty.
- Schedule and measure completed online cycles against RPO <=900 seconds,
  exercise missed/corrupt/expired-access detection and operator escalation, and
  retain the actual point age. Synthetic tests are not production RPO evidence.
- Independent QA, applicable hosted GitHub gates, and explicit installation
  approval. Existing scoped RTO evidence remains attributed to its original
  preprovisioned infrastructure/images, external sends held and empty original
  private tree; no repeated completed recovery/visual drill is required here.

Focused checks:

```
node --test tests/recovery/online-backup-boundary.test.mjs
```

The same Node tests are a step inside the existing GitHub quality job; its full
required gates remain unchanged. Local real PostgreSQL 18.6 validation also used
an exported-snapshot pg_dump while 51 writes committed, inspected the dump data
without executing another restore, verified the old reference/new-file exclusion,
and checked dump/missing-file failure rollback. Exact commands/source hashes and
results are in `.local/essential-closure-20261101`. No whole suite or new mobile
latency run is required for this capture-only change.

Primary PostgreSQL contracts:
https://www.postgresql.org/docs/18/app-pgdump.html (`--snapshot`)
https://www.postgresql.org/docs/18/functions-admin.html#FUNCTIONS-SNAPSHOT-SYNCHRONIZATION

Release exceptions are owner decisions in the local closure packet. Measured
latency booleans and thresholds stay failed; the quality workflow is not modified
to ignore errors or to manufacture a successful hosted check.


## Signed publication, restricted retrieval and alerts

`online-backup-set.mjs` publishes a full **already sealed** nine-artifact set,
with an Ed25519-signed inventory binding ciphertext SHA-256/length, captured
boundary, source SHA and configuration digest. Completion requires caller-attested
successful producers and a stable control plane. Signature validation alone does
not prove the producer's data semantics or decrypt/age-authenticate ciphertext.
The capture supervisor still must provide these guarantees before signing.

The signing private key is a new online source credential; the separate pinned
public key verifies received sets. Neither is the offline age recovery identity.
Do not put that private decryption identity on production to check each cycle.
Source signing-key/credential installation is not performed by this code.

Copy validation never advances a capture boundary. Interrupted transfers retain
partials; completed names cannot be replaced. Freshness adds verified source-clock
uncertainty, fails unknown/future clocks, and compares the unrounded upper age to
900000ms. The current per-artifact256MiB/set768MiB safety bounds are not a measured
production capacity claim. Existing size limits must not be raised without proof.
Linux source publication fsyncs files/directories. Windows receiver flushes files
and uses same-volume rename; NTFS power-loss behavior remains a host assumption.

`backup-read-command.mjs /approved/fixed/publication/root` is a proposed forced SSH
command using only `SSH_ORIGINAL_COMMAND`, parsed by `backup-read-protocol.mjs`.
It provides newest-first100-set pages (`list`, `list before <id>`) and `get <id>
<allowlisted-artifact>`. No shell, upload, path traversal, arbitrary file, signing
key, forwarding or delete protocol exists. Source parent/root ownership and
read-only ACLs must be installed/reviewed before any access credential is enabled.
No user/account/key or SSH configuration is changed by these modules. Pagination
avoids a2000-set availability cliff while backup deletion remains prohibited.

`backup-alerts.mjs` resolves only an explicitly bound active primary-owner account
with verified email in the approved tenant. It does not guess from git/Gmail/demo
seeds or choose a first owner. It produces technical warning/critical events,
retains the900s criterion and sends no mail. Current owner has approved being key
custodian/operator and using their owner-account email; source verification and
actual delivery integration are still required. Never expose that address or
credentials in the public evidence index or use an alert test as authorization
for an unsolicited real send.

Validation2026-11-01: isolated age/signature/copy tests authenticated and decrypted
all9 artifacts over3 synthetic cycles; boundary preservation/stale rejection and
signed tamper/wrong-key/partial/unsafe-reader cases passed. Signing public key and
ciphertext evidence retained. Source/destination test paths were on the same host,
not a new real off-host recovery/RPO result. Runtime source access was blocked
because its existing SSH unlock expired and the owner does not know its passphrase.
No key reset/replacement, credential installation, deployment or source change
was attempted. Existing provider-console or another authorized server access
method is the exact dependency for current owner email/fresh source points.

Use `node --test tests/recovery/*.test.mjs` for the affected recovery checks; the
existing quality job now includes them. Required full GitHub gates are unchanged.
