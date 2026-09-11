# Business Management — Codex implementation planning pack
Prepared: September 10, 2026
Status: PROPOSED IMPLEMENTATION PLAN — no application has been built by this pack.

The planning-pack text below is historical. The approved BM-005 runnable foundation
now has BM-006 [development/setup instructions](docs/runbooks/development.md) and
[CI/release boundaries](docs/runbooks/ci-and-release.md). See the
[BM-006 verification record](docs/acceptance/BM-006.md) for actual test evidence.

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
