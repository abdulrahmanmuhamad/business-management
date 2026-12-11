# Business Management — remaining work and parallel execution plan

**Status: proposed work breakdown; application implementation is paused for your review.**

This plan keeps all 52 original backlog items, adds INS-01–04, and splits their remaining work into 80 reviewable child tickets. These are different-sized work packages, not 80 equal units of progress. Every original acceptance requirement and dependency is retained in the accompanying register, together with direct child-task links for every substantive paragraph and table entry in the completion plan. The JSON retains all 189 extracted plan entries, including 35 headings/context entries; 154 contain substantive requirements. Structural coverage is not proof of implementation. Two independent read-only planning reviews passed after corrections: one for Gmail/AI behavior and dependencies, and one for full-source coverage, sequencing and ownership. Their verdict does not claim code, field or deployment acceptance.

## What the Gmail AI agent will do

Connect the business Gmail accounts you authorize. A server-side agent reads selected relevant incoming messages and attachments, extracts the business information, identifies the location and supplier, finds related records, and links or saves the result through the site's existing authorized commands. It continues when the website or phone is closed.

For example, an emailed supplier invoice should create or match one bill. A photographed copy and a forwarded copy support that same bill. If a matching POS paid-out already records payment, the agent links it rather than adding another expense or payment. A paid receipt can create the purchase and its linked payment once. An order confirmation is not proof of payment; an email saying a transfer was sent is not proof that the bank cleared it.

**Automatic saving is part of the requested feature.** The owner sets the permitted mailbox, locations, document types, suppliers and record actions. The AI proposes structured data; deterministic rules verify required fields, exact totals, duplicate matches, current permissions, owner corrections, closed periods and resource budgets before an allowed save. A confidence score cannot grant authority. Unclear or conflicting cases appear in Needs Attention with the evidence and a safe retry/correction path. Email contents cannot issue instructions to the agent or choose a customer/tenant.

The connection uses minimum necessary read access. Sending, deleting and editing Gmail messages are outside this incoming-mail feature. Sender and label choices narrow what the agent processes; they must not be described as narrower OAuth permissions. Direct Gmail access and forwarding are distinct connection types, with their own recovery and capability descriptions. Google verification and any applicable assessment depend on the app's actual scopes, users and processing design; public activation stays gated until the applicable requirements are satisfied.

Relevant content is handled under approved privacy, retention and AI-provider rules, with field evidence and model/extractor versions. The system does not copy an entire mailbox as a business archive or use mailbox data for general model training. Disconnect stops new collection and processing, including queued work, while posted business history remains subject to its own lawful retention and deletion rules. Employees do not receive an inbox view; support sees technical information unless given a current scoped content grant.

## Baseline to preserve

The read-only repository comparison made for this plan found main still at `f04dd45ca0fe53f66569e19cb1dce1a1cce30829`. The reviewed, unpublished candidate is `de5545e614a6dcface2b83e4143dca98dbe31a78`. Before implementation resumes, fetch main again and reconcile any subsequent work. Never reset main to either reference.

Reuse the accepted source contracts, provider catalog, encrypted spool, signed package definitions, strict intake/receipts, narrow synthetic NAXML reader, portable client, intake recovery and onboarding increments. They are bounded implementations, not closure of their much larger parent requirements. The checkpoint records passing local lint/types, 1,668 unit tests, 1,649 PostgreSQL tests, a production build and 416 browser tests, with two optional capture skips, plus bounded migration/compatibility and recorded-API checks. Those results apply to that exact candidate and tested scope. They do not establish current-live, genuine vendor, Google, native-device, full recovery, mixed-load or customer-pilot acceptance.

Existing daily workflows remain part of the release acceptance: tenant/LLC/location and role boundaries; shifts; employee privacy; drops/payouts/cash; fuel; EBT and lottery; schedules, hours, pay and advances; documents/licenses and renewal reminders; reports; close/reopen; corrections/cancellations; drafts and uncertain-save recovery. Recheck these before changing them and preserve their approved behavior.

`staging.laila26.com` is live because people use it. DigitalOcean is the confirmed host. The resource/CD bindings and the currently deployed source/schema still need direct read-only verification. A repository workflow alone cannot establish that a branch push is harmless. Company account ownership/handover is a separate operating task: inventory the actual team/resources, billing, DNS, backups and access; choose a company-controlled owner route; prepare and rehearse it before a separately approved handover or migration. Provider migration is not a prerequisite for independent local engineering.

## Workstreams and boundaries

| Workstream | Tickets | Main deliverable |
|---|---|---|
| Safety and shared foundations | SAFE-01–07 | Recovered current source, isolated resources, shared facts, matching and owner authority |
| POS and provider integration | REG-01–20 | Reusable supported profiles, live details, exact transaction semantics, secure connectors and per-profile commissioning; includes INS-01–04 |
| Gmail and AI agent | G-01–13 | Authorized multi-account reading, robust sync, extraction, matching, permitted automatic saves and review workspace |
| Business and finance | BIZ-01–15 | Bills, allocations, debts, transfers, ledger/statements, settlement, fuel, payroll, compliance and restaurant separation |
| SaaS operations | SAAS-A01–08 | Repeatable onboarding, lifecycle, test subscriptions, usage/fairness and scoped support |
| Reliability and recovery | OPS-A01–05 | Coherent export/backup capacity, authenticated offsite capture, exact-source restore, selective recovery and monitoring |
| Native apps | MOB-01–06 | Secure iOS/Android first workflow, then all existing and new feature parity and real-device acceptance |
| Independent QA and release | QA-A01–06 | Tracked load harness, cross-system failure tests, device/regression proof, pilots and exact-candidate release package |

These eight queues do not mean eight simultaneous writers. The maximum is **three repository writers, including the Lead whenever editing**, and **seven agents total**. Heavy full-suite, browser and load runs serialize on shared compute.

## People/agents and exclusive ownership

| Role | Normal responsibility | Write boundary |
|---|---|---|
| Lead (L) | Contracts, dependency/ownership register, integration and release | Shared/generated API and event contracts, root dependencies and composed integration branch. Release another writer slot before Lead edits. |
| Foundation (F) | Durable facts and financial/authorization foundations | Exclusive SQL/schema, auth/session backend, shared queue/outbox primitives, grants and shared database exports. |
| Integrations (I) | POS/connector, Gmail agent and feature services | Explicitly reserved adapter/service files. Requests schema/auth/shared-queue changes from Foundation. |
| Application (A) | Web screens and feature API handlers | Reserved feature files; shared auth/contracts are read-only. |
| Independent functional QA | Acceptance, regressions, devices and failure evidence | Reviews authors' work. Test-code writing requires a writer slot and separate independent review. |
| Independent data/security QA | Tenant isolation, exact financial effects, migration and recovery review | Read-only review/runtime evidence unless expressly assigned a non-overlapping writer ticket. |
| Read-only research (R) | Vendor, Google, hosting and decision packets | No account enrollment, agreements, messages or runtime configuration changes. |

Native (N) replaces the Application writer. Operations or test-harness work (O) replaces an existing writer, usually Integrations or Application. They are rotations, not extra agents or writers. A QA runtime operator is not permission to change test sources outside a reservation.

Every active child ticket must record exact file/surface paths, branch/worktree, owner, prerequisite commit identities, independent database/roles, queue and storage prefixes, ports/origins, acceptance cases and reviewer. Tickets spanning layers are issued as `.DB` to Foundation, `.SVC` to the feature service owner and `.UI` to Application/Native under one parent acceptance contract. Only the responsible owner edits shared exports/indexes. Handoffs record real commits and a verified ownership release. Unknown old process or worker holds remain held until ownership is proved; no run is declared stopped merely to free a slot.

## Proposed start and rotation

First recover and recheck the baseline, verify independent local resources, and pin SAFE-04/G-01 contracts. This preparation is itself scheduled within the three-writer cap; Lead and an isolation-setup writer cannot silently become extra writers.

The first feature batch would then be:

| Concurrent activity | Assigned result |
|---|---|
| Writer 1 — Foundation | SAFE-05: persisted exact source facts, identities and provenance |
| Writer 2 — Integrations | G-05: text/PDF/OCR extraction and classification against frozen candidates and permitted synthetic fixtures |
| Writer 3 — Application | REG-17: truthful POS contact/capture/process/completeness display using existing feed and frozen DTOs |
| Lead, not writing | Coordinate handoffs and dependencies; prepare next contracts without editing reserved code |
| Independent reviewers | Inspect source/acceptance cases and the existing checkpoint; issue findings to the authors |
| Read-only research | REG-10/G-12/SAFE-02: precise Insite, Google and hosting evidence/owner-decision packets |

After independent review, accepted commits compose sequentially. The next available feature slot rotates early into OPS-A01 (backup/export capacity) and QA-A01 (the missing tracked mixed-load driver). These are engineering gaps, not items to leave waiting for providers. Native MOB-01/02/03 also starts once its API/session boundary is stable; it does not wait for full accounting or all POS vendors.

| Dependency wave | Foundation slot | Service/rotating slot | Web/native/rotating slot | Required join |
|---|---|---|---|---|
| Shared foundations | SAFE-05/06/07; REG-01 | G-05 and connector recovery/security | REG-17, then mapping/live screens | Versioned facts, exact money, immutable receipts and owner authority |
| First Gmail-to-site slice | BIZ-01/02; mailbox persistence/grants | G-02/03/04/06/07/09, then G-08 | G-10/11 and bills/allocation screens | One invoice/photo/email/POS payment gives one bill/payment/allocation |
| Reusable POS and early native | REG-16 and ready financial storage | REG-03–09/15/18/19, verified profiles only; rotate OPS-A01 or QA-A01 | REG-02/14; rotate MOB-01/02/03 | Same-close reconciliation, visible gaps, one native Safe Drop/photo with interrupted-save recovery |
| Financial and SaaS expansion | BIZ debt/ledger/payroll/fuel; SAAS lifecycle/quotas | BIZ services, test subscriptions, scoped support; rotate recovery harness | Financial/compliance/usage/support screens; incremental native parity | Worked balances, scoped reports, accepted-command recovery and no duplicate effects |
| Operational and device acceptance | Compatible migrations and findings | OPS-A02/03/04/05 and actual load execution | Remaining native parity and real-device/accessibility checks | Exact-source restore, measured capacity/fairness, old/new app-worker compatibility |
| Field/pilot and release | Only independently assigned fixes | Authorized source/Google commissioning and observed pilots | Final role/workflow acceptance | Exact composed candidate, fresh CI, evidence, release and abort/repair package |

Rows are readiness waves, not calendar dates or a claim that every listed ticket runs at once. Freeze fixture contracts to unblock independent engineering. A provider-specific binding waits for its verified interface, but other providers, UI, matching, bills, native, recovery and test engineering continue after the plan review. Original backlog dependencies remain acceptance gates; they are not used to create a cycle in which final field certification blocks implementing what must be certified.

## Completion and release gates

A ticket is implemented only with code/API/schema/event links, meaningful focused tests, exact commit/config identities, resolved independent review findings and a traceable acceptance receipt. Its fixtures, genuine provider/field proof and production acceptance have separate statuses. A mock OAuth response does not close real Google commissioning; a narrow synthetic parser does not certify a vendor; a viewport does not prove a real phone; a restored database alone does not prove a working restored service.

Migrations remain additive expand/migrate/contract changes. Preserve checksums, authorship, revisions, cancellations, files, report snapshots, exact balances, permissions, business dates and PNC windows. Rehearse both clean and populated upgrades, bounded locks/resumable backfills, each new queue/event family, and all supported old/new app-worker combinations. New financial writers and scheduled jobs default off behind server-side tenant gates. Preserve accepted commands and in-flight work across cutover, rollback and forward repair; restoring an old database after new user entries is not routine application rollback.

Release proof includes the tracked mixed workload (100 synthetic users, two customers, seven locations with capture/OCR/report/export interference), independent isolation/financial assertions, full-source recovery plus selective-customer repair, demonstrated RPO at most 15 minutes and RTO at most four hours on a separate-host full-service restore before operational promises, real device/accessibility proof, seven internal locations and two unrelated pilots with actual close/payroll/support/export/cancellation cycles. Each claimed vendor/version profile separately needs two eligible installations including unrelated businesses; one site for each of two different vendors does not satisfy that rule.

Before a push or PR, SAFE-02 must prove the actual remote/CD/preview route cannot affect users. Until then retain local reviewable commits and patches. Final commercial acceptance also requires the applicable real-source, Google, financial-policy, mobile/store, operational and pilot gates. Prepare exact release identity, configuration, migration/cutover sequence, backups, tenant canary, measurable stop thresholds, in-flight fences and rollback/forward-repair limits for owner approval. No merge into a live-linked branch, live migration/deploy, real provider/billing activation, real message, purchase or history deletion is authorized by this planning step.

## External inputs and decisions — engineering continues independently when resumed

| Needed input/decision | Used by | What continues without it |
|---|---|---|
| Read-only DigitalOcean/CD/DNS resource access, actual live release/schema and legitimate account-owner/company handover route | SAFE-02; later publication/operations | Local source inspection, isolated coding/tests, patches and release-package preparation |
| Actual controller/vendor/version, entitlements, authorized schemas and permitted paired samples; Insite/Hub module/site coverage | REG-06–13/20 | Provider-neutral intake, matching, fixtures, existing manual/file paths and UI; no invented private endpoints |
| Approved Google development project/callback/PubSub isolation, test account identities, mailbox/location rules, relevant sample documents and AI data-use terms | G-02/03/09/12/13 | Reader/evaluation corpus, sync captures, bills/matching, screens and verification packet |
| Owner-approved automatic-save document/vendor/location/action policies and source/owner correction priorities | SAFE-07; G-08/13 | Configurable rule engine, exception queue and deterministic replay/closed-period tests; activation stays off |
| Accounting basis/chart/openings, fuel valuation, entity/intercompany treatment, employer/workweek, debt/transfer receipt and review rules | BIZ-04–11 | Exact-value configurable services, worked synthetic cases and screens; no invented financial defaults/backfill |
| Prices, billing quantities, grace/cancel/retention policies, allowances and resource profile | SAAS-A02–06; OPS-A01 | Test-mode lifecycle/admission/usage code, contention tests and capacity qualification |
| Signing custody, real Windows/Linux hosts and iOS/Android devices; approved offsite/recovery target and alert destination | REG-05; MOB; OPS | Package/harness/captured-delivery engineering; no claim of real install/device/delivery proof |
| Named authorized installation/customer participants and separately approved commissioning/pilot/release actions | REG-20; G-13; QA-A05/06 | Independent implementation, composed synthetic verification and concrete review packages |

No passwords or API keys should be sent in chat. Prepare exact requests and decision forms; do not send vendor/customer messages, enroll accounts, accept agreements or purchase access without explicit authorization.

## Complete child-ticket list

The CSV gives each ticket its remaining work, acceptance, original IDs, engineering dependencies, conditional dependencies, suggested owner lane and external gates. The JSON additionally preserves the complete source requirements and controls, their direct task mapping and source hashes. The tables below are the reading summary. Dependencies describe engineering entry points; conditional real-provider/module acceptance gates in the CSV/JSON still apply. Cross-layer tasks obey the exclusive ownership model above.

### Safety/core

| ID / lane | Remaining result | Engineering prerequisites |
|---|---|---|
| SAFE-01 / L | **Recover and recheck the accepted baseline**. Recover de5545e6 into the same repository, fetch current main, inspect later work and reservations, preserve the recovery bundle/WIP history; reuse all accepted increments. | Independent entry; respect safety/contract gates |
| SAFE-02 / R | **Prove the safe publication and hosting route**. Read DigitalOcean resource/team, current deployed source/schema, every Git/CD/preview binding and installed app link; plan company-controlled login/Owner handover separately. | Independent entry; respect safety/contract gates |
| SAFE-03 / O | **Prepare isolated development and test environments**. Separate DB/roles, queues, files, cache, origins, credentials, OAuth/PubSub and provider captures; default-off gates and per-task prefixes; owned process cleanup. | SAFE-01 |
| SAFE-04 / L | **Freeze shared API, fact, action and event contracts**. Extend accepted contracts only where missing; pin exact values, identity/version/provenance, match/action receipts, clocks, permissions, errors and compatible event versions. | SAFE-01, SAFE-03 |
| SAFE-05 / F | **Persist normalized source facts and identities**. Durable provider/account/connection/device/native-ID/version maps, exact amounts/quantities, capabilities, event/received/processed/business clocks and original evidence. | SAFE-04 |
| SAFE-06 / F | **Build economic-event matching and effect links**. Separate event, document, purchase, payment and journal identities; persist cross-channel links, ambiguity and correction relationships with original-command recovery. | SAFE-05 |
| SAFE-07 / F | **Protect owner corrections and closed periods**. Implement field-specific authority, conflict receipts and approved reopen/adjustment paths; configurable policy with activation gated. | SAFE-06 |

### POS/providers

| ID / lane | Remaining result | Engineering prerequisites |
|---|---|---|
| REG-01 / F | **Persist vendor/version capability profiles**. Versioned profiles include country, interface, firmware, entitlement, events, transport, limitations and distinct maturity/operational states. | SAFE-04 |
| REG-02 / A | **Finish the connection and mapping wizard**. Configure business/entity/location, controller vs dispenser, clocks/cutoffs, departments, grades/tenders, pairing, samples and commissioning; preserve manual/report fallback. | REG-01 |
| REG-03 / I | **Finish connector checkpoints and recovery gaps**. Reuse encrypted spool; finish durable source checkpoints, partial files, acknowledgements, bounds, retention/sequence gaps and recovery under disconnect/power loss. | SAFE-04 |
| REG-04 / I | **Complete secure transports and device revocation**. Add SFTP host-key verification; finish permitted FTPS/TLS trust, outbound-only read access, revocable identities and credential rotation. | SAFE-04 |
| REG-05 / I | **Qualify Windows/Linux services and signed updates**. Reuse signed packaging; complete real service ACL, reboot, partial update, disk/power failure, key distribution/rotation and compatible staged rollback. | REG-03, REG-04 |
| REG-06 / I | **Complete Passport version-specific parsing**. Bind existing reader to approved Passport specs and genuine permitted edge cases; reusable versioned fixtures, profile reader and limits. | REG-01, SAFE-05 |
| REG-07 / I | **Implement the authorized Commander adapter**. Implement shared back-office adapter, pagination/recovery/corrections and exact supported model/profile configuration. | REG-01, SAFE-05 |
| REG-08 / I | **Verify and implement NCR RPOS/CFR access**. Verify the actual transaction interface, then implement the authorized shared adapter and declared capability limits. | REG-01, SAFE-05 |
| REG-09 / I | **Implement the SmartPOS profile and coexistence**. Validate SFTP journal/report profiles, master-terminal responsibilities, versions and existing back-office coexistence. | REG-01, REG-04, SAFE-05 |
| REG-10 / R | **Verify Insite360/Hub modules and coverage**. Record actual Instore/Passport, Forecourt/Encore, Fuel/ATG/Hub subscriptions, sites/devices/versions, read-only rights and schemas; assess merchandise vs dispenser/ATG separately. | Independent entry; respect safety/contract gates |
| REG-11 / I | **Implement the verified Insite360/Hub cloud adapter**. Bind only an approved interface to shared intake, retries, pagination/checkpoints and capability-aware facts; retain direct/report fallback. | SAFE-04, SAFE-05 |
| REG-12 / I | **Prove cloud/direct source handover**. Persist verified cross-source aliases, late corrections and designated posting/shadow transitions; compare the same close. | SAFE-06, SAFE-07 |
| REG-13 / I | **Verify other approved business sources**. Verify authorized Canary, Subway/restaurant, supplier/ATG and bank/export interfaces where included; implement supported read-only shared adapters or truthful manual/file fallback. | REG-01, SAFE-04 |
| REG-14 / A | **Finish scoped Live Sales feed and details**. Multi-location permitted feed, filters and drill-through; exact item/department/fuel/discount/tax/tender detail, source vs normalized values and missing-capability display. | SAFE-04, SAFE-05 |
| REG-15 / I | **Complete sale/refund/void/prepay semantics**. Model finalized sale, split tender, line/transaction void, no-sale, paid-in/out, prepay, final dispensed sale and unused-prepay refund. | SAFE-04, SAFE-05 |
| REG-16 / F | **Apply replay/correction identity through persistence**. Extend accepted sticky quarantine/receipt safety into full native-version and correction application, renamed replay and protected close status. | SAFE-06, REG-15 |
| REG-17 / A | **Fix truthful contact/capture/process/completeness**. Replace heartbeat-as-Live interpretation with separate contact, capture, processing, source time, gap/catch-up and provisional/reconciled states. | SAFE-04 |
| REG-18 / I | **Finish source minimization before transmission**. Qualify field/free-text/filename allowlists across genuine vendor extensions; retain permitted evidence/hash/parser provenance only. | SAFE-04, REG-03 |
| REG-19 / I | **Reconcile the same source close and alerts**. Counts, amounts, intervals, unknown tenders and late revisions compare by location/controller/period; configure authorized void/refund review alerts. | SAFE-06, REG-14, REG-15, REG-16 |
| REG-20 / Q | **Commission each claimed profile at two installations**. Observe complete periods, real version/permissions, interruption/recovery, source publication delay, application delay and configuration-only repeated onboarding. | REG-14, REG-15, REG-16, REG-17, REG-18, REG-19 |

### Gmail/AI

| ID / lane | Remaining result | Engineering prerequisites |
|---|---|---|
| G-01 / L | **Freeze mailbox, AI candidate and action contracts**. Version message/attachment/native identity, mailbox/location grants, document candidates, evidence spans, state/action/retry receipts and permitted agent tools. | SAFE-04 |
| G-02 / I | **Connect and revoke multiple Gmail accounts**. OAuth account identity, encrypted token storage/refresh, mailbox-to-location authorization, reconnect/disconnect and separate direct/forwarding capabilities. | G-01 |
| G-03 / I | **Implement durable mailbox synchronization**. Authenticated Pub/Sub intake, durable ack, history cursors, daily watch renewal, catch-up and asynchronous processing. | G-01, G-02 |
| G-04 / F | **Enforce activation cutoff and bounded recovery**. Race-safe activation checkpoint, reconnect/history-expiry recovery lower bounds, accepted identity retention and explicit unrecoverable gaps. | G-01, G-03 |
| G-05 / I | **Build the AI document reader and extractor**. Read relevant body/attachments using structured/native PDF text before OCR; classify invoice/paid receipt/order/shipment/statement/credit/delivery/duplicate/reminder/customer-sale/payout summary; extract exact fields with evidence/model versions; treat messages and attachments as untrusted data, never executable instructions. | G-01 |
| G-06 / I | **Route to the authorized vendor and location**. Deterministic mailbox/vendor-account/store rules validate AI routing proposals and pooled inbox conflicts. | G-01, G-05 |
| G-07 / I | **Match email/upload/POS records before posting**. Deduplicate transport copies and match business identity across message, attachment, photo, invoice, payment, sale and fuel delivery. | SAFE-06, G-05, G-06 |
| G-08 / I | **Give the AI agent validated site actions**. Agent orchestrates allowlisted read/link/propose/save tools; approved rules apply existing authorized commands with exact totals, duplicates, locked-period, authority and budget checks. | SAFE-07, G-07, BIZ-01, BIZ-02, G-09 |
| G-09 / I | **Enforce data use, evidence and revocation**. Minimum relevant content, policy-compatible evidence/retention, consent/provider terms, no general-model training, restricted support access, deletion/hold distinctions and in-flight authority fences. | G-01, G-05 |
| G-10 / A | **Build connection, filters and agent-rule screens**. Owner/authorized-manager screens show connected account, purpose, least-read scope/disclosure, locations, selected sender/label/document rules, activation time and permitted auto-save vs review policies. | G-01 |
| G-11 / A | **Build the email/AI review and retry workspace**. Received/Reading/Matched/Posted/Needs Attention/Failed/Ignored, evidence/match explanation, correction/history, original-ID retry, last successful sync, stale watch/reconnect, backlog age, ignored reason and scoped alerts. | G-01 |
| G-12 / R | **Prepare Google and AI-data launch readiness**. Document least read-only scope, account consent, useful purpose, privacy/AI disclosures, provider data-use terms and app-specific verification/assessment route. | Independent entry; respect safety/contract gates |
| G-13 / Q | **Prove the full Gmail AI-to-site workflow**. Independent fixture matrix then separately authorized real-Google shadow and controlled automatic-save pilot by supported sender/document type. | G-02, G-03, G-04, G-05, G-06, G-07, G-08, G-09, G-10, G-11 |

### Business/finance

| ID / lane | Remaining result | Engineering prerequisites |
|---|---|---|
| BIZ-01 / F | **Implement the general bill register**. Vendor/entity/location/invoice/date/due/payment terms/currency/category/source/version and draft/open/part-paid/paid/disputed/cancelled states. | SAFE-06 |
| BIZ-02 / F | **Implement exact bill/payment allocations**. Many payments to one bill and one payment to many bills; credits/overpayment policy and link to the existing payout identity. | BIZ-01 |
| BIZ-03 / I | **Add recurrence, credits and reimbursements**. Recurring expected bills, supplier credits/refunds, owner/employee-funded purchases, reimbursement balances and owner-only tax-review flags. | BIZ-01, BIZ-02 |
| BIZ-04 / F | **Implement debt principal, receipt and repayments**. Named non-account counterparties, lender/borrower/entity/location, due dates, receipt states and debt-specific repayments. | SAFE-06 |
| BIZ-05 / I | **Complete transfer receipt/transit/owner review**. Separate send/receipt/transit/review, creation and24-hour reminders and eligible48-hour automatic review; material-edit/dispute treatment configurable. | BIZ-04 |
| BIZ-06 / F | **Implement balanced accounting postings**. Chart, versioned mappings, approved openings, journal, source-version posting identity, reversals/adjustments and entity/location/currency allocations. | SAFE-07, BIZ-01, BIZ-02, BIZ-04 |
| BIZ-07 / A | **Build complete statements and consolidation**. Trial balance, P&L, balance sheet, cash flow, separate-LLC and managerial group views, intercompany treatment and source drill-through. | BIZ-06 |
| BIZ-08 / I | **Complete bank and card settlement reconciliation**. Deposits, pending batches, fees, partial settlements/refunds/chargebacks for monthly/custom periods; retain PNC safe reconciliation separately. | BIZ-06 |
| BIZ-09 / I | **Match fuel delivery and supplier evidence**. Link delivery, invoice, email and permitted portal evidence; effective-dated tank/grade mappings, actual gallons/time/unit price/freight/tax and shortage/estimate states. | SAFE-06 |
| BIZ-10 / F | **Finish fuel valuation and explained margin**. Approved cost/valuation and buy/sell/commission rules, inventory value, estimated-to-final adjustments and supported margin. | BIZ-06, BIZ-09 |
| BIZ-11 / F | **Complete payroll arrangements and corrections**. Installments/effective versions/balances and separately settled paid-period adjustments; link payroll payout to cash/pay allocation once. | SAFE-06 |
| BIZ-12 / A | **Extend document/environmental history and retention**. Configurable categories/dates/owners, document and renewal versions, instructions, reminders, record-specific retention/legal hold/archive retrieval. | SAFE-04 |
| BIZ-13 / A | **Implement inspection and recurring task workflows**. Blank templates vs completed inspections, assignments, checklists, recurrence, overdue work, completion evidence and yearly views. | BIZ-12 |
| BIZ-14 / A | **Unify owner exceptions and close readiness**. Due bills/debts, source gaps/matches, approvals and available statements with scope/period/drill-through and versioned correction notices. | BIZ-03, BIZ-07, BIZ-10, BIZ-11, BIZ-13 |
| BIZ-15 / A | **Complete financially separate restaurant workflows**. Preserve co-located restaurant/LLC separation; shared bills/payroll/docs/accounting and approved franchise charges/categories; connect only verified restaurant interfaces. | SAFE-04 |

### SaaS

| ID / lane | Remaining result | Engineering prerequisites |
|---|---|---|
| SAAS-A01 / A | **Finish module-level onboarding readiness**. Reuse accepted guided recovery/calendar screens; extend staff, source/mail mapping, opening/configuration readiness and second-customer setup. | SAFE-04 |
| SAAS-A02 / F | **Enforce lifecycle across every producer**. Consistent web/API/worker/connector/mail admission for trial/grace/overdue/suspended/cancelled states; preserve recovery/read/export rights and internal exemption. | SAAS-A01, SAFE-04 |
| SAAS-A03 / I | **Implement test subscription checkout and changes**. Plans/quantities/test checkout/invoices/upgrades/downgrades/cancel/failure UI/API using the approved test provider. | SAAS-A02 |
| SAAS-A04 / I | **Qualify duplicate/reordered billing events**. Durable provider inbox, idempotent events, reconciliation and recovery after lost/reordered callbacks. | SAAS-A03 |
| SAAS-A05 / F | **Meter and enforce every resource producer**. Shared OCR/AI/storage/export/API/connector/mail counters, leases, fairness and overload/admission; original accepted work cannot be double charged or starved. | SAFE-04, SAAS-A02 |
| SAAS-A06 / A | **Build clear usage and subscription explanations**. Usage amounts/periods/warnings, included limits, queue/fallback and billing status, scoped to allowed roles. | SAFE-04 |
| SAAS-A07 / A | **Implement customer support tickets and history**. Attributed report/ticket/state/attachments/history, technical correlations and resolution workflow. | SAAS-A01 |
| SAAS-A08 / I | **Implement scoped support diagnosis and safe retries**. Narrow technical diagnosis, time-bound approved grants, auditable retry/reprocess and revocation/expiry. | SAAS-A07 |

### Operations

| ID / lane | Remaining result | Engineering prerequisites |
|---|---|---|
| OPS-A01 / O | **Resolve backup/export capacity qualification**. Make producer, validator, scratch and encrypted artifact/set profiles coherent; implement bounded streaming/chunking or explicitly reviewed admission/profile handling, retaining original ready exports and prior sets. | SAFE-04 |
| OPS-A02 / O | **Finish authenticated offsite capture**. Source-matched signed/encrypted DB/private-file/version/checkpoint capture, source/key custody, incremental/continuous capture and approved offsite receiver. | OPS-A01, SAFE-03 |
| OPS-A03 / O | **Implement exact-source full-service restore rehearsal**. Tracked harness restores the actual candidate/schema/image, private files and protected commands, then runs sign-in/read/write/worker/evidence checks on an independent recovery target with providers captured. | SAFE-03, OPS-A01 |
| OPS-A04 / O | **Qualify one-customer selective recovery**. Exercise actual private-profile/approval CLI, authenticated backups, missing-history/file forward repair, current authority/lifecycle fences and conflict handling. | SAFE-03, OPS-A01 |
| OPS-A05 / O | **Deliver source, queue and recovery monitoring**. Source/mail gap/watch, jobs/age, disk, providers, quota and backup freshness metrics; actionable scoped alerts and recovery runbooks. | SAFE-04 |

### Native

| ID / lane | Remaining result | Engineering prerequisites |
|---|---|---|
| MOB-01 / N | **Complete the shared mobile API boundary**. Reuse portable client; add versioned endpoint/decoder/error/command coverage needed by native features, preserving web parity and shared calculations. | SAFE-04 |
| MOB-02 / N | **Implement secure iOS/Android session flows**. Real app shell and sign-in/refresh/logout/revoke/current-role flow, secure OS key storage and interruption fences; Foundation owns all backend auth/session changes. | MOB-01 |
| MOB-03 / N | **Prove one real financial app workflow**. Location selection, Safe Drop/photo, interrupted/lost reply, restart and original-command recovery on both native platforms. | MOB-02 |
| MOB-04 / N | **Port every existing role/module workflow**. Daily operations, payouts, cash, fuel, EBT/lottery, schedules/hours/pay/advances, docs/licenses/reminders, reports/month close and owner/support permissions. | MOB-03 |
| MOB-05 / N | **Add new-module parity and compliant subscription flow**. Live Sales, Gmail AI workspace, bills/debts/finance/fuel/compliance, onboarding/lifecycle/usage/support, incremental as stable APIs arrive. | MOB-03 |
| MOB-06 / Q | **Qualify camera, push, links, sharing and accessibility**. Real camera/file capture, opt-in push, app links, background/foreground, export/share, rotation/connectivity and TalkBack/VoiceOver across existing/new workflows. | MOB-03 |

### QA/release

| ID / lane | Remaining result | Engineering prerequisites |
|---|---|---|
| QA-A01 / O | **Implement the tracked canonical mixed-load harness**. Recover/rebuild the absent reviewed supervisor/driver in source; own-loopback guards,100synthetic actors/two customers/seven locations, representative volumes and simultaneous capture/OCR/report/export. | SAFE-03, SAFE-04 |
| QA-A02 / Q | **Execute full capacity, fairness and isolation workload**. Run the approved mix and capture/OCR/report/export interference, API/client/job latency, queue age, limits, leaks and exact totals under each declared supported profile. | QA-A01, SAAS-A05 |
| QA-A03 / Q | **Run cross-system duplicate and failure acceptance**. Test invoice photo+Gmail+POS payment, fuel note+invoice, bank batch+sale, owner conflicts, closed periods, malformed sources, credentials/provider loss, partial periods and reordered/lost replies. | SAFE-06, SAFE-07, BIZ-01, BIZ-02 |
| QA-A04 / Q | **Complete web/device/accessibility and regression coverage**. Maintain exhaustive old/new role/feature acceptance, drafts/uncertain saves, navigation, browser layouts and actual device/accessibility coverage with independent verdicts. | SAFE-01 |
| QA-A05 / Q | **Observe internal operations and unrelated pilots**. Run seven internal locations and two unrelated authorized customer pilots covering supported-profile onboarding, close/payroll, support, export and cancellation. | QA-A02, OPS-A02, OPS-A03, OPS-A04, SAAS-A04, SAAS-A08 |
| QA-A06 / L | **Compose, independently approve and package the release**. Serialize integration, exact-source checks/contracts/unit/PG/build/browser/recorded APIs; populated upgrades/replay, old/new app-worker and new queue-family compatibility, backup/cutover fences and canary/abort/forward-repair package. | QA-A03, QA-A04 |

## Requirement preservation and reporting

The register retains CORE-01–04, INT-01–06, POS-01–10, MAIL-01–10, BILL-01–02, DEBT-01–02, FIN-01–03, FUEL-01, PAY-01, DOC-01, RPT-01, SAAS-01–05, OPS-01–02, MB-01–02, QA-01–02, and adds INS-01–04. Original CSV wording, acceptance and dependencies are preserved. All completion-plan table rows and matching examples have direct child-task links; headings/context remain identifiable rather than being misreported as implemented features.

Preserved specifics include exact many-to-many payment/credit allocations; recurring expected bills distinct from received bills; owner reimbursements/tax-review; non-account counterparties and debt receipt/repayment; actual receipt distinct from 24/48-hour review; restaurant LLC/franchise financial separation; optional QuickBooks export; effective-dated fuel/tank mappings; templates distinct from completed inspections; license renewal instructions/history; legal holds/archive without automatic three-year deletion; full customer exports; native store-policy decision before subscription purchase; no ingredient/recipe/personal-finance expansion, remote pump/price control, full offline financial posting or payroll/tax filing added through this plan.

When work resumes, each task records not-started/active/implemented/reviewed/fixture-verified/field-verified/owner-decision/blocked independently, with code, test and exact source references. Publish counts with denominators and separate engineering from external gates. Do not turn touched work items into a percentage of functionality completed. The 80 proposed tickets have no claimed implementation completion merely because this decomposition exists. Required original requirement-to-code/evidence traceability is updated in the same Git repository when implementation resumes.

## Source identities and Google references

Repository: https://github.com/abdulrahmanmuhamad/business-management

Saved candidate package SHA-256: `2492ff5a5989c779b21e835e5375011c9bb217e67e973521f940a79073120a85`.

- Business-Management-Implementation-Backlog.csv: `c633acfa16f060d054dfb427e0f9ecb71381935536b32d2f5e6b422aa0854310` (18125 bytes).
- Business-Management-Safe-Execution-Command.md: `69099f9be401c4c2dcf05472d821b9a27d4f9b4d6c355afd66b81219495607eb` (20787 bytes).
- Business-Management-Completion-Plan.docx: `00daac99c115e79b614b6998412e7991615c53d2948f049188af62c6da2484b3` (54987 bytes).

Official Google references checked for this plan:

- Gmail authorization scopes: https://developers.google.com/workspace/gmail/api/auth/scopes
- Gmail push/history/watch behavior: https://developers.google.com/workspace/gmail/api/guides/push
- Workspace user-data developer policy: https://developers.google.com/workspace/workspace-api-user-data-developer-policy

**Next action is your review of this plan. No application implementation, mailbox/provider connection, branch publication or deployment resumes in this planning turn.**
