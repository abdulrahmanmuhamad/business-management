-- Phase 3 step 1 (D-45): the shift pattern behind the shift calendar.
--  * bm.calendar_patterns / bm.calendar_pattern_shifts: per location, effective-dated. A pattern is 1 to 6
--    shifts in a day. Times are in 30-minute steps, each shift lasts at least 1 hour, shifts never overlap,
--    and the time between shifts is Closed. A shift may end after midnight. Each shift says how many people
--    are needed (spots) and which report duties it carries (pos_report, pnc_report).
--  * The pattern in force on a date is the latest one whose effective date is on or before that date.
--    A pattern that has started is history and is never changed; a future one can be replaced.
--  * bm.calendar_day_needs: owner/manager override of the people needed for one shift on one date.
--  * Nothing here changes who is on shift. Step 2 turns calendar drafts into published assignments.
--  * Read: owner, partner, manager and support with the schedule view. Write: schedule create.
-- Append-only: earlier migrations are untouched.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE TABLE bm.calendar_patterns (
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  id uuid NOT NULL,
  effective_from date NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  created_by_actor_id uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, location_id, id),
  UNIQUE (tenant_id, location_id, effective_from),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT
);

CREATE TABLE bm.calendar_pattern_shifts (
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  pattern_id uuid NOT NULL,
  position smallint NOT NULL CHECK (position BETWEEN 1 AND 6),
  label text NOT NULL CHECK (length(btrim(label)) BETWEEN 1 AND 60),
  start_time time NOT NULL,
  end_time time NOT NULL,
  end_day_offset smallint NOT NULL CHECK (end_day_offset IN (0, 1)),
  staff_needed smallint NOT NULL CHECK (staff_needed BETWEEN 1 AND 20),
  duties text[] NOT NULL DEFAULT ARRAY[]::text[],
  PRIMARY KEY (tenant_id, pattern_id, position),
  FOREIGN KEY (tenant_id, location_id, pattern_id)
    REFERENCES bm.calendar_patterns(tenant_id, location_id, id) ON DELETE CASCADE,
  CHECK (extract(minute FROM start_time)::int IN (0, 30) AND extract(second FROM start_time) = 0),
  CHECK (extract(minute FROM end_time)::int IN (0, 30) AND extract(second FROM end_time) = 0),
  CHECK (duties <@ ARRAY['pos_report', 'pnc_report']::text[]),
  CHECK (array_position(duties, NULL) IS NULL)
);

CREATE TABLE bm.calendar_day_needs (
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  local_date date NOT NULL,
  position smallint NOT NULL CHECK (position BETWEEN 1 AND 6),
  staff_needed smallint NOT NULL CHECK (staff_needed BETWEEN 0 AND 20),
  reason text CHECK (reason IS NULL OR length(btrim(reason)) BETWEEN 1 AND 500),
  updated_by_actor_id uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  updated_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, location_id, local_date, position),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT
);

ALTER TABLE bm.calendar_patterns ENABLE ROW LEVEL SECURITY;
ALTER TABLE bm.calendar_patterns FORCE ROW LEVEL SECURITY;
ALTER TABLE bm.calendar_pattern_shifts ENABLE ROW LEVEL SECURITY;
ALTER TABLE bm.calendar_pattern_shifts FORCE ROW LEVEL SECURITY;
ALTER TABLE bm.calendar_day_needs ENABLE ROW LEVEL SECURITY;
ALTER TABLE bm.calendar_day_needs FORCE ROW LEVEL SECURITY;
CREATE POLICY executor ON bm.calendar_patterns TO bm_queue_executor USING (true) WITH CHECK (true);
CREATE POLICY executor ON bm.calendar_pattern_shifts TO bm_queue_executor USING (true) WITH CHECK (true);
CREATE POLICY executor ON bm.calendar_day_needs TO bm_queue_executor USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE, DELETE ON bm.calendar_patterns TO bm_queue_executor;
GRANT SELECT, INSERT, UPDATE, DELETE ON bm.calendar_pattern_shifts TO bm_queue_executor;
GRANT SELECT, INSERT, UPDATE, DELETE ON bm.calendar_day_needs TO bm_queue_executor;
GRANT INSERT ON bm.audit_events TO bm_queue_executor;

-- Checks a requested list of shifts and returns it in the stored shape, ordered by start time.
-- Input per shift: label, start ("HH:MM"), end ("HH:MM"; at or before the start means the next day),
-- staff_needed, duties. Any problem raises BM422 with a plain message.
CREATE FUNCTION bm.calendar_validate_shifts(requested jsonb)
RETURNS jsonb
LANGUAGE plpgsql IMMUTABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE
  item jsonb; rows_out jsonb := '[]'::jsonb;
  s_min integer; e_min integer; prev_end integer; first_start integer; last_end integer;
  ordered record; pos smallint := 0; duty text; duties_out text[]; staff integer; label_text text;
  start_t time; end_t time; offset_day smallint;
BEGIN
  IF requested IS NULL OR jsonb_typeof(requested) <> 'array' OR jsonb_array_length(requested) NOT BETWEEN 1 AND 6 THEN
    RAISE EXCEPTION 'a day has one to six shifts' USING ERRCODE = 'BM422';
  END IF;
  FOR item IN SELECT value FROM jsonb_array_elements(requested) LOOP
    IF jsonb_typeof(item) <> 'object' OR
       item - ARRAY['label','start','end','staff_needed','duties']::text[] <> '{}'::jsonb OR
       NOT (item ?& ARRAY['label','start','end','staff_needed','duties']::text[]) OR
       jsonb_typeof(item->'label') <> 'string' OR jsonb_typeof(item->'start') <> 'string' OR
       jsonb_typeof(item->'end') <> 'string' OR jsonb_typeof(item->'staff_needed') <> 'number' OR
       jsonb_typeof(item->'duties') <> 'array' THEN
      RAISE EXCEPTION 'each shift needs a name, start, end, people needed and duties' USING ERRCODE = 'BM422';
    END IF;
    label_text := btrim(item->>'label');
    IF length(label_text) NOT BETWEEN 1 AND 60 THEN
      RAISE EXCEPTION 'a shift name is 1 to 60 characters' USING ERRCODE = 'BM422';
    END IF;
    IF (item->>'start') !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' OR (item->>'end') !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' THEN
      RAISE EXCEPTION 'shift times use HH:MM' USING ERRCODE = 'BM422';
    END IF;
    start_t := (item->>'start')::time; end_t := (item->>'end')::time;
    s_min := extract(hour FROM start_t)::int * 60 + extract(minute FROM start_t)::int;
    e_min := extract(hour FROM end_t)::int * 60 + extract(minute FROM end_t)::int;
    IF s_min % 30 <> 0 OR e_min % 30 <> 0 THEN
      RAISE EXCEPTION 'shift times move in 30-minute steps' USING ERRCODE = 'BM422';
    END IF;
    IF e_min = s_min THEN
      RAISE EXCEPTION 'a shift cannot start and end at the same time' USING ERRCODE = 'BM422';
    END IF;
    offset_day := CASE WHEN e_min < s_min THEN 1 ELSE 0 END;
    IF (e_min + offset_day * 1440) - s_min < 60 THEN
      RAISE EXCEPTION 'a shift lasts at least 1 hour' USING ERRCODE = 'BM422';
    END IF;
    IF (item->>'staff_needed') !~ '^[0-9]+$' THEN
      RAISE EXCEPTION 'people needed is a whole number' USING ERRCODE = 'BM422';
    END IF;
    staff := (item->>'staff_needed')::int;
    IF staff NOT BETWEEN 1 AND 20 THEN
      RAISE EXCEPTION 'people needed is 1 to 20' USING ERRCODE = 'BM422';
    END IF;
    duties_out := ARRAY[]::text[];
    FOR duty IN SELECT jsonb_array_elements_text(item->'duties') LOOP
      IF duty NOT IN ('pos_report', 'pnc_report') OR duty = ANY(duties_out) THEN
        RAISE EXCEPTION 'duties are pos_report or pnc_report, once each' USING ERRCODE = 'BM422';
      END IF;
      duties_out := duties_out || duty;
    END LOOP;
    rows_out := rows_out || jsonb_build_array(jsonb_build_object(
      'label', label_text, 'start', to_char(start_t, 'HH24:MI'), 'end', to_char(end_t, 'HH24:MI'),
      'end_day_offset', offset_day, 'staff_needed', staff,
      'duties', to_jsonb((SELECT COALESCE(array_agg(d ORDER BY d), ARRAY[]::text[]) FROM unnest(duties_out) AS d)),
      's_min', s_min, 'e_min', e_min + offset_day * 1440));
  END LOOP;
  prev_end := NULL;
  FOR ordered IN
    SELECT e AS entry FROM jsonb_array_elements(rows_out) AS t(e) ORDER BY (e->>'s_min')::int
  LOOP
    pos := pos + 1;
    s_min := (ordered.entry->>'s_min')::int; e_min := (ordered.entry->>'e_min')::int;
    IF prev_end IS NOT NULL AND s_min < prev_end THEN
      RAISE EXCEPTION 'shifts cannot overlap' USING ERRCODE = 'BM422';
    END IF;
    IF pos = 1 THEN first_start := s_min; END IF;
    prev_end := e_min; last_end := e_min;
  END LOOP;
  IF last_end > first_start + 1440 THEN
    RAISE EXCEPTION 'the last shift runs into the first shift of the next day' USING ERRCODE = 'BM422';
  END IF;
  RETURN (SELECT jsonb_agg((x.e - 's_min' - 'e_min') || jsonb_build_object('position', x.rn) ORDER BY x.rn)
            FROM (SELECT t.e, row_number() OVER (ORDER BY (t.e->>'s_min')::int) AS rn
                    FROM jsonb_array_elements(rows_out) AS t(e)) AS x);
END $function$;

-- The shifts that apply on one date, with the people needed after any one-day override.
CREATE FUNCTION bm.calendar_day_shifts(p_tenant uuid, p_location uuid, p_date date)
RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
      'position', s.position, 'label', s.label,
      'start', to_char(s.start_time, 'HH24:MI'), 'end', to_char(s.end_time, 'HH24:MI'),
      'end_day_offset', s.end_day_offset,
      'default_staff_needed', s.staff_needed,
      'staff_needed', COALESCE(n.staff_needed, s.staff_needed),
      'overridden', n.staff_needed IS NOT NULL,
      'override_reason', n.reason,
      'duties', to_jsonb(s.duties)) ORDER BY s.position)
      FROM bm.calendar_pattern_shifts s
      LEFT JOIN bm.calendar_day_needs n
        ON n.tenant_id = s.tenant_id AND n.location_id = s.location_id
       AND n.local_date = p_date AND n.position = s.position
     WHERE s.tenant_id = p_tenant AND s.location_id = p_location
       AND s.pattern_id = (
         SELECT p.id FROM bm.calendar_patterns p
          WHERE p.tenant_id = p_tenant AND p.location_id = p_location AND p.effective_from <= p_date
          ORDER BY p.effective_from DESC LIMIT 1)
  ), '[]'::jsonb)
$function$;

CREATE FUNCTION bm.calendar_view(p_tenant uuid, p_location uuid, p_from date, p_through date, p_can_edit boolean)
RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT jsonb_build_object(
    'location_id', p_location,
    'timezone', (SELECT l.timezone FROM bm.locations l WHERE l.tenant_id = p_tenant AND l.id = p_location),
    'today', (SELECT (transaction_timestamp() AT TIME ZONE l.timezone)::date FROM bm.locations l
               WHERE l.tenant_id = p_tenant AND l.id = p_location),
    'can_edit', p_can_edit,
    'version', COALESCE((SELECT max(p.version) FROM bm.calendar_patterns p
                          WHERE p.tenant_id = p_tenant AND p.location_id = p_location), 0),
    'patterns', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'id', p.id, 'effective_from', p.effective_from, 'version', p.version,
        'shifts', (SELECT jsonb_agg(jsonb_build_object(
            'position', s.position, 'label', s.label,
            'start', to_char(s.start_time, 'HH24:MI'), 'end', to_char(s.end_time, 'HH24:MI'),
            'end_day_offset', s.end_day_offset, 'staff_needed', s.staff_needed, 'duties', to_jsonb(s.duties))
            ORDER BY s.position)
          FROM bm.calendar_pattern_shifts s
         WHERE s.tenant_id = p.tenant_id AND s.pattern_id = p.id)) ORDER BY p.effective_from)
        FROM bm.calendar_patterns p
       WHERE p.tenant_id = p_tenant AND p.location_id = p_location
         AND p.effective_from >= COALESCE((
           SELECT max(q.effective_from) FROM bm.calendar_patterns q
            WHERE q.tenant_id = p_tenant AND q.location_id = p_location AND q.effective_from <= p_from), p_from)
         AND p.effective_from <= p_through), '[]'::jsonb),
    'days', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('local_date', d::date, 'shifts', bm.calendar_day_shifts(p_tenant, p_location, d::date))
                       ORDER BY d)
        FROM generate_series(p_from::timestamp, p_through::timestamp, interval '1 day') AS g(d)), '[]'::jsonb))
$function$;

CREATE FUNCTION bm.get_calendar_pattern(
  requested_session_id uuid, requested_location_id uuid, requested_from date, requested_through date
) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE context record;
BEGIN
  IF requested_from IS NULL OR requested_through IS NULL OR requested_through < requested_from OR
     requested_through - requested_from > 92 THEN
    RAISE EXCEPTION 'invalid calendar range' USING ERRCODE = 'BM422';
  END IF;
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id, NULL);
  IF NOT FOUND OR context.membership_id IS NULL OR NOT bm.schedule_action_authorized(
       context.tenant_id, context.actor_id, context.membership_id, NULL, requested_location_id, 'view', false) THEN
    RAISE EXCEPTION 'calendar is not authorized' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM bm.locations l WHERE l.tenant_id = context.tenant_id AND l.id = requested_location_id) THEN
    RAISE EXCEPTION 'location not found' USING ERRCODE = 'BM404';
  END IF;
  RETURN bm.calendar_view(context.tenant_id, requested_location_id, requested_from, requested_through,
    bm.schedule_action_authorized(context.tenant_id, context.actor_id, context.membership_id, NULL,
                                  requested_location_id, 'create', true));
END $function$;

-- Saves the pattern that starts on a date. A date that has not started yet may be saved again (replaced);
-- a pattern that has started is history. One-day overrides on or after the new date are cleared because
-- shift positions may have changed; the result says how many.
CREATE FUNCTION bm.set_calendar_pattern(
  requested_session_id uuid, requested_location_id uuid, requested_effective_from date,
  requested_shifts jsonb, expected_version integer
) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE
  context record; loc record; local_today date; normalized jsonb; current_version integer;
  existing_id uuid; target_pattern_id uuid; new_version integer; cleared integer; item jsonb;
BEGIN
  IF requested_effective_from IS NULL OR expected_version IS NULL OR expected_version < 0 THEN
    RAISE EXCEPTION 'invalid calendar pattern' USING ERRCODE = 'BM422';
  END IF;
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id, NULL);
  IF NOT FOUND OR context.membership_id IS NULL OR context.support_grant_id IS NOT NULL OR NOT bm.schedule_action_authorized(
       context.tenant_id, context.actor_id, context.membership_id, NULL, requested_location_id, 'create', true) THEN
    RAISE EXCEPTION 'calendar is not authorized' USING ERRCODE = '42501';
  END IF;
  SELECT l.timezone INTO loc FROM bm.locations l WHERE l.tenant_id = context.tenant_id AND l.id = requested_location_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'location not found' USING ERRCODE = 'BM404'; END IF;
  normalized := bm.calendar_validate_shifts(requested_shifts);
  PERFORM pg_advisory_xact_lock(hashtextextended(context.tenant_id::text || ':' || requested_location_id::text, 118118));
  local_today := (transaction_timestamp() AT TIME ZONE loc.timezone)::date;
  IF requested_effective_from < local_today THEN
    RAISE EXCEPTION 'a pattern cannot start in the past' USING ERRCODE = 'BM422';
  END IF;
  SELECT COALESCE(max(p.version), 0) INTO current_version FROM bm.calendar_patterns p
   WHERE p.tenant_id = context.tenant_id AND p.location_id = requested_location_id;
  IF current_version <> expected_version THEN
    RAISE EXCEPTION 'stale calendar pattern' USING ERRCODE = 'BM409', CONSTRAINT = 'calendar_pattern_state_conflict';
  END IF;
  new_version := current_version + 1;
  SELECT p.id INTO existing_id FROM bm.calendar_patterns p
   WHERE p.tenant_id = context.tenant_id AND p.location_id = requested_location_id
     AND p.effective_from = requested_effective_from;
  IF existing_id IS NULL THEN
    target_pattern_id := gen_random_uuid();
    INSERT INTO bm.calendar_patterns (tenant_id, location_id, id, effective_from, version, created_by_actor_id)
    VALUES (context.tenant_id, requested_location_id, target_pattern_id, requested_effective_from, new_version, context.actor_id);
  ELSE
    target_pattern_id := existing_id;
    DELETE FROM bm.calendar_pattern_shifts s WHERE s.tenant_id = context.tenant_id AND s.pattern_id = target_pattern_id;
    UPDATE bm.calendar_patterns SET version = new_version, created_by_actor_id = context.actor_id,
           updated_at = transaction_timestamp()
     WHERE tenant_id = context.tenant_id AND id = target_pattern_id;
  END IF;
  FOR item IN SELECT value FROM jsonb_array_elements(normalized) LOOP
    INSERT INTO bm.calendar_pattern_shifts
      (tenant_id, location_id, pattern_id, position, label, start_time, end_time, end_day_offset, staff_needed, duties)
    VALUES (context.tenant_id, requested_location_id, target_pattern_id, (item->>'position')::smallint, item->>'label',
            (item->>'start')::time, (item->>'end')::time, (item->>'end_day_offset')::smallint,
            (item->>'staff_needed')::smallint,
            COALESCE((SELECT array_agg(d) FROM jsonb_array_elements_text(item->'duties') AS d), ARRAY[]::text[]));
  END LOOP;
  DELETE FROM bm.calendar_day_needs n
   WHERE n.tenant_id = context.tenant_id AND n.location_id = requested_location_id
     AND n.local_date >= requested_effective_from;
  GET DIAGNOSTICS cleared = ROW_COUNT;
  INSERT INTO bm.audit_events (tenant_id, id, location_id, actor_id, action, record_type, record_id, record_version, details)
  VALUES (context.tenant_id, gen_random_uuid(), requested_location_id, context.actor_id,
          'schedule.calendar_pattern.saved', 'calendar_pattern', target_pattern_id, new_version,
          jsonb_build_object('actor_kind', 'user', 'effective_from', requested_effective_from,
                             'shift_count', jsonb_array_length(normalized), 'replaced', existing_id IS NOT NULL,
                             'cleared_day_needs', cleared));
  RETURN jsonb_build_object('pattern_id', target_pattern_id, 'version', new_version,
                            'effective_from', requested_effective_from, 'cleared_day_needs', cleared);
END $function$;

-- Changes the people needed for one shift on one date (null staff_needed puts the pattern value back).
CREATE FUNCTION bm.set_calendar_day_need(
  requested_session_id uuid, requested_location_id uuid, requested_date date, requested_position smallint,
  requested_staff_needed integer, requested_reason text
) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE context record; loc record; local_today date; shifts jsonb; base integer; reason_text text;
BEGIN
  IF requested_date IS NULL OR requested_position IS NULL OR requested_position NOT BETWEEN 1 AND 6 OR
     (requested_staff_needed IS NOT NULL AND requested_staff_needed NOT BETWEEN 0 AND 20) THEN
    RAISE EXCEPTION 'invalid staffing change' USING ERRCODE = 'BM422';
  END IF;
  reason_text := NULLIF(btrim(requested_reason), '');
  IF reason_text IS NOT NULL AND length(reason_text) > 500 THEN
    RAISE EXCEPTION 'invalid staffing change' USING ERRCODE = 'BM422';
  END IF;
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id, NULL);
  IF NOT FOUND OR context.membership_id IS NULL OR context.support_grant_id IS NOT NULL OR NOT bm.schedule_action_authorized(
       context.tenant_id, context.actor_id, context.membership_id, NULL, requested_location_id, 'create', true) THEN
    RAISE EXCEPTION 'calendar is not authorized' USING ERRCODE = '42501';
  END IF;
  SELECT l.timezone INTO loc FROM bm.locations l WHERE l.tenant_id = context.tenant_id AND l.id = requested_location_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'location not found' USING ERRCODE = 'BM404'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(context.tenant_id::text || ':' || requested_location_id::text, 118118));
  local_today := (transaction_timestamp() AT TIME ZONE loc.timezone)::date;
  IF requested_date < local_today THEN
    RAISE EXCEPTION 'past days cannot change' USING ERRCODE = 'BM422';
  END IF;
  shifts := bm.calendar_day_shifts(context.tenant_id, requested_location_id, requested_date);
  SELECT (e->>'default_staff_needed')::int INTO base FROM jsonb_array_elements(shifts) AS t(e)
   WHERE (e->>'position')::smallint = requested_position;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'that day has no such shift' USING ERRCODE = 'BM422';
  END IF;
  IF requested_staff_needed IS NULL OR (requested_staff_needed = base AND reason_text IS NULL) THEN
    DELETE FROM bm.calendar_day_needs WHERE tenant_id = context.tenant_id AND location_id = requested_location_id
       AND local_date = requested_date AND position = requested_position;
  ELSE
    INSERT INTO bm.calendar_day_needs (tenant_id, location_id, local_date, position, staff_needed, reason, updated_by_actor_id)
    VALUES (context.tenant_id, requested_location_id, requested_date, requested_position, requested_staff_needed,
            reason_text, context.actor_id)
    ON CONFLICT (tenant_id, location_id, local_date, position)
    DO UPDATE SET staff_needed = EXCLUDED.staff_needed, reason = EXCLUDED.reason,
                  updated_by_actor_id = EXCLUDED.updated_by_actor_id, updated_at = transaction_timestamp();
  END IF;
  INSERT INTO bm.audit_events (tenant_id, id, location_id, actor_id, action, record_type, record_id, record_version, details)
  VALUES (context.tenant_id, gen_random_uuid(), requested_location_id, context.actor_id,
          'schedule.calendar_day_need.changed', 'location', requested_location_id, 1,
          jsonb_build_object('actor_kind', 'user', 'local_date', requested_date, 'position', requested_position,
                             'staff_needed', requested_staff_needed, 'pattern_staff_needed', base));
  RETURN jsonb_build_object('local_date', requested_date, 'shifts', bm.calendar_day_shifts(context.tenant_id, requested_location_id, requested_date));
END $function$;

ALTER FUNCTION bm.calendar_validate_shifts(jsonb) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.calendar_day_shifts(uuid,uuid,date) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.calendar_view(uuid,uuid,date,date,boolean) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.get_calendar_pattern(uuid,uuid,date,date) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.set_calendar_pattern(uuid,uuid,date,jsonb,integer) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.set_calendar_day_need(uuid,uuid,date,smallint,integer,text) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.calendar_validate_shifts(jsonb) FROM PUBLIC, bm_worker, bm_app;
REVOKE ALL ON FUNCTION bm.calendar_day_shifts(uuid,uuid,date) FROM PUBLIC, bm_worker, bm_app;
REVOKE ALL ON FUNCTION bm.calendar_view(uuid,uuid,date,date,boolean) FROM PUBLIC, bm_worker, bm_app;
REVOKE ALL ON FUNCTION bm.get_calendar_pattern(uuid,uuid,date,date) FROM PUBLIC, bm_worker;
REVOKE ALL ON FUNCTION bm.set_calendar_pattern(uuid,uuid,date,jsonb,integer) FROM PUBLIC, bm_worker;
REVOKE ALL ON FUNCTION bm.set_calendar_day_need(uuid,uuid,date,smallint,integer,text) FROM PUBLIC, bm_worker;
GRANT EXECUTE ON FUNCTION bm.get_calendar_pattern(uuid,uuid,date,date) TO bm_app;
GRANT EXECUTE ON FUNCTION bm.set_calendar_pattern(uuid,uuid,date,jsonb,integer) TO bm_app;
GRANT EXECUTE ON FUNCTION bm.set_calendar_day_need(uuid,uuid,date,smallint,integer,text) TO bm_app;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
