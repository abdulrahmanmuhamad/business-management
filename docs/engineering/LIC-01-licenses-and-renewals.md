# LIC-01 — Location licenses and renewal reminders

Owner approval: 8 December 2026. Base: `45f0a6a1b3a14b73965274089209ab51178b90cc`.

## Requirements

| ID | Accepted behavior |
|---|---|
| LIC-01 | Location owners, authorized partners and managers upload or manually record a license. Haiku reads the stored original; the user reviews and confirms before reminders activate. Employees receive no license controls, metadata or originals. |
| LIC-02 | Preserve license name/type, exact number, issuer, issue/effective/expiration dates, explicit no-expiration, licensed business/address and additional details. Missing or uncertain printed information is null, never invented. |
| LIC-03 | User-entered **Renewal approach** includes free text, method (online/in person/other), HTTPS website and office address. AI extraction excludes these fields and cannot overwrite them. |
| LIC-04 | One to three distinct reminder offsets, independently chosen time in the location timezone, and explicitly selected current authorized recipients with separate email and app choices. Defaults offered: 30/15/7 days, 09:00. No reminders is allowed; no-expiration records have none. |
| LIC-05 | Original files, previous versions, changes and delivery attempts remain available under current source/document authority. Renewals stay drafts while the confirmed record/reminders remain active. Confirmation replaces the current cycle, cancels pending old deliveries and marks previous inbox actions complete. |
| LIC-06 | Reminders work server-side without an open browser. Scheduling is bounded and deduplicated. Recipient access is rechecked at scheduling, delivery and reads. Email and opted-in web push dispatch independently; app inbox does not depend on either external provider. Unknown delivery outcomes are retained without blind retries. |
| LIC-07 | Owners can browse their authorized locations together. Search includes current and pending draft names. Phone and desktop review provide original preview, dates, reminder settings, history and delivery state. Existing unsent-form protection retains entries within the app session. |
| LIC-08 | After the reviewed records and email/app stage passes, select an SMS provider and begin its separately gated integration. No purchases, phone-number provisioning or real customer messages are authorized by this feature implementation. |

## Implementation boundary

- Additive migration `259_location_licenses.sql` follows the reviewed resource256, archive257 and cancellation258 fixes. Its original unmerged branch filename was `246_location_licenses.sql`; onboarding246 and all other existing migration bytes remain unchanged. See `LIC-01-final-database-259.md` for final database evidence.
- Database ownership: Foundation. Extraction/delivery/runtime: Ingestion. Web routes, UI and contract: Lead. Independent review: QA.
- Page: `/documents/licenses?location=<id>&license=<optional-id>`; Documents links to the register for managers and owners.
- API: location-scoped license collection GET/POST, record GET/PATCH, and retained-original GET. Responses are private and uncached. Same-origin writes, server-authenticated membership, command receipts and expected versions apply.
- New inbox kind: `license_expiry`. Data is scoped to the tenant and exact location; platform support receives no automatic license access.
- Licenses reuse private document uploads and authenticated streaming. Linked source files cannot be weakened to employee-visible files, deleted, replaced or moved to another location; owner-only source restrictions also protect license metadata and notifications. Archiving does not delete retained source history.
- Worker reuses the existing Haiku configuration and private object storage. Extraction checks file size, checksum, supported format and current authority before the external request and before settlement. Images and PDFs are document data, never executable instructions.
- Editing and background extraction use versions. A sole extraction revision can be explicitly applied or declined without discarding renewal instructions. Concurrent human changes must be compared or reloaded; no silent version advance.
- Email uses the existing configured transport. Per-license email selection is an explicit reminder choice, separate from the global operational push-fallback setting. Push still requires recipient opt-in and an active device subscription. Provider acceptance is not proof of device delivery or reading.

## Calendar and lifecycle decisions

Offsets are integer calendar days before the printed expiration date, including an optional day-zero reminder; they are not fixed-hour durations. Each resulting local date/time is converted using the location's IANA timezone. Newly created schedules do not backfill past reminder occasions. Previously scheduled work remains durable through worker downtime, subject to current cycle and authorization. PostgreSQL timezone handling defines resolution of ambiguous/nonexistent custom local times; default 09:00 avoids typical DST transition hours.

Draft saves do not cancel current reminders. Renewal intent is persisted so a draft resumed in another session still records a renewal. Confirming any changed active schedule creates a new cycle. Reading or acknowledging a notice is not a renewal. Source documents and audit history are retained.

## Configuration and release

Apply the complete approved source migration inventory, including the license migration, before starting the new web/worker versions. Existing `PRIVATE_OBJECT_STORAGE_ROOT`, Haiku API configuration and externally enabled notification email/push settings are reused. Manual license recording remains available without Haiku; external delivery status remains distinct from the persistent inbox. No SMS channel is advertised as working during stages 1–2.

Retain the additive schema, source objects and history during recovery. The release wrapper requires equal migration heads and must reject an incompatible older release record after the schema upgrade; do not relabel it. Prepare reviewed forward remediation or an explicitly validated application release matching the current source inventory. Existing notification clients safely display unknown notice titles. Inspect queued license deliveries and source access before promotion; do not drop customer history.

## Verification record

Actual results are recorded in `docs/acceptance/LIC-01.md`. Synthetic tests use isolated PostgreSQL databases and capture/mocked transports; they do not establish live Haiku/provider/device acceptance or a production release.
