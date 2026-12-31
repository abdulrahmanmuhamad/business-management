-- Drafts that can never be published no longer stop the schedule (owner, 30 Dec 2026).
--
--   Liberty could not publish. Three November days were drafted for one person and never published; the person was then
--   revoked and the days passed. "Publish all" sends every draft of the location and one refusal stops them all, so
--   those three stopped every later publish. A day that has passed is locked on the calendar, so they could not be
--   discarded there either. Migration 270 took a leaving person's published shifts away, but not their drafts.
--
--   A draft is stuck when its shift has started or passed, when that day no longer has the shift, or when it places
--   someone who is not active at the location on that day. Now:
--   * "Publish all" leaves stuck drafts out, publishes the rest, and drops the stuck ones ("dropped" in the reply).
--   * The calendar neither counts nor shows them, so the spot reads as open.
--   * When someone leaves a location, their drafts there leave with them.
--   * Stuck drafts already stored are dropped once, below.
--   Every drop is recorded with its day, spot and person. A drop never puts anyone on, or takes anyone off, the live
--   schedule. Spots chosen one by one ("Publish day", "Publish now") are checked and refused exactly as before.
-- Append-only: publish_calendar and list_calendar are patched in place.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE FUNCTION bm.calendar_draft_stuck(d bm.calendar_drafts) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT NOT EXISTS (
           SELECT 1 FROM bm.locations l
             CROSS JOIN LATERAL jsonb_array_elements(bm.calendar_day_shifts(d.tenant_id, d.location_id, d.local_date)) AS t(e)
            WHERE l.tenant_id = d.tenant_id AND l.id = d.location_id AND (t.e->>'position')::smallint = d.position
              AND ((d.local_date + (t.e->>'start')::time) AT TIME ZONE l.timezone) > transaction_timestamp())
      OR (d.action = 'assign'
          AND NOT bm.calendar_person_available(d.tenant_id, d.location_id, d.employee_location_assignment_id, d.local_date))
$function$;
ALTER FUNCTION bm.calendar_draft_stuck(bm.calendar_drafts) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.calendar_draft_stuck(bm.calendar_drafts) FROM PUBLIC, bm_app, bm_worker;

-- Drops the stuck drafts of a location, or, with p_record, every draft that places that person. Callers hold the calendar lock.
CREATE FUNCTION bm.drop_calendar_drafts(p_tenant uuid, p_location uuid, p_record uuid, p_actor uuid, p_reason text) RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE v_actor uuid := p_actor; v_drafts jsonb;
BEGIN
  IF v_actor IS NULL THEN
    SELECT m.user_id INTO v_actor FROM bm.tenant_memberships m
     WHERE m.tenant_id = p_tenant AND m.role = 'primary_owner' ORDER BY m.protected_primary DESC, m.id LIMIT 1;
  END IF;
  -- Without anyone to record it under, nothing is dropped; publishing leaves stuck drafts out either way.
  IF v_actor IS NULL THEN RETURN 0; END IF;
  WITH gone AS (
    DELETE FROM bm.calendar_drafts d
     WHERE d.tenant_id = p_tenant AND d.location_id = p_location
       AND CASE WHEN p_record IS NULL THEN bm.calendar_draft_stuck(d) ELSE d.employee_location_assignment_id = p_record END
    RETURNING d.local_date, d.position, d.spot, d.action, d.employee_location_assignment_id)
  SELECT jsonb_agg(jsonb_build_object('date', g.local_date, 'position', g.position, 'spot', g.spot, 'action', g.action,
           'employee_location_assignment_id', g.employee_location_assignment_id) ORDER BY g.local_date, g.position, g.spot)
    INTO v_drafts FROM gone g;
  IF v_drafts IS NULL THEN RETURN 0; END IF;
  INSERT INTO bm.audit_events (tenant_id, id, location_id, actor_id, action, record_type, record_id, record_version, details)
  VALUES (p_tenant, gen_random_uuid(), p_location, v_actor, 'schedule.calendar_drafts.dropped', 'location', p_location, 1,
          jsonb_build_object('actor_kind', CASE WHEN p_actor IS NULL THEN 'system' ELSE 'user' END, 'reason', p_reason,
                             'count', jsonb_array_length(v_drafts), 'drafts', v_drafts));
  RETURN jsonb_array_length(v_drafts);
END $function$;
ALTER FUNCTION bm.drop_calendar_drafts(uuid, uuid, uuid, uuid, text) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.drop_calendar_drafts(uuid, uuid, uuid, uuid, text) FROM PUBLIC, bm_app, bm_worker;

-- 270's trigger, with one addition: the drafts go too.
CREATE OR REPLACE FUNCTION bm.location_record_left_schedule() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE v_actor uuid;
BEGIN
  -- The same lock as Remove shift and the calendar publish, so they never cross.
  PERFORM pg_advisory_xact_lock(hashtextextended(NEW.tenant_id::text || ':' || NEW.location_id::text, 119119));
  PERFORM bm.remove_future_shifts_of_record(NEW.tenant_id, NEW.id, 'Removed automatically: this person is no longer active here.');
  BEGIN
    v_actor := NULLIF(current_setting('app.actor_id', true), '')::uuid;
  EXCEPTION WHEN invalid_text_representation THEN v_actor := NULL;
  END;
  PERFORM bm.drop_calendar_drafts(NEW.tenant_id, NEW.location_id, NEW.id, v_actor, 'person_not_active');
  RETURN NULL;
END $function$;

DO $patch$
DECLARE body text; spec text[]; item record;
BEGIN
  FOR item IN SELECT * FROM (VALUES
    ('bm.publish_calendar(uuid,uuid,jsonb,boolean,text)', ARRAY[
      ['v_relation uuid; v_date date;', 'v_dropped integer := 0; v_relation uuid; v_date date;'],
      ['WHERE dr.tenant_id = context.tenant_id AND dr.location_id = requested_location_id;
  ELSE',
       'WHERE dr.tenant_id = context.tenant_id AND dr.location_id = requested_location_id AND NOT bm.calendar_draft_stuck(dr);
  ELSE'],
      ['  -- One new schedule version; the current one is superseded below.',
       '  -- "Publish all" clears away the drafts it left out because they can never be published.
  IF requested_items IS NULL THEN
    v_dropped := bm.drop_calendar_drafts(context.tenant_id, requested_location_id, NULL, context.actor_id, ''cannot_be_published'');
  END IF;

  -- One new schedule version; the current one is superseded below.'],
      ['''carried'', v_carried, ''assignment_ids'', to_jsonb(v_assigned));',
       '''carried'', v_carried, ''dropped'', v_dropped, ''assignment_ids'', to_jsonb(v_assigned));']]),
    ('bm.list_calendar(uuid,uuid,date,date)', ARRAY[
      ['AND d.position = (v_shift->>''position'')::smallint AND d.spot = v_spot;',
       'AND d.position = (v_shift->>''position'')::smallint AND d.spot = v_spot AND NOT bm.calendar_draft_stuck(d);'],
      ['FROM bm.calendar_drafts d WHERE d.tenant_id = context.tenant_id AND d.location_id = requested_location_id;',
       'FROM bm.calendar_drafts d WHERE d.tenant_id = context.tenant_id AND d.location_id = requested_location_id AND NOT bm.calendar_draft_stuck(d);']])
  ) AS v(sig, specs) LOOP
    body := pg_get_functiondef(item.sig::regprocedure);
    FOREACH spec SLICE 1 IN ARRAY item.specs LOOP
      IF (length(body) - length(replace(body, spec[1], ''))) / length(spec[1]) <> 1 THEN
        RAISE EXCEPTION 'Unexpected % definition: %', item.sig, spec[1];
      END IF;
      body := replace(body, spec[1], spec[2]);
    END LOOP;
    EXECUTE body;
  END LOOP;
END $patch$;

-- Stuck drafts already stored, in every location.
SELECT bm.drop_calendar_drafts(x.tenant_id, x.location_id, NULL, NULL, 'cannot_be_published')
  FROM (SELECT DISTINCT d.tenant_id, d.location_id FROM bm.calendar_drafts d) x;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
