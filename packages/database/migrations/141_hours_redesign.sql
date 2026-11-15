-- Hours redesign (owner, 14 Nov 2026).
--  * Each location has Hours settings: how many minutes still count as on time (5 by default), and when the
--    employee's clock-in and clock-out reminders appear (15 minutes before the shift, 10 minutes before its end).
--    Owners and partners, and managers with Operations settings authority at the location, can change them.
--  * One read for the team week across every location the person can see (bm.hours_team_week) and one for the
--    employee's own week (bm.hours_my_week). For each shift: planned and recorded times, late and early-leave
--    minutes, and the paid time. Within the on-time minutes the paid time is the scheduled time; a late clock-in
--    is still reported however small. Time before a shift start or after its end is paid only through an approved
--    extra-time request (unscheduled work), which already becomes its own time record.
--  * Clock in now opens up to two hours before a shift starts. The real start is kept on the clock; the saved
--    time record still starts at the shift start, and the early minutes can be asked for as extra time.
-- Append-only: earlier migrations are untouched.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE TABLE bm.location_hours_settings (
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  on_time_minutes smallint NOT NULL DEFAULT 5 CHECK (on_time_minutes BETWEEN 0 AND 60),
  clock_in_reminder_minutes smallint NOT NULL DEFAULT 15 CHECK (clock_in_reminder_minutes BETWEEN 0 AND 120),
  clock_out_reminder_minutes smallint NOT NULL DEFAULT 10 CHECK (clock_out_reminder_minutes BETWEEN 0 AND 120),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_by uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  updated_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, location_id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT
);
ALTER TABLE bm.location_hours_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE bm.location_hours_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY executor ON bm.location_hours_settings TO bm_queue_executor USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE ON bm.location_hours_settings TO bm_queue_executor;

-- A location's settings, with the defaults when none were saved.
CREATE FUNCTION bm.hours_settings_of(t uuid, loc uuid)
RETURNS TABLE (on_time_minutes integer, clock_in_reminder_minutes integer, clock_out_reminder_minutes integer, version integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT COALESCE(s.on_time_minutes, 5)::integer, COALESCE(s.clock_in_reminder_minutes, 15)::integer,
         COALESCE(s.clock_out_reminder_minutes, 10)::integer, COALESCE(s.version, 0)
    FROM (SELECT 1) AS one
    LEFT JOIN bm.location_hours_settings s ON s.tenant_id = t AND s.location_id = loc
$function$;

CREATE FUNCTION bm.hours_settings_json(t uuid, loc uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT jsonb_build_object('location_id', loc, 'on_time_minutes', s.on_time_minutes,
    'clock_in_reminder_minutes', s.clock_in_reminder_minutes, 'clock_out_reminder_minutes', s.clock_out_reminder_minutes,
    'version', s.version)
    FROM bm.hours_settings_of(t, loc) s
$function$;

-- Paid seconds for one time record: within the on-time minutes of the shift start (late) or end (left early) the
-- scheduled time is paid; otherwise the recorded time. Breaks are always taken off.
CREATE FUNCTION bm.hours_paid_seconds(planned_start timestamptz, planned_end timestamptz, starts timestamptz,
  ends timestamptz, break_seconds numeric, on_time_minutes integer) RETURNS numeric
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $function$
  SELECT GREATEST(0::numeric, EXTRACT(EPOCH FROM
      (CASE WHEN planned_end IS NOT NULL AND ends <= planned_end AND ends >= planned_end - make_interval(mins => on_time_minutes)
            THEN planned_end ELSE ends END) -
      (CASE WHEN planned_start IS NOT NULL AND starts >= planned_start AND starts <= planned_start + make_interval(mins => on_time_minutes)
            THEN planned_start ELSE starts END))::numeric - COALESCE(break_seconds, 0))
$function$;

-- The week (Monday to Sunday in each location's time zone) for the given employee-location records.
CREATE FUNCTION bm.hours_week_people(t uuid, rel_ids uuid[], week date) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  WITH rel AS (
    SELECT e.id, e.location_id, l.name AS location_name, l.timezone, u.name AS person, e.status,
           (week::timestamp AT TIME ZONE l.timezone) AS ws, ((week + 7)::timestamp AT TIME ZONE l.timezone) AS we,
           (SELECT s.on_time_minutes FROM bm.hours_settings_of(t, e.location_id) s) AS thr
      FROM bm.employee_location_assignments e
      JOIN bm.locations l ON l.tenant_id = e.tenant_id AND l.id = e.location_id
      JOIN bm.tenant_memberships m ON m.tenant_id = e.tenant_id AND m.id = e.employee_membership_id
      JOIN bm_auth.users u ON u.id = m.user_id
     WHERE e.tenant_id = t AND e.id = ANY(rel_ids)
  ), shifts AS (
    SELECT r.id AS rel, a.id, a.resolved_start_at AS ps, a.resolved_end_at AS pe
      FROM rel r
      JOIN bm.shift_assignments a ON a.tenant_id = t AND a.location_id = r.location_id
       AND a.employee_location_assignment_id = r.id AND a.state = 'published'
      JOIN bm.schedule_versions sv ON sv.tenant_id = a.tenant_id AND sv.location_id = a.location_id
       AND sv.id = a.schedule_version_id AND sv.status = 'published'
     WHERE a.resolved_start_at >= r.ws AND a.resolved_start_at < r.we
  ), logs AS (
    SELECT r.id AS rel, g.id, g.current_version, g.authorization_basis, s.id AS shift_id, s.ps, s.pe,
           v.starts_at, v.ends_at, v.worked_seconds, r.thr,
           COALESCE((SELECT sum(EXTRACT(EPOCH FROM b.ends_at - b.starts_at)) FROM bm.time_log_breaks b
                      WHERE b.tenant_id = t AND b.time_log_revision_id = v.id), 0)::numeric AS break_seconds
      FROM rel r
      JOIN bm.time_logs g ON g.tenant_id = t AND g.employee_location_assignment_id = r.id AND g.current_state = 'active'
      JOIN bm.time_log_revisions v ON v.tenant_id = t AND v.id = g.current_revision_id AND v.state = 'active'
      LEFT JOIN shifts s ON s.rel = r.id AND s.id = v.shift_assignment_id
     WHERE s.id IS NOT NULL OR (v.starts_at >= r.ws AND v.starts_at < r.we)
  ), paid_logs AS (
    SELECT logs.*, bm.hours_paid_seconds(ps, pe, starts_at, ends_at, break_seconds, thr) AS paid FROM logs
  ), clocks AS (
    SELECT w.employee_location_assignment_id AS rel, w.kind, w.source_id, w.started_at, w.break_started_at,
           w.source_ends_at, w.stopped_at
      FROM bm.work_clocks w WHERE w.tenant_id = t AND w.status = 'open' AND w.employee_location_assignment_id = ANY(rel_ids)
  ), shift_days AS (
    SELECT s.rel, s.id, s.ps, s.pe, count(g.id) AS n, min(g.starts_at) AS first_start, max(g.ends_at) AS last_end,
           COALESCE(sum(g.worked_seconds), 0) AS worked, COALESCE(sum(g.paid), 0) AS paid,
           COALESCE(sum(g.break_seconds), 0) AS breaks,
           COALESCE(jsonb_agg(jsonb_build_object('id', g.id, 'version', g.current_version,
             'starts_at', bm.operations_utc_text(g.starts_at), 'ends_at', bm.operations_utc_text(g.ends_at))
             ORDER BY g.starts_at) FILTER (WHERE g.id IS NOT NULL), '[]'::jsonb) AS records,
           (SELECT c.started_at FROM clocks c WHERE c.rel = s.rel AND c.kind = 'shift' AND c.source_id = s.id LIMIT 1) AS clock_started
      FROM shifts s LEFT JOIN paid_logs g ON g.rel = s.rel AND g.shift_id = s.id
     GROUP BY s.rel, s.id, s.ps, s.pe
  ), day_rows AS (
    SELECT d.rel, d.ps AS sort_at, d.worked, d.paid, d.pe - d.ps AS planned,
           CASE WHEN d.n > 0 THEN GREATEST(0, EXTRACT(EPOCH FROM d.first_start - d.ps))
                WHEN d.clock_started IS NOT NULL THEN GREATEST(0, EXTRACT(EPOCH FROM d.clock_started - d.ps)) END AS late,
           CASE WHEN d.clock_started IS NOT NULL AND statement_timestamp() >= d.pe THEN 'still_clocked_in'
                WHEN d.clock_started IS NOT NULL THEN 'on_shift'
                WHEN d.n > 0 THEN 'recorded'
                WHEN statement_timestamp() < d.ps THEN 'planned'
                WHEN statement_timestamp() < d.pe THEN 'not_clocked_in'
                ELSE 'missing' END AS status,
           jsonb_build_object('kind', 'shift', 'shift_id', d.id,
             'planned_start', bm.operations_utc_text(d.ps), 'planned_end', bm.operations_utc_text(d.pe),
             'recorded_start', CASE WHEN d.n > 0 THEN bm.operations_utc_text(d.first_start) END,
             'recorded_end', CASE WHEN d.n > 0 THEN bm.operations_utc_text(d.last_end) END,
             'clock_started_at', CASE WHEN d.clock_started IS NOT NULL THEN bm.operations_utc_text(d.clock_started) END,
             'planned_seconds', EXTRACT(EPOCH FROM d.pe - d.ps)::bigint::text,
             'break_seconds', d.breaks::bigint::text,
             'worked_seconds', floor(d.worked)::bigint::text, 'paid_seconds', floor(d.paid)::bigint::text,
             'early_leave_seconds', CASE WHEN d.n > 0 THEN GREATEST(0, EXTRACT(EPOCH FROM d.pe - d.last_end))::bigint::text END,
             'records', d.records) AS item
      FROM shift_days d
    UNION ALL
    SELECT g.rel, g.starts_at, g.worked_seconds, g.paid, NULL::interval, NULL::numeric, 'extra',
           jsonb_build_object('kind', 'extra', 'shift_id', NULL, 'planned_start', NULL, 'planned_end', NULL,
             'recorded_start', bm.operations_utc_text(g.starts_at), 'recorded_end', bm.operations_utc_text(g.ends_at),
             'clock_started_at', NULL, 'planned_seconds', '0', 'break_seconds', g.break_seconds::bigint::text,
             'worked_seconds', floor(g.worked_seconds)::bigint::text, 'paid_seconds', floor(g.paid)::bigint::text,
             'early_leave_seconds', NULL,
             'records', jsonb_build_array(jsonb_build_object('id', g.id, 'version', g.current_version,
               'starts_at', bm.operations_utc_text(g.starts_at), 'ends_at', bm.operations_utc_text(g.ends_at)))) AS item
      FROM paid_logs g WHERE g.shift_id IS NULL
  ), requests AS (
    SELECT r.id AS rel, w.id, w.current_version, v.starts_at, v.ends_at, v.reason
      FROM rel r
      JOIN bm.unscheduled_work w ON w.tenant_id = t AND w.employee_location_assignment_id = r.id AND w.current_state = 'pending'
      JOIN bm.unscheduled_work_revisions v ON v.tenant_id = t AND v.id = w.current_revision_id
     WHERE v.starts_at < r.we AND v.ends_at > r.ws
  ), people AS (
    SELECT r.*,
      COALESCE((SELECT jsonb_agg(d.item || jsonb_build_object('status', d.status,
                  'late_seconds', CASE WHEN d.late IS NULL THEN NULL ELSE floor(d.late)::bigint::text END) ORDER BY d.sort_at)
                  FROM day_rows d WHERE d.rel = r.id), '[]'::jsonb) AS days,
      COALESCE((SELECT jsonb_agg(jsonb_build_object('id', q.id, 'version', q.current_version,
                  'starts_at', bm.operations_utc_text(q.starts_at), 'ends_at', bm.operations_utc_text(q.ends_at),
                  'seconds', EXTRACT(EPOCH FROM q.ends_at - q.starts_at)::bigint::text, 'reason', q.reason) ORDER BY q.starts_at)
                  FROM requests q WHERE q.rel = r.id), '[]'::jsonb) AS asks,
      (SELECT COALESCE(sum(EXTRACT(EPOCH FROM d.planned)), 0) FROM day_rows d WHERE d.rel = r.id) AS planned_s,
      (SELECT COALESCE(sum(d.worked), 0) FROM day_rows d WHERE d.rel = r.id) AS worked_s,
      (SELECT COALESCE(sum(d.paid), 0) FROM day_rows d WHERE d.rel = r.id) AS paid_s,
      (SELECT count(*) FROM day_rows d WHERE d.rel = r.id AND d.late >= 60) AS late_n,
      (SELECT count(*) FROM day_rows d WHERE d.rel = r.id AND d.status = 'missing') AS missing_n,
      (SELECT count(*) FROM requests q WHERE q.rel = r.id) AS ask_n,
      EXISTS (SELECT 1 FROM clocks c WHERE c.rel = r.id AND c.stopped_at IS NULL AND statement_timestamp() >= c.source_ends_at) AS overdue,
      (SELECT jsonb_build_object('started_at', bm.operations_utc_text(c.started_at), 'on_break', c.break_started_at IS NOT NULL,
              'shift_ends_at', bm.operations_utc_text(c.source_ends_at), 'kind', c.kind,
              'overdue', c.stopped_at IS NULL AND statement_timestamp() >= c.source_ends_at)
         FROM clocks c WHERE c.rel = r.id LIMIT 1) AS clock
      FROM rel r
  )
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'employee_location_id', p.id, 'location_id', p.location_id, 'location_name', p.location_name,
      'timezone', p.timezone, 'name', p.person, 'on_time_minutes', p.thr,
      'planned_seconds', floor(p.planned_s)::bigint::text, 'worked_seconds', floor(p.worked_s)::bigint::text,
      'paid_seconds', floor(p.paid_s)::bigint::text, 'late_count', p.late_n, 'missing_count', p.missing_n,
      'request_count', p.ask_n, 'still_clocked_in', p.overdue, 'clock', p.clock, 'days', p.days, 'requests', p.asks)
      ORDER BY lower(p.person), lower(p.location_name), p.id), '[]'::jsonb)
    FROM people p
   WHERE jsonb_array_length(p.days) > 0 OR jsonb_array_length(p.asks) > 0 OR p.clock IS NOT NULL
$function$;

-- Owner, partner or manager: the team week at one location or every location they can see.
-- A location is visible with Operations view and Schedule view there (the rule of the weekly comparison).
CREATE FUNCTION bm.hours_team_week(session_id uuid, requested_location uuid, week date) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE c record; l record; seen jsonb := '[]'::jsonb; ids uuid[] := ARRAY[]::uuid[]; can_set boolean;
BEGIN
  IF week IS NULL OR EXTRACT(ISODOW FROM week)::integer <> 1 THEN
    RAISE EXCEPTION 'week must start on a Monday' USING ERRCODE = 'BM422';
  END IF;
  SELECT * INTO c FROM bm.resolve_schedule_session(session_id, NULL);
  IF NOT FOUND OR c.support_grant_id IS NOT NULL OR c.membership_id IS NULL OR
     c.membership_role NOT IN ('primary_owner', 'partner', 'manager') THEN
    RAISE EXCEPTION 'team hours unavailable' USING ERRCODE = 'BM404';
  END IF;
  FOR l IN SELECT x.id, x.name, x.timezone FROM bm.locations x
            WHERE x.tenant_id = c.tenant_id AND bm.location_active_at(c.tenant_id, x.id, statement_timestamp())
              AND (requested_location IS NULL OR x.id = requested_location)
            ORDER BY lower(x.name), x.id LOOP
    CONTINUE WHEN COALESCE((bm.resolve_operations_authority(c.tenant_id, c.actor_id, c.membership_id, c.membership_role, NULL,
      l.id, 'view', ARRAY['operations.*']::text[], false, statement_timestamp())->>'allowed')::boolean, false) IS NOT TRUE;
    CONTINUE WHEN NOT bm.schedule_action_authorized(c.tenant_id, c.actor_id, c.membership_id, NULL, l.id, 'view', false);
    can_set := c.membership_role IN ('primary_owner', 'partner') OR COALESCE((bm.resolve_operations_authority(c.tenant_id,
      c.actor_id, c.membership_id, c.membership_role, NULL, l.id, 'settings', ARRAY['operations.*']::text[], true,
      statement_timestamp())->>'allowed')::boolean, false);
    seen := seen || jsonb_build_array(bm.hours_settings_json(c.tenant_id, l.id) ||
      jsonb_build_object('id', l.id, 'name', l.name, 'timezone', l.timezone, 'can_change_settings', can_set));
    ids := ids || ARRAY(SELECT e.id FROM bm.employee_location_assignments e WHERE e.tenant_id = c.tenant_id AND e.location_id = l.id);
  END LOOP;
  IF requested_location IS NOT NULL AND jsonb_array_length(seen) = 0 THEN
    RAISE EXCEPTION 'team hours unavailable' USING ERRCODE = 'BM404';
  END IF;
  RETURN jsonb_build_object('week_start', to_char(week, 'YYYY-MM-DD'), 'as_of', bm.operations_utc_text(statement_timestamp()),
    'locations', seen, 'people', bm.hours_week_people(c.tenant_id, ids, week));
END $function$;

-- The employee's own week at every location they work at, with each location's reminder settings.
CREATE FUNCTION bm.hours_my_week(session_id uuid, week date) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE c record; ids uuid[];
BEGIN
  IF week IS NULL OR EXTRACT(ISODOW FROM week)::integer <> 1 THEN
    RAISE EXCEPTION 'week must start on a Monday' USING ERRCODE = 'BM422';
  END IF;
  SELECT * INTO c FROM bm.resolve_schedule_session(session_id, NULL);
  IF NOT FOUND OR c.support_grant_id IS NOT NULL OR c.membership_id IS NULL THEN
    RAISE EXCEPTION 'hours unavailable' USING ERRCODE = 'BM404';
  END IF;
  ids := ARRAY(SELECT e.id FROM bm.employee_location_assignments e
                WHERE e.tenant_id = c.tenant_id AND e.employee_membership_id = c.membership_id);
  RETURN jsonb_build_object('week_start', to_char(week, 'YYYY-MM-DD'), 'as_of', bm.operations_utc_text(statement_timestamp()),
    'locations', COALESCE((SELECT jsonb_agg(bm.hours_settings_json(c.tenant_id, x.id) ||
        jsonb_build_object('id', x.id, 'name', x.name, 'timezone', x.timezone) ORDER BY lower(x.name), x.id)
      FROM bm.locations x WHERE x.tenant_id = c.tenant_id AND x.id IN (
        SELECT e.location_id FROM bm.employee_location_assignments e WHERE e.tenant_id = c.tenant_id AND e.id = ANY(ids))), '[]'::jsonb),
    'people', bm.hours_week_people(c.tenant_id, ids, week));
END $function$;

-- Change a location's Hours settings.
CREATE FUNCTION bm.hours_settings_save(session_id uuid, loc uuid, on_time integer, reminder_in integer,
  reminder_out integer, expected_version integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE c record; cur integer;
BEGIN
  SELECT * INTO c FROM bm.resolve_schedule_session(session_id, NULL);
  IF NOT FOUND OR c.support_grant_id IS NOT NULL OR c.membership_id IS NULL OR
     NOT bm.location_active_at(c.tenant_id, loc, statement_timestamp()) OR NOT (
       c.membership_role IN ('primary_owner', 'partner') OR
       (c.membership_role = 'manager' AND COALESCE((bm.resolve_operations_authority(c.tenant_id, c.actor_id, c.membership_id,
          c.membership_role, NULL, loc, 'settings', ARRAY['operations.*']::text[], true, statement_timestamp())->>'allowed')::boolean, false))) THEN
    RAISE EXCEPTION 'hours settings not authorized' USING ERRCODE = 'BM403';
  END IF;
  IF on_time IS NULL OR on_time NOT BETWEEN 0 AND 60 OR reminder_in IS NULL OR reminder_in NOT BETWEEN 0 AND 120 OR
     reminder_out IS NULL OR reminder_out NOT BETWEEN 0 AND 120 THEN
    RAISE EXCEPTION 'invalid hours settings' USING ERRCODE = 'BM422';
  END IF;
  PERFORM set_config('app.tenant_id', c.tenant_id::text, true);
  SELECT s.version INTO cur FROM bm.location_hours_settings s WHERE s.tenant_id = c.tenant_id AND s.location_id = loc FOR UPDATE;
  IF COALESCE(cur, 0) <> COALESCE(expected_version, -1) THEN
    RAISE EXCEPTION 'hours settings changed' USING ERRCODE = 'BM409', CONSTRAINT = 'hours_settings_version_conflict';
  END IF;
  IF cur IS NULL THEN
    INSERT INTO bm.location_hours_settings (tenant_id, location_id, on_time_minutes, clock_in_reminder_minutes,
      clock_out_reminder_minutes, version, updated_by)
    VALUES (c.tenant_id, loc, on_time, reminder_in, reminder_out, 1, c.actor_id);
  ELSE
    UPDATE bm.location_hours_settings SET on_time_minutes = on_time, clock_in_reminder_minutes = reminder_in,
           clock_out_reminder_minutes = reminder_out, version = version + 1, updated_by = c.actor_id,
           updated_at = transaction_timestamp()
     WHERE tenant_id = c.tenant_id AND location_id = loc;
  END IF;
  INSERT INTO bm.audit_events (tenant_id, id, location_id, actor_id, actor_kind, action, record_type, record_id, record_version, details)
  VALUES (c.tenant_id, gen_random_uuid(), loc, c.actor_id, 'user', 'hours.settings.saved', 'location_hours_settings', loc,
    COALESCE(cur, 0) + 1, jsonb_build_object('on_time_minutes', on_time, 'clock_in_reminder_minutes', reminder_in,
      'clock_out_reminder_minutes', reminder_out, 'actual_actor_id', c.actor_id, 'tenant_id', c.tenant_id));
  RETURN bm.hours_settings_json(c.tenant_id, loc);
END $function$;

-- Clock in from two hours before the shift (early arrivals, covering for someone). The clock keeps the real start.
CREATE OR REPLACE FUNCTION bm.work_clock_start(
  requested_session_id uuid, requested_location_id uuid, requested_kind text, requested_source_id uuid, requested_started_at timestamptz
) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE context record; src record; c bm.work_clocks%ROWTYPE; v_start timestamptz; v_now timestamptz := statement_timestamp();
  v_opens timestamptz;
BEGIN
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id, NULL);
  IF NOT FOUND OR context.membership_id IS NULL OR context.support_grant_id IS NOT NULL THEN
    RAISE EXCEPTION 'clock is not available' USING ERRCODE = '42501';
  END IF;
  IF requested_kind = 'shift' THEN
    SELECT a.resolved_start_at AS starts_at, a.resolved_end_at AS ends_at, a.employee_location_assignment_id AS relation INTO src
      FROM bm.shift_assignments a
      JOIN bm.schedule_versions sv ON sv.tenant_id = a.tenant_id AND sv.location_id = a.location_id
       AND sv.id = a.schedule_version_id AND sv.status = 'published'
      JOIN bm.employee_location_assignments e ON e.tenant_id = a.tenant_id AND e.location_id = a.location_id
       AND e.id = a.employee_location_assignment_id AND e.status = 'active'
     WHERE a.tenant_id = context.tenant_id AND a.location_id = requested_location_id AND a.id = requested_source_id
       AND a.state = 'published' AND e.employee_membership_id = context.membership_id;
  ELSIF requested_kind = 'coverage' THEN
    SELECT g.starts_at, g.ends_at, g.employee_location_assignment_id AS relation INTO src
      FROM bm.temporary_coverage_grants g
      JOIN bm.employee_location_assignments e ON e.tenant_id = g.tenant_id AND e.location_id = g.location_id
       AND e.id = g.employee_location_assignment_id AND e.status = 'active'
     WHERE g.tenant_id = context.tenant_id AND g.location_id = requested_location_id AND g.id = requested_source_id
       AND g.status = 'active' AND e.employee_membership_id = context.membership_id;
  ELSE
    RAISE EXCEPTION 'invalid clock request' USING ERRCODE = 'BM422';
  END IF;
  IF src.starts_at IS NULL THEN RAISE EXCEPTION 'That shift is not yours or is no longer published.' USING ERRCODE = 'BM404'; END IF;
  v_opens := CASE WHEN requested_kind = 'shift' THEN src.starts_at - interval '2 hours' ELSE src.starts_at END;
  IF NOT (v_opens <= v_now AND v_now < src.ends_at) THEN
    RAISE EXCEPTION 'Clock in opens two hours before your shift and closes when it ends.' USING ERRCODE = 'BM422';
  END IF;
  v_start := COALESCE(date_trunc('second', requested_started_at), date_trunc('second', v_now));
  IF v_start < v_opens OR v_start > v_now THEN
    RAISE EXCEPTION 'The start must be between two hours before your shift and now.' USING ERRCODE = 'BM422';
  END IF;
  IF EXISTS (SELECT 1 FROM bm.work_clocks w WHERE w.tenant_id = context.tenant_id AND w.membership_id = context.membership_id AND w.status = 'open') THEN
    RAISE EXCEPTION 'You are already clocked in.' USING ERRCODE = 'BM409';
  END IF;
  INSERT INTO bm.work_clocks (tenant_id, id, location_id, membership_id, employee_location_assignment_id, kind, source_id,
    source_starts_at, source_ends_at, started_at)
  VALUES (context.tenant_id, gen_random_uuid(), requested_location_id, context.membership_id, src.relation, requested_kind,
    requested_source_id, src.starts_at, src.ends_at, v_start)
  RETURNING * INTO c;
  RETURN jsonb_build_object('clock', bm.work_clock_json(c));
END $function$;

-- Same actions as before; a start can be moved back to two hours before the shift, and clocking out before the
-- shift has started is refused (there is no shift time to save yet).
CREATE OR REPLACE FUNCTION bm.work_clock_update(
  requested_session_id uuid, requested_clock_id uuid, expected_version integer, requested_action text, requested_started_at timestamptz
) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE context record; c bm.work_clocks%ROWTYPE; v_now timestamptz := date_trunc('second', statement_timestamp()); v_end timestamptz;
  v_first timestamptz; v_opens timestamptz;
BEGIN
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id, NULL);
  IF NOT FOUND OR context.membership_id IS NULL OR context.support_grant_id IS NOT NULL THEN
    RAISE EXCEPTION 'clock is not available' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO c FROM bm.work_clocks w
   WHERE w.tenant_id = context.tenant_id AND w.id = requested_clock_id AND w.membership_id = context.membership_id
   FOR UPDATE;
  IF NOT FOUND OR c.status <> 'open' THEN RAISE EXCEPTION 'This clock is no longer running.' USING ERRCODE = 'BM404'; END IF;
  IF expected_version IS NULL OR c.version <> expected_version THEN
    RAISE EXCEPTION 'Your clock changed on another device. Refresh.' USING ERRCODE = 'BM409';
  END IF;
  v_opens := CASE WHEN c.kind = 'shift' THEN c.source_starts_at - interval '2 hours' ELSE c.source_starts_at END;
  IF requested_action = 'adjust_start' THEN
    IF c.stopped_at IS NOT NULL THEN RAISE EXCEPTION 'You already clocked out. Save or cancel this time.' USING ERRCODE = 'BM422'; END IF;
    requested_started_at := date_trunc('second', requested_started_at);
    SELECT min((b->>'starts_at')::timestamptz) INTO v_first FROM jsonb_array_elements(c.breaks) b;
    v_first := LEAST(v_first, c.break_started_at);
    IF requested_started_at IS NULL OR requested_started_at < v_opens OR requested_started_at > v_now OR
       (v_first IS NOT NULL AND requested_started_at > v_first) THEN
      RAISE EXCEPTION 'The start must be between two hours before your shift and now, and before any break.' USING ERRCODE = 'BM422';
    END IF;
    c.started_at := requested_started_at;
  ELSIF requested_action = 'break_start' THEN
    IF c.stopped_at IS NOT NULL OR c.break_started_at IS NOT NULL THEN RAISE EXCEPTION 'You are already on a break.' USING ERRCODE = 'BM422'; END IF;
    IF jsonb_array_length(c.breaks) >= 30 THEN RAISE EXCEPTION 'Too many breaks on one clock.' USING ERRCODE = 'BM422'; END IF;
    IF v_now >= c.source_ends_at THEN RAISE EXCEPTION 'Your shift has ended. Clock out.' USING ERRCODE = 'BM422'; END IF;
    IF v_now < c.source_starts_at THEN RAISE EXCEPTION 'Your shift has not started yet.' USING ERRCODE = 'BM422'; END IF;
    c.break_started_at := GREATEST(v_now, c.started_at);
  ELSIF requested_action = 'break_end' THEN
    IF c.break_started_at IS NULL THEN RAISE EXCEPTION 'You are not on a break.' USING ERRCODE = 'BM422'; END IF;
    v_end := LEAST(v_now, c.source_ends_at);
    IF v_end > c.break_started_at THEN
      c.breaks := c.breaks || jsonb_build_array(jsonb_build_object('starts_at', c.break_started_at, 'ends_at', v_end));
    END IF;
    c.break_started_at := NULL;
  ELSIF requested_action = 'stop' THEN
    IF c.stopped_at IS NULL THEN
      v_end := LEAST(v_now, c.source_ends_at);
      IF v_end <= c.source_starts_at THEN
        RAISE EXCEPTION 'Your shift has not started yet. Discard this clock, or wait for the shift.' USING ERRCODE = 'BM422';
      END IF;
      IF v_end <= c.started_at THEN RAISE EXCEPTION 'You just clocked in. Wait a moment, then clock out.' USING ERRCODE = 'BM422'; END IF;
      IF c.break_started_at IS NOT NULL THEN
        IF v_end > c.break_started_at THEN
          c.breaks := c.breaks || jsonb_build_array(jsonb_build_object('starts_at', c.break_started_at, 'ends_at', v_end));
        END IF;
        c.break_started_at := NULL;
      END IF;
      c.stopped_at := v_end;
    END IF;
  ELSIF requested_action = 'finish' THEN
    IF c.stopped_at IS NULL THEN RAISE EXCEPTION 'Clock out first.' USING ERRCODE = 'BM422'; END IF;
    c.status := 'finished';
  ELSIF requested_action = 'cancel' THEN
    c.status := 'cancelled';
  ELSE
    RAISE EXCEPTION 'invalid clock request' USING ERRCODE = 'BM422';
  END IF;
  UPDATE bm.work_clocks SET started_at = c.started_at, break_started_at = c.break_started_at, breaks = c.breaks,
         stopped_at = c.stopped_at, status = c.status, version = version + 1, updated_at = transaction_timestamp()
   WHERE tenant_id = c.tenant_id AND id = c.id
  RETURNING * INTO c;
  RETURN jsonb_build_object('clock', CASE WHEN c.status = 'open' THEN bm.work_clock_json(c) ELSE NULL END, 'status', c.status);
END $function$;

DO $owners$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'bm.hours_settings_of(uuid,uuid)', 'bm.hours_settings_json(uuid,uuid)',
    'bm.hours_paid_seconds(timestamptz,timestamptz,timestamptz,timestamptz,numeric,integer)',
    'bm.hours_week_people(uuid,uuid[],date)', 'bm.hours_team_week(uuid,uuid,date)', 'bm.hours_my_week(uuid,date)',
    'bm.hours_settings_save(uuid,uuid,integer,integer,integer,integer)'
  ] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, bm_app, bm_worker', f);
  END LOOP;
  FOREACH f IN ARRAY ARRAY[
    'bm.hours_team_week(uuid,uuid,date)', 'bm.hours_my_week(uuid,date)',
    'bm.hours_settings_save(uuid,uuid,integer,integer,integer,integer)'
  ] LOOP
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO bm_app', f);
  END LOOP;
END $owners$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
