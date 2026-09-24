# BM-015 employee-location creation Foundation repair handoff

Task: BM-015 employee-location creation Foundation repair  
Starting branch/HEAD: `codex/bm015-application` / `443b4e8c2eb8f5c0108d8a6ebb5caaff7e1ac6eb`  
Status: repair implemented and Foundation proofs pass; intentionally uncommitted because the required aggregate check reaches the preserved Application assertion that still expects the former 503.

## Root cause and repair

`createEmployeeLocation` calls `bm.create_employee_location` through a real restricted
`bm_test_runtime` connection and `SET LOCAL ROLE bm_app`. The function is `SECURITY DEFINER`,
owned by `bm_queue_executor`, and fixes `search_path=pg_catalog`. Its first business write is:

```sql
INSERT INTO bm.employee_location_assignments (...)
```

The live 001-040 catalog showed `bm_queue_executor` had `SELECT, UPDATE` but not `INSERT` on that
table. The exported command therefore failed at that exact statement as execution identity
`bm_queue_executor` with PostgreSQL `42501: permission denied for table
employee_location_assignments`. The table has forced RLS and an existing executor-only
`foundation_command_access` policy; no sequence is used, and the INSERT trigger path uses
executor-owned, fixed-search-path functions.

Migration 041 grants only `INSERT` on `bm.employee_location_assignments` to the existing
`bm_queue_executor`. It does not grant a runtime login, `bm_app`, `bm_worker`, or `PUBLIC` any new
privilege; it does not change RLS, policies, function ownership, function bodies, authentication,
or application error classification. Post-migration catalog proof shows the command remains
executor-owned/`SECURITY DEFINER` with `search_path=pg_catalog`, forced RLS remains enabled, and
worker/PUBLIC INSERT remains false. Direct attempted runtime-role INSERT without command context
continues to fail with `42501` under forced RLS.

## Files and protected history

Foundation repair files only:

- `packages/database/migrations/041_bm015_employee_location_creation.sql`
- `tests/integration/bm015-employee-location-creation.test.ts`
- `tests/integration/migrations.test.ts`
- `docs/engineering/BM-015-employee-location-creation-handoff.md`

Migration 041 SHA-256:
`00b1dae4b25b4ac23d45665c6dfed81736daee6d9b1e396b610a77b460385f45`.

Migration-discipline tests compare migrations 001-040 byte-for-byte with starting commit
`443b4e8c2eb8f5c0108d8a6ebb5caaff7e1ac6eb`; all match. The pre-existing Application files were
hashed before and after work and every SHA-256 value is unchanged. No `packages/database/src`
change was necessary.

## Real database and authorization proof

The pre-migration ignored probe reproduced real `42501` through exported
`createEmployeeLocation` using `bm_test_runtime`. The dedicated post-migration integration test
uses the same exported command and a restricted runtime pool and proves:

- primary-owner creation succeeds;
- a location manager with the existing exact-location `operations/manage_settings` delegation
  and required fields succeeds;
- employee, undelegated-manager, other-location/cross-tenant requests reject and create no
  relationship, command, audit, or outbox effects;
- exact replay returns the same relationship and a changed payload under the same key returns the
  existing idempotency conflict;
- one successful call adds exactly one relationship and one completed command record; the
  existing function does not emit an audit or outbox row for this operation, and migration 041
  does not alter that pre-existing behavior;
- `bm_worker` and `PUBLIC` receive no table INSERT or function EXECUTE expansion;
- direct runtime table insertion remains denied.

Migration tests prove clean application, unchanged replay, populated-040 upgrade, transactional
rollback of the grant on a forced failure, unchanged populated data, and byte-identical protected
history. Live post-migration inspection confirmed table ownership/ACLs, forced RLS, all three
policies, command ownership/security mode/search path, and the narrow executor INSERT.

## Validation record

- Baseline `node --env-file=.env .local/bm015-probe.mjs`: reproduced PostgreSQL `42501` at the
  fixed INSERT under the exported command.
- Focused repair test: 1 file / 3 tests passed.
- Full migration regression: 1 file / 61 tests passed. The first run had 60 pass / 1 assertion
  failure because a migration-output slice still selected 10 entries after 041 made the expected
  list 11; the discipline-only assertion was corrected and the full rerun passed.
- Repair plus unchanged BM-015 timekeeping, bridge, and manager regressions: 4 files / 63 tests
  passed.
- `corepack pnpm check` was run exactly once on the final combined worktree. Environment, lint,
  all typechecks, contracts, 27 unit files / 432 tests, 26 integration files / 535 tests, and build
  passed. The build emitted the known nonfatal Better Auth static-page schema diagnostics.
  Browser tests were 45 passed / 1 failed: preserved Application operation 7 expected 503 but
  received the newly correct 200. Per the task boundary, that assertion was not edited. This
  aggregate includes the pre-existing uncommitted Application implementation and does not prove a
  Foundation-only commit tree.
- `git diff --check` passed (with only Git's existing LF/CRLF warnings).

## Commit, rollback, residue, and next task

No files are staged and no commit was created because the explicitly required aggregate command
is not green while the protected Application test retains its old expectation. Therefore there is
no commit SHA; the intended direct parent remains
`443b4e8c2eb8f5c0108d8a6ebb5caaff7e1ac6eb`. Nothing was pushed, merged, deployed, rebased,
amended, or squashed.

Rollback is the removal of migration 041's executor INSERT grant (`REVOKE INSERT ...`) before any
dependent release; no schema or data conversion is involved. All randomized test databases,
including outage infrastructure, were removed and absence was verified. The checkout-local
PostgreSQL data directory and ignored prior probe remain local.

The next Application completion task must change operation 7's protected HTTP assertion from the
former bounded 503 to the contracted 200 projection, complete its HTTP negative matrix, and rerun
the normal aggregate check. Lead/QA approval remains required before merge and human approval
before any production release.
