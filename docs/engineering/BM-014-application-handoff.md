# BM-014 Application/API Implementation Handoff

Date: 2026-09-22
Task: BM-014 Application/API Implementation R2
Branch: codex/bm014-application
Base: 32523e167ab942321c632039a9c718f25da7e077

## Scope

Implemented the public BM-014 payout application/API layer for payout
correction, payout cancellation and authorized immutable payout revision-history
reads. No UI, deployment, contract, migration, Foundation, event, dependency,
workflow or worker changes were made.

## Routes

- `POST /api/v1/locations/{locationId}/payouts/{recordId}/corrections`
- `POST /api/v1/locations/{locationId}/payouts/{recordId}/cancellation`
- `GET /api/v1/locations/{locationId}/payouts/{recordId}/revisions`

The routes use the existing Better Auth session and server-derived selected
tenant/support context, validate path UUIDs, enforce same-origin and JSON
mutation boundaries, require idempotency keys for mutations, apply separate
payout correction/cancellation rate-limit buckets and map only typed known
Foundation/database errors to bounded canonical envelopes.

## Serialization And Privacy

The application composes the BM-014 Foundation wrappers and projects results
through explicit allow-list serializers. Full payout projections expose
revision identity, correction deadline, active-total status and full
cancellation summaries with reason. Creator-amount projections expose only
permitted own amount/revision fields and redacted cancellation metadata when the
Foundation provides it; restricted Payroll projections remain the exact
seven-field stub and receive nondisclosing revision-history behavior.

The distinctive cancellation reason `Duplicate payout entered in error.` is
covered by HTTP tests for full mutation/replay/history visibility and
creator/restricted non-disclosure. Audit details, outbox payloads and stored
idempotency responses are verified not to expose the reason.

## Cursor

Added a dedicated payout revision-history cursor helper using HMAC-SHA-256,
base64url canonical tokens and a separate domain
`bm:payout-revision-cursor:v1`. The cursor binds actor, session, tenant, path
location, payout record, support grant, authority fingerprint, limit and
revision keyset. It contains no cancellation reason, payout body, private
Payroll value or hidden count.

## Validation

Validated with synthetic local development environment variables from
`.env.example`:

- `corepack pnpm install --frozen-lockfile`
- `corepack pnpm lint`
- `corepack pnpm typecheck`
- `corepack pnpm contracts:check`
- `corepack pnpm test:unit`
- `corepack pnpm vitest run --config vitest.integration.config.ts tests/integration/mg04-payout-foundation.test.ts --no-file-parallelism` initially blocked until synthetic DB environment was supplied.
- `corepack pnpm build`
- `corepack pnpm test:e2e -- tests/e2e/bm014-http-payout-revisions.spec.ts`
- `corepack pnpm check`
- `git diff --check`

Final full check passed: 25 unit files / 420 tests, 22 integration files / 463
tests, and 43 E2E tests. Required skipped-test count: zero.

Build emitted existing Better Auth schema-mismatch log lines while collecting
page data against the synthetic local runtime database, but exited successfully.

## Rollback

Rollback is a code-only revert of this application/API commit. No database
migration, contract, event, dependency, workflow, worker or UI rollback is
required.
