# Bounded overview period repair

Starting candidate:267d9d8b6598e7e11987d0d4b8143a543878d52e. AT-31/32, P1-03/16, MX-04.

Additive endpoint and closed LocationDashboardPeriod contract; additive migration095 only. Existing001-094 migration bytes remain unchanged. This is a live projection, with no business-data cache and no new financial arithmetic. The private day helper retains existing source projection/calculation paths, avoids redundant Operations graph walks and empty Fuel discovery, and cannot be invoked by application/worker roles. One exact location, contiguous1-31 days, strict server dates/scope, unchanged shared30/min rate quota and1500ms transaction budget. Both date endpoints and authority paths are locked/rechecked, including a fresh final statement. No partial totals, Payroll fields/counts or source-time snapshot claim.

An initial32-call SQL wrapper failed under real concurrent browser reads (503 at about1.54s); retained trace demonstrated that it was insufficient. Migration095 addresses repeated work. No retries, skipped assertions or quota/deadline increases were used.

Affected validation:7 real-database equivalence/security cases cover Owner, explicit delegated Partner, assignment-only denial, restricted Manager/employee, foreign/random locations, hidden Payroll invariance, exact bigint/zero/missing, complete/partial/stale sources, enabled EBT/Lottery, restaurant, New York cutoff/DST/leap/year dates, expiry and private-helper denial.77 affected contract/packaging unit checks, lint/typechecks/build pass. HTTP authorization/origin/strict input and post-repair768px, >10-location and source-total/drill checks pass (4 browsers). Earlier27/28 focused browser result exposed the deadline failure; it is retained rather than relabelled as passing.

Seven-site31-day descriptive runs: Owner217 ->7 requests,61225 ->1076ms; delegated Partner217 ->7,61264 ->1086ms. No duplicate reads or429s in those runs. These are desktop examples, not a load/mobile p95 acceptance claim. See ignored release-period-20261031/performance-comparison.json for same-fixture SQL execution/buffer totals and qualifications.

Required next proof: final combined gate, normal Linux image journey, representative100-user load/mobile measurements, independent QA, actual live-head compatibility and off-host restore. This document does not approve BM-028/029/030, merge or production release. Roll forward to095 before this application; reverting the UI/API may leave the additive capability installed. No old migration edits or destructive down migration are needed.
