# Form protection by inventory row (FX-06 / FX-07)

Updated 2026-12-08 (America/New_York). Implementation and verification are tracked separately. Rows follow `inventory.md`. Protections:

- **Guard:** leaving asks first (Stay / Keep it and leave / Discard) for typing that is not saved.
- **Kept:** typing is kept in this app session across module, day, location and Back moves.
- **Draft:** an online draft (author-only, 24 h, compare-and-set, never in browser storage) that survives reload and another device.
- **Recovery:** the original command (method, path, body including any body `request_id`, idempotency key) is recorded before sending. An unknown outcome is checked and finished from "Saves to check" with that same command, never a new key, and never automatically on reconnect.

**Status words:**
- **Present:** the protection exists in source; the lifecycle matrices below record the actual verification and remaining gaps.
- **Recovery only:** the original command is protected, but the form has no guard or draft yet.
- **N/A:** not needed, with the reason given.
- **Open:** still to do.

| Inventory row | Guard | Kept | Draft | Recovery | Notes / evidence |
|---|---|---|---|---|---|
| Safe drops | Present | Present | Present | Present | FX-06/07 (#270, #271); `form-sessions`, `draft-recovery` e2e |
| Payouts (vendor, owner expense, **payroll path** `pay-employee`) | Present | Present | Present | Present (both endpoints, kind `operations.payout`) | Payroll fields are drafted only for the author; the recovery list is author-only |
| Corrections / cancellations (Operations dialog, My Entries) | Present | Present (per record) | N/A (kept in app session; online drafts stay limited to new entries) | Present (`operations.correction`, `operations.cancellation`) | Cancellation is a one-line reason (N/A) |
| Lottery day (day totals, scratch table, packs/cells, contributions) | Present (day totals, scratch closings, pack dialogs) | Present (day totals per day; scratch closings per location + day; pack add/replace/remove/fix per day + action + pack) | N/A (number grids tied to the day's version) | Present (`lottery.day`) | **Corrected 8 Dec:** scratch closings are NOT saved as typed; they wait for "Save N closings" and are now kept (see the closure table) |
| Fuel ledger (start, day, deliveries, table, explanation, invoice cost) | Present (start, start change, day, delivery dialog, table edits, month explanation) | Present (per day; start change; table and explanation per product and month; delivery Cancel discards) | N/A (grid values tied to versions) | Present (`fuel.ledger`) | Photo attach/remove are references (N/A) |
| EBT shift amounts | Present | Present (per shift and entry; Cancel discards) | N/A (one amount per shift) | Present (`ebt.entry`) | Server names the amount field on refusal (FX-02) |
| POS report capture / review / fix | Present (fix form; capture has no typing, review is buttons with an optional one-line note) | Present (fix form, per report) | N/A (files cannot be restored; the document id is the reference) | Present (`pos.report`) | Capture already keeps its key in a ref (`key.current`); `pos-reports` e2e passes |
| PNC receipt capture (receipt, typed total, send, reason) | Present (typed total and day-reason forms) | Present (per receipt/day; explicit Cancel/Discard removes typing) | N/A (photo is the source; evidence intake is a separate upload) | Present (`pnc.receipt`) | |
| Hours: unscheduled work, decisions, cancel, time logs, force clock-out | Present | Present (per form; corrections, decisions and cancellations per record; force clock-out per clock) | N/A | Present (`hours.unscheduled`, `hours.time-log`, `hours.clock-out`; migration 244) | Clock in/out are versioned and the clock-out time log is keyed by the clock id: retries already converge (N/A) |
| Personal pay (read) | N/A | N/A | N/A | N/A | Read only (FX-01) |
| Team pay: record payment, advances decide / paid back | Present (pay dialog) | Present (per person and period, in this app session only; Close/Escape keep and explicit Cancel discards) | N/A (private payroll values are not drafted) | Present (`pay.record`, `pay.advance-decision`, `pay.advance`) | |
| Own advances (request, cancel, repayments, allocations) | Present | Present (`KeptForm`, in this app session only) | N/A (private) | Present (`pay.advance`, `pay.record`) | |
| Cash movements: pickups | Present | Present | Present (`amount`, `at`, `note`, `full`) | Present (`cash.pickup`, body `request_id` kept) | `cash-recovery` e2e: lost answer finished once with the same key and `request_id`; a different second pickup waits; kept on close and reload, forgotten after a confirmed save |
| Cash: conversion to PNC | N/A (one confirm button, no typing) | N/A | N/A | Present (`cash.conversion`) | |
| Cash: starting balance (start / change) | Present | Present | N/A (balances are not drafted online) | Present (`cash.start`) | |
| Cash: undo a movement | Present (reason) | Present (per movement) | N/A | Present (`cash.undo`) | |
| Cash: weekend settings, manager access | N/A (immediate toggles with expected version; no typing) | N/A | N/A | N/A (setting state, not a money movement) | |
| Transfers between places | Present | Present | Present (`amount`, `date`, `note`; from/to choices fall back to defaults) | Present (`cash.transfer`, body `request_id` kept; scope = the place money leaves, or reaches when from the owner) | |
| Location setup / access / PNC / cash settings / shift pattern / entry rules | Present (cash settings, entry rules, legal entity, location, categories, memberships, delegation, support invite) | Present (`KeptForm`; forgotten after a confirmed save) | N/A | N/A (configuration with expected versions; conflicts refresh) | Lookup-only forms (find account, presets) need no protection |
| Operational settings, fuel setup, bank accounts, location settings, fuel earnings, register connection | Present (fuel setup, bank accounts, location settings, fuel earnings, register connection); N/A for module on/off switches (one toggle, no typing) | Present (`KeptForm`; bank account numbers and register passwords are never kept) | N/A | N/A (configuration) | |
| People (invite, membership, guests) | Present (manager and enrollment invitations, memberships) | Present (`KeptForm`) | N/A | N/A (invitations are idempotent by key; no money) | |
| Schedules | Present (shift template, shift removal reason) | Present (`KeptForm`) | N/A | N/A (versioned publish with expected version) | The calendar builder saves drafts on the server as you place shifts (already kept) |
| Report filters / month close / reopen | N/A for filters (URL); Done for the reopen dialog | Present (reopen: month, location, reason, managers) | N/A | N/A (close/reopen are confirm actions) | Passkey confirmation is never kept |
| Business switch | Present (asks first; clears kept typing) | — | — | — | FX-04/06 |
| Location Apply (shell) | Present (asks first) | — | — | — | FX-06 |

**Rules that hold for every row:**
- Drafts and intents are author-only and business-scoped, and are rechecked against current authority before they are returned.
- A business switch clears kept typing. Online drafts never cross businesses.
- Nothing is stored in plaintext browser storage.
- Attachments are references to authorized uploads; a chosen file is never "restored" and must be chosen again.

**Database rules:**
- At most one unresolved save per author + location + form (migration 240).
- A next save in the same scope waits for the previous outcome to be recorded, for at most 5 s.

**When no recovery record can be kept:** the save is not sent (D-UX-30, replaces D-UX-29's exception). Corrections and
cancellations of one's own entries keep their record at a location the author has worked at (migration 245).

**Hours:** time entry (own and manager), extra hours, corrections, review decisions and cancellations are kept in this app session
(`KeptForm`) and the leave guard asks first.

**What is still open:** see the closure section below; the earlier "nothing in code" claim (2026-12-07) overstated
coverage and is withdrawn.

## FX-06 closure (8 Dec 2026)

### Shared lifecycle (`apps/web/app/form-session.tsx`, `module-client-utils.ts`)
- **Own save only.** `KeptForm` gives each submit a token; `apiSend` carries the token of the submission that started it in
  `bm:saved-change`. Only a confirmed save carrying this form's token clears it. Validation failure, a cancelled confirm and a
  failed save keep the typing, and another form's save never clears it (before: any save cleared every submitted form).
- **Newer typing wins.** `markSubmitted()` snapshots what was sent; `confirmSaved()` forgets only if nothing changed since. A
  late reply never erases newer typing.
- **No resurrection.** Every discard, cancel, confirmed save and business switch bumps a per-scope generation; a delayed
  restore write or a late draft reply from an older generation is dropped. A restore never overwrites typing that happened
  after mount.
- **Discard really discards.** `discard()` resets the form and writes the mount-time values back through the native setter, so
  React-controlled inputs (POS fix, cash undo reason, fuel cells, the explanation) also return to saved values. No request is sent.
- **Late mounts register.** The hook follows the form element, so a form shown later (dialog, opened editor) registers when it mounts.
- **Structured editors** (`useKeptState`): an allowlisted JSON copy of the editor's state (dynamic rows, Sets as sorted arrays,
  selects, checkboxes outside forms). Restores once when the scope mounts (or when the saved data it starts from has loaded);
  forgets itself when a refresh makes it equal to what is saved.
- **Grouped checkboxes** sharing a name are kept one by one (`name=value`), so a group of choices restores exactly.
- **Support sessions** keep nothing (enforced inside `useFormSession` and `useKeptState`, D-UX-31).
- **Online drafts in order (FX-06 final, 8 Dec).** Each draft scope has one queue: a draft PUT, its cleanup and the next PUT
  reach the server strictly in order, and the revision the server last acknowledged is kept per scope (not per mount). A
  Discard, a confirmed save or a business switch while the first PUT is still pending removes exactly what that PUT
  committed (by its revision), never a newer draft; an old answer never marks newer typing as saved; leaving the module and
  coming back no longer resets the revision (which caused a false "changed in another tab" conflict).
- **First values (what Discard puts back)** are taken when the person starts on the form (pointer, key or focus, once per
  start) and kept per scope across remounts; if typing reached the form before its listeners were attached, the page's own
  defaults are used and that typing is kept.
- **Late-filling forms:** for 5 s after mounting, restored values are placed again as the page fills the form by itself
  (select options arriving, a choice revealing fields); a select is never blanked by a value it has no option for.
- **Discard on controlled inputs:** after `reset()`, every first value is written again with its events, including selects
  and boxes `reset()` already shows as before; disabled controls are left untouched; a choice the page offers only while it
  is current (a time-zone list built around the current zone) is reached through a stand-in option that is removed once the
  page renders its own.
- `data-kept-form="<kind>"` marks every form registered by the shared hook (absent under a support session); the sweep
  spec uses it to find every kept form on a page.
- FX-07 preparation, idempotency keys and "Saves to check" are unchanged.

### Per subform: implementation inventory (verification remains open)
Scope always includes the business (kept typing is cleared on a business switch). "Kept" = in this app session (memory),
not saved; online drafts only where the row says so. Specs are in `tests/e2e/`; "sweep · <page>" is
`fx06-sweep.spec.ts › sweep: every kept form on <page> …`, which fills every named, enabled field of every kept form on that
page, moves to another location and back, checks the discovered named values, then Discards and checks the first values
back with no request sent. Its current `touched > 0` assertion does not establish that every intended or conditional editor
was exposed. Sweep-only references below are partial evidence, not lifecycle completion.

| Subform | Scope | Retained | Close / leave | Discard / Cancel | Cleared by | Never kept | Browser proof |
|---|---|---|---|---|---|---|---|
| Safe Drop, Payout (new) | location + day | allowlisted fields; online draft | kept; guard asks | Discard (online draft removed in order) | confirmed save of that form | photos | `form-sessions` › unsent entries…; `draft-recovery` (3); `fx06-drafts` (all 7); sweep · Operations · cash |
| Corrections (Operations) | location + record | named fields | kept | Discard | own save | photos | `fx06-remaining-core` › Operations corrections (per-record restore, Close, Discard/no request, recoverable refusal, submitted effect and newer typing) |
| Cancellation reason (Operations, My entries) | location + record | reason | Close keeps | Discard | own confirmed cancellation | — | `fx06-forms` › Operations and My entries: a cancellation reason is kept per record… |
| Cash: pickup | location | amount, part/full, note; online draft | Escape keeps | Discard | saved pickup | — | `cash-recovery` › an unsent pickup is kept… |
| Cash: starting balance | location | date, amounts, reason | kept; guard | Discard | save | — | `cash-recovery` › a controlled form… (initial save only; no Cash sweep exists) |
| Cash: undo reason | movement | reason | Escape keeps | Discard (Undo disabled) | confirmed undo | — | `fx06-forms` › Cash: an undo reason survives closing the sheet… |
| Transfers | place money leaves | amount, date, note (from/to fall back to defaults: generated names) | Escape keeps | Discard | save | — | sweep · Transfers |
| Lottery day totals | location + day | five amounts | kept; guard | Discard (enabled 8 Dec) | save | photos | sweep · Operations · lottery |
| Lottery scratch closings | location + day | each typed closing | kept (explicit Save; nothing sent as typed) | Discard | "Save N closings" | — | `fx06-forms` › Lottery: scratch closings… |
| Lottery pack dialogs | location + day + action + pack | action, cell, numbers, game, book, value, direction, reason | Close/Escape keep | Cancel | save | — | `fx06-forms` › Lottery: … pack dialogs keep every field… |
| Fuel start / start change / day | location (+ day) | named fields | kept; editor reopens | Cancel / Discard | own save | photos | `fuel-ledger` (start change); `fx06-closure` (F); sweep · Operations · fuel |
| Fuel table edits | location + product + month | edit mode, cells | kept; guard | Discard / Cancel | save of that scope; cells typed during the save or its refresh stay | — | `fx06-closure` › A/B…, C/D…; `fx06-final` › fuel table: typing during a pending save… |
| Fuel month explanation | location + product + month | text | kept | Discard | save, unless newer typing | — | `fx06-closure` › A/B, C/D, a save clears only its own form… |
| Fuel invoice cost | location + delivery | supplier, number, due date, all lines incl. added tax rows, note | Later and links ask (another page load: Stay keeps) | Discard and leave | save | photos | `fx06-forms` › Fuel invoice cost: Later and menu links ask first… |
| EBT shift amounts, PNC typed total | location + shift / receipt | amount, date and note as applicable | Close/Escape keep | Cancel | own save | photos | `fx06-remaining-core` › EBT / PNC: real pattern and receipt fixtures; scoped restore, explicit Cancel, recoverable refusal and confirmed API/database effects; EBT newer typing during save |
| PNC difference reason | location + PNC day | reason | Close/Escape keep | Discard | own confirmed save | — | `fx06-remaining-core` › PNC: previously unnamed/unprotected reason now restores and submits its exact text |
| POS fix | location + report | every number, short/over choice, grade lines, note | kept per report | Discard (read values back, selects included) | save | — | `fx06-forms` › POS fix form: numbers, grade lines and note are kept… |
| POS setup, fuel names | location | till, registers, alert; name→fuel matches | kept | Discard | the matching Save | — | `fx06-forms` › POS setup and PNC safe setup…; POS fix test (fuel names part) |
| PNC safe setup | location | site, serial, links, added name | kept | Discard | save | — | `fx06-forms` › POS setup and PNC safe setup… |
| Hours: manager unscheduled entry | location | named fields | kept; guard | Discard | own save | — | sweep · Hours (owner) · work requests |
| Hours: own and manager time entries, own extra hours, corrections, review decisions, cancellations, force clock-out | location (+ record/clock) | named fields; correction break-row structure | Close/Escape keep where offered; guard | Discard / explicit Cancel | own acknowledged save; one-use decisions lock while pending | — | `fx06-remaining` uses published shifts, real time/review records and running clocks; lifecycle matrix below remains authoritative |
| Hours settings | location | named fields | Close keeps | Discard | save | — | `fx-remaining` › FX-06: Hours settings typing… |
| Clock: start earlier / change start | person's clock (location of the shift) | start time; editor reopens after data loads | kept; guard | Cancel | clock in / save | — | `fx06-forms` › Clock: … |
| Clock: extra-time reason | person + period | reason | guard asks | Cancel (default reason back) | sent | — | `fx06-forms` › Clock: … |
| Shift pattern screen | location | date, day pattern, rows, duties, one-day staffing | kept | Discard / Cancel | save | — | `fx06-forms` › Shift pattern… |
| Schedule spot panel | location | week shown, spot, person, people needed, reason | kept | Discard | saved draft / need | — | `fx06-forms` › Schedule spot panel… |
| Schedule setup forms (template, removal reason) | location (+ shift for removal) | named fields | real location unmount/Back restores | template Discard; removal Cancel | acknowledged save | — | `fx06-remaining` uses `?builder=legacy` and a published future shift; removal verifies retained original assignment/history |
| Guests: add (incl. per-day hours) | location | identity, period, chosen days, hours mode and per-day times, rate | Back keeps | Discard | guest added | — | `fx06-closure` › newly protected forms…; `fx06-forms` › Guests: per-day hours… |
| Guests: work days | location + guest | end date, picked days | kept | Discard | save | — | `fx06-forms` › Guests: … work-day edits… |
| Team pay dialogs, advances, allocations, repayments | location + person/period/advance | named fields (private, memory only), including allocation choice and amount | Close/Escape keep | payment Cancel; repayment Discard | acknowledged save | photos | `fx06-remaining` uses earned pay, an approved advance and actual payments/repayments; location settings and person setup are separately scoped |
| Pay location settings / person rate and schedule | location (+ person for setup) | rate, dates, conditional schedule fields and per-person grouped choices | location/tab changes or Close keep | Discard | entire settings/setup batch acknowledged | — | `fx06-remaining` holds location B read to prove location A data never renders/submits there; Half and Everyone programmatic controls are captured after React |
| Hours work-location create / settings | location + action + selected record for settings | named fields | tab unmount keeps | Discard | own acknowledged save | — | `fx06-remaining` exercises actual verified memberships, recoverable refusals and persisted assignment effects |
| Operational setup cards (cash settings, entry rules, category, …) | location | named fields | kept | Discard | save | — | sweep · Operational setup; `form-sessions` › setup forms… |
| Category rename | location + category | name; editor reopens | kept | Cancel | rename | — | `fx06-closure` › newly protected forms… |
| Locations: create location | business | entity, name, type, time zone, dates | kept | Discard | create | — | sweep · Locations |
| Legal entities | business | named fields | kept | Discard | save | — | sweep · Legal entities |
| People page: invitations, memberships, delegation | business | named fields | kept | Discard | save | — | sweep · People |
| People dialog (membership, assignment, preset, grant) | location + member | named fields, each action box | Close/Escape keep | Discard (own form only); Refresh current access discards | committed reviewed save | — | `fx06-forms` › People dialog…; `fe04-owner` › FE04 conflict… |
| Location assignment, employee defaults (location-scoped administration) | location + member | member, role, status, dates; preset choice | kept | Discard | save | — | `fx06-forms` › Location assignment and employee defaults… |
| Support invitation configuration | business + administrator | mode, dates, locations, record types, actions, fields, note | kept for the same administrator | — | invitation created | private link | `fx06-forms` › Support invitation… |
| Location settings, fuel setup, fuel earnings, register connection | location (+ record where applicable) | named fields | kept; guard | Discard | save | passwords, bank account numbers (unnamed) | Location-settings sweep is partial; `/settings/fuel` and `/settings/register` need their actual route/editor lifecycle probes |
| EBT / Lottery proposal | location + module | on/off, version | kept (not saved by itself) | Discard | save | — | `fx06-closure` › newly protected forms… |
| Vendors | business + vendor | name, chosen locations | Close/Escape keep | Discard | save | — | `fx06-closure` › newly protected forms… |
| Documents: new folder, rename, who can see | area + item | name, visibility | Escape keeps | Cancel | save | file contents, upload tokens | `fx06-closure` (new folder); `fx06-forms` › Documents: a rename and a "who can see" choice… |
| Accountants: invitation, access change | business (+ accountant) | email, places, areas, pay-rate switch, end date | guard asks | Cancel | sent / saved | private link | `fx06-forms` › Accountants… |
| QuickBooks matching | location | account names, entry per day/month, auto-send | kept | Discard | save | — | `fx06-forms` › QuickBooks matching… |
| Month reopen | business | month, location, reason, managers | guard asks | Cancel | reopened | passkey | `fx06-forms` › Month reopen… |
| Owner reversal reason | business + entry | reason | kept | Cancel | reversed | — | `fx06-forms` › Owner reversal reason… |
| Display name | user | name | guard asks | Discard and leave | saved | passkeys | `fx06-closure` › an unsaved display name… |
| Report a problem | user | note, include switch | Escape keeps | Cancel | sent | — | `fx06-forms` › Report a problem… |
| Support session (any of the above) | — | nothing | nothing asks | — | — | everything | `bm025b-support-expiry` (R1); `fx06-forms` › Support sessions keep no typing… |

**Not kept, with the actual behaviour:**
- Read-only filters and pickers (nothing is changed by them; they live in the URL or reset on purpose): accountant picker,
  weekly comparison, POS report range, lottery month, personal hours location, month checklist, live sales date, EBT history
  year, daily workspace date, dashboard date, payouts filters, report selection (GET form), discovery search, download "one
  sheet per location".
- Lookups (the result is fetched again on demand; the typed lookup email itself is kept): find account, find support
  administrator, platform reference lookup; the "add existing account" choice shown right after a lookup.
- Immediate saves (each change is one PUT with expected version; nothing waits for a Save button): Available-modules
  switches, manager access switches, schedule auto-copy switch. (The EBT/Lottery switches on the Settings page wait for
  Save and ARE kept, above.)
- Credentials and files: owner QuickBooks app keys (Client ID + Secret, a credential pair), passwords, bank account
  numbers, files and upload tokens, enrollment one-time codes. Enrollment names are typed before sign-in, outside the app.
- Unreachable code: `operations/lottery-card.tsx`, `my-entries/lottery-history.tsx`, and the "Authorized Manager Setup"
  preset inside `administration-client.tsx` (only rendered with `fullAdministration` and no section, which no page does;
  the People dialog's preset is the reachable one, covered above).

### What remains
- **FX-06 is not closed.** Dedicated fixtures now expose the previously missing Hours, Schedule and Pay forms. A passing
  scenario is not evidence for lifecycle columns it does not assert. The final per-form lifecycle audit, hosted CI and
  merged/staging verification remain required; incomplete columns must remain explicit.
- Force clock-out of an approved temporary-coverage clock exposed a backend source-selection defect. Migration 251
  preserves and revalidates that original source; browser verification must include that real fixture, not replace it
  with a more convenient published-shift clock.
- Real-device acceptance, usability, rollout and backup/restore are separate (traceability.md).

### Additional verification on 8 Dec 2026

`fx06-remaining-core.spec.ts` adds dedicated, isolated PostgreSQL/browser fixtures for Operations corrections, EBT shift amounts and PNC totals/reasons. The first focused run passed these three scenarios on Node 24.21.0/PostgreSQL 18.6 with local Chromium 158; the pinned Playwright Chromium 153 download was unavailable in this executor. Hosted CI remains required. That initial slice left Hours, Schedule and Pay open; the subsequent dedicated fixtures described below add their proof without replacing the final per-row lifecycle audit.

### Follow-up implementation and evidence boundaries (8 Dec 2026)

- An acknowledged save compares the submitted named values with the latest values, so a duplicate same-value input
  event does not masquerade as newer typing. A clean scope resets its local restored notice; it never inherits the
  notice of another record or a closed editor. Neither change clears another scope's values.
- Native date/time defaults are compared after native normalization, so an untouched `:00` timestamp does not become a false unsent entry. Exact money text is unchanged.
- Programmatic amount chips and grouped/bulk choices are captured after React commits. Submission itself reads a fresh
  snapshot, including a submit made without editing default values. A grouped pay-settings checkbox assigns its actual checked value during restoration/Discard, rather than toggling stale React state. Actual pointer/key input stops a pending restore;
  programmatic autofocus does not. Files, passwords, hidden values and unnamed sensitive controls remain excluded.
- Explicit form resets in Hours/Pay only reset an unchanged submitted form. Work corrections also retain dynamic break
  rows and their values; Discard resets both their structure and scalar fields.
- One-use finalizations (PNC receipt total, clock force-out, shift removal, review decision, own request cancellations)
  keep only an opaque pending token and a technical result marker across remounts. Their text fields remain read-only
  while that request is pending; reopening cannot accept typing that an old successful response would remove. A refused
  remounted attempt unlocks and displays a truthful unconfirmed-result notice. The original-command receipt remains
  the authority for recovery; no entered values or raw provider errors are stored in this pending marker.
- Ordinary owners/managers use Team Pay; the employee workspace exposes personal forms. The support page branch selects
  legacy PayClient, whose unconditional own-data reads predict a support refusal. A real authorized support fixture must
  establish its reachable state before any legacy-form exclusion claim. Support exclusions in shared hooks remain D-UX-31.
- Synthetic evidence and ledger fixtures prove form/API/database behavior. They do not establish equipment compatibility,
  real-device acceptance, production operational readiness or a successful live payroll/close cycle.

### Additional scoped fixes in the current review tree

- A detached form ref cannot register its old DOM under a closing/new scope. The same clean-repayment beforeunload probe
  failed before this guard and passed afterward, including actual navigation without an unsent-entry prompt.
- Hours work-location settings load the selected record's canonical defaults and version. Their original non-null
  `employer_workweek_group_id` is preserved when changing status/payroll setup; discovery labels alone do not contain it.
  A two-record probe failed on the old configuration default and passed with the canonical read and exact group readback.
- An already-explicit Schedule `builder=legacy` survives a location Apply. Absent/invalid builder values stay absent;
  unknown query fields, record identifiers and searches are still dropped. Both actual template editors were exercised.
- Pay settings retain the version acknowledged by the configuration POST if applying selected schedules then refuses.
  The original direct retry returned 409 with the stale version; the revised retry and intended schedule command passed.
  A partial acknowledgement is identified in the visible error instead of saying that nothing saved.
- A rate manager may apply the usual schedule without posting a location-settings command they cannot authorize.
  The actual manager fixture first returned 403; the revised flow sent only the allowed schedule POST, kept the settings
  version unchanged, disabled settings inputs and persisted the intended schedule.
- Manager extra-time visibility now matches the existing canonical Operations create grant with both `operations.*` and
  `payroll` fields in one grant. A real manager's canonical/API creation succeeded while the former UI hid its form.
  Missing/separate fields, a different location and READ_ONLY support remain denied in focused capability tests.

### Dedicated lifecycle audit: current partial checkpoint

**FX-06 remains open.** The frozen `1b7a308e` partial checkpoint has twenty dedicated cases in `fx06-remaining-core` and
`fx06-remaining`; source presence is not
execution evidence. The latest source also strengthens time request/response timestamps and force-stop time/history.
Those latest assertions still require execution. The table separates earlier focused observations from remaining work.

The next assertion increment is authored but unexecuted. It adds a separate person rate/schedule partial-refusal case
(twenty-one dedicated cases total), distinct Add/Change EBT lifecycles with two real entries, a second requested-advance
cancellation editor and exact immutable cancellation note, an ordinary manager review correction, exact own-extra
cancellation target/history, and work-location creation with accepted newer member/date choices. None of those new
assertions closes a row until observed. In particular, the person setup retry currently compares the original loaded rate
after an acknowledged rate write; the new case checks that retrying the failed schedule does not repeat that confirmed
immutable rate write. This is an authored concern awaiting execution, separate from the pay-settings checkbox concern.

Local resource diagnostics remain failed evidence: Gate 38 passed package builds but fresh default Next Turbopack
compilation was killed with exit 137 despite one worker, one Rayon thread and a 1536 MiB Node heap. No browser started.
Gate 39 used an ignored Next development runner with the same auth, routes, database fixtures and checkbox test; webpack
failed to bundle the instrumentation-to-Postgres `fs` import before the browser started and was stopped with exit 130.
Neither run supplies checkbox or Hours browser proof. The hosted default build and complete check remain required.
The twenty-one-case assertion increment passes the focused two-spec ESLint check, the maintained repair-test program
with both dedicated specs explicitly included locally (Gate 40, 512 MiB heap), and range `git diff --check`. These are
source checks and do not replace the missing browser execution.

| Form / actor | Earlier focused observations | Remaining proof or defect |
|---|---|---|
| Operations Safe Drop correction / owner | Two records; Close; Discard/no POST; refusal with unchanged record; submitted effect; held newer typing; ordinary acknowledgement | Frozen synchronization patch `f01ec08a` executed in hosted #308; broader current-head execution is pending. Payout and My Entries corrections are separate rows below |
| EBT Add / owner | Two shifts; Close/Escape; Cancel; photo exclusion; refusal and exact creation | Follow-up authors held accepted-newer Add typing, photo exclusion and explicit ordinary acknowledgement clearing; execution pending |
| EBT Change / owner | Exact 2345 request/refresh/readback; newer 3456 restores | Follow-up authors Change-specific second entry, Close/Escape, Cancel, refusal and ordinary acknowledgement clearing; execution pending |
| PNC receipt total / authorized manager fixture | Two receipts; Close/Escape; Cancel; refusal/no saved total; pending remount locks/unlocks with visible failure; exact date/total | Latest source execution, including every locked control |
| PNC day reason / authorized manager fixture | Close/Escape across two actual days; Discard; refusal; held newer reason; ordinary acknowledgement/readback | Latest source execution |
| Own time and own extra entry / employee | Visible restore/Close/Escape; Discard; invalid interval/no request; extra refusal/no row; ordinary acknowledgement; held newer values; reads | Latest explicit own-time server-refusal/timestamp assertions and work-location probe execution |
| Manager time / delegated manager | Close/Escape; Discard; refusal/no row; held newer value; normal acknowledgement; exact target | Latest work-location probe/navigation synchronization and explicit timestamp assertions |
| Manager extra entry / owner and delegated manager | Owner fixture: restore/Discard/refusal/held newer/normal acknowledgement and stored rows; delegated manager API creation observed | Actual delegated-manager A/B editor and submitted B effect after the capability change; authored probe awaits execution |
| Own/owner-selected time corrections; delegated-manager scalar correction | Two time records; Close; Discard; refusal/no revision change; held newer notes; ordinary acknowledgement; restored added breaks committed with immutable 3600→2700/2400-second history | Latest execution; break-row actor was owner for selected-employee correction, not a claimed delegated-manager break study |
| Own-extra correction / employee | Second request scope; restored break interval; refusal; held newer reason; ordinary acknowledgement; immutable 3600→2700-second revision | Latest execution |
| Manager review-exception correction / delegated manager | Second request scope; reason refusal; held newer reason; Discard and exact approved work reason | Separate ordinary no-newer correction acknowledgement/reopen/no residue is authored; execution pending |
| Review decision / delegated manager | Two request editors; restore/Discard; pending refusal/remount policy; exact submitted decision/note and immutable review note | Latest all-control locking execution |
| Own Hours cancellation / employee | Two request drafts; canceled confirmation; Discard; pending refusal/remount; acknowledged canceled state | Exact target after refusal, submitted note and immutable history are authored; execution pending. Stored cancellation note awaits the fix for **canonical accepted-note loss** below |
| Force clock-out / delegated manager | Two running clocks; Close/Escape; Cancel; pending refusal/remount; exact stop actor/reason and retained log | Latest explicit end-time request/history assertions and every locked control |
| Schedule template / owner | Actual A/B legacy editors; restore/Discard; refusal; held newer name; ordinary save and persisted templates | Latest source execution |
| Shift removal / owner | Two actual future shifts; real location unmount; Cancel isolation; refusal; pending remount; retained revoked assignment/reason | Latest source execution |
| Own advance request / employee | Refusal/no waiting row; held newer note; exact selected assignment; ordinary 201 empties amount/note/no notice; owner receives note | Latest source execution; customer/user scope rules remain separate from its business-wide work-location choice |
| Own advance cancellation / employee | One target restore/Discard; pending refusal/remount; exact canceled state | Second requested advance, canceled confirmation, exact submitted note and immutable actor/history are authored; execution pending |
| Pay settings / owner and rate manager | Two loaded location editors; blocked B read never exposes A form; controlled bulk choices; manager flag; refusal; held newer text; ordinary ack; exact settings/schedule effects; partial-command retry; rate-manager path | New `apply_to` choices while a save is held + failed refresh is **authored, not executed**; unconditional Set clearing is a source concern, not an observed browser result |
| Person rate/schedule / owner | Conditional biweekly restore and real schedule POST/history; refusal; held newer rate; normal ack; two people/location editors | Rate POST 200 followed by schedule refusal/retry now has its own authored probe, including no repeated acknowledged rate; execution pending |
| Payment / advance allocation / owner | Refusal/no payment allocation; Half and allocation/check fields; Cancel/photo exclusion; held newer amount; ordinary acknowledgement; exact amounts; person/location/period scopes | Latest source execution |
| Advance repayment / owner | Two advance IDs; radio/date/note; Discard; refusal/no balance change; held newer note; ordinary ack; accumulated repayment; no phantom beforeunload/navigation guard | Latest source execution |
| Hours work-location create/settings / owner | Two settings records and locations; canonical defaults/group preservation; separate create/settings; refusal/no row; acknowledged create; settings newer choice and ordinary ack | Create held-request newer member/date and subsequent acknowledged target are authored; latest source execution pending |

### Confirmed cancellation-note defect

A fresh isolated PostgreSQL 18.6 database through migration 253 accepted canonical `submitOwnUnscheduledWork`, then
`cancelOwnUnscheduledWork` with a distinct synthetic note. Cancellation completed with receipt keys `id/status/version/request_id`.
The immutable revision was canceled/version 2 with the correct actor and original work reason, but no revision field held
the submitted cancellation note. The deliberately failing diagnostic preserved this evidence. This is a verified backend
defect, not a test-selector preference. Foundation owns the sequenced additive fix (reserved migration 258); no UI workaround
or replacement of the original work reason is authorized by this finding. Existing browser gate 28 separately observed the
notes-bearing cancellation endpoint return 200. No new HTTP pass is claimed for the canonical-only diagnostic.

### Whole-inventory verification backlog

The older inventory also needs real lifecycle assertions. A visible-form sweep or a normal functional save does not prove
all these columns. Codes: **R** restore, **S** an actual second scope, **L** offered Close/Escape, **D** explicit Cancel/Discard
and no effect, **E** recoverable server refusal and unchanged canonical state, **A** ordinary acknowledgement clears only its
scope, **N** held newer values or a tested remount-safe pending lock, **X** exact submitted and canonical persisted effects.
The references identify existing partial evidence, not successful execution of the current composed candidate.

| Older form | Existing partial evidence | Required dedicated additions |
|---|---|---|
| New Safe Drop | `form-sessions`; seven online-draft races; original-command recovery | E/N for the financial save; mandatory canonical 4444/count assertion replaces swallowed nonexistent-table query in draft races; execute the corrected assertions |
| New vendor payout | Generic amount restore/sweep | Conditional vendor/invoice fields R/S/D/E/A/N/X |
| New owner-expense payout | Generic amount restore/sweep | Actual purpose/date/note R/S/D/E/A/N/X |
| New payroll payout | Canonical privacy HTTP tests | Actual permitted subject/editor R/S/D/E/A/N/X; author-only draft and other-user/storage exclusion |
| Operations Payout correction | Safe Drop proof covers another branch | Conditional payout editor R/S/L/D/E/A/N/X |
| My Entries correction | Separate correction form exists | Own-entry R/S/L/D/E/A/N/X |
| Operations cancellation | `fx06-forms`: two records, Close/Discard, canceled confirmation, submitted reason | E/N; exact target/status/revision/note; positive clearing of its own finalized scope |
| My Entries cancellation | `fx06-forms`: Close/restore/Discard/guard | S/E/A/N/X and actual confirmed cancellation |
| Cash pickup | `cash-recovery`: Escape/reload draft/ack; lost-reply recovery | Actual second location/kind; D/E/N; exact amount/date/full-choice effects |
| Initial cash balance | Initial controlled input and normal save | Explicit editor R/S/D/E/N/X; there is no `/cash` sweep |
| Change cash balance | Functional behavior only | R/S/L/D/E/A/N/X |
| Cash undo | `fx06-forms`: Escape/R/D, exact successful reason/state | Second movement; E/N |
| Cash transfer | Visible named-field sweep; bank-owed normal transfer | Actual source variants/default from-to choices, E/A/N/X, complete draft/reload/discard lifecycle |
| Lottery day totals | Visible named-field sweep | Expected form kind; second actual day; E/A/N/X |
| Scratch closings | `fx06-forms`: restore/D, substring payload and saved UI | Second day; E/N; exact cell-bound payload and canonical closing revisions |
| Lottery add cell | `fx06-forms`: Close/Escape, fields, Cancel, next blank | Day/location scope; E/N; exact canonical cell/pack fields |
| Lottery fix details | `fx06-forms`: action/name/reason, second pack, Cancel | Cancel/reopen original values; E/A/N/X |
| Lottery remove cell | `fx06-forms`: selection/number, Escape/Cancel | Action/day/cell scope; Cancel/reopen; E/A/N/X |
| Lottery replace pack | `fx06-forms`: number/name, Escape/Cancel | Action/day/cell scope; Cancel/reopen; E/A/N/X |
| Initial fuel ledger start | Possible unseeded sweep/functional setup | Explicit editor R/S/D/E/A/N/X |
| Fuel start change | `fx06-closure` invalid input; `fuel-ledger` save/location move | D/E/A/N; exact date/product/opening readback |
| Fuel day entry | Normal functional save; not exposed by unseeded sweep | Actual day editor R/S/L/D/E/A/N/X |
| Fuel delivery | Normal functional creation; dialog not opened by sweep | Actual dialog R/S/L/D/E/A/N/X, line structure/photo exclusion |
| Fuel table | Scoped table/delta and PR #294 held-save/refresh regressions | E with unchanged canonical ledger; preserve all existing race assertions |
| Fuel month explanation | Scope/D; held newer text and exact request | E; ordinary A; mandatory canonical saved explanation |
| Fuel invoice cost | Guard/Stay, edited/added rows, D, local validation, normal save | Server E; N; restored added/tax row submission and immutable amounts/lines; second invoice if supported in one session |
| POS fix | `fx06-forms`: tab/R/D, normal saved total/no notice | Second report; E/N; complete grade/number/note payload and canonical effect |
| POS fuel-name matching | Location restore/D and submitted choices | E/N and canonical names readback |
| POS source setup / PNC safe setup | Location restore/D and functional saves | E/N/X for full current settings |
| Fuel earnings `/settings/fuel` | Functional tests | Actual route/editor R/S/D/E/A/N/X; `/settings` sweep does not visit it |
| Register `/settings/register` | Functional tests | Actual new and existing editors R/S/D/E/A/N/X; real synthetic password exclusion |
| New bank account | Normal create and visible named fields | Dedicated lifecycle and actual unnamed-number exclusion |
| Existing bank account | Edit branch exists with shared location-only form kind | Two-bank editor probe before scope changes; R/S/L/D/E/A/N/X; unsent number exclusion |
| Hours settings | Close/Escape/R/guard | S/D/E/A/N/X |
| Clock start change / extra-time reason | Restore/Cancel | Actual E/A/N/X |
| Shift pattern / one-day staffing | Row/duty restore, Cancel, normal pattern save | Actual B editor; E/N/full rows; actual staffing save/effect |
| Schedule spot panel | Restore/D | Second spot; E/N/X for exact draft and day-need effect |
| Guest create / work days | Restore, D, normal work-day save | Second guest/location; E/N; create ordinary-ack reopen empty; exact day effects |
| Category rename | Restore/source comment says Cancel | Actually click Cancel; E/A/N/X as applicable |
| People dialog membership/preset | Assignment/grant are exercised | Actual membership/preset variants; retain existing FE04 assignment conflict/committed-readback-failure chain |
| Employee-defaults preset | Choice restore | Actually apply and assert canonical effects |
| Vendor create / edit | Create restore/body/next blank | Create D/E/N; actual edit variant and its record scope/lifecycle |
| Documents new folder / rename / visibility | Restore/Cancel, visibility PATCH count | Actual rename save; visibility canonical readback; new-folder ack empty; E/N and record scope |
| Accountant invitation / access | Restore/Cancel and some validation | Actual end date; server refusal; N; canonical access/invitation effect |
| QuickBooks matching | Restore/D/normal request | E/N; canonical mapping readback; provider activation remains unnecessary |
| Month reopen | Local validation/Cancel/normal reopening | Server refusal/no effect; N; exact canonical state/history |
| Owner reversal | Reason restore/Cancel/submitted request | Second entry; E/N; exact canonical retained history |
| Display name | Guard/Discard-leave | Return/value, actual save, E/N and canonical profile |
| Report a problem | Note restore/Cancel/sent UI | Include-details control, E/N, canonical ticket/receipt |
| Entity/location/enrollment/cash-settings/entry-rules/fuel-setup cards | Dynamic visible-form sweeps | Explicit expected kind/conditional fixture, E/A/N/X; manager invitation is a separate variant |

### Support and sensitive exclusions: incomplete assertions remain explicit

- The old sweep skips unnamed/password/file controls before filling. Checking that those never acquired an FX06 prefix
  is vacuous. Type distinct synthetic bank-number/register-password values, unmount/reopen, assert the unsent values do not
  return while nonsensitive values do, and check storage/draft payloads without printing the synthetic secrets.
- The existing support case proves location-name exclusion. Its EBT checkbox was conditional under a location-only grant.
  A normal synthetic FULL grant covering both locations/operations, view/settings and the exact permitted public fields
  must expose the actual pending ModuleSetting checkbox before structured exclusion is claimed.
- Establish the actual legacy Pay support editor with normal approved scopes; do not mock successful own-data reads to
  force it open. Predicted own-endpoint denial remains a source finding until executed. Fuel ledger, Lottery day and
  Documents routes explicitly reject support and are not replacement support fixtures.
- Support invitation private-link exclusion must inspect the generated input value and actual unmount/reopen behavior.
  The older `innerText` check plus swallowed poll is not evidence; replace it with explicit assertions and no swallowed
  failure. Only synthetic links may be used in tests, and their values must not be printed.

### Validation evidence boundaries

Node 24.21.0, pnpm 12.3.4 and isolated PostgreSQL 18.6 were used. Local Chromium 158 is a fallback because the pinned
Chromium 153 download failed; hosted pinned-browser/default full `pnpm check` remains required on the final PR and merged
candidate. Builds preceded local browser runs. `CIRCLE_NODE_TOTAL=2` limited Next's static worker count without changing
assertions or test timeouts.

- Focused gate 28 passed 3/3 Hours cases with 227/227 observed API exchanges validated. Later focused gates separately
  passed the two-day PNC, two-shift removal, real A/B template, Pay settings/person schedule, private-payment/repayment,
  second person/location/period/advance scopes and canonical employee settings/group probes. These are focused observations,
  not a combined current-head pass.
- The last focused new-source run passed the partial-settings retry and rate-manager paths (2/3 overall); its Hours location
  helper stopped after Keep because it abandoned the already-started navigation promise. The helper now awaits that same
  promise; its latest execution and delegated-manager UI B write remain pending. No timeout was increased.
- Frozen test-only `f01ec08a` requires exact correction request 1234/version 1, updated list 1234, fresh detail version 2 with
  current capability, then success before removing the held route. It retains newer 45.67 and canonical 1234 readback.
  Source QA approved it conditionally. Its rebuilt 3-case local run failed 2/3 before the correction patch was reached:
  initial session/read timeouts prevented opening the record, and PNC crashed at navigation; EBT passed. This is not a
  correction runtime pass. The hosted predecessor's stalled post-save list GET is retained as failed evidence.
  Hosted #308 subsequently passed full repository validation and the required gate, including the fresh pinned default
  build and browser suite, at `a08ac584` / tree `22fbd04912d11834d7289f5cc711cab8a44dc0c6`
  ([run 48196097043](https://github.com/abdulrahmanmuhamad/business-management/actions/runs/48196097043)).
  This proves the frozen correction synchronization change; it does not execute the broader twenty-case review tree.
- Earlier combined runs with a Notes-fill timeout, a SIGKILLed Next service, and fixture/setup/strict-selector errors remain
  failed gates. Current authored assertions and source fixes do not convert those runs into passes.
- The canonical cancellation-note diagnostic deliberately failed on the verified defect described above. No full current-head
  local or hosted gate, merged/staging deployment, real-device acceptance or live operational proof is claimed here.
