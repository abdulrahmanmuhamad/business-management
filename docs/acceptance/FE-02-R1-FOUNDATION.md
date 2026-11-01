# FE-02 R1 — POS/Void Foundation follow-up

Owner-authorized narrow repair based on the retained FE-02 R1 `40P01` control.
Starting HEAD: `c8a82c979473e1a245fcd36af561d9ef161e17a0`, branch
`codex/frontend-redesign`. All six original paths matched the triage receipt's
SHA-256 values, with nothing staged. No source reset or history rewrite occurred.

Evidence root: `.local/fe02-foundation-e37ccbb8-e6bf-4522-9488-72302d434d4b/`.
Original triage/evidence remain preserved; synthetic tests are not live evidence.
Requirements: P1-10, P1-17, P1-21; calendar P1-04/P1-15 and FE02-QA-01 remain
covered by the separate UI repair. Independent QA must cover both commits.

## Review and chosen repair

Migration 044 defines both POS commands; no later migration changes their bodies.
`record_evidenced_sales` resolves live session and location authority, reserves its
actor/operation/key/payload command, resolves the business day, locks the current
received report, locks its clean exact evidence version and inserts immutable
sales. It does not UPDATE the report or its referenced keys. Source-identity
uniqueness, exact amounts/categories, economic-conflict checks and conditional
single audit/outbox creation remain untouched.

`submit_pos_report` locks source evidence (and an assignment where applicable),
then the report being replaced. It checks `is_current`, expected version and day,
updates only `is_current=false, receipt='replaced'`, and appends a new report ID
and revision with `supersedes_id`. None of tenant/location/report ID, business day,
date/version or other referenced keys on the old row change. There is no supported
POS cancel command in these definitions; evidence-clean/version guards and history
are unchanged. Other cancellation workflows are outside this patch.

Both successful existing-head paths held report `FOR UPDATE` before migration
080's `notification_void_changed` inserted the dirty reference. The scheduler
holds/deletes the dirty row before inserting a summary whose report FK requests
`FOR KEY SHARE`. That is report -> dirty versus dirty -> report. The parent
controlled tests reproduced **40P01 for both evidence recording and replacement**.
The initial report-present rejection branch only raises BM409; its lock, and all
evidence/assignment locks, are deliberately unchanged.

The next available migration is **093_pos_void_lock_compatibility.sql**. It changes
only the successful existing-head report SELECT in each of those two functions
from `FOR UPDATE` to `FOR NO KEY UPDATE`. NO KEY UPDATE conflicts with another
NO KEY UPDATE or UPDATE, so evidence/evidence, evidence/replacement and competing
replacement commands remain serialized; blocked commands recheck the current head.
It is compatible with FK KEY SHARE, so the scheduler finishes while the mutation
holds its report lock. Unchanged source triggers then re-dirty a day processed
before the new source committed, allowing an immutable later summary revision.
No dirty row is dropped as a workaround, no worker is disabled, and no retry,
deadline, authorization, economic, API or event contract is changed.

The migration uses explicit CREATE OR REPLACE definitions, preserved signatures,
SECURITY DEFINER, `search_path=pg_catalog`, `bm_queue_executor` owner, no PUBLIC or
worker execute and application-only execute. Temporary schema CREATE is revoked.
The test compares installed definitions against 092: reversing exactly one lock
clause per function reproduces the complete prior definition and security metadata.
Migrations **001–092 remain byte-for-byte unchanged**.

Migration 093 raw/canonical LF SHA-256:
`d7762196f0cce5cd4f8b2fcb7493b699850043cd4de9899838bb67343e1798f7`.

## Proof and boundaries

`tests/integration/pos-void-lock-compatibility.test.ts` uses disposable parent-092
and candidate databases, separate restricted application/worker sessions, and a
third fixture-only advisory barrier trigger. It pauses the real command after its
report lock and before dirty insertion; the barrier commits before the final
application/worker cycle. It changes no command definition/lock/role for the control.
Parent requires actual 40P01, rather than treating an ordinary isolated pass as
proof. Candidate requires scheduler completion while the application still holds
the report lock, both commands succeeding, retained dirty state, the second summary
pointing to the new source, eligible notification detail, exact maximum money,
full replay fingerprint equality (including audit/outbox/inbox/dispatch/commands),
wrong-location/cross-tenant denial without effects, and stale-head BM409.

The same file verifies populated table preservation, fault-injected transactional
rollback of definitions/ACL/data/ledger, full clean migration apply and replay.
Existing BM-017 deterministic two-session tests prove same-source one-winner
behavior, conflicting economic payload rejection, competing report replacement
one-winner/no-loser-effects, and evidence versus replacement in both orders.
Notification timing/routing/security and migration tests retain revision/privacy
coverage. A wrong-tenant location is rejected by the existing business-calendar
check as BM503; this patch does not change that error contract.

Historical deadline test failure remains unresolved. A prior diagnostic read stall
proved a mechanism only, not its historical cause. No deadline, cleanup, pool,
worker or durability path has been changed. PostgreSQL durability stays on; no
manual checkpoint maintenance is used. Any new complete-gate failure must be
investigated specifically before another gate.

## Reviewable inventory and rollback

Foundation-only paths (11): this document; migration 093; the new integration test;
`infra/staging/bin/build.sh`; `infra/staging/ops/backup.sh`;
`infra/staging/ops/validate-backup-manifest.mjs`;
`infra/staging/ops/validate-release-record.mjs`;
`infra/staging/ops/verify-migrations.mjs`;
`tests/unit/staging-deployment.test.ts`;
`tests/unit/historical-restore-wrapper.test.ts`;
`tests/unit/v1-daily-operations-qa-remediation.test.ts`.
The five current-head gates and three fixture/gate tests align strictly to 093.
092 remains readable as a prior recovery record. The historical restore wrapper
and its approval allowlist are unchanged; no historical restore approval expands.
The unit inventory gate additionally checks all 92 parent migrations against the
required HEAD, not just their count.

The six calendar/acceptance paths remain separate and preserved. Apply migration
093 for this release; no new configuration, tables, data conversion, events or
external integration is required. A source rollback does not undo an applied
migration. Preserve migration history and use a reviewed forward change for SQL;
restoring UPDATE would restore the demonstrated deadlock. No deployment/restore is
performed here. Lead/independent QA approval remains required before merge.

Validation receipts, actual initial failures, commit identities and cleanup follow.

## Focused validation and initial diagnostics

Commands and exit values are recorded in the unique evidence root's
`command-ledger.json`; logs/exit receipts retain every attempted run. Supported
runtime: PostgreSQL18.6/Node24.21.0/pnpm12.3.4; VITEST_MAX_WORKERS=1,
CIRCLE_NODE_TOTAL=1, integration --no-file-parallelism, one Playwright worker,
zero retries, normal enabled 250ms worker/notifications, local synthetic delivery.
Both bm_test and bm_dev are task-owned on55721; shared owner cluster55641 is
untouched. Durability stays on; automatic PostgreSQL checkpoints during ordinary
DDL are not manual checkpoint maintenance.

- New migration/concurrency file: 6/6 passed (`lock-focused-5`). Additional
  strengthened candidate detail/max-money checks:2/2 passed,4 unselected
  (`lock-candidate-details`); all six remain in the complete gate.
- Existing POS Foundation and notification security/timing/routing/migration
  regressions:37/37 across5files (`foundation-regressions`).
- Presentation/current-head/historical-restore/release units:72/72 across4files,
  including the15 calendar presentation units (`focused-units`).
- Exact affected 390px-labeled POS browser:1/1 passed, trace on, enabled worker
  (`pos-exact-browser`). This ordinary pass is additional regression evidence;
  deterministic parent/candidate synchronization supplies the causal proof.
- Calendar geometry, hit-testing, keyboard, Details interaction, adjacent/real
  overlaps, minimum-duration, locations, split/overnight, enlarged text and mobile
  agenda:6/6 (`calendar-browser`). Employee/authority/navigation/notification/read
  workflows:51/51 (`employee-browser`).
- Lint, typecheck, contracts:exit0 each. Production build:`build-2` exit0.
- Native Chrome200% is the preserved original R1 proof, not a new zoom run here:
  `.local/fe02-r1-86f536d9-0277-4703-83e1-07e4cdaa44cc/final-receipt.json`
  and its native-after artifacts record Chrome's menu,8 unobstructed Details
  controls, geometry, agenda and keyboard. All five UI/test file hashes are
  unchanged, so this repair does not invalidate that UI proof.

Initial diagnostics are retained rather than hidden. The first new test run hit
missing local bm_test roles because the startup shell waited on the server process
tree before role setup. Only that identified shell was stopped; reviewed role
initialization then succeeded. Two subsequent definition comparisons caught CRLF
introduced by generated additive SQL; raw LF was restored to match044 exactly.
The next run's new foreign-location assertion expected42501, but the unchanged
business-calendar guard returnsBM503 for that path. The exact expectation was
corrected after source/log inspection; full data fingerprints still must match.
An exploratory tsc command referenced nonexistent tsconfig.tests.json; documented
workspace pnpm typecheck subsequently passed.

The first production build failed ENOTEMPTY removing generated chunks. The
ignored compatibility watcher logged restoration of the owner CSS at
2026-10-28T23:56:47.712Z during Next cleanup. Stopping that task-owned watcher
removed the demonstrated collision. The succeeding build restores the preserved
CSS only after completion; all14 owner HTTP probes return200. The complete gate
uses a one-shot log monitor that waits for `apps/web build: Done` before restoring
that asset, avoiding writes during cleanup. No shared process/config was changed.
Build2 also logged missing auth tables on the fresh empty task-owned bm_dev;
normal db:migrate through093 completed before the complete gate. No auth schema
was inferred or generated by third-party tooling.

One complete gate is in progress. Final results and cleanup are recorded below
only after actual completion; no commit has yet been staged or created.


### Complete-gate environment failure and exact investigation

The first complete gate exited1 in units:956/957 passed. Exact failure:
`tests/unit/test-evidence.test.ts:33`, "creates missing default directories and
writes beneath the ignored root". The task shell set BM_TEST_EVIDENCE_ROOT to the
new evidence root for every phase. The helper's default argument reads that env,
so the assertion received a sibling custom evidence path rather than the required
`.local/test-evidence/query-plans-*/query-plans.json` path. No database/integration,
production build or browser phase ran in that gate.

`evidence-env-reproduction` reproduces the same exact assertion failure with the
override; `evidence-env-standard` runs the unchanged assertion without the override
and passes. `evidence-standard-file` then passes all17 unchanged evidence-helper
units with standard environment. No test or helper was patched. The task override
is removed for the next gate; the normal helper already creates unique ignored
artifact directories. All original artifacts remain intact. This is a demonstrated
task harness/environment issue, distinct from the historical deadline/cleanup
uncertainty and the repaired SQL deadlock.

Only after this focused diagnosis/correction was the second complete gate started
(`complete-check-2`, `gate-start-2.json`). It uses the same documented worker
settings, unchanged assertions and budgets, and no independent concurrent test job.


## Final complete gate and cleanup

`corepack pnpm check` (`complete-check-2.log/.exit`) completed with **exit0**:
**957/957 units across74files;959/959 integrations across82files;251/251 browser
cases**, one Playwright worker, zero retries. Integration duration1227.62s;
browser duration12.9m. Environment/lint/typecheck/contracts and production build
also passed in that same sequential gate. Both viewport variants of the original
delayed Void failure and all six calendar cases passed. Assertions and deadlines
are unchanged. The first complete attempt's diagnosed environment failure and
all focused/setup failures above remain retained; they were not erased or retried
without investigation. The historical deadline/cleanup cause remains unresolved;
this passing run does not establish a fix for that earlier failure.

The final cluster snapshot has zero other clients and durable defaults on.
Only task-owned55721 was stopped:pg_ctl stop0/status3. Task ports55721,55711,55701
and3100-3102 are absent. Protected owner identities are unchanged:
55641/30548,30641/20616,30642/11784. Final health/sign-in/11-asset probes are
**14/14 HTTP200** after task shutdown. No shared service/session was terminated
or restarted; no review data was deleted. New bm_dev/bm_test and all evidence
remain retained in the stopped task cluster. Old R1/triage clusters were never
started or borrowed. Only task monitors were stopped.

The Foundation commit has sole parent
`c8a82c979473e1a245fcd36af561d9ef161e17a0`; the separate calendar follow-up is its
child. Exact full SHAs, per-commit inventories, final preservation hashes and
clean source/index are recorded by the final receipt and the FE-02 acceptance
follow-up. Validation covered the combined candidate working tree. Independent
QA must review/test both changes before merge; no remote or release action occurred.
