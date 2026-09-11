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
