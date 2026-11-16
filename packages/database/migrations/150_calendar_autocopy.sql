-- Automatic "copy last week" for the shift calendar (owner request, 16 Nov 2026).
--  * A switch per location, ON by default (no row = on). When on, 3 days before a week starts (Friday, with weeks starting
--    Monday), if that coming week has no published shifts and no drafts at all, last week's people are copied into it and
--    PUBLISHED, so a manager who forgot is covered. A week that already has anything in it is never touched.
--  * Same rules as the Copy last week button: a person who is no longer at the location (or cannot be there that day) is
--    skipped and the spot stays empty; a day without that shift, or a spot above the people needed, is skipped. Also skipped:
--    a person who would be double-booked at another location or already covered elsewhere.
--  * Runs from the worker (bm.calendar_autocopy), once per location per week (bm.calendar_autocopy_runs). The publish is
--    recorded under the person who last changed the switch, else the business's primary owner. Employees get the usual
--    "Schedule updated" notice from the publish; owners and managers also get 'schedule_autocopy' ("copied automatically").
-- Append-only: earlier migrations are untouched.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE TABLE bm.calendar_autocopy_settings (
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  updated_by_actor_id uuid REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  updated_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, location_id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT
);
CREATE TABLE bm.calendar_autocopy_runs (
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  week_start date NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('copied', 'week_not_empty', 'nothing_to_copy')),
  copied integer NOT NULL DEFAULT 0,
  skipped integer NOT NULL DEFAULT 0,
  schedule_version_id uuid,
  ran_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, location_id, week_start),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT
);
DO $t$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['calendar_autocopy_settings', 'calendar_autocopy_runs'] LOOP
    EXECUTE format('ALTER TABLE bm.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE bm.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY executor ON bm.%I TO bm_queue_executor USING (true) WITH CHECK (true)', t);
    EXECUTE format('REVOKE ALL ON bm.%I FROM PUBLIC, bm_app, bm_worker', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON bm.%I TO bm_queue_executor', t);
  END LOOP;
END $t$;

-- Read: the switch and the last automatic copy. Anyone who may edit the calendar at the location.
CREATE FUNCTION bm.calendar_autocopy_read(requested_session_id uuid, requested_location_id uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE context record; v_on boolean; v_run record;
BEGIN
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id, NULL);
  IF NOT FOUND OR context.membership_id IS NULL OR context.support_grant_id IS NOT NULL OR NOT bm.schedule_action_authorized(
       context.tenant_id, context.actor_id, context.membership_id, NULL, requested_location_id, 'create', true) THEN
    RAISE EXCEPTION 'calendar is not authorized' USING ERRCODE = '42501';
  END IF;
  SELECT s.enabled INTO v_on FROM bm.calendar_autocopy_settings s
   WHERE s.tenant_id = context.tenant_id AND s.location_id = requested_location_id;
  SELECT r.week_start, r.copied, r.skipped INTO v_run FROM bm.calendar_autocopy_runs r
   WHERE r.tenant_id = context.tenant_id AND r.location_id = requested_location_id AND r.outcome = 'copied'
   ORDER BY r.week_start DESC LIMIT 1;
  RETURN jsonb_build_object('enabled', COALESCE(v_on, true),
    'last', CASE WHEN v_run.week_start IS NULL THEN NULL ELSE jsonb_build_object(
      'week_start', v_run.week_start, 'copied', v_run.copied, 'skipped', v_run.skipped) END);
END $function$;

CREATE FUNCTION bm.calendar_autocopy_set(requested_session_id uuid, requested_location_id uuid, requested_enabled boolean) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE context record;
BEGIN
  IF requested_enabled IS NULL THEN RAISE EXCEPTION 'invalid calendar autocopy' USING ERRCODE = 'BM422'; END IF;
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id, NULL);
  IF NOT FOUND OR context.membership_id IS NULL OR context.support_grant_id IS NOT NULL OR NOT bm.schedule_action_authorized(
       context.tenant_id, context.actor_id, context.membership_id, NULL, requested_location_id, 'create', true) THEN
    RAISE EXCEPTION 'calendar is not authorized' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM bm.locations l WHERE l.tenant_id = context.tenant_id AND l.id = requested_location_id) THEN
    RAISE EXCEPTION 'location not found' USING ERRCODE = 'BM404';
  END IF;
  INSERT INTO bm.calendar_autocopy_settings (tenant_id, location_id, enabled, updated_by_actor_id)
  VALUES (context.tenant_id, requested_location_id, requested_enabled, context.actor_id)
  ON CONFLICT (tenant_id, location_id) DO UPDATE
    SET enabled = EXCLUDED.enabled, updated_by_actor_id = EXCLUDED.updated_by_actor_id, updated_at = transaction_timestamp();
  INSERT INTO bm.audit_events (tenant_id, id, location_id, actor_id, action, record_type, record_id, record_version, details)
  VALUES (context.tenant_id, gen_random_uuid(), requested_location_id, context.actor_id,
          'schedule.calendar.autocopy.changed', 'location', requested_location_id, 1,
          jsonb_build_object('actor_kind', 'user', 'enabled', requested_enabled));
  RETURN jsonb_build_object('enabled', requested_enabled);
END $function$;

-- Worker: for every location with the switch on (the default), fill an empty coming week. as_of is for tests.
CREATE FUNCTION bm.calendar_autocopy(as_of timestamptz DEFAULT NULL) RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE
  c record; local_now timestamp; v_week date; v_actor uuid; v_i integer; v_n integer; v_src date; v_dst date; v_shift jsonb;
  v_position smallint; v_spot smallint; v_relation uuid; v_slot jsonb; v_membership uuid; v_rs timestamptz; v_re timestamptz;
  v_copied integer; v_skipped integer; v_picks jsonb; d jsonb; v_ok boolean; v_k integer;
  v_acc_m uuid[]; v_acc_s timestamptz[]; v_acc_e timestamptz[];
  settings_row bm.schedule_location_settings%ROWTYPE; current_version bm.schedule_versions%ROWTYPE;
  v_new uuid; v_snapshot uuid; v_grace integer; v_loc record; v_new_assignment uuid; v_assigned uuid[]; v_carried integer;
  v_resulting integer; v_periods jsonb; v_period jsonb; v_event uuid; done integer := 0;
BEGIN
  FOR c IN SELECT l.tenant_id, l.id AS location_id, l.timezone, l.version AS location_version,
                  COALESCE(s.enabled, true) AS enabled, s.updated_by_actor_id
             FROM bm.locations l
             LEFT JOIN bm.calendar_autocopy_settings s ON s.tenant_id = l.tenant_id AND s.location_id = l.id
            ORDER BY l.tenant_id, l.id LOOP
    CONTINUE WHEN NOT c.enabled;
    PERFORM set_config('app.tenant_id', c.tenant_id::text, true);
    local_now := COALESCE(as_of, clock_timestamp()) AT TIME ZONE c.timezone;
    -- Weeks start on Monday. From Friday on, the coming Monday is within 3 days.
    CONTINUE WHEN extract(isodow FROM local_now)::integer < 5;
    v_week := local_now::date + (8 - extract(isodow FROM local_now)::integer);
    CONTINUE WHEN EXISTS (SELECT 1 FROM bm.calendar_autocopy_runs r WHERE r.tenant_id = c.tenant_id AND r.location_id = c.location_id AND r.week_start = v_week);
    BEGIN
      PERFORM pg_advisory_xact_lock(hashtextextended(c.tenant_id::text || ':' || c.location_id::text, 119119));
      CONTINUE WHEN EXISTS (SELECT 1 FROM bm.calendar_autocopy_runs r WHERE r.tenant_id = c.tenant_id AND r.location_id = c.location_id AND r.week_start = v_week);
      -- Anything already there (published or drafted) means the manager has it: leave the week alone.
      IF EXISTS (SELECT 1 FROM bm.calendar_drafts dr WHERE dr.tenant_id = c.tenant_id AND dr.location_id = c.location_id
                    AND dr.local_date BETWEEN v_week AND v_week + 6)
         OR EXISTS (SELECT 1 FROM bm.shift_assignments a
                      JOIN bm.schedule_versions sv ON sv.tenant_id = a.tenant_id AND sv.location_id = a.location_id
                       AND sv.id = a.schedule_version_id AND sv.status = 'published'
                     WHERE a.tenant_id = c.tenant_id AND a.location_id = c.location_id AND a.state = 'published'
                       AND a.local_assignment_date BETWEEN v_week AND v_week + 6) THEN
        INSERT INTO bm.calendar_autocopy_runs (tenant_id, location_id, week_start, outcome) VALUES (c.tenant_id, c.location_id, v_week, 'week_not_empty');
        CONTINUE;
      END IF;
      -- Who the publish is recorded under.
      v_actor := NULL;
      IF c.updated_by_actor_id IS NOT NULL AND EXISTS (SELECT 1 FROM bm_auth.users u WHERE u.id = c.updated_by_actor_id AND u.status = 'active') THEN
        v_actor := c.updated_by_actor_id;
      END IF;
      IF v_actor IS NULL THEN
        SELECT m.user_id INTO v_actor FROM bm.tenant_memberships m
          JOIN bm_auth.users u ON u.id = m.user_id AND u.status = 'active'
         WHERE m.tenant_id = c.tenant_id AND m.role = 'primary_owner' AND m.status = 'active' ORDER BY m.id LIMIT 1;
      END IF;
      IF v_actor IS NULL THEN
        INSERT INTO bm.calendar_autocopy_runs (tenant_id, location_id, week_start, outcome) VALUES (c.tenant_id, c.location_id, v_week, 'nothing_to_copy');
        CONTINUE;
      END IF;

      v_picks := '[]'::jsonb; v_copied := 0; v_skipped := 0; v_acc_m := ARRAY[]::uuid[]; v_acc_s := ARRAY[]::timestamptz[]; v_acc_e := ARRAY[]::timestamptz[];
      FOR v_i IN 0..6 LOOP
        v_src := v_week - 7 + v_i; v_dst := v_week + v_i;
        FOR v_shift IN SELECT t.e FROM jsonb_array_elements(bm.calendar_day_shifts(c.tenant_id, c.location_id, v_src)) AS t(e) LOOP
          v_position := (v_shift->>'position')::smallint;
          FOR v_n IN 1..(v_shift->>'staff_needed')::integer + 5 LOOP
            v_spot := v_n::smallint;
            v_relation := NULL;
            SELECT a.employee_location_assignment_id INTO v_relation FROM bm.shift_assignments a
             WHERE a.tenant_id = c.tenant_id AND a.id = bm.calendar_live_occupant(c.tenant_id, c.location_id, v_src, v_position, v_spot);
            CONTINUE WHEN v_relation IS NULL;
            BEGIN
              v_slot := bm.calendar_slot(c.tenant_id, c.location_id, v_dst, v_position);
            EXCEPTION WHEN SQLSTATE 'BM422' THEN
              v_slot := NULL;
            END;
            IF v_slot IS NULL OR (v_slot->>'resolved_start')::timestamptz <= transaction_timestamp() OR
               v_spot > (v_slot->>'staff_needed')::integer OR
               NOT bm.calendar_person_available(c.tenant_id, c.location_id, v_relation, v_dst) THEN
              v_skipped := v_skipped + 1; CONTINUE;
            END IF;
            SELECT e.employee_membership_id INTO v_membership FROM bm.employee_location_assignments e
             WHERE e.tenant_id = c.tenant_id AND e.id = v_relation;
            v_rs := (v_slot->>'resolved_start')::timestamptz; v_re := (v_slot->>'resolved_end')::timestamptz;
            -- Never double-book: another published shift, a coverage grant, or an earlier pick in this copy.
            v_ok := NOT EXISTS (
              SELECT 1 FROM bm.shift_assignments a
                JOIN bm.schedule_versions sv ON sv.tenant_id = a.tenant_id AND sv.location_id = a.location_id
                 AND sv.id = a.schedule_version_id AND sv.status = 'published'
                JOIN bm.employee_location_assignments e ON e.tenant_id = a.tenant_id AND e.location_id = a.location_id
                 AND e.id = a.employee_location_assignment_id
               WHERE a.tenant_id = c.tenant_id AND a.state = 'published' AND e.employee_membership_id = v_membership
                 AND a.resolved_start_at < v_re AND v_rs < a.resolved_end_at)
              AND NOT EXISTS (SELECT 1 FROM bm.temporary_coverage_grants g
                               WHERE g.tenant_id = c.tenant_id AND g.employee_location_assignment_id = v_relation
                                 AND g.status = 'active' AND g.starts_at < v_re AND v_rs < g.ends_at);
            IF v_ok THEN
              FOR v_k IN 1..COALESCE(cardinality(v_acc_m), 0) LOOP
                IF v_acc_m[v_k] = v_membership AND v_acc_s[v_k] < v_re AND v_rs < v_acc_e[v_k] THEN v_ok := false; END IF;
              END LOOP;
            END IF;
            IF NOT v_ok THEN v_skipped := v_skipped + 1; CONTINUE; END IF;
            v_acc_m := v_acc_m || v_membership; v_acc_s := v_acc_s || v_rs; v_acc_e := v_acc_e || v_re;
            v_picks := v_picks || jsonb_build_array(jsonb_build_object('date', v_dst, 'position', v_position, 'spot', v_spot,
              'relation', v_relation, 'slot', v_slot));
            v_copied := v_copied + 1;
          END LOOP;
        END LOOP;
      END LOOP;

      IF v_copied = 0 THEN
        INSERT INTO bm.calendar_autocopy_runs (tenant_id, location_id, week_start, outcome, skipped) VALUES (c.tenant_id, c.location_id, v_week, 'nothing_to_copy', v_skipped);
        CONTINUE;
      END IF;

      -- Publish them as one new schedule version, the way Publish does.
      SELECT * INTO settings_row FROM bm.schedule_location_settings s WHERE s.tenant_id = c.tenant_id AND s.location_id = c.location_id FOR UPDATE;
      IF NOT FOUND THEN
        INSERT INTO bm.schedule_location_settings (tenant_id, location_id, updated_by_actor_id) VALUES (c.tenant_id, c.location_id, v_actor) RETURNING * INTO settings_row;
      END IF;
      SELECT * INTO current_version FROM bm.schedule_versions sv
       WHERE sv.tenant_id = c.tenant_id AND sv.location_id = c.location_id AND sv.status = 'published' FOR UPDATE;
      SELECT COALESCE((SELECT a.grace_minutes * 60 FROM bm.location_shift_access a WHERE a.tenant_id = c.tenant_id AND a.location_id = c.location_id), 3600) INTO v_grace;
      v_new := gen_random_uuid(); v_snapshot := gen_random_uuid(); v_event := gen_random_uuid();
      INSERT INTO bm.schedule_configuration_snapshots (tenant_id, id, location_id, timezone, location_version, settings_version,
        grace_before_seconds, grace_after_seconds, created_by_actor_id)
      VALUES (c.tenant_id, v_snapshot, c.location_id, c.timezone, c.location_version, settings_row.version,
        settings_row.default_grace_before_seconds, settings_row.default_grace_after_seconds, v_actor);
      INSERT INTO bm.schedule_versions (tenant_id, id, location_id, configuration_snapshot_id, based_on_published_schedule_version_id, label, created_by_actor_id)
      VALUES (c.tenant_id, v_new, c.location_id, v_snapshot, current_version.id, 'Automatic copy ' || to_char(v_week, 'YYYY-MM-DD'), v_actor);
      v_carried := 0;
      IF current_version.id IS NOT NULL THEN
        PERFORM set_config('bm.calendar_carry', v_new::text, true);
        UPDATE bm.shift_assignments a SET schedule_version_id = v_new, version = a.version + 1, updated_at = transaction_timestamp()
         WHERE a.tenant_id = c.tenant_id AND a.location_id = c.location_id AND a.schedule_version_id = current_version.id AND a.state = 'published';
        GET DIAGNOSTICS v_carried = ROW_COUNT;
        PERFORM set_config('bm.calendar_carry', '', true);
      END IF;
      v_assigned := ARRAY[]::uuid[]; v_periods := '[]'::jsonb;
      FOR d IN SELECT t.e FROM jsonb_array_elements(v_picks) AS t(e) LOOP
        v_slot := d->'slot'; v_new_assignment := gen_random_uuid();
        INSERT INTO bm.shift_assignments (tenant_id, id, location_id, employee_location_assignment_id, schedule_version_id,
          configuration_snapshot_id, local_assignment_date, local_start_at, local_end_at, resolved_start_at, resolved_end_at,
          timezone_snapshot, start_utc_offset_seconds, end_utc_offset_seconds, grace_before_seconds, grace_after_seconds,
          created_by_actor_id, published_by_actor_id)
        VALUES (c.tenant_id, v_new_assignment, c.location_id, (d->>'relation')::uuid, v_new, v_snapshot, (d->>'date')::date,
          (v_slot->>'local_start')::timestamp, (v_slot->>'local_end')::timestamp,
          (v_slot->>'resolved_start')::timestamptz, (v_slot->>'resolved_end')::timestamptz, c.timezone,
          (v_slot->>'start_offset')::integer, (v_slot->>'end_offset')::integer, v_grace, v_grace, v_actor, v_actor);
        INSERT INTO bm.shift_assignment_responsibilities (tenant_id, location_id, shift_assignment_id, responsibility)
        SELECT c.tenant_id, c.location_id, v_new_assignment, duty.value FROM jsonb_array_elements_text(v_slot->'duties') AS duty(value);
        INSERT INTO bm.calendar_slot_assignments (tenant_id, location_id, assignment_id, local_date, position, spot)
        VALUES (c.tenant_id, c.location_id, v_new_assignment, (d->>'date')::date, (d->>'position')::smallint, (d->>'spot')::smallint);
        v_assigned := v_assigned || v_new_assignment;
        v_period := jsonb_build_object('location_id', c.location_id, 'business_date', d->>'date', 'pnc_window_id', NULL, 'pnc_machine_ids', jsonb_build_array());
        IF NOT v_periods @> jsonb_build_array(v_period) THEN v_periods := v_periods || jsonb_build_array(v_period); END IF;
      END LOOP;
      IF current_version.id IS NOT NULL THEN
        UPDATE bm.schedule_versions sv SET status = 'superseded', superseded_by_schedule_version_id = v_new, version = sv.version + 1, updated_at = transaction_timestamp()
         WHERE sv.tenant_id = c.tenant_id AND sv.location_id = c.location_id AND sv.id <> v_new AND sv.status = 'published';
      END IF;
      UPDATE bm.schedule_versions sv SET status = 'published', published_by_actor_id = v_actor, published_at = transaction_timestamp(),
             version = sv.version + 1, updated_at = transaction_timestamp()
       WHERE sv.tenant_id = c.tenant_id AND sv.id = v_new RETURNING sv.version INTO v_resulting;
      INSERT INTO bm.audit_events (tenant_id, id, location_id, actor_id, action, record_type, record_id, record_version, details)
      VALUES (c.tenant_id, gen_random_uuid(), c.location_id, v_actor, 'schedule.calendar.autocopied', 'schedule_version', v_new, v_resulting,
              jsonb_build_object('actor_kind', 'user', 'automatic', true, 'week_start', v_week, 'assigned', cardinality(v_assigned),
                                 'skipped', v_skipped, 'carried', v_carried));
      INSERT INTO bm.outbox_events (tenant_id, id, location_id, aggregate_type, aggregate_id, aggregate_version, event_type, schema_version, payload)
      VALUES (c.tenant_id, v_event, c.location_id, 'schedule', v_new, v_resulting, 'schedule.published.v1', 1,
              jsonb_build_object('record_id', v_new, 'record_kind', 'schedule', 'previous_version', COALESCE(current_version.version, 0),
                                 'new_version', v_resulting, 'affected_periods', v_periods, 'change', 'published'));
      INSERT INTO bm.calendar_autocopy_runs (tenant_id, location_id, week_start, outcome, copied, skipped, schedule_version_id)
      VALUES (c.tenant_id, c.location_id, v_week, 'copied', v_copied, v_skipped, v_new);
      PERFORM bm.notification_fanout(c.tenant_id, c.location_id, 'schedule-autocopy:' || c.location_id::text || ':' || v_week::text, NULL,
        'schedule_autocopy', 'schedule', v_new, jsonb_build_object('kind', 'service', 'service', 'schedule-autocopy-v1'));
      done := done + 1;
    EXCEPTION WHEN OTHERS THEN
      -- One location's problem must not stop the others; it is tried again on the next run.
      RAISE WARNING 'calendar autocopy failed for a location: %', SQLERRM;
    END;
  END LOOP;
  RETURN done;
END $function$;

-- Notices: the new kind, its title, who gets it (owners and managers who can see schedules), and where it opens.
ALTER TABLE bm.notification_inbox DROP CONSTRAINT notification_inbox_kind_check;
ALTER TABLE bm.notification_inbox ADD CONSTRAINT notification_inbox_kind_check CHECK (kind IN (
  'correction','report_revision','pnc_issue','fuel_issue','advance','void_summary','source_failure',
  'schedule_change','import','owner_confirmation','report_replaced','pos_report_due','pos_report_missing',
  'cash_over_limit','fuel_variance','pnc_receipt_check','schedule_autocopy'));

DO $patch$
DECLARE original text; anchor text;
BEGIN
  original := pg_get_functiondef('bm.notification_project(bm.notification_inbox)'::regprocedure);
  anchor := 'WHEN ''pnc_receipt_check'' THEN ''A PNC receipt needs its total typed''';
  IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN
    RAISE EXCEPTION 'Unexpected notification_project definition';
  END IF;
  EXECUTE replace(original, anchor, anchor || ' WHEN ''schedule_autocopy'' THEN ''Next week was copied from last week''');

  original := pg_get_functiondef('bm.notification_allowed(bm.notification_inbox)'::regprocedure);
  anchor := ' IF n.kind=''schedule_change'' AND m.role=''employee'' THEN';
  IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN
    RAISE EXCEPTION 'Unexpected notification_allowed definition';
  END IF;
  EXECUTE replace(original, anchor, ' IF n.kind=''schedule_autocopy'' THEN
  IF m.role NOT IN(''primary_owner'',''partner'',''manager'') THEN RETURN false; END IF;
  RETURN bm.notification_feature_allowed(n.tenant_id,m.id,n.location_id,''schedules'',ARRAY[''schedule'']);
 END IF;' || anchor);

  original := pg_get_functiondef('bm.notification_detail(uuid,uuid,boolean)'::regprocedure);
  anchor := 'WHEN n.kind=''schedule_change'' THEN ''/schedule''';
  IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN
    RAISE EXCEPTION 'Unexpected notification_detail definition';
  END IF;
  EXECUTE replace(original, anchor, 'WHEN n.kind IN(''schedule_change'',''schedule_autocopy'') THEN ''/schedule''');
END
$patch$;

ALTER FUNCTION bm.calendar_autocopy_read(uuid,uuid) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.calendar_autocopy_set(uuid,uuid,boolean) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.calendar_autocopy(timestamptz) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.calendar_autocopy_read(uuid,uuid) FROM PUBLIC, bm_worker;
REVOKE ALL ON FUNCTION bm.calendar_autocopy_set(uuid,uuid,boolean) FROM PUBLIC, bm_worker;
REVOKE ALL ON FUNCTION bm.calendar_autocopy(timestamptz) FROM PUBLIC, bm_app;
GRANT EXECUTE ON FUNCTION bm.calendar_autocopy_read(uuid,uuid) TO bm_app;
GRANT EXECUTE ON FUNCTION bm.calendar_autocopy_set(uuid,uuid,boolean) TO bm_app;
GRANT EXECUTE ON FUNCTION bm.calendar_autocopy(timestamptz) TO bm_worker;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
