# FX-06: own advance note save-loss regression

The real FX-06 browser journey submitted an own advance with Notes, received a
successful save and saw its form clear, but the owner waiting card did not show
the note. `parseAdvanceCreate` accepted `notes`; `ownAdvancesPOST` and the
`requestOwnAdvance` bridge omitted it, and the six-argument database command had
no notes input. This was an actual accepted-field data loss.

Additive migration 248 introduces a seven-argument canonical command. Nonempty
notes are part of the original idempotent command intent and are inserted into
the immutable initial `payroll_advance_revisions.reason`. No existing revision
is rewritten. The legacy six-argument command forwards an absent note; its
payload remains identical so existing no-note commands/receipts continue to
replay. An empty note and absence represent the same no-note intent. Changed
nonempty notes with the same key refuse as an idempotency conflict.

The route forwards the parsed note and the facade validates its existing
4000-character bound. The existing authorized advance projection returns the
initial note rather than a later decision reason. Team pay already uses that
initial revision for the waiting card. Existing owner/author/private-request
policy still gates every list/detail; no new visibility, amount or grant is
introduced. Notes absent from already-saved history are not fabricated or
backfilled; adding a note is not a valid replay of an older no-note command.

Observed validation on exact Node 24.21.0 / pnpm 12.3.4 / real PostgreSQL 18.6:

- Migration 248 applies on the 247 database.
- `pnpm exec vitest run --config vitest.integration.config.ts tests/integration/own-advance-notes.test.ts`: **5 passed**. Exact whitespace/newline/Unicode, actual immutable revision, authorized author/owner reads, pending-note exclusion from other employees and a payroll-granted manager, concurrent equal/different note intents, legacy RPC compatibility, later decision reason and revoked-author replay.
- `pnpm exec vitest run --config vitest.unit.config.ts tests/unit/bm016-payroll-api.test.ts`: **4 passed**.
- `pnpm lint`, `pnpm typecheck`, `pnpm contracts:check`, `git diff --check`: pass.

The existing API contract already accepts optional notes and an optional private
notes reply. Contract regeneration/check remains enabled and reports 417 served
operations. The final actual browser save/owner-visible assertion is performed by
the FX-06 browser task after rebuilding with this dependency; it is not claimed
by these database tests. Hosted full CI, review and staging remain separate gates.

The migration preserves the old callable signature and requires no new secret
or resource. Roll back application code only when compatible with both command
signatures; retain the migration and all new immutable note history. Do not drop
the new signature or rewrite prior migrations to roll back a release.

## Manager-recorded advance follow-up (migration 249)

The corresponding manager-recorded API also accepted `notes` and omitted it from
the route/facade/database call. Migration 249 and its bridge preserve that exact
note in the initial revision and command hash. The legacy seven-argument RPC and
pre-043 date-bearing command receipts remain supported. A scoped command lock
serializes concurrent first attempts, so two equal requests converge to one
record; competing note intents retain only the winning immutable revision and
the other receives the canonical idempotency conflict. No amount, permission,
date derivation or historical record is changed.

`pnpm exec vitest run --config vitest.integration.config.ts tests/integration/manager-advance-notes.test.ts tests/integration/own-advance-notes.test.ts tests/integration/bm016-payroll-foundation.test.ts tests/integration/bm016-payroll-concurrency.test.ts`
passed **26 tests in four files** on PostgreSQL 18.6, including four new manager
note cases and the older foundation/concurrency regression suites. The new cases
assert actual first-revision content and actor, authorized subject visibility,
unrelated employee exclusion, equal/different concurrent note intent, legacy
signature/replay and current account revocation.
