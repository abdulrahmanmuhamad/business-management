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
