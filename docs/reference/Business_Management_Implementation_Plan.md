# Business Management — Codex implementation planning pack
Prepared: September 10, 2026
Status: PROPOSED IMPLEMENTATION PLAN — no application has been built by this pack.

The current conversation's latest requirements take precedence over the older owner report and PumpDesk audit. The old prototype/source is not available for continued development. Do not confuse this project with Prezence.

## Read in this order
1. docs/01_SCOPE_AND_RULES.md — priority-one scope, business rules, and deferred work.
2. docs/02_ARCHITECTURE.md — proposed technical choices and integration boundaries.
3. docs/03_MILESTONES.md — steps, dependencies, owners, and completion gates.
4. docs/04_AGENTS_AND_WORKFLOW.md — Codex models, roles, worktrees, and handoffs.
5. docs/05_ACCEPTANCE_TESTS.md — required test scenarios, not claims of tests already passed.
6. docs/06_DECISION_REGISTER.md — proposed defaults and remaining semantic checks.
7. prompts/00_START_M0.txt — first task, to run only after approving the plan.

AGENTS.md is proposed repository guidance. templates/codex-agents contains optional current-schema Codex agent profiles; verify installed-client/model availability before copying them into .codex/agents. A config template caps delegation. These files have been syntax-checked, not executed in Codex.

## Immediate goal
Deliver the newly agreed employee daily-operation boxes, time-window permissions, schedules/logs/payday views, PNC machine-report extraction/reconciliation, role dashboards, reports, and essential reliability. Then implement the earlier full accounting, lending, advanced payroll, document-library, and broad external-integration workflows without rebuilding the foundation.

## What this is not
Not source-code delivery, a production deployment, a fixed-price contract, a verified third-party integration, a guarantee of a three-week completion date, or an accounting/legal certification. The 21-day schedule is an aggressive project target whose gates remain mandatory.

External technology details were checked against primary documentation. See docs/07_SOURCES.md. Product requirements are taken from the user's conversation; architecture and implementation sequencing are recommendations.


---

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
| P1-11 | Separate PNC machine report upload, targeted real extraction, original evidence, report interval and machine identity where available; reconcile only PNC drops in its own 10 PM–10 PM local interval. |
| P1-12 | Manual fuel card at every gas station: default Regular/Premium, additional grades configured by owner/manager. Opening, multiple deliveries, gallons sold, measured closing. System-calculated expected closing and over/short. Shared worksheet, contribution-level authorship. |
| P1-13 | Optional EBT card: each assigned shift's amount, other shifts read-only, daily subtotal and missing submissions. EBT is a payment/tender breakdown, not extra revenue added on top of POS sales. |
| P1-14 | Optional Lottery card: Lottery Sales, Lottery Payouts, Scratch-Off Sales; Actual, Registered, Actual−Registered per row. Do not collapse to one difference or treat the sign of a payout discrepancy as automatic profit/loss. |
| P1-15 | Weekly planned-versus-recorded hours, breaks where applicable, missing/late/extra/unscheduled flags, effective-dated location rates, paydays, basic earned/paid/due views, own pay, basic private advance-request/decision flow. Configurable location-hours warnings are supported without treating the old 168-hour example as law. Full installment/loan/payroll engine follows later. |
| P1-16 | Employee, manager, owner/partner operational dashboards; daily completeness checklist, source/update status, missing POS/PNC reports, fuel/lottery/EBT differences. No fabricated profit or balance-sheet cards. |
| P1-17 | In-app notifications, web push with opt-in and email fallback for important events; immediate alerts as specified, void summary at end of day, recipient permissions including private advances. |
| P1-18 | Daily operational report and weekly/monthly/yearly/custom operational summaries; PDF/Excel/CSV/print; versioned daily reports and revision notices after affecting changes. Full financial statements are later. |
| P1-19 | Technical-only platform dashboard; time-bounded owner-approved business-data support grants, extensions/revocation, expiry checks and activity logs. |
| P1-20 | Shared restaurant daily operations/purchases/report/time workflows without gas-only cards; basic editable location About/settings for authorized owner/manager. |
| P1-21 | Private uploads, audit trail, backups plus file protection, restore drill, environment separation, mobile browser QA, retry/deduplication and concurrent-edit safety. |

## Exact labels and formulas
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


---

# 2. Proposed architecture

## Decision
Use a TypeScript modular monolith: one web/API application and one worker process, sharing tested business modules. No Kubernetes, microservice fleet, Kafka, vector database or Redis is required for the first release. A worker is needed so OCR, report generation and retries do not run inside a short browser request.

| Layer | Proposed choice | Reason for this project |
|---|---|---|
| Web and HTTP API | Next.js App Router, React, TypeScript; thin versioned Route Handlers | Phone/laptop UI plus explicit API boundaries in one deployment [S5]. |
| UI | Tailwind compiled at build, accessible reusable components (shadcn/ui-style), responsive cards/tables | One consistent role-based interface. No runtime styling CDN. |
| Identity | Better Auth with passkeys and controlled email OTP onboarding/recovery | Documented passkey/OTP/PostgreSQL support [S6–S8]. Do not handwrite cryptographic login. |
| Authorization | Application policy service plus PostgreSQL tenant row isolation; field-specific responses | Role alone is insufficient for schedules, own records and payroll. PostgreSQL RLS has privileged-role bypasses that must be controlled [S9]. |
| Database | Managed PostgreSQL (Supabase as proposed host), Kysely queries + reviewed SQL migrations | Relational constraints, precise values, reporting and idempotent transactions. Use one migration history including generated auth schema. |
| Uploads | Private S3-compatible object storage (R2 proposed); local equivalent for development | Originals outside database, short-lived authorized access, metadata in PostgreSQL. |
| Jobs | pg-boss with transactional outbox and deduplicated handlers | PostgreSQL-backed jobs with retries/scheduling; avoids an extra queue service [S10]. |
| Notifications | Persistent inbox, web push, transactional email provider | Access-controlled messages, retry/delivery history; no promises of guaranteed immediate phone display. |
| Validation/contracts | Zod + generated OpenAPI/JSON Schemas, versioned events | Forms, imports and worker use the same contracts. |
| Tests | Vitest, real PostgreSQL integration tests, Playwright browser journeys | Validate behavior, not screenshots or mock render strings alone. |
| Deployment | Render web/worker; Supabase PostgreSQL; private object store; separate staging | Fits previous managed-hosting direction without making provider APIs part of business rules. |

These are proposed stack choices, not previously delivered code. Using Better Auth means Supabase is the proposed database host, not a second competing authentication system. Freeze supported compatible versions and exact lockfile/image pins in M0; no guessed 'latest' versions in scripts.

## Repository structure to create during M0/M1
```
business-management/
  AGENTS.md
  apps/
    web/                 # UI and thin /api/v1 Route Handlers
    worker/              # queued OCR/import/report/notification jobs
  packages/
    contracts/           # canonical DTOs, OpenAPI, JSON Schemas, event versions
    domain/
      identity/ access/ locations/ scheduling/ timekeeping/
      operations/ fuel/ ebt/ lottery/ reconciliation/
      payroll/ evidence/ ingestion/ notifications/ reporting/
    database/            # Kysely types, reviewed SQL, migrations, scoped sessions
    integrations/        # provider interfaces; adapters added behind flags
    ui/                  # common design system
    testing/             # deterministic fake clock, test factories, golden fixtures
  docs/
    requirements/ decisions/ architecture/ acceptance/ runbooks/
  tests/
    integration/ e2e/ fixtures/
  infra/                 # local environment and deployment definitions
  .codex/agents/         # optional role configurations, not app runtime agents
```
Do not build empty tables for every possible future idea. Implement the shared identity, transaction, evidence, and event primitives now; retain explicit contracts/module boundaries for the rest.

## Data design that must exist from the first release
Identity: user, session, tenant, membership, owner designation, legal entity, location, effective-dated operator association, scoped role grant, field permission, support grant.
Time: location business calendar, shift template, dated published shift assignment, schedule version, temporary access grant, time log with separate break intervals where used, rate history and payday policy.
Operations: immutable-ID safe drop and payout, movement/source references, vendor/invoice reference, revision and cancellation, business-day record, report submission/version, PNC window/run, fuel grade/tank/reading/delivery, EBT shift record, lottery component record.
Evidence: original document object/version/checksum, detected type, source identity, authenticated tenant/connection scope, extraction run, field candidates and evidence, validation outcome, matched business entity, imported-source conflict decision.
Reliability: audit event, outbox event, job/attempt, notification/delivery, idempotency record, report snapshot/version, backup/restore run record.
Future finances: preserve economic event identity, currency, occurrence time, source/destination/method, entity/location allocation, counterparty, invoice-versus-payment link, external reference, reversal relationship. Define an accounting-mapping interface now; implement and backfill approved ledger mappings later without inventing missing opening balances or displaying premature P&L.

## Non-negotiable storage/write rules
Use integer minor units for posted money; rate/fuel-cost calculations use exact decimal representations with explicit rounding. Gallons use decimal precision suitable for source measurements, not binary floating point [S11]. API money/decimal values have documented serialization.
Every tenant-owned record, job, event and evidence link has required tenant scope. Cross-table references validate same-tenant ownership. Platform identity/control-plane tables are deliberately separate.
Normal business queries use a scoped non-owner/non-BYPASSRLS role. Set scoped context transaction-locally and clear it correctly with pooled connections. Authorization checks use authenticated server context, not a tenant ID asserted by an uploaded document. RLS supplements, not replaces, action and field permissions [S9].
One write transaction persists the business revision, audit record and outbox event. Handlers accept a unique command/idempotency key. External retries must not duplicate business effects; do not claim a queue guarantees exactly-once external side effects.
Use record versions/optimistic concurrency: two edits never silently overwrite. Cancel by audited reversal/cancellation, not physical deletion of evidence. Recalculate affected original and new reporting periods after time/amount corrections.

## Runtime document pipeline, separate from Codex
Codex agents write software. Runtime extraction workers process customer documents after deployment. They use separate credentials, budgets, audit identity and permissions.

Authenticated capture → private original → type detection → text/CSV/PDF parsing where possible → OCR/vision only where needed → strict field schema → location/date/currency/math validation → source match/deduplication → normal business command → audit/outbox → reconciliation/report update → permitted notifications.

Runtime units: intake worker (deterministic), document classifier (model optional), extractor (model/OCR as needed), location resolver (tenant-scoped rules plus candidate suggestion), validator/matcher (deterministic rules), posting service (deterministic authorized commands), notification/report worker (deterministic).
Treat an OCR-suggested record as a candidate, not a second independent transaction. A check payout is a payment record, not proof the bank has cleared it. Distinguish issue/payment and clearing dates for later bank reconciliation.
Do not use a swarm of autonomous agents to mutate financial records. Models return candidates, not SQL. Structured Outputs helps enforce shape, not factual correctness [S12]. Store provider/model/prompt/schema versions and source-field evidence; do not treat self-reported confidence as sufficient proof.
Validated records auto-post as requested, followed by optional owner/manager review. Unreadable required values, ambiguous location, inconsistent period or unsupported document type enter Needs Attention without guessed financial posting. The owner has accepted the prior general recommendations; preserve this explicit exception behavior in the final spec.
P1 implements real targeted PNC extraction and its retry/reconciliation path. Daily POS files are preserved and a stable sales-entry contract exists; more POS-field extraction can be added after samples. General invoice/supplier/mail automation follows in P2.

## External-source readiness
Define SourceConnector capabilities: authorize, list since cursor, fetch original, normalize candidate, health, revoke, retry, with source-specific implementations. Tenant/location connection mappings are server-owned. Record last-success and start cursor; resync must be bounded and duplicate-safe.
No scheduled backend depends on an employee session that expires after a shift. A worker uses a narrowly scoped service identity, retains the submitter attribution, and rechecks location/tenant/connection validity when posting.
No browser automation or invented endpoints to claim portal integration. Official read-only API/export/authorized forwarding/file fallback first. Test actual provider access in a limited spike before promising it. External messages and documents are untrusted inputs, not agent instructions.

## Environment and operational controls
Separate local, staging and production databases, buckets, auth origins, mail destinations, queue namespaces and provider credentials. One worktree must not migrate or consume another's database/queue.
Production mutations/deployments require the user's explicit approval. Never copy customer mailbox contents, bank credentials or production API keys into Codex prompts or fixtures. Use redacted representative samples and generated development data.
Private files need malware/type/size validation, checksums and authorized streaming or short-lived links. Protect evidence recovery separately from database backup. Logs, monitoring and admin queue views redact financial/payroll content. No production demo-data overwrite button.


---

# 3. Ordered implementation milestones

The following days are an aggressive 21-calendar-day project target from an agreed kickoff, not a promise. Progress is governed by acceptance gates. Multiple AI chats are not equivalent to an independent full engineering team; the user must review and supply owner samples. No deployment dates are assumed in this pack.

| Milestone | Target slot | Primary roles | Deliverable / gate |
|---|---|---|---|
| M0 — contract freeze | Day 1 | Lead, Foundation, QA read review | Canonical requirements with IDs, phase matrix, decision register, permission matrix, core data model, API/event contracts and task ownership. No application implementation in this first task. |
| M1 — runnable foundation | Days 2–3 | Foundation, Release, UI | Monorepo, pinned dependencies, local services, CI, login skeleton, private evidence storage, database isolation, outbox/job proof, basic tenant/location scaffold. Clean checkout builds/tests. |
| M2 — schedules and access | Days 4–6 | Workforce, Foundation, UI | Real role and field policy, published schedules, grace windows, manager switching, own-history escape hatch, support-grant policy. Negative access tests pass. |
| M3 — daily transactions and time | Days 7–10 | Operations, Workforce, UI | Safe drops/payouts/vendor number, privacy, edit/cancel audit, time logs/rates/paydays/basic own-pay/advance flow; daily cards connected to real storage. One complete vertical journey passes. |
| M4 — report evidence and PNC | Days 10–13 | Ingestion, Operations, UI | POS upload responsibility, private file revisions, targeted PNC extraction and exact-window reconciliation. Real redacted machine report passes or integration is explicitly blocked, not 'complete'. |
| M5 — fuel / EBT / lottery | Days 10–14 | Operations, Workforce for shift linkage, UI | Manual fuel, multiple deliveries, attributed contributions, optional per-shift EBT and per-component daily lottery. Deterministic calculation tests pass. |
| M6 — integrated dashboards / reports | Days 15–17 | UI, Ingestion, Lead, Release | Owner/partner/manager/employee/admin views, all-location status, notifications, operational exports/report revisions, restaurant variant and completeness states. No fake finance cards. |
| M7 — release gate | Days 18–21 | QA, Lead, Release, owner UAT | Browser + database + worker tests, source-fixture acceptance, restore drill, tenant/privacy checks, 100-user workload exercise, runbooks/training, all-seven-location readiness. |

M4 and M5 may overlap only after their shared schema/contracts merge. Sequence actual writers so no more than three edit concurrently. Keep a reviewer available; serialize shared schema and dependency changes.

## Task tickets (order and ownership)
Every ticket must gain concrete tests, affected paths, dependency commit hashes and a done report before implementation.

| Ticket | Depends on | Owner | Work |
|---|---|---|---|
| BM-001 | — | Lead | Freeze P1/P2/exclusions and source precedence. |
| BM-002 | BM-001 | Foundation | Identity/location/permission/time/evidence/transaction schema proposal. |
| BM-003 | BM-001 | Lead | Route/event/schema contract inventory; role-specific responses. |
| BM-004 | BM-002,003 | QA | Convert business examples into acceptance scenarios. |
| BM-005 | BM-001..004 approved | Foundation | Monorepo, packages, migrations and scoped database access. |
| BM-006 | BM-005 | Release | Local/staging environment, CI, secrets, web/worker health. |
| BM-007 | BM-005 | Foundation | Better Auth onboarding/passkeys, sessions, role/field policies. |
| BM-008 | BM-005 | Ingestion | Private upload/evidence and outbox-to-job processing proof. |
| BM-009 | BM-007 | Workforce | Location shift templates and dated recurring schedules/overrides. |
| BM-010 | BM-009 | Workforce | Live access windows, temporary grants, own-entry history policy. |
| BM-011 | BM-007 | Foundation | Primary-owner protection, delegated managers, timed support grant. |
| BM-012 | BM-010 | Operations | Safe drops with types, occurrence timestamps and totals. |
| BM-013 | BM-010,012 | Operations | Payouts, vendors/Other, invoice number, payroll field controls. |
| BM-014 | BM-012,013 | Operations | Versioning, 36h permissions, cancellations and outbox invalidation. |
| BM-015 | BM-009,007 | Workforce | Actual time/break logs, dated Monday weeks, differences and rate/payday records. |
| BM-016 | BM-015,013 | Workforce | Own-pay/paid-due views and private basic advance request; no duplicate payroll payout. |
| BM-017 | BM-008,009 | Ingestion | Daily POS report assignment/upload/revision and sales-entry contract. |
| BM-018 | BM-008,012 | Ingestion | PNC original report parser/OCR/schema and exception view. |
| BM-019 | BM-018,014 | Operations | PNC window selection, sum/difference, mismatch flag and rerun. |
| BM-020 | BM-010,014 | Operations | Fuel grade/tank attribution, opening/delivery/sales/closing and missing values. |
| BM-021 | BM-010,014 | Operations | Optional EBT shift contributions/daily coverage. |
| BM-022 | BM-010,014 | Operations | Optional lottery component Actual/Registered differences. |
| BM-023 | BM-007,009 | UI | Shared navigation, pending account, employee/manager location switcher. |
| BM-024 | BM-012..022 | UI | Real-data daily boxes and own-history/weekly log pages. |
| BM-025 | BM-024,011 | UI | Owner/partner/All Managed Locations/admin support/status views. |
| BM-026 | BM-014,019..025 | Ingestion | Permission-aware immediate/revision notifications and end-day void summary. |
| BM-027 | BM-017,019..025 | Lead + UI | Versioned operational report data and PDF/Excel/CSV/print implementation. |
| BM-028 | BM-012..027 | QA | Gate scenarios, browser journeys, negative authorization, OCR regression. |
| BM-029 | BM-006,028 | Release | Restore rehearsal, monitoring alerts, deployment/rollback and owner runbook. |
| BM-030 | BM-028,029 | Lead + Owner | Owner data acceptance and seven-location go/no-go record. |

UI foundations can start against generated contract mocks once BM-003 is approved. Mocks are explicitly development-only, never evidence of a completed feature or production fallback.

## Required local scripts to implement in M1
`pnpm dev:infra`, `pnpm db:migrate`, `pnpm db:seed:demo`, `pnpm dev`, `pnpm lint`, `pnpm typecheck`, `pnpm test:unit`, `pnpm test:integration`, `pnpm test:e2e`, `pnpm build`, `pnpm check`.
These are requirements for the future repository, not commands that already exist. Scripts load and validate their own documented environment; fail with a helpful missing-variable error. Seeds refuse production. No destructive reset without an explicit local-test flag. pnpm check runs the documented release-relevant checks and never hides failures.

## Phase-two sequence after P1 acceptance
P2-A: full financial rules/opening balances, journal posting/reversal/backfill, proper P&L/cash-flow/balance sheet, card/bank reconciliation and full bills.
P2-B: loans/repayments/48-hour review and expanded advances/payroll settlements; receipt/approval/actual movement modeled separately.
P2-C: licenses/environmental libraries, configurable compliance reminders/tasks, retention and archives.
P2-D: general invoice/supplier/email automation; authorized Gmail/PNC-related sources/Passport/Insite360/Canary/Subway/bank adapters. Connector research/access can happen early, but expansion does not delay core P1 except its targeted PNC extraction.
P2-E: expanded fuel valuation/pricing/margins, tax-review suggestions, consolidated statements and optional offline draft polish.
Each phase has its own real-sample and permission gate. No removed feature returns simply because it appeared in an older inventory.


---

# 4. Codex agent selection and coordination

## Product distinctions
Codex is the coding environment. The named roles below are custom task assignments, not separate products you need to buy and not agents deployed inside Business Management. Runtime document processing is a separate application capability.

OpenAI's current model documentation lists Astra (`gpt-6-astra`), Sol (`gpt-5.6-sol`), Terra (`gpt-5.6-terra`) and others. Availability depends on account/client; confirm in the local picker. Cloud chats do not currently offer the same model selection [S1]. Use local app/CLI sessions for exact control. Fall back from Astra to Sol for demanding work when unavailable; do not invent a model ID.

| Agent | Recommended model / effort | Files/work owned |
|---|---|---|
| BM Lead / Integrator | Astra Extra High; Sol High fallback | Requirements, decisions, contracts approval, coordination, integration and release gate. Sole owner of root dependency changes unless delegated. |
| BM Foundation | Sol High | Database/schema/migrations, identity, scoped permissions, support grants, shared monetary/time primitives. Sole migration writer. |
| BM Operations | Sol High | Safe drops, payouts, fuel, EBT, lottery, daily business-state and reconciliation domain/services. |
| BM Workforce | Sol High | Schedules, recurring/override shifts, time logs, grace windows, own-history permissions, rates/paydays/basic pay. |
| BM Ingestion | Sol High | Private evidence, PNC parsing/OCR, runtime extraction schema/validation, jobs, retries, source connectors and notification workers. |
| BM UI | Sol Medium; High for state/permission complexity | Responsive screens/components, forms, role-specific rendering, operational export presentation. No independent business-rule implementation. |
| BM QA | Astra Extra High or Sol High | Independent local/test-database acceptance and regression tests; review authorization, clocks, rounding, revisions, duplicates and privacy. No silent production-code fixes. |
| BM Release | Terra High; escalate difficult issues to Sol | Local/staging setup, CI, health/monitoring, backups/restore, build/deployment runbooks. No production deployment without approval. |

Terra or Luna can handle narrow read-only fixture inventory/documentation tasks. Do not give schema, permissions or financial-rule ownership to the cheapest agent merely to save tokens. These recommendations are our allocation, not a measured comparison on this repository.

## How many at once
Start with Lead alone for M0; use read-only help for review. During implementation, allow up to three write agents on independent scopes, plus a reviewer. Rotate the eight roles rather than launching eight simultaneous writers. OpenAI documents both custom subagents and their increased usage, and cautions about parallel edits [S2].

## Branch/worktree policy
One worker task = one branch + separate Git worktree + declared allowed paths. Worktrees isolate code checkouts, not databases [S3]. Give each active worktree its own environment file, dev database, queue namespace, object prefix and port set.
Suggested branches: codex/m1-foundation, codex/m2-workforce, codex/m3-operations, codex/m4-ingestion, codex/m5-ui, codex/m7-qa. These are planned names, not existing branches.
Do not branch all tasks before M0/M1 contracts and baseline are merged. New task branches start from the latest green approved main. Never have agents work simultaneously on one branch or production database.
Foundation is sole SQL/auth/queue-migration writer. Others send a schema-change request to Foundation; schema changes merge first, then dependent workers update from main. Lead serializes shared contracts/root package/lockfile modifications. UI may use generated mocks while awaiting backend routes; production never silently uses those mocks.

## Human/agent loop
1. Lead selects the next dependency-ready ticket and writes its scope/allowed paths/acceptance tests.
2. User opens the task worktree in Codex and selects the recommended available model/effort.
3. Worker reads repository AGENTS.md and canonical rules, inspects current files, implements only the ticket, and runs its tests.
4. Worker records changed files, migration/config implications, actual test commands/outcomes, untested external paths and remaining issues. It provides the commit/branch when commits are authorized.
5. QA reviews independently in local/staging fixtures; security testing is confined to the owned project/test environments.
6. Lead resolves findings and reruns combined checks on the merged candidate. User approves merge/release. External credentials, installations and deployments remain explicitly controlled.

Current Codex supports project AGENTS.md and project-scoped agent profiles. Optional templates in this pack follow the documented schema, but have only been parsed as TOML here; verify against the user's installed version [S2,S4].

## Task completion template
Task ID / branch / base commit.
Requirements implemented and exact changed files.
Schema/API/event changes and compatibility.
Commands actually executed; pass/fail/blocked; no invented coverage.
Browser scenarios/screenshots where UI changed.
Data/privacy impact and rollback plan.
Remaining risks and next dependency-ready ticket.
Do not say 'complete' when a browser was not run or a claimed live integration used only a mock.


---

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


---

# 6. Decisions to record in M0

Do not restart the questionnaire. Codex should carry forward confirmed business choices and document remaining semantics once. The latest user request changes priority, not every prior product rule. Rows below separate proposed technical defaults from data needed from the owner.

| Item | Proposed rule / required evidence | Consequence |
|---|---|---|
| P1 stack | Next.js modular monolith + worker, PostgreSQL/Kysely, Better Auth, pg-boss, private objects | Proposal for approval before coding; do not silently switch later. |
| Schedule grace | Configurable 30 minutes before / 60 minutes after, per published assignment | Accepted approach; boundary tests and mid-session revocation required. |
| Late corrections | Original 36h self/authorized-manager edits, owner afterward; own-history endpoint survives expired shift access | Record the exact clock/permissions in the spec; older C6 wording was ambiguous. |
| Closing a day | Submission, completion, reconciliation and review independent | Report uploads do not erase correction rights or force premature PNC status. |
| Liquid Cash | Preserve requested label; owner identifies whether counted cash-on-hand or a destination movement | Do not count the same cash twice or assume its accounting category. |
| PNC evidence | Owner supplies redacted genuine machine reports showing report ID/interval/total and where possible timestamped drop examples | No claim of live machine-format compatibility without it. |
| PNC cutoff | Local 22:00 to next local 22:00, half-open; machine explicit interval recorded and checked | Not necessarily 24 elapsed hours at daylight-saving change; not calendar-day grouping. |
| Invoice/check fields | Vendor invoice no required; reject missing rather than invent. Check-number policy explicit | Avoid conflicting 'required if available' wording. |
| Fuel/lottery daily authorship | Contribution-level writes and manager-correctable ownership; configurable closing-shift responsibilities | Shared worksheet does not mean employees may overwrite others. |
| PNC upload responsibility | Owner/manager configures it independently of POS report shift when needed | Its period may not align with ordinary day close. |
| Unreadable extraction | Needs Attention, no guessed financial amount; valid outputs auto-post | This is not mandatory human approval for every valid record. |
| Expense/transfer terms | P1 employee payout uses Cash/Check. P2 'cash transfer' is NOT automatically a PNC Safe drop | Before P2 approval timers, choose scope, material-edit behavior, rejection treatment, receipt semantics. |
| Full financial statements | Open balances, valuation and accounting basis supplied/approved for P2 | P1 operational summaries are not called a certified P&L/balance sheet. |
| Scheduling/payroll | Separate location administration, configurable legally applicable employer/workweek calculation | Do not encode a blanket cross-location overtime exclusion. |
| OTP recovery | Passkeys for privileged access; fallback/recovery must not bypass privilege protection | Verify auth flow during M1, not at launch. |
| Performance/recovery | Set measurable response, queue-latency, recovery-point and recovery-time targets in M0 | User's 'nothing' in prior P5 is not acceptance of no backups. |
| Dependencies | Actual owner account permissions, report samples, document formats and 7-location configuration | Required before calling adapters or locations ready. |

All product defaults and unresolved matters remain visible in docs/decisions; none should become a hidden conditional in the UI.


---

# 7. Primary documentation checked
Checked September 10, 2026. Current account availability and installed versions must still be verified at implementation. Product rules in this pack come from the conversation; these sources support technology descriptions, not the user's requirements or our effort estimates.

[S1] OpenAI Codex models: `https://developers.openai.com/codex/models` (redirects to official ChatGPT Learn documentation). Current Astra/Sol/Terra/Luna models, model/effort selection and account availability.
[S2] OpenAI subagents: `https://developers.openai.com/codex/multi-agent`. Built-in default/worker/explorer roles, project-scoped custom-agent TOML schema, concurrency and inheritance.
[S3] OpenAI worktrees: `https://developers.openai.com/codex/app/worktrees`. Isolated Git worktree chats and branch setup.
[S4] OpenAI AGENTS.md: `https://developers.openai.com/codex/guides/agents-md`. Repository and nested instruction discovery.
[S5] Next.js Route Handlers: `https://nextjs.org/docs/app/getting-started/route-handlers`.
[S6] Better Auth passkeys: `https://better-auth.com/docs/plugins/passkey`.
[S7] Better Auth Email OTP: `https://better-auth.com/docs/plugins/email-otp`.
[S8] Better Auth PostgreSQL: `https://better-auth.com/docs/adapters/postgresql`.
[S9] PostgreSQL row security: `https://www.postgresql.org/docs/current/ddl-rowsecurity.html`. Default policies, table-owner and BYPASSRLS behavior.
[S10] pg-boss official project: `https://github.com/timgit/pg-boss`. PostgreSQL queue, transactions, retries, scheduled jobs and dead-letter support. Application idempotency is still required.
[S11] PostgreSQL numeric types: `https://www.postgresql.org/docs/current/datatype-numeric.html`.
[S12] OpenAI Structured Outputs: `https://platform.openai.com/docs/guides/structured-outputs`. Enforced output shapes do not establish semantic truth.

No legal, tax or provider-price commitment is made by this implementation pack. No external account has been connected or tested here.
