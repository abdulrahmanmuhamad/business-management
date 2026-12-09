# FX-06: preserve unscheduled-work cancellation notes

The existing cancellation request accepted and hashed `notes`, but the canonical
writer omitted them from its immutable revision. A real isolated synthetic
fixture reproduced a successful version-2 cancellation with the original work
reason and actor retained, but no submitted cancellation note stored.

Migration 258 adds nullable `unscheduled_work_revisions.cancellation_notes` and
stores the accepted note in the new cancellation revision. It preserves the
original `reason`, author, predecessor, linked time-log cancellation, receipt and
current authorization. Empty and omitted notes remain the same original intent
and are stored as NULL. Existing revisions remain NULL; there is no invented
historical backfill. The authorized flat detail/list projections expose the
separate nullable `cancellation_notes` field; cancellation POST receipts do not
change. The customer-export registry explicitly includes the new column.

Audit events already identify the exact immutable revision and acting user.
The private note is retained there rather than copied into audit/outbox message
text or broader notifications. No permissions or worker capabilities change.

The first regression run also observed an equal-key concurrency defect: a
different-intent loser could report authorization failure after waiting on a
joined record whose current revision changed. The writer now serializes the
tenant/actor/operation/key before receipt lookup. Equal retries recover one
receipt; changed intent conflicts without another revision. Existing personal
and management authority checks still precede replay return or new writes.

## Executed validation

- PG 18.6, freshly rebuilt isolated loopback synthetic test database: 45/45
  cases passed in 13.96 seconds across `unscheduled-cancellation-notes.test.ts`
  (7), `bm015-timekeeping-foundation.test.ts` (29), and
  `customer-export.test.ts` (9). The new cases assert exact Unicode/whitespace,
  original reason and actor, own detail/list, authorized delegated management,
  linked approved-work cancellation, equal/different concurrent intent,
  empty-note compatibility and ordinary logout on original-command replay.
- Workforce boundary unit tests: 4/4 passed, including the separate HTTP
  projection field. Scoped ESLint, database types, repair-test types, web types and
  `git diff --check` passed.
- The first database run was 43/45: one assertion expected the raw database
  authorization code instead of the existing facade's `FORBIDDEN`; the other
  exposed the concurrency defect above. Both failure and corrected logs remain
  in local engineering evidence; failures were not hidden by retries.
- Web typechecking reached the explicitly bounded 512 MiB V8 heap limit with
  no TypeScript diagnostic. That attempt failed. A separately recorded web-only
  check with a 768 MiB heap ceiling passed. Full hosted checks, rebuilt browser
  assertions, canonical/generated contract composition and staging verification
  remain required.

Rollback keeps migration 258 and its nullable retained history in place, then
rolls application code forward or back as appropriate. Do not drop the column,
rewrite revisions, or run a fabricated note backfill. Older application code
ignores the additive projection field. Restore-forward must include migration
258 and its explicit export classification.

## Recomposition on the reviewed PR307 safety batch

The exact reviewed migration258 bytes were composed on
`709974b625de41e4676b1ad991d8ff985cd8f918` (the current307 source plus exact256/257
and both snapshot-signature security assertions). The repair-typecheck inventory
preserves that entire parent and adds only the new cancellation integration file.
No lifecycle259 WIP was copied or changed.

Actual pinned PostgreSQL18.6/Node24.21.0/pnpm12.3.4 validation on a fresh private
loopback test database passed **45/45 cases in14.63seconds** across the same three
integration files above. Workforce boundary units passed4/4. Database package
TypeScript, maintained repair-test TypeScript, scoped ESLint and diff checks pass.

An earlier composed run failed44/45: the existing first archive snapshot case
reached its unchanged20-second test deadline while a separate local Next dev
compilation was running (reported by the coordinator). It remains failed
evidence. Resource contention is an inference, not a proved application cause.
After that compiler stopped, a diagnostic isolated archive run passed9/9 in
9.55seconds; PostgreSQL logged snapshot calls of306.8/406.6milliseconds without a
lock wait/deadlock. An initial auxiliary monitor failed its module import and
provided no measurements. The corrected monitor during the final45-case run
recorded81 samples, maximum event-loop sampling interval288milliseconds and11
active snapshot samples with zero blocking PIDs. No timeout/assertion was changed.

Canonical/generated response-contract composition for the additive nullable
`cancellation_notes` field remains the Lead's next integration step; these focused
checks do not claim full hosted/browser/staging acceptance.
