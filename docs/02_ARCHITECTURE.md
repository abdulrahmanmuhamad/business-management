# 2. Proposed architecture

## Decision
Use a TypeScript modular monolith: one web/API application and one worker process, sharing tested business modules. No Kubernetes, microservice fleet, Kafka, vector database or Redis is required for the first release. A worker is needed so OCR, report generation and retries do not run inside a short browser request.

| Layer | Proposed choice | Reason for this project |
|---|---|---|
| Web and HTTP API | Next.js App Router, React, TypeScript; thin versioned Route Handlers | Phone/laptop UI plus explicit API boundaries in one deployment [S5]. |
| UI | Tailwind compiled at build, accessible reusable components (shadcn/ui-style), responsive cards/tables | One consistent role-based interface. No runtime styling CDN. |
| Identity | Better Auth with passkeys and controlled email OTP onboarding/recovery | Documented passkey/OTP/PostgreSQL support [S6–S8]. Do not handwrite cryptographic login. |
| Authorization | Application policy service plus PostgreSQL tenant row isolation; field-specific responses | Role alone is insufficient for schedules, own records and payroll. PostgreSQL RLS has privileged-role bypasses that must be controlled [S9]. |
| Database | Managed PostgreSQL (Supabase as proposed host), Kysely queries + reviewed SQL migrations | Relational constraints, precise values, reporting and idempotent transactions. Use one migration history including generated auth schema. |
| Uploads | Private S3-compatible object storage (R2 proposed); local equivalent for development | Originals outside database, short-lived authorized access, metadata in PostgreSQL. |
| Jobs | pg-boss with transactional outbox and deduplicated handlers | PostgreSQL-backed jobs with retries/scheduling; avoids an extra queue service [S10]. |
| Notifications | Persistent inbox, web push, transactional email provider | Access-controlled messages, retry/delivery history; no promises of guaranteed immediate phone display. |
| Validation/contracts | Zod + generated OpenAPI/JSON Schemas, versioned events | Forms, imports and worker use the same contracts. |
| Tests | Vitest, real PostgreSQL integration tests, Playwright browser journeys | Validate behavior, not screenshots or mock render strings alone. |
| Deployment | Render web/worker; Supabase PostgreSQL; private object store; separate staging | Fits previous managed-hosting direction without making provider APIs part of business rules. |

These are proposed stack choices, not previously delivered code. Using Better Auth means Supabase is the proposed database host, not a second competing authentication system. Freeze supported compatible versions and exact lockfile/image pins in M0; no guessed 'latest' versions in scripts.

## Repository structure to create during M0/M1
```
business-management/
  AGENTS.md
  apps/
    web/                 # UI and thin /api/v1 Route Handlers
    worker/              # queued OCR/import/report/notification jobs
  packages/
    contracts/           # canonical DTOs, OpenAPI, JSON Schemas, event versions
    domain/
      identity/ access/ locations/ scheduling/ timekeeping/
      operations/ fuel/ ebt/ lottery/ reconciliation/
      payroll/ evidence/ ingestion/ notifications/ reporting/
    database/            # Kysely types, reviewed SQL, migrations, scoped sessions
    integrations/        # provider interfaces; adapters added behind flags
    ui/                  # common design system
    testing/             # deterministic fake clock, test factories, golden fixtures
  docs/
    requirements/ decisions/ architecture/ acceptance/ runbooks/
  tests/
    integration/ e2e/ fixtures/
  infra/                 # local environment and deployment definitions
  .codex/agents/         # optional role configurations, not app runtime agents
```
Do not build empty tables for every possible future idea. Implement the shared identity, transaction, evidence, and event primitives now; retain explicit contracts/module boundaries for the rest.

## Data design that must exist from the first release
Identity: user, session, tenant, membership, owner designation, legal entity, location, effective-dated operator association, scoped role grant, field permission, support grant.
Time: location business calendar, shift template, dated published shift assignment, schedule version, temporary access grant, time log with separate break intervals where used, rate history and payday policy.
Operations: immutable-ID safe drop and payout, movement/source references, vendor/invoice reference, revision and cancellation, business-day record, report submission/version, PNC window/run, fuel grade/tank/reading/delivery, EBT shift record, lottery component record.
Evidence: original document object/version/checksum, detected type, source identity, authenticated tenant/connection scope, extraction run, field candidates and evidence, validation outcome, matched business entity, imported-source conflict decision.
Reliability: audit event, outbox event, job/attempt, notification/delivery, idempotency record, report snapshot/version, backup/restore run record.
Future finances: preserve economic event identity, currency, occurrence time, source/destination/method, entity/location allocation, counterparty, invoice-versus-payment link, external reference, reversal relationship. Define an accounting-mapping interface now; implement and backfill approved ledger mappings later without inventing missing opening balances or displaying premature P&L.

## Non-negotiable storage/write rules
Use integer minor units for posted money; rate/fuel-cost calculations use exact decimal representations with explicit rounding. Gallons use decimal precision suitable for source measurements, not binary floating point [S11]. API money/decimal values have documented serialization.
Every tenant-owned record, job, event and evidence link has required tenant scope. Cross-table references validate same-tenant ownership. Platform identity/control-plane tables are deliberately separate.
Normal business queries use a scoped non-owner/non-BYPASSRLS role. Set scoped context transaction-locally and clear it correctly with pooled connections. Authorization checks use authenticated server context, not a tenant ID asserted by an uploaded document. RLS supplements, not replaces, action and field permissions [S9].
One write transaction persists the business revision, audit record and outbox event. Handlers accept a unique command/idempotency key. External retries must not duplicate business effects; do not claim a queue guarantees exactly-once external side effects.
Use record versions/optimistic concurrency: two edits never silently overwrite. Cancel by audited reversal/cancellation, not physical deletion of evidence. Recalculate affected original and new reporting periods after time/amount corrections.

## Runtime document pipeline, separate from Codex
Codex agents write software. Runtime extraction workers process customer documents after deployment. They use separate credentials, budgets, audit identity and permissions.

Authenticated capture → private original → type detection → text/CSV/PDF parsing where possible → OCR/vision only where needed → strict field schema → location/date/currency/math validation → source match/deduplication → normal business command → audit/outbox → reconciliation/report update → permitted notifications.

Runtime units: intake worker (deterministic), document classifier (model optional), extractor (model/OCR as needed), location resolver (tenant-scoped rules plus candidate suggestion), validator/matcher (deterministic rules), posting service (deterministic authorized commands), notification/report worker (deterministic).
Treat an OCR-suggested record as a candidate, not a second independent transaction. A check payout is a payment record, not proof the bank has cleared it. Distinguish issue/payment and clearing dates for later bank reconciliation.
Do not use a swarm of autonomous agents to mutate financial records. Models return candidates, not SQL. Structured Outputs helps enforce shape, not factual correctness [S12]. Store provider/model/prompt/schema versions and source-field evidence; do not treat self-reported confidence as sufficient proof.
Validated records auto-post as requested, followed by optional owner/manager review. Unreadable required values, ambiguous location, inconsistent period or unsupported document type enter Needs Attention without guessed financial posting. The owner has accepted the prior general recommendations; preserve this explicit exception behavior in the final spec.
P1 implements real targeted PNC extraction and its retry/reconciliation path. Daily POS files are preserved and a stable sales-entry contract exists; more POS-field extraction can be added after samples. General invoice/supplier/mail automation follows in P2.

## External-source readiness
Define SourceConnector capabilities: authorize, list since cursor, fetch original, normalize candidate, health, revoke, retry, with source-specific implementations. Tenant/location connection mappings are server-owned. Record last-success and start cursor; resync must be bounded and duplicate-safe.
No scheduled backend depends on an employee session that expires after a shift. A worker uses a narrowly scoped service identity, retains the submitter attribution, and rechecks location/tenant/connection validity when posting.
No browser automation or invented endpoints to claim portal integration. Official read-only API/export/authorized forwarding/file fallback first. Test actual provider access in a limited spike before promising it. External messages and documents are untrusted inputs, not agent instructions.

## Environment and operational controls
Separate local, staging and production databases, buckets, auth origins, mail destinations, queue namespaces and provider credentials. One worktree must not migrate or consume another's database/queue.
Production mutations/deployments require the user's explicit approval. Never copy customer mailbox contents, bank credentials or production API keys into Codex prompts or fixtures. Use redacted representative samples and generated development data.
Private files need malware/type/size validation, checksums and authorized streaming or short-lived links. Protect evidence recovery separately from database backup. Logs, monitoring and admin queue views redact financial/payroll content. No production demo-data overwrite button.
