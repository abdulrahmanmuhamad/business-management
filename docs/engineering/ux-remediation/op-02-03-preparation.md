# OP-02 and OP-03: preparation (not run)

Status: **Blocked on provider access and a recovery host** (OP-01 inventory, owner actions 2–4). No off-host cycle, alert delivery or
separate-host restore has been performed, and none is claimed. A synthetic test is not proof of a real off-host restore.

## OP-02: online off-host backups and alerts

Already in the repository and covered by tests: `ops/online-backup-boundary.mjs` (snapshot-consistent capture of the database and every
referenced object version), `ops/online-backup-set.mjs` (Ed25519-signed sealed set; freshness from the captured boundary plus clock
uncertainty against 900 s), `ops/backup-read-command.mjs` and `ops/backup-read-protocol.mjs` (read-only forced-command retrieval), and
`ops/backup-alerts.mjs` (stale/failed events for the bound owner).

Still needed, in order (each is an operator step once access exists):
1. Provision the Spaces bucket (versioning on), a write-only publishing credential and a separate read credential, as host secrets.
2. Generate the online signing key on the host and pin its public key on the recovery side (the runbook says what not to co-locate).
3. Install a capture timer at the cadence that measured duration supports. Target: a completed cycle every **10 minutes**. Keep the
   existing daily quiesced backup until a replacement is demonstrated (no retirement, no deletion).
4. Wire `backup-alerts.mjs` to the existing mail provider for the owner account and send **one** authorized test alert.
5. Evidence to collect for acceptance: several consecutive real off-host cycles with active writers; byte verification of referenced
   objects; an intentionally interrupted transfer and a tampered set, both of which must **not** advance freshness; delivered stale-point
   alert. Then `offhost-verified` markers can be written for retention.

Repository change ready for review once #263 merges: a `recovery-status` command in `laila26-release` and a matching option in
`staging-deploy.yml`, running the read-only `infra/staging/bin/recovery-status.sh` (added in OP-01, PR #273).

## OP-03: separate-host full-service and tenant recovery drill

Drill script (operator, isolated Droplet, external sends held):
1. Start a stopwatch at "recovery initiated". Provision the host from the documented image/configuration only.
2. Retrieve the newest off-host set with the read credential, verify the signature and the age authentication, restore the database
   and private objects, apply roles and grants, run `ANALYZE`, and start web and worker.
3. Verify sign-in, a read, a write and a worker job with synthetic validation accounts. Reconcile every authoritative evidence key, size
   and SHA. Stop the stopwatch at "usable service" (RTO), not at the end of `pg_restore`.
4. Exercise: one missing or corrupt object (it must be detected, not silently accepted), a lost source host, a partially finished job,
   and session/key recovery.
5. Selective customer recovery: restore the full set in isolation, extract one tenant's data and evidence, and apply a reviewed, audited
   repair to that tenant only. Verify that every other tenant is unchanged. Never roll every tenant back.
6. Record the measured RPO (accepted off-host point age at the incident) and RTO against ≤15 min and ≤4 h. Schedule repeats after material
   recovery changes.
