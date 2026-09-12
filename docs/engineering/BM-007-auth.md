# BM-007 identity, session, and authorization foundation

Status: implemented on `codex/m1-auth`. This document is limited to BM-007; it does not define BM-008, scheduling, or an operational workflow.

## Architecture

BM-007 separates three concerns:

1. `bm_auth` is the global control plane for Better Auth users, sessions, accounts, verification challenges, passkeys, platform administrators, and immutable global security events.
2. `bm` remains the tenant business plane. Memberships, location assignments, explicit permission grants, support grants, tenant audit records, and outbox events are tenant scoped.
3. The server policy context authenticates the global identity, rechecks account status, resolves a tenant only through an active membership or an active support grant, enters a transaction-local RLS context, and evaluates action/feature/field/location permissions. Browser-supplied role or tenant claims are never authoritative.

Better Auth `1.7.4` and `@better-auth/passkey` `1.7.4` are exact dependencies. The PostgreSQL adapter uses a dedicated `bm_auth,public` search path and UUID database IDs. Password authentication is disabled.

## Authentication and sessions

- Passkeys are preferred, with a resident key preference and required user verification. Registration requires an authenticated session.
- Email OTP is a controlled secondary sign-in/onboarding/recovery mechanism: pre-provisioned identities only, six digits, five-minute lifetime, three verification attempts, three send attempts per minute, rotated on resend, and hashed at rest. Send and verification quotas are atomic PostgreSQL principal quotas, shared across processes/restarts and independent of source IP; their keys contain a user UUID or secret-keyed email digest, never an email or OTP.
- Automated email is captured only in development/test/CI memory. The read endpoint exists only in test/CI and requires a bearer token. OTP values are never written to normal logs. Production mail delivery deliberately throws until an approved provider is configured.
- Sessions expire after 12 hours and never refresh. Validity is exactly `now < expiresAt`, including at the Better Auth lookup and application policy boundary. Cookie caching is disabled so database revocation is immediately authoritative. Better Auth supplies HttpOnly and SameSite=Lax defaults; secure cookies are forced in staging/production.
- Better Auth origin/CSRF checks stay enabled. Custom mutation APIs additionally require the configured same origin and reject cross-site Fetch Metadata.
- A session stores only its opaque token plus server-maintained selected tenant/support-grant IDs. Role and permission claims are not stored in the cookie and are reloaded on each policy request.
- Logout deletes the session. Suspension/disable deletes every session for the subject and subsequent policy resolution rechecks identity status.
- Browser responses for stored passkey records expose only `id`, `name`, and `createdAt` (or `{ status: true }` for deletion). WebAuthn ceremony challenge/assertion fields remain intact.

## Recovery threat model

The availability threat is loss of every passkey, especially for the protected primary owner. A verified, controlled email OTP can authenticate the same pre-existing global identity, after which the user can register a replacement passkey. It never creates a membership, changes a role, transfers ownership, or creates a support grant.

The privilege-escalation threats are recovery-based owner takeover, support bypass, and factor downgrade for sensitive actions. The controls are:

- unknown email addresses cannot self-register;
- OTPs expire, rotate, are attempt/rate limited, are one-time, and are hashed at rest;
- support-grant approval requires a passkey-authenticated owner session;
- primary-owner state cannot be removed, demoted, reassigned, or revoked by the ordinary membership mutation path or direct runtime SQL;
- partner, manager, and platform-admin identities receive no recovery path that changes owner identity;
- there is no manual support override, impersonation, or ownership-transfer implementation.

An approved future ownership-transfer design remains necessary if the owner's verified email is also irrecoverable. BM-007 intentionally does not invent that workflow.

## Identity and authorization model

`bm_auth.users` is global and has only name, normalized email, verified state, lifecycle status, and timestamps. One user may have memberships in multiple tenants and different roles at different locations.

Tenant membership roles are `primary_owner`, `partner`, `manager`, and `employee`. They seed default explicit grants; runtime authorization reads those grants rather than trusting the role label:

- the protected primary owner receives tenant-wide explicit grants and delegation authority;
- a partner can receive the same broad business permission template, but the protected-owner database trigger remains unconditional;
- a manager receives location-specific About and staff-assignment permissions and may delegate only an action/field/feature/location subset they hold;
- an employee receives only the safe location About fields for each assigned location.

Permissions distinguish `view`, `create`, `edit`, `cancel`, `approve`, `export`, `manage_settings`, and `manage_assignments`. Sensitive feature scopes include profitability, margins, payroll, employee rates, bank/card data, financial reports, tax-review flags, integration settings, and support grants. Missing action, feature, field, or location scope denies by default.

Manager rules prevent self-grants, creation of another manager, delegation beyond held actions/fields, and effects at unrelated locations. Partner operations remain attributable to the partner and cannot change the protected owner. Platform administrator is a separate global record and conveys no tenant membership or business visibility.

## Support grants

A support grant records tenant, actual administrator identity, explicit locations/features/actions/fields, `READ_ONLY` or `FULL`, `[starts_at, ends_at)`, requester, separate owner approver, approval time, status, revocation, optional superseded grant, and version.

The administrator may request but cannot activate or extend access. A protected primary owner using a passkey-authenticated session must separately approve each requested version. Extension is a new grant with a new approval. The owner may revoke early.

Every access resolution checks database server time with `starts_at <= statement_timestamp()` and `statement_timestamp() < ends_at`. Revoked and expired grants fail closed. `READ_ONLY` rejects mutations both in the policy evaluator and with PostgreSQL `transaction_read_only`; `FULL` remains limited by the explicit scope. Support never impersonates the owner and the policy evaluator unconditionally rejects protected-owner mutation.

`locations: []` means no locations and cannot activate a BM-007 business-data
support grant. Creation and approval reject it; service authorization and FORCE
RLS require an explicit location ID in the grant. `[A]` authorizes only A, and
all-current-location access requires explicit enumeration such as `[A, B]`.

## Request and RLS flow

The reusable order is:

1. validate the opaque Better Auth session;
2. recheck global user and platform-admin status;
3. load memberships through the authenticated actor RLS policy;
4. accept the server-maintained selected tenant only if the active membership or support grant still authorizes it;
5. set `app.actor_id`, `app.tenant_id`, and optionally `app.support_grant_id` with transaction-local settings after `SET LOCAL ROLE bm_app`;
6. resolve same-tenant location assignments and active explicit grants;
7. evaluate action, feature, location, and fields; deny by default;
8. for support, recheck validity before commit.

All new `bm` tables have enabled and forced RLS. `bm_app`, `bm_runtime`, and `bm_test_runtime` remain non-owner, non-superuser, and non-BYPASSRLS. Transaction-local settings are cleared by commit/rollback and tested against pool reuse.

The context exposes explicit `not_evaluated` extension points for schedule window, temporary assignment, record ownership, and correction deadline. No scheduling or 36-hour correction policy is implemented in BM-007.

## Audit and events

Tenant membership, assignment, permission, and support-grant state changes write the existing immutable `bm.audit_events` and `bm.outbox_events` in the same tenant transaction. They use the frozen `access.changed.v1` and `support.grant.changed.v1` event contracts and advance aggregate versions for each support transition.

Global identity/session/passkey events have no legitimate tenant ID, so they use immutable `bm_auth.security_events` rather than fabricating tenant audit scope. Events record the real acting and subject identities; no support action is attributed to an owner.

## Minimal surfaces

- Better Auth catch-all API for email OTP, passkey, session, and logout flows.
- Test-only captured OTP endpoint.
- Current user, accessible membership IDs/roles, and accessible locations.
- Server-validated tenant and support-grant selection.
- Safe permission-gated location About metadata.
- Membership and location-assignment creation foundations.
- Support request, passkey-owner approval, and owner revocation foundations.
- Sign-in, pending assignment, account security/passkey registration, logout, role/location-aware navigation, and active-support indicator pages.

The API set deliberately excludes every operational endpoint listed in BM-007 prohibited scope.

## Configuration and rollout

Required variables are `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, `AUTH_RP_ID`, `AUTH_RP_ORIGIN`, `AUTH_MAIL_MODE`, plus `AUTH_TEST_CAPTURE_TOKEN` outside deployed environments. `AUTH_TRUSTED_PROXY_CIDRS` is optional and disabled by default. Set it only to explicit proxy addresses/CIDRs when the deployment edge replaces `X-Forwarded-For`; otherwise forwarding headers are ignored. Invalid entries fail startup. Deployed origins require HTTPS, OTP capture is forbidden, and the test token must be absent. The checked-in values are synthetic examples only.

Apply migrations in order and do not alter 001-010. Migration 011 makes explicit
support locations canonical. Rollback is forward-fix only: stop BM-007 traffic,
revoke/delete sessions if required, and apply a reviewed compensating migration.
Do not drop the auth or access schemas in a deployed database.

## Known boundaries

- Production email-provider selection and delivery are intentionally blocked/deferred.
- Chromium virtual WebAuthn proves browser protocol, resident credential, registration, and sign-in. No physical authenticator, Windows Hello, Face ID, or device-specific claim was made.
- Ownership transfer is not implemented.
- Role templates are foundation defaults; later business features must add reviewed explicit feature/action/field grants and invoke this policy context.
