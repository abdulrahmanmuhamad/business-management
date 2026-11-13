-- Fuel ledger (owner, 13 Nov 2026): one Fuel page for everyone, settings in Location settings, a monthly
-- inventory reconciliation per Maryland standards (columns A–H, J, K, L).
--  * Settings: Regular and Premium always on, Diesel optional, Mid grade none / own tank / sold without a tank
--    (sales split: two thirds to Regular, one third to Premium). A tank size per tank.
--  * Starting inventory: asked once per tank (owner or manager); afterwards opening = previous day's closing.
--  * Deliveries: gross and net per tank (net counts); several per day add up.
--  * Daily sales (every product sold) and closing (tank products). Employees enter and fix the last 7 days;
--    owners and managers any day, and may override any table cell (opening, delivered, sold, closing, water).
--  * A note per month and tank for the explanation; a notice to owners and managers when the check fails.
-- The table itself (D, F, G, J, K, L) is calculated by the application from these records.
-- The older worksheet tables stay as they are (history, reports). Append-only.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE TABLE bm.fuel_ledger_settings (
  tenant_id uuid NOT NULL, location_id uuid NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  diesel_enabled boolean NOT NULL DEFAULT false,
  mid_mode text NOT NULL DEFAULT 'none' CHECK (mid_mode IN ('none', 'split', 'tank')),
  regular_capacity integer CHECK (regular_capacity BETWEEN 1 AND 1000000),
  premium_capacity integer CHECK (premium_capacity BETWEEN 1 AND 1000000),
  diesel_capacity integer CHECK (diesel_capacity BETWEEN 1 AND 1000000),
  mid_capacity integer CHECK (mid_capacity BETWEEN 1 AND 1000000),
  updated_by uuid NOT NULL REFERENCES bm_auth.users(id),
  updated_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, location_id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id)
);

CREATE TABLE bm.fuel_ledger_starts (
  tenant_id uuid NOT NULL, location_id uuid NOT NULL,
  product text NOT NULL CHECK (product IN ('regular', 'premium', 'diesel', 'mid')),
  start_date date NOT NULL, opening integer NOT NULL CHECK (opening BETWEEN 0 AND 1000000),
  set_by uuid NOT NULL REFERENCES bm_auth.users(id), set_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, location_id, product),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id)
);

CREATE TABLE bm.fuel_ledger_deliveries (
  tenant_id uuid NOT NULL, id uuid NOT NULL, location_id uuid NOT NULL,
  business_date date NOT NULL,
  product text NOT NULL CHECK (product IN ('regular', 'premium', 'diesel', 'mid')),
  gross integer NOT NULL CHECK (gross BETWEEN 0 AND 1000000),
  net integer NOT NULL CHECK (net BETWEEN 1 AND 1000000),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'cancelled')),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_by uuid NOT NULL REFERENCES bm_auth.users(id), created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  updated_by uuid NOT NULL REFERENCES bm_auth.users(id), updated_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id)
);
CREATE INDEX fuel_ledger_deliveries_day ON bm.fuel_ledger_deliveries (tenant_id, location_id, business_date);

CREATE TABLE bm.fuel_ledger_days (
  tenant_id uuid NOT NULL, location_id uuid NOT NULL, business_date date NOT NULL,
  product text NOT NULL CHECK (product IN ('regular', 'premium', 'diesel', 'mid')),
  sold integer CHECK (sold BETWEEN 0 AND 1000000),
  closing integer CHECK (closing BETWEEN 0 AND 1000000),
  water integer CHECK (water BETWEEN 0 AND 1000000),
  opening_override integer CHECK (opening_override BETWEEN 0 AND 1000000),
  delivered_override integer CHECK (delivered_override BETWEEN 0 AND 1000000),
  sold_override integer CHECK (sold_override BETWEEN 0 AND 1000000),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_by uuid NOT NULL REFERENCES bm_auth.users(id), updated_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, location_id, business_date, product),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id)
);

CREATE TABLE bm.fuel_ledger_months (
  tenant_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), location_id uuid NOT NULL,
  month date NOT NULL CHECK (extract(day FROM month) = 1),
  product text NOT NULL CHECK (product IN ('regular', 'premium', 'diesel', 'mid')),
  explanation text NOT NULL DEFAULT '' CHECK (length(explanation) <= 4000),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_by uuid REFERENCES bm_auth.users(id), updated_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, id), UNIQUE (tenant_id, location_id, month, product),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id)
);

DO $tables$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['fuel_ledger_settings', 'fuel_ledger_starts', 'fuel_ledger_deliveries', 'fuel_ledger_days', 'fuel_ledger_months'] LOOP
    EXECUTE format('ALTER TABLE bm.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE bm.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY executor ON bm.%I TO bm_queue_executor USING (true) WITH CHECK (true)', t);
    EXECUTE format('REVOKE ALL ON bm.%I FROM PUBLIC, bm_app, bm_worker', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON bm.%I TO bm_queue_executor', t);
  END LOOP;
END $tables$;

-- Who is asking, at which location, and what they may do. Employees: Fuel at a gas station where they may enter
-- operations now (the usual shift rule); owners, partners and managers: everything.
CREATE FUNCTION bm.fuel_ledger_ctx(session_id uuid, loc uuid, mutation boolean)
RETURNS TABLE (tenant_id uuid, actor_id uuid, membership_role text, manage boolean, today date)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; d date;
BEGIN
  SELECT * INTO ctx FROM bm.fuel_context(session_id, NULL, loc, CASE WHEN mutation THEN 'create' ELSE 'view' END, mutation);
  IF ctx.support_grant_id IS NOT NULL THEN RAISE EXCEPTION 'Fuel unavailable' USING ERRCODE = 'BM404'; END IF;
  SELECT day.business_date INTO d FROM bm.operations_business_day_for_instant(ctx.tenant_id, loc, clock_timestamp(), false) day;
  RETURN QUERY SELECT ctx.tenant_id, ctx.actor_id, ctx.membership_role,
    ctx.membership_role IN ('primary_owner', 'partner', 'manager'), d;
END $function$;

-- True when this session may enter fuel (and, with manage, edit the table) right now: the permission to create, not
-- only to view. A view-only manager sees the page but no entry or edit controls.
CREATE FUNCTION bm.fuel_ledger_can(session_id uuid, loc uuid) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
BEGIN
  PERFORM 1 FROM bm.fuel_ledger_ctx(session_id, loc, true);
  RETURN true;
EXCEPTION WHEN OTHERS THEN RETURN false;
END $function$;

-- Products on now: tank products take deliveries and closings; every product on can have sales.
CREATE FUNCTION bm.fuel_ledger_tank_products(t uuid, loc uuid) RETURNS text[]
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT ARRAY['regular', 'premium']
    || CASE WHEN COALESCE(s.diesel_enabled, false) THEN ARRAY['diesel'] ELSE ARRAY[]::text[] END
    || CASE WHEN s.mid_mode = 'tank' THEN ARRAY['mid'] ELSE ARRAY[]::text[] END
    FROM (SELECT 1) one LEFT JOIN bm.fuel_ledger_settings s ON s.tenant_id = t AND s.location_id = loc;
$function$;
CREATE FUNCTION bm.fuel_ledger_sold_products(t uuid, loc uuid) RETURNS text[]
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT bm.fuel_ledger_tank_products(t, loc)
    || CASE WHEN s.mid_mode = 'split' THEN ARRAY['mid'] ELSE ARRAY[]::text[] END
    FROM (SELECT 1) one LEFT JOIN bm.fuel_ledger_settings s ON s.tenant_id = t AND s.location_id = loc;
$function$;

-- A date someone may write for: not in the future, on or after the tank's start, and (employees) within the last 7 days.
CREATE FUNCTION bm.fuel_ledger_check_date(t uuid, loc uuid, manage boolean, today date, d date, products text[]) RETURNS void
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE p text;
BEGIN
  IF d IS NULL OR d > today THEN RAISE EXCEPTION 'Fuel date unavailable' USING ERRCODE = 'BM422'; END IF;
  IF NOT manage AND d < today - 6 THEN
    RAISE EXCEPTION 'Only the last 7 days can be changed. Ask a manager.' USING ERRCODE = 'BM422', CONSTRAINT = 'fuel_ledger_edit_window';
  END IF;
  FOREACH p IN ARRAY products LOOP
    IF p = 'mid' AND NOT ('mid' = ANY(bm.fuel_ledger_tank_products(t, loc))) THEN
      -- Mid grade sold without a tank lands in Regular and Premium.
      PERFORM bm.fuel_ledger_check_date(t, loc, manage, today, d, ARRAY['regular', 'premium']);
      CONTINUE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM bm.fuel_ledger_starts s WHERE s.tenant_id = t AND s.location_id = loc AND s.product = p AND s.start_date <= d) THEN
      RAISE EXCEPTION 'The starting inventory is not set for this date' USING ERRCODE = 'BM422', CONSTRAINT = 'fuel_ledger_no_start';
    END IF;
  END LOOP;
END $function$;

CREATE FUNCTION bm.fuel_ledger_audit(t uuid, loc uuid, actor uuid, action text, record uuid, details jsonb) RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  INSERT INTO bm.audit_events (tenant_id, id, location_id, actor_id, action, record_type, record_id, record_version, details)
  VALUES (t, gen_random_uuid(), loc, actor, 'fuel_ledger.' || action, 'fuel_ledger', COALESCE(record, loc), 1,
          details || jsonb_build_object('actor_kind', 'user'));
$function$;

-- Everything the Fuel page needs from the start of the earliest tank up to through_date.
CREATE FUNCTION bm.fuel_ledger_read(session_id uuid, loc uuid, through_date date) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; s record; caps jsonb;
BEGIN
  IF through_date IS NULL THEN RAISE EXCEPTION 'Fuel date required' USING ERRCODE = 'BM422'; END IF;
  SELECT * INTO ctx FROM bm.fuel_ledger_ctx(session_id, loc, false);
  SELECT * INTO s FROM bm.fuel_ledger_settings x WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc;
  IF FOUND THEN
    caps := jsonb_build_object('regular', s.regular_capacity, 'premium', s.premium_capacity, 'diesel', s.diesel_capacity, 'mid', s.mid_capacity);
  ELSE
    -- First use: offer the tank sizes already set on the older Regular / Premium tanks.
    SELECT jsonb_build_object(
      'regular', (SELECT round(c.capacity_gallons)::integer FROM bm.fuel_grades g JOIN bm.fuel_tanks ft ON ft.tenant_id = g.tenant_id AND ft.grade_id = g.id
                    JOIN bm.fuel_tank_capacity c ON c.tenant_id = ft.tenant_id AND c.tank_id = ft.id
                   WHERE g.tenant_id = ctx.tenant_id AND g.location_id = loc AND g.default_kind = 'Regular' LIMIT 1),
      'premium', (SELECT round(c.capacity_gallons)::integer FROM bm.fuel_grades g JOIN bm.fuel_tanks ft ON ft.tenant_id = g.tenant_id AND ft.grade_id = g.id
                    JOIN bm.fuel_tank_capacity c ON c.tenant_id = ft.tenant_id AND c.tank_id = ft.id
                   WHERE g.tenant_id = ctx.tenant_id AND g.location_id = loc AND g.default_kind = 'Premium' LIMIT 1),
      'diesel', NULL, 'mid', NULL) INTO caps;
  END IF;
  RETURN jsonb_build_object(
    'facility', (SELECT l.name FROM bm.locations l WHERE l.tenant_id = ctx.tenant_id AND l.id = loc),
    'today', ctx.today, 'can_enter', bm.fuel_ledger_can(session_id, loc),
    'can_manage', ctx.manage AND bm.fuel_ledger_can(session_id, loc), 'role', ctx.membership_role,
    'settings', jsonb_build_object('version', COALESCE(s.version, 0), 'diesel_enabled', COALESCE(s.diesel_enabled, false),
      'mid_mode', COALESCE(s.mid_mode, 'none'), 'capacities', caps),
    'tank_products', to_jsonb(bm.fuel_ledger_tank_products(ctx.tenant_id, loc)),
    'sold_products', to_jsonb(bm.fuel_ledger_sold_products(ctx.tenant_id, loc)),
    'starts', COALESCE((SELECT jsonb_agg(jsonb_build_object('product', x.product, 'start_date', x.start_date, 'opening', x.opening) ORDER BY x.product)
      FROM bm.fuel_ledger_starts x WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc), '[]'::jsonb),
    'days', COALESCE((SELECT jsonb_agg(jsonb_build_object('business_date', x.business_date, 'product', x.product, 'sold', x.sold,
        'closing', x.closing, 'water', x.water, 'opening_override', x.opening_override, 'delivered_override', x.delivered_override,
        'sold_override', x.sold_override, 'version', x.version, 'updated_by', u.name, 'updated_at', bm.operations_utc_text(x.updated_at))
        ORDER BY x.business_date, x.product)
      FROM bm.fuel_ledger_days x JOIN bm_auth.users u ON u.id = x.updated_by
     WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.business_date <= through_date), '[]'::jsonb),
    'deliveries', COALESCE((SELECT jsonb_agg(jsonb_build_object('id', x.id, 'business_date', x.business_date, 'product', x.product,
        'gross', x.gross, 'net', x.net, 'version', x.version, 'created_by', u.name, 'created_at', bm.operations_utc_text(x.created_at))
        ORDER BY x.business_date, x.created_at, x.id)
      FROM bm.fuel_ledger_deliveries x JOIN bm_auth.users u ON u.id = x.created_by
     WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.status = 'active' AND x.business_date <= through_date), '[]'::jsonb),
    'months', COALESCE((SELECT jsonb_agg(jsonb_build_object('id', x.id, 'month', x.month, 'product', x.product, 'explanation', x.explanation,
        'version', x.version) ORDER BY x.month, x.product)
      FROM bm.fuel_ledger_months x WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc), '[]'::jsonb));
END $function$;

CREATE FUNCTION bm.fuel_ledger_save_settings(session_id uuid, loc uuid, expected_version integer, diesel boolean, mid text, caps jsonb)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; current_version integer; cap_value integer; k text;
BEGIN
  SELECT * INTO ctx FROM bm.fuel_ledger_ctx(session_id, loc, true);
  IF NOT ctx.manage THEN RAISE EXCEPTION 'Fuel settings unavailable' USING ERRCODE = 'BM404'; END IF;
  IF diesel IS NULL OR mid NOT IN ('none', 'split', 'tank') OR caps IS NULL OR jsonb_typeof(caps) <> 'object' THEN
    RAISE EXCEPTION 'invalid fuel settings' USING ERRCODE = 'BM422';
  END IF;
  FOR k IN SELECT jsonb_object_keys(caps) LOOP
    IF k NOT IN ('regular', 'premium', 'diesel', 'mid') OR (caps->k <> 'null'::jsonb AND (jsonb_typeof(caps->k) <> 'number'
       OR (caps->>k)::numeric <> round((caps->>k)::numeric) OR (caps->>k)::numeric NOT BETWEEN 1 AND 1000000)) THEN
      RAISE EXCEPTION 'invalid tank size' USING ERRCODE = 'BM422';
    END IF;
  END LOOP;
  PERFORM pg_advisory_xact_lock(hashtextextended(ctx.tenant_id::text || ':fuel-ledger:' || loc::text, 136));
  SELECT x.version INTO current_version FROM bm.fuel_ledger_settings x WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc FOR UPDATE;
  IF COALESCE(current_version, 0) <> expected_version THEN
    RAISE EXCEPTION 'stale fuel settings' USING ERRCODE = 'BM409', CONSTRAINT = 'fuel_ledger_settings_conflict';
  END IF;
  INSERT INTO bm.fuel_ledger_settings AS x (tenant_id, location_id, version, diesel_enabled, mid_mode, regular_capacity, premium_capacity,
    diesel_capacity, mid_capacity, updated_by)
  VALUES (ctx.tenant_id, loc, 1, diesel, mid, (caps->>'regular')::integer, (caps->>'premium')::integer, (caps->>'diesel')::integer,
    (caps->>'mid')::integer, ctx.actor_id)
  ON CONFLICT (tenant_id, location_id) DO UPDATE SET version = x.version + 1, diesel_enabled = EXCLUDED.diesel_enabled,
    mid_mode = EXCLUDED.mid_mode, regular_capacity = EXCLUDED.regular_capacity, premium_capacity = EXCLUDED.premium_capacity,
    diesel_capacity = EXCLUDED.diesel_capacity, mid_capacity = EXCLUDED.mid_capacity, updated_by = EXCLUDED.updated_by,
    updated_at = transaction_timestamp();
  PERFORM bm.fuel_ledger_audit(ctx.tenant_id, loc, ctx.actor_id, 'settings_changed', loc,
    jsonb_build_object('diesel_enabled', diesel, 'mid_mode', mid, 'capacities', caps));
  RETURN jsonb_build_object('version', expected_version + 1);
END $function$;

-- Starting inventory: once per tank, owner or manager.
CREATE FUNCTION bm.fuel_ledger_set_start(session_id uuid, loc uuid, starts jsonb) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; item jsonb; p text; d date; v integer;
BEGIN
  SELECT * INTO ctx FROM bm.fuel_ledger_ctx(session_id, loc, true);
  IF NOT ctx.manage THEN RAISE EXCEPTION 'Starting inventory unavailable' USING ERRCODE = 'BM404'; END IF;
  IF starts IS NULL OR jsonb_typeof(starts) <> 'array' OR jsonb_array_length(starts) NOT BETWEEN 1 AND 4 THEN
    RAISE EXCEPTION 'invalid starting inventory' USING ERRCODE = 'BM422';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(ctx.tenant_id::text || ':fuel-ledger:' || loc::text, 136));
  FOR item IN SELECT value FROM jsonb_array_elements(starts) LOOP
    p := item->>'product'; d := (item->>'start_date')::date; v := (item->>'opening')::integer;
    IF NOT (p = ANY(bm.fuel_ledger_tank_products(ctx.tenant_id, loc))) OR d IS NULL OR d > ctx.today OR v IS NULL OR v < 0 THEN
      RAISE EXCEPTION 'invalid starting inventory' USING ERRCODE = 'BM422';
    END IF;
    INSERT INTO bm.fuel_ledger_starts (tenant_id, location_id, product, start_date, opening, set_by)
    VALUES (ctx.tenant_id, loc, p, d, v, ctx.actor_id);
    PERFORM bm.fuel_ledger_audit(ctx.tenant_id, loc, ctx.actor_id, 'start_set', loc, jsonb_build_object('product', p, 'start_date', d, 'opening', v));
  END LOOP;
  RETURN jsonb_build_object('status', 'saved');
EXCEPTION WHEN unique_violation THEN
  RAISE EXCEPTION 'The starting inventory is already set' USING ERRCODE = 'BM409', CONSTRAINT = 'fuel_ledger_start_exists';
END $function$;

-- Daily sales and closing. entries: [{product, field: sold|closing, value: integer|null}]
CREATE FUNCTION bm.fuel_ledger_save_day(session_id uuid, loc uuid, d date, entries jsonb) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; item jsonb; p text; f text; v integer;
BEGIN
  SELECT * INTO ctx FROM bm.fuel_ledger_ctx(session_id, loc, true);
  IF entries IS NULL OR jsonb_typeof(entries) <> 'array' OR jsonb_array_length(entries) NOT BETWEEN 1 AND 8 THEN
    RAISE EXCEPTION 'invalid fuel entries' USING ERRCODE = 'BM422';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(ctx.tenant_id::text || ':fuel-ledger:' || loc::text, 136));
  FOR item IN SELECT value FROM jsonb_array_elements(entries) LOOP
    p := item->>'product'; f := item->>'field';
    v := CASE WHEN item->'value' = 'null'::jsonb THEN NULL ELSE (item->>'value')::integer END;
    IF f NOT IN ('sold', 'closing') OR (f = 'sold' AND NOT (p = ANY(bm.fuel_ledger_sold_products(ctx.tenant_id, loc))))
       OR (f = 'closing' AND NOT (p = ANY(bm.fuel_ledger_tank_products(ctx.tenant_id, loc)))) OR v < 0 OR v > 1000000 THEN
      RAISE EXCEPTION 'invalid fuel entry' USING ERRCODE = 'BM422';
    END IF;
    PERFORM bm.fuel_ledger_check_date(ctx.tenant_id, loc, ctx.manage, ctx.today, d, ARRAY[p]);
    INSERT INTO bm.fuel_ledger_days AS x (tenant_id, location_id, business_date, product, sold, closing, updated_by)
    VALUES (ctx.tenant_id, loc, d, p, CASE WHEN f = 'sold' THEN v END, CASE WHEN f = 'closing' THEN v END, ctx.actor_id)
    ON CONFLICT (tenant_id, location_id, business_date, product) DO UPDATE SET
      sold = CASE WHEN f = 'sold' THEN v ELSE x.sold END, closing = CASE WHEN f = 'closing' THEN v ELSE x.closing END,
      version = x.version + 1, updated_by = ctx.actor_id, updated_at = transaction_timestamp();
    PERFORM bm.fuel_ledger_audit(ctx.tenant_id, loc, ctx.actor_id, 'day_saved', loc,
      jsonb_build_object('business_date', d, 'product', p, 'field', f, 'value', v));
  END LOOP;
  RETURN jsonb_build_object('status', 'saved');
END $function$;

-- A delivery: items [{product, gross, net}] for one date.
CREATE FUNCTION bm.fuel_ledger_record_delivery(session_id uuid, loc uuid, d date, items jsonb) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; item jsonb; p text; g integer; n integer; ids uuid[] := ARRAY[]::uuid[]; id uuid;
BEGIN
  SELECT * INTO ctx FROM bm.fuel_ledger_ctx(session_id, loc, true);
  IF items IS NULL OR jsonb_typeof(items) <> 'array' OR jsonb_array_length(items) NOT BETWEEN 1 AND 4 THEN
    RAISE EXCEPTION 'invalid delivery' USING ERRCODE = 'BM422';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(ctx.tenant_id::text || ':fuel-ledger:' || loc::text, 136));
  FOR item IN SELECT value FROM jsonb_array_elements(items) LOOP
    p := item->>'product'; g := (item->>'gross')::integer; n := (item->>'net')::integer;
    IF NOT (p = ANY(bm.fuel_ledger_tank_products(ctx.tenant_id, loc))) OR g IS NULL OR n IS NULL OR g < 0 OR n < 1 THEN
      RAISE EXCEPTION 'invalid delivery' USING ERRCODE = 'BM422';
    END IF;
    PERFORM bm.fuel_ledger_check_date(ctx.tenant_id, loc, ctx.manage, ctx.today, d, ARRAY[p]);
    id := gen_random_uuid();
    INSERT INTO bm.fuel_ledger_deliveries (tenant_id, id, location_id, business_date, product, gross, net, created_by, updated_by)
    VALUES (ctx.tenant_id, id, loc, d, p, g, n, ctx.actor_id, ctx.actor_id);
    PERFORM bm.fuel_ledger_audit(ctx.tenant_id, loc, ctx.actor_id, 'delivery_recorded', id,
      jsonb_build_object('business_date', d, 'product', p, 'gross', g, 'net', n));
    ids := ids || id;
  END LOOP;
  RETURN jsonb_build_object('status', 'saved', 'ids', to_jsonb(ids));
END $function$;

-- Fix or remove a delivery (same date rule as entering it).
CREATE FUNCTION bm.fuel_ledger_change_delivery(session_id uuid, loc uuid, delivery uuid, expected_version integer,
  new_gross integer, new_net integer, cancel boolean) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; row bm.fuel_ledger_deliveries%ROWTYPE;
BEGIN
  SELECT * INTO ctx FROM bm.fuel_ledger_ctx(session_id, loc, true);
  PERFORM pg_advisory_xact_lock(hashtextextended(ctx.tenant_id::text || ':fuel-ledger:' || loc::text, 136));
  SELECT * INTO row FROM bm.fuel_ledger_deliveries x WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.id = delivery
     AND x.status = 'active' FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'delivery not found' USING ERRCODE = 'BM404'; END IF;
  IF row.version <> expected_version THEN RAISE EXCEPTION 'stale delivery' USING ERRCODE = 'BM409'; END IF;
  PERFORM bm.fuel_ledger_check_date(ctx.tenant_id, loc, ctx.manage, ctx.today, row.business_date, ARRAY[row.product]);
  IF NOT cancel AND (new_gross IS NULL OR new_net IS NULL OR new_gross < 0 OR new_net < 1 OR new_gross > 1000000 OR new_net > 1000000) THEN
    RAISE EXCEPTION 'invalid delivery' USING ERRCODE = 'BM422';
  END IF;
  UPDATE bm.fuel_ledger_deliveries SET status = CASE WHEN cancel THEN 'cancelled' ELSE 'active' END,
    gross = CASE WHEN cancel THEN gross ELSE new_gross END, net = CASE WHEN cancel THEN net ELSE new_net END,
    version = version + 1, updated_by = ctx.actor_id, updated_at = transaction_timestamp()
   WHERE tenant_id = ctx.tenant_id AND id = delivery;
  PERFORM bm.fuel_ledger_audit(ctx.tenant_id, loc, ctx.actor_id, CASE WHEN cancel THEN 'delivery_removed' ELSE 'delivery_changed' END, delivery,
    jsonb_build_object('before', jsonb_build_object('gross', row.gross, 'net', row.net), 'after',
      CASE WHEN cancel THEN NULL ELSE jsonb_build_object('gross', new_gross, 'net', new_net) END));
  RETURN jsonb_build_object('status', 'saved', 'version', row.version + 1, 'business_date', row.business_date);
END $function$;

-- Edit table (owner or manager): changes [{business_date, field: opening|delivered|sold|closing|water, value|null}] for one tank.
CREATE FUNCTION bm.fuel_ledger_edit_table(session_id uuid, loc uuid, p text, changes jsonb) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; item jsonb; d date; f text; v integer;
BEGIN
  SELECT * INTO ctx FROM bm.fuel_ledger_ctx(session_id, loc, true);
  IF NOT ctx.manage THEN RAISE EXCEPTION 'Only owners and managers can edit the table' USING ERRCODE = 'BM404'; END IF;
  IF p NOT IN ('regular', 'premium', 'diesel', 'mid') OR changes IS NULL OR jsonb_typeof(changes) <> 'array'
     OR jsonb_array_length(changes) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'invalid table changes' USING ERRCODE = 'BM422';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(ctx.tenant_id::text || ':fuel-ledger:' || loc::text, 136));
  FOR item IN SELECT value FROM jsonb_array_elements(changes) LOOP
    d := (item->>'business_date')::date; f := item->>'field';
    v := CASE WHEN item->'value' = 'null'::jsonb THEN NULL ELSE (item->>'value')::integer END;
    IF f NOT IN ('opening', 'delivered', 'sold', 'closing', 'water') OR v < 0 OR v > 1000000 THEN
      RAISE EXCEPTION 'invalid table change' USING ERRCODE = 'BM422';
    END IF;
    PERFORM bm.fuel_ledger_check_date(ctx.tenant_id, loc, true, ctx.today, d, ARRAY[p]);
    INSERT INTO bm.fuel_ledger_days AS x (tenant_id, location_id, business_date, product, closing, water, opening_override,
      delivered_override, sold_override, updated_by)
    VALUES (ctx.tenant_id, loc, d, p, CASE WHEN f = 'closing' THEN v END, CASE WHEN f = 'water' THEN v END,
      CASE WHEN f = 'opening' THEN v END, CASE WHEN f = 'delivered' THEN v END, CASE WHEN f = 'sold' THEN v END, ctx.actor_id)
    ON CONFLICT (tenant_id, location_id, business_date, product) DO UPDATE SET
      closing = CASE WHEN f = 'closing' THEN v ELSE x.closing END,
      water = CASE WHEN f = 'water' THEN v ELSE x.water END,
      opening_override = CASE WHEN f = 'opening' THEN v ELSE x.opening_override END,
      delivered_override = CASE WHEN f = 'delivered' THEN v ELSE x.delivered_override END,
      sold_override = CASE WHEN f = 'sold' THEN v ELSE x.sold_override END,
      version = x.version + 1, updated_by = ctx.actor_id, updated_at = transaction_timestamp();
    PERFORM bm.fuel_ledger_audit(ctx.tenant_id, loc, ctx.actor_id, 'table_edited', loc,
      jsonb_build_object('business_date', d, 'product', p, 'field', f, 'value', v));
  END LOOP;
  RETURN jsonb_build_object('status', 'saved');
END $function$;

-- The month's explanation (owner or manager).
CREATE FUNCTION bm.fuel_ledger_save_explanation(session_id uuid, loc uuid, m date, p text, body text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record;
BEGIN
  SELECT * INTO ctx FROM bm.fuel_ledger_ctx(session_id, loc, true);
  IF NOT ctx.manage THEN RAISE EXCEPTION 'Explanation unavailable' USING ERRCODE = 'BM404'; END IF;
  IF m IS NULL OR extract(day FROM m) <> 1 OR p NOT IN ('regular', 'premium', 'diesel', 'mid') OR body IS NULL OR length(body) > 4000 THEN
    RAISE EXCEPTION 'invalid explanation' USING ERRCODE = 'BM422';
  END IF;
  INSERT INTO bm.fuel_ledger_months AS x (tenant_id, location_id, month, product, explanation, updated_by)
  VALUES (ctx.tenant_id, loc, m, p, body, ctx.actor_id)
  ON CONFLICT (tenant_id, location_id, month, product) DO UPDATE SET explanation = EXCLUDED.explanation, version = x.version + 1,
    updated_by = ctx.actor_id, updated_at = transaction_timestamp();
  PERFORM bm.fuel_ledger_audit(ctx.tenant_id, loc, ctx.actor_id, 'explanation_saved', loc, jsonb_build_object('month', m, 'product', p));
  RETURN jsonb_build_object('status', 'saved');
END $function$;

-- The notice when a month's check fails (K over L, or 7 days of shortages in a row totalling more than 80 gal).
-- Called by the application after it recalculates; one notice per month, tank and reason.
CREATE FUNCTION bm.fuel_ledger_alert(session_id uuid, loc uuid, m date, p text, reason text) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; month_id uuid; member uuid;
BEGIN
  SELECT * INTO ctx FROM bm.fuel_ledger_ctx(session_id, loc, false);
  IF m IS NULL OR extract(day FROM m) <> 1 OR p NOT IN ('regular', 'premium', 'diesel', 'mid') OR reason NOT IN ('variance', 'shortage_run') THEN
    RAISE EXCEPTION 'invalid alert' USING ERRCODE = 'BM422';
  END IF;
  INSERT INTO bm.fuel_ledger_months AS x (tenant_id, location_id, month, product)
  VALUES (ctx.tenant_id, loc, m, p) ON CONFLICT (tenant_id, location_id, month, product) DO NOTHING;
  SELECT x.id INTO month_id FROM bm.fuel_ledger_months x WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.month = m AND x.product = p;
  SELECT t.id INTO member FROM bm.tenant_memberships t WHERE t.tenant_id = ctx.tenant_id AND t.user_id = ctx.actor_id AND t.status = 'active' LIMIT 1;
  PERFORM bm.notification_fanout(ctx.tenant_id, loc, 'fuel-variance:' || month_id::text || ':' || reason, NULL,
    'fuel_variance', 'fuel_month', month_id, jsonb_build_object('kind', 'user', 'id', member));
END $function$;

-- Notice kind and title, and the link that opens the month's table.
ALTER TABLE bm.notification_inbox DROP CONSTRAINT notification_inbox_kind_check;
ALTER TABLE bm.notification_inbox ADD CONSTRAINT notification_inbox_kind_check CHECK (kind IN (
  'correction','report_revision','pnc_issue','fuel_issue','advance','void_summary','source_failure',
  'schedule_change','import','owner_confirmation','report_replaced','pos_report_due','pos_report_missing',
  'cash_over_limit','fuel_variance'));

DO $patch$
DECLARE original text; anchor text;
BEGIN
  original := pg_get_functiondef('bm.notification_project(bm.notification_inbox)'::regprocedure);
  anchor := 'WHEN ''cash_over_limit'' THEN ''A large cash entry was recorded''';
  IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN
    RAISE EXCEPTION 'Unexpected notification_project definition';
  END IF;
  EXECUTE replace(original, anchor, anchor || ' WHEN ''fuel_variance'' THEN ''Fuel inventory is over the allowed variance''');

  original := pg_get_functiondef('bm.notification_detail(uuid,uuid,boolean)'::regprocedure);
  anchor := $a$ ELSIF n.target_type IN('payout','safe_drop') AND result->>'href' LIKE '/operations%' THEN$a$;
  IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN
    RAISE EXCEPTION 'Unexpected notification_detail definition';
  END IF;
  EXECUTE replace(original, anchor, $r$ ELSIF n.target_type='fuel_month' THEN
  SELECT x.month, x.product INTO s FROM bm.fuel_ledger_months x WHERE x.tenant_id=n.tenant_id AND x.id=n.target_id;
  IF FOUND THEN result:=jsonb_set(result,'{href}',to_jsonb('/operations?location='||n.location_id::text||'&module=fuel&month='||to_char(s.month,'YYYY-MM')||'&product='||s.product)); END IF;$r$ || anchor);
END $patch$;

DO $owners$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'bm.fuel_ledger_ctx(uuid,uuid,boolean)', 'bm.fuel_ledger_can(uuid,uuid)', 'bm.fuel_ledger_tank_products(uuid,uuid)', 'bm.fuel_ledger_sold_products(uuid,uuid)',
    'bm.fuel_ledger_check_date(uuid,uuid,boolean,date,date,text[])', 'bm.fuel_ledger_audit(uuid,uuid,uuid,text,uuid,jsonb)'] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, bm_app, bm_worker', f);
  END LOOP;
  FOREACH f IN ARRAY ARRAY[
    'bm.fuel_ledger_read(uuid,uuid,date)', 'bm.fuel_ledger_save_settings(uuid,uuid,integer,boolean,text,jsonb)',
    'bm.fuel_ledger_set_start(uuid,uuid,jsonb)', 'bm.fuel_ledger_save_day(uuid,uuid,date,jsonb)',
    'bm.fuel_ledger_record_delivery(uuid,uuid,date,jsonb)', 'bm.fuel_ledger_change_delivery(uuid,uuid,uuid,integer,integer,integer,boolean)',
    'bm.fuel_ledger_edit_table(uuid,uuid,text,jsonb)', 'bm.fuel_ledger_save_explanation(uuid,uuid,date,text,text)',
    'bm.fuel_ledger_alert(uuid,uuid,date,text,text)'] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, bm_worker', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO bm_app', f);
  END LOOP;
END $owners$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
