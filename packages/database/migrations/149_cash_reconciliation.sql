-- Cash reconciliation and Money transfers (owner, 16 Nov 2026).
--  * Two kinds of cash wait at each location until someone picks them up: 1's and 5's (Safe Drops in the
--    "Liquid Cash" category) and Weekend Safe Drop (category "Reg Safe"). The owner sets a start date and the
--    amount on hand for each (bm.cash_recon_settings); from then on every active drop adds to the balance.
--  * Balance = starting amount + drops since the start date − money taken out + money brought in
--    (bm.cash_movements: pickups, conversions to PNC and transfers). Nothing can take out more than is on hand.
--  * Weekend money: a per-location choice of which drops count (every Weekend Safe Drop entry, or only those
--    made on Saturday or Sunday; weekday ones then count as 1's and 5's) and whether it joins PNC by itself on
--    Monday at 9 PM location time (on by default). "Convert to PNC" does it at once. Money that joins PNC is added
--    to that day's PNC drops total (a Saturday or Sunday goes to the next Monday), so the PNC page compares
--    the device receipt with drops plus that money.
--  * Transfers move money between locations (or between kinds at one location): from 1's and 5's or Weekend to
--    1's and 5's, Weekend or PNC.
--  * Who: owners and partners always; a manager of the location unless the owner turned him off
--    (bm.cash_recon_manager_off, on by default). A transfer needs access at both locations. Only owners and
--    partners set the starting amounts, switch managers, undo a pickup or cancel a transfer (with a reason).
-- Append-only: earlier migrations are untouched.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE TABLE bm.cash_recon_settings (
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  start_date date NOT NULL,
  ones_opening bigint NOT NULL CHECK (ones_opening BETWEEN 0 AND 100000000000),
  weekend_opening bigint NOT NULL CHECK (weekend_opening BETWEEN 0 AND 100000000000),
  weekend_mode text NOT NULL DEFAULT 'all' CHECK (weekend_mode IN ('all', 'sat_sun')),
  auto_convert boolean NOT NULL DEFAULT true,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_by uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_by uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, location_id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT
);

CREATE TABLE bm.cash_recon_manager_off (
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  membership_id uuid NOT NULL,
  set_by uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  set_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, location_id, membership_id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, membership_id) REFERENCES bm.tenant_memberships(tenant_id, id) ON DELETE RESTRICT
);

CREATE TABLE bm.cash_movements (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('pickup', 'convert', 'transfer')),
  from_location uuid NOT NULL,
  from_type text NOT NULL CHECK (from_type IN ('ones', 'weekend')),
  to_location uuid,
  to_type text CHECK (to_type IN ('ones', 'weekend', 'pnc')),
  cents bigint NOT NULL CHECK (cents BETWEEN 1 AND 100000000000),
  occurred_at timestamptz NOT NULL,
  occurred_on date NOT NULL,
  pnc_date date,
  full_amount boolean NOT NULL DEFAULT false,
  auto boolean NOT NULL DEFAULT false,
  note text CHECK (note IS NULL OR length(note) <= 500),
  evidence_id uuid,
  from_before bigint NOT NULL,
  to_before bigint,
  created_by uuid REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'undone')),
  undone_by uuid REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  undone_at timestamptz,
  undo_reason text CHECK (undo_reason IS NULL OR length(undo_reason) <= 500),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, from_location) REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, to_location) REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT,
  CHECK (kind <> 'pickup' OR (to_location IS NULL AND to_type IS NULL)),
  CHECK (kind <> 'convert' OR (to_location = from_location AND from_type = 'weekend' AND to_type = 'pnc')),
  CHECK (kind <> 'transfer' OR (to_location IS NOT NULL AND to_type IS NOT NULL
    AND NOT (to_location = from_location AND to_type = from_type))),
  CHECK ((to_type = 'pnc') = (pnc_date IS NOT NULL)),
  CHECK (auto = false OR (kind = 'convert' AND created_by IS NULL)),
  CHECK (auto OR created_by IS NOT NULL),
  CHECK ((state = 'undone') = (undone_at IS NOT NULL AND undone_by IS NOT NULL AND undo_reason IS NOT NULL))
);
CREATE INDEX cash_movements_from ON bm.cash_movements (tenant_id, from_location, from_type, created_at DESC);
CREATE INDEX cash_movements_to ON bm.cash_movements (tenant_id, to_location, to_type, created_at DESC);
CREATE INDEX cash_movements_pnc ON bm.cash_movements (tenant_id, to_location, pnc_date) WHERE to_type = 'pnc' AND state = 'active';
CREATE UNIQUE INDEX cash_movements_photo ON bm.cash_movements (tenant_id, evidence_id) WHERE evidence_id IS NOT NULL;

-- One row per location and Monday once the 9 PM check has run (converted or not), so it runs once a week.
CREATE TABLE bm.cash_weekend_runs (
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  monday date NOT NULL,
  movement_id uuid,
  ran_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, location_id, monday),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT
);

DO $tables$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['cash_recon_settings', 'cash_recon_manager_off', 'cash_movements', 'cash_weekend_runs'] LOOP
    EXECUTE format('ALTER TABLE bm.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE bm.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY executor ON bm.%I TO bm_queue_executor USING (true) WITH CHECK (true)', t);
    EXECUTE format('REVOKE ALL ON bm.%I FROM PUBLIC, bm_app, bm_worker', t);
  END LOOP;
END $tables$;
GRANT SELECT, INSERT, UPDATE ON bm.cash_recon_settings TO bm_queue_executor;
GRANT SELECT, INSERT, DELETE ON bm.cash_recon_manager_off TO bm_queue_executor;
GRANT SELECT, INSERT, UPDATE ON bm.cash_movements TO bm_queue_executor;
GRANT SELECT, INSERT ON bm.cash_weekend_runs TO bm_queue_executor;

-- The signed-in person (no support sessions).
CREATE FUNCTION bm.cash_session(session_id uuid)
RETURNS TABLE (tenant_id uuid, actor_id uuid, membership_id uuid, role text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE c record;
BEGIN
  SELECT s.selected_tenant_id AS t, s.user_id AS a, m.id AS m, m.role AS r INTO c
    FROM bm_auth.sessions s
    JOIN bm_auth.users u ON u.id = s.user_id AND u.status = 'active'
    JOIN bm.tenant_memberships m ON m.tenant_id = s.selected_tenant_id AND m.user_id = s.user_id AND m.status = 'active'
   WHERE s.id = session_id AND s.selected_support_grant_id IS NULL AND s.selected_tenant_id IS NOT NULL
     AND s.authenticated_at <= statement_timestamp() AND statement_timestamp() < s.expires_at;
  IF NOT FOUND THEN RAISE EXCEPTION 'Cash unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'cash_access'; END IF;
  PERFORM set_config('app.tenant_id', c.t::text, true);
  RETURN QUERY SELECT c.t, c.a, c.m, c.r::text;
END $function$;

-- 2 owner or partner, 1 a manager of the location the owner hasn't turned off, 0 no access.
CREATE FUNCTION bm.cash_level(t uuid, membership uuid, member_role text, loc uuid) RETURNS integer
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE zone text;
BEGIN
  SELECT l.timezone INTO zone FROM bm.locations l WHERE l.tenant_id = t AND l.id = loc;
  IF NOT FOUND OR NOT bm.location_active_at(t, loc, statement_timestamp()) THEN RETURN 0; END IF;
  IF member_role IN ('primary_owner', 'partner') THEN RETURN 2; END IF;
  IF member_role <> 'manager' THEN RETURN 0; END IF;
  IF NOT EXISTS (SELECT 1 FROM bm.employee_location_assignments a
      WHERE a.tenant_id = t AND a.employee_membership_id = membership AND a.location_id = loc AND a.status = 'active'
        AND a.location_role = 'manager' AND a.active_from <= (clock_timestamp() AT TIME ZONE zone)::date
        AND (a.active_until IS NULL OR a.active_until >= (clock_timestamp() AT TIME ZONE zone)::date)) THEN
    RETURN 0;
  END IF;
  IF EXISTS (SELECT 1 FROM bm.cash_recon_manager_off o WHERE o.tenant_id = t AND o.location_id = loc AND o.membership_id = membership) THEN
    RETURN 0;
  END IF;
  RETURN 1;
END $function$;

CREATE FUNCTION bm.cash_user_name(u uuid) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT COALESCE((SELECT NULLIF(btrim(x.name), '') FROM bm_auth.users x WHERE x.id = u), 'Someone')
$function$;

-- Which kind of cash a drop is: 'ones', 'weekend' or NULL (PNC Safe and anything else).
CREATE FUNCTION bm.cash_drop_type(category text, at_instant timestamptz, tz text, mode text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $function$
  SELECT CASE WHEN category = 'Liquid Cash' THEN 'ones'
    WHEN category = 'Reg Safe' THEN CASE WHEN mode = 'sat_sun' AND extract(isodow FROM (at_instant AT TIME ZONE tz)) < 6 THEN 'ones' ELSE 'weekend' END
  END
$function$;

-- The PNC day money joins: a Saturday or Sunday goes to the next Monday.
CREATE FUNCTION bm.cash_pnc_day(d date) RETURNS date
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $function$
  SELECT CASE extract(isodow FROM d)::integer WHEN 6 THEN d + 2 WHEN 7 THEN d + 1 ELSE d END
$function$;

-- Active drops since the start date, with their kind.
CREATE FUNCTION bm.cash_drops(t uuid, loc uuid)
RETURNS TABLE (record_id uuid, occurred_at timestamptz, cents bigint, kind text, member uuid, created_at timestamptz, updated_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT h.id, s.occurred_at, s.amount_minor_units, bm.cash_drop_type(s.category, s.occurred_at, l.timezone, c.weekend_mode),
    CASE WHEN h.original_author_kind = 'tenant_membership' THEN h.original_author_id END, h.created_at, h.updated_at
    FROM bm.cash_recon_settings c
    JOIN bm.locations l ON l.tenant_id = c.tenant_id AND l.id = c.location_id
    JOIN bm.safe_drop_revisions s ON s.tenant_id = c.tenant_id AND s.location_id = c.location_id
    JOIN bm.operation_records h ON h.tenant_id = s.tenant_id AND h.id = s.operation_record_id
     AND h.current_revision_id = s.operation_revision_id AND h.current_state = 'active'
   WHERE c.tenant_id = t AND c.location_id = loc AND s.category IN ('Liquid Cash', 'Reg Safe')
     AND s.occurred_at >= (c.start_date::timestamp AT TIME ZONE l.timezone)
$function$;

CREATE FUNCTION bm.cash_balance(t uuid, loc uuid, money text) RETURNS bigint
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT CASE WHEN c.location_id IS NULL THEN 0 ELSE
    (CASE money WHEN 'ones' THEN c.ones_opening ELSE c.weekend_opening END)
    + COALESCE((SELECT sum(d.cents) FROM bm.cash_drops(t, loc) d WHERE d.kind = money), 0)
    - COALESCE((SELECT sum(m.cents) FROM bm.cash_movements m WHERE m.tenant_id = t AND m.from_location = loc AND m.from_type = money AND m.state = 'active'), 0)
    + COALESCE((SELECT sum(m.cents) FROM bm.cash_movements m WHERE m.tenant_id = t AND m.to_location = loc AND m.to_type = money AND m.state = 'active'), 0)
  END::bigint
    FROM (SELECT 1) one LEFT JOIN bm.cash_recon_settings c ON c.tenant_id = t AND c.location_id = loc
$function$;

CREATE FUNCTION bm.cash_lock(a uuid, b uuid) RETURNS void
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog AS $function$
BEGIN
  IF b IS NULL OR a = b THEN PERFORM pg_advisory_xact_lock(hashtextextended('cash:' || a::text, 0)); RETURN; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('cash:' || LEAST(a::text, b::text), 0));
  PERFORM pg_advisory_xact_lock(hashtextextended('cash:' || GREATEST(a::text, b::text), 0));
END $function$;

CREATE FUNCTION bm.cash_audit(t uuid, loc uuid, actor uuid, action text, record uuid, details jsonb) RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  INSERT INTO bm.audit_events (tenant_id, id, location_id, actor_id, actor_kind, service_principal, action, record_type, record_id, record_version, details)
  VALUES (t, gen_random_uuid(), loc, actor, CASE WHEN actor IS NULL THEN 'service' ELSE 'user' END,
    CASE WHEN actor IS NULL THEN 'cash-weekend' END, 'cash.' || action, 'cash_movement', record, 1, COALESCE(details, '{}'::jsonb));
$function$;

-- The person's own clean photo for this location, not used before.
CREATE FUNCTION bm.cash_check_photo(t uuid, loc uuid, actor uuid, photo uuid) RETURNS void
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
BEGIN
  IF photo IS NULL THEN RETURN; END IF;
  IF NOT EXISTS (SELECT 1 FROM bm.entry_photo_drafts d JOIN bm.evidence_objects e ON e.tenant_id = d.tenant_id AND e.id = d.evidence_id
      WHERE d.tenant_id = t AND d.evidence_id = photo AND d.location_id = loc AND d.created_by_actor_id = actor
        AND e.status = 'clean' AND e.purpose = 'entry_attachment') THEN
    RAISE EXCEPTION 'The photo is not ready' USING ERRCODE = 'BM422', CONSTRAINT = 'cash_photo';
  END IF;
  IF EXISTS (SELECT 1 FROM bm.cash_movements m WHERE m.tenant_id = t AND m.evidence_id = photo) THEN
    RAISE EXCEPTION 'The photo is already used' USING ERRCODE = 'BM409', CONSTRAINT = 'cash_photo_used';
  END IF;
END $function$;

CREATE FUNCTION bm.cash_clean_note(v text) RETURNS text
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog AS $function$
BEGIN
  IF v IS NULL OR btrim(v) = '' THEN RETURN NULL; END IF;
  IF length(btrim(v)) > 500 THEN RAISE EXCEPTION 'Note too long' USING ERRCODE = 'BM422', CONSTRAINT = 'cash_note'; END IF;
  RETURN btrim(v);
END $function$;

CREATE FUNCTION bm.cash_type_name(v text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $function$
  SELECT CASE v WHEN 'ones' THEN '1''s and 5''s' WHEN 'weekend' THEN 'Weekend Safe Drop' WHEN 'pnc' THEN 'PNC' ELSE v END
$function$;

-- A movement as seen from one location and kind (side = 'out' or 'in').
CREATE FUNCTION bm.cash_movement_json(m bm.cash_movements, side text) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT jsonb_build_object('id', m.id, 'kind', m.kind, 'side', side, 'cents', m.cents,
    'at', bm.operations_utc_text(m.occurred_at), 'on', m.occurred_on, 'saved_at', bm.operations_utc_text(m.created_at),
    'by', CASE WHEN m.auto THEN 'Automatic' ELSE bm.cash_user_name(m.created_by) END, 'auto', m.auto, 'full', m.full_amount,
    'note', m.note, 'photo', m.evidence_id, 'pnc_date', m.pnc_date,
    'before', CASE WHEN side = 'out' THEN m.from_before ELSE m.to_before END,
    'after', CASE WHEN side = 'out' THEN m.from_before - m.cents ELSE m.to_before + m.cents END,
    'from', jsonb_build_object('location_id', m.from_location, 'location', (SELECT l.name FROM bm.locations l WHERE l.tenant_id = m.tenant_id AND l.id = m.from_location),
      'type', m.from_type, 'type_name', bm.cash_type_name(m.from_type)),
    'to', CASE WHEN m.to_location IS NULL THEN NULL ELSE jsonb_build_object('location_id', m.to_location,
      'location', (SELECT l.name FROM bm.locations l WHERE l.tenant_id = m.tenant_id AND l.id = m.to_location),
      'type', m.to_type, 'type_name', bm.cash_type_name(m.to_type)) END,
    'state', m.state, 'undone_by', CASE WHEN m.undone_by IS NULL THEN NULL ELSE bm.cash_user_name(m.undone_by) END,
    'undone_at', CASE WHEN m.undone_at IS NULL THEN NULL ELSE bm.operations_utc_text(m.undone_at) END, 'undo_reason', m.undo_reason)
$function$;

-- The next Monday 9 PM (location time) from now, as local text.
CREATE FUNCTION bm.cash_next_deadline(tz text) RETURNS timestamp
LANGUAGE sql STABLE SET search_path = pg_catalog AS $function$
  WITH n AS (SELECT clock_timestamp() AT TIME ZONE tz AS now_local),
  d AS (SELECT n.now_local, (n.now_local::date - (extract(isodow FROM n.now_local)::integer - 1)) + time '21:00' AS this_week FROM n)
  SELECT CASE WHEN d.now_local >= d.this_week THEN d.this_week + interval '7 days' ELSE d.this_week END FROM d
$function$;

-- One kind of cash at one location: balance, drops since the last pickup, and history.
CREATE FUNCTION bm.cash_side_json(t uuid, loc uuid, money text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE last_out bm.cash_movements%ROWTYPE; v_drops jsonb; v_history jsonb; v_count integer;
BEGIN
  SELECT * INTO last_out FROM bm.cash_movements m WHERE m.tenant_id = t AND m.from_location = loc AND m.from_type = money
     AND m.state = 'active' AND m.kind IN ('pickup', 'convert') ORDER BY m.occurred_at DESC, m.created_at DESC LIMIT 1;
  WITH d AS (SELECT * FROM bm.cash_drops(t, loc) x WHERE x.kind = money
      AND (last_out.id IS NULL OR x.occurred_at > last_out.occurred_at OR x.updated_at > last_out.created_at))
  SELECT COALESCE(jsonb_agg(jsonb_build_object('at', bm.operations_utc_text(q.occurred_at), 'cents', q.cents,
      'person', COALESCE((SELECT bm.cash_user_name(m.user_id) FROM bm.tenant_memberships m WHERE m.tenant_id = t AND m.id = q.member), 'Someone'),
      'changed', last_out.id IS NOT NULL AND q.occurred_at <= last_out.occurred_at) ORDER BY q.occurred_at DESC), '[]'::jsonb),
    (SELECT count(*) FROM d WHERE last_out.id IS NULL OR d.occurred_at > last_out.occurred_at)
    INTO v_drops, v_count FROM (SELECT * FROM d ORDER BY d.occurred_at DESC LIMIT 60) q;
  SELECT COALESCE(jsonb_agg(q.j ORDER BY q.created_at DESC), '[]'::jsonb) INTO v_history
    FROM (SELECT bm.cash_movement_json(m, CASE WHEN m.from_location = loc AND m.from_type = money THEN 'out' ELSE 'in' END) AS j, m.created_at
            FROM bm.cash_movements m
           WHERE m.tenant_id = t AND ((m.from_location = loc AND m.from_type = money) OR (m.to_location = loc AND m.to_type = money))
           ORDER BY m.created_at DESC LIMIT 100) q;
  RETURN jsonb_build_object('balance', bm.cash_balance(t, loc, money),
    'last_pickup', CASE WHEN last_out.id IS NULL THEN NULL ELSE bm.cash_movement_json(last_out, 'out') END,
    'drops', v_drops, 'drop_count', v_count, 'history', v_history);
END $function$;

-- The Cash reconciliation page for one location.
CREATE FUNCTION bm.cash_read(session_id uuid, loc uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE s record; lvl integer; l bm.locations%ROWTYPE; c bm.cash_recon_settings%ROWTYPE; v_managers jsonb := '[]'::jsonb; deadline timestamp;
BEGIN
  SELECT * INTO s FROM bm.cash_session(session_id);
  lvl := bm.cash_level(s.tenant_id, s.membership_id, s.role, loc);
  IF lvl = 0 THEN RAISE EXCEPTION 'Cash unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'cash_access'; END IF;
  SELECT * INTO l FROM bm.locations x WHERE x.tenant_id = s.tenant_id AND x.id = loc;
  SELECT * INTO c FROM bm.cash_recon_settings x WHERE x.tenant_id = s.tenant_id AND x.location_id = loc;
  IF lvl = 2 THEN
    SELECT COALESCE(jsonb_agg(jsonb_build_object('membership_id', q.id, 'name', q.name, 'on', q.on_) ORDER BY q.name), '[]'::jsonb) INTO v_managers
      FROM (SELECT DISTINCT m.id, bm.cash_user_name(m.user_id) AS name,
              NOT EXISTS (SELECT 1 FROM bm.cash_recon_manager_off o WHERE o.tenant_id = m.tenant_id AND o.location_id = loc AND o.membership_id = m.id) AS on_
              FROM bm.tenant_memberships m
              JOIN bm.employee_location_assignments a ON a.tenant_id = m.tenant_id AND a.employee_membership_id = m.id
               AND a.location_id = loc AND a.status = 'active' AND a.location_role = 'manager'
               AND (a.active_until IS NULL OR a.active_until >= (clock_timestamp() AT TIME ZONE l.timezone)::date)
             WHERE m.tenant_id = s.tenant_id AND m.status = 'active' AND m.role = 'manager') q;
  END IF;
  deadline := bm.cash_next_deadline(l.timezone);
  RETURN jsonb_build_object('location_id', loc, 'location', l.name, 'timezone', l.timezone, 'owner', lvl = 2,
    'today', (clock_timestamp() AT TIME ZONE l.timezone)::date,
    'setup', CASE WHEN c.location_id IS NULL THEN NULL ELSE jsonb_build_object('start_date', c.start_date, 'ones_opening', c.ones_opening,
      'weekend_opening', c.weekend_opening, 'weekend_mode', c.weekend_mode, 'auto_convert', c.auto_convert, 'version', c.version,
      'set_by', bm.cash_user_name(c.created_by), 'set_at', bm.operations_utc_text(c.created_at)) END,
    'next_convert', to_char(deadline, 'YYYY-MM-DD"T"HH24:MI'),
    'ones', CASE WHEN c.location_id IS NULL THEN NULL ELSE bm.cash_side_json(s.tenant_id, loc, 'ones') END,
    'weekend', CASE WHEN c.location_id IS NULL THEN NULL ELSE bm.cash_side_json(s.tenant_id, loc, 'weekend') END,
    'managers', v_managers);
END $function$;

-- Owners: the start date and amounts on hand (first time, or a correction with a reason).
CREATE FUNCTION bm.cash_setup(session_id uuid, loc uuid, d date, ones bigint, weekend bigint, expected integer, reason text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE s record; l bm.locations%ROWTYPE; c bm.cash_recon_settings%ROWTYPE; why text := bm.cash_clean_note(reason);
BEGIN
  SELECT * INTO s FROM bm.cash_session(session_id);
  IF bm.cash_level(s.tenant_id, s.membership_id, s.role, loc) <> 2 THEN
    RAISE EXCEPTION 'Owners only' USING ERRCODE = 'BM403', CONSTRAINT = 'cash_owner';
  END IF;
  SELECT * INTO l FROM bm.locations x WHERE x.tenant_id = s.tenant_id AND x.id = loc;
  IF d IS NULL OR d > (clock_timestamp() AT TIME ZONE l.timezone)::date OR ones IS NULL OR weekend IS NULL OR ones < 0 OR weekend < 0
    OR ones > 100000000000 OR weekend > 100000000000 THEN
    RAISE EXCEPTION 'Check the start' USING ERRCODE = 'BM422', CONSTRAINT = 'cash_amount';
  END IF;
  PERFORM bm.cash_lock(loc, NULL);
  SELECT * INTO c FROM bm.cash_recon_settings x WHERE x.tenant_id = s.tenant_id AND x.location_id = loc FOR UPDATE;
  IF COALESCE(c.version, 0) <> COALESCE(expected, 0) THEN
    RAISE EXCEPTION 'Changed' USING ERRCODE = 'BM409', CONSTRAINT = 'cash_version';
  END IF;
  IF c.location_id IS NULL THEN
    INSERT INTO bm.cash_recon_settings (tenant_id, location_id, start_date, ones_opening, weekend_opening, created_by, updated_by)
    VALUES (s.tenant_id, loc, d, ones, weekend, s.actor_id, s.actor_id);
  ELSE
    IF why IS NULL THEN RAISE EXCEPTION 'Reason needed' USING ERRCODE = 'BM422', CONSTRAINT = 'cash_reason'; END IF;
    UPDATE bm.cash_recon_settings x SET start_date = d, ones_opening = ones, weekend_opening = weekend, version = x.version + 1,
      updated_by = s.actor_id, updated_at = clock_timestamp() WHERE x.tenant_id = s.tenant_id AND x.location_id = loc;
  END IF;
  PERFORM bm.cash_audit(s.tenant_id, loc, s.actor_id, 'start.saved', loc, jsonb_build_object('start_date', d, 'ones', ones, 'weekend', weekend,
    'previous', CASE WHEN c.location_id IS NULL THEN NULL ELSE jsonb_build_object('start_date', c.start_date, 'ones', c.ones_opening, 'weekend', c.weekend_opening) END,
    'reason', why));
  RETURN bm.cash_read(session_id, loc);
END $function$;

-- Owners and allowed managers: which drops count as weekend money and the Monday 9 PM switch.
CREATE FUNCTION bm.cash_weekend_settings(session_id uuid, loc uuid, mode text, auto boolean, expected integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE s record; c bm.cash_recon_settings%ROWTYPE;
BEGIN
  SELECT * INTO s FROM bm.cash_session(session_id);
  IF bm.cash_level(s.tenant_id, s.membership_id, s.role, loc) = 0 THEN
    RAISE EXCEPTION 'Cash unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'cash_access';
  END IF;
  IF mode IS NULL OR mode NOT IN ('all', 'sat_sun') OR auto IS NULL THEN RAISE EXCEPTION 'Check' USING ERRCODE = 'BM422', CONSTRAINT = 'cash_amount'; END IF;
  PERFORM bm.cash_lock(loc, NULL);
  SELECT * INTO c FROM bm.cash_recon_settings x WHERE x.tenant_id = s.tenant_id AND x.location_id = loc FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Not set up' USING ERRCODE = 'BM422', CONSTRAINT = 'cash_setup_missing'; END IF;
  IF c.version <> expected THEN RAISE EXCEPTION 'Changed' USING ERRCODE = 'BM409', CONSTRAINT = 'cash_version'; END IF;
  UPDATE bm.cash_recon_settings x SET weekend_mode = mode, auto_convert = auto, version = x.version + 1, updated_by = s.actor_id,
    updated_at = clock_timestamp() WHERE x.tenant_id = s.tenant_id AND x.location_id = loc;
  PERFORM bm.cash_audit(s.tenant_id, loc, s.actor_id, 'weekend_settings.saved', loc, jsonb_build_object('mode', mode, 'auto', auto,
    'previous_mode', c.weekend_mode, 'previous_auto', c.auto_convert));
  RETURN bm.cash_read(session_id, loc);
END $function$;

-- Owners: turn a manager's access at one location on or off.
CREATE FUNCTION bm.cash_manager_access(session_id uuid, loc uuid, membership uuid, allowed boolean) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE s record;
BEGIN
  SELECT * INTO s FROM bm.cash_session(session_id);
  IF bm.cash_level(s.tenant_id, s.membership_id, s.role, loc) <> 2 THEN
    RAISE EXCEPTION 'Owners only' USING ERRCODE = 'BM403', CONSTRAINT = 'cash_owner';
  END IF;
  IF allowed IS NULL OR NOT EXISTS (SELECT 1 FROM bm.tenant_memberships m WHERE m.tenant_id = s.tenant_id AND m.id = membership AND m.role = 'manager') THEN
    RAISE EXCEPTION 'Not a manager' USING ERRCODE = 'BM422', CONSTRAINT = 'cash_manager';
  END IF;
  IF allowed THEN
    DELETE FROM bm.cash_recon_manager_off o WHERE o.tenant_id = s.tenant_id AND o.location_id = loc AND o.membership_id = membership;
  ELSE
    INSERT INTO bm.cash_recon_manager_off (tenant_id, location_id, membership_id, set_by) VALUES (s.tenant_id, loc, membership, s.actor_id)
    ON CONFLICT DO NOTHING;
  END IF;
  PERFORM bm.cash_audit(s.tenant_id, loc, s.actor_id, 'manager_access.saved', membership, jsonb_build_object('allowed', allowed));
  RETURN bm.cash_read(session_id, loc);
END $function$;

-- A movement already saved with this id by this person is returned as is (a repeated request).
CREATE FUNCTION bm.cash_repeat(t uuid, request uuid, actor uuid) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE m bm.cash_movements%ROWTYPE;
BEGIN
  IF request IS NULL THEN RAISE EXCEPTION 'Check' USING ERRCODE = 'BM422', CONSTRAINT = 'cash_amount'; END IF;
  SELECT * INTO m FROM bm.cash_movements x WHERE x.tenant_id = t AND x.id = request;
  IF NOT FOUND THEN RETURN false; END IF;
  IF m.created_by IS DISTINCT FROM actor THEN RAISE EXCEPTION 'Used' USING ERRCODE = 'BM409', CONSTRAINT = 'cash_version'; END IF;
  RETURN true;
END $function$;

-- Owners and allowed managers: money picked up (the full balance or part of it).
CREATE FUNCTION bm.cash_pickup(session_id uuid, request uuid, loc uuid, money text, amount bigint, whole boolean, at_instant timestamptz,
  note text, photo uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE s record; l bm.locations%ROWTYPE; c bm.cash_recon_settings%ROWTYPE; bal bigint; v_note text := bm.cash_clean_note(note);
BEGIN
  SELECT * INTO s FROM bm.cash_session(session_id);
  IF bm.cash_level(s.tenant_id, s.membership_id, s.role, loc) = 0 THEN
    RAISE EXCEPTION 'Cash unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'cash_access';
  END IF;
  IF bm.cash_repeat(s.tenant_id, request, s.actor_id) THEN RETURN bm.cash_read(session_id, loc); END IF;
  IF money IS NULL OR money NOT IN ('ones', 'weekend') OR amount IS NULL OR amount < 1 OR whole IS NULL THEN
    RAISE EXCEPTION 'Check' USING ERRCODE = 'BM422', CONSTRAINT = 'cash_amount';
  END IF;
  SELECT * INTO l FROM bm.locations x WHERE x.tenant_id = s.tenant_id AND x.id = loc;
  PERFORM bm.cash_lock(loc, NULL);
  SELECT * INTO c FROM bm.cash_recon_settings x WHERE x.tenant_id = s.tenant_id AND x.location_id = loc;
  IF NOT FOUND THEN RAISE EXCEPTION 'Not set up' USING ERRCODE = 'BM422', CONSTRAINT = 'cash_setup_missing'; END IF;
  at_instant := COALESCE(at_instant, clock_timestamp());
  IF at_instant > clock_timestamp() + interval '5 minutes' OR at_instant < (c.start_date::timestamp AT TIME ZONE l.timezone) THEN
    RAISE EXCEPTION 'Time' USING ERRCODE = 'BM422', CONSTRAINT = 'cash_time';
  END IF;
  bal := bm.cash_balance(s.tenant_id, loc, money);
  IF amount > bal THEN RAISE EXCEPTION 'Over' USING ERRCODE = 'BM422', CONSTRAINT = 'cash_over_balance'; END IF;
  IF whole AND amount <> bal THEN RAISE EXCEPTION 'Changed' USING ERRCODE = 'BM409', CONSTRAINT = 'cash_full_changed'; END IF;
  PERFORM bm.cash_check_photo(s.tenant_id, loc, s.actor_id, photo);
  INSERT INTO bm.cash_movements (tenant_id, id, kind, from_location, from_type, cents, occurred_at, occurred_on, full_amount, note, evidence_id,
    from_before, created_by)
  VALUES (s.tenant_id, request, 'pickup', loc, money, amount, at_instant, (at_instant AT TIME ZONE l.timezone)::date, amount = bal, v_note, photo,
    bal, s.actor_id);
  PERFORM bm.cash_audit(s.tenant_id, loc, s.actor_id, 'pickup.saved', request, jsonb_build_object('type', money, 'cents', amount, 'before', bal));
  RETURN bm.cash_read(session_id, loc);
END $function$;

-- Owners and allowed managers: all weekend money joins PNC now.
CREATE FUNCTION bm.cash_convert(session_id uuid, request uuid, loc uuid, note text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE s record; l bm.locations%ROWTYPE; bal bigint; d date; v_note text := bm.cash_clean_note(note);
BEGIN
  SELECT * INTO s FROM bm.cash_session(session_id);
  IF bm.cash_level(s.tenant_id, s.membership_id, s.role, loc) = 0 THEN
    RAISE EXCEPTION 'Cash unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'cash_access';
  END IF;
  IF bm.cash_repeat(s.tenant_id, request, s.actor_id) THEN RETURN bm.cash_read(session_id, loc); END IF;
  SELECT * INTO l FROM bm.locations x WHERE x.tenant_id = s.tenant_id AND x.id = loc;
  PERFORM bm.cash_lock(loc, NULL);
  IF NOT EXISTS (SELECT 1 FROM bm.cash_recon_settings x WHERE x.tenant_id = s.tenant_id AND x.location_id = loc) THEN
    RAISE EXCEPTION 'Not set up' USING ERRCODE = 'BM422', CONSTRAINT = 'cash_setup_missing';
  END IF;
  bal := bm.cash_balance(s.tenant_id, loc, 'weekend');
  IF bal < 1 THEN RAISE EXCEPTION 'Nothing' USING ERRCODE = 'BM422', CONSTRAINT = 'cash_nothing'; END IF;
  d := bm.cash_pnc_day(bm.pnc_receipt_date(clock_timestamp(), l.timezone, bm.pnc_cutoff(s.tenant_id, loc)));
  INSERT INTO bm.cash_movements (tenant_id, id, kind, from_location, from_type, to_location, to_type, cents, occurred_at, occurred_on, pnc_date,
    full_amount, note, from_before, to_before, created_by)
  VALUES (s.tenant_id, request, 'convert', loc, 'weekend', loc, 'pnc', bal, clock_timestamp(), (clock_timestamp() AT TIME ZONE l.timezone)::date, d,
    true, v_note, bal, 0, s.actor_id);
  PERFORM bm.cash_audit(s.tenant_id, loc, s.actor_id, 'convert.saved', request, jsonb_build_object('cents', bal, 'pnc_date', d));
  RETURN bm.cash_read(session_id, loc);
END $function$;

-- Owners: undo a pickup or conversion, or cancel a transfer, with a reason. It stays in the history.
CREATE FUNCTION bm.cash_undo(session_id uuid, movement uuid, reason text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE s record; m bm.cash_movements%ROWTYPE; why text := bm.cash_clean_note(reason);
BEGIN
  SELECT * INTO s FROM bm.cash_session(session_id);
  SELECT * INTO m FROM bm.cash_movements x WHERE x.tenant_id = s.tenant_id AND x.id = movement;
  IF NOT FOUND THEN RAISE EXCEPTION 'Missing' USING ERRCODE = 'BM404', CONSTRAINT = 'cash_missing'; END IF;
  IF bm.cash_level(s.tenant_id, s.membership_id, s.role, m.from_location) <> 2 THEN
    RAISE EXCEPTION 'Owners only' USING ERRCODE = 'BM403', CONSTRAINT = 'cash_owner';
  END IF;
  IF why IS NULL THEN RAISE EXCEPTION 'Reason needed' USING ERRCODE = 'BM422', CONSTRAINT = 'cash_reason'; END IF;
  PERFORM bm.cash_lock(m.from_location, m.to_location);
  SELECT * INTO m FROM bm.cash_movements x WHERE x.tenant_id = s.tenant_id AND x.id = movement FOR UPDATE;
  IF m.state <> 'active' THEN RAISE EXCEPTION 'Already' USING ERRCODE = 'BM409', CONSTRAINT = 'cash_undone'; END IF;
  IF m.to_type IN ('ones', 'weekend') AND bm.cash_balance(s.tenant_id, m.to_location, m.to_type) < m.cents THEN
    RAISE EXCEPTION 'Target short' USING ERRCODE = 'BM422', CONSTRAINT = 'cash_target_short';
  END IF;
  UPDATE bm.cash_movements x SET state = 'undone', undone_by = s.actor_id, undone_at = clock_timestamp(), undo_reason = why
   WHERE x.tenant_id = s.tenant_id AND x.id = movement;
  PERFORM bm.cash_audit(s.tenant_id, m.from_location, s.actor_id, m.kind || '.undone', movement, jsonb_build_object('reason', why, 'cents', m.cents));
  RETURN jsonb_build_object('status', 'undone', 'id', movement);
END $function$;

-- Locations the person can transfer between, with their balances.
CREATE FUNCTION bm.cash_transfer_places(t uuid, membership uuid, member_role text) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT COALESCE(jsonb_agg(jsonb_build_object('id', l.id, 'name', l.name, 'timezone', l.timezone,
      'today', (clock_timestamp() AT TIME ZONE l.timezone)::date,
      'setup', c.location_id IS NOT NULL, 'start_date', c.start_date,
      'ones', CASE WHEN c.location_id IS NULL THEN NULL ELSE bm.cash_balance(t, l.id, 'ones') END,
      'weekend', CASE WHEN c.location_id IS NULL THEN NULL ELSE bm.cash_balance(t, l.id, 'weekend') END) ORDER BY l.name), '[]'::jsonb)
    FROM bm.locations l LEFT JOIN bm.cash_recon_settings c ON c.tenant_id = l.tenant_id AND c.location_id = l.id
   WHERE l.tenant_id = t AND bm.cash_level(t, membership, member_role, l.id) > 0
$function$;

-- The Money transfers page: places, and transfers between dates (managers: only between places they have).
CREATE FUNCTION bm.cash_transfers_read(session_id uuid, from_date date, to_date date, cancelled boolean) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE s record; v_places jsonb; ids uuid[]; v_list jsonb;
BEGIN
  SELECT * INTO s FROM bm.cash_session(session_id);
  v_places := bm.cash_transfer_places(s.tenant_id, s.membership_id, s.role);
  IF jsonb_array_length(v_places) = 0 THEN RAISE EXCEPTION 'Cash unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'cash_access'; END IF;
  IF from_date IS NULL OR to_date IS NULL OR to_date < from_date OR to_date - from_date > 400 THEN
    RAISE EXCEPTION 'Dates' USING ERRCODE = 'BM422', CONSTRAINT = 'cash_amount';
  END IF;
  SELECT array_agg((p->>'id')::uuid) INTO ids FROM jsonb_array_elements(v_places) p;
  SELECT COALESCE(jsonb_agg(q.j ORDER BY q.on_ DESC, q.created_at DESC), '[]'::jsonb) INTO v_list
    FROM (SELECT bm.cash_movement_json(m, 'out') AS j, m.occurred_on AS on_, m.created_at
            FROM bm.cash_movements m
           WHERE m.tenant_id = s.tenant_id AND m.kind = 'transfer' AND m.occurred_on BETWEEN from_date AND to_date
             AND m.from_location = ANY (ids) AND m.to_location = ANY (ids) AND (cancelled OR m.state = 'active')
           ORDER BY m.occurred_on DESC, m.created_at DESC LIMIT 300) q;
  RETURN jsonb_build_object('owner', s.role IN ('primary_owner', 'partner'), 'places', v_places, 'transfers', v_list);
END $function$;

-- Owners and allowed managers (at both places): move money.
CREATE FUNCTION bm.cash_transfer(session_id uuid, request uuid, from_loc uuid, from_money text, to_loc uuid, to_money text, amount bigint,
  d date, note text, photo uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE s record; src bm.locations%ROWTYPE; dst bm.locations%ROWTYPE; cs bm.cash_recon_settings%ROWTYPE; cd bm.cash_recon_settings%ROWTYPE;
  bal bigint; v_note text := bm.cash_clean_note(note); at_instant timestamptz;
BEGIN
  SELECT * INTO s FROM bm.cash_session(session_id);
  IF from_loc IS NULL OR to_loc IS NULL OR bm.cash_level(s.tenant_id, s.membership_id, s.role, from_loc) = 0
    OR bm.cash_level(s.tenant_id, s.membership_id, s.role, to_loc) = 0 THEN
    RAISE EXCEPTION 'Cash unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'cash_access';
  END IF;
  IF bm.cash_repeat(s.tenant_id, request, s.actor_id) THEN
    RETURN jsonb_build_object('status', 'saved', 'id', request);
  END IF;
  IF from_money IS NULL OR from_money NOT IN ('ones', 'weekend') OR to_money IS NULL OR to_money NOT IN ('ones', 'weekend', 'pnc')
    OR amount IS NULL OR amount < 1 OR d IS NULL THEN
    RAISE EXCEPTION 'Check' USING ERRCODE = 'BM422', CONSTRAINT = 'cash_amount';
  END IF;
  IF from_loc = to_loc AND from_money = to_money THEN RAISE EXCEPTION 'Same' USING ERRCODE = 'BM422', CONSTRAINT = 'cash_same'; END IF;
  SELECT * INTO src FROM bm.locations x WHERE x.tenant_id = s.tenant_id AND x.id = from_loc;
  SELECT * INTO dst FROM bm.locations x WHERE x.tenant_id = s.tenant_id AND x.id = to_loc;
  PERFORM bm.cash_lock(from_loc, to_loc);
  SELECT * INTO cs FROM bm.cash_recon_settings x WHERE x.tenant_id = s.tenant_id AND x.location_id = from_loc;
  SELECT * INTO cd FROM bm.cash_recon_settings x WHERE x.tenant_id = s.tenant_id AND x.location_id = to_loc;
  IF cs.location_id IS NULL OR (to_money <> 'pnc' AND cd.location_id IS NULL) THEN
    RAISE EXCEPTION 'Not set up' USING ERRCODE = 'BM422', CONSTRAINT = 'cash_setup_missing';
  END IF;
  IF d > (clock_timestamp() AT TIME ZONE src.timezone)::date OR d < cs.start_date OR (cd.location_id IS NOT NULL AND to_money <> 'pnc' AND d < cd.start_date) THEN
    RAISE EXCEPTION 'Date' USING ERRCODE = 'BM422', CONSTRAINT = 'cash_time';
  END IF;
  bal := bm.cash_balance(s.tenant_id, from_loc, from_money);
  IF amount > bal THEN RAISE EXCEPTION 'Over' USING ERRCODE = 'BM422', CONSTRAINT = 'cash_over_balance'; END IF;
  PERFORM bm.cash_check_photo(s.tenant_id, from_loc, s.actor_id, photo);
  at_instant := CASE WHEN d = (clock_timestamp() AT TIME ZONE src.timezone)::date THEN clock_timestamp()
    ELSE ((d + time '12:00') AT TIME ZONE src.timezone) END;
  INSERT INTO bm.cash_movements (tenant_id, id, kind, from_location, from_type, to_location, to_type, cents, occurred_at, occurred_on, pnc_date,
    full_amount, note, evidence_id, from_before, to_before, created_by)
  VALUES (s.tenant_id, request, 'transfer', from_loc, from_money, to_loc, to_money, amount, at_instant, d,
    CASE WHEN to_money = 'pnc' THEN bm.cash_pnc_day(d) END, amount = bal, v_note, photo, bal,
    CASE WHEN to_money = 'pnc' THEN 0 ELSE bm.cash_balance(s.tenant_id, to_loc, to_money) END, s.actor_id);
  PERFORM bm.cash_audit(s.tenant_id, from_loc, s.actor_id, 'transfer.saved', request, jsonb_build_object('to_location', to_loc,
    'from_type', from_money, 'to_type', to_money, 'cents', amount, 'date', d));
  RETURN jsonb_build_object('status', 'saved', 'id', request);
END $function$;

-- Worker, every few minutes: on Monday from 9 PM (location time), weekend money still on hand joins Monday's PNC.
-- Runs once per location and week, only within a day of the deadline and only for weeks that began after setup.
CREATE FUNCTION bm.cash_weekend_autoconvert(as_of timestamptz DEFAULT NULL) RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE c record; local_now timestamp; v_monday date; deadline timestamp; bal bigint; mid uuid; done integer := 0;
BEGIN
  FOR c IN SELECT x.*, l.timezone FROM bm.cash_recon_settings x JOIN bm.locations l ON l.tenant_id = x.tenant_id AND l.id = x.location_id LOOP
    PERFORM set_config('app.tenant_id', c.tenant_id::text, true);
    local_now := COALESCE(as_of, clock_timestamp()) AT TIME ZONE c.timezone;
    v_monday := local_now::date - (extract(isodow FROM local_now)::integer - 1);
    deadline := v_monday + time '21:00';
    CONTINUE WHEN local_now < deadline OR local_now >= deadline + interval '1 day';
    CONTINUE WHEN EXISTS (SELECT 1 FROM bm.cash_weekend_runs r WHERE r.tenant_id = c.tenant_id AND r.location_id = c.location_id AND r.monday = v_monday);
    PERFORM bm.cash_lock(c.location_id, NULL);
    CONTINUE WHEN EXISTS (SELECT 1 FROM bm.cash_weekend_runs r WHERE r.tenant_id = c.tenant_id AND r.location_id = c.location_id AND r.monday = v_monday);
    mid := NULL;
    IF c.auto_convert AND (deadline AT TIME ZONE c.timezone) > c.created_at THEN
      bal := bm.cash_balance(c.tenant_id, c.location_id, 'weekend');
      IF bal > 0 THEN
        mid := gen_random_uuid();
        INSERT INTO bm.cash_movements (tenant_id, id, kind, from_location, from_type, to_location, to_type, cents, occurred_at, occurred_on, pnc_date,
          full_amount, auto, from_before, to_before, created_by)
        VALUES (c.tenant_id, mid, 'convert', c.location_id, 'weekend', c.location_id, 'pnc', bal, deadline AT TIME ZONE c.timezone, v_monday, v_monday,
          true, true, bal, 0, NULL);
        PERFORM bm.cash_audit(c.tenant_id, c.location_id, NULL, 'convert.automatic', mid, jsonb_build_object('cents', bal, 'pnc_date', v_monday));
        done := done + 1;
      END IF;
    END IF;
    INSERT INTO bm.cash_weekend_runs (tenant_id, location_id, monday, movement_id) VALUES (c.tenant_id, c.location_id, v_monday, mid);
  END LOOP;
  RETURN done;
END $function$;

-- Money that joined PNC on one PNC day (for the PNC day details).
CREATE FUNCTION bm.cash_pnc_additions(t uuid, loc uuid, d date) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT COALESCE(jsonb_agg(jsonb_build_object('kind', m.kind, 'cents', m.cents, 'auto', m.auto,
      'label', CASE WHEN m.kind = 'convert' THEN 'Weekend Safe Drop' || CASE WHEN m.auto THEN ' (automatic)' ELSE '' END
        WHEN m.from_location = loc THEN 'Transfer from ' || bm.cash_type_name(m.from_type)
        ELSE 'Transfer from ' || (SELECT l.name FROM bm.locations l WHERE l.tenant_id = t AND l.id = m.from_location) || ' · ' || bm.cash_type_name(m.from_type) END,
      'by', CASE WHEN m.auto THEN 'Automatic' ELSE bm.cash_user_name(m.created_by) END, 'at', bm.operations_utc_text(m.created_at))
      ORDER BY m.created_at), '[]'::jsonb)
    FROM bm.cash_movements m WHERE m.tenant_id = t AND m.to_location = loc AND m.to_type = 'pnc' AND m.state = 'active' AND m.pnc_date = d
$function$;

-- PNC days now count money that joined PNC (weekend money and transfers) with the PNC Safe drops.
CREATE OR REPLACE FUNCTION bm.pnc_day_drops(t uuid, loc uuid, from_date date, through_date date, tz text, cutoff time)
RETURNS TABLE (receipt_date date, cents bigint, drops integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT q.receipt_date, sum(q.cents)::bigint, sum(q.drops)::integer FROM (
    SELECT bm.pnc_receipt_date(s.occurred_at, tz, cutoff) AS receipt_date, s.amount_minor_units AS cents, 1 AS drops
      FROM bm.safe_drop_revisions s
      JOIN bm.operation_records h ON h.tenant_id = s.tenant_id AND h.id = s.operation_record_id
       AND h.current_revision_id = s.operation_revision_id AND h.current_state = 'active'
     WHERE s.tenant_id = t AND s.location_id = loc AND s.category = 'PNC Safe'
       AND s.occurred_at >= ((from_date - 1) + cutoff) AT TIME ZONE tz
       AND s.occurred_at < (through_date + cutoff) AT TIME ZONE tz
    UNION ALL
    SELECT m.pnc_date, m.cents, 0 FROM bm.cash_movements m
     WHERE m.tenant_id = t AND m.to_location = loc AND m.to_type = 'pnc' AND m.state = 'active'
       AND m.pnc_date BETWEEN from_date AND through_date) q
   GROUP BY 1
$function$;

-- The PNC day details add the same money to the drops total and list it.
DO $patch$
DECLARE original text; a1 text := 'INTO v_drops, dropped FROM list;'; a2 text := '''drops'', v_drops, ''people''';
BEGIN
  SELECT pg_get_functiondef('bm.pnc_day_read(uuid,uuid,uuid,date)'::regprocedure) INTO original;
  IF (length(original) - length(replace(original, a1, ''))) / length(a1) <> 1
    OR (length(original) - length(replace(original, a2, ''))) / length(a2) <> 1 THEN
    RAISE EXCEPTION 'Unexpected pnc_day_read definition';
  END IF;
  original := replace(original, a1, a1 || chr(10) || '  dropped := dropped + COALESCE((SELECT sum(x.cents) FROM bm.cash_movements x WHERE x.tenant_id = ctx.tenant_id'
    || ' AND x.to_location = loc AND x.to_type = ''pnc'' AND x.state = ''active'' AND x.pnc_date = d), 0);');
  original := replace(original, a2, '''drops'', v_drops, ''additions'', bm.cash_pnc_additions(ctx.tenant_id, loc, d), ''people''');
  EXECUTE original;
END $patch$;

DO $owners$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'bm.cash_session(uuid)', 'bm.cash_level(uuid,uuid,text,uuid)', 'bm.cash_user_name(uuid)', 'bm.cash_drop_type(text,timestamptz,text,text)',
    'bm.cash_pnc_day(date)', 'bm.cash_drops(uuid,uuid)', 'bm.cash_balance(uuid,uuid,text)', 'bm.cash_lock(uuid,uuid)',
    'bm.cash_audit(uuid,uuid,uuid,text,uuid,jsonb)', 'bm.cash_check_photo(uuid,uuid,uuid,uuid)', 'bm.cash_clean_note(text)',
    'bm.cash_type_name(text)', 'bm.cash_movement_json(bm.cash_movements,text)', 'bm.cash_next_deadline(text)',
    'bm.cash_side_json(uuid,uuid,text)', 'bm.cash_read(uuid,uuid)', 'bm.cash_setup(uuid,uuid,date,bigint,bigint,integer,text)',
    'bm.cash_weekend_settings(uuid,uuid,text,boolean,integer)', 'bm.cash_manager_access(uuid,uuid,uuid,boolean)',
    'bm.cash_repeat(uuid,uuid,uuid)', 'bm.cash_pickup(uuid,uuid,uuid,text,bigint,boolean,timestamptz,text,uuid)',
    'bm.cash_convert(uuid,uuid,uuid,text)', 'bm.cash_undo(uuid,uuid,text)', 'bm.cash_transfer_places(uuid,uuid,text)',
    'bm.cash_transfers_read(uuid,date,date,boolean)', 'bm.cash_transfer(uuid,uuid,uuid,text,uuid,text,bigint,date,text,uuid)',
    'bm.cash_weekend_autoconvert(timestamptz)', 'bm.cash_pnc_additions(uuid,uuid,date)',
    'bm.pnc_day_drops(uuid,uuid,date,date,text,time)', 'bm.pnc_day_read(uuid,uuid,uuid,date)'
  ] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, bm_worker', f);
  END LOOP;
  FOREACH f IN ARRAY ARRAY[
    'bm.cash_read(uuid,uuid)', 'bm.cash_setup(uuid,uuid,date,bigint,bigint,integer,text)',
    'bm.cash_weekend_settings(uuid,uuid,text,boolean,integer)', 'bm.cash_manager_access(uuid,uuid,uuid,boolean)',
    'bm.cash_pickup(uuid,uuid,uuid,text,bigint,boolean,timestamptz,text,uuid)', 'bm.cash_convert(uuid,uuid,uuid,text)',
    'bm.cash_undo(uuid,uuid,text)', 'bm.cash_transfers_read(uuid,date,date,boolean)',
    'bm.cash_transfer(uuid,uuid,uuid,text,uuid,text,bigint,date,text,uuid)', 'bm.pnc_day_read(uuid,uuid,uuid,date)'
  ] LOOP
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO bm_app', f);
  END LOOP;
  GRANT EXECUTE ON FUNCTION bm.cash_weekend_autoconvert(timestamptz) TO bm_worker;
END $owners$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
