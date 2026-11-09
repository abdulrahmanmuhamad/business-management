-- Gas readings table (owner decision, 8 Nov 2026): owners and managers set the size of each fuel
-- tank so the readings screen can show how full it is. Anyone who can see Fuel at the location
-- can read the sizes. bm.fuel_day reads the whole day's table in one call; bm.fuel_save_day saves
-- the changed cells, the calculated Sales and the delivery confirmation in one transaction. Append-only: earlier migrations are untouched.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE TABLE bm.fuel_tank_capacity (
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  tank_id uuid NOT NULL,
  capacity_gallons numeric(24,6) NOT NULL CHECK (capacity_gallons > 0 AND capacity_gallons <= 10000000),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_by_actor_id uuid REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  updated_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, tank_id),
  FOREIGN KEY (tenant_id, tank_id) REFERENCES bm.fuel_tanks(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT
);
ALTER TABLE bm.fuel_tank_capacity ENABLE ROW LEVEL SECURITY;
ALTER TABLE bm.fuel_tank_capacity FORCE ROW LEVEL SECURITY;
CREATE POLICY executor ON bm.fuel_tank_capacity TO bm_queue_executor USING (true) WITH CHECK (true);
REVOKE ALL ON bm.fuel_tank_capacity FROM PUBLIC, bm_app, bm_worker;
GRANT SELECT, INSERT, UPDATE ON bm.fuel_tank_capacity TO bm_queue_executor;

-- True when the session may change Fuel settings at the location (owners and managers with Fuel settings).
CREATE FUNCTION bm.fuel_settings_allowed(session_id uuid, loc uuid) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record;
BEGIN
  SELECT * INTO ctx FROM bm.fuel_context(session_id, NULL, loc, 'settings', true);
  RETURN ctx.membership_role IS DISTINCT FROM 'employee';
EXCEPTION WHEN OTHERS THEN RETURN false;
END $function$;

CREATE FUNCTION bm.get_fuel_tank_capacities(session_id uuid, loc uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; rows jsonb;
BEGIN
  SELECT * INTO ctx FROM bm.fuel_context(session_id, NULL, loc, 'view', false);
  SELECT COALESCE(jsonb_agg(jsonb_build_object('tank_id', c.tank_id, 'capacity_gallons', bm.fuel_decimal(c.capacity_gallons),
    'version', c.version) ORDER BY c.tank_id), '[]'::jsonb) INTO rows
    FROM bm.fuel_tank_capacity c WHERE c.tenant_id = ctx.tenant_id AND c.location_id = loc;
  RETURN jsonb_build_object('items', rows, 'can_edit', bm.fuel_settings_allowed(session_id, loc));
END $function$;

CREATE FUNCTION bm.set_fuel_tank_capacity(session_id uuid, loc uuid, tank uuid, capacity numeric, expected_version integer)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; current_version integer; new_version integer;
BEGIN
  IF tank IS NULL OR capacity IS NULL OR capacity <= 0 OR capacity > 10000000 OR scale(capacity) > 6
     OR expected_version IS NULL OR expected_version < 0 THEN
    RAISE EXCEPTION 'invalid tank size' USING ERRCODE = 'BM422';
  END IF;
  SELECT * INTO ctx FROM bm.fuel_context(session_id, NULL, loc, 'settings', true);
  IF ctx.membership_role = 'employee' THEN RAISE EXCEPTION 'configuration unavailable' USING ERRCODE = 'BM404'; END IF;
  IF NOT EXISTS (SELECT 1 FROM bm.fuel_tanks t WHERE t.tenant_id = ctx.tenant_id AND t.location_id = loc AND t.id = tank) THEN
    RAISE EXCEPTION 'tank not found' USING ERRCODE = 'BM404';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(ctx.tenant_id::text || ':' || tank::text, 124124));
  SELECT c.version INTO current_version FROM bm.fuel_tank_capacity c
   WHERE c.tenant_id = ctx.tenant_id AND c.tank_id = tank FOR UPDATE;
  IF COALESCE(current_version, 0) <> expected_version THEN
    RAISE EXCEPTION 'stale tank size' USING ERRCODE = 'BM409', CONSTRAINT = 'fuel_tank_capacity_state_conflict';
  END IF;
  new_version := expected_version + 1;
  IF expected_version = 0 THEN
    INSERT INTO bm.fuel_tank_capacity (tenant_id, location_id, tank_id, capacity_gallons, version, updated_by_actor_id)
    VALUES (ctx.tenant_id, loc, tank, capacity, new_version, ctx.actor_id);
  ELSE
    UPDATE bm.fuel_tank_capacity SET capacity_gallons = capacity, version = new_version,
           updated_by_actor_id = ctx.actor_id, updated_at = transaction_timestamp()
     WHERE tenant_id = ctx.tenant_id AND tank_id = tank;
  END IF;
  INSERT INTO bm.audit_events (tenant_id, id, location_id, actor_id, action, record_type, record_id, record_version, details)
  VALUES (ctx.tenant_id, gen_random_uuid(), loc, ctx.actor_id, 'settings.fuel_tank_capacity.changed', 'fuel_tank', tank, new_version,
          jsonb_build_object('actor_kind', 'user', 'capacity_gallons', bm.fuel_decimal(capacity)));
  RETURN jsonb_build_object('tank_id', tank, 'capacity_gallons', bm.fuel_decimal(capacity), 'version', new_version);
END $function$;

-- The whole readings table for one business day in one read: active fuel types and tanks, tank sizes,
-- each tank's worksheet version and delivery confirmation, and the active readings.
CREATE FUNCTION bm.fuel_day(session_id uuid, loc uuid, business_date date) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; result jsonb;
BEGIN
  IF business_date IS NULL THEN RAISE EXCEPTION 'Fuel day date required' USING ERRCODE = 'BM422'; END IF;
  SELECT * INTO ctx FROM bm.fuel_context(session_id, NULL, loc, 'view', false, business_date);
  WITH config AS (
    SELECT DISTINCT ON (f.record_id) f.* FROM bm.fuel_configuration_revisions f
     WHERE f.tenant_id = ctx.tenant_id AND f.location_id = loc AND f.effective_at <= statement_timestamp()
     ORDER BY f.record_id, f.version DESC
  ), tanks AS (
    SELECT g.record_id AS grade_id, g.label AS grade_label, g.version AS grade_version,
           t.record_id AS tank_id, t.label AS tank_label, t.version AS tank_version,
           count(*) OVER (PARTITION BY g.record_id) AS tanks_for_grade
      FROM config t
      JOIN bm.fuel_tanks ft ON ft.tenant_id = ctx.tenant_id AND ft.id = t.record_id
      JOIN config g ON g.record_id = ft.grade_id AND g.kind = 'grade' AND g.active
     WHERE t.kind = 'tank' AND t.active
  )
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'grade_id', tanks.grade_id, 'grade_label', tanks.grade_label, 'grade_version', tanks.grade_version,
      'tank_id', tanks.tank_id, 'tank_label', tanks.tank_label, 'tanks_for_grade', tanks.tanks_for_grade,
      'capacity_gallons', bm.fuel_decimal(cap.capacity_gallons), 'capacity_version', COALESCE(cap.version, 0),
      'worksheet', CASE WHEN w.id IS NULL THEN NULL ELSE jsonb_build_object('id', w.id, 'version', w.version,
        'coverage', CASE WHEN cov.id IS NULL THEN 'unconfirmed' WHEN cov.delivery_version = w.delivery_version THEN 'confirmed' ELSE 'stale' END,
        'coverage_id', cov.id) END,
      'readings', COALESCE((
        SELECT jsonb_agg(jsonb_build_object('id', c.id, 'version', c.version, 'kind', c.kind, 'gallons', bm.fuel_decimal(r.gallons),
          'occurred_at', bm.operations_utc_text(r.occurred_at), 'author_id', c.original_author_id,
          'editable_until', bm.operations_utc_text(c.first_saved_at + interval '36 hours'), 'status', r.status) ORDER BY c.first_saved_at, c.id)
          FROM bm.fuel_contributions c
          JOIN bm.fuel_revisions r ON r.tenant_id = c.tenant_id AND r.contribution_id = c.id AND r.version = c.version
         WHERE c.tenant_id = ctx.tenant_id AND c.worksheet_id = w.id AND c.status = 'active'), '[]'::jsonb)
    ) ORDER BY tanks.grade_label, tanks.tank_label), '[]'::jsonb) INTO result
    FROM tanks
    LEFT JOIN bm.fuel_tank_capacity cap ON cap.tenant_id = ctx.tenant_id AND cap.tank_id = tanks.tank_id
    LEFT JOIN bm.fuel_worksheets w ON w.tenant_id = ctx.tenant_id AND w.location_id = loc AND w.business_date = fuel_day.business_date
      AND w.grade_id = tanks.grade_id AND w.tank_id = tanks.tank_id
    LEFT JOIN LATERAL (SELECT f.* FROM bm.fuel_coverage_revisions f WHERE f.tenant_id = ctx.tenant_id AND f.worksheet_id = w.id
      ORDER BY f.version DESC LIMIT 1) cov ON true;
  RETURN jsonb_build_object('business_date', business_date, 'columns', result, 'can_configure', bm.fuel_settings_allowed(session_id, loc));
END $function$;

-- Saves the changed cells of the readings table in one transaction through the normal Fuel commands
-- (same permission, 36-hour and shift rules), then stores the calculated Sales and confirms the
-- deliveries of every tank whose closing is in. changes: [{tank_id, kind: opening|delivery|closing, gallons}]
CREATE FUNCTION bm.fuel_save_day(session_id uuid, loc uuid, business_date date, shift uuid, changes jsonb,
  occurred timestamptz, reason text, command_key text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; change jsonb; tank_row record; existing record; w record; n integer := 0; gallons numeric; reading_kind text;
  opening numeric; closing numeric; delivered numeric; sold_value numeric; sold_row record; delivery_ids uuid[]; coverage record;
  touched uuid[] := ARRAY[]::uuid[];
BEGIN
  IF jsonb_typeof(changes) <> 'array' OR jsonb_array_length(changes) NOT BETWEEN 1 AND 60 OR occurred IS NULL
     OR command_key IS NULL OR length(command_key) NOT BETWEEN 8 AND 200 THEN
    RAISE EXCEPTION 'invalid Fuel readings' USING ERRCODE = 'BM422';
  END IF;
  SELECT * INTO ctx FROM bm.fuel_context(session_id, NULL, loc, 'view', false, business_date);
  FOR change IN SELECT value FROM jsonb_array_elements(changes) ORDER BY
      CASE value->>'kind' WHEN 'opening' THEN 1 WHEN 'delivery' THEN 2 ELSE 3 END LOOP
    n := n + 1;
    reading_kind := change->>'kind';
    IF reading_kind NOT IN ('opening','delivery','closing') OR change->>'gallons' !~ '^[0-9]{1,9}(\.[0-9]{1,6})?$' THEN
      RAISE EXCEPTION 'invalid Fuel reading' USING ERRCODE = 'BM422';
    END IF;
    gallons := (change->>'gallons')::numeric;
    SELECT t.id, t.grade_id INTO tank_row FROM bm.fuel_tanks t
     WHERE t.tenant_id = ctx.tenant_id AND t.location_id = loc AND t.id = (change->>'tank_id')::uuid;
    IF NOT FOUND THEN RAISE EXCEPTION 'tank not found' USING ERRCODE = 'BM404'; END IF;
    touched := touched || tank_row.id;
    SELECT f.id, f.version INTO w FROM bm.fuel_worksheets f WHERE f.tenant_id = ctx.tenant_id AND f.location_id = loc AND f.business_date = fuel_save_day.business_date
       AND f.grade_id = tank_row.grade_id AND f.tank_id = tank_row.id;
    SELECT c.id, c.version, r.occurred_at, r.notes, r.gallons INTO existing
      FROM bm.fuel_contributions c JOIN bm.fuel_revisions r ON r.tenant_id = c.tenant_id AND r.contribution_id = c.id AND r.version = c.version
     WHERE c.tenant_id = ctx.tenant_id AND c.worksheet_id = w.id AND c.kind = reading_kind AND c.status = 'active' ORDER BY c.first_saved_at, c.id LIMIT 1;
    IF existing.id IS NULL THEN
      PERFORM bm.fuel_mutate(session_id, NULL, loc, 'create', NULL, jsonb_build_object('business_date', business_date,
        'grade_id', tank_row.grade_id, 'tank_id', tank_row.id, 'shift_assignment_id', shift, 'kind', reading_kind,
        'gallons', bm.fuel_decimal(gallons), 'occurred_at', bm.operations_utc_text(occurred),
        'expected_worksheet_version', COALESCE(w.version, 0)), command_key || ':' || n);
    ELSIF existing.gallons <> gallons THEN
      IF reason IS NULL OR length(btrim(reason)) = 0 THEN RAISE EXCEPTION 'reason required' USING ERRCODE = 'BM422'; END IF;
      PERFORM bm.fuel_mutate(session_id, NULL, loc, 'correct', existing.id, jsonb_build_object('expected_version', existing.version,
        'reason', btrim(reason), 'gallons', bm.fuel_decimal(gallons), 'occurred_at', bm.operations_utc_text(existing.occurred_at),
        'notes', COALESCE(existing.notes, '')), command_key || ':' || n);
    END IF;
  END LOOP;

  FOR tank_row IN SELECT DISTINCT t.id, t.grade_id FROM bm.fuel_tanks t WHERE t.tenant_id = ctx.tenant_id AND t.location_id = loc AND t.id = ANY(touched) LOOP
    SELECT f.id, f.version, f.delivery_version INTO w FROM bm.fuel_worksheets f WHERE f.tenant_id = ctx.tenant_id AND f.location_id = loc
       AND f.business_date = fuel_save_day.business_date AND f.grade_id = tank_row.grade_id AND f.tank_id = tank_row.id;
    IF w.id IS NULL THEN CONTINUE; END IF;
    SELECT max(r.gallons) FILTER (WHERE c.kind = 'opening'), max(r.gallons) FILTER (WHERE c.kind = 'closing'),
           COALESCE(sum(r.gallons) FILTER (WHERE c.kind = 'delivery'), 0),
           COALESCE(array_agg(c.id ORDER BY c.id) FILTER (WHERE c.kind = 'delivery'), ARRAY[]::uuid[])
      INTO opening, closing, delivered, delivery_ids
      FROM bm.fuel_contributions c JOIN bm.fuel_revisions r ON r.tenant_id = c.tenant_id AND r.contribution_id = c.id AND r.version = c.version
     WHERE c.tenant_id = ctx.tenant_id AND c.worksheet_id = w.id AND c.status = 'active';
    IF opening IS NULL OR closing IS NULL THEN CONTINUE; END IF;
    sold_value := abs(closing - (opening + delivered));
    n := n + 1;
    SELECT c.id, c.version, r.gallons, r.occurred_at, r.notes INTO sold_row
      FROM bm.fuel_contributions c JOIN bm.fuel_revisions r ON r.tenant_id = c.tenant_id AND r.contribution_id = c.id AND r.version = c.version
     WHERE c.tenant_id = ctx.tenant_id AND c.worksheet_id = w.id AND c.kind = 'sold' AND c.status = 'active' LIMIT 1;
    IF sold_row.id IS NULL THEN
      PERFORM bm.fuel_mutate(session_id, NULL, loc, 'create', NULL, jsonb_build_object('business_date', business_date,
        'grade_id', tank_row.grade_id, 'tank_id', tank_row.id, 'shift_assignment_id', shift, 'kind', 'sold',
        'gallons', bm.fuel_decimal(sold_value), 'occurred_at', bm.operations_utc_text(occurred),
        'expected_worksheet_version', w.version), command_key || ':' || n);
    ELSIF sold_row.gallons <> sold_value THEN
      PERFORM bm.fuel_mutate(session_id, NULL, loc, 'correct', sold_row.id, jsonb_build_object('expected_version', sold_row.version,
        'reason', 'Sales recalculated from opening, delivery and closing.', 'gallons', bm.fuel_decimal(sold_value),
        'occurred_at', bm.operations_utc_text(sold_row.occurred_at), 'notes', COALESCE(sold_row.notes, '')), command_key || ':' || n);
    END IF;
    SELECT f.id, f.version, f.delivery_version INTO w FROM bm.fuel_worksheets f WHERE f.tenant_id = ctx.tenant_id AND f.id = w.id AND f.location_id = loc;
    SELECT cr.id, cr.delivery_version INTO coverage FROM bm.fuel_coverage_revisions cr WHERE cr.tenant_id = ctx.tenant_id AND cr.worksheet_id = w.id ORDER BY cr.version DESC LIMIT 1;
    IF coverage.id IS NULL OR coverage.delivery_version <> w.delivery_version THEN
      n := n + 1;
      PERFORM bm.fuel_mutate(session_id, NULL, loc, 'confirm', coverage.id, jsonb_build_object('business_date', business_date,
        'grade_id', tank_row.grade_id, 'tank_id', tank_row.id, 'shift_assignment_id', shift, 'expected_version', w.version,
        'mode', CASE WHEN cardinality(delivery_ids) = 0 THEN 'no_deliveries' ELSE 'complete_list' END,
        'confirmed_delivery_ids', to_jsonb(delivery_ids)), command_key || ':' || n);
    END IF;
  END LOOP;
  RETURN bm.fuel_day(session_id, loc, business_date);
END $function$;

ALTER FUNCTION bm.fuel_settings_allowed(uuid,uuid) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.get_fuel_tank_capacities(uuid,uuid) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.set_fuel_tank_capacity(uuid,uuid,uuid,numeric,integer) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.fuel_day(uuid,uuid,date) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.fuel_save_day(uuid,uuid,date,uuid,jsonb,timestamptz,text,text) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.fuel_settings_allowed(uuid,uuid) FROM PUBLIC, bm_app, bm_worker;
REVOKE ALL ON FUNCTION bm.get_fuel_tank_capacities(uuid,uuid) FROM PUBLIC, bm_app, bm_worker;
REVOKE ALL ON FUNCTION bm.set_fuel_tank_capacity(uuid,uuid,uuid,numeric,integer) FROM PUBLIC, bm_app, bm_worker;
REVOKE ALL ON FUNCTION bm.fuel_day(uuid,uuid,date) FROM PUBLIC, bm_app, bm_worker;
REVOKE ALL ON FUNCTION bm.fuel_save_day(uuid,uuid,date,uuid,jsonb,timestamptz,text,text) FROM PUBLIC, bm_app, bm_worker;
GRANT EXECUTE ON FUNCTION bm.get_fuel_tank_capacities(uuid,uuid) TO bm_app;
GRANT EXECUTE ON FUNCTION bm.set_fuel_tank_capacity(uuid,uuid,uuid,numeric,integer) TO bm_app;
GRANT EXECUTE ON FUNCTION bm.fuel_day(uuid,uuid,date) TO bm_app;
GRANT EXECUTE ON FUNCTION bm.fuel_save_day(uuid,uuid,date,uuid,jsonb,timestamptz,text,text) TO bm_app;
-- Store managers set up fuel types and tank sizes too (owner decision, 8 Nov 2026). The standard
-- store-manager access includes Operations approval but not the separate Fuel settings action, so a
-- location manager who may approve Operations at the location may also change Fuel settings there.
-- Employees and support sessions are unchanged.
DO $patch$
DECLARE original text; definition text; anchor text;
BEGIN
  original := pg_get_functiondef((SELECT p.oid FROM pg_proc p WHERE p.pronamespace = 'bm'::regnamespace AND p.proname = 'fuel_context'));
  anchor := 'ctx.membership_role,ctx.support_grant_id,location_id,action,ARRAY[''operations.*''],mutation,clock_timestamp());';
  IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN
    RAISE EXCEPTION 'Unexpected fuel_context definition';
  END IF;
  definition := replace(original, anchor, anchor || '
  IF action=''settings'' AND ctx.membership_role=''manager'' AND ctx.support_grant_id IS NULL
     AND NOT COALESCE((auth->>''allowed'')::boolean,false) THEN
    auth:=bm.lock_timekeeping_replay_authority(session_id,ctx.tenant_id,ctx.actor_id,ctx.membership_id,
      ctx.membership_role,ctx.support_grant_id,location_id,''approve'',ARRAY[''operations.*''],mutation,clock_timestamp());
  END IF;');
  EXECUTE definition;
END $patch$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
