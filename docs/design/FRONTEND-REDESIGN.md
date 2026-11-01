# FE-01 — approved frontend foundation

FE-04 working implementation and unresolved focused validation are recorded in
`docs/acceptance/FE-04.md`. FE-04 is uncommitted and has not passed browser or visual acceptance.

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

Each stage requires independent QA. The current owner direction schedules one
coordinated walkthrough after the employee, manager and owner stages; individual
employee pages do not require separate approval. See `docs/acceptance/FE-01.md`
and `docs/acceptance/FE-02.md` for actual evidence, failures and limits.

## FE-02 — employee page-completion contract

Starting identity `32b68f8ff59be75a0e91112f017d2645edd8716f`, existing branch and
worktree above. Employee-only CSS composes FE-01 surfaces and tokens. Shared form
rules apply to management without redesigning their dashboards or administration.
No SQL, backend calculations, API/event shapes, permissions or workers change.

| Existing route / page | Employee presentation and retained actions | Authoritative availability | Validation / remaining limitations |
|---|---|---|---|
| `/` Home | Published shifts across locations, three action slots, Monday–Sunday preview, source-backed tasks, recent own submissions, Hours/Pay links. Original date-filtered operational summaries remain under Operational source details. | `/me/schedule`, `/me/entries`, exact-location dashboard; no invented balance or hours metric. Cash uses current action grants. POS action follows existing evidence/report capabilities. | OTP, four widths, reference comparison and original shell regression. Missing POS upload permission yields a report/availability link, not a working upload claim. |
| `/operations?module=cash` Transactions | Desktop table/mobile labeled cards, status, author, exact amount or lock + Private, loaded-row search and Only my entries, separate pagination, detail/evidence/revisions, eligible correction and separate cancellation. | Existing location Safe Drop/payout APIs, current row projection, original deadlines and current server authority. | Payload/privacy/lifecycle/recovery tests; search explicitly covers loaded pages only. Author names are not invented when the authorized projection only identifies an ordinary member. |
| `/operations?module=cash#cash-entry` Safe Drop | Reg Safe / PNC Safe / Liquid Cash, explanation of cash retained outside safes, exact amount, location time, notes, saved row and history. | Server resolves single configured PNC identity. Evidence intake appears only with actual create capability. | All destinations and server readback; no PNC machine selector. Employee general evidence intake is unsupported; record-bound eligible own correction attachment remains available in My Entries. |
| `/operations?module=cash#new-payout` Payout | Vendor, Owner Expense, Employee payment; Cash/Check and vendor/Other conditional controls, invoice, notes, supported evidence. | Existing command omits inapplicable fields. Check number is optional in the implemented contract (80 chars); required invoice and vendor identity/Other uniqueness stay server-enforced. | Real persisted payloads for employee/manager/owner; zero rejected, huge amounts exact. Employee payment is disabled when authorized subject discovery is unavailable. Creation alone never grants private payroll reads. |
| `/my-entries` My Entries | Own manual entries first, original deadline/evidence/history, current/former location labels; retained Fuel, EBT and Lottery contributions follow. Record panels preserve separate server capabilities. | Existing `/me/*` self projections. Fuel changes use the existing record-scoped location command and current personal mutation capabilities. | Personal-history and former-location tests; no coworker former-location feed. Universal attachment is not claimed: eligible manual correction intake only. |
| `/schedule` My Schedule | Desktop time calendar, phone agenda, optional internally scrolling week, location name plus stable color, split/overlapping lanes, overnight continuation, local timezone labels, week navigation, detail disclosure, publication/change and temporary coverage context. | Full cursor traversal of own schedule; no team schedule permission needed. Superseded/revoked assignments are history only. | Calendar/date/DST units, authenticated multi-location widths, transient preservation and stale-success/denial fences. Time columns represent each shift's labeled local timezone. No physical attendance claim. |
| `/schedule` planned requests | Disabled Vacation (start date/day count) and partial-day coverage (date/start/end) sections, Coming soon and availability explanation. | Backend request/approval flow unavailable; no business records or commands. Existing temporary access grants remain distinct. | Disabled-control no-request proof. No fake saves, local records or approval states. |
| `/workforce` My Hours | Own planned/recorded comparison, exact durations/breaks/variance/review state; own time and unscheduled-work forms and correction paths retained. Personal relationship selector works after live assignment loss. | Existing weekly self endpoint and independently authorized detail; comparison never supplies private notes. Own shift selector reads full personal published schedule. | Existing workforce/privacy journeys plus employee widths. No new rates, pay calculation or work authorization. |
| `/pay` My Pay & Advances | Location-specific earned/payment-recorded/due, period/configuration state, payday, recorded payment references, own advances/decisions/repayment history and request/cancel. | Existing own-pay/advance endpoints; management discovery remains independently guarded. | Own-pay/advance journeys, missing configuration and revoked/current authority. Own pay currently supplies the current week and payment references/period total, not per-payment dates/amounts or a historical-period query. UI states this gap. |
| `/pos`, `/operations?module=pos` | Consistent employee surfaces around existing POS report/version/evidence, required Sales/Void inputs and saved readback. | Existing POS/evidence/sales capabilities; employee standalone evidence-create is denied by current backend. | Existing POS zero/exact/readback/recovery suites plus widths. FE-02 does not bypass the upload blocker or claim a completed employee upload integration. |
| `/operations?module=fuel` | Existing shared tank/grade worksheet and contribution history styled consistently; personal retained history also reachable in My Entries. | Gas only, live creation and retained-own mutation policies unchanged. | Existing Fuel local PostgreSQL/browser cases and new own-history presentation. No floating-point gallon arithmetic. |
| `/operations?module=ebt` | Enabled, authorized shift contributions and status; disabled state remains explicit. | Exact published assignment creation, assignment-based shared reads; EBT remains tender breakdown. | Existing enabled-shift, zero, privacy and recovery tests. No added sales. |
| `/operations?module=lottery` | Enabled authorized cells, per-row Actual−Registered, source/history/review controls retained. | Existing settings/current command capabilities, gas restrictions. | Existing Lottery enabled/zero/race/recovery suites; no fabricated aggregate discrepancy. |
| `/operations?module=pnc` | Existing upload/status, period and comparison boundaries on employee surfaces. | PNC windows independent of business date; upload follows existing authorized evidence/responsibility path. | Existing PNC suites and viewport entry points. No new review authority or working upload claim where capability is absent. |
| `/notifications` | Employee surface, real inbox/detail/read state, preferences and push opt-in retained. | Current recipient and preference APIs; no change to private notices or delivery. | Existing notifications/privacy journeys plus all widths. No real delivery in validation. |
| `/account/security` | FE-01 white/warm account surface, concise profile/passkey/session context. | Original profile/passkey/session controls unchanged. | Existing authentication/security journeys and four-width capture; no new auth contract. |

Conditional inputs unmount when irrelevant. Check and custom-name drafts are
explicitly cleared on method/vendor changes; payload construction independently
omits them. Record identity keys prevent another record's editable draft from
being reused while same-record conflict recovery retains the user's proposal.
No hidden field may block submission. Permanent vendor creation stays an explicit
separate command. Existing evidence links on correction remain intentional data.

Reselecting an unchanged payout purpose retains its valid vendor selection;
actual purpose changes clear inapplicable drafts. Home explicitly states when
no active location is available while retaining personal history/schedule/pay.
The personal Hours shift selector follows its own selected work location and
offers current published assignments only; changing work location resets that
picker while retaining entered notes/times. Options include the location name
and timezone. Browser-local entry time is explicitly distinguished from that
location's displayed shift time. Management form behavior is retained.
The generic Foundation consumer currently accepts only its internal counter test
event. Fuel's `operation.changed.v1` delivery to that consumer is quarantined;
FE-02 preserves this backend boundary and does not claim a completed delivery
integration. Validation retains/asserts those quarantine rows and proves normal
worker recovery through the existing canonical test command, without changing
worker logic or erasing queue history.

Transport errors retain last successful context and recoverable drafts. Confirmed
denial clears protected content/actions, and request generations fence old schedule,
entry, advance and workforce reads after changes/close/unmount. Server validation,
idempotency and stale-head checks remain authoritative. Desktop and phone screenshots
are synthetic evidence; they are not live business or production integration proof.

## FE-02 owner visual acceptance corrections

The owner's correction request supersedes the earlier Home POS fallback and
hamburger-only employee navigation described above. Employee mobile/tablet pages
now reserve a safe-area-aware fixed Home / Transactions / Schedule / My Pay / More
bar. More uses the existing focus-contained authorized menu. Account security joins
the employee shell. Management retains its existing navigation and presentation.

Home features the current/next shift with a link for additional shifts today,
three icon actions, and a separate compact weekly summary. Narrow summaries show
occupied days in a horizontal strip; empty weeks have one quiet message. Complete
week/agenda, exact endpoints, adjacent/overlap lanes and history remain in Schedule.
Source-backed tasks, own entries and concise Hours/Pay links follow the summary.

Upload POS always opens an explicit upload section. Where current server evidence
authority denies intake, the date/shift/file layout is shown disabled with a current
access explanation and zero upload/submit network actions. This does not replace
the separately authorized existing source upload workflow or grant employees its
capability. The existing vendor conditional implementation remains: permanent
vendor hides and clears Other, Other requires a name, and Cash omits Check number.
Both payload choices are verified against persisted local records without granting
vendor-directory management. See `docs/acceptance/FE-02-VISUAL.md` for the explicit
requirement/current/correction/evidence matrix, original preview diagnosis and
actual validation limits.

## FE-03 — manager workspace contract

Source reconciliation and actual gate evidence are recorded in
`docs/acceptance/FE-03.md`. FE-03 begins at local reconciliation merge
`85c57cdc15c5ea1566e2d4e4cd7d02b68416142b`, retaining both reviewed employee
visual commits and the separate accepted employee-removal commit `4bfb30b`.
Employee Home no longer includes Operational source details. Employees have no
permanent-vendor creation control or hint; payout Other still requires a name.

Manager presentation uses a scoped warm-neutral/navy/teal surface. Primary
navigation is Overview, Operations, Team, Reports (when authorized), Documents
(disabled Coming soon), Location Settings (when authorized), and My Workspace.
Authorized Administration remains available; owner/partner administration is
unchanged. Team provides Schedule, Hours & work review, and Team Pay & Advances
tabs. POS remains within Operations. Notifications remain in the header and
personal workspace. Mobile uses the existing focus-contained navigation drawer;
there is no crowded management bottom bar. This deliberately differs from the
employee's five-tab phone navigation.

Overview composes the existing dashboard projection: missing/incomplete/stale/
unavailable modules first; daily source status table; independent PNC comparison;
published shifts in location time, including overnight continuations. Schedule
pagination is fully traversed and snapshots must agree. Per-source authority
failures stay explicit. No inferred submission counts, attendance, profit,
cash-completeness count or report/drop totals absent from the source are shown.
Employee names unavailable in the schedule projection use explicit membership
identifiers; no names or job titles are invented. Operational drill-through links
retain exact location and business date. PNC keeps its independent window.

Operations reuses the existing exact-value forms, saved POS/Sales/Void readback,
PNC review/reconciliation, gas/optional modules, evidence and immutable revisions.
The permanent-vendor directory searches loaded authorized pages, retaining
pagination. Creation requires current Operations manage_settings with
operations.vendors at the location; transaction-create authority alone is
insufficient. Tenant-wide uniqueness and hidden-location visibility remain
server enforced. Existing-vendor/Other conditional payout fields remain shared.

Team schedule adds a Monday–Sunday employee-row calendar above supported
draft/publish/override/temporary-coverage controls. Phone layout is a team agenda.
Each day stacks readable shift disclosures instead of compressing short shifts
into duration-height boxes. Adjacent, overlapping, split and overnight shifts keep
their actual endpoints; continued shifts repeat on the next day. This employee-row
presentation is an inferred manager adaptation of the approved weekly concept,
not a claimed pixel-identical copy of the employee time-axis calendar. Existing
draft patterns require replacement drafts; no unsupported in-place save is added.
Holiday/employee coverage request reviews are secondary disabled Coming soon
controls, distinct from functional management temporary coverage.

My Workspace uses the existing self-service schedule, hours, Pay/advances, entries,
notifications and account routes/components. Manager team Hours and Pay suppress
their own-entry forms/lists and link to that personal destination. Team comparison
requires both current Operations and Schedule view; failure does not substitute
personal data into a team panel. Work review, rates and paydays retain their
separate server-derived capabilities. Actual grant changes remount protected
schedule/workforce/pay clients; location changes remount their scope. Request
generations fence delayed reads, transient errors retain recoverable state and
confirmed denial fences protected content/actions.

Team Pay exposes authorized period discovery, payment allocation targets and
approved advance/repayment history. Manager capabilities follow existing
Operations/payroll field authority without broadening the separate report Payroll
policy. Pending advances are absent from the current manager review projection;
the UI cannot offer request approval from that queue. There is no management
earned/paid/due detail endpoint or payment-allocation-history GET route. These
desired views are explicitly unavailable rather than calculated from discovery
labels or from another employee's self endpoint. Record payment opens the
supported payout workflow; no money transfer is implied. Owner/partner decision
flows remain intact. Reports retain their current authoritative frozen snapshots,
quarantine, distinct export right and PDF failure recovery. Location settings
retain editable/read-only transitions, version conflicts and uncertain-save retry.

No schema, migration (001–093), API/event shape, calculation, authorization,
worker, dependency or lockfile change belongs to FE-03. Independent visual/QA
acceptance and human production approval remain separate gates.

Final FE03 review verifies selected-date schedule/work-review links, native
Chrome200% reflow and keyboard focus containment. Manager Payroll payout recipients
exclude nonemployee location roles. Recorded-payment references enable repayment
selection; omitted advance balances and stale discovery remaining amounts are
unavailable rather than inferred. Manager advance Notes are omitted because the
current handler does not persist them. Exact receipts, legacy management-detail
and workforce-timezone limitations, commands and QA handoff are in FE-03.md.

Legacy publication recovery rechecks current assignment authority after a missing
builder detail. Authorized assignments, templates and temporary coverage remain;
only dependent replacement/override editing is unavailable. Real assignment denial
still clears protected content. Location overview sections have accessible names.
The new manager calendar sorts shifts chronologically, including overnight entries.

Manager personal advance and schedule-change notification destinations open the
matching My Workspace view. Notification API hrefs, kinds, privacy and explicit
read/unread behavior remain unchanged; other roles and operational destinations
retain their existing routes.

## FE-04 owner workspace contract

Owner/partner navigation groups Overview, Locations, People, Workforce & Pay, Reports, Documents (Coming soon), Administration, then My Workspace. Existing deep routes remain. Administration uses section query state with separate entities, location creation, operational setup and owner support commands. People is one membership per row with a native desktop side dialog/mobile full-screen sheet. Each exact command has its own review and authoritative refresh; broad management toggles never infer granular rights.

Overview defaults to Current month/All managed locations. Complete authorized inventory and bounded exact-location reads produce source-check counts, comparison and dated drill-through. Three concurrent reads maximum and the existing30/minute window bound load;31-day months/repeated refresh can wait. No monetary aggregates or fabricated trends. Failed periods never install partial totals; denial clears protected state. Existing report, workforce, pay, settings and support semantics stay authoritative. See FE-04 for exact inventory, preserved failures, fourteen focused owner cases, native200% evidence, screenshots, protected hashes and rollback.
