-- Station fixes F (owner, 12 Nov 2026): leftovers of an ended duplicate work record must not block or clutter the schedule.
-- After "End this record" a shift that was kept (it has saved work) or that is already in the past still belongs to the
-- ended record. It must not (1) make every later publish fail with "already has a shift ... that overlaps",
-- (2) show up as a second row for the same person in Team week, or (3) show as "other published shift" in the calendar.
-- A shift is hidden / ignored ONLY when its record is ended AND the same person still has an active record at that
-- location (so a person who really left keeps their history). Saved time and pay history are untouched.
-- Append-only: older functions are patched in place.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE FUNCTION bm.is_ended_duplicate_record(p_tenant uuid, p_location uuid, p_record uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT EXISTS (
    SELECT 1 FROM bm.employee_location_assignments e
      JOIN bm.employee_location_assignments o
        ON o.tenant_id = e.tenant_id AND o.location_id = e.location_id
       AND o.employee_membership_id = e.employee_membership_id AND o.status = 'active' AND o.id <> e.id
     WHERE e.tenant_id = p_tenant AND e.location_id = p_location AND e.id = p_record AND e.status <> 'active');
$function$;
ALTER FUNCTION bm.is_ended_duplicate_record(uuid, uuid, uuid) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.is_ended_duplicate_record(uuid, uuid, uuid) FROM PUBLIC, bm_app, bm_worker;

DO $patch$
DECLARE original text; patched text; sig regprocedure; pair text[]; pairs text[][];
BEGIN
  -- (1) overlap check: ignore shifts of an ended duplicate record
  sig := 'bm.check_shift_overlap(uuid,uuid)'::regprocedure;
  patched := pg_get_functiondef(sig);
  FOREACH pair SLICE 1 IN ARRAY ARRAY[
    ARRAY['AND a.resolved_end_at > transaction_timestamp();',
          'AND a.resolved_end_at > transaction_timestamp() AND NOT bm.is_ended_duplicate_record(a.tenant_id, a.location_id, a.employee_location_assignment_id);'],
    ARRAY['AND e.employee_membership_id = mine.membership',
          'AND e.employee_membership_id = mine.membership AND NOT bm.is_ended_duplicate_record(a.tenant_id, a.location_id, a.employee_location_assignment_id)']] LOOP
    IF (length(patched) - length(replace(patched, pair[1], ''))) / length(pair[1]) <> 1 THEN
      RAISE EXCEPTION 'Unexpected check_shift_overlap definition: %', pair[1];
    END IF;
    patched := replace(patched, pair[1], pair[2]);
  END LOOP;
  EXECUTE patched;

  -- (2) Team week list
  sig := 'bm.page_current_published_schedule_assignments(uuid,uuid,uuid,uuid,integer,uuid,integer)'::regprocedure;
  patched := pg_get_functiondef(sig);
  FOREACH pair SLICE 1 IN ARRAY ARRAY[
    ARRAY['AND assignment.state = ''published''
       AND (requested_after_id IS NULL',
          'AND assignment.state = ''published''
       AND NOT bm.is_ended_duplicate_record(assignment.tenant_id, assignment.location_id, assignment.employee_location_assignment_id)
       AND (requested_after_id IS NULL']] LOOP
    IF (length(patched) - length(replace(patched, pair[1], ''))) / length(pair[1]) <> 1 THEN
      RAISE EXCEPTION 'Unexpected team week definition';
    END IF;
    patched := replace(patched, pair[1], pair[2]);
  END LOOP;
  EXECUTE patched;

  -- (3) calendar "other published shift"
  sig := 'bm.list_calendar(uuid,uuid,date,date)'::regprocedure;
  patched := pg_get_functiondef(sig);
  FOREACH pair SLICE 1 IN ARRAY ARRAY[
    ARRAY['AND a.local_assignment_date = v_day
       AND NOT EXISTS (SELECT 1 FROM bm.calendar_slot_assignments c',
          'AND a.local_assignment_date = v_day
       AND NOT bm.is_ended_duplicate_record(a.tenant_id, a.location_id, a.employee_location_assignment_id)
       AND NOT EXISTS (SELECT 1 FROM bm.calendar_slot_assignments c']] LOOP
    IF (length(patched) - length(replace(patched, pair[1], ''))) / length(pair[1]) <> 1 THEN
      RAISE EXCEPTION 'Unexpected list_calendar definition';
    END IF;
    patched := replace(patched, pair[1], pair[2]);
  END LOOP;
  EXECUTE patched;
END $patch$;

ALTER FUNCTION bm.check_shift_overlap(uuid, uuid) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.check_shift_overlap(uuid, uuid) FROM PUBLIC, bm_app, bm_worker;
ALTER FUNCTION bm.page_current_published_schedule_assignments(uuid, uuid, uuid, uuid, integer, uuid, integer) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.page_current_published_schedule_assignments(uuid, uuid, uuid, uuid, integer, uuid, integer) FROM PUBLIC, bm_worker;
GRANT EXECUTE ON FUNCTION bm.page_current_published_schedule_assignments(uuid, uuid, uuid, uuid, integer, uuid, integer) TO bm_app;
ALTER FUNCTION bm.list_calendar(uuid, uuid, date, date) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.list_calendar(uuid, uuid, date, date) FROM PUBLIC, bm_worker;
GRANT EXECUTE ON FUNCTION bm.list_calendar(uuid, uuid, date, date) TO bm_app;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
