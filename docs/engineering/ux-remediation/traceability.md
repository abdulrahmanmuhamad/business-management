# Finding → task → evidence traceability (immediate fix program)

Updated 2026-12-05. Status words follow the plan: **In review** = PR open with code and tests; **Verified** = hosted `BM quality` passed on
the PR head and the item's acceptance evidence exists; **Blocked** = an exact missing dependency is named. Nothing here is **Released**:
no PR is merged and nothing is deployed (D-UX-01). "Local" = this session's Node 22 / PostgreSQL 16 focused runs (D-UX-02, D-UX-14).

## Finding coverage

| Finding | Tasks | Where it stands |
|---|---|---|
| UX-01 stale/misleading pay | FX-01 | Fixed; hosted CI proved a payment made elsewhere appears on return |
| UX-02 lost drafts / uncertain retries | FX-06, FX-07 | Fixed for Safe Drop and Payout (in-memory sessions, online drafts, original-command recovery); other inventory forms still to adopt the same hooks |
| UX-03 misleading Configured badge | FX-08, FX-09 | Fixed: server-derived readiness and a setup checklist |
| UX-04 implicit first location | FX-03 | Fixed for setup, cash and guests |
| UX-05 UUID business labels | FX-04 | Fixed, with cross-tab clearing |
| UX-06 fragmented navigation/setup | FX-09, FX-10 | Fixed: setup hub, grouped menu, route-context policy |
| UX-07 unhelpful errors | FX-02, OP-04 | Fixed: next steps, attempt references that resolve, Report a problem, operator lookup; per-field focus from server field errors remains |
| UX-08 links to denied features | FX-05 | Fixed for Cash and Money transfers |
| UX-09 confusing completion terms | FX-11 | Partly fixed (PNC sign label, window wording, Closed with missing inputs); open-month pre-close checklist remains |
| UX-10 unproven first use/device access | FX-12, FX-13, FX-14 | Automated phone/keyboard checks added; real devices and participants **blocked** |
| SA-03 isolation (new surfaces) | FX-03, FX-04, FX-05, FX-07, FX-08 | Negative cases added for every new function (other business, colleague, revoked, employee) |
| SA-04 support operations | OP-04 | Technical health, problem reports, attempt lookup |
| SA-05 recovery gap | OP-01, OP-02, OP-03 | Inventory done; off-host and drill **blocked** on provider access and a recovery host |

## Task evidence

| Task | PR (base) | Commits (non-merge) | Migration | Tests added or changed | Hosted CI on head | Acceptance status | Blocker / owner action |
|---|---|---|---|---|---|---|---|
| FX-00 | #264 (main) | 9bc8a5fe, 7fc4a038 | — | — | 47489400261 success | **Verified** (every finding has a current status; environment and pre-existing results recorded) | — |
| FX-01 | #265 (#264) | 9d48108e, 26ff7384 | — | unit `my-pay-wording`; e2e `pay-redesign` extended (return refresh, stale label + Retry, out-of-order, 403 clears) | 47499194581 success | **Verified** | — |
| FX-02 | #266 (#265) | e153b3a4, da84d152 | 234 `request_traces_and_problem_reports` | unit `api-errors`, `request-trace` (real node:http); integration `request-traces`; e2e `request-reference` | 47500579348 success | **Verified**, except focus on per-field server errors (server returns one message for INVALID_FIELDS) | Follow-up: field-level error replies |
| FX-03 | #267 (#266) | 2079a8c0 | — | e2e `explicit-location` | 47500578806 success | **Verified** | — |
| FX-04 | #268 (#267) | 26747384, e0638ce3, 854d9d02 | 235 `business_directory_and_selection` | integration `business-directory` (incl. lock-barrier revocation race); e2e `business-names` | 47501263519 success | **Verified** | — |
| FX-05 | #269 (#268) | ba61940a | 236 `navigation_capabilities` | unit `shell-capabilities` (+5); integration `navigation-capabilities`; e2e `menu-capabilities` | 47501263106 success | **Verified** | — |
| FX-06 | #270 (#269) | 81b56371, 49388409 | — | e2e `form-sessions` | 47507806178 success (after 49388409: a reset cancels the pending restore write) | **Verified** for Safe Drop + Payout | Remaining inventory forms (lottery, fuel, EBT, hours, pay dialogs, settings) to adopt `useFormSession` |
| FX-07 | #271 (#270) | bcf5e7f6, 1ee1f011, 663736f9, 0280f464, 694b3578 | 237 `form_drafts_and_submission_intents` | integration `drafts-and-intents` (CAS, convergence, changed-payload refusal, outstanding block, isolation, revocation); e2e `draft-recovery` (reload draft; lost answer after commit → one effect, same key) | 47507808929 success (earlier failure was a real restore/reset race, fixed in 694b3578 with a reproducing test) | **Verified** for Safe Drop + Payout | Same adoption remainder as FX-06; cash/transfer adapters (body `request_id`) not yet routed through intents |
| FX-08 | #272 (#271) | fea77047 | 238 `location_setup_readiness` | integration `setup-readiness`; e2e `setup-readiness` | 47507813595 success | **Verified** | — |
| FX-09 | #275 (#274) | cb2236f8 | — | unit `setup-hub`; e2e `setup-hub` | 47507818297 success | **Verified** | — |
| FX-10 | #276 (#275) | 6b572f24 | — | unit `route-context`, `ui-shell` (deliberate group change); e2e `route-context` | 47507818502 success | **Verified** | — |
| FX-11 | #277 (#276) | 81780ff5 | — | unit `pnc-csv-sign`; e2e `months` (deliberate label change) | 47507822336 success | **Verified** (partial scope) | Open-month pre-close checklist needs a new projection |
| FX-12 | #278 (#277) | b5d9614f | — | e2e `phone-access-new-screens` | 47507825037 success | Automated part **Verified**; real-device acceptance **Blocked** | Owner: real iPhone and Android, testers |
| FX-13 | this PR | — | — | study kit `fx-13-first-use-study.md` | — | **Blocked** | Owner: 5–8 unfamiliar participants and devices |
| FX-14 | this PR | — | — | — | — | **Blocked** | Owner/lead: review and merge #264–#278 and #273; approve staging deploy of the candidate; rollout to 7 locations; observe 2 close cycles and a payroll review |
| OP-01 | #273 (#264) | 010a2963 | — | unit `staging-deployment` (unchanged, passes) | 47501851956 success | **Blocked** (inventory from available evidence done) | Owner: run `recovery-status.sh` on the host |
| OP-02 | this PR (prep) | — | — | — | — | **Blocked** | Owner: Spaces bucket and keys, signing key, alert recipient |
| OP-03 | this PR (prep) | — | — | — | — | **Blocked** | Owner: isolated recovery host, offline identity custody |
| OP-04 | #274 (#272) | 872d398e | 239 `platform_health` | unit `platform-health`; integration `request-traces` (+health); e2e `report-problem` | 47507815133 success | **Verified** | Backup line reads receipts only if `BM_BACKUP_RECEIPTS_DIR` is mounted (otherwise Unknown) |

Migration head after this program: `239_platform_health.sql` (234–239 new, forward-only, additive; 001–233 unchanged).

## Pre-existing timing-dependent tests seen during this program

Not changed and not caused by this program; each passed on re-run or on the branches stacked above it.

- `support-grants.spec.ts:33` expects the 31st request to get 429. The limiter (`apps/web/lib/business-rate-limit.ts`) uses clock-aligned
  fixed windows, so when the 31 requests straddle a window boundary the 31st is allowed (seen once: 200). Untouched since before 3f80476.
- `station-fixes.spec.ts:46` depends on when the background PNC receipt job finishes (see 502038ee). Seen once on OP-04; passed 3/3
  locally and on FX-09 to FX-11 in CI, which contain the OP-04 code.
- `fe04-owner.spec.ts:95` failed once on FX-06 (5 s wait for `Manage access` to disappear). FX-06 does not touch administration; it
  passed locally alone and in file order, and on the next hosted run.
