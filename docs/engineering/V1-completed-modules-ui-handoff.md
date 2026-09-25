# V1 completed modules UI handoff

Prepared: 2026-09-25

Task branch: `codex/v1-completed-modules-ui`

## Continuation checkpoint: corrected register and browser evidence

Continuation start: `03f2ecc864598bbfede43072859c2ef75ee87976` (clean worktree, preserved).

The first checkpoint's changed-file inventory was incomplete. Git shows
`tests/unit/ui-shell.test.ts` in commit `03f2ecc` with 8 additions and 5 deletions;
the handoff list omitted it. The current register uses Git inventory, not the old
manual list.

Classification used below:

- **A — existing API, frontend incomplete:** payout revisions/correction/cancel,
  workforce correction/review/cancel, schedule override, advance cancel/detail,
  repayment history/reversal, allocation and support-session activation all have
  routes. Their UI mechanics are now implemented where an authoritative selected
  record supplies IDs and versions, but browser hydration is blocked as described
  under B.
- **B — confirmed API dependency:** authorized discovery is absent for PNC
  machines, POS reports/categories, tenant people/memberships/permission grants,
  support administrators/grants, calculation policies, and manager-visible pay
  periods. Several read routes also require an `Origin` header on same-origin GET;
  normal browsers omit that header and JavaScript cannot set it.
- **C — unsupported capability previously assumed:** Safe Drop correction and
  cancellation are not approved BM-012 routes. Current support is create/list/detail;
  no endpoint should be invented.
- **D — implemented UI without complete workflow evidence:** all six module pages
  render responsively, but mutation journeys cannot be called independently QA-ready
  until the browser-readable projections in B work and seeded record journeys pass.

### Continuation capability matrix

| Capability | Screen | Current API | Frontend state | Browser evidence |
|---|---|---|---|---|
| Safe Drop create/list/detail/evidence | `/operations` | safe-drop collection/detail; evidence intake/content | Readable detail and exact money implemented; PNC disabled; no unsupported edit/cancel | Rendered at 4 viewports; GET hydration blocked by Origin guard |
| Payout create/detail/correct/cancel/history/evidence | `/operations` | payout collection/detail/corrections/cancellation/revisions | Selected-record flow, current-version commands, conditional vendor/check fields, readable history | Rendered; live list/detail blocked by Origin guard |
| Schedule template/draft/publish/override | `/schedule` | templates, schedules, publish, override, assignments | Override added; no raw template ID; manager employee identity remains non-human-readable | Rendered; reads blocked by Origin guard |
| Time logs and breaks | `/workforce` | own/location create/list/corrections | Optional break capture and selected-record correction added | Rendered; reads blocked by Origin guard |
| Unscheduled work | `/workforce` | own/review list/detail/correct/cancel/decision | Selected-record detail, correction, employee cancellation and manager decision added | Rendered; reads blocked by Origin guard |
| Employee-location and payday | `/workforce` | list/create/update, payday command | Update and payday forms use selected versions; create and manager selection await identity discovery | Rendered; reads blocked by Origin guard |
| Advances and repayments | `/pay` | own/authorized list/detail/decision/cancel; repayment GET/POST/reversal | Detail, own cancellation, history and once-only reversal added; no raw ID/version inputs | Rendered; reads blocked by Origin guard |
| Payment allocation | `/pay` | pay-allocation command plus payout/own-pay/advance projections | Uses payroll payout event/version and current projected targets; broader employee pay-period discovery remains missing | Rendered; reads blocked by Origin guard |
| POS report and sales | `/pos` | submit/exact detail/sales; evidence | Session-current replacement and readable detail; raw report/evidence IDs removed; gross/void supported | Rendered; report/category discovery missing |
| Membership, permission and support | `/administration` | command routes including support-session activation | Raw-ID forms removed; precise unavailable states shown | Rendered at 4 viewports |

### Browser execution

The tracked Playwright test `implemented module pages render without overflow across
release viewports` authenticated a synthetic primary owner against migrated local
PostgreSQL and the current production build. It visited Operations, Schedule,
Workforce, Pay, POS and Administration at 320x568, 390x844, 768x1024 and
1366x820, asserted no page-level horizontal overflow, and captured 24 full-page
screenshots under the ignored Playwright `test-results` output. This is browser
emulation, not real-device testing.

Visual inspection found no clipped controls or incoherent overlap. It did expose
the browser GET failure banners on Operations, Schedule, Workforce and Pay. Those
are functional blockers, not cosmetic findings and are not hidden by the UI.

### Minimal additive dependency briefs

1. **Browser-readable GET guard.** User workflow: every hydrated list/detail page.
   Missing capability: a same-origin read guard compatible with browser GET
   semantics. Nearby APIs work in HTTP tests only because tests manually send
   `Origin`. Repair the shared read guard or read routes without weakening session,
   tenant, support-grant, location, privacy or cursor enforcement. Accept browser
   GETs carrying normal same-origin Fetch Metadata, reject cross-site requests,
   and add browser tests proving list/detail, authority loss and location switching.
2. **PNC machine discovery.** User workflow: record a PNC Safe drop. Add a bounded,
   location-filtered active-machine projection returning stable ID and human label.
   Existing Safe Drop create accepts a machine ID but cannot discover one. Conceal
   foreign/inactive machines and test cursor authority changes. Do not add PNC
   reconciliation.
3. **POS report and category discovery.** User workflow: reopen/replace a report and
   enter contracted categories. Exact-ID detail and sales submit cannot discover
   records or configured categories. Add bounded location/date/status report search
   and active category projection; preserve responsibility, evidence, version and
   tenant filters. Test replacement conflict, missing report and cross-tenant concealment.
4. **People and workforce policy discovery.** User workflow: identify employees,
   create/update employee-location records, schedule, configure rate/payday, and
   allocate another employee's pay period. Add bounded tenant/location people and
   membership projection with display name, active role, employee-location ID/version;
   add authorized calculation-policy and pay-period projections. Existing command
   routes and identifier-only employee-location rows do not suffice. Payroll fields
   remain owner/authorized-manager private.
5. **Administration and support discovery.** User workflow: membership/assignment/
   permission administration and support request/approval/revoke/activation. Add
   bounded user/member/grant/platform-administrator and addressed support-grant
   projections with status, scope, expiry and version. Existing commands and
   `/session/support-grant` cannot supply safe selectors. Enforce tenant isolation,
   protected-primary-owner rules, addressed-admin privacy, grant expiry/revocation,
   and cursor authority changes.

Current verdict: **UI PARTIAL — CONFIRMED DEPENDENCIES REMAIN**.

### Continuation validation record

- Isolated native PostgreSQL 18.6 started on `127.0.0.1:55439` after the
  documented default `55432` was found occupied. Development and test databases
  applied migrations 001–044; the normal check replay reported all 44 unchanged.
- Focused final checks: typecheck pass; lint pass; contracts pass; build pass;
  unit 30 files / 448 tests pass; integration 29 files / 571 tests pass;
  `git diff --check` pass.
- Focused module browser matrix: 1 test pass, 24 screenshots inspected. The first
  normal `pnpm check` reached E2E with 59/61 passing; two focus-contrast assertions
  failed after the new global ring used a light color on white. The ring was
  corrected through the existing `--focus-ring` variable without changing tests.
  Both focused failures then passed 2/2 and the final full E2E suite passed 61/61.
- The normal `pnpm check` itself is recorded as failed because of those initial two
  E2E results; its environment, lint, typecheck, contracts, unit, integration and
  build stages passed. No retry count or timeout was changed.
- Protected diff from original base for `packages/database/migrations`,
  `apps/web/app/api`, and `packages/contracts/src/generated`: empty. No schema,
  API route, generated contract, event, external account or deployment changed.

Base verified:

- Worktree root: `D:\bm-v1-completed-modules-ui`.
- HEAD at start: `14869dca04c1e582a28a69aa9f26b4f48d9a6107`.
- Required ancestor `505249968fea8660eb0aa54bb2b1a5599cb4b68b`: verified ancestor.
- `git fetch origin`: completed after sandbox escalation; `origin/main` remained `14869dca04c1e582a28a69aa9f26b4f48d9a6107`.
- Expected uncommitted input: `docs/engineering/V1-mobile-frontend-and-release-readiness.md`.

## Coverage register

| Capability | API / interface | Permitted user | Screen and action | Record discovery | States implemented | Status | Browser evidence |
|---|---|---|---|---|---|---|---|
| BM-023 shell/auth | `/`, `/sign-in`, `/pending`, `/account/security`, `/api/v1/me` | Authenticated users by server policy | Shared shell with location switcher, support banner, account security | Authorized location cards and top-bar switcher | Pending, support active, no locations, selected location | Implemented | Not run in browser in this pass |
| BM-009 own schedule | `GET /api/v1/me/schedule` | Active member | `/schedule` own schedule list | API-backed paged list | Empty, unavailable/error | Implemented | Not run |
| BM-009 manager schedule | Shift template, draft, publish and assignments APIs | Authorized owner/manager | `/schedule` create template, create draft, publish current draft, list assignments | Employee-location list supplies subject membership; assignment list supplies published shifts | Loading/error/success; no physical attendance copy | Implemented basic path | Not run |
| BM-009 override | `POST /schedules/{id}/overrides` | Authorized manager/owner | Not exposed as a polished form | Assignment list exists | Missing UI action | Gap | Not run |
| BM-010 live access denial | Existing backend enforcement | All roles | Module screens surface 401/403/404 API messages | Server-selected location only | Error message, no client authority | Implemented as error handling | Not run |
| BM-008 evidence | `/locations/{id}/evidence`, `/evidence/{id}/content`, `/evidence/{id}` | Evidence create/view permission | `/pos` upload POS evidence, refresh evidence status | Current upload result; exact evidence metadata refresh | Upload queued, clean/unavailable/error | Implemented for POS evidence | Not run |
| BM-012 Safe Drops | `GET/POST /locations/{id}/safe-drops` | Operations view/create | `/operations` create Reg Safe/Liquid Cash and list totals/detail JSON | Date-filtered API list | Loading, empty, success, error, totals | Partial | Not run |
| BM-012 PNC Safe selector | Same create API requires `pnc_machine_id` | Operations create | `/operations` shows blocked PNC Safe message | No PNC machine discovery API found | Explicit blocked message | Dependency remains | Not run |
| BM-012 corrections/cancel/history | Backend routes not found for safe-drop correction/cancel in current route tree | Authorized actor | Not exposed | N/A | N/A | Dependency unclear/missing | Not run |
| BM-013 vendors | `GET/POST /locations/{id}/vendors` | Vendor/payout permission | `/operations` create vendor, select vendor in payout form | API-backed vendor list | Loading, empty, success, error | Implemented | Not run |
| BM-013 payouts | `GET/POST /locations/{id}/payouts` | Operations create/view, payroll privacy server-side | `/operations` create vendor/payroll/owner expense payout and list records | Date-filtered payout list; vendor and employee-location selectors | Success, error, restricted amount display | Implemented basic path | Not run |
| BM-014 payout corrections/cancel/revisions | `/payouts/{id}/corrections`, `/cancellation`, `/revisions` | Authorized actor | Not exposed as forms | Payout list/detail exists | Missing UI action | Gap | Not run |
| BM-015 own time logs | `/api/v1/me/time-logs` | Employee/own actor | `/workforce` submit own time, list own time | Own employee-location and assignment selectors | Success, empty, error | Implemented basic path | Not run |
| BM-015 manager time logs | `/locations/{id}/time-logs` | Authorized manager/owner | `/workforce` selected-employee time entry, location list | Employee-location and assignment selectors | Success, empty, error | Implemented basic path | Not run |
| BM-015 corrections | `/time-logs/{id}/corrections` | Authorized actor | Not exposed as a form | Existing time-log list | Missing UI action | Gap | Not run |
| BM-015 unscheduled work | Own/location/review unscheduled APIs | Employee, manager/owner | `/workforce` submit own and manager unscheduled work; queues list | Employee-location selector; own/review lists | Pending language, success/error | Implemented create/list; review decision missing | Not run |
| BM-015 employee-location admin | `/locations/{id}/employee-locations` | Authorized owner/manager | `/workforce` list selector; `/administration` assignment form | Employee-location list | Error/success | Partial; membership selector missing | Not run |
| BM-015 rates/paydays | `/rates`, `/paydays` | Authorized owner/manager | `/workforce` rate and payday forms | Employee-location selector | Success/error | Implemented basic path | Not run |
| BM-016 own pay | `GET /api/v1/me/pay` | Employee/own actor | `/pay` own pay list | Own pay API list | Empty/config required/error | Implemented list | Not run |
| BM-016 own advances | `/me/advances`, `/me/advances/{id}/cancellation` | Employee/own actor | `/pay` request own advance and list own advances | Employee-location selector, own advance list | Requested/approved/payment status displayed | Create/list implemented; cancellation gap | Not run |
| BM-016 advance queue/decisions | `/advances`, `/advances/{id}`, `/decision` | Authorized owner/manager | `/pay` queue list and decision form | Authorized advance list | Version/conflict error through backend | Implemented basic decision | Not run |
| BM-016 manager advances | `/locations/{id}/manager-advances` | Authorized owner/manager | `/pay` manager-recorded advance | Employee-location selector | Copy separates approved from paid | Implemented | Not run |
| BM-016 allocations | `/locations/{id}/pay-allocations` | Authorized owner/manager | Not exposed | Needs payment event selector | Missing UI action | Gap | Not run |
| BM-016 repayments/reversal | `/advances/{id}/repayments`, `/repayments/{id}/reversal` | Authorized owner/manager | `/pay` manual repayment form | Advance list; no repayment list/reversal form | Manual repayment language | Repayment implemented; reversal gap | Not run |
| BM-017 POS report | `/locations/{id}/pos-reports`, `/pos-reports/{id}` | Responsible assignment or override | `/pos` evidence upload, submit/replace report, exact-ID find | Assignment list and exact-ID getter | Receipt wording avoids reconciliation | Partial; no report list API | Not run |
| BM-017 evidenced sales | `/locations/{id}/sales` | Authorized POS/sales actor | `/pos` gross/void sales form | Current/exact-ID report plus evidence ID | Success/error; no reconciliation claim | Implemented basic path | Not run |
| BM-011 support grants | `/support-grants`, `/approval`, `/revoke`, `/session/support-grant` | Platform admin / owner approver | `/administration` request/approve/revoke forms; shell support banner | Exact IDs only | Success/error; no impersonation copy | Partial; list/search missing | Not run |
| Membership and permissions | `/memberships`, `/location-assignments`, `/permission-grants` | Owner/delegated admin | `/administration` forms | Exact IDs only | Success/error | Partial; user/member discovery missing | Not run |
| PNC/fuel/EBT/lottery/dashboards/reports/notifications | No current implemented route files found for these backend modules | N/A | No UI | N/A | N/A | Correctly not implemented here | N/A |

## Changed files

- `apps/web/lib/ui-shell.ts`
- `apps/web/app/app-shell-interactions.tsx`
- `apps/web/app/business-shell.tsx`
- `apps/web/app/page.tsx`
- `apps/web/app/styles.css`
- `apps/web/app/module-client-utils.ts`
- `apps/web/app/operations/page.tsx`
- `apps/web/app/operations/operations-client.tsx`
- `apps/web/app/schedule/page.tsx`
- `apps/web/app/schedule/schedule-client.tsx`
- `apps/web/app/workforce/page.tsx`
- `apps/web/app/workforce/workforce-client.tsx`
- `apps/web/app/pay/page.tsx`
- `apps/web/app/pay/pay-client.tsx`
- `apps/web/app/pos/page.tsx`
- `apps/web/app/pos/pos-client.tsx`
- `apps/web/app/administration/page.tsx`
- `apps/web/app/administration/administration-client.tsx`
- `docs/engineering/V1-mobile-frontend-and-release-readiness.md`
- `docs/engineering/V1-completed-modules-ui-handoff.md`
- `tests/unit/ui-shell.test.ts`

## Validation

- `git fetch origin`: pass after escalation for FETCH_HEAD write.
- `corepack pnpm typecheck`: initial run blocked by sandboxed registry access; rerun after escalation hydrated dependencies; final pass.
- `corepack pnpm lint`: pass.
- `corepack pnpm --filter @bm/web build`: failed before package build because workspace package outputs were absent.
- `corepack pnpm build`: failed without env because `BM_ENV` was intentionally unset.
- `corepack pnpm build` with synthetic development env from `.env.example`: pass; Better Auth logged expected schema-mismatch warnings because no local database migration was run for the build process.
- `corepack pnpm test:unit`: initial failure in `tests/unit/ui-shell.test.ts` because old BM-023 expectations still asserted placeholder navigation; updated for the current release decision; final pass, 29 files / 446 tests.
- `corepack pnpm contracts:check`: pass.
- `git diff --check`: pass; Git reported LF-to-CRLF working-copy warnings only.

Browser screenshots, real local authenticated API workflows, full `pnpm check`, migrations 001-044 verification and visual overflow checks were not completed in this pass.

## Remaining dependencies

- PNC Safe needs an authorized PNC machine discovery/list API before ordinary users can select the machine without raw IDs.
- POS report recovery needs a list/search API; exact-ID getter is not a complete discovery workflow.
- Safe Drop correction/cancellation routes were not found in the current route tree.
- Payout correction/cancellation/revision UI remains to be built on the existing routes.
- Time-log correction, unscheduled-work review decision/correction/cancel UI remains to be built.
- Pay allocation needs an API-backed payment-event/pay-period selector.
- Advance cancellation, repayment history and repayment reversal UI remain to be built.
- Membership/support/permission administration needs user, membership, grant and support-grant list/search selectors to be ordinary-user complete.

Verdict: **UI PARTIAL — SPECIFIC DEPENDENCIES REMAIN**.

## Browser read compatibility continuation

Task boundary: repair authenticated same-origin browser GET compatibility for
the implemented V1 modules. This continuation does not add selector APIs,
database behavior, contracts, CORS, or deployment configuration.

### Pre-fix browser reproduction

An authenticated Chromium page at `http://localhost:3100/workforce` issued
`GET /api/v1/locations/{locationId}/employee-locations` with no `Origin`
header and `Sec-Fetch-Site: same-origin`. The server returned HTTP 403 with
`{ code: "FORBIDDEN", request_id: string, message: "Request origin is not authorized." }`.
The rejecting boundary was `requireSameOrigin` in
`apps/web/lib/api-security.ts`, reached through the shared Workforce route
helper. The visible Workforce result was the same error banner with empty
selectors and record lists. The reproduction used the real production build,
an authenticated browser session, and isolated local PostgreSQL; no request
headers were injected.

Workforce, Payroll and POS reads each use a shared module route helper. Payout
revision history performs the same check directly. Mutation consumers continue
to use the original `requireSameOrigin` helper.

### Selected read policy

`requireSameOriginRead` accepts only GET/HEAD requests whose request URL
origin matches the configured `BETTER_AUTH_URL` origin. A present `Origin`
must match that configured origin. A present `Sec-Fetch-Site` must be exactly
`same-origin`; `same-site` is not accepted. When `Origin` is absent, an
exact `Sec-Fetch-Site: same-origin` is required. Requests missing both signals,
using `Origin: null`, naming a foreign origin, carrying cross-site or
contradictory metadata, targeting another origin, or using a mutation method
fail closed. Authentication, tenant/location policy, private projections,
rate limits, cursor scope, and no-store response behavior remain downstream
and unchanged. POST/PATCH/PUT/DELETE retain the original Origin requirement.

### Real browser acceptance

The tracked browser workflow uses persisted synthetic fixtures and real
authenticated owner, manager, and employee sessions. It verified:

- Operations hydration, payout creation, selected payout detail, and revision history.
- A published Schedule assignment visible to the authorized manager.
- Workforce review hydration and approval of persisted unscheduled work.
- Employee Own Pay hydration and an own advance request at a 390x844 viewport;
  manager-only payment and advance controls are absent.
- POS evidence upload, worker verification to `clean`, report submission,
  browser GET of the exact report through the shared POS read helper, and
  evidenced gross/void sales.
- Administration's intentional no-raw-ID dependency state.

The workflow rejects console errors, page errors, failed requests, and API
responses at or above 400. Desktop Operations/POS and phone Pay screenshots
were inspected after successful hydration. They contain persisted values and
no origin-error panels.

The empty-day payout snapshot path exposed an existing database foreign-key
failure before any payout exists. The acceptance fixture establishes a real
business day through the supported payout-create API before loading Operations;
no database/schema change was made in this frontend task.

### Continuation validation

- Focused unit/security run: 30 files, 449 tests passed.
- Focused browser same-origin regression: passed.
- The browser-shaped absent-Origin regression also proved unauthenticated 401
  and cross-tenant 404 envelopes without protected data.
- Focused persisted V1 browser workflow: passed.
- Normal `corepack pnpm check`: environment, lint, typecheck, contracts and
  unit passed; integration reported one transient immediate worker-readiness
  result (HTTP 503 instead of 200) and stopped the aggregate before build/E2E.
- Unmodified full integration rerun: 29 files, 571 tests passed.
- Full build: passed.
- Full E2E rerun: 63/63 passed, including the new browser workflow.
- Migrations 001-044 replayed unchanged. Database/domain source, dependencies,
  generated contracts, schemas and events are unchanged.
- The task-owned native PostgreSQL instance on `127.0.0.1:55439` was stopped;
  retained local test data remains under the worktree's ignored `.local` path.

The earlier aggregate history remains as recorded above: its first run failed
59/61 on focus contrast, followed by focused and E2E-only green runs. Neither
that historical E2E pass nor this continuation's post-failure build/E2E pass is
described as a green full aggregate.

### Remaining selector dependencies

- PNC Safe needs a tenant/location-scoped active machine projection with stable
  identifiers and human-readable labels.
- POS needs bounded location/date/status report discovery and active category
  configuration discovery; the exact-ID route is not user-facing discovery.
- Schedule, Workforce, and Pay need bounded people/membership,
  employee-location, calculation-policy, and pay-period projections for the
  remaining ordinary-user selectors.
- Administration/support needs bounded membership, assignment, permission,
  support-grant, and addressed platform-administrator discovery with scope,
  status, expiry, version, and cross-tenant concealment.
- Safe Drop correction/cancellation remains unsupported by the current route
  contract and was not fabricated.

Current verdict remains: **UI PARTIAL — CONFIRMED SELECTOR DEPENDENCIES REMAIN**.
