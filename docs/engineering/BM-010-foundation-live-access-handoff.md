# BM-010 Foundation live-access handoff

Status: implemented locally on `codex/bm010-foundation-live-access` from approved
base `17ab13580a06eb0c79b42ca0d946fbbeb6346dcb`. Independent Foundation QA and
merge approval remain required. This handoff does not authorize a push, pull
request, merge, deployment, BM-010 Workforce resumption, or later milestone work.

This prerequisite covers the Foundation portions of P1-03 through P1-05 and the
supporting facts needed for AT-03, AT-05, AT-22/23, AM-01, and AM-03. It does not
add an HTTP route, operation-entry storage, an unscheduled-work exception,
attendance evidence, physical-presence claims, payroll behavior, or a platform
administrator bypass.

## R1 rejection and remediation

Independent R1 QA rejected candidate
`1b9785736b4825aae9924b5e171b78c3abbc718b`. That rejection remains historical
evidence and invalidates the earlier approval state. The rejected candidate had
three defects:

- the published-assignment live branch treated assignment/time eligibility as
  sufficient and did not apply current action/field scope;
- the published-assignment work branch had the same fail-open scope omission;
- live and work relationship effectiveness used database `CURRENT_DATE` rather
  than the evaluated instant's calendar date in the exact location timezone.

The remediation implementation candidate is
`1ae2d8a852a2f6f15635fffd3b3f0841c49e9a92` (the code/test tip before this
evidence-only handoff update). Published assignments now require both a temporal
fact and one complete current `schedules` permission grant covering the requested
action and every requested field. The implementation reuses the Foundation
`schedule_scope_authorized` grant-chain predicate; it does not derive authority
from a role, responsibility, route name, or assignment, and it does not duplicate
an action/field matrix. Public `settings` continues to map to the canonical
internal `manage_settings` action. Internal grant field `*` remains the existing
wildcard; an empty requested field set follows the existing subset semantics.

Relationship effectiveness is now evaluated with explicit field-level timezone
conversion. Live uses
`(evaluated_at AT TIME ZONE location.timezone)::date`. Work requires the
relationship to contain the whole half-open interval, from
`(requested_work_start_at AT TIME ZONE location.timezone)::date` through
`((requested_work_end_at - interval '1 microsecond') AT TIME ZONE
location.timezone)::date`. No function changes session `TimeZone`. Production
still supplies `statement_timestamp()`; the private `_at` function remains
unavailable to application and worker roles.

## Migration and stored facts

`030_bm010_live_access_foundation.sql` is the only forward migration. Its
canonical SHA-256 is
`07626fdde5b4e6b229ae86651772786280f3abf23e7892867c1b8eb36bd1f274`.
Migrations 001-029 remain byte-for-byte identical to the approved base.

Migration 030 is expand-only:

- `temporary_coverage_grants.allowed_fields text[] NOT NULL` stores the frozen
  public CoverageGrant field set. Values are trimmed, nonblank, at most 100
  characters, unique, deterministically sorted, and immutable. Existing grants
  receive `[]`, which fails closed for a nonempty field request. A public field
  named `*` remains a literal field; only the pre-existing internal permission
  grant vocabulary treats `*` as a wildcard.
- The existing coverage action check is expanded to the complete frozen public
  Action vocabulary: `view`, `create`, `edit`, `cancel`, `approve`, `export`, and
  `settings`. `settings` maps to the existing internal `manage_settings` action
  only while checking the grantor's delegation ceiling.
- `personal_schedule_projection_versions` stores a tenant/subject revision used
  to bind Workforce-owned opaque cursors to a stable projection snapshot. It is
  bumped by assignment/responsibility changes, schedule-state changes that alter
  projected assignment state, and location-label changes.
- Coverage authority facts and all coverage rows are protected from update/delete
  rewriting; status/version/revocation/supersession lineage remains append-like.

The new indexes are:

- `employee_location_subject_location_effective_idx`, for atomic same-tenant
  subject/location/effective-date resolution;
- `shift_assignments_employee_personal_keyset_idx`, for ordered subject-self
  history pages by `(local_assignment_date, resolved_start_at, id)`.

Live/work assignment lookups reuse
`shift_assignments_employee_window_current_idx` and current-schedule indexes.
Temporary coverage lookups reuse `temporary_coverage_active_window_idx`. Each
decision is one set-based database capability with one scope-helper evaluation
and `LIMIT 1`; there is no calendar scan, date probing, per-row policy call, or
per-row application query. R1 remediation added no schema object or index; the
existing permission-grant, relationship, assignment, schedule, and coverage
indexes remain the bounded plan support.

The projection-version table has ENABLE and FORCE RLS. Only the reviewed NOLOGIN
`bm_queue_executor` owns table policy/access. `bm_app`, `bm_worker`, and PUBLIC
have no direct table access. Every new privileged function uses static,
schema-qualified SQL, owner `bm_queue_executor`, and `SET search_path = pg_catalog`.
Only the five intended application entry points are executable by `bm_app`.
Clock-taking test helpers and all trigger/policy helpers are unavailable to
application/worker roles; `bm_worker` receives no new execution capability.

## Typed database capabilities

Workforce and later BM-015 consumers import the following exact functions and
types from `@bm/database`; they must not issue raw SQL:

1. `createTemporaryCoverageGrantForSubject` accepts authenticated session context,
   optional approved support context, location, public `subjectMembershipId`, the
   explicit interval, frozen contract actions and fields, optional predecessor /
   overlap approval / reason, and Idempotency-Key. PostgreSQL resolves exactly one
   active same-tenant employee-location relationship that covers the requested
   interval. The public caller never supplies `employeeLocationId`.
2. `revokeTemporaryCoverageGrantForSubject` accepts current session/support
   context, exact location and grant IDs, expected version, reason, and
   Idempotency-Key. It returns a typed mutation result and never deletes history.
3. `evaluateLiveLocationAccess` accepts only session/support context, location,
   one route-policy action, and the complete route-policy field set. It returns
   `{ allowed, authority, authorityId, employeeLocationId }`; denial contains no
   coworker, schedule, or grant detail.
4. `listPersonalSchedulePage` accepts only `sessionId`, an optional typed keyset,
   and a bounded `limit` of 1-100. It has no subject or tenant selector and returns
   only the current subject's frozen Assignment facts plus snapshot metadata.
5. `evaluateWorkCoverage` accepts self session, location, proposed actual interval,
   and the complete action/field request. It returns the minimum covering authority
   decision for later BM-015 and is not a live-access decision.

Coverage create/revoke preserve the existing current-caller authorization,
delegation, audit, `access.changed.v1` outbox, and database idempotency model.
Primary-owner authority remains bounded by its current root grant. Partners and
managers require one current delegable grant whose location/action/field scope
contains the complete request; a manager also requires the active exact-location
manager relationship. Self-grant, inactive/ambiguous/foreign subject, wrong
location, split grant scope, platform-administrator role alone, and READ_ONLY
support mutation deny. FULL support remains bounded by the approved support
location/feature/action/field grant and actual active administrator identity.

Canonical replay occurs only after current caller and subject authority is
rechecked. Same key plus the same normalized create/revoke command returns the
stored result. A changed action, field, interval, subject, expected version, or
reason conflicts. Replay emits no duplicate audit or outbox record. Losing current
caller authority denies even a completed replay.

## Live decision

For one current published assignment, live authority is exactly:

`resolved_start_at - grace_before_seconds * interval '1 second' <= statement_timestamp()`

and:

`statement_timestamp() < resolved_end_at + grace_after_seconds * interval '1 second'`.

The interval is half-open. The persisted resolved `timestamptz` instants and the
assignment's snapshotted grace seconds are authoritative. Timezone rules and the
current location default are not recomputed. The application cannot submit a
clock. A private, non-runtime-executable evaluator accepts a time only so real
PostgreSQL tests can prove millisecond boundary and DST behavior deterministically.

An assignment grants live time authority only when both assignment state and its
schedule version are currently `published`, and the subject's account, membership,
session, location relationship, and effective dates remain current. A draft,
revoked assignment, prior/superseded schedule, inactive/future relationship, or
historical membership denies. In addition, one current Foundation `schedules`
permission grant applicable to the exact location must contain the requested
action and every requested field. Action and field authority must come from that
same grant; grants are not unioned. Assignment responsibilities remain descriptive
and never authorize a field or action.

Temporary coverage uses exactly
`starts_at <= statement_timestamp() AND statement_timestamp() < ends_at`, with no
schedule grace. One active, current-subject, exact-location grant must contain the
requested action and every requested literal field. Future, expired, revoked,
superseded, wrong-action, or wrong-field coverage denies. Separate facts are never
unioned to manufacture action/field/time authority. Reads have no audit, outbox,
idempotency, or cache side effect, so revocation affects the next evaluation.

The returned assignment/coverage ID is internal Foundation evidence for the
calling domain; it is not physical-presence or attendance evidence and must not be
presented as such.

## Personal schedule projection

`listPersonalSchedulePage` derives tenant, actor, and self membership from the
active authenticated session. It returns only that membership's assignments,
including persisted past and future history, without requiring an employee-location
relationship to remain active. A revoked membership/account/session denies the
projection. Coworker and foreign-tenant rows cannot be selected.

Ordering and the keyset are strictly
`(localDate, resolvedStartAt, assignmentId)` ascending. PostgreSQL reads at most
`limit + 1` rows and returns `hasMore` plus `nextKey`; Workforce owns cursor HMAC
encoding. Snapshot metadata is `{ membershipId, membershipVersion,
projectionVersion }`. Workforce must bind all three plus the keyset and limit into
its opaque cursor and return the frozen conflict response if a later page's snapshot
does not match.

Each item contains assignment/version/schedule identity, self membership,
location ID/label, assignment timezone snapshot, local date and local/resolved
interval, snapshotted grace seconds, frozen responsibilities, and public state.
An assignment in a superseded schedule projects as `superseded` even though its
immutable stored assignment row remains `published`; explicitly revoked assignments
project as `revoked`. Those rows remain personal history but never grant live or
work authority.

The frozen public Assignment expresses grace in whole minutes. Workforce must map
seconds to minutes only when each value is exactly divisible by 60 and fail closed
otherwise; it must not round. Map `assignmentId` to public `id`, resolved instants
to public `starts_at`/`ends_at`, and retain the Foundation-provided label/timezone,
state, and responsibilities. Do not expose the local wall-clock helper fields,
authority IDs, employee-location IDs, snapshot metadata, or cursor key directly in
the public Assignment object.

## Work coverage is separate

`evaluateWorkCoverage` requires a valid nonempty proposed interval. One current
published assignment covers only when
`assignment.resolved_start_at <= work_start` and
`work_end <= assignment.resolved_end_at`, the active exact-location relationship
covers every location-local date touched by that half-open work interval, and one
current applicable `schedules` permission grant contains the complete action/field
request. Live grace is deliberately excluded.

Alternatively, one active exact-subject temporary grant must contain the entire
interval and the complete action/field request. Adjacent or overlapping partial
facts are never unioned. Prior schedules, revoked/superseded assignments or grants,
inactive relationships, personal-history visibility, and old own-entry access do
not cover work. BM-015 must later combine this decision with its separately reviewed
unscheduled-work exception policy; this migration creates no such exception.

## Exact Workforce handoff

After migration 030 is independently approved and merged, BM-010 Workforce should:

1. Import only the typed capabilities above from `@bm/database`.
2. For every protected live request or stream chunk, derive one action and the
   complete field set from server-owned route policy, call
   `evaluateLiveLocationAccess` once, and fail closed. Never accept tenant, role,
   subject, permission, or time from the client and never cache an allow across a
   request boundary.
3. Use `createTemporaryCoverageGrantForSubject` directly with the public subject
   membership ID. Do not resolve or expose employee-location IDs and do not echo
   unnormalized request scope as persisted truth.
4. Revoke through the location-bound typed revoke capability with expected version
   and idempotency key; never delete or update coverage directly.
5. Build `/api/v1/me/schedule` from `listPersonalSchedulePage`; sign the keyset,
   limit, and returned snapshot in the opaque cursor and enforce snapshot conflict.
   Do not add a client date cutoff or a caller-selected employee.
6. Keep live authorization, personal-history visibility, record-bound own-entry
   policy, and future work coverage as four distinct decisions. Do not treat any
   schedule as attendance evidence.

Deploy migration 030 before any consumer imports the new functions. No new package,
environment variable, secret, provider, OpenAPI, JSON Schema, example, or event
contract is required.

## Verification and rollback

Verified locally against PostgreSQL 18.6:

- focused BM-010 Foundation: 17/17 passed, including published-assignment
  action/field allow and deny, New York and Kathmandu date divergence,
  effective-through, DST, and unchanged session `TimeZone` cases;
- migration integrity: 35/35 passed, including clean 001-030 apply and unchanged
  replay;
- named BM-009 Foundation/Workforce, MG-03, BM-007, MG-02, BM-008, and support /
  access regressions: 12 files, 284/284 passed;
- the first sandboxed frozen-install attempt failed because pnpm could not remove
  the modules-directory contents (`Access is denied`); the identical approved
  retry passed with the lockfile unchanged and dependencies already current;
- environment validation, repository lint, full typecheck, and frozen contract
  validation passed;
- full unit suite: 16 files, 220/220 passed;
- full integration suite: 15 files, 347/347 passed;
- production build passed. Next static collection emitted the repository's local
  Better Auth schema diagnostic, but compilation/page generation completed and
  the subsequent migrated auth browser flow passed;
- browser E2E: 13/13 passed;
- aggregate `corepack pnpm check` passed, including a second complete run of the
  unit, integration, build, and E2E gates;
- `git diff --check` passed.

The focused regressions also preserve temporary-coverage single-grant scope,
literal-star and legacy-empty-field behavior, immediate revocation, create/revoke
idempotency and duplication bounds, subject-self personal history, inactive and
revoked denial, work full containment, grace exclusion, and partial-fact
non-union. No independent approval is claimed; a new full independent QA pass is
mandatory before merge or BM-010 Workforce handoff.

Before merge, rollback is a narrow revert of the new commits. Once migration 030
is shared, rollback is operational: disable/revert BM-010 consumers while retaining
migration 030, coverage/schedule history, audit, outbox, and idempotency records.
Any schema reversal requires a separately reviewed compensating forward migration;
never rewrite migrations 001-030 or delete retained history.
