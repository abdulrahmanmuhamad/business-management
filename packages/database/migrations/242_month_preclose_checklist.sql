-- FX-11 (UX-09): what is still missing in an OPEN month, before it closes, per location.
--
-- bm.month_preclose_checklist(sid, month) answers, for the Months page, every location of the selected business where
-- that month is open (not closed yet, or reopened now):
--   pos.not_sent    business days whose POS day report was never sent      ('missing' in bm.acct_days)
--   pos.waiting     business days whose report was sent but not yet checked ('waiting')
--   pos.later       days not due yet (today and later in the location's business day)
--   pos.in_use      false when the location has never sent a POS day report: its days are shown as not in use, never as
--                   missing (matches the close rule, which counts only 'missing' and 'waiting')
--   fuel.no_cost    fuel deliveries in the month with no invoice cost yet (bm.acct_deliveries cost = 'missing'), each
--                   with its record id so the page can open that invoice
-- plus closes_at and whether the month is reopened. A missing value is listed as missing, never as zero. The rule is the
-- same one bm.month_copy_missing applies when the month closes (migration 194), so what this list shows is exactly what
-- would be flagged "Closed with missing inputs".
--
-- Authorization: bm.month_owner_context (the same people who see Reports -> Months). Read-only; nothing changes on
-- close, closed copies, versions, reopening or audit history. Business dates come from each location's own business
-- day; PNC reporting windows are not used here and are not changed.
-- Grants: EXECUTE to bm_app; owner bm_queue_executor. Bounded: one month, the business's own locations.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE FUNCTION bm.month_preclose_checklist(requested_session_id uuid, requested_month date) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE c record; m date := date_trunc('month', requested_month)::date; last_day date; result jsonb;
BEGIN
  SELECT * INTO c FROM bm.month_owner_context(requested_session_id, false);
  IF NOT FOUND THEN RAISE EXCEPTION 'months are unavailable' USING ERRCODE = 'BM403'; END IF;
  IF requested_month IS NULL OR m < date '2020-01-01' OR m > date_trunc('month', statement_timestamp() AT TIME ZONE 'America/New_York')::date THEN
    RAISE EXCEPTION 'invalid month' USING ERRCODE = 'BM422';
  END IF;
  last_day := (m + interval '1 month - 1 day')::date;
  SELECT jsonb_build_object('month', m, 'locations', COALESCE(jsonb_agg(x.item ORDER BY x.name, x.id), '[]'::jsonb)) INTO result
    FROM (
      SELECT l.id, l.name, jsonb_build_object(
          'location_id', l.id, 'location_name', l.name,
          'closes_at', bm.month_closes_at(c.tenant_id, l.id, m),
          'reopened', (bm.month_open_reopening(c.tenant_id, l.id, m)).id IS NOT NULL,
          'pos', (SELECT jsonb_build_object(
                    'in_use', EXISTS (SELECT 1 FROM bm.pos_docs y WHERE y.tenant_id = c.tenant_id AND y.location_id = l.id AND y.kind = 'day' AND y.is_current),
                    'not_sent', COALESCE(jsonb_agg(d.business_date ORDER BY d.business_date) FILTER (WHERE d.status = 'missing'), '[]'::jsonb),
                    'waiting', COALESCE(jsonb_agg(d.business_date ORDER BY d.business_date) FILTER (WHERE d.status = 'waiting'), '[]'::jsonb),
                    'later', count(*) FILTER (WHERE d.status = 'later'))
                  FROM bm.acct_days(c.tenant_id, ARRAY[l.id], m, last_day) d),
          'fuel', jsonb_build_object('no_cost', (SELECT COALESCE(jsonb_agg(jsonb_build_object('record_id', x.record_id, 'business_date', x.business_date)
                                                      ORDER BY x.business_date, x.record_id), '[]'::jsonb)
                                                   FROM bm.acct_deliveries(c.tenant_id, ARRAY[l.id], m, last_day) x WHERE x.cost = 'missing'))
        ) AS item
        FROM bm.locations l
       WHERE l.tenant_id = c.tenant_id
         AND (NOT bm.month_is_closed(c.tenant_id, l.id, m) OR (bm.month_open_reopening(c.tenant_id, l.id, m)).id IS NOT NULL)
    ) x;
  RETURN result;
END $function$;

ALTER FUNCTION bm.month_preclose_checklist(uuid, date) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.month_preclose_checklist(uuid, date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bm.month_preclose_checklist(uuid, date) TO bm_app;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
