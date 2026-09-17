-- BM-009 Foundation read and replay hardening. Migrations 001-028 are immutable history.
-- This migration adds one bounded current-published-schedule projection, extends
-- assignment lineage context, and reorders override replay ahead of mutable
-- replacement validation while retaining current-caller authorization.

DO $migration$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bm_queue_executor') THEN
    RAISE EXCEPTION '029 requires the reviewed bm_queue_executor role';
  END IF;
  IF pg_has_role('bm_app', 'bm_queue_executor', 'MEMBER') OR
     pg_has_role('bm_worker', 'bm_queue_executor', 'MEMBER') THEN
    RAISE EXCEPTION '029: runtime roles must not assume bm_queue_executor';
  END IF;
END
$migration$;

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE FUNCTION bm.get_current_published_schedule_projection(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_location_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  context record;
  location_row bm.locations%ROWTYPE;
  schedule_row bm.schedule_versions%ROWTYPE;
  draft_row bm.schedule_draft_intents%ROWTYPE;
  has_draft boolean := false;
BEGIN
  SELECT * INTO context
    FROM bm.resolve_schedule_session(requested_session_id, requested_support_grant_id);
  IF NOT FOUND OR
     (context.support_grant_id IS NULL AND
      (context.membership_role IS NULL OR
       context.membership_role NOT IN ('primary_owner','partner','manager'))) THEN
    RETURN NULL;
  END IF;

  SELECT * INTO location_row
    FROM bm.locations
   WHERE tenant_id = context.tenant_id
     AND id = requested_location_id;
  IF NOT FOUND OR NOT bm.schedule_action_authorized(
    context.tenant_id, context.actor_id, context.membership_id,
    context.support_grant_id, requested_location_id, 'view', false
  ) THEN
    RETURN NULL;
  END IF;

  SELECT * INTO schedule_row
    FROM bm.schedule_versions
   WHERE tenant_id = context.tenant_id
     AND location_id = requested_location_id
     AND status = 'published';

  IF NOT FOUND THEN
    RETURN jsonb_build_object(
      'locationId', location_row.id,
      'locationLabel', location_row.name,
      'timezone', location_row.timezone,
      'currentScheduleVersionId', NULL,
      'currentScheduleVersion', NULL,
      'scheduleStatus', NULL,
      'fromDate', NULL,
      'throughDate', NULL,
      'assignments', jsonb_build_array()
    );
  END IF;

  SELECT * INTO draft_row
    FROM bm.schedule_draft_intents
   WHERE tenant_id = schedule_row.tenant_id
     AND location_id = schedule_row.location_id
     AND schedule_version_id = schedule_row.id;
  has_draft := FOUND;

  RETURN jsonb_build_object(
    'locationId', location_row.id,
    'locationLabel', location_row.name,
    'timezone', location_row.timezone,
    'currentScheduleVersionId', schedule_row.id,
    'currentScheduleVersion', schedule_row.version,
    'scheduleStatus', schedule_row.status,
    'fromDate', CASE WHEN has_draft THEN draft_row.from_date ELSE NULL END,
    'throughDate', CASE WHEN has_draft THEN draft_row.through_date ELSE NULL END,
    'assignments', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'assignmentId', assignment.id,
        'version', assignment.version,
        'scheduleVersionId', assignment.schedule_version_id,
        'subjectMembershipId', employee_location.employee_membership_id,
        'locationId', assignment.location_id,
        'locationLabel', location_row.name,
        'timezone', assignment.timezone_snapshot,
        'localDate', assignment.local_assignment_date,
        'localStartAt', assignment.local_start_at,
        'localEndAt', assignment.local_end_at,
        -- Format only instants. Authorization must retain the caller's CURRENT_DATE.
        -- US always supplies six digits; trim fractional zeros, then an empty point.
        'resolvedStartAt', pg_catalog.rtrim(pg_catalog.rtrim(pg_catalog.to_char(
          assignment.resolved_start_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US'
        ), '0'), '.') || '+00:00',
        'resolvedEndAt', pg_catalog.rtrim(pg_catalog.rtrim(pg_catalog.to_char(
          assignment.resolved_end_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US'
        ), '0'), '.') || '+00:00',
        'graceBeforeSeconds', assignment.grace_before_seconds,
        'graceAfterSeconds', assignment.grace_after_seconds,
        'responsibilities', COALESCE((
          SELECT jsonb_agg(item.responsibility ORDER BY item.responsibility)
            FROM bm.shift_assignment_responsibilities AS item
           WHERE item.tenant_id = assignment.tenant_id
             AND item.shift_assignment_id = assignment.id
        ), '[]'::jsonb),
        'state', assignment.state
      ) ORDER BY assignment.id)
        FROM bm.shift_assignments AS assignment
        JOIN bm.employee_location_assignments AS employee_location
          ON employee_location.tenant_id = assignment.tenant_id
         AND employee_location.location_id = assignment.location_id
         AND employee_location.id = assignment.employee_location_assignment_id
       WHERE assignment.tenant_id = schedule_row.tenant_id
         AND assignment.location_id = schedule_row.location_id
         AND assignment.schedule_version_id = schedule_row.id
         AND assignment.state = 'published'
    ), '[]'::jsonb)
  );
END
$$;

CREATE OR REPLACE FUNCTION bm.get_schedule_assignment_context(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_location_id uuid,
  requested_schedule_version_id uuid,
  requested_assignment_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  context record;
  assignment_row bm.shift_assignments%ROWTYPE;
  schedule_row bm.schedule_versions%ROWTYPE;
  subject_membership_id uuid;
BEGIN
  SELECT * INTO context
    FROM bm.resolve_schedule_session(requested_session_id, requested_support_grant_id);
  IF NOT FOUND OR NOT bm.schedule_action_authorized(
    context.tenant_id, context.actor_id, context.membership_id,
    context.support_grant_id, requested_location_id, 'view', false
  ) THEN RETURN NULL; END IF;

  SELECT assignment.* INTO assignment_row
    FROM bm.shift_assignments AS assignment
   WHERE assignment.tenant_id = context.tenant_id
     AND assignment.location_id = requested_location_id
     AND assignment.schedule_version_id = requested_schedule_version_id
     AND assignment.id = requested_assignment_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT employee_location.employee_membership_id INTO subject_membership_id
    FROM bm.employee_location_assignments AS employee_location
   WHERE employee_location.tenant_id = assignment_row.tenant_id
     AND employee_location.location_id = assignment_row.location_id
     AND employee_location.id = assignment_row.employee_location_assignment_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO schedule_row FROM bm.schedule_versions
   WHERE tenant_id = context.tenant_id
     AND location_id = requested_location_id
     AND id = requested_schedule_version_id;
  IF NOT FOUND THEN RETURN NULL; END IF;

  RETURN jsonb_build_object(
    'assignmentId', assignment_row.id,
    'version', assignment_row.version,
    'state', assignment_row.state,
    'scheduleVersionId', schedule_row.id,
    'scheduleVersion', schedule_row.version,
    'scheduleState', schedule_row.status,
    'locationId', assignment_row.location_id,
    'subjectMembershipId', subject_membership_id,
    'employeeLocationId', assignment_row.employee_location_assignment_id,
    'localDate', assignment_row.local_assignment_date,
    'localStartAt', assignment_row.local_start_at,
    'localEndAt', assignment_row.local_end_at,
    -- Match first-command canonical spelling without changing authorization's date.
    'resolvedStartAt', pg_catalog.rtrim(pg_catalog.rtrim(pg_catalog.to_char(
      assignment_row.resolved_start_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US'
    ), '0'), '.') || '+00:00',
    'resolvedEndAt', pg_catalog.rtrim(pg_catalog.rtrim(pg_catalog.to_char(
      assignment_row.resolved_end_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US'
    ), '0'), '.') || '+00:00',
    'timezone', assignment_row.timezone_snapshot,
    'startUtcOffsetSeconds', assignment_row.start_utc_offset_seconds,
    'endUtcOffsetSeconds', assignment_row.end_utc_offset_seconds,
    'graceBeforeSeconds', assignment_row.grace_before_seconds,
    'graceAfterSeconds', assignment_row.grace_after_seconds,
    'sourceShiftTemplateId', assignment_row.source_shift_template_id,
    'sourceLocationShiftTemplateId', assignment_row.source_location_shift_template_id,
    'supersededByAssignmentId', assignment_row.superseded_by_assignment_id,
    'responsibilities', COALESCE((
      SELECT jsonb_agg(item.responsibility ORDER BY item.responsibility)
        FROM bm.shift_assignment_responsibilities AS item
       WHERE item.tenant_id = assignment_row.tenant_id
         AND item.shift_assignment_id = assignment_row.id
    ), '[]'::jsonb)
  );
END
$$;

CREATE OR REPLACE FUNCTION bm.apply_schedule_override(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_target_assignment_id uuid,
  expected_target_version integer,
  expected_schedule_version integer,
  requested_replacement jsonb,
  requested_reason text,
  command_key text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  context record;
  command_state record;
  target_row bm.shift_assignments%ROWTYPE;
  schedule_row bm.schedule_versions%ROWTYPE;
  employee_location_id uuid;
  local_start timestamp;
  local_end timestamp;
  resolved_start timestamptz;
  resolved_end timestamptz;
  start_offset integer;
  end_offset integer;
  overlap_approved boolean;
  responsibilities text[];
  responsibility text;
  replacement_id uuid := gen_random_uuid();
  override_id uuid := gen_random_uuid();
  resulting_schedule_version integer;
  event_id uuid := gen_random_uuid();
  result jsonb;
BEGIN
  SELECT * INTO context
    FROM bm.resolve_schedule_session(requested_session_id, requested_support_grant_id);
  IF NOT FOUND THEN RAISE EXCEPTION 'schedule session not authorized' USING ERRCODE = '42501'; END IF;
  SELECT * INTO target_row FROM bm.shift_assignments
   WHERE tenant_id = context.tenant_id AND id = requested_target_assignment_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'shift assignment not found' USING ERRCODE = 'BM404'; END IF;
  SELECT * INTO schedule_row FROM bm.schedule_versions
   WHERE tenant_id = context.tenant_id AND id = target_row.schedule_version_id FOR UPDATE;
  IF NOT bm.schedule_action_authorized(
    context.tenant_id, context.actor_id, context.membership_id,
    context.support_grant_id, target_row.location_id, 'approve', true
  ) THEN
    RAISE EXCEPTION 'schedule override access denied' USING ERRCODE = '42501';
  END IF;
  IF requested_reason IS NOT NULL AND length(btrim(requested_reason)) = 0 THEN
    RAISE EXCEPTION 'blank override reason is not allowed' USING ERRCODE = 'BM422';
  END IF;
  IF jsonb_typeof(requested_replacement) <> 'object' OR
     requested_replacement - ARRAY[
       'employeeLocationId','localStartAt','localEndAt','resolvedStartAt','resolvedEndAt',
       'startUtcOffsetSeconds','endUtcOffsetSeconds','responsibilities','overlapApproved'
     ]::text[] <> '{}'::jsonb OR
     NOT (requested_replacement ?& ARRAY[
       'employeeLocationId','localStartAt','localEndAt','resolvedStartAt','resolvedEndAt',
       'startUtcOffsetSeconds','endUtcOffsetSeconds','responsibilities','overlapApproved'
     ]::text[]) OR
     jsonb_typeof(requested_replacement->'responsibilities') <> 'array' OR
     jsonb_typeof(requested_replacement->'overlapApproved') <> 'boolean' THEN
    RAISE EXCEPTION 'malformed schedule override replacement' USING ERRCODE = 'BM422';
  END IF;
  BEGIN
    employee_location_id := (requested_replacement->>'employeeLocationId')::uuid;
    local_start := (requested_replacement->>'localStartAt')::timestamp;
    local_end := (requested_replacement->>'localEndAt')::timestamp;
    resolved_start := (requested_replacement->>'resolvedStartAt')::timestamptz;
    resolved_end := (requested_replacement->>'resolvedEndAt')::timestamptz;
    start_offset := (requested_replacement->>'startUtcOffsetSeconds')::integer;
    end_offset := (requested_replacement->>'endUtcOffsetSeconds')::integer;
    overlap_approved := (requested_replacement->>'overlapApproved')::boolean;
    SELECT COALESCE(array_agg(value ORDER BY value), ARRAY[]::text[])
      INTO responsibilities
      FROM jsonb_array_elements_text(requested_replacement->'responsibilities') AS value;
  EXCEPTION WHEN OTHERS THEN
    RAISE EXCEPTION 'malformed schedule override values' USING ERRCODE = 'BM422';
  END;
  IF local_start::date <> target_row.local_assignment_date OR
     local_end <= local_start OR local_end::date > target_row.local_assignment_date + 1 OR
     start_offset NOT BETWEEN -50400 AND 50400 OR end_offset NOT BETWEEN -50400 AND 50400 OR
     EXISTS (SELECT 1 FROM unnest(responsibilities) AS r(value) WHERE length(btrim(value)) = 0) OR
     (SELECT count(*) FROM unnest(responsibilities) AS r(value)) <>
       (SELECT count(DISTINCT btrim(value)) FROM unnest(responsibilities) AS r(value)) OR
     NOT bm.schedule_interval_is_explicit(
       target_row.timezone_snapshot, local_start, local_end,
       resolved_start, resolved_end, start_offset, end_offset
     ) THEN
    RAISE EXCEPTION 'invalid or non-reproducible override interval' USING ERRCODE = 'BM422';
  END IF;

  SELECT * INTO command_state FROM bm.reserve_schedule_command(
    context.tenant_id, context.actor_id, 'schedule.override.apply', command_key,
    jsonb_build_object(
      'targetAssignmentId', requested_target_assignment_id,
      'expectedTargetVersion', expected_target_version,
      'expectedScheduleVersion', expected_schedule_version,
      'replacement', requested_replacement, 'reason', requested_reason
    )
  );
  IF command_state.replayed THEN RETURN command_state.stored_response; END IF;

  IF target_row.state <> 'published' OR schedule_row.status <> 'published' OR
     target_row.version <> expected_target_version OR
     schedule_row.version <> expected_schedule_version THEN
    RAISE EXCEPTION 'stale assignment or schedule version' USING ERRCODE = 'BM409';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM bm.employee_location_assignments AS assignment
    JOIN bm.tenant_memberships AS membership
      ON membership.tenant_id = assignment.tenant_id
     AND membership.id = assignment.employee_membership_id
   WHERE assignment.tenant_id = context.tenant_id
     AND assignment.location_id = target_row.location_id
     AND assignment.id = employee_location_id
     AND assignment.status = 'active'
     AND assignment.active_from <= target_row.local_assignment_date
     AND (assignment.active_until IS NULL OR assignment.active_until >= target_row.local_assignment_date)
     AND membership.status = 'active'
  ) THEN
    RAISE EXCEPTION 'active employee-location relationship not found' USING ERRCODE = 'BM422';
  END IF;

  IF EXISTS (
    SELECT 1 FROM bm.shift_assignments AS existing
     WHERE existing.tenant_id = context.tenant_id
       AND existing.employee_location_assignment_id = employee_location_id
       AND existing.id <> target_row.id
       AND existing.state = 'published'
       AND EXISTS (
         SELECT 1 FROM bm.schedule_versions AS current_schedule
          WHERE current_schedule.tenant_id = existing.tenant_id
            AND current_schedule.id = existing.schedule_version_id
            AND current_schedule.status = 'published'
       )
       AND existing.resolved_start_at < resolved_end
       AND resolved_start < existing.resolved_end_at
  ) OR EXISTS (
    SELECT 1 FROM bm.temporary_coverage_grants AS coverage
     WHERE coverage.tenant_id = context.tenant_id
       AND coverage.employee_location_assignment_id = employee_location_id
       AND coverage.status = 'active'
       AND coverage.starts_at < resolved_end
       AND resolved_start < coverage.ends_at
  ) THEN
    IF NOT overlap_approved THEN
      RAISE EXCEPTION 'schedule override overlap requires explicit approval' USING ERRCODE = 'BM409';
    END IF;
  END IF;

  INSERT INTO bm.shift_assignments (
    tenant_id, id, location_id, employee_location_assignment_id,
    schedule_version_id, configuration_snapshot_id, source_shift_template_id,
    local_assignment_date, local_start_at, local_end_at,
    resolved_start_at, resolved_end_at, timezone_snapshot,
    start_utc_offset_seconds, end_utc_offset_seconds,
    grace_before_seconds, grace_after_seconds, supersedes_assignment_id,
    overlap_approved_by_actor_id, overlap_approved_at,
    created_by_actor_id, published_by_actor_id
  ) VALUES (
    context.tenant_id, replacement_id, target_row.location_id,
    employee_location_id, target_row.schedule_version_id,
    target_row.configuration_snapshot_id, target_row.source_shift_template_id,
    target_row.local_assignment_date, local_start, local_end,
    resolved_start, resolved_end, target_row.timezone_snapshot,
    start_offset, end_offset, target_row.grace_before_seconds,
    target_row.grace_after_seconds, target_row.id,
    CASE WHEN overlap_approved THEN context.actor_id ELSE NULL END,
    CASE WHEN overlap_approved THEN transaction_timestamp() ELSE NULL END,
    context.actor_id, context.actor_id
  );
  FOREACH responsibility IN ARRAY responsibilities LOOP
    INSERT INTO bm.shift_assignment_responsibilities
      (tenant_id, location_id, shift_assignment_id, responsibility)
    VALUES
      (context.tenant_id, target_row.location_id, replacement_id, btrim(responsibility));
  END LOOP;
  UPDATE bm.shift_assignments
     SET state = 'superseded', superseded_by_assignment_id = replacement_id,
         version = version + 1, updated_at = transaction_timestamp()
   WHERE tenant_id = context.tenant_id AND id = target_row.id;
  INSERT INTO bm.schedule_overrides (
    tenant_id, id, location_id, schedule_version_id, target_assignment_id,
    target_local_date, resulting_assignment_id, reason, approved_by_actor_id
  ) VALUES (
    context.tenant_id, override_id, target_row.location_id,
    target_row.schedule_version_id, target_row.id,
    target_row.local_assignment_date, replacement_id,
    NULLIF(btrim(requested_reason), ''), context.actor_id
  );
  UPDATE bm.schedule_versions
     SET version = version + 1, updated_at = transaction_timestamp()
   WHERE tenant_id = context.tenant_id AND id = schedule_row.id
   RETURNING version INTO resulting_schedule_version;

  INSERT INTO bm.audit_events
    (tenant_id, id, location_id, actor_id, action, record_type, record_id,
     record_version, details)
  VALUES
    (context.tenant_id, gen_random_uuid(), target_row.location_id, context.actor_id,
     'schedule.override.applied', 'schedule_override', override_id, 1,
     jsonb_build_object(
       'actor_kind', CASE WHEN context.support_grant_id IS NULL THEN 'user' ELSE 'support' END,
       'support_grant_id', context.support_grant_id,
       'target_assignment_id', target_row.id,
       'resulting_assignment_id', replacement_id,
       'schedule_version', resulting_schedule_version
     ));
  INSERT INTO bm.outbox_events
    (tenant_id, id, location_id, aggregate_type, aggregate_id,
     aggregate_version, event_type, schema_version, payload)
  VALUES
    (context.tenant_id, event_id, target_row.location_id, 'schedule', schedule_row.id,
     resulting_schedule_version, 'schedule.published.v1', 1,
     jsonb_build_object(
       'record_id', schedule_row.id, 'record_kind', 'schedule',
       'previous_version', expected_schedule_version,
       'new_version', resulting_schedule_version,
       'affected_periods', jsonb_build_array(jsonb_build_object(
         'location_id', target_row.location_id,
         'business_date', target_row.local_assignment_date,
         'pnc_window_id', NULL, 'pnc_machine_ids', jsonb_build_array()
       )),
       'change', 'corrected'
     ));

  result := jsonb_build_object(
    'overrideId', override_id, 'version', 1,
    'targetAssignmentId', target_row.id,
    'resultingAssignmentId', replacement_id,
    'scheduleVersion', resulting_schedule_version,
    'outboxEventId', event_id
  );
  PERFORM bm.complete_schedule_command(
    context.tenant_id, context.actor_id, 'schedule.override.apply', command_key, result
  );
  RETURN result;
END
$$;

ALTER FUNCTION bm.get_current_published_schedule_projection(uuid, uuid, uuid)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.get_schedule_assignment_context(uuid, uuid, uuid, uuid, uuid)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.apply_schedule_override(uuid, uuid, uuid, integer, integer, jsonb, text, text)
  OWNER TO bm_queue_executor;

REVOKE EXECUTE ON FUNCTION
  bm.get_current_published_schedule_projection(uuid, uuid, uuid),
  bm.get_schedule_assignment_context(uuid, uuid, uuid, uuid, uuid),
  bm.apply_schedule_override(uuid, uuid, uuid, integer, integer, jsonb, text, text)
  FROM PUBLIC, bm_worker;

GRANT EXECUTE ON FUNCTION
  bm.get_current_published_schedule_projection(uuid, uuid, uuid),
  bm.get_schedule_assignment_context(uuid, uuid, uuid, uuid, uuid),
  bm.apply_schedule_override(uuid, uuid, uuid, integer, integer, jsonb, text, text)
  TO bm_app;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
