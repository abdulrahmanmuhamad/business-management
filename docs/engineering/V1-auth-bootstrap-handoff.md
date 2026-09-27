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
BM_BOOTSTRAP_DATABASE_URL=<dedicated bootstrap runtime PostgreSQL URL>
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
function `bm.bootstrap_first_business(...)` through a dedicated bootstrap
connection. `BM_BOOTSTRAP_DATABASE_URL` authenticates as a bootstrap login that can
`SET LOCAL ROLE bm_bootstrap_executor`; that executor has only `USAGE` on schema
`bm` and `EXECUTE` on the exact bootstrap function. The SECURITY DEFINER function
is owned by `bm_bootstrap_owner`, which is not grantable to the CLI login and holds
only the internal table/helper permissions required for the atomic bootstrap. The
normal app runtime, worker runtime, queue executor, `bm_app`, `bm_worker`, and
PUBLIC cannot execute the function or assume bootstrap executor authority. The
command does not expose a browser or unauthenticated endpoint.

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

## Bootstrap role provisioning runbook

This runbook is for staging and production managed PostgreSQL clusters. It is not
deployment authorization. `infra/postgres/init/001_local_roles.sql` is local
container provisioning only; it is not automatically applied to an already-existing
managed PostgreSQL cluster. Run these steps separately for staging and production
with each environment's own database, operator, temporary login, and secret.

The responsible operator is the approved database administrator for the target
environment. Steps explicitly marked database-administrator authority must be run
from the provider database console, an approved admin session, or an approved
database change workflow. Do not run them from web or worker service credentials.

Ordering is mandatory:

1. Create or verify the two permanent NOLOGIN bootstrap roles before applying
   migration `051`.
2. Apply migrations through `051`.
3. Create the temporary LOGIN role and secret only for the bootstrap CLI.
4. Run `corepack pnpm bootstrap:first-business` once with the approved inputs.
5. Revoke and disable the temporary LOGIN immediately after completion.

Do not drop `bm_bootstrap_owner` or `bm_bootstrap_executor` after migration `051`;
the function owner, ACLs, and policies depend on them. Dropping those NOLOGIN roles
is not rollback-safe and requires a reviewed compensating migration.

### Permanent roles

Database-administrator authority: create or verify the permanent owner role using
the same attributes as local provisioning:

```sql
CREATE ROLE bm_bootstrap_owner
  NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
```

If the role already exists, verify it instead of recreating it:

```sql
SELECT rolname, rolcanlogin, rolsuper, rolcreatedb, rolcreaterole,
       rolinherit, rolbypassrls, rolreplication
  FROM pg_roles
 WHERE rolname = 'bm_bootstrap_owner';
```

Expected: one row, `rolcanlogin=false`, and every privilege flag above is `false`.

Database-administrator authority: create or verify the permanent executor role
using the same attributes as local provisioning:

```sql
CREATE ROLE bm_bootstrap_executor
  NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
```

Verify it:

```sql
SELECT rolname, rolcanlogin, rolsuper, rolcreatedb, rolcreaterole,
       rolinherit, rolbypassrls, rolreplication
  FROM pg_roles
 WHERE rolname = 'bm_bootstrap_executor';
```

Expected: one row, `rolcanlogin=false`, and every privilege flag above is `false`.

Apply only the role relationship required by the reviewed implementation. The
migrator role must be able to make `bm_bootstrap_owner` own the SECURITY DEFINER
function during migration `051`; the bootstrap CLI login is not granted owner
membership. Replace `bm_migration_runtime` with the environment's approved migration
role:

```sql
GRANT bm_bootstrap_owner TO bm_migration_runtime;
```

Do not grant `bm_bootstrap_executor` to `bm_app`, `bm_worker`,
`bm_queue_executor`, web runtime, worker runtime, or the migration role. Do not
grant `bm_bootstrap_owner` to the temporary bootstrap login.

Verify the permanent role graph before migration:

```sql
SELECT pg_has_role('bm_migration_runtime', 'bm_bootstrap_owner', 'MEMBER') AS migrator_can_own,
       pg_has_role('bm_app', 'bm_bootstrap_executor', 'MEMBER') AS app_executor_member,
       pg_has_role('bm_worker', 'bm_bootstrap_executor', 'MEMBER') AS worker_executor_member,
       pg_has_role('bm_queue_executor', 'bm_bootstrap_executor', 'MEMBER') AS queue_executor_member;
```

Expected: `migrator_can_own=true`; every other column is `false`.

Apply migrations through `051` with the approved migration process, then verify:

```sql
SELECT name, checksum
  FROM bm_migrations.applied
 WHERE name = '051_v1_first_business_bootstrap.sql';
```

Expected checksum:

```text
e929257adfe608bbcae6e97eccd3fce4334c06cb00c99bd1fd4c35a0532710ea
```

### Temporary bootstrap login

Database-administrator authority: create a temporary dedicated LOGIN role only
after migration `051` is applied and only for the bootstrap execution window. Use
an environment-specific name such as `bm_bootstrap_runtime_20260927_prod`. The role
must have no inheritance and no unrelated memberships:

```sql
CREATE ROLE bm_bootstrap_runtime_20260927_prod
  LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
GRANT bm_bootstrap_executor TO bm_bootstrap_runtime_20260927_prod;
```

Generate and store the login password with the deployment provider's secret
manager. Never place the password in Git, documentation, ticket text, shell
history, process arguments, copied SQL, screenshots, or logs. Prefer the provider's
console password field or secret-manager rotation workflow. If only interactive
PostgreSQL access is approved, set the password from an interactive `psql` session
using `\password bm_bootstrap_runtime_20260927_prod` so the value is not pasted into shell
history or committed files.

Construct `BM_BOOTSTRAP_DATABASE_URL` in the secret manager for the one-time CLI
environment only. The URL must target the same database endpoint as
`MIGRATION_DATABASE_URL`, `DATABASE_URL`, and `WORKER_DATABASE_URL`, and its
username/password must be the temporary bootstrap login's credentials. The current
CLI validator requires a credentialed PostgreSQL URL with a database name and no
query string; require TLS through the managed database endpoint or provider secret
configuration for this secret. Do not inject `BM_BOOTSTRAP_DATABASE_URL` into web
or worker services.

Verify the temporary role before use:

```sql
SELECT rolname, rolcanlogin, rolsuper, rolcreatedb, rolcreaterole,
       rolinherit, rolbypassrls, rolreplication
  FROM pg_roles
 WHERE rolname = 'bm_bootstrap_runtime_20260927_prod';

SELECT pg_has_role('bm_bootstrap_runtime_20260927_prod', 'bm_bootstrap_executor', 'MEMBER') AS executor_member,
       pg_has_role('bm_bootstrap_runtime_20260927_prod', 'bm_bootstrap_owner', 'MEMBER') AS owner_member,
       pg_has_role('bm_bootstrap_runtime_20260927_prod', 'bm_app', 'MEMBER') AS app_member,
       pg_has_role('bm_bootstrap_runtime_20260927_prod', 'bm_worker', 'MEMBER') AS worker_member,
       pg_has_role('bm_bootstrap_runtime_20260927_prod', 'bm_queue_executor', 'MEMBER') AS queue_member;
```

Expected: the first query returns one LOGIN row with no elevated privilege flags;
the second query returns `executor_member=true` and all other columns `false`.

Verify function ACLs after migration:

```sql
SELECT pg_get_userbyid(proc.proowner) AS owner,
       has_function_privilege('bm_bootstrap_executor',
         'bm.bootstrap_first_business(text,text,text,text,text,text,text,text,time,time)', 'EXECUTE') AS bootstrap_execute,
       has_function_privilege('bm_app',
         'bm.bootstrap_first_business(text,text,text,text,text,text,text,text,time,time)', 'EXECUTE') AS app_execute,
       has_function_privilege('bm_worker',
         'bm.bootstrap_first_business(text,text,text,text,text,text,text,text,time,time)', 'EXECUTE') AS worker_execute,
       has_function_privilege('bm_queue_executor',
         'bm.bootstrap_first_business(text,text,text,text,text,text,text,text,time,time)', 'EXECUTE') AS queue_execute,
       EXISTS (
         SELECT 1 FROM aclexplode(proc.proacl) acl
          WHERE acl.grantee = 0 AND acl.privilege_type = 'EXECUTE'
       ) AS public_execute
  FROM pg_proc proc
 WHERE proc.oid =
       'bm.bootstrap_first_business(text,text,text,text,text,text,text,text,time,time)'::regprocedure;
```

Expected: owner `bm_bootstrap_owner`, `bootstrap_execute=true`, and every app,
worker, queue, and PUBLIC execute column `false`.

Verify direct writes remain denied from the temporary login. Connect with the
temporary login secret from an approved secure shell that does not echo the secret,
then run:

```sql
BEGIN;
SET LOCAL ROLE bm_bootstrap_executor;
INSERT INTO bm.tenants (id, name)
VALUES (gen_random_uuid(), 'forbidden direct bootstrap write');
ROLLBACK;
```

Expected: the `INSERT` fails with PostgreSQL `42501` permission denied. Roll back
the transaction after the check.

### Bootstrap execution

Before invoking the CLI, verify the intended owner has completed a real
verified-email login in the target environment. The owner email must be:

```text
elghanaminc@gmail.com
```

Run the CLI from an approved one-time execution environment that receives
`BM_BOOTSTRAP_DATABASE_URL` from the secret manager and does not expose secrets in
process arguments, shell history, or logs. Do not add the bootstrap URL secret to
web or worker service environments.

Approved business inputs:

```text
FIRST_BUSINESS_OWNER_EMAIL=elghanaminc@gmail.com
FIRST_BUSINESS_LEGAL_NAME=Elghanam INC.
FIRST_BUSINESS_DISPLAY_NAME=Elghanam INC.
FIRST_BUSINESS_LOCATION_NAME=Crown Belair
FIRST_BUSINESS_ADDRESS=5901 Belair Rd, Baltimore, MD 21206
FIRST_BUSINESS_TIMEZONE=America/New_York
FIRST_BUSINESS_CURRENCY=USD
FIRST_BUSINESS_LOCATION_TYPE=gas_station
FIRST_BUSINESS_BUSINESS_DAY_CUTOFF=00:00
FIRST_BUSINESS_PNC_WINDOW_CUTOFF=22:00
```

Invoke:

```text
corepack pnpm bootstrap:first-business
```

Expected stdout:

```text
First-business bootstrap completed.
```

No owner user ID, owner membership ID, tenant ID, connection URL, password, API key,
or OTP should appear in stdout or stderr.

Verify database completion:

```sql
SELECT count(*)::int AS bootstrap_records
  FROM bm.first_business_bootstrap_records;

SELECT count(*)::int AS tenants FROM bm.tenants;

SELECT record.requested_owner_email,
       record.requested_legal_name,
       record.requested_display_name,
       record.requested_location_name,
       record.requested_address_text,
       record.requested_timezone,
       record.requested_currency,
       record.requested_location_type
  FROM bm.first_business_bootstrap_records record
 WHERE record.id = 'v1';

SELECT count(*)::int AS bootstrap_events
  FROM bm.outbox_events
 WHERE event_type = 'business.bootstrap.completed.v1';
```

Expected: one bootstrap record, one tenant, one bootstrap event, and the retained
metadata matches the approved business inputs. To prove no second
business/bootstrap was created, rerun the first two count queries after any
identical replay or recovery attempt; both counts must remain `1`.

### Immediate revocation

Database-administrator authority: immediately revoke the temporary login after
successful completion:

```sql
REVOKE bm_bootstrap_executor FROM bm_bootstrap_runtime_20260927_prod;
ALTER ROLE bm_bootstrap_runtime_20260927_prod NOLOGIN;
SELECT pg_terminate_backend(pid)
  FROM pg_stat_activity
 WHERE usename = 'bm_bootstrap_runtime_20260927_prod'
   AND pid <> pg_backend_pid();
```

Then remove `BM_BOOTSTRAP_DATABASE_URL` from the secret manager and from the
one-time execution environment. Do not remove the permanent NOLOGIN roles.

After revocation, verify the temporary login can no longer connect. If a provider
connection test reports only a generic authentication failure, record that bounded
failure without copying the password or URL into the evidence. Also verify no
runtime membership remains:

```sql
SELECT pg_has_role('bm_bootstrap_runtime_20260927_prod', 'bm_bootstrap_executor', 'MEMBER') AS executor_member,
       rolcanlogin
  FROM pg_roles
 WHERE rolname = 'bm_bootstrap_runtime_20260927_prod';
```

Expected after `NOLOGIN`: either one row with `executor_member=false` and
`rolcanlogin=false`, or no row if the approved procedure dropped the temporary
login instead:

```sql
DROP ROLE bm_bootstrap_runtime_20260927_prod;
```

Only drop the temporary login after membership is revoked and its sessions are
terminated. Never drop `bm_bootstrap_owner` or `bm_bootstrap_executor` as part of
bootstrap revocation.

### Recovery and rotation

If the CLI fails before transactional commit, the function rolls back and there
should be no bootstrap record, tenant, legal entity, location, owner membership,
audit row, or outbox event from the failed attempt. Confirm with the completion
queries above before retrying.

If the CLI fails after the database transaction commits but before the operator
sees stdout, inspect the completion queries. If exactly one bootstrap record and
one tenant exist with the approved inputs, rerun the CLI once with identical inputs
to confirm the bounded replay output. If the replay returns `BM409` or `BM403`,
stop and escalate; do not edit rows manually.

If the temporary password may have been exposed before completion, rotate by
creating a new temporary bootstrap login, granting only `bm_bootstrap_executor` to
the new login, moving `BM_BOOTSTRAP_DATABASE_URL` to the new secret, revoking and
disabling the old login, and terminating only the old login's sessions. If exposure
is detected after completion, perform immediate revocation and remove the secret.

Staging must be handled separately from production. Use a staging-specific
temporary login, staging-specific secret, and staging-specific verified owner
login. Successful staging bootstrap proves the procedure only for staging; it is
not evidence that production was bootstrapped. Production requires a separate
operator record with its own verification, execution, completion, and revocation
evidence.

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

### Temporary-object shadowing remediation

Independent QA reproduced a PostgreSQL catalog-shadowing vulnerability through
the dedicated bootstrap login. The login created a temporary relation named
`pg_timezone_names`, inserted `Fake/Zone`, granted the effective function owner
`bm_bootstrap_owner` permission to read it, used the approved `SET LOCAL ROLE
bm_bootstrap_executor` boundary, and successfully bootstrapped a location with
the fake timezone because unqualified relation lookup considers `pg_temp` first.

Migration `051` now validates against the authoritative catalog using exactly:

```sql
SELECT 1 FROM pg_catalog.pg_timezone_names WHERE name = timezone_name
```

The function retains `SECURITY DEFINER` and its fixed `SET search_path =
pg_catalog`. A real PostgreSQL regression recreates the temporary relation and
grant through the bootstrap login, requires canonical `BM422` rejection for
`Fake/Zone`, proves zero tenant, legal entity, location, membership, bootstrap
record, audit, and outbox effects, removes temporary probe state in `finally`,
and then proves `America/New_York` still succeeds. Restoring the original
unqualified relation makes this regression fail because the fake timezone is
accepted. Inspection of migration `051` found no other unqualified PostgreSQL
catalog relation inside a `SECURITY DEFINER` function.

`051_v1_first_business_bootstrap.sql` canonical SHA-256:

```text
cf7f885d9c3c1aab0c8988187a4f0df8a732c6eb863a184de7c2b1a96691c034
```

QA remediation checksum after isolating first-business bootstrap authority:

```text
030027630f77301a4c7031c0d95f79f33f7f14b9492e1e0b71949a85dec79c25
```

Temporary-object shadowing remediation checksum:

```text
e929257adfe608bbcae6e97eccd3fce4334c06cb00c99bd1fd4c35a0532710ea
```

## Changed files

- `apps/web/lib/auth-environment.ts`
- `apps/web/lib/otp-transport.ts`
- `docs/m0/contracts/events.json`
- `docs/m0/contracts/examples.json`
- `docs/m0/contracts/openapi.json`
- `docs/m0/contracts/schemas.json`
- `.env.example`
- `infra/postgres/init/001_local_roles.sql`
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
- `packages/database/src/pool.ts`
- `scripts/bootstrap-first-business.mjs`
- `scripts/environment.mjs`
- `tests/e2e/v1-browser-read-workflows.spec.ts`
- `tests/unit/auth-mail.test.ts`
- `tests/unit/auth-security-remediation.test.ts`
- `tests/unit/environment.test.ts`
- `tests/integration/evidence-queue.test.ts`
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
- `corepack pnpm test:unit`: PASS, 32 files / 454 tests.
- `corepack pnpm exec vitest run --config vitest.integration.config.ts tests/integration/v1-first-business-bootstrap.test.ts --no-file-parallelism`: final PASS, 1 file / 5 tests.
- `corepack pnpm exec vitest run --config vitest.integration.config.ts tests/integration/migrations.test.ts --no-file-parallelism`: final PASS, 1 file / 70 tests.
- `corepack pnpm exec vitest run --config vitest.integration.config.ts tests/integration/evidence-queue.test.ts --no-file-parallelism`: final PASS, 1 file / 48 tests.
- `corepack pnpm test:e2e -- tests/e2e/v1-browser-read-workflows.spec.ts`: final PASS, 1 browser test.
- `corepack pnpm db:reset:test`: PASS after each migration checksum-changing fix; applied migrations `001` through `051`.
- `corepack pnpm check`: final PASS. Stages passed: env validation, lint, typecheck, contracts, 32 unit files / 454 tests, 32 integration files / 592 tests, build, and 65 E2E tests. Better Auth emitted expected diagnostics during build and negative-path auth tests, but the command exited `0`.
- `git diff --check`: PASS with only informational LF-to-CRLF warnings.

Initial failures resolved during validation:

- Focused bootstrap integration exposed that the initial bootstrap owner split still used a row-locking auth-user read; fixed by removing the unnecessary `FOR SHARE` because the global bootstrap advisory lock serializes the command.
- Focused bootstrap integration then exposed missing execute authority for existing tenant-context helper functions called by RLS; fixed with exact `bm_bootstrap_owner` helper grants.
- Focused bootstrap integration then exposed missing bootstrap-owner outbox RLS; fixed with explicit bootstrap-owner audit/outbox policies.
- Focused bootstrap CLI coverage exposed that the root script could not import the TypeScript database barrel under plain Node; fixed by resolving `pg` through the database package and keeping the CLI's dedicated bootstrap transaction local to the script.
- First aggregate `corepack pnpm check` exposed an older evidence-queue catalog inventory assertion missing the new bootstrap outbox policy; fixed by adding the exact policy name while preserving the no-PUBLIC/no-`bm_worker` assertions.

## Remaining gates

- Execute the manual live Resend staging test only after staging secrets and DNS are
  actually provisioned.
- Independent QA/lead approval remains required before merge; human approval remains
  required before production release.
