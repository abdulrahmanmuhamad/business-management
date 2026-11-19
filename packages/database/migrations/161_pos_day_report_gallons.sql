-- Fuel gallons from the POS day report (owner, 18 Nov 2026).
--   * The Fuel page's "Gallons sold" boxes are filled from that day's checked day report (saved or fixed by a
--     manager): each grade's gallons added together (several printed names can be one grade), then rounded to whole
--     gallons, .5 or more up. Lines linked to "Not fuel" are left out. Mid-grade goes to the Mid-grade box (A4
--     report); the receipt's Tank Report already splits mid-grade into the tanks, so it has none.
--   * Boxes already filled in are never changed; the page shows the report's number beside a box that differs.
--   * Anyone who works at the store (or owns it) may read these numbers.
-- Append-only: earlier migrations are untouched.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE FUNCTION bm.pos_day_gallons(session_id uuid, loc uuid, d date) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; r bm.pos_docs%ROWTYPE; totals jsonb;
BEGIN
  SELECT * INTO ctx FROM bm.pos_ctx(session_id, loc);
  IF d IS NULL THEN RAISE EXCEPTION 'Invalid date' USING ERRCODE = 'BM422'; END IF;
  SELECT * INTO r FROM bm.pos_docs x WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.kind = 'day'
     AND x.business_date = d AND x.is_current AND x.review IN ('saved', 'fixed');
  IF NOT FOUND THEN RETURN jsonb_build_object('report', false, 'gallons', '{}'::jsonb); END IF;
  SELECT COALESCE(jsonb_object_agg(g.grade, floor(g.total + 0.5)::bigint), '{}'::jsonb) INTO totals FROM (
    SELECT line->>'grade' AS grade, sum((line->>'gallons')::numeric) AS total
      FROM jsonb_array_elements(COALESCE(COALESCE(r.fixed_values, r.read_values)->'grades', '[]'::jsonb)) line
     WHERE line->>'grade' IN ('regular', 'mid', 'premium', 'diesel') AND jsonb_typeof(line->'gallons') = 'string'
     GROUP BY 1) g;
  RETURN jsonb_build_object('report', true, 'doc_id', r.id, 'gallons', totals);
END $function$;

ALTER FUNCTION bm.pos_day_gallons(uuid, uuid, date) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.pos_day_gallons(uuid, uuid, date) FROM PUBLIC, bm_worker;
GRANT EXECUTE ON FUNCTION bm.pos_day_gallons(uuid, uuid, date) TO bm_app;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
