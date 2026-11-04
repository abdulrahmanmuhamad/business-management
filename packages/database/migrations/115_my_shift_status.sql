-- Phase 2 step 4 (D-44, part 2c screens): one read for the signed-in person's shift status at a
-- location, used by the locked page, its countdown and the previous-shift view.
--  * Everyone gets the location's switch and grace and whether the shift-only lock applies to them
--    (only employees, never support).
--  * An employee also gets: live now (the same rule the gate uses), their current shift, their next
--    shift with the moment it opens (start minus grace), their previous shift, and the totals of
--    their own active Safe Drops and Payouts entered since the previous shift started.
--  * Times are the shift's resolved instants; windows use bm.effective_shift_grace_seconds.
-- Append-only: earlier migrations are untouched.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE FUNCTION bm.get_my_shift_status(requested_session_id uuid, requested_location_id uuid)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE
  context record; access record; employee boolean; live boolean := false;
  now_at timestamptz := statement_timestamp();
  current_shift jsonb; next_shift jsonb; previous_shift jsonb; previous_start timestamptz; totals jsonb;
  location_currency text;
BEGIN
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id, NULL);
  IF NOT FOUND OR context.membership_id IS NULL THEN
    RAISE EXCEPTION 'shift status is not authorized' USING ERRCODE = '42501';
  END IF;
  SELECT l.currency INTO location_currency FROM bm.locations l
   WHERE l.tenant_id = context.tenant_id AND l.id = requested_location_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'location not found' USING ERRCODE = 'BM404'; END IF;
  SELECT a.shift_only, a.grace_minutes INTO access FROM bm.location_shift_access a
   WHERE a.tenant_id = context.tenant_id AND a.location_id = requested_location_id;
  employee := context.membership_role = 'employee' AND context.support_grant_id IS NULL;
  IF NOT employee THEN
    RETURN jsonb_build_object('location_id', requested_location_id,
      'shift_only', COALESCE(access.shift_only, false), 'grace_minutes', COALESCE(access.grace_minutes, 60),
      'applies_to_me', false, 'live', NULL, 'locked', false, 'now', bm.operations_utc_text(now_at),
      'current_shift', NULL, 'next_shift', NULL, 'previous_shift', NULL, 'previous_totals', NULL);
  END IF;

  live := COALESCE((bm.evaluate_live_subject_fact_at(context.tenant_id, context.membership_id,
    requested_location_id, 'create', ARRAY['operations.*']::text[], now_at)->>'allowed')::boolean, false);

  WITH mine AS (
    SELECT assignment.id, assignment.resolved_start_at AS starts_at, assignment.resolved_end_at AS ends_at,
           assignment.resolved_start_at - bm.effective_shift_grace_seconds(assignment.tenant_id, assignment.location_id,
             assignment.resolved_end_at, assignment.grace_before_seconds) * interval '1 second' AS opens_at,
           assignment.resolved_end_at + bm.effective_shift_grace_seconds(assignment.tenant_id, assignment.location_id,
             assignment.resolved_end_at, assignment.grace_after_seconds) * interval '1 second' AS closes_at
      FROM bm.shift_assignments AS assignment
      JOIN bm.employee_location_assignments AS employee_location
        ON employee_location.tenant_id = assignment.tenant_id
       AND employee_location.location_id = assignment.location_id
       AND employee_location.id = assignment.employee_location_assignment_id
       AND employee_location.employee_membership_id = context.membership_id
       AND employee_location.status = 'active'
      JOIN bm.schedule_versions AS schedule
        ON schedule.tenant_id = assignment.tenant_id AND schedule.location_id = assignment.location_id
       AND schedule.id = assignment.schedule_version_id AND schedule.status = 'published'
     WHERE assignment.tenant_id = context.tenant_id AND assignment.location_id = requested_location_id
       AND assignment.state = 'published'
       AND assignment.resolved_end_at > now_at - interval '14 days'
       AND assignment.resolved_start_at < now_at + interval '14 days'
  ), shaped AS (
    SELECT mine.*, jsonb_build_object('id', mine.id, 'starts_at', bm.operations_utc_text(mine.starts_at),
      'ends_at', bm.operations_utc_text(mine.ends_at), 'opens_at', bm.operations_utc_text(mine.opens_at),
      'closes_at', bm.operations_utc_text(mine.closes_at)) AS item
      FROM mine
  )
  SELECT (SELECT item FROM shaped WHERE opens_at <= now_at AND now_at < closes_at ORDER BY starts_at, id LIMIT 1),
         (SELECT item FROM shaped WHERE opens_at > now_at ORDER BY opens_at, id LIMIT 1),
         (SELECT item FROM shaped WHERE closes_at <= now_at ORDER BY ends_at DESC, id LIMIT 1),
         (SELECT starts_at FROM shaped WHERE closes_at <= now_at ORDER BY ends_at DESC, id LIMIT 1)
    INTO current_shift, next_shift, previous_shift, previous_start;

  IF previous_start IS NOT NULL THEN
    WITH own AS (
      SELECT record.kind, COALESCE(drop_row.amount_minor_units, payout_row.amount_minor_units) AS amount
        FROM bm.operation_records AS record
        LEFT JOIN bm.safe_drop_revisions AS drop_row
          ON record.kind = 'safe_drop' AND drop_row.tenant_id = record.tenant_id
         AND drop_row.operation_revision_id = record.current_revision_id
        LEFT JOIN bm.payout_revisions AS payout_row
          ON record.kind = 'payout' AND payout_row.tenant_id = record.tenant_id
         AND payout_row.operation_revision_id = record.current_revision_id
       WHERE record.tenant_id = context.tenant_id AND record.location_id = requested_location_id
         AND record.kind IN ('safe_drop', 'payout') AND record.current_state = 'active'
         AND record.original_author_kind = 'tenant_membership' AND record.original_author_id = context.membership_id
         AND COALESCE(drop_row.occurred_at, payout_row.occurred_at) >= previous_start
    )
    SELECT jsonb_build_object('since', bm.operations_utc_text(previous_start), 'currency', location_currency,
      'safe_drops', jsonb_build_object('count', count(*) FILTER (WHERE kind = 'safe_drop'),
        'total_minor_units', COALESCE(sum(amount) FILTER (WHERE kind = 'safe_drop'), 0)::text),
      'payouts', jsonb_build_object('count', count(*) FILTER (WHERE kind = 'payout'),
        'total_minor_units', COALESCE(sum(amount) FILTER (WHERE kind = 'payout'), 0)::text))
      INTO totals FROM own;
  END IF;

  RETURN jsonb_build_object('location_id', requested_location_id,
    'shift_only', COALESCE(access.shift_only, false), 'grace_minutes', COALESCE(access.grace_minutes, 60),
    'applies_to_me', true, 'live', live, 'locked', COALESCE(access.shift_only, false) AND NOT live,
    'now', bm.operations_utc_text(now_at),
    'current_shift', current_shift, 'next_shift', next_shift, 'previous_shift', previous_shift,
    'previous_totals', totals);
END $function$;
ALTER FUNCTION bm.get_my_shift_status(uuid, uuid) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.get_my_shift_status(uuid, uuid) FROM PUBLIC, bm_worker;
GRANT EXECUTE ON FUNCTION bm.get_my_shift_status(uuid, uuid) TO bm_app;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
