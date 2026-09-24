# BM-015 bridge database cleanup follow-up

Scope: test-owned database lifecycle only. Starting branch `codex/bm015-ci-cleanup`,
HEAD `cd904505058bd28f7e5ce9676d72b60c2850a8f4`, and clean tracked/untracked source
state were verified before editing. No Application/API work is included.
Requirement: BM-015 cleanup reliability; P1-21 test isolation. No schema, API,
event, migration, role privilege, contract, dependency, workflow, timeout/retry,
outage-barrier, or manager-create changes.

## Cause and limits of the evidence

The pinned `pg-pool` 3.14.0 removes idle clients from its internal list and resolves
`end()` before their `client.end()` callbacks complete. Consequently, awaiting
the runtime and inspector pools does not prove that PostgreSQL has removed their
backends. `bm_test` cannot signal `bm_test_runtime`; it is neither superuser nor a
member of that runtime role or `pg_signal_backend`. A forced drop during that
interval can therefore fail with `42501: permission denied to terminate process`.

The unmodified bridge suite passed locally, 12/12. A finite ten-case shutdown
probe observed zero runtime `remove` callbacks at pool-end resolution in its nine
completed cases. Its tenth case failed with `57P01` when the old forced drop
terminated a still-closing inspector connection; that initial diagnostic failure
is retained and is not counted as a passing test.

A controlled disconnect experiment then reproduced the precise reported CI
error: after releasing the client and resolving `pool.end()`, its owned socket
temporarily held the PostgreSQL Terminate packet. Exact-database observation
recorded PID **12864**, role **bm_test_runtime**, type **client backend**, state
**idle**, application **bm015_disconnect_gate**. The restricted migrator's forced
drop failed with **42501 / permission denied to terminate process**. Releasing the
packet let that backend disappear normally; an ordinary drop succeeded and the
database was absent. No backend was signalled. This demonstrates asynchronous
disconnect, rather than an unreleased client or a background process, in the
reproduction. The supplied hosted failures contain no backend identities, so
this is not a claim to have recovered their exact PID or excluded every possible
hosted cause. Independent hosted CI remains required.

All database experiments used a new native PostgreSQL **18.6** cluster at
`D:/bm015-ci-cleanup/.local/postgres-data`, loopback port **55649**, initialized
with the repository's unchanged synthetic role SQL. Role capability checks
confirmed the same restricted migrator/runtime capabilities as CI. A local admin
connection was used only for the bounded, exact-database diagnostic observer;
all suite and drop operations used the restricted roles. Native local trust
authentication and Windows scheduling are not Linux/password-authentication CI
equivalence. Existing implementation/QA clusters and configuration were untouched.

## Lifecycle change and audit

Cleanup now polls only the exact generated `bm015_bridge_<16 hex>` database until
no backend remains, with a three-second condition deadline inside the unchanged
20-second hook limit. It then issues one ordinary `DROP DATABASE`, without FORCE
or a drop retry. Persistent or unexplained connections fail the wait and remain
alive. Diagnostics select only PID, role, backend type, state and bounded
application name, at most 20 rows. Restricted visibility can produce null
type/state; these are not invented. Credentials, SQL text and unrelated database
activity are not queried or logged by the cleanup code.

Pool closure, drop, absence verification and source-pool closure are independent
cleanup stages. Stage errors retain their original `cause`; work and cleanup
failures are both retained. The source inspector connects to `bm_test`, never the
generated database. Before setup completes, the creation flag gates teardown;
optional runtime/inspector pools close independently after partial setup. The
single migration child is synchronous and has exited before setup proceeds or
throws. The ACL worker pool closes on both outcomes. The replay, legacy writer
and continuation reader pools are local to their race tests. Checked-out
invalidator, replay, second invalidator, reader and writer clients now have
independent rollback/release stages; the second acquisition is inside the first
client's cleanup guard. Pending race work is settled after unlocking and before
pool closure. Rollback failures no longer disappear. No connection-leak or
background-process explanation was observed in the successful baseline suite.

Two focused regressions use real restricted-role connections. The first holds
only its owned socket's disconnect, proves the original forced drop fails, and
releases the packet only after the fixed teardown observes the backend. The
second retains a real live backend through the full wait deadline, checks that
the database and connection survive, and verifies preservation of an original
work error plus independent wait/absence errors. Both clean their own databases.
The socket regression accesses the pinned pg client's transport only in the test;
review that small seam if the driver is upgraded.

## Validation commands and evidence

Ignored evidence is in `.local/ci-cleanup/`. No reset of shared `bm_test`/`bm_dev`
was performed. The ordinary aggregate uses this new task cluster's `bm_test`.

| Command / experiment | Actual result |
| --- | --- |
| `node --version`; `corepack pnpm --version` | v24.21.0 / 12.3.4 |
| `corepack pnpm install --frozen-lockfile` | Initial sandbox registry access failed and was stopped; authorized installation passed with unchanged lockfile (`install.log`, `install.exit`). |
| `corepack pnpm dev:infra` | Initial port 55449 was denied; read-only Windows port-range inspection confirmed reservation 55436–55535. Scoped restart on 55649 passed (`infra-55649.log`). No host port policy changed. |
| `corepack pnpm exec vitest run --config vitest.integration.config.ts --no-file-parallelism tests/integration/bm015-foundation-bridge.test.ts` on starting code | **12/12 passed**, 8.99s (`baseline.log`). Exact-database observer in `baseline-backends.log`. |
| `node .local/ci-cleanup/shutdown-probe.mjs` | Diagnostic failure **57P01**, retained; not validation success. |
| `node .local/ci-cleanup/disconnect-gate.mjs` | Exact **42501** reproduced; backend identity recorded; ordinary recovery drop verified absence (`disconnect-gate.log`). |
| Focused bridge command after first fix | **14/14 passed**, 11.50s (`focused-first.log`). |
| `corepack pnpm exec eslint tests/integration/bm015-foundation-bridge.test.ts --max-warnings=0` | Passed; final aggregate checks the subsequent lifecycle hardening too. |
| Focused bridge command on final source | **14/14 passed**, 12.30s (`focused-final.log`). |
| Same focused command with only teardown temporarily restored to original forced-drop behavior | Expected failure: **2 failed / 12 passed**, 9.74s. New success regression failed with the exact permission error; persistent-backend regression rejected the wrong failure. Final source restored byte-for-byte (`original-behavior-regression.log`, `final-source.sha256`). |
| `node .local/ci-cleanup/verify-protected.mjs`; `git diff --check` | **375** protected tracked working files unchanged; all **40** migrations also match starting Git blobs as raw bytes; whitespace check passed. |

The initial final-source **`corepack pnpm check`** ran 2026-09-23
**22:28:45–22:30:01 America/New_York**, exit **1** (`check.log`, `check.exit`,
`check.started`, `check.finished`). Environment validation, repository lint, all
package typechecks and contract validation passed. Units: **25 passed files / 1
failed file**, **428 passed tests / 1 failed test**, 23.54s. The unchanged
`tests/unit/auth-security-remediation.test.ts:43` test, “fails during
authentication module load when deployed origins are absent”, exceeded its
existing **20,000ms** timeout. Full integration, build and browser gates were
**not reached**. That turn stopped without an automatic rerun or patch; the focused
bridge result did not replace the aggregate. **No commit was created at that
point**, because the requested prerequisite of passing final validation was not
met. HEAD remained the required starting SHA.

Final `node .local/ci-cleanup/residue.mjs` verified the exact task cluster path and
port, **zero disposable bridge databases** and **zero client backends** in its
test/development/bridge databases. Only `bm_dev`, `bm_test`, `postgres`,
`template0`, `template1` remained. `corepack pnpm dev:infra:stop` passed and stopped
that cluster, retaining the ignored data directory. Dependencies, task `.env`,
data and diagnostic logs remain locally for review. No shared infrastructure was
stopped. Final protected-file verification again passed for **375** files and all
**40** raw migration blobs; `git diff --check` passed. The two source changes are
`tests/integration/bm015-foundation-bridge.test.ts` and this handoff. The final test
file's SHA-256 matches the snapshot taken before the aggregate.

## Explicitly authorized validation continuation

The user subsequently authorized one unchanged-file BM-007 diagnostic and, only
if it passed, one complete normal aggregate. HEAD, branch and the exact two-file
inventory were reverified. The bridge source still matched `final-source.sha256`;
all 375 protected files and all 40 raw migration blobs were unchanged.

`corepack pnpm test:unit tests/unit/auth-security-remediation.test.ts` passed
**1 file / 10 tests**, **3.87s**, on 2026-09-23 at **22:34:42 America/New_York**,
exit **0**. Evidence: `bm007-diagnostic.log/.exit/.started/.finished`. This is the
precise unchanged file named in the initial aggregate failure; no assertion,
timeout, retry, runner or BM-007 implementation was modified. Its isolated pass
does not establish why the initial module import timed out.

`corepack pnpm dev:infra` restarted only the documented task cluster, passing its
unchanged role-bootstrap checks (`validation-infra-start.log/.exit`).
`node .local/ci-cleanup/readiness.mjs` verified all six configured connections:
PostgreSQL 18.6 at loopback port 55649, correct development/test databases and
distinct configured roles, no superuser/BYPASSRLS/signal privilege.
`node .local/ci-cleanup/residue.mjs` additionally verified the exact task data
directory and no pre-aggregate disposable databases or client sessions.
The one authorized **`corepack pnpm check`** ran 2026-09-23
**22:36:03–22:37:14 America/New_York**, exit **1**. Evidence:
`check-authorized.log/.exit/.started/.finished`. Environment, repository lint,
all package typechecks and contracts passed. Units again finished with **25
passed files / 1 failed file**, **428 passed tests / 1 failed test**, **22.83s**.
The exact same unchanged BM-007 test at
`tests/unit/auth-security-remediation.test.ts:43`, “fails during authentication
module load when deployed origins are absent”, again exceeded **20,000ms**
(reported case duration **20,502ms**). Full integration, build and browser gates
were **not reached**. No separate bridge or other included suite was repeated in
this continuation. Automatic reruns stopped after this failure as instructed.
The isolated pass does not explain the repeated aggregate failure, and no flaky
classification is asserted. BM-007 was not modified.

Final read-only residue inspection again verified the exact task cluster path
and port, **zero disposable databases** and **zero client backends**;
`authorized-final-residue.json` retains the result. The documented
`corepack pnpm dev:infra:stop` passed (`authorized-infra-stop.log/.exit`). No Node
process with this worktree in its command line remained in the scoped process
inspection; the aggregate process had exited. Task configuration, dependencies,
stopped cluster data and evidence remain in ignored local paths. No unrelated
cluster was changed or stopped. All **375 protected tracked files** and all
**40 raw migration blobs** still match the original baseline, the bridge source
hash is unchanged, and final whitespace checks passed for both authorized files.

**No commit was created.** HEAD remains
`cd904505058bd28f7e5ce9676d72b60c2850a8f4` on `codex/bm015-ci-cleanup`; the exact
two authorized files remain uncommitted. The repeated aggregate BM-007 timeout
is the unresolved validation blocker. There is no new SHA or parent to report.
Any further investigation or validation run requires a new user instruction.

## Final combined validation after the authorized BM-007 harness follow-up

The user then explicitly authorized a separate, narrow BM-007 test-harness
investigation and correction. That work is documented independently in
[BM-007-auth-import-harness-handoff.md](BM-007-auth-import-harness-handoff.md).
The BM-015 bridge test source remained byte-for-byte identical throughout; no
initial failure or diagnostic evidence above was discarded.

One final normal **`corepack pnpm check` passed**, exit **0**, on the combined
BM-015 cleanup plus BM-007 test-harness tree, **2026-09-23 22:49:21–23:00:29
America/New_York**. Environment, lint, types, contracts, migrations and build
passed; **429 unit / 530 integration / 45 browser tests** passed, with no failed,
skipped or retried tests. Integration includes both cleanup regressions; browser
includes the unchanged outage barrier. Evidence is preserved separately in
`.local/bm007-harness/check-final.log/.exit/.started/.finished`. This aggregate
evidence applies to the **final combined tree**, not independently to the
intermediate BM-015-only commit.

Final verification confirms **374** protected tracked files unchanged across the
combined scope, with all **40 migrations** also matching the starting Git blobs
as raw bytes. The only additional test change is the separately authorized
BM-007 file. Both test hashes stayed fixed during the aggregate. Whitespace checks
passed. Task-cluster inspection found **zero disposable databases or client
backends**, and only the original local roles. The task cluster was stopped;
there are **zero task Node processes or listeners on 3100–3103/55649**. Normal
synthetic fixtures remain in the task's retained `bm_test`; ignored dependencies,
configuration, data and evidence are retained. No other cluster was touched.

The authorized local history is two commits: this original two-file cleanup
change directly after `cd904505058bd28f7e5ce9676d72b60c2850a8f4`, followed by the
BM-007 test and its separate handoff. Commit identities and exact inventories
are verified after creation and reported in the completion response. Independent
QA and hosted CI remain required before merge; no remote action is included.

Configuration/migration needs: none for consumers. Rollback restores the old
test teardown race and error-handling gaps; it changes no application behavior or
business data. Next dependency-ready work is independent QA and hosted CI for
this cleanup follow-up. This handoff grants no merge or production approval.
