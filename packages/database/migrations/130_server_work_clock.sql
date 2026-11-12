-- Server-side Clock in / Clock out (owner decision, 12 Nov 2026).
--  * bm.work_clocks keeps a running clock on the server instead of only on the phone: it survives a phone change,
--    and managers can see who is clocked in now. One open clock per person.
--  * A clock is started only inside the person's own published shift (or own active temporary coverage) at that
--    location, from its start until its end. The start time can be moved earlier (not before the shift start) or
--    later (not after now) before Clock out. Breaks start and end on the server.
--  * Clock out ("stop") fixes the end at now or the shift end, whichever is first, and closes an open break. The
--    time record itself is then saved through the existing own-time-log command (shift) or unscheduled-work request
--    (coverage), which keep all their rules; "finish" marks the clock done. "cancel" discards a clock.
--  * These are work records, not proof of physical attendance.
-- Append-only: earlier migrations are untouched.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE TABLE bm.work_clocks (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  location_id uuid NOT NULL,
  membership_id uuid NOT NULL,
  employee_location_assignment_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('shift', 'coverage')),
  source_id uuid NOT NULL,
  source_starts_at timestamptz NOT NULL,
  source_ends_at timestamptz NOT NULL,
  started_at timestamptz NOT NULL,
  break_started_at timestamptz,
  breaks jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(breaks) = 'array' AND jsonb_array_length(breaks) <= 30),
  stopped_at timestamptz,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'finished', 'cancelled')),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, location_id, employee_location_assignment_id)
    REFERENCES bm.employee_location_assignments(tenant_id, location_id, id) ON DELETE RESTRICT,
  CHECK (source_ends_at > source_starts_at),
  CHECK (stopped_at IS NULL OR stopped_at > started_at)
);
CREATE UNIQUE INDEX work_clocks_one_open ON bm.work_clocks (tenant_id, membership_id) WHERE status = 'open';
CREATE INDEX work_clocks_location_open ON bm.work_clocks (tenant_id, location_id) WHERE status = 'open';
ALTER TABLE bm.work_clocks ENABLE ROW LEVEL SECURITY;
ALTER TABLE bm.work_clocks FORCE ROW LEVEL SECURITY;
CREATE POLICY executor ON bm.work_clocks TO bm_queue_executor USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE ON bm.work_clocks TO bm_queue_executor;

-- The clock as the person sees it.
CREATE FUNCTION bm.work_clock_json(c bm.work_clocks) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT jsonb_build_object('id', c.id, 'version', c.version, 'location_id', c.location_id,
    'location_name', (SELECT l.name FROM bm.locations l WHERE l.tenant_id = c.tenant_id AND l.id = c.location_id),
    'employee_location_id', c.employee_location_assignment_id, 'kind', c.kind, 'source_id', c.source_id,
    'source_starts_at', c.source_starts_at, 'source_ends_at', c.source_ends_at, 'started_at', c.started_at,
    'break_started_at', c.break_started_at, 'breaks', c.breaks, 'stopped_at', c.stopped_at, 'status', c.status)
$function$;

-- My open clock, or null.
CREATE FUNCTION bm.work_clock_mine(requested_session_id uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE context record; c bm.work_clocks%ROWTYPE;
BEGIN
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id, NULL);
  IF NOT FOUND OR context.membership_id IS NULL OR context.support_grant_id IS NOT NULL THEN
    RAISE EXCEPTION 'clock is not available' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO c FROM bm.work_clocks w WHERE w.tenant_id = context.tenant_id AND w.membership_id = context.membership_id AND w.status = 'open';
  IF NOT FOUND THEN RETURN jsonb_build_object('clock', NULL); END IF;
  RETURN jsonb_build_object('clock', bm.work_clock_json(c));
END $function$;

-- Clock in on one of my own shifts (or coverage) running now. requested_started_at null means now.
CREATE FUNCTION bm.work_clock_start(
  requested_session_id uuid, requested_location_id uuid, requested_kind text, requested_source_id uuid, requested_started_at timestamptz
) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE context record; src record; c bm.work_clocks%ROWTYPE; v_start timestamptz; v_now timestamptz := statement_timestamp();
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
  IF NOT (src.starts_at <= v_now AND v_now < src.ends_at) THEN
    RAISE EXCEPTION 'Clock in is open only during your shift.' USING ERRCODE = 'BM422';
  END IF;
  v_start := COALESCE(date_trunc('second', requested_started_at), date_trunc('second', v_now));
  IF v_start < src.starts_at OR v_start > v_now THEN
    RAISE EXCEPTION 'The start must be between the start of your shift and now.' USING ERRCODE = 'BM422';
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

-- adjust_start | break_start | break_end | stop | finish | cancel on my own clock.
CREATE FUNCTION bm.work_clock_update(
  requested_session_id uuid, requested_clock_id uuid, expected_version integer, requested_action text, requested_started_at timestamptz
) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE context record; c bm.work_clocks%ROWTYPE; v_now timestamptz := date_trunc('second', statement_timestamp()); v_end timestamptz;
  v_first timestamptz;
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
  IF requested_action = 'adjust_start' THEN
    IF c.stopped_at IS NOT NULL THEN RAISE EXCEPTION 'You already clocked out. Save or cancel this time.' USING ERRCODE = 'BM422'; END IF;
    requested_started_at := date_trunc('second', requested_started_at);
    SELECT min((b->>'starts_at')::timestamptz) INTO v_first FROM jsonb_array_elements(c.breaks) b;
    v_first := LEAST(v_first, c.break_started_at);
    IF requested_started_at IS NULL OR requested_started_at < c.source_starts_at OR requested_started_at > v_now OR
       (v_first IS NOT NULL AND requested_started_at > v_first) THEN
      RAISE EXCEPTION 'The start must be between the start of your shift and now, and before any break.' USING ERRCODE = 'BM422';
    END IF;
    c.started_at := requested_started_at;
  ELSIF requested_action = 'break_start' THEN
    IF c.stopped_at IS NOT NULL OR c.break_started_at IS NOT NULL THEN RAISE EXCEPTION 'You are already on a break.' USING ERRCODE = 'BM422'; END IF;
    IF jsonb_array_length(c.breaks) >= 30 THEN RAISE EXCEPTION 'Too many breaks on one clock.' USING ERRCODE = 'BM422'; END IF;
    IF v_now >= c.source_ends_at THEN RAISE EXCEPTION 'Your shift has ended. Clock out.' USING ERRCODE = 'BM422'; END IF;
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

-- Who is clocked in now at a location (owner, partner, manager or support with schedule view).
CREATE FUNCTION bm.work_clock_location(requested_session_id uuid, requested_location_id uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE context record;
BEGIN
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id, NULL);
  IF NOT FOUND OR context.membership_id IS NULL OR context.support_grant_id IS NOT NULL OR
     context.membership_role NOT IN ('primary_owner', 'partner', 'manager') OR NOT bm.schedule_action_authorized(
       context.tenant_id, context.actor_id, context.membership_id, NULL, requested_location_id, 'view', false) THEN
    RAISE EXCEPTION 'not authorized' USING ERRCODE = '42501';
  END IF;
  RETURN jsonb_build_object('items', COALESCE((
    SELECT jsonb_agg(jsonb_build_object('id', w.id, 'person', u.name, 'started_at', w.started_at,
             'on_break', w.break_started_at IS NOT NULL, 'stopped', w.stopped_at IS NOT NULL, 'shift_ends_at', w.source_ends_at,
             'kind', w.kind) ORDER BY w.started_at)
      FROM bm.work_clocks w
      JOIN bm.tenant_memberships m ON m.tenant_id = w.tenant_id AND m.id = w.membership_id
      JOIN bm_auth.users u ON u.id = m.user_id
     WHERE w.tenant_id = context.tenant_id AND w.location_id = requested_location_id AND w.status = 'open'), '[]'::jsonb));
END $function$;

-- A shift with an open clock counts as recorded: it cannot be removed while someone is clocked in on it.
CREATE OR REPLACE FUNCTION bm.shift_has_records(p_tenant uuid, p_assignment uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT EXISTS (SELECT 1 FROM bm.time_log_revisions r WHERE r.tenant_id = p_tenant AND r.shift_assignment_id = p_assignment)
      OR EXISTS (SELECT 1 FROM bm.operation_record_revisions r WHERE r.tenant_id = p_tenant AND r.asserted_shift_assignment_id = p_assignment)
      OR EXISTS (SELECT 1 FROM bm.pos_reports r WHERE r.tenant_id = p_tenant AND r.shift_assignment_id = p_assignment)
      OR EXISTS (SELECT 1 FROM bm.pnc_candidates r WHERE r.tenant_id = p_tenant AND r.shift_assignment_id = p_assignment)
      OR EXISTS (SELECT 1 FROM bm.pnc_capture_authorities r WHERE r.tenant_id = p_tenant AND r.shift_assignment_id = p_assignment)
      OR EXISTS (SELECT 1 FROM bm.fuel_revisions r WHERE r.tenant_id = p_tenant AND r.shift_assignment_id = p_assignment)
      OR EXISTS (SELECT 1 FROM bm.ebt_day_shifts r WHERE r.tenant_id = p_tenant AND r.shift_assignment_id = p_assignment)
      OR EXISTS (SELECT 1 FROM bm.ebt_contributions r WHERE r.tenant_id = p_tenant AND r.shift_assignment_id = p_assignment)
      OR EXISTS (SELECT 1 FROM bm.lottery_contributions r WHERE r.tenant_id = p_tenant AND r.shift_assignment_id = p_assignment)
      OR EXISTS (SELECT 1 FROM bm.work_clocks r WHERE r.tenant_id = p_tenant AND r.kind = 'shift' AND r.source_id = p_assignment AND r.status = 'open')
$function$;

ALTER FUNCTION bm.work_clock_json(bm.work_clocks) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.work_clock_mine(uuid) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.work_clock_start(uuid, uuid, text, uuid, timestamptz) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.work_clock_update(uuid, uuid, integer, text, timestamptz) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.work_clock_location(uuid, uuid) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.work_clock_json(bm.work_clocks) FROM PUBLIC, bm_app, bm_worker;
REVOKE ALL ON FUNCTION bm.work_clock_mine(uuid) FROM PUBLIC, bm_worker;
REVOKE ALL ON FUNCTION bm.work_clock_start(uuid, uuid, text, uuid, timestamptz) FROM PUBLIC, bm_worker;
REVOKE ALL ON FUNCTION bm.work_clock_update(uuid, uuid, integer, text, timestamptz) FROM PUBLIC, bm_worker;
REVOKE ALL ON FUNCTION bm.work_clock_location(uuid, uuid) FROM PUBLIC, bm_worker;
GRANT EXECUTE ON FUNCTION bm.work_clock_mine(uuid) TO bm_app;
GRANT EXECUTE ON FUNCTION bm.work_clock_start(uuid, uuid, text, uuid, timestamptz) TO bm_app;
GRANT EXECUTE ON FUNCTION bm.work_clock_update(uuid, uuid, integer, text, timestamptz) TO bm_app;
GRANT EXECUTE ON FUNCTION bm.work_clock_location(uuid, uuid) TO bm_app;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
