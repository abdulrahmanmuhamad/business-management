# LIC-08 Telnyx license reminder SMS

Branch: `codex/telnyx-license-sms-20261210`. Base: `64268c96db681764221e31ed615b1553db5443e0`.
Status: candidate; independent acceptance and hosted browser/quality checks pending.

## Result

The optional SMS channel reuses confirmed license reminder occasions, retained-source
visibility and current membership authorization. Existing license upload/Haiku/email/app
commands are unchanged. Self-only phone enrollment uses explicit consent and a short-lived
six-digit ownership code. Phone changes suspend reminders; signed STOP callbacks remove
consent across memberships using that sender. Provider keyword replies remain a Telnyx
configuration prerequisite. Separate per-license SMS selections require both license
version and SMS revision, preserving concurrent edits and kept unsent typing.

The adapter sends once to the fixed Telnyx endpoint with a five-second deadline. Provider
acceptance is distinct from signed sent/delivered/failure events. Unknown acceptance is never
blindly resent. Callback receipt IDs are durable and deduplicated, exact sender/profile/
recipient/attempt/message correlation is required, and terminal results cannot regress.
Minimal status/error metadata is retained without raw message contents or provider diagnostics.
Lockscreen texts contain an authenticated link rather than license contents.

SMS is disabled by default. No credentials were supplied, account resources bought,
registration applications submitted, real SMS sent, staging activated or production changed.
AMI Tech Solutions formation/EIN and provider registration remain owner tasks. The temporary
support email is syn2velis@gmail.com. See [setup and registration packet](../runbooks/telnyx-license-sms.md).

## Changes and compatibility

Migration 260 adds five forced-RLS tables, an SMS selection revision to location licenses,
and processing state to reminder events. It grants only closed-purpose functions to app and
worker; consent history cannot be updated by the executor. Customer archive coverage classifies
every new field, excluding OTP capabilities and worker tokens. Existing migrations 001–259
remain byte-identical. Historical processed occasions are not backfilled.

Eight new operations cover own contact/verification, per-license SMS settings, and signed
Telnyx callbacks (including the distinct ownership-code callback). The complete contract delta
is pinned and every previous contract guard remains in force. No existing operation was changed.
No new dependencies or existing event contract changes were introduced. Staging Compose passes
private settings to both runtimes with SMS off. Public SMS terms/privacy are specific to the
planned program and explain its pending status without rewriting the existing app operator.

## Validation performed

- Exact Node 24.21.0 / pnpm 12.3.4; frozen offline dependency installation passed.
- Production workspace build passed; web build passed after UI/legal additions.
- Six initial adapter tests passed; expanded adapter/HTTP/worker regression selection: 26 passed.
- Real isolated PostgreSQL 18.6 built from the official source with matching SHA-256.
  Fresh migrations 001–260 passed. Original license and new SMS suites: 25 passed.
- Full integration run: 1,597 passed, 4 failed. Three failures require the absent local OCR
  Python/packages. The fourth was the exact worker-function inventory: updated to include only
  the five new closed-purpose SMS commands. After that fix and added live-authority/cycle
  regression, the SMS and queue-capability suites passed all 59 tests.
- First hosted CI caught a pre-build configuration import of an unbuilt integration package.
  Worker configuration now has only Node runtime imports; an isolated source-only Node
  regression and web/worker configuration equivalence tests passed (62 focused tests).
- Historical OpenAPI guard: all 11 tests passed after adding the exact SMS contract delta.
  Contract validation passed: 434 served operations, 4 classified outside routes, 19 event
  bindings, 212 schema examples, 59 semantic examples; generated/code-derived contract agrees.
- Type checks including the new tests passed. Final all-unit/lint/type/contract pass recorded in
  the PR after the last edits. No failed test has been suppressed or given weaker assertions.
- Four focused browser scenarios attempted using pinned Chrome for Testing 153.0.8010.12
  (the version required by Playwright 1.63.0). The workspace denies Chrome's Unix socket()
  before any page opens. Those attempts are blocked, not passes. Hosted CI must run the actual
  UI cases. The phone enrollment browser case is explicitly a UI simulation; database and signed
  callback behavior have separate real-DB/cryptographic tests. No simulation claims carrier delivery.

## Deployment and rollback

Do not merge until independent current-head acceptance and required CI are green. Apply 260 through 262
before web/worker deployment. Leave all SMS enable/approval flags false until the operator
completes formation, registration and profile configuration, then separately authorizes an
allowlisted staging send. Configure Telnyx inbound webhook, STOP/HELP automatic responses,
and US-only destination countries; +1 syntax alone is not a country check.

Disable SMS on both processes to roll back delivery, retaining credentials for signed STOP and
status callbacks. Keep migration and all consent/delivery history. Existing email/app channels
continue independently. A late opt-out cannot recall a provider submission already in flight.

## Independent review corrections

The sole user-authorized reviewer requested current-context checks after waiting database
operations and authenticated callback correlation. Migration 261 preserves migration 260
and refreshes the original tenant/actor/membership after contact/license row waits and
before return. License settings also refresh retained-source authority. Normal waiting
commands now cancel when the session expires, management access changes or the user switches
business. Ownership confirmation cannot record consent under a stale session.

Outbound status correlation now comes from Telnyx's original per-message `webhook_url`
inside the Ed25519-signed payload, alongside the provider ID. The handler matches that
signed URL's origin/path/delivery ID to the actual callback before the first association.
Unsigned query parameters alone cannot establish that association. The provider's documented
signed payload includes this URL; a live allowlisted registration rehearsal must confirm it.

After these corrections, the SMS, original license and queue-capability suites passed
all 78 real PostgreSQL tests. The targeted signed-callback/adapter tests passed15 cases;
full type checks and the unchanged API contract derivation passed. Independent acceptance
and final-source hosted browser evidence remain required.

A further provider-status check found documented sending_failed and delivery_unconfirmed
outcomes. Migration262 and the adapter retain both: send failure maps to delivery_failed;
final uncertain delivery remains delivery_unconfirmed, is not retried and affects readiness.
Settlement and delayed events preserve that final state. Existing migration260/261 bytes
remain unchanged. A signed-provider live rehearsal remains pending registration.
