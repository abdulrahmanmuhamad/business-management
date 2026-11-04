-- Phase 3 step 2 (D-45): calendar drafts and publishing.
--  * bm.calendar_drafts: one row per location / date / shift / spot. action 'assign' puts a person in the
--    spot, 'clear' empties it. Nothing is live until it is published.
--  * bm.calendar_slot_assignments: remembers which date / shift / spot a published assignment fills.
--    It follows the assignment id, so it stays correct when the assignment moves to a newer version.
--  * bm.publish_calendar: turns drafts into published assignments in ONE new schedule version. Only the
--    current published version is live, so every assignment that is not replaced or cleared MOVES into the
--    new version with its id unchanged (safe drops, time logs, EBT, lottery, POS and PNC keep pointing at
--    the same assignment). A replaced or cleared assignment stays behind in the superseded version as history.
--    The move needs the one exception added to the history guard below, allowed only inside the publish.
--  * The publish refuses a shift that has already started (use an override or "Cover this shift"), checks the
--    person is on the location that day, and checks double-booking across all locations of the business. When
--    there are overlaps it writes nothing and returns them; the caller sends the same publish again with the
--    overlaps acknowledged.
--  * Duties of the shift become the assignment's responsibilities; grace is the location grace (default 60).
-- Append-only: earlier migrations are untouched.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE TABLE bm.calendar_drafts (
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  local_date date NOT NULL,
  position smallint NOT NULL CHECK (position BETWEEN 1 AND 6),
  spot smallint NOT NULL CHECK (spot BETWEEN 1 AND 20),
  action text NOT NULL CHECK (action IN ('assign', 'clear')),
  employee_location_assignment_id uuid,
  updated_by_actor_id uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  updated_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, location_id, local_date, position, spot),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, location_id, employee_location_assignment_id)
    REFERENCES bm.employee_location_assignments(tenant_id, location_id, id) ON DELETE RESTRICT,
  CHECK ((action = 'assign') = (employee_location_assignment_id IS NOT NULL))
);

CREATE TABLE bm.calendar_slot_assignments (
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  assignment_id uuid NOT NULL,
  local_date date NOT NULL,
  position smallint NOT NULL CHECK (position BETWEEN 1 AND 6),
  spot smallint NOT NULL CHECK (spot BETWEEN 1 AND 20),
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, assignment_id),
  FOREIGN KEY (tenant_id, location_id, assignment_id)
    REFERENCES bm.shift_assignments(tenant_id, location_id, id) ON DELETE RESTRICT
);
CREATE INDEX calendar_slot_assignments_slot_idx
  ON bm.calendar_slot_assignments (tenant_id, location_id, local_date, position, spot);

ALTER TABLE bm.calendar_drafts ENABLE ROW LEVEL SECURITY;
ALTER TABLE bm.calendar_drafts FORCE ROW LEVEL SECURITY;
ALTER TABLE bm.calendar_slot_assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE bm.calendar_slot_assignments FORCE ROW LEVEL SECURITY;
CREATE POLICY executor ON bm.calendar_drafts TO bm_queue_executor USING (true) WITH CHECK (true);
CREATE POLICY executor ON bm.calendar_slot_assignments TO bm_queue_executor USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE, DELETE ON bm.calendar_drafts TO bm_queue_executor;
GRANT SELECT, INSERT ON bm.calendar_slot_assignments TO bm_queue_executor;

-- The history guard from 028, with one addition: while bm.publish_calendar runs it sets bm.calendar_carry to the
-- new schedule version's id, and a still-published assignment may then change ONLY its schedule version
-- (and version counter) to that id. Every other change is refused exactly as before.
CREATE OR REPLACE FUNCTION bm.protect_shift_assignment_history()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
  carrying boolean;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'published shift assignments are retained' USING ERRCODE = '55000';
  END IF;
  carrying := OLD.state = 'published' AND NEW.state = 'published'
    AND NEW.version = OLD.version + 1
    AND NEW.schedule_version_id IS DISTINCT FROM OLD.schedule_version_id
    AND current_setting('bm.calendar_carry', true) = NEW.schedule_version_id::text;
  IF ROW(
    NEW.tenant_id, NEW.id, NEW.location_id, NEW.employee_location_assignment_id,
    NEW.configuration_snapshot_id, NEW.source_shift_template_id,
    NEW.source_location_shift_template_id,
    NEW.local_assignment_date, NEW.local_start_at, NEW.local_end_at,
    NEW.resolved_start_at, NEW.resolved_end_at, NEW.timezone_snapshot,
    NEW.start_utc_offset_seconds, NEW.end_utc_offset_seconds,
    NEW.grace_before_seconds, NEW.grace_after_seconds,
    NEW.supersedes_assignment_id, NEW.created_by_actor_id,
    NEW.published_by_actor_id, NEW.published_at, NEW.created_at
  ) IS DISTINCT FROM ROW(
    OLD.tenant_id, OLD.id, OLD.location_id, OLD.employee_location_assignment_id,
    OLD.configuration_snapshot_id, OLD.source_shift_template_id,
    OLD.source_location_shift_template_id,
    OLD.local_assignment_date, OLD.local_start_at, OLD.local_end_at,
    OLD.resolved_start_at, OLD.resolved_end_at, OLD.timezone_snapshot,
    OLD.start_utc_offset_seconds, OLD.end_utc_offset_seconds,
    OLD.grace_before_seconds, OLD.grace_after_seconds,
    OLD.supersedes_assignment_id, OLD.created_by_actor_id,
    OLD.published_by_actor_id, OLD.published_at, OLD.created_at
  ) OR (NEW.schedule_version_id IS DISTINCT FROM OLD.schedule_version_id AND NOT carrying) THEN
    RAISE EXCEPTION 'published shift assignment facts are immutable' USING ERRCODE = '55000';
  END IF;
  IF carrying THEN
    RETURN NEW;
  END IF;
  IF NEW.version <> OLD.version + 1 OR
     NOT (OLD.state = 'published' AND NEW.state IN ('superseded','revoked')) THEN
    RAISE EXCEPTION 'invalid shift assignment state transition' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END
$$;

-- One shift of one day with its exact instants in the location's zone. Refuses a time that does not exist or
-- is ambiguous because of a clock change. Returns NULL when the day has no such shift.
CREATE FUNCTION bm.calendar_slot(p_tenant uuid, p_location uuid, p_date date, p_position smallint)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE
  v_tz text; v_shift jsonb; v_ls timestamp; v_le timestamp; v_rs timestamptz; v_re timestamptz; v_so integer; v_eo integer;
BEGIN
  SELECT l.timezone INTO v_tz FROM bm.locations l WHERE l.tenant_id = p_tenant AND l.id = p_location;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT t.e INTO v_shift FROM jsonb_array_elements(bm.calendar_day_shifts(p_tenant, p_location, p_date)) AS t(e)
   WHERE (t.e->>'position')::smallint = p_position;
  IF v_shift IS NULL THEN RETURN NULL; END IF;
  v_ls := p_date + (v_shift->>'start')::time;
  v_le := (p_date + (v_shift->>'end_day_offset')::integer) + (v_shift->>'end')::time;
  v_rs := v_ls AT TIME ZONE v_tz;
  v_re := v_le AT TIME ZONE v_tz;
  v_so := extract(epoch FROM (v_ls - (v_rs AT TIME ZONE 'UTC')))::integer;
  v_eo := extract(epoch FROM (v_le - (v_re AT TIME ZONE 'UTC')))::integer;
  IF NOT bm.schedule_interval_is_explicit(v_tz, v_ls, v_le, v_rs, v_re, v_so, v_eo) THEN
    RAISE EXCEPTION 'that shift time does not exist on % (clock change)', p_date USING ERRCODE = 'BM422';
  END IF;
  RETURN v_shift || jsonb_build_object('local_start', v_ls, 'local_end', v_le, 'resolved_start', v_rs,
    'resolved_end', v_re, 'start_offset', v_so, 'end_offset', v_eo, 'timezone', v_tz);
END $function$;

-- The assignment that fills a spot right now (current published version only), or NULL.
CREATE FUNCTION bm.calendar_live_occupant(p_tenant uuid, p_location uuid, p_date date, p_position smallint, p_spot smallint)
RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT a.id
    FROM bm.calendar_slot_assignments c
    JOIN bm.shift_assignments a ON a.tenant_id = c.tenant_id AND a.location_id = c.location_id AND a.id = c.assignment_id
    JOIN bm.schedule_versions v ON v.tenant_id = a.tenant_id AND v.location_id = a.location_id
     AND v.id = a.schedule_version_id AND v.status = 'published'
   WHERE c.tenant_id = p_tenant AND c.location_id = p_location AND c.local_date = p_date
     AND c.position = p_position AND c.spot = p_spot AND a.state = 'published'
   ORDER BY a.published_at DESC, a.id
   LIMIT 1
$function$;

-- True when the relationship is active at the location on that date and the membership is active.
CREATE FUNCTION bm.calendar_person_available(p_tenant uuid, p_location uuid, p_relation uuid, p_date date)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT EXISTS (
    SELECT 1 FROM bm.employee_location_assignments e
      JOIN bm.tenant_memberships m ON m.tenant_id = e.tenant_id AND m.id = e.employee_membership_id
     WHERE e.tenant_id = p_tenant AND e.location_id = p_location AND e.id = p_relation
       AND e.status = 'active' AND e.active_from <= p_date AND (e.active_until IS NULL OR e.active_until >= p_date)
       AND m.status = 'active')
$function$;

CREATE FUNCTION bm.save_calendar_draft(
  requested_session_id uuid, requested_location_id uuid, requested_date date,
  requested_position smallint, requested_spot smallint, requested_relation uuid
) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE
  context record; v_slot jsonb; v_occupant uuid; v_occupant_relation uuid; v_action text;
BEGIN
  IF requested_date IS NULL OR requested_position IS NULL OR requested_position NOT BETWEEN 1 AND 6 OR
     requested_spot IS NULL OR requested_spot NOT BETWEEN 1 AND 20 THEN
    RAISE EXCEPTION 'invalid calendar draft' USING ERRCODE = 'BM422';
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
  v_slot := bm.calendar_slot(context.tenant_id, requested_location_id, requested_date, requested_position);
  IF v_slot IS NULL THEN RAISE EXCEPTION 'that day has no such shift' USING ERRCODE = 'BM422'; END IF;
  IF (v_slot->>'resolved_start')::timestamptz <= transaction_timestamp() THEN
    RAISE EXCEPTION 'that shift has already started; use an override or Cover this shift' USING ERRCODE = 'BM422';
  END IF;
  v_action := CASE WHEN requested_relation IS NULL THEN 'clear' ELSE 'assign' END;
  IF v_action = 'assign' THEN
    IF requested_spot > (v_slot->>'staff_needed')::integer THEN
      RAISE EXCEPTION 'that shift needs only % people on that day', v_slot->>'staff_needed' USING ERRCODE = 'BM422';
    END IF;
    IF NOT bm.calendar_person_available(context.tenant_id, requested_location_id, requested_relation, requested_date) THEN
      RAISE EXCEPTION 'that person is not assigned to this location on that day' USING ERRCODE = 'BM422';
    END IF;
  END IF;
  v_occupant := bm.calendar_live_occupant(context.tenant_id, requested_location_id, requested_date, requested_position, requested_spot);
  SELECT a.employee_location_assignment_id INTO v_occupant_relation FROM bm.shift_assignments a
   WHERE a.tenant_id = context.tenant_id AND a.id = v_occupant;
  -- A draft that equals what is already published is no change at all.
  IF (v_action = 'assign' AND v_occupant_relation IS NOT DISTINCT FROM requested_relation) OR
     (v_action = 'clear' AND v_occupant IS NULL) THEN
    DELETE FROM bm.calendar_drafts d WHERE d.tenant_id = context.tenant_id AND d.location_id = requested_location_id
       AND d.local_date = requested_date AND d.position = requested_position AND d.spot = requested_spot;
    RETURN jsonb_build_object('local_date', requested_date, 'position', requested_position, 'spot', requested_spot, 'draft', NULL);
  END IF;
  INSERT INTO bm.calendar_drafts (tenant_id, location_id, local_date, position, spot, action, employee_location_assignment_id, updated_by_actor_id)
  VALUES (context.tenant_id, requested_location_id, requested_date, requested_position, requested_spot, v_action, requested_relation, context.actor_id)
  ON CONFLICT (tenant_id, location_id, local_date, position, spot)
  DO UPDATE SET action = EXCLUDED.action, employee_location_assignment_id = EXCLUDED.employee_location_assignment_id,
                updated_by_actor_id = EXCLUDED.updated_by_actor_id, updated_at = transaction_timestamp();
  RETURN jsonb_build_object('local_date', requested_date, 'position', requested_position, 'spot', requested_spot,
    'draft', jsonb_build_object('action', v_action, 'employee_location_assignment_id', requested_relation));
END $function$;

-- Throws away drafts: one spot (position and spot given), or every draft in a date range.
CREATE FUNCTION bm.discard_calendar_drafts(
  requested_session_id uuid, requested_location_id uuid, requested_from date, requested_through date,
  requested_position smallint, requested_spot smallint
) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE context record; v_count integer;
BEGIN
  IF requested_from IS NULL OR requested_through IS NULL OR requested_through < requested_from OR
     requested_through - requested_from > 400 OR (requested_position IS NULL) <> (requested_spot IS NULL) THEN
    RAISE EXCEPTION 'invalid calendar range' USING ERRCODE = 'BM422';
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
  DELETE FROM bm.calendar_drafts d
   WHERE d.tenant_id = context.tenant_id AND d.location_id = requested_location_id
     AND d.local_date BETWEEN requested_from AND requested_through
     AND (requested_position IS NULL OR (d.position = requested_position AND d.spot = requested_spot));
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count > 0 THEN
    INSERT INTO bm.audit_events (tenant_id, id, location_id, actor_id, action, record_type, record_id, record_version, details)
    VALUES (context.tenant_id, gen_random_uuid(), requested_location_id, context.actor_id,
            'schedule.calendar_drafts.discarded', 'location', requested_location_id, 1,
            jsonb_build_object('actor_kind', 'user', 'from', requested_from, 'through', requested_through, 'count', v_count));
  END IF;
  RETURN jsonb_build_object('discarded', v_count);
END $function$;

-- The calendar for a date range: every day's shifts, each spot's published person and pending draft, and
-- published assignments on that day that the calendar did not create (old builder, overrides).
CREATE FUNCTION bm.list_calendar(
  requested_session_id uuid, requested_location_id uuid, requested_from date, requested_through date
) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE
  context record; v_tz text; v_days jsonb := '[]'::jsonb; v_day date; v_shifts jsonb; v_out jsonb; v_shift jsonb;
  v_spots jsonb; v_max integer; v_spot integer; v_pub record; v_draft record; v_unmanaged jsonb; v_started boolean;
  v_published jsonb; v_draft_json jsonb; v_count integer;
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
  SELECT l.timezone INTO v_tz FROM bm.locations l WHERE l.tenant_id = context.tenant_id AND l.id = requested_location_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'location not found' USING ERRCODE = 'BM404'; END IF;
  FOR v_day IN SELECT g::date FROM generate_series(requested_from::timestamp, requested_through::timestamp, interval '1 day') AS g LOOP
    v_shifts := bm.calendar_day_shifts(context.tenant_id, requested_location_id, v_day);
    v_out := '[]'::jsonb;
    FOR v_shift IN SELECT t.e FROM jsonb_array_elements(v_shifts) AS t(e) ORDER BY (t.e->>'position')::int LOOP
      v_started := ((v_day + (v_shift->>'start')::time) AT TIME ZONE v_tz) <= transaction_timestamp();
      SELECT GREATEST((v_shift->>'staff_needed')::int,
                      COALESCE((SELECT max(c.spot) FROM bm.calendar_slot_assignments c
                                  JOIN bm.shift_assignments a ON a.tenant_id = c.tenant_id AND a.id = c.assignment_id
                                  JOIN bm.schedule_versions sv ON sv.tenant_id = a.tenant_id AND sv.id = a.schedule_version_id AND sv.status = 'published'
                                 WHERE c.tenant_id = context.tenant_id AND c.location_id = requested_location_id
                                   AND c.local_date = v_day AND c.position = (v_shift->>'position')::smallint
                                   AND a.state = 'published'), 0),
                      COALESCE((SELECT max(d.spot) FROM bm.calendar_drafts d
                                 WHERE d.tenant_id = context.tenant_id AND d.location_id = requested_location_id
                                   AND d.local_date = v_day AND d.position = (v_shift->>'position')::smallint), 0))
        INTO v_max;
      v_spots := '[]'::jsonb;
      FOR v_spot IN 1..v_max LOOP
        v_pub := NULL; v_draft := NULL; v_published := NULL; v_draft_json := NULL;
        SELECT a.id AS assignment_id, a.employee_location_assignment_id AS relation, (a.overlap_approved_at IS NOT NULL) AS overlap
          INTO v_pub
          FROM bm.shift_assignments a
         WHERE a.tenant_id = context.tenant_id
           AND a.id = bm.calendar_live_occupant(context.tenant_id, requested_location_id, v_day, (v_shift->>'position')::smallint, v_spot::smallint);
        IF v_pub.assignment_id IS NOT NULL THEN
          v_published := jsonb_build_object('assignment_id', v_pub.assignment_id,
            'employee_location_assignment_id', v_pub.relation, 'overlap_approved', v_pub.overlap);
        END IF;
        SELECT d.action, d.employee_location_assignment_id AS relation INTO v_draft
          FROM bm.calendar_drafts d
         WHERE d.tenant_id = context.tenant_id AND d.location_id = requested_location_id AND d.local_date = v_day
           AND d.position = (v_shift->>'position')::smallint AND d.spot = v_spot;
        IF v_draft.action IS NOT NULL THEN
          v_draft_json := jsonb_build_object('action', v_draft.action, 'employee_location_assignment_id', v_draft.relation);
        END IF;
        v_spots := v_spots || jsonb_build_array(jsonb_build_object('spot', v_spot,
          'beyond_needed', v_spot > (v_shift->>'staff_needed')::int, 'published', v_published, 'draft', v_draft_json));
      END LOOP;
      v_out := v_out || jsonb_build_array(v_shift || jsonb_build_object('locked', v_started, 'spots', v_spots));
    END LOOP;
    SELECT COALESCE(jsonb_agg(jsonb_build_object('assignment_id', a.id,
             'employee_location_assignment_id', a.employee_location_assignment_id,
             'local_start', a.local_start_at, 'local_end', a.local_end_at) ORDER BY a.local_start_at, a.id), '[]'::jsonb)
      INTO v_unmanaged
      FROM bm.shift_assignments a
      JOIN bm.schedule_versions sv ON sv.tenant_id = a.tenant_id AND sv.location_id = a.location_id
       AND sv.id = a.schedule_version_id AND sv.status = 'published'
     WHERE a.tenant_id = context.tenant_id AND a.location_id = requested_location_id AND a.state = 'published'
       AND a.local_assignment_date = v_day
       AND NOT EXISTS (SELECT 1 FROM bm.calendar_slot_assignments c WHERE c.tenant_id = a.tenant_id AND c.assignment_id = a.id);
    v_days := v_days || jsonb_build_array(jsonb_build_object('local_date', v_day, 'shifts', v_out, 'unmanaged', v_unmanaged));
  END LOOP;
  SELECT count(*) INTO v_count FROM bm.calendar_drafts d WHERE d.tenant_id = context.tenant_id AND d.location_id = requested_location_id;
  RETURN jsonb_build_object('location_id', requested_location_id, 'timezone', v_tz,
    'today', (transaction_timestamp() AT TIME ZONE v_tz)::date, 'draft_count', v_count,
    'can_edit', bm.schedule_action_authorized(context.tenant_id, context.actor_id, context.membership_id, NULL, requested_location_id, 'create', true),
    'can_publish', bm.schedule_action_authorized(context.tenant_id, context.actor_id, context.membership_id, NULL, requested_location_id, 'approve', true),
    'days', v_days);
END $function$;

-- Publishes drafts. requested_items null = every draft of the location; otherwise a JSON array of
-- {"date","position","spot"}. Returns {"status":"review_required","conflicts":[...]} (nothing written) when a
-- person would be double-booked and acknowledge_overlaps is false, else {"status":"published",...}.
CREATE FUNCTION bm.publish_calendar(
  requested_session_id uuid, requested_location_id uuid, requested_items jsonb,
  acknowledge_overlaps boolean, command_key text
) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE
  context record; command_state record; loc record; settings_row bm.schedule_location_settings%ROWTYPE;
  current_version bm.schedule_versions%ROWTYPE; v_new uuid := gen_random_uuid(); v_snapshot uuid := gen_random_uuid();
  v_grace integer; item jsonb; d jsonb; v_one jsonb; v_items jsonb := '[]'::jsonb; v_enriched jsonb := '[]'::jsonb;
  v_slot jsonb; v_occupant uuid; v_conflicts jsonb := '[]'::jsonb; v_replaced uuid[] := ARRAY[]::uuid[];
  v_assigned uuid[] := ARRAY[]::uuid[]; v_cleared integer := 0; v_carried integer; v_new_assignment uuid;
  v_has_overlap boolean; v_resulting integer; v_event uuid := gen_random_uuid(); v_periods jsonb := '[]'::jsonb;
  v_period jsonb; v_result jsonb; v_membership uuid; v_rs timestamptz; v_re timestamptz; other record; v_key text;
  v_relation uuid; v_date date; v_position smallint; v_spot smallint;
BEGIN
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id, NULL);
  IF NOT FOUND OR context.membership_id IS NULL OR context.support_grant_id IS NOT NULL OR NOT bm.schedule_action_authorized(
       context.tenant_id, context.actor_id, context.membership_id, NULL, requested_location_id, 'approve', true) THEN
    RAISE EXCEPTION 'calendar publication is not authorized' USING ERRCODE = '42501';
  END IF;
  IF acknowledge_overlaps IS NULL OR (requested_items IS NOT NULL AND (jsonb_typeof(requested_items) <> 'array' OR
       jsonb_array_length(requested_items) NOT BETWEEN 1 AND 1000)) THEN
    RAISE EXCEPTION 'invalid calendar publication' USING ERRCODE = 'BM422';
  END IF;
  SELECT l.timezone, l.version INTO loc FROM bm.locations l WHERE l.tenant_id = context.tenant_id AND l.id = requested_location_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'location not found' USING ERRCODE = 'BM404'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(context.tenant_id::text || ':' || requested_location_id::text, 119119));

  SELECT * INTO command_state FROM bm.reserve_schedule_command(context.tenant_id, context.actor_id,
    'schedule.calendar.publish', command_key,
    jsonb_build_object('locationId', requested_location_id, 'items', requested_items, 'acknowledge', acknowledge_overlaps));
  IF command_state.replayed THEN RETURN command_state.stored_response; END IF;

  -- The drafts to publish.
  IF requested_items IS NULL THEN
    SELECT COALESCE(jsonb_agg(jsonb_build_object('date', dr.local_date, 'position', dr.position, 'spot', dr.spot,
             'action', dr.action, 'relation', dr.employee_location_assignment_id)
             ORDER BY dr.local_date, dr.position, dr.spot), '[]'::jsonb)
      INTO v_items FROM bm.calendar_drafts dr
     WHERE dr.tenant_id = context.tenant_id AND dr.location_id = requested_location_id;
  ELSE
    FOR item IN SELECT value FROM jsonb_array_elements(requested_items) LOOP
      IF jsonb_typeof(item) <> 'object' OR item - ARRAY['date','position','spot']::text[] <> '{}'::jsonb OR
         NOT (item ?& ARRAY['date','position','spot']::text[]) THEN
        RAISE EXCEPTION 'invalid calendar publication' USING ERRCODE = 'BM422';
      END IF;
      v_one := NULL;
      SELECT jsonb_build_object('date', dr.local_date, 'position', dr.position, 'spot', dr.spot,
               'action', dr.action, 'relation', dr.employee_location_assignment_id)
        INTO v_one FROM bm.calendar_drafts dr
       WHERE dr.tenant_id = context.tenant_id AND dr.location_id = requested_location_id
         AND dr.local_date = (item->>'date')::date AND dr.position = (item->>'position')::smallint
         AND dr.spot = (item->>'spot')::smallint;
      IF v_one IS NULL THEN RAISE EXCEPTION 'a chosen spot has no draft to publish' USING ERRCODE = 'BM422'; END IF;
      IF NOT v_items @> jsonb_build_array(v_one) THEN v_items := v_items || jsonb_build_array(v_one); END IF;
    END LOOP;
  END IF;
  IF jsonb_array_length(v_items) = 0 THEN RAISE EXCEPTION 'there are no drafts to publish' USING ERRCODE = 'BM422'; END IF;
  IF jsonb_array_length(v_items) > 1000 THEN RAISE EXCEPTION 'publish at most 1000 spots at a time' USING ERRCODE = 'BM422'; END IF;

  -- Re-check every draft against today's facts.
  FOR d IN SELECT t.e FROM jsonb_array_elements(v_items) AS t(e)
            ORDER BY t.e->>'date', (t.e->>'position')::int, (t.e->>'spot')::int LOOP
    v_date := (d->>'date')::date; v_position := (d->>'position')::smallint; v_spot := (d->>'spot')::smallint;
    v_relation := (d->>'relation')::uuid; v_membership := NULL;
    v_slot := bm.calendar_slot(context.tenant_id, requested_location_id, v_date, v_position);
    IF v_slot IS NULL THEN
      RAISE EXCEPTION 'the shift pattern no longer has shift % on %', v_position, v_date USING ERRCODE = 'BM422';
    END IF;
    IF (v_slot->>'resolved_start')::timestamptz <= transaction_timestamp() THEN
      RAISE EXCEPTION 'the % shift on % has already started; use an override or Cover this shift', v_slot->>'label', v_date
        USING ERRCODE = 'BM422';
    END IF;
    IF d->>'action' = 'assign' THEN
      IF v_spot > (v_slot->>'staff_needed')::integer THEN
        RAISE EXCEPTION 'the % shift on % needs only % people', v_slot->>'label', v_date, v_slot->>'staff_needed' USING ERRCODE = 'BM422';
      END IF;
      IF NOT bm.calendar_person_available(context.tenant_id, requested_location_id, v_relation, v_date) THEN
        RAISE EXCEPTION 'a chosen person is not assigned to this location on %', v_date USING ERRCODE = 'BM422';
      END IF;
      SELECT e.employee_membership_id INTO v_membership FROM bm.employee_location_assignments e
       WHERE e.tenant_id = context.tenant_id AND e.id = v_relation;
    END IF;
    v_occupant := bm.calendar_live_occupant(context.tenant_id, requested_location_id, v_date, v_position, v_spot);
    IF v_occupant IS NOT NULL THEN v_replaced := v_replaced || v_occupant; END IF;
    v_enriched := v_enriched || jsonb_build_array(d || jsonb_build_object('slot', v_slot, 'occupant', v_occupant,
      'membership', v_membership, 'key', to_char(v_date, 'YYYY-MM-DD') || lpad(v_position::text, 2, '0') || lpad(v_spot::text, 2, '0')));
  END LOOP;

  -- Double-booking across every location of the business, and inside this publication.
  FOR d IN SELECT t.e FROM jsonb_array_elements(v_enriched) AS t(e) WHERE t.e->>'action' = 'assign' LOOP
    v_rs := (d->'slot'->>'resolved_start')::timestamptz; v_re := (d->'slot'->>'resolved_end')::timestamptz;
    v_membership := (d->>'membership')::uuid; v_relation := (d->>'relation')::uuid; v_key := d->>'key';
    FOR other IN
      SELECT a.local_start_at, a.local_end_at, (a.location_id <> requested_location_id) AS other_location
        FROM bm.shift_assignments a
        JOIN bm.schedule_versions sv ON sv.tenant_id = a.tenant_id AND sv.location_id = a.location_id
         AND sv.id = a.schedule_version_id AND sv.status = 'published'
        JOIN bm.employee_location_assignments e ON e.tenant_id = a.tenant_id AND e.location_id = a.location_id
         AND e.id = a.employee_location_assignment_id
       WHERE a.tenant_id = context.tenant_id AND a.state = 'published' AND e.employee_membership_id = v_membership
         AND a.resolved_start_at < v_re AND v_rs < a.resolved_end_at AND a.id <> ALL(v_replaced)
    LOOP
      v_conflicts := v_conflicts || jsonb_build_array(jsonb_build_object('local_date', d->>'date', 'position', d->'position',
        'spot', d->'spot', 'employee_location_assignment_id', d->>'relation',
        'kind', CASE WHEN other.other_location THEN 'other_location' ELSE 'other_shift' END,
        'other_start', other.local_start_at, 'other_end', other.local_end_at));
    END LOOP;
    IF EXISTS (SELECT 1 FROM bm.temporary_coverage_grants g
                WHERE g.tenant_id = context.tenant_id AND g.employee_location_assignment_id = v_relation
                  AND g.status = 'active' AND g.starts_at < v_re AND v_rs < g.ends_at) THEN
      v_conflicts := v_conflicts || jsonb_build_array(jsonb_build_object('local_date', d->>'date', 'position', d->'position',
        'spot', d->'spot', 'employee_location_assignment_id', d->>'relation', 'kind', 'coverage'));
    END IF;
    FOR other IN
      SELECT t.e AS entry FROM jsonb_array_elements(v_enriched) AS t(e)
       WHERE t.e->>'action' = 'assign' AND (t.e->>'membership')::uuid = v_membership AND t.e->>'key' > v_key
         AND (t.e->'slot'->>'resolved_start')::timestamptz < v_re AND v_rs < (t.e->'slot'->>'resolved_end')::timestamptz
    LOOP
      v_conflicts := v_conflicts || jsonb_build_array(jsonb_build_object('local_date', d->>'date', 'position', d->'position',
        'spot', d->'spot', 'employee_location_assignment_id', d->>'relation', 'kind', 'same_publication',
        'other_date', other.entry->>'date', 'other_position', other.entry->'position', 'other_spot', other.entry->'spot'));
    END LOOP;
  END LOOP;
  IF jsonb_array_length(v_conflicts) > 0 AND NOT acknowledge_overlaps THEN
    v_result := jsonb_build_object('status', 'review_required', 'conflicts', v_conflicts);
    PERFORM bm.complete_schedule_command(context.tenant_id, context.actor_id, 'schedule.calendar.publish', command_key, v_result);
    RETURN v_result;
  END IF;

  -- One new schedule version; the current one is superseded below.
  SELECT * INTO settings_row FROM bm.schedule_location_settings s
   WHERE s.tenant_id = context.tenant_id AND s.location_id = requested_location_id FOR UPDATE;
  IF NOT FOUND THEN
    INSERT INTO bm.schedule_location_settings (tenant_id, location_id, updated_by_actor_id)
    VALUES (context.tenant_id, requested_location_id, context.actor_id) RETURNING * INTO settings_row;
  END IF;
  SELECT * INTO current_version FROM bm.schedule_versions sv
   WHERE sv.tenant_id = context.tenant_id AND sv.location_id = requested_location_id AND sv.status = 'published' FOR UPDATE;
  SELECT COALESCE((SELECT a.grace_minutes * 60 FROM bm.location_shift_access a
                    WHERE a.tenant_id = context.tenant_id AND a.location_id = requested_location_id), 3600) INTO v_grace;
  INSERT INTO bm.schedule_configuration_snapshots (tenant_id, id, location_id, timezone, location_version, settings_version,
    grace_before_seconds, grace_after_seconds, created_by_actor_id)
  VALUES (context.tenant_id, v_snapshot, requested_location_id, loc.timezone, loc.version, settings_row.version,
    settings_row.default_grace_before_seconds, settings_row.default_grace_after_seconds, context.actor_id);
  INSERT INTO bm.schedule_versions (tenant_id, id, location_id, configuration_snapshot_id,
    based_on_published_schedule_version_id, label, created_by_actor_id)
  VALUES (context.tenant_id, v_new, requested_location_id, v_snapshot, current_version.id,
    'Calendar ' || to_char(transaction_timestamp() AT TIME ZONE loc.timezone, 'YYYY-MM-DD HH24:MI'), context.actor_id);

  -- Everything not replaced or cleared moves into the new version with its id unchanged.
  v_carried := 0;
  IF current_version.id IS NOT NULL THEN
    PERFORM set_config('bm.calendar_carry', v_new::text, true);
    UPDATE bm.shift_assignments a
       SET schedule_version_id = v_new, version = a.version + 1, updated_at = transaction_timestamp()
     WHERE a.tenant_id = context.tenant_id AND a.location_id = requested_location_id
       AND a.schedule_version_id = current_version.id AND a.state = 'published' AND a.id <> ALL(v_replaced);
    GET DIAGNOSTICS v_carried = ROW_COUNT;
    PERFORM set_config('bm.calendar_carry', '', true);
  END IF;

  FOR d IN SELECT t.e FROM jsonb_array_elements(v_enriched) AS t(e) ORDER BY t.e->>'key' LOOP
    v_date := (d->>'date')::date; v_position := (d->>'position')::smallint; v_spot := (d->>'spot')::smallint;
    IF d->>'action' = 'clear' THEN
      IF d->>'occupant' IS NOT NULL THEN v_cleared := v_cleared + 1; END IF;
    ELSE
      v_new_assignment := gen_random_uuid();
      v_slot := d->'slot';
      v_has_overlap := EXISTS (SELECT 1 FROM jsonb_array_elements(v_conflicts) AS c(e)
                                WHERE c.e->>'local_date' = d->>'date' AND (c.e->>'position')::smallint = v_position
                                  AND (c.e->>'spot')::smallint = v_spot);
      INSERT INTO bm.shift_assignments (tenant_id, id, location_id, employee_location_assignment_id, schedule_version_id,
        configuration_snapshot_id, local_assignment_date, local_start_at, local_end_at, resolved_start_at, resolved_end_at,
        timezone_snapshot, start_utc_offset_seconds, end_utc_offset_seconds, grace_before_seconds, grace_after_seconds,
        overlap_approved_by_actor_id, overlap_approved_at, created_by_actor_id, published_by_actor_id)
      VALUES (context.tenant_id, v_new_assignment, requested_location_id, (d->>'relation')::uuid, v_new, v_snapshot, v_date,
        (v_slot->>'local_start')::timestamp, (v_slot->>'local_end')::timestamp,
        (v_slot->>'resolved_start')::timestamptz, (v_slot->>'resolved_end')::timestamptz, loc.timezone,
        (v_slot->>'start_offset')::integer, (v_slot->>'end_offset')::integer, v_grace, v_grace,
        CASE WHEN v_has_overlap THEN context.actor_id END, CASE WHEN v_has_overlap THEN transaction_timestamp() END,
        context.actor_id, context.actor_id);
      INSERT INTO bm.shift_assignment_responsibilities (tenant_id, location_id, shift_assignment_id, responsibility)
      SELECT context.tenant_id, requested_location_id, v_new_assignment, duty.value
        FROM jsonb_array_elements_text(v_slot->'duties') AS duty(value);
      INSERT INTO bm.calendar_slot_assignments (tenant_id, location_id, assignment_id, local_date, position, spot)
      VALUES (context.tenant_id, requested_location_id, v_new_assignment, v_date, v_position, v_spot);
      v_assigned := v_assigned || v_new_assignment;
    END IF;
    DELETE FROM bm.calendar_drafts dr
     WHERE dr.tenant_id = context.tenant_id AND dr.location_id = requested_location_id
       AND dr.local_date = v_date AND dr.position = v_position AND dr.spot = v_spot;
    v_period := jsonb_build_object('location_id', requested_location_id, 'business_date', v_date,
                                   'pnc_window_id', NULL, 'pnc_machine_ids', jsonb_build_array());
    IF NOT v_periods @> jsonb_build_array(v_period) THEN v_periods := v_periods || jsonb_build_array(v_period); END IF;
  END LOOP;

  IF current_version.id IS NOT NULL THEN
    UPDATE bm.schedule_versions sv
       SET status = 'superseded', superseded_by_schedule_version_id = v_new, version = sv.version + 1,
           updated_at = transaction_timestamp()
     WHERE sv.tenant_id = context.tenant_id AND sv.location_id = requested_location_id
       AND sv.id <> v_new AND sv.status = 'published';
  END IF;
  BEGIN
    UPDATE bm.schedule_versions sv
       SET status = 'published', published_by_actor_id = context.actor_id, published_at = transaction_timestamp(),
           version = sv.version + 1, updated_at = transaction_timestamp()
     WHERE sv.tenant_id = context.tenant_id AND sv.id = v_new
     RETURNING sv.version INTO v_resulting;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'current schedule publication conflict' USING ERRCODE = 'BM409';
  END;

  INSERT INTO bm.audit_events (tenant_id, id, location_id, actor_id, action, record_type, record_id, record_version, details)
  VALUES (context.tenant_id, gen_random_uuid(), requested_location_id, context.actor_id,
          'schedule.calendar.published', 'schedule_version', v_new, v_resulting,
          jsonb_build_object('actor_kind', 'user', 'assigned', cardinality(v_assigned), 'cleared', v_cleared,
                             'carried', v_carried, 'overlaps_acknowledged', jsonb_array_length(v_conflicts) > 0,
                             'assignment_ids', to_jsonb(v_assigned)));
  INSERT INTO bm.outbox_events (tenant_id, id, location_id, aggregate_type, aggregate_id, aggregate_version,
    event_type, schema_version, payload)
  VALUES (context.tenant_id, v_event, requested_location_id, 'schedule', v_new, v_resulting, 'schedule.published.v1', 1,
          jsonb_build_object('record_id', v_new, 'record_kind', 'schedule', 'previous_version', COALESCE(current_version.version, 0),
                             'new_version', v_resulting, 'affected_periods', v_periods, 'change', 'published'));
  v_result := jsonb_build_object('status', 'published', 'schedule_version_id', v_new, 'version', v_resulting,
    'assigned', cardinality(v_assigned), 'cleared', v_cleared, 'carried', v_carried, 'assignment_ids', to_jsonb(v_assigned));
  PERFORM bm.complete_schedule_command(context.tenant_id, context.actor_id, 'schedule.calendar.publish', command_key, v_result);
  RETURN v_result;
END $function$;

ALTER FUNCTION bm.calendar_slot(uuid,uuid,date,smallint) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.calendar_live_occupant(uuid,uuid,date,smallint,smallint) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.calendar_person_available(uuid,uuid,uuid,date) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.save_calendar_draft(uuid,uuid,date,smallint,smallint,uuid) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.discard_calendar_drafts(uuid,uuid,date,date,smallint,smallint) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.list_calendar(uuid,uuid,date,date) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.publish_calendar(uuid,uuid,jsonb,boolean,text) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.calendar_slot(uuid,uuid,date,smallint) FROM PUBLIC, bm_worker, bm_app;
REVOKE ALL ON FUNCTION bm.calendar_live_occupant(uuid,uuid,date,smallint,smallint) FROM PUBLIC, bm_worker, bm_app;
REVOKE ALL ON FUNCTION bm.calendar_person_available(uuid,uuid,uuid,date) FROM PUBLIC, bm_worker, bm_app;
REVOKE ALL ON FUNCTION bm.save_calendar_draft(uuid,uuid,date,smallint,smallint,uuid) FROM PUBLIC, bm_worker;
REVOKE ALL ON FUNCTION bm.discard_calendar_drafts(uuid,uuid,date,date,smallint,smallint) FROM PUBLIC, bm_worker;
REVOKE ALL ON FUNCTION bm.list_calendar(uuid,uuid,date,date) FROM PUBLIC, bm_worker;
REVOKE ALL ON FUNCTION bm.publish_calendar(uuid,uuid,jsonb,boolean,text) FROM PUBLIC, bm_worker;
GRANT EXECUTE ON FUNCTION bm.save_calendar_draft(uuid,uuid,date,smallint,smallint,uuid) TO bm_app;
GRANT EXECUTE ON FUNCTION bm.discard_calendar_drafts(uuid,uuid,date,date,smallint,smallint) TO bm_app;
GRANT EXECUTE ON FUNCTION bm.list_calendar(uuid,uuid,date,date) TO bm_app;
GRANT EXECUTE ON FUNCTION bm.publish_calendar(uuid,uuid,jsonb,boolean,text) TO bm_app;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
