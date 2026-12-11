# Provider evidence requests — owner review draft

No messages sent, forms submitted, accounts enrolled, agreements accepted or entitlements purchased. No real-account shadow collection authorized. Exact interfaces and customer rights remain blocked.

## Insite360 / Invenco Hub — INS-01–04

Public evidence checked 10 December 2026:

| Official source | What it establishes | What it does not establish |
|---|---|---|
| [Instore](https://www.invenco.com/us/en/product-listing-page/point-of-sale/instore) | Passport receipt/electronic-journal search and close reports; explicit fuel-price API | Complete read-only merchandise transaction API or our entitlement |
| [API overview](https://www.invenco.com/us/en/resources/blog/transforming-convenience-retail-through-apis) | Dispenser transactions/alerts/status, ATG inventory/deliveries/alarms/compliance, payment-terminal alarms | In-store basket/tax/tender/refund/close schemas |
| [API sheet P-2904](https://docs.veeder.com/gold/download.cfm?doc_id=11823) | Dispenser transaction and ATG inventory/delivery/sales data feed avenues; compatibility depends on schemas | Current account access, supported device/version or cross-source equivalence |
| [MDE-5180F March2021](https://docs.gilbarco.com/gold/download.cfm?doc_id=3087&warning=0) | Historical journal upload intervals and Excel journal export | Current API or latency SLA |
| [Passport partner portal](https://thirdpartypartner.gilbarco.com/pos/subscribe/index.cfm) | Specifications and samples after registration, agreements and approval | This project's approval or certification |

Please request:

1. List exact subscribed modules separately: Instore/Passport, Forecourt/Encore, Fuel/ATG/Visibility/AVA and Hub API packages. For each enrolled site supply country, controller/register/dispenser/ATG model, firmware/software and interface version, without secrets.
2. Confirm third-party read-only rights, partner/certification obligations, paid entitlement and credential issuance/rotation/revocation. Supply current approved schemas/OpenAPI/export specifications, compatibility matrix, changelog, permitted redacted fixtures and isolated vendor test access.
3. Complete a separate capability row for sale, basket/item/department, fuel grade/gallons/unit price, discount, tax, tender/EBT, refund/void/no-sale/paid-in/out, prepay/final-dispense/unused-refund, shift/day close and ATG inventory/delivery/alarm. Unsupported and unknown remain distinct from zero.
4. Specify stable account/site/controller/terminal/event/version/reset identity, correction/reversal links, event time/business date/cutoff and any deterministic PJR cross-reference. Provide paired cloud/PJR outputs for the SAME transactions and source close.
5. Specify source publication delay, availability timestamp, push/poll, pagination/cursors/expiry, duplicate/out-of-order delivery, retention/replay/history, late correction, rate limits, recovery and current SLA. Historical journal-upload intervals are not an SLA.
6. Confirm coexistence with existing back office, approved host/network setup and required source permissions. Identify two unrelated eligible customers on one exact profile for configuration-only commissioning.
7. Authorize each real-account shadow trial explicitly with scope, dates and sites. Collection is read-only; no price/tax changes, device reboots, terminal actions or remote control.

Until reliable event equivalence exists, configure one posting source and keep overlap in shadow/reconciliation. Do not infer identity from equal amount/time or sum a cloud feed with PJR. No cloud network adapter endpoint is invented.

## Other POS providers — INT-03–06

Gilbarco: approved current PJR/interface specifications, genuine redacted edge cases and source close, software/site versions and two field installations per profile.

Verifone: use the [Petro Partners](https://go.verifone.com/petro-partners) route for Commander/Ruby/Topaz/C18 supported versions, back-office specifications, rights, sample corpus and test access. Saved connection fields are not an implemented Commander adapter.

NCR Voyix: request an authorized RPOS/CFR transaction export/API contract. A public product listing or age-verification integration does not prove a sales feed.

SmartPOS: [third-party back-office settings](https://help.petrosoftinc.com/Content/SmartPOS_imp/7Settings/POS_Settings/back_office_settings.htm) document SFTP and mutually exclusive CStoreOffice mode; [multi-terminal responsibilities](https://help.petrosoftinc.com/Content/SmartPOS_imp/11Multi_Terminal_Mode/multiterminal_bos.htm) identify the master terminal for PJR/reports. Obtain actual version/format/timing/coexistence approval. Never overwrite a working back-office mode automatically.

## Gmail — MAIL-01–10

[Scope reference](https://developers.google.com/workspace/gmail/api/auth/scopes): gmail.readonly is restricted. Confirm the app-specific verification/security-assessment route and applicable exceptions before public activation. Sender/label filters narrow processing, not OAuth access.

[Push guide](https://developers.google.com/workspace/gmail/api/guides/push): notifications signal history, not complete messages; renew daily, catch up periodically, acknowledge only after durable intake. History IDs increase but are not contiguous. Drain pagination before checkpoint advancement. Expired-history recovery must retain original activation boundary and expose unrecoverable gaps.

Required isolated setup: separate development Google Cloud project/OAuth client/callback, Gmail API, approved synthetic/test accounts, Pub/Sub topic/subscription, authenticated push audience/service account and secret-store configuration. Owner approves mailbox/location rules, activation scope, AI handling, minimized retention/deletion/limited-use disclosures and public privacy domains. Do not read a real mailbox under this engineering command.

## Decisions requiring explicit approved values

Accounting basis, opening balances, chart mappings, entity/group/intercompany treatment; fuel valuation; employer/workweek and advance arrangements; transfer eligibility/material-edit/review/receipt policy; supported currencies; subscription prices/quantities/grace/allowances/internal exemption; record-specific retention/holds; support commitments; recovery hosts/offsite target/key custody; pilot participants and devices.

These block activation or commissioning, not pure implementation of configurable behavior. No historical accounting backfill, real billing, deletion or customer communication is authorized.
