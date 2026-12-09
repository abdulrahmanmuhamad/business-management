# Form protection by inventory row (FX-06 / FX-07)

Updated 2026-12-08 (FX-06 closure PR, branch `fix/fx-06-closure`; earlier: remaining-fixes PR; FX-07/02/06 closing PR). Rows follow `inventory.md`. Protections:

- **Guard:** leaving asks first (Stay / Keep it and leave / Discard) for typing that is not saved.
- **Kept:** typing is kept in this app session across module, day, location and Back moves.
- **Draft:** an online draft (author-only, 24 h, compare-and-set, never in browser storage) that survives reload and another device.
- **Recovery:** the original command (method, path, body including any body `request_id`, idempotency key) is recorded before sending. An unknown outcome is checked and finished from "Saves to check" with that same command, never a new key, and never automatically on reconnect.

**Status words:**
- **Done:** implemented with tests.
- **Recovery only:** the original command is protected, but the form has no guard or draft yet.
- **N/A:** not needed, with the reason given.
- **Open:** still to do.

| Inventory row | Guard | Kept | Draft | Recovery | Notes / evidence |
|---|---|---|---|---|---|
| Safe drops | Done | Done | Done | Done | FX-06/07 (#270, #271); `form-sessions`, `draft-recovery` e2e |
| Payouts (vendor, owner expense, **payroll path** `pay-employee`) | Done | Done | Done | Done (both endpoints, kind `operations.payout`) | Payroll fields are drafted only for the author; the recovery list is author-only |
| Corrections / cancellations (Operations dialog, My Entries) | Done | Done (per record) | N/A (kept in app session; online drafts stay limited to new entries) | Done (`operations.correction`, `operations.cancellation`) | Cancellation is a one-line reason (N/A) |
| Lottery day (day totals, scratch table, packs/cells, contributions) | Done (day totals, scratch closings, pack dialogs) | Done (day totals per day; scratch closings per location + day; pack add/replace/remove/fix per day + action + pack) | N/A (number grids tied to the day's version) | Done (`lottery.day`) | **Corrected 8 Dec:** scratch closings are NOT saved as typed; they wait for "Save N closings" and are now kept (see the closure table) |
| Fuel ledger (start, day, deliveries, table, explanation, invoice cost) | Done (start, start change, day, delivery dialog, table edits, month explanation) | Done (per day; start change; table and explanation per product and month; delivery Cancel discards) | N/A (grid values tied to versions) | Done (`fuel.ledger`) | Photo attach/remove are references (N/A) |
| EBT shift amounts | Done | Done (per shift and entry; Cancel discards) | N/A (one amount per shift) | Done (`ebt.entry`) | Server names the amount field on refusal (FX-02) |
| POS report capture / review / fix | Done (fix form; capture has no typing, review is buttons with an optional one-line note) | Done (fix form, per report) | N/A (files cannot be restored; the document id is the reference) | Done (`pos.report`) | Capture already keeps its key in a ref (`key.current`); `pos-reports` e2e passes |
| PNC receipt capture (receipt, typed total, send, reason) | Done (typed total dialog) | Done (per receipt; Cancel discards) | N/A (photo is the source; evidence intake is a separate upload) | Done (`pnc.receipt`) | |
| Hours: unscheduled work, decisions, cancel, time logs, force clock-out | Done | Done (per form; corrections, decisions and cancellations per record; force clock-out per clock) | N/A | Done (`hours.unscheduled`, `hours.time-log`, `hours.clock-out`; migration 244) | Clock in/out are versioned and the clock-out time log is keyed by the clock id: retries already converge (N/A) |
| Personal pay (read) | N/A | N/A | N/A | N/A | Read only (FX-01) |
| Team pay: record payment, advances decide / paid back | Done (pay dialog) | Done (per person and period, in this app session only; closing discards) | N/A (private payroll values are not drafted) | Done (`pay.record`, `pay.advance-decision`, `pay.advance`) | |
| Own advances (request, cancel, repayments, allocations) | Done | Done (`KeptForm`, in this app session only) | N/A (private) | Done (`pay.advance`, `pay.record`) | |
| Cash movements: pickups | Done | Done | Done (`amount`, `at`, `note`, `full`) | Done (`cash.pickup`, body `request_id` kept) | `cash-recovery` e2e: lost answer finished once with the same key and `request_id`; a different second pickup waits; kept on close and reload, forgotten after a confirmed save |
| Cash: conversion to PNC | N/A (one confirm button, no typing) | N/A | N/A | Done (`cash.conversion`) | |
| Cash: starting balance (start / change) | Done | Done | N/A (balances are not drafted online) | Done (`cash.start`) | |
| Cash: undo a movement | Done (reason) | Done (per movement) | N/A | Done (`cash.undo`) | |
| Cash: weekend settings, manager access | N/A (immediate toggles with expected version; no typing) | N/A | N/A | N/A (setting state, not a money movement) | |
| Transfers between places | Done | Done | Done (`amount`, `date`, `note`; from/to choices fall back to defaults) | Done (`cash.transfer`, body `request_id` kept; scope = the place money leaves, or reaches when from the owner) | |
| Location setup / access / PNC / cash settings / shift pattern / entry rules | Done (cash settings, entry rules, legal entity, location, categories, memberships, delegation, support invite) | Done (`KeptForm`; forgotten after a confirmed save) | N/A | N/A (configuration with expected versions; conflicts refresh) | Lookup-only forms (find account, presets) need no protection |
| Operational settings, fuel setup, bank accounts, location settings, fuel earnings, register connection | Done (fuel setup, bank accounts, location settings, fuel earnings, register connection); N/A for module on/off switches (one toggle, no typing) | Done (`KeptForm`; bank account numbers and register passwords are never kept) | N/A | N/A (configuration) | |
| People (invite, membership, guests) | Done (manager and enrollment invitations, memberships) | Done (`KeptForm`) | N/A | N/A (invitations are idempotent by key; no money) | |
| Schedules | Done (shift template, shift removal reason) | Done (`KeptForm`) | N/A | N/A (versioned publish with expected version) | The calendar builder saves drafts on the server as you place shifts (already kept) |
| Report filters / month close / reopen | N/A for filters (URL); Done for the reopen dialog | Done (reopen: month, location, reason, managers) | N/A | N/A (close/reopen are confirm actions) | Passkey confirmation is never kept |
| Business switch | Done (asks first; clears kept typing) | — | — | — | FX-04/06 |
| Location Apply (shell) | Done (asks first) | — | — | — | FX-06 |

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

### Per subform (final review, 8 Dec 2026)
Scope always includes the business (kept typing is cleared on a business switch). "Kept" = in this app session (memory),
not saved; online drafts only where the row says so. Specs are in `tests/e2e/`; "sweep · <page>" is
`fx06-sweep.spec.ts › sweep: every kept form on <page> …`, which fills every named, enabled field of every kept form on that
page, moves to another location and back, requires every value back exactly, then Discards and requires the first values
back with no request sent.

| Subform | Scope | Retained | Close / leave | Discard / Cancel | Cleared by | Never kept | Browser proof |
|---|---|---|---|---|---|---|---|
| Safe Drop, Payout (new) | location + day | allowlisted fields; online draft | kept; guard asks | Discard (online draft removed in order) | confirmed save of that form | photos | `form-sessions` › unsent entries…; `draft-recovery` (3); `fx06-drafts` (all 7); sweep · Operations · cash |
| Corrections (Operations) | location + record | named fields | kept | Discard | own save | photos | `fx06-remaining-core` › Operations corrections (per-record restore, Close, Discard/no request, recoverable refusal, submitted effect and newer typing) |
| Cancellation reason (Operations, My entries) | location + record | reason | Close keeps | Discard | own confirmed cancellation | — | `fx06-forms` › Operations and My entries: a cancellation reason is kept per record… |
| Cash: pickup | location | amount, part/full, note; online draft | Escape keeps | Discard | saved pickup | — | `cash-recovery` › an unsent pickup is kept… |
| Cash: starting balance | location | date, amounts, reason | kept; guard | Discard | save | — | `cash-recovery` › a controlled form…; sweep · Cash |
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
| Hours: own and manager time entries, own extra hours, corrections, review decisions, cancellations, force clock-out | location (+ record) | named fields | kept; guard | Discard | own save | — | **No browser proof yet** (need assignments / records on screen) |
| Hours settings | location | named fields | Close keeps | Discard | save | — | `fx-remaining` › FX-06: Hours settings typing… |
| Clock: start earlier / change start | person's clock (location of the shift) | start time; editor reopens after data loads | kept; guard | Cancel | clock in / save | — | `fx06-forms` › Clock: … |
| Clock: extra-time reason | person + period | reason | guard asks | Cancel (default reason back) | sent | — | `fx06-forms` › Clock: … |
| Shift pattern screen | location | date, day pattern, rows, duties, one-day staffing | kept | Discard / Cancel | save | — | `fx06-forms` › Shift pattern… |
| Schedule spot panel | location | week shown, spot, person, people needed, reason | kept | Discard | saved draft / need | — | `fx06-forms` › Schedule spot panel… |
| Schedule setup forms (template, removal reason) | location | named fields | kept | Discard | save | — | **No browser proof yet** (template is the legacy builder, hidden once a pattern exists; removal needs a published shift) |
| Guests: add (incl. per-day hours) | location | identity, period, chosen days, hours mode and per-day times, rate | Back keeps | Discard | guest added | — | `fx06-closure` › newly protected forms…; `fx06-forms` › Guests: per-day hours… |
| Guests: work days | location + guest | end date, picked days | kept | Discard | save | — | `fx06-forms` › Guests: … work-day edits… |
| Team pay dialogs, advances, allocations, repayments | location (+ person, period) | named fields (private, memory only) | closing the dialog discards (stated in the dialog) | — | save | — | **No browser proof yet** (the sweep did not reach these tabs for the owner fixture) |
| Operational setup cards (cash settings, entry rules, category, …) | location | named fields | kept | Discard | save | — | sweep · Operational setup; `form-sessions` › setup forms… |
| Category rename | location + category | name; editor reopens | kept | Cancel | rename | — | `fx06-closure` › newly protected forms… |
| Locations: create location | business | entity, name, type, time zone, dates | kept | Discard | create | — | sweep · Locations |
| Legal entities | business | named fields | kept | Discard | save | — | sweep · Legal entities |
| People page: invitations, memberships, delegation | business | named fields | kept | Discard | save | — | sweep · People |
| People dialog (membership, assignment, preset, grant) | location + member | named fields, each action box | Close/Escape keep | Discard (own form only); Refresh current access discards | committed reviewed save | — | `fx06-forms` › People dialog…; `fe04-owner` › FE04 conflict… |
| Location assignment, employee defaults (location-scoped administration) | location + member | member, role, status, dates; preset choice | kept | Discard | save | — | `fx06-forms` › Location assignment and employee defaults… |
| Support invitation configuration | business + administrator | mode, dates, locations, record types, actions, fields, note | kept for the same administrator | — | invitation created | private link | `fx06-forms` › Support invitation… |
| Location settings, fuel setup, fuel earnings, register connection | location | named fields | kept; guard | Discard | save | passwords, bank account numbers (unnamed) | `fx-remaining` › FX-06: unsent location settings…; sweep · Location settings |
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
- **FX-06 is not closed.** Rows marked "No browser proof yet" above have the same shared protection but no dedicated
  browser test: Hours time entries / own extra hours / corrections / decisions /
  cancellations / force clock-out, schedule template and shift removal, Pay dialogs and tabs. Each
  needs a fixture with the record on screen; that is the next task.
- Real-device acceptance, usability, rollout and backup/restore are separate (traceability.md).

### Additional verification on 8 Dec 2026

`fx06-remaining-core.spec.ts` adds dedicated, isolated PostgreSQL/browser fixtures for Operations corrections, EBT shift amounts and PNC totals/reasons. The first focused run passed these three scenarios on Node 24.21.0/PostgreSQL 18.6 with local Chromium 158; the pinned Playwright Chromium 153 download was unavailable in this executor. Hosted CI remains required. FX-06 remains open for the Hours, Schedule and Pay rows and for completion of the per-row lifecycle evidence matrix.
