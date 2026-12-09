# Permission contract

LIC-01 owner amendment (8 December 2026): location licenses are available only to current owners/partners and assigned location managers, intersected with visibility of every preserved source document. Employees and platform support receive no automatic license records, counts, controls, originals or expiry notices. Selected reminder recipients must currently meet the same record/source authority; selection does not create access. Verify this again at scheduling, dispatch, inbox/count/detail reads and original streaming. License email selection is an explicit per-license channel choice independent of operational email fallback; web push additionally requires current recipient opt-in/device binding. Original retention does not weaken source visibility. AI extraction cannot set user-entered renewal instructions or confirm a license.

BM-027A operational JSON reports require the legacy `financial_reports` feature's
view action with `reports.*`, plus independent Operations view/operations.* at
every exact location. The name does not authorize financial statements. Employees
cannot generate historical reports; existing personal pay/schedule paths remain
separate. Sales requires its own sales_categories view/operations.* chain; Payroll
requires full exact-location payroll view/payroll.*. A report stores that authorized
projection, and later readers must currently cover all of it. More authority does
not recalculate a restricted snapshot. Partial non-payroll totals and metadata
contain no hidden payroll-derived counts, refs or changes. READ_ONLY/FULL support
needs explicit reports and Operations scope and current approved fields/window;
Payroll additionally requires the literal approved `payroll.*` field (`*` alone
does not authorize the report's payroll projection). Neither mode currently
confers sales_categories. Worker requests retain originating
session identity and recheck it, membership, all source/report rights and expiry
before publication. Revocation denies report metadata, rows, inputs, operation
status and pagination on the next request. Report revision notifications evaluate
the entire frozen scope, including private field rights, before storage/counts.
BM-027B downloads require independent current financial_reports export/reports.*
at every stored location, in addition to the authoritative report read and all
frozen source-field rights. The server checks export policy before collecting
rows and freshly resolves policy after rendering, then rereads the same revision.
Discovery/history filter every complete projection through the R2 guarded read;
neither returns hidden counts or bypasses legacy quarantine. READ_ONLY support
retains approved BM-027A report-output generation semantics and gains no business
source mutation authority from viewing or exporting.

BM-027A R2 applies this scope before calendar calculation. Restricted reports
use a retained day only for included authorized day-bound sources; hidden-only
days cannot establish a public persisted flag or freeze public calendar settings.
Migration 090 retains pre-090 restricted snapshots but uniformly denies their
status/detail/pages and notification eligibility. New explicit generation is
required; full Payroll-authorized history remains unchanged.

BM-025A (2026-10-21) implements current assignment-based Operations dashboard
reads for employee current/prior business days, per the post-M0 amendment.
Fuel shared reads now follow that same policy; Fuel mutations retain their
existing live/assignment checks. The closed core settings projection uses
`about/view` and `locations.settings`; writes require additional
`about/manage_settings`. An owner can delegate About to a narrower location;
actions/fields/delegation ceilings still apply. READ_ONLY/FULL support uses the
existing `locations` record type and exact approved field/actions. Settings
authority never follows from view alone. Payroll and own-pay remain in their
existing purpose-specific APIs and are absent from all dashboard projections.

Version 0.2.0-amended. Requirements P1-01,03–06,08,09,15,19,21; INV-01,02,05. This is a server policy specification, not an implemented authorization system. Unspecified permissions deny. D-02/03/06/09 in the decision register now record accepted boundaries; remaining technical proposals are labeled separately.

## Decision order

BM-026 personal notifications use current tenant membership and recipient identity,
not caller-provided recipients or cached inbox membership. Current exact-location
feature/action/field chains govern operational notices; Payroll and private advance
rules apply before inbox storage, dispatch, reads, counts and replay. Original
employee authors use the existing own-entry View capability, never an expanded
location dashboard. Platform role alone and selected READ_ONLY/FULL support grants
do not subscribe administrators to personal business notices; existing module
grant policy and expiry remain unchanged. See the BM-026 contract section and
acceptance matrix for the concrete recipient rules.

1. Authenticate the actual user/service; reject revoked account/session or membership on interactive requests. For accepted queued PNC capture, D-42 separates worker service authentication from the originating login: expiry, ordinary logout or session deletion alone does not revoke capture authority. Require immutable accepted scope, current business authority and no durable explicit queued-capture security invalidation; serialize invalidation with protected commit and preserve already committed history. For business users resolve tenant from authenticated membership; scoped service identities use a server-owned connection. For authenticated platform support, derive tenant/location from the active owner-approved grant bound to that actual administrator, without creating business/owner membership. Deny when none exists; enforce step 6 before any business access. Never use document text or a client-supplied author as authority.
2. Resolve the record/location inside that tenant. Use same-tenant references. Return a generic not-found response for inaccessible object IDs; list/count/subscription endpoints do not reveal their existence.
3. Find a valid location-scoped role grant for the requested action and fields. Evaluate each location independently for All Managed Locations. The union of payroll permission at A and ordinary access at B is not payroll access at B.
4. For employee **live** routes, require a published assignment or approved temporary grant covering server now in `[start − grace_before, end + grace_after)`, plus its allowed actions. Start is included; end excluded. Defaults 30/60 minutes. Draft/unpublished/revoked assignments grant nothing. Schedule overlap does not expand the fields/actions of either location grant.
5. For personal routes, apply the separate ownership rules below; a personal route cannot enable a location feed. Check immutable original author, source kind, initial created_at and expected record version on correction.
6. For platform support, additionally require an owner-approved READ_ONLY or FULL grant whose tenant/location/action/field scope covers the action and `starts_at <= now < ends_at`, with no revocation. Support scope cannot exceed approving owner's authority. Record actual support actor and grant version.
7. Recheck current policy in the write transaction and before returning a read, file, export or notification. Apply field projection before serialization, aggregation and external delivery. Cache keys include actor, tenant, location and policy version; expiry/revocation invalidates them. Long exports/subscriptions abort when access expires.

Database RLS supplements these checks using a non-owner/non-BYPASSRLS role, with transaction-local tenant/actor context. Owners of database tables and privileged maintenance roles are separated from business request execution. This follows the documented [PostgreSQL RLS privilege model](https://www.postgresql.org/docs/current/ddl-rowsecurity.html).

## Role and action matrix

V=view, C=create, E=edit/correct, X=cancel, A=approve/review, O=export, S=settings/delegate. A grant is evaluated for one location unless explicitly tenant-wide. “Owner authority” means primary owner, partner with the particular owner action delegated, or FULL support for the expressly approved business scope; FULL does not gain support-approval/self-extension authority. Protection of the primary owner is unconditional.

| Resource/action | Primary owner | Partner | Manager | Employee | Platform admin | Unassigned |
|---|---|---|---|---|---|---|
| Tenant/legal entity/location About/configuration V/C/E/S | Tenant-wide | Delegated scope | Assigned location E/S only when granted; cannot create tenant-wide entities | Minimal assigned location label in authorized/personal views | Technical metadata; business fields require support grant | No |
| Roles and assignments C/E/X/S | Tenant-wide | Cannot change primary owner; other delegated actions | Explicit delegation ceiling, same locations/actions/fields and no owner role creation | No | FULL may perform owner-equivalent delegated business administration only within approved scope; cannot create enduring self-access or alter protected primary owner | No |
| Schedules/templates/dated overrides V/C/E/publish | All | Delegated | Managed locations with scheduling grant | Own published schedule always; operational shift context only during live window | Support scope only | No |
| Temporary coverage/access C/E/X/A | All | Delegated | Explicit location/schedule delegation ceiling | Can receive, cannot self-grant | Cannot approve own access | No |
| Operational day/previous-day V | All | Delegated | Per-location V | Live authorized window; current business day plus immediately prior business day; others' rows read-only | Support grant only | No |
| Safe drops/payouts C | All | Delegated | Per-location C | Live window, enabled module, assignment and allowed fields | Explicit support C only | No |
| Manual records E/X | Owner late-correction path | Delegated owner correction | Granted E/X; same original 36h deadline | Own manual entry, now < created_at+36h; separate My Entries route outside live access | READ_ONLY denies writes; FULL may perform scoped owner-authority late correction, with actual administrator audit | No |
| Fuel/EBT/lottery C/E/X | All | Delegated | Location grant; manager correction attributed | Own contribution only, assigned responsibility; E/X uses 36h rule. EBT other shifts read-only | Support grant only | No |
| POS/PNC evidence submit/replace | Override with attribution | Delegated override | Granted override with attribution | Configured responsible published assignment; POS and PNC responsibility independent | Explicit grant and submission responsibility override | No |
| Evidence/history/download V/O | Authorized linked record and fields | Same | Same | Only authorized record projection; payroll restrictions below | Grant checked at fetch time | No |
| Reports/dashboard V/O | All authorized business data | Delegated | Location and field grants separately for V/O | Operational V; export denied by default; personal own-pay/schedule print only if enabled | Explicit business-data grant; otherwise health only | No |
| Record-type retention policy V/E | All policy settings; archive is not deletion | Explicit delegated settings scope | No by default | No | FULL explicit retention scope only for settings changes; READ_ONLY permitted view only | No |
| Rates/paydays/work-log corrections | All | Delegated payroll/workforce scope | Explicit payroll/workforce E/S | Own view; own log entry/correction as below, no setting rates | Explicit payroll/workforce grant | No |
| Advance requested by employee | Employee and owner-authority only before approval | Only if delegated private-request owner decision | No row/count/notification before owner approval; afterward only explicit grant | Own request/status | Only approved support scope including private pay; READ_ONLY views, FULL may perform scoped owner actions | No |
| Advance created by manager | View/decide, receive notice | Delegated | Separately permitted creation/approval, notify owner; cannot consume hidden request | Own received/payment view | Explicit private-pay support scope | No |
| Support grants approve/extend/revoke | Approve/extend/revoke | Only explicitly delegated support approval | No | No | Request, view own grant/log; cannot approve/extend/self-elevate | No |
| Technical queue health/retry | Own scoped connection health | Delegated | Limited operational status | Own submission status | Metadata/retry permitted; no business payload contents | No |

## Personal paths outside live access

| Path | Required policy | Returned content / prohibited expansion |
|---|---|---|
| `/me/employee-locations` | Active account/membership, subject=self | Stable own relationship IDs and minimal location label/timezone/status, available before payroll setup. No rates of others, group policy, live feed or implicit work authorization. |
| `/me/schedule` | Active account/membership, subject=self | Own published dated assignments and minimal location names/time zone; no coworkers or live totals. |
| `/me/pay` | Subject=self, personal pay entitlement | Own employee-location rows with location-specific rate, pay schedule/state, earned/paid/due and next payday; no combined employee payroll total across locations. |
| `/me/entries` and `/me/entries/{entryId}` | Original author=self, same tenant, personal history entitlement | Own permitted historical rows; eligible correction status/deadline; only their authorized evidence/history. No arbitrary location/day browse. |
| `/me/entries/{entryId}/corrections` or `/cancellation` | Own manual source, E/X field grant, active membership, now strictly before immutable deadline | Restricted mutable fields only; original location/tenant/author/source/created_at/deadline cannot change. No additional rows or live balances in result. |
| `/me/time-logs` | Subject=self and applicable published/temporary assignment covering actual work | Own existing logs remain readable; normal creation requires actual assignment coverage. Prior membership/history alone is insufficient. Work outside coverage uses explicit exception, never an unrestricted new time record. |
| `/me/unscheduled-work` | Subject=self, explicit employee-location exception submission | Preserve actual intervals and pending review. Only manager/owner-authority may approve/reject within location workforce scope. Approval concerns that work record, never dashboard/location access. |
| `/me/advances` | Subject=self, private advance entitlement | Own requests and permitted decisions; no manager-visible record before owner decision. |

Membership revocation disables all these routes. Loss of live assignment alone does not revoke personal schedule/pay/history entitlement. No historical rights after membership removal are inferred; any required later access requires an explicit retained personal entitlement and approved policy.

## Correction, cancellation and contribution rules

`editable_until = first successful server-side creation/save timestamp + 36 elapsed hours`; at exactly that instant employee/manager self-service correction is denied. Editing, re-uploading an attachment, changing occurrence time, closing the business day, publishing a report or committing another correction never resets it. Manager E/X on others requires grant and preserves original author, before/after audit and owner notification. For BM-014 payout correction, after-window correction is restricted to the primary owner only, not a non-primary partner or manager. Owner-authority after deadline uses an explicit late correction action with actual actor and optional note except that primary-owner payout cancellation requires a nonblank reason. X is an audited cancellation, never DELETE. Reinstatement, if needed, is an owner-reviewed new revision; no employee uncancel shortcut.

BM-014 payout correction and cancellation recheck current authority inside the write transaction and again before returning an idempotent replay result. Employee payout cancellation requires a separate explicit payout-cancel permission; payout-edit permission alone is insufficient. Same-key/same-payload replay is denied if current authority has been lost. Same-key/changed-payload remains `IDEMPOTENCY_CONFLICT`. Stale `expected_version` or `expected_revision_id`, already-cancelled payout cancellation, correction of a cancelled payout and losing a concurrent race all fail without partial state. Cancelled payout records, revisions, Evidence links, audit and outbox history remain permission-protected historical data, while active operational totals and current calculations exclude them.

Allowed correction fields are amount, method/purpose with applicable field validation, vendor/invoice text, notes/evidence, and occurred_at within the original assignment's documented coverage. Employee cannot move a row to a different location/assignment/day to gain access. A date-affecting change outside that original coverage uses manager/owner correction. Timekeeping corrections are separate from money corrections. An unscheduled exception preserves first submission identity/created_at when reviewed or promoted; approval cannot restart correction rights. Changed exception intervals return to review; pending/rejected work does not silently become approved earned pay. Extracted PNC output is a report candidate, not an employee-owned manual transaction merely because the employee uploaded it.

Fuel opening/sold/closing readings and lottery cells have contribution IDs and authors. An employee can supply a still-missing assigned contribution and correct their own; cannot overwrite another contribution or reset a shared worksheet. EBT has a unique active shift/day contribution, independent of whether the value is zero. Cancellation does not erase the uniqueness/revision history.

## Payroll field matrix

Payout creation and Payroll viewing are separate decisions. Any actor who passes
the ordinary exact-location payout-create policy may choose `purpose=Payroll`;
the purpose adds no second create permission. Employee creation still requires
actual occurrence-time work coverage rather than grace alone. The selected
`pay_subject_id` must resolve server-side to an active/effective same-tenant
employee-location assignment at the exact payout location. Creation success is
then projected under the read rules below, so it does not upgrade the creator's
future Payroll visibility.

| Field/output | Shared employee operational projection | Creator's own eligible entry / own pay | Manager with payroll grant at this location | Owner-authority |
|---|---|---|---|---|
| Other employee payroll amount, payee/rate, note, invoice/evidence, before/after | Absent; restricted row stub may identify ordinary author/date/status only | Still absent for other employees | Authorized fields | Authorized fields |
| Own entered payroll amount | Hidden in shared projection | Amount allowed to creator; unrelated payroll fields still require entitlement | Authorized fields | Authorized fields |
| Payout total | Non-payroll subtotal explicitly labeled partial; no complete payout/cash-balance figure | Separate own figure, never other payroll through subtraction | Complete only with all underlying field rights | Complete within authorized scope |
| Restricted rows/counts and exports | No hidden-amount-derived counts/buckets; private advances absent altogether | Own only | Per-location scope | Within scope |
| Mixed-payroll raw original / historical report snapshot | Deny raw original; verified redacted derivative only if available | Entry-level permission is insufficient for mixed original | All underlying content must be authorized | All underlying content must be authorized |

No amount masking in UI after sending private values to the browser. Redaction applies to API, server-rendered content, cached queries, notifications, audit diffs, error details, filenames, signed links and exports. A permissible payroll stub does not authorize full count/amount analytics. Compare two otherwise identical datasets with different hidden payroll amounts: the employee-visible totals and payloads must not change. All Managed Locations applies this rule separately for operational measures. Own payroll/paydays remain separate employee-location records; matching currency does not authorize combining payroll calculations.

Permanent-vendor creation evaluates every requested location before any state is
created. The path location must be one requested location, and one current
authority context must cover permanent-vendor/settings authority across the full
active, accessible, same-tenant location set; separate partial grants do not
compose. List/detail enforce the path location and current authority before
returning only authorized bindings. Random, inaccessible, foreign-tenant,
wrong-location and unauthorized vendor/location IDs remain nondisclosing.
After authorization, the server computes the permanent-vendor identity from the
submitted display name; clients cannot submit or select the normalized identity.
Tenant-wide name uniqueness applies regardless of whether requested location
sets are identical, overlap or are disjoint. A duplicate-name conflict cannot be
used to discover the existing vendor, its display name, ID or bindings, and it
does not authorize reuse, merge or binding expansion. The same display identity
may exist in a different tenant without weakening any per-location authority
check.

Evidence downloads use an authorized streaming route by proposal, so support expiry/revocation stops subsequent access rather than leaving a long-lived bearer URL. Storage keys are private implementation details. Workers use narrowly scoped service identities; their permission to process a record does not grant a platform administrator permission to read it.

## Accepted support modes and unscheduled work

READ_ONLY permits only approved business view/export fields and never business mutations, even if malformed requested actions include a write. FULL carries owner-equivalent visibility/actions within approved tenant/location/record-type/action/field scope, including scoped payroll or late corrections when approved. Neither mode creates an owner membership, permits impersonation, changes protected primary-owner status, approves the administrator's own extension, creates an enduring role to evade expiry, or bypasses audit. Each grant has explicit starts_at/ends_at and owner revocation; extensions require new owner approval. Every request/commit/export/download/async-result read rechecks expiry and scope. Actual administrator identity is always retained.

For work outside actual published/temporary assignment intervals, employee submission uses a distinct pending unscheduled-work exception. Authorized manager/owner review approves or rejects the actual intervals; no silent schedule rewrite or creation of live permissions occurs. Normal manager time-log creation needs a covering assignment; exception-linked logs are created/updated through the reviewed exception workflow. An employee's active location relationship can identify where the exception is submitted but cannot authorize ordinary unscheduled log creation. Personal history never exposes current gas status, current safe drops, coworkers or live dashboards after access ends.
