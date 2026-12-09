# License feature and existing PR integration

Owner direction, 8 December 2026: finish the six existing PRs, merge only after
required checks succeed, verify staging, and stop before further SMS work. The
other coding session was paused so this sequence has one integration owner.
This record covers this batch; the broader pre-mobile/paid-launch register remains
open for work outside these PRs.

## Dependency sequence

1. PR307 preserves the exact published PR302, PR303 and PR305 ancestor heads.
   Its combined gate verifies those changes together with export streaming,
   notification lock ordering, resource authority and bounded capture.
2. PR309 follows that dependency with Hours/Pay draft protection, the newer-choice
   acknowledgement fix, and retained extra-hours cancellation notes.
3. PR301 adds reviewed license records, renewal instructions, retained originals,
   and configurable email/app reminders to the combined schema.
4. Stop before SMS wiring, verified phone/consent state, callbacks, provisioning
   or activation. Existing inactive adapter work is not a working SMS channel.

## Migration allocation

| Number | Reviewed source |
|---|---|
| 256 | Resource context after waits |
| 257 | Bounded customer archive capture |
| 258 | Unscheduled-work cancellation notes and original retry intent |
| 259 | Location licenses and reminder/archive integration |

Migrations001–255 retain their existing bytes. The original unmerged license246
is renamed; the published onboarding246 remains unchanged. The paused session's
unpublished lifecycle259 draft is not included or modified. It must be rebased
and assigned a new approved contiguous number before any later integration.
Build/backup/restore identities continue to derive from the exact tracked source
inventory; no numbering gaps or historical manifest relabeling are allowed.

## Verification boundaries

- The export composition passed99 PostgreSQL and45 focused unit/contract cases.
  Its preceding CI fixture repair passed54 PostgreSQL cases. Independent source
  review approved the exact composition; fresh full hosted checks remain required.
- Cancellation persistence passed45 PostgreSQL and4 workforce unit cases on a
  quiet final run. An earlier44/45 timeout remains failed evidence. No timeout or
  assertion was weakened. Its response contract changes only the independent
  nullable cancellation note in the shared definition and four inline responses.
- The Pay checkbox regression preserves later selections through an acknowledged
  command and failed refresh. Source review, lint and types passed before final
  composition; the existing browser regression must execute on the final source.
- License schema integration passed72 PostgreSQL cases, including an actually
  reproduced scheduler/PNC deadlock and its correction, complete archive coverage,
  retained originals, redaction and tenant isolation. Earlier license unit/release
  runs belong to their exact intermediate tree, not the final numbered release.
- Local production build attempts exited137 before browser execution. The separate
  development diagnostic also failed before browser execution. Neither establishes
  a browser pass. A later focused rerun hit a full shared temporary filesystem;
  subsequent task checks use a separate task-owned temporary directory. Failed
  attempts remain failed evidence.

Required remaining release evidence: current full PR checks, exact merged source,
merged-candidate checks, all newly relevant browser cases, final independent
composition review, and staging deployment/health of the recorded candidate.
Provider tests with mocks do not prove real Haiku/email/push/device delivery.

## Hosted browser corrections after the first composed license gate

The first combined license gate at af88d9be passed1468 unit cases and1592
PostgreSQL cases. Both new license browsers passed. The overall browser gate
failed (406 passed, six failures), so this result did not authorize a merge.

The failures exposed an acknowledged rate being resubmitted after a separate pay
schedule refusal and a repayment dialog using a stale list balance. The repair
retains the acknowledged rate for that editor's schedule retry and independently
loads the current advance before mounting its repayment form. Workforce
correction refresh retains the selected editor until the list refresh finishes;
reopening an extra-hours request reads its authorized current detail. Equivalent
server capability objects do not trigger a destructive reload; actual capability
changes still do.

Three browser fixture mismatches are corrected without removing behavioral
assertions: calendar positions are one-based (the second EBT shift is position2),
assignment storage uses active_from (the HTTP command remains effective_from),
and the work-location discovery controls live in their settings card outside the
nested form. The old locator timeout caused four secondary context-close errors;
teardown assertions remain unchanged.

Scoped lint, web/maintained repair types and21 focused workforce/pay unit cases
passed. These are source/focused checks; a new full hosted gate and the unchanged
behavioral browser assertions remain required before merging. No local browser
pass is claimed by this record.

### Hours interception lifetime

The next reviewed form revision made the EBT, partial-rate and repayment browsers
pass, but the two Hours browsers still failed. Inspection of the original af88
artifact established that the status remained Loading workforce records; success
had not yet been assigned. The trace recorded interception removal at
558874.290–558875.800ms, overlapping four refresh GETs beginning at
558875.007/.139/.167/.189ms with send/wait/receive all unstarted. The other three
refresh GETs completed in20–22ms. There was no denied page. This is evidence for a
test interception teardown race; it does not prove the earlier capability-object
hypothesis as that observed failure's cause.

Both correction interceptors now remain installed until the existing success
assertion proves readback completed, then are removed. This follows the existing
EBT browser's explicit interception lifetime rule. The five-second assertion,
exact payload, saved history, newer-typing and teardown checks are unchanged.
Independent QA reviewed this ordering against the trace; fresh hosted browser
execution remains the required proof. A temporary component diagnostic did not
launch a browser because the local Chromium launcher had no installed executable;
its mock setup is not acceptance evidence.

### Duplicate-record completion acknowledgement

The completed00b89 gates passed1345 unit and1574 PostgreSQL cases. Its push
browser run passed409 cases with the own-Hours interception failure; the PR
browser run passed407 with both Hours failures and an intermittent duplicate-work
record acknowledgement failure. The previously failing EBT, pay-stage retry,
repayment, assignment-storage and V1 workflow cases passed.

The duplicate-record trace proved work-record-end200 followed by authoritative
access-setup200. Its card stored the success message locally but unmounted when
only one active record remained. The acknowledgement now belongs to the parent
access panel, retaining exact server-reported removed/kept counts after the card
disappears. Failed readback preserves the committed acknowledgement and asks for
a current-access refresh. The existing browser's exact receipt text, inactive
assignment and vanished duplicate-card assertions remain unchanged. Scoped lint
and web types passed; fresh full hosted/browser validation remains required.

## Owner-directed sequential restart — 9 December 2026

The owner confirmed all other Gas Station coding chats stopped. Issue310 records
the sole integration coordinator, frozen task order and broader unfinished work.
The archive branch `archive/recovery-310-checkpoints` at
`76dc23479d65af10060e66f65de0fd67ef569d5c` contains a byte-verified recovery bundle
for42 worktree heads, including45 uncommitted files in five worktrees. The
original checkouts were not reset or changed. The archive is preservation only
and must never be merged into main. In particular, the unpublished lifecycle259
draft must remain separate from license259 until its own later reviewed task.

Only PR309 resumes first, then PR301, then exact combined CI/staging. Shared
schema/contracts/dependencies and resource-heavy checks have one owner at a
time. SMS and all other conflicting work stay paused.

### Pay amount-chip capture before immediate Close

At source2e9c4ca8, pull-request run48229458208 passed, but push48229454317 failed:
409 browser cases passed and the payment dialog expected60.00 after selecting
Half, Escape and reopen but displayed120.00. GitHub correctly refused the merge;
the successful PR run did not override that failed required context.

The chip updated React state while shared click capture waited for a timer. An
immediate unmount could cancel capture before the chosen amount entered the
session. Both Half and All due now use the existing allowlisted native-field
writer to emit input/change synchronously, while retaining their controlled
React value. No shared-hook, API, SQL or financial-command semantics change.

The unchanged real-fixture Half/Escape/reopen assertions now also run with
Playwright's clock paused, so deferred capture cannot make the test pass by
luck. All existing payload/history/newer-typing/Cancel assertions remain intact.
An isolated actual-PayDialog browser diagnostic, using pinned Playwright1.63.0
and locally available Chromium158, reproduced60.00→120.00 before the fix and
passed after it; it also checked Cancel reset and All due/Close/reopen. An earlier
diagnostic failed dependency resolution before rendering and is not browser
evidence. This component diagnostic is not full application/database validation.
Fresh current-head hosted full validation and merged-source/staging gates remain
mandatory before acceptance.

### PNC reason browser interception lifetime — 9 December 2026

At exact source0827eb8e, PR48240088278 passed both validation jobs. Push48240081980
failed its full validation job148084722588 and required gate148098022226:
1345 unit and1574 PostgreSQL cases passed; browsers had409 passes, two skips and
one failure in the PNC reason flow. The Pay amount-chip regression passed.
No merge was attempted against this failed current-head context.

Retained artifact16255458845 (SHA256
bc1f8d9646977ddc4f199f64da204628121506e29a536bcf5ad1e0ec03211955)
shows PUT reason200, interception removal569664.400–569669.207ms, and the automatic
month GET beginning569665.451ms with status/send/wait/receive all unstarted.
The open dialog then intercepted the attempted row click for15 seconds.
This supports the same test-interception teardown race already corrected for
Hours/EBT; it is not evidence of a failed financial save.

The PNC browser now asserts the automatic dialog close before removing its
interceptor. It retains every prior exact saved/newer-typing/discard/history
assertion and adds a default-deadline close assertion. No application, SQL,
contract, deadline, teardown or migration bytes change. Scoped ESLint,
maintained repair-test TypeScript and diff checks passed on the isolated repair.
This source inspection is the implementing coordinator's review, not independent
QA. Fresh full hosted checks and applicable independent Lead/QA acceptance of
the final repair remain required before merge, followed by merged-main checks.
No full local application/browser pass is claimed for this repair.

## PR301 composition after the owner merge of PR309 — 9 December 2026

The owner merged PR309 at `641f15ad82536066029068bc23a31b73aadd4683`
on 9 December 2026 at 07:50:57 UTC. Its merged-main full quality run
[48255506220](https://github.com/abdulrahmanmuhamad/business-management/actions/runs/48255506220)
completed successfully: Full repository validation job148136102911 and
BM required quality gate job148151107786 both passed. This records the actual
owner merge and CI; it does not create retrospective independent review.

This composition merges that exact accepted main into existing license head
`af88d9bec602d7d356dd74343ac178ea742cb46c`, preserving both parent ancestries.
The isolated source worktree is `/workspace/scratch/90fea9107891/pr301-compose`,
local branch `codex/pr301-compose-20261209`; remote publication continues the
existing PR301 branch. Only this coordinator writes. No local application server,
database or browser has been launched for this composition. Hosted full quality
owns its isolated synthetic database and pinned browser; no shared test namespace
or local port is reused.

Git merged without conflicts. Before this evidence update, all seven incoming
files exactly matched accepted main: the three owner/workforce/pay application
files, three existing browser files and this integration record. No license
implementation was rebuilt. All258 main migration files compare byte-for-byte
with accepted main. License259 compares byte-for-byte with original PR301;
its SHA256 is `ca4d2492b49972acbd5dceb985d143b95bc2f038c476bed88fe282ebe1c7be5f`.
Canonical/generated OpenAPI bytes agree and the accepted lockfile is unchanged.
These structural checks do not establish full runtime acceptance.

Required independent composition review must cover the exact published candidate
and its main-relative license delta: all six archive tables, exact-column
classification and redaction, tenant-filtered reader policies, immutable originals
and history, license contracts/recipient authority, location-before-inbox lock
ordering with PNC, and source-bound migration/backup/recovery identities. Preserve
the accepted main form/browser behavior and every privacy/financial assertion.
Existing historical database/source review is not current composition approval.
At preflight, PR301's GitHub reviews list was empty and its only conversation
comment concerned historical migration numbering; no independent current
composition acceptance was found. No new reviewer/subagent is authorized.

Fresh full current-head push and PR checks must both succeed; record their exact
run/job results in issue310 and coordinator state. The historical license full
run48219921666 remains failed (both license browsers passed; six other browser
failures). All earlier failed gates remain failed evidence. Do not merge until
independent applicable Lead/QA composition acceptance and all current checks are
available. Then verify actual merged-main CI before the exact staging workflow.
Staging receive/build/preflight/deploy/health, source/image/migration identity,
runtime role/worker health and authenticated license/form/PNC/export smoke remain
unperformed for this composition. No live provider delivery is claimed. The
inactive SMS source is preserved unchanged; stop before all further SMS work.
