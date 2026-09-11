# 5. Required acceptance scenarios
These are proposed tests to implement; none has been executed against an application in this planning session.

## Identity/access
AT-01 Two synthetic owners each have locations. Neither can query, export, subscribe to, fetch an attachment from, or infer private data from the other's business.
AT-02 Unassigned account sees welcome/profile only. Partner cannot remove/replace/demote primary owner. Delegated manager cannot grant privileges beyond the owner's scope.
AT-03 Employee scheduled at A Monday–Friday and B Saturday: cannot open B's operational pages/API on Monday. B opens during the configured Saturday interval and closes afterward.
AT-04 After B access closes, employee can correct an own eligible record within 36h through My Entries; cannot retrieve B's live feed/others/attachments through that path. Own pay and upcoming schedule remain accessible under personal permissions. Revoked account has no correction bypass.
AT-05 Temporary coverage approval grants only specified location/time/actions. Overlapping schedules and sudden revocation are handled; cached access is invalidated.
AT-06 Manager sees All Managed Locations but payroll at A does not imply payroll at B. All-location aggregates exclude restricted figures, counts and exports.
AT-07 Administrator has health metadata only. Timed support access expires during an active session/request, cannot self-extend, and records actual support identity. Ordinary retries do not expose documents.

## Operational cash
AT-08 Safe drops 900 PNC + 500 Reg + 750 PNC + 200 Liquid show total 2,350 and category totals 1,650/500/200. Cancelled rows are traceable but excluded from active sums.
AT-09 Vendor payout cannot save without invoice number; employee Other vendor is transaction-only. Partial-payment foundations distinguish the payout from invoice total and do not create duplicate invoice records on upload.
AT-10 Payroll amount hidden in shared employee rows, aggregate totals, API payloads, source documents, notification text and audit history. Creator's authorized own amount and personal pay are handled separately. No subtraction leak through complete totals.
AT-11 Edit at 35h59m is allowed for author; at the agreed 36h boundary it is not. Server-created time is authoritative and updates do not reset it. Owner-authorized correction is separately audited. Simultaneous edits return a conflict rather than last-write-wins.
AT-12 Changing a transaction after an issued daily report yields a new revision and authorized notifications, with prior version retained. Original and new PNC periods are recalculated after a permitted timestamp correction.

## Report/PNC
AT-13 Responsible shift can submit daily POS report; an unassigned shift cannot silently submit on its behalf. Owner/manager override has attribution. Duplicate upload creates no duplicate sales. POS submission does not assert PNC matched.
AT-14 PNC only sums drops with type PNC Safe and occurred_at in [10 PM day 1,10 PM day 2). A 10:00 PM end-boundary drop belongs only to the next window. Reg Safe/Liquid Cash are excluded.
AT-15 PNC-window total is recalculated from rows across both business/calendar dates, not copied from a daily subtotal. Tested 23h/25h daylight-saving cutoffs honor machine interval evidence and configured location time zone.
AT-16 Example: recorded 2,600; machine 2,550; machine−recorded = −50; mismatch displayed with both source totals. Replacing report or correcting an entry invalidates/rebuilds comparison.
AT-17 Real redacted owner machine report: correct machine/location, interval, currency and total extracted and reconciled. Missing period, unreadable total, wrong location, duplicate, corrupt PDF and rotated/scanned photo handled without fabricated posting. Synthetic fixtures alone do not certify the adapter.

## Fuel/EBT/lottery
AT-18 Regular opening 8,500 + deliveries 5,000 − sales 4,200 gives expected 9,300; closing 9,250 gives −50. Missing closing shows Incomplete, not −9,300. Two deliveries total correctly and retain separate attribution.
AT-19 Employee cannot overwrite another's fuel contribution. Closing-day access allows permitted correction but not new unrestricted day activity. Added grades do not alter historical grade IDs/configuration.
AT-20 EBT disabled means absent from UI and disallowed via API. Enabled: shift-specific authorship/zero-versus-missing and all-shift coverage. EBT never adds to POS gross sales a second time.
AT-21 Lottery three rows each calculate Actual−Registered. Sales 1,420−1,400=+20; payouts 570−580=−10; scratch-offs 880−900=−20. Keep all three; no misleading summed 'profit' or favorable-color assumption for a payout overage.

## Workforce/pay
AT-22 Monday–Sunday week has explicit dates. Recurring schedule exception changes one instance, not historic worked logs; overnight shifts and breaks produce correct durations.
AT-23 Scheduled 06:00–18:00 versus logged 06:15–18:30 shows both and flags the differences. Times are never overwritten to force a match. Scheduled Now is not physical presence.
AT-24 Per-location rates/paydays and effective changes preserve prior earned calculations. Future unpaid/advance work references the same economic payment record rather than creating a duplicate payroll payout.
AT-25 Employee advance request visible only to employee and owner before approval; no manager counts/notification leak. After owner approval authorized manager may see it. Manager-created advance is distinct and notifies owner.
AT-26 No calculation silently assumes cross-location hours are legally unrelated; applicable workweek/employer rules are configuration, separately reviewed before payroll reliance.

## Jobs/reporting/recovery
AT-27 Replaying the same file/message/job/HTTP command does not duplicate money, posted records or notifications. Simulated crash after DB commit but before worker acknowledgment recovers safely.
AT-28 An external document containing instructions cannot grant access or change unrelated records. Scope comes from authenticated capture/connection; model output cannot execute SQL or arbitrary tool actions.
AT-29 PDF/Excel/CSV/print operational totals match underlying authorized records and selected period. Incomplete data stays labeled. CSV spreadsheet-formula handling and filenames/links are safe.
AT-30 Database plus object restoration to a separate environment recovers original evidence, revision chain and reconciliations. Archive does not equal deletion. Test backups are not the production database.
AT-31 Phone/laptop journeys: log in, scheduled access, payout/drop entry, upload, own correction, manager review, PNC compare, export. Permission-required push behavior tested; no promise of immediate receipt on an offline phone.
AT-32 Use deterministic synthetic workload representing up to 100 users; agree and record response/queue targets in M0, measure rather than invent results. All seven real location setups pass owner acceptance before deployment approval.
