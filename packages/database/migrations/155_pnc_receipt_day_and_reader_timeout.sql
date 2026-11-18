-- PNC receipts (owner, 18 Nov 2026), after a staging receipt stayed on "Reading the receipt…" with no way out.
--  * The uploader picks the receipt's day (the date printed as Period Ended). It defaults to the PNC day that
--    ended last, because the receipt prints at 10:00 PM and is usually uploaded after that. When the photo
--    reader reads a different Period Ended, the receipt is not filed and the screen says which day it shows
--    ("other_day"); the printed period always decides. When the total and Site Name are read but the period
--    is not, the picked day is used.
--  * A receipt still being read after 3 minutes, or whose reader gave up, shows as not read with the problem
--    "slow" (the reader did not answer), not as a bad photo. A manager can type the total at once. If the
--    reader answers later, the receipt is still filed as usual.
--  * The receipt sent back to the screen carries what was read (period, report number, Day Totals total,
--    cashier lines) and, once saved, whether it matches that day's PNC Safe drops. Managers and owners also
--    get the drops total and the difference. Employees see only matches / does not match.
-- Append-only: earlier migrations are untouched.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

ALTER TABLE bm.pnc_receipts ADD COLUMN chosen_date date;
ALTER TABLE bm.pnc_receipts DROP CONSTRAINT IF EXISTS pnc_receipts_problem_check;
DO $check$
DECLARE c text;
BEGIN
  -- The problem column's CHECK (if any) gains "other_day" and "slow".
  FOR c IN SELECT conname FROM pg_constraint WHERE conrelid = 'bm.pnc_receipts'::regclass AND contype = 'c'
    AND pg_get_constraintdef(oid) LIKE '%problem%' AND pg_get_constraintdef(oid) LIKE '%other_site%' LOOP
    EXECUTE format('ALTER TABLE bm.pnc_receipts DROP CONSTRAINT %I', c);
  END LOOP;
END $check$;
ALTER TABLE bm.pnc_receipts ADD CONSTRAINT pnc_receipts_problem_values CHECK (problem IS NULL OR problem IN
  ('unreadable', 'other_site', 'other_safe', 'not_cutoff', 'future', 'setup', 'other_day', 'slow'));

-- Not read after 3 minutes, or the reader gave up: shown as not read (problem "slow").
CREATE OR REPLACE FUNCTION bm.pnc_receipt_state(r bm.pnc_receipts) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT CASE WHEN r.state = 'reading' AND (r.submitted_at < statement_timestamp() - interval '3 minutes' OR EXISTS (SELECT 1 FROM bm.durable_jobs j
      WHERE j.tenant_id = r.tenant_id AND j.consumer = 'pnc-foundation-worker'
        AND j.dedup_key = 'candidate:' || r.candidate_id::text || ':foundation:v1' AND j.status = 'quarantined'))
    THEN 'unreadable' ELSE r.state END
$function$;

-- The day's PNC Safe drops (with money added from cash reconciliation) for a saved receipt.
CREATE FUNCTION bm.pnc_receipt_drops(r bm.pnc_receipts) RETURNS bigint
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT COALESCE(sum(d.cents), 0)::bigint FROM bm.locations l,
    LATERAL bm.pnc_day_drops(r.tenant_id, r.location_id, r.receipt_date, r.receipt_date, l.timezone, bm.pnc_cutoff(r.tenant_id, r.location_id)) d
   WHERE l.tenant_id = r.tenant_id AND l.id = r.location_id AND r.receipt_date IS NOT NULL
$function$;

CREATE OR REPLACE FUNCTION bm.pnc_receipt_json(r bm.pnc_receipts) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT jsonb_build_object('id', r.id, 'version', r.version, 'state', bm.pnc_receipt_state(r),
    'problem', CASE WHEN r.state = 'reading' AND bm.pnc_receipt_state(r) = 'unreadable' THEN 'slow' ELSE r.problem END,
    'receipt_date', r.receipt_date, 'chosen_date', r.chosen_date, 'report_number', r.report_number, 'total_cents', r.total_cents, 'cashiers', r.cashiers,
    'period_started', (SELECT v.fields->>'starts_at' FROM bm.pnc_candidate_revisions v WHERE v.tenant_id = r.tenant_id AND v.candidate_id = r.candidate_id
       AND v.processor_kind = 'service' ORDER BY v.version LIMIT 1),
    'period_ended', (SELECT v.fields->>'ends_at' FROM bm.pnc_candidate_revisions v WHERE v.tenant_id = r.tenant_id AND v.candidate_id = r.candidate_id
       AND v.processor_kind = 'service' ORDER BY v.version LIMIT 1),
    'matches', CASE WHEN r.state = 'saved' THEN bm.pnc_receipt_drops(r) = r.total_cents END,
    'evidence_id', r.evidence_id, 'submitted_by', bm.pnc_user_name(r.submitted_by), 'submitted_at', bm.operations_utc_text(r.submitted_at),
    'typed_by', CASE WHEN r.typed_by IS NULL THEN NULL ELSE bm.pnc_user_name(r.typed_by) END,
    'sent_at', CASE WHEN r.sent_at IS NULL THEN NULL ELSE bm.operations_utc_text(r.sent_at) END)
$function$;

CREATE OR REPLACE FUNCTION bm.pnc_receipt_read(session_id uuid, loc uuid, receipt uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; r bm.pnc_receipts%ROWTYPE; unreadable integer; dropped bigint;
BEGIN
  SELECT * INTO ctx FROM bm.pnc_days_ctx(session_id, NULL, loc, false);
  SELECT * INTO r FROM bm.pnc_receipts x WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.id = receipt;
  IF NOT FOUND OR NOT ctx.manage AND r.submitted_by <> ctx.actor_id THEN RAISE EXCEPTION 'PNC unavailable' USING ERRCODE = 'BM404'; END IF;
  SELECT count(*) INTO unreadable FROM bm.pnc_receipts x WHERE x.tenant_id = r.tenant_id AND x.location_id = loc
    AND x.submitted_by = r.submitted_by AND x.submitted_at > clock_timestamp() - interval '24 hours'
    AND bm.pnc_receipt_state(x) IN ('unreadable', 'sent');
  -- Managers and owners see the drops and the difference (drops minus receipt) for a saved receipt.
  IF ctx.manage AND r.state = 'saved' THEN dropped := bm.pnc_receipt_drops(r); END IF;
  RETURN bm.pnc_receipt_json(r) || jsonb_build_object('unreadable_tries', unreadable,
    'can_send', bm.pnc_receipt_state(r) = 'unreadable' AND r.submitted_by = ctx.actor_id AND unreadable >= 2,
    'can_type', ctx.manage AND bm.pnc_receipt_state(r) IN ('unreadable', 'sent', 'duplicate'),
    'drops_cents', dropped, 'difference_cents', dropped - r.total_cents);
END $function$;

-- Upload with the picked day: a PNC day that is over, at most a year back.
CREATE FUNCTION bm.pnc_receipt_submit(session_id uuid, loc uuid, evidence uuid, evidence_version integer, command_key text, chosen date) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; result jsonb; r bm.pnc_receipts%ROWTYPE;
BEGIN
  SELECT * INTO ctx FROM bm.pnc_days_ctx(session_id, NULL, loc, false);
  IF chosen IS NOT NULL AND (chosen >= ctx.today OR chosen < ctx.today - 366) THEN
    RAISE EXCEPTION 'PNC receipt day' USING ERRCODE = 'BM422', CONSTRAINT = 'pnc_receipt_day';
  END IF;
  result := bm.pnc_receipt_submit(session_id, loc, evidence, evidence_version, command_key);
  IF chosen IS NOT NULL THEN
    UPDATE bm.pnc_receipts x SET chosen_date = chosen
     WHERE x.tenant_id = ctx.tenant_id AND x.id = (result->>'id')::uuid AND x.chosen_date IS NULL AND x.state = 'reading';
  END IF;
  SELECT * INTO r FROM bm.pnc_receipts x WHERE x.tenant_id = ctx.tenant_id AND x.id = (result->>'id')::uuid;
  RETURN bm.pnc_receipt_json(r);
END $function$;

CREATE OR REPLACE FUNCTION bm.pnc_receipt_file(t uuid, cand uuid) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE r bm.pnc_receipts%ROWTYPE; prior bm.pnc_receipts%ROWTYPE; rev bm.pnc_candidate_revisions%ROWTYPE; settings bm.pnc_site_settings%ROWTYPE;
  ext jsonb; f jsonb; zone text; cut time; s_at timestamptz; e_at timestamptz; d date; v_problem text; v_total bigint; v_cashiers jsonb := '[]'::jsonb;
BEGIN
  SELECT * INTO r FROM bm.pnc_receipts x WHERE x.tenant_id = t AND x.candidate_id = cand;
  IF NOT FOUND OR r.state <> 'reading' THEN RETURN; END IF;
  SELECT * INTO rev FROM bm.pnc_candidate_revisions v WHERE v.tenant_id = t AND v.candidate_id = cand AND v.processor_kind = 'service'
    ORDER BY v.version LIMIT 1;
  IF NOT FOUND THEN RETURN; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('pnc-receipts:' || r.location_id::text, 0));
  SELECT * INTO r FROM bm.pnc_receipts x WHERE x.tenant_id = t AND x.id = r.id FOR UPDATE;
  IF r.state <> 'reading' THEN RETURN; END IF;
  SELECT x.extraction INTO ext FROM bm.pnc_image_extractions x WHERE x.tenant_id = t AND x.candidate_id = cand;
  SELECT l.timezone INTO zone FROM bm.locations l WHERE l.tenant_id = t AND l.id = r.location_id;
  cut := bm.pnc_cutoff(t, r.location_id);
  f := rev.fields;
  IF 'machine_mapping_missing' = ANY (rev.validation_reasons) THEN
    v_problem := 'setup';
  ELSIF 'source_conflict' = ANY (rev.validation_reasons) THEN
    SELECT * INTO settings FROM bm.pnc_site_settings x WHERE x.tenant_id = t AND x.location_id = r.location_id;
    v_problem := CASE WHEN upper(btrim(f->>'machine_identifier') COLLATE "C") IS DISTINCT FROM settings.site_name THEN 'other_site' ELSE 'other_safe' END;
  ELSIF ext IS NULL OR jsonb_typeof(f->'total') IS DISTINCT FROM 'object'
    OR COALESCE(f->'total'->>'minor_units', '') !~ '^(0|[1-9][0-9]{0,10})$' THEN
    v_problem := 'unreadable';
  ELSIF f->>'starts_at' IS NULL OR f->>'ends_at' IS NULL THEN
    -- Total read, period not: use the day the uploader picked, but only when the Site Name was read and matches.
    SELECT * INTO settings FROM bm.pnc_site_settings x WHERE x.tenant_id = t AND x.location_id = r.location_id;
    IF r.chosen_date IS NOT NULL AND upper(btrim(f->>'machine_identifier') COLLATE "C") = settings.site_name THEN
      d := r.chosen_date;
    ELSE
      v_problem := 'unreadable';
    END IF;
  ELSE
    s_at := (f->>'starts_at')::timestamptz; e_at := (f->>'ends_at')::timestamptz;
    d := bm.pnc_receipt_date(e_at - interval '1 second', zone, cut);
    IF (e_at AT TIME ZONE zone) <> (d + cut) OR (s_at AT TIME ZONE zone) <> ((d - 1) + cut) THEN
      v_problem := 'not_cutoff';
    ELSIF d >= bm.pnc_receipt_date(clock_timestamp(), zone, cut) THEN
      v_problem := 'future';
    ELSIF r.chosen_date IS NOT NULL AND d <> r.chosen_date THEN
      -- The printed Period Ended decides the day; a different picked day is shown, never silently overridden.
      v_problem := 'other_day';
    END IF;
  END IF;
  IF v_problem IS NOT NULL THEN
    UPDATE bm.pnc_receipts x SET state = 'unreadable', problem = v_problem, version = x.version + 1,
      receipt_date = CASE WHEN v_problem = 'other_day' THEN d ELSE x.receipt_date END,
      total_cents = CASE WHEN v_problem IN ('other_day', 'not_cutoff', 'future', 'other_site', 'other_safe')
        AND COALESCE(f->'total'->>'minor_units', '') ~ '^(0|[1-9][0-9]{0,10})$' THEN (f->'total'->>'minor_units')::bigint ELSE x.total_cents END,
      report_number = left(f->>'report_identifier', 40)
     WHERE x.tenant_id = t AND x.id = r.id;
    RETURN;
  END IF;
  v_total := (f->'total'->>'minor_units')::bigint;
  IF jsonb_typeof(ext->'cashiers') = 'array' AND jsonb_array_length(ext->'cashiers') BETWEEN 1 AND 20
    AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(ext->'cashiers') c WHERE jsonb_typeof(c) <> 'object'
      OR COALESCE(c->>'name', '') !~ '^[A-Z0-9][A-Z0-9 ._-]{0,39}$' OR COALESCE(c->>'minor_units', '') !~ '^(0|[1-9][0-9]{0,10})$')
    AND (SELECT sum((c->>'minor_units')::bigint) FROM jsonb_array_elements(ext->'cashiers') c) = v_total THEN
    SELECT jsonb_agg(jsonb_build_object('name', c->>'name', 'cents', (c->>'minor_units')::bigint)) INTO v_cashiers FROM jsonb_array_elements(ext->'cashiers') c;
  END IF;
  SELECT * INTO prior FROM bm.pnc_receipts x WHERE x.tenant_id = t AND x.location_id = r.location_id AND x.receipt_date = d AND x.state = 'saved' FOR UPDATE;
  IF FOUND AND NOT r.submitted_manager THEN
    UPDATE bm.pnc_receipts x SET state = 'duplicate', receipt_date = d, total_cents = v_total, report_number = left(f->>'report_identifier', 40),
      cashiers = v_cashiers, version = x.version + 1 WHERE x.tenant_id = t AND x.id = r.id;
    RETURN;
  END IF;
  IF FOUND THEN
    UPDATE bm.pnc_receipts x SET state = 'replaced', version = x.version + 1 WHERE x.tenant_id = t AND x.id = prior.id;
  END IF;
  UPDATE bm.pnc_receipts x SET state = 'saved', problem = NULL, receipt_date = d, total_cents = v_total,
    report_number = left(f->>'report_identifier', 40), cashiers = v_cashiers, saved_at = clock_timestamp(), version = x.version + 1
    WHERE x.tenant_id = t AND x.id = r.id;
  PERFORM bm.pnc_day_alert(t, r.location_id, r.id);
END $function$;

DO $owners$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY['bm.pnc_receipt_state(bm.pnc_receipts)', 'bm.pnc_receipt_drops(bm.pnc_receipts)', 'bm.pnc_receipt_json(bm.pnc_receipts)',
    'bm.pnc_receipt_read(uuid,uuid,uuid)', 'bm.pnc_receipt_submit(uuid,uuid,uuid,integer,text,date)', 'bm.pnc_receipt_file(uuid,uuid)'] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, bm_worker', f);
  END LOOP;
  FOREACH f IN ARRAY ARRAY['bm.pnc_receipt_read(uuid,uuid,uuid)', 'bm.pnc_receipt_submit(uuid,uuid,uuid,integer,text,date)'] LOOP
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO bm_app', f);
  END LOOP;
END $owners$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
