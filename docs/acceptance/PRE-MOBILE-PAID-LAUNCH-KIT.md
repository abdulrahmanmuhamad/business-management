# Web, customer and mobile acceptance kit

Prepared 2026-12-08. **Procedures prepared; results not observed.** Use the exact
candidate in `docs/engineering/PRE-MOBILE-PAID-LAUNCH-STATUS.md`. This kit cannot
close an implementation, hosted CI, operational recovery or owner-approval gate.
Use synthetic businesses for fault tests and unfamiliar-participant study work.
Real operational acceptance uses authorized station records without introducing
fake financial transactions into their history.

## Evidence and stop rules

Create a private evidence packet per candidate, containing the commit and image
identities, configuration fingerprint without secrets, test start/end times with
timezone, device/browser versions, actor role, tenant/location IDs, task outcome,
request/job/receipt references and issues. Use anonymized participant IDs P1–P8.
Keep evidence outside public Git history. Do not record passwords, OTPs, passkey
material, tokens, private payroll, faces or customer originals in public reports.
Keep failed attempts; a retest is a new row with a link to the original issue.

Stop the affected rollout for wrong-business/location data, permission leaks,
duplicate or lost confirmed entries, changed financial history, unavailable
original evidence, unresolved saves, or a failed rollback/recovery gate. Preserve
references and follow the incident runbook; never “fix” a result by deleting
financial records or silently changing expected totals. A skipped/blocked task is
not a pass. An automated synthetic test is identified as such.

Use [launch-observations.csv](launch-observations.csv) for observed tasks and
[seven-location-rollout.csv](seven-location-rollout.csv) for all seven intended
locations. The blank rows are intentional; no real assignments were inferred.

## Real-device matrix (FX-12)

| Device | Required settings | Tasks and evidence |
|---|---|---|
| Real iPhone, Safari | Current supported OS/browser recorded; normal and large text; VoiceOver | D1–D9 below, screenshots with synthetic data, spoken-label/focus notes |
| Real Android, Chrome | OS/browser recorded; normal and large font/display; TalkBack | D1–D9, soft-keyboard behavior, back gesture and interrupted-network results |
| Desktop keyboard | Browser/version recorded; keyboard only; 200% zoom | Tab order, visible focus, dialog focus containment/return, complete core task |
| Home-screen launch on each phone | Add using the shipped Account security installation help | Correct start URL, session expiry/sign-in, return after backgrounding; no offline-posting promise |

1. **D1 Sign in and choose:** use the permitted sign-in path. Choose the named
   business and location deliberately; verify the heading before typing. Record
   the displayed names and role without exposing credentials.
2. **D2 Layout and keyboard:** use Home, Operations, My entries, Hours, Schedule,
   Pay and setup permitted to the role. Open every changed form; focus the last
   field with the software keyboard visible. Verify controls/errors/Save remain
   reachable, large text wraps, and wide tables scroll within their region.
3. **D3 Draft interruption:** type a synthetic Safe Drop, switch module/day and
   location, return, then close/Escape dialogs. Check values and isolation.
   Explicit Discard/Cancel must have its documented effect. Choose files again
   when required; a filename is not restored file content.
4. **D4 Confirmed save:** save once, inspect the visible record, request/receipt
   and authorized history; return to the form and confirm sent typing cleared.
   Type a newer value while a save is pending and confirm it remains unsent.
5. **D5 Lost response:** on a synthetic tenant only, interrupt connectivity during
   a save. Reconnect and use “Saves to check” / “Check and finish.” Verify the
   original command/key and exactly one record/evidence link. Do not create a
   replacement command to force success.
6. **D6 Expiry and revocation:** background until expiry or revoke the test device
   from an authorized second session. Foreground/request must require sign-in.
   Revoked business/support scope clears protected content. Record no token.
7. **D7 Screen reader:** announce business/location, labels, mandatory fields,
   validation/refusal, confirmation, busy state and dialog title. Test keyboard
   focus on open, validation, close and Escape; no hidden payroll read aloud.
8. **D8 Navigation:** Back returns to the expected page/context; changing business
   in another tab removes old protected content. Switching locations never saves
   a command to the newly selected place by accident.
9. **D9 Pay and source status:** distinguish payday from paid so far; distinguish
   POS received, PNC matched/explained and month closed with missing inputs.

Record failures by task and screen; do not infer device acceptance from a desktop
viewport emulation. The native development harness has a separate acceptance
gate and does not replace these web tests.

## First-use study (FX-13)

Use the existing [5–8-person study script](../engineering/ux-remediation/fx-13-first-use-study.md).
Recruit people unfamiliar with the current interface. Read goals without naming
buttons. Record unassisted/assisted/failed, active time excluding documented photo
upload time, hesitation, mistakes and facilitator help. Publish numerator and
denominator for each role/task/device, not a percentage without sample size.
Targets: at least 90% unassisted core T1–T9 completion; repeat T11 at most 30s;
zero wrong-business/location or lost acknowledged-draft incidents. Failures need
an issue, fix and fresh-participant retest where possible. Obtain appropriate
participant permission before recording; notes without personal recordings work.

## Seven-location rollout (FX-14)

The internal deployment group remains **five gas stations and two financially
separate restaurants**, with existing real IDs and legal entities preserved.
Populate every row of the rollout sheet from authorized configuration. Start
with representative gas and restaurant workflows, then complete all seven; the
initial sequence is not permission to reduce the final rollout scope.

For each location, the owner/manager verifies:

- Correct legal entity, location name/type/timezone/currency and start dates.
- Named owners/partners/managers and individual employees; least required
  feature/action/field grants; no other employee's payroll exposed.
- Published schedule, reporting duties and entry/correction policy, including
  legitimate own-entry correction after shift access ends.
- Gas: one configured PNC safe with verified source mapping, separate Regular
  Safe, configured fuel grades/tanks/start readings and optional EBT/lottery.
  Restaurant: no gas-only cards, financially separate from co-located gas.
- Current setup checklist is truthful; missing provider/source/staffing facts
  remain visible; no copied station defaults presented as verified.
- Named operator and backup contact, recovery instructions and known limits.
- Exact candidate release and staged smoke results; rollback decision and
  current recoverable backup recorded before increasing rollout.

### Two actual close cycles

Use two consecutive real operational cycles after the candidate is deployed.
Record each business date **and** independent PNC interval/timezone. For every
location collect expected/received POS source state; exact categorized Safe Drop
and non-payroll/policy-authorized payout reconciliation; EBT as tender breakdown;
lottery Actual−Registered per row; fuel opening+deliveries−sold and measured
closing; PNC receipt−recorded PNC drops with coverage; missing-input checklist,
month version/provenance where applicable. Review corrections/cancellations and
original authors/revisions/evidence without rewriting originals. Note the
manager's review separately from report receipt and reconciliation. Record who
accepted the result and any unresolved discrepancy. No genuine data is fabricated
to demonstrate a module that was not used in those cycles.

### One actual payroll review

Authorized owner/payroll reviewer compares rates/effective dates, actual worked
intervals, breaks, overtime presentation and payday period with approved source
records. Review pending/rejected extra-work exceptions separately. Reconcile
earned/paid/due, allocations/advances/repayments and corresponding record-only
location payout once. Verify privacy from an employee account. The application
does not transmit wages or file payroll taxes. Sign discrepancies/issues before
the owner accepts this gate.

## Two unrelated external pilots (SV-07)

Use two independent businesses with explicit owner consent and separate customer
IDs. Do not relabel two internal locations as two customers. Synthetic onboarding
tests are prerequisites; real pilot acceptance is a separate observed result.

| Stage | Action | Required observation |
|---|---|---|
| Enrollment | Operator initiates intended owner's verification/acceptance, provisions first entity/location and resumes setup | One receipt/tenant for retries; changed intent refused; operator acquires no finance membership |
| Shared person | A consenting test person belongs to both with different approved roles | Business names correct; no role union, draft/cache/file/notification/export crossover |
| Routine work | Record permitted operations and attach evidence | One authoritative command/result with source/author/history preserved |
| Plan and limits | Inspect configured test plan/location quantity; reach synthetic OCR/export/storage/API allowance | Server enforces purchased allowance independently of permission; useful warning; manual fallback remains where permitted |
| Billing test | Test checkout/portal, trial, upgrade/downgrade/quantity, failure/grace/recovery/cancellation | Redirect alone grants nothing; verified reconciled state/receipts; reordered duplicates safe; no live charge |
| Report/support | Report a failed test save/job, diagnose with references, request owner-approved time-limited support | Actual operator attribution; no business read before grant; resolution/retry recorded; expiry/revocation effective |
| Complete export | Owner requests asynchronous full customer data+private evidence export | Coverage/version/checksum manifest; current authority checked during preparation and download; other customer excluded |
| Offboard | Cancel service and review approved effective dates/access/retention | Explicit state/history; no deletion of financial history; permitted export/recovery rights and pending saves honored |

Run provider webhooks against test endpoints using test keys. A real invoice,
charge, customer email or SMS requires its separate owner authorization.

## Genuine source compatibility

For every claimed POS/PNC format, retain permitted original sample privately with
equipment/model/export version, source account/channel, sample permission,
location mapping, currency and timezone. Compare parsed report ID, actual period,
the exact supported total and immutable evidence checksum with the original.
Test ambiguous/missing/conflicting fields and duplicate/revised reports. PNC uses
the configured single-safe identity, half-open local intervals and exact Day
Totals/Total; Report Printed and small Day Report counters are not substitutes.
Record tested formats, limits and fallback. A parser fixture or generic connector
test is not live equipment/provider verification. QuickBooks activation is not a
release prerequisite.

## Production approval packet

Engineering supplies the exact merged candidate, hosted CI/review links,
additive migration list/checksums and restore-forward compatibility, staging
release/health/authenticated workflow evidence, runtime-role audit, measured
capacity envelope, offsite/restore/alert evidence, approved policy configuration,
integration support matrix and unresolved nonblocking improvements.

Before production, follow the existing
[staging preflight/deploy/rollback runbook](../runbooks/staging-deployment.md)
to verify immutable images/configuration, storage/DB readiness, credentials and
rollback compatibility in the approved target. Do not point a fault/restore/load
test at production. The release checklist in the master status is the final
signoff. Record owner approval for the **exact SHA**, target, deployment window
and rollback triggers. Deployment approval does not activate live billing or
authorize deletion/communications/purchases. After authorized deployment, smoke
sign-in, named workspace selection, authorized read, an owner-approved reversible
operational verification and worker readiness; compare release identity. Escalate
on gate failure and use the compatible rollback or reviewed restore-forward
procedure, preserving DB/evidence/history.
