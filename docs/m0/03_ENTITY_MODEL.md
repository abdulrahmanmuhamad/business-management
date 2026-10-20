# Core entity model and migration plan

Version 0.2.0-amended. Covers P1-01–21 and INV-01–07. This is a logical model and ordered migration proposal; no SQL, auth-generated schema, queue schema or migration has been created or executed. Foundation is the sole future SQL/auth/queue migration writer.

## Relationships

```mermaid
erDiagram
  USER ||--o{ MEMBERSHIP : joins
  TENANT ||--o{ MEMBERSHIP : contains
  TENANT ||--o{ LEGAL_ENTITY : contains
  LEGAL_ENTITY ||--o{ LOCATION_OPERATOR : operates
  LOCATION ||--o{ LOCATION_OPERATOR : retains_history
  TENANT ||--o{ LOCATION : owns
  MEMBERSHIP ||--o{ ROLE_GRANT : receives
  MEMBERSHIP ||--o{ EMPLOYEE_LOCATION : works_at
  LOCATION ||--o{ EMPLOYEE_LOCATION : administers
  EMPLOYEE_LOCATION ||--o{ RATE_HISTORY : has
  EMPLOYEE_LOCATION ||--o{ PAYDAY_POLICY : has
  EMPLOYEE_LOCATION ||--o{ UNSCHEDULED_WORK : reviews
  LOCATION ||--o{ PNC_MACHINE : configures
  PNC_MACHINE ||--o{ OPERATION_RECORD : attributes_PNC
  LOCATION ||--o{ PUBLISHED_ASSIGNMENT : schedules
  PUBLISHED_ASSIGNMENT ||--o{ TIME_LOG : contextualizes
  LOCATION ||--o{ BUSINESS_DAY : groups
  BUSINESS_DAY ||--o{ OPERATION_RECORD : summarizes
  OPERATION_RECORD ||--|{ RECORD_REVISION : preserves
  OPERATION_RECORD ||--o{ EVIDENCE_LINK : supports
  EVIDENCE_OBJECT ||--o{ EVIDENCE_LINK : supplies
  EVIDENCE_OBJECT ||--o{ EXTRACTION_RUN : processes
  EXTRACTION_RUN ||--o{ INGESTION_CANDIDATE : suggests
  PNC_WINDOW ||--o{ PNC_RECONCILIATION_RUN : compares
  PNC_REPORT ||--o{ PNC_RECONCILIATION_RUN : supplies
  BUSINESS_DAY ||--o{ REPORT_SNAPSHOT : publishes
  ECONOMIC_EVENT ||--o| PAYOUT : identifies_payment
  ECONOMIC_EVENT ||--o{ PAY_ALLOCATION : allocates
```

Every relation below is tenant-owned unless explicitly labeled control-plane. Business row keys are `(tenant_id, id)` with an immutable UUID ID. Referencing columns carry the tenant; foreign keys validate tenant, and where applicable location, equality. UUIDs are identifiers, not authorization. The diagram omits repeated scope fields for readability.

## Identity, locations and policy

| Entity | Essential fields and constraints |
|---|---|
| user/session/auth credentials (control-plane) | Library-generated identity/session/passkey/verification structures, actual user ID and revocation. No business records or payroll copied into identity profile. Foundation reviews generated auth migration once. |
| tenant / membership | Primary owner membership reference; one protected primary owner. Membership state active/revoked and policy_version. Users may have separate memberships in separate tenants. Deactivating an entity never rewrites history. |
| legal_entity / location / location_operator | Stable IDs; location type gas_station/restaurant; owner-supplied name/About; operator/legal entity associations effective from/until with no overlapping active operator association. Co-location is metadata, never financial merge. |
| location_config_version / business_calendar | Explicit IANA timezone, currency/minor-unit scale (initial Maryland setup America/New_York and USD), business-day cutoff, independently configured daily PNC local cutoff (consecutive endpoints) and future tolerance field with P1 zero default, enabled modules, check-number policy (optional default), grade/tank/closing responsibility refs, expected report times; effective period and immutable version. Current location timezone, business cutoff, currency and precision remain mutable technical configuration; D-20 creates no effective-dated configuration table. A logical business day retains the immutable configuration snapshot that safely established it; later configuration changes never reinterpret persisted records. No silently defaulted real site setup. |
| role_grant / field_grant / delegation | Membership, location/tenant scope, role, action set, field set, validity interval, parent/grantor, delegation ceiling, revocation. Changing parent immediately constrains descendants. |
| support_grant / support_activity | Requesting administrator, approving owner membership, explicit READ_ONLY/FULL mode, tenant/locations/record-types/actions/fields, start/end, version, approval/revocation, extension as new approved version; actual actor, route/action/target/time. No self-approval or impersonation. |

## Timekeeping and pay

| Entity | Essential fields and constraints |
|---|---|
| shift_template / schedule_version | Location, local start/end, role/responsibility labels, recurrence days/date bounds, timezone/config reference, draft/published/superseded status. Recurrence is finite materialization; changing template does not rewrite published historical assignments. |
| shift_assignment | Membership/location, schedule version, local date, resolved start/end UTC instants, timezone/offset snapshot, grace before/after, responsibilities. Overnight end is next local date as specified. Assignment revisions remain addressable. |
| schedule_override / temporary_access_grant | Target dated assignment or explicit date; approved author, coverage interval/actions, superseding relationship, revocation. Overlap requires explicit warning/approval, not accidental access expansion. |
| employee_location | Stable tenant-owned employee membership/location relationship, employment/status and payroll_state, effective history, configured rate and payday refs. Each location payroll record references it; no implicit cross-location payroll total. |
| unscheduled_work_exception | Employee-location, submitted actual intervals/breaks, reason, pending/approved/rejected/cancelled state, original author/first created_at/deadline, expected version, reviewer/decision timestamp and approved time-log identity. Prior membership is not authorization. Review never creates a live grant. |
| time_log / break_interval / time_log_revision | Employee-location, covering published/temporary assignment OR approved exception reference, actual start/end and exact duration seconds/minutes, bounded nonoverlapping breaks, original author/first created_at, version/source. No time rounding or physical attendance claim. Exception promotion retains original submission identity/clock and audit. |
| rate_history / employer_workweek_policy | Employee-location/job, currency, exact hourly rate, nonoverlapping effective period and calculation version. Rates split exact earning operands at effective boundaries without segment monetary/time rounding. Employer/workweek grouping remains optional future-policy configuration, not automatic cross-location computation. |
| payday_policy / pay_period / earned_snapshot | Employee-location, explicit local reporting period and pay schedule/pay_date/custom overrides, approved time-log/rate revisions, exact unrounded calculation operands/result and currency-precision display/settlement policy version, estimated/configuration_required status. Earlier estimates remain reproducible. |
| pay_allocation | Economic payment event ID, employee, earned period or separately identified advance, amount; same tenant/currency and employee-location relationship required; no cross-location payroll allocation/consolidation in P1. Lock the payment and check active allocation sum atomically so concurrent allocations cannot exceed it. Same payment is never duplicated as payout and paid balance. Cancellation reverses allocation effect. |
| advance_request / decision | Employee-location and subject employee, source employee_request/manager_recorded, requested amount/date, private state, owner decision/manager-created authority, version, approver and later economic payment reference. Approval alone does not mean paid. No installment ledger or automatic 48h approval in P1. |

Basic earned pay is an employee-location estimate from approved worked intervals and configured location rate/pay schedule. Missing rate/pay schedule produces configuration_required; an unset future employer grouping does not block a P1 location estimate. Pending/rejected unscheduled exceptions do not count as approved earnings. Preserve exact operands and fixed decimal arithmetic; round money only at display/settlement currency precision using `half_away_from_zero_v1`. Corrections after a settled period preserve original payment and show an adjustment needing review; the advanced settlement workflow belongs to P2.

## Operations and evidence

| Entity | Essential fields and constraints |
|---|---|
| business_day | Logical identity unique on tenant/location/business_date; config_version is an immutable referenced snapshot, not part of identity. Persisted `starts_at`, `ends_at`, timezone, business cutoff, currency, precision and configuration version are immutable historical facts. An occurrence may reference the day only when `starts_at <= occurred_at < ends_at`; an existing containing day is authoritative despite later location-setting changes. If current settings derive an already-existing label whose frozen interval does not contain the occurrence, fail closed with a semantic/configuration conflict: never reuse or mutate the row, create a duplicate logical day, or invent a transition interval. Separate POS receipt, module completeness, PNC reconciliation, human review and report publication states. Requirements snapshot records enabled modules and expected shifts; corrections retain prior snapshots rather than duplicating the day. |
| operation_record / revision | Immutable ID, kind, location, immutable opaque original origin-principal ID, internal origin-principal kind/provenance, initial created_at, source kind, occurred_at, business_date, assignment version, current version. A normal manual record uses the originating tenant-membership ID; owner-approved platform support without tenant membership uses the actual platform-administrator user ID; a reviewed service/import path may use its immutable service/origin-principal ID. The namespace is never inferred from the UUID. Append-only revisions carry actual actor, before/after reference, cancellation, optional note and supersedes. Money/quantity fields are typed by kind. |
| economic_event | Stable event identity, currency, occurrence, entity/location allocation, source/destination/counterparty/method where known, external reference, reversal/original linkage. References manual record/import match; never manufacture unknown accounting meaning. |
| safe_drop | Category PNC Safe/Reg Safe/Liquid Cash, positive minor-unit amount, assignment/occurrence, economic event reference. `SafeDropPage.safe_drop_totals` sums all authorized active/current records for the requested business day from the page's bound snapshot, independently of cursor, limit and rows returned; an authorized empty day returns explicit zero category totals in the day's/location's currency. Total is PNC Safe + Reg Safe + Liquid Cash, not available cash, revenue, profit or operating expense. Liquid Cash is existing-cash movement/classification; P2 accounting destination remains deferred. PNC Safe drops reference a configured stable machine; non-PNC categories cannot retain machine attribution. |
| payout / vendor / invoice_reference | Cash/Check; Vendor/Payroll/Owner Expense; positive amount, permitted invoice/vendor/evidence. One-off Other name is transaction-only. Invoice identity separate from payment; matched vendor/entity/invoice number needs conflict handling, not blind global uniqueness. Several payments may reference one invoice. Check issue and future clearance are distinct. |
| fuel_grade / tank / fuel_contribution | Stable grade/tank IDs, effective config, gas-only enablement; business day, grade/tank, kind opening/delivery/sold/closing, exact gallons, original author, revisions. Multiple deliveries permitted; single active opening/sold/closing per worksheet scope; measured values not synthesized. |
| fuel_delivery_coverage | Proposed D-15: worksheet ID/version, confirmed active delivery IDs (empty explicitly means no deliveries), author, immutable initial created_at/deadline, revision and confirmed/stale state. New/changed delivery makes confirmation stale; never insert a fake zero delivery. |
| ebt_contribution | Enabled location, business date, published shift ID, author, nonnegative minor amount including zero. Unique active logical shift/day record, revisions retained. Expected shift set snapshot supplies missing coverage. |
| lottery_contribution | Enabled location, business date, component sales/payouts/scratch_offs, field actual/registered, nonnegative minor amount, author/assignment and revisions. Unique active cell per configured day/worksheet; three differences derive independently. |
| evidence_object / object_version / evidence_link | Authenticated tenant/location scope, purpose, original filename restricted, private object version/key, checksum, size/media type, quarantine/scan state, creator, creation time, classification incl payroll. Links validate tenant/location and record field permissions. Raw original never overwritten. |
| report_submission / sales_record | POS role responsibility/override, evidence version, business_date, submitted actor/time, report identity, replacement lineage. Optional evidenced sales categories/tenders/void totals with source references; one logical sales event, no second posting merely on duplicate upload. |
| pnc_machine | Stable machine UUID, tenant/location association, configured label/external identifiers and active-from/until. Current rollout: exactly one PNC Safe and one separate Regular Safe per location; Regular Safe is not a PNC machine. Employees do not select a PNC machine. The server resolves the configured location-scoped stable PNC identity and preserves historical attribution; zero or multiple eligible machines fail safely as configuration-required. Reg Safe and Liquid Cash retain their behavior and have no PNC attribution. Internal multi-machine extensibility remains; employee multi-machine selection and aggregation UX/acceptance are deferred until an explicit future owner requirement. Real mapping must be supplied; retain historical references/configuration snapshots without automatic backfill/retirement/merge. |
| pnc_window / pnc_report / pnc_report_coverage | Location-configured consecutive daily local cutoffs, UTC instants, timezone/config revision and applicable-machine snapshot. Report original/identity/source interval/currency/total; resolved coverage is one configured machine or explicit evidenced ALL_APPLICABLE machine set. Ambiguous/partial coverage is Needs Attention. Original evidence and report/head versions retained. |
| pnc_reconciliation_run | Window/report revisions, explicit selected-machine scope/applicable-machine snapshot, nonoverlapping coverage plan, active attributed drop IDs/versions, recorded sum, machine sum, machine−recorded difference, zero-default tolerance snapshot, scope result and location coverage, matched/mismatch/incomplete/needs_attention/stale state, run time and supersedes. Reg Safe/Liquid Cash never selected. |
| extraction_run / candidate / field_evidence | Evidence/checksum, provider/model/parser/prompt/schema versions, attempt, status; extracted values with page/bounds/text references, independent validation reasons and matched entity suggestions. Source location suggestion cannot replace capture scope. Candidate posts at most one selected business command/effect. |
| source_identity / source_conflict | P1 manual/file identities and deterministic file/report dedup. Server-owned connection scope contract for P2; matched economic record, incoming/original evidence and explicit conflict decision. No empty provider-specific schemas or active mailboxes. |

D-41 current-rollout comparison selects only PNC Safe Drops attributed to the location's configured PNC Safe, excluding Reg Safe/Liquid Cash. Retain identity/configuration and source/drop revision snapshots; complete valid nonoverlapping evidence and zero report-minus-recorded difference are required to match. Missing/contradictory/partial coverage is Needs Attention. Corrections/replacements invalidate affected prior runs. Internal multi-machine extensibility and isolation tests remain, but employee selection and multi-machine aggregation UX/acceptance are deferred until explicit owner authorization. Historical payroll revisions/evidence keep their sensitive classification even if a later payout purpose becomes non-payroll. Effective module disablement controls new activity and does not erase historical enabled-module data.

The original origin-principal ID is provenance, not authorization, and clients cannot submit it on `SafeDropCreate`. Current session and policy determine authority. The personal `/me` correction path applies only when the immutable original-author kind is tenant membership and that membership satisfies the personal-path rules. A support-created record never becomes an employee own entry because its opaque ID happens to equal an identifier from another namespace.

## Reliability records

Audit event contains actual actor, submitter if different, support/service identity, tenant/location, target ID/version, action and restricted diff reference. Outbox event contains metadata/references, not a broadly visible payroll payload. Idempotency record is unique on `(tenant_id, actor_id, operation, command_key)` and retains canonical request hash, outcome pointer and initial timestamp. Concurrent same-key/same-payload returns the original authorized outcome; different payload returns conflict. Retention must outlive accepted retry horizons; posted economic/source dedup identities persist with the business record.

Job/attempt metadata carries tenant, source outbox event ID, dedup key, handler version, state, next retry and redacted error. Foundation owns pg-boss managed schema and one migration history; job payloads contain no originals or public file links. A transactional outbox is the committed boundary; queue publish/ack and external delivery remain retryable. Consumers have a unique `(tenant_id, consumer, event_id)` effect record. Notification/inbox/delivery records track recipient, policy scope, template version and channel result; recheck access on creation and delivery. Report snapshots retain period, scope/projection, input revisions, output/evidence object version and superseding report ID. A full-privilege snapshot is never reused for an employee export. Backup/restore control-plane metadata stores manifests/checksums and run evidence without business content.

Async operation metadata links the accepted command and actor/tenant/location to job status and an authorized result reference (evidence/candidate/report/reconciliation/export revision). `/operations/{operationId}` resolves that reference under current access rights, never exposes another actor's private processing output, and distinguishes queued/running/succeeded/needs_attention/failed. Receipt alone is never proof of successful processing.

## Exact types and clocks

| Meaning | Proposed representation / constraint |
|---|---|
| Posted money | PostgreSQL bigint minor units; JSON decimal integer string, never JS float. Positive for drops/payouts; zero allowed EBT/lottery; signed comparison values. Bound inputs and sum overflow; currency plus configured minor-unit scale required. |
| Gallons/rates | numeric(20,6) and decimal string up to 6 places, no exponent or binary float. Values exceeding agreed source precision require explicit conversion/review. Fuel expected/difference uses exact scale. |
| Earned calculation | Exact rate × exact duration/3600 with fixed decimal/exact operands, separately by employee-location; no time rounding or automatic cross-location sum. Retain unrounded operands/results; currency precision only on monetary display/settlement (USD cents initially). No half-up-per-segment default. |
| occurred_at | UTC instant selected/validated from real occurrence; drives PNC membership. Source timezone/offset retained. |
| created_at / editable_until | Immutable initial server commit timestamp; deadline derived as +36 elapsed hours, exclusive. Revision timestamps separate. |
| business_date | For effective business cutoff C and IANA timezone Z, date D labels `[resolve_local(D, C, Z), resolve_local(D + 1 calendar day, C, Z))`. `resolve_local` uses the unique instant for ordinary local time, shifts a nonexistent spring-gap time forward by the exact transition gap while preserving its minute/second, and chooses the later absolute, post-transition occurrence for an ambiguous fall-overlap time. The start belongs to D and the exact end belongs to the next date. Resolve both local endpoints independently; never calculate the end as start +24h/+86400s. Assign D only by absolute-instant containment in the resolved interval, never by merely comparing local wall-clock time with C. At cutoff 00:00 this is the ordinary local calendar day. This is distinct from PNC report interval and submission date. |
| shift interval | Published assignment's actual UTC endpoints plus local dates/timezone and grace snapshot. |
| PNC interval | Location-configured consecutive daily local cutoffs, resolved individually to `[start,end)` instants; current example `[22:00,next 22:00)`. Never start+86400 seconds. Store evidence interval, coverage and config/tolerance snapshots. |
| workweek/pay_date | Dated Monday–Sunday display independent of legally configured workweek and actual due/pay dates; stable period IDs. |

Ambiguous/nonexistent local shift times require explicit offset selection or validation failure by proposal; never let the runtime silently move a shift. That shift rule is independent of D-20's deterministic business-cutoff resolution. Persisted business-day intervals and configuration snapshots never change when mutable location settings change. Resolution first honors an existing persisted interval containing the occurrence; otherwise current settings may establish a new day only when its resolved interval is non-conflicting. A current-settings label collision with a non-containing persisted day, or any configuration transition requiring a gap, overlap, boundary rewrite, duplicate label or hidden transitional cutoff, fails closed. P1 defines no automatic transition-day semantics; a future reviewed workflow may add explicit effective-dated calendar transitions. A business day's frozen currency and precision likewise remain authoritative, and an incompatible monetary operation fails rather than reinterpreting the day. A permitted occurred_at correction invalidates old and new business dates, PNC windows and report snapshots. Amount/cancellation changes invalidate all affected dependent views; rate/time corrections invalidate earned snapshots without rewriting payment events.

For example, with `America/New_York` and business cutoff `22:00`, business date `2026-09-17` begins at local `2026-09-17 22:00` and ends at local `2026-09-18 22:00`, with each endpoint independently converted to UTC. A record exactly at the first instant belongs to `2026-09-17`; one exactly at the second belongs to `2026-09-18`. The business cutoff establishes `business_date`; the independently configured PNC reporting cutoff establishes PNC reconciliation windows. Equal configured clock values do not make them the same setting.

## First-release migration sequence

| Migration group | Milestone / consuming tickets (not prerequisites) | Scope and validation | Rollback strategy |
|---|---|---|---|
| MG-01 | M1 BM-005; M0 approved | Tenant/control-plane split, entity/location/config identity, stable employee-location and multi-PNC-machine identity primitives, record-type retention configuration, membership keys, non-owner DB roles/context, generated auth schema reserved for reviewed BM-007 integration. Cross-tenant FK/RLS tests against real local PostgreSQL. | Empty local environment may be recreated only by explicit local-test command; deployed data uses forward fix. |
| MG-02 | M1 BM-005,007,008 | Auth migration, role/policy primitives, evidence metadata, immutable revision/economic ID primitives, audit/outbox/idempotency, reviewed pg-boss schema. Transaction/crash/duplicate proof before dependent writes. | Expand then validate; don't remove records/objects on rollback. Keep previous compatible web/worker version. |
| MG-03 | M2 BM-009–011 via Foundation | Schedule/assignment/config snapshots, temporary/support grants, indexes for access decisions and expiry; negative access integration tests. | Disable new capabilities, preserve published versions and logs. |
| MG-04 | M3 BM-012–016 via Foundation | Machine-attributed drops/payouts/vendor/invoice references/time logs/unscheduled exceptions/reviews/employee-location rates/paydays/pay allocations/advance privacy. Version uniqueness and deadline tests. | Cancel/reverse with audit; never downgrade by deleting original payments. |
| MG-05 | M4 BM-017–019 via Foundation | POS/sales/evidence versions plus separately reviewed PNC extraction candidates, immutable reports/coverage/configurable windows, source dedup and bounded worker claim/settlement/status capabilities. D-41 uses one PNC Safe per location without employee selection; internal extensibility retained. PNC slice is absent at approved BM-018 base despite the delivered POS slice. Reconciliation run/calculation implementation remains BM-019. | Disable adapter posting; retain originals/candidates; forward-fix parser and rerun under current authority. |
| MG-06 | M5 BM-020–022 via Foundation | Fuel grades/tanks/contributions, EBT/lottery enabled-state and responsibility snapshots. | Disable module for future dates; retain historical configuration/data. |
| MG-07 | M6 BM-025–027 via Foundation | Notification/delivery/effect receipts, projection-specific snapshots/exports and completeness state indexes. | Disable dispatcher/export generation; preserve inbox/history and reprocess deduplicated events. |
| MG-08 | M7 BM-029 | Restore-run evidence, constraint/index review, all migration checksums and backup/object manifest rehearsal. | Restore into a separate environment; verify before any approved cutover. |

Each group becomes individually reviewed SQL migrations only in its milestone. All dependent workers request schema changes from Foundation; Lead serializes root dependencies and contracts. No ledger/loan/document-library/provider-specific table forest is included in P1.

Foundation schema handoffs are separately schedulable: FS-01/MG-01 and FS-02/MG-02 are BM-005 baseline subtasks after separate M1 authorization and approved M0 handoff, with the auth-specific FS-02A migration finalized by BM-007 before auth consumers. FS-03/MG-03 follows BM-005 and BM-007; FS-04/MG-04 follows FS-03 and approved BM-010 access contracts; FS-05/MG-05 follows BM-008 and BM-012; FS-06/MG-06 follows BM-014; FS-07/MG-07 follows BM-014 and approved BM-025/BM-027 data contracts, without waiting for their implementation; FS-08/MG-08 follows BM-028. Each handoff is Foundation-owned DB-only plus scoped integration tests, requires Lead/QA review and records an actual merge SHA before consuming tickets start. Contract approval is distinct from implementation completion, avoiding a circular dependency.

## Future interface boundary

AccountingMapping input is a reference to an economic event revision, currency, occurrence, allocation, source/destination/method, counterparty/invoice/payment and reversal IDs. Output later is mapping version + proposed journal entry references or unmapped reason. P1 emits no journal and no P&L. SourceConnector later implements authorize, listSince(cursor), fetchOriginal, normalizeCandidate, health, revoke and bounded retry; provider endpoints, credentials, scheduled scans and autonomous posting privileges are not defined by this interface.

## Retention and provider boundaries

Record-type retention_policy stores normal active/search-optimized years (accepted default 3), archive transition and configurable deletion/legal-hold requirements; archive never automatically deletes originals, revisions or audit. Longer retention may be configured by type. Archived data remains tenant-private and retrievable by current permissions. No universal attachment-dollar threshold is set in P1.

Extraction, notification, evidence storage and integrations use provider-independent interfaces. BM-005 requires local synthetic configuration/test dependencies only; production OCR/mail/push/storage/bank/Gmail/Subway/Passport/Insite360/Canary/hosting selection is not its blocker. Genuine integrations, PNC samples and production recovery remain separate evidence gates. RPO <=15 minutes and RTO <=4 hours are accepted production engineering targets, not implemented capabilities.

## BM-018 D-43 genuine-image extension

`pnc_site_settings` holds the tenant-unique normalized printed Site Name and optional expected safe serial for one existing location, linked to its immutable approved `pnc_source_revisions` version. No employee machine selection or real station backfill is introduced. `pnc_image_extractions` holds one immutable, private evidence/job-bound original extraction per candidate: initial fields, OCR, selected source references, safe serial and local engine/model/parser provenance. Authorized corrections remain separate candidate revisions; posted reports retain their existing stable safe, source version, exact window, amount and evidence attribution. Configuration changes do not rewrite those reports. New tables use forced tenant-scoped RLS behind fixed-purpose capabilities; ordinary app/worker roles have no direct table access.
