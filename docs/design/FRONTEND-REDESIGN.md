# FE-01 — approved frontend foundation

## Identity and boundary

Implementation branch `codex/frontend-redesign`, worktree `E:/Work/bm-frontend-redesign`.
Starting commit: `528ef053c2a835ab942fbc8da2b2fbb26404f7bd` (fetched origin/main,
merge of BM-027 UI #64, includes reporting privacy follow-up). Original checkout
remains at `493fff8720849bf3245ca4b00bde78d89f07ff8e`; owner walkthrough is separate.
No subagents, deployment, push, PR, merge, real delivery or BM-028 work.

## Approved visual direction

All five actual PNGs in `E:/Work/frontend-design-reference` were opened before
implementation: employee-home, manager-overview, owner-overview, weekly-calendar,
people-access. They show warm off-white surroundings, white surfaces, navy copy,
deep teal actions, fine gray borders, modest rounding and thin outline icons.
Desktop sidebars span roughly 230–304 source-image pixels and headers 74–86;
content gutters approximately 26–34, card gaps 16–24. Images differ in canvas
scale and branding, so CSS values below are deliberate inferred normalization.

Use a 240px desktop sidebar, 80px header, 32px desktop gutters, 16px phone gutters,
8/16/24/32 spacing rhythm, 8px control/card radii, system sans-serif typography,
navy #10243a, teal #075a68, muted #58677a, warm #f7f7f5 canvas and #e0e4e7 borders.
No font/network dependency; no added icon package. A small shared SVG outline
set provides navigation symbols, with text labels retaining meaning.
Actions are solid teal or white outlined secondary controls; statuses have text
and restrained tinted surfaces. Focus uses a high contrast teal outline.

Necessary differences: brand is always **Business Management**. No FuelHub,
Harbor brand, gas-only slogan, sample person/date/statistic or fabricated address.
FE-01 changes shared presentation, not dashboard composition, data hierarchy,
calendar layout or permission editor. Existing real source summaries remain.
Phone navigation uses a compact accessible menu with all authorized destinations;
the image's five-tab footer is deferred until FE-02's destination hierarchy exists.
No duplicate Locations/People/Workspace pages are created.

## Verified route inventory and proposed mapping

Source: actual `apps/web/app/**/page.tsx`, `business-shell.tsx`, each module's
server capabilities and clients at the starting identity. E/M/O/P/S below mean
employee/manager/owner/partner/scoped support; assignments and grants, not those
letters alone, decide business access. This is an inventory of implemented entry
points, not a claim that every backend feature or every role permutation is verified.

| Actual page | Existing capability and role scope | Proposed destination / migration |
|---|---|---|
| `/` | E personal work context; M/O/P independently scoped managed dashboards; S approved location scope. BM-025 closed source summaries, no payroll/financial aggregate. | Home (E); Overview (management); Scoped overview (S). Dashboard rearrangement FE-02/03/04. |
| `/operations` | E/M/O/P/S: exact-location operations grants; create/edit/cancel separate, employee occurrence coverage and correction windows; independent POS/PNC/Fuel/EBT/Lottery controls. | Transactions (E) / Operations; existing page retained. |
| `/my-entries` | Active business member's own manual, EBT and Lottery history/corrections; source ownership/deadlines remain server checked. S is not a business member. | My entries; management personal functions remain reachable here. |
| `/schedule` | Personal published assignments for members; team reads/build/publish/override/coverage separately gated; scoped S scheduling only if granted. | Schedule; future team/calendar layout FE-02/03. |
| `/workforce` | Members' own logs, employee-location history; team comparison needs operations + schedules, rates need employee_rates/payroll, exceptions separate. | My hours (E) / Workforce; future Team and Workforce & Pay retain this destination. |
| `/pay` | Own pay/advances for active members; management discovery, advance decisions and settlement require backend payroll/advance grants. S not offered personal pay. | My pay (E) / Pay; keep separate from hours to avoid losing existing actions. |
| `/pos` | Responsibility/upload/evidence/report/category capabilities independently checked; replace/review separate. | POS reports, retained while FE-02 transactions unify entry points. |
| `/reports` | M/O/P/S only when same location permits financial_reports view + operations view. Export additionally requires separate export authority. BM-027 source snapshots, legacy quarantine, exact PDF/XLSX/CSV/print. | Reports, FE-05 controls redesign. |
| `/settings` | About/settings read, operations manage_settings separately; immutable identity/calendar restrictions. S needs approved locations.settings. | Location settings; FE-03 later composition. |
| `/administration` | Existing enrollment, membership/assignment/grant setup, legal entities, creation, categories, PNC mapping, owner support invitations; action-specific checks. | Administration. People and Locations map to these existing workflows, not invented stand-alone routes; FE-04. |
| `/notifications` | Member inbox/preferences/push opt-in; private recipient filtering. S explicitly receives no business notification subscription. | Notifications in header and navigation; FE-05. |
| `/account/security` | Authenticated profile, passkeys and session sign-out; no business privilege inferred. | Account menu; sign-out remains on this real page. |
| `/platform` | Active platform administrator's technical health and support management, independently authenticated. | Distinct technical dashboard, retained outside business navigation. |
| `/pending` | Verified identity without business context; technical administrators may bootstrap approved support. | Existing welcome boundary. |
| `/sign-in` | OTP/passkey authentication; privileged operations still require passkey. | Existing auth entry. |
| `/enroll` | Controlled invited-email enrollment. | Existing invitation entry. |
| `/support-invitation/[invitationId]` | Token invitation flow with its existing checks. | Existing support entry. |

Employee personal destinations remain available when live location access is lost;
this does not reopen operational data. Management links are filtered using current
server grants at selected locations; the same location must satisfy combined report
requirements. All Managed never unions fields/actions across locations. Personal
functions do not require team Payroll authority. Partner uses management presentation
with grant filtering. S uses scoped labels, technical return path, prominent mode,
locations and expiry; SupportBoundary/SupportAuthority remain intact.

Tenant switching uses the existing authenticated membership list/session endpoint.
That API returns tenant IDs and roles, not business names: present identifiers
honestly instead of inventing names. Only offer a selector for multiple authorized
memberships and never to scoped support. Switching loads a fresh document, discarding
old protected client state; failure leaves current scope intact.

## Shared implementation contract

Incrementally migrate the existing `@bm/ui` shell/navigation/cards. Apply new tokens
to explicit shared classes, not universal button/table/layout selectors that change
module behavior. Preserve record detail panels, native form semantics, report table's
existing responsive labeled cards and print rules. Provide reusable button, input,
select, badge, form section, page/grid, detail and loading/empty/error/denied primitives
for subsequent stages; existing complex workflows retain their components.

Mobile menu has a named modal dialog, initial focus, Tab containment, background
inertness, Escape/backdrop close, focus restoration, scroll lock and resize cleanup.
Account is a disclosure with Escape/outside close. Icon-only controls have accessible
names; touch targets at least 44px. Reduced motion remains supported. Error/retry
presentation never changes capability state itself. Confirmed support denial/expiry
continues to fence delayed responses through the unmodified authority boundary.

## Existing / verification / planned

Existing source implementations are listed above. Genuine local browser checks must
establish role navigation, denial, menu/focus, 390/768/1280/1440 geometry, transaction
and report usability, and support expiry/transient/delayed response preservation.
These synthetic checks do not prove production integrations or all grant combinations.
One current source limit is explicit: `evidenceLocationActionAllowed` refuses the
standalone employee evidence-create path even with an accidental evidence grant.
POS navigation must not turn that grant into an upload capability. Employee POS
submission/responsibility behavior needs separate verification in FE-02; FE-01
does not repair or claim completion of that existing workflow.
No financial formulas, source records, API/event contracts, queues, migrations,
authentication, evidence projection or permissions may change for appearance.

Vacation requests, partial-day coverage requests, manager request approvals and a
location document library are planned backend work. Existing scheduling coverage
grants are distinct from an employee request/approval system. No fake submissions,
uploads or saves. Documents may appear only for management as disabled **Coming soon**
with accessible explanation. Leave and coverage concepts remain documentation only
in FE-01, secondary to actual workflows.

## Stages and acceptance

1. FE-01: tokens, shared foundation, shell and navigation. Baseline first; affected
   units, authenticated browsers, direct screenshot/reference comparison, lint,
   types, contracts, production build and full `corepack pnpm check`.
2. FE-02: employee Home, transactions/evidence/history, multi-location weekly
   calendar, hours/pay/advances/personal settings. Retain own correction path.
3. FE-03: attention-first manager overview, operations, team calendar/hours,
   authorized Pay and location settings. No physical attendance claims.
4. FE-04: all-location owner overview, Locations, People, collapsed invitations,
   person-centered assignments and grouped permissions/delegation.
5. FE-05: reports/exports, notifications, support and remaining consistency. Reconcile
   every actual route in this inventory; no action may disappear during migration.

Each stage requires independent QA and owner visual review. Subsequent stages are
documented only. See `docs/acceptance/FE-01.md` for actual evidence, failures and limits.
