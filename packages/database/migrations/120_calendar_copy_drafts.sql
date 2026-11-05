-- Phase 3 step 4 (D-45): bulk copy for the shift calendar.
--  * bm.copy_calendar_drafts: copies who works each date / shift / spot in a source range (published people,
--    changed by any drafts there) into DRAFTS on later dates. "Copy last week" is one week copied once;
--    "Fill month" is one week repeated. Nothing goes live until it is published.
--  * It never overwrites: a target spot that already has a published person or a draft is left alone.
--  * It skips, and counts, anything that cannot be drafted: a day without that shift, a shift that has
--    started, a spot above the people needed that day, or a person not at the location that day.
-- Append-only: earlier migrations are untouched.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE FUNCTION bm.copy_calendar_drafts(
  requested_session_id uuid, requested_location_id uuid, requested_source_from date, requested_source_days integer,
  requested_target_from date, requested_repeat integer
) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE
  context record; v_k integer; v_i integer; v_n integer; v_src date; v_dst date; v_shift jsonb; v_position smallint; v_spot smallint;
  v_slot jsonb; v_relation uuid; v_draft record; v_live uuid; v_copied integer := 0; v_kept integer := 0; v_skipped integer := 0;
BEGIN
  IF requested_source_from IS NULL OR requested_target_from IS NULL OR requested_source_days IS NULL OR requested_repeat IS NULL OR
     requested_source_days NOT BETWEEN 1 AND 14 OR requested_repeat NOT BETWEEN 1 AND 13 OR
     requested_source_days * requested_repeat > 92 OR requested_target_from < requested_source_from + requested_source_days THEN
    RAISE EXCEPTION 'invalid calendar copy' USING ERRCODE = 'BM422';
  END IF;
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id, NULL);
  IF NOT FOUND OR context.membership_id IS NULL OR context.support_grant_id IS NOT NULL OR NOT bm.schedule_action_authorized(
       context.tenant_id, context.actor_id, context.membership_id, NULL, requested_location_id, 'create', true) THEN
    RAISE EXCEPTION 'calendar is not authorized' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM bm.locations l WHERE l.tenant_id = context.tenant_id AND l.id = requested_location_id) THEN
    RAISE EXCEPTION 'location not found' USING ERRCODE = 'BM404';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(context.tenant_id::text || ':' || requested_location_id::text, 119119));
  FOR v_k IN 0..requested_repeat - 1 LOOP
    FOR v_i IN 0..requested_source_days - 1 LOOP
      v_src := requested_source_from + v_i;
      v_dst := requested_target_from + v_k * requested_source_days + v_i;
      FOR v_shift IN SELECT t.e FROM jsonb_array_elements(bm.calendar_day_shifts(context.tenant_id, requested_location_id, v_src)) AS t(e) LOOP
        v_position := (v_shift->>'position')::smallint;
        FOR v_n IN 1..(v_shift->>'staff_needed')::integer + 5 LOOP
          v_spot := v_n::smallint;
          -- who works the source spot: a draft wins, otherwise the live person
          v_relation := NULL;
          SELECT d.action, d.employee_location_assignment_id AS relation INTO v_draft FROM bm.calendar_drafts d
           WHERE d.tenant_id = context.tenant_id AND d.location_id = requested_location_id AND d.local_date = v_src
             AND d.position = v_position AND d.spot = v_spot;
          IF FOUND THEN
            IF v_draft.action = 'assign' THEN v_relation := v_draft.relation; END IF;
          ELSE
            SELECT a.employee_location_assignment_id INTO v_relation FROM bm.shift_assignments a
             WHERE a.tenant_id = context.tenant_id
               AND a.id = bm.calendar_live_occupant(context.tenant_id, requested_location_id, v_src, v_position, v_spot);
          END IF;
          CONTINUE WHEN v_relation IS NULL;
          BEGIN
            v_slot := bm.calendar_slot(context.tenant_id, requested_location_id, v_dst, v_position);
          EXCEPTION WHEN SQLSTATE 'BM422' THEN
            v_slot := NULL;
          END;
          IF v_slot IS NULL OR (v_slot->>'resolved_start')::timestamptz <= transaction_timestamp() OR
             v_spot > (v_slot->>'staff_needed')::integer OR
             NOT bm.calendar_person_available(context.tenant_id, requested_location_id, v_relation, v_dst) THEN
            v_skipped := v_skipped + 1; CONTINUE;
          END IF;
          v_live := bm.calendar_live_occupant(context.tenant_id, requested_location_id, v_dst, v_position, v_spot);
          IF v_live IS NOT NULL OR EXISTS (SELECT 1 FROM bm.calendar_drafts d WHERE d.tenant_id = context.tenant_id
               AND d.location_id = requested_location_id AND d.local_date = v_dst AND d.position = v_position AND d.spot = v_spot) THEN
            v_kept := v_kept + 1; CONTINUE;
          END IF;
          INSERT INTO bm.calendar_drafts (tenant_id, location_id, local_date, position, spot, action, employee_location_assignment_id, updated_by_actor_id)
          VALUES (context.tenant_id, requested_location_id, v_dst, v_position, v_spot, 'assign', v_relation, context.actor_id);
          v_copied := v_copied + 1;
        END LOOP;
      END LOOP;
    END LOOP;
  END LOOP;
  IF v_copied > 0 THEN
    INSERT INTO bm.audit_events (tenant_id, id, location_id, actor_id, action, record_type, record_id, record_version, details)
    VALUES (context.tenant_id, gen_random_uuid(), requested_location_id, context.actor_id,
            'schedule.calendar_drafts.copied', 'location', requested_location_id, 1,
            jsonb_build_object('actor_kind', 'user', 'source_from', requested_source_from, 'source_days', requested_source_days,
                               'target_from', requested_target_from, 'repeat', requested_repeat, 'copied', v_copied,
                               'kept', v_kept, 'skipped', v_skipped));
  END IF;
  RETURN jsonb_build_object('copied', v_copied, 'kept_existing', v_kept, 'skipped', v_skipped);
END $function$;

ALTER FUNCTION bm.copy_calendar_drafts(uuid,uuid,date,integer,date,integer) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.copy_calendar_drafts(uuid,uuid,date,integer,date,integer) FROM PUBLIC, bm_worker;
GRANT EXECUTE ON FUNCTION bm.copy_calendar_drafts(uuid,uuid,date,integer,date,integer) TO bm_app;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
