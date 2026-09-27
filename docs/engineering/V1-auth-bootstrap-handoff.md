# V1 authentication mail and first-business bootstrap handoff

Prepared: 2026-09-27

Branch: `codex/v1-auth-bootstrap`

Verified base before editing: `a3d9edad5a5ae290c3f15238483919d03fab8e48`

Exact requested file `docs/engineering/V1-staging-deployment-plan.md` was absent in
this checkout. Related release-readiness context was read from
`docs/engineering/V1-mobile-frontend-and-release-readiness.md` and
`docs/engineering/V1-completed-modules-ui-handoff.md`.

## Scope

Implemented only the V1 production authentication-mail prerequisite and an explicit
first-business bootstrap command. No push, PR, merge, deployment, external account
change, live email send, production credential, sample transaction, schedule, POS,
payroll, PNC machine, or demo seed was used.

## Authentication mail configuration

Required staging/production values:

```text
BM_ENV=staging|production
AUTH_MAIL_MODE=external
AUTH_MAIL_FROM=Laila 26 - Business Management <login@auth.laila26.com>
RESEND_API_KEY=<deployment secret>
```

Existing authentication configuration still applies:

```text
BETTER_AUTH_SECRET=<high entropy deployment secret>
BETTER_AUTH_URL=https://<auth host>
AUTH_RP_ID=<auth host>
AUTH_RP_ORIGIN=https://<auth host>
```

Staging and production validation now fail when capture mode is configured, when
`AUTH_TEST_CAPTURE_TOKEN` is present, or when Resend sender/key configuration is
missing or invalid. Capture mail remains available only for `development`, `test`,
and `ci`.

The Resend boundary uses standards-based `fetch` against
`https://api.resend.com/emails`, sends `Authorization: Bearer <RESEND_API_KEY>`,
uses a 5 second timeout, and returns the bounded public failure
`Authentication email could not be sent. Please try again shortly.` Provider response
bodies, API keys, authorization headers, and OTPs are not logged.

## First-business bootstrap configuration

Command:

```text
corepack pnpm bootstrap:first-business
```

Required environment variables:

```text
FIRST_BUSINESS_OWNER_EMAIL=elghanaminc@gmail.com
FIRST_BUSINESS_LEGAL_NAME=Elghanam INC.
FIRST_BUSINESS_DISPLAY_NAME=Elghanam INC.
FIRST_BUSINESS_LOCATION_NAME=Crown Belair
FIRST_BUSINESS_ADDRESS=5901 Belair Rd, Baltimore, MD 21206
FIRST_BUSINESS_TIMEZONE=America/New_York
FIRST_BUSINESS_CURRENCY=USD
```

Optional environment variables with inferred defaults:

```text
FIRST_BUSINESS_LOCATION_TYPE=gas_station
FIRST_BUSINESS_BUSINESS_DAY_CUTOFF=00:00
FIRST_BUSINESS_PNC_WINDOW_CUTOFF=22:00
```

The owner auth user must already exist, be active, and have verified email exactly
matching the normalized owner email. The command calls the reviewed database
function `bm.bootstrap_first_business(...)` through the normal app runtime role; it
does not expose a browser or unauthenticated endpoint.

Created atomically on an empty database:

- `bm.tenants`
- `bm.legal_entities`
- `bm.locations`
- `bm.tenant_memberships` protected primary owner
- primary-owner role-template authority, including existing trigger-seeded grants
- `bm.audit_events`
- `bm.outbox_events`
- `bm.first_business_bootstrap_records`

The current canonical `bm.locations` shape has no approved structured address
field. The supplied address is therefore persisted only in bootstrap metadata and
audit detail, not invented as a conflicting location column.

Identical reruns return the original result and create no duplicate tenant,
location, owner, membership, audit, outbox, or bootstrap effects. Changed reruns fail
with `BM409`. A verified but nonmatching owner email after completion fails with
`BM403`. A global advisory transaction lock serializes concurrent attempts.

The bootstrap outbox event is registered in the canonical and generated event
contracts as `business.bootstrap.completed.v1` with schema version `1`. Its payload
is reference-only: `tenant_id`, `legal_entity_id`, `location_id`, `owner_user_id`,
and `owner_membership_id`. Contract validation rejects private owner email, address,
or business-name payload fields for this event.

## Manual live Resend staging test

Do not perform this until staging DNS and secrets are approved:

1. Verify `login@auth.laila26.com` is an approved Resend sender and all required
   SPF/DKIM/DMARC DNS records are verified in Resend.
2. Configure staging with `AUTH_MAIL_MODE=external`, the exact `AUTH_MAIL_FROM`, and
   `RESEND_API_KEY` from the deployment secret store.
3. Confirm staging has no `AUTH_TEST_CAPTURE_TOKEN` or `TEST_*` credentials.
4. Start staging and request one OTP for a controlled test account.
5. Confirm the email arrives, the OTP succeeds once, replay fails, and no OTP/API key
   appears in application logs.

This handoff does not claim the live Resend test passed; no real credentials or DNS
were available here.

## Rollback

Mail rollback is code/config only: revert the Resend transport and deployed
configuration requirements. Do not configure staging/production back to capture.

Bootstrap rollback is forward-fix only after migration `051` is applied. Do not
rewrite or delete retained tenant, legal entity, location, membership, audit, outbox,
or bootstrap metadata rows. A code rollback can remove the CLI/wrapper, but the
migration requires a reviewed compensating migration if production state exists.

## Migration checksum

`051_v1_first_business_bootstrap.sql` canonical SHA-256:

```text
cf7f885d9c3c1aab0c8988187a4f0df8a732c6eb863a184de7c2b1a96691c034
```

## Changed files

- `apps/web/lib/auth-environment.ts`
- `apps/web/lib/otp-transport.ts`
- `docs/m0/contracts/events.json`
- `docs/m0/contracts/examples.json`
- `docs/m0/contracts/openapi.json`
- `docs/m0/contracts/schemas.json`
- `infra/env/staging.env.example`
- `infra/env/production.env.example`
- `package.json`
- `packages/contracts/scripts/validate-contracts.mjs`
- `packages/contracts/src/generated/events.json`
- `packages/contracts/src/generated/examples.json`
- `packages/contracts/src/generated/openapi.json`
- `packages/contracts/src/generated/schemas.json`
- `packages/database/migrations/051_v1_first_business_bootstrap.sql`
- `packages/database/src/first-business-bootstrap.ts`
- `packages/database/src/index.ts`
- `scripts/bootstrap-first-business.mjs`
- `tests/e2e/v1-browser-read-workflows.spec.ts`
- `tests/unit/auth-mail.test.ts`
- `tests/unit/auth-security-remediation.test.ts`
- `tests/unit/environment.test.ts`
- `tests/integration/v1-first-business-bootstrap.test.ts`
- `tests/integration/migrations.test.ts`
- `docs/engineering/V1-auth-bootstrap-handoff.md`

## Commands and results

- `git fetch origin main`: PASS after sandbox approval.
- `git rev-parse HEAD`: `a3d9edad5a5ae290c3f15238483919d03fab8e48`.
- `git rev-parse origin/main`: `a3d9edad5a5ae290c3f15238483919d03fab8e48`.
- `corepack pnpm dev:infra`: PASS after escalation; Docker PostgreSQL became healthy on the repository `.env` port.
- `corepack pnpm exec vitest run --config vitest.unit.config.ts tests/unit/auth-mail.test.ts tests/unit/environment.test.ts`: PASS, 2 files / 28 tests.
- `corepack pnpm typecheck`: PASS.
- `corepack pnpm lint`: PASS.
- `corepack pnpm contracts:check`: PASS; OpenAPI 3.1, JSON Schema 2020-12, 19 event bindings, 128 schema examples, 59 semantic examples.
- `corepack pnpm test:unit`: PASS, 32 files / 452 tests.
- `corepack pnpm exec vitest run --config vitest.integration.config.ts tests/integration/v1-first-business-bootstrap.test.ts --no-file-parallelism`: final PASS, 1 file / 4 tests.
- `corepack pnpm exec vitest run --config vitest.integration.config.ts tests/integration/migrations.test.ts --no-file-parallelism`: final PASS, 1 file / 69 tests.
- `corepack pnpm test:e2e -- tests/e2e/v1-browser-read-workflows.spec.ts`: final PASS, 1 browser test.
- `corepack pnpm db:reset:test`: PASS after each migration checksum-changing fix; applied migrations `001` through `051`.
- `corepack pnpm check`: final PASS. Stages passed: env validation, lint, typecheck, contracts, 32 unit files / 452 tests, 32 integration files / 590 tests, build, and 65 E2E tests. Better Auth emitted expected diagnostics during build and negative-path auth tests, but the command exited `0`.
- `git diff --check`: PASS with only informational LF-to-CRLF warnings.

Initial failures resolved during validation:

- Focused bootstrap integration exposed a migration `051` ACL issue from row-locking `bm.first_business_bootstrap_records`; fixed by relying on the advisory lock and removing the row-lock clause.
- Full check exposed a persistent test DB with an older `051` checksum; fixed by resetting the test database after migration changes.
- Full integration exposed a duplicate `outbox_events` policy; fixed by using existing executor audit/outbox policies and keeping only new bootstrap-table policies.
- Full E2E exposed a V1 browser fixture date bug: PNC machines were activated relative to current time while the scenario uses `2026-09-25`. The fixture now uses a stable pre-occurrence active date and awaits the Safe Drop POST.
- Bootstrap integration cleanup attempted `pg_terminate_backend` without server privilege; cleanup now waits for its own pools to release connections before dropping the disposable database.

## Remaining gates

- Execute the manual live Resend staging test only after staging secrets and DNS are
  actually provisioned.
- Independent QA/lead approval remains required before merge; human approval remains
  required before production release.
