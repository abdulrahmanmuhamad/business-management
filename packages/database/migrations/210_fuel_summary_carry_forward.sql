-- The bounded fuel read keeps each tank's carry-forward (post-#227 audit F04, PERF-HISTORY-01; plan W07).
--
--   When recent closings are missing, Home starts each tank from the last closing entered and adds the deliveries
--   since. bm.fuel_ledger_summary (migration 204) returned only the selected months, so a tank whose last closing was
--   before them showed no level and no low-tank warning (with 28 Nov as today, a 29 Sep closing of 1,000 gal in a
--   10,000 gal tank: 10%, low, from the full read; unknown, not low, from the bounded one).
--   The summary now also returns, per product, the last day with a closing before from_date, and every delivery from
--   the earliest of those days. That is one row per tank plus the deliveries since, whatever the tank's age.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

DO $patch$
DECLARE body text; spec text[]; n integer; specs text[] := ARRAY[
  ['DECLARE ctx record; s record; caps jsonb; last_before date;', 'DECLARE ctx record; s record; caps jsonb; last_before date; carry date;'],
  [E'  SELECT max(x.business_date) INTO last_before FROM bm.fuel_ledger_deliveries x',
   E'  -- Each tank''s last closing before the window, and the earliest of those days (the deliveries since then count).\n'
   || E'  SELECT min(c.day) INTO carry FROM (SELECT max(y.business_date) AS day FROM bm.fuel_ledger_days y\n'
   || E'     WHERE y.tenant_id = ctx.tenant_id AND y.location_id = loc AND y.closing IS NOT NULL AND y.business_date < from_date GROUP BY y.product) c;\n'
   || E'  SELECT max(x.business_date) INTO last_before FROM bm.fuel_ledger_deliveries x'],
  ['AND x.business_date BETWEEN from_date AND through_date), ''[]''::jsonb),',
   'AND (x.business_date BETWEEN from_date AND through_date OR (x.closing IS NOT NULL AND x.business_date = (SELECT max(y.business_date) FROM bm.fuel_ledger_days y '
   || 'WHERE y.tenant_id = x.tenant_id AND y.location_id = x.location_id AND y.product = x.product AND y.closing IS NOT NULL AND y.business_date < from_date)))), ''[]''::jsonb),'],
  ['AND ((x.business_date BETWEEN from_date AND through_date) OR x.business_date = last_before)), ''[]''::jsonb),',
   'AND ((x.business_date BETWEEN COALESCE(LEAST(carry, from_date), from_date) AND through_date) OR x.business_date = last_before)), ''[]''::jsonb),']];
BEGIN
  body := pg_get_functiondef('bm.fuel_ledger_summary(uuid,uuid,date,date)'::regprocedure);
  FOREACH spec SLICE 1 IN ARRAY specs LOOP
    n := (length(body) - length(replace(body, spec[1], ''))) / length(spec[1]);
    IF n <> 1 THEN RAISE EXCEPTION 'Unexpected fuel_ledger_summary definition (% matches): %', n, spec[1]; END IF;
    body := replace(body, spec[1], spec[2]);
  END LOOP;
  EXECUTE body;
  ALTER FUNCTION bm.fuel_ledger_summary(uuid, uuid, date, date) OWNER TO bm_queue_executor;
END $patch$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
