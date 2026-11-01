# Release-load repair boundaries

Starting source: `6eee7a84e65551233a5df3bb7248b9e8cacce02e`. This work retains
the exact-location seven-request overview and migrations 001–095 unchanged.
It does not authorize production release or close BM-028/029/030.

## Permission graph work

Migration 096 and the application policy resolver restrict candidate grants to
the subject membership and every possible granting ancestor. They retain the
existing role, action, fields, delegation, location, active-period and authority
path predicates. Ancestors are discovered without prematurely excluding revoked
or expired links; the original predicates still decide whether each path works.
`UNION` on membership IDs terminates cyclic ancestry. Unrelated descendants and
siblings cannot contribute authority to the subject. There is no policy cache.

The four existing private SQL helpers keep their signatures, ownership,
security-definer search paths and ACLs. No table, event, public API or financial
calculation changes. Current packaging requires head 098; previous heads 095–097
remain readable for recovery records and backups. This does not permit a SQL
downgrade or bypass equal-head application rollback checks.

Retained clone probes compared all 100 users' application grants and 4,500 SQL
authorization results, including exact authority paths and own/foreign/missing
location scopes. Query plans showed the former policy query taking roughly
70–170 ms versus approximately 1 ms for bounded ancestry. Regression checks also
exercise a delegating Partner chain, an unrelated branch, parent revocation,
private helper execution denial and the original dashboard/report privacy tests.

## Required final proof

Migration 097 indexes operation revisions by business day and adds a private
day-head projector for the existing Safe Drop list. Current heads can be filtered
directly. Historical reads first select record IDs that had a revision on the
requested day, choose their latest globally visible revision, then filter its
day. Filtering revisions before that last-head decision would resurrect entries
that moved away. Existing authorization, snapshot/cursor fences, cancellation,
totals and field projections remain unchanged. Three hundred exact old/new
comparisons covered 100 users and three dates; regression checks also cover a
record moving away, returning, cancellation and frozen-page traversal.

Ordinary application/authentication/worker connections now bound server
statements at 4,975 ms inside their existing 5,000 ms client query timeout.
Pool maxima (10 each) and acquisition limits (2 seconds) remain unchanged. The
25 ms cleanup margin follows the existing deadline mechanism. A client read
timeout alone did not cancel PostgreSQL: a retained isolated probe observed its
backend still executing after the client had reported failure. Timed-out
transaction connections are discarded instead of queuing rollback behind
unknown protocol state. Server cancellation, rollback, same-key commit/replay
and connection reuse are checked independently of performance acceptance.

The supported application CPU allocation is rebalanced within the same four-CPU
budget: PostgreSQL 1.5, web 1.0, worker 1.5. Caddy's existing separate 0.5 ceiling
and all memory limits remain unchanged; no larger host or paid resource is
assumed. An isolated one-CPU worker still killed one approved genuine image at
20 seconds despite model readiness. An earlier 1.5-CPU diagnostic completed all
five in 11.3–14.1 seconds, but a later normal-worker first attempt still reached
the 20-second abort and required a second attempt. That failure remains recorded;
the earlier diagnostic alone does not establish closure.

A controlled current-image probe measured one-thread inference at 16.4 seconds
and 17.0 CPU seconds, using about one core of the existing 1.5-CPU allocation.
Two bounded intra-op threads used that allocation in 9.9–13.7 seconds across all
five approved genuine images, with every extracted field and exact total equal
to the retained oracle and no memory-limit failures. The runtime now uses two
intra-op threads; inter-op, BLAS and OpenCV remain serial. Model/version/hash,
detector dimensions, recognition batch, memory/CPU ceilings and the 20-second
dispatch deadline remain unchanged. This adds no schema, API or dependencies.
Actual normal-worker first-attempt, restart/replay and canonical contention
checks are still required; five diagnostic samples do not establish global OCR
accuracy or a mathematical minimum host configuration.

Use isolated resources and retain old failed jobs/logs. Validate affected checks
before the single final canonical workload, then the complete combined gate at
the final source. Keep all original previews and data. The canonical profile,
latency/error thresholds, OCR deadline, financial precision, publication/lease
guards and permission assertions remain mandatory. A faster standalone query
does not establish load, mobile, OCR or export acceptance.

The source-specific commands, failures, plans, image identities, workload,
recovery and independent QA handoff are retained under the ignored
`.local/release-load-repair-20261031` evidence directory in the original review
checkout. Fixture results are not current-production or off-host recovery proof.

## Bounded report backlog draining

The retained canonical run completed the initially queued 90-day exports in
66/67 seconds, with about 65 seconds spent waiting for claims and about half a
second generating each export. The worker previously processed one report per
poll cycle even when a cheap backlog remained. A separate 24-daily-report plus
one-90-day-report probe reproduced that scheduling delay: maximum completion
was 11,610 ms. A precommit compiled-runtime overlay with bounded draining reduced
it to 3,498 ms on the same isolated resources. All 25 reports published exactly
once, on their first attempts, and the 90-day report retained all 90 rows and its
exact authoritative total. This is affected implementation evidence, not a
canonical workload or final normal-image pass.

The worker now drains at most eight independently claimed/settled reports,
yielding between jobs after one monotonic second or any non-success result.
Other consumers still get their turn; a running job keeps its existing deadline
and lease. Shutdown prevents additional report/OCR claims between jobs. Retained
failure/readiness semantics, permissions, data and all migrations are unchanged.
The new scheduler tests failed four cases before repair and pass afterward;
affected worker/OCR configuration tests total 27 passing cases. Persisted restart,
exclusive-ownership/replay, final normal Linux images, canonical load and final
combined-gate checks remain required.

A separate counterbalanced OCR spinning diagnostic did not establish causality:
the warmed normal worker also met the representative read budget. No spinning
configuration change was adopted from that experiment.

## Bounded report-notification target

The e949 canonical run passed all API thresholds with zero unexpected responses,
but mobile p95 was 3,281 ms and the initially queued exports still took about
65 seconds. Both criteria remain failed; the earlier scheduler probe alone did
not establish closure. All 109 formal jobs succeeded on first attempts, all five
genuine samples matched, all four exports had exact totals/90 rows/one publication
and all 3,040 financial writes reconciled. Those are bounded implementation
receipts, not a passing release workload or independent QA.

Worker SQLSTATE 57014 errors and backoff align with PostgreSQL stacks through
notification_process_event, notification_fanout, notification_allowed and
reporting_feature_allowed. The original report-notice join could evaluate
expensive recipient predicates for unrelated reporting series before resolving
the target revision. This depends on planner statistics and is amplified during
rapid report growth. A rollback-only counterbalanced probe on identical synthetic
data/statistics measured 2,216 permission-helper calls and 419–482 ms for the old
path versus 173 calls and 72–76 ms for the target-bound path. Recipient/channel
hashes matched; the transaction left inbox/dispatch counts unchanged. This does
not increase a deadline or retry budget.

Additive migration 098 resolves the single immutable target and its series into
a private record before the existing metadata-quarantine and recipient-authority
predicates. It retains the function signature, security-definer owner/search
path/ACL, active-location and membership checks, Payroll/sales scope checks and
all non-report branches. No persisted facts, public capability, event or financial
formula changes. A synthetic clone comparison covered 1,836 retained decisions;
focused migration tests add fault/replay, populated record/reference preservation,
foreign members, unknown targets, revocation and genuinely pre-090 restricted
history. Existing migrations 001–097 are unchanged. Packaging records advance
to 098 while preserving earlier recovery heads and equal-head rollback guards.

The final normal images, complete workload, combined gate and independent QA
remain pending after this additional source change. A timestamp-cache comparison
did not show a causal improvement over warmed normal rendering, so it was not
adopted. Connection-retention measurements remain diagnostic; no pool limit or
idle policy is changed by this migration.

Affected validation passed 32 integration cases across the new migration,
operational-reporting and notification suites. The populated-preservation tests
were then strengthened with an exact Safe Drop and POS evidence reference and
both cases passed again. Packaging checks passed, including the explicit
previous-097 recovery record; repair-test typechecking and targeted lint passed.
The initial inventory test correctly rejected the old count97 and was updated
to require98 with explicit095/096/097/098 entries. No assertion was removed.
Detailed receipts, failed trials and the prospective final validation remain in
the ignored `.local/unattended-release-20261031T2000` evidence directory of the
original review checkout, alongside the earlier source-specific records.

### Closed attention-panel rendering

The retained e949 canonical run completed all24,000 measurement requests with
zero unexpected results, exact financial writes and20/20 usable mobiles. It
still failed mobile p953281ms and initial exports65238/65695ms. Migration098
addresses the separately demonstrated notification fanout/backoff cause of the
export delay; canonical closure remains to be measured on the final source.

An intermediate checkout-reuse trial14070a1 retained policy equivalence but did
not demonstrate mobile/load improvement. Commit cfd2422 reverts it without
rewriting history. Its thirteen integration passes and image digests are trial
evidence, not final-candidate validation. Pool limits and the original policy
transaction/checkouts are retained.

Browser profiling of the five-location view finds104–126ms formatting dates
inside155 closed attention panels, in addition to React work constructing their
hidden descendants. The bounded rendering change keeps every location/day
summary, count and complete fetched period. A closed native details panel now
renders its source links and checked timestamp when opened, using the same
already-authorized data and current display formatter. Open panels update from
the current result; authority-loss removal and context fences remain intact.
No additional request, changed totals, pagination, permission or schema is
introduced. The initial closed appearance and native keyboard toggle remain.

Three affected real-database browser cases pass: every authorized source check
and drilldown matches the complete period responses after expansion, keyboard
open/close works and expansion adds no reads; the populated390px owner view and
bounded manager/Partner controls also pass. Native build, targeted lint and
repair-test types pass. Only verified3100 was paused and all four previews were
ready after restoration. New normal images, representative timing and the
final canonical workload/combined gate are still required; no latency pass is
inferred from these functional checks.

### Period-read batch barrier

The retained five-location OCR-overlap trace has first-wave responses of about
160/153/576ms, followed by two responses of642/636ms. The old fixed batches wait
for the576ms response before starting either queued location, leaving two of
the existing three slots idle. The period reader now starts the next exact
location when a slot completes, retaining a maximum of three active requests.
It retains input result order, existing per-location read budgets, cancellation
and context-generation fences, stops queued work on failure and publishes only
the complete period. No endpoint, quota, retry or pool limit changes.

Nine affected coordination unit cases pass, including a held slow location
while subsequent locations start in freed slots, the three-request maximum,
stable complete ordering, error/stale-context rejection and existing429/window
behavior. Five real-database browser cases pass: exact navigation/read counts,
all attention contents, held old-context response fencing, populated390px and
restricted manager/Partner controls. Verified3100 was restored and all four
previews were ready. Final image/load/gate attribution follows the final source
receipt; these affected checks alone do not establish canonical acceptance.

The final validation crosses UTC month rollover while the New York fixture
business date remains October31. The navigation fixture's hard-coded previous
month day30 is corrected to the actual final calendar date, retaining exact
response and complete-row assertions. Known September30/October31 and leap-day
cases plus current-month truncation pass; the affected navigation browser case
passes and3100/all four previews are restored. Application clocks and dates are
unchanged. The ignored load harness separately anchors its current-All month
to the existing New York calendar, independently of the90-day historical end,
preserving the original31-day
read work rather than constructing an invalid November31 at UTC rollover.

### Final de93 validation and Sunday walkthrough fixture

The complete canonical run at de93a59 finished on the E-drive runtime with
24,000 measured requests, zero unexpected measured results, read p9565.28ms,
fresh-commit p9545.12ms and20/20 complete mobile samples, p952991.04ms.
Five genuine OCR samples, exact financial reconciliation, four complete90-row
exports and privacy checks passed. Overall load acceptance still FAILED:
the initial exports took70.278/72.411seconds including69.459/71.412seconds
of queue wait; four daily-report jobs recovered after six expired attempts.
Warm-up153unexpected results and93missed arrivals remain retained. Startup
calendar-context statement timeouts require a targeted cause/recovery proof;
successful sustained measurement does not erase them.

The complete combined gate at de93a59 passed environment/lint/types/contracts,
992unit tests,975integration tests and build. Browsers reported307passed and
four failures, all at the same Employee schedule assertion across four widths.
At UTC Sunday November1, the fixture put LocationB's overnight shift on Monday
November2 while asserting it appeared in October26–November1. Retained browser
artifacts showed the correct calendar week, not an application filtering defect.

The test fixture now keeps its second overnight shift in the displayed week:
tomorrow normally, Friday's overnight shift on Sunday. The current live shift,
cross-browser timezone, all visibility/keyboard/privacy/persistence assertions
and real overnight duration remain unchanged. Seven independent date cases
including Sunday/month/year/leap/DST boundaries pass, with no overlap against
the live-location fixture at any of24UTC hours. Repair-test types, affected-file
lint and all14Employee browser cases pass. Every verified3100 pause was restored;
all four previews return ready. No application, contract or migration change.

The de93 gate/load receipts remain attributed to de93. Final-candidate Linux
image identity and required final validation must be recorded separately;
neither this fixture repair nor a passing gate establishes load/recovery or
BM-028/029/030 acceptance.

The retained startup failure was reproduced in one fresh isolated restoration
of the same frozen dump and packaged098 migration. With no table analysis yet,
the private non-Payroll `reporting_calendar_context` read hit the unchanged
five-second client budget twice; PostgreSQL logged matching4975ms statement
cancellations in that function. The fully authorized calendar read succeeded.
After explicit `ANALYZE`, the restricted read took8.79/3.79ms and the full read
2.16ms. Successful calendar rows agree, and every business-table count, financial
sum, durable-job digest and function definition remained identical. The source
dump's raw-byte hash matches the original frozen boundary; an initial diagnostic
field hashing Buffer JSON is separately corrected in a retained byte receipt.

The ignored isolated fixture preparation omitted post-restore statistics;
automatic analysis during the failed startup explains the later transition to
fast reads but is not sufficient preparation for users. The recovery runbook now
requires explicit statistics preparation before restored application/worker
traffic, following PostgreSQL18 documentation. No application/schema/permission,
financial arithmetic, CPU allocation, pool/query/OCR/lease or workload threshold
change is adopted. A representative normal-worker startup queue check and then
the full canonical workload remain required; the diagnostic alone does not
close startup/export performance acceptance.
