# V1 mobile frontend and release readiness audit

Prepared: 2026-09-25

Task boundary: audit and implementation plan only. No frontend, backend, migration,
contract, dependency, infrastructure, external account, deployment, push, PR, reset
or history rewrite was performed. No subagents were used.

## 2026-09-25 release-decision update

The follow-on implementation task supersedes the audit's proposed first-slice
deferral language for already implemented user-facing capabilities through
BM-017. Advances, repayments, allocations and POS submission are included in the
V1 UI completion target when backed by current APIs. Existing support-grant,
membership and permission workflows are included in restricted administration
interfaces. Contract-only or route-absent modules remain outside this frontend
scope: new PNC reconciliation, fuel, EBT, lottery, dashboard aggregation,
notifications, exports and technical-platform backends must not be fabricated
from schemas alone.

Implementation status and gaps for the current branch are now tracked in
`docs/engineering/V1-completed-modules-ui-handoff.md`.

## 1. Audited base and evidence sources

Starting verification:

- Worktree root: `D:/bm-v1-release-readiness`.
- Branch: `codex/bm-v1-release-readiness`.
- Initial source state: clean by `git status --short`.
- Required ancestor `505249968fea8660eb0aa54bb2b1a5599cb4b68b`: verified ancestor of `HEAD`.
- `git fetch origin`: completed after approval because this worktree's Git metadata
  writes through `D:/business-management/.git/worktrees/bm-v1-release-readiness`.
- Audited `HEAD`: `14869dca04c1e582a28a69aa9f26b4f48d9a6107`.
- Exact fetched `origin/main` / `origin/HEAD`: `14869dca04c1e582a28a69aa9f26b4f48d9a6107`.
- Merge base of `HEAD` and `origin/main`: `14869dca04c1e582a28a69aa9f26b4f48d9a6107`.
- Conclusion: `HEAD` matches the selected merged main at audit time.

Primary evidence inspected:

- Repository instructions and scope: `AGENTS.md`, `README.md`,
  `docs/01_SCOPE_AND_RULES.md`.
- Requirements, permissions, decisions, tickets, acceptance and completion:
  `docs/m0/01_REQUIREMENTS.md`, `02_PERMISSIONS.md`, `04_CONTRACTS.md`,
  `05_DECISIONS.md`, `06_TICKETS.md`, `07_ACCEPTANCE.md`, `10_COMPLETION.md`,
  `11_AMENDMENT.md`, plus `docs/05_ACCEPTANCE_TESTS.md` and
  `docs/06_DECISION_REGISTER.md`.
- Contracts: `packages/contracts/src/generated/openapi.json`,
  `schemas.json`, `events.json`, and the documentation copies under
  `docs/m0/contracts/`.
- Current API routes and libraries: `apps/web/app/api/v1/**/route.ts`,
  `apps/web/lib/*-api.ts`, `*-routes.ts`, `packages/database/src/*.ts`,
  migrations `001` through `044`.
- Existing frontend: `apps/web/app/page.tsx`, `sign-in`, `pending`,
  `account/security`, `app-shell-interactions.tsx`, `styles.css`,
  `packages/ui/src/index.tsx`.
- Handoffs and validation records: `docs/engineering/BM-005-foundation.md`,
  `BM-007-auth.md`, `BM-008-*`, `BM-009-*`, `BM-010-*`, `BM-011-*`,
  `BM-012-safe-drops-handoff.md`, `BM-013-*`, `BM-014-*`, `BM-015-*`,
  `BM-016-*`, `BM-017-*`, `MG-02`, `MG-03`, `MG-04`, and
  `BM-023-ui-shell-handoff.md`.
- Runbooks and release boundary documents: `docs/runbooks/development.md`,
  `docs/runbooks/ci-and-release.md`, `.github/workflows/quality.yml`,
  `.env.example`, `infra/env/*.example`, `compose.yaml`.
- Test inventory: `tests/unit`, `tests/integration`, `tests/e2e`.

Evidence classification used below:

- Implemented code means a current route/library/migration/export exists in this
  checkout.
- Reviewed evidence means the repository contains a handoff or acceptance record
  with concrete command results.
- Contract-only means generated OpenAPI/schema entries exist but no current route
  implementation was found.
- Frontend status is based on actual `apps/web/app` pages, not API readiness.

## 2. Readiness verdict

V1 is **not production ready** and is **not owner-demo ready as a usable business
operations product**. The repository now contains substantial authenticated backend
capability through BM-017 and a responsive authenticated shell through BM-023, but
ordinary users still cannot complete most business workflows from mobile screens.

The current visible frontend is limited to sign-in, pending state, account security,
welcome shell, role-aware navigation placeholders and location selection. The shell
explicitly labels operations, schedule, reports, workforce, documents and
administration as later milestones. Completed user-facing APIs therefore remain
mostly undiscoverable from the application UI.

Owner demo readiness becomes realistic after a first mobile slice implements one
complete persisted workflow using real APIs, not fixtures. Production readiness
requires that every included workflow has real authenticated UI, deployment
configuration, private evidence storage, worker/service ownership, monitoring,
restore proof, mobile acceptance and cross-role privacy gates.

## 3. Ticket and capability completion matrix

| Ticket / capability | Foundation status | API status | Frontend status | Existing validation evidence | Dependencies | Release inclusion proposal | Concrete remaining work | Source references |
|---|---|---|---|---|---|---|---|---|
| BM-005 Foundation | Implemented | Health/readiness and primitives exist | Not a business UI | BM-005 handoff/acceptance, migration/unit/integration evidence | None for local foundation | Include as base | Keep immutable migrations; no user screen | `packages/database/migrations/001-004*`, `docs/engineering/BM-005-foundation.md` |
| BM-006 Development/CI/release boundaries | Implemented local/CI definitions | Health/ready routes exist | None | BM-006 acceptance and runbooks | External hosted CI evidence and branch protection remain outside repo | Include as engineering gate, not product feature | Real hosted run, required-check configuration, production runbook completion | `docs/runbooks/development.md`, `ci-and-release.md`, `.github/workflows/quality.yml` |
| BM-007 Authentication/session/security | Implemented | Auth, session, `/me`, tenant/session routes exist | Sign-in and account security pages exist | Unit/integration/E2E auth evidence | Production auth/email/passkey configuration | Include | Onboarding/account setup screens beyond pending/unassigned still need release polish | `apps/web/app/sign-in`, `account/security`, `apps/web/app/api/auth`, `docs/engineering/BM-007-auth.md` |
| BM-008 Evidence upload/storage/worker | Implemented | Evidence intake, content upload, metadata, download routes exist | Missing business upload UI | Evidence/queue handoffs and tests | Production private object storage and worker configuration | Include where required by visible workflows | Mobile camera/file picker, progress, failed upload recovery, record-bound attachment flows | `apps/web/app/api/v1/evidence/**`, `locations/[locationId]/evidence`, `packages/integrations/src/evidence` |
| BM-009 Scheduling foundation | Implemented | Shift templates, schedules, publish, overrides, assignments, own schedule routes exist | Missing schedule editor/view | MG-03/BM-009 handoffs and schedule tests | BM-023 shell for navigation | Include for access/workforce dependencies; user-facing schedule screen needed | Mobile weekly own schedule, manager schedule/publish/override UI and selectors | `apps/web/app/api/v1/locations/[locationId]/schedules/**`, `me/schedule` |
| BM-010 Live access windows | Implemented | Enforced in backend policies | Only shell reflects authorized locations | Access-window integration/E2E evidence | Scheduling | Include as invisible authorization behavior | Explain denied/unavailable states in screens; session/access-change handling | `apps/web/lib/workforce-access.ts`, `tests/e2e/access-windows.spec.ts` |
| BM-011 Support grants | Implemented | Support grant request/approval/revoke and session support route exist | Shell support banner only; no restricted support console | BM-011 handoff/evidence | Auth and location About projection | Defer ordinary business release UI; include technical admin separately | Owner approval UI and platform technical support interface, not ordinary user screens | `apps/web/app/api/v1/support-grants/**`, `session/support-grant` |
| BM-012 Safe Drops | Implemented | Create/list/detail routes exist; correction/cancellation through BM-014 | Missing safe drop UI | Safe-drop handoff, integration and E2E API evidence | BM-010 live access, BM-023 shell | Include in initial usable release | Mobile Safe Drops card, category totals, selector/detail/history and correction/cancel flows | `apps/web/app/api/v1/locations/[locationId]/safe-drops/**`, `docs/engineering/BM-012-safe-drops-handoff.md` |
| BM-013 Payouts/vendors | Implemented | Payout/vendor create/list/detail routes exist | Missing payout/vendor UI | BM-013 handoffs and HTTP tests | BM-010, evidence for attachments | Include with payroll privacy guard | Mobile payout form, vendor selector/create, payroll subject selector, list/detail/history | `apps/web/app/api/v1/locations/[locationId]/payouts/**`, `vendors/**` |
| BM-014 Payout corrections/cancellations/revisions | Implemented | Payout corrections, cancellations, revision list routes exist | Missing correction/history UI | BM-014 application/foundation evidence | BM-013 | Include for any payout release | Detail revision history, version conflicts, reason visibility by projection | `payouts/[recordId]/corrections`, `cancellation`, `revisions` |
| BM-015 Timekeeping, employee-location, rates/paydays, unscheduled work | Implemented | 22 HTTP operations exist | Missing own time, manager review, rates/paydays UI | BM-015 app/foundation handoff; full check evidence | Scheduling/auth | Include core time/pay basics in initial release | Mobile own time log, correction, employee-location admin, review, rate/payday config screens | `apps/web/app/api/v1/me/time-logs/**`, `locations/[locationId]/time-logs/**`, `unscheduled-work/**` |
| BM-016 Own pay, advances, allocations, repayments | Implemented through migration 042/043 and 12 routes | Routes exist | Missing pay/advance/decision/allocation UI | BM-016 app/foundation handoff; full check evidence | BM-013/014/015 | Include own pay and basic private advance if users approve; allocation may be owner-only | Mobile own pay page, private advance request/status, owner decision, manager-created advance, manual repayment/reversal screens | `apps/web/app/api/v1/me/pay`, `advances/**`, `repayments/**` |
| BM-017 POS report and evidenced sales | Implemented through migration 044 and routes | Submit/read POS report, record evidenced sales | Missing POS upload/sales UI | BM-017 app/foundation handoffs; full check evidence | Evidence, scheduling responsibility | Include POS receipt/submission workflow | Mobile POS report upload/replace, sales fields, receipt/detail path | `apps/web/app/api/v1/locations/[locationId]/pos-reports/**`, `sales` |
| BM-018/BM-019 PNC reports/reconciliation | Contract-only in generated OpenAPI; no current route files found | No actual `pnc-*` route files in current app | Missing | Ticket definitions and acceptance only | Genuine PNC samples/machine mappings; Foundation MG-05/PNC work | Defer from first real release unless implemented before UI | Add backend first, then PNC upload/window/reconciliation UI | OpenAPI operations exist; absent under `apps/web/app/api/v1/locations/[locationId]/pnc-*` |
| BM-020/BM-022 Fuel, EBT, Lottery | Contract-only in generated OpenAPI; no current route files found | No actual fuel/EBT/lottery route files | Missing | Acceptance specs only | Domain/backend tickets | Defer unless backend implemented before release | Foundation/API then mobile daily card UIs | OpenAPI lists routes; route tree absent |
| BM-023 UI shell | Implemented | Uses current authenticated context and authorized locations | Implemented responsive shell | BM-023 handoff with browser evidence | BM-007/009 | Include | Extend shell with real module routes; avoid placeholder-only release | `apps/web/app/page.tsx`, `app-shell-interactions.tsx`, `packages/ui/src/index.tsx` |
| BM-024A/B Operational UI | Not started as code | Depends on existing and future APIs | Missing | Ticket plan only | BM-012 through BM-017, BM-023; BM-018+ for B | First implementation target should be BM-024A subdivision | Build real mobile workflows in bounded slices | `docs/m0/06_TICKETS.md`, `BM-023-ui-shell-handoff.md` |
| BM-025 Dashboards/settings/support UI/API | OpenAPI contract only for dashboards/audit; limited About route exists | About route exists; dashboard/report/audit routes absent | Missing | Ticket plan only | Aggregation contracts/indexes | Defer dashboards from first slice; include location About/settings where existing | Add API dependencies for dashboard/reporting before UI | `apps/web/app/api/v1/locations/[locationId]/about/route.ts`, generated OpenAPI |
| BM-026 Notifications | Contract-only | No notification routes found | Missing | Acceptance only | Notification infrastructure/transports | Defer from initial owner demo; production needs important events before go-live if in scope | Backend transports, preferences, inbox, fallback policy, UI | OpenAPI lists `/me/notifications`; route tree absent |
| BM-027 Reports/exports | Contract-only | No report route files found | Missing | Acceptance only | Reporting snapshots/export workers | Defer from owner demo; production if promised summaries/exports | Backend/API/export templates then mobile/desktop report UI | Generated OpenAPI only |
| BM-028 QA and BM-029/030 release | Not executed for candidate release | N/A | N/A | Test definitions/runbooks exist | Completed UI and production env choices | Required before production | Full quality, mobile browser, privacy, load, restore, owner UAT | `docs/m0/06_TICKETS.md`, `docs/m0/07_ACCEPTANCE.md` |

Proposed deferrals requiring user approval:

- PNC extraction/reconciliation, fuel, EBT, lottery, dashboards, notifications,
  exports and support console should be deferred from the first owner demo because
  current code evidence is contract-only or no usable UI exists.
- Production release cannot defer authentication/onboarding, privacy, evidence
  storage, backup/restore, monitoring or mobile acceptance for any included workflow.

User-visible consequence of deferrals: the first demo/release would support a
narrow daily operations path, not the complete P1 checklist. The UI must label
unavailable modules plainly and must not show fake dashboard/report/completion
states.

## 4. Screen-to-API matrix

### Already visible screens

| Screen/action | Role and permission | Route/navigation | Goal/action | Existing API | States and conflicts | Mobile notes | Coverage required |
|---|---|---|---|---|---|---|---|
| Sign in and session recovery | Unauthenticated user; auth provider policy | `/sign-in` | Sign in by supported auth methods | Better Auth route under `/api/auth/[...all]` plus `/api/v1/me` | Loading, invalid credentials/OTP/passkey, expired session, pending account | Single-column form, labelled fields, secure keyboard hints | Existing auth E2E plus mobile viewport |
| Pending/unassigned | Authenticated user without active membership | `/pending` | Explain no active workspace | `/api/v1/me`, policy context | Pending, revoked, no tenant | No business data shown | Auth/pending routing |
| Account security/sign out | Authenticated user | `/account/security` | Manage passkeys/sign out | Better Auth client/server helpers | Loading, unavailable provider, signed-out redirect | Touch targets already present | Existing account-security route tests plus phone |
| Home shell/location selection | Authenticated member/support | `/`, `?location=` | Select server-authorized context | Current context, `authorizedShellLocations`, `/me/locations` style capabilities | Empty, invalid request redirect, revoked location disappears | Drawer, native select, no horizontal scroll already covered by BM-023 | Keep BM-023 navigation E2E |

### First proposed implementation slice: BM-024A-1 operational entry

| Screen/action | Role and exact permission | Route/navigation entry | User goal/primary action | Existing API method/path | Request fields / response projection | Loading/empty/success/validation/denied/unavailable states | Conflict/retry behavior | Pagination/selectors | Evidence/photo | Mobile interaction | Coverage/test requirement |
|---|---|---|---|---|---|---|---|---|---|---|---|
| Location operations landing | Employee/manager/owner with selected authorized location; support only with approved scope | `/locations/[locationId]/operations` or query-context child route from shell | See available daily actions and recent own/location records | `GET /api/v1/me`, current location projection; for modules use list endpoints below | No mutation body; safe projection only | Loading skeleton, no live access, no records, permission changed, backend unavailable | Read retry only; no client authority | Needs selected location from shell and API-backed list links | None | Bottom action bar/cards with status chips | Browser role routing and denied states |
| Safe Drop create | Employee in live access or authorized manager/owner with operations create | Operations -> Safe Drops -> New | Record PNC Safe, Reg Safe or Liquid Cash amount/time | `POST /api/v1/locations/{locationId}/safe-drops` | Category, exact money string/minor units per contract, occurred_at/business date, idempotency key | Preserve input after validation; explicit denied/unavailable; success links to detail/list | Idempotent same-key replay; changed payload conflict; disable duplicate submit | Location selector from shell; no unbounded scan | Optional record-bound evidence may use evidence API when supported | Numeric money keyboard; large touch category buttons | E2E create, validation, replay/conflict, phone |
| Safe Drops list/detail/history entry | Same location read permission | Operations -> Safe Drops | Find records after closing success screen | `GET /api/v1/locations/{locationId}/safe-drops`, `GET .../{recordId}` | Query date/cursor/limit as implemented; projection with totals/details | Empty day USD zero, loading, stale cursor conflict, denied, unavailable | Bound snapshot conflict restarts list | Existing list supports pagination; UI must not page-scan for totals | Attachments shown only through authorized evidence links | Date picker, totals sticky summary, tappable rows | List pagination, detail, totals, mobile |
| Safe Drop correction/cancel | Original employee in own window or authorized manager/owner | Detail -> Correct/Cancel | Fix or cancel retained record | `POST .../safe-drops/{recordId}/corrections`; cancellation route if exposed | Expected version/current head, corrected exact fields, cancellation reason where required | Validation, deadline expired, denied, cancelled state, success revision | 409 stale version; same-key replay; one transition wins | Detail supplies record ID/version; no list scan | Correction evidence via evidence API if applicable | Confirmation sheet for cancellation | Conflict, deadline, audit/history checks |
| Payout create | Employee/manager/owner with payout create; payroll purpose privacy enforced | Operations -> Payouts -> New | Record vendor/payroll/owner expense cash/check payout | `POST /api/v1/locations/{locationId}/payouts` | Purpose, method, exact money, vendor ID or Other/invoice, payroll subject employee-location, check number if policy | Conditional validation, denied payroll subject, unavailable, success detail | Idempotency, exact conflict | Vendor list API and employee-location list API are required selectors | Invoice/receipt attachment via evidence API | Segmented purpose/method controls; conditional sections | Vendor/payroll privacy and form validation E2E |
| Vendor selector/create | Authorized payout/vendor scope | In payout form | Select/create permanent vendor | `GET/POST /api/v1/locations/{locationId}/vendors`, `GET .../{vendorId}` | Name, linked locations for create; list projection | Empty, duplicate conflict, inaccessible hidden | Same-key replay; duplicate state conflict | Existing vendor list supports cursor; no hidden count leak | None | Search/select sheet; create inline | Cursor privacy and duplicate tests |
| Payroll subject selector | Authorized payroll payout creator/viewer | In payout form | Pick employee-location, not user name | `GET /api/v1/locations/{locationId}/employee-locations` | Active employee-location projection only | Empty/configuration required/denied | Read retry only | Existing list route supplies stable IDs | None | Searchable employee selector | Cross-location/tenant denial |
| Payout list/detail/revisions | Location operations read; projection varies by payroll privacy | Operations -> Payouts | Find existing records and history | `GET .../payouts`, `GET .../{recordId}`, `GET .../revisions` | Cursor/date filters; detail/revision projection | Empty, restricted payroll stub, denied, cancelled | Cursor conflict restart; stale correction conflicts | Existing list/detail/revisions; no direct DB | Authorized evidence/download only | Row privacy labels; detail tabs | Projection privacy, mobile, revisions |
| Own time log create/list/correction | Employee self; manager routes separate | My work -> Time | Submit/view/correct own time | `POST/GET /api/v1/me/time-logs`, `POST .../{logId}/corrections` | Actual intervals, breaks, expected version | Missing schedule/configuration, pending, validation, deadline expired | Idempotent create/correct; stale conflict | Own list route exists | Correction evidence: `POST /me/entries/{entryId}/evidence` exists for own correction evidence | Time inputs, break editor, no physical attendance claims | Own time E2E at phone width |
| Manager time logs and review | Authorized workforce manager/owner | Workforce -> Time review | Create/correct employee logs and review unscheduled work | `GET/POST /locations/{locationId}/time-logs`, `POST .../{logId}/corrections`, `/unscheduled-work/**` | Employee-location ID, intervals, breaks, review decision/version | Empty, pending, denied, stale, re-review required | Expected version conflicts; replay | Employee-location and unscheduled-work list routes exist | Optional evidence later | Dense review list on mobile with filters | Manager review workflow |
| Own pay | Employee self | My pay | View earned/paid/due per employee-location | `GET /api/v1/me/pay` | Cursor/limit accepted; response is `OwnPayPage` items | Configuration required, no pay rows, denied, unavailable | Read retry | Existing own pay route; no combined total | None | Pay rows by location/payday; no aggregation | Privacy and exact-money display tests |
| Private advance request/status | Employee self | My pay -> Advances | Request/cancel/view own advance | `GET/POST /api/v1/me/advances`, `POST .../{advanceId}/cancellation` | Amount/date/employee_location_id/notes, expected version for cancel | Pending/approved/rejected/cancelled/paid/repaid distinctions | Idempotency; stale state conflict | Own employee-location selector route exists | None | Money keyboard; confirmation for cancel | Employee private/non-discovery E2E |
| Owner advance decision and repayments | Owner/authorized manager only as allowed | Workforce/Payroll -> Advances | Decide requests, record manual repayments/reversals | `GET /api/v1/advances`, `GET .../{advanceId}`, `POST .../decision`, `POST .../repayments`, `POST /repayments/{repaymentId}/reversal` | Expected version, decision, repayment amount/date/reason | Private manager non-discovery, stale, duplicate reversal | Expected version and idempotency conflicts | Authorized advances list/history routes exist | None | Clear state labels; do not imply automatic deductions | Privacy and manual repayment workflow |
| POS report submit/replace | Responsible POS shift or authorized override | Operations -> POS Report | Upload original POS report and sales values | `POST /api/v1/locations/{locationId}/pos-reports`, `GET .../{reportId}`, `POST .../sales` | Business date, shift assignment, evidence ID/version, replacement fields, sales exact money/category fields | Missing responsible assignment, clean evidence unavailable, replacement conflict | Idempotency; expected replaced version conflict; sales source dedup | Assignment selector required; existing location assignments route exists | Evidence intake/upload required; progress/retry | Camera/file upload, receipt status; never call reconciliation complete | Upload, replacement, sales replay E2E |

### Screens not ready until backend/API dependencies exist

| Proposed screen | Current state | Smallest additive dependency |
|---|---|---|
| PNC machine report upload and reconciliation | Contract-only; no current route files for `pnc-reports`, `pnc-windows`, `pnc-machines` | Add Foundation/API routes for machines, reports, windows, reconciliation runs, genuine sample validation |
| Fuel worksheet | Contract-only; no current route files | Implement fuel grades/tanks/day/contribution APIs and tests |
| EBT card | Contract-only; no current route files | Implement EBT day/contribution APIs and module enablement projection |
| Lottery card | Contract-only; no current route files | Implement lottery day/contribution APIs |
| Dashboards/completeness | Contract-only dashboard routes; no current route files | Add aggregation APIs that preserve independent states and no fake P&L |
| Reports/exports | Contract-only report routes; no current route files | Add report snapshot/export backend and private download authorization |
| Notifications | Contract-only notification routes; no current route files | Add notification storage/transports/preferences/inbox and permission routing |
| Platform technical dashboard | `platform/health` contract only in generated OpenAPI; no ordinary support UI | Add technical-only routes/UI separated from business screens |

## 5. Concrete missing dependencies

- No implemented frontend for Safe Drops, Payouts, own time logs, manager time logs,
  employee-location admin, own pay, advances, POS reports or evidenced sales.
- No current frontend route structure for real module pages beyond `/`,
  `/sign-in`, `/pending`, and `/account/security`.
- Selectors must be real API-backed controls: vendor list/detail, employee-location
  list, assignment list, evidence metadata/download, advance list/history and
  payout/safe-drop lists. The existing APIs appear to cover the first BM-024A
  slice; UI must verify projections during implementation.
- Contract-only generated OpenAPI entries for PNC, fuel, EBT, lottery, dashboards,
  reports, notifications, audit and technical platform routes must not be treated
  as implemented capabilities.
- Production storage, worker operation, domain/HTTPS, secrets management,
  monitoring/alerting, backup/restore proof and hosted CI/release approvals are
  not established by local tests or runbooks alone.

Forbidden shortcuts for these gaps:

- No client-side authority decisions.
- No handler SQL or direct browser/database access.
- No unbounded client pagination to infer totals.
- No mock data presented as saved business data.
- No hardcoded production users, locations, providers or financial identifiers.
- No report receipt label that implies reconciliation or operations completion.

## 6. Mobile UX and accessibility requirements

Use the existing shell and UI conventions from BM-023 as the base: responsive
sidebar/drawer, native select where appropriate, visible focus, no horizontal
scroll at 320px, semantic landmarks and server-authorized location context.

Requirements for every included workflow:

- Current location and role context visible on every business screen.
- Navigation is role-aware; employees do not see owner/support-only work queues.
- Primary action reachable in one thumb-friendly area on narrow phones.
- Form controls are labelled; validation messages are associated with fields and
  announced through status/error regions.
- Exact money inputs use decimal-friendly mobile keyboards, preserve string money
  values and reject exponent/unsafe-number coercion.
- Inputs persist after recoverable validation, stale-version and unavailable errors.
- Submit buttons protect against accidental double submission while retaining
  idempotency-key retry behavior.
- Consequential actions use confirmation with plain reasons: cancellation,
  correction after review, owner decision, repayment reversal, POS replacement.
- State labels are precise: saved, pending review, approved, rejected, paid,
  repaid, cancelled, unavailable, receipt received, reconciliation pending.
- Approved advance must not render as paid without recorded payment/allocation.
- Manual repayments must not imply automatic payroll deduction.
- Evidence/photo upload provides file type guidance, progress, retry, failure
  recovery and authorized post-upload detail/download.
- Session expiry and permission changes fail closed with a path back to sign-in or
  location selection; stale business data is not kept as authority.
- Desktop uses wider layouts over the same routes and state machines, not a
  separate behavioral implementation.
- Never use receipt, dashboard or report copy that implies final accounting,
  reconciliation, physical attendance or operational completion without the
  underlying implemented state.

Representative validation:

- Phone: 320x568 and 390x844.
- Tablet: 768x1024.
- Desktop: 1366x820 and one wide viewport.
- Keyboard: tab order, focus restoration after drawers/dialogs, escape/confirm
  behavior, screen-reader names for icon buttons.
- Browser workflows: sign-in, location selection, safe-drop create/list/detail,
  payout with vendor and payroll privacy, own time correction, own pay/advance,
  POS upload/replace, denied access after permission revoke.

## 7. Owner demo and production release gates

### A. Owner demo ready

Minimum gates:

- Synthetic accounts and data only; no production secrets or real financial data.
- Real authenticated APIs for every demonstrated action.
- At least one complete role-specific workflow from navigation to create/read/detail
  and correction/history where applicable.
- Clear visible disclosure of unavailable modules and simulated/synthetic data.
- Mobile browser acceptance on phone viewport and desktop smoke.
- No fake dashboards, fake reconciliations, fake POS extraction, fake reports or
  fabricated financial totals.
- Evidence upload demo uses local/private configured storage, labelled as local if
  not production durable.
- Reset/seed instructions documented so demo state is reproducible.

Current status: not owner-demo ready for operations because the UI shell has no
usable business workflows yet.

### B. Production ready

Minimum gates:

- Every included workflow has mobile and desktop UI using real authenticated APIs.
- Real onboarding, sign-in, session recovery, tenant/location selection and
  permission administration are usable.
- Required production configuration owners are assigned: web, database, private
  object storage, worker, auth/email, domain/TLS, backups, monitoring.
- Secrets are managed outside source; production `.env` values are not committed.
- Private evidence storage has access control, retention, restore and operational
  ownership.
- Workers are deployed with health/readiness, retry visibility and alerting.
- Monitoring produces actionable alerts for web readiness, worker backlog/failure,
  DB/storage errors, auth/email failures and backup/restore failures.
- Backup and restore are tested against the repository recovery requirements,
  including DB plus original protected objects at a common recovery point.
- Migrations, rollback/restore-forward procedure and production smoke checks are
  documented and rehearsed.
- Cross-tenant/location/role privacy tests pass for all included workflows.
- Full repository quality gate passes on the selected candidate.
- Mobile browser acceptance includes actual screenshots/traces and failures.
- Owner acceptance, deployment approval and production smoke tests occur after
  environment-specific configuration is supplied.

Current status: not production ready.

User-supplied decisions/accounts needed before production:

- Hosting/provider and domain/TLS ownership.
- Production database and private object storage accounts.
- Auth/email/passkey provider configuration and sender identity.
- Production worker/runtime environment and alert recipients.
- Backup retention/cost choices and restore target acceptance.
- Initial real tenant/legal entity/location names, time zones, currency, owner
  accounts, managers, employees, schedules, rates, paydays, vendor seeds and
  evidence retention policy.
- Whether the first real release includes advances/repayments and POS report
  submission, or limits to safe drops/payouts/timekeeping first.

These choices do not block this audit, but they block production reliance.

## 8. Ordered bounded implementation plan

Use existing ticket IDs where possible and subdivide BM-024A rather than creating
a single large frontend change.

| Order | Slice | Included screens/actions | Dependencies | Allowed file areas | Acceptance criteria | Focused validation | Full gate / QA | Usable workflow? |
|---:|---|---|---|---|---|---|---|---|
| 1 | BM-024A-1 Operations records UI | Location operations landing; Safe Drops create/list/detail/correct/cancel; Payout create/list/detail/vendor selector/payroll subject/revisions | BM-012, BM-013, BM-014, BM-015 employee-location selector, BM-023 | `apps/web/app/**` module routes/components, `packages/ui/**` if generic, tests/e2e, unit UI helpers | Employee/manager/owner can record and later find safe drops and payouts on phone; payroll privacy preserved | Focused E2E for safe drop and payout journey at 390px/desktop; unit form parsers | `pnpm check`; independent QA of mobile/privacy | Yes |
| 2 | BM-024A-2 Timekeeping UI | Own time log/list/correction; manager time log creation/correction; unscheduled-work submit/review | BM-015 and slice 1 navigation patterns | Workforce/time routes/components; tests | Employee and manager can handle time and exceptions without physical attendance claims | Focused E2E own + manager review | Full gate and QA | Yes |
| 3 | BM-024A-3 Pay and advances UI | Own pay; private advance request/cancel/status; owner decision; manager-created advance; repayment/reversal if included | BM-016 | Pay/advance routes/components; tests | Own pay separated by employee-location; private requests hidden from managers; manual repayment language correct | Focused E2E privacy + repayment | Full gate and QA | Yes |
| 4 | BM-024B-1 POS report UI | POS evidence upload, submit/read/replace, evidenced sales create | BM-017, BM-008, BM-009 assignment selectors | POS routes/components; tests | Responsible shift/override can submit and replace report; receipt is not reconciliation | Focused E2E upload/replacement/idempotency | Full gate and QA | Yes |
| 5 | Backend dependency slice for PNC/fuel/EBT/lottery | Foundation/API for selected deferred module | User approval to expand release; genuine samples where needed | Owning backend scopes only | Real APIs exist before UI | Integration/API tests | Full gate/QA | No UI until next |
| 6 | BM-024B-2 Remaining daily cards | PNC/fuel/EBT/lottery UI only for implemented backends | Slice 5 per module | UI routes/components; tests | No contract-only screens; missing modules remain labelled unavailable | Module E2E | Full gate/QA | Yes per module |
| 7 | BM-025/BM-027 operational dashboards/reports | Dashboards, summaries, exports | Backend aggregation/reporting routes first | Lead/API then UI | Independent states preserved; no P&L/balance sheet claims | Report/dashboard E2E | Full gate/QA | Yes after backend |
| 8 | BM-026 notifications | Inbox/preferences/push/email fallback | Notification backend/transports | Backend/UI/test scopes | Permission-aware important events | Notification integration/E2E | Full gate/QA | Yes |
| 9 | BM-028/029/030 release | Independent QA, restore, UAT, release runbooks | Completed included workflows and production decisions | Tests/docs/infra only | Full quality, restore, mobile, owner acceptance | Complete repository gates | Lead/QA/owner approval | Production candidate |

## 9. Complete first implementation brief

Task ID: **BM-024A-1 — Mobile operations records UI**

Goal: deliver the first actually usable mobile workflow on top of completed
backends: Safe Drops and Payouts from role-aware navigation through create,
list/detail, correction/cancellation where allowed, vendor selection and payroll
privacy.

Included screens/actions:

- Add real Operations navigation target from the BM-023 shell for authorized
  selected locations.
- Location operations landing with Safe Drops and Payouts sections.
- Safe Drop create form with PNC Safe / Reg Safe / Liquid Cash, exact-money input,
  occurrence/business-date controls if required by API, submit protection, success
  link to detail and list.
- Safe Drops list/detail with totals from API, empty day state, pagination, record
  detail and correction/cancellation entry points.
- Payout create form with Cash/Check, Vendor/Payroll/Owner Expense, conditional
  vendor invoice/vendor/Other fields, payroll subject employee-location selector,
  exact money and evidence entry point if supported.
- Vendor selector and create flow using permanent-vendor APIs.
- Payout list/detail/revisions with projection-aware payroll privacy and
  cancellation/correction entry points.

Dependencies:

- Current BM-012/BM-013/BM-014 route implementations.
- BM-015 `employee-locations` list for payroll subject selection.
- Existing evidence APIs may be integrated for attachments; if attachment UX
  proves too large, the first slice may create payout/safe-drop records without
  attachment upload only if the API contract permits it and the UI does not imply
  evidence was attached.

Allowed file areas:

- `apps/web/app/**` for business module pages/components.
- `apps/web/lib/**` only for UI fetch adapters/parsers that call existing routes;
  no handler SQL.
- `packages/ui/**` for reusable presentational controls only.
- `tests/unit/**` for parser/helper tests.
- `tests/e2e/**` for browser workflows.
- `docs/engineering/BM-024A-1-operations-ui-handoff.md`.

Protected boundaries:

- No database migrations, generated contracts, backend route behavior, auth/session
  changes, worker/infrastructure changes or dependency additions unless a concrete
  blocker is documented and separately approved.
- No direct database access from frontend loaders/components.
- No fake dashboard totals, report completion or reconciliation labels.

Acceptance criteria:

- On a 390px phone viewport, an authorized employee/manager can create a Safe Drop,
  see it in the list, open detail, and perform an allowed correction or receive the
  correct denial/expired state.
- On phone and desktop, an authorized actor can create a Vendor payout with invoice
  and find it afterward.
- Payroll payout creation uses employee-location IDs from an API selector and
  preserves the existing restricted/full/creator projection rules.
- Forms preserve input after recoverable validation and disable accidental duplicate
  submission while allowing safe idempotent retry.
- Cursor/page navigation does not infer hidden counts or scan unbounded pages.
- Session expiry, permission revocation and backend unavailable states are visible
  and fail closed.
- No horizontal scroll at 320px; all controls have labels, focus and error text.

Focused validation:

- Unit tests for form parsing, exact money string handling, conditional payout
  validation mapping and any cursor/filter helpers.
- E2E tests for Safe Drop journey, Vendor payout journey, Payroll privacy
  projection, stale/conflict response, denied access and mobile layout.
- Browser screenshot/trace review at 390x844 and 1366x820; 320x568 overflow check.

Full quality gate:

- `pnpm lint`
- `pnpm typecheck`
- `pnpm contracts:check`
- focused unit/E2E tests
- `pnpm check`
- `git diff --check`

Independent QA scope:

- Cross-role employee/manager/owner/support checks.
- Cross-tenant/location nondisclosure.
- Payroll privacy payload review.
- Mobile keyboard/focus/error review.
- Confirm no backend or contract drift outside authorized scope.

Rollback impact:

- UI-only rollback: remove module pages/components/tests/handoff. Existing database
  records created in test/demo environments remain ordinary business records; no
  schema rollback.

## 10. Open decisions and environment requirements

Open product/release decisions:

- Approve the proposed initial deferral of PNC, fuel, EBT, lottery, dashboards,
  reports, notifications and support console from the first usable UI slice.
- Choose whether advances/repayments are part of the first real release or remain
  owner-demo only until payroll operations are comfortable.
- Decide whether POS report submission belongs in the first owner demo after
  Safe Drops/Payouts/Timekeeping, or in a later daily-card demo.
- Supply real initial location/entity/user/rate/payday/schedule data before any
  production-like UAT.

Environment requirements before production:

- Production web/runtime, worker and database environments.
- Private object storage with backup/restore.
- Auth/email provider configuration.
- Domain and HTTPS.
- Secret management outside source.
- Monitoring, alerting and incident ownership.
- Backup and restore drill evidence meeting accepted targets.
- Hosted CI/branch protection and human release approval.

## 11. Commands executed for this audit

- `Get-Content` for the pasted task, repository instructions and scope documents.
- `git status --short`
- `git rev-parse --show-toplevel`
- `git branch --show-current`
- `git rev-parse HEAD`
- `git merge-base --is-ancestor 505249968fea8660eb0aa54bb2b1a5599cb4b68b HEAD`
- `git fetch origin` after approval
- `git rev-parse origin/main`
- `git merge-base HEAD origin/main`
- `git log --oneline --decorate -5`
- `rg --files` over docs, apps, packages, infra, scripts and tests.
- `Get-Content` for package/runbook/handoff/frontend files.
- Read-only OpenAPI extraction with Node to list generated operations.
- Route inventory with `Get-ChildItem -Recurse apps/web/app/api/v1 -Filter route.ts`.

No local database, browser, dev server, test suite, package install or production
probe was run. Source inspection was sufficient for the planning question because
the missing business frontend routes are directly visible in the current tree.

## V1 configuration acceptance addendum

| Workflow | Desktop/mobile surface | Foundation boundary | Release state |
|---|---|---|---|
| Sales category catalogue | Administration create, rename, activate/deactivate, per-location availability and history | Migration 049 versioned catalogue and exported configuration commands | Implemented; authenticated browser QA required before merge |
| Effective rate policy | Workforce readable V1 policy summary; no UUID or formula input | Immutable `v1_hourly_earnings` registry entry and automatic selector | Implemented without changing historical rate references |
| Workweek grouping | No unfinished selector; payday remains usable | Existing nullable field preserved and submitted as null | Explicitly deferred from V1 |
| Support bootstrap | Owner exact-email lookup, location selection, copy link, revoke; administrator redeem and activate | Hashed 24-hour invitation, canonical request, existing approval, exported activation | Implemented; no email delivery or directory exposure |

Migration 049 requires no external service, credential, or message-provider
configuration. Production release still requires lead/QA approval and the existing
environment, backup, authentication, and monitoring gates above.
