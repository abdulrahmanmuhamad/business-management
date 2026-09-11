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

The harmless `foundation.counter.increment` command locks the current record, checks the expected version, writes the state change, audit event, immutable outbox event, delivery, and idempotency result in one PostgreSQL transaction. Reusing the same key and request returns the recorded result. Reusing the key with different input fails. A stale expected version fails without partial writes. The worker consumes the internal `internal.foundation.test.v1` event, records one deduplicated consumer effect, and changes only delivery state. This internal event is test scaffolding and does not add to the frozen external event catalog.

## Exact decimal decision

Money enters domain code as a plain base-10 string and remains a string; binary floating point is never used for amounts. Each location/config supplies currency precision. USD fixtures configure precision 2. Rounding uses `ROUND_HALF_UP` on magnitude, so ties move away from zero for both positive values and refunds: `1.005` becomes `1.01`, and `-1.005` becomes `-1.01`. The original source string is retained beside the rounded amount. This BM-005 decision resolves the tie-breaking choice explicitly authorized after M0.

## Checks

`pnpm check` validates the runtime and environment, lints, type-checks, validates contracts, runs unit and real-PostgreSQL integration tests, builds every application/package, and runs API-level browser tests against built web and worker processes. `pnpm db:reset:test` only accepts a loopback-hosted database whose name ends in `_test`, drops its BM schemas, and reapplies all migrations for clean-apply verification.
