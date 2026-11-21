-- Accountant pages, part 2 (owner, 20 Nov 2026; claude/ACCOUNTANT-ROLE-DECISIONS-2026-11-19.md, canvas boards
-- OwnerAccess and Exports): Employee pay, Cash & bank, Lottery & EBT, and their Excel files.
--
--   * Employee pay ("pay" switch): each person at each location for the chosen dates: paid hours, overtime, earned
--     (hours x rate, the app's own pay rule, bm.pay_compute) and paid (Payroll payouts on those business days, as on
--     the Summary). The hourly rate only with "Show pay rates". Every payment with the pay period it covered.
--   * Cash & bank ("cash" switch): safe drops by kind, PNC deposits (the PNC device receipts) against the PNC safe
--     drops of each PNC day, till over / short, and money moved (pickups, weekend money joining PNC, transfers with
--     other locations, the owner and bank accounts). Today's PNC day is "open" (not over yet). A location or bank
--     account he may not see shows only as "Another location" / "Bank account".
--   * Lottery & EBT ("lottery_ebt" switch): each lottery day (Lotto, Scratch-off and Lottery paid out, register and
--     actual, the app's own rule bm.lot_lines), scratch-offs sold per game, and EBT per day.
--   * Downloads gain the files pay, cash and lottery.
-- Read only: nothing here writes business records. Append-only: earlier migrations are untouched.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

DO $check$
DECLARE c text;
BEGIN
  FOR c IN SELECT conname FROM pg_constraint WHERE conrelid = 'bm.accountant_downloads'::regclass AND contype = 'c'
    AND pg_get_constraintdef(oid) LIKE '%vendors%' LOOP
    EXECUTE format('ALTER TABLE bm.accountant_downloads DROP CONSTRAINT %I', c);
  END LOOP;
END $check$;
ALTER TABLE bm.accountant_downloads ADD CONSTRAINT accountant_downloads_file_values
  CHECK (file IN ('month', 'summary', 'sales', 'fuel', 'payouts', 'vendors', 'pay', 'cash', 'lottery'));

-- The area a download needs (NULL: any accountant).
CREATE FUNCTION bm.acct_file_area(requested_file text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT CASE requested_file WHEN 'sales' THEN 'sales' WHEN 'fuel' THEN 'fuel' WHEN 'payouts' THEN 'payouts' WHEN 'vendors' THEN 'payouts'
    WHEN 'pay' THEN 'pay' WHEN 'cash' THEN 'cash' WHEN 'lottery' THEN 'lottery_ebt' END
$$;

CREATE OR REPLACE FUNCTION bm.accountant_download_noted(session_id uuid, requested_file text, place text, f date, th date, label text) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; locs uuid[];
BEGIN
  IF requested_file IS NULL OR requested_file NOT IN ('month', 'summary', 'sales', 'fuel', 'payouts', 'vendors', 'pay', 'cash', 'lottery') THEN
    RAISE EXCEPTION 'invalid request' USING ERRCODE = 'BM422';
  END IF;
  SELECT * INTO c FROM bm.acct_ctx(session_id, bm.acct_file_area(requested_file));
  PERFORM bm.acct_period(f, th);
  SELECT array_agg(p.location_id) INTO locs FROM bm.acct_places(c.tenant_id, c.access_id, place) p;
  INSERT INTO bm.accountant_downloads (tenant_id, access_id, file, location_ids, from_date, through_date)
  VALUES (c.tenant_id, c.access_id, requested_file, locs, f, th);
  PERFORM bm.accountant_record(session_id, 'download', left(COALESCE(NULLIF(btrim(label), ''), requested_file), 200));
END $$;

-- A person's full name.
CREATE FUNCTION bm.acct_full_name(u uuid) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT COALESCE(NULLIF(btrim(x.name), ''), 'Someone') FROM bm_auth.users x WHERE x.id = u
$$;

-- Employee pay ------------------------------------------------------------------------------------------------------
-- VOLATILE: it sets app.tenant_id, which the payroll tables' row policies read (as the owner's Pay page does).
CREATE FUNCTION bm.accountant_pay(session_id uuid, place text, f date, th date) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; locs uuid[]; places jsonb; people jsonb := '[]'::jsonb; e record; calc jsonb; paid bigint; payments jsonb;
BEGIN
  SELECT * INTO c FROM bm.acct_ctx(session_id, 'pay');
  PERFORM bm.acct_period(f, th);
  PERFORM set_config('app.tenant_id', c.tenant_id::text, true);
  SELECT array_agg(p.location_id), jsonb_agg(jsonb_build_object('id', p.location_id, 'name', p.location_name, 'llc', p.legal_entity_name))
    INTO locs, places FROM bm.acct_places(c.tenant_id, c.access_id, place) p;

  FOR e IN
    SELECT x.id, x.location_id, m.user_id, bm.record_group(x.tenant_id, x.id) AS grp
      FROM bm.employee_location_assignments x
      JOIN bm.tenant_memberships m ON m.tenant_id = x.tenant_id AND m.id = x.employee_membership_id
     WHERE x.tenant_id = c.tenant_id AND x.location_id = ANY(locs) AND m.role <> 'primary_owner'
       AND bm.record_is_primary(x.tenant_id, x.id)
  LOOP
    SELECT COALESCE(sum(p.amount_minor_units), 0) INTO paid
      FROM bm.operation_records h
      JOIN bm.payout_revisions p ON p.tenant_id = h.tenant_id AND p.operation_revision_id = h.current_revision_id
      JOIN bm.business_days d ON d.tenant_id = p.tenant_id AND d.id = p.business_day_id
     WHERE h.tenant_id = c.tenant_id AND h.kind = 'payout' AND h.current_state = 'active' AND h.location_id = e.location_id
       AND p.purpose = 'Payroll' AND p.pay_subject_id = ANY(e.grp) AND d.business_date BETWEEN f AND th;
    CONTINUE WHEN paid = 0 AND NOT EXISTS (
      SELECT 1 FROM bm.time_logs g JOIN bm.time_log_revisions v ON v.tenant_id = g.tenant_id AND v.id = g.current_revision_id
       WHERE g.tenant_id = c.tenant_id AND g.employee_location_assignment_id = ANY(e.grp) AND g.current_state = 'active' AND v.state = 'active'
         AND v.starts_at >= (f - 1)::timestamp AT TIME ZONE 'UTC' AND v.starts_at < (th + 2)::timestamp AT TIME ZONE 'UTC');
    calc := bm.pay_compute(c.tenant_id, e.id, f, th);
    CONTINUE WHEN paid = 0 AND (calc->>'paid_seconds')::bigint = 0;
    people := people || jsonb_build_array(jsonb_build_object(
      'location_id', e.location_id, 'name', bm.acct_full_name(e.user_id),
      'paid_seconds', (calc->>'paid_seconds')::bigint, 'overtime_seconds', (calc->>'overtime_seconds')::bigint,
      'earned', (calc->>'earned_minor')::bigint, 'paid', paid, 'rate_missing', (calc->>'rate_missing')::boolean,
      'rate', CASE WHEN c.show_pay_rates THEN (SELECT r::text FROM bm.pay_rate_on(c.tenant_id, e.id, th) r) END));
  END LOOP;

  SELECT COALESCE(jsonb_agg(jsonb_build_object('record_id', h.id, 'location_id', h.location_id, 'date', d.business_date,
      'name', CASE WHEN p.pay_subject_id IS NULL THEN 'Employee' ELSE (SELECT bm.acct_full_name(m.user_id) FROM bm.employee_location_assignments a
              JOIN bm.tenant_memberships m ON m.tenant_id = a.tenant_id AND m.id = a.employee_membership_id
             WHERE a.tenant_id = c.tenant_id AND a.id = p.pay_subject_id) END,
      'method', p.method, 'amount', p.amount_minor_units, 'check_number', p.check_number,
      'for', (SELECT jsonb_agg(jsonb_build_object('advance', y.advance_id IS NOT NULL, 'start', w.period_start, 'end', w.period_end, 'amount', y.amount_minor_units)
                ORDER BY w.period_start NULLS LAST)
                FROM bm.payroll_payment_allocations y
                LEFT JOIN bm.employee_location_paydays w ON w.tenant_id = y.tenant_id AND w.id = y.pay_period_id
               WHERE y.tenant_id = c.tenant_id AND y.payout_record_id = h.id))
      ORDER BY d.business_date, h.created_at), '[]'::jsonb) INTO payments
    FROM bm.operation_records h
    JOIN bm.payout_revisions p ON p.tenant_id = h.tenant_id AND p.operation_revision_id = h.current_revision_id
    JOIN bm.business_days d ON d.tenant_id = p.tenant_id AND d.id = p.business_day_id
   WHERE h.tenant_id = c.tenant_id AND h.kind = 'payout' AND h.current_state = 'active' AND h.location_id = ANY(locs)
     AND p.purpose = 'Payroll' AND d.business_date BETWEEN f AND th;

  RETURN jsonb_build_object('from', f, 'through', th, 'locations', places, 'show_rates', c.show_pay_rates,
    'people', COALESCE((SELECT jsonb_agg(x ORDER BY lower(x->>'name'), x->>'location_id') FROM jsonb_array_elements(people) x), '[]'::jsonb),
    'payments', payments);
END $$;

-- Cash & bank -------------------------------------------------------------------------------------------------------
-- One end of a money movement, as he may see it.
CREATE FUNCTION bm.acct_cash_end(t uuid, allowed uuid[], loc uuid, money text, bank uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT CASE
    WHEN money = 'owner' THEN jsonb_build_object('location_id', NULL, 'text', 'Owner')
    WHEN money = 'bank' THEN jsonb_build_object('location_id', NULL, 'text', COALESCE((SELECT b.bank_name || ' ••••' || right(b.account_number, 4)
        FROM bm.bank_accounts b WHERE b.tenant_id = t AND b.id = bank AND b.location_id = ANY(allowed)), 'Bank account'))
    WHEN loc = ANY(allowed) THEN jsonb_build_object('location_id', loc,
      'text', (SELECT l.name FROM bm.locations l WHERE l.tenant_id = t AND l.id = loc) || ' · ' || bm.cash_type_name(money))
    ELSE jsonb_build_object('location_id', NULL, 'text', 'Another location') END
$$;

CREATE FUNCTION bm.acct_drop_kind(category text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT CASE category WHEN 'PNC Safe' THEN 'PNC safe (to the bank)' WHEN 'Liquid Cash' THEN '1''s and 5''s'
    WHEN 'Reg Safe' THEN 'Weekend safe drop' ELSE COALESCE(category, 'Other') END
$$;

CREATE FUNCTION bm.accountant_cash(session_id uuid, place text, f date, th date) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; locs uuid[]; allowed uuid[]; places jsonb; per jsonb; pnc jsonb; tills jsonb; moves jsonb;
BEGIN
  SELECT * INTO c FROM bm.acct_ctx(session_id, 'cash');
  PERFORM bm.acct_period(f, th);
  SELECT array_agg(p.location_id), jsonb_agg(jsonb_build_object('id', p.location_id, 'name', p.location_name, 'llc', p.legal_entity_name))
    INTO locs, places FROM bm.acct_places(c.tenant_id, c.access_id, place) p;
  SELECT array_agg(a.location_id) INTO allowed FROM bm.accountant_locations(c.tenant_id, c.access_id) a;

  -- Safe drops by kind, on their business day.
  SELECT COALESCE(jsonb_agg(jsonb_build_object('location_id', q.location_id, 'kind', q.kind, 'cents', q.cents, 'count', q.n)
      ORDER BY q.location_id, q.ord, q.kind), '[]'::jsonb) INTO per
    FROM (SELECT h.location_id, bm.acct_drop_kind(s.category) kind,
                 min(CASE s.category WHEN 'PNC Safe' THEN 1 WHEN 'Liquid Cash' THEN 2 WHEN 'Reg Safe' THEN 3 ELSE 4 END) ord,
                 sum(s.amount_minor_units)::bigint cents, count(*) n
            FROM bm.operation_records h
            JOIN bm.safe_drop_revisions s ON s.tenant_id = h.tenant_id AND s.operation_revision_id = h.current_revision_id
            JOIN bm.business_days d ON d.tenant_id = s.tenant_id AND d.id = s.business_day_id
           WHERE h.tenant_id = c.tenant_id AND h.location_id = ANY(locs) AND h.kind = 'safe_drop' AND h.current_state = 'active'
             AND d.business_date BETWEEN f AND th
           GROUP BY 1, 2) q;

  -- PNC days: what went into the PNC safe (with money that joined PNC) against the PNC device receipt (the deposit).
  SELECT COALESCE(jsonb_agg(jsonb_build_object('location_id', z.location_id, 'date', z.d, 'drops', z.dropped,
      'deposit', z.deposit, 'report_number', z.report_number, 'open', z.is_open,
      'difference', CASE WHEN z.deposit IS NULL THEN NULL ELSE z.deposit - z.dropped END, 'reason', z.reason)
      ORDER BY z.location_id, z.d), '[]'::jsonb) INTO pnc
    FROM (SELECT l.location_id, g.d::date d, COALESCE(dd.cents, 0) dropped, r.total_cents deposit, r.report_number, why.reason, g.d::date = l.today AS is_open
            FROM bm.acct_places(c.tenant_id, c.access_id, place) l
            JOIN bm.locations lo ON lo.tenant_id = c.tenant_id AND lo.id = l.location_id
            CROSS JOIN generate_series(f, LEAST(th, l.today), interval '1 day') g(d)
            LEFT JOIN bm.pnc_day_drops(c.tenant_id, l.location_id, f, th, lo.timezone, bm.pnc_cutoff(c.tenant_id, l.location_id)) dd ON dd.receipt_date = g.d::date
            LEFT JOIN bm.pnc_receipts r ON r.tenant_id = c.tenant_id AND r.location_id = l.location_id AND r.receipt_date = g.d::date AND r.state = 'saved'
            LEFT JOIN bm.pnc_day_reasons why ON why.tenant_id = c.tenant_id AND why.location_id = l.location_id AND why.receipt_date = g.d::date
           WHERE dd.cents IS NOT NULL OR r.id IS NOT NULL) z;

  -- Checked tills (saved or fixed) that were short or over.
  SELECT COALESCE(jsonb_agg(jsonb_build_object('location_id', x.location_id, 'date', x.business_date, 'shift', x.shift_label,
      'register', x.register_no, 'cashier', bm.acct_short_name(x.submitted_by),
      'short_over', (COALESCE(x.fixed_values, x.read_values)->>'short_over')::bigint)
      ORDER BY x.business_date, x.location_id, x.shift_position, x.register_no), '[]'::jsonb) INTO tills
    FROM bm.pos_docs x
   WHERE x.tenant_id = c.tenant_id AND x.location_id = ANY(locs) AND x.kind = 'till' AND x.is_current AND x.review IN ('saved', 'fixed')
     AND x.business_date BETWEEN f AND th AND COALESCE((COALESCE(x.fixed_values, x.read_values)->>'short_over')::bigint, 0) <> 0;

  -- Money moved, seen from the chosen places: out, in, or inside (both ends among them).
  SELECT COALESCE(jsonb_agg(jsonb_build_object('id', m.id, 'kind', m.kind, 'date', m.occurred_on, 'cents', m.cents,
      'from', bm.acct_cash_end(c.tenant_id, allowed, m.from_location, m.from_type, m.from_bank),
      'to', CASE WHEN m.kind = 'pickup' THEN jsonb_build_object('location_id', NULL, 'text', 'Picked up')
                 ELSE bm.acct_cash_end(c.tenant_id, allowed, m.to_location, m.to_type, m.to_bank) END,
      'side', CASE WHEN m.from_location = ANY(locs) AND m.to_location = ANY(locs) THEN 'inside'
                   WHEN m.from_location = ANY(locs) THEN 'out' ELSE 'in' END,
      'location_id', CASE WHEN m.from_location = ANY(locs) THEN m.from_location ELSE m.to_location END,
      'by', CASE WHEN m.auto THEN 'Automatic' ELSE bm.acct_who(c.tenant_id, m.created_by) END,
      'note', m.note, 'state', m.state, 'undo_reason', m.undo_reason)
      ORDER BY m.occurred_on, m.created_at), '[]'::jsonb) INTO moves
    FROM bm.cash_movements m
   WHERE m.tenant_id = c.tenant_id AND m.occurred_on BETWEEN f AND th
     AND (m.from_location = ANY(locs) OR m.to_location = ANY(locs));

  RETURN jsonb_build_object('from', f, 'through', th, 'locations', places, 'drops', per, 'pnc_days', pnc, 'tills', tills,
    'short_over', (SELECT COALESCE(jsonb_object_agg(q.location_id, q.cents), '{}'::jsonb) FROM (
        SELECT x.location_id, sum((COALESCE(x.fixed_values, x.read_values)->>'short_over')::bigint)::bigint cents FROM bm.pos_docs x
         WHERE x.tenant_id = c.tenant_id AND x.location_id = ANY(locs) AND x.kind = 'till' AND x.is_current AND x.review IN ('saved', 'fixed')
           AND x.business_date BETWEEN f AND th GROUP BY 1) q),
    'movements', moves);
END $$;

-- Lottery & EBT -----------------------------------------------------------------------------------------------------
CREATE FUNCTION bm.accountant_lottery(session_id uuid, place text, f date, th date) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; places jsonb; l record; d date; lines jsonb; days jsonb := '[]'::jsonb; games jsonb := '[]'::jsonb; ebt bigint; entered boolean;
BEGIN
  SELECT * INTO c FROM bm.acct_ctx(session_id, 'lottery_ebt');
  PERFORM bm.acct_period(f, th);
  SELECT jsonb_agg(jsonb_build_object('id', p.location_id, 'name', p.location_name, 'llc', p.legal_entity_name))
    INTO places FROM bm.acct_places(c.tenant_id, c.access_id, place) p;

  FOR l IN SELECT * FROM bm.acct_places(c.tenant_id, c.access_id, place) LOOP
    d := f;
    WHILE d <= LEAST(th, l.today) LOOP
      SELECT COALESCE(sum(x.amount_cents), 0) INTO ebt FROM bm.ebt_entries x
       WHERE x.tenant_id = c.tenant_id AND x.location_id = l.location_id AND x.business_date = d AND x.status = 'active';
      entered := EXISTS (SELECT 1 FROM bm.lottery_days y WHERE y.tenant_id = c.tenant_id AND y.location_id = l.location_id AND y.business_date = d);
      -- A day with only a pack out counts once it is over (today is still being worked).
      IF entered OR ebt > 0 OR d < l.today AND EXISTS (SELECT 1 FROM bm.lottery_packs p WHERE p.tenant_id = c.tenant_id AND p.location_id = l.location_id
                                         AND p.started_on <= d AND (p.ended_on IS NULL OR p.ended_on >= d)) THEN
        lines := bm.lot_lines(c.tenant_id, l.location_id, d);
        days := days || jsonb_build_array(jsonb_build_object('location_id', l.location_id, 'date', d, 'entered', entered,
          'lotto_register', (lines#>>'{lotto,register}')::bigint, 'lotto_actual', (lines#>>'{lotto,actual}')::bigint,
          'scratch_register', (lines#>>'{scratch,register}')::bigint, 'scratch_actual', (lines#>>'{scratch,actual}')::bigint,
          'scratch_missing', COALESCE((lines#>>'{scratch,missing}')::integer, 0),
          'payout_register', (lines#>>'{payout,register}')::bigint, 'payout_actual', (lines#>>'{payout,actual}')::bigint,
          'ebt', ebt));
      END IF;
      d := d + 1;
    END LOOP;

    -- Scratch-offs sold per game and ticket value over the period.
    SELECT games || COALESCE(jsonb_agg(jsonb_build_object('location_id', l.location_id, 'game', q.game_name, 'ticket', q.ticket_cents,
        'tickets', q.sold, 'cents', q.cents) ORDER BY q.cents DESC, q.game_name), '[]'::jsonb) INTO games
      FROM (SELECT t.game_name, t.ticket_cents, sum(GREATEST(t.sold, 0))::bigint sold, sum(GREATEST(t.total_cents, 0))::bigint cents
              FROM generate_series(f, LEAST(th, l.today), interval '1 day') g(day)
              CROSS JOIN LATERAL bm.lot_table(c.tenant_id, l.location_id, g.day::date) t
             WHERE t.closing IS NOT NULL
             GROUP BY 1, 2 HAVING sum(GREATEST(t.sold, 0)) > 0) q;
  END LOOP;

  RETURN jsonb_build_object('from', f, 'through', th, 'locations', places, 'days', days, 'games', games);
END $$;

DO $own$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY['bm.acct_file_area(text)', 'bm.acct_full_name(uuid)', 'bm.acct_cash_end(uuid,uuid[],uuid,text,uuid)', 'bm.acct_drop_kind(text)'] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, bm_app, bm_worker', f);
  END LOOP;
  FOREACH f IN ARRAY ARRAY['bm.accountant_pay(uuid,text,date,date)', 'bm.accountant_cash(uuid,text,date,date)', 'bm.accountant_lottery(uuid,text,date,date)',
                           'bm.accountant_download_noted(uuid,text,text,date,date,text)'] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, bm_worker', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO bm_app', f);
  END LOOP;
END $own$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
