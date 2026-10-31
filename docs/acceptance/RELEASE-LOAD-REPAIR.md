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
calculation changes. Current packaging requires head 097; previous heads 095–096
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
