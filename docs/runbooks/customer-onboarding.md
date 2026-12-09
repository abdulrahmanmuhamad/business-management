# Additional customer onboarding (SV-01)

This is separate from `bootstrap:first-business` and `enroll:first-owner`. Those
commands retain their one-use behavior. Customer setup never changes an existing
tenant, creates an operator membership, charges a card or sends an invitation.

The operator must be an active platform administrator with a verified account and
a passkey-authenticated session outside a support context. Use the existing
sign-in and passkey flow; do not put session cookies, keys or customer information
in tickets, shell history, test artifacts or chat.

The API is same-origin and session authenticated. Mutations use JSON (maximum
8 KiB); the setup and lifecycle command keys are 8–200 characters. The complete
request/reply definitions are in the versioned OpenAPI document. At most 30 new
setups per operator per hour are accepted; retries of an accepted intent do not
create another setup or consume this creation allowance.

1. `POST /api/v1/platform/customer-setups` with `Idempotency-Key` and the verified
   commercial intent: `owner_email`, `business_name`, `legal_name`,
   `location_name`, `location_type` (`gas_station` or `restaurant`), and `timezone`.
   Optional `business_day_cutoff` and `pnc_window_cutoff` default to `00:00` and
   `22:00`. USD/2 is the currently supported money configuration. Keep the returned
   setup ID and reuse the same key with the same intent after an uncertain answer.
   Changed intent with that key is a conflict. Nothing is provisioned yet.
2. The intended owner uses the existing controlled email OTP flow to verify their
   address and sign in. Eligibility comes only from an unexpired setup issued by
   a still-active operator; setup requests expire after seven days. The operator
   cannot mark an identity verified through this API.
3. The owner reads `GET /api/v1/me/customer-setups` and explicitly accepts the
   intended business/entity/location with
   `POST /api/v1/me/customer-setups/{setupId}/accept` and `{}`. Acceptance is
   identity-bound, repeatable and cannot modify the setup's immutable intent.
   Another signed-in person sees none of these requests.
4. The operator reads `GET /api/v1/platform/customer-setups/{setupId}` and, once it
   says `ready_to_provision`, sends
   `POST /api/v1/platform/customer-setups/{setupId}/provision` with `{}`. The setup
   ID is the durable command identity. Concurrent retries return one tenant,
   entity, location and protected primary-owner membership. All creation, safe
   photo defaults, grants, lifecycle, audit and outbox facts commit together.
   A failure rolls all provisioned records back; the accepted setup remains
   resumable with the same ID. A revoked operator or inactive/unverified owner
   cannot replay this action to obtain a result.
5. The owner selects the named business using the existing business switch and
   completes its location setup. `setup_status: not_evaluated` explicitly means
   provisioning has not checked operational readiness. Use the existing
   `/api/v1/setup-readiness?location=<locationId>` projection and Operational setup pages;
   staff, pay schedules/rates, PNC mapping and other customer-specific facts are
   never fabricated during provision. The operator gains no finance access.

The same verified person may belong to several customers with a different role
in each; role grants remain scoped to one business. Additional people use the
existing owner-controlled invitation and assignment workflow.

## Lifecycle foundation, not completed lifecycle enforcement

New customers start in the explicit `trial` state. No unapproved trial duration,
price or payment requirement is inferred. Existing tenants have no commercial
account row and remain active/exempt. `GET /api/v1/customer/lifecycle?tenant_id=…`
requires a current membership in the session's selected business.

An authorized operator can append a versioned transition with
`POST /api/v1/platform/customers/{tenantId}/lifecycle` using state (`trial`,
`active`, `past_due`, `suspended`, `canceled`), finite `effective_at`, optional
`grace_ends_at` for `past_due`, `expected_version`, `reason` and an idempotency
key. History is append-only and attributed to the actual operator. A null grace
end preserves writes while a commercial policy awaits approval; it does not
invent an immediate lockout. Suspension/cancellation never changes membership,
archives locations, deletes history or destroys recovery intents.

The projection publishes separate write/read/recovery/export decisions, but this
foundation does **not** yet enforce them across all financial commands and does
not implement customer-wide export, billing or automatic offboarding. Those are
separate release gates. Retention is explicitly awaiting owner approval and
automatic deletion is false.

## Deployment and rollback

Apply additive migration 246 through the existing reviewed migrator. There are
no new production secrets or services. Do not rerun the one-use bootstrap.
Keep customer setup IDs/receipts and all history when rolling back the app; use a
compatible prior app or restore-forward/forward-fix if schema compatibility is
uncertain. There is no destructive down migration. Provider email, participant
acceptance and production/customer onboarding require separate observed evidence.
