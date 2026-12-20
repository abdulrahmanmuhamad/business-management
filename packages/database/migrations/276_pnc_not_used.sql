-- "Didn't use PNC" (owner, 20 Dec 2026): a day the PNC machine was not used is saved as a $0.00 receipt, without a
-- photo of a receipt full of zeros and without the receipt reader (which costs credits for nothing).
--
--   * It is an ordinary saved receipt of $0.00 (bm.pnc_receipts.not_used), so the normal comparison, the month totals,
--     the reasons, the notices, My work, the accountant's pages and the customer export follow without a second rule.
--   * Who: owners, partners and managers for today or any day of the last year; an employee during a shift that sends
--     the PNC report, for today or yesterday. "Today" is the date at the store, also while that PNC day is still open.
--   * A day with a saved receipt, or with a photo being read or waiting for its total, can't be marked.
--   * A real receipt that comes later replaces it, also when an employee adds it.
--   * It can be taken back (bm.pnc_day_not_used_undo). Who marked it, who took it back and when stay in the history.
--   * A PNC drop recorded after the day was marked gives the same difference notice as a receipt that does not match.
-- Append-only: earlier migrations are untouched; existing functions are patched with exact anchors.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

ALTER TABLE bm.pnc_receipts ADD COLUMN not_used boolean NOT NULL DEFAULT false;
ALTER TABLE bm.pnc_receipts ALTER COLUMN candidate_id DROP NOT NULL, ALTER COLUMN evidence_id DROP NOT NULL, ALTER COLUMN evidence_version DROP NOT NULL;
ALTER TABLE bm.pnc_receipts ADD CONSTRAINT pnc_receipts_photo_or_not_used CHECK (
  CASE WHEN not_used THEN candidate_id IS NULL AND evidence_id IS NULL AND evidence_version IS NULL AND total_cents = 0
         AND receipt_date IS NOT NULL AND report_number IS NULL AND state IN ('saved', 'replaced')
       ELSE candidate_id IS NOT NULL AND evidence_id IS NOT NULL AND evidence_version IS NOT NULL END);
UPDATE bm.customer_export_registry SET columns = columns || ARRAY['not_used']::text[] WHERE schema_name = 'bm' AND table_name = 'pnc_receipts';

CREATE FUNCTION bm.pnc_day_not_used(session_id uuid, loc uuid, d date) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE ctx record; r bm.pnc_receipts%ROWTYPE; local_day date;
BEGIN
  -- As adding a receipt: a manager, or an employee whose shift sends the PNC report. The duty is checked below.
  SELECT * INTO ctx FROM bm.pnc_days_ctx(session_id, NULL, loc, false);
  IF NOT EXISTS (SELECT 1 FROM bm.pnc_site_settings x WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc) THEN
    RAISE EXCEPTION 'PNC setup required' USING ERRCODE = 'BM422', CONSTRAINT = 'pnc_setup_required';
  END IF;
  IF NOT ctx.manage AND NOT bm.employee_report_duty_live(ctx.tenant_id, loc, ctx.actor_id, 'pnc_report', clock_timestamp()) THEN
    RAISE EXCEPTION 'PNC duty required' USING ERRCODE = 'BM422', CONSTRAINT = 'pnc_receipt_not_your_shift';
  END IF;
  local_day := (clock_timestamp() AT TIME ZONE ctx.tz)::date;
  IF d IS NULL OR d > local_day OR d < local_day - 366 THEN
    RAISE EXCEPTION 'PNC day' USING ERRCODE = 'BM422', CONSTRAINT = 'pnc_not_used_day';
  END IF;
  IF NOT ctx.manage AND d < local_day - 1 THEN
    RAISE EXCEPTION 'PNC day' USING ERRCODE = 'BM422', CONSTRAINT = 'pnc_not_used_day_own';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('pnc-receipts:' || loc::text, 0));
  PERFORM pg_advisory_xact_lock(hashtextextended('pnc-day:' || loc::text || ':' || d::text, 0));
  SELECT * INTO r FROM bm.pnc_receipts x WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.receipt_date = d AND x.state = 'saved';
  -- Marked already (a second tap, or someone else was first): nothing changes.
  IF r.not_used THEN RETURN bm.pnc_receipt_json(r); END IF;
  IF r.id IS NOT NULL THEN RAISE EXCEPTION 'PNC day has a receipt' USING ERRCODE = 'BM409', CONSTRAINT = 'pnc_day_has_receipt'; END IF;
  IF EXISTS (SELECT 1 FROM bm.pnc_receipts x WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND COALESCE(x.receipt_date, x.chosen_date) = d
      AND bm.pnc_receipt_state(x) IN ('reading', 'sent')) THEN
    RAISE EXCEPTION 'PNC receipt waiting' USING ERRCODE = 'BM409', CONSTRAINT = 'pnc_day_receipt_waiting';
  END IF;
  INSERT INTO bm.pnc_receipts (tenant_id, id, location_id, submitted_by, submitted_manager, state, receipt_date, chosen_date, total_cents, saved_at, not_used)
  VALUES (ctx.tenant_id, gen_random_uuid(), loc, ctx.actor_id, ctx.manage, 'saved', d, d, 0, clock_timestamp(), true) RETURNING * INTO r;
  INSERT INTO bm.audit_events (tenant_id, id, location_id, actor_id, actor_kind, action, record_type, record_id, record_version, details)
  VALUES (ctx.tenant_id, gen_random_uuid(), loc, ctx.actor_id, 'user', 'pnc.day.not_used', 'pnc_receipt', r.id, r.version, jsonb_build_object('receipt_date', d));
  PERFORM bm.pnc_day_alert(ctx.tenant_id, loc, r.id);
  RETURN bm.pnc_receipt_json(r);
END $$;

-- Taken back by a manager, or by the employee who marked it, during their shift and within a day.
CREATE FUNCTION bm.pnc_day_not_used_undo(session_id uuid, loc uuid, receipt uuid, expected integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE ctx record; r bm.pnc_receipts%ROWTYPE;
BEGIN
  SELECT * INTO ctx FROM bm.pnc_days_ctx(session_id, NULL, loc, false);
  PERFORM pg_advisory_xact_lock(hashtextextended('pnc-receipts:' || loc::text, 0));
  SELECT * INTO r FROM bm.pnc_receipts x WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.id = receipt FOR UPDATE;
  IF NOT FOUND OR NOT r.not_used OR (NOT ctx.manage AND r.submitted_by <> ctx.actor_id) THEN RAISE EXCEPTION 'PNC unavailable' USING ERRCODE = 'BM404'; END IF;
  IF NOT ctx.manage AND (r.submitted_at < clock_timestamp() - interval '24 hours'
      OR NOT bm.employee_report_duty_live(ctx.tenant_id, loc, ctx.actor_id, 'pnc_report', clock_timestamp())) THEN
    RAISE EXCEPTION 'PNC undo over' USING ERRCODE = 'BM422', CONSTRAINT = 'pnc_not_used_undo_over';
  END IF;
  IF r.state <> 'saved' OR r.version <> expected THEN RAISE EXCEPTION 'PNC receipt changed' USING ERRCODE = 'BM409', CONSTRAINT = 'pnc_receipt_version'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('pnc-day:' || loc::text || ':' || r.receipt_date::text, 0));
  UPDATE bm.pnc_receipts x SET state = 'replaced', typed_by = ctx.actor_id, typed_at = clock_timestamp(), version = x.version + 1
   WHERE x.tenant_id = ctx.tenant_id AND x.id = r.id RETURNING * INTO r;
  INSERT INTO bm.audit_events (tenant_id, id, location_id, actor_id, actor_kind, action, record_type, record_id, record_version, details)
  VALUES (ctx.tenant_id, gen_random_uuid(), loc, ctx.actor_id, 'user', 'pnc.day.not_used_undone', 'pnc_receipt', r.id, r.version,
    jsonb_build_object('receipt_date', r.receipt_date));
  RETURN bm.pnc_receipt_json(r);
END $$;

-- A day can be marked while it is still open, so a drop can come after it. At commit, when the entry is complete.
CREATE FUNCTION bm.pnc_not_used_drop_alert() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE d date; marked uuid;
BEGIN
  SELECT bm.pnc_drop_day(NEW.occurred_at, NEW.pnc_day, l.timezone, bm.pnc_cutoff(l.tenant_id, l.id)) INTO d
    FROM bm.locations l WHERE l.tenant_id = NEW.tenant_id AND l.id = NEW.location_id;
  -- Waits for someone marking this day at the same moment.
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('pnc-day:' || NEW.location_id::text || ':' || d::text, 0));
  SELECT x.id INTO marked FROM bm.pnc_receipts x
   WHERE x.tenant_id = NEW.tenant_id AND x.location_id = NEW.location_id AND x.receipt_date = d AND x.state = 'saved' AND x.not_used;
  IF marked IS NOT NULL THEN PERFORM bm.pnc_day_alert(NEW.tenant_id, NEW.location_id, marked); END IF;
  RETURN NULL;
END $$;

ALTER FUNCTION bm.pnc_day_not_used(uuid, uuid, date) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.pnc_day_not_used_undo(uuid, uuid, uuid, integer) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.pnc_not_used_drop_alert() OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.pnc_day_not_used(uuid, uuid, date), bm.pnc_day_not_used_undo(uuid, uuid, uuid, integer), bm.pnc_not_used_drop_alert() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bm.pnc_day_not_used(uuid, uuid, date), bm.pnc_day_not_used_undo(uuid, uuid, uuid, integer) TO bm_app;
CREATE CONSTRAINT TRIGGER pnc_not_used_drop_alert AFTER INSERT ON bm.safe_drop_revisions DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (NEW.category = 'PNC Safe') EXECUTE FUNCTION bm.pnc_not_used_drop_alert();

DO $patch$
DECLARE body text; spec text[]; n integer; specs text[] := ARRAY[
  ['bm.pnc_receipt_json(bm.pnc_receipts)',
   $a$'total_cents', r.total_cents, 'cashiers', r.cashiers,$a$,
   $a$'total_cents', r.total_cents, 'not_used', r.not_used, 'cashiers', r.cashiers,$a$],
  ['bm.pnc_receipt_json(bm.pnc_receipts)',
   $a$CASE WHEN r.receipt_date IS NULL THEN NULL WHEN r.typed_by$a$,
   $a$CASE WHEN r.receipt_date IS NULL OR r.not_used THEN NULL WHEN r.typed_by$a$],
  -- A real receipt replaces "not used", whoever adds it.
  ['bm.pnc_receipt_file(uuid,uuid)',
   $a$IF FOUND AND NOT r.submitted_manager THEN$a$,
   $a$IF FOUND AND NOT r.submitted_manager AND NOT prior.not_used THEN$a$],
  -- A day marked "not used" has no photo to compare a total with: take the mark back instead.
  ['bm.pnc_receipt_correct(uuid,uuid,uuid,integer,bigint)',
   $a$IF r.version <> expected OR r.state <> 'saved' THEN$a$,
   $a$IF r.version <> expected OR r.state <> 'saved' OR r.not_used THEN$a$],
  ['bm.pnc_month_read(uuid,uuid,uuid,date)',
   $a$'typed', (day_rows.receipt).typed_by IS NOT NULL)$a$,
   $a$'typed', (day_rows.receipt).typed_by IS NOT NULL, 'not_used', (day_rows.receipt).not_used)$a$],
  -- Today can have a receipt now: it is compared like any other day.
  ['bm.pnc_month_read(uuid,uuid,uuid,date)',
   $a$CASE WHEN day_rows.d = ctx.today THEN 'open'$a$,
   $a$CASE WHEN day_rows.d = ctx.today AND (day_rows.receipt).id IS NULL THEN 'open'$a$],
  ['bm.transactions_day_read(uuid,uuid,uuid,date,text)',
   $a$'receipt_cents', r.total_cents,$a$,
   $a$'receipt_cents', r.total_cents, 'not_used', COALESCE(r.not_used, false),$a$],
  ['bm.notification_facts(bm.notification_inbox)',
   $a$p.total_cents, p.submitted_by INTO r FROM bm.pnc_receipts p$a$,
   $a$p.total_cents, p.submitted_by, p.not_used INTO r FROM bm.pnc_receipts p$a$],
  ['bm.notification_facts(bm.notification_inbox)',
   $a$'value', 'PNC receipt' || CASE$a$,
   $a$'value', CASE WHEN r.not_used THEN 'PNC marked not used' ELSE 'PNC receipt' END || CASE$a$]];
BEGIN
  FOREACH spec SLICE 1 IN ARRAY specs LOOP
    body := pg_get_functiondef(spec[1]::regprocedure);
    n := (length(body) - length(replace(body, spec[2], ''))) / length(spec[2]);
    IF n <> 1 THEN RAISE EXCEPTION 'Unexpected % definition (% matches): %', spec[1], n, spec[2]; END IF;
    EXECUTE replace(body, spec[2], spec[3]);
  END LOOP;
END $patch$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
