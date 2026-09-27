# V1 staging deployment runbook

Status: implementation package for `staging.laila26.com`; execution against the
real server, DNS, Resend, GitHub, Cloudflare, or any account requires separate
human authorization. The package does not perform first-business bootstrap as
part of deployment.

## Fixed topology and trust boundary

The target is Ubuntu 24.04 LTS on the reviewed 4-vCPU/8-GB/154-GB host. Docker
Server must be `29.8.1` and Compose must be `5.5.1`. The Compose project is always
`laila26-staging`. Caddy alone publishes TCP 80, TCP 443 and UDP 443. Web, worker
and PostgreSQL publish no host port. The `app` and `data` networks are internal;
PostgreSQL is attached only to `data`.

PostgreSQL 18.6 uses the named `postgres-data` volume. Caddy certificates use
`caddy-data`. Private evidence is not a Docker volume: both web and worker mount
the pre-created host directory `/opt/laila26/data/private-evidence`. Keep it on
encrypted host storage, root-owned with an application-writable restricted group,
and never serve or list it from Caddy. The application enforces a 20 MiB evidence
limit; Caddy permits 21 MB to allow request overhead.

Images are locally named by the exact 40-character Git SHA and carry the same OCI
revision/version label. Web and worker run as UID/GID 10001, with read-only roots,
tmpfs scratch/cache, all capabilities dropped and `no-new-privileges`. PostgreSQL
retains only the capabilities required by its official entrypoint. JSON logs are
limited to five 10-MiB files per container.

## Configuration and secrets

Use [staging.deployment.env.example](../../infra/env/staging.deployment.env.example)
as a names/explanations template. Create values on an approved local operator
machine, copy only the completed file to `/opt/laila26/secrets/staging.env`, and
set `root:root` mode `0600`. Do not put it in the release checkout. See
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
| Persistent root-readable configuration/secrets | `POSTGRES_DATABASE`, `POSTGRES_PASSWORD`, `POSTGRES_ADMIN_DATABASE_URL`, `MIGRATION_DATABASE_PASSWORD`, `MIGRATION_DATABASE_URL`, `DATABASE_PASSWORD`, `DATABASE_URL`, `WORKER_DATABASE_PASSWORD`, `WORKER_DATABASE_URL`, `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, `AUTH_RP_ID`, `AUTH_RP_ORIGIN`, `AUTH_TRUSTED_PROXY_CIDRS`, `AUTH_MAIL_FROM`, `RESEND_API_KEY`, `ACME_CONTACT_EMAIL`, `BACKUP_AGE_RECIPIENT` |
| Generated non-secret release identity | `BM_RELEASE_SHA`, `BM_MIGRATION_HEAD`, `BM_WEB_IMAGE`, `BM_WORKER_IMAGE`, `BM_OPS_IMAGE`, `BM_EVIDENCE_HOST_PATH`, `BM_BACKUP_HOST_PATH` |
| Operator-only transient controls | `BM_STAGING_SECRETS_FILE`, `BM_RELEASE_FILE`, `BACKUP_SET`, `BACKUP_AGE_IDENTITY_HOST_PATH`, `BM_BOOTSTRAP_SECRETS_FILE` |
| Temporary bootstrap file/service | `BM_BOOTSTRAP_DATABASE_URL`, `FIRST_BUSINESS_OWNER_EMAIL`, `FIRST_BUSINESS_LEGAL_NAME`, `FIRST_BUSINESS_DISPLAY_NAME`, `FIRST_BUSINESS_LOCATION_NAME`, `FIRST_BUSINESS_ADDRESS`, `FIRST_BUSINESS_TIMEZONE`, `FIRST_BUSINESS_CURRENCY`, `FIRST_BUSINESS_LOCATION_TYPE`, `FIRST_BUSINESS_BUSINESS_DAY_CUTOFF`, `FIRST_BUSINESS_PNC_WINDOW_CUTOFF` |
| Explicitly forbidden in deployed processes | `AUTH_TEST_CAPTURE_TOKEN`, `TEST_MIGRATION_DATABASE_URL`, `TEST_DATABASE_URL`, `TEST_WORKER_DATABASE_URL`, `TEST_BOOTSTRAP_DATABASE_URL`, `BM_POSTGRES_PORT`, `BM_INFRA_MODE`, `BM_POSTGRES_BIN` |

The validator accepts only two origin profiles: the reviewed public staging
values above, or the isolated Linux-QA tuple `staging.laila26.test` with an
`laila26_qa_` database, QA sender and nonfunctional `re_qa_` token. The QA
profile exists only for local/internal-CA validation and is not deployment
authorization.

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
   `/opt/laila26/releases` and `/opt/laila26/secrets` with restricted ownership.
3. Run `bash infra/staging/bin/build.sh`. This produces web, worker and operations
   images plus ignored `.release.env` with exact immutable identities.
4. Run `sudo BM_STAGING_SECRETS_FILE=/opt/laila26/secrets/staging.env bash
   infra/staging/bin/preflight.sh`.
5. Run `sudo bash infra/staging/bin/deploy.sh`. If a database already exists, the
   command first creates an encrypted pre-migration database/evidence backup under
   the currently deployed commit. Role provisioning is idempotent, migrations
   acquire the repository advisory lock, validate stored checksums and safely skip
   previously applied files. There is no reset and no bootstrap invocation.
6. Migration `051_v1_first_business_bootstrap.sql` must be the verified head before
   web/worker start. Both depend on successful completion of the migration job,
   not a sleep.
7. Run `bash infra/staging/bin/health-check.sh`, `bash
   infra/staging/bin/smoke-test.sh`, and `bash infra/staging/bin/status.sh`.

A populated database upgrade always requires the encrypted backup first. Never
edit migrations `001`-`051`, delete `bm_migrations.applied`, transfer ownership by
hand, or run a destructive reset. A checksum mismatch is a stop condition.

## First email login and one-time business bootstrap

Before bootstrap, verify `login@auth.laila26.com` is a Resend-approved sender with
reviewed SPF/DKIM/DMARC. With `AUTH_MAIL_MODE=external`, request one real sign-in
for `elghanaminc@gmail.com`. Confirm delivery and successful one-time use without
recording the OTP, API key or message body. Confirm logs contain none of them.

Create `/opt/laila26/secrets/bootstrap-once.env` from the tracked template with a
new role name `bm_bootstrap_runtime_YYYYMMDD_<random>` and distinct strong password
in its URL. Set root ownership and mode `0600`, then:

1. `bash infra/staging/bin/bootstrap-provision.sh` creates/enables only that login,
   grants only `bm_bootstrap_executor`, and rejects business/worker/owner authority.
2. `bash infra/staging/bin/bootstrap-run.sh` invokes the fixed reviewed inputs:
   owner `elghanaminc@gmail.com`; legal/display name `Elghanam INC.`; location
   `Crown Belair`; address `5901 Belair Rd, Baltimore, MD 21206`; timezone
   `America/New_York`; currency `USD`; gas-station type; midnight business cutoff;
   10 PM PNC cutoff.
3. The wrapper verifies exactly one bootstrap record, tenant, legal entity,
   location, primary-owner membership and completion event.
4. Immediately run `bash infra/staging/bin/bootstrap-revoke.sh`. It revokes executor
   membership, sets `NOLOGIN`, terminates that login's sessions, verifies both
   conditions and deletes only `bootstrap-once.env`.
5. Independently prove a new connection fails and `SET ROLE
   bm_bootstrap_executor` fails for the disabled login. Never remove permanent
   `bm_bootstrap_owner` or `bm_bootstrap_executor` roles.

Afterward perform owner desktop and 390px-wide mobile browser checks for sign-in,
navigation, operations, POS/evidence upload/download, schedules, workforce, pay,
administration and sign-out. Verify worker settlement of a synthetic evidence job.
No schedule or application state may be described as physical attendance.

## Backup, retention and off-host recovery

`bash infra/staging/bin/backup.sh` uses the backup/admin connection (required to
bypass forced row security for a complete logical export) and streams `pg_dump`
directly into age encryption;
no plaintext dump file is created. It separately streams the private-evidence tree
into an encrypted archive. The JSON manifest records UTC timestamp, exact app
commit, migration head, SHA-256, byte sizes and encryption state. A failed pipeline
removes `.partial` outputs. Database credentials are provided through a 0600
temporary pgpass file, never process arguments.

Mount the offline-held age identity only for verification and run:

- `BACKUP_AGE_IDENTITY_HOST_PATH=/secure/path/identity bash
  infra/staging/bin/backup-verify.sh <set>` to validate checksums and both archive
  formats without retaining plaintext.
- The same prefix with `restore-verify.sh <set>` to create an exact-name disposable
  database, restore it, verify migration head/table access, and drop only that
  disposable database on exit.

Retain 14 daily, 8 weekly and 12 monthly verified backup sets unless the data owner
approves a stricter policy. Do not automate deletion until an off-host copy and a
newer verified restore both exist. The staging assumption is RPO <=24 hours and
RTO <=8 hours; these are operational targets, not proven guarantees.

`node infra/staging/ops/retention-plan.mjs /opt/laila26/backups` produces a
read-only 14-daily/8-weekly/12-monthly keep plan over complete backup sets. Its
`eligible_for_deletion_review` output is not deletion authorization: independently
prove the off-host copy and newer verified restore prerequisites, then obtain the
data owner's approval before removing any set.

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
- migration head other than `051` or checksum mismatch;
- evidence write probe failure or evidence filesystem >80%;
- backup job failure, missing daily manifest, failed checksum/restore drill, or
  missing off-host receipt;
- PostgreSQL connection saturation (review pools before 70% of max connections);
- certificate renewal errors and any non-2xx HTTPS readiness result.

Application diagnostics must remain redacted. Do not log URLs, passwords, API
keys, OTPs, private evidence paths/bytes, payroll/private advance data or request
bodies. `logs.sh` is bounded to named project services and defaults to 200 lines.

## Failure and rollback matrix

- **Application-only failure:** use `rollback.sh`. It accepts only the recorded
  previous release, verifies each OCI revision label, replaces web/worker/Caddy,
  and leaves PostgreSQL/evidence untouched.
- **Reverse-proxy failure:** validate the previous Caddyfile/image, restore only
  Caddy from the recorded release, retain certificate volumes, then rerun HTTPS
  and header checks.
- **Migration failure before commit:** the per-file transaction rolls back; fix
  forward, verify `bm_migrations.applied`, and rerun. Never edit a recorded file.
- **Successful forward-only migration then application failure:** deploy a
  compatible previous app only if it supports the new schema; otherwise ship a
  forward application fix. Migration rollback is not claimed safe.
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
live target. Docker cleanup must remain scoped to `laila26-staging`; never use broad
volume/image/system pruning. Named database, evidence and certificate state are
preserved by normal deploy and application rollback.

## Validated candidate and release boundary

The package based on approved HEAD
`95fa80425c9a41f3362646a052123a4043e8d4b8` passed the final r17 isolated
Linux/Docker aggregate on 2026-09-27. The command was the repository's unmodified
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

This evidence authorizes review of the local deployment package only. It is not
authorization to push, merge, publish, change DNS, request a public certificate,
send email, run first-business bootstrap, or mutate DigitalOcean, Cloudflare,
Resend, GitHub or another provider. Rerun the full aggregate if executable tracked
deployment behavior changes; documentation-only evidence recording does not
invalidate it.
