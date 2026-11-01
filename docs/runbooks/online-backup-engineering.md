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
