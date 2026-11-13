-- Station fixes G (owner, 13 Nov 2026): the calendar is the only place shifts are planned. Published shifts that are
-- not in a calendar spot (made by the retired template builder or a duplicate work record) stay live forever, because
-- every calendar publish carries existing shifts forward. They caused "Double-booking found" on spots that look empty.
--  1. bm.list_shifts_outside_calendar: the owner sees every live or upcoming shift that is not in a calendar spot.
--  2. bm.remove_shifts_outside_calendar: the owner removes the chosen ones. A shift that has started or has saved
--     time / reports / entries is kept (skipped) and reported back. Removed shifts stay in the history.
--  3. bm.list_calendar returns the person's name for published spots and outside shifts, so a spot whose work record
--     has ended shows the name instead of "Employee 6ad5dd03".
-- Append-only: list_calendar is patched in place.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE FUNCTION bm.record_person_name(p_tenant uuid, p_record uuid) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT u.name FROM bm.employee_location_assignments e
    JOIN bm.tenant_memberships m ON m.tenant_id = e.tenant_id AND m.id = e.employee_membership_id
    JOIN bm_auth.users u ON u.id = m.user_id
   WHERE e.tenant_id = p_tenant AND e.id = p_record;
$function$;
ALTER FUNCTION bm.record_person_name(uuid, uuid) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.record_person_name(uuid, uuid) FROM PUBLIC, bm_app, bm_worker;

CREATE FUNCTION bm.list_shifts_outside_calendar(requested_session_id uuid, requested_location_id uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE context record; v_items jsonb;
BEGIN
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id, NULL);
  IF NOT FOUND OR context.membership_id IS NULL OR context.support_grant_id IS NOT NULL OR
     context.membership_role NOT IN ('primary_owner', 'partner') THEN
    RAISE EXCEPTION 'not authorized' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM bm.locations l WHERE l.tenant_id = context.tenant_id AND l.id = requested_location_id) THEN
    RAISE EXCEPTION 'location not found' USING ERRCODE = 'BM404';
  END IF;
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'assignment_id', a.id,
           'employee_location_assignment_id', a.employee_location_assignment_id,
           'person', bm.record_person_name(a.tenant_id, a.employee_location_assignment_id),
           'record_active', e.status = 'active',
           'local_start', a.local_start_at, 'local_end', a.local_end_at,
           'started', a.resolved_start_at <= transaction_timestamp(),
           'has_records', bm.shift_has_records(a.tenant_id, a.id),
           'removable', a.resolved_start_at > transaction_timestamp() AND NOT bm.shift_has_records(a.tenant_id, a.id)
         ) ORDER BY a.resolved_start_at, a.id), '[]'::jsonb)
    INTO v_items
    FROM bm.shift_assignments a
    JOIN bm.schedule_versions sv ON sv.tenant_id = a.tenant_id AND sv.location_id = a.location_id
     AND sv.id = a.schedule_version_id AND sv.status = 'published'
    JOIN bm.employee_location_assignments e ON e.tenant_id = a.tenant_id AND e.id = a.employee_location_assignment_id
   WHERE a.tenant_id = context.tenant_id AND a.location_id = requested_location_id AND a.state = 'published'
     AND a.resolved_end_at > transaction_timestamp()
     AND NOT EXISTS (SELECT 1 FROM bm.calendar_slot_assignments c WHERE c.tenant_id = a.tenant_id AND c.assignment_id = a.id);
  RETURN jsonb_build_object('items', v_items);
END $function$;
ALTER FUNCTION bm.list_shifts_outside_calendar(uuid, uuid) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.list_shifts_outside_calendar(uuid, uuid) FROM PUBLIC, bm_worker;
GRANT EXECUTE ON FUNCTION bm.list_shifts_outside_calendar(uuid, uuid) TO bm_app;

CREATE FUNCTION bm.remove_shifts_outside_calendar(
  requested_session_id uuid, requested_location_id uuid, requested_assignment_ids uuid[], command_key text
) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE context record; command_state record; s record; v_removed integer := 0; v_kept integer := 0; v_result jsonb;
BEGIN
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id, NULL);
  IF NOT FOUND OR context.membership_id IS NULL OR context.support_grant_id IS NOT NULL OR
     context.membership_role NOT IN ('primary_owner', 'partner') THEN
    RAISE EXCEPTION 'not authorized' USING ERRCODE = '42501';
  END IF;
  IF requested_assignment_ids IS NULL OR cardinality(requested_assignment_ids) = 0 OR cardinality(requested_assignment_ids) > 500 THEN
    RAISE EXCEPTION 'invalid request' USING ERRCODE = 'BM422';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(context.tenant_id::text || ':' || requested_location_id::text, 119119));
  SELECT * INTO command_state FROM bm.reserve_schedule_command(context.tenant_id, context.actor_id,
    'schedule.outside_calendar.remove', command_key,
    jsonb_build_object('locationId', requested_location_id, 'assignmentIds', to_jsonb(requested_assignment_ids)));
  IF command_state.replayed THEN RETURN command_state.stored_response; END IF;

  FOR s IN
    SELECT a.id, a.resolved_start_at
      FROM bm.shift_assignments a
      JOIN bm.schedule_versions sv ON sv.tenant_id = a.tenant_id AND sv.location_id = a.location_id
       AND sv.id = a.schedule_version_id AND sv.status = 'published'
     WHERE a.tenant_id = context.tenant_id AND a.location_id = requested_location_id AND a.state = 'published'
       AND a.id = ANY(requested_assignment_ids)
       AND NOT EXISTS (SELECT 1 FROM bm.calendar_slot_assignments c WHERE c.tenant_id = a.tenant_id AND c.assignment_id = a.id)
     ORDER BY a.resolved_start_at
     FOR UPDATE OF a
  LOOP
    IF s.resolved_start_at <= transaction_timestamp() OR bm.shift_has_records(context.tenant_id, s.id) THEN
      v_kept := v_kept + 1;
      CONTINUE;
    END IF;
    UPDATE bm.shift_assignments
       SET state = 'revoked', version = version + 1, revoked_by_actor_id = context.actor_id,
           revoked_at = transaction_timestamp(), updated_at = transaction_timestamp()
     WHERE tenant_id = context.tenant_id AND id = s.id;
    INSERT INTO bm.shift_removals (tenant_id, assignment_id, location_id, removed_by_actor_id, reason)
    VALUES (context.tenant_id, s.id, requested_location_id, context.actor_id, 'Shift outside the calendar removed');
    v_removed := v_removed + 1;
  END LOOP;
  v_result := jsonb_build_object('status', 'done', 'removed_shifts', v_removed, 'kept_shifts', v_kept);
  PERFORM bm.complete_schedule_command(context.tenant_id, context.actor_id, 'schedule.outside_calendar.remove', command_key, v_result);
  RETURN v_result;
END $function$;
ALTER FUNCTION bm.remove_shifts_outside_calendar(uuid, uuid, uuid[], text) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.remove_shifts_outside_calendar(uuid, uuid, uuid[], text) FROM PUBLIC, bm_worker;
GRANT EXECUTE ON FUNCTION bm.remove_shifts_outside_calendar(uuid, uuid, uuid[], text) TO bm_app;

DO $patch$
DECLARE patched text; pair text[];
BEGIN
  patched := pg_get_functiondef('bm.list_calendar(uuid,uuid,date,date)'::regprocedure);
  FOREACH pair SLICE 1 IN ARRAY ARRAY[
    ARRAY['''employee_location_assignment_id'', v_pub.relation, ''overlap_approved'', v_pub.overlap)',
          '''employee_location_assignment_id'', v_pub.relation, ''overlap_approved'', v_pub.overlap, ''person'', bm.record_person_name(context.tenant_id, v_pub.relation))'],
    ARRAY['''local_start'', a.local_start_at, ''local_end'', a.local_end_at)',
          '''local_start'', a.local_start_at, ''local_end'', a.local_end_at, ''person'', bm.record_person_name(a.tenant_id, a.employee_location_assignment_id))']] LOOP
    IF (length(patched) - length(replace(patched, pair[1], ''))) / length(pair[1]) <> 1 THEN
      RAISE EXCEPTION 'Unexpected list_calendar definition: %', pair[1];
    END IF;
    patched := replace(patched, pair[1], pair[2]);
  END LOOP;
  EXECUTE patched;
END $patch$;
ALTER FUNCTION bm.list_calendar(uuid, uuid, date, date) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.list_calendar(uuid, uuid, date, date) FROM PUBLIC, bm_worker;
GRANT EXECUTE ON FUNCTION bm.list_calendar(uuid, uuid, date, date) TO bm_app;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
