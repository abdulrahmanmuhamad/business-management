# BM-005 foundation

## Scope

BM-005 establishes the local TypeScript workspace, frozen-contract validation, PostgreSQL tenant foundation, transaction primitives, and health/readiness surfaces. It does not implement authentication, business APIs, or business workflows assigned to BM-006, BM-007, or BM-008.

## Runtime and workspace

The repository pins Node 24.21.0 and pnpm 12.3.4. `apps/web` owns the Next.js process and `apps/worker` owns background delivery. Shared packages separate contracts, domain rules, database access, provider-independent integrations, UI, and synthetic test support.

Copy `.env.example` to `.env`, then run:

```text
pnpm install --frozen-lockfile
pnpm dev:infra
pnpm db:migrate
pnpm dev
```

Development and test each have distinct migration-owner and non-owner runtime URLs. All four variables are mandatory. Web, worker, and integration code use only `DATABASE_URL` or `TEST_DATABASE_URL`; migration and reset scripts alone read the migration-owner URLs. Local examples contain only synthetic development credentials. Future production configuration must come from the deployment environment; no production value or provider endpoint is committed.

Docker Compose pins PostgreSQL 18.6 by image digest. On Windows, `pnpm dev:infra` can also initialize and start the official PostgreSQL 18.6 binary archive when it has been explicitly extracted to `.local/postgresql-18.6/pgsql`; it never downloads or silently installs one. The local archive URL is `https://get.enterprisedb.com/postgresql/postgresql-18.6-1-windows-x64-binaries.zip`. The fallback binds only to `127.0.0.1:55432` and uses local trust authentication; it is unsuitable for a shared or production host.

## Contracts

`packages/contracts/src/generated` is a byte-for-byte copy of `docs/m0/contracts`. `pnpm contracts:sync` refreshes the copies. `pnpm contracts:check` fails on drift, validates the OpenAPI 3.1 document, compiles the JSON Schema 2020-12 definitions, checks every positive and negative example, and resolves every event schema binding. The frozen M0 files remain authoritative.

## Database and transactions

Migrations are ordered SQL files with recorded SHA-256 checksums. They create tenant, legal-entity, location/configuration, multiple-PNC-machine, employee-location identity, and retention-policy foundations. They also create the minimum counter, audit, immutable outbox, delivery, consumer-effect, and idempotency tables used to prove the write path. `bm_app` is a non-owner, non-`BYPASSRLS` role. Every application transaction sets a transaction-local tenant ID before accessing RLS-protected rows.

### Checkout-independent migration identity (BM-005 R2-01)

`.gitattributes` sets `packages/database/migrations/**/*.sql text eol=lf`,
covering all existing SQL migrations and future SQL files at any depth even when
`core.autocrlf=true`. The migrator independently hashes canonical bytes: remove
only each CR immediately followed by LF. It does not trim whitespace, remove a
BOM, transcode encoding, change lone CR bytes, SQL tokens or comments. SQL execution
continues to read the original file as UTF-8. New history records always contain
SHA-256 of the canonical bytes. No Git executable is required at runtime.

Pre-R2 history may legitimately contain SHA-256 of raw LF or raw CRLF checkout
content. Replay accepts only the canonical hash or the hash of the exact CRLF
representation of those same canonical bytes. The latter logs
`legacy CRLF checksum; history preserved`; neither checksum nor applied timestamp
is rewritten. A substantive change fails both comparisons. Unknown hashes (including
unverifiable historical mixed line endings) fail closed and require review against
the original migration artifact; never reset or blindly update history to proceed.
Migrations 001–004 themselves are unchanged and no new migration is needed.

Tests cover byte preservation, actual clean Git clones with autocrlf enabled,
future/nested SQL attributes, LF and CRLF historical databases, unchanged history
and substantive-drift rejection. Clone tests reuse installed dependencies; they
are checkout/migration tests, not separate clean dependency-install evidence.

The harmless `foundation.counter.increment` command locks the current record, checks the expected version, writes the state change, audit event, immutable outbox event, delivery, and idempotency result in one PostgreSQL transaction. Reusing the same key and request returns the recorded result. Reusing the key with different input fails. A stale expected version fails without partial writes. The worker consumes the internal `internal.foundation.test.v1` event, records one deduplicated consumer effect, and changes only delivery state. This internal event is test scaffolding and does not add to the frozen external event catalog.

## Exact decimal decision

Money enters domain code as a plain base-10 string and remains a string; binary floating point is never used for amounts. Each location/config supplies currency precision. USD fixtures configure precision 2. Rounding uses `ROUND_HALF_UP` on magnitude, so ties move away from zero for both positive values and refunds: `1.005` becomes `1.01`, and `-1.005` becomes `-1.01`. The original source string is retained beside the rounded amount. This BM-005 decision resolves the tie-breaking choice explicitly authorized after M0.

## BM-005 remediation: forward migrations and configuration

QA-01/03: migrations 001/002 remain byte-for-byte unchanged. Migration 003
replaces the location constraint with the frozen `gas_station` / `restaurant`
values and makes counter identity/location immutable. Runtime validation uses
the same values. Existing counter writes lock the tenant-owned record, reject a
different supplied location, and take audit/outbox attribution from the written
record's `RETURNING location_id`. Rejected writes roll back the idempotency claim.
R2-01 extends LF checkout attributes to all migration SQL files and canonicalizes
checksums as described above; no migration SQL content is edited or renormalized.

Legacy `store`, `office`, `warehouse`, and `other` have no approved mapping.
003 fails atomically if any exist; it does not guess or rewrite them. Before
applying, stop local writers and inspect all rows with migration-owner privileges
under appropriate RLS scope. Owner queries without tenant context are filtered by
FORCE RLS and are not an all-tenant inventory. The remediation found eight
synthetic `store` rows in local `bm_test`; development migrated successfully.

For disposable pre-release test fixtures, run `pnpm db:reset:test`, then
`pnpm db:migrate:test` and regenerate fixtures with the corrected types. The reset
deletes BM schemas and all test fixture history, validates a loopback `*_test`
database, and reapplies every migration with checksums. Never reset customer data
or infer a business mapping. A development database with legacy values must be
explicitly recreated as disposable local data or receive a separately reviewed
data correction; there is no automatic development/production reset command.
Migration regressions create randomly named loopback `bm005_*_test` databases,
exercise 001/002 upgrade rejection, the actual reset script, clean apply, checksum
replay and existing failed delivery conversion, then remove only those databases.

QA-05: migration 004 adds `max_attempts` (default 3, allowed 1–10), `failed_at`,
`quarantined_at`, retryable/quarantined states, and an available-work index.
Historical `failed` meant unsupported events and becomes quarantined with its
error and attempt count preserved. The migration holds a DDL lock, temporarily
removes FORCE RLS for the migration owner to update all tenants, and restores it
before commit. Runtime roles retain tenant RLS throughout normal operation.
Claims use `FOR UPDATE SKIP LOCKED` in the same transaction as the consumer
effect; crashes roll back the claim/effect together. Unsupported type/schema
versions quarantine immediately. Handler failures roll back to a savepoint,
preserve a bounded error, and retry after 1, 2, 4… seconds (capped at 60), becoming
terminal on the configured maximum attempt. Other available events can progress.
Consumer uniqueness still deduplicates replay. The injectable handler is a trusted
transactional dependency for local fault tests, never an event-controlled handler
or a mechanism for external effects. Connection/commit failures cannot record an
attempt while PostgreSQL is unavailable; worker status exposes poll failure.

QA-06: `WORKER_ENABLED` must explicitly be `true` or `false`. Enabled mode requires
a valid tenant UUID and PostgreSQL `DATABASE_URL`; ports must be 1–65535 and poll
intervals 1–60000 ms. Invalid configuration exits before listening. Readiness
also verifies the configured tenant exists through runtime RLS. Disabled mode
creates no processing pool or timer and cannot consume jobs even through direct
polling. It returns `/health` 200 and `/ready` 503 with `status` and `processing`
both `disabled`. `.env.example` deliberately selects this local idle mode; set
`WORKER_ENABLED=true` and dedicated worker database credentials to process global database-owned claims.
Successful processing clears the last delivery failure; idle polls and successful
readiness probes retain it until successful work or restart. Database connectivity
failures use separate recoverable state as described below. Delivery failure details remain in the database.
E2E starts enabled and disabled workers against a synthetic tenant in the local
test database and checks missing-scope startup failure.

### Database interruption and recovery (BM-005 R2-02)

The shared pool explicitly handles and logs idle `error` events. pg removes the
failed idle client automatically; throwing from this event previously terminated
the worker outside the polling catch. The installed pg 8.23.0 / pg-pool 3.14.0
implementation was inspected alongside the [official pool documentation](https://node-postgres.com/apis/pool#error).
Checked-out transaction clients also have an error listener because pg removes
its idle listener during checkout. A connection error rejects the transaction;
a broken connection or failed rollback discards that client at release. The
transaction listener is removed after release restores pool ownership.

Pools use a 2-second connection/acquisition timeout and 5-second query timeout.
These are per-operation bounds, not a total HTTP/transaction deadline. Log entries
contain fixed context and a bounded PostgreSQL/transport error code, never raw
connection URLs, credentials or SQL values. Worker diagnostics distinguish pool,
poll and readiness failures; delivery errors remain independently recorded.

Polling schedules one timeout after completion and prevents overlapping polls.
Database failures retry with exponential delay starting at the larger of 1 second
or the configured polling interval, capped at 60 seconds. Direct poll calls also
respect this delay. Idle pool events immediately mark database state degraded.
Every readiness request performs a current database query under the worker role. A
successful probe or poll clears database degradation and resets the retry delay;
recovery through readiness schedules the next poll at the configured interval.
A failure revision prevents an older successful query from erasing a newer pool
error. Database recovery never clears a quarantined/retryable delivery failure.

Health remains 200/alive through a runtime outage. Readiness is 503/unavailable
until both the current database/scope check and processing state are ready.
Configuration-shape errors still fail before listening. Valid-looking but rejected
credentials remain unavailable with a diagnostic code; retrying them does not
assert that they are transient or repair the configuration. Disabled mode still
creates no pool or timer. Shutdown cancels scheduling, waits for an in-flight poll,
closes the HTTP listener and ends the pool.

The automated outage harness forwards only loopback `*_test` PostgreSQL traffic.
It observes an idle worker backend, closes existing real TCP connections, rejects
new connections, and then restores forwarding. Real worker and built web processes
are used; PostgreSQL itself remains running so an independent connection can prove
that pending deliveries have no attempts, processing timestamp or effects during
the outage. The same worker PID recovers and processes the queued event once.
This is a controlled network interruption, not evidence of a full PostgreSQL
server restart, host failure, production orchestration or external delivery.
Separate integration tests cover interrupted transactions, clean shutdown during
outage, and preservation of delivery failures across healthy database checks.

QA-04: both public rounding helpers reject non-string amounts at runtime. Money
source is read once, validated, and retained as a string, including exact values
above the JavaScript safe-integer boundary. No authoritative money helper uses
Number or parseFloat for amount arithmetic; BigInt operates only on validated
decimal digits. Numeric precision settings are not monetary values.

QA-02: the root config loads Next core-web-vitals (including React, hooks, import
and accessibility rules) for web/UI files plus the existing strict TypeScript
rules. ESLint is pinned to 9.39.1 and eslint-config-next to 16.3.4 at root.
`scripts/verify-lint-config.mjs` executes intentionally invalid in-memory TSX
through that actual config and requires diagnostics from all six rule families
before linting repository files. Strict peer checks remain enabled. Installed
peer ranges: Next >=9; React 7.37.5 through ^9.7; import 2.32.0 through ^9;
jsx-a11y 6.10.2 through ^9; hooks 7.1.1 includes ^9 and ^10; typescript-eslint
8.70.0 includes ^9 and TypeScript >=4.8.4 <6.1.0. TypeScript remains 6.0.3.
The registry marks ESLint 9.39.1 deprecated; this compatible pinned maintenance
line needs review when the intended plugins support a newer ESLint major.

Rollback: do not deploy old worker code after 004 or old location fixtures after
003. Revert application code only with a compatible reviewed schema plan. For
disposable local test data, reset/reapply the selected reviewed branch; this
deletes fixture history. No production migration, external API or frozen event
catalog changes are included.

R2 adds no schema migration, dependency, required environment variable, business
API or event change. Reverting R2 pool/runtime changes restores the outage-crash
risk; reverting checksum tooling restores checkout-sensitive replay. Reverting
the canonical checksum writer also requires checking history against the old raw
file representation; never rewrite applied history as a rollback shortcut.

## Checks

`pnpm check` validates the runtime and environment, lints, type-checks, validates contracts, runs unit and real-PostgreSQL integration tests, builds every application/package, and runs API-level browser tests against built web and worker processes. `pnpm db:reset:test` only accepts a loopback-hosted database whose name ends in `_test`, drops its BM schemas, and reapplies all migrations for clean-apply verification.
