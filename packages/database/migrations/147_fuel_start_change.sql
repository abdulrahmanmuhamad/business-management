-- Fuel: the owner can move the start of the fuel table (owner, 15 Nov 2026).
--  * The owner (or a partner) picks a new start date, earlier or later, and the gallons in each tank at the start of it.
--    Every later opening still comes from the day before's closing.
--  * Days entered before a later start are kept; they only sit outside the table. Moving the start back shows them again.
--  * Every change is in the audit history with the old date and gallons.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE FUNCTION bm.fuel_ledger_change_start(session_id uuid, loc uuid, starts jsonb) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; item jsonb; p text; d date; v integer; old bm.fuel_ledger_starts%ROWTYPE;
BEGIN
  SELECT * INTO ctx FROM bm.fuel_ledger_ctx(session_id, loc, true);
  IF ctx.membership_role NOT IN ('primary_owner', 'partner') THEN
    RAISE EXCEPTION 'Only the owner can change the start' USING ERRCODE = 'BM403', CONSTRAINT = 'fuel_ledger_start_owner';
  END IF;
  IF starts IS NULL OR jsonb_typeof(starts) <> 'array' OR jsonb_array_length(starts) NOT BETWEEN 1 AND 4 THEN
    RAISE EXCEPTION 'invalid starting inventory' USING ERRCODE = 'BM422';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(ctx.tenant_id::text || ':fuel-ledger:' || loc::text, 136));
  FOR item IN SELECT value FROM jsonb_array_elements(starts) LOOP
    p := item->>'product'; d := (item->>'start_date')::date; v := (item->>'opening')::integer;
    IF NOT (p = ANY(bm.fuel_ledger_tank_products(ctx.tenant_id, loc))) OR d IS NULL OR d > ctx.today OR v IS NULL OR v < 0 OR v > 1000000 THEN
      RAISE EXCEPTION 'invalid starting inventory' USING ERRCODE = 'BM422';
    END IF;
    SELECT * INTO old FROM bm.fuel_ledger_starts s WHERE s.tenant_id = ctx.tenant_id AND s.location_id = loc AND s.product = p FOR UPDATE;
    IF NOT FOUND THEN
      INSERT INTO bm.fuel_ledger_starts (tenant_id, location_id, product, start_date, opening, set_by) VALUES (ctx.tenant_id, loc, p, d, v, ctx.actor_id);
    ELSE
      UPDATE bm.fuel_ledger_starts SET start_date = d, opening = v, set_by = ctx.actor_id, set_at = transaction_timestamp()
       WHERE tenant_id = ctx.tenant_id AND location_id = loc AND product = p;
    END IF;
    PERFORM bm.fuel_ledger_audit(ctx.tenant_id, loc, ctx.actor_id, 'start_changed', loc, jsonb_build_object('product', p, 'start_date', d, 'opening', v,
      'old_start_date', old.start_date, 'old_opening', old.opening));
  END LOOP;
  RETURN jsonb_build_object('status', 'saved');
END $function$;

ALTER FUNCTION bm.fuel_ledger_change_start(uuid,uuid,jsonb) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.fuel_ledger_change_start(uuid,uuid,jsonb) FROM PUBLIC, bm_worker;
GRANT EXECUTE ON FUNCTION bm.fuel_ledger_change_start(uuid,uuid,jsonb) TO bm_app;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
