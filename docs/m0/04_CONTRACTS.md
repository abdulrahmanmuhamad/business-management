# API and event contract semantics

BM-025A implementation amendment (2026-10-21): dashboard routes now use closed
`LocationDashboard` / `ManagedDashboard` projections. Each location independently
authorizes Operations View and each source projection. Current assignment-based
Operations reads supersede the historical blanket employee live-shift rule;
personal history grants no dashboard access. POS receipt/review, independent PNC
local-start interval/comparison, Fuel coverage/over-short, EBT tender subtotal and
three Lottery row differences stay separate. No Payroll, private notes, evidence
internals, revenue sum or cross-location financial total is returned. Managed
pagination is a current view, not a frozen report; encrypted scoped cursors
recheck current authority and carry no hidden counts. Limits are 1â€“10 locations
per request and 100 Fuel worksheets per location (overflow is unavailable).

`GET/PATCH /locations/{locationId}/settings` uses `LocationSettings` and
`LocationSettingsCommand`. Explicit `about/view` and field `locations.settings`
authorize this core projection; writes additionally require
`about/manage_settings`. Primary-owner wildcard scope covers that field. About
delegation can narrow a tenant-wide owner's authority to an exact location.
Existing module settings retain their separate per-action APIs. READ_ONLY
support can read only approved locations/view/locations.settings; FULL needs the
additional locations/settings action. Replays recheck authority before return.

Conservative technical restriction inferred for this slice: core identity,
legal-entity relationship, timezone, currency/precision and the two cutoffs are
configured explicitly at creation and cannot be changed in place. Existing
readers are not uniformly effective-dated, so changing these through PATCH
returns 409 rather than reinterpreting stored facts. A future safe transition
workflow is separate work. Names can be changed with optimistic versions,
immutable snapshots, actual actor audit and existing
`location.config.changed.v1` reference-only events. No event family is added.

`GET /platform/health` requires a current active platform administrator and
returns only database availability. It grants no business access. All new
technical requests authenticate the session and platform role independently of
the selected business context, so support expiry/revocation cannot confer
business access or block technical-only health.
All new
responses are private/no-store; inaccessible scopes return generic 404,
malformed requests 400, conflicts 409, semantic validation 422, and unexpected
backend failures 503. See `docs/acceptance/BM-025.md` for validation and UI handoff.

Version 0.2.0-amended. [openapi.json](contracts/openapi.json) describes the amended, unpublished `/api/v1` design using [OpenAPI 3.1.1](https://spec.openapis.org/oas/v3.1.1.html). [schemas.json](contracts/schemas.json) uses [JSON Schema 2020-12](https://json-schema.org/draft/2020-12/json-schema-core); [events.json](contracts/events.json) binds event types to payload definitions. None is a running endpoint or completed integration. The user accepted the business direction and the decisions in 05_DECISIONS; implementation remains unauthorized. These amended documents take precedence over conflicting original proposals. M1 may generate application contracts only when separately authorized.

## Common transport and command rules

Business HTTP uses a secure authenticated session and current tenant membership, or for platform support an active approved grant bound to the actual administrator (no business membership required); tenant/path IDs are selectors checked against server identity. Better Auth owns authentication handlers; M0 does not fabricate its generated session-cookie name or crypto endpoints. OpenAPI's cookie scheme is a proposed application session reference, finalized in BM-007. Privileged recovery must not bypass passkey protection. Same-origin/CSRF checks and rate limits are required for mutations; secret/session values never appear in logs.

All JSON command objects reject unknown properties. `Idempotency-Key` is required on business mutations and scoped to authenticated actor/tenant/operation. Every change to an existing resource supplies an optimistic current-head precondition; ordinary resources use `expected_version`, while BM-014 payout correction/cancellation accepts exactly one of `expected_version` or `expected_revision_id`. Server checks it atomically. Same key + same canonical payload replays the same authorized result; same key + different payload returns 409. A replay does not bypass current access policy. A stale version or revision returns 409 with only permitted conflict information. Business write, revision, audit and outbox commit together.

Permanent-vendor identity is a separate state invariant from idempotency. For a
server-accepted display name, compute the internal identity in this exact Node/
TypeScript sequence: `name.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase()`.
Here `trim` and `\s` use the ECMAScript WhiteSpace plus LineTerminator code-point
sets, collapse always inserts one ASCII U+0020 SPACE, and `toLowerCase()` is the
locale-independent Unicode default case conversion; `toLocaleLowerCase()` is
forbidden. The client never supplies the result. The internal normalized value
is absent from public requests, responses, errors, events, audit payloads and
cursors.

Client commands never accept tenant_id, created_by, created_at, editable_until, actor role, source validation state, computed total or permission grant as authority. Grant-management commands may request actions/fields/intervals, but server grantor authority and delegation ceiling decide whether they can be granted. Location is a route selector; immutable record location/author/source cannot be patched. Normal correction endpoints receive replacement mutable fields, with cancellation a separate command. Body `occurred_at` is validated against original assignment and correction scope; it does not decide whether the caller has live access.

Errors use a bounded code and request ID, without private values: 400 malformed request; 401 unauthenticated/revoked; 403 known action denied; 404 inaccessible/unknown target; 409 version/idempotency/state conflict; 422 semantic input/disabled module/missing required field/configuration-required conflict, including a business-calendar collision that cannot safely contain the occurrence; 429 rate limit; 503 temporarily unavailable. A distinct-key permanent-vendor duplicate uses the existing generic 409 `STATE_CONFLICT` envelope and message without the existing vendor ID, display name, bindings, normalized identity or other record detail; changed payload under one idempotency key remains the distinct 409 `IDEMPOTENCY_CONFLICT`. Calendar conflicts are semantic/configuration failures, not authorization errors, and must not reveal private resource existence. Async upload processing/reconciliation/export returns 202 with operation ID; accepted is not completed. Creation/update success returns a scoped response. No DELETE route removes submitted business evidence.

`GET /operations/{operationId}` provides authorized processing status and typed result resource ID; clients follow it to candidate/report/export resources. `GET /locations/{locationId}/safe-drops` returns `SafeDropPage.items`, `next_cursor` and required `safe_drop_totals`; no separate totals route exists. The totals are all authorized active/current Safe Drops for the requested business date, independently of cursor, limit and current-page row count. They use the existing `SafeDropTotals` categories PNC Safe, Reg Safe and Liquid Cash, with `total = PNC Safe + Reg Safe + Liquid Cash`; total is not available cash, revenue, profit or operating expense. An authorized empty day returns explicit zero category totals and total in that business day's/location's currency. Business-day summary includes the logical day ID/version required for review. POS/PNC replacements require `expected_replaced_version` as well as the old report ID; only one concurrent current-head replacement may succeed.

Lists use opaque cursor and limit (1â€“100, default 50), stable ID ordering within a snapshot; cursor includes tenant/projection policy and cannot broaden scope. The first Safe Drop page chooses one authorized list/totals snapshot identified by `SafeDropTotals.snapshot_id` and `SafeDropTotals.as_of`. Its `next_cursor` is bound to that snapshot, and later cursor pages return the same totals and identifiers rather than recomputing against newer current state. If the server cannot continue the bound version/projection, it returns the existing HTTP 409 state-conflict behavior and the caller restarts pagination. A new non-cursor request may select a newer snapshot. Employee live day selection is current/previous authorized business day. Date-range exports use `[from_date, through_date]` business dates converted with the selected calendar; PNC intervals remain independent UTC bounds. Server responses include version and provenance; never return raw ORM rows.

Payout lists use the same frozen-snapshot principle without publishing a snapshot field. The first request fixes an immutable boundary; every continuation cursor is authenticated and bound to tenant, location, business date, filters, effective limit rules, authorization/projection context, snapshot and keyset. Concurrent later inserts never enter that traversal, and a valid traversal has no duplicate or missing rows. Tampering or switching any bound dimension fails safely. Neither the cursor nor page metadata contains hidden Payroll values, private totals or counts from which those values can be derived. BM-014 keeps default active operational calculations/list semantics excluding cancelled payouts; authorized detail and history reads may still return cancelled records through the same privacy projections.

BM-014 payout corrections are immutable revision appends. Authorized full and creator-amount payout projections carry both the current optimistic `version` and immutable-head `revision_id`/`revision_number`, plus `correction_deadline_at`, which is exactly first successful server-side save +36 elapsed hours. `PayoutRestricted` remains the exact accepted seven-field Payroll stub: `id`, `version`, `original_author_id`, `business_date`, `status`, `purpose`, `projection`. BM-014 does not add revision identity, revision number, correction deadline, cancellation metadata or active-total status to that restricted projection. The exact deadline instant is closed: employee and manager correction at `correction_deadline_at` is denied. Employee own correction and authorized manager correction are allowed only before that original deadline and only after current authority is rechecked; a correction never resets, extends or recalculates the deadline. After the original window closes, correction is restricted to the primary owner. Correcting a cancelled payout is a state conflict.

BM-014 payout cancellation uses `POST /locations/{locationId}/payouts/{recordId}/cancellation` with the same current-head precondition. Employee cancellation requires a separate explicit cancellation permission and current own-record authority. Primary-owner cancellation requires a nonblank reason. Cancellation is an immutable transition to `status=cancelled`, not deletion: the payout record, every revision, Evidence associations, audit history and outbox history remain. Cancelled payouts set `is_active_for_operational_totals=false` and are excluded from active/current calculations. Authorized full projections include the normalized cancellation reason for cancelled payouts/revisions when current authority resolves to the full projection. Creator-amount projections may include only redacted cancellation timestamp/actor metadata and never `reason`; the current Foundation projection omits cancellation metadata for creator-amount. Restricted Payroll projections omit cancellation metadata entirely.

`GET /locations/{locationId}/payouts/{recordId}/revisions` returns authorized immutable revisions in ascending `revision_number` order only for viewers whose current authorization resolves to the full or creator-amount projection. Each returned row contains actor-safe attribution, transition type, commit time and the payout projected exactly as that caller may view the revision. A viewer entitled only to `PayoutRestricted` receives the same nondisclosing behavior as an unauthorized detail read, because revision IDs, revision numbers, commit times, actors, transitions, cancellation metadata, active-total state and continuation cursors would expand the accepted seven-field restricted Payroll boundary. Hidden Payroll revision variations therefore do not create observable restricted-payload changes. The endpoint exposes no authority hashes/snapshots, normalized vendor identity, Payroll-private fields, Evidence storage/download details, audit internals, outbox internals or private cancellation reason outside authorized full projection. Idempotent replay and every history page re-evaluate current authority, so losing full projection authority removes reason visibility and gaining full projection authority permits the full projection. Unknown, inaccessible, cross-tenant, cross-location and unauthorized revision-history requests use the same nondisclosing behavior as payout detail. Its cursor is opaque and bound to tenant, path location, payout, projection and immutable ordering, with no hidden counts, restricted-history signals or cancellation reasons.

## Value conventions

Money is `{currency, minor_units}` where minor_units is a signed base-10 integer string within storage range. PositiveMoney and NonnegativeMoney restrict entry signs; PNC/lottery differences are signed. P1 single-location writes use its configured currency. No cross-currency aggregate or conversion is inferred. Gallons are exact decimal strings with at most six fractional digits. Rates preserve exact decimal value per hour and currency. Worked intervals/minutes and earning operands remain exact; no default time rounding or per-segment monetary rounding. Round only monetary display/settlement to configured currency precision using `half_away_from_zero_v1`: round to nearest, with exact halfway ties rounded away from zero for both positive and negative values, using exact decimal arithmetic rather than binary floating point or `Math.round`. Each pay result belongs to one employee-location relationship; personal lists do not create a combined cross-location calculation. The approved tie policy no longer causes `configuration_required`; missing rates, pay schedules or other required configuration still can. Null represents missing measurement; hidden payroll fields are absent under a distinct restricted response variant, not null amounts mistakenly interpreted as zero.

`occurred_at`, report intervals and server timestamps are RFC3339 instants with offsets; canonical persisted instants are UTC. `business_date` is YYYY-MM-DD. For a location's effective business cutoff C and IANA timezone Z, `business_date = D` labels `[resolve_local(D, C, Z), resolve_local(D + 1 calendar day, C, Z))`: the exact start belongs to D and the exact end belongs to the next business date. For an ordinary local cutoff with exactly one matching instant, `resolve_local` uses that instant. A cutoff inside a nonexistent spring-forward interval shifts forward by the exact DST gap, preserving the configured minute/second; New York `2026-03-08 02:30` therefore resolves to `03:30 EDT`, not the first valid clock time `03:00`. An ambiguous fall-back cutoff resolves to the later absolute, post-transition occurrence; New York `2026-11-01 01:30` therefore resolves to the second `01:30`, in EST. Resolve both local endpoints independently, never as start +24 hours/+86400 seconds, because DST may make elapsed duration 23 or 25 hours. Under unchanged configuration, `end(D) = start(D+1)` even across DST transitions. Assign a record to D only when `business_day.starts_at <= occurred_at < business_day.ends_at`; converting to local wall time and comparing it with C is not a valid assignment algorithm around gaps or overlaps. With cutoff `00:00`, D is the ordinary local calendar day `[D 00:00, D+1 00:00)`. With `America/New_York`, cutoff `22:00` and D=`2026-09-17`, the local endpoints are `2026-09-17 22:00` and `2026-09-18 22:00`, each converted independently to UTC. Timezone is an IANA identifier validated by the service. An enum label is exact user-facing business text where supplied (PNC Safe, Reg Safe, Liquid Cash; Cash, Check; Vendor, Payroll, Owner Expense).

## Resource semantics

| Contract family | Required behavior |
|---|---|
| BusinessDay / occurrence classification | A persisted business day is an immutable historical interval and configuration snapshot. When an existing persisted interval contains `occurred_at`, it is authoritative despite later mutable location-setting changes. Otherwise current settings may safely establish a new non-conflicting interval. If they derive logical label D but the unique persisted D does not contain the occurrence, return the bounded semantic/configuration conflict (HTTP 422): do not reuse D, change its boundaries/configuration, create another D, or silently assign the record. P1 never stretches/shrinks historical days or manufactures a gap/overlap transition day or hidden cutoff. Future explicit effective-dated transition semantics require separate review. The frozen day currency/precision controls its money; incompatible currency fails rather than reinterpreting it. Timezone/cutoff changes obey the same containment rule. Unique `(tenant, location, business_date)` identity remains unchanged. |
| SafeDrop / Payout | Versioned ID, immutable opaque original origin-principal ID and published shift context, occurrence/business date, source, deadline, amount or restricted projection. Payout additionally has immutable revision identity/order; corrections and cancellation append revisions and never overwrite prior values. For a normal manual tenant-user record that ID is the originating tenant-membership ID; for owner-approved platform support without tenant membership it is the actual platform-administrator user ID; a future reviewed service/import path may use its immutable service/origin-principal ID. Internal storage separately retains actor kind/provenance; never infer its namespace from the UUID. It is provenance, not authority: clients cannot submit it, current session/policy authorizes actions, and `/me` correction requires original-author kind tenant membership plus the personal-path rules. Vendor requires a nonblank invoice and exactly one permanent `vendor_id` or transaction-only nonblank `other_name`, and forbids `pay_subject_id`. Payroll requires a stable active/effective same-tenant, exact-location employee-location assignment `pay_subject_id` and forbids vendor/invoice fields. Owner Expense forbids all vendor/invoice/pay-subject fields. Cash forbids Check Number; Check accepts a normalized nonblank number when supplied, while an effective location policy decides whether it is required. Receipt/invoice uploads are supported with no universal attachment amount threshold. Payroll creation follows ordinary exact-location payout-create authority and does not add a separate Payroll-create permission. Creation authority never implies Payroll-view authority. Liquid Cash is an existing-cash movement/classification, never revenue or operating expense; its P2 accounting mapping stays deferred. PNC Safe creation resolves the sole eligible location-scoped machine on the server under D-41; employee input is not attribution authority. Existing records/corrections retain original stable attribution and snapshots; non-PNC categories carry null machine ID. Missing/ambiguous configuration fails safely. Amount/purpose changes must preserve payroll classification and audit redaction. Cancelled payouts remain historical records but are excluded from active operational totals/current calculations. |
| PermanentVendor | The create path location is the authority/context anchor and must appear in body `location_ids`. Every unique linked location is active, accessible, same-tenant and covered by one authority context with permanent-vendor/settings authority; separate partial grants do not combine. The original approved human-facing display name may be preserved, but the server-computed normalized identity is unique on `(tenant_id, normalized_name)` across all permanent vendors; location bindings never alter identity. Identical, overlapping and disjoint location sets therefore cannot create a second same-identity vendor, while different tenants may use it. A distinct-key duplicate is not reused, merged or expanded: it returns nondisclosing 409 `STATE_CONFLICT`. Two concurrent distinct-key attempts atomically yield exactly one committed vendor, one 201 and one identical nondisclosing 409 through database-enforced uniqueness, never an application-only pre-check. Same-key/same-payload replay still rechecks current authority and returns the original authorized representation; same-key/changed-payload remains `IDEMPOTENCY_CONFLICT`. Create returns HTTP 201 with the canonical authorized vendor representation. List/detail are path-location-bound and nondisclosing; list returns only active linked vendors visible to the caller. Public representations expose only ID, version, approved display name and authorized location bindings, never the internal normalized identity. |
| Schedule / Assignment / TimeLog | Draft recurrence materializes dated published assignments, single-date overrides and temporary grants. Normal new time logs require a covering published or temporary assignment, not prior membership/history alone. Out-of-schedule work uses a manager/owner temporary assignment or explicit reviewed unscheduled-work submission. Exact actual start/end/breaks remain separate from schedule. Personal endpoints expose only subject records and minimal location context; exception submission never grants live access. |
| Fuel | Individual opening/delivery/sold/closing contribution commands, contribution author/version. A derived worksheet returns missing inputs explicitly; sums all active deliveries and returns expected and measuredâˆ’expected only when the needed inputs exist. |
| EBT | Shift-specific contribution unique by day/assignment; zero allowed; enabled flag and write responsibility server-checked. Daily read carries expected/received/missing assignment IDs only within authorized scope. |
| Lottery | Three named rows, each composed of attributed actual/registered cells and independent signed difference. No total profit/difference across rows. |
| POS | Upload original evidence first, then associate clean evidence version with business day and responsible shift/override. Daily receipt is independent of PNC comparison. Optional typed sales values retain evidence and stable economic identity; no duplicate sales on replacement or retry. |
| PNC | Validate against the location's one configured PNC Safe. A missing printed identifier is acceptable only with approved authenticated upload context and verified single-safe source mapping; location identity alone is insufficient. Contradictory printed identifiers, unknown mapping, ambiguous/partial coverage, unreadable total or interval/currency conflicts become Needs Attention without authoritative posting. Retain genuine original evidence, report identity, exact interval/timezone/currency/total, submitter and immutable versions. Validated candidates may post report evidence and expose the downstream reconciliation boundary, never another sale/cash movement. BM-018 does not implement BM-019 comparison. |
| Evidence / Candidate | Intake accepted â†’ quarantined â†’ clean/rejected; then queued â†’ extracting â†’ validated/needs_attention/failed â†’ posted/superseded. Candidate field evidence includes source page/text bounds; provider/model/prompt/schema versions recorded. Required unreadable values cannot be fabricated or replaced by confidence. Model output has no SQL/tool authority. |
| Audit / Outbox | Actual actor, submitter/service, target/revision, tenant/location, restricted diff and old/new affected periods. Public audit responses project fields. Outbox is internal only, references immutable targets and never exposes business payload on platform health APIs. |
| Reports / Notifications | Separate states; immutable report revision tied to authorized projection and input versions. Recheck permission at generation and download. Recipient-scoped inbox and channel delivery dedup; a provider timeout is unknown delivery, not a guarantee of exactly once. |

JSON Schema validates shape, string form and local enum constraints. Service/domain validation additionally checks assignment/tenant references, invoice policy, nonoverlapping intervals, exact sums, currencies, valid IANA zones, monotonic times, uniqueness, responsibility, access and concurrent state. A schema-valid candidate is not necessarily factually valid.

Payroll viewing is independently projected after current read authorization. Owner and actors with current exact-location Payroll-view authority receive `PayoutFull`; the original employee creator without that authority receives only `PayoutCreatorAmount`; another employee receives `PayoutRestricted`. FULL support requires exact approved Operations and Payroll viewing scope. READ_ONLY support may read only its explicit current scope and cannot mutate. Revoked, expired, inactive, partial or wrong-location support denies. Support-origin records never qualify for creator projection. Sensitive values are absentâ€”not null or maskedâ€”from restricted schemas, events, errors, examples, cursor metadata, counts, totals and revision-history wrappers. Generic `operation.changed.v1` remains reference-only.

Proposed D-15 adds a versioned fuel delivery-coverage confirmation: explicitly no deliveries or the complete active delivery-ID list. This distinguishes a zero-delivery day from an unconfirmed list. A later delivery/correction marks confirmation stale. Personal correction evidence intake is record-bound at `/me/entries/{entryId}/evidence`; it stays available during the original 36h window without reopening live location access. `PayoutCreatorAmount` returns an own payroll amount without a hidden pay subject; `OwnPayrollCorrection` preserves that subject and other hidden fields unchanged. Full payroll editing requires the corresponding fields.

Manager/owner time-log writes identify the employee-location relationship under authorized location scope and obey the same assignment/exception requirement. Rates, pay schedules, payroll state, logs, advances and payment allocations all bind to that relationship; optional employer/workweek grouping is a preserved future configuration, not a required P1 aggregation. Ordinary pay estimates need location rate/pay schedule, not future group policy. Owner-authority advance list/detail reads return private pending requests; manager reads filter to owner-approved requests plus explicit grant. Advance decision state and payment status are separate; approval never records money. Rates/paydays/ordinary pay allocations emit `workforce.pay.changed.v1`, which references affected periods/payment/rate revisions for private pay/report invalidation.

Advance repayments are actual returned money recorded against already-disbursed principal. `POST /advances/{advanceId}/repayments` records a positive repayment under the current outstanding-principal cap, `POST /repayments/{repaymentId}/reversal` reverses one unreversed repayment once, and `GET /advances/{advanceId}/repayments` returns authorized repayment history with reversal markers but not private reversal reason text. These contracts do not introduce automatic wage deductions, repayment schedules, allocation reversal or new money movement.

BM-019 R1 aggregate results use separate strict `PncNonnegativeAggregateMoney`
and `PncSignedAggregateMoney` objects for reconciliation/scope totals and
report-minus-recorded differences. Individual Safe Drops and source-report
amounts retain their existing bigint limits. Aggregate magnitudes are at most
`10^131072 - 1`, matching the integer capacity of PostgreSQL 18 unconstrained
[`numeric`](https://www.postgresql.org/docs/18/datatype-numeric.html).
Totals cannot be negative; differences may be negative. Canonical base-10
integer strings preserve exact minor units and existing currency checks;
fractions, exponents, JSON numbers and negative zero are invalid. Missing
coverage/currency conflicts retain existing null/needs-attention behavior;
complete large totals remain complete. Zero tolerance and the difference sign
are unchanged. Only these result fields expand: existing individual schemas,
report inputs, routes and event payloads retain their contracts. Clients must
accept aggregate strings beyond bigint, without coercing them to Number.
The existing SQL SUM, numeric subtraction and JSON string storage already
support this range; no migration or economic/source rewrite is required.

## Independent status dimensions

| Dimension | Proposed values | Transition authority |
|---|---|---|
| POS receipt | missing, received, replaced, rejected | Clean original accepted by responsible/override submission; replacement retains history. |
| Operational completeness | incomplete, complete | Required enabled module/shift contributions against day requirements snapshot; missing is not zero. |
| Reconciliation | pending, incomplete, matched, mismatch, needs_attention, stale | Deterministic comparison against exact input revisions; upload receipt cannot set matched. |
| Human review | not_reviewed, acknowledged, needs_followup | Explicit permitted review action with actor/time; valid extraction does not await routine review. |
| Publication | unpublished, published, revision_pending | Report generation stores new immutable revision after affected changes; old revision remains accessible only under current field rights. |

PNC currency/interval/mapping conflict prevents a comparison being labeled matched even if two displayed numeric totals happen to agree. A replacement or correction immediately makes prior comparison stale, and queue failure leaves that stale/failed status visible rather than serving it as current.

Current rollout: exactly one PNC Safe and one separate Regular Safe per location; Regular Safe is not a PNC machine. Employees do not select a PNC machine. The server resolves the configured location-scoped stable PNC identity and preserves historical attribution; zero or multiple eligible machines fail safely as configuration-required. Reg Safe and Liquid Cash retain their behavior and have no PNC attribution. Internal multi-machine extensibility remains; employee multi-machine selection and aggregation UX/acceptance are deferred until an explicit future owner requirement. Current reconciliation selects only PNC Safe Drops attributed to the location's configured PNC Safe and excludes Reg Safe/Liquid Cash. Valid complete nonoverlapping source coverage and exactly zero report-minus-recorded difference are required to match. Missing values remain null; contradictory/overlapping coverage cannot match. Retain machine identity in immutable inputs and stale affected comparisons after correction/replacement. Existing internal ONE_MACHINE/ALL_APPLICABLE shapes remain for compatibility; ALL_APPLICABLE requires explicit evidence and cannot broaden the current rollout. A future nonzero tolerance policy is not activated.

PNC daily cutoff is configurable per location, with each endpoint resolved in its configured timezone. Example [22:00 Day 1, 22:00 Day 2) includes the start and puts a drop exactly at the end in the next interval. Other configured cutoffs must work. This independently configured PNC reporting cutoff is not the `business_day_cutoff` that labels `business_date`; the settings may have equal values but must remain distinct, and existing PNC interval rules do not change. Applicable-machine identity/config and report/drop revisions remain reproducible; machine/occurrence corrections invalidate old and new machine/window runs. Real machine mappings and genuine report coverage cannot be invented.

## Event rules and subscribers

All business events use an immutable event_id, type `.v1`, schema_version 1, tenant_id, nullable location_id only for genuinely tenant-wide events, aggregate ID/version, recorded_at, actual actor/service, causation/command ID and payload. Business occurrence remains in the referenced revision; event recorded_at is not substituted for it. Events are internal, tenant-scoped and at-least-once. Consumers pin schema versions, deduplicate by event ID/consumer, and handle out-of-order versions by loading authoritative revision/state. Unknown versions are quarantined; never silently dropped.

| Producer/event family | Consumers / effect |
|---|---|
| access/schedule changes | Revoke cached access/subscriptions, refresh own schedule, generate permitted change notice. |
| safe drop/payout/fuel/EBT/lottery/time-log changes and cancellations | Recompute original/new business dates; applicable PNC intervals; pay snapshots where relevant; mark report revisions pending and send permitted correction notices. |
| evidence accepted / candidate validated or attention | Extraction/validation/posting under service scope, submission status, operational attention notice; no owner impersonation. |
| POS submitted / PNC report posted or replaced | Refresh receipt/completeness; PNC report triggers exact-window reconciliation. |
| reconciliation completed / report published | Update current status, authorized mismatch/revision notices, retain previous runs/snapshots. |
| unscheduled work submitted/reviewed/corrected | Scoped manager/owner review, personal status; approved-log creation and pay invalidation atomically; no live grant. |
| support grant changed / PNC machine changed | Invalidate cached support rights at revocation/expiry, retain actual admin audit; refresh effective machine config and stale affected comparisons. |
| advance requested/decided/payment allocated | Private inbox routing and own pay; never disclose private pending request to manager. |

Daily void summary uses the configured business-day end and source-backed void value/detail if available; if absent, emit a missing-data status rather than zero. Duplicate source/change events must not create duplicate inbox records. Under owner decision D-42, normal employee session expiry or ordinary logout does not prevent valid accepted queued PNC capture from processing: service authority is independently scoped to the accepted upload and immutable original actor, tenant, location, evidence/version and operation. Session deletion alone does not establish security intent. Recheck current membership, assignment, permission, support and evidence/source authority. Explicit queued-capture security invalidation uses a durable server-owned marker, atomically written by the actual security entry point and serialized with protected commit: invalidation first prevents protected effects; commit first preserves exactly one immutable committed effect and history. Invalidation never undoes or labels committed work cancelled. Interactive status/result reads still require current authentication and authority. Invalid scope causes safe processing failure/Needs Attention without unrelated posting; Foundation records only bounded processing/failure state on denial and does not append unauthorized business revisions, audit, outbox or idempotency effects.

## Version and ownership policy

Lead approves all contract changes. Foundation owns schema/auth/queue details; other roles request changes rather than modifying shared storage. Breaking route/field semantics require a new major API or negotiated contract version, breaking events a new event version and consumer migration. Additive optional fields require privacy review before generation. M1 generates Zod/OpenAPI/JSON Schema from one approved source and checks drift; until then these are specification artifacts. Version 0.2.0-amended continues for this BM-013 prerequisite because it refines the still-unpublished v1 contracts and changes no event version; no deployed consumer needs migration. Once published, breaking changes require the stated version/migration policy. No provider API URL, active connector or runtime model is promised by these files.

## Accepted access, exception and retention contracts

Employee live access is [scheduled_startâˆ’30 minutes, scheduled_end+60 minutes), using an active published/temporary assignment. Grace permits access, not extra approved worked time. Personal historical E/X access is record-bound, own-only, and expires at first successful server save +36 elapsed hours; edits/retries never reset that clock. It cannot reopen live dashboards, coworker entries, current gas status or current safe-drop totals. Delegated manager corrections of another employee's eligible record use the same original deadline and preserve author plus audit/owner notification; late corrections require owner-authority. Cancellation retains evidence/revisions.

UnscheduledWork has pending/approved/rejected/cancelled review state and grants_live_access=false. Employee may submit their own active employee-location exception without a covering schedule; it grants only submission/status rights. Reviewer must be a manager with delegated time-review authority or owner-authority. Pending/rejected/cancelled work contributes no approved earnings. Approval atomically creates/links one approved time log while preserving original submitter, first-save clock and exception evidence; retries create no extra log. Corrections retain that clock, require re-review when work values change, and invalidate dependent earnings; after expiry owner-authority is required. A review decision is distinct from changing the submitted intervals. No exception creates general live access.

Support requests, owner approvals and grants carry READ_ONLY/FULL, tenant/location/record-type/action/field scope and [starts_at,ends_at). READ_ONLY permits approved view/export only. FULL carries owner-equivalent visibility/actions within the approved scope, including late correction when granted, with actual administrator attribution. Neither mode permits impersonation, protected-primary-owner changes, own extension approval or audit bypass. Owner may revoke early; extension needs a new owner-approved version. Recheck current rights for requests, jobs and file delivery; expiry has no session grace.

Location creation explicitly provides timezone, currency and PNC reporting policy; Maryland America/New_York/USD are accepted setup values, not globals. Effective settings also cover business cutoff, shifts/responsible report shift, enabled modules and supported grades (gas defaults Regular/Premium, authorized additions). Current location timezone, business cutoff, currency and precision remain mutable technical configuration, but a business day's interval and configuration snapshot are immutable once persisted. A later setting change never reinterprets the day: a containing persisted day wins; a new day may be established only when current settings produce a non-conflicting containing interval; all other affected operational writes fail closed. The Foundation implementation may persist timezone, business cutoff, currency, precision and configuration version on that snapshot, but D-20 creates no effective-dated configuration table or database change. The independently configured PNC reporting cutoff and all existing PNC interval rules remain separate and unchanged. RetentionPolicy provides active/search-optimized default 3 years then archive, automatic_delete_at_archive=false, configurable record-type retention/deletion and legal hold. This API configures policy; it does not implement a deletion worker. Older archives remain permission-protected. Recovery RPO <=15m/RTO <=4h remains a target pending actual restore evidence.

Personal relationship discovery uses GET /me/employee-locations, including before rate/payday setup, and returns only subject-self IDs/minimal location context. Current PNC comparison GET requires explicit scope, with machine_id required only for ONE_MACHINE; its current pointer is per window and scope. GET /locations/{locationId}/pnc-reconciliations/{reconciliationId} retrieves the exact immutable run/input snapshot from an async result or history under current permission, with stale status visible. No A/B/ALL pointer collision.

## D-41 implementation prerequisite

The owner policy above is authoritative. The approved-base JSON command schemas still require client `pnc_machine_id` for PNC Safe creation/correction, and the existing server capability requires it. They are unchanged in this prerequisite-only handoff, not presented as D-41 compliant. Foundation and Lead must review an additive server-resolution boundary before the selector can be removed safely. Preserve output/historical machine fields and compatible explicit-ID callers with server validation; reject forged cross-location IDs. Do not blindly relax required fields or reinterpret a historical correction using today's configuration. Canonical/generated JSON remains identical. See [BM-018 prerequisite assessment](../acceptance/BM-018.md).

## Current BM-018 implementation handoff

The D-41 prerequisite paragraph immediately above is historical for the earlier base. The current BM-018 starting SHA `355c928f4d942ae58b22c1a73a23307920147f4f` includes the approved Foundation, selector-free server resolution and D-42 migrations 070â€“072. BM-018 consumes those capabilities without a schema change. PNC submission returns an accepted receipt, operation status is explicitly location scoped, and authorized source resolution requires field evidence and atomically validates/posts or retains Needs Attention. The current canonical/generated JSON describes these HTTP adaptations. No genuine extraction parser is registered: B-01/B-02 and AT-17 remain open, and BM-019 comparison is separate. See the appended current section in the BM-018 acceptance record; all historical prerequisite failures remain retained.

## BM-018 D-43 Site Name and image boundary

GET/PUT `/locations/{locationId}/pnc-settings` require exact-location Operations settings authority (ordinary employee defaults do not qualify). The server resolves the one configured stable safe; commands contain expected source version, printed Site Name, optional expected serial, exact private mapping evidence version, approval note and idempotency key. ASCII uppercase and outer trimming are deterministic; interior characters are preserved and tenant-level duplicate codes reject. No real mapping is seeded. Posted source/window/location/amount snapshots remain immutable. The image worker receives evidence identity only under its current claimed lease and accepted D-42 authority; private raw OCR is inaccessible to application/worker direct-table roles. Public candidate fields contain only the targeted extraction and selected field references. Genuine extraction enters `needs_attention` with `source_review_required`; authorized resolution/posting retains original extraction as a distinct revision. Existing reference-only events and protected cursor bindings are unchanged.

## BM-024B R2 saved POS Void readback

Exact GET /locations/{locationId}/pos-reports/{reportId} adds optional strict saved_sales. Receipt mutations and stored replay responses retain their old metadata shape. Sales visibility separately requires sales_categories view with operations.* fields through the existing effective delegation chain, in addition to report Operations view. Report/evidence access alone does not confer sales visibility. Current public support scopes do not confer sales_categories, so their exact report reads remain metadata-only with saved_sales state unavailable, including FULL Operations support. Unavailable conceals existence; not_recorded is an authorized absent sale; recorded carries only the immutable sales identity/version and persisted void_total (exact NonnegativeMoney or null for missing). Zero is distinct from null. No gross/categories/private fields are added. Selection binds the exact tenant/location/report/version/evidence/object-version source. Reads create no economic, audit or outbox effects. Existing unpublished contract version 0.2.0-amended and endpoints/events remain; additive migration 076 preserves 001-075.

BM-025A R2 runtime compatibility: current location creation and settings commands support only explicit `USD` with precision `2`. Operations submits USD and parses/displays two decimals; accepting a different pair would make existing entry/readback unsafe. This is a bounded application capability, not a change to D-05 or a general currency standard. Currency-only USD, precision-only 2, omitted money fields, and USD/2 no-ops remain supported. Calendar/cutoff changes retain D-20 and R1 dependency checks. General Money and immutable historical projection schemas stay general; no amount or snapshot is relabeled or converted. Migration 079 refuses unsupported current or retained day/settings-history, location-command replay, or bootstrap configurations with an operator diagnostic, including empty locations. Additional currencies/precisions require reviewed consumer support before their configuration is enabled.

## BM-026 notification contract

The unpublished JSON amendment adds personal detail/read-state, persisted preference
readback/version and explicit push subscription commands to the existing inbox.
GET/list/detail and absolute PATCH read/unread all recheck the current authenticated
recipient and source authority. Inaccessible rows do not contribute to unread
counts. Counts cap at 100 with an explicit capped flag. Continuations use an
authenticated recipient-local sequence snapshot, bound to actor, tenant, session
and limit; another recipient's sequence or count is not exposed. The client also
fences requests by its expected account/tenant/session context.

Only current management Operations authority receives operational notices; Payroll
requires its additional exact-location field authority. Existing personal own-entry
View is a separate, narrow recipient path. Private advance notifications route to
subject and current owner-authority; managers/coworkers gain no private notices or
counts for another subject. A manager's own advance remains a subject-self view. Support
record scopes contain no personal-inbox subscription authority: use the existing
approved grant-scoped module APIs, with expiry/revocation checks intact.

Employee correction/advance destinations use `/my-entries` and `/pay` without a
workspace query. Existing personal capabilities can survive assignment loss;
requiring an active workspace would block an otherwise authorized destination.
The employee Pay page uses its existing personal APIs with no active location.
Management destinations remain location-scoped, and no personal link grants
dashboard or shared-record authority.

The same personal advance capability applies to a manager or another existing
subject role after assignment loss. When the destination location is absent from
the current authorized workspace set, the link uses `/pay`. With no active
workspace, that page keeps the actual role and uses only personal API reads;
management discovery, decisions and repayment controls stay hidden. Existing
location-selected management behavior and server authorization remain intact.

Notification text and external previews contain no sensitive values, reasons,
notes, evidence details or source identifiers. Existing reference-only events stay
reference-only. New advance events complete the already-defined AdvancePayload
from the actual immutable revision and current state. The additional `import` kind
distinguishes successful import from source failure. A Fuel event that also creates
a live mismatch produces one canonical mismatch notice per eligible recipient,
not a second identical external correction alert. Distinct source events retain
their history. Void summaries retain exact source identities and immutable day
configuration; missing report, absent Void and true zero stay distinct.

Published-report revision consumption is ready, but BM-027's producer/destination
is not implemented by this ticket. Its notification detail has a null destination;
POS receipt is never presented as operational report publication. See
[BM-026 acceptance and matrix](../acceptance/BM-026.md) for transport semantics,
proposed fallback defaults and actual validation.

## BM-027A operational reporting

BM-027A implements the report producer and authoritative JSON representation.
BM-027B adds production presentation, PDF/XLSX/CSV/print and private downloads.
Its explicitly authorized narrow Foundation extension (migration 091) adds
GET `/reports?location={locationId}` and GET `/reports/{reportId}/history?location={locationId}`.
Both return the existing closed `ReportRevisionPage`, use UUID keyset order and
bounded 1â€“100 pages (default 20), and accept an opaque fifteen-minute cursor bound
to actor/session/tenant/grant/location/anchor/limit. Catalog lists readable latest
series revisions; history requires a readable anchor and independently readable
revisions of that series. Uniform legacy quarantine is applied before paging.
No raw series identity, hidden count or inaccessible latest revision is exposed.
The UI sorts loaded history by version; further pages remain explicit.
Migration 092 supplies only report-authorized location id/name/type to the
Reports shell, with current report+Operations checks before and after lookup.
It does not grant About or settings access and adds no public API shape.

GET `/reports/{reportId}/download?format=pdf|xlsx|csv|print` captures that exact
revision and verifies complete bounded day traversal (at most 2562 day/location
rows). Presentation has inferred 100000-line and 10000000-text-character bounds; exceeding either
fails the whole download. No partial success is returned. Every renderer uses
one shared presentation projection, preserving canonical string values and
qualifying coverage rather than computing new business totals. Amounts are
labelled exact currency minor units, quantities exact US gallons. XLSX uses
typed text and no formulas/links; values over 30000 UTF-16 code units use labelled
ordered text segments on `Long exact text` (concatenate without separators),
avoiding Excel's cell-size limit without rounding or truncation. CSV uses UTF-8
BOM, CRLF and quoted/escaped fields; formula-like/control-prefixed values gain
one leading apostrophe as their safe representation. Original leading apostrophes
are also prefixed once, so removing exactly one leading apostrophe is lossless and
cannot collide with literal business text. CSV cannot control consumer
numeric type inference; XLSX provides exact typed preservation. Print is a
self-contained HTML download opened with the browser Print command.

Files live only in request memory and are discarded after private delivery;
there is no export object store, public URL, server retention job or share link.
Fixed MIME, generated UUID/revision filenames, attachment (inline for print),
nosniff, no-referrer and private/no-store headers protect responses. Independent
current export policy and guarded same-revision reads run before and after
rendering. More authority never expands the selected frozen projection.
The legacy internal `financial_reports` permission feature names the reporting
grant; it does not authorize financial-statement or tax output.

POST `/reports` accepts `format=json` and a closed `ReportRequest`, returning
`operation_id`. GET `/reports/operations/{reportId}` distinguishes queued,
processing, available and failed. GET `/reports/{reportId}` returns an immutable
`ReportRevision` plus current freshness. Its `/rows` and `/inputs` collections
page the shared `ReportDay` and source references. Page tokens conceal offsets,
bind actor/session/tenant/grant/report/collection/limit and retain their original
exclusive fifteen-minute expiry. Every page reauthorizes the whole frozen scope.

Inferred operating bounds: seven locations, 366 inclusive dates, years 2000â€“2199,
100 rows or source references per page. Daily has equal endpoints; weekly is
Mondayâ€“Sunday; monthly/yearly cover complete local calendar months/years; custom
is any permitted ordered inclusive range. These are resource limits, not monetary
limits. Aggregate money uses signed canonical integer strings with PostgreSQL's
unconstrained numeric range, matching BM-019 aggregate limits. Fuel uses exact US
gallon strings; summary sums are not constrained by individual reading limits.
Additional inferred generation guards cap each location/date at 1000 Fuel
worksheets, 1000 expected EBT shifts and 1000 PNC windows. Exceeding a guard fails
the whole generation; it never silently truncates the published representation.

Report view requires current exact-location Operations view/operations.* and
financial_reports view/reports.* for every location. Employee historical report
generation is denied; personal pay and schedule capabilities remain separate.
POS sales and Payroll additionally use their own feature/field chains. Missing
sales authority conceals sales existence. Restricted payouts are explicitly
non-payroll subtotals and contain no private payroll counts, refs or derived
totals. Advances, private reasons/notes and storage details are absent. Approved
READ_ONLY/FULL support requires reports plus Operations scope, with their current
fields/window. Support Payroll requires explicit approved `payroll.*`; the public
literal `*` field alone cannot authorize that projection (migration 088).
Existing support scope does not confer sales_categories access.
Any reader with sufficient current report/source rights may retrieve the frozen
projection; greater rights do not recalculate a restricted snapshot.

Generation claims the existing durable queue with SKIP LOCKED and uses one
repeatable-read transaction for the entire selected source state. It checks and
locks current authority before calculation and before publication; time expiry
still denies. Reporting jobs retain the exact originating session and require it
to remain current. D-42's durable session-independent capture exception is PNC
specific and is not inferred for reporting. A failed job exposes a generic failed
state and publishes no partial snapshot. A new explicit request can recover;
source-triggered retries resume after a later successful publication.

An affecting committed source event appends a projection-scoped dirty reference.
The worker publishes a new immutable version and a single reference-only
`report.revision.published.v1` event. Generation clears only dirt visible in its
snapshot; a concurrent source commit remains pending for a following revision.
Old source rows, report rows, calendars and source revision references are retained.
PNC comparison freshness also follows BM-019's independent location epoch. A
next-business-date Safe Drop can invalidate a report containing the preceding
PNC local-start date; additive migration 086 propagates that dependency to stored
non-stale comparisons without relabeling the ordinary business date.
Freshness is current, revision_pending or superseded; it does not certify source
completeness. BM-026 revision notices require the recipient's rights to the entire
frozen report projection, preventing private-source activity leaking via counts.

Lottery and EBT enablement are live location settings, including for historical
report dates. A committed boolean transition invalidates every existing report
series selecting that tenant/location, across all its dates; it has no narrower
effective-date interval. The existing worker coalesces pending work per series.
Same-value saves and idempotent replay do not invalidate reports. Disabled Lottery
is `null` with zero enabled-day coverage and null summary amounts; disabled EBT
has state `disabled` with null subtotal and coverage. These exclusions never mean
recorded numeric zero. Re-enabling restores the eligible retained source records
in a new revision. Old published rows, inputs and settings-derived context stay
immutable. Internal settings routing carries references only and is not a new
public event or notification type (additive migration 089).

Daily rows preserve independent POS receipt/review, missing sales/Void, PNC report
receipt/comparison, Fuel reading/coverage, EBT coverage and three Lottery pairs.
Current active heads alone contribute economic amounts; historical versions and
cancelled heads do not add again. An evidenced sale must match the current exact
received POS report/version/evidence. EBT remains tender; Safe Drops remain cash
movements; PNC remains an independent half-open local window comparison. Fuel
expected closing requires confirmed deliveries and readings; missing is null.
Lottery difference is Actualâˆ’Registered for each component.

Period summaries partition location/currency/timezone/cutoff, retain coverage
counts beside partial source sums, and never add EBT, movements or reconciliation
to POS gross. Fuel summary totals sold/delivered only per grade/tank, with explicit
recorded-day counts; it does not sum stock readings. PNC summary groups its own
timezone/cutoff/currency/safe identity and sums only valid matched/mismatch runs;
stale/missing comparison coverage remains visible. Frozen business-day settings
override current settings and are preserved with every row. No absent evidence
certifies completeness, attendance, profit or audited statements.

BM-027B must render this exact representation, preserving strings, nulls, units,
partial coverage, revision and provenance rather than recalculating source totals.
Exports require independent current export permission plus source-field rights,
private storage and reauthorization on fetch. CSV/XLSX must neutralize formula
prefixes (`=`, `+`, `-`, `@`, tabs/control characters) in untrusted text; exact
money/quantity strings must survive spreadsheet precision limits. Use generated
allowlisted filenames, fixed extensions/media types and attachment headers; no
source notes or user filenames in paths, links or public metadata. Abort revoked
or expired access, including continuations. No renderer or public artifact URL is
implemented in this stage.


BM-027A R2 (migration 090) narrows `ReportCalendar.persisted` to **retained
calendar used by this authorized projection**. With full independent Payroll
rights, all retained days remain authoritative. Without Payroll detail, a retained
day is used only when required by an included public day-bound source: active
Safe Drop/non-Payroll payout, current POS receipt, gas Fuel worksheet, enabled
frozen EBT day (including its retained roster), or active enabled Lottery. PNC
alone does not establish a persisted business day. Otherwise the complete calendar comes from public
location configuration at generation, using the canonical independent local/DST
endpoint resolver; `persisted=false` describes that derived context. This rule
applies before amounts, roster completeness and summary partitioning are derived.
It changes no operational occurrence classification or source day. Authorized
amounts always retain their own source day and exact currency. Historical report
context remains frozen; greater read authority never expands the stored projection.

Pre-090 restricted materializations cannot reliably establish this basis. They
remain byte-preserved but uniformly unavailable through status/detail/row/input
reads and revision-notification eligibility, regardless of hidden activity or the
reader's greater current authority. The additive `metadata_policy_version` marks
existing revisions 1 and future revisions 2; it is internal and immutable. New
explicit generation produces a safe next version with the same history chain.
Full Payroll-authorized historical snapshots remain readable unchanged. The
uniform legacy restriction is deliberate fail-closed remediation, not deletion,
economic recalculation, permission widening, or a hidden-source-dependent error.

Report operation status reads use one repeatable-read transaction, matching the
worker's atomic publication. `available` always names the published immutable
report; an in-flight publication may instead be observed as processing with a
null report ID. Current authority and wall-clock grant expiry are still checked.
This prevents combining an older request row with a newer succeeded job row;
other interactive report read isolation remains unchanged.


Release overview period projection (2026-10-31, additive):
`GET /locations/{locationId}/dashboard-period?from_date=D&through_date=D` returns
`LocationDashboardPeriod`: exactly one authorized location, 1â€“31 inclusive valid
calendar labels, chronological unchanged `LocationDashboard` items. No new SQL
money calculation, Payroll field/count, report publication or result
cache is introduced. The server rejects duplicates/unknown fields, invalid UUIDs,
invalid/inverted dates and ranges above31. Additive migration095 extracts the existing day projection behind a private helper.
The public period capability locks/rechecks the canonical Operations authority at
both endpoints of the contiguous range. It avoids repeated graph traversal and
Fuel discovery for dates without any eligible worksheet; present Fuel, enabled
EBT/Lottery and PNC calculations retain their authoritative module paths. The
helper is inaccessible to PUBLIC, application and worker roles. All001–094 bytes
remain unchanged. It runs under the application role, one bounded transaction, 1500ms total database work
budget and at most32 daily evaluations (31 requested plus final recheck).
Session/membership/authority locks and clock-based final checks remain canonical.
A fresh final statement checks first-date authority again after the batch's
statement snapshot. No common source-update instant is invented. No partial period is
returned on failure. Daily and period calls share the existing30/minute bucket.
The UI limits concurrent exact-location periods to3 and cancels obsolete context.
The D-11 read/mobile targets remain unchanged; bounded execution is not a claim
that the latency target passes. Evaluate under the canonical workload.
