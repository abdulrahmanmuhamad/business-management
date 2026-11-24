-- Speed, batch 5 (owner, 24 Nov 2026; Codex PERF-01). Measured on staging the same day: the all-stations Home read
-- took 1.7–2.7 s and every page waited on the bell count. Two lighter reads replace heavy ones; nothing shown changes.
--
--   * bm.landing_money_out: Home's "money out" box (today's payouts by cash and check, this month, last month and the
--     three biggest payees this month) in one read. Home used to read the whole vendor directory three times per
--     store, and each read re-checked every store's vendor access. Same authority (bm.vendor_scope) and the same
--     payout rows (bm.vendor_pay_rows), read once per store for last month's first day through the chosen day.
--   * bm.notification_unread: the bell's count without building a page of notices and without the inbox lock
--     that page reads take. Same rule as bm.notification_list: unread, still allowed, counted up to 100.
--   * bm.pos_read_states: while a POS photo is being read, the POS page asks only whether the reading has finished
--     (for at most 20 of the reports it shows) instead of reloading the whole page every 3 seconds. A person gets
--     only reports they sent, or any report if they manage the store; for others the page reloads as before.
-- Append-only: earlier migrations are untouched.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE FUNCTION bm.landing_money_out(session_id uuid, loc uuid, on_day date) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE t uuid; visible uuid[]; month_from date; last_from date; result jsonb;
BEGIN
  IF on_day IS NULL THEN RAISE EXCEPTION 'money out day' USING ERRCODE = 'BM422'; END IF;
  SELECT s.t_id, array_agg(s.loc_id) INTO t, visible FROM bm.vendor_scope(session_id) s GROUP BY s.t_id;
  IF t IS NULL OR NOT loc = ANY (visible) THEN RAISE EXCEPTION 'vendors unavailable' USING ERRCODE = 'BM404'; END IF;
  month_from := date_trunc('month', on_day)::date;
  last_from := (month_from - interval '1 month')::date;
  WITH pay AS MATERIALIZED (SELECT * FROM bm.vendor_pay_rows(t, ARRAY[loc], last_from, on_day)),
  payees AS (
    SELECT v.name, sum(x.cents) AS cents, 0 AS other FROM pay x JOIN bm.permanent_vendors v ON v.tenant_id = t AND v.id = x.vendor_id
     WHERE x.on_date >= month_from GROUP BY v.id, v.name
    UNION ALL
    SELECT min(x.other_name), sum(x.cents), 1 FROM pay x WHERE x.vendor_id IS NULL AND x.on_date >= month_from GROUP BY lower(btrim(x.other_name))
  )
  SELECT jsonb_build_object(
    'today_cents', COALESCE(sum(p.cents) FILTER (WHERE p.on_date = on_day), 0),
    'today_cash_cents', COALESCE(sum(p.cents) FILTER (WHERE p.on_date = on_day AND p.method = 'Cash'), 0),
    'today_check_cents', COALESCE(sum(p.cents) FILTER (WHERE p.on_date = on_day AND p.method = 'Check'), 0),
    'month_cents', COALESCE(sum(p.cents) FILTER (WHERE p.on_date >= month_from), 0),
    'last_month_cents', COALESCE(sum(p.cents) FILTER (WHERE p.on_date < month_from), 0),
    'top', COALESCE((SELECT jsonb_agg(jsonb_build_object('name', y.name, 'cents', y.cents) ORDER BY y.cents DESC, y.other, lower(y.name))
        FROM (SELECT * FROM payees WHERE cents > 0 ORDER BY cents DESC, other, lower(name) LIMIT 3) y), '[]'::jsonb))
    INTO result FROM pay p;
  RETURN result;
END $$;

CREATE FUNCTION bm.notification_unread(sid uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE ctx record; unread integer;
BEGIN
  SELECT * INTO ctx FROM bm.notification_context(sid);
  SELECT count(*) INTO unread FROM (SELECT 1 FROM bm.notification_inbox i WHERE i.tenant_id = ctx.tenant_id AND i.recipient_id = ctx.membership_id
     AND NOT i.read AND bm.notification_allowed(i) LIMIT 100) x;
  RETURN jsonb_build_object('unread_count', unread, 'unread_capped', unread = 100);
END $$;

CREATE FUNCTION bm.pos_read_states(session_id uuid, loc uuid, ids uuid[]) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE ctx record;
BEGIN
  IF ids IS NULL OR cardinality(ids) NOT BETWEEN 1 AND 20 THEN RAISE EXCEPTION 'pos states' USING ERRCODE = 'BM422'; END IF;
  SELECT * INTO ctx FROM bm.pos_ctx(session_id, loc);
  RETURN COALESCE((SELECT jsonb_agg(jsonb_build_object('id', x.id, 'read_state', x.read_state, 'version', x.version) ORDER BY x.id)
    FROM bm.pos_docs x WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.id = ANY (ids)
     AND (ctx.manage OR x.submitted_by = ctx.actor_id)), '[]'::jsonb);
END $$;

DO $own$
BEGIN
  ALTER FUNCTION bm.landing_money_out(uuid, uuid, date) OWNER TO bm_queue_executor;
  REVOKE ALL ON FUNCTION bm.landing_money_out(uuid, uuid, date) FROM PUBLIC, bm_worker;
  GRANT EXECUTE ON FUNCTION bm.landing_money_out(uuid, uuid, date) TO bm_app;
  ALTER FUNCTION bm.notification_unread(uuid) OWNER TO bm_queue_executor;
  REVOKE ALL ON FUNCTION bm.notification_unread(uuid) FROM PUBLIC, bm_worker;
  GRANT EXECUTE ON FUNCTION bm.notification_unread(uuid) TO bm_app;
  ALTER FUNCTION bm.pos_read_states(uuid, uuid, uuid[]) OWNER TO bm_queue_executor;
  REVOKE ALL ON FUNCTION bm.pos_read_states(uuid, uuid, uuid[]) FROM PUBLIC, bm_worker;
  GRANT EXECUTE ON FUNCTION bm.pos_read_states(uuid, uuid, uuid[]) TO bm_app;
END $own$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
