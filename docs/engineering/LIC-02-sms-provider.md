# LIC-02 — SMS provider and inactive transport

Decision, December 8, 2026: use **Twilio Programmable Messaging with a Messaging Service** for license renewal SMS. Its service-based sender configuration, status callbacks and opt-out handling fit the existing per-recipient reminder queue. This is an implementation choice; no account, sender, subscription or paid resource was created.

The initial transport in `packages/integrations/src/sms.ts` is exported but **has no worker, database, route or UI wiring**. It defaults to disabled. Tests use injected mock fetch functions only. Existing license reminders continue to use email and app notifications.

The adapter uses the fixed Twilio Messages endpoint, API key SID/secret Basic authentication, a Messaging Service SID, E.164 recipient, bounded message body, configured HTTPS callback and a product validity ceiling of one hour. Optional `delivery_id` callback correlation carries an opaque UUID. It is not a provider idempotency key.

Before every eventual send, the caller must derive verified-phone, consent, opt-out and current location/document authority from server records. Client-provided booleans are not authorization. An accepted result returns only a validated message SID belonging to the configured account/service and destination. Acceptance does not mean delivered or read. Explicit rate rejection may be retried by a bounded queue; this adapter performs no retries. Timeouts, server errors and ambiguous success responses remain unknown and must be reconciled rather than automatically resent. No exactly-once delivery guarantee is claimed.

## Remaining activation work

1. Owner supplies the actual Twilio account/API key and approves any spending. Select the sender route, complete its applicable registration/verification, and configure its Messaging Service and Advanced Opt-Out. No sender route or registration is presumed complete.
2. Add verified phone ownership and durable per-person consent/STOP state. Preserve opt-out history, promptly suppress queued sends after revocation, and avoid interpreting contact availability as consent.
3. Implement status and opt-out callbacks with the **official Twilio SDK signature validator**, validating the externally visible URL and complete incoming parameter set. Do not build custom webhook cryptography. Match account/service/message/delivery identifiers, handle duplicate and out-of-order callbacks, and protect against cross-tenant updates.
4. Extend the existing tenant-scoped queue, database/API contracts and recipient UI; store separate provider acceptance, delivery and consent outcomes. Recheck authority immediately before send. Keep email/app independent.
5. Run a controlled rehearsal with verified, consenting test recipients; prove STOP, invalid numbers, delayed callbacks, provider rejection and uncertain-send reconciliation. Enable external delivery only through a separate explicit owner action.

No static price estimate is assumed; review the selected sender route, destination and current provider/carrier charges before activation.

## Primary documentation checked

- [Messages resource](https://www.twilio.com/docs/messaging/api/message-resource)
- [Messaging Services](https://www.twilio.com/docs/messaging/services)
- [API requests and authentication](https://www.twilio.com/docs/usage/requests-to-twilio)
- [Advanced Opt-Out](https://www.twilio.com/docs/messaging/tutorials/advanced-opt-out)
- [20429 — definitive rate rejection](https://www.twilio.com/docs/api/errors/20429)
- [21610 — recipient opt-out](https://www.twilio.com/docs/api/errors/21610)
