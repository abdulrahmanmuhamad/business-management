# Route and form inventory (FX-00)

Baseline `3f80476`. One row per consequential form family. "State" is where unsent typed values live; "Persistence" is what survives
navigation/reload today; "Leave path" lists how the user can lose typed values. Writers and receipts are the server paths the form calls;
the server-side authorization of each path is the canonical one (route guard plus database function/RLS) and is not changed by this program.

Common baseline facts (apply to every row unless stated):

- Typed values live in React component state only. There is **no draft store** and **no leave guard** (`beforeunload` is not registered anywhere in `apps/web/app`).
- `apiSend` reuses the same `idempotency-key` for an identical method/path/body digest while the page lives (`uncertainCommands` Map), and drops it on 4xx/2xx. A reload loses it.
- After a successful send, `apiSend` raises `bm:saved-change` and the shared refresh signal (`announceChange`).
- Errors surface as `ApiRequestError(message, status)`; a transport failure surfaces as the raw `TypeError` from `fetch`.

| Form / flow | Route (page) | State and leave paths | Canonical writer (HTTP) | Idempotency identity | Receipt / confirmation | Current permission check (server) | Existing tests |
|---|---|---|---|---|---|---|---|
| Safe drops | `/operations?module=cash` | `OperationsClient` state; lost on module/day tab (`key` remount), location Apply, menu link, Back, reload | `POST /api/v1/locations/:id/operations/safe-drops` → database operations functions | `idempotency-key` header (`apiSend`) | Created record in response; list refresh | Live shift window or manager/owner `operations create` (`resolveLiveAccess`, RLS) | `safe-drops.spec.ts`, `fe03-safe-drop-refresh.spec.ts`, `daily-journey.spec.ts`, mg04 integration |
| Payouts (vendor/payroll/owner expense) | `/operations?module=cash` | as above; vendor invoice + optional photo upload in flight | `POST …/operations/payouts`, `…/pay-employee` | header key | Created record | Same as safe drops; payroll amount masking for employees | `payouts.spec.ts`, `bm013-http-payouts.spec.ts`, `bm014-http-payout-revisions.spec.ts` |
| Corrections / cancellations (own entries) | `/operations`, `/my-entries` | Dialog state; lost on close/navigation | `POST …/:plural/:id/corrections`, `…/cancellation` | header key | Revision in response | Author within 36 h of first server save, or authorized manager (`own-entry-policy.ts`) | `fe03-r1-work-edit.spec.ts`, `personal-entries-capabilities.spec.ts` |
| Lottery day | `/operations?module=lottery` | `LotteryDays` state; same leave paths | `…/lottery/day*` (`lottery-day-routes.ts`) | header key | Saved day in response | Lottery enabled + operations create/edit | `lottery-redesign.spec.ts` |
| Fuel ledger (opening, deliveries, closing, photos) | `/operations?module=fuel` | `FuelLedger` state; photos uploaded before save | `…/fuel-ledger/start`, `/day`, `/deliveries`, `/explanation` | header key | Saved ledger | Gas station only; operations create | `fuel-ledger.spec.ts`, `bm020-*` |
| EBT shift amounts | `/operations?module=ebt` | `EbtShifts` state | `…/ebt/:entry` | header key | Saved entry | Assigned shift or manager | `ebt-shifts.spec.ts` |
| POS report capture/review | `/operations?module=pos`, `/pos` | `PosReports` state; file selected then uploaded | `…/pos/docs`, `/docs/:id/review`, `/fix` | header key | Document id + review state | Report duty or manager | `pos-reports.spec.ts`, `pos-rescan.spec.ts`, `bm017-http-pos.spec.ts` |
| PNC receipt capture | `/operations?module=pnc` | `PncDays` state; evidence upload first | `…/evidence`, `…/pnc-receipts`, `/total`, `/send` | header key | Receipt id; D-42 capture survives logout | Report duty or manager; single configured PNC safe | `pnc-days.spec.ts`, `pnc-cursors.spec.ts` |
| Hours: own work, unscheduled work, force clock-out | `/workforce`, `/schedule` | Client state | `/api/v1/me/unscheduled-work`, `/unscheduled-work/:id/decision`, `…/clocked-in/:id/force` | header key | Record/decision | Own or manager `workforce` grants | `hours-redesign.spec.ts`, `clock-force.spec.ts`, `bm015-http-workforce.spec.ts` |
| Personal pay (read) | `/pay` (employee) | Read only; **mount-only read** | `GET /api/v1/me/pay-periods` | — | — | Own employee locations | `pay-redesign.spec.ts`, `my-pay-adds-up.test.ts` |
| Team pay: rate, schedule, record payment, advances | `/pay` (owner/manager) | `TeamPay` dialogs; payment needs photo upload | `/api/v1/pay/rate`, `/schedule`, `/record`, `/advances/decide`, `/advances/paid-back` | header key | Pay record (canonical pay/payout writer) | Owner/partner; manager with payroll grants (`managerPayAuthority`) | `pay-redesign.spec.ts`, `bm016-http-payroll.spec.ts`, `advance-decide-replay.spec.ts` |
| Own advances | `/pay` (employee) | `PayClient` state | `/api/v1/me/advances`, `/cancellation` | header key | Advance record | Self only; private | `bm016-http-payroll.spec.ts` |
| Cash movements (pickups, conversions, start balance, weekend settings) | `/cash` | `CashPage` state; tab in `localStorage` (`bm.cash.tab`, convenience only) | `/api/v1/cash/pickups`, `/conversions`, `/start`, `/weekend-settings`, `/movements/:id/undo` | **body `request_id`** (`requestIdFor`) plus header key | Saved cash receipt (migration 215) | `bm.cash_level` + manager-off setting | `cash-reconciliation.spec.ts`, `cash-settings` integration |
| Transfers between places | `/transfers` | `TransfersPage` state | `/api/v1/cash/transfers`, `/movements/:id/undo` | **body `request_id`** plus header key | Saved cash receipt | Per-endpoint eligible place rules (canonical) | `cash-reconciliation.spec.ts` |
| Location setup / access / PNC / cash settings / shift pattern / entry rules | `/administration` | Card state; **owner on All locations edits `locations[0]`** | `/api/v1/locations`, `/legal-entities`, `/location-assignments`, `/permission-grants`, `…/access-setup/operations-preset`, PNC/cash setup routes | header key | Updated configuration | Owner/partner; delegated manager setup grants | `manager-setup-access.spec.ts`, `fe01-partner-administration.spec.ts`, `v1-configuration-browser.spec.ts` |
| Operational settings, fuel setup, bank accounts | `/settings`, `/settings/fuel` | Client state | settings routes | header key | Updated configuration | Owner/partner or manager setting grants | `reporting-settings.spec.ts`, `v1-operations-admin-ux.spec.ts` |
| People (invite, membership, guests) | `/administration`, `/guests` | Client state; tenant-wide (no location dependency) | `/api/v1/memberships`, `/manager-invites`, `/enrollment-invitations`, guest routes | header key | Invitation/membership | Owner/partner | `controlled-user-enrollment.spec.ts`, `guest-employees.spec.ts`, `manager-promotion.spec.ts` |
| Schedules | `/schedule` | Builder state | schedule version create/publish | header key + expected version | Published version | Owner/manager scheduling grants | `scheduling.spec.ts`, `calendar-*.spec.ts` |
| Report filters / month close / reopen | `/reports` | Filter state in URL query | `/api/v1/months/*`, report routes | header key | Month copy/version | Owner/partner/accountant read | `months.spec.ts`, `month-reopen-boundaries.spec.ts`, `reporting*.spec.ts` |
| Business switch | shell account menu | Select value | `POST /api/v1/session/tenant` | — (session update) | Full-document reload | Active membership recheck | `fe01-shell.spec.ts`, `navigation.spec.ts` |
| Location Apply (shell) | shell | Select value | URL `?location=` | — | Navigation | Server re-resolves selection per request | `navigation.spec.ts` |

**Rows added 8 Dec 2026 (FX-06 closure; previously omitted editable subforms).** Every form registered by the shared
hook carries `data-kept-form="<kind>"` in the page (FX-06 final), so a page's kept forms can be listed in the browser. Protection for each is in `form-protection.md`
("FX-06 closure, per subform").

| Form / flow | Route (page) | State and leave paths | Canonical writer (HTTP) |
|---|---|---|---|
| Fuel table edits / month explanation (per product and month) | `/operations?module=fuel` | `ReconciliationScope` state, remounted per location + product + month | `…/fuel-ledger/table`, `/explanation` |
| Lottery scratch closings grid; pack add/replace/remove/fix dialogs | `/operations?module=lottery` | `LotteryScratch` `drafts` (unnamed inputs outside a form, before); `PackDialog` state | `…/lottery/:root/closings`, pack routes |
| Safe Drop / Payout cancellation reason; My entries cancellation reason | `/operations`, `/my-entries` | Dialog state | `…/cancellation` |
| Fuel invoice cost (supplier, number, due date, lines, note) | `/operations/invoice` | `InvoiceForm` state, remounted when the photo read changes | `PUT …/fuel-invoices/:record` |
| Clock: extra-time reason, change start, start earlier | `/workforce` (My hours), reminder | `ClockPanel` / `ExtraTimeAsk` state | `/api/v1/me/clock*`, `/me/unscheduled-work` |
| Shift pattern screen (rows, one-day staffing) | `/administration?view=modules&screen=pattern` | `ShiftPatternScreen` state | `PUT …/calendar-pattern`, `…/calendar-day-needs` |
| Guests: add, work days | `/guests` | `AddGuest`, `GuestDetail` state | `POST …/guests`, `PUT …/guests/:id/days` |
| Category rename, support invitation configuration, location assignment, presets | `/administration` | Card state | sales-categories PATCH, support-invitations, location-assignments, operations-preset |
| People dialog: membership, assignment, preset, grant | `/administration?view=people` | Dialog state | memberships, location-assignments, permission-grants, operations-preset |
| EBT / Lottery module proposal (checkbox + Save) | `/settings` | `ModuleSetting` state | `PUT …/ebt|lottery/settings` |
| Vendors form; documents folder name, rename, who can see | `/vendors`, `/documents` | Dialog/sheet state | `/api/v1/vendor-directory`, documents routes |
| Accountants invite / access; QuickBooks matching | `/accountants`, `/accountant/quickbooks` | Client state | `/api/v1/accountants*`, `/accountant/quickbooks/settings` |
| POS setup and fuel names; PNC safe setup | `/administration`, `/settings` | Card state | `PUT …/pos/setup*`, `PUT …/pnc-setup` |
| Schedule calendar spot panel | `/schedule` | `ShiftCalendar` state | `…/calendar-drafts`, `…/calendar-day-needs` |
| Month reopen dialog; owner reversal reason | `/reports`, landing | Dialog state | `/api/v1/months/reopen`, `/owner-confirmations/:id` |
| Display name; Report a problem | `/account/security`, shell | Client state / dialog | auth `updateUser`, `/api/v1/me/problem-reports` |

Navigation surfaces that can drop typed values: daily module/day tabs (`daily-workspace.tsx`), shell location Apply and business switch
(`app-shell-interactions.tsx`), sidebar/menu links (`business-shell.tsx`), `PageReturn` (`page-return.tsx`), browser Back/forward, reload, tab close.
