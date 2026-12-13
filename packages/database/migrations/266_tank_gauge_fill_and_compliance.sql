-- Tank gauge, part 2 (owner, 13 Dec 2026): the fuel table filled from the gauge and the register, and monthly
-- leak-test (CSLD) compliance per station.
--
-- Filling the fuel table (a switch per location, Settings -> Tank gauge; owner decisions 13 Dec 2026):
--   * When a business day closes the server fills that day's row: E closing from the gauge reading at the close,
--     B delivered from the deliveries the gauge detected (only when staff recorded no delivery ticket that day; a
--     ticket is the legal number), and C sold from the REGISTER only (never worked out from the gauge, so the daily
--     and monthly variance stays real).
--   * The day closes at the register's day close when the register reports one, otherwise at the location's business
--     day cutoff.
--   * Only empty cells are filled: a number a person entered is never replaced. Closed months are never touched.
--     Missing data (no reading near the close, register not connected or silent, a register grade that matches no
--     fuel type) leaves the cell empty and is listed for the day.
--   * Filled cells can be corrected only by owners and managers (employees cannot overwrite them).
-- Compliance (owner decisions 13 Dec 2026):
--   * Every leak test the gauge reports is kept: passed tests from the leak test history, failed results from the
--     CSLD results report and from leak-test-fail alarms.
--   * A month passes only when every test in it passed and every tank has at least one passing test. A failed test
--     notifies at once; a month that ends failed or with a tank missing its test notifies too. Notices go to the
--     owner, partners and the managers who run the station.
-- Append-only.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

-- --- The register's day close ---------------------------------------------------------------------------------------
ALTER TABLE bm.register_transactions DROP CONSTRAINT register_transactions_kind_check;
ALTER TABLE bm.register_transactions ADD CONSTRAINT register_transactions_kind_check
  CHECK (kind IN ('sale', 'refund', 'void', 'no_sale', 'pay_in', 'pay_out', 'safe_drop', 'other', 'day_close'));

-- --- The switch --------------------------------------------------------------------------------------------------------
ALTER TABLE bm.tank_gauge_connections
  ADD COLUMN fill_table boolean NOT NULL DEFAULT false,
  ADD COLUMN fill_from date,
  ADD COLUMN fill_set_by uuid REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  ADD CONSTRAINT tank_gauge_fill_from CHECK (NOT fill_table OR (fill_from IS NOT NULL AND fill_set_by IS NOT NULL));

-- Each business day the server looked at, once (retried while data is still missing, for two days after the close).
CREATE TABLE bm.fuel_auto_days (
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  business_date date NOT NULL,
  connection_id uuid NOT NULL,
  closed_at timestamptz NOT NULL,
  close_source text NOT NULL CHECK (close_source IN ('register', 'cutoff')),
  status text NOT NULL CHECK (status IN ('filled', 'partial', 'skipped')),
  problems text[] NOT NULL DEFAULT '{}' CHECK (cardinality(problems) <= 20),
  attempts integer NOT NULL DEFAULT 1 CHECK (attempts BETWEEN 1 AND 1000),
  checked_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, location_id, business_date),
  FOREIGN KEY (tenant_id, location_id, connection_id) REFERENCES bm.tank_gauge_connections(tenant_id, location_id, id) ON DELETE RESTRICT
);
-- Each cell the server filled, with where it came from (the Fuel page marks it).
CREATE TABLE bm.fuel_auto_fills (
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  business_date date NOT NULL,
  product text NOT NULL CHECK (product IN ('regular', 'premium', 'diesel', 'mid')),
  field text NOT NULL CHECK (field IN ('closing', 'delivered', 'sold')),
  value integer NOT NULL CHECK (value BETWEEN 0 AND 1000000),
  source text NOT NULL CHECK (source IN ('tank_gauge', 'register')),
  filled_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, location_id, business_date, product, field),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT
);

-- --- Leak tests and monthly compliance -------------------------------------------------------------------------------
CREATE TABLE bm.tank_leak_tests (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  connection_id uuid NOT NULL,
  location_id uuid NOT NULL,
  tank smallint NOT NULL CHECK (tank BETWEEN 1 AND 99),
  started_at timestamptz NOT NULL,
  method text NOT NULL CHECK (method IN ('csld', 'standard', 'unknown')),
  test_type text NOT NULL CHECK (test_type IN ('0.20', '0.10', 'gross', 'unknown')),
  hours numeric(7, 2), volume numeric(12, 3), percent numeric(6, 2),
  result text NOT NULL CHECK (result IN ('passed', 'failed')),
  source text NOT NULL CHECK (source IN ('history', 'csld_result', 'alarm')),
  detail text CHECK (detail IS NULL OR char_length(detail) BETWEEN 1 AND 120),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, connection_id, tank, started_at, method, result),
  FOREIGN KEY (tenant_id, location_id, connection_id) REFERENCES bm.tank_gauge_connections(tenant_id, location_id, id) ON DELETE RESTRICT
);
CREATE INDEX tank_leak_tests_by_month ON bm.tank_leak_tests (tenant_id, location_id, started_at);

-- A month's result, decided once it is over (and re-decided if a late test for it arrives).
CREATE TABLE bm.tank_compliance_months (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  location_id uuid NOT NULL,
  month date NOT NULL CHECK (extract(day FROM month) = 1),
  status text NOT NULL CHECK (status IN ('passed', 'failed', 'missing')),
  tanks jsonb NOT NULL CHECK (jsonb_typeof(tanks) = 'array'),
  decided_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, location_id, month),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT
);

DO $tables$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['fuel_auto_days', 'fuel_auto_fills', 'tank_leak_tests', 'tank_compliance_months'] LOOP
    EXECUTE format('ALTER TABLE bm.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE bm.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY executor ON bm.%I TO bm_queue_executor USING (true) WITH CHECK (true)', t);
    EXECUTE format('REVOKE ALL ON bm.%I FROM PUBLIC, bm_app, bm_worker', t);
  END LOOP;
END $tables$;
GRANT SELECT, INSERT, UPDATE ON bm.fuel_auto_days, bm.fuel_auto_fills, bm.tank_compliance_months TO bm_queue_executor;
GRANT SELECT, INSERT ON bm.tank_leak_tests TO bm_queue_executor;

-- --- The switch (owners and managers) -------------------------------------------------------------------------------

CREATE FUNCTION bm.tank_gauge_fill_set(session_id uuid, loc uuid, conn uuid, enabled boolean)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE c record; x bm.tank_gauge_connections%ROWTYPE;
BEGIN
  SELECT * INTO c FROM bm.tank_gauge_ctx(session_id, loc);
  SELECT * INTO x FROM bm.tank_gauge_connections r WHERE r.tenant_id = c.tenant_id AND r.location_id = loc AND r.id = conn AND r.state <> 'off' FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Tank gauge unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'tank_gauge_access'; END IF;
  IF enabled IS NULL THEN RAISE EXCEPTION 'Choose on or off' USING ERRCODE = 'BM422', CONSTRAINT = 'tank_gauge_fill'; END IF;
  IF enabled AND NOT x.fill_table THEN
    -- Days from today on: earlier days are not filled after the fact.
    UPDATE bm.tank_gauge_connections r SET fill_table = true, fill_from = c.today, fill_set_by = c.actor_id, version = r.version + 1,
           updated_by = c.actor_id, updated_at = clock_timestamp() WHERE r.tenant_id = c.tenant_id AND r.id = conn;
  ELSIF NOT enabled AND x.fill_table THEN
    UPDATE bm.tank_gauge_connections r SET fill_table = false, version = r.version + 1, updated_by = c.actor_id, updated_at = clock_timestamp()
     WHERE r.tenant_id = c.tenant_id AND r.id = conn;
  END IF;
  IF enabled IS DISTINCT FROM x.fill_table THEN
    INSERT INTO bm.tank_gauge_activity (tenant_id, connection_id, kind, detail, by_user)
    VALUES (c.tenant_id, conn, 'changed', CASE WHEN enabled THEN 'Fills the fuel table' ELSE 'Stopped filling the fuel table' END, c.actor_id);
  END IF;
  RETURN bm.tank_gauge_page_json(c.tenant_id, loc);
END $function$;

-- The page shows the switch.
DO $patch$
DECLARE original text; anchor text := '''last_problem'', x.last_problem,';
BEGIN
  original := pg_get_functiondef('bm.tank_gauge_connection_json(uuid,bm.tank_gauge_connections)'::regprocedure);
  IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN RAISE EXCEPTION 'Unexpected tank_gauge_connection_json'; END IF;
  EXECUTE replace(original, anchor, anchor || ' ''fill_table'', x.fill_table, ''fill_from'', x.fill_from,');
END $patch$;

-- --- Filling a closed day (worker) ----------------------------------------------------------------------------------

-- Which fuel type a register fuel line is: the POS fuel names first (Settings -> POS), then common names.
CREATE FUNCTION bm.register_fuel_product(t uuid, loc uuid, grade text, description text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT COALESCE(
    (SELECT f.grade FROM bm.pos_fuel_names f WHERE f.tenant_id = t AND f.location_id = loc AND f.grade <> 'not_fuel'
       AND f.printed IN (upper(btrim(COALESCE(description, ''))), upper(btrim(COALESCE(grade, '')))) LIMIT 1),
    CASE
      WHEN upper(COALESCE(description, '') || ' ' || COALESCE(grade, '')) ~ '(DIESEL|DSL)' THEN 'diesel'
      WHEN upper(COALESCE(description, '') || ' ' || COALESCE(grade, '')) ~ '(PREM|SUPER|\m93\M|\m91\M)' THEN 'premium'
      WHEN upper(COALESCE(description, '') || ' ' || COALESCE(grade, '')) ~ '(MID|PLUS|\m89\M)' THEN 'mid'
      WHEN upper(COALESCE(description, '') || ' ' || COALESCE(grade, '')) ~ '(REG|UNL|UNLEADED|\m87\M)' THEN 'regular'
    END)
$$;

-- Fill one business day of one location. Returns {status, problems}.
CREATE FUNCTION bm.fuel_auto_fill_day(x bm.tank_gauge_connections, d date) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE l bm.locations%ROWTYPE; close_at timestamptz; source text; problems text[] := '{}'; p text; v numeric; n integer := 0; reading_at timestamptz;
  registered boolean; actor uuid := x.fill_set_by; unmapped text;
BEGIN
  SELECT * INTO l FROM bm.locations WHERE tenant_id = x.tenant_id AND id = x.location_id;
  -- When the day closed: the register's day close, else the business-day cutoff.
  SELECT min(r.occurred_at) INTO close_at FROM bm.register_transactions r
   WHERE r.tenant_id = x.tenant_id AND r.location_id = x.location_id AND r.business_date = d AND r.kind = 'day_close';
  source := CASE WHEN close_at IS NULL THEN 'cutoff' ELSE 'register' END;
  close_at := COALESCE(close_at, ((d + 1) + l.business_day_cutoff) AT TIME ZONE l.timezone);
  IF bm.month_is_closed(x.tenant_id, x.location_id, d) THEN
    RETURN jsonb_build_object('status', 'skipped', 'close_at', close_at, 'source', source, 'problems', ARRAY['The month is closed.']);
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(x.tenant_id::text || ':fuel-ledger:' || x.location_id::text, 136));

  -- E closing: the gauge reading nearest the close (within 30 minutes), summed per grade.
  SELECT g.read_at INTO reading_at FROM bm.tank_gauge_readings g
   WHERE g.tenant_id = x.tenant_id AND g.connection_id = x.id AND g.read_at BETWEEN close_at - interval '30 minutes' AND close_at + interval '30 minutes'
   ORDER BY abs(extract(epoch FROM g.read_at - close_at)), g.read_at LIMIT 1;
  IF reading_at IS NULL THEN
    problems := array_append(problems, ('No tank gauge reading within 30 minutes of the day close.')::text);
  ELSE
    FOREACH p IN ARRAY bm.fuel_ledger_tank_products(x.tenant_id, x.location_id) LOOP
      SELECT sum(g.volume) INTO v FROM bm.tank_gauge_readings g JOIN bm.tank_gauge_tanks k
          ON k.tenant_id = g.tenant_id AND k.connection_id = g.connection_id AND k.tank = g.tank AND k.product = p
       WHERE g.tenant_id = x.tenant_id AND g.connection_id = x.id AND g.read_at = reading_at;
      IF v IS NULL THEN problems := array_append(problems, format('No tank is set to %s in Settings -> Tank gauge.', p)); CONTINUE; END IF;
      INSERT INTO bm.fuel_ledger_days AS f (tenant_id, location_id, business_date, product, closing, updated_by)
      VALUES (x.tenant_id, x.location_id, d, p, round(v)::integer, actor)
      ON CONFLICT (tenant_id, location_id, business_date, product) DO UPDATE SET closing = EXCLUDED.closing, version = f.version + 1,
        updated_by = actor, updated_at = transaction_timestamp()
      WHERE f.closing IS NULL;
      GET DIAGNOSTICS n = ROW_COUNT;
      IF n > 0 THEN
        INSERT INTO bm.fuel_auto_fills (tenant_id, location_id, business_date, product, field, value, source)
        VALUES (x.tenant_id, x.location_id, d, p, 'closing', round(v)::integer, 'tank_gauge') ON CONFLICT DO NOTHING;
      END IF;
    END LOOP;
  END IF;

  -- B delivered: what the gauge saw, only for grades with no delivery ticket entered that day.
  FOR p, v IN SELECT k.product, sum(dl.end_volume - dl.start_volume) FROM bm.tank_gauge_deliveries dl
      JOIN bm.tank_gauge_tanks k ON k.tenant_id = dl.tenant_id AND k.connection_id = dl.connection_id AND k.tank = dl.tank AND k.product IS NOT NULL
     WHERE dl.tenant_id = x.tenant_id AND dl.connection_id = x.id AND dl.business_date = d AND dl.end_volume > dl.start_volume
     GROUP BY k.product LOOP
    CONTINUE WHEN EXISTS (SELECT 1 FROM bm.fuel_ledger_deliveries f WHERE f.tenant_id = x.tenant_id AND f.location_id = x.location_id
      AND f.business_date = d AND f.product = p AND f.status = 'active');
    CONTINUE WHEN NOT (p = ANY(bm.fuel_ledger_tank_products(x.tenant_id, x.location_id)));
    INSERT INTO bm.fuel_ledger_days AS f (tenant_id, location_id, business_date, product, delivered_override, updated_by)
    VALUES (x.tenant_id, x.location_id, d, p, round(v)::integer, actor)
    ON CONFLICT (tenant_id, location_id, business_date, product) DO UPDATE SET delivered_override = EXCLUDED.delivered_override,
      version = f.version + 1, updated_by = actor, updated_at = transaction_timestamp()
    WHERE f.delivered_override IS NULL;
    GET DIAGNOSTICS n = ROW_COUNT;
    IF n > 0 THEN
      INSERT INTO bm.fuel_auto_fills (tenant_id, location_id, business_date, product, field, value, source)
      VALUES (x.tenant_id, x.location_id, d, p, 'delivered', round(v)::integer, 'tank_gauge') ON CONFLICT DO NOTHING;
    END IF;
  END LOOP;

  -- C sold: the register's fuel gallons for the day, only from the register.
  registered := EXISTS (SELECT 1 FROM bm.register_connections r WHERE r.tenant_id = x.tenant_id AND r.location_id = x.location_id AND r.state <> 'off');
  IF NOT registered THEN
    problems := array_append(problems, ('Gallons sold need the register connection (Settings -> Register connection).')::text);
  ELSIF NOT EXISTS (SELECT 1 FROM bm.register_transactions r WHERE r.tenant_id = x.tenant_id AND r.location_id = x.location_id
      AND r.business_date = d AND r.kind IN ('sale', 'refund')) THEN
    problems := array_append(problems, ('The register sent no sales for this day.')::text);
  ELSE
    WITH lines AS (
      SELECT bm.register_fuel_product(x.tenant_id, x.location_id, li.value->>'grade', li.value->>'description') AS product,
             COALESCE(NULLIF(li.value->>'grade', ''), NULLIF(li.value->>'description', ''), '?') AS name,
             CASE WHEN r.kind = 'refund' THEN -1 ELSE 1 END * COALESCE((li.value->>'qty')::numeric, 0) AS qty
        FROM bm.register_transactions r, jsonb_array_elements(r.lines) li
       WHERE r.tenant_id = x.tenant_id AND r.location_id = x.location_id AND r.business_date = d AND r.kind IN ('sale', 'refund')
         AND li.value->>'type' = 'fuel' AND NOT COALESCE((li.value->>'voided')::boolean, false))
    SELECT string_agg(DISTINCT name, ', ') INTO unmapped FROM lines WHERE product IS NULL AND qty <> 0;
    IF unmapped IS NOT NULL THEN
      problems := array_append(problems, (left(format('Register fuel grade(s) %s match no fuel type. Set them in Settings -> POS fuel names.', unmapped), 200))::text);
    END IF;
    FOREACH p IN ARRAY bm.fuel_ledger_sold_products(x.tenant_id, x.location_id) LOOP
      SELECT sum(CASE WHEN r.kind = 'refund' THEN -1 ELSE 1 END * COALESCE((li.value->>'qty')::numeric, 0)) INTO v
        FROM bm.register_transactions r, jsonb_array_elements(r.lines) li
       WHERE r.tenant_id = x.tenant_id AND r.location_id = x.location_id AND r.business_date = d AND r.kind IN ('sale', 'refund')
         AND li.value->>'type' = 'fuel' AND NOT COALESCE((li.value->>'voided')::boolean, false)
         AND bm.register_fuel_product(x.tenant_id, x.location_id, li.value->>'grade', li.value->>'description') = p;
      v := GREATEST(COALESCE(v, 0), 0);
      INSERT INTO bm.fuel_ledger_days AS f (tenant_id, location_id, business_date, product, sold, updated_by)
      VALUES (x.tenant_id, x.location_id, d, p, round(v)::integer, actor)
      ON CONFLICT (tenant_id, location_id, business_date, product) DO UPDATE SET sold = EXCLUDED.sold, version = f.version + 1,
        updated_by = actor, updated_at = transaction_timestamp()
      WHERE f.sold IS NULL;
      GET DIAGNOSTICS n = ROW_COUNT;
      IF n > 0 THEN
        INSERT INTO bm.fuel_auto_fills (tenant_id, location_id, business_date, product, field, value, source)
        VALUES (x.tenant_id, x.location_id, d, p, 'sold', round(v)::integer, 'register') ON CONFLICT DO NOTHING;
      END IF;
    END LOOP;
  END IF;
  PERFORM bm.fuel_ledger_audit(x.tenant_id, x.location_id, actor, 'auto_filled', x.location_id,
    jsonb_build_object('business_date', d, 'close_source', source, 'problems', to_jsonb(problems)));
  RETURN jsonb_build_object('status', CASE WHEN cardinality(problems) = 0 THEN 'filled' ELSE 'partial' END, 'close_at', close_at, 'source', source,
    'problems', to_jsonb(problems));
END $function$;

-- Worker: fill the closed days that are due (at most `budget` days per call). A day is due 20 minutes after its close
-- (so the reading after the close has arrived); a partial day is tried again every hour for two days.
CREATE FUNCTION bm.fuel_auto_fill_run(budget integer) RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE x bm.tank_gauge_connections%ROWTYPE; l bm.locations%ROWTYPE; d date; last_day date; done integer := 0; result jsonb; prior bm.fuel_auto_days%ROWTYPE;
  close_at timestamptz;
BEGIN
  IF current_setting('role', true) IS DISTINCT FROM 'bm_worker' THEN RAISE EXCEPTION 'worker only' USING ERRCODE = 'BM403'; END IF;
  FOR x IN SELECT * FROM bm.tank_gauge_connections c WHERE c.fill_table AND c.state = 'on' ORDER BY c.tenant_id, c.id LOOP
    PERFORM set_config('app.tenant_id', x.tenant_id::text, true);
    SELECT * INTO l FROM bm.locations WHERE tenant_id = x.tenant_id AND id = x.location_id;
    -- The last day whose cutoff has passed.
    last_day := ((clock_timestamp() AT TIME ZONE l.timezone) - (l.business_day_cutoff - time '00:00'))::date - 1;
    d := x.fill_from;
    WHILE d <= last_day AND done < budget LOOP
      SELECT * INTO prior FROM bm.fuel_auto_days a WHERE a.tenant_id = x.tenant_id AND a.location_id = x.location_id AND a.business_date = d;
      IF FOUND AND (prior.status IN ('filled', 'skipped') OR prior.checked_at > clock_timestamp() - interval '1 hour'
          OR prior.closed_at < clock_timestamp() - interval '2 days') THEN
        d := d + 1; CONTINUE;
      END IF;
      SELECT min(r.occurred_at) INTO close_at FROM bm.register_transactions r
       WHERE r.tenant_id = x.tenant_id AND r.location_id = x.location_id AND r.business_date = d AND r.kind = 'day_close';
      close_at := COALESCE(close_at, ((d + 1) + l.business_day_cutoff) AT TIME ZONE l.timezone);
      EXIT WHEN close_at > clock_timestamp() - interval '20 minutes';
      result := bm.fuel_auto_fill_day(x, d);
      INSERT INTO bm.fuel_auto_days AS a (tenant_id, location_id, business_date, connection_id, closed_at, close_source, status, problems)
      VALUES (x.tenant_id, x.location_id, d, x.id, (result->>'close_at')::timestamptz, result->>'source', result->>'status',
        ARRAY(SELECT jsonb_array_elements_text(result->'problems')))
      ON CONFLICT (tenant_id, location_id, business_date) DO UPDATE SET closed_at = EXCLUDED.closed_at, close_source = EXCLUDED.close_source,
        status = EXCLUDED.status, problems = EXCLUDED.problems, attempts = a.attempts + 1, checked_at = clock_timestamp();
      done := done + 1; d := d + 1;
    END LOOP;
  END LOOP;
  RETURN done;
END $function$;

-- Employees cannot overwrite a filled cell; owners and managers can (their change is a normal, logged correction).
DO $patch$
DECLARE original text; anchor text := '    PERFORM bm.fuel_ledger_check_date(ctx.tenant_id, loc, ctx.manage, ctx.today, d, ARRAY[p]);';
BEGIN
  original := pg_get_functiondef('bm.fuel_ledger_save_day(uuid,uuid,date,jsonb)'::regprocedure);
  IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN RAISE EXCEPTION 'Unexpected fuel_ledger_save_day'; END IF;
  EXECUTE replace(original, anchor, anchor || '
    IF NOT ctx.manage AND EXISTS (SELECT 1 FROM bm.fuel_auto_fills a WHERE a.tenant_id = ctx.tenant_id AND a.location_id = loc
        AND a.business_date = d AND a.product = p AND a.field = f) THEN
      RAISE EXCEPTION ''Filled from the tank gauge and register. Only an owner or a manager can change it.'' USING ERRCODE = ''BM422'', CONSTRAINT = ''fuel_auto_filled'';
    END IF;');
END $patch$;

-- --- Leak tests (store computer or server reading) ------------------------------------------------------------------

-- tests: {history: [{tank, started_local, method, test_type, hours, volume, percent}] | null,
--         csld: [{tank, result: 'pass'|'fail'|'none'|'invalid'|'increase'|'warning'}] | null, read_local}
CREATE FUNCTION bm.tank_leak_tests_store(t uuid, conn uuid, tests jsonb) RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE x bm.tank_gauge_connections%ROWTYPE; l bm.locations%ROWTYPE; item jsonb; n integer; added integer := 0; failed uuid;
  day_start timestamptz;
BEGIN
  SELECT * INTO x FROM bm.tank_gauge_connections WHERE tenant_id = t AND id = conn;
  SELECT * INTO l FROM bm.locations WHERE tenant_id = t AND id = x.location_id;
  IF tests IS NULL OR jsonb_typeof(tests) <> 'object' THEN RETURN 0; END IF;
  IF jsonb_typeof(tests->'history') = 'array' THEN
    FOR item IN SELECT value FROM jsonb_array_elements(tests->'history') LOOP
      INSERT INTO bm.tank_leak_tests (tenant_id, connection_id, location_id, tank, started_at, method, test_type, hours, volume, percent, result, source)
      VALUES (t, conn, x.location_id, (item->>'tank')::smallint, (item->>'started_local')::timestamp AT TIME ZONE l.timezone,
        COALESCE(item->>'method', 'unknown'), COALESCE(item->>'test_type', 'unknown'), (item->>'hours')::numeric, (item->>'volume')::numeric,
        (item->>'percent')::numeric, 'passed', 'history')
      ON CONFLICT DO NOTHING;
      GET DIAGNOSTICS n = ROW_COUNT; added := added + n;
    END LOOP;
  END IF;
  IF jsonb_typeof(tests->'csld') = 'array' THEN
    -- The CSLD results report has no test time: a result is kept once per tank and day it is seen.
    day_start := date_trunc('day', COALESCE(NULLIF(tests->>'read_local', '')::timestamp, clock_timestamp() AT TIME ZONE l.timezone)) AT TIME ZONE l.timezone;
    FOR item IN SELECT value FROM jsonb_array_elements(tests->'csld') LOOP
      IF item->>'result' = 'fail' THEN
        INSERT INTO bm.tank_leak_tests (tenant_id, connection_id, location_id, tank, started_at, method, test_type, result, source, detail)
        VALUES (t, conn, x.location_id, (item->>'tank')::smallint, day_start, 'csld', '0.20', 'failed', 'csld_result', 'CSLD result: fail')
        ON CONFLICT DO NOTHING RETURNING id INTO failed;
        GET DIAGNOSTICS n = ROW_COUNT;
        IF n > 0 THEN
          added := added + 1;
          PERFORM bm.notification_fanout(t, x.location_id, 'tank-test:' || failed::text, NULL, 'tank_compliance', 'tank_leak_test', failed, jsonb_build_object('kind', 'system'));
        END IF;
      ELSIF item->>'result' = 'pass' AND jsonb_typeof(tests->'history') IS DISTINCT FROM 'array' THEN
        -- A console without the leak test history: keep its daily "pass" so the month has a test.
        INSERT INTO bm.tank_leak_tests (tenant_id, connection_id, location_id, tank, started_at, method, test_type, result, source, detail)
        VALUES (t, conn, x.location_id, (item->>'tank')::smallint, day_start, 'csld', '0.20', 'passed', 'csld_result', 'CSLD result: pass')
        ON CONFLICT DO NOTHING;
        GET DIAGNOSTICS n = ROW_COUNT; added := added + n;
      END IF;
    END LOOP;
  END IF;
  RETURN added;
END $function$;

-- Leak-test-fail alarms count as failed tests too (gross, periodic, annual, tank/line gross).
CREATE FUNCTION bm.tank_leak_test_from_alarm() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE failed uuid;
BEGIN
  IF NEW.code IN (13, 14, 15, 29) AND NEW.tank BETWEEN 1 AND 99 THEN
    INSERT INTO bm.tank_leak_tests (tenant_id, connection_id, location_id, tank, started_at, method, test_type, result, source, detail)
    VALUES (NEW.tenant_id, NEW.connection_id, NEW.location_id, NEW.tank, NEW.first_seen_at, 'unknown',
      CASE NEW.code WHEN 13 THEN 'gross' WHEN 29 THEN 'gross' ELSE 'unknown' END, 'failed', 'alarm', left(NEW.name, 120))
    ON CONFLICT DO NOTHING RETURNING id INTO failed;
    IF failed IS NOT NULL THEN
      PERFORM bm.notification_fanout(NEW.tenant_id, NEW.location_id, 'tank-test:' || failed::text, NULL, 'tank_compliance', 'tank_leak_test', failed,
        jsonb_build_object('kind', 'system'));
    END IF;
  END IF;
  RETURN NEW;
END $function$;
CREATE TRIGGER tank_leak_test_from_alarm AFTER INSERT ON bm.tank_gauge_alarms FOR EACH ROW EXECUTE FUNCTION bm.tank_leak_test_from_alarm();

-- The readings also carry leak tests: store them with the reading.
DO $patch$
DECLARE original text; anchor text := '  UPDATE bm.tank_gauge_connections r SET last_attempt_at = now_ts,';
BEGIN
  original := pg_get_functiondef('bm.tank_gauge_store(uuid,uuid,uuid,jsonb,text)'::regprocedure);
  IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN RAISE EXCEPTION 'Unexpected tank_gauge_store'; END IF;
  EXECUTE replace(original, anchor, '  PERFORM bm.tank_leak_tests_store(t, conn, reading->''tests'' || jsonb_build_object(''read_local'', reading->''read_local''));
' || anchor);
END $patch$;

-- A month's result. Tanks are those the gauge reported.
CREATE FUNCTION bm.tank_compliance_month_json(t uuid, loc uuid, m date) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  WITH conns AS (SELECT c.id FROM bm.tank_gauge_connections c WHERE c.tenant_id = t AND c.location_id = loc),
  tz AS (SELECT l.timezone FROM bm.locations l WHERE l.tenant_id = t AND l.id = loc),
  span AS (SELECT (m::timestamp AT TIME ZONE (SELECT timezone FROM tz)) AS s, ((m + interval '1 month')::timestamp AT TIME ZONE (SELECT timezone FROM tz)) AS e),
  tanks AS (SELECT DISTINCT k.tank, k.product, k.label FROM bm.tank_gauge_tanks k WHERE k.tenant_id = t AND k.connection_id IN (SELECT id FROM conns)),
  tests AS (SELECT lt.* FROM bm.tank_leak_tests lt, span WHERE lt.tenant_id = t AND lt.location_id = loc AND lt.started_at >= span.s AND lt.started_at < span.e),
  per AS (SELECT k.tank, k.product, k.label,
      COALESCE((SELECT jsonb_agg(jsonb_build_object('id', x.id, 'started_at', x.started_at, 'method', x.method, 'test_type', x.test_type, 'hours', x.hours,
          'volume', x.volume, 'percent', x.percent, 'result', x.result, 'source', x.source, 'detail', x.detail) ORDER BY x.started_at)
        FROM tests x WHERE x.tank = k.tank), '[]'::jsonb) AS list,
      EXISTS (SELECT 1 FROM tests x WHERE x.tank = k.tank AND x.result = 'failed') AS failed,
      EXISTS (SELECT 1 FROM tests x WHERE x.tank = k.tank AND x.result = 'passed') AS passed
    FROM tanks k)
  SELECT jsonb_build_object('month', m,
    'status', CASE WHEN NOT EXISTS (SELECT 1 FROM per) THEN 'no_tanks' WHEN EXISTS (SELECT 1 FROM per WHERE failed) THEN 'failed'
      WHEN EXISTS (SELECT 1 FROM per WHERE NOT passed) THEN 'missing' ELSE 'passed' END,
    'tanks', COALESCE((SELECT jsonb_agg(jsonb_build_object('tank', tank, 'product', product, 'label', label,
        'status', CASE WHEN failed THEN 'failed' WHEN passed THEN 'passed' ELSE 'missing' END, 'tests', list) ORDER BY tank) FROM per), '[]'::jsonb))
$$;

-- Worker: decide each month once it is over (and again if a late test arrives for it). A month that did not pass sends
-- a notice once.
CREATE FUNCTION bm.tank_compliance_close_months() RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE r record; m date; j jsonb; done integer := 0; row_id uuid; before text; l bm.locations%ROWTYPE; first_month date; this_month date;
BEGIN
  IF current_setting('role', true) IS DISTINCT FROM 'bm_worker' THEN RAISE EXCEPTION 'worker only' USING ERRCODE = 'BM403'; END IF;
  FOR r IN SELECT DISTINCT c.tenant_id, c.location_id FROM bm.tank_gauge_connections c WHERE c.state <> 'off' LOOP
    PERFORM set_config('app.tenant_id', r.tenant_id::text, true);
    SELECT * INTO l FROM bm.locations WHERE tenant_id = r.tenant_id AND id = r.location_id;
    this_month := date_trunc('month', clock_timestamp() AT TIME ZONE l.timezone)::date;
    SELECT date_trunc('month', min(k.first_seen_at) AT TIME ZONE l.timezone)::date INTO first_month
      FROM bm.tank_gauge_tanks k JOIN bm.tank_gauge_connections c ON c.tenant_id = k.tenant_id AND c.id = k.connection_id
     WHERE c.tenant_id = r.tenant_id AND c.location_id = r.location_id;
    CONTINUE WHEN first_month IS NULL;
    m := GREATEST(first_month, (this_month - interval '12 months')::date);
    WHILE m < this_month LOOP
      j := bm.tank_compliance_month_json(r.tenant_id, r.location_id, m);
      IF j->>'status' <> 'no_tanks' THEN
        SELECT status INTO before FROM bm.tank_compliance_months x WHERE x.tenant_id = r.tenant_id AND x.location_id = r.location_id AND x.month = m;
        IF before IS DISTINCT FROM j->>'status' THEN
          INSERT INTO bm.tank_compliance_months AS x (tenant_id, location_id, month, status, tanks)
          VALUES (r.tenant_id, r.location_id, m, j->>'status', j->'tanks')
          ON CONFLICT (tenant_id, location_id, month) DO UPDATE SET status = EXCLUDED.status, tanks = EXCLUDED.tanks, decided_at = clock_timestamp()
          RETURNING id INTO row_id;
          IF j->>'status' <> 'passed' THEN
            PERFORM bm.notification_fanout(r.tenant_id, r.location_id, 'tank-month:' || row_id::text || ':' || (j->>'status'), NULL, 'tank_compliance',
              'tank_compliance_month', row_id, jsonb_build_object('kind', 'system'));
          END IF;
          done := done + 1;
        END IF;
      END IF;
      m := (m + interval '1 month')::date;
    END LOOP;
  END LOOP;
  RETURN done;
END $function$;

-- The compliance page (owners, partners and managers of the location; the same people as the tank gauge settings).
CREATE FUNCTION bm.tank_compliance_read(session_id uuid, loc uuid, months integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE c record; this_month date; out jsonb := '[]'::jsonb; m date; i integer; decided bm.tank_compliance_months%ROWTYPE; j jsonb; first_month date;
BEGIN
  SELECT * INTO c FROM bm.tank_gauge_ctx(session_id, loc);
  IF months IS NULL OR months NOT BETWEEN 1 AND 36 THEN RAISE EXCEPTION 'invalid months' USING ERRCODE = 'BM422'; END IF;
  this_month := date_trunc('month', clock_timestamp() AT TIME ZONE c.tz)::date;
  -- Only months since the gauge first reported its tanks: a month before the connection is not "missing" a test.
  SELECT date_trunc('month', min(k.first_seen_at) AT TIME ZONE c.tz)::date INTO first_month
    FROM bm.tank_gauge_tanks k JOIN bm.tank_gauge_connections g ON g.tenant_id = k.tenant_id AND g.id = k.connection_id
   WHERE g.tenant_id = c.tenant_id AND g.location_id = loc;
  FOR i IN 0..months - 1 LOOP
    m := (this_month - make_interval(months => i))::date;
    EXIT WHEN i > 0 AND (first_month IS NULL OR m < first_month);
    j := bm.tank_compliance_month_json(c.tenant_id, loc, m);
    SELECT * INTO decided FROM bm.tank_compliance_months x WHERE x.tenant_id = c.tenant_id AND x.location_id = loc AND x.month = m;
    out := out || jsonb_build_array(j || jsonb_build_object('current', m = this_month,
      'status', CASE WHEN m = this_month AND j->>'status' = 'missing' THEN 'in_progress' ELSE j->>'status' END,
      'decided_at', decided.decided_at));
  END LOOP;
  RETURN jsonb_build_object('location_name', (SELECT l.name FROM bm.locations l WHERE l.tenant_id = c.tenant_id AND l.id = loc),
    'timezone', c.tz, 'months', out);
END $function$;

-- --- The Fuel page: which cells were filled, and each day's problems --------------------------------------------------
DO $patch$
DECLARE original text; anchor text := '  RETURN jsonb_build_object(''connected'', true, ''can_manage'', c.manage, ''state'', x.state, ''method'', x.method, ''label'', x.label,';
BEGIN
  original := pg_get_functiondef('bm.tank_gauge_live(uuid,uuid)'::regprocedure);
  IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN RAISE EXCEPTION 'Unexpected tank_gauge_live'; END IF;
  EXECUTE replace(original, anchor, anchor || '
    ''fill_table'', x.fill_table, ''fill_from'', x.fill_from,
    ''fills'', COALESCE((SELECT jsonb_agg(jsonb_build_object(''business_date'', a.business_date, ''product'', a.product, ''field'', a.field, ''value'', a.value,
        ''source'', a.source) ORDER BY a.business_date, a.product, a.field) FROM bm.fuel_auto_fills a
      WHERE a.tenant_id = c.tenant_id AND a.location_id = loc AND a.business_date >= c.today - 62), ''[]''::jsonb),
    ''fill_days'', COALESCE((SELECT jsonb_agg(jsonb_build_object(''business_date'', a.business_date, ''status'', a.status, ''close_source'', a.close_source,
        ''closed_at'', a.closed_at, ''problems'', to_jsonb(a.problems)) ORDER BY a.business_date DESC) FROM bm.fuel_auto_days a
      WHERE a.tenant_id = c.tenant_id AND a.location_id = loc AND a.business_date >= c.today - 62), ''[]''::jsonb),');
END $patch$;

-- --- Notices: a failed leak test, or a month that did not pass -------------------------------------------------------
ALTER TABLE bm.notification_inbox DROP CONSTRAINT notification_inbox_kind_check;
ALTER TABLE bm.notification_inbox ADD CONSTRAINT notification_inbox_kind_check CHECK(kind IN(
  'correction','report_revision','pnc_issue','fuel_issue','advance','void_summary','source_failure','schedule_change','import',
  'owner_confirmation','report_replaced','pos_report_due','pos_report_missing','cash_over_limit','fuel_variance','pnc_receipt_check','schedule_autocopy',
  'clock_autostop','clock_autostop_team','clock_forced','pos_flag','pos_till_alert','fuel_invoice_missing','pos_rescan','license_expiry','tank_gauge_alarm',
  'tank_compliance'));

CREATE FUNCTION bm.tank_compliance_allowed(n bm.notification_inbox) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT EXISTS (SELECT 1 FROM bm.tenant_memberships m WHERE m.tenant_id = n.tenant_id AND m.id = n.recipient_id AND m.status = 'active'
      AND (m.role IN ('primary_owner', 'partner') OR (m.role = 'manager' AND bm.manager_runs_store(n.tenant_id, m.id, n.location_id, 'operations'))))
    AND (EXISTS (SELECT 1 FROM bm.tank_leak_tests x WHERE n.target_type = 'tank_leak_test' AND x.tenant_id = n.tenant_id AND x.id = n.target_id AND x.location_id = n.location_id)
      OR EXISTS (SELECT 1 FROM bm.tank_compliance_months x WHERE n.target_type = 'tank_compliance_month' AND x.tenant_id = n.tenant_id AND x.id = n.target_id
        AND x.location_id = n.location_id))
$$;
ALTER FUNCTION bm.notification_allowed(bm.notification_inbox) RENAME TO notification_allowed_before_tank_compliance;
CREATE FUNCTION bm.notification_allowed(n bm.notification_inbox) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF n.kind <> 'tank_compliance' THEN RETURN bm.notification_allowed_before_tank_compliance(n); END IF;
  RETURN bm.tank_compliance_allowed(n);
END $$;
ALTER FUNCTION bm.notification_visible(bm.notification_inbox) RENAME TO notification_visible_before_tank_compliance;
CREATE FUNCTION bm.notification_visible(n bm.notification_inbox) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF n.kind <> 'tank_compliance' THEN RETURN bm.notification_visible_before_tank_compliance(n); END IF;
  RETURN bm.tank_compliance_allowed(n);
END $$;
ALTER FUNCTION bm.notification_done(bm.notification_inbox) RENAME TO notification_done_before_tank_compliance;
CREATE FUNCTION bm.notification_done(n bm.notification_inbox) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF n.kind <> 'tank_compliance' THEN RETURN bm.notification_done_before_tank_compliance(n); END IF;
  -- Done once the month it belongs to is decided as passed (a retest can still pass a month that is not over).
  RETURN EXISTS (SELECT 1 FROM bm.tank_compliance_months x WHERE x.tenant_id = n.tenant_id AND x.location_id = n.location_id AND x.status = 'passed'
    AND x.month = COALESCE(
      (SELECT x2.month FROM bm.tank_compliance_months x2 WHERE n.target_type = 'tank_compliance_month' AND x2.tenant_id = n.tenant_id AND x2.id = n.target_id),
      (SELECT date_trunc('month', t.started_at AT TIME ZONE l.timezone)::date FROM bm.tank_leak_tests t JOIN bm.locations l ON l.tenant_id = t.tenant_id AND l.id = t.location_id
        WHERE n.target_type = 'tank_leak_test' AND t.tenant_id = n.tenant_id AND t.id = n.target_id)));
END $$;
ALTER FUNCTION bm.notification_action_kinds() RENAME TO notification_action_kinds_before_tank_compliance;
CREATE FUNCTION bm.notification_action_kinds() RETURNS text[] LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT bm.notification_action_kinds_before_tank_compliance() || ARRAY['tank_compliance']
$$;
ALTER FUNCTION bm.notification_project(bm.notification_inbox) RENAME TO notification_project_before_tank_compliance;
CREATE FUNCTION bm.notification_project(n bm.notification_inbox) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE loc_name text; tz text; title text; line text; details jsonb := '[]'::jsonb; t bm.tank_leak_tests%ROWTYPE; mo bm.tank_compliance_months%ROWTYPE;
BEGIN
  IF n.kind <> 'tank_compliance' THEN RETURN bm.notification_project_before_tank_compliance(n); END IF;
  SELECT x.name, x.timezone INTO loc_name, tz FROM bm.locations x WHERE x.tenant_id = n.tenant_id AND x.id = n.location_id;
  IF n.target_type = 'tank_leak_test' THEN
    SELECT * INTO t FROM bm.tank_leak_tests WHERE tenant_id = n.tenant_id AND id = n.target_id;
    title := 'Tank leak test failed';
    line := concat_ws(' · ', loc_name, 'Tank ' || t.tank::text, COALESCE(t.detail, 'Leak test failed'));
    details := jsonb_build_array(jsonb_build_object('label', 'Tank', 'value', 'Tank ' || t.tank::text),
      jsonb_build_object('label', 'Test', 'value', COALESCE(t.detail, upper(t.method) || ' leak test')),
      jsonb_build_object('label', 'When', 'value', to_char(t.started_at AT TIME ZONE tz, 'Mon DD, YYYY')));
  ELSE
    SELECT * INTO mo FROM bm.tank_compliance_months WHERE tenant_id = n.tenant_id AND id = n.target_id;
    title := CASE mo.status WHEN 'failed' THEN 'Tank compliance failed' ELSE 'Tank compliance: a test is missing' END;
    line := concat_ws(' · ', loc_name, to_char(mo.month, 'FMMonth YYYY'), CASE mo.status WHEN 'failed' THEN 'Failed' ELSE 'Missing a test' END);
    details := jsonb_build_array(jsonb_build_object('label', 'Month', 'value', to_char(mo.month, 'FMMonth YYYY')),
      jsonb_build_object('label', 'Result', 'value', CASE mo.status WHEN 'failed' THEN 'Failed' WHEN 'missing' THEN 'A tank has no passing test' ELSE 'Passed' END));
  END IF;
  RETURN jsonb_build_object('id', n.id, 'created_at', bm.operations_utc_text(n.created_at), 'kind', n.kind, 'title', title, 'read', n.read,
    'target_id', n.target_id, 'station', loc_name, 'who', 'Tank gauge', 'summary_line', line, 'details', details);
END $$;
ALTER FUNCTION bm.notification_detail(uuid, uuid, boolean) RENAME TO notification_detail_before_tank_compliance;
CREATE FUNCTION bm.notification_detail(sid uuid, notification uuid, read_state boolean DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; n bm.notification_inbox%ROWTYPE;
BEGIN
  SELECT * INTO c FROM bm.notification_context(sid);
  SELECT * INTO n FROM bm.notification_inbox WHERE tenant_id = c.tenant_id AND recipient_id = c.membership_id AND id = notification FOR UPDATE;
  IF NOT FOUND OR NOT bm.notification_visible(n) THEN RAISE EXCEPTION 'Notification unavailable' USING ERRCODE = 'BM404'; END IF;
  IF n.kind <> 'tank_compliance' THEN RETURN bm.notification_detail_before_tank_compliance(sid, notification, read_state); END IF;
  IF read_state IS NOT NULL THEN
    UPDATE bm.notification_inbox SET read = read_state, read_at = CASE WHEN read_state THEN clock_timestamp() END WHERE tenant_id = n.tenant_id AND id = n.id;
    n.read := read_state;
  END IF;
  RETURN bm.notification_project(n) || jsonb_build_object('done', bm.notification_done(n), 'action', true,
    'href', '/fuel-compliance?location=' || n.location_id::text);
END $$;

DO $own$
DECLARE f record;
BEGIN
  FOR f IN SELECT p.oid::regprocedure AS signature FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'bm' AND (p.proname LIKE 'tank_gauge_%' OR p.proname LIKE 'tank_leak_%' OR p.proname LIKE 'tank_compliance_%'
      OR p.proname LIKE 'fuel_auto_%' OR p.proname IN ('register_fuel_product', 'fuel_ledger_save_day', 'notification_allowed', 'notification_visible',
      'notification_done', 'notification_project', 'notification_detail', 'notification_action_kinds')) LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f.signature);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, bm_app, bm_worker', f.signature);
  END LOOP;
END $own$;
GRANT EXECUTE ON FUNCTION bm.tank_gauge_read(uuid, uuid), bm.tank_gauge_create(uuid, uuid, text, text, text, text, jsonb, text, text[]),
  bm.tank_gauge_save(uuid, uuid, uuid, integer, text, text, text, jsonb, text, text[], text), bm.tank_gauge_tanks_save(uuid, uuid, uuid, jsonb),
  bm.tank_gauge_read_now(uuid, uuid, uuid), bm.tank_gauge_pairing_code(uuid, uuid, uuid, text), bm.tank_gauge_remove_device(uuid, uuid, uuid, uuid),
  bm.tank_gauge_secrets_enc(uuid, uuid, uuid), bm.tank_gauge_pair(text, text, text, text, text), bm.tank_gauge_device(text),
  bm.tank_gauge_heartbeat(text, text, jsonb, text), bm.tank_gauge_receive(text, jsonb, text), bm.tank_gauge_live(uuid, uuid),
  bm.tank_gauge_fill_set(uuid, uuid, uuid, boolean), bm.tank_compliance_read(uuid, uuid, integer), bm.fuel_ledger_save_day(uuid, uuid, date, jsonb),
  bm.notification_detail(uuid, uuid, boolean) TO bm_app;
GRANT EXECUTE ON FUNCTION bm.tank_gauge_server_claim(integer), bm.tank_gauge_server_settle(uuid, uuid, uuid, jsonb, text),
  bm.fuel_auto_fill_run(integer), bm.tank_compliance_close_months() TO bm_worker;
REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;

INSERT INTO bm.customer_export_registry(schema_name, table_name, columns, row_scope, actor_column, excluded_fields, reason) VALUES
  ('bm', 'fuel_auto_days', ARRAY['tenant_id','location_id','business_date','connection_id','closed_at','close_source','status','problems','attempts','checked_at']::text[],
    'tenant', NULL, ARRAY[]::text[], 'Business days the fuel table was filled from the tank gauge and register, with what was missing.'),
  ('bm', 'fuel_auto_fills', ARRAY['tenant_id','location_id','business_date','product','field','value','source','filled_at']::text[],
    'tenant', NULL, ARRAY[]::text[], 'Fuel table cells filled from the tank gauge or the register.'),
  ('bm', 'tank_leak_tests', ARRAY['tenant_id','id','connection_id','location_id','tank','started_at','method','test_type','hours','volume','percent','result','source',
    'detail','recorded_at']::text[], 'tenant', NULL, ARRAY[]::text[], 'Every tank leak test (CSLD) the gauge reported.'),
  ('bm', 'tank_compliance_months', ARRAY['tenant_id','id','location_id','month','status','tanks','decided_at']::text[], 'tenant', NULL, ARRAY[]::text[],
    'Monthly tank compliance results.');
UPDATE bm.customer_export_registry SET columns = columns || ARRAY['fill_table','fill_from','fill_set_by']::text[]
 WHERE schema_name = 'bm' AND table_name = 'tank_gauge_connections';
DO $export$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['fuel_auto_days', 'fuel_auto_fills', 'tank_leak_tests', 'tank_compliance_months'] LOOP
    EXECUTE format('GRANT SELECT ON bm.%I TO bm_bootstrap_owner', table_name);
    EXECUTE format('CREATE POLICY customer_export_reader ON bm.%I FOR SELECT TO bm_bootstrap_owner USING(tenant_id=NULLIF(current_setting(''app.customer_export_tenant'',true),'''')::uuid)', table_name);
  END LOOP;
END $export$;
