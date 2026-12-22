# V1 staging deployment runbook

Status: implementation package for `staging.laila26.com`; execution against the
real server, DNS, Resend, GitHub, Cloudflare, or any account requires separate
human authorization. The package does not perform first-business bootstrap as
part of deployment.

License release preparation (2026-12-08): the current candidate migration head
is `259_location_licenses.sql`. Migrations001–258 retain their published bytes;
256–258 contain the reviewed resource, archive and cancellation corrections.
Onboarding246 retains its original name; the unmerged license246 filename was
never a valid historical release identity. Build, verification and backup/release
records derive the exact candidate head from the complete tracked source inventory.
Take the coordinated database/object backup before migrating; migrations remain
forward-only, and prior backup/release identities must never be relabeled.

Historical phase1/1b/1c preparation (2026-11-03) used head245; historical frontend
preparation (2026-10-30) used head094. Their earlier upgrade examples are retained
as history. Current tools enforce the actual approved source inventory.
The historical upgrade examples below describe earlier releases, not the current
database state. Inspect the live release and ledger before choosing an upgrade
path. A populated upgrade requires a coordinated DB/object backup and measured
restore verification; local synthetic checks do not satisfy production recovery.
The existing rollback wrapper requires equal migration heads and must reject
an older application record after this schema upgrade. Prepare a compatible
forward-remediation package before deployment. Production target/access,
BM-028/029/030 acceptance, recovery evidence and genuine Linux image validation
remain separate release prerequisites.

License integration (8 December 2026): the approved candidate migration head is derived from its complete tracked source inventory, as documented in [source release migrations](source-release-migrations.md). License metadata, immutable history, reminder schedules and delivery receipts remain in the coordinated database backup. Retained license originals reuse the private document object catalog and coordinated file archive; restore verification must match the recorded source head, checksums and complete object inventory. An older release record must not be relabeled after this forward schema upgrade.

## Fixed topology and trust boundary

The target is Ubuntu 24.04 LTS on the reviewed 4-vCPU/8-GB/154-GB host. Docker
Server must be `29.8.1` and Compose must be `5.5.1`. The Compose project is set by
the validated `COMPOSE_PROJECT_NAME` profile. Caddy alone publishes the validated
HTTP/HTTPS ports. Web, worker
and PostgreSQL publish no host port. The `app` and `data` networks are internal;
PostgreSQL is attached only to `data`.

PostgreSQL 18.6 uses the named `postgres-data` volume. Caddy certificates use
`caddy-data`. Private evidence is not a Docker volume: both web and worker mount
the pre-created host directory `/opt/laila26/data/private-evidence`. Keep it on
encrypted host storage, root-owned with an application-writable restricted group,
and never serve or list it from Caddy. The application enforces a 20 MiB evidence
limit; Caddy permits 21 MB to allow request overhead.

The web service is declaratively attached to the pre-existing external Docker
bridge named by `BM_MAIL_EGRESS_NETWORK` (`laila26-staging-mail-egress` in the
reviewed profile). Preflight requires that manually managed network before a
deployment, and Compose reattaches web whenever the container is recreated. Worker,
PostgreSQL, and operations services are not attached to it. A Docker network name
does not restrict destinations to Resend; use a separately reviewed host firewall
or egress proxy if destination allowlisting is required.

Application images are deployed only by manifest digest and carry the canonical
GitHub source plus exact 40-character OCI revision/version label. Node, PostgreSQL
and Caddy bases are digest-pinned. Web and worker run as UID/GID 10001, with read-only roots,
tmpfs scratch/cache, all capabilities dropped and `no-new-privileges`. PostgreSQL
retains only the capabilities required by its official entrypoint and has a
read-only root with explicit data/tmp/runtime writes. JSON logs are
limited to five 10-MiB files per container.

## Configuration and secrets

LIC-01 staging repair: the `recovery-status` workflow choice invokes the existing
installed helper's `status` command, which runs the candidate's read-only recovery
report. This works with older helpers without installing a privileged replacement.
The report is invoked with Bash so a source archive's 0644 file mode is supported;
an actual report failure still fails the workflow.

License reminder email is independent of general operational notification email.
The reviewed staging Compose profile enables `LICENSE_REMINDER_EMAIL_ENABLED`
for the existing feature's explicitly selected, currently authorized recipients.
`LICENSE_REMINDER_EMAIL_FROM` defaults to the existing verified sender and may be
overridden in the private environment. It reuses the existing `RESEND_API_KEY` and
HTTPS `APP_ORIGIN`; general notice email stays off. Other worker configurations
remain disabled unless explicitly enabled; missing sender/key/origin refuses an
enabled configuration rather than silently dropping mail. In-app license reminders do not
require external delivery configuration. A configured sender is not delivery proof:
verify a scheduled owner test reminder in the app and provider/recipient evidence.

Use [staging.deployment.env.example](../../infra/env/staging.deployment.env.example)
for the non-secret deployment profile and [staging.env.example](../../infra/env/staging.env.example)
for secrets. Install them outside the checkout as
`/opt/laila26/config/staging.deployment.env` (`root:root`, `0644`) and
`/opt/laila26/secrets/staging.env` (`root:root`, `0600`). See
[secrets-manifest.md](../../infra/staging/secrets-manifest.md) for owners,
generators, consumers and rotation.

The four database passwords and URLs are distinct:

- `postgres` administration is used only by initial role provisioning, disposable
  restore verification and temporary bootstrap login management.
- `bm_migrator` owns the database/schema and runs forward migrations. It inherits only the
  `bm_queue_executor` and `bm_bootstrap_owner` no-login roles whose owned objects are
  replaced by later immutable migrations; it is not superuser, `CREATEDB`, `CREATEROLE`,
  or `BYPASSRLS`.
- `bm_web_runtime` is only a member of `bm_app`.
- `bm_runtime` and `bm_test_runtime` are inert `NOLOGIN` compatibility grantees required by the immutable historical auth migrations; the migration finalizer copies only their auth-schema privileges directly to `bm_web_runtime`.
- `bm_worker_runtime` is only a member of `bm_worker`.
- `bm_observer` has only database connect, migration-schema usage and SELECT on
  `bm_migrations.applied`; health/status cannot apply migrations or mutate data.

The PostgreSQL superuser password is never an application password. Web never
receives admin, migrator or worker secrets. Worker never receives web, admin or
migrator secrets. `BM_BOOTSTRAP_DATABASE_URL` is forbidden in the persistent
file; it lives only in root-readable `bootstrap-once.env` during the reviewed
one-time procedure.

Preflight refuses blank/placeholder/development/capture/localhost/malformed
configuration, incorrect host/origin/from values, credential reuse, persistent
bootstrap credentials, wrong tool versions, wrong commit, insufficient disk,
missing private directories, and an invalid Compose model. Never run `docker
compose config` without `--quiet`: rendered output can contain interpolated
secrets.

Complete environment inventory:

| Scope | Variables |
|---|---|
| Compose/runtime fixed by reviewed topology | `BM_ENV`, `WEB_PORT`, `PORT`, `WORKER_PORT`, `WORKER_POLL_INTERVAL_MS`, `WORKER_ENABLED`, `PRIVATE_OBJECT_STORAGE_ROOT`, `AUTH_MAIL_MODE` |
| Deployment profile | `COMPOSE_PROJECT_NAME`, `BM_CADDYFILE_SOURCE`, `STAGING_HOST`, `BM_HTTP_BIND`, `BM_HTTP_PORT`, `BM_HTTPS_BIND`, `BM_HTTPS_PORT`, `BETTER_AUTH_URL`, `BM_EVIDENCE_HOST_PATH`, `BM_BACKUP_HOST_PATH`, `BM_RESTORE_HOST_PATH`, `BACKUP_AGE_IDENTITY_HOST_PATH`, `BM_MAIL_EGRESS_NETWORK` |
| Persistent root-readable configuration/secrets | `POSTGRES_DATABASE`, `POSTGRES_PASSWORD`, `POSTGRES_ADMIN_DATABASE_URL`, `MIGRATION_DATABASE_PASSWORD`, `MIGRATION_DATABASE_URL`, `DATABASE_PASSWORD`, `DATABASE_URL`, `WORKER_DATABASE_PASSWORD`, `WORKER_DATABASE_URL`, `OBSERVABILITY_DATABASE_PASSWORD`, `OBSERVABILITY_DATABASE_URL`, `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, `AUTH_RP_ID`, `AUTH_RP_ORIGIN`, `AUTH_TRUSTED_PROXY_CIDRS`, `AUTH_MAIL_FROM`, `RESEND_API_KEY`, `ANTHROPIC_API_KEY` (optional, worker only), `ACME_CONTACT_EMAIL`, `BACKUP_AGE_RECIPIENT` |
| Immutable release identity | `BM_RELEASE_FORMAT`, `BM_RELEASE_SHA`, `BM_MIGRATION_HEAD`, each `BM_{WEB,WORKER,OPS,CADDY}_{IMAGE,DIGEST}`, `BM_CADDYFILE`, `BM_CADDYFILE_SHA256`, plus the exact profile values above except `BM_CADDYFILE_SOURCE` |
| Operator-only controls | `BM_STAGING_SECRETS_FILE`, `BM_STAGING_DEPLOYMENT_FILE`, `BM_RELEASE_FILE`, `BM_RELEASE_STORE`, `BACKUP_SET`, `BM_BOOTSTRAP_SECRETS_FILE`; `BM_DEPLOY_FAIL_STAGE` is test-only |
| Temporary bootstrap file/service | `BM_BOOTSTRAP_DATABASE_URL`, `FIRST_BUSINESS_OWNER_EMAIL`, `FIRST_BUSINESS_LEGAL_NAME`, `FIRST_BUSINESS_DISPLAY_NAME`, `FIRST_BUSINESS_LOCATION_NAME`, `FIRST_BUSINESS_ADDRESS`, `FIRST_BUSINESS_TIMEZONE`, `FIRST_BUSINESS_CURRENCY`, `FIRST_BUSINESS_LOCATION_TYPE`, `FIRST_BUSINESS_BUSINESS_DAY_CUTOFF`, `FIRST_BUSINESS_PNC_WINDOW_CUTOFF` |
| Explicitly forbidden in deployed processes | `AUTH_TEST_CAPTURE_TOKEN`, `TEST_MIGRATION_DATABASE_URL`, `TEST_DATABASE_URL`, `TEST_WORKER_DATABASE_URL`, `TEST_BOOTSTRAP_DATABASE_URL`, `BM_POSTGRES_PORT`, `BM_INFRA_MODE`, `BM_POSTGRES_BIN` |

The validator accepts only two origin profiles: the reviewed public staging
values above, or the isolated Linux-QA tuple `staging.laila26.test` with an
`laila26_qa_` database, QA sender and nonfunctional `re_qa_` token. The QA
profile exists only for local/internal-CA validation and is not deployment
authorization.

For isolated QA use exactly `COMPOSE_PROJECT_NAME=<task-owned-name>`,
`STAGING_HOST=staging.laila26.test`, loopback binds, ports `18080`/`18443`, and
`BM_CADDYFILE_SOURCE=/opt/laila26/.../infra/staging/Caddyfile.qa`. Do not edit
the source Caddyfile remotely. Map the hostname to `127.0.0.1` for the request;
`profile-curl.sh` retrieves the task-owned Caddy internal root CA into a temporary
file, uses `--cacert`/`--resolve`, and removes it. Never install the QA CA as a
system/global trust anchor.

Production uses the same variable classes but its own independently generated
credentials, origin/domain, mail configuration, storage, backup recipient and
release identities. Never copy staging values to production. The tracked legacy
`infra/env/production.env.example` remains a future shape, not deployment
authorization; this ticket does not create or deploy a production account.

## DNS and TLS

For the initial deployment, create the `staging.laila26.com` A record pointing to
`167.172.30.42` in Cloudflare with proxying **off** (DNS only). Confirm the host
firewall allows public 80/443 only and SSH only for the reviewed `deploy` user.
Caddy obtains and renews public TLS automatically. Its admin API listens only on
container loopback; certificate state is persistent.

After HTTPS, passkeys, uploads and real email login pass while DNS-only, Cloudflare
proxying may be enabled as a separately reviewed change. Set SSL/TLS mode to
**Full (strict)**, keep origin HTTPS, preserve WebSockets/HTTP methods and the
21-MB-or-higher body limit, then repeat all smoke tests. Never select Flexible.
If trusted proxy ranges change, review `AUTH_TRUSTED_PROXY_CIDRS`; do not trust a
client-supplied forwarding header.

## Build and deploy

Commands below are run from the exact approved release checkout. Shell files need
not carry a Git executable bit; invoke them explicitly with `bash`.

1. Verify `git rev-parse HEAD` is the human-approved SHA and the full normal CI
   gate passed for that same SHA.
2. Create `/opt/laila26/data/private-evidence`, `/opt/laila26/backups`,
   `/opt/laila26/restore-verify`, `/opt/laila26/releases`, `/opt/laila26/config`
   and `/opt/laila26/secrets` with restricted ownership. The restore directory
   must be empty before and after every drill. Keep the offline age identity a
   regular non-symlink file owned by the deployment operator (`root` outside the
   `.test` QA profile), group-owned by numeric GID `10001`, and mode `0640`.
   This grants read access only to the non-root operations container principal;
   no web or worker service mounts the identity.
3. Run `bash infra/staging/bin/build.sh`. This produces web, worker and operations
   images plus ignored `.release.env` with exact immutable identities.
   The copied Caddyfile is public configuration (never a secret): its release
   directory is mode `0755` and the immutable file is mode `0444` so Docker user
   namespace mappings can traverse and read the bind mount. The release record
   itself remains mode `0600`.
   In a normal checkout it requires a clean Git HEAD. In archive-only QA, set
   `BM_SOURCE_ARCHIVE`, `BM_SOURCE_ARCHIVE_SHA256`, and `BM_SOURCE_COMMIT`; the
   builder verifies the bundle checksum and compares the complete extracted tree
   (excluding only generated dependency/build/test directories) before using the
   supplied exact commit identity. A mismatch stops before any image build.
4. Run `sudo BM_STAGING_SECRETS_FILE=/opt/laila26/secrets/staging.env bash
   infra/staging/bin/preflight.sh`.
5. Run `sudo bash infra/staging/bin/deploy.sh`. It safely starts only PostgreSQL,
   even if its prior container was stopped, and inspects the persistent volume
   without migrating. Populated state requires a coordinated encrypted database/
   evidence backup and offline verification before migration; only a truly empty
   first deployment skips the nonexistent backup. Role provisioning is idempotent, migrations
   acquire the repository advisory lock, validate stored checksums and safely skip
   previously applied files. There is no reset and no bootstrap invocation.
6. Migration `259_location_licenses.sql` must be the verified candidate head before
   web/worker start. Both depend on successful completion of the migration job,
   not a sleep.
7. The candidate remains `pending.env` until start, read-only migration-head
   health and profile-aware TLS smoke pass. Only then is it promoted to
   `current.env`; failure restores the former application/Caddy release. Run `bash infra/staging/bin/health-check.sh`, `bash
   infra/staging/bin/smoke-test.sh`, and `bash infra/staging/bin/status.sh`.

A populated database upgrade always requires the encrypted backup first. Before a
052-to-055, 053-to-055, or 054-to-055 upgrade, that recovery set is verified against the exact
old head recorded in its manifest; it is not rejected for differing from the
candidate and is never relabelled as 055. The deployment wrapper invokes the
bounded historical-release validation mode only for the former release backup;
candidate build/preflight/promotion continues to require exact head 055. The
restored drill must prove that same
old head before migration proceeds. Never
edit migrations `001`-`054`, delete `bm_migrations.applied`, transfer ownership by
hand, or run a destructive reset. A checksum mismatch is a stop condition.

## First email login and one-time business bootstrap

Before enrollment, verify `login@auth.laila26.com` is a Resend-approved sender with
reviewed SPF/DKIM/DMARC. Do not request a code until the bounded enrollment command
has completed; public signup remains disabled and an unknown email sends no mail.

Create `/opt/laila26/secrets/bootstrap-once.env` from the tracked template with a
new role name `bm_bootstrap_runtime_YYYYMMDD_<random>` and distinct strong password
in its URL. Set root ownership and mode `0600`, then:

Set `BM_FIRST_OWNER_EMAIL=elghanaminc@gmail.com` in that same one-time file. Then:

1. `bash infra/staging/bin/bootstrap-provision.sh` creates/enables only that login,
   grants only `bm_bootstrap_executor`, and rejects business/worker/owner authority.
2. `bash infra/staging/bin/enroll-first-owner.sh` runs the bounded pre-enrollment.
   Its only successful output is `First-owner enrollment completed.`; it creates
   one active, unverified authentication identity and no tenant or business authority.
3. With `AUTH_MAIL_MODE=external`, the owner requests a real code at `/sign-in`.
   Confirm Resend delivery and successful one-time verification without recording
   the OTP, API key or provider body. Confirm logs contain none of them.
4. Only after the identity is verified, `bash infra/staging/bin/bootstrap-run.sh`
   invokes the fixed reviewed inputs:
   owner `elghanaminc@gmail.com`; legal/display name `Elghanam INC.`; location
   `Crown Belair`; address `5901 Belair Rd, Baltimore, MD 21206`; timezone
   `America/New_York`; currency `USD`; gas-station type; midnight business cutoff;
   10 PM PNC cutoff.
5. The wrapper verifies exactly one bootstrap record, tenant, legal entity,
   location, primary-owner membership and completion event.
6. Immediately run `bash infra/staging/bin/bootstrap-revoke.sh`. It revokes executor
   membership, sets `NOLOGIN`, terminates that login's sessions, verifies both
   conditions and deletes only `bootstrap-once.env`.
7. Independently prove a new connection fails and `SET ROLE
   bm_bootstrap_executor` fails for the disabled login. Never remove permanent
   `bm_bootstrap_owner` or `bm_bootstrap_executor` roles.

Afterward perform owner desktop and 390px-wide mobile browser checks for sign-in,
navigation, operations, POS/evidence upload/download, schedules, workforce, pay,
administration and sign-out. Verify worker settlement of a synthetic evidence job.
No schedule or application state may be described as physical attendance.

## Disk cleanup (prune)

`bash infra/staging/bin/prune.sh` (helper and workflow step `prune`) runs automatically before every `build`. It keeps
the images of the release being built and of the current, previous and pending releases (so rollback still works)
and of every existing container, then removes other `laila26-web`/`-worker`/`-ops` images, dangling layers and build
cache older than 72 hours (all build cache if free space is still under 40 GiB). It never touches the database,
evidence files, backups or release records. It prints free space before and after. Preflight still requires 20 GiB.

## Backup, retention and off-host recovery

`bash infra/staging/bin/backup.sh` records the running writer set and stops web,
worker, Caddy and mutation-capable one-shot services. It keeps them quiesced
across both snapshots, restores their prior state on every failure, and uses the backup/admin connection (required to
bypass forced row security for a complete logical export) and streams `pg_dump`
directly into age encryption;
no plaintext dump file is created. It separately streams the private-evidence tree
into an encrypted archive. The canonical JSON manifest is itself age-encrypted;
it binds the backup-set directory, exact release, migration head, coordinated
start/completion boundary, writer state, exact artifact names, byte sizes,
checksums and evidence-tree identity. A completed set contains exactly
`database.dump.age`, `private-evidence.tar.gz.age`, and `manifest.json.age`.
A failed pipeline removes the incomplete set. Database credentials are provided through a 0600
temporary pgpass file, never process arguments.

Mount the offline-held age identity only for verification and run:

- `bash infra/staging/bin/backup-verify.sh <set>` to decrypt/authenticate the
  manifest in tmpfs, reject renamed/substituted/extra/missing artifacts, and validate exact sizes/checksums and both archive
  formats without retaining plaintext.
- The same prefix with `restore-verify.sh <set>` to create an exact-name disposable
  database, restore it, reconcile every authoritative evidence storage key, size
  and SHA against the restored tree, and strictly drop only that disposable
  database plus all plaintext on EXIT/INT/TERM. Cleanup failure fails the drill.

Before a restored database serves application traffic or a representative load,
prepare its optimizer statistics in the secured recovery environment. Default
PostgreSQL dumps omit those statistics. After restore and the approved forward
migrations, run `ANALYZE` against the exact restored database with the existing
protected administrative connection, then verify table statistics and unchanged
business counts, migration identity and financial reconciliation. Record this
step and its duration as part of recovery; do not wait for automatic analysis
while users or workers encounter avoidable timeouts. This does not authorize
maintenance on the live database or change application query/lease budgets.
See [PostgreSQL18 pg_restore](https://www.postgresql.org/docs/18/app-pgrestore.html)
and [pg_dump statistics options](https://www.postgresql.org/docs/18/app-pgdump.html).

Retain 14 daily, 8 weekly and 12 monthly verified backup sets unless the data owner
approves a stricter policy. Do not automate deletion until an off-host copy and a
newer verified restore both exist.

Recovery targets (audit OPS-04, corrected 28 Nov 2026). The stations use this
environment for real work, so the accepted targets are D-11: RPO <=15 minutes and
full-service RTO <=4 hours (`docs/m0/07_ACCEPTANCE.md:63`). They are **not met yet**:

| Measured 28 Nov 2026 (backup set `20261128T151040Z-362f4e691529`) | Value |
|---|---|
| Schedule | one coordinated set a day, 03:17 UTC (10:17 PM New York), so up to 24 h of work can be lost |
| Service pause per set (caddy stopped → caddy started) | 56 s: capture 33 s, authenticated verify 9 s, restart and migrate check 11 s |
| Restore into a disposable database with evidence reconciliation | 32 s; all 519 referenced files matched, 1 unreferenced upload left over |
| Off-host copy | none yet (Spaces approved by the owner 27 Nov; needs DigitalOcean access) |

Meeting RPO <=15 minutes needs the online capture (`online-backup-boundary.mjs`,
no writer pause) running at least every 10 minutes and copied off the host, plus a
restore drill on a separate server. A timer every 15 minutes alone cannot meet it.
Until then, record each drill's numbers here.

`node infra/staging/ops/retention-plan.mjs /opt/laila26/backups` produces a
read-only 14-daily/8-weekly/12-monthly keep plan over complete backup sets. Its
`eligible_for_deletion_review` output is not deletion authorization: independently
prove the off-host copy and newer verified restore prerequisites, then obtain the
data owner's approval before removing any set.

Install executable backup/retention and local-alert schedules with
`sudo bash infra/staging/bin/install-schedules.sh`; inspect them with
`bash infra/staging/bin/schedule-status.sh`; remove only the units/timers with
`sudo bash infra/staging/bin/remove-schedules.sh`. Removal retains backups,
volumes, release records and data. Units are root-owned mode `0644` and execute as
`root` so they can read mode-`0600` secrets and the mode-`0640`, GID-`10001`
recovery identity. Services use
`UMask=0077` and send failures to the local journal through `systemd-cat`.
External alert/provider forwarding is an operator integration
boundary and is not mutated by this package.
Retention deletes a complete eligible set only when matching root-controlled
markers `<set>.offhost-verified`, `<set>.restore-verified`, and
`<set>.owner-approved` all exist under `/opt/laila26/retention-approvals`; absent
markers retain the set without failing the daily backup. Removing the schedule
does not remove approval markers or backup data.

Backups must not live only on the Droplet. The human owner must select an encrypted
off-server provider. Required interface: authenticated upload/download of opaque
`.age` files and manifest, checksum preservation, versioning/retention, access
logging, least-privilege write credentials, and a separate recovery identity.
Provider and credential choice remain a human decision; this package contacts no
provider and invents no provider credential.

## Monitoring and alerts

Enable DigitalOcean host monitoring without granting it application/database
credentials. Alert the reviewed operator on disk >80% (critical >90%), memory
pressure/swap, sustained CPU, Droplet unreachable and unexpected reboot. Add an
external HTTPS check for `/api/health` and `/api/ready` with certificate-expiry
warnings at 30/14/7 days. Run status/health at a reviewed cadence and alert on:

- unhealthy/restarting PostgreSQL, web, worker or Caddy;
- worker `/ready` failure or queue backlog/failure growth;
- migration head other than candidate `259_location_licenses.sql` after migration, or any checksum mismatch;
- evidence write probe failure or evidence filesystem >80%;
- backup job failure, missing daily manifest, failed checksum/restore drill, or
  missing off-host receipt;
- PostgreSQL connection saturation (review pools before 70% of max connections);
- certificate renewal errors and any non-2xx HTTPS readiness result.

Application diagnostics must remain redacted. Do not log URLs, passwords, API
keys, OTPs, private evidence paths/bytes, payroll/private advance data or request
bodies. `logs.sh` is bounded to named project services and defaults to 200 lines.

## Failure and rollback matrix

- **Application-only failure:** use `rollback.sh`. It accepts only the complete
  immutable previous record, verifies application digests/source/revision,
  Caddy digest and copied Caddyfile checksum, checks migration compatibility,
  replaces web/worker/Caddy, and runs health/TLS smoke before atomically swapping
  bookkeeping. Failure restores the former current release and leaves PostgreSQL/
  evidence untouched.
- **Reverse-proxy failure:** validate the previous Caddyfile/image, restore only
  Caddy from the recorded release, retain certificate volumes, then rerun HTTPS
  and header checks.
- **Migration failure before commit:** the per-file transaction rolls back; fix
  forward, verify `bm_migrations.applied`, and rerun. Never edit a recorded file.
- **Successful forward-only migration then application failure:** deploy a
  compatible previous app only if it supports the new schema; otherwise ship a
  forward application fix. Migration rollback is not claimed safe.
- **Deploy failure after migrations started:** `deploy.sh` restarts the former
  release automatically only when its migration head equals the new one. When the
  heads differ it stops web, worker and Caddy instead (PostgreSQL keeps running,
  nothing is deleted), prints the forward-fix instruction and exits non-zero. Ship
  a corrected release through the normal steps, or restore the pre-deploy backup
  that `deploy.sh` took for a populated database.
- **Database corruption:** stop web/worker writes, preserve evidence, select a
  verified encrypted set, restore to a disposable database first, then follow an
  approved full recovery/change window. Reconcile evidence against the same set.
- **Evidence-storage failure:** make uploads unavailable, preserve database and
  failed storage, restore evidence to a new restricted path, verify checksums and
  worker reconciliation before remounting. Do not mark missing bytes clean.
- **Resend outage:** keep capture mode forbidden, report sign-in degradation,
  retry only within provider policy, and restore external mail. Do not log OTPs or
  bypass verified email.
- **Worker outage:** keep web available only if queue growth is monitored, repair
  worker/readiness, and allow durable claims to resume. Do not manually mark jobs
  successful.

For database/evidence recovery, stop and obtain human approval before changing the
live target. Docker cleanup must remain scoped to the validated
`COMPOSE_PROJECT_NAME`; never use broad
volume/image/system pruning. Named database, evidence and certificate state are
preserved by normal deploy and application rollback.

## Pre-remediation evidence and R1 release boundary

The r17 isolated Linux/Docker aggregate on 2026-09-27 exercised pre-commit source
based on `95fa80425c9a41f3362646a052123a4043e8d4b8`. It did not independently
validate candidate `63dd6f2` and cannot validate this R1 remediation. Its command was the repository's unmodified
`corepack pnpm check`; both the check and enclosing command exited zero. It passed
environment validation, lint, all workspace typechecks, contract validation,
33 unit files / 464 tests, migrations through 051, 32 integration files / 593
tests, all production builds, and 65 browser/API tests. The test outage database
was removed and the final task-owned Docker inventory was 0 containers, 0
networks and 0 volumes.

Evidence and the independently verified sentinel are retained at
`/opt/laila26/qa/checks/95fa8042-r13-aggregate/.local/aggregate-evidence-r17`.
Sentinel: `V1_STAGING_DEPLOYMENT_R17_AGGREGATE_PASSED`. See
`docs/engineering/V1-staging-deployment-handoff.md` for hashes and the complete
candidate handoff.

This historical evidence describes the implementation environment only. A fresh
full aggregate using the exact final committed R1 HEAD is mandatory, and tracked
files must not change after it passes. Neither result is
authorization to push, merge, publish, change DNS, request a public certificate,
send email, run first-business bootstrap, or mutate DigitalOcean, Cloudflare,
Resend, GitHub or another provider. Rerun the full aggregate if executable tracked
deployment behavior changes; documentation-only evidence recording does not
invalidate it.

## Finding slow queries (security and performance review M4, 20 Dec 2026)

Postgres runs with sizes for its 2 GB container and logs any statement slower than 500 ms, without parameter values.
Query statistics are kept in the maintenance database `postgres` (never in the business database, so backups are
unchanged). On the server, as an admin:

```
docker exec -i "$(docker ps -qf name=laila26-staging-postgres)" psql -U postgres -d postgres -c "
  SELECT calls, round(total_exec_time) AS total_ms, round(mean_exec_time,1) AS mean_ms, left(query,120) AS query
    FROM pg_stat_statements ORDER BY total_exec_time DESC LIMIT 10;"
docker logs --since 24h "$(docker ps -qf name=laila26-staging-postgres)" 2>&1 | grep "duration:"
```

Review the top ten after a week of normal use. `SELECT pg_stat_statements_reset();` starts a new measuring period.
The settings take effect when the postgres container is recreated (the next deploy that changes compose does that;
Postgres restarts once, for a few seconds).
## Locking down the deploy key (security and performance review M2, 20 Dec 2026)

The staging deploy workflow now runs only from `main`, receives or deploys only commits already on `main`, pins its
actions, and sends one fixed command line per step. To make the server enforce that, install the SSH gate once:

1. GitHub > Actions > "Staging deploy" > Run workflow > step `stage-gate`. Note the printed `expected sha256`.
2. On the server as an admin:
   ```
   sha256sum ~deploy/laila26-ssh-gate.new        # must equal the printed value
   sudo install -o root -g root -m 0755 ~deploy/laila26-ssh-gate.new /usr/local/sbin/laila26-ssh-gate
   sudo -e ~deploy/.ssh/authorized_keys          # prefix the deploy key's line with:
   #   command="/usr/local/sbin/laila26-ssh-gate",restrict
   ```
   Keep an admin session open while you edit, so a mistake cannot lock you out.
3. Run the workflow step `probe`. It now prints the helper and gate checksums and the received releases. Any other
   command sent with the deploy key is refused and logged (`journalctl -t laila26-ssh-gate`).

GitHub settings the workflow file cannot enforce (Settings > Environments > staging):
- Required reviewers: you.
- Deployment branches and tags: Selected branches > `main` only.
- `STAGING_SSH_KEY`, `STAGING_KNOWN_HOSTS`, `STAGING_HOST` and `STAGING_USER` stored as **environment** secrets.
  Delete any repository-level copies (Settings > Secrets and variables > Actions > Repository secrets).
