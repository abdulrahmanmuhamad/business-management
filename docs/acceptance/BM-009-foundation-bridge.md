# BM-009 Foundation contract bridge acceptance

Date: 2026-09-16

Branch: `codex/bm009-foundation-bridge`

Starting SHA: `191fea20fd83814b56d9e6d312d66653c3aafe2f`

Override-remediation starting SHA: `5b0024ea87e8818cc03785e3006347d2944e1d34`

Database: PostgreSQL 18.6, isolated worktree-local synthetic databases

Status: local implementation gates pass; independent Lead/QA approval is pending.

## Scope and artifacts

This is the Foundation prerequisite discovered by the BM-009 preflight. It covers
P1-03 through P1-06 and the schedule portions of AT-03, AT-05, and AT-22. It does
not implement BM-009 HTTP/application recurrence behavior or any BM-010 live access,
timekeeping, attendance, clock-in, or geolocation behavior.

Migration: `028_bm009_schedule_contract_bridge.sql`

SHA-256: `bebb43e86e4461e1c48591cfd2d87d84ad4372d60022d89ca8b9e6e61e75c73b`

Git comparison against the starting SHA returned exit 0 for all migrations 001-027
and separately for the four frozen generated public contract files. No dependency or
lockfile changed.

## Focused acceptance matrix

The 12 focused integration tests use real UUIDs and PostgreSQL facts rather than
mock IDs. Together they prove the required A-AG matrix:

| Required probes | Result |
|---|---|
| Owner, delegated partner, exact-location manager template creation | Pass |
| Manager wrong location, employee, unassigned, platform-role-only denial | Pass |
| READ_ONLY support mutation denial; exact FULL support mutation | Pass |
| Foreign-tenant and same-tenant wrong-location real template denial | Pass, generic inaccessible result |
| Template replay and changed-payload conflict | Pass; one row, replayed result, `BM409` conflict |
| Draft date/timezone/assignment persistence and later authorized read | Pass |
| Timezone mismatch, foreign membership, wrong-location membership/template | Pass; `BM422` for semantic timezone and generic `BM404` for inaccessible identities |
| Draft replay, reordered-weekday canonical replay, changed draft conflict | Pass |
| Resolver exact relationship/date, past/future effectivity, revoked membership | Pass |
| Resolver foreign tenant and employee coworker-discovery denial | Pass; generic null |
| Publication intent membership/template/weekday/date/local-time validation | Pass; atomic rollback |
| Template swap, membership swap, employee-location swap | Pass; `BM422` |
| Template grace and changed location-default isolation | Pass; 1,020/2,580 seconds retained after defaults changed to 1/2 seconds |
| BM-009 responsibilities | Pass; publication is exactly `[]`, override injection of `["operations"]` is rejected with `BM422` |
| Responsibility-denial atomicity | Pass; target unchanged, no replacement/override/success audit/new publication event/idempotency record |
| Corrected override and idempotency | Pass; the denied key succeeds with exact `[]`, then changed payload reuse returns `BM409` |
| Responsibility canonicalization | Pass by implementation; trimmed distinct labels are sorted before comparison, while no legitimate nonempty BM-009 publication path exists |
| Revocation between resolution and publication | Pass; publication fails closed |
| Reusable-template assignment lineage | Pass; source ID retained and direct substitution rejected with `BM422`; MG-03 source ID remains null |
| Override context exact metadata and wrong-location/foreign denial | Pass; wrong-location caller gets `42501`, foreign assignment ID gets generic `BM404` |
| Forced RLS, no direct runtime table ACL, fixed-search-path SECURITY DEFINER | Pass |
| Migrations 001-027 byte identity | Pass against starting SHA |

The adversarial probes explicitly cover forged authority by construction: no new
typed/SQL capability accepts tenant ID or actor ID, and all test actions derive them
from the active session. Real foreign tenant/template/membership IDs, wrong-location
IDs, inactive-date relationships, employee resolver use, READ_ONLY mutation, changed
idempotency payload, responsibility injection, grace tampering (no input field
exists), reusable-template lineage substitution, template/membership swaps, and
revocation after resolution all fail closed. No temporary probe remains.

## Commands and evidence

| Command | Result |
|---|---|
| `node --version` | Pass: `v24.21.0` |
| `corepack pnpm --version` | Pass: `12.3.4` |
| `corepack pnpm install --frozen-lockfile` | Pass: lockfile unchanged; 456 pinned packages linked from store |
| `corepack pnpm env:check` | Pass within final `pnpm check`: test environment valid, worker explicitly disabled |
| `corepack pnpm lint` | Pass; zero warnings |
| `corepack pnpm typecheck` | Pass for all nine workspace projects |
| `corepack pnpm contracts:check` | Pass: OpenAPI 3.1, JSON Schema 2020-12, 17 events, 80 examples |
| Focused bridge integration test | Pass: 1 file, 12 tests |
| Migration integration test | Pass: 1 file, 31 tests |
| MG-03 regression | Pass: 1 file, 21 tests |
| BM-007 integration regression | Pass: 3 files, 31 tests |
| MG-02 evidence/queue/confidentiality regression | Pass: 3 files, 103 tests |
| BM-008 ingestion/upload-context/confidentiality regression | Pass: 3 files, 83 tests |
| `corepack pnpm test:unit` | Pass: 11 files, 196 tests |
| `corepack pnpm test:integration` | Pass: 13 files, 299 tests |
| `corepack pnpm build` after development migration | Pass; all packages and optimized Next build |
| `corepack pnpm test:e2e` | Pass: 11 Playwright tests |
| `corepack pnpm check` | Pass end-to-end: env, lint, type, contracts, 196 unit, 299 integration, build, 11 E2E |
| `git diff --check` | Pass |

Fresh migration application logged `applied` for 001 through 028. Immediate replay
logged `unchanged` for every migration. The migration suite independently created
and dropped disposable PostgreSQL databases and verified clean install, upgrade, and
replay behavior.

The final full check's build was clean. Expected negative WebAuthn verification and
unresolved-proxy-IP diagnostics appeared during E2E while their corresponding
fail-closed tests passed. No bridge code touches Better Auth or runtime connection
handling.

## Setup retries and corrected failures

All non-passing command attempts were retained in the task record rather than being
reported as green:

- The first focused reproduction could not connect because the isolated database
  service was stopped. After the worktree-scoped PostgreSQL 18.6 service started,
  the authored regression failed exactly as intended: the vulnerable override
  accepted `["operations"]` and returned a replacement assignment.
- The first frozen install attempt was denied while refreshing worktree dependency
  links. The exact `--frozen-lockfile` command was rerun with filesystem permission;
  it reused the local store, changed no lockfile, and passed.

- The first type/migration composite encountered an incomplete local dependency
  store and sandbox-blocked package fetches. The pinned frozen-lockfile install was
  rerun with approved network access and passed without lockfile changes.
- Initial `dev:infra`/`db:migrate:test` attempts failed because neither Docker nor
  a native PostgreSQL binary was visible inside the default sandbox and no server was
  listening. The official 18.6 archive was temporarily downloaded to ignored
  `.local`, but Windows restricted-token startup was blocked. The approved
  worktree-scoped Docker startup then succeeded; the unused archive/extraction was
  removed after testing.
- A first focused bridge run passed 8 of 12 tests and exposed an ambiguous PL/pgSQL
  variable in publication. The variable was renamed, migration 028 was reapplied
  from a reset disposable test database, and all 12 passed.
- An early standalone build exited successfully but logged schema diagnostics before
  the development database had been migrated. After applying 001-028 to that local
  development database, standalone build and the final integrated build were clean.
- An earlier full check passed but logged one non-fatal transient schema-validation
  connection diagnostic. The final full check was rerun on the final SQL and passed
  cleanly through build and E2E.

## Security and privacy result

No cross-tenant, cross-location, coworker-discovery, support-scope, payroll, or
business-data exposure was found. UUID knowledge grants no access. New tables expose
no direct `bm_app`, `bm_worker`, or `PUBLIC` privileges. Template grace and empty
responsibilities are database-derived during publication. Employee-location status,
membership status, date effectivity, tenant, and location are rechecked inside the
publish transaction.

The reusable template's public facts are immutable because the frozen API provides
create but no update. Draft intent facts are immutable and retained after publication.
Existing MG-03 assignment and template history is unchanged. No physical attendance,
worked-time, or presence claim is created.

The remediation trigger identifies BM-009 strictly from non-null
`source_location_shift_template_id`. It compares the target and resulting assignment
responsibility sets at the durable override row boundary. The final database audit
confirmed PostgreSQL 18.6, enabled/forced RLS on `schedule_overrides`, fixed
`search_path=pg_catalog`, owner `bm_queue_executor`, no `SECURITY DEFINER`, and no
direct execution grant to either runtime role or `PUBLIC`.

## Configuration, rollout, rollback, and remaining dependency

No new package, secret, environment variable, provider, public schema, or event
version is required. Apply migration 028 before the Workforce consumer imports the
new typed functions.

After shared deployment, rollback is operational: stop the new consumer and return
to the previous compatible application while retaining migration 028 and all facts.
Any schema correction is a later forward migration. Do not delete or reinterpret
template, draft, assignment, audit, idempotency, or outbox history.

The only remaining blocker for BM-009 is independent Lead/QA review and merge of the
Foundation bridge. BM-009 application work was not resumed; BM-010 was not started.
Nothing was pushed, merged, or deployed.
