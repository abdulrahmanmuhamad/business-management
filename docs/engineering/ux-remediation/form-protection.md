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
- FX-07 preparation, idempotency keys and "Saves to check" are unchanged.

### Per subform
Scope is always the business (the kept map is cleared on a business switch) plus what is listed. "Close" = ordinary close/Escape/Back.

| Subform | Scope | Retained | Close / leave | Discard / Cancel | Cleared by | Never kept | Test |
|---|---|---|---|---|---|---|---|
| Fuel table edits | location + product + month | edit mode, every typed cell (blank vs 0 kept as typed) | kept; leave guard asks | KeptNotice Discard: saved values, edit off, no request; Cancel: same | confirmed save of that product/month only | — | `fx06-closure` A/B, C/D |
| Fuel month explanation | location + product + month | text | kept | Discard: saved text | confirmed save, unless newer typing | — | `fx06-closure` A/B, C/D, G |
| Fuel start change | location | date, openings | kept; editor reopens | Cancel | own confirmed save | — | `fuel-ledger`, `fx06-closure` F |
| Operations cancellation reason (Safe Drop / Payout) | location + record | reason | kept | dialog Cancel | own confirmed save | — | covered by `form-sessions` family; source review |
| My entries cancellation reason | location + record | reason | kept | Cancel | own confirmed save | — | source review |
| Lottery scratch closings grid | location + business day | every typed closing (per pack) | kept; guard asks | Discard clears drafts | confirmed "Save N closings" (no autosave) | — | source review (lottery e2e regression run) |
| Lottery pack dialogs (add/replace/remove/fix) | location + day + action + pack | mode, cell, last ticket, game, book, value, opening, direction, closing, reason | Close/Escape keep (reopening the same action brings it back) | Cancel discards | confirmed save | — | source review |
| Fuel invoice cost | location + delivery record | supplier, number, due date, all lines (fuel + tax rows), note | kept; refresh (photo read) never overwrites | Discard: values as loaded | confirmed save | photos (uploads) | source review (`fuel-invoice` e2e regression run) |
| Clock: extra-time reason | location + extra period | reason | kept while shown; guard asks | Cancel | own confirmed save | — | source review |
| Clock: change start / start earlier | location | start time; editor reopens | kept | Cancel | own confirmed save | — | source review |
| Shift pattern screen | location | effective date, day pattern choice, editor open, all rows (name, times, people, duties), one-day staffing date/count/reason/shift | kept (late reload never overwrites) | Cancel / Discard | confirmed pattern save | — | source review |
| Guests: add | location | first, last, email, rate, from, to, days off, hours mode, same/each hours | Back keeps; page reopens Add | Discard | guest added | — | `fx06-closure` H |
| Guests: work days | location + guest | end date, picked days | kept | Discard: saved days | confirmed save | — | source review |
| Admin: category rename | location + category | new name; editor reopens | kept | Cancel | confirmed rename | — | `fx06-closure` H/I |
| Admin: support invitation configuration | business + administrator | locations, mode, start/end, record types, actions, fields, note | kept for the same administrator | — | confirmed invitation | the private link | source review |
| Admin: location assignment, presets | location (+ member) | role, status, dates, member choice; preset choices | kept | — | own confirmed save | — | source review |
| People dialog (membership, assignment, preset, grant) | location + member | named fields incl. each action checkbox | Close/Escape keep | "Refresh current access" discards them (an explicit request for the authoritative state) | committed reviewed save of that form | — | `fe04-owner` (refresh shows server state) |
| Settings: EBT / Lottery proposal | location + module | proposed on/off, version | kept; not saved by itself | Discard | confirmed save | — | `fx06-closure` H/I |
| Vendors form | business + vendor (or new name) | name, chosen locations | Close/Escape keep | Discard | confirmed save | — | `fx06-closure` H/I |
| Documents: new folder / rename / who can see | area (location or company) + folder/item | name, visibility | Escape / tap outside keep | Cancel discards | confirmed save | file contents, upload tokens (upload sheet excluded) | `fx06-closure` H/I |
| Accountants: invitation / access change | business (+ accountant) | email, entities, locations, areas, pay-rate switch, end date | kept | Cancel | confirmed save | the private link | source review |
| QuickBooks account matching | location | account matches, entry per day/month, auto-send | kept | Discard | confirmed save | — | source review |
| POS setup (till, alert, registers) and fuel names | location | all values | kept | Discard | confirmed save | — | source review |
| PNC safe setup | location | site, serial, cashier links, added name | kept | Discard | confirmed save | — | source review |
| Schedule calendar spot panel | location | chosen spot, person, people needed, reason | kept | Discard | saved draft/need, or a refresh that matches | — | source review |
| Month reopen dialog | business | month, location, reason, managers | kept | Cancel | reopened | passkey | source review |
| Owner reversal reason | business + entry | reason | kept | Cancel | reversed | — | source review |
| Account display name | user | name | kept; guard asks | Discard | saved | passkeys | `fx06-closure` (guard) |
| Report a problem | user | note, include switch | Escape keeps | Cancel | sent | — | source review |

**Excluded on purpose (no typing worth keeping, or must not be kept):**
- Read-only filters and pickers: accountant picker, weekly comparison, POS report range, lottery month, personal hours location,
  month checklist, live sales date, EBT history year, daily workspace date, dashboard date, payouts filters, report selection
  (GET form), discovery search, download "one sheet per location".
- Lookup-only: find account (administration, existing account), find support administrator, platform reference lookup; the
  "add existing account" choice right after a lookup.
- Immediate saves (verified: each change is one PUT with expected version, nothing waits): module switches in Available modules,
  manager access switches, schedule auto-copy switch.
- Credentials: owner QuickBooks app keys (Client ID + Client Secret are a credential pair; never kept); passwords, bank account
  numbers, files and upload tokens everywhere; enrollment OTP. Enrollment names are typed before sign-in, outside the app shell.
- Unreachable: `operations/lottery-card.tsx` and `my-entries/lottery-history.tsx` are not rendered anywhere.

### What remains
- Browser tests prove the fuel scope, the lifecycle (F, G) and the H/I families listed above; the other new rows are verified by
  source review and by the existing e2e specs for those pages still passing. POS fix and cash undo Discard rely on the shared
  `discard()` (baseline write-back); they have no dedicated browser test yet.
- Device, usability, rollout and backup work are separate (traceability.md).
