# Fuel Hub license reminder SMS (LIC-08)

## Release boundary

Implementation and simulation do not establish real delivery. Keep `LICENSE_SMS_ENABLED=false`
until registration, account verification, keyword configuration and an explicitly authorized
staging delivery test are complete. No new provider resources or paid submissions are needed
for local tests. Mock 10DLC campaigns test provisioning only; they cannot send messages or
have numbers assigned. A purchased number and an API `queued` response do not prove delivery.

## Owner steps

1. Finish forming AMI Tech Solutions. Get its EIN directly from the IRS, at no charge.
   Use the exact legal name/address from its records; enter sensitive tax details in Telnyx.
   The intended support address is `syn2velis@gmail.com`; Fuel Hub is the product name.
2. Complete Telnyx's account verification/level requirements for 10DLC. Review the account's
   actual fees before accepting an upgrade or paid registration. Trial credit does not waive
   campaign registration or carrier rules.
3. In **Messaging → 10DLC**, register a **Brand** for the legal business, then a **Campaign**
   for Fuel Hub verification codes and license expiration reminders. Include both message
   types. Ask Telnyx which available use-case classification matches those two purposes.
4. Supply business address/contact, EIN, public website, SMS privacy and terms URLs, actual
   opt-in screenshots, campaign description, message samples, keyword replies and expected
   volume. The website, registration and product identity must agree. Existing app legal
   pages name Elghanam INC: those are not evidence that AMI is already formed, nor a
   substitute for the Fuel Hub program pages. Review operator identity before activation.
5. Once approved, associate the existing sending number with the campaign and the Fuel Hub
   messaging profile. A green messaging profile alone is insufficient.
6. Restrict the messaging profile's permitted destination countries to **US**. A +1 number
   alone does not distinguish US from Canada or other NANP destinations. In **Programmable Messaging → Keywords Management**, configure Fuel Hub STOP/HELP replies
   on that profile. Telnyx handles carrier blocking and automatic replies; our signed webhook
   additionally removes app consent. START may unblock the provider but never reenrolls the app.
7. Enter server credentials privately on both web and worker. Then authorize one staging test
   to the verified, consenting allowlisted phone. Confirm receipt plus a signed final delivery
   event, STOP behavior and the authenticated reminder link before any wider activation.

An individual genuinely operating as a sole proprietor without an EIN can ask Telnyx about
its separate Sole Proprietor registration path. That is not a registration for an unformed LLC,
not free, and not a way to avoid carrier review. The selected path here remains AMI's business
registration. For future SaaS customer-branded senders, ask Telnyx about its ISV/customer brand
requirements before onboarding such traffic. This change covers Fuel Hub's own account alerts.

## Registration text to adapt to the actual published app

**Description:** Fuel Hub is business management software operated by AMI Tech Solutions.
The program sends ownership verification codes requested by signed-in owners/managers and
license expiration reminders to users who explicitly opt in. Each license can have up to
three reminder occasions per renewal. No marketing messages.

**Opt-in flow:** An authenticated eligible user opens Documents → Licenses & permits →
My SMS reminders, enters their own US phone and selects a separate unchecked SMS consent
checkbox. The checkbox explains the program, frequency, rates, STOP/HELP and links to
`/legal/sms-terms` and `/legal/sms-privacy`. The user requests and submits a six-digit code.
Only then can an authorized owner/manager select that member for SMS on an accessible
confirmed license. Users can opt out in the app or by replying STOP. Consent is optional.

**Reminder sample:** Fuel Hub: A license renewal reminder is ready. Sign in:
https://YOUR-ACTUAL-APP-DOMAIN/documents/licenses?location=LOCATION-ID&license=LICENSE-ID
Reply STOP to opt out, HELP for help.

**Verification sample:** Fuel Hub verification code: 123456. Expires in 10 minutes.
Reply STOP to opt out, HELP for help.

**HELP reply:** Fuel Hub: For help, email syn2velis@gmail.com. Up to 3 reminders per
license renewal, plus requested verification codes. Msg & data rates may apply. STOP to end.

**STOP reply:** Fuel Hub: You are unsubscribed and will receive no further messages.

Replace placeholders with real published URLs and actual screenshots, after reviewing final
legal identity. Do not submit this packet as though the business or SMS program is already active.

## Private runtime settings

Both processes: `LICENSE_SMS_ENABLED`, `TELNYX_REGISTRATION_APPROVED`,
`TELNYX_KEYWORDS_CONFIGURED`, `TELNYX_API_KEY`, `TELNYX_PUBLIC_KEY`,
`TELNYX_FROM_NUMBER`, `TELNYX_MESSAGING_PROFILE_ID`, `SMS_BUSINESS_LEGAL_NAME`,
`SMS_SUPPORT_EMAIL`, `APP_ORIGIN`, `BM_ENV`. Staging additionally requires
`LICENSE_SMS_ALLOWED_RECIPIENTS` (comma-separated E.164 numbers). Never use `NEXT_PUBLIC_*`.
The web app also uses its existing `BETTER_AUTH_SECRET` to HMAC short-lived verification
codes. Never paste live keys into a PR, screenshot or chat. A business formation or support
address change requires the matching published/legal/provider configuration to be updated.

Configure the profile inbound webhook at `https://APP/api/v1/webhooks/telnyx`.
Outgoing reminders carry a per-attempt `delivery_id` URL query; verification codes use
`/api/v1/webhooks/telnyx/verification`. Both verify the raw Ed25519 signature and timestamp
before parsing. Keyword handling is delegated to the provider; do not enable the keywords
flag until the configured replies have been reviewed. Ensure the reverse proxy preserves
raw bodies, signature headers and correlation query parameters. The callback handler requires the original per-message
`webhook_url` inside the signed outbound payload and matches its delivery ID to the
request address before accepting an initial provider-message association.

## Database, delivery and rollback

Apply migrations 260 through 262 using the migration principal before releasing web/worker together.
All new tenant tables force RLS; the app/worker receive function execution only. Per-license
SMS selections use an independent revision and the current license version. Current role,
source access, cycle, selected membership, verified phone version and consent are checked
again at dispatch. No historical reminder backfill is created. A phone change immediately
suspends SMS pending fresh verification. Consent actions are append-only, with policy version
and timestamps. Other recipients cannot read a member's phone.

The worker makes one provider request per claimed attempt. Unknown acceptance or a crashed
attempt becomes `unknown`, without automatic resend. Signed callbacks correlate profile,
sender, recipient, attempt and provider message ID. Duplicate events are harmless; late
`sent` events cannot overwrite final delivery outcomes. Failure codes such as 40010 are
shown as delivery failures, not success. Provider-final `delivery_unconfirmed` stays
explicitly unconfirmed, reduces readiness and is never resent. `sending_failed` records
a failure; late sent/acceptance events cannot erase either final outcome. Readiness also reports unresolved current-cycle
failures. Email/app channels retain their existing independent delivery behavior.

As with any external send, an opt-out arriving after the final authorization and during the
network request cannot recall a submitted message. Provider STOP blocking is a second layer.
Disable `LICENSE_SMS_ENABLED` on both services for rollback; continue accepting signed STOP
and delivery callbacks. Keep migrations 260–262 and delivery/consent history; never drop or rewrite
those tables to roll back the application.

## Sources checked 10 December 2026

- https://support.telnyx.com/en/articles/12812898-10dlc-mock-brands-and-campaigns
- https://support.telnyx.com/en/articles/3679260-frequently-asked-questions-about-10dlc
- https://support.telnyx.com/en/articles/16256133-10dlc-campaign-compliance-guide
- https://support.telnyx.com/en/articles/1270091-sms-opt-out-keywords-and-stop-words
- https://support.telnyx.com/en/articles/13545282-guide-to-sole-proprietor-10dlc-brand-and-campaign-registration
- https://www.irs.gov/businesses/small-businesses-self-employed/get-an-employer-identification-number
