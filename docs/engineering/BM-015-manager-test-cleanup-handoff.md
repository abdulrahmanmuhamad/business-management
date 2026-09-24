# BM-015 disposable-database cleanup follow-up

Scope: disposable-database lifecycle only in the manager time-log and
employee-location integration suites. The verified starting branch was
`codex/bm015-application` at `6b991920141cd5cbe675335da7e6722802ffd0db`,
with clean tracked and untracked source. The approved Application commit
`dd46b6ec2d158cdace445f840bd572dbb659e506` is an ancestor, and the starting
HEAD changes documentation only. After fetching, `origin/main` remained
`443b4e8c2eb8f5c0108d8a6ebb5caaff7e1ac6eb`; the branch matched
`origin/codex/bm015-application` and was three commits ahead. No history was
rewritten.

Requirement: BM-015 cleanup reliability and P1-21 test isolation. No production
behavior, API, schema, migration, contract, dependency, workflow, shared test
configuration, authentication, outage harness, worker, or UI change is included.

## Failures and confirmed cause

The supplied hosted evidence identifies GitHub Actions run `35973868842`, job
`107549617737`, with 432 unit and 535 integration test bodies passing before the
manager suite failed during cleanup: `drop exact bridge test database:
permission denied to terminate process`. GitHub CLI could not retrieve the log
because this worktree has no GitHub authentication. Hosted backend identity and
the remainder of that gate therefore remain unknown; build/browser completion
is not inferred.

The first normal local aggregate retained the manager repair but exposed the
same concrete cleanup path in the unchanged employee-location suite. It passed
432 unit and 537 integration test bodies before
`tests/integration/bm015-employee-location-creation.test.ts:51` failed its
forced drop with PostgreSQL `42501`. Build and browser were not reached. That
failed aggregate is retained as failure evidence, not reported as passing.

Restricted-role regressions in both suites demonstrated the vulnerable
condition. After an owned runtime client was released and `pg-pool` 3.14.0
`end()` resolved, each test held only that client's Terminate packet. PostgreSQL
still reported the exact database backend, and the original forced drop failed
with `42501: permission denied to terminate process`. The configured migrator
was confirmed not to be superuser, a runtime-role member, or a
`pg_signal_backend` member. Uncorking the owned socket allowed normal backend
disappearance and one ordinary drop succeeded. This confirms asynchronous
backend disconnection in both local reproductions; it does not claim the hosted
PID or exclude every possible hosted cause.

## Cleanup changes and regressions

Each suite now validates its own generated name:
`bm015_create_<16 lowercase hex>` for manager time-log and
`bm015_employee_location_<16 lowercase hex>` for employee-location. Cleanup
independently closes its runtime and migration pools, then polls
`pg_stat_activity` until the exact database has no backend. The wait is
condition-based, bounded at three seconds, reports bounded non-SQL diagnostics,
and fails explicitly when a backend persists. Only then does it issue one
ordinary `DROP DATABASE`. There is no `WITH (FORCE)`, backend signalling,
additional privilege, arbitrary sleep, or drop retry. Absence verification and
source-pool closure are independent stages, including after an earlier failure;
partial setup is gated by each suite's creation flag.

Both suites retain original operation failures together with cleanup failures
and preserve individual cleanup-stage causes. Their real restricted-role
regressions prove the disconnect interval is handled; persistent backends cause
a bounded failure while remaining alive; operation and multiple cleanup errors
remain inspectable; `bm_test` is rejected by the exact-name guards and its source
session remains usable; and success leaves no disposable database or backend.
All pre-existing authorization, migration, replay, audit, outbox, and business
assertions remain unchanged.

## Recurrence assessment

A read-only scan covered integration-test forced drops, database creation/drop,
and pool-close patterns before the second aggregate. The only forced-drop
matches were the employee suite's now-repaired teardown and the intentional
manager/bridge regression assertions that prove restricted forced drop fails.
Other integration pools use shared databases and do not drop them. The migration
suite's disposable helper is a distinct admin-owned path using ordinary quoted
drops after its work callback; it does not use the demonstrated restricted-role
forced-drop sequence. No further equivalent blocker was established, and no
additional file was edited.

## Validation evidence

Validation used this worktree's isolated native PostgreSQL 18.6 instance on
loopback port 55650 with repository-configured restricted test roles. The first
sandboxed infrastructure start failed because the background process could not
be launched; scoped authorized starts passed. No shared or production
infrastructure was used.

| Command / check | Actual result |
| --- | --- |
| `git fetch origin --prune` | Passed after scoped Git metadata approval; remote state above. |
| Manager suite on final source | **1 file / 19 tests passed**, 18.66s. |
| Manager forced-drop mutation | Expected **1 failed / 18 skipped** with exact `42501`; final source restored. |
| Manager plus unchanged bridge, before extension | **2 files / 33 tests passed**, 28.46s. |
| First normal `corepack pnpm check` | **Failed** at employee cleanup after **432 unit / 537 integration test bodies** passed; build/browser not reached; no rerun before authorization. |
| Employee-location suite on final source | **1 file / 5 tests passed**, 10.76s. |
| Employee forced-drop mutation | Expected **1 failed / 4 skipped** with exact `42501`; final source restored. |
| Final manager, employee-location, and unchanged bridge suites | **3 files / 38 tests passed**, 37.48s. |
| One normal final `corepack pnpm check` | **Passed**, exit 0. Environment, lint, all package typechecks, contracts, all 41 migration checks, build, **27 unit files / 432 tests**, **26 integration files / 539 tests**, and **50 browser tests** passed. No failed, skipped, or retried tests. |

Protected-file verification found exactly the two authorized suites and this
handoff changed from the required starting HEAD. Application/production sources,
migrations 001-041, contracts, dependencies and lockfile, workflows, shared test
configuration, authentication, outage harness, worker, UI, and the reviewed
bridge cleanup are unchanged. Scoped and cumulative whitespace checks pass. No
skip, todo, focused-test declaration, retry, or timeout change was introduced.
Final inspection found zero owned disposable databases or backends; the isolated
database service was stopped and its retained local data is ignored.

## Commit, rollback, and next step

The authorized local follow-up contains only the two test suites and this
handoff, with subject `test(workforce): fix disposable database cleanup` and
direct parent `6b991920141cd5cbe675335da7e6722802ffd0db`. Configuration and
migration needs: none. Rolling back restores both forced-drop cleanup races and
removes their regression coverage; it changes no production behavior or
business data.

The next step is focused independent review of this cleanup follow-up while
retaining the prior Application/Foundation approval evidence, followed by hosted
CI on the new candidate. No push, PR, merge, deployment, or external account
change is included.
