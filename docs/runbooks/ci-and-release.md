# BM-006 CI and release boundaries

The [quality workflow](../../.github/workflows/quality.yml) runs on pull requests,
pushes to main/`codex/**`, merge groups and manual dispatch. There are no path
filters that omit required checks. It uses a GitHub-hosted Ubuntu 24.04 runner,
read-only repository permission, no saved checkout credential, no repository
secrets, no deployments and no external account mutation. Actions are pinned to
full commit SHAs; review explicit pin changes rather than automatically upgrading.

Selected action releases: checkout 7.0.1, setup-node 7.0.0, cache 6.1.0 and
upload-artifact 7.0.1. Their immutable action metadata declares Node 24. This avoids
relying on deprecated Node 20 action runtimes; application Node remains exactly
24.21.0. setup-node's automatic package-manager cache is explicitly disabled.
See [GitHub's runtime migration notice](https://github.blog/changelog/2025-09-19-deprecation-of-node-20-on-github-actions-runners/).

## Jobs and gates

`quality` (Full repository validation, 30-minute limit) has a fresh PostgreSQL
service. It checks out full history because the existing migration tests compare
approved historical Git blobs. It installs Node 24.21.0, pnpm 12.3.4 and the exact
workspace lockfile with `--frozen-lockfile`. It validates synthetic injected
configuration, initializes roles twice to exercise idempotence, applies both
databases' clean migrations and replays each, installs the Playwright package's
Chromium plus Linux libraries, runs **the complete `pnpm check`**, and rejects
tracked generated-file drift. No failure is tolerated or database test skipped.

`pnpm check` runs environment validation, actual Next/React/hooks/import/a11y/TS
lint, every package's typecheck, full frozen-contract validation, all unit tests,
all PostgreSQL integration tests, production builds and all browser/E2E tests.
The root command uses `&&`: a failure stops the gate and propagates a nonzero exit.
Do not substitute scoped test paths or `--passWithNoTests` in CI.

`quality-gate` (BM required quality gate, 5-minute limit) depends on `quality` and
runs with `if: always()`. Its shell exits successfully **only** when
`needs.quality.result` equals `success`; failure, cancellation, skipped and missing
values fail. A same-ref superseding run cancels obsolete work. The newest candidate
must pass. Configure **BM required quality gate** as a required status check only
after the first hosted run establishes the actual check context. Branch protection
is external configuration and is not changed by this ticket. If adding another
required validation job later, add it to both `needs` and the success predicate.

## PostgreSQL and migration protection

The service uses exactly BM-005's PostgreSQL 18.6 bookworm image and SHA-256 digest,
with a loopback port mapping. There is no database volume/cache. Its synthetic
administrator creates only local CI roles/databases using the same bootstrap SQL
as development. Migrator/runtime and test migrator/runtime are distinct logins;
runtime roles have no superuser/CREATEDB/CREATEROLE/BYPASSRLS or schema ownership.
The administrator password differs from the local Compose example. No job reads
production/customer credentials or contacts an application provider.

The service starts empty. 001–004 apply in deterministic filename order to both
application and test databases, then replay. Existing integration tests create
additional random loopback `bm005_<uuid>_test` databases and remove only those.
They assert all four migration outputs in order, canonical checksums, FORCE RLS,
real Git clones with autocrlf enabled, legitimate LF and historical CRLF replay,
unchanged checksum/timestamp history, and nonzero refusal of a substantively
changed already-applied file. Unit cases cover SQL tokens, whitespace, comments,
BOM and preservation of other bytes. All foundation tenant/privacy/transaction
tests remain part of the gate. Migrations 001–004 are unchanged by BM-006.

Never edit an applied migration or repair failure by rewriting migration history.
Foundation owns new forward SQL/auth/queue migrations; Lead serializes contracts
and dependency changes. A reviewed future migration updates relevant assertions
without weakening protection of prior files. CI is not permission to use local
CREATEDB/CREATEROLE/bootstrap privileges in production.

## Artifacts and cache

Playwright runs serially with no retry and forbids focused tests in CI. It retains
traces on failure and screenshots for failed browser tests, with an HTML report.
The existing outage test attaches bounded technical process logs and observations.
Failed CI uploads only `test-results/` and `playwright-report/`, excluding hidden
files, for seven days. A failure before test output exists has no artifact and
still fails. Fixed step IDs/outcomes are written to the GitHub step summary;
inputs, environment values and step outputs are not serialized by that reporter.

All tests use synthetic local data. Do not add environment dumps, raw connection
strings, customer fixtures, credentials or unredacted provider outputs to logs or
attachments. Generated artifacts are ignored and must never be committed. Review
future authenticated browser traces for sensitive content before enabling upload;
BM-006 has no login/session/customer surfaces. Artifact upload is diagnosis only
and cannot turn a failed validation result into success.

Only the pnpm content-addressed dependency store is cached, keyed by OS/architecture,
exact Node/pnpm, lockfile, workspace policy and `.npmrc`. A missing cache triggers
the same frozen install. There are no broad restore keys and no cached database,
tenant state, secrets, `node_modules`, build, Next or browser results. Strict peer,
release-age and allowed-build policies remain unchanged. ESLint 9.39.1 remains the
existing maintenance-only concern; BM-006 performs no dependency upgrade/audit.

## Local validation versus hosted evidence

Run the [development gates](development.md) on a private local PostgreSQL cluster.
CI mode must provide all variables directly; it needs no `.env`. For a closer
reproduction, install Chromium with the pinned Playwright CLI, inject the workflow's
synthetic variables using your isolated database port and set `CI=true`, `BM_ENV=ci`.
Run `pnpm check` without a root `.env`. Windows CI-mode success does not establish
Linux system-library installation or GitHub runner/service/network behavior.

Validate the workflow with upstream actionlint and record its version/checksum.
BM-006 uses locally downloaded actionlint 1.7.7 for static YAML/Actions-expression
validation; it is not a workspace dependency or an automatic dependency upgrade.
The existing installed YAML parser can separately inspect workflow wiring.
Schema/static validation and local shell success/failure probes cannot establish
GitHub scheduling, action downloads, service startup, cache restoration, artifact
upload, required-check enforcement or fork/merge-group behavior. Those require a
real GitHub-hosted run. Do not claim CI passed before that happens.

## Future release and exact handoffs

The next action is independent BM-006 Lead/QA review against the reported base and
final SHA. No task here merges, pushes, creates a remote, provisions services,
configures branch protection, runs a production migration or deploys. Later release
work must select an approved candidate/environment, prove supported configuration,
least-privilege credentials and TLS, complete genuine integration/sample gates and
measured DB+object recovery (BM-029), then obtain explicit human production approval.
RPO <=15m and RTO <=4h remain targets, not BM-006 achievements. Rollback of this
ticket is tooling/configuration only; preserve existing database data and migration
history. There is no down migration. Do not remove BM-005 checksum/outage protections.

**BM-007 — Foundation, not started:** use independently reviewed BM-005 base
`06c854558da74cbaed48614e84532e5db6d02222`; after BM-006 is reviewed/merged, Lead
records its actual prerequisite merge SHA. Own DB/auth/access scope and reviewed
Better Auth passkey/controlled OTP/session integration, policy context and protected
recovery. Preserve frozen permissions, runtime/migrator separation and tenant RLS;
add forward auth migrations only through Foundation. Run identity/access unit,
integration and browser suites plus full `pnpm check` (AT-01/02/10). BM-006 supplies
CI/runbooks only and has not installed or implemented identity.

**BM-008 — Ingestion, not started:** require reviewed BM-005 plus an actual
Foundation MG-02 evidence/queue handoff merge; do not treat the harmless counter
consumer as complete evidence/job infrastructure. Request missing evidence/queue
SQL from Foundation. Scope is private originals/quarantine, checksum/dedup,
authenticated streaming and outbox-job crash proof in the ticket's evidence,
storage, worker and API paths. Authenticated routes depend on the reviewed BM-007
identity contract. Use synthetic private local storage initially; production
provider choice/access remains separately gated. Run evidence/jobs integration,
relevant browser tests and full `pnpm check` (AT-10/27/28, AT-30 prerequisite).
Neither this handoff nor the runbook authorizes starting either ticket.

Primary implementation references: [GitHub PostgreSQL services](https://docs.github.com/en/actions/tutorials/use-containerized-services/create-postgresql-service-containers),
[checkout pin and history/credential options](https://github.com/actions/checkout/tree/3d3c42e5aac5ba805825da76410c181273ba90b1),
[Node setup pin](https://github.com/actions/setup-node/tree/820762786026740c76f36085b0efc47a31fe5020),
[cache pin](https://github.com/actions/cache/tree/55cc8345863c7cc4c66a329aec7e433d2d1c52a9),
[artifact pin](https://github.com/actions/upload-artifact/tree/043fb46d1a93c77aae656e7c1c64a875d1fc6a0a),
[Playwright configuration](https://playwright.dev/docs/test-configuration), and
[actionlint 1.7.7](https://github.com/rhysd/actionlint/tree/v1.7.7).
