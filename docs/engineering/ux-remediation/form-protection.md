# Form protection by inventory row (FX-06 / FX-07)

Updated 2026-12-06. Rows follow `inventory.md`. Protections:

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
| Corrections / cancellations (Operations dialog, My Entries) | Open | Open | Open | Done (`operations.correction`, `operations.cancellation`) | Dialog typing is short (reason, changed fields); guard/draft follow-up |
| Lottery day (day totals, scratch table, packs/cells, contributions) | Open | Open | N/A (no draftable text: number grids tied to the day's version) | Done (`lottery.day`) | `lottery-redesign` e2e passes with intents |
| Fuel ledger (start, day, deliveries, table, explanation, invoice cost) | Open | Open | N/A (grid values tied to versions) | Done (`fuel.ledger`) | Photo attach/remove calls are idempotent references (N/A); `fuel-ledger` e2e passes |
| EBT shift amounts | Open | Open | N/A (one amount per shift) | Done (`ebt.entry`) | `ebt-shifts` e2e passes |
| POS report capture / review / fix | Open | Open | N/A (files cannot be restored; the document id is the reference) | Done (`pos.report`) | Capture already keeps its key in a ref (`key.current`); `pos-reports` e2e passes |
| PNC receipt capture (receipt, typed total, send, reason) | Open | Open | N/A (photo is the source; evidence intake is a separate upload) | Done (`pnc.receipt`) | Evidence intake (`/evidence`) is an upload reference (N/A) |
| Hours: unscheduled work, decisions, cancel | Open | Open | Open | Done (`hours.unscheduled`) | Time logs (`/time-logs`) and force clock-out are not yet covered (Open) |
| Personal pay (read) | N/A | N/A | N/A | N/A | Read only (FX-01) |
| Team pay: record payment, advances decide / paid back | Open | Open | N/A (private payroll values are not drafted) | Done (`pay.record`, `pay.advance-decision`, `pay.advance`) | Rate and schedule changes are settings (see Settings row) |
| Own advances (request, cancel, repayments, allocations) | Open | Open | N/A (private) | Done (`pay.advance`, `pay.record`) | |
| Cash movements: pickups | Done | Done | Done (`amount`, `at`, `note`, `full`) | Done (`cash.pickup`, body `request_id` kept) | `cash-recovery` e2e: lost answer finished once with the same key and `request_id`; a different second pickup waits; kept on close and reload, forgotten after a confirmed save |
| Cash: conversion to PNC | N/A (one confirm button, no typing) | N/A | N/A | Done (`cash.conversion`) | |
| Cash: starting balance (start / change) | Done | Done | N/A (balances are not drafted online) | Done (`cash.start`) | |
| Cash: undo a movement | Open | Open | N/A | Done (`cash.undo`) | |
| Cash: weekend settings, manager access | N/A (immediate toggles with expected version; no typing) | N/A | N/A | N/A (setting state, not a money movement) | |
| Transfers between places | Done | Done | Done (`amount`, `date`, `note`; from/to choices fall back to defaults) | Done (`cash.transfer`, body `request_id` kept; scope = the place money leaves, or reaches when from the owner) | |
| Location setup / access / PNC / cash settings / shift pattern / entry rules | Open | Open | N/A | N/A (configuration with expected versions; conflicts refresh) | Consequential setup forms: guard follow-up |
| Operational settings, fuel setup, bank accounts | Open | Open | N/A | N/A (configuration) | |
| People (invite, membership, guests) | Open | Open | N/A | N/A (invitations are idempotent by key; no money) | |
| Schedules | Open | Open | N/A | N/A (versioned publish with expected version) | Builder state is large; guard follow-up |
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

**When no recovery record can be kept:** if intent preparation answers 404, 422 or 400 (the author's scope is narrower than the
write's own rule, for example an own-entry correction after leaving a location), the write is sent exactly as before and is simply
not listed for recovery (D-UX-29).

**What is still open:** guard / kept / draft on the dialog-heavy daily modules (corrections, lottery, fuel, EBT, POS/PNC, hours, team pay) and on consequential setup and schedule forms. Their original commands are protected (Recovery: Done), but unsent typing in those forms can still be lost when leaving.
