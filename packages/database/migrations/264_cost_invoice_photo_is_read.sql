-- Cost invoice photos from the Fuel page (owner, 12 Dec 2026).
--
-- The owner or a manager can now add the supplier's cost invoice photo straight from the Fuel page (the delivery's
-- popup), as well as on the delivery invoice page. A cost invoice photo always asks the reader to read the invoice:
--  * while the cost is missing (as before), the reading fills the lines;
--  * after the cost was saved, the reading is kept beside the saved lines ("Read ..." under a cell that differs) and
--    never overwrites them (bm.fuel_invoice_read_settle);
--  * a delivery at a buy-and-sell station that has no invoice record yet (for example recorded before the invoice
--    page existed) gets one, so it can be read and its cost added.
-- Delivery photos keep their old rule: they start a reading only while the cost is missing.
CREATE OR REPLACE FUNCTION bm.fuel_ledger_add_photo(session_id uuid, loc uuid, delivery uuid, photo uuid, photo_kind text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE result jsonb; record uuid; ctx record; day date;
BEGIN
  IF photo_kind IS NULL OR photo_kind NOT IN ('delivery', 'cost') THEN RAISE EXCEPTION 'invalid photo' USING ERRCODE = 'BM422'; END IF;
  result := bm.fuel_ledger_add_photo(session_id, loc, delivery, photo);
  record := (result->>'record_id')::uuid;
  IF photo_kind = 'cost' THEN
    UPDATE bm.fuel_ledger_delivery_photos p SET kind = 'cost' WHERE p.record_id = record AND p.evidence_id = photo AND p.location_id = loc;
    SELECT * INTO ctx FROM bm.fuel_ledger_ctx(session_id, loc, true);
    SELECT min(d.business_date) INTO day FROM bm.fuel_ledger_deliveries d
     WHERE d.tenant_id = ctx.tenant_id AND d.location_id = loc AND d.record_id = record AND d.status = 'active';
    IF day IS NOT NULL AND bm.fuel_model_on(ctx.tenant_id, loc, day) = 'buy_sell' THEN
      INSERT INTO bm.fuel_delivery_invoices (tenant_id, location_id, record_id, business_date, read_state, read_requested_at, created_by, updated_by)
      VALUES (ctx.tenant_id, loc, record, day, 'reading', clock_timestamp(), ctx.actor_id, ctx.actor_id)
      ON CONFLICT (tenant_id, record_id) DO UPDATE SET read_state = 'reading', read_attempts = 0, read_requested_at = clock_timestamp(),
        lease_token = NULL, lease_until = NULL;
    END IF;
  END IF;
  RETURN result;
END $$;
