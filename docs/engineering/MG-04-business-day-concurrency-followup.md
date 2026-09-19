# MG-04 business-day concurrency follow-up

Date: 2026-09-19
Ticket: MG-04 — Business-Day Concurrent Materialization Hardening
Ownership: Foundation
Approved base: `4f3ef8aa581c350755782929d55e2cdf2fa85288`
Requirements preserved: P1-07, P1-21, D-20

## Boundary and root cause

BM-012 validation found that two distinct valid Safe Drop creates could race while
materializing the same new logical business day. Migration 032 derived the same
deterministic UUID in both sessions, but its inserts named only
`business_days_tenant_id_location_id_business_date_key` as the conflict arbiter.
The concurrent deterministic `(tenant_id, id)` primary-key collision was therefore
not eligible for `DO NOTHING` and could surface as raw `23505`, later mapped to a
false application conflict.

`032_mg04_operations_safe_drops.sql` remains byte-identical to approved base
`4f3ef8aa581c350755782929d55e2cdf2fa85288`. Migrations 001–032 are immutable.
The repair is the single forward migration
`033_mg04_business_day_concurrency.sql`; no migration 034 exists.

## Forward behavior

Migration 033 uses `CREATE OR REPLACE FUNCTION` for the existing signatures:

- `bm.operations_business_day_for_date(uuid, uuid, date, boolean)`
- `bm.operations_business_day_for_instant(uuid, uuid, timestamptz, boolean)`

Both persistence paths retain deterministic UUID derivation and use untargeted
`INSERT ... ON CONFLICT DO NOTHING`. The table has three relevant equivalent
identity arbiters: `(tenant_id, id)`, `(tenant_id, location_id, id)`, and the
logical `(tenant_id, location_id, business_date)` uniqueness constraint. The
untargeted form converges those expected uniqueness races while PostgreSQL still
raises FK, CHECK, RLS, and other non-uniqueness failures. The functions contain
no exception handler and do not use `WHEN OTHERS`.

After an insert attempt, each helper re-reads the authoritative persisted row by
tenant, location, and business date. It validates deterministic identity, interval,
timezone, cutoff, currency, precision, and location configuration version before
returning. `operations_business_day_for_instant` also revalidates absolute
`starts_at <= occurred_at < ends_at` containment.

The instant helper has an additional concurrent-winner check between its initial
containing-day lookup and insert. A winner can become visible after the initial
lookup; an equivalent containing snapshot now returns successfully. A materially
different calendar continues to fail with `BM422`. This closes the same-config
race without weakening D-20's existing-containing-day precedence, immutable
boundaries, same-label/non-containing conflict, or no-automatic-transition rules.

`operations_business_day_for_date` still returns an already persisted historical
snapshot before consulting mutable current settings. With `persist_snapshot=false`
and no existing row, it returns the same deterministic prospective snapshot as
before. A requested persistent row that cannot be authoritatively re-read or is
incompatible fails closed with `BM422`.

## Security and contract identity

The replacement functions remain `SECURITY DEFINER`, owned by the NOLOGIN
`bm_queue_executor` role, and retain fixed `SET search_path = pg_catalog`.
`PUBLIC`, `bm_app`, and `bm_worker` have no direct EXECUTE privilege before or
after 033. Migration 033 explicitly restores the reviewed owner and revokes those
runtime grants. No table RLS policy, table privilege, runtime role membership,
or direct table-management grant changes.

There is no API, UI, event, OpenAPI, schema, generated-contract, example, package,
or lockfile change. `operation.changed.v1` is unchanged. BM-012 application code
and frozen SHA `d867930455cef73051a990c12ef44c4a81a5cdf5` were not copied or modified.

Migration 033 canonical SHA-256:
`26a36da3b4d79999481460872759cfa3a34904475c4b43da3231189003e1ae10`.

## Regression evidence

PostgreSQL version assertion: 18.6.

- Original same-configuration Safe Drop concurrency regression: pass unchanged.
- Explicit BM-012 race: distinct Reg Safe and Liquid Cash commands, distinct
  idempotency keys and record IDs, both succeed; two operation/audit/outbox effects
  share exactly one business-day row; no `23505`, BM409, or BM422.
- Direct `for_date`: 25 independent dates, two separate PostgreSQL connections per
  date, zero false conflicts, one identical persisted snapshot per date.
- Direct `for_instant`: 25 independent dates, two separate PostgreSQL connections
  per date, zero false conflicts, one identical persisted snapshot per date.
- Higher fan-out: eight concurrent `for_instant` sessions converge on one row and
  identical frozen snapshots.
- Different-configuration race: an old 04:00/USD/precision-2/version-1 snapshot
  wins while current settings become 05:00/EUR/precision-3/version-2; the competing
  establishment waits on uniqueness, receives `BM422`, and does not mutate history.
- Populated exact 032→033 upgrade: identity/access, scheduling, support, evidence,
  PNC machine, business day, Safe Drop, revision, audit, and outbox state compare
  equal before and after 033. Function owner/security/search-path/ACL rows also
  compare equal.
- Clean 001→033 installation and replay: pass; replay reports 001–033 unchanged.
- Migration identity: explicit Git-blob comparison proves 001–032 byte-identical
  to the approved base. Migration 033 is pinned independently.
- MG-04 focused suite: 37 tests pass, including ordinary/DST cutoff resolution,
  spring gap and containment, fall overlap and containment, Lord Howe's non-one-hour
  transition, exact boundaries, currency/precision snapshots, idempotency, subtype
  and current-head integrity, RLS/ACL, events, projections, totals, and query plans.
- Unit: 260 pass.
- Integration: 402 pass across 18 files.
- E2E/browser: 15 pass.
- Typecheck, lint, contracts, build, frozen install, and environment validation: pass.
- Final aggregate `pnpm check`: pass.
- Post-aggregate focused MG-04 concurrency rerun: 37 pass unchanged.

Initial investigations retained in the developer record:

- The first package check could not fetch under the network sandbox; the required
  frozen install then passed with scoped registry access and no lockfile change.
- Native PostgreSQL initialized but Windows blocked startup under the restricted
  token; the documented scoped out-of-sandbox start passed on this worktree's own
  data directory and port.
- The first unit run found an incorrect statement-count assertion; it was tightened
  per helper and then passed.
- The first direct-client stress harness held both transactions open and timed out;
  committing each winner immediately corrected the harness to production shape.
- That corrected stress test exposed the intermediate `for_instant` visibility race
  described above; 033 was hardened and the final checksum was recomputed.
- The first successful build emitted non-fatal auth-schema diagnostics because only
  the test database had been migrated. The isolated development database was then
  migrated through 033 before the final aggregate gate.
- The post-commit whitespace gate found four Markdown hard-break spaces in this
  handoff; they were removed before final status verification.

## Dependency and rollback

This Foundation fix is the dependency BM-012 validation was waiting for. It does
not approve, merge, resume, or release BM-012; fresh independent exact-SHA
Foundation QA remains mandatory before BM-012 may continue.

Migration 033 performs no schema or data rewrite, so existing data needs no rollback
transformation. Production rollback should be another reviewed forward migration;
restoring the 032 function bodies would deliberately reintroduce the race. No push,
PR, merge, deployment, external-account change, or production credential was used.
