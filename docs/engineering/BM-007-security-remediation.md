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
- OTP send and verification add an application-owned principal quota in that same
  table. Existing identities use the stable user UUID; unknown identities use an
  HMAC-SHA-256 digest of the exact lower-cased email representation used by Better
  Auth lookup. Send allows three attempts per 60 seconds and verification allows
  three attempts per five minutes. The atomic PostgreSQL upsert is independent of
  process and source IP and stores neither the email nor OTP.
- Forwarded client IP is disabled by default. `AUTH_TRUSTED_PROXY_CIDRS` may list
  explicit proxy IPs/CIDRs only when the deployment edge replaces
  `X-Forwarded-For` and supplies a controlled chain. Without that setting,
  client-supplied forwarding headers are ignored and the principal quota remains
  authoritative. Invalid proxy entries fail authentication configuration startup.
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

AJV 8.17.1 remains unchanged and maintenance-only. AJV strict-mode warnings are
treated as maintenance debt, not runtime evidence.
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

Permission revocation now loads revoked rows for current authority evaluation and
then enters the idempotency protocol. An identical completed replay therefore
returns the recorded response without requiring the grant to remain active, while
current actor reauthorization still precedes replay and a changed fingerprint
still conflicts. Actor membership lookup is explicitly constrained to the current
transaction tenant so the same global user and key remain tenant-separated.

## R2 canonical support location scope

An empty support `locations` array means no locations. It never means tenant-wide
or all-current-locations access. Current BM-007 support access is business-data and
location-bound, so the HTTP/service creation path rejects an empty array, approval
rechecks stored scope, and forward migration 011 prevents a new or updated empty
approved grant. The policy evaluator and `bm.support_scope_allows` both require a
non-null requested/row location explicitly present in the grant. All-current-
location access requires enumerating every current location ID. A future tenant-
global support scope requires a separate reviewed contract rather than overloading
an empty array.

## R2 browser response and session boundary

Stored passkey list, registration-completion, and rename responses are projected
to `id`, `name`, and `createdAt`; deletion remains `{ status: true }`. WebAuthn
challenge and assertion payloads are not projected because they are ceremony
protocol data. Session validity is the half-open interval `now < expiresAt` at
both Better Auth session lookup and the application authorization boundary. Exact
expiry is rejected, refresh remains disabled, and database deletion/revocation is
immediately authoritative.

Forward migration order for this remediation is:

1. `008_auth_security_remediation.sql` — shared authentication rate limits,
   absolute session lifetime, primary-owner grant protection, and the scoped
   platform-administrator predicate.
2. `009_support_scope_policy.sql` — support-aware FORCE RLS policies and the
   active tenant/location/feature/action scope predicate.
3. `010_authority_reconciliation.sql` — database-triggered revocation of grants
   when membership or assignment authority changes, preventing direct-SQL
   suspension/reactivation from resurrecting stale grants.
4. `011_canonical_support_location_scope.sql` — canonical explicit-location
   support predicate plus a forward constraint against empty approved scope.

Migrations 001-010 are byte-preserved. The normal integration gate constructs an
exact migration-007 database, seeds valid identity/session/tenant/membership/
assignment/permission/support data, upgrades through 008-010 without reset, and
checks preservation, lifetime capping, owner protection, stale-authority
reconciliation, rate-limit usability, support scope, and checksum replay.
