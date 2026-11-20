-- The accountant's email about a closed-month change carries the details (owner, 19 Nov 2026,
-- claude/ACCOUNTANT-ROLE-DECISIONS-2026-11-19.md): month, station, record, before, after, who, when and the reason,
-- like the approved canvas email. This is a deliberate exception to "notice emails carry no business data", for the
-- accountant only, about records he can already see in the app.
--
--   * Changes made close together share one email: each change moves the send 5 minutes later.
--   * Later changes in the same reopening get a new email that lists only what is new.
--   * Only changes in the areas the accountant may see are listed; with none, no email is sent.
-- Append-only: earlier migrations are untouched.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

ALTER TABLE bm.accountant_mail_queue DROP CONSTRAINT accountant_mail_queue_tenant_id_access_id_reopening_id_key;
ALTER TABLE bm.accountant_mail_queue ADD COLUMN sent_through timestamptz;
CREATE UNIQUE INDEX accountant_mail_queue_pending ON bm.accountant_mail_queue (tenant_id, access_id, reopening_id)
  WHERE settled_at IS NULL AND lease_token IS NULL;

CREATE OR REPLACE FUNCTION bm.month_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  rows_ jsonb[]; r jsonb; old_row jsonb; new_row jsonb; d date; loc_text text; loc uuid; actor uuid; c text;
  reopening bm.month_reopenings; actor_role text; area text := TG_ARGV[3]; acct record; checked text[] := '{}'; key text;
BEGIN
  old_row := CASE WHEN TG_OP IN ('UPDATE', 'DELETE') THEN to_jsonb(OLD) END;
  new_row := CASE WHEN TG_OP IN ('INSERT', 'UPDATE') THEN to_jsonb(NEW) END;
  rows_ := array_remove(ARRAY[new_row, old_row], NULL);
  FOREACH r IN ARRAY rows_ LOOP
    IF split_part(TG_ARGV[0], ':', 1) = 'day' THEN
      SELECT b.business_date INTO d FROM bm.business_days b
       WHERE b.tenant_id = (r->>'tenant_id')::uuid AND b.id = (r->>split_part(TG_ARGV[0], ':', 2))::uuid;
    ELSE
      d := (r->>split_part(TG_ARGV[0], ':', 2))::date;
    END IF;
    CONTINUE WHEN d IS NULL;
    FOREACH loc_text IN ARRAY string_to_array(TG_ARGV[1], ',') LOOP
      loc := (r->>loc_text)::uuid;
      CONTINUE WHEN loc IS NULL;
      key := loc::text || '/' || date_trunc('month', d)::date::text;
      CONTINUE WHEN key = ANY(checked);
      checked := checked || key;
      CONTINUE WHEN NOT bm.month_is_closed((r->>'tenant_id')::uuid, loc, d);
      -- The worker finishing a job it started (reading a photo, for example) is not a person's change.
      IF current_setting('role', true) = 'bm_worker' THEN CONTINUE; END IF;
      reopening := bm.month_open_reopening((r->>'tenant_id')::uuid, loc, d);
      -- Who is making the change: the first listed actor column that this change sets, else the first one filled.
      actor := NULL;
      FOREACH c IN ARRAY string_to_array(TG_ARGV[2], ',') LOOP
        IF new_row IS NOT NULL AND new_row->>c IS NOT NULL AND (old_row IS NULL OR old_row->>c IS DISTINCT FROM new_row->>c) THEN
          actor := (new_row->>c)::uuid; EXIT;
        END IF;
      END LOOP;
      IF actor IS NULL THEN
        FOREACH c IN ARRAY string_to_array(TG_ARGV[2], ',') LOOP
          IF COALESCE(new_row, old_row)->>c IS NOT NULL THEN actor := (COALESCE(new_row, old_row)->>c)::uuid; EXIT; END IF;
        END LOOP;
      END IF;
      SELECT m.role INTO actor_role FROM bm.tenant_memberships m
       WHERE m.tenant_id = (r->>'tenant_id')::uuid AND m.user_id = actor AND m.status = 'active';
      IF reopening.id IS NULL OR NOT (actor_role IN ('primary_owner', 'partner')
         OR (reopening.managers_may_fix AND actor_role = 'manager')) THEN
        RAISE EXCEPTION 'This month is closed.' USING ERRCODE = 'BM423', CONSTRAINT = 'month_closed',
          DETAIL = 'Only the owner can reopen it (Reports, Months).';
      END IF;
      IF area IS NULL OR area = 'operations' THEN
        area := CASE WHEN (SELECT o.kind FROM bm.operation_records o WHERE o.tenant_id = (r->>'tenant_id')::uuid
                            AND o.id = (r->>'operation_record_id')::uuid) = 'safe_drop' THEN 'cash' ELSE 'payouts' END;
      END IF;
      INSERT INTO bm.closed_month_changes (tenant_id, location_id, month, business_date, reopening_id, area, record_type, record_id,
                                           operation, actor_id, before, after)
      VALUES ((r->>'tenant_id')::uuid, loc, date_trunc('month', d)::date, d, reopening.id, area, TG_TABLE_NAME,
              COALESCE((r->>'operation_record_id')::uuid, (r->>'time_log_id')::uuid, (r->>'unscheduled_work_id')::uuid, (r->>'id')::uuid),
              TG_OP, actor, old_row, new_row);
      -- Tell the station's accountants: one email per reopening, the in-app list shows each change.
      FOR acct IN SELECT a.id, a.tenant_id FROM bm.accountant_access a
                   WHERE a.tenant_id = (r->>'tenant_id')::uuid AND a.status = 'active'
                     AND (a.ends_on IS NULL OR a.ends_on >= bm.accountant_today(a.tenant_id))
                     AND EXISTS (SELECT 1 FROM bm.accountant_locations(a.tenant_id, a.id) x WHERE x.location_id = loc) LOOP
        -- One email gathers the changes made close together: each change moves the send 5 minutes later.
        INSERT INTO bm.accountant_mail_queue (tenant_id, access_id, reopening_id, available_at)
        VALUES (acct.tenant_id, acct.id, reopening.id, clock_timestamp() + interval '5 minutes')
        ON CONFLICT (tenant_id, access_id, reopening_id) WHERE settled_at IS NULL AND lease_token IS NULL
        DO UPDATE SET available_at = clock_timestamp() + interval '5 minutes';
      END LOOP;
    END LOOP;
  END LOOP;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $$;

-- One line of the email: what the record is, and its value before and after.
CREATE FUNCTION bm.closed_change_summary(x bm.closed_month_changes) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  b jsonb := x.before; a jsonb := x.after; r jsonb := COALESCE(x.after, x.before); label text; before_text text; after_text text;
  rev record; prev record; vendor text;
BEGIN
  IF x.record_type = 'operation_record_revisions' THEN
    SELECT p.purpose, p.amount_minor_units, p.vendor_id, p.other_vendor_name_snapshot INTO rev
      FROM bm.payout_revisions p WHERE p.tenant_id = x.tenant_id AND p.operation_revision_id = (r->>'id')::uuid;
    IF FOUND THEN
      SELECT v.name INTO vendor FROM bm.permanent_vendors v WHERE v.tenant_id = x.tenant_id AND v.id = rev.vendor_id;
      label := CASE rev.purpose WHEN 'Vendor' THEN 'Vendor payout · ' || COALESCE(vendor, rev.other_vendor_name_snapshot, 'Vendor')
                                 WHEN 'Payroll' THEN 'Employee payout' ELSE 'Owner expense' END;
      SELECT p.amount_minor_units INTO prev FROM bm.payout_revisions p
       WHERE p.tenant_id = x.tenant_id AND p.operation_revision_id = (r->>'predecessor_revision_id')::uuid;
    ELSE
      SELECT 'Safe drop · ' || s.category AS label, s.amount_minor_units INTO rev
        FROM bm.safe_drop_revisions s WHERE s.tenant_id = x.tenant_id AND s.operation_revision_id = (r->>'id')::uuid;
      label := COALESCE(rev.label, 'Payout');
      SELECT s.amount_minor_units INTO prev FROM bm.safe_drop_revisions s
       WHERE s.tenant_id = x.tenant_id AND s.operation_revision_id = (r->>'predecessor_revision_id')::uuid;
    END IF;
    before_text := CASE WHEN prev.amount_minor_units IS NULL THEN 'New record' ELSE bm.closed_change_money(prev.amount_minor_units) END;
    after_text := CASE WHEN r->>'state' = 'cancelled' THEN 'Cancelled'
                       WHEN rev.amount_minor_units IS NULL THEN 'Changed' ELSE bm.closed_change_money(rev.amount_minor_units) END;
    RETURN jsonb_build_object('label', label, 'before', before_text, 'after', after_text);
  END IF;

  label := CASE x.record_type
    WHEN 'cash_movements' THEN CASE r->>'kind' WHEN 'pickup' THEN 'Cash pickup' WHEN 'convert' THEN 'Cash change' ELSE 'Cash transfer' END
    WHEN 'ebt_entries' THEN 'EBT · ' || COALESCE(r->>'shift_label', 'shift')
    WHEN 'fuel_ledger_days' THEN 'Fuel · ' || bm.closed_change_grade(r->>'product')
    WHEN 'fuel_ledger_deliveries' THEN 'Fuel delivery · ' || bm.closed_change_grade(r->>'product')
    WHEN 'fuel_ledger_edits' THEN 'Fuel · ' || bm.closed_change_grade(r->>'product') || ' · ' || initcap(r->>'field')
    WHEN 'lottery_closings' THEN 'Lottery closing number'
    WHEN 'lottery_days' THEN 'Lottery day'
    WHEN 'pos_docs' THEN 'POS day report'
    WHEN 'pnc_receipts' THEN 'PNC receipt'
    WHEN 'time_log_revisions' THEN 'Hours'
    WHEN 'unscheduled_work_revisions' THEN 'Extra work hours'
    ELSE 'Record' END;

  IF x.record_type = 'fuel_ledger_edits' THEN
    RETURN jsonb_build_object('label', label,
      'before', COALESCE(bm.closed_change_gallons((r->>'original')::bigint), '—'),
      'after', COALESCE(bm.closed_change_gallons((r->>'value')::bigint), '—'));
  END IF;

  -- The figures a person reads, in the order they appear on the page.
  WITH k(ord, key, name, kind) AS (VALUES
      (1, 'amount_cents', 'Amount', 'money'), (2, 'cents', 'Amount', 'money'), (3, 'total_cents', 'Total', 'money'),
      (4, 'lotto_register', 'Lotto register', 'money'), (5, 'lotto_actual', 'Lotto actual', 'money'),
      (6, 'scratch_register', 'Scratch register', 'money'), (7, 'payout_register', 'Payout register', 'money'),
      (8, 'payout_actual', 'Payout actual', 'money'), (9, 'closing_number', 'Closing number', 'number'),
      (10, 'opening_override', 'Opening', 'gallons'), (11, 'delivered_override', 'Delivered', 'gallons'),
      (12, 'sold', 'Sold', 'gallons'), (13, 'sold_override', 'Sold', 'gallons'), (14, 'closing', 'Closing', 'gallons'),
      (15, 'water', 'Water', 'gallons'), (16, 'gross', 'Gross', 'gallons'), (17, 'net', 'Net', 'gallons')),
  v AS (SELECT k.ord, k.name,
               CASE k.kind WHEN 'money' THEN bm.closed_change_money((b->>k.key)::bigint)
                           WHEN 'gallons' THEN bm.closed_change_gallons((b->>k.key)::bigint) ELSE b->>k.key END bv,
               CASE k.kind WHEN 'money' THEN bm.closed_change_money((a->>k.key)::bigint)
                           WHEN 'gallons' THEN bm.closed_change_gallons((a->>k.key)::bigint) ELSE a->>k.key END av
          FROM k WHERE (b ? k.key OR a ? k.key) AND (b->k.key IS DISTINCT FROM a->k.key))
  SELECT string_agg(v.name || ' ' || COALESCE(v.bv, '—'), ' · ' ORDER BY v.ord),
         string_agg(v.name || ' ' || COALESCE(v.av, '—'), ' · ' ORDER BY v.ord) INTO before_text, after_text FROM v;

  IF x.operation = 'INSERT' THEN before_text := 'New record'; END IF;
  IF x.operation = 'DELETE' OR a->>'status' IN ('cancelled', 'deleted') OR a->>'state' = 'undone' THEN
    after_text := CASE WHEN a->>'state' = 'undone' THEN 'Undone' WHEN a->>'status' = 'cancelled' THEN 'Cancelled' ELSE 'Removed' END;
  END IF;
  RETURN jsonb_build_object('label', label, 'before', COALESCE(before_text, '—'), 'after', COALESCE(after_text, 'Changed'));
END $$;

CREATE FUNCTION bm.closed_change_money(cents bigint) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT CASE WHEN cents IS NULL THEN NULL ELSE '$' || to_char(cents / 100.0, 'FM999,999,999,990.00') END
$$;
CREATE FUNCTION bm.closed_change_gallons(gallons bigint) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT CASE WHEN gallons IS NULL THEN NULL ELSE to_char(gallons, 'FM999,999,990') || ' gal' END
$$;
CREATE FUNCTION bm.closed_change_grade(product text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT CASE product WHEN 'regular' THEN 'Regular (87)' WHEN 'mid' THEN 'Mid-grade (89)' WHEN 'premium' THEN 'Premium (93)'
                      WHEN 'diesel' THEN 'Diesel' ELSE COALESCE(product, 'Fuel') END
$$;

-- The worker claims one email with what it should say. An email with nothing the accountant may see is settled unsent.
DROP FUNCTION bm.accountant_mail_claim();
CREATE FUNCTION bm.accountant_mail_claim() RETURNS TABLE(id uuid, tenant_id uuid, email text, token uuid, content jsonb)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE q record; t uuid; acct record; reopening bm.month_reopenings; loc record; since timestamptz; upto timestamptz; items jsonb; total integer;
BEGIN
  IF current_setting('role', true) IS DISTINCT FROM 'bm_worker' THEN RAISE EXCEPTION 'worker only' USING ERRCODE = 'BM403'; END IF;
  LOOP
    SELECT m.* INTO q FROM bm.accountant_mail_queue m
     WHERE m.settled_at IS NULL AND m.available_at <= clock_timestamp() AND (m.lease_until IS NULL OR m.lease_until < clock_timestamp())
     ORDER BY m.available_at FOR UPDATE SKIP LOCKED LIMIT 1;
    IF NOT FOUND THEN RETURN; END IF;
    upto := clock_timestamp();
    SELECT a.areas, u.email INTO acct FROM bm.accountant_access a JOIN bm_auth.users u ON u.id = a.user_id
     WHERE a.tenant_id = q.tenant_id AND a.id = q.access_id;
    SELECT * INTO reopening FROM bm.month_reopenings r WHERE r.tenant_id = q.tenant_id AND r.id = q.reopening_id;
    SELECT l.name, l.timezone INTO loc FROM bm.locations l WHERE l.tenant_id = q.tenant_id AND l.id = reopening.location_id;
    -- What earlier emails for this reopening already listed.
    SELECT max(m.sent_through) INTO since FROM bm.accountant_mail_queue m
     WHERE m.tenant_id = q.tenant_id AND m.access_id = q.access_id AND m.reopening_id = q.reopening_id
       AND m.settled_at IS NOT NULL AND m.outcome IS DISTINCT FROM 'merged';
    SELECT count(*)::integer, COALESCE(jsonb_agg(item ORDER BY at) FILTER (WHERE n <= 10), '[]') INTO total, items FROM (
      SELECT x.changed_at at, row_number() OVER (ORDER BY x.changed_at, x.id) n,
             bm.closed_change_summary(x) || jsonb_build_object(
               'day', to_char(x.business_date, 'FMDD Mon'),
               'who', CASE (SELECT mm.role FROM bm.tenant_memberships mm WHERE mm.tenant_id = x.tenant_id AND mm.user_id = x.actor_id
                             ORDER BY mm.status = 'active' DESC LIMIT 1)
                        WHEN 'manager' THEN 'Manager' WHEN 'partner' THEN 'Partner' ELSE 'Owner' END,
               'when', to_char(x.changed_at AT TIME ZONE loc.timezone, 'FMDD Mon YYYY, FMHH12:MI AM')) item
        FROM bm.closed_month_changes x
       WHERE x.tenant_id = q.tenant_id AND x.reopening_id = q.reopening_id AND x.area = ANY(acct.areas)
         AND x.changed_at > COALESCE(since, '-infinity'::timestamptz) AND x.changed_at <= upto) z;
    IF total = 0 OR acct.email IS NULL THEN
      UPDATE bm.accountant_mail_queue m SET settled_at = clock_timestamp(), outcome = 'nothing_to_send', sent_through = upto
       WHERE m.tenant_id = q.tenant_id AND m.id = q.id;
      CONTINUE;
    END IF;
    t := gen_random_uuid();
    UPDATE bm.accountant_mail_queue m SET lease_token = t, lease_until = clock_timestamp() + interval '2 minutes',
           attempts = m.attempts + 1, sent_through = upto
     WHERE m.tenant_id = q.tenant_id AND m.id = q.id;
    RETURN QUERY SELECT q.id, q.tenant_id, acct.email, t, jsonb_build_object(
      'month', to_char(reopening.month, 'FMMonth YYYY'), 'location', loc.name, 'reason', reopening.reason,
      'total', total, 'items', items);
    RETURN;
  END LOOP;
END $$;

-- A retry that would wait beside a newer email for the same reopening joins it: the newer one lists both.
CREATE OR REPLACE FUNCTION bm.accountant_mail_settle(requested_id uuid, requested_token uuid, requested_outcome text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE q bm.accountant_mail_queue; retry boolean;
BEGIN
  IF current_setting('role', true) IS DISTINCT FROM 'bm_worker' THEN RAISE EXCEPTION 'worker only' USING ERRCODE = 'BM403'; END IF;
  SELECT * INTO q FROM bm.accountant_mail_queue m
   WHERE m.id = requested_id AND m.lease_token = requested_token AND m.settled_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  retry := requested_outcome = 'retryable' AND q.attempts < 5;
  IF retry AND EXISTS (SELECT 1 FROM bm.accountant_mail_queue m WHERE m.tenant_id = q.tenant_id AND m.access_id = q.access_id
                         AND m.reopening_id = q.reopening_id AND m.settled_at IS NULL AND m.lease_token IS NULL AND m.id <> q.id) THEN
    UPDATE bm.accountant_mail_queue m SET settled_at = clock_timestamp(), outcome = 'merged', lease_token = NULL, lease_until = NULL
     WHERE m.tenant_id = q.tenant_id AND m.id = q.id;
    RETURN true;
  END IF;
  UPDATE bm.accountant_mail_queue m SET
    settled_at = CASE WHEN retry THEN NULL ELSE clock_timestamp() END,
    available_at = clock_timestamp() + make_interval(mins => 5 * m.attempts),
    sent_through = CASE WHEN retry THEN NULL ELSE m.sent_through END,
    outcome = requested_outcome, lease_token = NULL, lease_until = NULL
   WHERE m.tenant_id = q.tenant_id AND m.id = q.id;
  RETURN true;
END $$;

DO $own$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY['bm.closed_change_summary(bm.closed_month_changes)', 'bm.closed_change_money(bigint)',
                           'bm.closed_change_gallons(bigint)', 'bm.closed_change_grade(text)'] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, bm_app, bm_worker', f);
  END LOOP;
  ALTER FUNCTION bm.accountant_mail_claim() OWNER TO bm_queue_executor;
  REVOKE ALL ON FUNCTION bm.accountant_mail_claim() FROM PUBLIC, bm_app;
  GRANT EXECUTE ON FUNCTION bm.accountant_mail_claim() TO bm_worker;
END $own$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
