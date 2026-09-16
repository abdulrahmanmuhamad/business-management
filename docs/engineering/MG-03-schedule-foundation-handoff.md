# MG-03 schedule Foundation handoff

Status: the three independently reproduced MG-03 defects are remediated locally on
`codex/mg-03-schedule-foundation` from base
`abf216ee1b5918c3554ae291922f7bf649e20ebc`; MG-03 remains unapproved pending
independent Lead/QA review of the exact remediation SHA.
This is the Foundation-owned database prerequisite for BM-009 and BM-010. It does
not add Workforce recurrence/materialization behavior, live-access evaluation,
HTTP routes, UI, timekeeping, payroll, Operations behavior, or deployment.

## Scope and prerequisite coverage

The implementation establishes Foundation prerequisites for P1-03 through
P1-06 and AT-03, AT-05, and AT-22. It stores explicit dated schedule facts and
temporary coverage facts but makes no attendance, geolocation, physical-presence,
or live authorization claim. BM-010 must still evaluate the half-open live window
`[resolved_start_at - grace_before, resolved_end_at + grace_after)` against current
membership/location state and the requested action.

Existing BM-007 identity, sessions, memberships, employee-location assignments,
permission grants, support grants, audit, outbox, and idempotency records are
reused. The existing frozen `schedule.published.v1` and `access.changed.v1` event
bindings are reused without changing public contracts. No duplicate support,
identity, audit, outbox, or idempotency system was introduced.

## Forward migration and entities

`027_schedule_foundation.sql` is the only forward migration. Its SHA-256 is
`6f488afe235df5cc22ba228f8b5068b78e861fc6541b6a0ba6ea9c01d45b2ddd`.
Migrations 001-026 remain byte-for-byte equal to the starting SHA.

The migration adds these tenant-owned entities:

- `schedule_location_settings`: versioned location defaults, initially 30 minutes
  before and 60 minutes after.
- `schedule_configuration_snapshots`: immutable location timezone/version and
  resolved grace values used by a schedule version.
- `schedule_versions`: immutable identity plus draft/published/superseded lifecycle,
  optimistic version, the current published version observed at draft creation,
  publication actor/time, successor identity, and a partial unique invariant
  permitting at most one `published` version per tenant/location.
- `shift_templates` and `shift_template_responsibilities`: local times, overnight
  day offset, finite ISO-weekday recurrence/date bounds, role label, responsibilities,
  version, author, and schedule/configuration lineage.
- `shift_assignments` and `shift_assignment_responsibilities`: explicit local date
  and local timestamps, resolved UTC instants, timezone/offset/grace snapshots,
  stable employee-location identity, immutable publication identity, revision,
  state, and supersession/revocation lineage.
- `schedule_overrides`: one dated assignment target, approved author, reason,
  resulting assignment, state, version, and audit timestamps.
- `temporary_coverage_grants`: exact employee-location and instant interval,
  closed allowed-action/responsibility sets, author, overlap approval, revision,
  replacement, and revocation lineage.

Tenant/location-qualified composite foreign keys bind every schedule fact to the
same tenant and location. The migration adds the unique
`employee_location_assignments(tenant_id, location_id, id)` key needed for these
references. Current schedule indexes cover location/local-date, employee/instant
window, schedule version, override target/date, and temporary coverage expiry/window.
`schedule_versions_one_current_published_idx` physically enforces the single-current
schedule invariant for `(tenant_id, location_id)`.

Every new table has ENABLE and FORCE RLS. Its only table policy is for the reviewed
NOLOGIN `bm_queue_executor`; `bm_app`, `bm_worker`, and PUBLIC have no direct table
access. The runtime application can execute only the fixed entry points listed
below. Helpers and history guards are not executable by application or worker roles,
and all SECURITY DEFINER functions use a fixed `pg_catalog` search path and
schema-qualified static SQL.

## Authority model

The existing permission vocabulary gains `schedules`. Protected primary owners
receive the tenant-wide delegable role-template root grant; existing and future
partners receive no scheduling grant by role. Partners require explicit delegation.
An explicit partner grant may be tenant-wide or exact-location and never requires a
manager assignment; its current action/location/delegation chain still governs access.
Managers require both an exact-location schedule grant and an active manager
employee-location assignment for that same location. Employees, unassigned users,
and platform administrators acting by platform role alone have no administrative
schedule authority.

Each entry point derives actor, selected tenant, and selected support grant from an
active Better Auth session ID. It accepts no actor/tenant/body role and does not use
arbitrary transaction GUCs. Ordinary authority walks the current BM-007 grant chain.
Support requires an active platform administrator and an approved, unexpired,
exact-location `schedules` grant: READ_ONLY can use permitted views only; FULL is
also required for a permitted mutation. UUID knowledge is not authorization, and
foreign-tenant missing/real IDs have the same inaccessible result.

Temporary coverage creation is a delegation operation, not merely schedule approval.
The caller must hold `schedules:approve` for the exact location and every requested
allowed action must fit the caller's current delegation ceiling. Ordinary membership
grants must be effective and `can_delegate`; FULL support remains bounded by the
active owner-approved exact-location feature/action/field scope. READ_ONLY, expired,
revoked, wrong-location, non-manager-assigned, and self-grant attempts fail with
`42501`. The whole transaction rolls back on a ceiling failure, including the
coverage row, audit, outbox, and idempotency reservation.

## Publication and immutable history

BM-009 supplies a finite set of dated assignments to one publish call. PostgreSQL
locks the stable `schedule_location_settings` row for the exact tenant/location,
then re-locks and checks the draft schedule version, validates every assignment and active
same-location employee-location relationship, inserts all assignments and
responsibilities, supersedes the prior published schedule version for the location,
publishes the new version, writes one audit record and one
`schedule.published.v1` outbox event, and completes idempotency in one transaction.
Any invalid row rolls the whole publication back. The current published version must
match the draft's captured base; a sibling draft that wins first makes the other stale.
A schedule/version/unique-current collision is mapped to deterministic `BM409`; two
distinct concurrent drafts for one location produce exactly one winner and one
coherent draft loser. Publications for different locations lock different rows and
may proceed concurrently.

Current dated/own/overlap queries require both a published assignment state and the
linked schedule version to remain `published`. Publishing a replacement version
therefore hides the old assignments from current views atomically without deleting
or rewriting them; administrative history still returns both version lineages.

Draft templates create no assignment and grant no live employee access. Published
template rows cannot be changed or deleted. Published assignment facts cannot be
changed or deleted; the guarded transition is only `published` to `superseded` or
`revoked` with revision increment and lineage. A future draft/template change does
not rewrite a published assignment. A single-date override inserts a new assignment,
preserves and supersedes only the target assignment, and records the override.
Schedule data has no FK or mutation path to worked-time facts.

Published inputs must include explicit local start/end timestamps, monotonic resolved
UTC instants, timezone-compatible UTC offsets, and a stable configuration snapshot.
The database round-trips each resolved instant through the snapshotted timezone.
Nonexistent spring-forward local times are rejected. Ambiguous fall-back times are
accepted only when the caller explicitly supplies the chosen resolved instant and
matching offset. Same-day and one-day overnight intervals are supported; intervals
ending more than one local day later are rejected.

Overlaps are not merged. Publish, override, and temporary coverage creation reject
a collision unless `overlapApproved` is explicit. `inspectScheduleOverlaps` returns
assignment and temporary-coverage arrays as separate records with
`authorityRule: "separate_records_no_implicit_union"`. BM-010 must not union their
action sets implicitly. Both temporary coverage creation and overlap inspection expose
`responsibilityAuthority: "descriptive_labels_only"`: responsibility labels are
metadata and must never independently grant action or field authority.

Temporary coverage creation and revocation are persistence commands only. The target
must be an active exact-location employee relationship, an actor cannot grant coverage
to their own user, and predecessor/revision/overlap rules are enforced. These commands
emit the existing `access.changed.v1`; no live-route evaluator or public API is added.

## Exact typed database handoff

BM-009 may import these typed `@bm/database` functions and result/input types from
`packages/database/src/schedule.ts`; it does not need to write SQL:

1. `updateScheduleLocationSettings`
2. `createScheduleVersion`
3. `putShiftTemplate`
4. `publishScheduleVersion`
5. `applyScheduleOverride`
6. `revokeShiftAssignment`
7. `getScheduleVersionState`
8. `listDatedShiftAssignments`
9. `listOwnPublishedShiftAssignments`
10. `inspectScheduleOverlaps`
11. `createTemporaryCoverageGrant`
12. `revokeTemporaryCoverageGrant`

Stable UUIDs identify schedule versions, templates, dated assignments, overrides,
and temporary coverage grants. All commands require idempotency keys; mutable records
also require expected positive versions. Publication increments the schedule version,
and assignment/coverage revoke or replacement increments the affected revision.
The Monday-Sunday consumer query uses explicit inclusive local `fromDate` and
`throughDate`, never an abstract week number. `includeHistory` is administrative;
the own-schedule query returns only currently published assignments and requires a
current active membership and employee-location relationship.

Database error mapping is: `42501` authorization denial, `BM404` inaccessible or
missing identity, `BM409` stale version/idempotency/overlap conflict, `BM422` invalid
semantic input, and `55000` direct immutable-history violation. The application must
preserve that distinction without revealing foreign identity existence. A database
unique violation on the current-published invariant is normalized to `BM409` inside
the publication capability rather than exposed as raw PostgreSQL detail.

## Migration, configuration, and rollback

Deploy migration 027 before any BM-009 code consumes these functions. No package,
environment variable, secret, provider, public API, or event-contract change is
required. The migration is expand-only for schedule data; its permission check is
extended and protected primary owners are safely seeded.

Before this unmerged branch is approved, rollback is the narrow remediation-commit
revert. After migration 027 is shared, rollback is operational: stop/disable new
schedule consumers and return to the prior application version while retaining
migration 027 and all published history. Any later schema reversal must be a separately
reviewed compensating forward migration; never rewrite shared migration history,
delete schedule history, or reinterpret old assignments under current timezone/grace
settings.

The remaining dependency is independent Lead/QA approval and merge. After that,
BM-009 may own recurrence materialization and application behavior using only the
typed handoff above. BM-010 remains responsible for current live-access evaluation.
