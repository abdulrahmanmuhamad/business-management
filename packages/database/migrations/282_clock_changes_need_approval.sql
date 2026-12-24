-- A person cannot add paid time to their own day without approval (owner, 23 Dec 2026).
--
--   Until now an employee could move a running clock's start back to the start of the shift ("Change start time", "I
--   started earlier"), enter a whole shift ("I forgot to clock in or out") or stretch a saved record, and the time was
--   paid with nobody asked. The owner chose:
--   * The clock keeps the real moment Clock in was pressed (work_clocks.pressed_at) and never starts before it. Earlier
--     time is an extra-time request (bm.submit_own_unscheduled_work, unchanged): paid only once approved.
--   * A person's own time record must be covered by their own clock for that shift, and their own correction may only
--     take time off, or go back to what their clock says. Anything more is refused with own_time_needs_approval; the
--     app sends a request instead. Primary owners and partners are not held to this. What managers do from the
--     team screens (migration 272), forced and automatic clock-outs and approved requests are unchanged.
--   * Starting later than pressed (less pay) stays free, and is kept in bm.work_clock_changes.
--   * Discarding a clock needs a reason, kept in the same table. Nothing is deleted.
--   * bm.hours_clock_history shows owners, partners and managers each clock: pressed, start used, changes, discards.
--     Clocks from before this migration show the time they were pressed too (it was always stored as created_at).
--   * A past shift whose time was approved from a request is "recorded", not "missing".
-- Append-only.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

-- created_at is the transaction in which Clock in was pressed.
ALTER TABLE bm.work_clocks ADD COLUMN pressed_at timestamptz;
UPDATE bm.work_clocks SET pressed_at = date_trunc('second', created_at);
ALTER TABLE bm.work_clocks ALTER COLUMN pressed_at SET DEFAULT date_trunc('second', statement_timestamp()),
  ALTER COLUMN pressed_at SET NOT NULL;

CREATE TABLE bm.work_clock_changes (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  clock_id uuid NOT NULL,
  location_id uuid NOT NULL,
  membership_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('start_changed', 'discarded')),
  from_at timestamptz NOT NULL,
  to_at timestamptz,
  reason text CHECK (reason IS NULL OR length(reason) BETWEEN 1 AND 400),
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, clock_id) REFERENCES bm.work_clocks(tenant_id, id) ON DELETE RESTRICT,
  CHECK ((kind = 'start_changed') = (to_at IS NOT NULL)),
  CHECK (kind <> 'discarded' OR reason IS NOT NULL)
);
CREATE INDEX work_clock_changes_clock ON bm.work_clock_changes (tenant_id, clock_id, created_at);
CREATE INDEX work_clocks_location_shift ON bm.work_clocks (tenant_id, location_id, source_starts_at);
ALTER TABLE bm.work_clock_changes ENABLE ROW LEVEL SECURITY;
ALTER TABLE bm.work_clock_changes FORCE ROW LEVEL SECURITY;
CREATE POLICY executor ON bm.work_clock_changes TO bm_queue_executor USING (true) WITH CHECK (true);
-- Written once: no update or delete.
GRANT SELECT, INSERT ON bm.work_clock_changes TO bm_queue_executor;

-- Whether a person's own time is on their own clock for that shift (or coverage): inside it, with at least its breaks.
CREATE FUNCTION bm.own_time_on_clock(t uuid, member uuid, source uuid, starts timestamptz, ends timestamptz, requested_breaks jsonb)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT EXISTS (
    SELECT 1 FROM bm.work_clocks c
     WHERE c.tenant_id = t AND c.membership_id = member AND c.source_id = source AND c.status IN ('open', 'finished')
       AND c.stopped_at IS NOT NULL AND starts >= GREATEST(c.started_at, c.source_starts_at) AND ends <= c.stopped_at
       AND EXTRACT(EPOCH FROM ends - starts) - bm.timekeeping_worked_seconds(starts, ends, requested_breaks) >= COALESCE((
         SELECT sum(GREATEST(0, EXTRACT(EPOCH FROM LEAST((b->>'ends_at')::timestamptz, ends) - GREATEST((b->>'starts_at')::timestamptz, starts))))
           FROM jsonb_array_elements(c.breaks) b), 0))
$function$;

-- Whether this person's own records are held to the clock: every employee, and a manager using the personal (My hours)
-- path. A manager correcting time from the team screens keeps the rights of migration 272.
CREATE FUNCTION bm.own_time_needs_clock(t uuid, member uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT COALESCE((SELECT m.role = 'employee' OR m.role NOT IN ('primary_owner', 'partner')
           AND COALESCE(current_setting('bm.timekeeping_personal', true), '') = 'on' FROM bm.tenant_memberships m WHERE m.tenant_id = t AND m.id = member), true)
$function$;

DO $patch$
DECLARE spec text[]; body text; n integer; specs text[][] := ARRAY[
  -- Clock in always starts now.
  ARRAY['bm.work_clock_start(uuid,uuid,text,uuid,timestamptz)',
    $a$  IF EXISTS (SELECT 1 FROM bm.work_clocks w WHERE$a$,
    $b$  IF v_start < date_trunc('second', v_now) - interval '1 minute' THEN
    RAISE EXCEPTION 'Your clock starts when you press Clock in. Clock in now, then ask for the earlier time.'
      USING ERRCODE = 'BM422', CONSTRAINT = 'own_time_needs_approval';
  END IF;
  v_start := date_trunc('second', v_now);
  IF EXISTS (SELECT 1 FROM bm.work_clocks w WHERE$b$],
  ARRAY['bm.work_clock_update(uuid,uuid,integer,text,timestamptz)',
    $a$    c.started_at := requested_started_at;$a$,
    $b$    -- A clock from before this rule may already start earlier than it was pressed; it can go no earlier still.
    IF requested_started_at < LEAST(c.pressed_at, c.started_at) THEN
      RAISE EXCEPTION 'You pressed Clock in later than that. Ask for the earlier time; a manager or the owner has to approve it.'
        USING ERRCODE = 'BM422', CONSTRAINT = 'own_time_needs_approval';
    END IF;
    IF requested_started_at <> c.started_at THEN
      INSERT INTO bm.work_clock_changes (tenant_id, clock_id, location_id, membership_id, kind, from_at, to_at)
      VALUES (c.tenant_id, c.id, c.location_id, c.membership_id, 'start_changed', c.started_at, requested_started_at);
    END IF;
    c.started_at := requested_started_at;$b$],
  ARRAY['bm.work_clock_update(uuid,uuid,integer,text,timestamptz)',
    $a$    c.status := 'cancelled';$a$,
    $b$    RAISE EXCEPTION 'Say why you are discarding this clock. Refresh the page and try again.' USING ERRCODE = 'BM422';$b$],
  ARRAY['bm.work_clock_json(bm.work_clocks)', $a$'started_at', c.started_at,$a$, $b$'pressed_at', c.pressed_at, 'started_at', c.started_at,$b$],
  -- A person's own new time record. Replays returned above; delegated, clock-close and approved-request records skip this.
  ARRAY['bm.create_time_log_common(uuid,uuid,uuid,text,text,uuid,uuid,uuid,uuid,uuid,timestamptz,timestamptz,smallint,jsonb,text,uuid,text,text,text,uuid)',
    $a$  SELECT * INTO day_row FROM bm.operations_business_day_for_instant($a$,
    $b$  IF requested_unscheduled_work_id IS NULL AND requested_coverage_basis IS NULL AND context_original_author_kind = 'tenant_membership'
     AND context_original_author_id = employee_row.subject_membership_id
     AND bm.own_time_needs_clock(context_tenant_id, context_original_author_id)
     AND NOT bm.own_time_on_clock(context_tenant_id, context_original_author_id, schedule_authority_id, requested_starts_at, requested_ends_at, requested_breaks) THEN
    RAISE EXCEPTION 'own time needs approval' USING ERRCODE = 'BM422', CONSTRAINT = 'own_time_needs_approval';
  END IF;
  SELECT * INTO day_row FROM bm.operations_business_day_for_instant($b$],
  -- A person's own correction of their own record: less time, or back to the clock.
  ARRAY['bm.correct_time_log(uuid,uuid,uuid,uuid,integer,timestamptz,timestamptz,smallint,jsonb,text,text)',
    $a$  flags := bm.timekeeping_flags(requested_starts_at, requested_ends_at, current_row.planned_start, current_row.planned_end,$a$,
    $b$  IF context.support_grant_id IS NULL AND current_row.subject_membership_id = context.membership_id
     AND bm.own_time_needs_clock(context.tenant_id, context.membership_id)
     AND NOT EXISTS (SELECT 1 FROM bm.time_log_revisions v WHERE v.tenant_id = context.tenant_id AND v.id = current_row.current_revision_id
           AND requested_starts_at >= v.starts_at AND requested_ends_at <= v.ends_at AND worked <= v.worked_seconds)
     AND NOT bm.own_time_on_clock(context.tenant_id, context.membership_id, current_row.schedule_authority_id,
           requested_starts_at, requested_ends_at, requested_breaks) THEN
    RAISE EXCEPTION 'own time needs approval' USING ERRCODE = 'BM422', CONSTRAINT = 'own_time_needs_approval';
  END IF;
  flags := bm.timekeeping_flags(requested_starts_at, requested_ends_at, current_row.planned_start, current_row.planned_end,$b$],
  -- A shift whose time came from an approved request is not missing.
  ARRAY['bm.hours_week_people(uuid,uuid[],date)',
    $a$                ELSE 'missing' END AS status,$a$,
    $b$                WHEN EXISTS (SELECT 1 FROM paid_logs x WHERE x.rel = d.rel AND x.shift_id IS NULL
                              AND x.starts_at < d.pe AND x.ends_at > d.ps) THEN 'recorded'
                ELSE 'missing' END AS status,$b$],
  -- The reviewer sees when Clock in was pressed, for a request that ends where that clock starts.
  ARRAY['bm.hours_requests(uuid,uuid,date)',
    $a$        'can_decide', w.current_state$a$,
    $b$        'pressed_at', (SELECT bm.operations_utc_text(k.pressed_at) FROM bm.work_clocks k
                        WHERE k.tenant_id = w.tenant_id AND k.location_id = w.location_id AND k.membership_id = w.subject_membership_id
                          AND k.pressed_at > v.starts_at AND k.pressed_at BETWEEN v.ends_at - interval '1 minute' AND v.ends_at + interval '1 minute'
                        ORDER BY k.pressed_at LIMIT 1),
        'can_decide', w.current_state$b$]
];
BEGIN
  FOREACH spec SLICE 1 IN ARRAY specs LOOP
    body := pg_get_functiondef(spec[1]::regprocedure);
    n := (length(body) - length(replace(body, spec[2], ''))) / length(spec[2]);
    IF n <> 1 THEN RAISE EXCEPTION '% anchor found % times: %', spec[1], n, spec[2]; END IF;
    EXECUTE replace(body, spec[2], spec[3]);
  END LOOP;
END $patch$;

-- Discard my own clock, with a reason. The clock row and the reason stay.
CREATE FUNCTION bm.work_clock_discard(requested_session_id uuid, requested_clock_id uuid, expected_version integer, requested_reason text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE context record; c bm.work_clocks%ROWTYPE; why text := btrim(COALESCE(requested_reason, ''));
BEGIN
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id, NULL);
  IF NOT FOUND OR context.membership_id IS NULL OR context.support_grant_id IS NOT NULL THEN
    RAISE EXCEPTION 'clock is not available' USING ERRCODE = '42501';
  END IF;
  IF length(why) NOT BETWEEN 1 AND 400 THEN RAISE EXCEPTION 'Say why you are discarding this clock.' USING ERRCODE = 'BM422'; END IF;
  SELECT * INTO c FROM bm.work_clocks w
   WHERE w.tenant_id = context.tenant_id AND w.id = requested_clock_id AND w.membership_id = context.membership_id FOR UPDATE;
  IF NOT FOUND OR c.status <> 'open' THEN RAISE EXCEPTION 'This clock is no longer running.' USING ERRCODE = 'BM404'; END IF;
  IF expected_version IS NULL OR c.version <> expected_version THEN
    RAISE EXCEPTION 'Your clock changed on another device. Refresh.' USING ERRCODE = 'BM409';
  END IF;
  INSERT INTO bm.work_clock_changes (tenant_id, clock_id, location_id, membership_id, kind, from_at, reason)
  VALUES (c.tenant_id, c.id, c.location_id, c.membership_id, 'discarded', c.started_at, why);
  UPDATE bm.work_clocks SET status = 'cancelled', version = version + 1, updated_at = transaction_timestamp()
   WHERE tenant_id = c.tenant_id AND id = c.id;
  RETURN jsonb_build_object('clock', NULL, 'status', 'cancelled');
END $function$;

-- Each clock whose shift starts in the range (location dates, at most 62 days), newest first, at most 500: for the
-- owner, partners and managers who can see Hours there (the same checks as bm.hours_requests).
CREATE FUNCTION bm.hours_clock_history(session_id uuid, requested_location uuid, from_date date, through_date date)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE c record; l record; places uuid[] := ARRAY[]::uuid[]; result jsonb;
BEGIN
  IF from_date IS NULL OR through_date IS NULL OR through_date < from_date OR through_date - from_date > 62 THEN
    RAISE EXCEPTION 'invalid clock history range' USING ERRCODE = 'BM422';
  END IF;
  SELECT * INTO c FROM bm.resolve_schedule_session(session_id, NULL);
  IF NOT FOUND OR c.support_grant_id IS NOT NULL OR c.membership_id IS NULL OR
     c.membership_role NOT IN ('primary_owner', 'partner', 'manager') THEN
    RAISE EXCEPTION 'clock history unavailable' USING ERRCODE = 'BM404';
  END IF;
  FOR l IN SELECT x.id FROM bm.locations x
            WHERE x.tenant_id = c.tenant_id AND bm.location_active_at(c.tenant_id, x.id, statement_timestamp())
              AND (requested_location IS NULL OR x.id = requested_location) LOOP
    CONTINUE WHEN COALESCE((bm.resolve_operations_authority(c.tenant_id, c.actor_id, c.membership_id, c.membership_role, NULL,
      l.id, 'view', ARRAY['operations.*']::text[], false, statement_timestamp())->>'allowed')::boolean, false) IS NOT TRUE;
    CONTINUE WHEN NOT bm.schedule_action_authorized(c.tenant_id, c.actor_id, c.membership_id, NULL, l.id, 'view', false);
    places := places || l.id;
  END LOOP;
  IF requested_location IS NOT NULL AND cardinality(places) = 0 THEN
    RAISE EXCEPTION 'clock history unavailable' USING ERRCODE = 'BM404';
  END IF;
  SELECT COALESCE(jsonb_agg(item ORDER BY pressed_at DESC, id), '[]'::jsonb) INTO result FROM (
    SELECT w.id, w.pressed_at, jsonb_build_object(
        'id', w.id, 'person_id', w.membership_id, 'name', COALESCE(bm.record_person_name(w.tenant_id, w.employee_location_assignment_id), 'Someone'),
        'location_id', w.location_id, 'location_name', place.name, 'timezone', place.timezone, 'kind', w.kind,
        'shift_starts_at', bm.operations_utc_text(w.source_starts_at), 'shift_ends_at', bm.operations_utc_text(w.source_ends_at),
        'pressed_at', bm.operations_utc_text(w.pressed_at), 'started_at', bm.operations_utc_text(w.started_at),
        'stopped_at', CASE WHEN w.stopped_at IS NOT NULL THEN bm.operations_utc_text(w.stopped_at) END, 'status', w.status,
        'changes', COALESCE((SELECT jsonb_agg(jsonb_build_object('kind', h.kind, 'from_at', bm.operations_utc_text(h.from_at),
              'to_at', CASE WHEN h.to_at IS NOT NULL THEN bm.operations_utc_text(h.to_at) END, 'reason', h.reason,
              'at', bm.operations_utc_text(h.created_at)) ORDER BY h.created_at, h.id)
            FROM bm.work_clock_changes h WHERE h.tenant_id = w.tenant_id AND h.clock_id = w.id), '[]'::jsonb)) AS item
      FROM bm.work_clocks w JOIN bm.locations place ON place.tenant_id = w.tenant_id AND place.id = w.location_id
     WHERE w.tenant_id = c.tenant_id AND w.location_id = ANY(places)
       AND w.source_starts_at >= from_date::timestamp AT TIME ZONE place.timezone
       AND w.source_starts_at < (through_date + 1)::timestamp AT TIME ZONE place.timezone
     ORDER BY w.pressed_at DESC, w.id LIMIT 500) picked;
  RETURN jsonb_build_object('as_of', bm.operations_utc_text(statement_timestamp()), 'clocks', result);
END $function$;

DO $owners$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY['bm.own_time_on_clock(uuid,uuid,uuid,timestamptz,timestamptz,jsonb)', 'bm.own_time_needs_clock(uuid,uuid)',
    'bm.work_clock_discard(uuid,uuid,integer,text)', 'bm.hours_clock_history(uuid,uuid,date,date)'] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, bm_app, bm_worker', f);
  END LOOP;
END $owners$;
GRANT EXECUTE ON FUNCTION bm.work_clock_discard(uuid,uuid,integer,text), bm.hours_clock_history(uuid,uuid,date,date) TO bm_app;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;

UPDATE bm.customer_export_registry SET columns = columns || 'pressed_at'::text WHERE schema_name = 'bm' AND table_name = 'work_clocks';
INSERT INTO bm.customer_export_registry(schema_name, table_name, columns, row_scope, actor_column, excluded_fields, reason) VALUES
  ('bm', 'work_clock_changes', ARRAY['tenant_id','id','clock_id','location_id','membership_id','kind','from_at','to_at','reason','created_at']::text[], 'tenant', NULL, ARRAY[]::text[],
    'Later starts and discarded clocks, with the reason given.');
GRANT SELECT ON bm.work_clock_changes TO bm_bootstrap_owner;
CREATE POLICY customer_export_reader ON bm.work_clock_changes FOR SELECT TO bm_bootstrap_owner
  USING (tenant_id = NULLIF(current_setting('app.customer_export_tenant', true), '')::uuid);
