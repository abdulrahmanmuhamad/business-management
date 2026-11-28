-- Bounded fuel read for Home and the sales chart (audit PERF-HISTORY-01, plan R18).
--
--   Home and the chart called bm.fuel_ledger_read, which returns every day, delivery, typed-over cell and invoice photo
--   since the tank started, on every load. The ledger chain only looks one day back (A opening = the previous day's
--   closing), so a read that starts the day before the first month a caller needs gives the same results for that
--   month and every later day. bm.fuel_ledger_summary returns the same shape from from_date through through_date:
--     - days and deliveries from from_date (plus the deliveries of the last delivery day before it, for "last delivery");
--     - the monthly explanations of those months; no photos and no typed-over cells (never shown there);
--     - the same permission check as the full read.
--   The Fuel page keeps the full read.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE FUNCTION bm.fuel_ledger_summary(session_id uuid, loc uuid, from_date date, through_date date) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; s record; caps jsonb; last_before date;
BEGIN
  IF through_date IS NULL OR from_date IS NULL OR from_date > through_date THEN RAISE EXCEPTION 'Fuel dates required' USING ERRCODE = 'BM422'; END IF;
  SELECT * INTO ctx FROM bm.fuel_ledger_ctx(session_id, loc, false);
  SELECT * INTO s FROM bm.fuel_ledger_settings x WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc;
  IF FOUND THEN
    caps := jsonb_build_object('regular', s.regular_capacity, 'premium', s.premium_capacity, 'diesel', s.diesel_capacity, 'mid', s.mid_capacity);
  ELSE
    -- The same first-use sizes as the full read: the older Regular / Premium tanks.
    SELECT jsonb_build_object(
      'regular', (SELECT round(c.capacity_gallons)::integer FROM bm.fuel_grades g JOIN bm.fuel_tanks ft ON ft.tenant_id = g.tenant_id AND ft.grade_id = g.id
                    JOIN bm.fuel_tank_capacity c ON c.tenant_id = ft.tenant_id AND c.tank_id = ft.id
                   WHERE g.tenant_id = ctx.tenant_id AND g.location_id = loc AND g.default_kind = 'Regular' LIMIT 1),
      'premium', (SELECT round(c.capacity_gallons)::integer FROM bm.fuel_grades g JOIN bm.fuel_tanks ft ON ft.tenant_id = g.tenant_id AND ft.grade_id = g.id
                    JOIN bm.fuel_tank_capacity c ON c.tenant_id = ft.tenant_id AND c.tank_id = ft.id
                   WHERE g.tenant_id = ctx.tenant_id AND g.location_id = loc AND g.default_kind = 'Premium' LIMIT 1),
      'diesel', NULL, 'mid', NULL) INTO caps;
  END IF;
  SELECT max(x.business_date) INTO last_before FROM bm.fuel_ledger_deliveries x
   WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.status = 'active' AND x.business_date < from_date;
  RETURN jsonb_build_object(
    'facility', (SELECT l.name FROM bm.locations l WHERE l.tenant_id = ctx.tenant_id AND l.id = loc),
    'today', ctx.today, 'can_enter', false, 'can_manage', false, 'role', ctx.membership_role,
    'settings', jsonb_build_object('version', COALESCE(s.version, 0), 'diesel_enabled', COALESCE(s.diesel_enabled, false),
      'mid_mode', COALESCE(s.mid_mode, 'none'), 'capacities', caps),
    'tank_products', to_jsonb(bm.fuel_ledger_tank_products(ctx.tenant_id, loc)),
    'sold_products', to_jsonb(bm.fuel_ledger_sold_products(ctx.tenant_id, loc)),
    'starts', COALESCE((SELECT jsonb_agg(jsonb_build_object('product', x.product, 'start_date', x.start_date, 'opening', x.opening) ORDER BY x.product)
      FROM bm.fuel_ledger_starts x WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc), '[]'::jsonb),
    'days', COALESCE((SELECT jsonb_agg(jsonb_build_object('business_date', x.business_date, 'product', x.product, 'sold', x.sold,
        'closing', x.closing, 'water', x.water, 'opening_override', x.opening_override, 'delivered_override', x.delivered_override,
        'sold_override', x.sold_override, 'version', x.version, 'updated_by', '', 'updated_at', bm.operations_utc_text(x.updated_at))
        ORDER BY x.business_date, x.product)
      FROM bm.fuel_ledger_days x
     WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.business_date BETWEEN from_date AND through_date), '[]'::jsonb),
    'deliveries', COALESCE((SELECT jsonb_agg(jsonb_build_object('id', x.id, 'business_date', x.business_date, 'product', x.product,
        'gross', x.gross, 'net', x.net, 'record_id', x.record_id, 'version', x.version, 'created_by', '', 'created_at', bm.operations_utc_text(x.created_at))
        ORDER BY x.business_date, x.created_at, x.id)
      FROM bm.fuel_ledger_deliveries x
     WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.status = 'active'
       AND ((x.business_date BETWEEN from_date AND through_date) OR x.business_date = last_before)), '[]'::jsonb),
    'photos', '[]'::jsonb, 'edits', '[]'::jsonb,
    'months', COALESCE((SELECT jsonb_agg(jsonb_build_object('id', x.id, 'month', x.month, 'product', x.product, 'explanation', x.explanation,
        'version', x.version) ORDER BY x.month, x.product)
      FROM bm.fuel_ledger_months x WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.month >= date_trunc('month', from_date)::date
        AND x.month <= through_date), '[]'::jsonb));
END $function$;
ALTER FUNCTION bm.fuel_ledger_summary(uuid, uuid, date, date) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.fuel_ledger_summary(uuid, uuid, date, date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bm.fuel_ledger_summary(uuid, uuid, date, date) TO bm_app;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
