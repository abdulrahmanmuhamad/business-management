# BM-009 Foundation contract bridge handoff

Status: implemented and locally verified on `codex/bm009-foundation-bridge` from
approved starting SHA `191fea20fd83814b56d9e6d312d66653c3aafe2f`. Independent
Lead/QA approval is still required before merge. Nothing in this handoff authorizes
deployment or BM-009/BM-010 application work.

## Binding Lead decision

The frozen public HTTP, JSON Schema, event, and example contracts remain unchanged.
The public `ShiftTemplateInput` is a reusable location-level template. Recurrence
belongs to `ScheduleDraft` assignment intent. Template grace is explicit and is
converted from minutes to exact seconds by Foundation. The request timezone is
validation input and must exactly equal the authoritative location timezone.
BM-009 responsibilities are the empty descriptive array; no responsibility is
inferred from a name, employee role, or default. Draft intent is persisted between
create and publish. Employee-location identity is resolved and revalidated by
Foundation, never supplied as authority by the public client.

## Migration 028

`028_bm009_schedule_contract_bridge.sql` is an expand-only migration. It does not
modify or backfill MG-03 data and does not change migrations 001-027.

It adds:

- `bm.location_shift_templates`: immutable tenant/location-qualified reusable
  templates with local times, end-day offset, exact grace-second values, version,
  creator, and timestamps.
- `bm.schedule_draft_intents`: immutable schedule-version header containing the
  inclusive date range and validated authoritative timezone snapshot.
- `bm.schedule_draft_assignment_intents`: immutable ordered subject-membership,
  reusable-template, and sorted ISO-weekday intent rows.
- nullable `bm.shift_assignments.source_location_shift_template_id`, protected by
  a same-tenant/location foreign key and mutually exclusive with the existing
  `source_shift_template_id`.

The existing `bm.shift_templates` remains the MG-03 schedule-version-scoped
primitive. Its recurrence, responsibility, history, interface, and publication
behavior are unchanged. No existing row is converted to the new reusable entity.

All three new tenant tables have ENABLE RLS and FORCE RLS. Only the reviewed
`bm_queue_executor` command owner receives table access. `bm_app`, `bm_worker`,
and `PUBLIC` receive no direct table access. Every public database entry point is
`SECURITY DEFINER`, uses `search_path = pg_catalog`, and contains only static,
schema-qualified SQL.

## Authority and history

Every capability begins with the MG-03 authenticated-session resolver. No capability
accepts a tenant ID, actor ID, body role, arbitrary context GUC, or public
employee-location authority. Primary-owner, explicitly delegated partner, and
exact-location manager authority reuse the current `schedules` grants. An employee,
unassigned identity, or platform role alone is denied. Support remains bound to the
actual administrator, active grant, exact tenant/location, `schedules` feature,
action, field, mode, expiry, and revocation. READ_ONLY can use approved reads but
cannot mutate; FULL can mutate only inside its approved action scope.

Reusable templates and draft intent rows are immutable. Published assignment facts,
including the new reusable-template lineage, are covered by the MG-03 history guard.
Existing assignment history is neither rewritten nor reinterpreted.

For assignments whose durable `source_location_shift_template_id` is non-null, an
override must preserve the target assignment's responsibility set exactly. The
comparison trims labels, removes duplicates, and sorts them before comparison, so
array order cannot bypass the invariant. A mismatch raises `BM422`; it is not
silently normalized. Assignments without reusable-template lineage retain the
pre-existing MG-03 override behavior.

Migration 028 enforces this at the `bm.schedule_overrides` fact boundary after the
replacement responsibility rows exist. A failed check rolls back the replacement,
target supersession, override row, audit, outbox event, and idempotency reservation
in the same transaction. The trigger is owned only by `bm_queue_executor`, has a
fixed `pg_catalog` search path, is not `SECURITY DEFINER`, and grants no execution to
`bm_app`, `bm_worker`, or `PUBLIC`.

## Exact typed `@bm/database` handoff

Workforce may import the following new functions and their exported input/result
types from `packages/database/src/schedule.ts`:

1. `createLocationShiftTemplate`
2. `createScheduleDraftIntent`
3. `getScheduleDraftIntent`
4. `resolveSchedulingEmployeeLocations`
5. `publishScheduleDraftIntent`
6. `getScheduleAssignmentContext`

`createLocationShiftTemplate` accepts session/support context, `locationId`, and
exactly the frozen template facts plus the command key. It stores grace as
`minutes * 60`, bounded to public 0-240 minute inputs. There is no update command;
version 1 facts are immutable for BM-009. Same canonical command replay returns the
same template, while a changed payload under the same key returns `BM409`.

`createScheduleDraftIntent` accepts session/support context, `locationId`, inclusive
`fromDate`/`throughDate`, `timezone`, assignment intents, and a command key. It
atomically creates the MG-03 configuration snapshot and schedule version plus the
persisted draft header and assignment rows. The internal bounded label is
`BM-009 draft <from>..<through>` and is not a public field. Weekdays are validated,
sorted, and canonicalized; reordered equivalent weekdays replay the same command.
Templates and subjects must be current same-tenant/location-authorized facts.

`getScheduleDraftIntent` returns the schedule ID/location/version/state, date range,
authoritative timezone, and persisted assignment intents. Each assignment includes
the reusable template ID and its name, local times, end-day offset, grace-second
values, and version. Authorization/support/audit internals are not returned.

`resolveSchedulingEmployeeLocations` accepts one exact location and 1-1000
membership/date pairs. It returns only matching membership/date/employee-location
triples when every subject has one active exact-location relationship valid on that
local date and an active tenant membership. Any malformed, foreign, wrong-location,
inactive, or revoked subject causes a generic null result. Ordinary employees cannot
use the resolver to discover coworkers. Approved READ_ONLY/FULL support can resolve
only inside its exact read scope.

`publishScheduleDraftIntent` is separate from and does not change the existing
`publishScheduleVersion`. It accepts materialized dates and local/resolved intervals,
but no grace or responsibility fields. In one transaction it rechecks:

- the schedule is the persisted draft and is based on the current publication;
- date bounds and ISO weekday match a persisted subject/template intent;
- the template still belongs to the exact tenant/location;
- local start/end and end-day offset match that immutable reusable template;
- resolved instants and offsets reproduce the snapshotted timezone;
- employee-location identity matches the persisted membership/location/date and is
  still active at publication time; and
- overlaps retain MG-03 explicit-approval behavior.

The assignment snapshots grace from the reusable template, writes an empty
responsibility set, and records `source_location_shift_template_id`. Changing the
location default after draft creation does not affect template grace. Resolver output
is not permanent authority: revocation between resolve and publish fails closed.

`getScheduleAssignmentContext` is an exact tenant/location/schedule/assignment read.
It returns assignment and schedule versions/states, subject membership and internal
employee-location identity, local/resolved interval, timezone/offsets, grace
snapshots, responsibilities, and both possible source-template lineage fields. That
is sufficient for BM-009 override code to resolve the public subject membership at
the target local date and preserve the target's grace, responsibilities, and lineage
without accepting them from the browser.

The additive insert guard also copies `source_location_shift_template_id` from a
superseded BM-009 assignment into its MG-03 override replacement and rejects any
attempt to substitute different reusable-template lineage. Existing MG-03 overrides
with version-scoped templates retain their prior behavior. The override-fact guard
independently rejects responsibility changes for the inherited BM-009 lineage.

## Workforce consumption sequence

1. Create a reusable template with `createLocationShiftTemplate`.
2. Create and persist the public draft with `createScheduleDraftIntent`.
3. On later publish, load it with `getScheduleDraftIntent`.
4. Expand recurrence and materialize local wall times in Workforce.
5. Batch-resolve membership/date pairs with `resolveSchedulingEmployeeLocations`.
6. Publish the materialized set with `publishScheduleDraftIntent`; do not call the
   legacy MG-03 publisher for BM-009 reusable-template assignments.
7. For an override, load `getScheduleAssignmentContext`, resolve the public
   replacement membership for the target date, and preserve the returned immutable
   snapshots/lineage and exact responsibility set through the separately reviewed
   override flow. Foundation rejects any responsibility mismatch.

No recurrence algorithm, timezone materializer, HTTP route, assignment route,
override route, live-window evaluator, temporary-coverage UI, time log, attendance,
clock-in, or geolocation behavior is included here.

## Compatibility, rollout, and rollback

The public contract files and event bindings are byte-unchanged. Existing MG-03
typed APIs and tests continue to pass, including the original version-scoped template
publisher. No package, environment variable, provider, or lockfile change is needed.

Deploy migration 028 before a Workforce build imports the new functions. Rollback is
operational after migration: disable/revert the new consumer while retaining 028 and
all immutable template, draft, assignment, audit, idempotency, and outbox history.
Any schema correction must be a later reviewed forward migration. Never remove 028,
rewrite migration 027, hard-delete published source facts, or reinterpret existing
assignments under current defaults.

The remaining dependency is independent Lead/QA review and merge of this exact
branch. BM-009 application implementation must remain stopped until that approval.
