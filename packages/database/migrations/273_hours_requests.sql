-- Hours › Requests: every extra-time request with who, where, which day, what is already clocked and who decided
-- (owner, 18 Dec 2026).
--
--   The old Review Queue showed "Unscheduled work", two times and a bare "pending" or "approved": no name, no place,
--   and nothing about the time already recorded, so approving a request that overlaps clock time failed with a
--   message. bm.hours_requests answers the Requests tab in one read, for the owner, partners and managers who can see
--   Hours at a location (the same checks as bm.hours_team_week):
--   * waiting requests, and those decided since the given date (approved or declined), newest first, at most 200;
--   * each with the person's name, the location, its time zone, the asked range and reason, and `recorded`: the
--     person's active time records (same record group) that overlap the asked range, so the app shows what is
--     already clocked and offers to approve only the part that is new;
--   * who decided and when, and `can_decide` (operations approve at that location, as bm.review_unscheduled_work).
-- Read only. Append-only.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE FUNCTION bm.hours_requests(session_id uuid, requested_location uuid, decided_since date)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE c record; l record; seen jsonb := '[]'::jsonb; places uuid[] := ARRAY[]::uuid[]; deciders uuid[] := ARRAY[]::uuid[]; result jsonb;
BEGIN
  IF decided_since IS NULL THEN RAISE EXCEPTION 'decided_since is required' USING ERRCODE = 'BM422'; END IF;
  SELECT * INTO c FROM bm.resolve_schedule_session(session_id, NULL);
  IF NOT FOUND OR c.support_grant_id IS NOT NULL OR c.membership_id IS NULL OR
     c.membership_role NOT IN ('primary_owner', 'partner', 'manager') THEN
    RAISE EXCEPTION 'hours requests unavailable' USING ERRCODE = 'BM404';
  END IF;
  FOR l IN SELECT x.id, x.name, x.timezone FROM bm.locations x
            WHERE x.tenant_id = c.tenant_id AND bm.location_active_at(c.tenant_id, x.id, statement_timestamp())
              AND (requested_location IS NULL OR x.id = requested_location)
            ORDER BY lower(x.name), x.id LOOP
    CONTINUE WHEN COALESCE((bm.resolve_operations_authority(c.tenant_id, c.actor_id, c.membership_id, c.membership_role, NULL,
      l.id, 'view', ARRAY['operations.*']::text[], false, statement_timestamp())->>'allowed')::boolean, false) IS NOT TRUE;
    CONTINUE WHEN NOT bm.schedule_action_authorized(c.tenant_id, c.actor_id, c.membership_id, NULL, l.id, 'view', false);
    seen := seen || jsonb_build_array(jsonb_build_object('id', l.id, 'name', l.name, 'timezone', l.timezone));
    places := places || l.id;
    IF COALESCE((bm.resolve_operations_authority(c.tenant_id, c.actor_id, c.membership_id, c.membership_role, NULL,
         l.id, 'approve', ARRAY['operations.*']::text[], true, statement_timestamp())->>'allowed')::boolean, false) THEN
      deciders := deciders || l.id;
    END IF;
  END LOOP;
  IF requested_location IS NOT NULL AND jsonb_array_length(seen) = 0 THEN
    RAISE EXCEPTION 'hours requests unavailable' USING ERRCODE = 'BM404';
  END IF;
  SELECT COALESCE(jsonb_agg(item ORDER BY waiting DESC, sort_at DESC, id), '[]'::jsonb) INTO result FROM (
    SELECT w.id, w.current_state = 'pending' AS waiting, COALESCE(v.reviewed_at, w.created_at) AS sort_at,
      jsonb_build_object(
        'id', w.id, 'version', w.current_version, 'state', w.current_state,
        'employee_location_id', w.employee_location_assignment_id, 'person_id', w.subject_membership_id,
        'name', COALESCE(bm.record_person_name(w.tenant_id, w.employee_location_assignment_id), 'Someone'),
        'location_id', w.location_id, 'location_name', place.name, 'timezone', place.timezone,
        'starts_at', bm.operations_utc_text(v.starts_at), 'ends_at', bm.operations_utc_text(v.ends_at),
        'seconds', EXTRACT(EPOCH FROM v.ends_at - v.starts_at)::bigint::text,
        'reason', v.reason, 'created_at', bm.operations_utc_text(w.created_at),
        'reviewed_at', CASE WHEN v.reviewed_at IS NULL THEN NULL ELSE bm.operations_utc_text(v.reviewed_at) END,
        'reviewed_by_name', CASE WHEN v.reviewed_by IS NULL THEN NULL ELSE bm.pnc_user_name(v.reviewed_by) END,
        'reviewed_by_me', v.reviewed_by IS NOT DISTINCT FROM c.actor_id AND v.reviewed_by IS NOT NULL,
        'can_decide', w.current_state = 'pending' AND w.location_id = ANY(deciders),
        'recorded', COALESCE((
          SELECT jsonb_agg(jsonb_build_object('starts_at', bm.operations_utc_text(rv.starts_at), 'ends_at', bm.operations_utc_text(rv.ends_at))
                           ORDER BY rv.starts_at)
            FROM bm.time_logs g
            JOIN bm.time_log_revisions rv ON rv.tenant_id = g.tenant_id AND rv.id = g.current_revision_id AND rv.state = 'active'
           WHERE g.tenant_id = w.tenant_id AND g.current_state = 'active'
             AND g.employee_location_assignment_id = ANY(bm.record_group(w.tenant_id, w.employee_location_assignment_id))
             AND g.id IS DISTINCT FROM w.approved_time_log_id AND g.unscheduled_work_id IS DISTINCT FROM w.id
             AND rv.ends_at IS NOT NULL AND rv.starts_at < v.ends_at AND rv.ends_at > v.starts_at), '[]'::jsonb)) AS item
      FROM bm.unscheduled_work w
      JOIN bm.unscheduled_work_revisions v ON v.tenant_id = w.tenant_id AND v.id = w.current_revision_id
      JOIN bm.locations place ON place.tenant_id = w.tenant_id AND place.id = w.location_id
     WHERE w.tenant_id = c.tenant_id AND w.location_id = ANY(places)
       AND (w.current_state = 'pending' OR (w.current_state IN ('approved', 'rejected') AND v.reviewed_at >= decided_since::timestamptz))
     ORDER BY waiting DESC, sort_at DESC, w.id
     LIMIT 200) picked;
  RETURN jsonb_build_object('as_of', bm.operations_utc_text(statement_timestamp()), 'locations', seen, 'requests', result);
END $function$;
ALTER FUNCTION bm.hours_requests(uuid, uuid, date) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.hours_requests(uuid, uuid, date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bm.hours_requests(uuid, uuid, date) TO bm_app;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
