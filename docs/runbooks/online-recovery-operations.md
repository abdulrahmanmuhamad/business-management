# Online recovery: implementation and operational gates

Implementation dated 8 December 2026. This optional path keeps the existing web,
worker and financial commands. It does not enable timers, retire the daily backup,
create resources, install keys, send real alerts or delete completed sets.
RPO ≤15 minutes and full-service RTO ≤4 hours remain targets until observed on
authorized separate-server infrastructure.

## Actual capture boundary

The explicit entry point is infra/staging/bin/online-backup.sh. It takes the
existing host lifecycle lock without stopping web/worker and selects only the
optional online.compose.yaml service. Deployments, configuration/role changes and
file garbage collection must share that lock; out-of-band control-plane edits
during capture are prohibited.

The wrapper stages exactly four current files: staging.env,
staging.deployment.env, release.env and Caddyfile. Its private /run directory is
root-owned, group 10001, mode 0750, files 0640. It never mounts the whole secrets
directory. Capture rejects extra files, symlinks, an age private identity or PEM
private key inside the configuration bundle. The offline age decryption identity
stays separate. The Ed25519 signing private key is a distinct online source
credential, mounted separately and excluded from the backup bundle; recovery can
rotate it and explicitly repin its public key.

The Node entry point has a four-minute abort deadline. Plaintext requires Linux
tmpfs. Each encrypted artifact is bounded at 256 MiB; the signed set at 768 MiB;
there are at most 100,000 referenced objects. Original evidence retains its20MiB
database limit; document originals permit50MiB. Ready customer exports are a
distinct `customer_export` reference with immutable tenant/export/token key,
attempt version and exact bytes/SHA256, captured under the same database snapshot.
Their producer permits2GiB; the smaller current archive/set/tmpfs limits mean an
oversize bundle refuses the entire capture and preserves the last accepted set.
The accepted-export/backup-capacity mismatch remains engineering work; see
[selective recovery](tenant-selective-recovery.md). These bounds are not measured
capacity or RPO promises.

The database clock is read before BEGIN. A repeatable-read read-only exported
snapshot stays open across pg_dump --snapshot and every referenced immutable
private-file copy. Both bm.evidence_object_versions and bm.document_objects are
included. Identical references deduplicate; conflicting metadata refuses capture.
Each canonical object is checked by length and SHA-256. New commits and files
after the snapshot are excluded together. Canonical originals must remain
immutable and retained during capture. The current source provider is local-private.

All nine expected artifacts are age encrypted. They include database, referenced
evidence, roles/password verifiers, curated application configuration, PostgreSQL
configuration and included files, pinned runtime image identities, snapshot and
migration facts, and a binding manifest. PostgreSQL configuration is read through
bounded pg_file_settings/HBA/ident inventory and pg_read_file, never by archiving
the live PostgreSQL data directory. Configuration is compared before and after.
Only complete successful producers, checksums and a stable boundary can be signed
and atomically published. Scratch cleanup touches only the invocation's own paths.

No offline age identity is needed on the source. A signed ciphertext set does not
by itself prove age authentication, off-host custody or working-service recovery.

## Explicit source installation

1. Review the final commit and required hosted CI; select the running release.
2. For the Spaces-only path, create the private publication directory, UID 10001,
   mode 0700. For a separate read-only SSH account, use the persistent reader-group
   model below instead. Set BM_ONLINE_PUBLICATION_ROOT.
3. Generate the online Ed25519 signing key with an approved host tool. Install the
   private file root-owned, group 10001, mode 0640; set BM_ONLINE_SIGNING_KEY_FILE.
   Independently pin the public key and record its fingerprint on the receiver.
4. Put those path settings in root-owned mode-0600
   /opt/laila26/config/online-backup.env. The existing protected runtime file
   supplies the admin connection and public age recipient. Never paste credentials.
5. Run one online capture and independently verify it before installing/enabling
   the optional source service/timer definitions in infra/staging/systemd.

The source timer is every five minutes. With four-minute capture and transfer
deadlines plus one-minute publication polling and five seconds of clock
uncertainty, the scheduling budget is 845 seconds. Lock delays, real I/O,
provider throughput and service load must still be measured before asserting a
fifteen-minute recovery point.
Keep the existing daily coordinated backup throughout qualification. No automatic
retention deletes online sets or the last verified recoverable set.

## Executable restricted receiver

An existing authorized separate recovery host can use
ops/run-online-receiver.mjs. The source's backup-read-command.mjs is a fixed forced
SSH command under a dedicated read-only account. Only list, paginated list and
get of explicitly named signed/encrypted artifacts are allowed. There is no shell,
forwarding, upload, arbitrary path or delete operation. Review parent ownership
and read-only ACLs before enabling the account.

The receiver pins SSH host keys, identity and Ed25519 public key, forbids interactive
authentication/forwarding, and has a four-minute deadline. Its mode-0600 JSON
profile contains:

| Field | Required value |
|---|---|
| format | bm-restricted-backup-receiver-v1 |
| host, user, port | Exact approved source identity |
| privateKeyFile, knownHostsFile | Dedicated read key and independently pinned source host key file |
| publicSigningKeyFile | Pinned Ed25519 verification key |
| source | Exact approved 40-character release SHA |
| destinationRoot | Existing private receiver directory |
| clockUncertaintyMs | Independently measured upper bound, 0–5000 ms |
| failureDomainEvidenceReference | Protected operator evidence of a separate failure domain |

For SSH retrieval, install a dedicated non-owner account whose UID differs from
10001 and a dedicated reader group whose GID differs from the signing/config
group 10001. Set BM_BACKUP_READER_GID to that reader GID. The publication root is
UID 10001, dedicated reader GID, mode 2750 (setgid); every new capture directory
and ciphertext file inherits the group. Before atomic publication, the publisher
verifies inheritance, makes the completed directory 0750 and every one of its
eleven encrypted/signed files 0640. The reader has read/traverse access without
write access to old or future sets. The signing private key remains separate,
root:10001 mode 0640; curated runtime configuration is not exposed to this group.
The wrapper refuses mismatched root owner/group/mode or group 10001.

Review the full parent traversal chain without granting read access to secrets.
Install only the fixed forced SSH reader command, with restrict/no forwarding,
and confirm under the actual account that list works and a named ciphertext hash
matches. Verify that this account cannot read the signing key or private runtime
file and cannot create/replace a published object. That actual OS-account/SSH
proof is an operational gate; unit permission-bit tests and same-process stream
fixtures do not prove the live account was installed correctly. A mode-0700
private source without BM_BACKUP_READER_GID deliberately supports no separate
SSH reader and is suitable for the root-operated Spaces publisher.

Run node infra/staging/ops/run-online-receiver.mjs followed by the private profile
path. Signed metadata is authenticated before ciphertext download. Every file is
fsynced and destination bytes verified again before atomic completed publication.
Interrupted, oversize or corrupt transfers cannot advance the point; only this
invocation's unpublished scratch is cleaned. Previously accepted sets remain.
Timer retries reverify existing bytes and preserve the original captured boundary.

After successful integrity verification, accepted-status.json is atomically
recorded with the original boundary, verification time and operator failure-domain
evidence reference. This receipt claims no age decryption or full-service restore.
If monitoring runs elsewhere, securely mirror only this technical receipt into
its dedicated BM_OFFHOST_RECEIPT_ROOT. A source publication folder is not a receiver
receipt. Age is recalculated from capture, never transfer time.

The receiver service/timer definitions assume an explicitly installed bm-recovery
account, pinned Node, private profile under /etc/laila26 and private destination
/var/lib/laila26/recovery. No account or live transfer was created in this work.

The executable transports are restricted SSH and the separately documented
version-pinned Spaces/S3 path in spaces-backup-transport.md. Both require real
provider/account permission and recovery evidence; synthetic fixtures do not
establish off-host protection.

## Monitoring and held alerts

The explicit operational-monitor.sh entry point selects monitor.compose.yaml.
Its fixed read-only technical aggregates measure web/worker readiness, due-job
lag, stale leases, unresolved quarantine including PNC/OCR, failed/unknown notice
sends and recent auth-route 5xx responses. The protected ops connection is never
exposed through a generic SQL API or operator business-data view. Filesystem space
and a random fsync/read/remove canary verify evidence storage. The monitor checks
the independent receipt's original boundary plus clock uncertainty against 900 s.

MONITOR_ALERT_SEND_ENABLED defaults false. Before enabling delivery, install the
owner's explicit authorization, exact verified primary-owner user/tenant binding
and approved sender in secure configuration. The existing Resend adapter gets
constant technical content and a stable fifteen-minute idempotency key; no tenant
names, customer financial data, private filenames or raw provider diagnostics.
Unknown sends remain unknown. Provider acceptance does not prove inbox delivery.

The monitor probes and reports web/worker readiness before attempting a database
connection, so a DB failure does not erase those results. A separate HTTPS
heartbeat/failure adapter needs no database or customer identity. It is held by
default; install the owner's independent monitoring destination through
MONITOR_SIGNAL_ENABLED and MONITOR_SIGNAL_URL in private configuration.
The optional monitor and receiver services route OnFailure to the independent
host-level failure service, whose root-owned mode-0600 monitor-signal.env works
even when the database or Docker collector cannot start. No URL/token is logged.
Normal cycles send heartbeats through the same adapter when enabled. Provider
acceptance remains distinct from observed notification and missed-heartbeat
escalation. The receiver also refuses a destination filesystem ≥80% used; its
technical receipt carries measured receiver storage pressure.

The optional monitor timer is every minute. Installation, independent service
reachability and genuine delivery evidence remain operational gates.

## Recovery proof and selective guard

recovery-measurements.mjs assesses dated observation packets. RTO starts at the
incident and includes provisioning. It ends after sign-in, authorized read,
idempotent write, worker effect, evidence reconciliation, runtime-role audit and
optimizer-statistics checks with evidence references. RPO uses incident time
minus the original boundary plus clock uncertainty. Synthetic/same-host/incomplete
observations cannot pass its live target flag.

The selective-repair guard fingerprints every tenant_id table, tenant row, shared
identity/control table and migration history, returning counts/hashes only.
[The bounded restore-forward engine](tenant-selective-recovery.md) now performs
actual owner-approved missing-history-row/original-file repair, with existing
value conflicts refused and shared/security/control state preserved. It appends
an immutable operator-attributed request receipt and verifies the guard within
the transaction. Its real synthetic probe recovers a missing canonical Safe Drop
and original-command receipt plus corrupt evidence, with unrelated customer and
shared identity/security data unchanged. It remains a limited maintenance tool,
not automatic reconciliation of arbitrary changed/corrupt financial history.

A separate-server working-service restore, live selective-repair acceptance,
delivered alert, live source clock and off-host transfer/freshness measurements remain open
until observed. Completion of pg_restore alone closes none of those gates.

## Repeatable evidence

Run node --test tests/recovery/*.test.mjs for failure, deadline, config stability,
key/signature/tamper, interrupted transfer, idempotent destination verification,
unchanged captured age, monitor/held-alert and recovery-proof scenarios.

The real synthetic probe is tests/recovery/online-capture-probe.mjs. Set
BM_ONLINE_PROBE_ISOLATED_ACK to isolated-synthetic-cluster and
BM_ONLINE_PROBE_DATABASE_URL to a dedicated loopback PostgreSQL 18.6 postgres
database with a synthetic _admin user. Supply exact 18.6 pg_dump/pg_restore and
age 1.2.1 through PATH, then run the script. Do not print the URL or private keys.

Executed 8 December 2026: a concurrent write committed while the snapshot was
open; original evidence, document bytes and a distinct ready export bundle all
recovered, newer original/export reference/files excluded; all nine age artifacts authenticated; real restricted-protocol copy,
pg_restore and ANALYZE passed; target-only fingerprint change passed and unrelated
customer change refused. Real filesystem canary and technical collector SQL also
ran. The probe removed only its random databases and plaintext scratch. All data
and HTTP/provider fixtures were synthetic and on one host, so this proves no
live service compatibility, separate-server RPO/RTO or delivered alert.

## Rotation, rollback and incidents

Rotate signing/retrieval credentials separately from offline age identities.
Retain old public keys and decryption identities required by retained sets.
Verify a new complete received set and recovery access before retiring a key.
Changed release SHA or signing key requires explicit receiver repinning.

On capture/transfer/tamper/staleness failure, preserve the last accepted set and
technical evidence. Repair access/storage/producer failures and retry without
changing the captured timestamp. Roll back by stopping only optional timers and
overlay services; preserve the daily backup, every completed set, receipt,
database, original evidence, release record and retained key. Live restoration,
destructive retention, production deployment and real customer communications
still require the corresponding owner authorization.
