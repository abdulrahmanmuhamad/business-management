# Design and process decisions (UX remediation program)

Each entry: decision, reason, consequence. Routine engineering choices are not listed.

## D-UX-01: Stacked, reviewable PRs; no self-merge, no deployment
Each work item is one PR whose base is the previous item's branch (`ux/fx-00-baseline` → `ux/fx-01-my-pay` → …), matching the
repository's stacked-branch practice (#253–#262). `AGENTS.md` requires lead/QA approval before merge and human approval before a
production release, so this program opens PRs and records hosted CI but **does not merge, deploy, or run staging workflows**.
Consequence: "Released" status is not reached by this program; FX-14's rollout is an owner action.

## D-UX-02: Authoritative gate is hosted CI
The session cannot run the pinned Node 24.21.0 / PostgreSQL 18.6 (see README §2). Local runs on Node 22 / PostgreSQL 16 are focused
development evidence. Every PR's acceptance cites its hosted `BM quality` result on the PR head SHA.

## D-UX-03: Partner work is not touched
Open PR #263 (`ops/staging-prune-step`) edits the root-owned staging helper and deploy workflow. Operational changes in OP-01/OP-02 add
new files and document the helper/workflow lines to add after #263 merges, instead of editing the same files concurrently.

## D-UX-04 (FX-01): Reuse the shared read hook; key by workspace
My pay uses the existing `useAuthorizedRead(..., { refreshOnSave: true })` and the existing refresh signal (save here or in another tab,
return to screen, back/forward, 30 s). No new timer. The page keys the component by `user:tenant`, so a business switch remounts it and the
hook's generation guard discards any late answer. A manual "Check again" always runs, and an older in-flight answer is ignored when a newer
check has started.

## D-UX-05 (FX-01): Payday wording
Period end is the scheduled payday, not evidence of payment. Headings say "Payday {date}"; the paid figure reads "Paid so far · Nothing yet"
when nothing is recorded; payment lines say "Payment recorded {actual payment date}". Schedule text says "Weekly, payday Friday". No pay
calculation or period rule changed.

## D-UX-06 (FX-02): Ingress request context through Node HTTP diagnostics channels, not a Next.js proxy
A Next.js `proxy.ts` buffers request bodies (10 MB default, truncating above it), which would put large evidence uploads at risk.
`instrumentation.ts` instead subscribes to Node's documented `http.server.request.start` channel. That creates or accepts one attempt
reference per `/api/` attempt, echoes it as `x-bm-request-id`, and records the final status on `close`. No route file changed and no
body is read. The reference is per attempt and does not replace the financial key. Each attempt of one command shares the stored
idempotency-key **hash**, so "the same attempt and command" resolves from either side. Legacy `request_id` values in error bodies are left
unchanged for compatibility; the client prefers the echoed header.

## D-UX-07 (FX-02): Trace store scope
`bm.request_traces` (migration 234) keeps every mutation attempt (so a lost response can be resolved) plus failed, aborted, 409/429 and
slow reads. It holds technical metadata only, has 30-day rolling retention, is written through a bounded, never-blocking queue, and is
readable only by an active platform administrator (`bm.request_trace_lookup`). The queue drops the oldest record under pressure and logs
the count instead of delaying requests.

## D-UX-08 (FX-02): Additive error presentation
`ApiRequestError(message, status)` keeps its constructor and fields. New optional `details` carry code, attempt reference, Retry-After,
field errors, method and idempotency key. The message shown by existing forms remains the server's (or browser's) wording first. A
next step is added only for families the server cannot word (connection, server failure, sign-in, rate limit, closed period, pending
evidence), and a short reference is added where support may need it. Field, conflict and permission messages are unchanged.
A 401 anywhere raises one "Your sign-in ended · Sign in" banner; protected reads already clear on 401.

## D-UX-09 (FX-03): Which pages need an exact location
Location-specific editors (Operational setup, location-scoped legacy administration, Cash, Guests) never pick the first location on
All locations. They show the authorized locations (`ChooseLocation`) or an in-page "Choose a location" placeholder, and load or change
nothing until one is chosen. With exactly one authorized location there is nothing to choose. Business-wide pages (People, Locations,
Legal entities, Support) keep working on All locations. Their remaining location defaults are visible, editable choices (People's
"Selected location" select); the Support invitation no longer pre-checks a location on All locations. Documents keeps its visible in-page
location picker for browsing; uploads go to the visibly selected place. The server already scopes every location-specific write by
the explicit location ID in its path or body, so the explicit-target rule remains even if the picker presentation is reverted.
Cash ignores a reply for a location the person has switched away from (the save itself went to the location captured at submit).

## D-UX-10 (FX-04): Business names without broadening a read policy
`bm.business_directory(sid)` visits only the session user's own active memberships. For each one it sets the tenant context and reads that
single business's name under the unchanged `tenant_isolation` policy. `bm_queue_executor` gets column SELECT on `bm.tenants(id, name)`,
and RLS still applies to it. No policy was broadened. Selection moved into `bm.session_select_business`, which locks the membership
`FOR SHARE` while it updates the session, so a removal that commits first wins and a racing one cannot leave a stale selection. The
legacy `/api/v1/me/tenants` reply is unchanged.

## D-UX-11 (FX-04): Other tabs leave on a business switch
The session cookie is shared by every tab, so after a switch the other tabs' requests already run under the new business. Each tab's
`WorkspaceSync` listens on a `bm.workspace` BroadcastChannel. When another tab switches, it makes itself inert and replaces itself with
the new business's start page. No old screen, late reply or unsent old-business form stays usable. Drafts are never copied across
businesses; FX-06 retains unsent values per business before the reload.

## D-UX-12 (FX-05): Cash menu entries use the cash workflow's own rule
`bm.navigation_capabilities(sid, location_ids)` (migration 236) answers, per selected location of the session's business, whether
`bm.cash_level > 0`. That is the same function every cash read and command uses: owner/partner, or an active manager of that location
whom the owner has not turned off. The transfers page is readable exactly when one such place exists, so Cash and Money transfers share the
per-location answer. Generic Operations view no longer implies them. A missing or failed read leaves both links out and shows a short
"could not be checked" note. Support sessions and employees never get them. Other menu items keep their existing grant-based rules.
Transaction authorization is unchanged.

## D-UX-13 (FX-06): Form sessions in memory first; a leave decision only promises what is true
`useFormSession` keeps allowlisted typed values per (form kind, location, business day) in the tab's memory. Restoring sets values through
the native setter and dispatches input/change, so it works for both uncontrolled and React-controlled fields. Files, passwords, hidden
values and blob previews are never kept. A successful save already resets these forms, and the reset clears what was kept. Nothing goes to
browser storage. Module/day tabs and Back (in-page history) keep values with no prompt. The shell's location Apply keeps them per location
and asks only about forms on screen. Menu links are full page loads, which cannot keep memory, so they offer only Stay or Discard. The
business switch discards (typing is never carried to another business). `beforeunload` is registered only while something is unsaved,
as a secondary warning. Leave decisions are serialized: repeated clicks join the open question. No history or router API is patched;
link clicks are intercepted in the capture phase, and modified/new-tab clicks are untouched. Adopted first on Daily Operations' New Safe
Drop and New Payout. Other inventory forms adopt the same hook (`traceability.md` lists coverage).

## D-UX-14: PostgreSQL 16 cannot exercise financial writes locally
On PostgreSQL 16 every financial command fails at COMMIT with `permission denied for table operation_records`. That version runs deferred
triggers as the session role (`bm_app`) instead of the role that queued them, which PostgreSQL 18 changed. The failure is identical on the
unmodified baseline. Financial-write browser evidence for this program therefore comes from hosted CI on PostgreSQL 18.6.

## D-UX-15 (FX-07): Recovery re-sends the original command; the server store holds it, the browser holds nothing
Every financial writer here already stores its response under (tenant, actor, operation, idempotency key). The cash writers do the
same through their body `request_id` receipts. Re-sending the **exact** original request with the same key therefore either performs it
once or returns the stored receipt. The route and writer recheck current authority, closed periods and correction limits first, and a
changed body refuses. FX-07 adds no second financial truth. `bm.submission_intents` (migration 237) keeps the original method, path,
body, key and large-amount confirmation server-side, owner-only and behind current location authority. It is written **before** the
command is sent; if it cannot be written, nothing is sent. The "Saves to check" panel lists the author's unresolved intents after any
reload or return and re-sends them only when the person presses "Check and finish". It never replays automatically, never mints a new key
and never edits the entry. A 409 means "still processing or needs a look" and is kept open for investigation, not overwritten. While an
intent is open, a *different* new entry for the same form and location refuses (`INTENT_OUTSTANDING`), so a second effect cannot be
created before the first is known. Once resolved, an identical intentional entry gets a new key and is a separate effect.
Browser storage holds nothing: the server lists open intents by session.

## D-UX-16 (FX-07): Online drafts
`bm.form_drafts` holds the author's allowlisted typed values per form, location and business day for 24 hours. Saves use
compare-and-set revisions, so a second tab or device gets a conflict notice instead of overwriting. "Draft saved" appears only after the
server acknowledges the save. An acknowledged draft is not "unsaved", so links leave without asking. A confirmed save (form reset) or
Discard deletes the draft. Discarding never cancels a posted transaction. Adopted on New Safe Drop and New Payout first, with the same
allowlists as the in-memory sessions.

## D-UX-17 (FX-08): Readiness checks and their scope
Readiness version 1 (migration 238) checks only what the current rules require:
- legal entity; valid time zone and business-day cutoff;
- for gas stations only: exactly one active PNC safe (D-41) and its printed Site Name mapping (D-43);
- at least one active assignment;
- once people are assigned, a location pay schedule and a rate for every active assignment.
Optional modules (EBT, Lottery, fuel tanks) never block, and restaurants get no gas-only checks. POS source mapping is not a required
check because POS capture works without it. Status is Draft (nothing set up), Setup needed, or Ready, computed on every read, with nothing
stored or backfilled. Managers get the pay checks as `redacted`, with no counts. One bounded batch read
(`GET /api/v1/setup-readiness?location=…`, ≤50) replaces seven per-location reads. The plan's per-location path was not added, to avoid
fan-out on a seven-location list. A failed read shows Unavailable, never Ready.

## D-UX-18 (OP-04): Honest service states and where each fact comes from
The technical page shows healthy, degraded, unconfigured or unknown per part. Job and delivery state come from durable rows (migration 239,
`bm.platform_health`), using the same unresolved-job rule as worker readiness, so another job succeeding never clears a failure. Provider
lines read only whether a setting is present: capture-mode mail is "not configured", and a missing setting is "unknown". The backup line
reads **verification receipts** (written only after an authenticated verification), aged by the set's own UTC name, from
`BM_BACKUP_RECEIPTS_DIR` if the operator mounts it read-only. Otherwise it says unknown and points to `recovery-status.sh`. It never says
healthy from a folder time, and off-host status is not inferred here. Worker liveness is not probed from the web process; the job rows are
the measured signal. "Report a problem" sends the person's words, the page (identifiers stripped on the server), the location being
viewed, and the references of recent failed attempts on that page. The server fills the app version itself. Business scope comes from
the session. No payload or screenshot is sent. The operator looks attempts up by reference or by entry key, and the other attempts of
the same command come with them, plus advice: "Check and finish" when accepted or unconfirmed, a fresh entry only after a definite
refusal. Business-data inspection still needs the existing owner-approved support grant.

## D-UX-19 (FX-09): The setup hub links to editors instead of copying them
`/setup?location=…` lists five steps: identity and calendar, modules, PNC source (gas stations only), people and access, and shifts and
pay. Each step's state comes from the FX-08 readiness checks read at that moment, so no wizard completion flag can go stale. "Modules"
is marked optional and never blocks. Pay steps are owner-only; a manager sees "The owner sets this up" and no detail. Each step opens
the existing editor (settings, administration, pay), so save logic, calendar-change restrictions and effective dates stay where they
already are. The page cannot create locations, safes or grants, switch on integrations, or assign permissions. The review section shows
worked examples of the business day and the half-open PNC window, which is described as separate from the business day. Entry points:
the Locations list ("Setup checklist") and Operational setup. All locations goes through `ChooseLocation`.

## D-UX-20 (FX-10): Menu groups and the route-context registry
Owner and manager menus use the plan's groups: Today, Team (People moves here), Money (cash, transfers, vendors), Reports (reports,
documents) and Settings (locations, location settings, operational setup), with Me kept for the personal workspace. Labels, IDs and
addresses are unchanged, so every deep link still opens under current authority. Employee, accountant and support shells are untouched.
`lib/route-context.ts` is the one place that decides what survives a location switch. Per route, it keeps an allowlist of validated
fields (a real calendar date, a known module, tab or view) and drops record or document IDs, cursors, searches and anything unknown.
No route keeps a PNC window field, so a reporting window is never turned into a business date. The bottom phone bar stays employee-only;
owners and managers keep the existing menu sheet rather than a bottom bar with the whole owner sidebar.

## D-UX-21 (FX-11): What already existed, and what changed
The canonical states are already separate in the current code, so they are credited, not rebuilt:
- POS evidence received, extraction/reading, sent to manager, done: `my-work.tsx` (UXN-06) already leaves "sent to manager" and "reading"
  out of the employee's count.
- PNC open, matched, difference, explained, no receipt: freshness and period labels come from migrations 213, 218 and 230.
- Month closed, version and provenance: migrations 189, 194, 205, 209 and 232.
This item fixed three presentation defects:
1. The PNC CSV export header said "drops - receipt" while the server (migration 180) and the scope rule compute **receipt − drops**.
   The export now says "Difference (receipt − drops)", with a regression test.
2. The PNC note now names the time zone, the half-open interval, the formula, and that a PNC day is not a business day.
3. "Provisional" months now read "Closed with missing inputs" and keep the existing link to what was missing. The automatic close,
   reopen rules, frozen copy and provenance are unchanged.
Not done: a pre-close missing-input checklist for **open** months. It needs a new month projection of open-month inputs and remains
listed in `traceability.md`.

## D-UX-22 (FX-12): What automated checks can and cannot show
Automated browser checks cover the screens this program added or changed, at 320, 390 and 768 px:
- no page-level side scroll; wide tables scroll inside `.table-scroll`;
- touch targets of at least about 44 px;
- dialogs take focus, close with Escape and return focus to their opener (Escape inside Report a problem no longer also closes the
  surrounding account menu).
Install help for iPhone/iPad Safari and Android Chrome is on Account security, with the browser's own prompt when offered. The
connectivity wording is accurate: saving needs a connection, a confirmed entry is saved, unsent typing can be lost, and a dropped save
is checked and finished without double posting. These checks do **not** establish screen-reader quality, large-text/zoom behaviour on
real devices, soft-keyboard overlap, or home-screen launch on a real iPhone or Android. Those acceptance criteria stay **Blocked on real
devices and testers** (FX-12/FX-13). English is the only shipped language; no translation was added.

## D-UX-23 (follow-up program, 6 Dec 2026): PRs target main; stacked by content, not by base
The first program stacked PR bases (`ux/fx-00` ← `ux/fx-01` ← …), and the PRs were merged into each other's branches, not main.
That needed two extra PRs (#281, #282) to land on main. The follow-up PRs all target `main`. Where one needs another's migration
number, it contains the earlier branch and says so. Merge order: #283 (R1, 240) → #284 (FX-02) → #285 (FX-06/07, 241) → #286
(FX-11, 242) → the record PR. Each later diff then shrinks to its own change. The user's deploy instruction of 6 Dec covered
staging for #264–#282. These PRs are drafts awaiting review.

## D-UX-24 (R1): One unresolved save per author + location + form is a database rule
The reported race was reproduced: two tabs with different keys could both pass a check-then-insert. A partial unique index on
prepared intents makes the database the authority. The function turns the index violation into the same 409 the check gives, or
converges for the same key. Pre-existing duplicates are not deleted or resolved: the earliest stays in the index and later ones are
marked `scope_legacy`, still listed for checking. No money is touched. Separate entries with the same amount stay possible after
resolution: this is not amount-based deduplication.

## D-UX-25 (FX-02): Field problems are explained after the parser refuses, never instead of it
Acceptance stays with the strict domain parsers. `*FieldProblems` functions run only on a refused body and name the person's own
fields. Codes and statuses are unchanged; `fields` is additive in the contract. On the client, a server mark uses the browser's own
validity message (announced, focusable) and is cleared on edit and before any new submit attempt, so it can never block a retry.
Validation refusals show no support reference on screen (the person can fix them); the attempt is still traced.

## D-UX-26 (FX-06/07): Recovery first for every money writer; typing protection where the form allows it
Every inventory money writer now records its original command (method, path, body including cash/transfer `request_id`, key).
That is the exactly-once guarantee and matters most. Guard/kept/draft typing protection was added where forms are named-field or
sheet forms (Safe Drop, Payout, cash pickup, transfer, starting balance). The dialog-heavy daily modules keep recovery only for now,
and `form-protection.md` lists each row. A next save in the same scope waits up to 5 s for the previous outcome to be recorded, so
the one-unresolved rule never treats a finished save as uncertain. A record without a valid location id gets no intent rather than
a failing preparation.

## D-UX-27 (FX-11): The pre-close checklist uses the close rule's own projections
The checklist reads `bm.acct_days` and `bm.acct_deliveries`, the same projections `bm.month_copy_missing` uses at close. What it
lists is therefore exactly what would be flagged. A location that has never sent a POS day report is "not in use", not "missing";
the close rule agrees. Visibility is the Months page's (`bm.month_owner_context`). PNC windows are not involved.

## D-UX-28 (OP-01): Backups run with the running release's SHA; a read-only recovery-status step needs one helper reinstall
Observed on staging: a backup run with a not-yet-deployed candidate SHA fails harmlessly, and the running SHA succeeds. The deploy
user cannot read `/opt/laila26` beyond the release helper, so the read-only `recovery-status.sh` is offered as a helper step.
Installing the helper is a root action on the host and stays with the owner.

## D-UX-29 (FX-06/07 fixes from hosted CI): typing is never lost to the session hook; a missing recovery record never blocks a write
- The form-session listener sits below React's root. Its first dirty-state update now runs after the event has finished dispatching,
  so a controlled field keeps the value React is about to read. Before this, the first keystroke in a controlled form was lost
  (hosted run 47735104346, starting balance saved $0; caught before merge).
- The draft/intent scope (active assignment today) is narrower than some writers' own rules, for example own-entry corrections
  within 36 h after leaving a location. When preparation answers 404, 422, or route 400, the write is sent exactly as before
  and its own route decides; only the recovery list does not show it. A transport failure, 401, `intent_outstanding` and
  `intent_changed` still stop the send.

## D-UX-30 (owner, 7 Dec 2026): no save without its recovery record (replaces the second point of D-UX-29)
- The app no longer sends a save whose recovery record could not be kept. Any refusal from the preparation step (404, 422,
  400, or an older server's `recorded: false`) stops the save with "Not sent: … Nothing was saved." It is reported to the
  form as a refusal (409), not as lost access, so the form keeps its typing and its message.
- The legitimate case behind D-UX-29 is solved on the server instead (migration 245). Corrections and cancellations of the
  author's own entries (`operations.correction`, `operations.cancellation`, `hours.time-log`) may keep their record at a
  location where the author has worked, and the author still sees them in "Saves to check". Every other form keeps the
  current-authority rule, so nothing is listed once access ends.
- The write's own route still decides on every send; the record only holds the author's own command.

## D-UX-31 (7 Dec 2026): a support session keeps no typing
- Forms kept in this app session (`KeptForm`, `useKeptForm`) keep nothing under a support session. A support administrator acts
  for the business only on the screen in front of them, and a location switch discards what was typed. This is the existing R1
  rule (`bm025b-support-expiry`), now held for every kept form, including the setup cards that were already kept.

## D-UX-32 (8 Dec 2026): a save clears only the form it came from
- Kept typing is forgotten only by a confirmed save that carries the submission token of that form (`KeptForm`), or by the
  form's own `confirmSaved()` after its save resolved. Any other save, a validation failure, a cancelled confirm and a failed
  save keep it.
- If more was typed after the save was sent, the newer typing stays kept.
- Discard, Cancel, a confirmed save and a business switch end the scope's generation: a delayed restore or draft reply from
  before never brings values back.
- Dialogs keep typing on Close/Escape; explicit Cancel or "Discard it" discards. Nothing is autosaved by this change.

## D-UX-33 (8 Dec 2026): online drafts are written and removed in order; Discard returns the first values
- Per draft scope, a draft write, its cleanup and the next write go to the server one after another; the acknowledged
  revision is kept per scope. Removing a draft uses the exact revision this tab saw, so it never deletes a newer one.
- A Discard, confirmed save or business switch while a draft write is pending removes what that write committed.
- "First values" (what Discard puts back) are what the form showed when the person started on it; typing that arrived
  before the form was listening is kept, and the page's own defaults are its first values.
- No new service, schema or dependency; no autosave of business entries.
