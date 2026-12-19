-- Which day's PNC report? (owner, 19 Dec 2026; claude/DAILY-TRANSACTIONS-REDESIGN-2026-12-19.md)
--
--   * Money recorded as Weekend Safe Drop or 1's and 5's can be changed to PNC. Until now the app put it on the PNC
--     day of the moment it was dropped, without asking. The person now chooses the day, and the choice is stored
--     (safe_drop_revisions.pnc_day). Nothing is worked out for them: a change to PNC without a day is refused
--     (pnc_day_required).
--   * An entry that is already PNC can be moved to another PNC day the same way.
--   * The entry keeps its business day. Only the PNC side reads pnc_day: the PNC day and month, the comparison a
--     reason is written for, receipts and their notices, the accountant's PNC days and the older PNC windows. A PNC
--     entry without a chosen day still counts on the day it was dropped, so nothing recorded before this changes.
--   * Any PNC day up to the one open now can be chosen, Saturdays and Sundays included (owner, 19 Dec 2026), if its
--     month is open. A closed month follows the same rule as everything else in it (migration 166), and a change in a
--     reopened month is logged for the accountant.
--   * Money that already left the Weekend or 1's and 5's balance (joined PNC, was picked up or transferred) can't be
--     changed to PNC too: it would count twice.
--   * A later correction or a cancellation keeps the chosen day unless the person chooses another.
--   * Fixing a difference: the day read names entries that could explain it, says which drops were changed to PNC and
--     by whom, and a manager can correct the total of a receipt that was read wrong (it was only possible for receipts
--     that could not be read). The earlier totals stay listed.
-- Append-only: earlier migrations are untouched; existing functions are patched with exact anchors.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

ALTER TABLE bm.safe_drop_revisions ADD COLUMN pnc_day date;
ALTER TABLE bm.safe_drop_revisions ADD CONSTRAINT safe_drop_pnc_day_only_for_pnc CHECK (pnc_day IS NULL OR category = 'PNC Safe');
CREATE INDEX safe_drop_revisions_pnc_day ON bm.safe_drop_revisions (tenant_id, location_id, pnc_day) WHERE pnc_day IS NOT NULL;
UPDATE bm.customer_export_registry SET columns = columns || ARRAY['pnc_day']::text[] WHERE schema_name = 'bm' AND table_name = 'safe_drop_revisions';

-- The PNC day a drop counts on: the chosen one, else the day it was dropped.
CREATE FUNCTION bm.pnc_drop_day(at_instant timestamptz, chosen date, tz text, cutoff time) RETURNS date
LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT COALESCE(chosen, bm.pnc_receipt_date(at_instant, tz, cutoff))
$$;
-- The same, as an instant, for the older PNC windows that compare times: a chosen day counts just before that day ends.
CREATE FUNCTION bm.pnc_drop_at(t uuid, loc uuid, at_instant timestamptz, chosen date) RETURNS timestamptz
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT CASE WHEN chosen IS NULL THEN at_instant ELSE
    (SELECT ((chosen + bm.pnc_cutoff(t, loc)) AT TIME ZONE l.timezone) - interval '1 second' FROM bm.locations l WHERE l.tenant_id = t AND l.id = loc) END
$$;
ALTER FUNCTION bm.pnc_drop_day(timestamptz, date, text, time) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.pnc_drop_at(uuid, uuid, timestamptz, date) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.pnc_drop_day(timestamptz, date, text, time), bm.pnc_drop_at(uuid, uuid, timestamptz, date) FROM PUBLIC;

-- A change to one PNC day by one person: refused in a closed month unless it is reopened for them, and then logged.
CREATE FUNCTION bm.pnc_day_month_guard(t uuid, loc uuid, d date, actor uuid, record uuid, before jsonb, after jsonb) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE reopening bm.month_reopenings; actor_role text;
BEGIN
  IF d IS NULL OR NOT bm.month_is_closed(t, loc, d) THEN RETURN; END IF;
  reopening := bm.month_open_reopening(t, loc, d);
  SELECT m.role INTO actor_role FROM bm.tenant_memberships m WHERE m.tenant_id = t AND m.user_id = actor AND m.status = 'active';
  IF reopening.id IS NULL OR NOT (COALESCE(actor_role, '') IN ('primary_owner', 'partner') OR (reopening.managers_may_fix AND COALESCE(actor_role, '') = 'manager')) THEN
    RAISE EXCEPTION 'This month is closed.' USING ERRCODE = 'BM423', CONSTRAINT = 'month_closed',
      DETAIL = 'Only the owner can reopen it (Reports, Months).';
  END IF;
  INSERT INTO bm.closed_month_changes (tenant_id, location_id, month, business_date, reopening_id, area, record_type, record_id, operation, actor_id, before, after)
  VALUES (t, loc, date_trunc('month', d)::date, d, reopening.id, 'cash', 'safe_drop_revisions', record, 'INSERT', actor, before, after);
  INSERT INTO bm.accountant_mail_queue (tenant_id, access_id, reopening_id, available_at)
  SELECT a.tenant_id, a.id, reopening.id, clock_timestamp() + interval '5 minutes' FROM bm.accountant_access a
   WHERE a.tenant_id = t AND a.status = 'active' AND (a.ends_on IS NULL OR a.ends_on >= bm.accountant_today(a.tenant_id))
     AND EXISTS (SELECT 1 FROM bm.accountant_locations(a.tenant_id, a.id) x WHERE x.location_id = loc)
  ON CONFLICT (tenant_id, access_id, reopening_id) WHERE settled_at IS NULL AND lease_token IS NULL
  DO UPDATE SET available_at = clock_timestamp() + interval '5 minutes';
END $$;
ALTER FUNCTION bm.pnc_day_month_guard(uuid, uuid, date, uuid, uuid, jsonb, jsonb) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.pnc_day_month_guard(uuid, uuid, date, uuid, uuid, jsonb, jsonb) FROM PUBLIC;

-- One point for every writer of a safe drop revision (correction and cancellation): which PNC day it counts on.
-- bm.safe_drop_pnc_day holds what the person chose for this command: a date, 'none' (asked, nothing chosen), or unset
-- (a caller from before this migration, which keeps the old rule).
CREATE FUNCTION bm.safe_drop_pnc_day() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  asked text := NULLIF(current_setting('bm.safe_drop_pnc_day', true), ''); chosen date; prior record; mine record;
  zone text; cut time; today date; old_day date; new_day date; money_kind text; since timestamptz; gone bm.cash_movements%ROWTYPE; settings bm.cash_recon_settings%ROWTYPE; entry_month date;
BEGIN
  NEW.pnc_day := NULL;
  SELECT v.state, v.actor_user_id, v.predecessor_revision_id INTO mine FROM bm.operation_record_revisions v
   WHERE v.tenant_id = NEW.tenant_id AND v.id = NEW.operation_revision_id;
  IF mine.predecessor_revision_id IS NULL THEN RETURN NEW; END IF;
  SELECT s.*, v.state INTO prior FROM bm.safe_drop_revisions s
    JOIN bm.operation_record_revisions v ON v.tenant_id = s.tenant_id AND v.id = s.operation_revision_id
   WHERE s.tenant_id = NEW.tenant_id AND s.operation_revision_id = mine.predecessor_revision_id;
  IF NOT FOUND THEN RETURN NEW; END IF;
  IF asked IS NOT NULL AND asked <> 'none' THEN chosen := asked::date; END IF;
  SELECT l.timezone INTO zone FROM bm.locations l WHERE l.tenant_id = NEW.tenant_id AND l.id = NEW.location_id;
  cut := bm.pnc_cutoff(NEW.tenant_id, NEW.location_id);
  today := bm.pnc_receipt_date(clock_timestamp(), zone, cut);

  IF NEW.category = 'PNC Safe' THEN
    IF mine.state = 'active' AND prior.category <> 'PNC Safe' AND chosen IS NULL AND asked = 'none' THEN
      RAISE EXCEPTION 'PNC day required' USING ERRCODE = 'BM422', CONSTRAINT = 'pnc_day_required';
    END IF;
    IF chosen IS NOT NULL AND (chosen > today OR chosen < today - 366) THEN
      RAISE EXCEPTION 'PNC day out of range' USING ERRCODE = 'BM422', CONSTRAINT = 'pnc_day_range';
    END IF;
    NEW.pnc_day := COALESCE(chosen, CASE WHEN prior.category = 'PNC Safe' THEN prior.pnc_day END);
  END IF;

  -- The PNC days this change touches must be open. The month of the entry's own business day is already checked and
  -- logged by month_guard on operation_record_revisions.
  SELECT date_trunc('month', b.business_date)::date INTO entry_month FROM bm.business_days b WHERE b.tenant_id = NEW.tenant_id AND b.id = NEW.business_day_id;
  old_day := CASE WHEN prior.category = 'PNC Safe' AND prior.state = 'active' THEN bm.pnc_drop_day(prior.occurred_at, prior.pnc_day, zone, cut) END;
  new_day := CASE WHEN NEW.category = 'PNC Safe' AND mine.state = 'active' THEN bm.pnc_drop_day(NEW.occurred_at, NEW.pnc_day, zone, cut) END;
  IF old_day IS DISTINCT FROM new_day OR prior.amount_minor_units <> NEW.amount_minor_units THEN
    IF date_trunc('month', old_day) <> entry_month THEN
      PERFORM bm.pnc_day_month_guard(NEW.tenant_id, NEW.location_id, old_day, mine.actor_user_id, NEW.operation_record_id, to_jsonb(prior), to_jsonb(NEW));
    END IF;
    IF date_trunc('month', new_day) <> entry_month AND (old_day IS NULL OR date_trunc('month', old_day) <> date_trunc('month', new_day)) THEN
      PERFORM bm.pnc_day_month_guard(NEW.tenant_id, NEW.location_id, new_day, mine.actor_user_id, NEW.operation_record_id, to_jsonb(prior), to_jsonb(NEW));
    END IF;
  END IF;

  -- Weekend or 1's and 5's money that already left its balance can't go to PNC again.
  IF new_day IS NOT NULL AND prior.category <> 'PNC Safe' AND prior.state = 'active' THEN
    PERFORM bm.cash_lock(NEW.location_id, NULL);
    SELECT * INTO settings FROM bm.cash_recon_settings c WHERE c.tenant_id = NEW.tenant_id AND c.location_id = NEW.location_id;
    IF FOUND AND prior.occurred_at >= (settings.start_date::timestamp AT TIME ZONE zone) THEN
      money_kind := bm.cash_drop_type(prior.category, prior.occurred_at, zone, settings.weekend_mode);
      -- Since when the entry has been this kind of money.
      SELECT min(v.saved_at) INTO since FROM bm.operation_record_revisions v
       WHERE v.tenant_id = NEW.tenant_id AND v.operation_record_id = NEW.operation_record_id AND v.id <> NEW.operation_revision_id
         AND v.version > COALESCE((SELECT max(w.version) FROM bm.operation_record_revisions w
               JOIN bm.safe_drop_revisions x ON x.tenant_id = w.tenant_id AND x.operation_revision_id = w.id
              WHERE w.tenant_id = NEW.tenant_id AND w.operation_record_id = NEW.operation_record_id AND w.id <> NEW.operation_revision_id
                AND bm.cash_drop_type(x.category, x.occurred_at, zone, settings.weekend_mode) IS DISTINCT FROM money_kind), 0);
      -- A movement that emptied the balance after that took this money with it.
      SELECT * INTO gone FROM bm.cash_movements m WHERE m.tenant_id = NEW.tenant_id AND m.from_location = NEW.location_id AND m.from_type = money_kind
         AND m.state = 'active' AND m.created_at >= since AND m.cents >= m.from_before ORDER BY m.created_at LIMIT 1;
      IF gone.id IS NOT NULL AND gone.to_type = 'pnc' THEN
        RAISE EXCEPTION 'Already on a PNC report' USING ERRCODE = 'BM409', CONSTRAINT = 'safe_drop_already_pnc', DETAIL = gone.pnc_date::text;
      END IF;
      IF gone.id IS NOT NULL OR bm.cash_balance(NEW.tenant_id, NEW.location_id, money_kind) < prior.amount_minor_units THEN
        RAISE EXCEPTION 'Money already moved' USING ERRCODE = 'BM409', CONSTRAINT = 'safe_drop_money_moved';
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END $$;
ALTER FUNCTION bm.safe_drop_pnc_day() OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.safe_drop_pnc_day() FROM PUBLIC;
CREATE TRIGGER safe_drop_pnc_day BEFORE INSERT ON bm.safe_drop_revisions FOR EACH ROW EXECUTE FUNCTION bm.safe_drop_pnc_day();

-- The correction with the chosen PNC day. NULL means nothing was chosen: refused when the entry becomes PNC, otherwise
-- the entry keeps the day it has. The fifteen-argument form stays for callers that don't ask.
CREATE FUNCTION bm.correct_safe_drop(requested_session_id uuid, requested_support_grant_id uuid, requested_location_id uuid, requested_record_id uuid,
  expected_version integer, expected_revision_id uuid, requested_occurred_at timestamptz, requested_source_utc_offset_minutes smallint, requested_notes text,
  requested_evidence_ids uuid[], requested_category text, requested_currency text, requested_amount_minor_units text, requested_pnc_machine_id uuid,
  command_key text, requested_pnc_day date) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE result jsonb;
BEGIN
  IF requested_pnc_day IS NOT NULL AND requested_category IS DISTINCT FROM 'PNC Safe' THEN
    RAISE EXCEPTION 'PNC day without PNC' USING ERRCODE = 'BM422', CONSTRAINT = 'pnc_day_range';
  END IF;
  PERFORM set_config('bm.safe_drop_pnc_day', COALESCE(requested_pnc_day::text, 'none'), true);
  result := bm.correct_safe_drop(requested_session_id, requested_support_grant_id, requested_location_id, requested_record_id, expected_version,
    expected_revision_id, requested_occurred_at, requested_source_utc_offset_minutes, requested_notes, requested_evidence_ids, requested_category,
    requested_currency, requested_amount_minor_units, requested_pnc_machine_id, command_key);
  PERFORM set_config('bm.safe_drop_pnc_day', '', true);
  -- A retry answers with the first result; the same key with another day is a different request.
  IF requested_pnc_day IS NOT NULL AND (result->'safeDrop'->>'pncDay')::date IS DISTINCT FROM requested_pnc_day THEN
    RAISE EXCEPTION 'idempotency key conflicts with another request' USING ERRCODE = '23505';
  END IF;
  RETURN result;
END $$;
ALTER FUNCTION bm.correct_safe_drop(uuid, uuid, uuid, uuid, integer, uuid, timestamptz, smallint, text, uuid[], text, text, text, uuid, text, date) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.correct_safe_drop(uuid, uuid, uuid, uuid, integer, uuid, timestamptz, smallint, text, uuid[], text, text, text, uuid, text, date) FROM PUBLIC, bm_worker;
GRANT EXECUTE ON FUNCTION bm.correct_safe_drop(uuid, uuid, uuid, uuid, integer, uuid, timestamptz, smallint, text, uuid[], text, text, text, uuid, text, date) TO bm_app;

-- Active PNC drops per PNC day, by the day they count on.
CREATE OR REPLACE FUNCTION bm.pnc_day_drops(t uuid, loc uuid, from_date date, through_date date, tz text, cutoff time)
RETURNS TABLE (receipt_date date, cents bigint, drops integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT q.receipt_date, sum(q.cents)::bigint, sum(q.drops)::integer FROM (
    SELECT bm.pnc_drop_day(s.occurred_at, s.pnc_day, tz, cutoff) AS receipt_date, s.amount_minor_units AS cents, 1 AS drops
      FROM bm.safe_drop_revisions s
      JOIN bm.operation_records h ON h.tenant_id = s.tenant_id AND h.id = s.operation_record_id
       AND h.current_revision_id = s.operation_revision_id AND h.current_state = 'active'
     WHERE s.tenant_id = t AND s.location_id = loc AND s.category = 'PNC Safe'
       AND ((s.pnc_day IS NULL AND s.occurred_at >= ((from_date - 1) + cutoff) AT TIME ZONE tz AND s.occurred_at < (through_date + cutoff) AT TIME ZONE tz)
         OR s.pnc_day BETWEEN from_date AND through_date)
    UNION ALL
    SELECT m.pnc_date, m.cents, 0 FROM bm.cash_movements m
     WHERE m.tenant_id = t AND m.to_location = loc AND m.to_type = 'pnc' AND m.state = 'active'
       AND m.pnc_date BETWEEN from_date AND through_date) q
   GROUP BY 1
$function$;

-- Entries that could explain a day's difference: one with exactly the missing (or extra) amount. Nothing is decided here.
--   receipt higher: a drop of that amount kept as Weekend or 1's and 5's around that day, or a PNC drop of that amount
--                   counted on the day before or after;
--   receipt lower:  a PNC drop of that amount counted on this day (twice the same amount first: typed twice).
CREATE FUNCTION bm.pnc_day_likely(t uuid, loc uuid, d date, difference bigint) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  WITH place AS (SELECT l.timezone AS tz, bm.pnc_cutoff(t, loc) AS cut FROM bm.locations l WHERE l.tenant_id = t AND l.id = loc),
  near AS (
    SELECT h.id, s.category, s.occurred_at, s.amount_minor_units AS cents, b.business_date,
      CASE WHEN s.category = 'PNC Safe' THEN bm.pnc_drop_day(s.occurred_at, s.pnc_day, place.tz, place.cut) ELSE bm.pnc_receipt_date(s.occurred_at, place.tz, place.cut) END AS on_day,
      COALESCE((SELECT bm.pnc_user_name(m.user_id) FROM bm.tenant_memberships m WHERE h.original_author_kind = 'tenant_membership' AND m.tenant_id = t AND m.id = h.original_author_id), 'Someone') AS person
      FROM place, bm.safe_drop_revisions s
      JOIN bm.operation_records h ON h.tenant_id = s.tenant_id AND h.id = s.operation_record_id AND h.current_revision_id = s.operation_revision_id AND h.current_state = 'active'
      JOIN bm.business_days b ON b.tenant_id = s.tenant_id AND b.id = s.business_day_id
     WHERE s.tenant_id = t AND s.location_id = loc AND s.amount_minor_units = abs(difference) AND difference <> 0
       AND (s.occurred_at BETWEEN ((d - 3)::timestamp AT TIME ZONE place.tz) AND ((d + 3)::timestamp AT TIME ZONE place.tz) OR s.pnc_day BETWEEN d - 1 AND d + 1)),
  picked AS (
    SELECT n.*, CASE WHEN difference < 0 THEN CASE WHEN count(*) OVER () > 1 THEN 'twice' ELSE 'extra' END WHEN n.category = 'PNC Safe' THEN 'other_day' ELSE 'other_type' END AS why
      FROM near n
     WHERE CASE WHEN difference < 0 THEN n.category = 'PNC Safe' AND n.on_day = d
                WHEN n.category = 'PNC Safe' THEN n.on_day IN (d - 1, d + 1) ELSE n.on_day BETWEEN d - 1 AND d + 1 END)
  SELECT COALESCE(jsonb_agg(jsonb_build_object('id', p.id, 'why', p.why, 'category', p.category, 'cents', p.cents, 'at', bm.operations_utc_text(p.occurred_at),
      'business_date', p.business_date, 'pnc_day', CASE WHEN p.category = 'PNC Safe' THEN p.on_day END, 'person', p.person)
      ORDER BY abs(p.on_day - d), (p.category = 'PNC Safe'), p.occurred_at DESC), '[]'::jsonb)
    FROM (SELECT * FROM picked ORDER BY abs(on_day - d), (category = 'PNC Safe'), occurred_at DESC LIMIT 3) p
$$;

-- For a PNC drop that was not recorded as PNC on this day: what it was, who changed it and when.
CREATE FUNCTION bm.pnc_drop_change(t uuid, record uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  WITH chain AS (
    SELECT v.version, v.saved_at, v.actor_user_id, s.category, s.pnc_day,
      lag(s.category) OVER w AS was_category, lag(s.pnc_day) OVER w AS was_day, lag(s.occurred_at) OVER w AS was_at
      FROM bm.operation_record_revisions v JOIN bm.safe_drop_revisions s ON s.tenant_id = v.tenant_id AND s.operation_revision_id = v.id
     WHERE v.tenant_id = t AND v.operation_record_id = record WINDOW w AS (ORDER BY v.version))
  SELECT jsonb_build_object('was', c.was_category, 'was_pnc_day', CASE WHEN c.was_category = 'PNC Safe' THEN
      (SELECT bm.pnc_drop_day(c.was_at, c.was_day, l.timezone, bm.pnc_cutoff(t, l.id)) FROM bm.operation_records h
         JOIN bm.locations l ON l.tenant_id = h.tenant_id AND l.id = h.location_id WHERE h.tenant_id = t AND h.id = record) END,
      'by', bm.pnc_user_name(c.actor_user_id), 'at', bm.operations_utc_text(c.saved_at))
    FROM chain c WHERE c.category = 'PNC Safe' AND (c.was_category <> 'PNC Safe' OR (c.was_category = 'PNC Safe' AND c.pnc_day IS DISTINCT FROM c.was_day))
   ORDER BY c.version DESC LIMIT 1
$$;
ALTER FUNCTION bm.pnc_day_likely(uuid, uuid, date, bigint) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.pnc_drop_change(uuid, uuid) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.pnc_day_likely(uuid, uuid, date, bigint), bm.pnc_drop_change(uuid, uuid) FROM PUBLIC;

-- A saved receipt whose total was read wrong: a manager or owner types the total on the photo. The photo, day and
-- report number stay; the printed cashier lines no longer add up to the total, so they are dropped.
CREATE FUNCTION bm.pnc_receipt_correct(session_id uuid, loc uuid, receipt uuid, expected integer, cents bigint) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE ctx record; r bm.pnc_receipts%ROWTYPE; before bigint;
BEGIN
  SELECT * INTO ctx FROM bm.pnc_days_ctx(session_id, NULL, loc, true);
  IF NOT ctx.manage THEN RAISE EXCEPTION 'PNC unavailable' USING ERRCODE = 'BM404'; END IF;
  IF cents IS NULL OR cents < 0 OR cents > 10000000000 THEN RAISE EXCEPTION 'PNC total' USING ERRCODE = 'BM422', CONSTRAINT = 'pnc_receipt_total'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('pnc-receipts:' || loc::text, 0));
  SELECT * INTO r FROM bm.pnc_receipts x WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.id = receipt FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'PNC unavailable' USING ERRCODE = 'BM404'; END IF;
  IF r.version <> expected OR r.state <> 'saved' THEN RAISE EXCEPTION 'PNC receipt changed' USING ERRCODE = 'BM409', CONSTRAINT = 'pnc_receipt_version'; END IF;
  IF r.total_cents = cents THEN RAISE EXCEPTION 'PNC total unchanged' USING ERRCODE = 'BM422', CONSTRAINT = 'pnc_receipt_same_total'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('pnc-day:' || loc::text || ':' || r.receipt_date::text, 0));
  before := r.total_cents;
  UPDATE bm.pnc_receipts x SET total_cents = cents, typed_by = ctx.actor_id, typed_at = clock_timestamp(), cashiers = '[]'::jsonb, version = x.version + 1
   WHERE x.tenant_id = ctx.tenant_id AND x.id = r.id RETURNING * INTO r;
  INSERT INTO bm.audit_events (tenant_id, id, location_id, actor_id, actor_kind, action, record_type, record_id, record_version, details)
  VALUES (ctx.tenant_id, gen_random_uuid(), loc, ctx.actor_id, 'user', 'pnc.receipt.corrected', 'pnc_receipt', r.id, r.version,
    jsonb_build_object('receipt_date', r.receipt_date, 'before_cents', before, 'total_cents', cents));
  PERFORM bm.pnc_day_alert(ctx.tenant_id, loc, r.id);
  RETURN bm.pnc_receipt_json(r);
END $$;
ALTER FUNCTION bm.pnc_receipt_correct(uuid, uuid, uuid, integer, bigint) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.pnc_receipt_correct(uuid, uuid, uuid, integer, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bm.pnc_receipt_correct(uuid, uuid, uuid, integer, bigint) TO bm_app;
-- In a reopened month the person who types or corrects the total makes the change, not whoever sent the photo.
DROP TRIGGER month_guard ON bm.pnc_receipts;
CREATE TRIGGER month_guard BEFORE INSERT OR UPDATE OR DELETE ON bm.pnc_receipts FOR EACH ROW
  EXECUTE FUNCTION bm.month_guard('col:receipt_date', 'location_id', 'typed_by,submitted_by', 'sales');

DO $patch$
DECLARE body text; spec text[]; n integer; specs text[] := ARRAY[
  ['bm.pnc_comparison(uuid,uuid,date)',
   $a$bm.pnc_receipt_date(s.occurred_at, l.timezone, bm.pnc_cutoff(t, loc)) = d$a$,
   $a$bm.pnc_drop_day(s.occurred_at, s.pnc_day, l.timezone, bm.pnc_cutoff(t, loc)) = d$a$],
  ['bm.pnc_auto_post_drops(uuid,uuid,uuid,timestamptz,timestamptz,text)',
   $a$start_at <= s.occurred_at AND s.occurred_at < end_at$a$,
   $a$start_at <= bm.pnc_drop_at(tenant, loc, s.occurred_at, s.pnc_day) AND bm.pnc_drop_at(tenant, loc, s.occurred_at, s.pnc_day) < end_at$a$],
  ['bm.pnc_comparison_inputs(uuid,uuid,uuid,jsonb)',
   $a$w.starts_at<=s.occurred_at AND s.occurred_at<w.ends_at$a$,
   $a$w.starts_at<=bm.pnc_drop_at(tenant,loc,s.occurred_at,s.pnc_day) AND bm.pnc_drop_at(tenant,loc,s.occurred_at,s.pnc_day)<w.ends_at$a$],
  ['bm.pnc_day_read(uuid,uuid,uuid,date)',
   $a$AND s.occurred_at >= ((d - 1) + ctx.cutoff) AT TIME ZONE ctx.tz AND s.occurred_at < (d + ctx.cutoff) AT TIME ZONE ctx.tz)$a$,
   $a$AND ((s.pnc_day IS NULL AND s.occurred_at >= ((d - 1) + ctx.cutoff) AT TIME ZONE ctx.tz AND s.occurred_at < (d + ctx.cutoff) AT TIME ZONE ctx.tz) OR s.pnc_day = d))$a$],
  ['bm.pnc_day_read(uuid,uuid,uuid,date)',
   $a$SELECT s.occurred_at, s.amount_minor_units AS cents,$a$,
   $a$SELECT h.id, (SELECT b.business_date FROM bm.business_days b WHERE b.tenant_id = s.tenant_id AND b.id = s.business_day_id) AS business_date, s.occurred_at, s.amount_minor_units AS cents,$a$],
  ['bm.pnc_day_read(uuid,uuid,uuid,date)',
   $a$jsonb_build_object('at', bm.operations_utc_text(list.occurred_at), 'cents', list.cents, 'member', list.member,$a$,
   $a$jsonb_build_object('id', list.id, 'business_date', list.business_date, 'change', bm.pnc_drop_change(ctx.tenant_id, list.id), 'at', bm.operations_utc_text(list.occurred_at), 'cents', list.cents, 'member', list.member,$a$],
  ['bm.pnc_day_read(uuid,uuid,uuid,date)',
   $a$    'earlier', v_earlier, 'can_write', support_id IS NULL);$a$,
   $a$    'likely', CASE WHEN r.id IS NULL THEN '[]'::jsonb ELSE bm.pnc_day_likely(ctx.tenant_id, loc, d, r.total_cents - dropped) END,
    'total_changes', COALESCE((SELECT jsonb_agg(jsonb_build_object('before_cents', (e.details->>'before_cents')::bigint, 'total_cents', (e.details->>'total_cents')::bigint,
        'by', bm.pnc_user_name(e.actor_id), 'at', bm.operations_utc_text(e.recorded_at)) ORDER BY e.record_version DESC)
      FROM bm.audit_events e WHERE e.tenant_id = ctx.tenant_id AND e.record_type = 'pnc_receipt' AND e.record_id = r.id AND e.action = 'pnc.receipt.corrected'), '[]'::jsonb),
    'earlier', v_earlier, 'can_write', support_id IS NULL);$a$],
  ['bm.pnc_month_read(uuid,uuid,uuid,date)',
   $a$'can_upload', can_upload, 'setup', settings.site_name IS NOT NULL,$a$,
   $a$'can_upload', can_upload, 'closed', bm.month_is_closed(ctx.tenant_id, loc, first_day) AND (bm.month_open_reopening(ctx.tenant_id, loc, first_day)).id IS NULL, 'setup', settings.site_name IS NOT NULL,$a$],
  ['bm.project_safe_drop_revision(uuid,uuid,uuid)',
   $a$safe_drop.amount_minor_units, safe_drop.currency, safe_drop.pnc_machine_id$a$,
   $a$safe_drop.amount_minor_units, safe_drop.currency, safe_drop.pnc_machine_id, safe_drop.pnc_day,
         CASE WHEN safe_drop.category = 'PNC Safe' THEN (SELECT bm.pnc_drop_day(safe_drop.occurred_at, safe_drop.pnc_day, l.timezone, bm.pnc_cutoff(l.tenant_id, l.id))
           FROM bm.locations l WHERE l.tenant_id = safe_drop.tenant_id AND l.id = safe_drop.location_id) END AS counts_on$a$],
  ['bm.project_safe_drop_revision(uuid,uuid,uuid)',
   $a$'pncMachineId',row_data.pnc_machine_id$a$,
   $a$'pncMachineId',row_data.pnc_machine_id,'pncDay',row_data.counts_on,'pncDayChosen',row_data.pnc_day IS NOT NULL$a$]];
BEGIN
  FOREACH spec SLICE 1 IN ARRAY specs LOOP
    body := pg_get_functiondef(spec[1]::regprocedure);
    n := (length(body) - length(replace(body, spec[2], ''))) / length(spec[2]);
    IF n <> 1 THEN RAISE EXCEPTION 'Unexpected % definition (% matches): %', spec[1], n, spec[2]; END IF;
    EXECUTE replace(body, spec[2], spec[3]);
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', spec[1]);
  END LOOP;
END $patch$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
