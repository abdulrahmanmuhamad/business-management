# BM-007 security remediation notes

## Authentication decisions

- `@better-auth/passkey` 1.7.4 is retained because no reviewed upgrade containing a
  server-side user-verification control was available. A pnpm-managed patch sets
  `requireUserVerification: true` for both registration and authentication. The
  patch is pinned in `pnpm-workspace.yaml` and is therefore applied and checksum
  verified on every install.
- Sessions do not refresh. The application setting and a database constraint plus
  trigger cap every session at `authenticated_at + 12 hours`; `authenticated_at`
  cannot be rewritten.
- Authentication throttles use Better Auth's database storage and
  `bm_auth.rate_limits`, so counters survive process replacement and are shared by
  all instances using the authentication database.
- Staging and production must provide every authentication origin/RP variable and
  a high-entropy secret. Generate a suitable secret with
  `node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"`.
  Localhost defaults exist only when `BM_ENV` explicitly selects development,
  test, or CI.

## UUID boundary decision (QA finding 10)

UUID is the authoritative identifier type at PostgreSQL and service boundaries.
HTTP command validators must accept only canonical UUID strings and convert no
arbitrary text into identifiers. Generated OpenAPI contracts continue to declare
UUID-shaped identifiers with `type: string, format: uuid`; TypeScript uses strings
because JavaScript has no UUID primitive. This mapping is intentional and is
covered by contract validation and API negative tests. No database identifier is
downgraded to untyped `text`.

## AJV maintenance decision (QA finding 12)

AJV strict-mode warnings are treated as maintenance debt, not runtime evidence.
The contract validation gate remains mandatory and warnings must not be globally
disabled. When a warning is introduced or changes, contract owners must either
correct the schema in the next approved contract version or document the exact
upstream vocabulary exception and add a focused validation case. Frozen M0
contracts are not rewritten by this remediation.

## Access command rules

Membership, assignment, permission, support-request, approval, revocation, and
extension commands use strict request objects, `Idempotency-Key`, current
in-transaction authorization, expected versions for changes to existing records,
and one transaction for authoritative state, audit history, outbox events, and the
idempotency response. Replays re-run authorization before returning the stored
response; the same key with a different canonical payload is rejected.

Forward migration order for this remediation is:

1. `008_auth_security_remediation.sql` — shared authentication rate limits,
   absolute session lifetime, primary-owner grant protection, and the scoped
   platform-administrator predicate.
2. `009_support_scope_policy.sql` — support-aware FORCE RLS policies and the
   active tenant/location/feature/action scope predicate.
3. `010_authority_reconciliation.sql` — database-triggered revocation of grants
   when membership or assignment authority changes, preventing direct-SQL
   suspension/reactivation from resurrecting stale grants.
