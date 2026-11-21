-- Accountant pages, part 1 (owner, 19-20 Nov 2026; claude/ACCOUNTANT-ROLE-DECISIONS-2026-11-19.md, canvas boards Main, Phone,
-- Payouts, AcctFuel, Changes, Exports).
--
--   * One read function per page: Summary, Sales, Fuel, Payouts, Changes. Each checks the accountant's access, the area
--     switch and the place he picked (all his locations, one LLC or one location), and returns only those areas and
--     locations. Nothing here writes business records.
--   * Sales come from the POS day report, counted only when checked (saved or fixed by a manager). A day with no checked
--     report makes that station's sales incomplete. Gas sales $ only on days the station buys and sells its fuel; on
--     commission days, gallons sold x commission per grade (bm.fuel_model_on, bm.fuel_commission_on) instead.
--   * Gallons sold come from the fuel ledger. Fuel bought comes from the delivery invoices (taxes included); a delivery
--     at a buy-and-sell station without a saved invoice is "cost missing".
--   * Payouts: every active payout, its receipt photos (only with the Receipts switch) and, after a closed month was
--     reopened, what changed. Paid per vendor for the year so far (1099s).
--   * Downloads are noted per location and month (bm.accountant_downloads), so a change made after a download shows as
--     "changed after your download". The accountant marks changes as seen (bm.accountant_change_seen).
--   * Photos: bm.accountant_photo returns a receipt or invoice photo only when it belongs to a place and area he may see.
-- Append-only: earlier migrations are untouched.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE TABLE bm.accountant_downloads (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  access_id uuid NOT NULL,
  file text NOT NULL CHECK (file IN ('month', 'summary', 'sales', 'fuel', 'payouts', 'vendors')),
  location_ids uuid[] NOT NULL CHECK (cardinality(location_ids) BETWEEN 1 AND 200),
  from_date date NOT NULL,
  through_date date NOT NULL CHECK (through_date >= from_date),
  downloaded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, access_id) REFERENCES bm.accountant_access(tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX accountant_downloads_recent ON bm.accountant_downloads (tenant_id, access_id, downloaded_at DESC);

CREATE TABLE bm.accountant_change_seen (
  tenant_id uuid NOT NULL,
  access_id uuid NOT NULL,
  change_id uuid NOT NULL,
  seen_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, access_id, change_id),
  FOREIGN KEY (tenant_id, access_id) REFERENCES bm.accountant_access(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, change_id) REFERENCES bm.closed_month_changes(tenant_id, id) ON DELETE CASCADE
);

DO $tables$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['accountant_downloads', 'accountant_change_seen'] LOOP
    EXECUTE format('ALTER TABLE bm.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE bm.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY executor ON bm.%I TO bm_queue_executor USING (true) WITH CHECK (true)', t);
    EXECUTE format('CREATE POLICY owner_reader ON bm.%I FOR SELECT TO bm_bootstrap_owner USING (true)', t);
    EXECUTE format('REVOKE ALL ON bm.%I FROM PUBLIC, bm_app, bm_worker', t);
    EXECUTE format('GRANT SELECT, INSERT ON bm.%I TO bm_queue_executor', t);
    EXECUTE format('GRANT SELECT ON bm.%I TO bm_bootstrap_owner', t);
  END LOOP;
END $tables$;
GRANT SELECT ON bm.closed_month_changes, bm.month_reopenings, bm.month_close_settings TO bm_queue_executor;
GRANT EXECUTE ON FUNCTION bm.accountant_record(uuid, text, text) TO bm_queue_executor;

-- The signed-in accountant, refused unless the area is switched on for him (NULL area: any page).
CREATE FUNCTION bm.acct_ctx(session_id uuid, area text)
RETURNS TABLE(tenant_id uuid, access_id uuid, areas text[], show_pay_rates boolean)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record;
BEGIN
  SELECT * INTO c FROM bm.accountant_session(session_id);
  IF NOT FOUND OR (area IS NOT NULL AND NOT area = ANY(c.areas)) THEN
    RAISE EXCEPTION 'accountant access is unavailable' USING ERRCODE = 'BM403';
  END IF;
  RETURN QUERY SELECT c.tenant_id, c.access_id, c.areas, c.show_pay_rates;
END $$;

-- The place he picked: 'all', 'llc:<id>' or 'loc:<id>', limited to what he may see.
CREATE FUNCTION bm.acct_places(t uuid, access uuid, place text)
RETURNS TABLE(location_id uuid, location_name text, legal_entity_id uuid, legal_entity_name text, timezone text, today date)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE kind text := split_part(COALESCE(place, ''), ':', 1); wanted uuid;
BEGIN
  IF kind IN ('llc', 'loc') THEN
    BEGIN wanted := split_part(place, ':', 2)::uuid;
    EXCEPTION WHEN invalid_text_representation THEN RAISE EXCEPTION 'unknown place' USING ERRCODE = 'BM404'; END;
  ELSIF kind <> 'all' THEN
    RAISE EXCEPTION 'unknown place' USING ERRCODE = 'BM404';
  END IF;
  RETURN QUERY SELECT a.location_id, a.location_name, a.legal_entity_id, a.legal_entity_name, a.timezone,
                      (statement_timestamp() AT TIME ZONE l.timezone - l.business_day_cutoff)::date
    FROM bm.accountant_locations(t, access) a JOIN bm.locations l ON l.tenant_id = t AND l.id = a.location_id
   WHERE kind = 'all' OR (kind = 'llc' AND a.legal_entity_id = wanted) OR (kind = 'loc' AND a.location_id = wanted)
   ORDER BY a.legal_entity_name, a.location_name, a.location_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown place' USING ERRCODE = 'BM404'; END IF;
END $$;

CREATE FUNCTION bm.acct_period(f date, th date) RETURNS void
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog AS $$
BEGIN
  IF f IS NULL OR th IS NULL OR f > th OR th - f > 400 THEN
    RAISE EXCEPTION 'Pick a period of at most 400 days' USING ERRCODE = 'BM422', CONSTRAINT = 'accountant_period';
  END IF;
END $$;

-- Every day of the period at each location, with its checked POS day report numbers.
--   status: counted (saved or fixed), waiting (sent, not checked yet), missing (no report), later (not over yet),
--   before (the station had not sent any day report yet).
CREATE FUNCTION bm.acct_days(t uuid, locs uuid[], f date, th date)
RETURNS TABLE(location_id uuid, business_date date, model text, status text, merch bigint, fuel bigint, taxes bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT l.id, d.day::date, bm.fuel_model_on(t, l.id, d.day::date),
         CASE WHEN x.review IN ('saved', 'fixed') THEN 'counted'
              WHEN x.id IS NOT NULL THEN 'waiting'
              WHEN d.day::date >= (statement_timestamp() AT TIME ZONE l.timezone - l.business_day_cutoff)::date THEN 'later'
              WHEN first_doc.at IS NULL OR d.day::date < first_doc.at THEN 'before'
              ELSE 'missing' END,
         CASE WHEN x.review IN ('saved', 'fixed') THEN (v.v->>'merch_sales')::bigint END,
         CASE WHEN x.review IN ('saved', 'fixed') THEN (v.v->>'fuel_sales')::bigint END,
         CASE WHEN x.review IN ('saved', 'fixed') THEN (v.v->>'taxes')::bigint END
    FROM bm.locations l
    CROSS JOIN generate_series(f, th, interval '1 day') d(day)
    LEFT JOIN LATERAL (SELECT min(y.business_date) at FROM bm.pos_docs y
                        WHERE y.tenant_id = t AND y.location_id = l.id AND y.kind = 'day' AND y.is_current) first_doc ON true
    LEFT JOIN bm.pos_docs x ON x.tenant_id = t AND x.location_id = l.id AND x.kind = 'day' AND x.is_current AND x.business_date = d.day::date
    LEFT JOIN LATERAL (SELECT COALESCE(x.fixed_values, x.read_values) v) v ON true
   WHERE l.tenant_id = t AND l.id = ANY(locs)
$$;

-- Commission revenue: each day's gallons sold x that day's commission per grade, one line per grade and rate.
CREATE FUNCTION bm.acct_commission(t uuid, locs uuid[], f date, th date)
RETURNS TABLE(location_id uuid, product text, rate_e4 integer, gallons bigint, cents bigint, first_day date, last_day date)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT z.location_id, z.product, z.rate, sum(z.sold)::bigint,
         CASE WHEN z.rate IS NULL THEN NULL ELSE round(sum(z.sold)::numeric * z.rate / 100)::bigint END, min(z.business_date), max(z.business_date)
    FROM (SELECT d.location_id, d.product, d.business_date, COALESCE(d.sold_override, d.sold) sold,
                 bm.fuel_commission_on(t, d.location_id, d.product, d.business_date) rate
            FROM bm.fuel_ledger_days d
           WHERE d.tenant_id = t AND d.location_id = ANY(locs) AND d.business_date BETWEEN f AND th
             AND COALESCE(d.sold_override, d.sold) IS NOT NULL
             AND bm.fuel_model_on(t, d.location_id, d.business_date) = 'commission') z
   GROUP BY z.location_id, z.product, z.rate
$$;

-- Gallons sold per grade from the fuel ledger.
CREATE FUNCTION bm.acct_gallons(t uuid, locs uuid[], f date, th date)
RETURNS TABLE(location_id uuid, product text, gallons bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT d.location_id, d.product, sum(COALESCE(d.sold_override, d.sold))::bigint
    FROM bm.fuel_ledger_days d
   WHERE d.tenant_id = t AND d.location_id = ANY(locs) AND d.business_date BETWEEN f AND th AND COALESCE(d.sold_override, d.sold) IS NOT NULL
   GROUP BY d.location_id, d.product
$$;

-- Each delivery record (one invoice, one or more grades) and its cost. cost: saved, missing, or none (commission day).
CREATE FUNCTION bm.acct_deliveries(t uuid, locs uuid[], f date, th date)
RETURNS TABLE(location_id uuid, record_id uuid, business_date date, cost text, gallons jsonb, supplier text, invoice_number text,
              due_date date, total_cents bigint, fuel_cents bigint, tax_cents bigint, lines jsonb, note text, photos jsonb)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT g.location_id, g.record_id, g.business_date,
         CASE WHEN bm.fuel_model_on(t, g.location_id, g.business_date) = 'commission' THEN 'none'
              WHEN i.cost_state = 'saved' THEN 'saved' ELSE 'missing' END,
         g.gallons, i.supplier, i.invoice_number, i.due_date,
         CASE WHEN i.cost_state = 'saved' THEN i.total_cents END,
         CASE WHEN i.cost_state = 'saved' THEN (SELECT COALESCE(sum((x->>'amount_cents')::bigint), 0) FROM jsonb_array_elements(i.lines) x WHERE x->>'kind' = 'fuel') END,
         CASE WHEN i.cost_state = 'saved' THEN (SELECT COALESCE(sum((x->>'amount_cents')::bigint), 0) FROM jsonb_array_elements(i.lines) x WHERE x->>'kind' = 'tax') END,
         CASE WHEN i.cost_state = 'saved' THEN i.lines END, CASE WHEN i.cost_state = 'saved' THEN i.note END,
         (SELECT COALESCE(jsonb_agg(p.evidence_id ORDER BY p.added_at, p.id), '[]') FROM bm.fuel_ledger_delivery_photos p
           WHERE p.tenant_id = t AND p.record_id = g.record_id AND p.status = 'active')
    FROM (SELECT d.location_id, COALESCE(d.record_id, d.id) record_id, min(d.business_date) business_date,
                 jsonb_object_agg(d.product, d.net) gallons
            FROM (SELECT x.location_id, x.record_id, x.id, x.business_date, x.product, sum(x.net) OVER (PARTITION BY COALESCE(x.record_id, x.id), x.product) net
                    FROM bm.fuel_ledger_deliveries x
                   WHERE x.tenant_id = t AND x.location_id = ANY(locs) AND x.status = 'active' AND x.business_date BETWEEN f AND th) d
           GROUP BY d.location_id, COALESCE(d.record_id, d.id)) g
    LEFT JOIN bm.fuel_delivery_invoices i ON i.tenant_id = t AND i.record_id = g.record_id
$$;

-- A short name for a person: "Ahmed S.".
CREATE FUNCTION bm.acct_short_name(u uuid) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT CASE WHEN array_length(p, 1) > 1 THEN p[1] || ' ' || left(p[array_length(p, 1)], 1) || '.' ELSE COALESCE(p[1], 'Someone') END
    FROM (SELECT regexp_split_to_array(btrim(COALESCE(x.name, '')), '\s+') p FROM bm_auth.users x WHERE x.id = u) n
$$;

-- "Owner", or "Mohamed (manager)".
CREATE FUNCTION bm.acct_who(t uuid, u uuid) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT CASE m.role WHEN 'primary_owner' THEN 'Owner'
                     ELSE split_part(btrim(COALESCE(x.name, 'Someone')), ' ', 1) || ' (' || replace(COALESCE(m.role, 'staff'), '_', ' ') || ')' END
    FROM bm_auth.users x
    LEFT JOIN LATERAL (SELECT mm.role FROM bm.tenant_memberships mm WHERE mm.tenant_id = t AND mm.user_id = u
                        ORDER BY mm.status = 'active' DESC LIMIT 1) m ON true
   WHERE x.id = u
$$;

-- Every active payout dated in the period.
CREATE FUNCTION bm.acct_payouts(t uuid, locs uuid[], f date, th date)
RETURNS TABLE(location_id uuid, record_id uuid, revision_id uuid, business_date date, purpose text, method text, cents bigint,
              vendor_id uuid, vendor_name text, other_name text, invoice_number text, check_number text, note text,
              payee text, recorded_by uuid, saved_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT h.location_id, h.id, h.current_revision_id, d.business_date, p.purpose, p.method, p.amount_minor_units,
         p.vendor_id, v.name, p.other_vendor_name_snapshot, p.invoice_number, p.check_number, NULLIF(btrim(r.notes), ''),
         CASE WHEN p.pay_subject_id IS NOT NULL THEN
           (SELECT bm.acct_short_name(m.user_id) FROM bm.employee_location_assignments a
              JOIN bm.tenant_memberships m ON m.tenant_id = a.tenant_id AND m.id = a.employee_membership_id
             WHERE a.tenant_id = t AND a.id = p.pay_subject_id) END,
         (SELECT r1.actor_user_id FROM bm.operation_record_revisions r1 WHERE r1.tenant_id = t AND r1.operation_record_id = h.id AND r1.version = 1),
         r.saved_at
    FROM bm.operation_records h
    JOIN bm.operation_record_revisions r ON r.tenant_id = h.tenant_id AND r.id = h.current_revision_id
    JOIN bm.payout_revisions p ON p.tenant_id = h.tenant_id AND p.operation_revision_id = h.current_revision_id
    JOIN bm.business_days d ON d.tenant_id = p.tenant_id AND d.id = p.business_day_id
    LEFT JOIN bm.permanent_vendors v ON v.tenant_id = p.tenant_id AND v.id = p.vendor_id
   WHERE h.tenant_id = t AND h.kind = 'payout' AND h.current_state = 'active' AND h.location_id = ANY(locs)
     AND d.business_date BETWEEN f AND th
$$;

-- Money text with a sign: +$180.00, −$95.00.
CREATE FUNCTION bm.acct_signed(cents bigint) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT CASE WHEN cents < 0 THEN '−' ELSE '+' END || bm.closed_change_money(abs(cents))
$$;

-- What a change did to the month's numbers ("Maintenance +$180.00"), when it can be told.
CREATE FUNCTION bm.acct_change_effect(x bm.closed_month_changes) RETURNS text
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE r jsonb := COALESCE(x.after, x.before); cur record; prev record; now_cents bigint; was_cents bigint; name text;
BEGIN
  IF x.record_type = 'operation_record_revisions' THEN
    SELECT p.purpose, p.amount_minor_units, COALESCE(v.name, p.other_vendor_name_snapshot) vendor INTO cur
      FROM bm.payout_revisions p LEFT JOIN bm.permanent_vendors v ON v.tenant_id = p.tenant_id AND v.id = p.vendor_id
     WHERE p.tenant_id = x.tenant_id AND p.operation_revision_id = (r->>'id')::uuid;
    IF FOUND THEN
      SELECT p.amount_minor_units INTO prev FROM bm.payout_revisions p
       WHERE p.tenant_id = x.tenant_id AND p.operation_revision_id = (r->>'predecessor_revision_id')::uuid;
      name := CASE cur.purpose WHEN 'Vendor' THEN COALESCE(cur.vendor, 'Vendors') WHEN 'Payroll' THEN 'Employee pay' ELSE 'Owner expenses' END;
    ELSE
      SELECT s.amount_minor_units INTO cur FROM bm.safe_drop_revisions s WHERE s.tenant_id = x.tenant_id AND s.operation_revision_id = (r->>'id')::uuid;
      IF NOT FOUND THEN RETURN NULL; END IF;
      SELECT s.amount_minor_units INTO prev FROM bm.safe_drop_revisions s
       WHERE s.tenant_id = x.tenant_id AND s.operation_revision_id = (r->>'predecessor_revision_id')::uuid;
      name := 'Safe drops';
    END IF;
    now_cents := CASE WHEN r->>'state' = 'cancelled' THEN 0 ELSE cur.amount_minor_units END;
    was_cents := COALESCE(prev.amount_minor_units, 0);
  ELSIF x.record_type = 'fuel_delivery_invoices' THEN
    name := 'Fuel bought';
    now_cents := CASE WHEN x.after->>'cost_state' = 'saved' THEN (x.after->>'total_cents')::bigint ELSE 0 END;
    was_cents := CASE WHEN x.before->>'cost_state' = 'saved' THEN (x.before->>'total_cents')::bigint ELSE 0 END;
  ELSIF x.record_type = 'ebt_entries' THEN
    name := 'EBT';
    now_cents := CASE WHEN x.after IS NULL OR x.after->>'status' = 'deleted' THEN 0 ELSE (x.after->>'amount_cents')::bigint END;
    was_cents := CASE WHEN x.before IS NULL OR x.before->>'status' = 'deleted' THEN 0 ELSE (x.before->>'amount_cents')::bigint END;
  ELSE
    RETURN NULL;
  END IF;
  IF now_cents = was_cents THEN RETURN NULL; END IF;
  RETURN name || ' ' || bm.acct_signed(now_cents - was_cents);
END $$;

-- The last time he downloaded each (location, month) of the period, for the chosen locations.
CREATE FUNCTION bm.acct_last_download(t uuid, access uuid, loc uuid, m date) RETURNS timestamptz
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT max(d.downloaded_at) FROM bm.accountant_downloads d
   WHERE d.tenant_id = t AND d.access_id = access AND loc = ANY(d.location_ids)
     AND d.from_date <= (m + interval '1 month - 1 day')::date AND d.through_date >= m
$$;

-- One change in a closed month as the accountant reads it.
CREATE FUNCTION bm.acct_change_json(x bm.closed_month_changes, loc_name text, tz text, seen boolean) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT bm.closed_change_summary(x) || jsonb_build_object(
    'id', x.id, 'location_id', x.location_id, 'location', loc_name, 'month', x.month, 'business_date', x.business_date,
    'area', x.area, 'record_type', x.record_type, 'record_id', COALESCE((COALESCE(x.after, x.before)->>'operation_record_id')::uuid, x.record_id),
    'operation', x.operation, 'changed_at', x.changed_at,
    'when', to_char(x.changed_at AT TIME ZONE tz, 'FMDD Mon, FMHH12:MI AM'),
    'who', CASE WHEN x.actor_id IS NULL THEN 'Someone' ELSE bm.acct_who(x.tenant_id, x.actor_id) END,
    'why', (SELECT r.reason FROM bm.month_reopenings r WHERE r.tenant_id = x.tenant_id AND r.id = x.reopening_id),
    'effect', bm.acct_change_effect(x), 'seen', seen)
$$;

-- Summary: the chosen locations side by side, and the month's status.
CREATE FUNCTION bm.accountant_summary(session_id uuid, place text, f date, th date) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; locs uuid[]; places jsonb; per jsonb; month_info jsonb := NULL; one_month boolean;
BEGIN
  SELECT * INTO c FROM bm.acct_ctx(session_id, NULL);
  PERFORM bm.acct_period(f, th);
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
         'pay', COALESCE(sum(p.cents) FILTER (WHERE p.purpose = 'Payroll'), 0),
         'owner', COALESCE(sum(p.cents) FILTER (WHERE p.purpose = 'Owner Expense'), 0), 'count', count(*))
         FROM bm.acct_payouts(c.tenant_id, ARRAY[l.id], f, th) p) END,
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

-- Sales: each day at each location.
CREATE FUNCTION bm.accountant_sales(session_id uuid, place text, f date, th date) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; locs uuid[]; places jsonb;
BEGIN
  SELECT * INTO c FROM bm.acct_ctx(session_id, 'sales');
  PERFORM bm.acct_period(f, th);
  SELECT array_agg(p.location_id), jsonb_agg(jsonb_build_object('id', p.location_id, 'name', p.location_name, 'llc', p.legal_entity_name))
    INTO locs, places FROM bm.acct_places(c.tenant_id, c.access_id, place) p;
  RETURN jsonb_build_object('from', f, 'through', th, 'locations', places,
    'days', (SELECT COALESCE(jsonb_agg(jsonb_build_object('location_id', d.location_id, 'date', d.business_date, 'model', d.model, 'status', d.status,
        'inside', d.merch, 'gas', CASE WHEN d.model = 'buy_sell' THEN d.fuel END, 'taxes', d.taxes,
        'commission', CASE WHEN d.model = 'commission' THEN (
          SELECT sum(round(COALESCE(y.sold_override, y.sold)::numeric * bm.fuel_commission_on(c.tenant_id, y.location_id, y.product, y.business_date) / 100))::bigint
            FROM bm.fuel_ledger_days y WHERE y.tenant_id = c.tenant_id AND y.location_id = d.location_id AND y.business_date = d.business_date) END)
        ORDER BY d.business_date, d.location_id), '[]')
      FROM bm.acct_days(c.tenant_id, locs, f, th) d WHERE d.status <> 'later' OR d.merch IS NOT NULL));
END $$;

-- Fuel: buy-and-sell stations (gallons, gas sales, deliveries and their cost) and commission stations (gallons x rate).
CREATE FUNCTION bm.accountant_fuel(session_id uuid, place text, f date, th date) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; locs uuid[]; places jsonb; show_photos boolean;
BEGIN
  SELECT * INTO c FROM bm.acct_ctx(session_id, 'fuel');
  PERFORM bm.acct_period(f, th);
  show_photos := 'receipts' = ANY(c.areas);
  SELECT array_agg(p.location_id), jsonb_agg(jsonb_build_object('id', p.location_id, 'name', p.location_name, 'llc', p.legal_entity_name))
    INTO locs, places FROM bm.acct_places(c.tenant_id, c.access_id, place) p;
  RETURN jsonb_build_object('from', f, 'through', th, 'locations', places, 'sales_allowed', 'sales' = ANY(c.areas), 'photos_allowed', show_photos,
    'stations', (SELECT COALESCE(jsonb_agg(jsonb_build_object('location_id', l.id,
        'models', (SELECT to_jsonb(array_agg(DISTINCT d.model)) FROM bm.acct_days(c.tenant_id, ARRAY[l.id], f, th) d),
        'gallons', (SELECT COALESCE(jsonb_object_agg(g.product, g.gallons), '{}') FROM bm.acct_gallons(c.tenant_id, ARRAY[l.id], f, th) g),
        -- Gallons and gas sales on buy-and-sell days only.
        'buy_sell_gallons', (SELECT COALESCE(sum(COALESCE(y.sold_override, y.sold)), 0) FROM bm.fuel_ledger_days y
            WHERE y.tenant_id = c.tenant_id AND y.location_id = l.id AND y.business_date BETWEEN f AND th
              AND bm.fuel_model_on(c.tenant_id, l.id, y.business_date) = 'buy_sell'),
        'gas_sales', CASE WHEN 'sales' = ANY(c.areas) THEN (SELECT COALESCE(sum(d.fuel), 0) FROM bm.acct_days(c.tenant_id, ARRAY[l.id], f, th) d
            WHERE d.model = 'buy_sell') END,
        'commission', (SELECT COALESCE(jsonb_agg(jsonb_build_object('product', k.product, 'rate_e4', k.rate_e4, 'gallons', k.gallons, 'cents', k.cents,
            'first_day', k.first_day, 'last_day', k.last_day)
            ORDER BY array_position(ARRAY['regular', 'mid', 'premium', 'diesel'], k.product), k.first_day), '[]')
            FROM bm.acct_commission(c.tenant_id, ARRAY[l.id], f, th) k)) ORDER BY l.name), '[]')
      FROM bm.locations l WHERE l.tenant_id = c.tenant_id AND l.id = ANY(locs)),
    'deliveries', (SELECT COALESCE(jsonb_agg(jsonb_build_object('location_id', x.location_id, 'record_id', x.record_id, 'date', x.business_date,
        'cost', x.cost, 'gallons', x.gallons, 'supplier', x.supplier, 'invoice_number', x.invoice_number, 'due_date', x.due_date,
        'total_cents', x.total_cents, 'fuel_cents', x.fuel_cents, 'tax_cents', x.tax_cents, 'lines', x.lines, 'note', x.note,
        'photos', CASE WHEN show_photos THEN x.photos ELSE '[]'::jsonb END) ORDER BY x.business_date, x.record_id), '[]')
      FROM bm.acct_deliveries(c.tenant_id, locs, f, th) x WHERE x.cost <> 'none'));
END $$;

-- Payouts: every payout, its photos (Receipts switch) and its change after the month closed; paid per vendor this year.
CREATE FUNCTION bm.accountant_payouts(session_id uuid, place text, f date, th date) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; locs uuid[]; places jsonb; show_photos boolean; year_from date := date_trunc('year', th)::date;
BEGIN
  SELECT * INTO c FROM bm.acct_ctx(session_id, 'payouts');
  PERFORM bm.acct_period(f, th);
  show_photos := 'receipts' = ANY(c.areas);
  SELECT array_agg(p.location_id), jsonb_agg(jsonb_build_object('id', p.location_id, 'name', p.location_name, 'llc', p.legal_entity_name))
    INTO locs, places FROM bm.acct_places(c.tenant_id, c.access_id, place) p;
  RETURN jsonb_build_object('from', f, 'through', th, 'locations', places, 'photos_allowed', show_photos, 'year', extract(year FROM th)::integer,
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
      FROM bm.acct_payouts(c.tenant_id, locs, f, th) p),
    'vendors_year', (SELECT COALESCE(jsonb_agg(jsonb_build_object('name', v.name, 'other', v.other, 'cents', v.cents, 'payouts', v.n)
        ORDER BY v.other, lower(v.name)), '[]') FROM (
      SELECT COALESCE(p.vendor_name, p.other_name) name, p.vendor_id IS NULL other, sum(p.cents) cents, count(*) n
        FROM bm.acct_payouts(c.tenant_id, locs, year_from, th) p WHERE p.purpose = 'Vendor'
       GROUP BY p.vendor_id, COALESCE(p.vendor_name, p.other_name), CASE WHEN p.vendor_id IS NULL THEN lower(btrim(p.other_name)) END) v));
END $$;

-- Changes in closed months at the places and areas he may see; 'unseen' lists only those not marked as seen.
CREATE FUNCTION bm.accountant_changes_list(session_id uuid, unseen boolean) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record;
BEGIN
  SELECT * INTO c FROM bm.acct_ctx(session_id, NULL);
  RETURN (WITH x AS MATERIALIZED (
      SELECT ch, l.location_name, l.timezone, EXISTS (SELECT 1 FROM bm.accountant_change_seen s
               WHERE s.tenant_id = c.tenant_id AND s.access_id = c.access_id AND s.change_id = ch.id) seen
        FROM bm.closed_month_changes ch JOIN bm.accountant_locations(c.tenant_id, c.access_id) l ON l.location_id = ch.location_id
       WHERE ch.tenant_id = c.tenant_id AND ch.area = ANY(c.areas))
    SELECT jsonb_build_object('all', count(*), 'unseen', count(*) FILTER (WHERE NOT x.seen),
      'items', COALESCE((SELECT jsonb_agg(bm.acct_change_json(y.ch, y.location_name, y.timezone, y.seen) ORDER BY (y.ch).changed_at DESC)
        FROM (SELECT * FROM x WHERE NOT unseen OR NOT x.seen ORDER BY (x.ch).changed_at DESC LIMIT 200) y), '[]'))
      FROM x);
END $$;

-- The number of changes he has not seen yet (the menu's badge).
CREATE FUNCTION bm.accountant_unseen(session_id uuid) RETURNS integer
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record;
BEGIN
  SELECT * INTO c FROM bm.acct_ctx(session_id, NULL);
  RETURN (SELECT count(*) FROM bm.closed_month_changes ch JOIN bm.accountant_locations(c.tenant_id, c.access_id) l ON l.location_id = ch.location_id
           WHERE ch.tenant_id = c.tenant_id AND ch.area = ANY(c.areas)
             AND NOT EXISTS (SELECT 1 FROM bm.accountant_change_seen s WHERE s.tenant_id = c.tenant_id AND s.access_id = c.access_id AND s.change_id = ch.id));
END $$;

-- "Mark as seen". Only changes he may see are marked.
CREATE FUNCTION bm.accountant_changes_seen(session_id uuid, ids uuid[]) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; n integer;
BEGIN
  SELECT * INTO c FROM bm.acct_ctx(session_id, NULL);
  IF ids IS NULL OR cardinality(ids) NOT BETWEEN 1 AND 200 THEN RAISE EXCEPTION 'invalid request' USING ERRCODE = 'BM422'; END IF;
  INSERT INTO bm.accountant_change_seen (tenant_id, access_id, change_id)
  SELECT c.tenant_id, c.access_id, ch.id FROM bm.closed_month_changes ch JOIN bm.accountant_locations(c.tenant_id, c.access_id) l ON l.location_id = ch.location_id
   WHERE ch.tenant_id = c.tenant_id AND ch.id = ANY(ids) AND ch.area = ANY(c.areas)
  ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN jsonb_build_object('marked', n);
END $$;

-- A download: noted per location and month, and in the owner's "What he looked at" list.
CREATE FUNCTION bm.accountant_download_noted(session_id uuid, requested_file text, place text, f date, th date, label text) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; locs uuid[];
BEGIN
  SELECT * INTO c FROM bm.acct_ctx(session_id, CASE requested_file WHEN 'sales' THEN 'sales' WHEN 'fuel' THEN 'fuel'
                                                                 WHEN 'payouts' THEN 'payouts' WHEN 'vendors' THEN 'payouts' END);
  PERFORM bm.acct_period(f, th);
  IF requested_file NOT IN ('month', 'summary', 'sales', 'fuel', 'payouts', 'vendors') THEN RAISE EXCEPTION 'invalid request' USING ERRCODE = 'BM422'; END IF;
  SELECT array_agg(p.location_id) INTO locs FROM bm.acct_places(c.tenant_id, c.access_id, place) p;
  INSERT INTO bm.accountant_downloads (tenant_id, access_id, file, location_ids, from_date, through_date)
  VALUES (c.tenant_id, c.access_id, requested_file, locs, f, th);
  PERFORM bm.accountant_record(session_id, 'download', left(COALESCE(NULLIF(btrim(label), ''), requested_file), 200));
END $$;

-- A receipt or invoice photo he may open: a payout's photo (Payouts + Receipts) or a delivery's invoice photo
-- (Fuel + Receipts), at a location he may see.
CREATE FUNCTION bm.accountant_photo(session_id uuid, evidence uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; ok boolean; o record;
BEGIN
  SELECT * INTO c FROM bm.acct_ctx(session_id, 'receipts');
  ok := ('payouts' = ANY(c.areas) AND EXISTS (
          SELECT 1 FROM bm.operation_revision_evidence e
            JOIN bm.operation_records h ON h.tenant_id = e.tenant_id AND h.current_revision_id = e.operation_revision_id AND h.kind = 'payout'
            JOIN bm.accountant_locations(c.tenant_id, c.access_id) l ON l.location_id = h.location_id
           WHERE e.tenant_id = c.tenant_id AND e.evidence_id = evidence))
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

DO $own$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY['bm.acct_ctx(uuid,text)', 'bm.acct_places(uuid,uuid,text)', 'bm.acct_period(date,date)',
                           'bm.acct_days(uuid,uuid[],date,date)', 'bm.acct_commission(uuid,uuid[],date,date)', 'bm.acct_gallons(uuid,uuid[],date,date)',
                           'bm.acct_deliveries(uuid,uuid[],date,date)', 'bm.acct_short_name(uuid)', 'bm.acct_who(uuid,uuid)',
                           'bm.acct_payouts(uuid,uuid[],date,date)', 'bm.acct_signed(bigint)', 'bm.acct_change_effect(bm.closed_month_changes)',
                           'bm.acct_last_download(uuid,uuid,uuid,date)', 'bm.acct_change_json(bm.closed_month_changes,text,text,boolean)'] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, bm_app, bm_worker', f);
  END LOOP;
  FOREACH f IN ARRAY ARRAY['bm.accountant_summary(uuid,text,date,date)', 'bm.accountant_sales(uuid,text,date,date)',
                           'bm.accountant_fuel(uuid,text,date,date)', 'bm.accountant_payouts(uuid,text,date,date)',
                           'bm.accountant_changes_list(uuid,boolean)', 'bm.accountant_unseen(uuid)', 'bm.accountant_changes_seen(uuid,uuid[])',
                           'bm.accountant_download_noted(uuid,text,text,date,date,text)', 'bm.accountant_photo(uuid,uuid)'] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, bm_worker', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO bm_app', f);
  END LOOP;
END $own$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
