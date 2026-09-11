# BM-005 — second targeted remediation evidence

Foundation completed R2-01 and R2-02 on `codex/m1-foundation`. All required local
gates passed, including the complete `pnpm check`. This is implementation evidence
for independent QA re-review. It does not supersede QA's DO NOT MERGE verdict or
provide Lead/QA approval. Stop at BM-005; no later ticket is authorized here.

## Revision, ownership and scope

- Starting SHA: `25e6f2964a9aeec633fe522783d90e67734bc662`, confirmed on the requested
  branch with a clean working tree before edits.
- Original M0/main: `2e6eeefbfaf8ed4bf86e00648d166ba6b91e4fc9`; main is unchanged.
- Tested implementation SHA: `13ca90a9fcc4275eaeb602bc711a762706cc0738`.
- Final SHA: the documentation commit containing this report, identified explicitly
  in the task handoff and obtainable with `git log -1 --format=%H` at completion.
- Requirement IDs: R2-01, R2-02; P1-21 reliability and retained P1-02 tenant/location
  foundation; INV-01/03/04/06 and AT-01/27 foundation regressions. No claim of later
  business, authentication, extraction or production acceptance.

| Commit | Scope |
|---|---|
| `5cee7bcc51f41312e1153763cd53c97629e2aeab` | `fix(migrations): make migration checksums checkout-independent` |
| `13ca90a9fcc4275eaeb602bc711a762706cc0738` | `fix(worker): survive transient database pool failures` |
| Containing documentation commit | `docs: record BM-005 R2 remediation evidence` |

Changed files, relative to repository root (12):

```text
.gitattributes
apps/worker/src/runtime.ts
docs/acceptance/BM-005-remediation-r2.md
docs/engineering/BM-005-foundation.md
packages/database/scripts/migrate.mjs
packages/database/scripts/migration-checksum.mjs
packages/database/src/pool.ts
tests/e2e/database-outage.spec.ts
tests/integration/migrations.test.ts
tests/integration/remediation.test.ts
tests/support/database-proxy.ts
tests/unit/migration-checksum.test.ts
```

No SQL/schema, business API, external event, dependency, lockfile or required
environment-variable changes. The internal pool factory accepts an optional idle
error callback and exports a bounded diagnostic-code helper. Existing worker HTTP
response fields remain; `lastFailure` can identify `pool_error`, `poll_failed` or
`readiness_failed` separately from delivery status. Source ownership stayed within
the assigned Foundation remediation and its necessary tests/runbook.

## R2-01 root cause, design and evidence

The old migrator hashed decoded working-tree content directly. Git stored 001/002
as LF while `core.autocrlf=true` could produce CRLF on checkout. Attributes protected
only 003/004. Valid database history could therefore disagree with identical SQL
from a fresh checkout.

The final attribute rule is exactly:

```gitattributes
packages/database/migrations/**/*.sql text eol=lf
```

The migrator computes SHA-256 after removing only a CR byte immediately followed
by LF. It does not trim, transcode, remove BOMs, rewrite SQL/comments or remove lone
CR bytes. New history uses this canonical hash. For existing history it accepts
that hash or the raw all-CRLF representation of the same canonical bytes. The
legacy case logs `legacy CRLF checksum; history preserved`. Neither recorded
checksum nor applied timestamp is rewritten. A substantive modification fails both
comparisons. Unknown history fails closed; no blanket acceptance or history reset.
See the [runbook](../engineering/BM-005-foundation.md) for compatibility/rollback.

All evidence below passed against real local PostgreSQL:

| Required evidence | Actual result |
|---|---|
| Migration 001 LF versus CRLF | Same canonical checksum; independent raw SHA-256 expectations and original LF hash verified. |
| Substantive change | SQL-token, whitespace, comment and BOM changes differ from both valid history hashes. Other byte/encoding values and lone CR are preserved. |
| Clean database 001 → 004 | Actual migrator applies all four, then replay reports unchanged; canonical checksums and FORCE RLS verified. |
| Existing history from clean checkout | Two real Git fixture clones with `core.autocrlf=true` replay independently created pre-R2 LF and CRLF histories. All rows, including timestamps, remain identical. |
| Manual CRLF files | Both cloned fixtures replay after all four SQL files are rewritten to CRLF within the disposable checkout. |
| Modified applied migration | Changing a SQL token in cloned migration 001 causes nonzero exit and `Applied migration 001_foundation_identity.sql has changed.` for both history styles, preserving history. |
| Future migration policy | Git attributes checked for root-level 005 and nested 999 paths; an actual future nested SQL fixture checks out LF. |
| Protected migrations | 001/002/003/004 canonical bytes compared to Git blobs at the starting SHA. All unchanged; Git diff also has no changes in the migration directory. |
| Existing development/test databases | `pnpm db:migrate` and `pnpm db:migrate:test` report all four unchanged; no reset of these databases. |

An additional full repository clone of implementation SHA
`13ca90a9fcc4275eaeb602bc711a762706cc0738` was created at ignored
`.local/bm005-r2-final-checkout` using `git clone --no-local --single-branch
--branch codex/m1-foundation -c core.autocrlf=true`. Its Git config reports `true`,
all four SQL files report `i/lf w/lf attr/text eol=lf`, and Git status is clean.
Its actual `migrate.mjs` replayed the existing local test database with all four
`unchanged` messages and exit 0. It reuses the installed database dependency
directory via a junction; this is fresh-checkout evidence, not a second install.

Direct read-only inventory found these unchanged values in both local databases:

| Migration | Recorded SHA-256 |
|---|---|
| 001 | `b69a3329bd675d4dc2724ee189aef700074fc4a719e8faff0a45cac971b9ba7b` |
| 002 | `b60e4873c3762378ab1ff2edf069a9486e53d39da3c69979c961bfb059b5789f` |
| 003 | `f7bf833479758e0038e60fd113b9711df500d2715efb7562ba82ec581529151a` |
| 004 | `306baf3e2c206679ae58387d1bab5ea573883b31b14227a18168f8f7ef122835` |

The migration suite continues to reject all four ambiguous legacy location labels
atomically, exercises the actual reset script only inside randomly named disposable
`bm005_<uuid>_test` databases, and verifies 004 converts old failed deliveries across
both tenants while retaining errors/attempt counts and restoring FORCE RLS.

## R2-02 root cause, design and evidence

Idle PostgreSQL clients emit asynchronous pool errors outside the polling promise.
The worker had no pool error listener, so Node could terminate it. Local source
inspection and the [official pg pool documentation](https://node-postgres.com/apis/pool#error)
confirm this event path and automatic removal of the failed idle client. The new
shutdown regression also exposed the checked-out-client variant: pg removes its
idle listener during checkout, so transaction clients require their own listener.

The pool now logs idle errors and notifies worker state; transaction clients log
connection errors, reject interrupted work and are discarded on connection/rollback
failure. Listeners are removed when transaction ownership returns to the pool.
Connection/acquisition timeout is 2 seconds; query timeout is 5 seconds. Logs expose
bounded diagnostic codes instead of raw credentials, URLs or database messages.

Worker database degradation is distinct from delivery failure. Readiness always
performs a current tenant-scoped database check. A successful probe or poll clears
only connection failure, resets backoff, and resumes scheduling; a revision counter
prevents stale success from clearing a newer asynchronous error. Polls never overlap
and retry after exponential delays starting at max(1 second, configured interval),
capped at 60 seconds. Disabled and invalid-startup configuration semantics remain.
Shutdown cancels the timer, drains an active poll, closes HTTP and ends the pool.

`tests/e2e/database-outage.spec.ts` launches actual built worker and Next processes
through a loopback TCP proxy. It queries the real backend to observe an idle worker
connection before cutting sockets. During interruption, new connections are
rejected. PostgreSQL remains running for independent queue inspection. There is
no mocked pool error or canned health/readiness response.

| Lifecycle observation | Executed result |
|---|---|
| Enabled startup and normal work | Health 200/alive; readiness 200; initial valid event processed with one attempt/effect. |
| Idle-client loss | Actual `BM database idle pool error` logged; worker process remains running. |
| Outage readiness | Worker 503 with processing/database unavailable and non-null failure; web readiness also 503. |
| Outage health | Both web and worker health remain reachable, HTTP 200. |
| Retry rate | More than zero and no more than two automatic connection attempts during the measured 4.5-second outage observation. Poll failure logged. |
| No false processing | Independently queried queued delivery remains pending, attempt_count=0, processed_at=null, effects=0 while eligible work is inaccessible to the worker. |
| Reconnection | Restore proxy forwarding; readiness returns 200 with lastFailure=null; recovery logged. Same worker PID, no exit/signal or manual restart. |
| Queued work after recovery | Pending valid event becomes processed with attempt_count=1 and effects=1. |
| Interrupted transaction | A real partial settings insert is rolled back on connection loss; replacement connection succeeds and has no leaked tenant context. |
| Shutdown during outage | Runtime HTTP listener closes, proxy connection count reaches zero, and no more connections occur after elapsed retry time or direct polling. |
| Delivery degradation | Poison failure stays visible after idle success and healthy readiness checks; later successful work clears it as before. |

The six E2E tests pass on installed Chrome 152.0.7977.83 / Playwright 1.63.0, headless
desktop with the repository's default viewport. They include the real foundation
page plus HTTP/process assertions; no mobile, full accessibility, load or later
business-flow coverage is claimed. Disabled worker remains health=200/readiness=503
and consumes no jobs. Enabled worker missing tenant config exits 1 before listening;
configuration unit cases and nonexistent-tenant readiness regression also pass.

## Complete command ledger and results

Host: Windows PowerShell in `D:\business-management`, September 11, 2026,
America/New_York. Package commands prepend
`D:\business-management\.local\node-v24.21.0-win-x64` to PATH. Actual versions:
Node 24.21.0, pnpm 12.3.4. Read-only database version query returned PostgreSQL 18.6
(Debian 18.6-1.pgdg12+2), Linux x86_64, through local development/test URLs.

Commands are listed with repeated executions grouped. Package commands in the
final gate sequence all exited 0; each was run sequentially. Logs are retained
under ignored `.local/bm005-r2-<script-name-with-hyphens>.log` for the ten script
gates from db:migrate through check. No install overlapped validation.

| Command actually executed | Result, including earlier unsuccessful attempts |
|---|---|
| `node --version`; `pnpm --version` | PASS: exact pinned versions above. |
| `pnpm install --frozen-lockfile` | Initial sandbox attempt FAILED: Windows access denied removing module-directory contents. Authorized elevated retry PASS; final post-fix frozen install PASS, lockfile up to date. |
| `pnpm dev:infra` | Initial sandbox attempt FAILED: pg_ctl restricted-token error 87 / server error 3. Authorized elevated retry PASS through Docker; final post-fix run PASS, local PostgreSQL container running. |
| `pnpm db:migrate` | PASS before worker changes and in final gates: existing 001–004 unchanged. |
| `pnpm db:migrate:test` | PASS before worker changes and in final gates: existing 001–004 unchanged. |
| `pnpm exec vitest run --config vitest.unit.config.ts tests/unit/migration-checksum.test.ts` | PASS: six checksum cases. |
| `pnpm exec vitest run --config vitest.integration.config.ts tests/integration/migrations.test.ts --no-file-parallelism` | First run FAILED: four passed, two new clone cases could not resolve pg. Added installed dependency junction to the clone harness; rerun PASS, six tests. |
| `pnpm --filter @bm/worker build` | PASS before focused process test. |
| `pnpm exec playwright test tests/e2e/database-outage.spec.ts` | First run FAILED during test import because the root does not expose @bm/database. Changed this E2E import to the built database path, matching existing E2E tooling; rerun PASS, one real process test. |
| `pnpm exec vitest run --config vitest.integration.config.ts tests/integration/remediation.test.ts --no-file-parallelism` | First expanded run had 19 passed assertions but FAILED with one unhandled checked-out-client connection error. Fixed the transaction error path and added a direct interruption regression; rerun PASS, 20 tests, no unhandled errors. |
| `pnpm lint` | PASS in focused work, final standalone and aggregate gates; actual Next/React/hooks/import/accessibility/TypeScript lint probe passes. |
| `pnpm typecheck` | PASS in focused work, final standalone and aggregate gates for all packages/apps. |
| `pnpm contracts:check` | PASS standalone and aggregate: OpenAPI 3.1, JSON Schema 2020-12, 17 event bindings, 80 examples (51 valid / 29 expected invalid). |
| `pnpm test:unit` | PASS standalone and aggregate: 52 tests. |
| `pnpm test:integration` | PASS standalone and aggregate: 37 real-database tests, no unhandled errors. |
| `pnpm build` | PASS in focused work, final standalone and aggregate gates, including Next production build. |
| `pnpm test:e2e` | PASS standalone and aggregate: six tests, including outage survival/recovery. |
| `pnpm check` | PASS exit 0: environment checks, lint, typecheck, contracts, 52 unit, 37 integration, build, six E2E. |
| `git diff --check`; `git diff --cached --check` | PASS at commit/review boundaries, after full gates and final review. Git's LF-to-CRLF notices concern non-SQL text files, not diff errors. |

Additional inspection, Git and local evidence commands actually executed:

| Command or grouped read-only commands | Result |
|---|---|
| `git branch --show-current`; `git rev-parse HEAD`; `git status`; `git status --short`; `git log --oneline --decorate --max-count=10`; `git worktree list` | PASS: required branch/SHA and clean starting state; other existing QA worktrees were not changed. |
| `git config --show-origin --get-regexp 'core\.(autocrlf|eol|safecrlf)\|core\.attributesfile'` | PASS: system core.autocrlf=true (the actual shell regex used alternation, not a literal pipe). |
| `git check-attr text eol -- <001, future 005, nested future 999 paths>`; `git ls-files --eol packages/database/migrations` | PASS: current/future SQL covered; all four existing files LF in index and working tree. |
| `git diff --stat`; `git diff --numstat -- docs/m0 packages/database/migrations`; `git diff --numstat 25e6f2964a9aeec633fe522783d90e67734bc662 -- docs/m0 packages/database/migrations pnpm-lock.yaml package.json` | PASS; protected paths and dependencies have no diff. |
| `git diff -- <worker/pool/tests/runbook paths>`; `git diff 25e6f2964a9aeec633fe522783d90e67734bc662..HEAD -- <migration tooling/tests paths>` | PASS; entire remediation source/test/config/runbook diff inspected. |
| `git log -1 --format='%H %s'`; `git log -2 --format='%H %s'`; `git diff --name-only 25e6f2964a9aeec633fe522783d90e67734bc662..HEAD`; `git diff --stat 25e6f2964a9aeec633fe522783d90e67734bc662..HEAD`; `git rev-parse main` | PASS; scoped manifest, coherent commits and unchanged main. |
| `git add <exact scoped files listed in commit manifests>`; `git commit -m <the three messages above>` | Authorized local commits; no squash, push or merge. Final documentation commit and final status are identified in the task handoff. |
| `git clone --quiet --no-local --single-branch --branch codex/m1-foundation -c core.autocrlf=true . .local/bm005-r2-final-checkout` | PASS; local full repository clone at tested implementation SHA, no external repository created. |
| `git -C .local/bm005-r2-final-checkout rev-parse HEAD`; `config --get core.autocrlf`; `status --short`; `ls-files --eol packages/database/migrations` with the same `git -C` prefix | PASS: expected SHA, true, clean, all migrations LF; status also clean after replay. |
| Here-string piped to `node --env-file=.env --input-type=module` for local database inventory | PASS: loopback guard, PostgreSQL version and ordered migration name/checksum query in development and test; no credential output. |
| Here-string piped to `node --env-file=.env --input-type=module` for full-clone replay | PASS: junction to installed database dependencies, guarded local test migration URL, dynamic import of the clone's actual migrator; all unchanged. |
| `Get-Date -Format o`; `Get-Item` Chrome executable / VersionInfo | PASS: local timestamp and installed browser version. |
| `rg -n 'Tests \|Test Files\|passed\|Validated\|PASS\|Error\|Unhandled' .local/bm005-r2-check.log` | PASS: aggregate evidence inspection (actual shell pattern uses alternation). |
| Final `git status`; `git diff --check`; `git diff 25e6f2964a9aeec633fe522783d90e67734bc662..HEAD --stat`; `git log --oneline --decorate --max-count=15` | Final handoff checks; output reviewed after documentation commit. |

Read commands were `Get-Content` for the attached request, AGENTS.md, README, scope,
M0 permission/contract/decision/amendment/ticket documents, existing engineering and
acceptance reports, migration SQL, relevant source/tests, manifests and configs;
`rg --files` for M0, database, worker, web, scripts and tests; `rg -n` for M0 IDs and
installed pg error behavior; `Get-ChildItem` for the existing local runtime and
installed pg-pool directory; `Select-String`/`Select-Object` to inspect installed
pool/client code; and `Get-Content`/`rg` for gate logs. These succeeded except two
initial path probes: nonexistent `packages/test-support` (actual package is testing)
and a Windows literal glob in an rg pg-pool path. Directory enumeration corrected
the installed-source lookup. No failed read was treated as supporting evidence.
`rg --files test-results` initially found no non-hidden artifacts; the hidden
`.last-run.json` was found with `--hidden`.

The automated clone tests execute `git show <starting SHA>:<migration>`, `git init
--quiet`, `git -c core.autocrlf=false add .`, a local fixture commit with explicit
synthetic author, `git clone --quiet --no-local -c core.autocrlf=true`, `git config
--get core.autocrlf`, `git check-attr`, and Node migration/reset scripts against only
random disposable local test databases. Expected negative child exits are asserted.
The outage test spawns Node's built worker and Next `start --port <local port>` and
stops both in cleanup. Runtime shutdown is tested directly because Windows child
termination alone is not proof of graceful signal handling. Source/report edits
used apply_patch. Official pool documentation was opened read-only; no other
external app/account or service was changed.

## Regression and completion matrix

| Required regression | Result |
|---|---|
| Location types; 003 behavior; 004 behavior | PASS: original location, legacy-refusal/reset, authoritative scope and cross-tenant historical-delivery tests retained. |
| Migration checksums and existing replay | PASS: six unit plus six migration integration cases and actual full-clone replay as above. |
| Both-direction tenant isolation; missing tenant context | PASS: existing read/write isolation and missing-scope denials. |
| Pool context after commit/rollback | PASS: same backend PID assertions verify tenant/role cleanup; new connection-loss rollback also leaves no tenant context. |
| Runtime versus migrator privileges | PASS: runtime lacks elevated role flags, migration-history access and RLS-altering privileges. |
| Audit/outbox immutability and transactionality | PASS: protected history cannot be changed/deleted; failures leave no partial command effects. |
| Idempotency and consumer deduplication | PASS: same-key replay/concurrency, changed-input rejection, tenant-separated keys and one consumer effect on replay. |
| Optimistic concurrency | PASS: stale rejection and exactly one of concurrent same-version corrections succeeds. |
| Exact money | PASS: all 29 existing money cases, including string enforcement, tie signs and values beyond safe integer range. |
| Worker poison fairness and retries | PASS: poison quarantine, following valid work, rollback of partial handler effects, retry delays, maximum attempts and deduplicated recovery. |
| Worker enabled/disabled/config readiness | PASS: existing 17 config unit cases and HTTP/E2E cases, plus preservation of delivery degradation. |
| Worker DB-loss survival, recovery, shutdown | PASS: actual process/network test and checked-out transaction/shutdown regressions. |
| Contract drift | PASS: frozen M0 and generated contracts unchanged; validator fully passed. |
| Web health/readiness | PASS: normal 200/200, outage 200/503, restoration to readiness 200. |

No existing passing test was removed or weakened. The prior raw-hash assertion now
uses the documented canonical rule, backed by independent digest expectations,
known historical hashes and database rejection tests. Transient failed test runs
and their fixes are recorded above instead of being reported as green.

No configuration or schema migration is needed beyond using the updated files.
Dependencies, all package manifests and pnpm-lock.yaml are unchanged; frozen install
passed. The pre-existing ESLint 9.39.1 maintenance concern remains as recorded in
the first remediation; no new registry/security audit is claimed.

Limitations: tests run on Windows against local Linux PostgreSQL; no separate Linux
Node/CI run or complete Docker/PostgreSQL restart was performed. The TCP harness
simulates a network interruption using real connections, not a host/storage
recovery drill. Pool timeouts are per operation, not end-to-end deadlines. An
unverifiable historical mixed-line-ending hash requires explicit artifact review;
it is never silently accepted. Rollback restores the original defects unless the
replacement retains these protections; no SQL down migration or history rewrite
is appropriate. No production deployment or orchestration system was introduced.

The full remediation diff was inspected. Frozen M0 files and migrations 001–004
are unchanged. Final Git status is confirmed in the task handoff after committing
this report. Only ignored build/test/local-checkout evidence remains outside Git.
No known local gate failure remains. Independent QA/Lead re-review is the next
dependency-ready action and is still required before any merge.

BM-006 was not started. BM-007 was not started. BM-008 was not started. Nothing was
merged to main. No commit was squashed or pushed. No external account, production
credential, integration or business workflow was created or changed.
