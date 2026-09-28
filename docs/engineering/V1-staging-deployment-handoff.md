# V1 staging deployment handoff

Prepared: 2026-09-27

Task: `V1-STAGING-DEPLOYMENT`

Approved base: `95fa80425c9a41f3362646a052123a4043e8d4b8`

Branch: `codex/v1-staging-deployment`

## Delivered scope

The candidate adds production web, worker and operations images; the fixed
single-host staging Compose/Caddy topology; strict deployment environment
validation; role provisioning and forward-only migrations; encrypted coordinated
database/evidence backup and disposable restore verification; bounded application
rollback; one-time bootstrap provisioning/revocation; health, smoke, status and
log operations; retention planning; deployment-focused tests; and the operator
plan/runbook.

The three logical commit groups are:

1. Production images and staging Compose topology.
2. Deployment, migration, backup, restore, rollback and bootstrap operations.
3. Deployment tests, plan, runbook and this handoff.

No migration, canonical/generated contract, dependency lockfile, application API
contract, business schema or event contract is part of this package.

## Historical r17 implementation-environment evidence

The r17 aggregate ran on isolated synthetic Linux QA resources against the
pre-commit source tree. It did not independently validate candidate `63dd6f2` and
does not validate the R1 remediation. A fresh aggregate on the exact final R1
commit is required before release review. It did not
use production credentials or business data, publish the application, contact
Resend, change DNS, request a public certificate, or run first-business bootstrap.

| Evidence | Result |
|---|---|
| Approved and actual HEAD | `95fa80425c9a41f3362646a052123a4043e8d4b8` |
| Command | Unmodified `corepack pnpm check` |
| Node / pnpm | `v24.21.0` / `12.3.4` |
| Docker Server / Compose | `29.8.1` / `5.5.1` |
| Environment / lint / typecheck / contracts | PASS / PASS / PASS / PASS |
| Contract totals | 19 event bindings; 128 schema examples; 59 semantic examples |
| Unit suite | 33 files / 464 tests passed |
| Integration suite | 32 files / 593 tests passed |
| Database | PostgreSQL 18.6; migrations applied through 051 |
| Build | All production workspace builds passed |
| Browser/API | 65 tests passed; outage database removed |
| Exit | `check_exit=0`; `command_exit=0` |
| Cleanup | 0 containers; 0 networks; 0 volumes |

Evidence directory:
`/opt/laila26/qa/checks/95fa8042-r13-aggregate/.local/aggregate-evidence-r17`

Pass sentinel: `V1_STAGING_DEPLOYMENT_R17_AGGREGATE_PASSED`

Independently calculated SHA-256:

- `PASSED`: `c098759f11ae904d2f1833a71a76f7dbc6ed0f5bf5deb7ce1b8ade84806fc2ae`
- `summary.txt`: `0f511b1f6b45a89a6401bd36e103e40d6eee53fa0227ebfb9a85d17560208523`
- `check.log`: `a05d90b8ebebd5e1801f98aedfdabbbefc8626b38436fbd09f81214abeab8a50`
- `check-tail.log`: `5c3dfe257a7694bc508edf5a0c48a17f253f98be4caba1c05d67bc44d001f954`

The retained `SHA256SUMS` file contains a pre-finalization digest for
`summary.txt`; the hashes above were recalculated directly from the final evidence
files. The sentinel, final summary, aggregate exit and cleanup state were also
read independently.

## R1 configuration and release requirements

- Install the non-secret `infra/env/staging.deployment.env.example` profile as
  `/opt/laila26/config/staging.deployment.env` and the values named by
  `infra/env/staging.env.example` as root-owned mode `0600`
  `/opt/laila26/secrets/staging.env` outside the release checkout.
- Keep database administrator, migrator, web runtime, worker runtime, read-only
  observer and temporary
  bootstrap credentials distinct. Never expose test variables to staging.
- Use the reviewed Docker Server 29.8.1, Compose 5.5.1 and PostgreSQL 18.6
  topology. Only Caddy may publish 80/443; database and application networks stay
  internal.
- Keep the private-evidence directory durable, encrypted, restricted and shared
  only by web and worker. Configure the offline-held age recovery identity before
  claiming backups are recoverable.
- Configure the real staging origin, passkey RP values, public DNS/TLS and external
  mail only in a separately authorized release window.
- Provision and immediately revoke the one-time bootstrap login only after the
  verified owner can sign in and a human explicitly authorizes bootstrap.

## Rollback and limitations

Application rollback uses the previous immutable release record: application and
Caddy manifest digests, copied Caddyfile identity, migration head, origin, project,
ports and storage paths. Transactional deploy keeps `pending.env` separate and
promotes it only after health and smoke; failure restores the former healthy
application/Caddy release without changing `current.env`. Rollback does not reverse
migrations, PostgreSQL data, certificate state or evidence. Migrations
are forward-only; after an applied migration, use only a schema-compatible prior
application or a reviewed forward fix. Database/evidence recovery requires an
encrypted verified set, a disposable restore drill, evidence reconciliation and
human approval before changing the live target.

The package has not been pushed, merged or publicly deployed. DNS, provider
accounts, live email and real business bootstrap remain untouched. Independent
lead/QA approval is still required before merge, and human approval is required
before any public staging or production release.
