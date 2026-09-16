# BM-006 development and testing

Use Node **24.21.0**, pnpm **12.3.4** and PostgreSQL **18.6**. This runbook
supersedes the short startup sequence in the BM-005 engineering report.

## Worktree and environment

Start only the assigned ticket from the actual reviewed prerequisite SHA on a
`codex/` branch. Record branch, `git rev-parse HEAD` and `git status` before editing.
Use a separate worktree, database cluster/Compose project and ports per concurrent
task. Never share writable dependencies, databases, queues or object prefixes.
Lead/QA approval precedes merge; human approval precedes production release.

Copy `.env.example` to ignored root `.env`. Shell-injected values take precedence.
Set `BM_POSTGRES_PORT` and the port in **all six** URLs to an unused port. Set
distinct `WEB_PORT` and `WORKER_PORT`. Compose's project derives from the worktree
directory; use a unique `COMPOSE_PROJECT_NAME` if directory names would collide.
Never reuse a project name across worktrees. Set `BM_INFRA_MODE=docker` for fixed
Docker selection and retain the same mode/project/port through shutdown.

For BM-008 local private-object reads, set `PRIVATE_OBJECT_STORAGE_ROOT` to an
absolute directory isolated to this worktree, for example its ignored
`.local/private-evidence` directory. Relative paths are rejected. The adapter is
development/test-only, creates canonical tenant/evidence/version subpaths, and
provides neither a public URL nor production durability. Do not point two
worktrees at the same object root.

Infrastructure and seed commands require the exact included synthetic roles,
passwords and database names, `127.0.0.1`, and the configured port. They reject
custom credentials rather than silently changing an existing role. General
environment validation accepts separate custom credentials for managed local
databases; configure those explicitly instead of running local bootstrap.

| Mode | Configuration | Use |
|---|---|---|
| development | Optional ignored root `.env` or injected values; six URLs | Local web/worker, synthetic seed and test gates |
| test | Same separation/loopback checks; test names end in `_test` | Test tooling; no demo seed |
| ci | Injected only; six synthetic URLs; `CI=true` requires `BM_ENV=ci` | Disposable database and full quality gate |
| staging / production | Injected migrator/business-runtime/worker-runtime triplet; no `TEST_*` | Future configuration shape, not a deployment |

`env:check` checks exact tools, URL shape, same database within each credential triplet, different
usernames/passwords, separate application/test databases and all six credentials,
ports and the existing worker parser. Local/test/CI databases must be loopback;
query overrides are rejected. It does not establish availability or live role
privileges; integration tests verify those on PostgreSQL. Future `infra/env/`
templates deliberately leave URLs empty and fail until values are supplied.
They specify no provider, account, TLS policy or deployment service.

## Start

Run from the worktree root:

```text
node --version
pnpm --version
pnpm install --frozen-lockfile
pnpm env:check
pnpm dev:infra
pnpm db:init:local
pnpm db:migrate
pnpm db:migrate:test
pnpm dev
```

`dev:infra` waits for the pinned Compose service and replays local role setup.
`db:init:local` explicitly replays setup, including on an existing volume whose
entrypoint init scripts do not rerun. It uses only the local cluster administrator.
It never rotates existing passwords, resets a database or transfers ownership;
unsafe existing runtime flags/memberships or wrong ownership cause an error.

`bm_dev` and `bm_test` are schema owners with CREATEDB/CREATEROLE for local migration
tests. `bm_runtime` and `bm_test_runtime` are separate non-superuser, non-owner,
non-BYPASSRLS logins assuming only `bm_app` inside business transactions.
`bm_worker_runtime` and `bm_test_worker_runtime` are distinct logins assuming only
the narrower `bm_worker` role inside worker transactions. Cross-membership is
rejected. `bm_queue_executor` is a dedicated NOLOGIN/NOINHERIT owner for narrow
SECURITY DEFINER queue commands; only the local migration owners may assume it,
and application/worker runtime roles may not. The worker has no `bm` table or
sequence privileges and can execute only fixed-purpose claim/settlement commands.
Those commands derive tenant and claimant from locked rows and the authenticated
database principal; worker tenant/service session settings are not authority. These broad local migrator privileges are not a
production privilege design. Migrations use their corresponding owners; requests
and synthetic fixture commands use business runtime roles; workers use
`WORKER_DATABASE_URL` or `TEST_WORKER_DATABASE_URL`, call the reviewed queue
commands, and never impersonate a business actor.

The default worker is intentionally idle (`WORKER_ENABLED=false`). To enable the
global worker locally, set:

```dotenv
WORKER_ENABLED=true
```

Restart `pnpm dev`. `pnpm db:seed:demo` optionally inserts one labeled synthetic tenant through
runtime RLS. It creates no accounts, locations, schedules, business records or jobs.
Test/CI/staging/production seed attempts fail before connecting. Tests create their
own tenants and exercise the existing harmless foundation event automatically.

`pnpm dev` builds worker dependencies, starts worker and Next dev on configured
loopback ports, and stops the sibling if either exits. Restart after worker/shared
TypeScript changes to rebuild; Next retains its existing UI hot reload.

## Native Windows fallback

Use explicitly extracted PostgreSQL 18.6 binaries at
`.local/postgresql-18.6/pgsql`, or set `BM_POSTGRES_BIN` to their `bin` directory and
`BM_INFRA_MODE=native`. The script checks pg_ctl's version and never downloads or
installs binaries. Data remains in this worktree's `.local/postgres-data`.
Built-in Windows PowerShell starts pg_ctl in a
hidden process with isolated output handles and waits for its exit; redirecting
`pnpm dev:infra` output therefore returns after readiness. PostgreSQL diagnostics
remain in `.local/postgres.log`. The server binds to `127.0.0.1:BM_POSTGRES_PORT`.
The BM-005 fallback uses **local trust authentication**
and is suitable only for a private developer host. Use password-authenticated
Docker for credential testing and CI. The official archive is linked in the
[BM-005 report](../engineering/BM-005-foundation.md). If a restricted token blocks
pg_ctl, rerun the scoped command from an authorized local terminal; do not borrow
another task's cluster.

## Stop and reset

Press **Ctrl+C** in the `pnpm dev` terminal. Unix sends SIGTERM; Windows terminates
the exact spawned process tree, including Next's descendant. Windows tree
termination is not graceful-signal evidence; worker runtime close is tested
separately. Then run `pnpm dev:infra:stop`. It removes only this Compose project's
containers/network, retaining its data volume, or stops only this worktree's native
data directory. Repeating stop is safe. Do not use `down -v` for routine shutdown.

To clear **disposable test fixture history only**, stop tests/web/worker, start
infrastructure and run:

```text
pnpm env:check
pnpm db:reset:test
pnpm db:migrate:test
```

The root reset wrapper requires development/test/CI, separate application/test
targets and credentials, and a loopback `*_test` database. BM-005's reset drops
only `bm` and `bm_migrations` in that selected database and reapplies migrations.
This destroys the selected test fixtures, audit and history. No development or
production reset is supplied. Use the root wrapper; the lower-level database
reset retains BM-005's loopback/name guard and is not a production admin interface.

## Quality and health

```text
pnpm lint
pnpm typecheck
pnpm contracts:check
pnpm test:unit
pnpm test:integration
pnpm build
pnpm test:e2e
pnpm check
git diff --check
```

`check` runs all gates plus `env:check`, stopping on failure. Integration applies
test migrations and includes all isolation/FORCE RLS, privilege, transaction,
delivery and migration suites. Use full Git history: regression tests read an
approved historical blob and make real disposable fixture clones. E2E needs a
preceding build and test migrations. Local E2E uses installed Google Chrome; CI
installs Playwright's pinned Chromium. E2E reserves **3100–3103** and temporary
loopback ports: run only one E2E gate per host. Scoped commands such as
`pnpm test:e2e -- tests/e2e/health.spec.ts` do not replace the full gate.

With default dev ports, request web `http://127.0.0.1:3000/api/health` and `/api/ready`,
and worker `http://127.0.0.1:3001/health` and `/ready`. Substitute configured ports.

| Surface | Expected result |
|---|---|
| Web health / healthy DB readiness | 200/alive; 200/ready |
| Web during DB outage | health 200; readiness 503 |
| Enabled worker with healthy database/processing | health 200; readiness 200 |
| Disabled worker | health 200; readiness 503 with status/processing `disabled` |
| Enabled invalid configuration | exits before listening |
| Missing/invalid worker DB, DB loss or retained delivery failure | readiness 503; live process health remains 200 |

The real-process outage test interrupts a loopback proxy, verifies no queued effect
during outage and one after reconnection with the same worker PID. It is not a
host/storage restore drill. Never use production or third-party fault-test targets.
Reports/traces are ignored in `playwright-report/` and `test-results/`; inspect with
`pnpm exec playwright show-report`.

## Troubleshooting

| Symptom | Action |
|---|---|
| Wrong runtime or frozen-install refusal | Use exact pins; inspect lockfile/policy diagnostics. Do not bypass peers/policy or upgrade to get green. |
| DB unavailable / occupied port | Check health, all six URL ports, worktree project and mode. An unrelated running server is not setup proof. |
| Roles missing on old volume | Run `db:init:local`; inspect privilege/owner refusals instead of silently altering roles. |
| Disabled worker ready=503 | Expected; seed and explicitly enable only when processing is intended. |
| Enabled worker unavailable | Check the migrated DB and dedicated runtime credentials. Never paste credentials into logs/issues. |
| Applied migration changed | Restore approved file and review history. LF/CRLF replay works; substantive drift must fail. Never rewrite applied history. |
| Legacy location refusal | Reset only disposable test fixtures; development needs reviewed correction/recreation. |
| Browser absent | Install local Chrome, or reproduce CI with injected `CI=true`, `BM_ENV=ci`, synthetic URLs and `pnpm exec playwright install chromium`. Tests cannot skip. |
| Missing/stale build | Build before E2E; restart dev after shared/worker edits. |
| E2E timeout | Check reserved ports and startup logs. Stop only exact task processes, never all Node/PostgreSQL processes. |

See [CI and release](ci-and-release.md) and [actual BM-006 evidence](../acceptance/BM-006.md).
