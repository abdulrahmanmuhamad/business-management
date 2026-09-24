# BM-007 auth module-load test harness

Scope: the missing-deployed-origin test in
`tests/unit/auth-security-remediation.test.ts` and this handoff. The existing
two-file BM-015 cleanup change and all its evidence were preserved. Starting HEAD
is `cd904505058bd28f7e5ce9676d72b60c2850a8f4`, branch `codex/bm015-ci-cleanup`.
No production authentication, privilege, migration, contract, dependency,
workflow, timeout/retry, runner concurrency or outage-barrier changes.

## Diagnosis before editing

Both earlier normal aggregates stopped at the same module-load test's 20,000ms
limit: 428 units passed and one failed; later gates were not reached. The
unchanged file passed alone, 10/10 in 3.87s. Original logs remain in
`.local/ci-cleanup/check.log`, `check-authorized.log` and `bm007-diagnostic.log`.
Neither failure is discarded or classified as flaky.

The test's only asynchronous operation is the real dynamic auth import.
`vi.resetModules()` clears its module cache, so that import loads Passkey, the
database export collection, Better Auth and the Better Auth plugin collection
before executing the synchronous real `resolveAuthEnvironment` call. The latter
rejects before pool creation or auth initialization. Those downstream packages
are unnecessary to test missing deployed configuration. The test coupled its
security assertion to loading that broad dependency graph.

Four bounded diagnostics used an ignored Vite transform plugin; no production
file or tracked runner configuration was edited. Timings were written without
environment values or credentials to `.local/bm007-harness/*.jsonl`. Socket and
fetch spies forwarded real calls and counted them in the affected worker.

| Diagnostic command, all under `corepack pnpm exec vitest run --config .local/bm007-harness/diagnostic.config.ts` | Observation |
| --- | --- |
| Concurrent dependency timing, normal worker configuration (`normal-concurrency.log`) | 429 passed, 13.69s. Dependencies settled at 3.482s (Passkey), 10.816s (Better Auth), 11.891s (plugins), 12.052s (database); real validation was reached at 12.054s. This deliberately changed import ordering and is graph-cost evidence, not a normal-run pass. The first instrumentation missed the CRLF cleanup anchor; subsequent diagnostics corrected it and supply restoration evidence. |
| Dependency timing in source import order, normal workers (`ordered-normal.log`) | 429 passed, 6.12s. Passkey 3.315s, database 0.148s, Better Auth 0.426s, plugins 0.390s; real validation/rejection and restoration followed immediately, at 4.424/4.425s. |
| Original static dependency imports, normal workers (`static-normal.log`) | 429 passed, 5.79s. Reset took 1ms; validation reached at 4.278s and restoration completed at 4.279s. |
| Original static imports, diagnostic-only `--maxWorkers=1` (`static-one-worker.log`) | 429 passed, 18.34s overall; affected import reached validation at 2.781s, restoration at 2.783s, reset 1ms. |

The three corrected traces verified exact environment restoration, production
mode and missing origin at real validation, **zero socket connects/fetch calls**,
and only runner pipes plus the diagnostic timer in active-resource snapshots.
That timer was cleared and spies restored. Vitest's inspected default is file
isolation; the repository does not disable it. Other files' mocks/environment
edits do not share this file's isolated module/global state. No persistent
unresolved work or external-I/O explanation was observed. The evidence locates
the variable cost before validation in dependency loading, not in the validator
or reset. It does **not** establish a particular CPU, disk, antivirus or host
contention mechanism behind the earlier >20s instances. No such mechanism is
claimed, and reduced concurrency is not the fix.

## Correction and security proof

The test still imports the actual `apps/web/lib/auth.ts` with the actual
`auth-environment.ts`, under missing deployed-origin configuration, and requires
rejection mentioning `BETTER_AUTH_URL`. Test-local `vi.doMock` factories replace
only Better Auth, its plugins, Passkey and the database boundary. Package IDs are
resolved from their owning web workspace without loading those packages.
The harmless doubles do not throw or fabricate the expected rejection.

Additional assertions require zero auth initialization, pool creation, plugin
initialization and OTP-rate-limit calls, with the cached auth pool unchanged.
`finally` unregisters every mock, restores the original environment and cached
pool, and resets module state. The existing timeout remains 20,000ms. No auth
module or environment-validator mock is used; the other nine security tests are
unchanged.

The disposable `.local/bm007-harness/mutation.config.ts` transformed only the
in-memory auth module, bypassing its real module-load validation with a valid
environment value. The same test then failed because the real auth module
**resolved instead of rejecting**, while the other nine tests passed
(`mutation.log`, exit 1, 865ms). Production bytes were never edited. This proves
the test detects bypassed validation rather than a rejection from a test double.

## Final validation

- `corepack pnpm test:unit tests/unit/auth-security-remediation.test.ts`:
  **10/10 passed**, 1.01s (`focused-final.log/.exit`).
- `corepack pnpm test:unit`, normal unchanged configuration: **26 files / 429
  tests passed**, 5.40s (`unit-final.log/.exit`).
- Documented isolated task infrastructure restarted and all six restricted-role
  connections passed readiness: PostgreSQL 18.6, loopback port 55649, exact task
  data directory. No shared implementation/QA database or configuration changed.
- The one final combined-tree **`corepack pnpm check` passed**, exit **0**, from
  **2026-09-23 22:49:21 to 23:00:29 America/New_York**. Environment, repository
  lint, package typechecks, contracts, migrations 001–040 and build passed;
  **26 unit files / 429 tests** (5.57s), **25 integration files / 530 tests**
  (364.13s), and **45 browser tests** (1.6m) passed. No final test failures,
  skips or retries. The real browser authentication and unchanged outage-barrier
  tests passed. Evidence: `check-final.log/.exit/.started/.finished`, ordinary
  `playwright-report/` and `test-results/`; `.last-run.json` reports passed with
  no failed tests. Expected negative-auth diagnostics are not test failures.
- `node .local/bm007-harness/verify-protected.mjs` passed: **374 protected
  tracked files**, including all production/runner/config files, are unchanged;
  migrations **001–040** also match starting Git blobs byte-for-byte. Both test
  source hashes match their pre-aggregate snapshot. `git diff --check` and staged
  whitespace checks passed.
- Exact task-cluster residue inspection found **zero disposable databases,
  zero client backends, and only the ten original local roles**. Normal audited
  synthetic fixtures remain in this task's `bm_test`; no shared database purge
  occurred. `corepack pnpm dev:infra:stop` passed. The scoped host check found
  **zero task Node processes**, **zero listeners on 3100–3103/55649**, and no task
  postmaster PID file. Ignored dependencies, configuration, cluster data and
  evidence remain. See `final-residue.json`, `final-task-processes.json`,
  `final-listeners.json`, `infra-stop.log/.exit` and `protected-final.json`.

Evidence applies to the final **combined BM-015 + BM-007 tree**, not independently
to an untested intermediate BM-015-only commit. No further diagnostic aggregate
or automatic aggregate retry is authorized. Production/schema/API/event and
configuration/migration changes: none. Rollback restores the broad import cost
in this one test; production behavior is unchanged. Independent QA and hosted CI
remain the next gate, with no push, PR, merge or deployment performed.

Local commit A is `2175e2d7d7c6c97d54a8d0acdfbcf7f3b85e7d98`, parent
`cd904505058bd28f7e5ce9676d72b60c2850a8f4`, containing only the BM-015 bridge
test and its handoff. This BM-007 test and this separate handoff form commit B
directly after A; its identity is verified and reported after creation.
