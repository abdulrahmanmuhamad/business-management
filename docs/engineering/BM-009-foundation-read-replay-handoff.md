# BM-009 Foundation read and replay hardening handoff

Status: implemented on `codex/bm009-foundation-read-replay` from approved starting
SHA `97d04fd7beeaa8b3e51e61ed19fdadd34b29254b`. Independent Foundation QA is
required before merge. This handoff does not authorize a push, pull request,
merge, deployment, Workforce resumption, or BM-010 work.

## Migration 029 and ownership boundary

`029_bm009_schedule_read_replay_hardening.sql` is forward-only. Migrations
001-028 remain byte-identical to the approved starting SHA. Public OpenAPI,
JSON Schema, event, and example contracts are unchanged.

Foundation owns the authenticated database read, immutable scheduling lineage,
and schedule-command replay ordering. Workforce continues to own HTTP cursor
encoding/HMAC, snapshot fingerprints, pagination, response mapping, HTTP errors,
rate limiting, and route orchestration. No HTTP cursor semantics were moved into
PostgreSQL.

## Current published schedule projection

Workforce imports `getCurrentPublishedScheduleProjection` from `@bm/database` and
passes only:

- `sessionId`
- optional `supportGrantId`
- `locationId`

The typed result contains the authorized location label/timezone, nullable current
schedule ID/version/status, nullable persisted BM-009 `fromDate`/`throughDate`, and
the complete current assignment array. Every assignment contains its ID/version,
schedule ID, retained subject membership ID, location ID/label, timezone, local
date and local/resolved interval, grace seconds, responsibilities, and published
state.

An authorized location without a current published schedule returns one typed
empty projection with null schedule fields and `assignments: []`. Inaccessible,
foreign-tenant, wrong-location, ordinary employee, unassigned, and
platform-administrator-only requests return generic `null`. Owner/partner and an
explicitly delegated exact-location manager require current `schedules:view`
authority. READ_ONLY and FULL support reads require the current administrator,
approved non-expired exact location, `schedules`, `view`, and `schedule` field
scope.

The projection selects the unique current `published` schedule and only
`published` assignments belonging to that exact schedule. Superseded schedules
and superseded/revoked assignments are excluded. Rows are ordered by assignment
UUID. The assignment-to-employee-location join returns the immutable subject
membership fact without requiring that relationship or membership to remain
active; current caller authority, not subject status, controls visibility.

No new index is required. Schedule discovery uses
`schedule_versions_one_current_published_idx`; assignment selection uses the
existing tenant/schedule-version index and sorts at the known publication cap of
1,000 rows. The responsibility lookup uses its existing tenant/assignment primary
key. There is no calendar scan or date iteration.

## Workforce assignment-list algorithm

Delete the four-digit calendar discovery loop, all date probing, and the
per-assignment `getScheduleAssignmentContext` loop. For every assignment-list HTTP
request, including a cursor page:

1. Call `getCurrentPublishedScheduleProjection` exactly once.
2. Map only the frozen public Assignment fields.
3. Canonically sort by assignment ID.
4. Compute/verify the Workforce-owned signed cursor snapshot.
5. Apply Workforce-owned keyset pagination.

A cursor request re-fetches this one bounded projection. If the current schedule
or assignment versions no longer match the signed snapshot, Workforce returns the
frozen conflict response. Foundation call count is O(1): one transaction/capability
for authorized-empty and one for a 1,000-assignment schedule.

## Assignment context lineage

`ScheduleAssignmentContext` now includes nullable `supersededByAssignmentId`.
The exact context read continues to require current caller schedule-view authority,
but it does not require the assignment subject membership or employee-location
relationship to remain active. No email, payroll, support, audit, or other private
fields were added.

## Override replay ordering

Before 029, `bm.apply_schedule_override` validated the replacement's current
membership and employee-location status before reserving/replaying the idempotency
command. A later subject revocation therefore blocked a valid completed replay.

Migration 029 replaces the function with the same signature and this order:

1. Resolve the authenticated session and immutable target/schedule location.
2. Recheck current caller `schedules:approve` mutation authority.
3. Validate and parse the request sufficiently to reproduce the exact command
   fingerprint.
4. Reserve/replay the command.
5. Return the stored response immediately on an identical completed replay.
6. For a new command only, reject stale target/schedule state or versions.
7. For a non-stale first execution only, validate current replacement membership,
   employee-location effectiveness, and overlap state.
8. Perform the existing assignment, override, audit, outbox, and idempotency
   mutation atomically.

This preserves the required distinctions:

- same key plus same payload: stored replay, even after replacement membership or
  employee-location revocation;
- same key plus changed payload: `BM409` idempotency conflict;
- new key after success: `BM409` stale target before mutable replacement checks;
- revoked/non-current target under a new key: `BM409`, no mutation and no retained
  command reservation;
- caller authority revoked after success: `42501`, with no stored response leak.

## Workforce override replay algorithm

For a still-published target, retain the normal first-execution path and resolve
the requested replacement subject through the current resolver.

For a superseded target with `supersededByAssignmentId`:

1. Load the target context under current caller view authority.
2. Load the resulting assignment context using `supersededByAssignmentId`.
3. Verify the resulting context's retained `subjectMembershipId` equals the
   requested public replacement subject membership.
4. Reconstruct the exact original replacement `employeeLocationId`, local/resolved
   interval, UTC offsets, responsibilities, and other fingerprint inputs from the
   immutable resulting assignment fact.
5. Reconstruct the original expected target version from the immutable transition:
   the superseded target's current version is the original expected version plus
   one.
6. Call Foundation with the same public-derived replacement, reason, and
   Idempotency-Key.
7. Foundation rechecks current caller authority and returns the stored result.

Do not cache replay responses in process memory. Do not re-resolve an inactive
subject merely to replay a completed command.

## Security, rollout, and rollback

All three affected functions are static, schema-qualified `SECURITY DEFINER`
functions with fixed `search_path = pg_catalog`, owned by `bm_queue_executor`.
Execution is granted only to `bm_app` and revoked from `PUBLIC` and `bm_worker`.
No table ACL, RLS policy, package, environment variable, external provider, or
public contract changed.

Deploy migration 029 before a Workforce build imports the new typed function or
uses `supersededByAssignmentId`. Operational rollback is to disable/revert that
consumer while retaining migration 029 and all immutable schedule, assignment,
audit, outbox, and idempotency history. Any database correction must be a later
reviewed forward migration; never remove 029 or rewrite migrations 001-028.

