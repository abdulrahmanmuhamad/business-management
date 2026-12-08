# Form protection by inventory row (FX-06 / FX-07)

Updated 2026-12-07 (remaining-fixes PR; FX-07/02/06 closing PR). Rows follow `inventory.md`. Protections:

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
| Lottery day (day totals, scratch table, packs/cells, contributions) | Done (day totals) | Done (day totals, per day) | N/A (number grids tied to the day's version) | Done (`lottery.day`) | Scratch table closings save per row as typed (N/A) |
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
| Report filters / month close / reopen | N/A (filters live in the URL) | N/A | N/A | N/A (close/reopen are confirm actions) | |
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

**What is still open:** nothing in code. Fuel start date and start change, the fuel table edits and the month explanation (per product
and month), and Hours settings (per location) keep unsent typing in this app session, and the leave guard asks first. The lottery settings
are two switches saved the moment they change: nothing is ever unsent (N/A). Every money writer has recovery and is never sent without it,
and every form with typing protects it.
