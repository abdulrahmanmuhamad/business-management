# V1 staging deployment plan

> Implementation note (2026-09-27): the approved package based on
> `95fa80425c9a41f3362646a052123a4043e8d4b8` is implemented under
> `infra/docker`, `infra/staging`, and `docs/runbooks/staging-deployment.md` on
> branch `codex/v1-staging-deployment`. This document remains the planning and
> inventory input; the runbook and tracked configuration are operational source
> of truth. Validation used only isolated, synthetic QA resources on the reviewed
> Linux host. It did not publish the application, change DNS, contact a mail
> provider, bootstrap a business, or mutate a production/provider account.

Prepared: 2026-09-26

Task: concrete V1 staging deployment plan from merged `main`.

Branch: `codex/v1-staging-readiness`

Repository HEAD: `a3d9edad5a5ae290c3f15238483919d03fab8e48`

Approved ancestor: `f82c3f4a0afc05763087dc2c3b80cbb09f405108`

## 0. Scope and starting verification

This is a repository inspection and deployment-planning artifact only. No service
was provisioned, no DNS was changed, no deployment was started, no production data
was accessed, no dependency installation was run, and no database/test stack was
started.

Starting checks:

| Check | Result |
|---|---|
| Worktree | `D:\bm-v1-staging-readiness` |
| Branch | `codex/v1-staging-readiness` |
| Starting source state | Clean before this document was added |
| `git rev-parse HEAD` | `a3d9edad5a5ae290c3f15238483919d03fab8e48` |
| `git fetch origin` | PASS after filesystem escalation; no source mutation |
| `git rev-parse origin/main` | `a3d9edad5a5ae290c3f15238483919d03fab8e48` |
| `HEAD` matches `origin/main` | PASS |
| Required ancestor contained in `HEAD` | PASS |

Primary evidence inspected:

- Repository instructions: `AGENTS.md`, `README.md`, `docs/01_SCOPE_AND_RULES.md`.
- Runbooks and release boundaries: `docs/runbooks/development.md`,
  `docs/runbooks/ci-and-release.md`, `.github/workflows/quality.yml`,
  `.env.example`, `infra/env/staging.env.example`,
  `infra/env/production.env.example`, `compose.yaml`.
- V1 handoffs/readiness: `docs/engineering/V1-completed-modules-ui-handoff.md`,
  `docs/engineering/V1-mobile-frontend-and-release-readiness.md`,
  `docs/engineering/BM-017-readiness-and-implementation-plan.md`.
- Runtime code: `apps/web`, `apps/worker`, `packages/database`,
  `packages/integrations`, scripts, migrations `001` through `051`.
- Provider capability checks for recommendation only: Render pricing/docs,
  DigitalOcean App Platform pricing docs, and AWS Lightsail pricing docs.

## 1. Actual service inventory

### Web/API runtime

The web/API process is `@bm/web`, a Next.js 16 application.

Build/start commands:

- Build from repository root: `corepack pnpm --filter @bm/web build` or root
  `corepack pnpm build`.
- Start web service after build: `corepack pnpm --filter @bm/web start`.
- Local development command: `corepack pnpm dev` starts both web and worker, but it
  is not a staging process supervisor.

Runtime facts:

- Node is pinned to `24.21.0`; pnpm is pinned to `12.3.4`.
- Web health: `GET /api/health` returns process liveness.
- Web readiness: `GET /api/ready` checks `DATABASE_URL` and a PostgreSQL query.
- The app uses Better Auth with database-backed sessions, passkeys and email OTP.
- API routes use server-side session/policy context; browser role/location claims
  are not authoritative.

### Long-running worker

The worker is `@bm/worker`.

Build/start commands:

- Build from repository root: `corepack pnpm --filter @bm/worker build` or root
  `corepack pnpm build`.
- Start worker after build: `corepack pnpm --filter @bm/worker start`.

Worker dependencies:

- `WORKER_DATABASE_URL` to PostgreSQL.
- `WORKER_ENABLED=true` for real processing.
- `PRIVATE_OBJECT_STORAGE_ROOT` as an absolute path when enabled.
- Shared package code from `@bm/database`, `@bm/domain`, `@bm/integrations`,
  and `@bm/contracts`.

Worker behavior:

- Listens on `127.0.0.1:${WORKER_PORT}` in current code.
- `/health` returns liveness even when processing is disabled.
- `/ready` returns 503 unless enabled, database-ready, and no retained processing
  failure is present.
- Polls database-owned foundation delivery, evidence job enqueue, evidence
  verification enqueue, evidence verification, and evidence no-op work.
- Uses database role `bm_worker` through `WORKER_DATABASE_URL`; ordinary runtime
  credentials must not be able to assume the worker role.

### PostgreSQL

Repository-supported local/CI version:

- PostgreSQL `18.6`, pinned in `compose.yaml` and `.github/workflows/quality.yml`
  as `postgres:18.6-bookworm@sha256:1c59e2c3c818eaa0f0628f695b36e7c9e362d6b219b36a54a32df645cbd7e1af`.

Required extensions/features from migrations:

- `pgcrypto` is required for UUID/digest support.
- Row-level security and `FORCE ROW LEVEL SECURITY` are core invariants.
- `SECURITY DEFINER` functions, fixed role ownership, advisory locks, and schemas
  `bm`, `bm_auth`, and `bm_migrations` are used.

Roles and privileges:

- `MIGRATION_DATABASE_URL`: migration owner. Local setup uses broad `CREATEDB` /
  `CREATEROLE`, but runbooks explicitly state that is not a production privilege
  model. Staging should bootstrap roles through a restricted admin/operator path,
  then run migrations as a dedicated schema/migration owner.
- `DATABASE_URL`: web/business runtime login, member of `bm_app`, not owner,
  not superuser, not `CREATEDB`, not `CREATEROLE`, not `BYPASSRLS`.
- `WORKER_DATABASE_URL`: worker runtime login, member of `bm_worker` only, not
  `bm_app` and not queue executor.
- `bm_queue_executor`: NOLOGIN/NOINHERIT owner for narrow queue/security-definer
  commands.

Connections:

- Web pool max is 10 for the normal database pool and 10 for auth pool.
- Worker pool max is 10.
- Minimum V1 staging capacity must support web plus worker pools and migration
  sessions without exhausting database `max_connections`.

### Private evidence storage

Implemented storage adapter:

- `packages/integrations/src/storage/local-private-object-storage.ts`.
- Provider name is `local-private`.
- Web evidence upload/download path and worker verification both instantiate the
  local adapter with `PRIVATE_OBJECT_STORAGE_ROOT`.
- There is no S3, Spaces, R2, Azure Blob, GCS, or other object-storage adapter in
  this repository.

Upload/download/verification paths:

- Evidence intake routes live under `apps/web/app/api/v1/evidence/**` and
  `apps/web/app/api/v1/locations/[locationId]/evidence`.
- Web writes private bytes through the local adapter, then commits immutable
  object-version metadata to PostgreSQL.
- Worker reads the same private object root and verifies content. Missing,
  mismatched, malformed, unsupported, or mismatched media is settled through
  database job state; missing or mismatched bytes must never become clean.
- Download/content routes recheck current authorization before opening storage.

Storage implication:

- Staging can only use the repository as-is if the web process and worker process
  share the same durable private filesystem path.
- A platform with separate ephemeral filesystems per process is incompatible
  unless staging first adds and validates a real shared object-storage adapter.

### Other runtime dependencies

- Email OTP transport exists, but production/deployed mode requires
  `AUTH_MAIL_MODE=external`; repository code deliberately does not configure a
  real external email provider here.
- Passkeys require stable HTTPS origin and RP ID.
- Browser uploads rely on the web runtime receiving request bodies and streaming
  bounded evidence bytes.
- No Redis/cache service is required by current code; rate limits are database
  backed.
- No queue broker is required by current code; jobs are PostgreSQL-backed.

## 2. Deployment compatibility

### Persistent/shared filesystem

Current code requires `PRIVATE_OBJECT_STORAGE_ROOT` to be an absolute path visible
to both web and worker. The path must be durable across restarts/deployments and
must not be shared with unrelated environments.

If web and worker run as separate services, their storage must be a true shared
filesystem. Two separate per-service disks are not equivalent because uploads
written by web will not be visible to the worker.

### Object-storage adapters

Existing:

- `local-private` filesystem adapter only.

Missing:

- No S3-compatible/object-store adapter.
- No provider credential variables.
- No bucket/prefix configuration.
- No provider-side encryption, retention, object-lock, lifecycle, or backup
  procedure in code.

Smallest staging-compatible path without code change:

- One host or one deployment unit running web and worker against the same mounted
  durable directory.

Smallest cloud-native path:

- Add a provider-backed `PrivateObjectStorage` adapter, update web and worker to
  select it through explicit environment variables, add tests for upload, download,
  verification, retry, missing-object, and restore behavior, then use object
  storage for staging.

### Session, cursor, invitation, and encryption-key persistence

- Sessions, verifications, passkeys, account data and auth rate limits live in
  PostgreSQL (`bm_auth` tables) and persist across web replicas.
- Cursors and support invitation links are signed with `BETTER_AUTH_SECRET`;
  every web replica in one environment must use the same secret.
- `BETTER_AUTH_SECRET` must be stable across restarts. Rotating it invalidates
  signed cursors/invitations and may affect auth-related signing. Rotation must be
  planned with a user window and explicit invalidation expectations.
- Support invitation tokens are hash-stored; raw tokens are not recoverable.
- There is no separate encryption-key management layer in repository code. Current
  sensitive persistence relies on database access controls, hashed OTP/tokens, and
  private storage access.

### Reverse proxy, HTTPS, client IP, origin, cookies, passkeys

Required:

- `BM_ENV=staging`.
- `BETTER_AUTH_URL=https://<staging-host>`.
- `AUTH_RP_ORIGIN=https://<staging-host>`.
- `AUTH_RP_ID=<staging-hostname>`.
- `BETTER_AUTH_SECRET` must be high entropy and non-placeholder.
- `AUTH_MAIL_MODE=external`.
- `AUTH_TEST_CAPTURE_TOKEN` must be absent.
- HTTPS must terminate before the app and the public origin must match the values
  above exactly. Passkeys will fail if hostname/origin drift.

Proxy/IP:

- If a controlled reverse proxy strips and replaces `X-Forwarded-For`, configure
  `AUTH_TRUSTED_PROXY_CIDRS` to the proxy CIDRs.
- If not configured, Better Auth receives no client-nominated forwarded IP header
  and app principal rate limits still use database-backed path/principal controls.

Cookies:

- Deployed mode uses secure cookies.
- Same-origin API protections compare request origin to `BETTER_AUTH_URL`.

### Multiple replicas

Safe/current:

- Web can run multiple replicas for database-backed sessions and rate limits if
  all replicas share `BETTER_AUTH_SECRET`, environment origin settings, and the
  same evidence storage.

Risks:

- Local filesystem storage blocks multi-replica web unless all replicas share a
  coherent read/write storage mount.
- Worker concurrency is database-claim based, but V1 staging should start with one
  enabled worker until queue backlog/duplicate-processing alerts are proven.
- More web replicas increase PostgreSQL connections because each process can open
  separate normal and auth pools.

### Health, readiness, shutdown, recovery

Web:

- `/api/health`: liveness.
- `/api/ready`: database readiness only.
- No evidence storage readiness probe exists.

Worker:

- `/health`: process liveness.
- `/ready`: enabled status, database readiness, and retained failure state.
- SIGINT/SIGTERM call `runtime.close()` and drain current polling before exit.

Restart recovery:

- Queues/jobs are database-backed.
- Evidence verification settlement uses leases/capabilities and retry state.
- Object/database atomicity is not complete; runbooks and evidence handoffs require
  reconciliation/restore gates for orphan/missing private objects.

### Build-time vs runtime configuration

Build-time:

- Node/pnpm versions, dependency lockfile, Next build, TypeScript build.
- `apps/web/next.config.ts` may load a root `.env` outside CI, so deployed builds
  should use injected environment and avoid carrying a developer `.env`.

Runtime:

- `BM_ENV`, database URLs, auth origin/secret, mail mode, worker enablement/port,
  private storage root, trusted proxy CIDRs.
- Do not bake staging/production secrets into the artifact.

### Non-Windows platform assumptions

- Development has Windows-specific fallback support for native PostgreSQL; staging
  should not use that path.
- Local development binds web/worker to loopback. Behind a reverse proxy on one
  host this is fine; on a multi-service PaaS it may make worker health inaccessible
  externally unless the platform checks inside the service.
- `PRIVATE_OBJECT_STORAGE_ROOT` path examples must be changed for Linux hosts.
- The current filesystem adapter uses hard links for atomic publication. Staging
  storage must support hard links if using this adapter; network filesystems must
  be tested for that exact behavior.

## 3. Environment inventory

Names only; never commit real values.

| Variable | Purpose | Service | Sensitive | Supply method |
|---|---|---|---|---|
| `BM_ENV` | Selects development/test/ci/staging/production behavior | Web, worker, scripts | No | Runtime env; `staging` for staging |
| `MIGRATION_DATABASE_URL` | Migration owner connection to target DB | Migration job only | Yes | Secret store/manual protected migration environment |
| `DATABASE_URL` | Web/auth/business runtime DB connection | Web | Yes | Secret store |
| `WORKER_DATABASE_URL` | Worker runtime DB connection | Worker | Yes | Secret store |
| `WEB_PORT` | Web listen port for local/dev scripts | Web | No | Runtime env/platform |
| `WORKER_PORT` | Worker health/readiness port | Worker | No | Runtime env/platform |
| `WORKER_POLL_INTERVAL_MS` | Worker polling cadence | Worker | No | Runtime env/platform |
| `WORKER_ENABLED` | Enables/disables background processing | Worker | No | Runtime env; `true` for staging processing |
| `PRIVATE_OBJECT_STORAGE_ROOT` | Absolute private evidence object root for local adapter | Web, worker | Sensitive path/config | Secret/config store; must be shared and durable |
| `BETTER_AUTH_SECRET` | Auth/session/cursor/invitation signing secret | Web | Yes | Secret store; same for all web replicas |
| `BETTER_AUTH_URL` | Public origin for auth and same-origin checks | Web | No | Runtime env; staging origin |
| `AUTH_RP_ID` | Passkey relying-party hostname | Web | No | Runtime env; staging hostname |
| `AUTH_RP_ORIGIN` | Passkey origin | Web | No | Runtime env; staging origin |
| `AUTH_TRUSTED_PROXY_CIDRS` | Trusted proxy CIDR list for client IP headers | Web | No/sensitive topology | Runtime env after proxy decision |
| `AUTH_MAIL_MODE` | OTP delivery mode | Web | No | `external` for staging/production |
| `AUTH_TEST_CAPTURE_TOKEN` | Test-only OTP capture endpoint token | Test/CI web only | Yes | Must be absent from staging/production |
| `TEST_MIGRATION_DATABASE_URL` | Test migration database | Test/CI only | Yes | Must be absent from staging/production |
| `TEST_DATABASE_URL` | Test web database | Test/CI only | Yes | Must be absent from staging/production |
| `TEST_WORKER_DATABASE_URL` | Test worker database | Test/CI only | Yes | Must be absent from staging/production |
| `BM_POSTGRES_PORT` | Local Compose/native PostgreSQL port | Local only | No | Not a staging variable |
| `BM_INFRA_MODE` | Local Docker/native selector | Local only | No | Not a staging variable |
| `BM_POSTGRES_BIN` | Local native PostgreSQL binary path | Local only | No | Not a staging variable |

Credential separation:

- Staging and production must use separate databases, separate database roles,
  separate storage roots/providers, separate auth origins, separate secrets, and
  separate mail/domain configuration.
- Do not copy staging database/storage into production or production into staging
  except through an approved, scrubbed restore drill.

## 4. Concrete hosting recommendation

Minimum capabilities derived from this repository:

- Node 24.21.0 runtime or container support.
- Pnpm 12.3.4/frozen lockfile build.
- Two long-running processes: web/API and worker.
- PostgreSQL 18.x-compatible managed database, or a self-managed PostgreSQL 18.6
  instance with extensions/roles/RLS/security-definer support.
- HTTPS custom domain with stable origin and passkey support.
- Secret injection, no committed `.env`.
- Durable private evidence storage shared by web and worker.
- Backups/restores for PostgreSQL and evidence bytes at a common recovery point.
- Health/readiness checks for web and worker.
- Logs/metrics/alerts for web readiness, worker readiness/failures, database,
  queue backlog, evidence storage capacity/errors, and backup/restore failures.

Recommended V1 staging topology:

Use a small single Linux VM or single container host for staging:

- Reverse proxy with HTTPS in front of loopback web process.
- Web and worker supervised as two system services or two containers on the same
  host.
- Shared durable encrypted disk directory mounted at one absolute path for
  `PRIVATE_OBJECT_STORAGE_ROOT`.
- Managed PostgreSQL 18-compatible database if available with role control; if not,
  self-managed PostgreSQL 18.6 on a separate private volume is acceptable for
  staging only if backup/restore is rehearsed.
- Database and evidence backups copied off-host.

Why this is recommended for V1 staging:

- It matches the repository's actual local filesystem evidence adapter.
- It avoids pretending the current code supports S3-compatible storage.
- It keeps web/worker/evidence path compatibility simple while staging smoke tests
  exercise the real upload/download/worker path.
- It is intentionally not the final production topology.

Alternative topology:

Use a PaaS with web service, background worker, managed Postgres, and an added
object-storage adapter before staging evidence workflows.

- DigitalOcean App Platform documentation describes a managed PaaS that builds,
  deploys, and scales Git or container components, including worker management
  references. Pricing/capability docs were checked on 2026-09-26.
- Render offers web services, background workers, managed Postgres, and persistent
  disks. Its disk documentation says disks preserve files, but also says one disk
  is accessible only by a single service instance and not by other services. That
  makes Render disks incompatible with the current web-plus-worker shared-storage
  requirement unless the architecture changes.
- AWS Lightsail pricing/capability pages were checked as a lower-ops alternative,
  but the same shared-storage and PostgreSQL-version/role-control checks remain.

Provider assumptions and decisions required:

- Account owner and billing budget.
- Staging domain/subdomain and DNS owner.
- Region close to users.
- Whether staging may incur persistent VM/database/storage costs.
- Whether to accept the single-host staging compromise now or fund the object
  storage adapter before staging.
- Backup retention, encryption ownership, and alert recipients.

Sources checked:

- Render pricing: https://render.com/pricing
- Render Postgres: https://render.com/docs/postgresql
- Render persistent disks: https://render.com/docs/disks
- DigitalOcean App Platform pricing/capabilities: https://docs.digitalocean.com/products/app-platform/details/pricing/
- AWS Lightsail pricing: https://aws.amazon.com/lightsail/pricing/

No cost estimate is claimed here because final cost depends on selected region,
compute size, database plan, backup retention, storage growth, traffic, and support
plan.

## 5. Deployment sequence

### A. Prepare immutable release artifact

1. Select reviewed commit `a3d9edad5a5ae290c3f15238483919d03fab8e48` or a later
   reviewed release commit.
2. Confirm full hosted quality gate passed for that exact SHA.
3. Build in a clean environment with Node `24.21.0` and pnpm `12.3.4`:
   `corepack pnpm install --frozen-lockfile`, `corepack pnpm build`.
4. Package source/build output as an immutable artifact or container image tagged
   by Git SHA. Do not include `.env`, test output, local storage, or credentials.
5. Record dependency lockfile hash and artifact digest.

### B. Restricted database-role bootstrap

1. Create a staging PostgreSQL database on the selected PostgreSQL 18-compatible
   service.
2. Using an approved database administrator session, create:
   `bm_app`, `bm_worker`, `bm_queue_executor`, dedicated migration login,
   dedicated web runtime login, and dedicated worker runtime login.
3. Ensure web runtime can assume only `bm_app`.
4. Ensure worker runtime can assume only `bm_worker`.
5. Ensure neither runtime role is owner, superuser, `CREATEDB`, `CREATEROLE`,
   `BYPASSRLS`, or member of migration/queue executor admin roles.
6. Ensure migration owner can create schemas/extensions/functions needed by
   migrations and can own created objects or transfer required ownership exactly as
   migration scripts expect.
7. Record bootstrap SQL separately as a deployment artifact. Do not use the local
   `infra/postgres/init/001_local_roles.sql` unchanged for staging because it is
   explicitly development/CI-only and uses synthetic credentials.

### C. Apply migrations 001-051

1. Inject only staging `MIGRATION_DATABASE_URL`.
2. Run the actual migrator:
   `corepack pnpm --filter @bm/database migrate`
   or root alias `corepack pnpm db:migrate`.
3. Verify output applies or reports unchanged migrations `001` through `051`.
4. Re-run the migrator once to prove replay/checksum behavior.
5. Do not run `db:reset:test`, `db:migrate:test`, test seed, or synthetic demo seed
   against staging/production.

### D. Configure HTTPS and private evidence storage

1. Configure reverse proxy HTTPS for the staging hostname.
2. Set `BETTER_AUTH_URL`, `AUTH_RP_ORIGIN`, and `AUTH_RP_ID` to the exact staging
   origin/hostname.
3. Configure `AUTH_TRUSTED_PROXY_CIDRS` only after confirming the proxy replaces
   forwarded headers.
4. Create a durable private evidence directory, mounted read/write by both web and
   worker at the same absolute path.
5. Restrict OS/user permissions on the evidence directory to the web/worker
   service identities.
6. Configure evidence directory monitoring and backup before accepting uploads.

### E. Start services

1. Start web with `BM_ENV=staging`, `DATABASE_URL`, auth variables, and
   `PRIVATE_OBJECT_STORAGE_ROOT`.
2. Confirm `GET /api/health` returns 200 and `GET /api/ready` returns 200.
3. Start worker with `BM_ENV=staging`, `WORKER_ENABLED=true`,
   `WORKER_DATABASE_URL`, `PRIVATE_OBJECT_STORAGE_ROOT`, `WORKER_PORT`, and
   `WORKER_POLL_INTERVAL_MS`.
4. Confirm worker `/health` returns 200 and `/ready` returns 200.
5. Confirm logs contain no secrets, connection strings, OTPs, payroll private
   amounts, or private evidence paths beyond bounded technical diagnostics.

### F. Authenticated staging smoke tests

Use staging-only accounts/data. Do not use production data.

1. Sign in with the approved staging owner account.
2. Register/verify passkey behavior on the HTTPS origin.
3. Create or verify staged tenant/location/user fixtures only through approved
   onboarding paths. If no production-safe bootstrap path exists, stop and use the
   bootstrap-gap tasks below.
4. Exercise Administration support invitation/category/rate/payday workflows that
   are implemented.
5. Exercise Operations Safe Drops and Payouts.
6. Exercise Workforce schedules/time/pay where supported.
7. Exercise POS report/evidence upload, replacement, download/content, and worker
   verification.
8. Verify mobile phone browsers, not only desktop emulation.
9. Verify permission revocation and denied states fail closed.
10. Verify web/worker readiness after restart.

### G. Promote reviewed release

1. Require staging smoke/UAT sign-off, backup/restore drill evidence, alert tests,
   and final repository quality gate for the exact artifact.
2. Freeze the artifact digest and environment diff.
3. Obtain human approval for production.
4. Apply production migrations with production `MIGRATION_DATABASE_URL`.
5. Deploy web and worker with production-separated credentials/storage/origin.
6. Run production smoke tests with real owner-approved accounts and no demo/test
   account leakage.

## 6. First-business onboarding

Existing supported tools/UI found:

- Sign-in, pending/unassigned state, account security/passkey pages.
- Administration UI for membership, permissions, location assignments, sales
  categories, support invitations, rates/paydays where current APIs support them.
- Schedule UI and APIs for shift templates, schedules, publication and overrides.
- Workforce UI/API for employee-location lifecycle, time logs, rates/paydays and
  unscheduled work.
- Operations UI/API for Safe Drops, Payouts, vendors and revisions.
- Pay UI/API for own pay, advances, decisions, allocations and repayments.
- POS UI/API for POS report submission/replacement and evidenced sales.

Bootstrap gaps:

- No production-safe command or UI was found to create the very first global user,
  primary owner membership, tenant, legal entity, and initial locations from an
  empty database.
- The local `pnpm db:seed:demo` is development-only and creates no accounts,
  locations, schedules, business records or jobs. It must not be used for staging
  or production bootstrap.
- Platform administrator enrollment is a privileged row in
  `bm_auth.platform_administrators`; no production operator workflow is documented.
- PNC machine configuration exists in foundation concepts, but staging-safe owner
  UI/command coverage for every machine setup and real PNC extraction/reconciliation
  is not complete.
- Fuel, EBT, lottery, dashboards, notifications, reports/exports and broad support
  console remain absent or contract-only unless later implementation exists.

Smallest bootstrap task:

- Add a reviewed, one-time, audit-producing staging/production bootstrap command
  that creates exactly one primary owner identity/membership, tenant, legal entity,
  initial locations, and optional platform administrator enrollment from a
  restricted operator session. Acceptance evidence: empty staging DB to signed-in
  protected primary owner, no demo/test labels, audit rows present, rerun refuses
  or converges safely, no production secrets logged.

## 7. Operational release gates

Required before staging accepts real business trial data:

- PostgreSQL backup configured and restorable.
- Evidence storage backup configured and restorable.
- Restore drill performed using both database and evidence bytes at a consistent
  recovery point.
- Consistency checks after restore: evidence metadata rows match existing object
  keys/versions, worker verification can process restored queued work, sessions
  and invitations behave as expected, tenant/location isolation remains intact.
- Owner agrees staging RPO/RTO targets. Current target language in prior docs
  mentions RPO <= 15 minutes and RTO <= 4 hours as targets, not achieved facts.
- Migration failure procedure: stop web/worker writers, preserve database and
  evidence backups, do not edit applied migrations, diagnose failed migration,
  and apply reviewed forward fix or restore whole environment.
- Application rollback compatibility: never run older code that cannot understand
  already-applied migrations/job invariants; rollback is primarily disable traffic
  or deploy a reviewed forward-compatible fix.
- Logs exclude secrets, OTPs, raw connection strings, private payroll amounts,
  private advance details, and private evidence bytes/links.
- Alerts for web readiness, worker readiness, worker retained failure, queue
  backlog/age, database errors/connections/storage, evidence storage free space,
  backup failure, restore drill failure, and auth/email failures.
- Secret rotation plan for database passwords, `BETTER_AUTH_SECRET`, email
  provider credentials, proxy/TLS credentials, and storage access.
- Access ownership: named owners for cloud account, database, storage, domain/TLS,
  secrets, alerts, and release approvals.
- Demo/test accounts excluded from production. `AUTH_TEST_CAPTURE_TOKEN` and all
  `TEST_*` variables absent from deployed environments.
- Owner, manager, employee and support acceptance on desktop and real phones.

## 8. Readiness verdict

### Ready for staging deployment

Ready for a controlled staging deployment only if these constraints are accepted:

- Single-host or equivalent shared-durable-filesystem topology is used.
- Staging uses separate credentials, database, storage root, origin and secrets.
- No production data is imported.
- Worker is enabled only after storage, database and readiness checks pass.
- First-business bootstrap gap is handled through a reviewed bounded task.

### Repository changes required before staging

| Missing prerequisite | Smallest bounded task | Dependencies | Acceptance evidence |
|---|---|---|---|
| Production-safe first tenant/owner/location bootstrap | Add restricted one-time bootstrap command/runbook | Auth/foundation schema | Empty DB to protected owner login; audit; rerun behavior; no demo/test data |
| Durable shared evidence storage decision | Either document single-host shared filesystem staging or add object adapter | Hosting decision | Upload/download/worker verification survives restart and restore |
| External email OTP provider | Implement/configure `AUTH_MAIL_MODE=external` transport | Provider account/domain | OTP delivery smoke, rate limiting, no OTP logs |
| Evidence storage readiness check | Add web/worker readiness component or operational check | Storage choice | Missing/unwritable storage fails staging gate |
| Backup/restore runbook | Document DB+evidence backup and restore drill | Hosting/storage choice | Successful restore drill with consistency checks |
| Monitoring/alerts | Add provider or script-level checks | Hosting choice | Alert test for web, worker, DB, storage, queue backlog |

### Account/configuration decisions required

- Hosting provider/topology and budget.
- Staging domain/subdomain and DNS owner.
- PostgreSQL service/version and role bootstrap authority.
- Evidence storage approach: shared durable filesystem now, or object-storage
  adapter before staging.
- Email provider/sender identity for OTP.
- Backup retention and restore objectives.
- Alert recipients and escalation owner.
- Initial business data: owner identities, tenant/legal entity names, locations,
  time zones, users, roles, permissions, machines, categories, rates, paydays and
  schedules.

### Gates required before production

- Independent lead/QA approval.
- Full hosted quality gate for exact production artifact.
- Staging UAT by owner/manager/employee/support roles on desktop and real phones.
- Real DB plus evidence restore drill with owner-approved RPO/RTO.
- External email/passkey/domain/TLS acceptance.
- Monitoring/alerts proven.
- Secret rotation/ownership documented.
- Production bootstrap completed without demo/test accounts.
- Human production release approval.

## 9. Commands executed for this plan

- `git status --short --branch`
- `git rev-parse HEAD`
- `git branch --show-current`
- `git fetch origin` (first failed with worktree metadata permission; rerun with
  approved escalation succeeded)
- `git rev-parse origin/main`
- `git merge-base --is-ancestor f82c3f4a0afc05763087dc2c3b80cbb09f405108 HEAD`
- `git diff --quiet HEAD origin/main`
- `Get-ChildItem -Force`
- `rg --files`
- `Get-Content` for repository instructions, runbooks, env examples, workflows,
  package files, storage/auth/worker/database code and V1 handoff documents.
- `rg` inspections for environment variables, private object storage, bootstrap,
  tenant/location/configuration and runtime dependencies.

No dependency installation, database startup, migration run, test suite, browser
test, deployment, external account change, or production probe was performed.

## 10. Pre-remediation implementation-environment evidence

The r17 Linux/Docker aggregate was executed as the unmodified root command
`corepack pnpm check` against pre-commit source based on
`95fa80425c9a41f3362646a052123a4043e8d4b8`. It is useful only as evidence about
that implementation environment. It did not independently validate candidate
`63dd6f212b1e5abff23a525f285ca0f9a344b82e` and cannot validate the R1 remediation.
A fresh full aggregate is mandatory against the exact final committed R1 HEAD;
tracked files must not change afterward.

| Gate | Pre-remediation r17 environment result |
|---|---|
| Approved and actual source HEAD | `95fa80425c9a41f3362646a052123a4043e8d4b8` |
| Node / pnpm | `v24.21.0` / `12.3.4` |
| Docker Server / Compose | `29.8.1` / `5.5.1` |
| Environment, lint, typecheck, contracts | PASS |
| Contract validation | OpenAPI 3.1, JSON Schema 2020-12, 19 event bindings, 128 schema examples, 59 semantic examples |
| Unit suite | 33 files / 464 tests passed |
| Integration suite | 32 files / 593 tests passed |
| Migration head | Clean application through `051_v1_first_business_bootstrap.sql` |
| Production build | All workspace builds passed, including web and worker |
| Browser/API suite | 65 tests passed; outage database removal verified |
| Normal aggregate exit | `check_exit=0`; `command_exit=0` |
| Cleanup | 0 candidate containers, 0 networks, 0 volumes |

The independently read pass sentinel is
`V1_STAGING_DEPLOYMENT_R17_AGGREGATE_PASSED`. Bounded evidence remains on the QA
host at
`/opt/laila26/qa/checks/95fa8042-r13-aggregate/.local/aggregate-evidence-r17`.
The independently calculated SHA-256 values are:

- `PASSED`: `c098759f11ae904d2f1833a71a76f7dbc6ed0f5bf5deb7ce1b8ade84806fc2ae`
- `summary.txt`: `0f511b1f6b45a89a6401bd36e103e40d6eee53fa0227ebfb9a85d17560208523`
- `check.log`: `a05d90b8ebebd5e1801f98aedfdabbbefc8626b38436fbd09f81214abeab8a50`
- `check-tail.log`: `5c3dfe257a7694bc508edf5a0c48a17f253f98be4caba1c05d67bc44d001f954`

The evidence directory's own `SHA256SUMS` retains an earlier digest for
`summary.txt`; the values above were recalculated from the final files when this
handoff was prepared. The pass sentinel, final summary content, full log exit and
Docker cleanup state were checked independently. No full aggregate rerun is
required unless executable tracked implementation changes invalidate this record.
