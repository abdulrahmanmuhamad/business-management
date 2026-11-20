-- How each station earns from gas (owner, 19 Nov 2026; claude/ACCOUNTANT-ROLE-DECISIONS-2026-11-19.md, canvas "FuelSetup").
--
--   * Two models per station: "We buy and sell the fuel" (each delivery gets its invoice cost; revenue is gas sales $)
--     or "We earn a commission per gallon" (no delivery cost; revenue each day = gallons sold × commission per grade).
--   * A model change always starts on the 1st of a month. A station with no choice yet buys and sells.
--   * Commission per gallon per grade, each rate from a start date. Days before the start keep the old rate; the
--     history stays.
--   * The owner, a partner or a manager of the station changes it (the Fuel page's manage rule).
--   * Both are dated records, so a closed month locks them like everything else (bm.month_guard): a change that starts
--     in a closed month needs the owner to reopen it.
-- Append-only: earlier migrations are untouched.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE TABLE bm.fuel_earning_models (
  tenant_id uuid NOT NULL, location_id uuid NOT NULL,
  starts_on date NOT NULL CHECK (extract(day FROM starts_on) = 1),
  model text NOT NULL CHECK (model IN ('buy_sell', 'commission')),
  set_by uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  set_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, location_id, starts_on),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id)
);

CREATE TABLE bm.fuel_commission_rates (
  tenant_id uuid NOT NULL, location_id uuid NOT NULL,
  product text NOT NULL CHECK (product IN ('regular', 'premium', 'diesel', 'mid')),
  starts_on date NOT NULL,
  -- Dollars per gallon × 10,000 (4 decimals): $0.0800 is 800.
  rate_e4 integer NOT NULL CHECK (rate_e4 BETWEEN 0 AND 99999),
  set_by uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  set_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, location_id, product, starts_on),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id)
);

DO $tables$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['fuel_earning_models', 'fuel_commission_rates'] LOOP
    EXECUTE format('ALTER TABLE bm.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE bm.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY executor ON bm.%I TO bm_queue_executor USING (true) WITH CHECK (true)', t);
    EXECUTE format('REVOKE ALL ON bm.%I FROM PUBLIC, bm_app, bm_worker', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON bm.%I TO bm_queue_executor', t);
    -- The accountant's pages (functions owned by bm_bootstrap_owner) read them.
    EXECUTE format('CREATE POLICY accountant_reader ON bm.%I FOR SELECT TO bm_bootstrap_owner USING (true)', t);
    EXECUTE format('GRANT SELECT ON bm.%I TO bm_bootstrap_owner', t);
    EXECUTE format('CREATE TRIGGER month_guard BEFORE INSERT OR UPDATE OR DELETE ON bm.%I FOR EACH ROW EXECUTE FUNCTION bm.month_guard(%L, %L, %L, %L)',
                   t, 'col:starts_on', 'location_id', 'set_by', 'fuel');
  END LOOP;
END $tables$;

-- The model on a day, and the commission for a grade on a day (null when none is set).
CREATE FUNCTION bm.fuel_model_on(t uuid, loc uuid, d date) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT COALESCE((SELECT m.model FROM bm.fuel_earning_models m WHERE m.tenant_id = t AND m.location_id = loc AND m.starts_on <= d
                    ORDER BY m.starts_on DESC LIMIT 1), 'buy_sell')
$$;
CREATE FUNCTION bm.fuel_commission_on(t uuid, loc uuid, p text, d date) RETURNS integer
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT r.rate_e4 FROM bm.fuel_commission_rates r WHERE r.tenant_id = t AND r.location_id = loc AND r.product = p AND r.starts_on <= d
   ORDER BY r.starts_on DESC LIMIT 1
$$;

-- Months a model change may start: this month and the next two, and the last 12 months that are not closed.
CREATE FUNCTION bm.fuel_model_months(t uuid, loc uuid, today date) RETURNS date[]
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT COALESCE(array_agg(m ORDER BY m), '{}') FROM (
    SELECT (date_trunc('month', today) + make_interval(months => i))::date m FROM generate_series(-12, 2) i) x
   WHERE NOT bm.month_is_closed(t, loc, m)
$$;

-- Settings → Fuel: the page for one station.
CREATE FUNCTION bm.fuel_earnings_read(session_id uuid, loc uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE ctx record; current_row record;
BEGIN
  SELECT * INTO ctx FROM bm.fuel_ledger_ctx(session_id, loc, false);
  IF NOT ctx.manage THEN RAISE EXCEPTION 'Fuel settings unavailable' USING ERRCODE = 'BM404'; END IF;
  SELECT m.model, m.starts_on INTO current_row FROM bm.fuel_earning_models m
   WHERE m.tenant_id = ctx.tenant_id AND m.location_id = loc AND m.starts_on <= ctx.today ORDER BY m.starts_on DESC LIMIT 1;
  RETURN jsonb_build_object(
    'location_name', (SELECT l.name FROM bm.locations l WHERE l.tenant_id = ctx.tenant_id AND l.id = loc),
    'today', ctx.today,
    'can_manage', bm.fuel_ledger_can(session_id, loc),
    'model', COALESCE(current_row.model, 'buy_sell'),
    'model_since', current_row.starts_on,
    'scheduled', (SELECT COALESCE(jsonb_agg(jsonb_build_object('model', m.model, 'starts_on', m.starts_on) ORDER BY m.starts_on), '[]')
                    FROM bm.fuel_earning_models m WHERE m.tenant_id = ctx.tenant_id AND m.location_id = loc AND m.starts_on > ctx.today),
    'month_options', to_jsonb(bm.fuel_model_months(ctx.tenant_id, loc, ctx.today)),
    -- Grades this station sells, in pump order.
    'products', (SELECT COALESCE(jsonb_agg(p ORDER BY array_position(ARRAY['regular', 'mid', 'premium', 'diesel'], p)), '[]')
                   FROM unnest(bm.fuel_ledger_sold_products(ctx.tenant_id, loc)) p),
    'rates', (SELECT COALESCE(jsonb_agg(jsonb_build_object('product', r.product, 'starts_on', r.starts_on, 'rate_e4', r.rate_e4)
                                        ORDER BY r.product, r.starts_on), '[]')
                FROM bm.fuel_commission_rates r WHERE r.tenant_id = ctx.tenant_id AND r.location_id = loc));
END $$;

-- Save: { "model": "buy_sell"|"commission", "model_starts_on": "YYYY-MM-01"|null,
--         "rates": [{"product", "rate_e4"}], "rates_start_on": "YYYY-MM-DD"|null }
-- Choosing the model already in effect for that month cancels a change planned for it.
CREATE FUNCTION bm.fuel_earnings_save(session_id uuid, loc uuid, body jsonb) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE ctx record; m text; starts date; rates_on date; item jsonb; p text; rate integer; before_model text; sold text[];
BEGIN
  SELECT * INTO ctx FROM bm.fuel_ledger_ctx(session_id, loc, true);
  IF NOT ctx.manage THEN RAISE EXCEPTION 'Fuel settings unavailable' USING ERRCODE = 'BM404'; END IF;
  IF jsonb_typeof(body) <> 'object' OR jsonb_typeof(body->'rates') <> 'array' THEN RAISE EXCEPTION 'invalid fuel setup' USING ERRCODE = 'BM422'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(ctx.tenant_id::text || ':fuel-earnings:' || loc::text, 168));
  m := body->>'model';
  starts := (body->>'model_starts_on')::date;
  IF starts IS NOT NULL THEN
    IF m NOT IN ('buy_sell', 'commission') OR NOT starts = ANY(bm.fuel_model_months(ctx.tenant_id, loc, ctx.today)) THEN
      RAISE EXCEPTION 'A change starts on the 1st of a month that is not closed' USING ERRCODE = 'BM422', CONSTRAINT = 'fuel_model_start';
    END IF;
    before_model := bm.fuel_model_on(ctx.tenant_id, loc, starts - 1);
    IF m = before_model THEN
      -- Same as the month before: nothing changes on that date (a planned change is cancelled).
      UPDATE bm.fuel_earning_models x SET set_by = ctx.actor_id WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.starts_on = starts;
      DELETE FROM bm.fuel_earning_models x WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.starts_on = starts;
    ELSE
      INSERT INTO bm.fuel_earning_models AS x (tenant_id, location_id, starts_on, model, set_by)
      VALUES (ctx.tenant_id, loc, starts, m, ctx.actor_id)
      ON CONFLICT (tenant_id, location_id, starts_on) DO UPDATE SET model = EXCLUDED.model, set_by = EXCLUDED.set_by, set_at = clock_timestamp()
      WHERE x.model IS DISTINCT FROM EXCLUDED.model;
    END IF;
    -- A later change to the same model would no longer change anything.
    UPDATE bm.fuel_earning_models x SET set_by = ctx.actor_id
     WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.starts_on > starts AND x.starts_on > ctx.today
       AND x.model = bm.fuel_model_on(ctx.tenant_id, loc, x.starts_on - 1);
    DELETE FROM bm.fuel_earning_models x
     WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.starts_on > starts AND x.starts_on > ctx.today
       AND x.model = bm.fuel_model_on(ctx.tenant_id, loc, x.starts_on - 1);
    PERFORM bm.fuel_ledger_audit(ctx.tenant_id, loc, ctx.actor_id, 'model_set', loc, jsonb_build_object('model', m, 'starts_on', starts));
  END IF;

  IF jsonb_array_length(body->'rates') > 0 THEN
    rates_on := (body->>'rates_start_on')::date;
    IF rates_on IS NULL OR rates_on < ctx.today - 730 OR rates_on > ctx.today + 366 THEN
      RAISE EXCEPTION 'Pick when the new rates start' USING ERRCODE = 'BM422', CONSTRAINT = 'fuel_rates_start';
    END IF;
    sold := bm.fuel_ledger_sold_products(ctx.tenant_id, loc);
    FOR item IN SELECT * FROM jsonb_array_elements(body->'rates') LOOP
      p := item->>'product';
      IF NOT p = ANY(sold) OR jsonb_typeof(item->'rate_e4') <> 'number' OR (item->>'rate_e4')::numeric <> round((item->>'rate_e4')::numeric)
         OR (item->>'rate_e4')::numeric NOT BETWEEN 0 AND 99999 THEN
        RAISE EXCEPTION 'invalid commission' USING ERRCODE = 'BM422', CONSTRAINT = 'fuel_rate_value';
      END IF;
      rate := (item->>'rate_e4')::integer;
      INSERT INTO bm.fuel_commission_rates AS x (tenant_id, location_id, product, starts_on, rate_e4, set_by)
      VALUES (ctx.tenant_id, loc, p, rates_on, rate, ctx.actor_id)
      ON CONFLICT (tenant_id, location_id, product, starts_on) DO UPDATE SET rate_e4 = EXCLUDED.rate_e4, set_by = EXCLUDED.set_by, set_at = clock_timestamp()
      WHERE x.rate_e4 IS DISTINCT FROM EXCLUDED.rate_e4;
    END LOOP;
    PERFORM bm.fuel_ledger_audit(ctx.tenant_id, loc, ctx.actor_id, 'commission_set', loc,
      jsonb_build_object('starts_on', rates_on, 'rates', body->'rates'));
  END IF;
  RETURN bm.fuel_earnings_read(session_id, loc);
END $$;

-- The accountant's email names these changes too (migration 167's summary, extended).
DO $patch$
DECLARE original text; anchor text;
BEGIN
  original := pg_get_functiondef('bm.closed_change_summary(bm.closed_month_changes)'::regprocedure);
  FOREACH anchor IN ARRAY ARRAY[$a$    WHEN 'cash_movements' THEN$a$, $a$  IF x.record_type = 'fuel_ledger_edits' THEN$a$,
                                $a$(17, 'net', 'Net', 'gallons'))$a$,
                                $a$WHEN 'gallons' THEN bm.closed_change_gallons((b->>k.key)::bigint) ELSE$a$,
                                $a$WHEN 'gallons' THEN bm.closed_change_gallons((a->>k.key)::bigint) ELSE$a$] LOOP
    IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN
      RAISE EXCEPTION 'Unexpected closed_change_summary definition: %', anchor;
    END IF;
  END LOOP;
  original := replace(original, $a$    WHEN 'cash_movements' THEN$a$,
    $r$    WHEN 'fuel_earning_models' THEN 'How we earn from gas · from ' || to_char((r->>'starts_on')::date, 'FMDD Mon YYYY')
    WHEN 'fuel_commission_rates' THEN 'Commission · ' || bm.closed_change_grade(r->>'product') || ' · from ' || to_char((r->>'starts_on')::date, 'FMDD Mon YYYY')
    WHEN 'cash_movements' THEN$r$);
  original := replace(original, $a$  IF x.record_type = 'fuel_ledger_edits' THEN$a$,
    $r$  IF x.record_type = 'fuel_earning_models' THEN
    RETURN jsonb_build_object('label', label,
      'before', CASE b->>'model' WHEN 'commission' THEN 'Commission per gallon' WHEN 'buy_sell' THEN 'Buy and sell' ELSE 'New record' END,
      'after', CASE WHEN x.operation = 'DELETE' THEN 'Removed' WHEN a->>'model' = 'commission' THEN 'Commission per gallon' ELSE 'Buy and sell' END);
  END IF;
  IF x.record_type = 'fuel_ledger_edits' THEN$r$);
  original := replace(original, $a$(17, 'net', 'Net', 'gallons'))$a$, $a$(17, 'net', 'Net', 'gallons'), (18, 'rate_e4', 'Rate', 'rate'))$a$);
  original := replace(original, $a$WHEN 'gallons' THEN bm.closed_change_gallons((b->>k.key)::bigint) ELSE$a$,
    $a$WHEN 'gallons' THEN bm.closed_change_gallons((b->>k.key)::bigint) WHEN 'rate' THEN bm.fuel_rate_text((b->>k.key)::integer) ELSE$a$);
  original := replace(original, $a$WHEN 'gallons' THEN bm.closed_change_gallons((a->>k.key)::bigint) ELSE$a$,
    $a$WHEN 'gallons' THEN bm.closed_change_gallons((a->>k.key)::bigint) WHEN 'rate' THEN bm.fuel_rate_text((a->>k.key)::integer) ELSE$a$);
  CREATE FUNCTION bm.fuel_rate_text(rate_e4 integer) RETURNS text
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS 'SELECT CASE WHEN rate_e4 IS NULL THEN NULL ELSE ''$'' || to_char(rate_e4 / 10000.0, ''FM0.0000'') END';
  EXECUTE original;
END $patch$;

DO $own$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY['bm.fuel_model_on(uuid,uuid,date)', 'bm.fuel_commission_on(uuid,uuid,text,date)',
                           'bm.fuel_model_months(uuid,uuid,date)', 'bm.fuel_rate_text(integer)'] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, bm_app, bm_worker', f);
  END LOOP;
  -- The accountant's pages work out commission revenue with these.
  GRANT EXECUTE ON FUNCTION bm.fuel_model_on(uuid,uuid,date), bm.fuel_commission_on(uuid,uuid,text,date) TO bm_bootstrap_owner;
  FOREACH f IN ARRAY ARRAY['bm.fuel_earnings_read(uuid,uuid)', 'bm.fuel_earnings_save(uuid,uuid,jsonb)'] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, bm_worker', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO bm_app', f);
  END LOOP;
END $own$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
