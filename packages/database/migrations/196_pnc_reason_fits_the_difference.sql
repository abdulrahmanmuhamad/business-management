-- A PNC reason explains only the difference it was written for (audit FIN-E, 27 Nov 2026).
--
--   * Before: a reason was kept per day, so once a $10 shortfall was explained, a later $500 difference on the same day
--     (a corrected drop, a replaced receipt, an undone transfer) was shown as explained, raised no notice and closed
--     the open one.
--   * Now each reason keeps what it was written for: the receipt, its total and the drops at that moment. It counts as
--     explaining the day only while those still match (bm.pnc_reason_fits). Otherwise the day shows its difference
--     again and the reason is marked "written for an earlier difference", with its text and author kept, until someone
--     saves it again. Reasons written before this migration have nothing to match, so they show as earlier.
--   * Saving a reason can carry the difference the person saw; if it changed meanwhile, the save is refused.
--   * Clearing a reason failed: the executor had no DELETE on the table (audit note to FIN-E). It has it now.
--   * My Work (audit UXN-01): the PNC task of a shift is done only when that day's receipt is saved. Before, any
--     receipt the person sent during the shift (even yesterday's) marked today's task done. Now only a receipt for that
--     day (its printed date, or the day the person picked), or one still being read that was sent during this shift,
--     shows its progress on the task; nothing else makes it done.
-- Append-only: earlier migrations are untouched; existing functions are patched with exact anchors.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

ALTER TABLE bm.pnc_day_reasons ADD COLUMN receipt_id uuid, ADD COLUMN receipt_cents bigint, ADD COLUMN dropped_cents bigint;
GRANT DELETE ON bm.pnc_day_reasons TO bm_queue_executor;

-- The drops counted against a day's receipt (the same sum the notices and the month view compare with).
CREATE FUNCTION bm.pnc_day_dropped(t uuid, loc uuid, d date) RETURNS bigint
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT COALESCE(sum(x.cents), 0)::bigint FROM bm.locations l,
    LATERAL bm.pnc_day_drops(t, loc, d, d, l.timezone, bm.pnc_cutoff(t, loc)) x
   WHERE l.tenant_id = t AND l.id = loc
$$;
ALTER FUNCTION bm.pnc_day_dropped(uuid, uuid, date) OWNER TO bm_queue_executor;

-- Whether the day's reason was written for the difference the day has now.
CREATE FUNCTION bm.pnc_reason_fits(t uuid, loc uuid, d date) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT EXISTS (SELECT 1 FROM bm.pnc_day_reasons x
     LEFT JOIN bm.pnc_receipts r ON r.tenant_id = x.tenant_id AND r.location_id = x.location_id AND r.receipt_date = x.receipt_date AND r.state = 'saved'
    WHERE x.tenant_id = t AND x.location_id = loc AND x.receipt_date = d AND x.dropped_cents IS NOT NULL
      AND x.receipt_id IS NOT DISTINCT FROM r.id AND x.receipt_cents IS NOT DISTINCT FROM r.total_cents
      AND x.dropped_cents = bm.pnc_day_dropped(t, loc, d))
$$;
ALTER FUNCTION bm.pnc_reason_fits(uuid, uuid, date) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.pnc_day_dropped(uuid, uuid, date), bm.pnc_reason_fits(uuid, uuid, date) FROM PUBLIC;

-- Saving a reason keeps what it explains. With expected_difference (the difference the person saw; NULL = none
-- shown), a save after the difference changed is refused.
CREATE FUNCTION bm.pnc_reason_save(session_id uuid, loc uuid, d date, body text, expected integer, expected_difference bigint) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE ctx record; prior bm.pnc_day_reasons%ROWTYPE; text_value text := btrim(COALESCE(body, '')); r bm.pnc_receipts%ROWTYPE; dropped bigint;
BEGIN
  SELECT * INTO ctx FROM bm.pnc_days_ctx(session_id, NULL, loc, true);
  IF NOT ctx.manage THEN RAISE EXCEPTION 'PNC unavailable' USING ERRCODE = 'BM404'; END IF;
  IF d IS NULL OR d > ctx.today OR length(text_value) > 1000 THEN RAISE EXCEPTION 'PNC reason' USING ERRCODE = 'BM422', CONSTRAINT = 'pnc_reason'; END IF;
  -- One change at a time per station and day (a receipt replaced at the same moment waits for this).
  PERFORM pg_advisory_xact_lock(hashtextextended('pnc-day:' || loc::text || ':' || d::text, 0));
  SELECT * INTO prior FROM bm.pnc_day_reasons x WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.receipt_date = d FOR UPDATE;
  IF COALESCE(prior.version, 0) <> expected THEN RAISE EXCEPTION 'PNC reason changed' USING ERRCODE = 'BM409', CONSTRAINT = 'pnc_reason_version'; END IF;
  SELECT * INTO r FROM bm.pnc_receipts x WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.receipt_date = d AND x.state = 'saved';
  dropped := bm.pnc_day_dropped(ctx.tenant_id, loc, d);
  IF expected_difference IS NOT NULL AND (r.id IS NULL OR r.total_cents - dropped <> expected_difference) THEN
    RAISE EXCEPTION 'PNC difference changed' USING ERRCODE = 'BM409', CONSTRAINT = 'pnc_difference_changed';
  END IF;
  IF text_value = '' THEN
    DELETE FROM bm.pnc_day_reasons x WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.receipt_date = d;
  ELSIF prior.version IS NULL THEN
    INSERT INTO bm.pnc_day_reasons (tenant_id, location_id, receipt_date, reason, written_by, receipt_id, receipt_cents, dropped_cents)
    VALUES (ctx.tenant_id, loc, d, text_value, ctx.actor_id, r.id, r.total_cents, dropped);
  ELSE
    UPDATE bm.pnc_day_reasons x SET reason = text_value, written_by = ctx.actor_id, written_at = clock_timestamp(), version = x.version + 1,
           receipt_id = r.id, receipt_cents = r.total_cents, dropped_cents = dropped
     WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.receipt_date = d;
  END IF;
  INSERT INTO bm.audit_events (tenant_id, id, location_id, actor_id, actor_kind, action, record_type, record_id, record_version, details)
  VALUES (ctx.tenant_id, gen_random_uuid(), loc, ctx.actor_id, 'user', 'pnc.day.reason', 'pnc_day', loc, COALESCE(prior.version, 0) + 1,
    jsonb_build_object('receipt_date', d, 'reason', NULLIF(text_value, ''), 'receipt_id', r.id, 'receipt_cents', r.total_cents, 'dropped_cents', dropped));
  RETURN jsonb_build_object('status', 'saved');
END $$;
ALTER FUNCTION bm.pnc_reason_save(uuid, uuid, date, text, integer, bigint) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.pnc_reason_save(uuid, uuid, date, text, integer, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bm.pnc_reason_save(uuid, uuid, date, text, integer, bigint) TO bm_app;

-- The old call keeps working (without the difference check).
CREATE OR REPLACE FUNCTION bm.pnc_reason_save(session_id uuid, loc uuid, d date, body text, expected integer) RETURNS jsonb
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT bm.pnc_reason_save(session_id, loc, d, body, expected, NULL::bigint)
$$;
ALTER FUNCTION bm.pnc_reason_save(uuid, uuid, date, text, integer) OWNER TO bm_queue_executor;

DO $patch$
DECLARE body text; spec text[]; n integer;
  specs text[] := ARRAY[
    ['bm.pnc_day_alert(uuid,uuid,uuid)', '1',
     'OR EXISTS (SELECT 1 FROM bm.pnc_day_reasons x WHERE x.tenant_id = t AND x.location_id = loc AND x.receipt_date = r.receipt_date)',
     'OR bm.pnc_reason_fits(t, loc, r.receipt_date)'],
    ['bm.notification_done(bm.notification_inbox)', '1',
     'OR EXISTS (SELECT 1 FROM bm.pnc_day_reasons x WHERE x.tenant_id = r.tenant_id AND x.location_id = r.location_id AND x.receipt_date = r.receipt_date)',
     'OR bm.pnc_reason_fits(r.tenant_id, r.location_id, r.receipt_date)'],
    ['bm.pnc_month_read(uuid,uuid,uuid,date)', '1',
     'WHEN (day_rows.reason).reason IS NOT NULL THEN ''explained''',
     'WHEN (day_rows.reason).reason IS NOT NULL AND bm.pnc_reason_fits(ctx.tenant_id, loc, day_rows.d) THEN ''explained'''],
    ['bm.pnc_month_read(uuid,uuid,uuid,date)', '1',
     '''by'', bm.pnc_user_name((day_rows.reason).written_by), ''version'', (day_rows.reason).version) END,',
     '''by'', bm.pnc_user_name((day_rows.reason).written_by), ''version'', (day_rows.reason).version, ''earlier'', NOT bm.pnc_reason_fits(ctx.tenant_id, loc, day_rows.d)) END,'],
    ['bm.pnc_day_read(uuid,uuid,uuid,date)', '1',
     '''at'', bm.operations_utc_text(why.written_at), ''version'', why.version) END,',
     '''at'', bm.operations_utc_text(why.written_at), ''version'', why.version, ''earlier'', NOT bm.pnc_reason_fits(ctx.tenant_id, loc, d)) END,'],
    ['bm.my_work(uuid,uuid)', '1',
     $a$             AND x.submitted_at >= sh.starts_at - interval '1 hour' AND x.state <> 'replaced'$a$,
     $a$             AND x.submitted_at >= sh.starts_at - interval '1 hour' AND x.submitted_at < sh.ends_at AND x.state NOT IN ('replaced', 'saved', 'duplicate')
             AND (x.receipt_date = pdate OR (x.receipt_date IS NULL AND (x.chosen_date = pdate OR (x.chosen_date IS NULL AND x.state = 'reading'))))$a$],
    ['bm.my_work(uuid,uuid)', '1',
     $a$WHEN 'unreadable' THEN 'todo' ELSE 'done' END;$a$,
     $a$WHEN 'unreadable' THEN 'todo' END;$a$],
    ['bm.accountant_cash(uuid,text,date,date)', '1',
     'r.total_cents deposit, r.report_number, why.reason, g.d::date = l.today AS is_open',
     'r.total_cents deposit, r.report_number, CASE WHEN why.reason IS NULL THEN NULL WHEN bm.pnc_reason_fits(c.tenant_id, l.location_id, g.d::date) THEN why.reason ELSE why.reason || '' (written for an earlier difference)'' END AS reason, g.d::date = l.today AS is_open']];
BEGIN
  FOREACH spec SLICE 1 IN ARRAY specs LOOP
    body := pg_get_functiondef(spec[1]::regprocedure);
    n := (length(body) - length(replace(body, spec[3], ''))) / length(spec[3]);
    IF n <> spec[2]::integer THEN RAISE EXCEPTION 'Unexpected % definition (% matches): %', spec[1], n, spec[3]; END IF;
    EXECUTE replace(body, spec[3], spec[4]);
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', spec[1]);
  END LOOP;
END $patch$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
