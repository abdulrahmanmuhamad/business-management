# LIC-01 portability and reminder lock integration

This is the Foundation integration of the un-applied license migration from
PR #301 with the complete customer export and notification lock corrections in
PR #307. It does not close hosted, browser, staging or provider acceptance.

The local test filename is `256_location_licenses.sql`, immediately after the
reviewed 255 source. **256 is temporary for this isolated test composition.**
The integrator must give the license migration the next contiguous, coordinated
number after any separately reserved 256–258 migrations before publishing it.
Never introduce a numbering hole or change an applied migration/checksum.

## Changes

- Keep every original license table, command, retained document reference and
  permission boundary. Add an explicit exact-column customer-export registry
  classification for all six new tables. Current records, pending review,
  immutable history, reading candidates, reminder occasions and delivery outcomes
  remain customer-scoped business history. Exclude `token` and `principal` from
  reading, delivery and attempt rows. Private original bytes are already included
  through the retained document catalog, rather than duplicating file storage.
- Grant the established NOLOGIN export definer SELECT with an exact tenant-setting
  RLS policy on each new table. Raw application/worker table reads stay denied.
  Migration 254 remains byte-identical; unknown schema continues to fail closed.
- Acquire the reminder location `FOR KEY SHARE` before any recipient inbox lock.
  This matches the canonical financial writer/fanout ordering from migration 255.
  Do not change recipient eligibility, channel choices, delivery receipts or
  renewal semantics. Migration 255 remains byte-identical.
- Extend the exact worker-function inventory with eight named license commands.
  They remain fixed-purpose, queue-owned SECURITY DEFINER functions with the
  pinned search path and no PUBLIC access. Preserve the reviewed #307 export
  policy/routine inventory corrections (root source `85acbe5b`).

## Actual verification

Pinned Node 24.21.0, pnpm 12.3.4 and PostgreSQL 18.6; a private loopback cluster
and disposable isolated databases, synthetic records only. No provider requests,
email, push, SMS, production data or remote deployment was used.

A red regression ran the original reminder scheduler against an ordinary first
PNC Safe Drop, paused after canonical PNC provisioning held its location lock.
The scheduler already owned one inbox advisory lock while waiting for the
location; the assertion requiring zero failed. PostgreSQL then recorded the
actual two-process location/inbox deadlock after the fixture barrier released.
The corrected scheduler reaches the same held location with zero inbox advisory
locks, then both canonical commands succeed with the original 40000-cent Safe
Drop, one PNC safe, one selected-recipient reminder and processed event.

The combined final command was:

```sh
pnpm exec vitest run --config vitest.integration.config.ts --no-file-parallelism \
  tests/integration/evidence-queue.test.ts \
  tests/integration/license-export-lock-order.test.ts \
  tests/integration/licenses.test.ts \
  tests/integration/customer-export.test.ts
```

Result: **72/72 passed across four files**, 13.39 seconds. All 001–255 migrations
plus the temporary 256 license composition applied cleanly. Existing customer
archive cases and all 16 original license cases remained in that actual run.

The new archive case captures real database snapshots/chunks for all six license
tables, preserves the number, renewal instructions, history and original file
reference, verifies another customer's marker is absent, verifies live reading
and delivery lease tokens/service bindings are absent, and checks all six exact
SELECT-only export-reader policies and raw app/worker denial.

An earlier new-case run passed data capture/redaction assertions but failed its
policy-role comparison because PostgreSQL `name[]` was decoded as text. The query
now explicitly casts `roles::text[]`; the final 72-case run above includes the
corrected policy assertion. That failed run is not counted as a pass.

Focused ESLint, database typecheck, explicit TypeScript coverage of all three
integration files and `git diff --check` passed before handoff. Root must
add the new integration test to its maintained repair typecheck inventory and
record actual full hosted/current-head and staging results separately.

## Rollback and boundaries

No down migration or record deletion. Retain all license, financial, notification
and export histories/originals. Reverting a web/worker binary does not remove the
additive schema. SMS is unchanged and remains the separate third plan phase.
