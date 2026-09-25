# BM-017 readiness and implementation plan

Prepared: 2026-09-25

Task boundary: readiness analysis and planning only. No implementation, migration, contract edit, route, UI, commit, push, deploy, external account action, reset, stash, rebase, merge, subagent, or production probe was performed.

Implementation addendum for `D:\bm017-foundation`: this copied planning artifact
was preserved and included as authorized input. The Foundation task added migration
`044_bm017_pos_reports_sales.sql`, the `packages/database/src/pos.ts` wrappers,
migration registry updates and `docs/engineering/BM-017-foundation-handoff.md`.
No generated contracts, HTTP handlers, UI, PNC extraction/comparison, reporting
export, accounting behavior, external service, deployment or push was added.
The follow-up evidence task added dedicated BM-017 integration/concurrency tests
in `tests/integration/bm017-pos-foundation.test.ts`. Those tests exposed and the
task corrected a narrow `record_evidenced_sales` source-dedup defect in migration
`044`; the handoff records the current checksum and executed evidence.
The R1 follow-up then tightened duplicate-source handling so equal economic
values converge and conflicting source values return canonical state conflict
with no additional command, audit, outbox or economic effects.
The R2 follow-up enforces the canonical signed-64-bit money bound for BM-017
sales inputs and uses a generated schema-valid receipt `request_id` while
preserving full-length idempotency keys.

## Starting identity

- Worktree root verified: `D:\bm017-readiness`.
- Branch verified: `codex/bm017-readiness`.
- Initial tracked/untracked source state verified clean by `git status --short --branch`: only `## codex/bm017-readiness`.
- Starting/base SHA: `5d4dcbdeb3b3b826dffe99ad9b60fb58934b82c8`.
- `origin/main` SHA: `5d4dcbdeb3b3b826dffe99ad9b60fb58934b82c8`; `HEAD` matched it locally. No network fetch was run for this planning-only task.
- Required merged ancestor `e2429a7106aa48f3d8a157767470880c35c12b52`: verified ancestor of `HEAD`.
- Actual migration head: `043_bm016_application_contract_alignment.sql`; the next migration number is not assumed free until implementation starts from then-current `origin/main`.

## Plain-English feature summary

BM-017 adds the daily POS/source-report slice. A responsible published POS shift, or an explicitly authorized manager/owner override, can submit an original daily POS report for a location/business date. Reports are versioned/replaced without turning duplicate uploads into duplicate sales. A separate evidence-backed manual sales contract records the source-backed sales values that are available; optional values remain missing rather than invented, and EBT is not added to gross sales a second time. Users can read an authorized POS report projection without exposing sensitive original metadata.

## Scope and non-goals

Required by BM-017:

- `P1-10`: responsible published shift uploads daily POS original with actor, business date, version, receipt/review state and override path; receipt is independent of completion and PNC reconciliation (`docs/m0/01_REQUIREMENTS.md:20`).
- BM-017 ticket: dependencies `BM-008,009; Foundation MG-05 POS merge`; owner areas `DOMAIN(evidence/ingestion), API(pos-reports/sales), report responsibility adapter`; scope is original/version retention and source-backed manual sales contract; broader POS extraction only with reviewed samples (`docs/m0/06_TICKETS.md:34`).
- Acceptance: `AT-12,13,27`; POS receipt, report revision after affecting changes, responsible shift/override attribution, no duplicate sales, and idempotent/retry-safe effects (`docs/m0/07_ACCEPTANCE.md:37`, `docs/05_ACCEPTANCE_TESTS.md:18`, `docs/05_ACCEPTANCE_TESTS.md:21`).

Existing dependencies:

- Evidence intake supports `entry_attachment`, `pos_report`, and `pnc_report` purposes in domain and DB wrappers (`packages/domain/src/evidence/intake.ts:10`, `packages/database/src/evidence.ts:18`).
- Evidence metadata tables and object versions exist (`packages/database/migrations/012_evidence_metadata.sql:1`, `packages/database/migrations/012_evidence_metadata.sql:30`).
- Authenticated evidence intake and upload-context functions exist (`packages/database/migrations/019_evidence_intake_authority.sql:469`, `packages/database/migrations/026_evidence_upload_context_authenticated_authority.sql:14`).
- Schedule responsibilities are persisted and tested with `pos_report` responsibility (`tests/integration/schedule-foundation.test.ts:190`, `tests/integration/schedule-foundation.test.ts:214`).
- Business-day primitives exist in MG-04 operations (`packages/database/migrations/032_mg04_operations_safe_drops.sql:38`, `packages/database/migrations/032_mg04_operations_safe_drops.sql:763`).

Explicitly deferred or out of BM-017:

- PNC machine report extraction/comparison belongs to BM-018/BM-019, not BM-017 (`docs/m0/06_TICKETS.md:35`; `docs/m0/01_REQUIREMENTS.md:21`).
- UI integration for daily cards/uploads belongs to BM-024B (`docs/m0/06_TICKETS.md:42`).
- Versioned operational report data and PDF/Excel/CSV/print implementation belongs to BM-027 (`docs/03_MILESTONES.md:49`).
- Detailed POS drawer comparisons, broad automatic POS extraction, settlements and full cash accounting are P2/source-capability work, not this slice (`docs/m0/01_REQUIREMENTS.md:57`).

## Requirement / contract / capability matrix

| Workflow | Requirement and acceptance | Actor and authority | Contract operation | Request schema | Success response | Existing Foundation dependency | Existing Application | Missing capability | Required proof |
|---|---|---|---|---|---|---|---|---|---|
| Submit daily POS report | `P1-10`; BM-017 ticket; `AT-13`; `AT-27` | Responsible published shift with `pos_report` responsibility, or explicit authorized override. Current session controls tenant/location; report evidence must be clean and scoped to the location. | `POST /locations/{locationId}/pos-reports`, `submitPosReport` (`packages/contracts/src/generated/openapi.json:8819`) | `ReportSubmissionCreate`: required `business_date`, `shift_assignment_id`, `evidence_id`, `evidence_version`; replacement requires `replaces_report_id` and `expected_replaced_version` (`packages/contracts/src/generated/schemas.json:3948`) | `201 PosReport`: `id`, `version`, `business_date`, `evidence_id`, `evidence_version`, `submitted_by`, `submitted_at`, `shift_assignment_id`, `receipt`, `review`, `supersedes_id` (`packages/contracts/src/generated/schemas.json:4021`) | Evidence intake/upload context, schedule assignment context, business-day snapshot primitives, idempotency/audit/outbox tables exist. | No route file found under `apps/web/app/api/v1/locations/[locationId]/pos-reports`. | Foundation tables/functions for report submissions/version heads/replacements; responsibility/override adapter; evidence clean-state and purpose validation; report projection; app wrapper and HTTP handler. | Integration test with real restricted `bm_app` function: responsible shift succeeds; unassigned shift denied; owner/manager override attributed; duplicate/replacement does not create sales; replay current authority checked. |
| Read POS report | Authorized report/evidence projection; no sensitive original via metadata | Same tenant/location read authority; exact inaccessible/wrong-location IDs must be nondisclosing. | `GET /locations/{locationId}/pos-reports/{reportId}`, `getPosReport` (`packages/contracts/src/generated/openapi.json:8949`) | Path `locationId`, `reportId`; no body | `200 PosReport` | Evidence metadata can be fetched through existing security helpers, but no POS report table/export exists. | No route file found. | Exact-ID report projection with current authority, nonsensitive evidence metadata, replaced/rejected status visibility, nondisclosing failures. | Integration and HTTP tests for same-location read, replaced report history projection, cross-tenant/wrong-location/nondisclosing behavior. |
| Record evidenced/manual sales | `P1-10`, `P1-20`, BM-017 ticket says “sales-entry contract”; optional evidenced source fields only; EBT not additive | Responsible POS shift or management sales action with location authority; sales must be tied to a canonical report and evidence/source identity. | `POST /locations/{locationId}/sales`, `recordEvidencedSales` (`packages/contracts/src/generated/openapi.json:9066`) | `SalesCreate`: required `business_date`, `report_id`, `report_version`, `gross_sales`, `void_total`, `categories`, `evidence_id`; exact nonnegative money strings; optional values represented by contract fields/nulls, not invention (`packages/contracts/src/generated/schemas.json:4097`) | `201 MutationReceipt` (`packages/contracts/src/generated/schemas.json`, `MutationReceipt`) | Exact money domain utilities, business days, economic events, audit/outbox/idempotency exist; operation primitives are safe-drop/payout-specific today. | No `sales` route found. | Foundation `sales_record`/source identity table or additive operation subtype; one logical economic/source record per report/source identity; idempotent create/conflict; exact money and category validation; invalidation of dependent report snapshots by reference only. | Restricted-role integration tests for create, duplicate upload/source dedup, changed same-key conflict, EBT non-additive invariant, exact money over JS safe integer, audit/outbox privacy. |
| Report replacement/versioning | `AT-12`; `P1-10`; POS receipt separate from review/reconciliation | Authorized replacement actor; atomic current-head precondition. | Part of `submitPosReport` via `replaces_report_id` and `expected_replaced_version` | Replacement branch of `ReportSubmissionCreate` requires `replaces_report_id` plus `expected_replaced_version`; new submission omits replacement version. | New `PosReport` with incremented version and `supersedes_id`; prior original/evidence retained. | Generic idempotency, audit/outbox and immutable evidence versions exist. | No route or DB export. | Current-report-head uniqueness per location/business date/report identity; atomic conflict on concurrent replacement; old original/evidence retained; receipt/review states separate. | Two-session concurrency test: same report concurrent replacements yield one new head and one conflict; prior evidence/version remains readable under authority. |
| Source and dependency invalidation | `MX-04` says POS received, operations incomplete, PNC mismatch, review acknowledged and report published can coexist; revision preserves historical source status (`docs/m0/07_ACCEPTANCE.md:51`) | System and authorized actors; event consumers must receive references only. | Event contract includes `pos.report.submitted.v1` (`packages/contracts/src/generated/events.json:68`) | N/A | Reference event/audit/outbox | Outbox table and event primitives exist; report snapshot implementation is later. | No BM-017 producer. | Emit reference-only `pos.report.submitted.v1`/source invalidation payloads without private file links or financial overexposure. | Audit/outbox assertions: tenant/location/report/version/evidence refs only; no original URLs or unsupported financial fields. |

## Confirmed gaps

- No POS report or sales persistence exists. `rg` found only contracts/examples and evidence purpose strings for `pos_report`; no `report_submission`, `sales_record`, `submitPosReport`, `recordEvidencedSales`, or POS route implementation.
- No Foundation MG-05 POS merge is present after migration 043. `docs/m0/03_ENTITY_MODEL.md:128` describes MG-05 as future POS/sales/evidence versions, extraction candidates, configurable PNC windows/multiple-machine coverage/report/run and source dedup.
- No TypeScript database wrappers exist for POS reports or sales; `packages/database/src` has evidence, schedule, operations, payroll, timekeeping, support and identity modules only.
- No HTTP route files exist for `/locations/{locationId}/pos-reports`, `/locations/{locationId}/pos-reports/{reportId}`, or `/locations/{locationId}/sales`.
- No `tests/integration/pos` exists despite the BM-017 ticket naming it as the required gate.
- Contract is complete enough for BM-017 Foundation/Application implementation. I found no need to rename endpoints or change schemas before implementation.

## Integration prerequisites checked

- Tenant/location/current authority: existing sessions, memberships, permission grants, support grants and route context exist; BM-017 must call Foundation exports under current session and never accept tenant/actor/source authority from clients.
- Evidence: private original metadata/versioning, clean/quarantine/reject states and authenticated upload context exist; BM-017 must consume an existing clean `pos_report` evidence object/version and preserve original versions.
- Business dates/timezones: existing business-day functions snapshot timezone/cutoff/currency/precision; BM-017 must use those rather than comparing raw calendar dates.
- Exact money: `Money` uses string `minor_units`; sales implementation must never coerce to JS number.
- Idempotency/current-authority replay: generic records exist; BM-017 commands must use operation-specific command hashes and replay only after current authority revalidation.
- Immutable history: existing operations establish append-only/version patterns; POS report replacements and sales source effects need the same head/version discipline.
- Audit/outbox privacy: BM-017 events must be reference-only and avoid original file links or unsupported sales detail leakage.
- Pagination/list consistency: BM-017 has no report list contract in this ticket; do not invent a list endpoint. Exact read only.
- Existing worker boundaries: no extraction worker is required for BM-017. Broad POS extraction belongs later unless reviewed samples explicitly authorize it.

## Runtime probes executed

Source and environment probes only; no full suite or infrastructure reset was run.

- Read required `README.md`, `docs/01_SCOPE_AND_RULES.md`, attached user request.
- `git status --short --branch`: clean branch.
- `git rev-parse --show-toplevel`: `D:/bm017-readiness`.
- `git rev-parse HEAD`: `5d4dcbdeb3b3b826dffe99ad9b60fb58934b82c8`.
- `git rev-parse origin/main`: `5d4dcbdeb3b3b826dffe99ad9b60fb58934b82c8`.
- `git branch --show-current`: `codex/bm017-readiness`.
- `git merge-base --is-ancestor e2429a7106aa48f3d8a157767470880c35c12b52 HEAD`: ancestor verified.
- `rg --files` and focused `rg` inspections for BM-017, POS reports, sales, evidence, business dates, migrations, routes and tests.
- Node JSON extraction from generated OpenAPI/schemas for POS report and sales operations.
- `node --version`: `v24.21.0`.
- `corepack pnpm --version`: `12.3.4`.
- Disk capacity: D free `9370251264` bytes; C free `6287654912` bytes.
- `Test-Path node_modules/.pnpm`: `False`; dependencies are not installed in this checkout.
- Migration head inspection: latest files are `039` through `043`.
- Read `package.json` and `compose.yaml`: pinned Node/pnpm match package engines; PostgreSQL image is `postgres:18.6-bookworm` on `127.0.0.1:${BM_POSTGRES_PORT:-55432}:5432`.

Runtime proof not executed:

- No database startup/reset, no migration run, no restricted-role SQL probe, no route test, no browser test and no full repository suite. Source inspection was sufficient to prove the material BM-017 implementation gap because no POS/sales Foundation export or route exists.

## Implementation phases

### A. Contract decision/alignment

No contract decision is required before BM-017 Foundation. Existing operations and schemas define the needed surface. Protected files: `packages/contracts/**`, `docs/m0/contracts/**`, generated schemas/events/openapi, unless implementation discovers a concrete incompatibility that cannot be bridged additively.

One implementation-time semantic to preserve, not reopen: daily POS receipt is source evidence received, not operational completion, reconciliation, review or report publication (`docs/01_SCOPE_AND_RULES.md:46`).

### B. Foundation implementation

Scope:

- Add an additive migration after the current head for POS report submissions, report versions/replacement heads, manual/evidenced sales source records and any required source-dedup identity.
- Add `SECURITY DEFINER` functions for `submit_pos_report`, `get_pos_report`, and `record_evidenced_sales` or equivalently named internal exports that map to the canonical operation IDs.
- Consume existing clean `pos_report` evidence object/version; validate same tenant/location, purpose, version and access.
- Resolve responsible published shift from BM-009 schedule assignment responsibility `pos_report`; allow explicit manager/owner override only with a required override note when no responsible assignment is used.
- Use existing business-day/currency precision snapshots; reject incompatible location/day/currency facts rather than fabricating values.
- Preserve original evidence/object versions and report replacement lineage.
- Emit reference-only audit/outbox, including `pos.report.submitted.v1`.
- Add TypeScript wrappers in `packages/database/src`, likely `ingestion.ts` or `pos.ts`, following existing database wrapper style.

Authorized file areas:

- `packages/database/migrations/044_*.sql` or then-current next migration.
- `packages/database/src/**` narrowly for POS/report wrappers.
- `packages/domain/src/evidence/**` or a small ingestion domain module only if request normalization needs shared code.
- `tests/integration/pos/**` or `tests/integration/bm017-pos*.test.ts`.
- `docs/engineering/BM-017-foundation-handoff.md`.

Protected files:

- Existing merged migrations `001` through `043`.
- Generated/canonical contracts unless a documented incompatibility is proven.
- BM-013 through BM-016 Foundation behavior.
- UI files and PNC/reporting worker code.

Required Foundation tests:

- Responsible shift can submit a POS report; unassigned shift cannot submit on its behalf.
- Owner/manager override succeeds with attribution and does not impersonate the responsible employee.
- Evidence must be clean, same tenant/location, correct purpose `pos_report`, and matching version.
- Duplicate same-key/same-payload replay returns one report; changed payload conflicts.
- Replacement requires current `expected_replaced_version`; concurrent replacements commit one head and one conflict.
- Replaced prior evidence/version remains retained and authorized-readable.
- Sales record references a current report/version and one evidence/source identity; duplicate source does not create duplicate sales.
- Exact money strings, nullability and optional category behavior match contract.
- Audit/outbox payloads are reference-only.

### C. Application/API implementation

Scope:

- Add Next route handlers for:
  - `POST /api/v1/locations/[locationId]/pos-reports`
  - `GET /api/v1/locations/[locationId]/pos-reports/[reportId]`
  - `POST /api/v1/locations/[locationId]/sales`
- Add strict request parsing, idempotency-key handling, same-origin/Sec-Fetch-Site guard, no-store responses and bounded rate buckets using existing route patterns.
- Serialize exactly `PosReport` and `MutationReceipt`; do not add report lists, dashboards or UI.
- Map exact-ID inaccessible/wrong-location/foreign-tenant/unknown report IDs to canonical nondisclosing behavior.

Tests:

- Unit tests for parsers, money string preservation and error mapping.
- E2E/API tests using real restricted Foundation exports for submit/read/sales, override attribution, replay/conflict and nondisclosure.

### D. UI integration

Out of BM-017. Hand off to BM-024B for daily cards/uploads and BM-027 for versioned operational reports/exports after APIs pass.

## Compatibility with BM-013 through BM-016

- BM-013/BM-014 payout privacy and operations revision/evidence rules remain untouched. BM-017 sales must not reuse payout tables in a way that exposes payroll/vendor/private evidence fields.
- BM-015 schedule/timekeeping is a dependency for responsible-shift authority and must not be reopened. Schedule responsibility is source authority, not physical attendance.
- BM-016 payroll/advances are unrelated except for shared money/privacy conventions; BM-017 must not introduce payroll allocation, repayment, or private-advance behavior.
- Existing merged migrations remain immutable. BM-017 must be expand-only and rollback by disabling new routes/commands while preserving originals, reports, sales records, audit and outbox history.

## Environment readiness

- Node `v24.21.0` and pnpm `12.3.4` match pinned engines.
- Checkout-local dependencies are not installed (`node_modules/.pnpm` absent). Implementation will need frozen install using checkout-local virtual store before tests.
- Docker PostgreSQL 18.6 is configured in `compose.yaml`; implementation should use an isolated project/port/database/object-storage root, not the default shared database.
- Disk free space is limited but workable for focused readiness and implementation probes: D about 9.37 GB free, C about 6.29 GB free.
- Suggested isolated BM-017 implementation settings: `BM_POSTGRES_PORT=55440`, unique `COMPOSE_PROJECT_NAME=bm017_pos`, isolated `PRIVATE_OBJECT_STORAGE_ROOT`, web port `3117`, worker health port `3217` if a worker is needed.

## Unresolved decisions

No material product decision blocks BM-017 Foundation. The implementation must not invent broad POS extraction, drawer settlement comparisons, report exports, PNC reconciliation, dashboard states, or accounting policy. If the sales categories need a configured category catalog beyond arbitrary `category_id`, that should be treated as an implementation schema alignment detail only if the existing contract examples cannot be persisted safely.

## Verdict

**BM-017 READY FOR FOUNDATION IMPLEMENTATION**

Rationale: the BM-017 contract surface is defined and dependencies from BM-008/BM-009/BM-013 through BM-016 are present enough to build on, but the actual POS report/sales Foundation exports, tables, runtime grants, wrappers, routes and tests do not exist. Application-only implementation would require handler SQL or fabricated behavior and is therefore not authorized.

## Exact next implementation task

Implement only the BM-017 Foundation POS report and evidenced-sales primitives:

- Add the next additive migration after the current head for POS report submissions/versioning/replacement and evidenced sales/source dedup.
- Add restricted Foundation exports and TypeScript wrappers for `submitPosReport`, `getPosReport`, and `recordEvidencedSales`.
- Validate current session authority, responsible `pos_report` shift/override, evidence purpose/version/clean state, business-date snapshot, exact money strings, idempotency and replacement concurrency.
- Add focused integration tests under `tests/integration/pos` or equivalent.
- Produce a Foundation handoff. Do not implement HTTP routes, UI, PNC extraction, reporting/export, dashboard status, external integrations, broad POS extraction, accounting, or production deployment in that task.
