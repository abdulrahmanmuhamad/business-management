-- Station fixes, batch 4 (owner, 23 Nov 2026; Codex post-#192 audit DASH-01, NTF-03 and the planned FIN-01).
--
--   * bm.my_work: what the signed-in person still owes on their own published shifts at one store (a shift in
--     progress, later in the current business day, or ended in the last 12 hours). Each task is for its own date:
--     the POS day report (shifts with the POS report duty), the POS tills of the shift (when POS till is on), the
--     PNC receipt (shifts with the PNC report duty), EBT for the shift, and the fuel tank closing of the day.
--     A task is "todo", "reading", "check" (read; the numbers need checking and saving), "sent" (with a manager:
--     a new scan waiting for review, a flagged or unreadable report) or "done". Nothing here is a whole-store
--     status, and there is no monthly fuel variance; managers keep those on their own pages.
--     The server works out today's business date, so a page left open overnight asks for the right day.
--   * PNC (FIN-01, owner, 22 Nov 2026): the difference is the PNC receipt minus the money put in the PNC safe
--     (safe drops in the PNC category plus money moved into the PNC safe). Positive means the bank receipt is
--     higher. The accountant pages already did this; the PNC days, the receipt check, Home and the dashboard (which
--     read the PNC days) now do too. Employees' Home no longer reads the old PNC windows: My work uses the receipts.
--   * Notice links (NTF-03): "POS report due" and "POS report missing" open the POS page on their own date; a
--     schedule notice sent to a manager or owner opens their own schedule only when they work in it, otherwise
--     the team schedule.
-- Append-only: earlier migrations are untouched.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

-- The state of one POS report slot for the person who owes it.
CREATE FUNCTION bm.my_work_pos_state(cur bm.pos_docs, pend bm.pos_docs) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT CASE
    WHEN pend.id IS NOT NULL THEN CASE WHEN pend.read_state = 'reading' THEN 'reading' ELSE 'sent' END
    WHEN cur.id IS NULL THEN 'todo'
    WHEN cur.not_used OR bm.pos_accepted(cur) THEN 'done'
    WHEN cur.read_state = 'reading' THEN 'reading'
    WHEN cur.review = 'flagged' OR cur.read_state = 'unreadable' THEN 'sent'
    WHEN cur.read_state = 'read' AND cur.review = 'open' THEN 'check'
    ELSE 'sent' END
$$;

CREATE FUNCTION bm.my_work_pos_note(cur bm.pos_docs, pend bm.pos_docs) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT CASE
    WHEN pend.id IS NOT NULL THEN 'rescan'
    WHEN cur.id IS NULL OR cur.not_used OR bm.pos_accepted(cur) OR cur.read_state = 'reading' THEN NULL
    WHEN cur.review = 'flagged' THEN 'flagged'
    WHEN cur.read_state = 'unreadable' THEN 'unreadable' END
$$;

CREATE FUNCTION bm.my_work(session_id uuid, loc uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE ctx record; l bm.locations%ROWTYPE; now_at timestamptz := clock_timestamp(); day_end timestamptz;
  till_on boolean; pnc_cut time; ebt_on boolean; fuel_on boolean;
  sh record; items jsonb := '{}'::jsonb; shifts jsonb := '[]'::jsonb; phase text; sdate date; local_start timestamp;
  pno smallint; plabel text; reg record; cur bm.pos_docs%ROWTYPE; pend bm.pos_docs%ROWTYPE; rcp bm.pnc_receipts%ROWTYPE;
  pnc_at timestamptz; pdate date; st text; raw jsonb; e record; missing text[]; started text[];
  key text; duty_pos boolean := false; duty_pnc boolean := false; ebt_dates date[] := '{}'; fuel_dates date[] := '{}';
BEGIN
  SELECT * INTO ctx FROM bm.pos_ctx(session_id, loc);
  SELECT * INTO l FROM bm.locations x WHERE x.tenant_id = ctx.tenant_id AND x.id = loc;
  day_end := ((ctx.today + 1) + l.business_day_cutoff) AT TIME ZONE l.timezone;
  till_on := COALESCE((SELECT s.till_on FROM bm.pos_settings s WHERE s.tenant_id = ctx.tenant_id AND s.location_id = loc), false);
  pnc_cut := CASE WHEN l.location_type = 'gas_station' THEN bm.pnc_cutoff(ctx.tenant_id, loc) END;
  ebt_on := EXISTS (SELECT 1 FROM bm.ebt_settings s WHERE s.tenant_id = ctx.tenant_id AND s.location_id = loc AND s.enabled);
  fuel_on := l.location_type = 'gas_station' AND bm.fuel_ledger_can(session_id, loc);

  FOR sh IN
    SELECT a.id, a.resolved_start_at AS starts_at, a.resolved_end_at AS ends_at,
           bm.effective_shift_grace_seconds(a.tenant_id, a.location_id, a.resolved_end_at, a.grace_before_seconds) AS grace_before,
           bm.effective_shift_grace_seconds(a.tenant_id, a.location_id, a.resolved_end_at, a.grace_after_seconds) AS grace_after,
           EXISTS (SELECT 1 FROM bm.shift_assignment_responsibilities d WHERE d.tenant_id = a.tenant_id AND d.shift_assignment_id = a.id AND d.responsibility = 'pos_report') AS pos_duty,
           EXISTS (SELECT 1 FROM bm.shift_assignment_responsibilities d WHERE d.tenant_id = a.tenant_id AND d.shift_assignment_id = a.id AND d.responsibility = 'pnc_report') AS pnc_duty
      FROM bm.shift_assignments a
      JOIN bm.schedule_versions v ON v.tenant_id = a.tenant_id AND v.id = a.schedule_version_id AND v.status = 'published'
      JOIN bm.employee_location_assignments ea ON ea.tenant_id = a.tenant_id AND ea.id = a.employee_location_assignment_id AND ea.status = 'active'
     WHERE a.tenant_id = ctx.tenant_id AND a.location_id = loc AND a.state = 'published' AND ea.employee_membership_id = ctx.membership_id
       AND a.resolved_end_at > now_at - interval '12 hours' AND a.resolved_start_at < day_end
     ORDER BY a.resolved_start_at, a.id LIMIT 6
  LOOP
    phase := CASE WHEN now_at < sh.starts_at - sh.grace_before * interval '1 second' THEN 'later'
                  WHEN now_at < sh.ends_at + sh.grace_after * interval '1 second' THEN 'now' ELSE 'ended' END;
    sdate := bm.pos_report_reminder_date(sh.ends_at, l.timezone, l.business_day_cutoff);
    local_start := sh.starts_at AT TIME ZONE l.timezone;
    -- The POS pattern shift this shift is (as bm.pos_live_shift decides it).
    pno := NULL; plabel := NULL;
    SELECT s.shift_no, s.label INTO pno, plabel FROM bm.pos_pattern_shifts(ctx.tenant_id, loc, local_start::date) s
     ORDER BY least(abs(extract(epoch FROM (s.start_time - local_start::time))), 86400 - abs(extract(epoch FROM (s.start_time - local_start::time)))), s.shift_no
     LIMIT 1;
    pno := COALESCE(pno, 1::smallint); plabel := COALESCE(plabel, 'Shift');
    shifts := shifts || jsonb_build_array(jsonb_build_object('id', sh.id, 'date', sdate, 'phase', phase,
      'label', COALESCE(plabel, 'Shift'), 'starts_at', bm.operations_utc_text(sh.starts_at), 'ends_at', bm.operations_utc_text(sh.ends_at)));

    -- POS day report.
    IF sh.pos_duty THEN
      duty_pos := true;
      SELECT * INTO cur FROM bm.pos_docs x WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.kind = 'day' AND x.business_date = sdate AND x.is_current;
      IF NOT FOUND THEN cur := NULL; END IF;
      SELECT * INTO pend FROM bm.pos_docs x WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.kind = 'day' AND x.business_date = sdate AND x.candidate = 'pending';
      IF NOT FOUND THEN pend := NULL; END IF;
      key := 'pos_day:' || sdate;
      IF NOT items ? key THEN
        items := items || jsonb_build_object(key, jsonb_build_object('key', key, 'kind', 'pos_day', 'date', sdate,
          'shift', COALESCE(plabel, 'Shift'), 'state', bm.my_work_pos_state(cur, pend), 'note', bm.my_work_pos_note(cur, pend),
          'due_at', bm.operations_utc_text(sh.ends_at), 'phase', phase, 'doc_id', COALESCE(pend.id, cur.id)));
      END IF;
    END IF;

    -- POS tills of this shift (every employee of the shift sends them, owner, 18 Nov 2026).
    IF till_on AND pno IS NOT NULL THEN
      duty_pos := true;
      FOR reg IN SELECT r.register_no, r.required FROM bm.pos_registers r
                  WHERE r.tenant_id = ctx.tenant_id AND r.location_id = loc AND r.shift_position = pno ORDER BY r.register_no LOOP
        SELECT * INTO cur FROM bm.pos_docs x WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.kind = 'till'
           AND x.business_date = local_start::date AND x.shift_position = pno AND x.register_no = reg.register_no AND x.is_current;
        IF NOT FOUND THEN cur := NULL; END IF;
        SELECT * INTO pend FROM bm.pos_docs x WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.kind = 'till'
           AND x.business_date = local_start::date AND x.shift_position = pno AND x.register_no = reg.register_no AND x.candidate = 'pending';
        IF NOT FOUND THEN pend := NULL; END IF;
        CONTINUE WHEN NOT reg.required AND cur.id IS NULL AND pend.id IS NULL;
        key := 'pos_till:' || local_start::date || ':' || pno || ':' || reg.register_no;
        IF NOT items ? key THEN
          items := items || jsonb_build_object(key, jsonb_build_object('key', key, 'kind', 'pos_till', 'date', local_start::date,
            'shift', plabel, 'register', reg.register_no, 'state', bm.my_work_pos_state(cur, pend), 'note', bm.my_work_pos_note(cur, pend),
            'due_at', bm.operations_utc_text(sh.ends_at), 'phase', phase, 'doc_id', COALESCE(pend.id, cur.id)));
        END IF;
      END LOOP;
    END IF;

    -- PNC receipt: the PNC day that ends (at the PNC cutoff) first at or after the shift starts.
    IF sh.pnc_duty AND pnc_cut IS NOT NULL THEN
      duty_pnc := true;
      pnc_at := (local_start::date + pnc_cut) AT TIME ZONE l.timezone;
      IF pnc_at < sh.starts_at THEN pnc_at := ((local_start::date + 1) + pnc_cut) AT TIME ZONE l.timezone; END IF;
      pdate := (pnc_at AT TIME ZONE l.timezone)::date;
      key := 'pnc:' || pdate;
      IF NOT items ? key THEN
        st := NULL;
        IF EXISTS (SELECT 1 FROM bm.pnc_receipts x WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.receipt_date = pdate AND x.state = 'saved') THEN
          st := 'done';
        ELSE
          SELECT * INTO rcp FROM bm.pnc_receipts x WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.submitted_by = ctx.actor_id
             AND x.submitted_at >= sh.starts_at - interval '1 hour' AND x.state <> 'replaced'
           ORDER BY x.submitted_at DESC LIMIT 1;
          IF FOUND THEN
            st := CASE bm.pnc_receipt_state(rcp) WHEN 'reading' THEN 'reading' WHEN 'sent' THEN 'sent' WHEN 'unreadable' THEN 'todo' ELSE 'done' END;
          END IF;
        END IF;
        items := items || jsonb_build_object(key, jsonb_build_object('key', key, 'kind', 'pnc', 'date', pdate, 'shift', COALESCE(plabel, 'Shift'),
          'state', COALESCE(st, 'todo'), 'note', CASE WHEN st = 'todo' THEN 'unreadable' END,
          'due_at', bm.operations_utc_text(pnc_at), 'phase', phase, 'doc_id', CASE WHEN rcp.id IS NOT NULL AND st IS NOT NULL THEN rcp.id END));
        rcp := NULL;
      END IF;
    END IF;

    -- EBT of the shift.
    IF ebt_on AND NOT sdate = ANY(ebt_dates) THEN
      ebt_dates := ebt_dates || sdate;
      BEGIN
        raw := bm.ebt_day_read(session_id, NULL, loc, sdate);
        FOR e IN SELECT value AS s FROM jsonb_array_elements(raw->'shifts') WHERE (value->>'mine')::boolean LOOP
          key := 'ebt:' || sdate || ':' || (e.s->>'position');
          items := items || jsonb_build_object(key, jsonb_build_object('key', key, 'kind', 'ebt', 'date', sdate, 'shift', e.s->>'label',
            'state', CASE WHEN jsonb_array_length(COALESCE(e.s->'entries', '[]'::jsonb)) > 0 THEN 'done' ELSE 'todo' END,
            'due_at', bm.operations_utc_text(sh.ends_at), 'phase', phase));
        END LOOP;
      EXCEPTION WHEN SQLSTATE 'BM404' OR SQLSTATE 'BM422' OR SQLSTATE 'BM409' THEN NULL;
      END;
    END IF;

    -- Fuel tank closing of the day, per grade that has a starting inventory by then.
    IF fuel_on AND NOT sdate = ANY(fuel_dates) THEN
      fuel_dates := fuel_dates || sdate;
      SELECT array_agg(s.product ORDER BY s.product), array_agg(s.product ORDER BY s.product) FILTER (WHERE NOT EXISTS (
          SELECT 1 FROM bm.fuel_ledger_days d WHERE d.tenant_id = s.tenant_id AND d.location_id = s.location_id
             AND d.business_date = sdate AND d.product = s.product AND d.closing IS NOT NULL))
        INTO started, missing
        FROM bm.fuel_ledger_starts s
       WHERE s.tenant_id = ctx.tenant_id AND s.location_id = loc AND s.start_date <= sdate
         AND s.product = ANY(bm.fuel_ledger_tank_products(ctx.tenant_id, loc));
      IF COALESCE(array_length(started, 1), 0) > 0 THEN
        key := 'fuel:' || sdate;
        items := items || jsonb_build_object(key, jsonb_build_object('key', key, 'kind', 'fuel', 'date', sdate,
          'state', CASE WHEN COALESCE(array_length(missing, 1), 0) = 0 THEN 'done' ELSE 'todo' END,
          'missing', to_jsonb(COALESCE(missing, '{}'::text[])), 'due_at', bm.operations_utc_text(sh.ends_at), 'phase', phase));
      END IF;
    END IF;
  END LOOP;

  RETURN jsonb_build_object('today', ctx.today, 'timezone', l.timezone, 'as_of', bm.operations_utc_text(now_at),
    'location_type', l.location_type, 'duties', jsonb_build_object('pos', duty_pos, 'pnc', duty_pnc),
    'shifts', shifts,
    'items', COALESCE((SELECT jsonb_agg(v.value ORDER BY
        CASE v.value->>'state' WHEN 'check' THEN 0 WHEN 'todo' THEN 1 WHEN 'reading' THEN 2 WHEN 'sent' THEN 3 ELSE 4 END,
        v.value->>'date', v.value->>'kind', v.value->>'key') FROM jsonb_each(items) v), '[]'::jsonb));
END $$;

DO $patch$
DECLARE original text; anchor text;
BEGIN
  -- FIN-01: PNC difference = receipt − drops, in the month list, the day and the receipt check.
  original := pg_get_functiondef('bm.pnc_month_read'::regproc);
  anchor := 'ELSE day_rows.dropped - (day_rows.receipt).total_cents END';
  IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN RAISE EXCEPTION 'Unexpected pnc_month_read definition'; END IF;
  EXECUTE replace(original, anchor, 'ELSE (day_rows.receipt).total_cents - day_rows.dropped END');

  original := pg_get_functiondef('bm.pnc_day_read'::regproc);
  anchor := '''difference_cents'', CASE WHEN r.id IS NULL THEN NULL ELSE dropped - r.total_cents END';
  IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN RAISE EXCEPTION 'Unexpected pnc_day_read definition'; END IF;
  EXECUTE replace(original, anchor, '''difference_cents'', CASE WHEN r.id IS NULL THEN NULL ELSE r.total_cents - dropped END');

  original := pg_get_functiondef('bm.pnc_receipt_read'::regproc);
  anchor := '''difference_cents'', dropped - r.total_cents';
  IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN RAISE EXCEPTION 'Unexpected pnc_receipt_read definition'; END IF;
  EXECUTE replace(original, anchor, '''difference_cents'', r.total_cents - dropped');

  -- NTF-03: POS reminders open their own date; a manager's schedule notice opens the team schedule unless they work in it.
  original := pg_get_functiondef('bm.notification_detail(uuid,uuid,boolean)'::regprocedure);
  anchor := ' ELSIF n.target_type=''pnc_receipt'' THEN';
  IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN RAISE EXCEPTION 'Unexpected notification_detail definition'; END IF;
  original := replace(original, anchor, ' ELSIF n.target_type=''pos_report_reminder'' THEN
  SELECT rr.business_date INTO s FROM bm.pos_report_reminders rr WHERE rr.tenant_id=n.tenant_id AND rr.id=n.target_id;
  IF FOUND THEN result:=jsonb_set(result,''{href}'',to_jsonb(''/pos?location=''||n.location_id::text||''&date=''||s.business_date::text||''&tab=day'')); END IF;
 ELSIF n.kind=''schedule_change'' AND EXISTS(SELECT 1 FROM bm.tenant_memberships m WHERE m.tenant_id=n.tenant_id AND m.id=n.recipient_id AND m.role<>''employee'') THEN
  IF EXISTS(SELECT 1 FROM bm.shift_assignments a JOIN bm.employee_location_assignments e ON e.tenant_id=a.tenant_id AND e.id=a.employee_location_assignment_id
     WHERE a.tenant_id=n.tenant_id AND a.location_id=n.location_id AND a.schedule_version_id=n.target_id AND e.employee_membership_id=n.recipient_id) THEN
   result:=jsonb_set(result,''{href}'',to_jsonb(''/workspace?view=schedule&location=''||n.location_id::text));
  END IF;
' || anchor);
  EXECUTE original;
END $patch$;

DO $own$
BEGIN
  ALTER FUNCTION bm.my_work_pos_state(bm.pos_docs, bm.pos_docs) OWNER TO bm_queue_executor;
  REVOKE ALL ON FUNCTION bm.my_work_pos_state(bm.pos_docs, bm.pos_docs) FROM PUBLIC, bm_app, bm_worker;
  ALTER FUNCTION bm.my_work_pos_note(bm.pos_docs, bm.pos_docs) OWNER TO bm_queue_executor;
  REVOKE ALL ON FUNCTION bm.my_work_pos_note(bm.pos_docs, bm.pos_docs) FROM PUBLIC, bm_app, bm_worker;
  ALTER FUNCTION bm.my_work(uuid, uuid) OWNER TO bm_queue_executor;
  REVOKE ALL ON FUNCTION bm.my_work(uuid, uuid) FROM PUBLIC, bm_worker;
  GRANT EXECUTE ON FUNCTION bm.my_work(uuid, uuid) TO bm_app;
END $own$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
