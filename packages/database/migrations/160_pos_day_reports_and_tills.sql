-- POS reports and tills (owner, 18 Nov 2026). Replaces the old POS page (report file + typed "Evidenced Sales").
--
--   * Day report: after the last shift closes, the employee whose shift carries "Sends the POS report" (or a
--     manager or owner) takes one or more photos of the whole day report. Employees may upload during the shift
--     and its grace time after it ends.
--   * POS till (shift summary): switched on per store by the owner or a manager. Each shift of the shift
--     pattern has its registers (required or optional, with an optional POS number). Every register's till
--     report is photographed by the employee working that shift; an optional register can be "Not used today"
--     (records $0).
--   * The photos are read by the worker (Claude Haiku 5.5) through bm.pos_read_claim / bm.pos_read_settle: the
--     reader only returns the printed numbers; nothing it returns can choose who sees or changes a report.
--   * The person checks the numbers: "Looks right" saves them; "Something's wrong" saves them as they are,
--     marks the report and tells the store's managers and the owner. A manager or owner fixes the numbers; the
--     numbers read and the fix are both kept.
--   * Tills short or over by more than the store's alert amount tell the managers and the owner.
--   * Fuel names printed on the day report are linked to a fuel grade the first time they are read; owners and
--     managers change the link in Operational setup. The link decides the grade for every report read later.
--   * Employees see only their own tills; managers and owners see everything.
--   * The POS report reminder counts a day report sent here as "in".
-- Append-only: earlier migrations are untouched; existing functions are patched at exact anchors.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE TABLE bm.pos_settings (
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  till_on boolean NOT NULL DEFAULT false,
  alert_minor_units bigint CHECK (alert_minor_units IS NULL OR alert_minor_units BETWEEN 1 AND 100000000),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_by uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  updated_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, location_id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT
);

-- Registers of each shift of the shift pattern (by the shift's position, 1 to 6).
CREATE TABLE bm.pos_registers (
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  shift_position smallint NOT NULL CHECK (shift_position BETWEEN 1 AND 6),
  register_no smallint NOT NULL CHECK (register_no BETWEEN 1 AND 9),
  pos_number text CHECK (pos_number IS NULL OR length(btrim(pos_number)) BETWEEN 1 AND 20),
  required boolean NOT NULL,
  PRIMARY KEY (tenant_id, location_id, shift_position, register_no),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT
);

-- A fuel name as printed on the day report, and the grade it is.
CREATE TABLE bm.pos_fuel_names (
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  printed text NOT NULL CHECK (length(printed) BETWEEN 1 AND 40 AND printed = upper(btrim(printed))),
  grade text NOT NULL CHECK (grade IN ('regular', 'mid', 'premium', 'diesel', 'not_fuel')),
  set_by_person boolean NOT NULL DEFAULT false,
  updated_by uuid REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  updated_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, location_id, printed),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT
);

-- One uploaded day report or till report. A new upload for the same day (and shift and register) replaces the
-- current one; replaced reports are kept.
CREATE TABLE bm.pos_docs (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  location_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('day', 'till')),
  business_date date NOT NULL,
  shift_position smallint CHECK (shift_position BETWEEN 1 AND 6),
  shift_label text CHECK (shift_label IS NULL OR length(shift_label) BETWEEN 1 AND 60),
  register_no smallint CHECK (register_no BETWEEN 1 AND 9),
  shift_assignment_id uuid,
  submitted_by uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  submitted_membership uuid NOT NULL,
  submitted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  not_used boolean NOT NULL DEFAULT false,
  read_state text NOT NULL CHECK (read_state IN ('reading', 'read', 'unreadable')),
  read_problem text CHECK (read_problem IS NULL OR read_problem IN ('wrong_paper', 'unreadable', 'reader')),
  read_attempts smallint NOT NULL DEFAULT 0 CHECK (read_attempts BETWEEN 0 AND 10),
  lease_token uuid,
  lease_until timestamptz,
  read_at timestamptz,
  reading jsonb CHECK (reading IS NULL OR octet_length(reading::text) <= 32768),
  read_values jsonb CHECK (read_values IS NULL OR octet_length(read_values::text) <= 16384),
  fixed_values jsonb CHECK (fixed_values IS NULL OR octet_length(fixed_values::text) <= 16384),
  fixed_by uuid REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  fixed_at timestamptz,
  review text NOT NULL DEFAULT 'open' CHECK (review IN ('open', 'saved', 'flagged', 'fixed')),
  reviewed_by uuid REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  reviewed_at timestamptz,
  flag_note text CHECK (flag_note IS NULL OR length(btrim(flag_note)) BETWEEN 1 AND 500),
  is_current boolean NOT NULL DEFAULT true,
  replaced_at timestamptz,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, submitted_membership) REFERENCES bm.tenant_memberships(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, location_id, shift_assignment_id) REFERENCES bm.shift_assignments(tenant_id, location_id, id) ON DELETE RESTRICT,
  CHECK ((kind = 'day') = (shift_position IS NULL AND register_no IS NULL)),
  CHECK (kind = 'day' OR (shift_position IS NOT NULL AND register_no IS NOT NULL)),
  CHECK (NOT not_used OR kind = 'till'),
  CHECK ((fixed_values IS NULL) = (fixed_by IS NULL) AND (fixed_by IS NULL) = (fixed_at IS NULL))
);
CREATE UNIQUE INDEX pos_docs_current_day ON bm.pos_docs (tenant_id, location_id, business_date) WHERE is_current AND kind = 'day';
CREATE UNIQUE INDEX pos_docs_current_till ON bm.pos_docs (tenant_id, location_id, business_date, shift_position, register_no) WHERE is_current AND kind = 'till';
CREATE INDEX pos_docs_reading ON bm.pos_docs (submitted_at) WHERE read_state = 'reading' AND is_current;
CREATE INDEX pos_docs_by_date ON bm.pos_docs (tenant_id, location_id, business_date) WHERE is_current;
CREATE INDEX pos_docs_by_person ON bm.pos_docs (tenant_id, location_id, submitted_by, business_date DESC) WHERE is_current;

CREATE TABLE bm.pos_doc_photos (
  tenant_id uuid NOT NULL,
  doc_id uuid NOT NULL,
  position smallint NOT NULL CHECK (position BETWEEN 1 AND 8),
  evidence_id uuid NOT NULL,
  PRIMARY KEY (tenant_id, doc_id, position),
  UNIQUE (tenant_id, evidence_id),
  FOREIGN KEY (tenant_id, doc_id) REFERENCES bm.pos_docs(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, evidence_id) REFERENCES bm.evidence_objects(tenant_id, id) ON DELETE RESTRICT
);

DO $tables$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['pos_settings', 'pos_registers', 'pos_fuel_names', 'pos_docs', 'pos_doc_photos'] LOOP
    EXECUTE format('ALTER TABLE bm.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE bm.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY executor ON bm.%I TO bm_queue_executor USING (true) WITH CHECK (true)', t);
    EXECUTE format('REVOKE ALL ON bm.%I FROM PUBLIC, bm_app, bm_worker', t);
  END LOOP;
END $tables$;
GRANT SELECT, INSERT, UPDATE ON bm.pos_settings, bm.pos_fuel_names, bm.pos_docs TO bm_queue_executor;
GRANT SELECT, INSERT, DELETE ON bm.pos_registers TO bm_queue_executor;
GRANT SELECT, INSERT ON bm.pos_doc_photos TO bm_queue_executor;
GRANT SELECT ON bm.calendar_patterns, bm.calendar_pattern_shifts TO bm_queue_executor;

-- Who is asking. manage: owners, partners, and managers of the store while Daily operations is on for them.
CREATE FUNCTION bm.pos_ctx(session_id uuid, loc uuid)
RETURNS TABLE (tenant_id uuid, actor_id uuid, membership_id uuid, role text, manage boolean, tz text, today date)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE c record; l bm.locations%ROWTYPE; works boolean;
BEGIN
  SELECT s.selected_tenant_id AS t, s.user_id AS a, m.id AS m, m.role AS r INTO c
    FROM bm_auth.sessions s
    JOIN bm_auth.users u ON u.id = s.user_id AND u.status = 'active'
    JOIN bm.tenant_memberships m ON m.tenant_id = s.selected_tenant_id AND m.user_id = s.user_id AND m.status = 'active'
   WHERE s.id = session_id AND s.selected_support_grant_id IS NULL AND s.selected_tenant_id IS NOT NULL
     AND s.authenticated_at <= statement_timestamp() AND statement_timestamp() < s.expires_at;
  IF NOT FOUND THEN RAISE EXCEPTION 'POS unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'pos_access'; END IF;
  PERFORM set_config('app.tenant_id', c.t::text, true);
  SELECT * INTO l FROM bm.locations x WHERE x.tenant_id = c.t AND x.id = loc;
  IF NOT FOUND THEN RAISE EXCEPTION 'POS unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'pos_access'; END IF;
  works := EXISTS (SELECT 1 FROM bm.employee_location_assignments a
    WHERE a.tenant_id = c.t AND a.employee_membership_id = c.m AND a.location_id = loc AND a.status = 'active'
      AND a.active_from <= (statement_timestamp() AT TIME ZONE l.timezone)::date
      AND (a.active_until IS NULL OR a.active_until >= (statement_timestamp() AT TIME ZONE l.timezone)::date));
  IF c.r NOT IN ('primary_owner', 'partner') AND NOT works THEN
    RAISE EXCEPTION 'POS unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'pos_access';
  END IF;
  RETURN QUERY SELECT c.t, c.a, c.m, c.r::text,
    c.r IN ('primary_owner', 'partner') OR (c.r = 'manager' AND bm.manager_runs_store(c.t, c.m, loc, 'operations')),
    l.timezone, ((statement_timestamp() AT TIME ZONE l.timezone) - (l.business_day_cutoff - time '00:00'))::date;
END $function$;

CREATE FUNCTION bm.pos_user_name(u uuid) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT COALESCE(NULLIF(btrim(x.name), ''), 'Someone') FROM bm_auth.users x WHERE x.id = u
$function$;

-- The shifts of the pattern in force on a date (position, label, start, end).
CREATE FUNCTION bm.pos_pattern_shifts(t uuid, loc uuid, d date)
RETURNS TABLE (shift_no smallint, label text, start_time time, end_time time, duties text[])
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT s.position, s.label, s.start_time, s.end_time, s.duties FROM bm.calendar_pattern_shifts s
   WHERE s.tenant_id = t AND s.pattern_id = (SELECT p.id FROM bm.calendar_patterns p
     WHERE p.tenant_id = t AND p.location_id = loc AND p.effective_from <= d ORDER BY p.effective_from DESC LIMIT 1)
   ORDER BY s.position
$function$;

-- The employee's shift at the store that is running now (or in its grace time), with its pattern position.
CREATE FUNCTION bm.pos_live_shift(t uuid, loc uuid, member uuid)
RETURNS TABLE (assignment_id uuid, starts_at timestamptz, ends_at timestamptz, business_date date, shift_no smallint, label text, sends_day boolean)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE a record; zone text; local_start timestamp; p record;
BEGIN
  SELECT l.timezone INTO zone FROM bm.locations l WHERE l.tenant_id = t AND l.id = loc;
  SELECT x.id, x.resolved_start_at, x.resolved_end_at,
         EXISTS (SELECT 1 FROM bm.shift_assignment_responsibilities d
                  WHERE d.tenant_id = x.tenant_id AND d.shift_assignment_id = x.id AND d.responsibility = 'pos_report') AS duty
    INTO a
    FROM bm.shift_assignments x
    JOIN bm.schedule_versions s ON s.tenant_id = x.tenant_id AND s.id = x.schedule_version_id AND s.status = 'published'
    JOIN bm.employee_location_assignments e ON e.tenant_id = x.tenant_id AND e.id = x.employee_location_assignment_id
   WHERE x.tenant_id = t AND x.location_id = loc AND x.state = 'published' AND e.status = 'active' AND e.employee_membership_id = member
     AND x.resolved_start_at - bm.effective_shift_grace_seconds(x.tenant_id, x.location_id, x.resolved_end_at, x.grace_before_seconds) * interval '1 second' <= clock_timestamp()
     AND clock_timestamp() < x.resolved_end_at + bm.effective_shift_grace_seconds(x.tenant_id, x.location_id, x.resolved_end_at, x.grace_after_seconds) * interval '1 second'
   ORDER BY x.resolved_start_at, x.id LIMIT 1;
  IF NOT FOUND THEN RETURN; END IF;
  local_start := a.resolved_start_at AT TIME ZONE zone;
  -- The pattern shift that starts at that time, otherwise the one starting closest to it.
  SELECT s.shift_no, s.label INTO p FROM bm.pos_pattern_shifts(t, loc, local_start::date) s
   ORDER BY least(abs(extract(epoch FROM (s.start_time - local_start::time))), 86400 - abs(extract(epoch FROM (s.start_time - local_start::time)))), s.shift_no
   LIMIT 1;
  RETURN QUERY SELECT a.id, a.resolved_start_at, a.resolved_end_at, local_start::date,
    COALESCE(p.shift_no, 1::smallint), COALESCE(p.label, 'Shift'), a.duty;
END $function$;

-- Numbers in a report: whole cents (dollars × 100), gallons as text with up to 3 decimals.
CREATE FUNCTION bm.pos_cents_ok(v jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $function$
  SELECT v IS NULL OR jsonb_typeof(v) = 'null' OR (jsonb_typeof(v) = 'number' AND v::text ~ '^-?[0-9]{1,11}$')
$function$;

CREATE FUNCTION bm.pos_values_ok(kind text, v jsonb) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog AS $function$
DECLARE keys text[]; k text; g jsonb;
BEGIN
  IF v IS NULL OR jsonb_typeof(v) <> 'object' THEN RETURN false; END IF;
  keys := CASE kind WHEN 'day' THEN ARRAY['total_sales', 'fuel_sales', 'merch_sales', 'taxes', 'discounts', 'payment_out']
                    ELSE ARRAY['sales', 'tax', 'total_sales', 'fuel_sales', 'merch_sales', 'short_over'] END;
  IF (v - keys - 'grades') <> '{}'::jsonb OR NOT v ?& keys THEN RETURN false; END IF;
  FOREACH k IN ARRAY keys LOOP
    IF NOT bm.pos_cents_ok(v->k) THEN RETURN false; END IF;
    IF k <> 'short_over' AND k <> 'discounts' AND (v->>k)::numeric < 0 THEN RETURN false; END IF;
  END LOOP;
  IF kind = 'till' THEN RETURN NOT v ? 'grades'; END IF;
  IF NOT v ? 'grades' OR jsonb_typeof(v->'grades') <> 'array' OR jsonb_array_length(v->'grades') > 12 THEN RETURN false; END IF;
  FOR g IN SELECT x FROM jsonb_array_elements(v->'grades') x LOOP
    IF jsonb_typeof(g) <> 'object' OR (g - ARRAY['name', 'grade', 'gallons', 'cents']) <> '{}'::jsonb OR NOT g ?& ARRAY['name', 'grade', 'gallons', 'cents']
       OR jsonb_typeof(g->'name') <> 'string' OR length(g->>'name') NOT BETWEEN 1 AND 40 OR (g->>'name') ~ '[[:cntrl:]]'
       OR jsonb_typeof(g->'grade') <> 'string' OR (g->>'grade') NOT IN ('regular', 'mid', 'premium', 'diesel', 'not_fuel')
       OR NOT (jsonb_typeof(g->'gallons') = 'null' OR (jsonb_typeof(g->'gallons') = 'string' AND (g->>'gallons') ~ '^[0-9]{1,6}(\.[0-9]{1,3})?$'))
       OR NOT bm.pos_cents_ok(g->'cents') OR (g->>'cents')::numeric < 0 THEN
      RETURN false;
    END IF;
  END LOOP;
  RETURN true;
END $function$;

-- Zero numbers for a register that was not used.
CREATE FUNCTION bm.pos_zero_till() RETURNS jsonb LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $function$
  SELECT jsonb_build_object('sales', 0, 'tax', 0, 'total_sales', 0, 'fuel_sales', 0, 'merch_sales', 0, 'short_over', 0)
$function$;

-- Still being read after 3 minutes, or the reader gave up: shown as not read ("slow").
CREATE FUNCTION bm.pos_doc_state(d bm.pos_docs) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT CASE WHEN d.read_state = 'reading' AND (d.submitted_at < clock_timestamp() - interval '3 minutes'
      OR d.read_attempts >= 3 AND (d.lease_until IS NULL OR d.lease_until < clock_timestamp())) THEN 'slow' ELSE d.read_state END
$function$;

CREATE FUNCTION bm.pos_doc_json(d bm.pos_docs, viewer uuid, full_view boolean) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT jsonb_build_object('id', d.id, 'version', d.version, 'kind', d.kind, 'business_date', d.business_date,
    'shift_position', d.shift_position, 'shift_label', d.shift_label, 'register_no', d.register_no,
    'state', bm.pos_doc_state(d), 'problem', d.read_problem, 'review', d.review, 'not_used', d.not_used,
    'mine', d.submitted_by = viewer, 'submitted_by', bm.pos_user_name(d.submitted_by), 'submitted_at', bm.operations_utc_text(d.submitted_at))
  || CASE WHEN full_view OR d.submitted_by = viewer THEN jsonb_build_object(
    'values', COALESCE(d.fixed_values, d.read_values), 'read_values', d.read_values, 'fixed', d.fixed_values IS NOT NULL,
    'fixed_by', CASE WHEN d.fixed_by IS NULL THEN NULL ELSE bm.pos_user_name(d.fixed_by) END,
    'fixed_at', CASE WHEN d.fixed_at IS NULL THEN NULL ELSE bm.operations_utc_text(d.fixed_at) END,
    'flag_note', d.flag_note, 'paper_date', d.reading->>'paper_date', 'period', d.reading->>'period',
    'photos', COALESCE((SELECT jsonb_agg(p.evidence_id ORDER BY p.position) FROM bm.pos_doc_photos p
      WHERE p.tenant_id = d.tenant_id AND p.doc_id = d.id), '[]'::jsonb)) ELSE '{}'::jsonb END
$function$;

-- Cash Safe drops and cash Payouts recorded in Daily operations for a business date (the A4 report prints no
-- "payment out").
CREATE FUNCTION bm.pos_ops_payment_out(t uuid, loc uuid, d date) RETURNS bigint
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT COALESCE((SELECT sum(s.amount_minor_units) FROM bm.safe_drop_revisions s
      JOIN bm.operation_records h ON h.tenant_id = s.tenant_id AND h.id = s.operation_record_id
       AND h.current_revision_id = s.operation_revision_id AND h.current_state = 'active'
      JOIN bm.business_days b ON b.tenant_id = s.tenant_id AND b.id = s.business_day_id
     WHERE s.tenant_id = t AND s.location_id = loc AND b.business_date = d), 0)::bigint
   + COALESCE((SELECT sum(p.amount_minor_units) FROM bm.payout_revisions p
      JOIN bm.operation_records h ON h.tenant_id = p.tenant_id AND h.id = p.operation_record_id
       AND h.current_revision_id = p.operation_revision_id AND h.current_state = 'active'
      JOIN bm.business_days b ON b.tenant_id = p.tenant_id AND b.id = p.business_day_id
     WHERE p.tenant_id = t AND p.location_id = loc AND b.business_date = d AND p.method = 'Cash'), 0)::bigint
$function$;

CREATE FUNCTION bm.pos_audit(t uuid, loc uuid, actor uuid, action text, record uuid, version integer, details jsonb) RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  INSERT INTO bm.audit_events (tenant_id, id, location_id, actor_id, actor_kind, action, record_type, record_id, record_version, details)
  VALUES (t, gen_random_uuid(), loc, actor, 'user', action, 'pos_doc', record, version, details)
$function$;

-- A saved till short or over by more than the store's alert amount tells the managers and the owner.
CREATE FUNCTION bm.pos_till_alert(d bm.pos_docs, actor_membership uuid) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE limit_cents bigint; amount bigint;
BEGIN
  IF d.kind <> 'till' OR NOT d.is_current OR d.review NOT IN ('saved', 'fixed', 'flagged') THEN RETURN; END IF;
  SELECT s.alert_minor_units INTO limit_cents FROM bm.pos_settings s WHERE s.tenant_id = d.tenant_id AND s.location_id = d.location_id;
  amount := (COALESCE(d.fixed_values, d.read_values)->>'short_over')::bigint;
  IF limit_cents IS NULL OR amount IS NULL OR abs(amount) <= limit_cents THEN RETURN; END IF;
  PERFORM bm.notification_fanout(d.tenant_id, d.location_id, 'pos-till-alert:' || d.id::text || ':' || amount::text, NULL,
    'pos_till_alert', 'pos_doc', d.id, jsonb_build_object('kind', 'user', 'id', actor_membership));
END $function$;

-- The POS page for a business date.
CREATE FUNCTION bm.pos_page(session_id uuid, loc uuid, d date) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; s bm.pos_settings%ROWTYPE; live record; day_duty boolean; day_doc bm.pos_docs%ROWTYPE; result jsonb; till_date date;
BEGIN
  SELECT * INTO ctx FROM bm.pos_ctx(session_id, loc);
  IF d IS NULL OR d > ctx.today + 1 OR d < ctx.today - 400 THEN RAISE EXCEPTION 'Invalid POS date' USING ERRCODE = 'BM422'; END IF;
  SELECT * INTO s FROM bm.pos_settings x WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc;
  SELECT * INTO live FROM bm.pos_live_shift(ctx.tenant_id, loc, ctx.membership_id);
  day_duty := ctx.manage OR bm.employee_report_duty_live(ctx.tenant_id, loc, ctx.actor_id, 'pos_report', statement_timestamp());
  SELECT * INTO day_doc FROM bm.pos_docs x WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.kind = 'day'
     AND x.business_date = d AND x.is_current;
  till_date := CASE WHEN ctx.manage OR live.assignment_id IS NULL THEN d ELSE live.business_date END;
  result := jsonb_build_object('manage', ctx.manage, 'role', ctx.role, 'today', ctx.today, 'date', d,
    'till_on', COALESCE(s.till_on, false), 'alert_minor_units', s.alert_minor_units,
    'can_day', day_duty,
    'day', CASE WHEN day_doc.id IS NULL OR NOT (day_duty OR day_doc.submitted_by = ctx.actor_id) THEN NULL
                ELSE bm.pos_doc_json(day_doc, ctx.actor_id, true) END,
    'ops_payment_out', CASE WHEN day_duty THEN bm.pos_ops_payment_out(ctx.tenant_id, loc, d) END,
    'live_shift', CASE WHEN live.assignment_id IS NULL THEN NULL ELSE jsonb_build_object('business_date', live.business_date,
      'position', live.shift_no, 'label', live.label, 'starts_at', bm.operations_utc_text(live.starts_at),
      'ends_at', bm.operations_utc_text(live.ends_at), 'sends_day', live.sends_day) END,
    'shifts', COALESCE((SELECT jsonb_agg(jsonb_build_object('position', p.shift_no, 'label', p.label,
      'start', to_char(p.start_time, 'HH24:MI'), 'end', to_char(p.end_time, 'HH24:MI')) ORDER BY p.shift_no)
      FROM bm.pos_pattern_shifts(ctx.tenant_id, loc, till_date) p), '[]'::jsonb),
    'registers', COALESCE((SELECT jsonb_agg(jsonb_build_object('shift_position', r.shift_position, 'register_no', r.register_no,
      'pos_number', r.pos_number, 'required', r.required) ORDER BY r.shift_position, r.register_no)
      FROM bm.pos_registers r WHERE r.tenant_id = ctx.tenant_id AND r.location_id = loc), '[]'::jsonb),
    'till_date', till_date,
    -- Managers see every till of the date; an employee sees the registers of the shift they are working, with
    -- the numbers only of the tills they sent.
    'tills', COALESCE((SELECT jsonb_agg(bm.pos_doc_json(x, ctx.actor_id, ctx.manage) ORDER BY x.shift_position, x.register_no)
      FROM bm.pos_docs x WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.kind = 'till' AND x.is_current
       AND x.business_date = till_date
       AND (ctx.manage OR (live.assignment_id IS NOT NULL AND x.shift_position = live.shift_no))), '[]'::jsonb),
    'my_tills', CASE WHEN ctx.manage THEN '[]'::jsonb ELSE COALESCE((SELECT jsonb_agg(y.j ORDER BY y.business_date DESC, y.shift_position, y.register_no)
      FROM (SELECT bm.pos_doc_json(x, ctx.actor_id, false) AS j, x.business_date, x.shift_position, x.register_no FROM bm.pos_docs x
        WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.kind = 'till' AND x.is_current AND x.submitted_by = ctx.actor_id
        ORDER BY x.business_date DESC, x.shift_position, x.register_no LIMIT 40) y), '[]'::jsonb) END);
  RETURN result;
END $function$;

-- One report: the person who sent it, the employee sending the day report, managers and owners.
CREATE FUNCTION bm.pos_doc_read(session_id uuid, loc uuid, doc uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; r bm.pos_docs%ROWTYPE; see boolean;
BEGIN
  SELECT * INTO ctx FROM bm.pos_ctx(session_id, loc);
  SELECT * INTO r FROM bm.pos_docs x WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.id = doc;
  IF NOT FOUND THEN RAISE EXCEPTION 'POS report not found' USING ERRCODE = 'BM404', CONSTRAINT = 'pos_doc'; END IF;
  see := ctx.manage OR r.submitted_by = ctx.actor_id OR (r.kind = 'day'
    AND bm.employee_report_duty_live(ctx.tenant_id, loc, ctx.actor_id, 'pos_report', statement_timestamp()));
  IF NOT see THEN RAISE EXCEPTION 'POS report not found' USING ERRCODE = 'BM404', CONSTRAINT = 'pos_doc'; END IF;
  RETURN bm.pos_doc_json(r, ctx.actor_id, true) || jsonb_build_object('current', r.is_current,
    'ops_payment_out', CASE WHEN r.kind = 'day' THEN bm.pos_ops_payment_out(ctx.tenant_id, loc, r.business_date) END);
END $function$;

-- Send a day report or a till report: photos (1 to 8, uploaded first like Safe Drop photos) or, for an optional
-- register, "Not used today". Command: {kind, business_date, shift_position, register_no, photos, not_used}.
CREATE FUNCTION bm.pos_doc_submit(session_id uuid, loc uuid, command jsonb, command_key text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; replay record; k text; d date; pos smallint; reg smallint; unused boolean; photo_ids uuid[]; one uuid;
  live record; assignment uuid; reg_row bm.pos_registers%ROWTYPE; old bm.pos_docs%ROWTYPE; r bm.pos_docs%ROWTYPE; label text; i integer := 0;
BEGIN
  SELECT * INTO ctx FROM bm.pos_ctx(session_id, loc);
  IF command IS NULL OR jsonb_typeof(command) <> 'object'
     OR (command - ARRAY['kind', 'business_date', 'shift_position', 'register_no', 'photos', 'not_used']) <> '{}'::jsonb
     OR command->>'kind' NOT IN ('day', 'till') OR jsonb_typeof(command->'business_date') <> 'string'
     OR (command->>'business_date') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
     OR jsonb_typeof(COALESCE(command->'photos', '[]')) <> 'array' OR jsonb_typeof(COALESCE(command->'not_used', 'false')) <> 'boolean' THEN
    RAISE EXCEPTION 'Invalid POS report' USING ERRCODE = 'BM422';
  END IF;
  k := command->>'kind'; d := (command->>'business_date')::date; unused := COALESCE((command->>'not_used')::boolean, false);
  SELECT array_agg(x::uuid ORDER BY n) INTO photo_ids FROM jsonb_array_elements_text(COALESCE(command->'photos', '[]')) WITH ORDINALITY AS t(x, n)
   WHERE x ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  IF COALESCE(cardinality(photo_ids), 0) <> jsonb_array_length(COALESCE(command->'photos', '[]')) THEN RAISE EXCEPTION 'Invalid POS report' USING ERRCODE = 'BM422'; END IF;
  IF unused AND (k <> 'till' OR COALESCE(cardinality(photo_ids), 0) > 0) THEN RAISE EXCEPTION 'Invalid POS report' USING ERRCODE = 'BM422'; END IF;
  IF NOT unused AND COALESCE(cardinality(photo_ids), 0) NOT BETWEEN 1 AND 8 THEN
    RAISE EXCEPTION 'Add between 1 and 8 photos of the report' USING ERRCODE = 'BM422', CONSTRAINT = 'pos_photos';
  END IF;
  IF d > ctx.today OR d < ctx.today - 366 THEN RAISE EXCEPTION 'Pick a day that has started' USING ERRCODE = 'BM422', CONSTRAINT = 'pos_date'; END IF;
  SELECT * INTO replay FROM bm.reserve_operations_command(ctx.tenant_id, ctx.actor_id, 'pos.doc.submit', command_key,
    jsonb_build_object('location', loc, 'command', command));
  IF replay.replayed THEN RETURN replay.stored_response; END IF;

  IF k = 'day' THEN
    IF command ? 'shift_position' AND jsonb_typeof(command->'shift_position') <> 'null' OR command ? 'register_no' AND jsonb_typeof(command->'register_no') <> 'null' THEN
      RAISE EXCEPTION 'Invalid POS report' USING ERRCODE = 'BM422';
    END IF;
    IF NOT ctx.manage THEN
      IF NOT bm.employee_report_duty_live(ctx.tenant_id, loc, ctx.actor_id, 'pos_report', statement_timestamp()) THEN
        RAISE EXCEPTION 'Only the shift that sends the POS report can send it' USING ERRCODE = 'BM422', CONSTRAINT = 'pos_not_your_shift';
      END IF;
      IF d < ctx.today - 1 THEN RAISE EXCEPTION 'Pick today or yesterday' USING ERRCODE = 'BM422', CONSTRAINT = 'pos_date'; END IF;
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('pos:' || loc::text || ':day:' || d::text, 0));
    SELECT * INTO old FROM bm.pos_docs x WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.kind = 'day' AND x.business_date = d AND x.is_current FOR UPDATE;
  ELSE
    IF NOT COALESCE((SELECT s.till_on FROM bm.pos_settings s WHERE s.tenant_id = ctx.tenant_id AND s.location_id = loc), false) THEN
      RAISE EXCEPTION 'POS till is off at this store' USING ERRCODE = 'BM422', CONSTRAINT = 'pos_till_off';
    END IF;
    IF jsonb_typeof(command->'shift_position') <> 'number' OR jsonb_typeof(command->'register_no') <> 'number'
       OR (command->>'shift_position') !~ '^[1-6]$' OR (command->>'register_no') !~ '^[1-9]$' THEN
      RAISE EXCEPTION 'Invalid POS report' USING ERRCODE = 'BM422';
    END IF;
    pos := (command->>'shift_position')::smallint; reg := (command->>'register_no')::smallint;
    IF NOT ctx.manage THEN
      SELECT * INTO live FROM bm.pos_live_shift(ctx.tenant_id, loc, ctx.membership_id);
      IF live.assignment_id IS NULL OR live.shift_no <> pos OR live.business_date <> d THEN
        RAISE EXCEPTION 'Tills are sent during your shift' USING ERRCODE = 'BM422', CONSTRAINT = 'pos_not_your_shift';
      END IF;
      assignment := live.assignment_id;
    END IF;
    SELECT * INTO reg_row FROM bm.pos_registers x WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.shift_position = pos AND x.register_no = reg;
    IF NOT FOUND THEN RAISE EXCEPTION 'That register is not set up' USING ERRCODE = 'BM422', CONSTRAINT = 'pos_register'; END IF;
    IF unused AND reg_row.required THEN RAISE EXCEPTION 'This register is required' USING ERRCODE = 'BM422', CONSTRAINT = 'pos_register_required'; END IF;
    SELECT p.label INTO label FROM bm.pos_pattern_shifts(ctx.tenant_id, loc, d) p WHERE p.shift_no = pos;
    PERFORM pg_advisory_xact_lock(hashtextextended('pos:' || loc::text || ':till:' || d::text || ':' || pos || ':' || reg, 0));
    SELECT * INTO old FROM bm.pos_docs x WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.kind = 'till' AND x.business_date = d
       AND x.shift_position = pos AND x.register_no = reg AND x.is_current FOR UPDATE;
  END IF;
  -- After a report is checked, only a manager or owner sends it again; an employee never replaces someone else's.
  IF old.id IS NOT NULL AND NOT ctx.manage THEN
    IF old.submitted_by <> ctx.actor_id THEN
      RAISE EXCEPTION 'Someone else already sent this report' USING ERRCODE = 'BM409', CONSTRAINT = 'pos_someone_else';
    END IF;
    IF old.review <> 'open' THEN
      RAISE EXCEPTION 'This report is already saved. Ask a manager to fix it.' USING ERRCODE = 'BM409', CONSTRAINT = 'pos_already_saved';
    END IF;
  END IF;
  IF old.id IS NOT NULL THEN
    UPDATE bm.pos_docs x SET is_current = false, replaced_at = clock_timestamp(), lease_token = NULL, lease_until = NULL, version = x.version + 1
     WHERE x.tenant_id = old.tenant_id AND x.id = old.id;
  END IF;
  INSERT INTO bm.pos_docs (tenant_id, location_id, kind, business_date, shift_position, shift_label, register_no, shift_assignment_id,
      submitted_by, submitted_membership, not_used, read_state, read_values, review, reviewed_by, reviewed_at, read_at)
  VALUES (ctx.tenant_id, loc, k, d, pos, CASE WHEN k = 'till' THEN COALESCE(label, 'Shift ' || pos) END, reg,
      assignment, ctx.actor_id, ctx.membership_id, unused,
      CASE WHEN unused THEN 'read' ELSE 'reading' END, CASE WHEN unused THEN bm.pos_zero_till() END,
      CASE WHEN unused THEN 'saved' ELSE 'open' END, CASE WHEN unused THEN ctx.actor_id END, CASE WHEN unused THEN clock_timestamp() END,
      CASE WHEN unused THEN clock_timestamp() END)
  RETURNING * INTO r;
  IF NOT unused THEN
    FOREACH one IN ARRAY photo_ids LOOP
      i := i + 1;
      IF NOT EXISTS (SELECT 1 FROM bm.entry_photo_drafts x JOIN bm.evidence_objects e ON e.tenant_id = x.tenant_id AND e.id = x.evidence_id
          WHERE x.tenant_id = ctx.tenant_id AND x.evidence_id = one AND x.location_id = loc AND x.created_by_actor_id = ctx.actor_id
            AND e.status = 'clean' AND e.purpose = 'entry_attachment')
         OR EXISTS (SELECT 1 FROM bm.pos_doc_photos p WHERE p.tenant_id = ctx.tenant_id AND p.evidence_id = one) THEN
        RAISE EXCEPTION 'A photo is not ready. Take it again.' USING ERRCODE = 'BM422', CONSTRAINT = 'pos_photo';
      END IF;
      INSERT INTO bm.pos_doc_photos (tenant_id, doc_id, position, evidence_id) VALUES (ctx.tenant_id, r.id, i, one);
    END LOOP;
  END IF;
  PERFORM bm.pos_audit(ctx.tenant_id, loc, ctx.actor_id, 'pos.doc.submitted', r.id, 1, jsonb_build_object('kind', k, 'business_date', d,
    'shift_position', pos, 'register_no', reg, 'not_used', unused, 'photos', COALESCE(cardinality(photo_ids), 0), 'replaces', old.id));
  PERFORM bm.complete_operations_command(ctx.tenant_id, ctx.actor_id, 'pos.doc.submit', command_key, bm.pos_doc_json(r, ctx.actor_id, true));
  RETURN bm.pos_doc_json(r, ctx.actor_id, true);
END $function$;

-- "Looks right · Save" or "Something's wrong" (with an optional note). The sender, managers and owners.
CREATE FUNCTION bm.pos_doc_review(session_id uuid, loc uuid, doc uuid, action text, note text, expected integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; r bm.pos_docs%ROWTYPE; clean_note text := NULLIF(btrim(COALESCE(note, '')), '');
BEGIN
  SELECT * INTO ctx FROM bm.pos_ctx(session_id, loc);
  IF action NOT IN ('save', 'flag') OR expected IS NULL OR clean_note IS NOT NULL AND length(clean_note) > 500 THEN
    RAISE EXCEPTION 'Invalid POS review' USING ERRCODE = 'BM422';
  END IF;
  SELECT * INTO r FROM bm.pos_docs x WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.id = doc FOR UPDATE;
  IF NOT FOUND OR NOT (ctx.manage OR r.submitted_by = ctx.actor_id) THEN
    RAISE EXCEPTION 'POS report not found' USING ERRCODE = 'BM404', CONSTRAINT = 'pos_doc';
  END IF;
  IF NOT r.is_current OR r.version <> expected THEN
    RAISE EXCEPTION 'This report changed. Refresh and try again.' USING ERRCODE = 'BM409', CONSTRAINT = 'pos_doc_version';
  END IF;
  IF r.review <> 'open' THEN RAISE EXCEPTION 'This report is already checked' USING ERRCODE = 'BM409', CONSTRAINT = 'pos_already_saved'; END IF;
  IF action = 'save' AND r.read_state <> 'read' THEN
    RAISE EXCEPTION 'The numbers are not read yet' USING ERRCODE = 'BM422', CONSTRAINT = 'pos_not_read';
  END IF;
  UPDATE bm.pos_docs x SET review = CASE WHEN action = 'save' THEN 'saved' ELSE 'flagged' END, reviewed_by = ctx.actor_id,
      reviewed_at = clock_timestamp(), flag_note = CASE WHEN action = 'flag' THEN clean_note END, version = x.version + 1
   WHERE x.tenant_id = r.tenant_id AND x.id = r.id RETURNING * INTO r;
  PERFORM bm.pos_audit(ctx.tenant_id, loc, ctx.actor_id, CASE WHEN action = 'save' THEN 'pos.doc.saved' ELSE 'pos.doc.flagged' END,
    r.id, r.version, jsonb_build_object('kind', r.kind, 'business_date', r.business_date));
  IF action = 'flag' THEN
    PERFORM bm.notification_fanout(ctx.tenant_id, loc, 'pos-flag:' || r.id::text, NULL, 'pos_flag', 'pos_doc', r.id,
      jsonb_build_object('kind', 'user', 'id', ctx.membership_id));
  END IF;
  PERFORM bm.pos_till_alert(r, ctx.membership_id);
  RETURN bm.pos_doc_json(r, ctx.actor_id, true);
END $function$;

-- A manager or owner fixes the numbers. The numbers read stay with the report.
CREATE FUNCTION bm.pos_doc_fix(session_id uuid, loc uuid, doc uuid, fixed jsonb, expected integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; r bm.pos_docs%ROWTYPE;
BEGIN
  SELECT * INTO ctx FROM bm.pos_ctx(session_id, loc);
  IF NOT ctx.manage THEN RAISE EXCEPTION 'Only managers and owners fix POS reports' USING ERRCODE = 'BM404', CONSTRAINT = 'pos_doc'; END IF;
  SELECT * INTO r FROM bm.pos_docs x WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.id = doc FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'POS report not found' USING ERRCODE = 'BM404', CONSTRAINT = 'pos_doc'; END IF;
  IF expected IS NULL OR NOT r.is_current OR r.version <> expected THEN
    RAISE EXCEPTION 'This report changed. Refresh and try again.' USING ERRCODE = 'BM409', CONSTRAINT = 'pos_doc_version';
  END IF;
  IF NOT bm.pos_values_ok(r.kind, fixed) THEN RAISE EXCEPTION 'Check the numbers' USING ERRCODE = 'BM422', CONSTRAINT = 'pos_values'; END IF;
  UPDATE bm.pos_docs x SET fixed_values = fixed, fixed_by = ctx.actor_id, fixed_at = clock_timestamp(), review = 'fixed',
      reviewed_by = COALESCE(x.reviewed_by, ctx.actor_id), reviewed_at = COALESCE(x.reviewed_at, clock_timestamp()), version = x.version + 1
   WHERE x.tenant_id = r.tenant_id AND x.id = r.id RETURNING * INTO r;
  PERFORM bm.pos_audit(ctx.tenant_id, loc, ctx.actor_id, 'pos.doc.fixed', r.id, r.version,
    jsonb_build_object('kind', r.kind, 'business_date', r.business_date, 'read', r.read_values, 'fixed', fixed));
  PERFORM bm.pos_till_alert(r, ctx.membership_id);
  RETURN bm.pos_doc_json(r, ctx.actor_id, true);
END $function$;

-- Setup: POS till switch, registers per shift, short/over alert and fuel names. Everyone at the store reads it;
-- owners, partners and managers change it.
CREATE FUNCTION bm.pos_setup_read(session_id uuid, loc uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; s bm.pos_settings%ROWTYPE;
BEGIN
  SELECT * INTO ctx FROM bm.pos_ctx(session_id, loc);
  SELECT * INTO s FROM bm.pos_settings x WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc;
  RETURN jsonb_build_object('can_edit', ctx.manage, 'till_on', COALESCE(s.till_on, false), 'alert_minor_units', s.alert_minor_units,
    'version', COALESCE(s.version, 0),
    'shifts', COALESCE((SELECT jsonb_agg(jsonb_build_object('position', p.shift_no, 'label', p.label,
      'start', to_char(p.start_time, 'HH24:MI'), 'end', to_char(p.end_time, 'HH24:MI'), 'sends_day', 'pos_report' = ANY (p.duties)) ORDER BY p.shift_no)
      FROM bm.pos_pattern_shifts(ctx.tenant_id, loc, ctx.today) p), '[]'::jsonb),
    'registers', COALESCE((SELECT jsonb_agg(jsonb_build_object('shift_position', r.shift_position, 'register_no', r.register_no,
      'pos_number', r.pos_number, 'required', r.required) ORDER BY r.shift_position, r.register_no)
      FROM bm.pos_registers r WHERE r.tenant_id = ctx.tenant_id AND r.location_id = loc), '[]'::jsonb),
    'fuel_names', COALESCE((SELECT jsonb_agg(jsonb_build_object('printed', f.printed, 'grade', f.grade) ORDER BY f.printed)
      FROM bm.pos_fuel_names f WHERE f.tenant_id = ctx.tenant_id AND f.location_id = loc), '[]'::jsonb));
END $function$;

-- Command: {expected_version, till_on, alert_minor_units, registers: [{shift_position, register_no, pos_number, required}]}.
CREATE FUNCTION bm.pos_setup_save(session_id uuid, loc uuid, command jsonb) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; s bm.pos_settings%ROWTYPE; item jsonb; n integer := 0;
BEGIN
  SELECT * INTO ctx FROM bm.pos_ctx(session_id, loc);
  IF NOT ctx.manage THEN RAISE EXCEPTION 'Only owners and managers change POS setup' USING ERRCODE = 'BM404', CONSTRAINT = 'pos_access'; END IF;
  IF command IS NULL OR jsonb_typeof(command) <> 'object'
     OR (command - ARRAY['expected_version', 'till_on', 'alert_minor_units', 'registers']) <> '{}'::jsonb
     OR NOT command ?& ARRAY['expected_version', 'till_on', 'alert_minor_units', 'registers']
     OR jsonb_typeof(command->'expected_version') <> 'number' OR jsonb_typeof(command->'till_on') <> 'boolean'
     OR NOT (jsonb_typeof(command->'alert_minor_units') = 'null' OR (jsonb_typeof(command->'alert_minor_units') = 'number'
       AND (command->>'alert_minor_units') ~ '^[0-9]{1,9}$' AND (command->>'alert_minor_units')::bigint BETWEEN 1 AND 100000000))
     OR jsonb_typeof(command->'registers') <> 'array' OR jsonb_array_length(command->'registers') > 54 THEN
    RAISE EXCEPTION 'Invalid POS setup' USING ERRCODE = 'BM422';
  END IF;
  FOR item IN SELECT x FROM jsonb_array_elements(command->'registers') x LOOP
    IF jsonb_typeof(item) <> 'object' OR (item - ARRAY['shift_position', 'register_no', 'pos_number', 'required']) <> '{}'::jsonb
       OR NOT item ?& ARRAY['shift_position', 'register_no', 'pos_number', 'required']
       OR (item->>'shift_position') !~ '^[1-6]$' OR (item->>'register_no') !~ '^[1-9]$' OR jsonb_typeof(item->'required') <> 'boolean'
       OR NOT (jsonb_typeof(item->'pos_number') = 'null' OR (jsonb_typeof(item->'pos_number') = 'string' AND length(btrim(item->>'pos_number')) <= 20
         AND (item->>'pos_number') !~ '[[:cntrl:]]')) THEN
      RAISE EXCEPTION 'Invalid POS setup' USING ERRCODE = 'BM422';
    END IF;
  END LOOP;
  PERFORM pg_advisory_xact_lock(hashtextextended('pos-setup:' || loc::text, 0));
  SELECT * INTO s FROM bm.pos_settings x WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc FOR UPDATE;
  IF COALESCE(s.version, 0) <> (command->>'expected_version')::integer THEN
    RAISE EXCEPTION 'POS setup changed. Refresh and try again.' USING ERRCODE = 'BM409', CONSTRAINT = 'pos_setup_version';
  END IF;
  INSERT INTO bm.pos_settings (tenant_id, location_id, till_on, alert_minor_units, version, updated_by)
  VALUES (ctx.tenant_id, loc, (command->>'till_on')::boolean, (command->>'alert_minor_units')::bigint, 1, ctx.actor_id)
  ON CONFLICT (tenant_id, location_id) DO UPDATE SET till_on = EXCLUDED.till_on, alert_minor_units = EXCLUDED.alert_minor_units,
    version = bm.pos_settings.version + 1, updated_by = EXCLUDED.updated_by, updated_at = transaction_timestamp()
  RETURNING * INTO s;
  DELETE FROM bm.pos_registers x WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc;
  BEGIN
    INSERT INTO bm.pos_registers (tenant_id, location_id, shift_position, register_no, pos_number, required)
    SELECT ctx.tenant_id, loc, (x->>'shift_position')::smallint, (x->>'register_no')::smallint, NULLIF(btrim(x->>'pos_number'), ''), (x->>'required')::boolean
      FROM jsonb_array_elements(command->'registers') x;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'Each register of a shift needs its own number' USING ERRCODE = 'BM422', CONSTRAINT = 'pos_register';
  END;
  GET DIAGNOSTICS n = ROW_COUNT;
  INSERT INTO bm.audit_events (tenant_id, id, location_id, actor_id, actor_kind, action, record_type, record_id, record_version, details)
  VALUES (ctx.tenant_id, gen_random_uuid(), loc, ctx.actor_id, 'user', 'pos.setup.saved', 'pos_settings', loc, s.version,
    jsonb_build_object('till_on', s.till_on, 'alert_minor_units', s.alert_minor_units, 'registers', n));
  RETURN bm.pos_setup_read(session_id, loc);
END $function$;

-- Command: {names: [{printed, grade}]}: changes the grade of fuel names already on the list.
CREATE FUNCTION bm.pos_fuel_names_save(session_id uuid, loc uuid, command jsonb) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; item jsonb; changed integer := 0; n integer;
BEGIN
  SELECT * INTO ctx FROM bm.pos_ctx(session_id, loc);
  IF NOT ctx.manage THEN RAISE EXCEPTION 'Only owners and managers change POS setup' USING ERRCODE = 'BM404', CONSTRAINT = 'pos_access'; END IF;
  IF command IS NULL OR jsonb_typeof(command) <> 'object' OR (command - 'names') <> '{}'::jsonb OR jsonb_typeof(command->'names') <> 'array'
     OR jsonb_array_length(command->'names') NOT BETWEEN 1 AND 60 THEN
    RAISE EXCEPTION 'Invalid fuel names' USING ERRCODE = 'BM422';
  END IF;
  FOR item IN SELECT x FROM jsonb_array_elements(command->'names') x LOOP
    IF jsonb_typeof(item) <> 'object' OR (item - ARRAY['printed', 'grade']) <> '{}'::jsonb OR jsonb_typeof(item->'printed') <> 'string'
       OR jsonb_typeof(item->'grade') <> 'string' OR (item->>'grade') NOT IN ('regular', 'mid', 'premium', 'diesel', 'not_fuel') THEN
      RAISE EXCEPTION 'Invalid fuel names' USING ERRCODE = 'BM422';
    END IF;
    UPDATE bm.pos_fuel_names f SET grade = item->>'grade', set_by_person = true, updated_by = ctx.actor_id, updated_at = transaction_timestamp()
     WHERE f.tenant_id = ctx.tenant_id AND f.location_id = loc AND f.printed = item->>'printed' AND f.grade <> item->>'grade';
    GET DIAGNOSTICS n = ROW_COUNT; changed := changed + n;
  END LOOP;
  IF changed > 0 THEN
    INSERT INTO bm.audit_events (tenant_id, id, location_id, actor_id, actor_kind, action, record_type, record_id, record_version, details)
    VALUES (ctx.tenant_id, gen_random_uuid(), loc, ctx.actor_id, 'user', 'pos.setup.fuel_names', 'pos_settings', loc, 1,
      jsonb_build_object('changed', changed));
  END IF;
  RETURN bm.pos_setup_read(session_id, loc);
END $function$;

-- Worker: the next report to read, with its photos and the store's fuel names. Lease in seconds.
CREATE FUNCTION bm.pos_read_claim(lease_seconds integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE r bm.pos_docs%ROWTYPE; token uuid := gen_random_uuid();
BEGIN
  IF lease_seconds IS NULL OR lease_seconds NOT BETWEEN 10 AND 600 THEN RAISE EXCEPTION 'Invalid POS lease' USING ERRCODE = '22023'; END IF;
  SELECT * INTO r FROM bm.pos_docs x
   WHERE x.read_state = 'reading' AND x.is_current AND x.read_attempts < 3
     AND (x.lease_until IS NULL OR x.lease_until < clock_timestamp())
     AND x.submitted_at > clock_timestamp() - interval '2 days'
   ORDER BY x.submitted_at LIMIT 1 FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN RETURN jsonb_build_object('status', 'idle'); END IF;
  UPDATE bm.pos_docs x SET read_attempts = x.read_attempts + 1, lease_token = token,
      lease_until = clock_timestamp() + lease_seconds * interval '1 second'
   WHERE x.tenant_id = r.tenant_id AND x.id = r.id;
  RETURN jsonb_build_object('status', 'claimed', 'doc_id', r.id, 'tenant_id', r.tenant_id, 'token', token, 'kind', r.kind,
    'business_date', r.business_date,
    'photos', COALESCE((SELECT jsonb_agg(jsonb_build_object('evidence_id', v.evidence_id, 'evidence_version', v.object_version,
        'storage_key', v.storage_key, 'media_type', v.media_type, 'checksum_sha256', v.checksum_sha256, 'byte_size', v.byte_size::text,
        'provider_object_version', v.provider_object_version) ORDER BY p.position)
      FROM bm.pos_doc_photos p
      JOIN bm.evidence_objects e ON e.tenant_id = p.tenant_id AND e.id = p.evidence_id AND e.status = 'clean'
      JOIN bm.evidence_object_versions v ON v.tenant_id = e.tenant_id AND v.evidence_id = e.id AND v.storage_provider = 'local-private'
       AND v.object_version = (SELECT max(w.object_version) FROM bm.evidence_object_versions w WHERE w.tenant_id = e.tenant_id AND w.evidence_id = e.id)
      WHERE p.tenant_id = r.tenant_id AND p.doc_id = r.id), '[]'::jsonb),
    'fuel_names', COALESCE((SELECT jsonb_agg(jsonb_build_object('printed', f.printed, 'grade', f.grade) ORDER BY f.printed)
      FROM bm.pos_fuel_names f WHERE f.tenant_id = r.tenant_id AND f.location_id = r.location_id), '[]'::jsonb));
END $function$;

-- Worker: what the reader returned. reading = {ok, problem, values, paper_date, period}. Grades in values carry the
-- reader's guess; a fuel name already linked at the store keeps its link, a new name is added with the guess.
CREATE FUNCTION bm.pos_read_settle(doc uuid, token uuid, answer jsonb) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE r bm.pos_docs%ROWTYPE; v jsonb; g jsonb; linked text; grades jsonb := '[]'::jsonb; ok boolean; problem text; paper text;
BEGIN
  IF answer IS NULL OR jsonb_typeof(answer) <> 'object' OR octet_length(answer::text) > 32768
     OR (answer - ARRAY['ok', 'problem', 'values', 'paper_date', 'period']) <> '{}'::jsonb OR jsonb_typeof(answer->'ok') <> 'boolean' THEN
    RAISE EXCEPTION 'Invalid POS reading' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO r FROM bm.pos_docs x WHERE x.id = doc AND x.lease_token = token FOR UPDATE;
  IF NOT FOUND OR r.read_state <> 'reading' OR NOT r.is_current THEN RETURN jsonb_build_object('status', 'stale'); END IF;
  ok := (answer->>'ok')::boolean;
  problem := CASE WHEN ok THEN NULL WHEN answer->>'problem' = 'wrong_paper' THEN 'wrong_paper' ELSE 'unreadable' END;
  paper := CASE WHEN jsonb_typeof(answer->'paper_date') = 'string' AND (answer->>'paper_date') ~ '^20[0-9]{2}-[01][0-9]-[0-3][0-9]$'
    THEN answer->>'paper_date' END;
  v := answer->'values';
  IF ok THEN
    IF r.kind = 'day' AND jsonb_typeof(v->'grades') = 'array' THEN
      FOR g IN SELECT x FROM jsonb_array_elements(v->'grades') x LOOP
        IF jsonb_typeof(g) = 'object' AND jsonb_typeof(g->'name') = 'string' THEN
          g := g || jsonb_build_object('name', upper(btrim(g->>'name')));
          IF length(g->>'name') BETWEEN 1 AND 40 AND (g->>'name') !~ '[[:cntrl:]]' THEN
            SELECT f.grade INTO linked FROM bm.pos_fuel_names f WHERE f.tenant_id = r.tenant_id AND f.location_id = r.location_id AND f.printed = g->>'name';
            IF linked IS NULL AND (g->>'grade') IN ('regular', 'mid', 'premium', 'diesel', 'not_fuel') THEN
              INSERT INTO bm.pos_fuel_names (tenant_id, location_id, printed, grade) VALUES (r.tenant_id, r.location_id, g->>'name', g->>'grade')
              ON CONFLICT DO NOTHING;
              linked := g->>'grade';
            END IF;
            g := g || jsonb_build_object('grade', COALESCE(linked, 'not_fuel'));
          END IF;
        END IF;
        grades := grades || jsonb_build_array(g);
        linked := NULL;
      END LOOP;
      v := v || jsonb_build_object('grades', grades);
    END IF;
    IF NOT bm.pos_values_ok(r.kind, v) THEN ok := false; problem := 'unreadable'; END IF;
  END IF;
  UPDATE bm.pos_docs x SET read_state = CASE WHEN ok THEN 'read' ELSE 'unreadable' END, read_problem = problem,
      read_values = CASE WHEN ok THEN v END, read_at = clock_timestamp(), lease_token = NULL, lease_until = NULL,
      reading = jsonb_build_object('paper_date', paper,
        'period', CASE WHEN jsonb_typeof(answer->'period') = 'string' THEN left(answer->>'period', 120) END),
      version = x.version + 1
   WHERE x.tenant_id = r.tenant_id AND x.id = r.id;
  RETURN jsonb_build_object('status', 'succeeded', 'read', ok);
END $function$;

-- Worker: the reader could not answer. After the third try the report shows as not read.
CREATE FUNCTION bm.pos_read_fail(doc uuid, token uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE r bm.pos_docs%ROWTYPE;
BEGIN
  SELECT * INTO r FROM bm.pos_docs x WHERE x.id = doc AND x.lease_token = token FOR UPDATE;
  IF NOT FOUND OR r.read_state <> 'reading' THEN RETURN jsonb_build_object('status', 'stale'); END IF;
  UPDATE bm.pos_docs x SET lease_token = NULL, lease_until = NULL,
      read_state = CASE WHEN x.read_attempts >= 3 THEN 'unreadable' ELSE 'reading' END,
      read_problem = CASE WHEN x.read_attempts >= 3 THEN 'reader' END,
      version = CASE WHEN x.read_attempts >= 3 THEN x.version + 1 ELSE x.version END
   WHERE x.tenant_id = r.tenant_id AND x.id = r.id;
  RETURN jsonb_build_object('status', 'failed');
END $function$;

-- Is the till switched on at a store where this employee works (for the menu)?
CREATE FUNCTION bm.pos_till_on_for(session_id uuid, loc uuid) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record;
BEGIN
  SELECT * INTO ctx FROM bm.pos_ctx(session_id, loc);
  RETURN COALESCE((SELECT s.till_on FROM bm.pos_settings s WHERE s.tenant_id = ctx.tenant_id AND s.location_id = loc), false);
EXCEPTION WHEN SQLSTATE 'BM404' THEN RETURN false;
END $function$;

-- Notices: a flagged report (while it is still flagged) and a till over the alert amount, for managers and owners.
ALTER TABLE bm.notification_inbox DROP CONSTRAINT notification_inbox_kind_check;
ALTER TABLE bm.notification_inbox ADD CONSTRAINT notification_inbox_kind_check CHECK (kind IN (
  'correction','report_revision','pnc_issue','fuel_issue','advance','void_summary','source_failure',
  'schedule_change','import','owner_confirmation','report_replaced','pos_report_due','pos_report_missing',
  'cash_over_limit','fuel_variance','pnc_receipt_check','schedule_autocopy',
  'clock_autostop','clock_autostop_team','clock_forced','pos_flag','pos_till_alert'));

DO $patch$
DECLARE original text; anchor text;
BEGIN
  original := pg_get_functiondef('bm.notification_project(bm.notification_inbox)'::regprocedure);
  anchor := 'WHEN ''clock_forced'' THEN ''A manager clocked you out''';
  IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN
    RAISE EXCEPTION 'Unexpected notification_project definition';
  END IF;
  EXECUTE replace(original, anchor, anchor || ' WHEN ''pos_flag'' THEN ''A POS report needs checking'''
    || ' WHEN ''pos_till_alert'' THEN ''A till is short or over''');

  original := pg_get_functiondef('bm.notification_allowed(bm.notification_inbox)'::regprocedure);
  anchor := ' IF n.kind=''schedule_autocopy'' THEN';
  IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN
    RAISE EXCEPTION 'Unexpected notification_allowed definition';
  END IF;
  EXECUTE replace(original, anchor, ' IF n.kind IN(''pos_flag'',''pos_till_alert'') THEN
  IF m.role NOT IN(''primary_owner'',''partner'') AND NOT (m.role=''manager'' AND bm.manager_runs_store(n.tenant_id,m.id,n.location_id,''operations'')) THEN RETURN false; END IF;
  RETURN EXISTS(SELECT 1 FROM bm.pos_docs pd WHERE pd.tenant_id=n.tenant_id AND pd.id=n.target_id AND pd.location_id=n.location_id AND pd.is_current
    AND (n.kind=''pos_till_alert'' OR pd.review=''flagged''));
 END IF;' || anchor);

  original := pg_get_functiondef('bm.notification_detail(uuid,uuid,boolean)'::regprocedure);
  anchor := ' ELSIF n.target_type=''pnc_receipt'' THEN';
  IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN
    RAISE EXCEPTION 'Unexpected notification_detail definition';
  END IF;
  EXECUTE replace(original, anchor, ' ELSIF n.target_type=''pos_doc'' THEN
  SELECT pd.business_date, pd.kind INTO s FROM bm.pos_docs pd WHERE pd.tenant_id=n.tenant_id AND pd.id=n.target_id;
  IF FOUND THEN result:=jsonb_set(result,''{href}'',to_jsonb(''/pos?location=''||n.location_id::text||''&date=''||s.business_date::text||''&tab=''||CASE WHEN s.kind=''day'' THEN ''day'' ELSE ''tills'' END||''&doc=''||n.target_id::text)); END IF;' || anchor);

  -- The reminder and the missing-report notice count a day report sent on the new POS page.
  original := pg_get_functiondef('bm.pos_report_in(uuid,uuid,date)'::regprocedure);
  anchor := 'r.business_date = p_date AND r.is_current)';
  IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN
    RAISE EXCEPTION 'Unexpected pos_report_in definition';
  END IF;
  EXECUTE replace(original, anchor, anchor || ' OR EXISTS (SELECT 1 FROM bm.pos_docs d WHERE d.tenant_id = p_tenant AND d.location_id = p_location
      AND d.kind = ''day'' AND d.business_date = p_date AND d.is_current)');

  -- Setup boxes: "Last changed by" for the POS box.
  original := pg_get_functiondef('bm.setup_last_changes(uuid,uuid)'::regprocedure);
  anchor := '(''pnc_setup'', ARRAY[''pnc.setup.saved'']),';
  IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN
    RAISE EXCEPTION 'Unexpected setup_last_changes definition';
  END IF;
  EXECUTE replace(original, anchor, anchor || ' (''pos_setup'', ARRAY[''pos.setup.%'']),');
END $patch$;

DO $own$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY['bm.pos_page(uuid,uuid,date)', 'bm.pos_doc_read(uuid,uuid,uuid)', 'bm.pos_doc_submit(uuid,uuid,jsonb,text)',
      'bm.pos_doc_review(uuid,uuid,uuid,text,text,integer)', 'bm.pos_doc_fix(uuid,uuid,uuid,jsonb,integer)', 'bm.pos_setup_read(uuid,uuid)',
      'bm.pos_setup_save(uuid,uuid,jsonb)', 'bm.pos_fuel_names_save(uuid,uuid,jsonb)', 'bm.pos_till_on_for(uuid,uuid)'] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, bm_worker', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO bm_app', f);
  END LOOP;
  FOREACH f IN ARRAY ARRAY['bm.pos_read_claim(integer)', 'bm.pos_read_settle(uuid,uuid,jsonb)', 'bm.pos_read_fail(uuid,uuid)'] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, bm_app', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO bm_worker', f);
  END LOOP;
  FOREACH f IN ARRAY ARRAY['bm.pos_ctx(uuid,uuid)', 'bm.pos_user_name(uuid)', 'bm.pos_pattern_shifts(uuid,uuid,date)',
      'bm.pos_live_shift(uuid,uuid,uuid)', 'bm.pos_cents_ok(jsonb)', 'bm.pos_values_ok(text,jsonb)', 'bm.pos_zero_till()',
      'bm.pos_doc_state(bm.pos_docs)', 'bm.pos_doc_json(bm.pos_docs,uuid,boolean)', 'bm.pos_ops_payment_out(uuid,uuid,date)',
      'bm.pos_audit(uuid,uuid,uuid,text,uuid,integer,jsonb)', 'bm.pos_till_alert(bm.pos_docs,uuid)'] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, bm_app, bm_worker', f);
  END LOOP;
END $own$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
