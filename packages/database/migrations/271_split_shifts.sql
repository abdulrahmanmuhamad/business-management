-- Split a shift between two people (owner, 18 Dec 2026).
--
--   A shift on the calendar can be split when someone covers part of it:
--   * start: the cover works the first part and the main person comes in later;
--   * middle: the main person leaves and comes back (two parts for them, one for the cover);
--   * end: the main person leaves early and the cover works the rest.
--   The parts always add up to the original shift. Each part is its own published shift, so each person clocks in
--   for their own part, is paid for it and is not marked late. The original is superseded by the main person's first
--   part, which keeps the calendar spot; the other parts belong to the split (bm.shift_split_parts) and are not
--   "outside the calendar".
--   * Only a shift that has not started and has nothing recorded can be split, and not twice.
--   * The cover must be active at the location and free (no other shift or coverage at that time).
--   * Undo split puts one shift back for the main person while no part has started or has anything recorded.
--   * A split spot can't be drafted or removed; undo the split first.
--   bm.list_calendar shows the split on the spot, and the published shift's version (for Split and Remove),
--   also on shifts outside the calendar (removed one by one from the By person view).
-- Append-only.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE TABLE bm.shift_splits (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  location_id uuid NOT NULL,
  original_assignment_id uuid NOT NULL,
  main_relation_id uuid NOT NULL,
  cover_relation_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('start', 'middle', 'end')),
  local_cover_start timestamp NOT NULL,
  local_cover_end timestamp NOT NULL CHECK (local_cover_end > local_cover_start),
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 500),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'undone')),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  restored_assignment_id uuid,
  created_by_actor_id uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  undone_by_actor_id uuid REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  undone_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, original_assignment_id),
  CHECK ((status = 'undone') = (undone_at IS NOT NULL AND undone_by_actor_id IS NOT NULL AND restored_assignment_id IS NOT NULL)),
  FOREIGN KEY (tenant_id, location_id, original_assignment_id) REFERENCES bm.shift_assignments(tenant_id, location_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, location_id, restored_assignment_id) REFERENCES bm.shift_assignments(tenant_id, location_id, id) ON DELETE RESTRICT
);

CREATE TABLE bm.shift_split_parts (
  tenant_id uuid NOT NULL,
  split_id uuid NOT NULL,
  location_id uuid NOT NULL,
  assignment_id uuid NOT NULL,
  part smallint NOT NULL CHECK (part BETWEEN 1 AND 3),
  role text NOT NULL CHECK (role IN ('main', 'cover')),
  PRIMARY KEY (tenant_id, assignment_id),
  UNIQUE (tenant_id, split_id, part),
  FOREIGN KEY (tenant_id, split_id) REFERENCES bm.shift_splits(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, location_id, assignment_id) REFERENCES bm.shift_assignments(tenant_id, location_id, id) ON DELETE RESTRICT
);
CREATE INDEX shift_split_parts_split ON bm.shift_split_parts (tenant_id, split_id);

DO $tables$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['shift_splits', 'shift_split_parts'] LOOP
    EXECUTE format('ALTER TABLE bm.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE bm.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY executor ON bm.%I TO bm_queue_executor USING (true) WITH CHECK (true)', t);
    EXECUTE format('REVOKE ALL ON bm.%I FROM PUBLIC, bm_app, bm_worker', t);
  END LOOP;
END $tables$;
GRANT SELECT, INSERT, UPDATE ON bm.shift_splits TO bm_queue_executor;
GRANT SELECT, INSERT ON bm.shift_split_parts TO bm_queue_executor;

-- The active split a published assignment belongs to, for the calendar: null when it is not split.
CREATE FUNCTION bm.shift_split_view(p_tenant uuid, p_assignment uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT jsonb_build_object('split_id', s.id, 'version', s.version, 'kind', s.kind, 'reason', s.reason,
    'cover_start', to_char(s.local_cover_start, 'YYYY-MM-DD"T"HH24:MI'), 'cover_end', to_char(s.local_cover_end, 'YYYY-MM-DD"T"HH24:MI'),
    'parts', (SELECT jsonb_agg(jsonb_build_object('assignment_id', a.id, 'part', q.part, 'role', q.role,
        'employee_location_assignment_id', a.employee_location_assignment_id,
        'person', bm.record_person_name(a.tenant_id, a.employee_location_assignment_id),
        'local_start', to_char(a.local_start_at, 'YYYY-MM-DD"T"HH24:MI'), 'local_end', to_char(a.local_end_at, 'YYYY-MM-DD"T"HH24:MI'),
        'state', a.state) ORDER BY q.part)
      FROM bm.shift_split_parts q JOIN bm.shift_assignments a ON a.tenant_id = q.tenant_id AND a.id = q.assignment_id
     WHERE q.tenant_id = s.tenant_id AND q.split_id = s.id))
    FROM bm.shift_split_parts p JOIN bm.shift_splits s ON s.tenant_id = p.tenant_id AND s.id = p.split_id
   WHERE p.tenant_id = p_tenant AND p.assignment_id = p_assignment AND s.status = 'active'
$function$;

-- Inserts one published part copied from the original shift, with its own local times. Returns its id.
CREATE FUNCTION bm.shift_split_insert_part(p_target bm.shift_assignments, p_relation uuid, p_start timestamp, p_end timestamp, p_actor uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE v_id uuid := gen_random_uuid(); v_rs timestamptz; v_re timestamptz; v_so integer; v_eo integer;
BEGIN
  v_rs := p_start AT TIME ZONE p_target.timezone_snapshot;
  v_re := p_end AT TIME ZONE p_target.timezone_snapshot;
  v_so := extract(epoch FROM ((v_rs AT TIME ZONE p_target.timezone_snapshot) - (v_rs AT TIME ZONE 'UTC')))::integer;
  v_eo := extract(epoch FROM ((v_re AT TIME ZONE p_target.timezone_snapshot) - (v_re AT TIME ZONE 'UTC')))::integer;
  IF NOT bm.schedule_interval_is_explicit(p_target.timezone_snapshot, p_start, p_end, v_rs, v_re, v_so, v_eo) THEN
    RAISE EXCEPTION 'That time doesn''t exist or happens twice on this day (clock change). Pick another time.' USING ERRCODE = 'BM422';
  END IF;
  INSERT INTO bm.shift_assignments (
    tenant_id, id, location_id, employee_location_assignment_id, schedule_version_id, configuration_snapshot_id,
    source_shift_template_id, source_location_shift_template_id, local_assignment_date, local_start_at, local_end_at,
    resolved_start_at, resolved_end_at, timezone_snapshot, start_utc_offset_seconds, end_utc_offset_seconds,
    grace_before_seconds, grace_after_seconds, supersedes_assignment_id, created_by_actor_id, published_by_actor_id)
  VALUES (p_target.tenant_id, v_id, p_target.location_id, p_relation, p_target.schedule_version_id, p_target.configuration_snapshot_id,
    p_target.source_shift_template_id, p_target.source_location_shift_template_id, p_start::date, p_start, p_end,
    v_rs, v_re, p_target.timezone_snapshot, v_so, v_eo,
    p_target.grace_before_seconds, p_target.grace_after_seconds, p_target.id, p_actor, p_actor);
  INSERT INTO bm.shift_assignment_responsibilities (tenant_id, location_id, shift_assignment_id, responsibility)
  SELECT r.tenant_id, r.location_id, v_id, r.responsibility FROM bm.shift_assignment_responsibilities r
   WHERE r.tenant_id = p_target.tenant_id AND r.shift_assignment_id = p_target.id;
  RETURN v_id;
END $function$;

-- Tells the app (and the people on it) that the published schedule changed.
CREATE FUNCTION bm.shift_split_announce(p_tenant uuid, p_location uuid, p_schedule uuid, p_date date, p_actor uuid, p_action text, p_record uuid)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE v_old integer; v_new integer;
BEGIN
  UPDATE bm.schedule_versions SET version = version + 1, updated_at = transaction_timestamp()
   WHERE tenant_id = p_tenant AND id = p_schedule RETURNING version - 1, version INTO v_old, v_new;
  INSERT INTO bm.audit_events (tenant_id, id, location_id, actor_id, action, record_type, record_id, record_version, details)
  VALUES (p_tenant, gen_random_uuid(), p_location, p_actor, p_action, 'shift_split', p_record, 1,
          jsonb_build_object('actor_kind', 'user', 'schedule_version', v_new));
  INSERT INTO bm.outbox_events (tenant_id, id, location_id, aggregate_type, aggregate_id, aggregate_version, event_type, schema_version, payload)
  VALUES (p_tenant, gen_random_uuid(), p_location, 'schedule', p_schedule, v_new, 'schedule.published.v1', 1,
    jsonb_build_object('record_id', p_schedule, 'record_kind', 'schedule', 'previous_version', v_old, 'new_version', v_new,
      'affected_periods', jsonb_build_array(jsonb_build_object('location_id', p_location, 'business_date', p_date,
        'pnc_window_id', NULL, 'pnc_machine_ids', jsonb_build_array())),
      'change', 'corrected'));
  RETURN v_new;
END $function$;

CREATE FUNCTION bm.split_shift(requested_session_id uuid, requested_location_id uuid, requested_assignment_id uuid,
  expected_version integer, cover_relation uuid, cover_start timestamp, cover_end timestamp, requested_reason text, command_key text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE context record; command_state record; target bm.shift_assignments%ROWTYPE; v_kind text; v_split uuid := gen_random_uuid();
  v_cover_membership uuid; v_parts uuid[] := ARRAY[]::uuid[]; v_roles text[] := ARRAY[]::text[]; v_main uuid; v_id uuid; v_result jsonb; i integer;
  v_cs timestamptz; v_ce timestamptz;
BEGIN
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id, NULL);
  IF NOT FOUND OR context.membership_id IS NULL OR context.support_grant_id IS NOT NULL OR NOT bm.schedule_action_authorized(
       context.tenant_id, context.actor_id, context.membership_id, NULL, requested_location_id, 'approve', true) THEN
    RAISE EXCEPTION 'splitting a shift is not authorized' USING ERRCODE = '42501';
  END IF;
  IF requested_assignment_id IS NULL OR cover_relation IS NULL OR expected_version IS NULL OR expected_version < 1 OR
     cover_start IS NULL OR cover_end IS NULL THEN
    RAISE EXCEPTION 'invalid split' USING ERRCODE = 'BM422';
  END IF;
  IF requested_reason IS NULL OR length(btrim(requested_reason)) NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'Give a short reason for the split.' USING ERRCODE = 'BM422';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(context.tenant_id::text || ':' || requested_location_id::text, 119119));
  SELECT * INTO command_state FROM bm.reserve_schedule_command(context.tenant_id, context.actor_id, 'schedule.assignment.split', command_key,
    jsonb_build_object('locationId', requested_location_id, 'assignmentId', requested_assignment_id, 'expectedVersion', expected_version,
      'coverRelation', cover_relation, 'coverStart', cover_start, 'coverEnd', cover_end, 'reason', btrim(requested_reason)));
  IF command_state.replayed THEN RETURN command_state.stored_response; END IF;

  SELECT a.* INTO target FROM bm.shift_assignments a
    JOIN bm.schedule_versions sv ON sv.tenant_id = a.tenant_id AND sv.location_id = a.location_id AND sv.id = a.schedule_version_id AND sv.status = 'published'
   WHERE a.tenant_id = context.tenant_id AND a.location_id = requested_location_id AND a.id = requested_assignment_id
   FOR UPDATE OF a;
  IF NOT FOUND OR target.state <> 'published' THEN RAISE EXCEPTION 'shift not found' USING ERRCODE = 'BM404'; END IF;
  IF target.version <> expected_version THEN RAISE EXCEPTION 'the shift changed; reload' USING ERRCODE = 'BM409'; END IF;
  IF EXISTS (SELECT 1 FROM bm.shift_split_parts p JOIN bm.shift_splits s ON s.tenant_id = p.tenant_id AND s.id = p.split_id
              WHERE p.tenant_id = context.tenant_id AND p.assignment_id = target.id AND s.status = 'active') THEN
    RAISE EXCEPTION 'This shift is already split. Undo the split first.' USING ERRCODE = 'BM409';
  END IF;
  IF target.resolved_start_at <= transaction_timestamp() THEN
    RAISE EXCEPTION 'This shift has started. Use Change this shift instead.' USING ERRCODE = 'BM422';
  END IF;
  IF bm.shift_has_records(context.tenant_id, target.id) THEN
    RAISE EXCEPTION 'Something is already recorded on this shift. Use Change this shift instead.' USING ERRCODE = 'BM422';
  END IF;
  IF EXISTS (SELECT 1 FROM bm.calendar_slot_assignments c JOIN bm.calendar_drafts d ON d.tenant_id = c.tenant_id AND d.location_id = c.location_id
               AND d.local_date = c.local_date AND d.position = c.position AND d.spot = c.spot
              WHERE c.tenant_id = context.tenant_id AND c.assignment_id = target.id) THEN
    RAISE EXCEPTION 'This spot has an unpublished change. Publish or discard it first.' USING ERRCODE = 'BM409';
  END IF;
  IF date_trunc('minute', cover_start) <> cover_start OR date_trunc('minute', cover_end) <> cover_end OR
     cover_start < target.local_start_at OR cover_end > target.local_end_at OR cover_end <= cover_start OR
     (cover_start = target.local_start_at AND cover_end = target.local_end_at) THEN
    RAISE EXCEPTION 'The covered part must be inside the shift and shorter than the whole shift.' USING ERRCODE = 'BM422';
  END IF;
  IF cover_relation = target.employee_location_assignment_id THEN
    RAISE EXCEPTION 'Pick someone else to cover.' USING ERRCODE = 'BM422';
  END IF;
  IF NOT bm.calendar_person_available(context.tenant_id, requested_location_id, cover_relation, cover_start::date) THEN
    RAISE EXCEPTION 'That person isn''t active at this location on that day.' USING ERRCODE = 'BM422';
  END IF;
  SELECT e.employee_membership_id INTO v_cover_membership FROM bm.employee_location_assignments e
   WHERE e.tenant_id = context.tenant_id AND e.id = cover_relation;
  v_cs := cover_start AT TIME ZONE target.timezone_snapshot; v_ce := cover_end AT TIME ZONE target.timezone_snapshot;
  IF EXISTS (SELECT 1 FROM bm.shift_assignments a
               JOIN bm.schedule_versions sv ON sv.tenant_id = a.tenant_id AND sv.location_id = a.location_id AND sv.id = a.schedule_version_id AND sv.status = 'published'
               JOIN bm.employee_location_assignments e ON e.tenant_id = a.tenant_id AND e.id = a.employee_location_assignment_id
              WHERE a.tenant_id = context.tenant_id AND a.state = 'published' AND e.employee_membership_id = v_cover_membership
                AND a.resolved_start_at < v_ce AND v_cs < a.resolved_end_at)
     OR EXISTS (SELECT 1 FROM bm.temporary_coverage_grants g
                  JOIN bm.employee_location_assignments e ON e.tenant_id = g.tenant_id AND e.id = g.employee_location_assignment_id
                 WHERE g.tenant_id = context.tenant_id AND g.status = 'active' AND e.employee_membership_id = v_cover_membership
                   AND g.starts_at < v_ce AND v_cs < g.ends_at) THEN
    RAISE EXCEPTION 'That person already works at that time.' USING ERRCODE = 'BM409';
  END IF;

  v_kind := CASE WHEN cover_start = target.local_start_at THEN 'start' WHEN cover_end = target.local_end_at THEN 'end' ELSE 'middle' END;
  IF v_kind = 'start' THEN
    v_parts := v_parts || bm.shift_split_insert_part(target, cover_relation, cover_start, cover_end, context.actor_id); v_roles := v_roles || 'cover'::text;
    v_main := bm.shift_split_insert_part(target, target.employee_location_assignment_id, cover_end, target.local_end_at, context.actor_id);
    v_parts := v_parts || v_main; v_roles := v_roles || 'main'::text;
  ELSE
    v_main := bm.shift_split_insert_part(target, target.employee_location_assignment_id, target.local_start_at, cover_start, context.actor_id);
    v_parts := v_parts || v_main; v_roles := v_roles || 'main'::text;
    v_parts := v_parts || bm.shift_split_insert_part(target, cover_relation, cover_start, cover_end, context.actor_id); v_roles := v_roles || 'cover'::text;
    IF v_kind = 'middle' THEN
      v_parts := v_parts || bm.shift_split_insert_part(target, target.employee_location_assignment_id, cover_end, target.local_end_at, context.actor_id);
      v_roles := v_roles || 'main'::text;
    END IF;
  END IF;
  -- The main person's first part takes over the calendar spot (bm.calendar_follow_override).
  UPDATE bm.shift_assignments SET state = 'superseded', superseded_by_assignment_id = v_main, version = version + 1,
         updated_at = transaction_timestamp()
   WHERE tenant_id = context.tenant_id AND id = target.id;
  INSERT INTO bm.shift_splits (tenant_id, id, location_id, original_assignment_id, main_relation_id, cover_relation_id, kind,
    local_cover_start, local_cover_end, reason, created_by_actor_id)
  VALUES (context.tenant_id, v_split, requested_location_id, target.id, target.employee_location_assignment_id, cover_relation, v_kind,
    cover_start, cover_end, btrim(requested_reason), context.actor_id);
  FOR i IN 1..cardinality(v_parts) LOOP
    INSERT INTO bm.shift_split_parts (tenant_id, split_id, location_id, assignment_id, part, role)
    VALUES (context.tenant_id, v_split, requested_location_id, v_parts[i], i, v_roles[i]);
  END LOOP;
  PERFORM bm.shift_split_announce(context.tenant_id, requested_location_id, target.schedule_version_id, target.local_assignment_date,
    context.actor_id, 'schedule.assignment.split', v_split);
  v_result := jsonb_build_object('status', 'split', 'split', bm.shift_split_view(context.tenant_id, v_main));
  PERFORM bm.complete_schedule_command(context.tenant_id, context.actor_id, 'schedule.assignment.split', command_key, v_result);
  RETURN v_result;
END $function$;

CREATE FUNCTION bm.undo_shift_split(requested_session_id uuid, requested_location_id uuid, requested_split_id uuid,
  expected_version integer, command_key text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE context record; command_state record; s bm.shift_splits%ROWTYPE; base bm.shift_assignments%ROWTYPE; part record;
  v_first uuid; v_restored uuid; v_result jsonb; v_os timestamp; v_oe timestamp; v_od date;
BEGIN
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id, NULL);
  IF NOT FOUND OR context.membership_id IS NULL OR context.support_grant_id IS NOT NULL OR NOT bm.schedule_action_authorized(
       context.tenant_id, context.actor_id, context.membership_id, NULL, requested_location_id, 'approve', true) THEN
    RAISE EXCEPTION 'undoing a split is not authorized' USING ERRCODE = '42501';
  END IF;
  IF requested_split_id IS NULL OR expected_version IS NULL OR expected_version < 1 THEN
    RAISE EXCEPTION 'invalid request' USING ERRCODE = 'BM422';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(context.tenant_id::text || ':' || requested_location_id::text, 119119));
  SELECT * INTO command_state FROM bm.reserve_schedule_command(context.tenant_id, context.actor_id, 'schedule.assignment.split_undo', command_key,
    jsonb_build_object('locationId', requested_location_id, 'splitId', requested_split_id, 'expectedVersion', expected_version));
  IF command_state.replayed THEN RETURN command_state.stored_response; END IF;
  SELECT * INTO s FROM bm.shift_splits WHERE tenant_id = context.tenant_id AND location_id = requested_location_id AND id = requested_split_id FOR UPDATE;
  IF NOT FOUND OR s.status <> 'active' THEN RAISE EXCEPTION 'split not found' USING ERRCODE = 'BM404'; END IF;
  IF s.version <> expected_version THEN RAISE EXCEPTION 'the split changed; reload' USING ERRCODE = 'BM409'; END IF;
  FOR part IN SELECT a.id, a.state, a.resolved_start_at, q.part FROM bm.shift_split_parts q
                JOIN bm.shift_assignments a ON a.tenant_id = q.tenant_id AND a.id = q.assignment_id
               WHERE q.tenant_id = context.tenant_id AND q.split_id = s.id ORDER BY q.part FOR UPDATE OF a LOOP
    IF part.state <> 'published' THEN
      RAISE EXCEPTION 'Part of this split was already changed or removed, so it can''t be undone.' USING ERRCODE = 'BM409';
    END IF;
    IF part.resolved_start_at <= transaction_timestamp() OR bm.shift_has_records(context.tenant_id, part.id) THEN
      RAISE EXCEPTION 'Part of this split has started or has something recorded, so it can''t be undone.' USING ERRCODE = 'BM422';
    END IF;
  END LOOP;
  SELECT o.local_start_at, o.local_end_at, o.local_assignment_date INTO v_os, v_oe, v_od
    FROM bm.shift_assignments o WHERE o.tenant_id = context.tenant_id AND o.id = s.original_assignment_id;
  SELECT q.assignment_id INTO v_first FROM bm.shift_split_parts q
   WHERE q.tenant_id = context.tenant_id AND q.split_id = s.id AND q.role = 'main' ORDER BY q.part LIMIT 1;
  -- One shift again, for the main person: it takes over the spot from the main person's first part.
  SELECT a.* INTO base FROM bm.shift_assignments a WHERE a.tenant_id = context.tenant_id AND a.id = v_first;
  v_restored := bm.shift_split_insert_part(base, s.main_relation_id, v_os, v_oe, context.actor_id);
  UPDATE bm.shift_assignments SET state = 'superseded', superseded_by_assignment_id = v_restored, version = version + 1,
         updated_at = transaction_timestamp()
   WHERE tenant_id = context.tenant_id AND id = v_first;
  UPDATE bm.shift_assignments SET state = 'revoked', revoked_by_actor_id = context.actor_id, revoked_at = transaction_timestamp(),
         version = version + 1, updated_at = transaction_timestamp()
   WHERE tenant_id = context.tenant_id AND id IN (SELECT q.assignment_id FROM bm.shift_split_parts q
                                                   WHERE q.tenant_id = context.tenant_id AND q.split_id = s.id AND q.assignment_id <> v_first);
  UPDATE bm.shift_splits SET status = 'undone', version = version + 1, restored_assignment_id = v_restored,
         undone_by_actor_id = context.actor_id, undone_at = transaction_timestamp()
   WHERE tenant_id = context.tenant_id AND id = s.id;
  PERFORM bm.shift_split_announce(context.tenant_id, requested_location_id, base.schedule_version_id, v_od,
    context.actor_id, 'schedule.assignment.split_undone', s.id);
  v_result := jsonb_build_object('status', 'undone', 'split_id', s.id, 'assignment_id', v_restored);
  PERFORM bm.complete_schedule_command(context.tenant_id, context.actor_id, 'schedule.assignment.split_undo', command_key, v_result);
  RETURN v_result;
END $function$;

-- A split spot keeps its parts together: no draft over it, and Remove shift refuses its parts.
CREATE FUNCTION bm.calendar_draft_not_over_split() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
BEGIN
  IF bm.shift_split_view(NEW.tenant_id, bm.calendar_live_occupant(NEW.tenant_id, NEW.location_id, NEW.local_date, NEW.position, NEW.spot)) IS NOT NULL THEN
    RAISE EXCEPTION 'This shift is split. Undo the split before changing who works it.' USING ERRCODE = 'BM409';
  END IF;
  RETURN NEW;
END $function$;
CREATE TRIGGER calendar_drafts_not_over_split BEFORE INSERT OR UPDATE ON bm.calendar_drafts
  FOR EACH ROW EXECUTE FUNCTION bm.calendar_draft_not_over_split();

DO $patch$
DECLARE body text; spec text[]; item record;
BEGIN
  FOR item IN SELECT * FROM (VALUES
    ('bm.list_calendar(uuid,uuid,date,date)', ARRAY[
      ['''person'', bm.record_person_name(context.tenant_id, v_pub.relation));',
       '''person'', bm.record_person_name(context.tenant_id, v_pub.relation), ''version'', v_pub.version, ''split'', bm.shift_split_view(context.tenant_id, v_pub.assignment_id));'],
      ['SELECT a.id AS assignment_id, a.employee_location_assignment_id AS relation, (a.overlap_approved_at IS NOT NULL) AS overlap',
       'SELECT a.id AS assignment_id, a.employee_location_assignment_id AS relation, (a.overlap_approved_at IS NOT NULL) AS overlap, a.version AS version'],
      ['AND NOT EXISTS (SELECT 1 FROM bm.calendar_slot_assignments c WHERE c.tenant_id = a.tenant_id AND c.assignment_id = a.id);',
       'AND NOT EXISTS (SELECT 1 FROM bm.calendar_slot_assignments c WHERE c.tenant_id = a.tenant_id AND c.assignment_id = a.id)
       AND NOT EXISTS (SELECT 1 FROM bm.shift_split_parts sp WHERE sp.tenant_id = a.tenant_id AND sp.assignment_id = a.id);'],
      ['''local_end'', a.local_end_at, ''person'', bm.record_person_name(a.tenant_id, a.employee_location_assignment_id))',
       '''local_end'', a.local_end_at, ''person'', bm.record_person_name(a.tenant_id, a.employee_location_assignment_id), ''version'', a.version)']]),
    ('bm.list_shifts_outside_calendar(uuid,uuid)', ARRAY[
      ['AND NOT EXISTS (SELECT 1 FROM bm.calendar_slot_assignments c WHERE c.tenant_id = a.tenant_id AND c.assignment_id = a.id);',
       'AND NOT EXISTS (SELECT 1 FROM bm.calendar_slot_assignments c WHERE c.tenant_id = a.tenant_id AND c.assignment_id = a.id)
     AND NOT EXISTS (SELECT 1 FROM bm.shift_split_parts sp WHERE sp.tenant_id = a.tenant_id AND sp.assignment_id = a.id);']]),
    ('bm.remove_shifts_outside_calendar(uuid,uuid,uuid[],text)', ARRAY[
      ['AND NOT EXISTS (SELECT 1 FROM bm.calendar_slot_assignments c WHERE c.tenant_id = a.tenant_id AND c.assignment_id = a.id)',
       'AND NOT EXISTS (SELECT 1 FROM bm.calendar_slot_assignments c WHERE c.tenant_id = a.tenant_id AND c.assignment_id = a.id)
       AND NOT EXISTS (SELECT 1 FROM bm.shift_split_parts sp WHERE sp.tenant_id = a.tenant_id AND sp.assignment_id = a.id)']]),
    ('bm.remove_shift_assignment(uuid,uuid,uuid,integer,text,text)', ARRAY[
      ['  IF bm.shift_has_records(context.tenant_id, requested_assignment_id) THEN',
       '  IF bm.shift_split_view(context.tenant_id, requested_assignment_id) IS NOT NULL THEN
    RAISE EXCEPTION ''This shift is split. Undo the split first.'' USING ERRCODE = ''BM409'';
  END IF;
  IF bm.shift_has_records(context.tenant_id, requested_assignment_id) THEN']])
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

DO $own$
DECLARE f record;
BEGIN
  FOR f IN SELECT p.oid::regprocedure AS signature FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'bm' AND p.proname IN ('shift_split_view', 'shift_split_insert_part', 'shift_split_announce', 'split_shift', 'undo_shift_split',
      'calendar_draft_not_over_split', 'list_calendar', 'list_shifts_outside_calendar', 'remove_shifts_outside_calendar', 'remove_shift_assignment') LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f.signature);
  END LOOP;
END $own$;
REVOKE ALL ON FUNCTION bm.shift_split_view(uuid, uuid), bm.shift_split_insert_part(bm.shift_assignments, uuid, timestamp, timestamp, uuid),
  bm.shift_split_announce(uuid, uuid, uuid, date, uuid, text, uuid), bm.calendar_draft_not_over_split(),
  bm.split_shift(uuid, uuid, uuid, integer, uuid, timestamp, timestamp, text, text), bm.undo_shift_split(uuid, uuid, uuid, integer, text)
  FROM PUBLIC, bm_app, bm_worker;
GRANT EXECUTE ON FUNCTION bm.split_shift(uuid, uuid, uuid, integer, uuid, timestamp, timestamp, text, text),
  bm.undo_shift_split(uuid, uuid, uuid, integer, text) TO bm_app;
REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;

INSERT INTO bm.customer_export_registry(schema_name, table_name, columns, row_scope, actor_column, excluded_fields, reason) VALUES
  ('bm', 'shift_splits', ARRAY['tenant_id','id','location_id','original_assignment_id','main_relation_id','cover_relation_id','kind','local_cover_start',
    'local_cover_end','reason','status','version','restored_assignment_id','created_by_actor_id','created_at','undone_by_actor_id','undone_at']::text[],
    'tenant', NULL, ARRAY[]::text[], 'Shifts split between two people, and when a split was undone.'),
  ('bm', 'shift_split_parts', ARRAY['tenant_id','split_id','location_id','assignment_id','part','role']::text[],
    'tenant', NULL, ARRAY[]::text[], 'The published shifts each split is made of.');
DO $split_export$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['shift_splits', 'shift_split_parts'] LOOP
    EXECUTE format('GRANT SELECT ON bm.%I TO bm_bootstrap_owner', table_name);
    EXECUTE format('CREATE POLICY customer_export_reader ON bm.%I FOR SELECT TO bm_bootstrap_owner USING(tenant_id=NULLIF(current_setting(''app.customer_export_tenant'',true),'''')::uuid)', table_name);
  END LOOP;
END $split_export$;
