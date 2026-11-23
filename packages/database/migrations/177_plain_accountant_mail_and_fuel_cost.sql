-- Station fixes, batch 1 (owner, 22 Nov 2026; post-#190 audit findings SEC-09 and SEC-10).
--
--   * SEC-09. The accountant email no longer carries any record, amount, name or reason. It only says that a closed
--     month changed at a station and asks him to sign in; the details are shown in the app after his access is
--     checked there. Right before the send, bm.accountant_mail_final reads his access again (active, address, the
--     station in his scope) and counts the changes in the areas he may see NOW. No change left in his areas: the
--     email is settled "nothing_to_send". The address used is the one on file at that moment.
--     bm.accountant_mail_recheck stays for the previous worker during the rollback window.
--   * SEC-10. The Fuel page's delivery list showed each invoice's total to anyone who may view the fuel table,
--     while the invoice itself is limited to the owner, partners and managers. The list now returns the costs only
--     to them; everyone else gets an empty list (the page then shows no cost line).
-- Append-only: earlier migrations are untouched.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

-- SEC-09 -------------------------------------------------------------------------------------------------------

-- Just before the send: the current address, station and month, and how many changes he may still see.
-- NULL email = do not send (the row is settled here).
CREATE FUNCTION bm.accountant_mail_final(requested_id uuid, requested_token uuid)
RETURNS TABLE(email text, month text, location text, total integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE q bm.accountant_mail_queue; r bm.month_reopenings; acct record; since timestamptz; n integer; loc_name text;
BEGIN
  IF current_setting('role', true) IS DISTINCT FROM 'bm_worker' THEN RAISE EXCEPTION 'worker only' USING ERRCODE = 'BM403'; END IF;
  SELECT * INTO q FROM bm.accountant_mail_queue m
   WHERE m.id = requested_id AND m.lease_token = requested_token AND m.settled_at IS NULL AND m.lease_until >= clock_timestamp()
   FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT * INTO r FROM bm.month_reopenings x WHERE x.tenant_id = q.tenant_id AND x.id = q.reopening_id;
  SELECT x.areas, x.email INTO acct FROM bm.accountant_mail_target(q.tenant_id, q.access_id, r.location_id) x;
  IF acct.email IS NULL THEN
    UPDATE bm.accountant_mail_queue m SET settled_at = clock_timestamp(), outcome = 'not_authorized', lease_token = NULL, lease_until = NULL
     WHERE m.tenant_id = q.tenant_id AND m.id = q.id;
    RETURN;
  END IF;
  SELECT max(m.sent_through) INTO since FROM bm.accountant_mail_queue m
   WHERE m.tenant_id = q.tenant_id AND m.access_id = q.access_id AND m.reopening_id = q.reopening_id AND m.id <> q.id
     AND m.settled_at IS NOT NULL AND m.outcome IS DISTINCT FROM 'merged' AND m.outcome IS DISTINCT FROM 'not_authorized';
  SELECT count(*)::integer INTO n FROM bm.closed_month_changes x
   WHERE x.tenant_id = q.tenant_id AND x.reopening_id = q.reopening_id AND x.area = ANY(acct.areas)
     AND x.changed_at > COALESCE(since, '-infinity'::timestamptz) AND x.changed_at <= q.sent_through;
  IF n = 0 THEN
    UPDATE bm.accountant_mail_queue m SET settled_at = clock_timestamp(), outcome = 'nothing_to_send', lease_token = NULL, lease_until = NULL
     WHERE m.tenant_id = q.tenant_id AND m.id = q.id;
    RETURN;
  END IF;
  SELECT l.name INTO loc_name FROM bm.locations l WHERE l.tenant_id = q.tenant_id AND l.id = r.location_id;
  RETURN QUERY SELECT acct.email, to_char(r.month, 'FMMonth YYYY'), loc_name, n;
END $$;

-- SEC-10 -------------------------------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION bm.fuel_invoice_list(session_id uuid, loc uuid, from_date date, through_date date) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE ctx record;
BEGIN
  SELECT * INTO ctx FROM bm.fuel_ledger_ctx(session_id, loc, false);
  IF from_date IS NULL OR through_date IS NULL OR through_date < from_date OR through_date - from_date > 400 THEN
    RAISE EXCEPTION 'invalid dates' USING ERRCODE = 'BM422';
  END IF;
  -- Invoice costs are for the owner, partners and managers, the same people who may open the invoice.
  IF NOT ctx.manage THEN RETURN jsonb_build_object('can_manage', false, 'items', '[]'::jsonb); END IF;
  RETURN jsonb_build_object('can_manage', ctx.manage, 'items', (SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'record_id', r.record_id, 'business_date', r.business_date,
      'cost_state', COALESCE(x.cost_state, 'missing'), 'total_cents', x.total_cents, 'read_state', COALESCE(x.read_state, 'none'))
      ORDER BY r.business_date, r.record_id), '[]')
    FROM (SELECT d.record_id, min(d.business_date) business_date FROM bm.fuel_ledger_deliveries d
           WHERE d.tenant_id = ctx.tenant_id AND d.location_id = loc AND d.status = 'active' AND d.record_id IS NOT NULL
             AND d.business_date BETWEEN from_date AND through_date GROUP BY d.record_id) r
    LEFT JOIN bm.fuel_delivery_invoices x ON x.tenant_id = ctx.tenant_id AND x.record_id = r.record_id
   WHERE bm.fuel_model_on(ctx.tenant_id, loc, r.business_date) = 'buy_sell'));
END $$;

-- Ownership and grants -----------------------------------------------------------------------------------------

ALTER FUNCTION bm.accountant_mail_final(uuid,uuid) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.accountant_mail_final(uuid,uuid) FROM PUBLIC, bm_app;
GRANT EXECUTE ON FUNCTION bm.accountant_mail_final(uuid,uuid) TO bm_worker;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
