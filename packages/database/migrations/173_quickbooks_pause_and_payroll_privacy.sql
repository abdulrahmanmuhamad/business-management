-- Containment after the PR #185 audit (owner, 22 Nov 2026; audit findings QB-01, QB-02, QB-04, SEC-08).
--
--   * QuickBooks sending is paused. Neither "Send" nor the worker's automatic send can start, and "The change only"
--     files are not made. The send routine can delete journals it thinks are gone and adopt journals by a weak
--     number, and a change file reverses whatever the last file held, whoever made it. They come back with the
--     rebuilt sending (frozen month, pinned company, safe retries, corrections the accountant approves).
--     Full-month files stay, built only from what the accountant may see.
--     The pause is a row in bm.qb_switches; only a reviewed migration turns it off.
--   * Employee pay stays private from an accountant without the Employee pay switch. Payouts showed every payout,
--     payroll included: names, amounts, receipts, the Summary total, the change list and email, and QuickBooks.
--     Payroll payouts now show only with Employee pay on. A QuickBooks file is not made for a location and month
--     whose payroll payouts he may not see, so an imported file never leaves employee pay out without saying so.
-- Append-only: earlier migrations are untouched.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

-- The switches ---------------------------------------------------------------------------------------------------

CREATE TABLE bm.qb_switches (
  only_row boolean PRIMARY KEY DEFAULT true CHECK (only_row),
  sending_paused boolean NOT NULL,
  reason text NOT NULL CHECK (char_length(reason) BETWEEN 3 AND 500),
  changed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
INSERT INTO bm.qb_switches (sending_paused, reason)
VALUES (true, 'Paused after the PR #185 audit until sending is rebuilt (frozen month, pinned company, safe retries).');
ALTER TABLE bm.qb_switches ENABLE ROW LEVEL SECURITY;
ALTER TABLE bm.qb_switches FORCE ROW LEVEL SECURITY;
-- No function writes this row; a later migration (or a test fixture acting as the executor) does.
CREATE POLICY executor ON bm.qb_switches TO bm_queue_executor USING (true) WITH CHECK (true);
REVOKE ALL ON bm.qb_switches FROM PUBLIC, bm_app, bm_worker;
GRANT SELECT, UPDATE ON bm.qb_switches TO bm_queue_executor;

-- True unless a reviewed migration has turned sending back on.
CREATE FUNCTION bm.qb_sending_paused() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT COALESCE((SELECT s.sending_paused FROM bm.qb_switches s WHERE s.only_row), true)
$$;

-- A payroll payout (any revision of the record was Employee pay).
CREATE FUNCTION bm.acct_is_payroll(t uuid, operation_record uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT EXISTS (SELECT 1 FROM bm.payout_revisions p WHERE p.tenant_id = t AND p.operation_record_id = operation_record AND p.purpose = 'Payroll')
$$;

-- Sending ----------------------------------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION bm.qb_send_begin(t uuid, conn uuid, m date, requested_kind text, actor uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE x record; id uuid;
BEGIN
  IF bm.qb_sending_paused() THEN
    RAISE EXCEPTION 'sending to QuickBooks is paused' USING ERRCODE = 'BM409', CONSTRAINT = 'qb_paused';
  END IF;
  SELECT * INTO x FROM bm.qb_connections c WHERE c.tenant_id = t AND c.id = conn AND c.status = 'active' FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'QuickBooks is not connected' USING ERRCODE = 'BM409', CONSTRAINT = 'qb_not_connected'; END IF;
  IF m IS NULL OR m <> date_trunc('month', m)::date OR requested_kind NOT IN ('month', 'change') THEN RAISE EXCEPTION 'invalid request' USING ERRCODE = 'BM422'; END IF;
  IF statement_timestamp() < bm.month_closes_at(t, x.location_id, m) THEN
    RAISE EXCEPTION 'the month is not over yet' USING ERRCODE = 'BM409', CONSTRAINT = 'qb_month_open';
  END IF;
  IF (bm.month_open_reopening(t, x.location_id, m)).id IS NOT NULL THEN
    RAISE EXCEPTION 'the month is reopened' USING ERRCODE = 'BM409', CONSTRAINT = 'qb_month_reopened';
  END IF;
  IF EXISTS (SELECT 1 FROM bm.qb_sends s WHERE s.tenant_id = t AND s.connection_id = conn AND s.month = m AND s.status = 'sending'
              AND s.started_at > clock_timestamp() - interval '15 minutes') THEN
    RAISE EXCEPTION 'already sending' USING ERRCODE = 'BM409', CONSTRAINT = 'qb_busy';
  END IF;
  INSERT INTO bm.qb_sends (tenant_id, connection_id, location_id, month, kind, by_user) VALUES (t, conn, x.location_id, m, requested_kind, actor)
  RETURNING qb_sends.id INTO id;
  RETURN jsonb_build_object('send_id', id, 'entries', (SELECT COALESCE(jsonb_object_agg(e.doc_key, jsonb_build_object('qb_id', e.qb_id,
      'sync_token', e.sync_token, 'hash', e.hash)), '{}'::jsonb) FROM bm.qb_entries e WHERE e.tenant_id = t AND e.connection_id = conn AND e.month = m));
END $$;

-- Nothing is due while sending is paused.
CREATE OR REPLACE FUNCTION bm.qb_worker_due() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT COALESCE(jsonb_agg(jsonb_build_object('tenant_id', z.tenant_id, 'connection_id', z.id, 'location_id', z.location_id, 'month', z.m,
      'areas', to_jsonb(z.areas)) ORDER BY z.connected_at), '[]'::jsonb)
    FROM (SELECT c.tenant_id, c.id, c.location_id, c.connected_at, a.areas,
                 (SELECT min(g.m::date) FROM generate_series(s.send_from, date_trunc('month', statement_timestamp())::date - 1, interval '1 month') g(m)
                   WHERE bm.month_is_closed(c.tenant_id, c.location_id, g.m::date) AND (bm.month_open_reopening(c.tenant_id, c.location_id, g.m::date)).id IS NULL
                     AND NOT EXISTS (SELECT 1 FROM bm.qb_sends x WHERE x.tenant_id = c.tenant_id AND x.connection_id = c.id AND x.month = g.m::date
                                      AND (x.status IN ('sent', 'sending') OR (x.status = 'failed' AND x.by_user IS NULL AND x.started_at > clock_timestamp() - interval '6 hours')))) m
            FROM bm.qb_connections c
            JOIN bm.qb_locations s ON s.tenant_id = c.tenant_id AND s.location_id = c.location_id AND s.auto_send AND s.send_from IS NOT NULL
            JOIN bm.accountant_access a ON a.tenant_id = c.tenant_id AND a.id = c.access_id AND a.status = 'active'
             AND (a.ends_on IS NULL OR a.ends_on >= bm.accountant_today(a.tenant_id)) AND a.areas && ARRAY['sales', 'fuel', 'payouts']
           WHERE c.status = 'active' AND NOT bm.qb_sending_paused()
             AND EXISTS (SELECT 1 FROM bm.accountant_locations(c.tenant_id, c.access_id) x WHERE x.location_id = c.location_id)) z
   WHERE z.m IS NOT NULL
$$;

-- Files: the earlier file is only read to make "The change only", which is paused.
CREATE OR REPLACE FUNCTION bm.accountant_qb_export(session_id uuid, loc uuid, m date) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record;
BEGIN
  SELECT * INTO c FROM bm.qb_acct(session_id, loc);
  IF bm.qb_sending_paused() THEN
    RAISE EXCEPTION 'change-only files are paused' USING ERRCODE = 'BM409', CONSTRAINT = 'qb_paused';
  END IF;
  RETURN (SELECT jsonb_build_object('entries', e.entries, 'downloaded_at', e.downloaded_at) FROM bm.qb_exports e
           WHERE e.tenant_id = c.tenant_id AND e.location_id = loc AND e.month = m ORDER BY e.downloaded_at DESC LIMIT 1);
END $$;

CREATE OR REPLACE FUNCTION bm.accountant_qb_exported(session_id uuid, loc uuid, m date, requested_kind text, requested_entries jsonb) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record;
BEGIN
  SELECT * INTO c FROM bm.qb_acct(session_id, loc);
  IF m IS NULL OR m <> date_trunc('month', m)::date OR requested_kind NOT IN ('month', 'change') OR jsonb_typeof(requested_entries) <> 'object'
     OR octet_length(requested_entries::text) > 5000000 THEN
    RAISE EXCEPTION 'invalid request' USING ERRCODE = 'BM422';
  END IF;
  IF requested_kind = 'change' AND bm.qb_sending_paused() THEN
    RAISE EXCEPTION 'change-only files are paused' USING ERRCODE = 'BM409', CONSTRAINT = 'qb_paused';
  END IF;
  INSERT INTO bm.qb_exports (tenant_id, access_id, location_id, month, kind, entries) VALUES (c.tenant_id, c.access_id, loc, m, requested_kind, requested_entries);
  PERFORM bm.qb_note(c.tenant_id, c.access_id, 'download', 'QuickBooks file · ' || to_char(m, 'FMMonth YYYY') || ' · ' || c.location_name
          || CASE WHEN requested_kind = 'change' THEN ' · the change' ELSE '' END);
END $$;

-- The page says when sending is paused.
CREATE OR REPLACE FUNCTION bm.accountant_qb(session_id uuid, m date) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record;
BEGIN
  SELECT * INTO c FROM bm.qb_acct(session_id, NULL);
  IF m IS NULL OR m <> date_trunc('month', m)::date THEN RAISE EXCEPTION 'invalid month' USING ERRCODE = 'BM422'; END IF;
  RETURN jsonb_build_object('month', m, 'areas', to_jsonb(c.areas), 'sending_paused', bm.qb_sending_paused(),
    'app', (SELECT jsonb_build_object('environment', a.environment) FROM bm.qb_apps a WHERE a.tenant_id = c.tenant_id),
    'locations', (SELECT COALESCE(jsonb_agg(bm.qb_location_json(c.tenant_id, c.areas, x.location_id, x.location_name, m) ORDER BY x.location_name, x.location_id), '[]'::jsonb)
                    FROM bm.accountant_locations(c.tenant_id, c.access_id) x));
END $$;

-- What goes into QuickBooks: payroll payouts only with Employee pay; payroll_left_out says some were not shown.
CREATE OR REPLACE FUNCTION bm.qb_source(t uuid, areas text[], loc uuid, f date, th date) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE l record; locs uuid[] := ARRAY[loc]; out jsonb; d date; lines jsonb; lot jsonb := '[]'::jsonb; pay_ok boolean := 'pay' = ANY(areas);
BEGIN
  PERFORM bm.acct_period(f, th);
  SELECT x.id, x.name, x.timezone INTO l FROM bm.locations x WHERE x.tenant_id = t AND x.id = loc;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown place' USING ERRCODE = 'BM404'; END IF;
  out := jsonb_build_object('location_id', l.id, 'location', l.name, 'from', f, 'through', th, 'areas', to_jsonb(areas));

  IF 'sales' = ANY(areas) THEN
    out := out || jsonb_build_object('days', (SELECT COALESCE(jsonb_agg(jsonb_build_object('date', x.business_date, 'model', x.model,
        'status', x.status, 'merch', x.merch, 'fuel', CASE WHEN x.model = 'commission' THEN NULL ELSE x.fuel END, 'taxes', x.taxes)
        ORDER BY x.business_date), '[]'::jsonb) FROM bm.acct_days(t, locs, f, th) x));
  END IF;
  IF 'fuel' = ANY(areas) THEN
    out := out || jsonb_build_object(
      'commission', (SELECT COALESCE(jsonb_agg(jsonb_build_object('product', x.product, 'rate_e4', x.rate_e4, 'gallons', x.gallons,
          'cents', x.cents, 'last_day', x.last_day) ORDER BY x.product, x.first_day), '[]'::jsonb) FROM bm.acct_commission(t, locs, f, th) x),
      'deliveries', (SELECT COALESCE(jsonb_agg(jsonb_build_object('record_id', x.record_id, 'date', x.business_date, 'cost', x.cost,
          'supplier', x.supplier, 'invoice_number', x.invoice_number, 'total_cents', x.total_cents, 'fuel_cents', x.fuel_cents,
          'tax_cents', x.tax_cents) ORDER BY x.business_date, x.record_id), '[]'::jsonb) FROM bm.acct_deliveries(t, locs, f, th) x));
  END IF;
  IF 'payouts' = ANY(areas) THEN
    out := out || jsonb_build_object(
      'payouts', (SELECT COALESCE(jsonb_agg(jsonb_build_object('record_id', x.record_id, 'date', x.business_date, 'purpose', x.purpose,
          'method', x.method, 'cents', x.cents, 'vendor_id', x.vendor_id, 'vendor_name', x.vendor_name, 'other_name', x.other_name,
          'invoice_number', x.invoice_number, 'check_number', x.check_number, 'payee', x.payee, 'note', x.note)
          ORDER BY x.business_date, x.saved_at, x.record_id), '[]'::jsonb) FROM bm.acct_payouts(t, locs, f, th) x
          WHERE pay_ok OR x.purpose <> 'Payroll'),
      'payroll_left_out', NOT pay_ok AND EXISTS (SELECT 1 FROM bm.acct_payouts(t, locs, f, th) x WHERE x.purpose = 'Payroll'),
      'vendors', (SELECT COALESCE(jsonb_agg(jsonb_build_object('id', v.id, 'name', v.name) ORDER BY lower(v.name), v.id), '[]'::jsonb)
          FROM bm.permanent_vendors v WHERE v.tenant_id = t
           AND EXISTS (SELECT 1 FROM bm.permanent_vendor_locations pl WHERE pl.tenant_id = t AND pl.vendor_id = v.id AND pl.location_id = loc)));
  END IF;
  IF 'lottery_ebt' = ANY(areas) THEN
    FOR d IN SELECT y.business_date FROM bm.lottery_days y WHERE y.tenant_id = t AND y.location_id = loc AND y.business_date BETWEEN f AND th
              ORDER BY y.business_date LOOP
      lines := bm.lot_lines(t, loc, d);
      lot := lot || jsonb_build_array(jsonb_build_object('date', d, 'lotto', (lines#>>'{lotto,actual}')::bigint,
        'scratch', (lines#>>'{scratch,actual}')::bigint, 'paid', (lines#>>'{payout,actual}')::bigint));
    END LOOP;
    out := out || jsonb_build_object('lottery', lot);
  END IF;
  IF 'cash' = ANY(areas) THEN
    out := out || jsonb_build_object('tills', (SELECT COALESCE(jsonb_agg(jsonb_build_object('date', q.business_date, 'cents', q.cents) ORDER BY q.business_date), '[]'::jsonb)
      FROM (SELECT x.business_date, sum((COALESCE(x.fixed_values, x.read_values)->>'short_over')::bigint)::bigint cents FROM bm.pos_docs x
             WHERE x.tenant_id = t AND x.location_id = loc AND x.kind = 'till' AND x.is_current AND x.review IN ('saved', 'fixed')
               AND x.business_date BETWEEN f AND th GROUP BY 1
            HAVING COALESCE(sum((COALESCE(x.fixed_values, x.read_values)->>'short_over')::bigint), 0) <> 0) q));
  END IF;
  RETURN out;
END $$;

-- Accountant pages ---------------------------------------------------------------------------------------------------

-- Summary: the Employee pay total and payroll payouts only with Employee pay on.
CREATE OR REPLACE FUNCTION bm.accountant_summary(session_id uuid, place text, f date, th date) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; locs uuid[]; places jsonb; per jsonb; month_info jsonb := NULL; one_month boolean; pay_ok boolean;
BEGIN
  SELECT * INTO c FROM bm.acct_ctx(session_id, NULL);
  PERFORM bm.acct_period(f, th);
  pay_ok := 'pay' = ANY(c.areas);
  SELECT array_agg(p.location_id), jsonb_agg(jsonb_build_object('id', p.location_id, 'name', p.location_name, 'llc', p.legal_entity_name))
    INTO locs, places FROM bm.acct_places(c.tenant_id, c.access_id, place) p;

  SELECT jsonb_object_agg(l.id, jsonb_strip_nulls(jsonb_build_object(
    'models', (SELECT to_jsonb(array_agg(DISTINCT d.model)) FROM bm.acct_days(c.tenant_id, ARRAY[l.id], f, th) d),
    'sales', CASE WHEN 'sales' = ANY(c.areas) THEN (
       SELECT jsonb_build_object('inside', COALESCE(sum(d.merch), 0),
         'gas', COALESCE(sum(d.fuel) FILTER (WHERE d.model = 'buy_sell'), 0),
         'taxes', COALESCE(sum(d.taxes), 0),
         'commission', (SELECT COALESCE(sum(k.cents), 0) FROM bm.acct_commission(c.tenant_id, ARRAY[l.id], f, th) k),
         'counted', count(*) FILTER (WHERE d.status = 'counted'),
         'incomplete', count(*) FILTER (WHERE d.status IN ('missing', 'waiting')),
         'missing_days', COALESCE(jsonb_agg(d.business_date ORDER BY d.business_date) FILTER (WHERE d.status IN ('missing', 'waiting')), '[]'))
         FROM bm.acct_days(c.tenant_id, ARRAY[l.id], f, th) d) END,
    'gallons', CASE WHEN 'fuel' = ANY(c.areas) THEN (
       SELECT COALESCE(jsonb_object_agg(g.product, g.gallons), '{}') FROM bm.acct_gallons(c.tenant_id, ARRAY[l.id], f, th) g) END,
    'fuel', CASE WHEN 'fuel' = ANY(c.areas) THEN (
       SELECT jsonb_build_object('bought', COALESCE(sum(x.total_cents), 0), 'fuel', COALESCE(sum(x.fuel_cents), 0), 'taxes', COALESCE(sum(x.tax_cents), 0),
         'deliveries', count(*) FILTER (WHERE x.cost <> 'none'), 'missing', count(*) FILTER (WHERE x.cost = 'missing'))
         FROM bm.acct_deliveries(c.tenant_id, ARRAY[l.id], f, th) x) END,
    'payouts', CASE WHEN 'payouts' = ANY(c.areas) THEN (
       SELECT jsonb_build_object('vendors', COALESCE(sum(p.cents) FILTER (WHERE p.purpose = 'Vendor'), 0),
         'pay', CASE WHEN pay_ok THEN COALESCE(sum(p.cents) FILTER (WHERE p.purpose = 'Payroll'), 0) END,
         'owner', COALESCE(sum(p.cents) FILTER (WHERE p.purpose = 'Owner Expense'), 0), 'count', count(*))
         FROM bm.acct_payouts(c.tenant_id, ARRAY[l.id], f, th) p WHERE pay_ok OR p.purpose <> 'Payroll') END,
    'ebt', CASE WHEN 'lottery_ebt' = ANY(c.areas) THEN (
       SELECT COALESCE(sum(e.amount_cents), 0) FROM bm.ebt_entries e
        WHERE e.tenant_id = c.tenant_id AND e.location_id = l.id AND e.status = 'active' AND e.business_date BETWEEN f AND th) END,
    'cash', CASE WHEN 'cash' = ANY(c.areas) THEN jsonb_build_object(
       'safe_drops', (SELECT COALESCE(sum(s.amount_minor_units), 0) FROM bm.operation_records h
          JOIN bm.safe_drop_revisions s ON s.tenant_id = h.tenant_id AND s.operation_revision_id = h.current_revision_id
          JOIN bm.business_days d ON d.tenant_id = s.tenant_id AND d.id = s.business_day_id
         WHERE h.tenant_id = c.tenant_id AND h.location_id = l.id AND h.kind = 'safe_drop' AND h.current_state = 'active'
           AND d.business_date BETWEEN f AND th),
       'pnc_drops', (SELECT COALESCE(sum(s.amount_minor_units), 0) FROM bm.operation_records h
          JOIN bm.safe_drop_revisions s ON s.tenant_id = h.tenant_id AND s.operation_revision_id = h.current_revision_id
          JOIN bm.business_days d ON d.tenant_id = s.tenant_id AND d.id = s.business_day_id
         WHERE h.tenant_id = c.tenant_id AND h.location_id = l.id AND h.kind = 'safe_drop' AND h.current_state = 'active'
           AND s.category = 'PNC Safe' AND d.business_date BETWEEN f AND th),
       'short_over', (SELECT COALESCE(sum((COALESCE(x.fixed_values, x.read_values)->>'short_over')::bigint), 0) FROM bm.pos_docs x
         WHERE x.tenant_id = c.tenant_id AND x.location_id = l.id AND x.kind = 'till' AND x.is_current AND x.review IN ('saved', 'fixed')
           AND x.business_date BETWEEN f AND th),
       'transfers', (SELECT COALESCE(sum(CASE WHEN m.to_location = l.id THEN m.cents ELSE -m.cents END), 0) FROM bm.cash_movements m
         WHERE m.tenant_id = c.tenant_id AND m.kind = 'transfer' AND m.state = 'active' AND m.to_location IS DISTINCT FROM m.from_location
           AND (m.from_location = l.id OR m.to_location = l.id) AND m.occurred_on BETWEEN f AND th)) END)))
    INTO per FROM bm.locations l WHERE l.tenant_id = c.tenant_id AND l.id = ANY(locs);

  -- The month's status, when the period is one calendar month.
  one_month := f = date_trunc('month', f)::date AND th = (date_trunc('month', f) + interval '1 month - 1 day')::date;
  IF one_month THEN
    SELECT jsonb_build_object('month', f,
      'closed', bool_and(bm.month_is_closed(c.tenant_id, x, f)),
      'closes_at', max(bm.month_closes_at(c.tenant_id, x, f)),
      'started', EXISTS (SELECT 1 FROM bm.month_close_settings s WHERE s.tenant_id = c.tenant_id AND f >= s.starts_with),
      'downloaded_at', max(bm.acct_last_download(c.tenant_id, c.access_id, x, f)),
      'timezone', (SELECT l.timezone FROM bm.locations l WHERE l.tenant_id = c.tenant_id AND l.id = locs[1]),
      'after_download', (SELECT COALESCE(jsonb_agg(z.item ORDER BY z.at), '[]') FROM (
          SELECT ch.changed_at at, bm.acct_change_json(ch, l.name, l.timezone, false) item
            FROM bm.closed_month_changes ch JOIN bm.locations l ON l.tenant_id = ch.tenant_id AND l.id = ch.location_id
           WHERE ch.tenant_id = c.tenant_id AND ch.location_id = ANY(locs) AND ch.month = f AND ch.area = ANY(c.areas)
             AND ch.changed_at > bm.acct_last_download(c.tenant_id, c.access_id, ch.location_id, f)
           ORDER BY ch.changed_at LIMIT 50) z))
      INTO month_info FROM unnest(locs) x;
  END IF;

  RETURN jsonb_build_object('from', f, 'through', th, 'areas', to_jsonb(c.areas), 'locations', places, 'by_location', COALESCE(per, '{}'), 'month', month_info);
END $$;

-- Payouts: payroll payouts only with Employee pay on (pay_allowed tells the page).
CREATE OR REPLACE FUNCTION bm.accountant_payouts(session_id uuid, place text, f date, th date) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; locs uuid[]; places jsonb; show_photos boolean; pay_ok boolean; year_from date := date_trunc('year', th)::date;
BEGIN
  SELECT * INTO c FROM bm.acct_ctx(session_id, 'payouts');
  PERFORM bm.acct_period(f, th);
  show_photos := 'receipts' = ANY(c.areas);
  pay_ok := 'pay' = ANY(c.areas);
  SELECT array_agg(p.location_id), jsonb_agg(jsonb_build_object('id', p.location_id, 'name', p.location_name, 'llc', p.legal_entity_name))
    INTO locs, places FROM bm.acct_places(c.tenant_id, c.access_id, place) p;
  RETURN jsonb_build_object('from', f, 'through', th, 'locations', places, 'photos_allowed', show_photos, 'pay_allowed', pay_ok, 'year', extract(year FROM th)::integer,
    'items', (SELECT COALESCE(jsonb_agg(jsonb_build_object('record_id', p.record_id, 'location_id', p.location_id, 'date', p.business_date,
        'purpose', p.purpose, 'method', p.method, 'amount_cents', p.cents, 'vendor_id', p.vendor_id,
        'paid_to', CASE p.purpose WHEN 'Vendor' THEN COALESCE(p.vendor_name, p.other_name) WHEN 'Payroll' THEN COALESCE(p.payee, 'Employee') ELSE 'Owner' END,
        'other', p.purpose = 'Vendor' AND p.vendor_id IS NULL,
        'invoice_number', p.invoice_number, 'check_number', p.check_number, 'note', p.note,
        'recorded_by', CASE WHEN p.recorded_by IS NULL THEN NULL ELSE bm.acct_who(c.tenant_id, p.recorded_by) END,
        'photos', CASE WHEN show_photos THEN (SELECT COALESCE(jsonb_agg(e.evidence_id ORDER BY e.linked_at, e.evidence_id), '[]')
            FROM bm.operation_revision_evidence e WHERE e.tenant_id = c.tenant_id AND e.operation_revision_id = p.revision_id) ELSE '[]'::jsonb END,
        'change', (SELECT bm.acct_change_json(ch, '', l.timezone, true) FROM bm.closed_month_changes ch JOIN bm.locations l ON l.tenant_id = ch.tenant_id AND l.id = ch.location_id
            WHERE ch.tenant_id = c.tenant_id AND ch.location_id = p.location_id AND ch.record_type = 'operation_record_revisions'
              AND (COALESCE(ch.after, ch.before)->>'operation_record_id')::uuid = p.record_id
            ORDER BY ch.changed_at DESC LIMIT 1))
        ORDER BY p.business_date DESC, p.saved_at DESC, p.record_id), '[]')
      FROM bm.acct_payouts(c.tenant_id, locs, f, th) p WHERE pay_ok OR p.purpose <> 'Payroll'),
    'vendors_year', (SELECT COALESCE(jsonb_agg(jsonb_build_object('name', v.name, 'other', v.other, 'cents', v.cents, 'payouts', v.n)
        ORDER BY v.other, lower(v.name)), '[]') FROM (
      SELECT COALESCE(p.vendor_name, p.other_name) name, p.vendor_id IS NULL other, sum(p.cents) cents, count(*) n
        FROM bm.acct_payouts(c.tenant_id, locs, year_from, th) p WHERE p.purpose = 'Vendor'
       GROUP BY p.vendor_id, COALESCE(p.vendor_name, p.other_name), CASE WHEN p.vendor_id IS NULL THEN lower(btrim(p.other_name)) END) v));
END $$;

-- A payout's receipt photo: a payroll payout's only with Employee pay on.
CREATE OR REPLACE FUNCTION bm.accountant_photo(session_id uuid, evidence uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; ok boolean; o record;
BEGIN
  SELECT * INTO c FROM bm.acct_ctx(session_id, 'receipts');
  ok := ('payouts' = ANY(c.areas) AND EXISTS (
          SELECT 1 FROM bm.operation_revision_evidence e
            JOIN bm.operation_records h ON h.tenant_id = e.tenant_id AND h.current_revision_id = e.operation_revision_id AND h.kind = 'payout'
            JOIN bm.accountant_locations(c.tenant_id, c.access_id) l ON l.location_id = h.location_id
           WHERE e.tenant_id = c.tenant_id AND e.evidence_id = evidence
             AND ('pay' = ANY(c.areas) OR NOT bm.acct_is_payroll(c.tenant_id, h.id))))
     OR ('fuel' = ANY(c.areas) AND EXISTS (
          SELECT 1 FROM bm.fuel_ledger_delivery_photos p JOIN bm.accountant_locations(c.tenant_id, c.access_id) l ON l.location_id = p.location_id
           WHERE p.tenant_id = c.tenant_id AND p.evidence_id = evidence AND p.status = 'active'));
  IF NOT ok THEN RETURN NULL; END IF;
  SELECT x.id, x.status, x.location_id, v.object_version, v.original_filename, v.media_type, v.byte_size, v.checksum_sha256,
         v.storage_provider, v.storage_key, v.provider_object_version INTO o
    FROM bm.evidence_objects x
    LEFT JOIN bm.evidence_object_versions v ON v.tenant_id = x.tenant_id AND v.evidence_id = x.id AND v.object_version = x.current_object_version
   WHERE x.tenant_id = c.tenant_id AND x.id = evidence;
  IF NOT FOUND THEN RETURN NULL; END IF;
  RETURN jsonb_build_object('tenant_id', c.tenant_id, 'id', o.id, 'status', o.status, 'object_version', o.object_version,
    'filename', o.original_filename, 'media_type', o.media_type, 'byte_size', o.byte_size::text, 'sha256', o.checksum_sha256,
    'storage_provider', o.storage_provider, 'storage_key', o.storage_key, 'provider_object_version', o.provider_object_version);
END $$;

-- Closed-month changes: a payroll payout's change belongs to Employee pay, not Payouts --------------------------------
-- Every reader (Changes page, badge, Summary, QuickBooks "changed after", the accountant email) filters by area, so
-- filing the change under 'pay' keeps it from an accountant without Employee pay. The change row is written before
-- the payout's detail row on a new revision, so both orders are covered.

CREATE FUNCTION bm.closed_change_payroll_area() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF NEW.record_type = 'operation_record_revisions' AND NEW.area = 'payouts'
     AND bm.acct_is_payroll(NEW.tenant_id, (COALESCE(NEW.after, NEW.before)->>'operation_record_id')::uuid) THEN
    NEW.area := 'pay';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER payroll_area BEFORE INSERT ON bm.closed_month_changes FOR EACH ROW EXECUTE FUNCTION bm.closed_change_payroll_area();

CREATE FUNCTION bm.payout_payroll_area() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  UPDATE bm.closed_month_changes x SET area = 'pay'
   WHERE x.tenant_id = NEW.tenant_id AND x.record_type = 'operation_record_revisions' AND x.area = 'payouts'
     AND (COALESCE(x.after, x.before)->>'operation_record_id')::uuid = NEW.operation_record_id;
  RETURN NULL;
END $$;
CREATE TRIGGER payroll_area AFTER INSERT ON bm.payout_revisions FOR EACH ROW WHEN (NEW.purpose = 'Payroll')
  EXECUTE FUNCTION bm.payout_payroll_area();

-- Changes already written.
UPDATE bm.closed_month_changes x SET area = 'pay'
 WHERE x.record_type = 'operation_record_revisions' AND x.area = 'payouts'
   AND bm.acct_is_payroll(x.tenant_id, (COALESCE(x.after, x.before)->>'operation_record_id')::uuid);

DO $own$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY['bm.qb_sending_paused()', 'bm.acct_is_payroll(uuid,uuid)', 'bm.closed_change_payroll_area()', 'bm.payout_payroll_area()'] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, bm_app, bm_worker', f);
  END LOOP;
END $own$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
