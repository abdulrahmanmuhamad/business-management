# 1. Scope and business rules

## Priority-one release: daily operations first
All seven current locations remain the intended deployment group: five gas stations and two financially separate restaurants. Stage and test representative sites first, but do not silently redefine deployment as a one-location launch. Roughly 30 initial users; design and test the agreed upper planning level of 100 users. Additional owners are isolated tenants. Additional locations are owner-created gas-station/restaurant configurations, not hardcoded IDs.

| ID | Required first-release behavior |
|---|---|
| P1-01 | Individual accounts; primary owner, delegated owner-like partner, location manager, location employee, platform administrator, and unassigned welcome state. Partner cannot remove primary owner. |
| P1-02 | Tenant → LLC/legal entity → location; currently one LLC per location but allow multiple locations per entity. Co-located restaurant and gas station remain financially separate. Stable IDs independent of brand/operator/address. |
| P1-03 | Location permission matrix for view/create/edit/cancel/approve/export/settings; employee field restrictions; delegated manager assignments within authorized scope. |
| P1-04 | Owner/manager creates dated recurring schedules, single-date overrides, shift definitions, temporary coverage and access grants. Published shifts drive employee operational access. Monday–Sunday dated weekly views. |
| P1-05 | Employee live location access only during assigned windows; default configurable grace 30 minutes before and 60 after. Own recent submissions remain available for permitted corrections without reopening the location dashboard. Personal schedules and pay remain accessible outside shift hours unless the account is revoked. |
| P1-06 | Manager can switch among managed locations and All Managed Locations; per-location permissions do not accumulate into broader access. Owner sees all-location schedules and Scheduled Now, not verified physical presence. |
| P1-07 | Safe Drops card: PNC Safe, Reg Safe, Liquid Cash, all-day rows, author/shift attribution, category totals, prominent Total Safe Drops. |
| P1-08 | Payouts card: Cash or Check; Vendor, Payroll or Owner Expense. Vendor payout requires invoice number and vendor/Other. Notes and evidence supported. Payroll amounts and totals are protected. |
| P1-09 | Employee edits their own manual entries for 36 hours from initial server save; edit never resets deadline. Authorized manager corrections show original author and before/after audit. Cancellation retains evidence. |
| P1-10 | Daily POS report upload assigned to a configured responsible shift; photos/PDF/supported files, original file, submitting actor, business date, report version, missing/received/review state. Daily report receipt is not PNC match or final reconciliation. |
| P1-11 | Current rollout: exactly one PNC Safe and one separate Regular Safe per location; Regular Safe is not a PNC machine. Employees do not select a PNC machine. The server resolves the configured location-scoped stable PNC identity and preserves historical attribution; zero or multiple eligible machines fail safely as configuration-required. Reg Safe and Liquid Cash retain their behavior and have no PNC attribution. Internal multi-machine extensibility remains; employee multi-machine selection and aggregation UX/acceptance are deferred until an explicit future owner requirement. Separate genuine targeted PNC report ingestion with verified single-safe source mapping, exact interval/timezone/currency/total and immutable original provenance. Conflicting printed identifiers require Needs Attention; missing printed IDs require approved authenticated upload context and verified unambiguous mapping. Reconcile only that safe's PNC drops in independently configured half-open local intervals, with zero difference and complete valid coverage. See D-41 in docs/m0/05_DECISIONS.md. |
| P1-12 | Manual fuel card at every gas station: default Regular/Premium, additional grades configured by owner/manager. Opening, multiple deliveries, gallons sold, measured closing. System-calculated expected closing and over/short. Shared worksheet, contribution-level authorship. |
| P1-13 | Optional EBT card: each assigned shift's amount, other shifts read-only, daily subtotal and missing submissions. EBT is a payment/tender breakdown, not extra revenue added on top of POS sales. |
| P1-14 | Optional Lottery card: Lottery Sales, Lottery Payouts, Scratch-Off Sales; Actual, Registered, Actual−Registered per row. Do not collapse to one difference or treat the sign of a payout discrepancy as automatic profit/loss. |
| P1-15 | Weekly planned-versus-recorded hours, breaks where applicable, missing/late/extra/unscheduled flags, effective-dated location rates, paydays, basic earned/paid/due views, own pay, basic private advance-request/decision flow. Configurable location-hours warnings are supported without treating the old 168-hour example as law. Full installment/loan/payroll engine follows later. |
| P1-16 | Employee, manager, owner/partner operational dashboards; daily completeness checklist, source/update status, missing POS/PNC reports, fuel/lottery/EBT differences. No fabricated profit or balance-sheet cards. |
| P1-17 | In-app notifications, web push with opt-in and email fallback for important events; immediate alerts as specified, void summary at end of day, recipient permissions including private advances. |
| P1-18 | Daily operational report and weekly/monthly/yearly/custom operational summaries; PDF/Excel/CSV/print; versioned daily reports and revision notices after affecting changes. Full financial statements are later. |
| P1-19 | Technical-only platform dashboard; time-bounded owner-approved business-data support grants, extensions/revocation, expiry checks and activity logs. |
| P1-20 | Shared restaurant daily operations/purchases/report/time workflows without gas-only cards; basic editable location About/settings for authorized owner/manager. |
| P1-21 | Private uploads, audit trail, backups plus file protection, restore drill, environment separation, mobile browser QA, retry/deduplication and concurrent-edit safety. D-42: accepted PNC capture survives normal session expiry/logout while current business authority remains valid; explicit durable security invalidation serializes with protected commit and never undoes committed history. |

## Exact labels and formulas
Owner-confirmed PNC receipt format (D-43): an owner-configured printed Site Name maps to the existing location's single PNC safe. Never infer real station assignments from sample codes. Read the explicitly labelled Report Number, actual Period Started/Ended in America/New_York and the exact Total row inside Day Totals. The small Day Report counter, Report Printed, cashier subtotals, Sales and denomination All rows are not substitutes. Each daily endpoint is local 22:00 on consecutive dates, including DST; this does not change business-date cutoffs. Original photos/OCR and initial fields remain private and immutable; authorized corrections are separate revisions. Incidental cashier text creates no employee deposits. Unknown/unreadable/conflicting fields or mappings require review.

Safe drop category: PNC Safe / Reg Safe / Liquid Cash.
Payout method: Cash / Check.
Payout purpose: Vendor / Payroll / Owner Expense.
Vendor invoice number is required; do not invent an invoice number. Check-number strictness is a configurable policy, not the contradictory 'required if available' wording.
Fuel expected closing = opening + sum(delivery gallons) − sales gallons.
Fuel over/short = measured closing − expected closing. Missing input is not zero.
Lottery row difference = actual − registered, separately for sales, payouts, scratch-offs.
PNC difference = machine report total − applicable recorded PNC drop total. Report both amounts and this explicit sign convention.
Safe Drop example: 900 + 500 + 750 + 200 = 2,350; PNC subtotal 1,650, Reg 500, Liquid 200.

## Independent clocks and states
Do not combine event occurrence time, created_at, location business_date, shift instance, PNC reporting window, edit deadline, payroll week, or pay date into one date field.
Use occurrence time for report-window matching; server-created time starts the 36-hour clock. Backdated corrections need history; an employee cannot change a timestamp to obtain access to an unscheduled location.
PNC interval is [start, end): include 10:00 PM at the start; exclude the next 10:00 PM into the following interval. It crosses two calendar dates; it does not inherently require waiting 48 hours. Store location time zone and calculate consecutive local cutoffs (daylight-saving changes need tests).
Business-day daily PNC subtotal is not automatically the PNC-window subtotal. Recompute from transaction timestamps.
POS report = source evidence received; operational completion = required modules complete; reconciliation = comparisons complete; review = optional human acknowledgment; publication = report revision. Store separate statuses.
Corrections during the original 36-hour window can supersede an already published report. Keep a restricted late-correction path so employees cannot reopen a whole old location.

## Privacy and attribution
Other workers' transactions are visible only within the authorized operational day/previous-day view and are read-only to an employee. A historical own-entry path does not grant access to others or live location data.
In shared employee views, mask payroll amounts and totals, downloads, notifications, attachments and history that would reveal them. The accepted design allows the creator to see the amount they themselves enter/correct; other employee payroll remains hidden.
Full support access is time-bound business access, not a platform-admin bypass. Operational retries can process records without showing the administrator their contents. No 'impersonate owner' attribution.
Published schedule versions and changes are auditable. Scheduling is not geolocation or proof of presence. Never rewrite a submitted work log just to match the schedule.

## Phase-two roadmap: older accepted features, not forgotten

Owner amendment, 8 December 2026 (LIC-01): the location license register, Haiku-assisted review, retained originals and renewal history, user-entered Renewal approach (instructions, website and office address), and up to three configurable email/app reminder occasions are approved for implementation now. These extend the existing Documents area for authorized owners, partners and managers. The remaining environmental-library/inspection workflows below remain separate. SMS follows the reviewed email/app stage; provider setup and live activation are separate gates.
- Proper accounting ledger mappings, approved opening balances, P&L, cash flow, true balance sheets, LLC/location/type/group rollups, consolidation treatment, bank and card settlement reconciliation. Drawer float carried once, not added as daily income; safe drops are movements; vendor payments and invoices are linked.
- Full bills/partial payments/recurring expenses/vendor credits/refunds/reimbursements and owner-only potential tax-review classifications. More report formats/categories configured by owner.
- Fuel supplier-email/portal matching, delivered unit/landed costs, selling prices/history and margin valuation. Authorized price-control integration only after an explicit separate decision and real access.
- Loans among locations/persons, receiving workflow, person records without accounts, due dates, debt-specific partial repayment, receivable/payable and cash separated. Owner entry immediately Received. Person-to-person records do not arbitrarily post into location profit.
- 48-hour owner cash-transfer review policy with immediate/24-hour alerts; approval versus receipt versus cash movement are distinct. Material-edit clock behavior needs an explicit rule before activating this feature. No money is sent by the app.
- Advanced payroll/advance repayment arrangements, separately settled pay corrections, location administration with configurable applicable employer/workweek rules. Do not silently assume separate locations always mean unrelated overtime treatment.
- Licenses and Environmental libraries, owner-defined categories and linked metadata, multiple dates, reminders, yearly browsing, version history, inspection tasks/templates, record-specific retention. Archive after 3 active years does not mean deletion.
- Several Gmail mailboxes, no pre-activation historical scan, owner resync, owner/admin health warnings, location routing and imported-source priority after reliable transaction matching.
- Tested authorized Passport/Insite360/Canary/Subway/bank integrations. No source passwords given to agents; manual/file fallback remains. General document capture and occasional Arabic/handwriting coverage.
- Extended forecasting is NOT included: see exclusions below. Personal advance UI basics are in P1; advanced calculation/settlement workflows are P2.

## Explicit exclusions — do not resurrect from the old report
Prezence/UWB/BLE/verified presence at launch; native iOS/Android apps; payment initiation; payroll-tax filing; tobacco count/shrink inventory; budgeting; forecasts/scenarios; KPI scorecards; recipe/ingredient inventory; restaurant tips/gift-card workflows previously declined; personal-finance planner; historical import; source buyout/pricing work in the application.
Full offline posting is not committed. Optional encrypted/minimized offline drafts are a separate budget-dependent enhancement after the online path passes; never count an unsynchronized draft as posted.
