# V1 completed modules UI handoff

Prepared: 2026-09-25

Task branch: `codex/v1-completed-modules-ui`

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
