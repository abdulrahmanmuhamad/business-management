# Business Management implementation command

Use this command with the complete attached Business-Management-Completion-Plan.docx and Business-Management-Implementation-Backlog.csv. It authorizes engineering and isolated validation; production release remains a separate owner decision.

## Mission and sources

PROJECT: Gas Station / Business Management
REPOSITORY: abdulrahmanmuhamad/business-management

Act as the implementation lead. Complete every feature and acceptance requirement in the attached completion plan, including all paragraphs and tables, and preserve all 52 original backlog IDs. Add the Insite360/the Hub requirements below without dropping any existing item. The current site is live and used by real people. Preserve its behavior, records, access controls and availability throughout development.

Fetch the actual current main and inspect subsequent work before changing anything. The plan's f04dd45 reference is historical evidence, never a reset target. Read AGENTS.md, README.md, canonical scope, decisions, permissions, contracts, ownership records, migration and release/recovery runbooks. Read the entire DOCX including tables, and the entire CSV including acceptance criteria and dependencies. Verify the source files are available; never claim that reading a filename or this summary covers their contents. If an attachment cannot be read, identify the exact missing source and complete source-independent inspection meanwhile; do not invent its requirements.

Use the current owner's instruction as the requested implementation scope while preserving existing approved invariants and exclusions. Reconcile discrepancies among the draft, current canonical decisions and actual implementation explicitly. Accounting basis, opening balances, fuel costing, employer/workweek policy, transfer review/receipt rules, prices/grace/allowances, retention and provider entitlements must not receive invented commercially or financially consequential defaults. Build configurable behavior, prepare concrete proposals and keep undecided activation gated while completing independent engineering.

This is an execution task, not a request for another high-level plan. Implement dependency-ready work in reviewed increments, fix findings, verify composed candidates, and continue through all feasible milestones. Separate real external blockers from unfinished engineering. Preserve failed evidence and never label a blocked or simulated check as passed.

## Protect the live service before writing or pushing

1. Establish which URLs and environments people actually use, their deployed release identities and dependencies, and all deployment triggers. Treat an environment as live if people use it even if its name says staging. Inspect repository workflows and connected hosting/CD settings: a manually dispatched GitHub workflow does not prove that a separate host lacks automatic deployment.
2. Use the same repository, isolated feature branches/worktrees, and a dedicated non-deploying integration branch. Never force-push, reset, replace or delete shared/live branches. Preserve uncommitted work and other active agents' reservations. Do not create another application repository or fork the business rules merely to isolate development.
3. Before remote pushes/PRs, establish that the intended branches and preview workflows cannot deploy to, bind to or mutate live services. If this cannot be proved, keep work local and prepare reviewable commits/patches until an isolated remote route is available. Do not alter live deployment settings to obtain that route without owner approval.
4. Give development and staging independent databases, credentials, files/object roots, queues/outbox consumers, caches, volumes, origins/domains, ports, OAuth clients, Gmail/Pub/Sub routes and provider test configuration. Do not share a live writable database or let a test worker drain live jobs. Feature flags and branch names do not establish isolation.
5. Ordinary development/tests use synthetic or permitted redacted fixtures and captured transports. Disable real email/SMS, billing collection and external posting. Do not connect tests to a real register/mailbox, use production secrets, copy private production data or perform production load/security/fault tests. Authorized provider commissioning is a separately controlled acceptance step.
6. Do not deploy or migrate the environment currently serving users, modify its data/configuration/traffic/credentials, initiate money movement, activate live SaaS billing, send real messages, buy resources or delete history under this engineering command. Do not merge to main or another live-linked release branch. Complete a reviewable production package first, then obtain approval for the exact candidate and rollout.
7. Use existing authorized included resources. If an isolated staging target is unavailable, finish local/CI implementation and the deployment package; identify the precise resource/setup dependency. Never reuse the live target as a shortcut.

## Parallel work without collisions

Use multiple agents within available capacity and repository limits. Start with one Lead, Foundation, Integrations, Application, independent QA and read-only research as useful. At most THREE concurrent repository-write workers, or fewer if current instructions require it. The Lead counts as a writer whenever editing; pause/release another write slot first. Do not invent additional slots or count another session as ended without verified handoff.

Foundation exclusively owns SQL/schema/auth/queue migrations and database grants. Lead serializes shared API/event contracts, generated contracts, root dependencies and integration composition. Integrations and Application request cross-scope changes through those owners. Reassign ownership explicitly if needed; never have two active writers change the same file or shared schema surface.

Each writer needs a ticket, explicit file/surface reservation, branch/worktree, independent database/queue/storage prefix/ports, dependency commit identities, and an acceptance contract. Pin shared contracts before dependent implementation. Run isolated tasks in parallel, then compose and merge accepted changes sequentially into the non-deploying integration branch. Serialize heavyweight full-suite tests on shared compute to prevent resource interference. Writers cannot approve their own work. QA uses independent evidence and sends fixes back through the assigned owner.

Maintain an ownership and dependency register. Checkpoint real commits, remaining work and actual ownership release at handoff. A conflict stops only the affected write scope; continue other independent work. Apply current repository QA/merge requirements without bypassing them.

## Exhaustive scope and traceability

Before implementation, create a version-controlled requirement register mapping EVERY attached plan paragraph/table requirement and CSV row to its current implementation, gap, owner, dependencies, code, API/schema/events, tests, independent review, candidate/deployment identity and operational evidence. Keep implementation, fixture proof, field validation and production acceptance separate. Preserve the original IDs; split broad tasks into child IDs rather than reducing their scope.

Original 52 IDs to retain:

CORE-01 through CORE-04; INT-01 through INT-06; POS-01 through POS-10; MAIL-01 through MAIL-10; BILL-01 and BILL-02; DEBT-01 and DEBT-02; FIN-01 through FIN-03; FUEL-01; PAY-01; DOC-01; RPT-01; SAAS-01 through SAAS-05; OPS-01 and OPS-02; MB-01 and MB-02; QA-01 and QA-02.

The register must explicitly cover these functional groups:

- Existing roles, tenant/LLC/location scope, shift access, payroll privacy, drops, payouts, cash, fuel, EBT, lottery/scratch-offs, schedules, hours/pay/advances, documents/licenses/renewal reminders, dashboards, reports, month close/reopen, corrections/cancellations, drafts and uncertain-save recovery. Preserve their existing approved rules while adding the new workflows.
- Shared normalized source facts, exact money/quantity representations, native transaction/version identity, provenance, capability catalog, vendor/version compatibility, customer mappings, source authority, cross-channel matching, immutable history and one economic effect per business event.
- Reusable validated Passport integration; authorized Commander integration; NCR Voyix RPOS/CFR interface verification and adapter; SmartPOS/SFTP and version-specific NAXML profiles. Standard Windows/Linux connector packaging, durable bounded encrypted spool, checkpoints, read-only source access, authenticated transport, revocable devices, sensitive-data filtering, signed updates, rollback and clear source-gap reporting.
- All POS-01–10 behaviors: scoped live workspace/detail, items/fuel/discounts/taxes/tenders, finalized sales/refunds/voids/no-sales/paid-outs, prepay/final-dispensed/refund semantics, truthful freshness, recovery/replay, source corrections, exact close reconciliation, configurable review alerts, and measured source-relative latency. Keep missing capability distinct from zero; do not count EBT as extra revenue or source cashier IDs as physical attendance. Each claimed supported vendor/version profile needs at least two field installations, including unrelated businesses, onboarded without customer-specific code changes. One Passport installation and one Commander installation do not certify either profile twice.
- All MAIL-01–10 behaviors: multi-account authorization/location mapping, minimum read access and Google verification, durable push/history/watch renewal/catch-up, activation cutoff, document classification, routing, duplicate matching, validated automatic posting, policy-compatible privacy/evidence/revocation, AI-processing controls and the complete exception/retry workspace. Include general document capture and measured Arabic/handwriting coverage.
- Complete bills, partial allocations, credits/refunds, recurring expected bills, reimbursements and owner tax-review fields; debts/non-account counterparties, receipt/transit, due dates and debt-specific repayments; agreed immediate/24/48-hour transfer review with distinct actual receipt; advanced payroll installments and separately settled paid-period corrections.
- Chart/mappings/openings, balanced double-entry journal, trial balance/P&L/balance sheet/cash flow, approved entity/group/intercompany treatment, and bank/card batches/fees/deposits/chargebacks/reconciliation. Preserve accountant access and optional QuickBooks integration. Never reinterpret chart-only sales history as financial opening entries or start an unapproved historical accounting backfill.
- Fuel supplier/email/portal matching, delivery/invoice linkage, landed costs, approved valuation and explained margin; supported ATG readings/alarms without inventing measurements. Remote pump/price/device control is excluded from these read-only integrations unless separately approved.
- Environmental records, inspections, assignments, recurring tasks, templates, completed evidence, yearly views, reminders, archive/hold/retention; owner exceptions and close readiness with drill-through; restaurant financial separation and approved restaurant-source interfaces. Preserve license renewal history and distinguish delivery acceptance from actual delivery.
- Repeatable customer onboarding/screens, lifecycle enforcement across web/API/workers/connectors, test subscription billing and duplicate/reordered events, existing internal-customer exemption, complete producer quotas/usage/fairness, support tickets/scoped access/retries and full customer exports.
- Offsite/separate-host/selective recovery, delivered technical monitoring and measured RPO/RTO; shared mobile client, secure native sessions and interruption proof, then role/feature parity for BOTH existing features and the newly completed workflows. Any web-only exception needs explicit scope acceptance. Include camera, push, app links, background/foreground behavior, sharing and accessibility; ingestion must continue while phones are closed.
- Mixed 100-user/capture/OCR/report/export workload, unrelated-customer isolation, seven internal locations, genuine close/payroll cycles and two unrelated customer pilots including onboarding/support/export/cancellation. Do not invent device, participant or field results.

## Add Insite360 / Invenco the Hub as explicit work

Add INS-01 through INS-04 alongside the original 52 items.

INS-01: Verify the exact Insite360 Instore/Passport, Forecourt/Encore, Fuel/ATG and Invenco Hub modules, customer subscriptions, devices/software, enrolled sites, rights and approved read-only APIs/exports. Public sources confirm cloud data integration avenues but do not establish our account entitlement or a complete inside-register POS transaction feed. Obtain the current schemas and permitted samples/access through the owner/vendor route. Record what is verified and what remains blocked.

INS-02: Assess coverage separately for in-store basket/items/departments, fuel transactions, stable native IDs, tenders, tax, discounts, voids/refunds/no-sales/paid-outs, closes and ATG/device data. Verify publication delay, polling/push, pagination/cursors, history, replay/corrections, limits, versions and vendor certification. A dispenser or ATG sales feed cannot be labeled a full merchandise POS feed; a portal view/export cannot be labeled an automatic API. Historically documented electronic-journal upload intervals are not a current SLA.

INS-03: Implement the shared cloud adapter only against verified authorized interfaces, using the same source/matching contracts. Prefer it for capabilities it actually supplies, retain the direct Passport PJR path where needed, and keep fallback/report imports honestly labeled. Never scrape the portal, reverse engineer private browser endpoints, invent URLs or change pump prices/reboot devices as part of data collection. Build safe fixture-based engineering while access is pending; report blocked commissioning honestly.

INS-04: Prove cross-source identity and source handover. Insite360/Hub and direct PJR may describe the same transaction under different external IDs. Prevent double posting, support late corrections, compare the SAME source close, and verify a second eligible customer onboards through configuration. If reliable event equivalence is unavailable, designate one posting source and keep the overlapping feed in shadow/reconciliation mode. Read-only shadow operation against a real account still requires its explicit authorization.

Official evidence to verify, not a substitute for the vendor's API contract:

- https://www.invenco.com/us/en/product-listing-page/point-of-sale/instore
- https://www.invenco.com/us/en/resources/blog/transforming-convenience-retail-through-apis
- https://docs.veeder.com/gold/download.cfm?doc_id=11823
- https://docs.gilbarco.com/gold/download.cfm?doc_id=3087&warning=0 (March 2021 historical user guide)
- https://thirdpartypartner.gilbarco.com/pos/subscribe/index.cfm

Prepare the precise vendor questions and evidence requests for owner review. Do not send messages, enroll accounts, accept agreements or purchase entitlements on the owner's behalf under this command.

## Data compatibility, release and evidence

Use additive expand/migrate/contract changes. Never rewrite an applied migration, reset a database, delete customer history or silently recompute historical financial postings. Prove compatibility with the current live app, workers, queued events, original command receipts, API clients, file/evidence versions and existing rows. Retain original authorship, revisions, cancellations, report snapshots, balances, permission scope and business-date/PNC-window distinctions.

Rehearse the exact upgrade from a representative existing schema in an isolated environment, not only a clean database. Use short bounded locks, resumable idempotent backfills, migration checksums and documented failure recovery. Do not activate new scheduled jobs or automated financial writers merely by applying a migration. New functionality defaults off with server-side tenant allowlists and kill switches, including workers/connectors. Browser flags alone are insufficient.

Keep the old source of truth for live customer workflows until a tested live cutover is explicitly approved. Isolated synthetic cutover, migration, backfill and rollback rehearsals are authorized engineering and do not require another approval. Shadow comparison must not double-post money or send real external messages. Test old/new app and worker combinations across the supported migration window. If an older app cannot safely run after a migration, prepare a compatible rollback build or a validated forward-repair path; never relabel an incompatible older release. Restoring a whole old database after users made new entries is not a routine application rollback.

Run focused regressions and all repository-required lint, types, contract generation/drift, unit, real PostgreSQL integration, production build, browser and relevant device checks. Use pinned supported tooling. Do not weaken assertions, conceal failures/skips or confuse mocked provider tests with live delivery. Verify independent QA on the composed exact candidate and fresh hosted CI for that SHA, not just individual worker branches or old heads.

Keep original and new totals/history unchanged where behavior is intended to remain compatible. Test cross-tenant/person/location privacy, revoked/expired authority, concurrent edits, late responses, lost acknowledgements, repeated/reordered messages, provider loss, partial source periods and both clean and existing-database upgrades. Reconcile sale plus close, invoice plus receipt, POS payout plus Gmail evidence, fuel delivery plus invoice, and bank settlement plus sale without duplicate financial effects.

Deploy only to a verified independent non-production target within approved resources. Prepare a staged tenant rollout, opt-in canary, concrete stop/abort thresholds for errors/latency/queue lag and financial mismatches, backup verification, monitoring, and a rollback/forward-repair rehearsal. Explicitly define how in-flight captures, accepted commands and queued work are fenced and reconciled during cutover or rollback. No production migration, deployment, main merge, real provider activation, destructive retention or live billing until the owner approves the exact release identity, migration/cutover steps and remaining risks.

## Execution order and completion reporting

Start vendor/Google access research and concrete external requests early. Complete baseline safety and shared contracts first; then run dependency-ready POS, Gmail/basic bills and SaaS work in parallel within ownership limits. Complete financial/compliance workflows in their actual dependency order. Prove the small native workflow after the shared API boundary passes, and expand parity while the remaining backend work continues.

Before coding, review backlog dependencies for artificial deadlocks: validate parser/transport contracts with samples before field certification; do not require final two-site certification in order to implement the transaction semantics that certification needs. Preserve every acceptance requirement while splitting engineering, certification and owner-dependent activation into explicit child tasks.

Maintain the implementation/evidence register throughout. Report regular concise progress: what changed, what was proved, what failed, which exact external action is needed and the next dependency-ready work. Do not repeatedly ask permission for routine reversible engineering already authorized by this command. A blocked provider/policy/device gate does not justify abandoning independent work or claiming completion.

At each milestone deliver reviewed commits/PRs, the exact candidate SHA, changed requirements, migration/API/event changes, actual test results including failures/skips, deployment/recovery evidence, required configuration and rollback limitations. Stop individual workers at their assigned ticket boundary and hand the next task back to the Lead. Checkpoint safely for another session if needed, including ownership status and unresolved saves/jobs.

Final deliverables: all 52 original items plus INS-01–04 mapped to implemented/verified/blocked/owner-decision evidence; accepted current workflows; no omitted features or falsely completed integrations; a reviewable non-production release candidate and concrete production promotion package. Describe genuine remaining gates precisely. The engineering objective is comprehensive completion with controlled risk; no command alone establishes a zero-regression guarantee.
