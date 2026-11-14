-- PNC by day (owner, 14 Nov 2026). The PNC page compares each day's closing receipt with the PNC Safe drops.
--  * A PNC day runs from the PNC cutoff (10:00 PM) the night before to the cutoff on that date, and is named by
--    the date printed as "Period Ended" on the receipt. Only active PNC Safe drops in that window count.
--  * Receipt photos still go through the private evidence check and the existing PNC photo reader. When the
--    reader finishes, the receipt is filed automatically (bm.pnc_receipts): saved when the site, safe, period
--    and Day Totals total are read and match the setup, "can't be read" otherwise. Saved whether the totals
--    match or not; a difference notifies managers and owners.
--  * Who uploads: owners, partners and managers any time; employees only during a shift that carries the
--    "Sends the PNC report" duty. After a receipt is saved only a manager or owner replaces it: an employee's
--    second receipt for the same day is kept as a duplicate and the saved one stays.
--  * After two receipts that can't be read, the uploader sends one to the managers; they get a notice that opens
--    the photo and type the date and total (bm.pnc_receipt_type). Managers may type for any unreadable receipt.
--  * Managers and owners write a reason for a day's difference (bm.pnc_day_reasons). Owners set the Site Name,
--    safe serial and which employee each cashier name on the receipt is (no mapping photo needed any more).
--  * Reads: bm.pnc_month_read (every day of a month with totals; employees get only their own uploads),
--    bm.pnc_day_read (the details pop-up), bm.pnc_receipt_read (one upload, for the uploader's progress).
--  * The old "source needs attention" notice is no longer sent for receipts uploaded this way.
-- Append-only: earlier migrations are untouched.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

-- Setup without a mapping photo: the Site Name and serial typed by an owner are the mapping.
ALTER TABLE bm.pnc_source_revisions ALTER COLUMN mapping_evidence_id DROP NOT NULL;
ALTER TABLE bm.pnc_source_revisions ALTER COLUMN mapping_evidence_version DROP NOT NULL;

CREATE TABLE bm.pnc_receipts (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  location_id uuid NOT NULL,
  candidate_id uuid NOT NULL,
  evidence_id uuid NOT NULL,
  evidence_version integer NOT NULL,
  submitted_by uuid NOT NULL REFERENCES bm_auth.users(id),
  submitted_manager boolean NOT NULL,
  submitted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  state text NOT NULL DEFAULT 'reading' CHECK (state IN ('reading', 'saved', 'unreadable', 'sent', 'duplicate', 'replaced')),
  problem text CHECK (problem IN ('unreadable', 'other_site', 'other_safe', 'not_cutoff', 'future', 'setup')),
  receipt_date date,
  report_number text CHECK (report_number IS NULL OR length(report_number) <= 40),
  total_cents bigint CHECK (total_cents IS NULL OR total_cents BETWEEN 0 AND 10000000000),
  cashiers jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(cashiers) = 'array'),
  typed_by uuid REFERENCES bm_auth.users(id),
  typed_at timestamptz,
  sent_at timestamptz,
  saved_at timestamptz,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, candidate_id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id),
  FOREIGN KEY (tenant_id, candidate_id) REFERENCES bm.pnc_candidates(tenant_id, id),
  CHECK (state NOT IN ('saved', 'duplicate', 'replaced') OR (receipt_date IS NOT NULL AND total_cents IS NOT NULL))
);
CREATE UNIQUE INDEX pnc_receipts_one_saved ON bm.pnc_receipts (tenant_id, location_id, receipt_date) WHERE state = 'saved';
CREATE INDEX pnc_receipts_by_date ON bm.pnc_receipts (tenant_id, location_id, receipt_date);
CREATE INDEX pnc_receipts_by_uploader ON bm.pnc_receipts (tenant_id, location_id, submitted_by, submitted_at DESC);

CREATE TABLE bm.pnc_day_reasons (
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  receipt_date date NOT NULL,
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 1000),
  written_by uuid NOT NULL REFERENCES bm_auth.users(id),
  written_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (tenant_id, location_id, receipt_date),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id)
);

CREATE TABLE bm.pnc_cashier_links (
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  printed_name text NOT NULL CHECK (printed_name ~ '^[A-Z0-9][A-Z0-9 ._-]{0,39}$'),
  membership_id uuid NOT NULL,
  PRIMARY KEY (tenant_id, location_id, printed_name),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id),
  FOREIGN KEY (tenant_id, membership_id) REFERENCES bm.tenant_memberships(tenant_id, id)
);

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['pnc_receipts', 'pnc_day_reasons', 'pnc_cashier_links'] LOOP
    EXECUTE format('ALTER TABLE bm.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE bm.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY executor ON bm.%I TO bm_queue_executor USING (true) WITH CHECK (true)', t);
    EXECUTE format('REVOKE ALL ON bm.%I FROM PUBLIC, bm_app, bm_worker', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON bm.pnc_receipts, bm.pnc_day_reasons TO bm_queue_executor;
GRANT SELECT, INSERT, DELETE ON bm.pnc_cashier_links TO bm_queue_executor;

-- The PNC day a moment belongs to: the cutoff starts the next day.
CREATE FUNCTION bm.pnc_receipt_date(at_instant timestamptz, tz text, cutoff time) RETURNS date
LANGUAGE sql STABLE SET search_path = pg_catalog AS $function$
  SELECT ((at_instant AT TIME ZONE tz) - cutoff::interval)::date + 1
$function$;

-- The location's PNC cutoff in force today (10:00 PM when none was set).
CREATE FUNCTION bm.pnc_cutoff(t uuid, loc uuid) RETURNS time
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT COALESCE((SELECT p.cutoff_local_time FROM bm.location_pnc_reporting_policies p
    WHERE p.tenant_id = t AND p.location_id = loc AND p.effective_from <= current_date
    ORDER BY p.effective_from DESC LIMIT 1), time '22:00')
$function$;

-- Who is asking. manage: owners, partners, managers (and support sessions, read only). owner: may change setup.
CREATE FUNCTION bm.pnc_days_ctx(session_id uuid, support_id uuid, loc uuid, mutation boolean)
RETURNS TABLE (tenant_id uuid, actor_id uuid, membership_id uuid, manage boolean, owner boolean, tz text, cutoff time, today date)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; zone text; cut time;
BEGIN
  IF mutation AND support_id IS NOT NULL THEN RAISE EXCEPTION 'PNC unavailable' USING ERRCODE = 'BM404'; END IF;
  SELECT * INTO ctx FROM bm.pnc_context(session_id, support_id, loc, CASE WHEN mutation THEN 'create' ELSE 'view' END, mutation);
  IF ctx.support_grant_id IS NULL AND ctx.membership_id IS NULL THEN RAISE EXCEPTION 'PNC unavailable' USING ERRCODE = 'BM404'; END IF;
  SELECT l.timezone INTO zone FROM bm.locations l WHERE l.tenant_id = ctx.tenant_id AND l.id = loc;
  cut := bm.pnc_cutoff(ctx.tenant_id, loc);
  RETURN QUERY SELECT ctx.tenant_id, ctx.actor_id, ctx.membership_id,
    ctx.support_grant_id IS NOT NULL OR ctx.membership_role IN ('primary_owner', 'partner', 'manager'),
    ctx.support_grant_id IS NULL AND ctx.membership_role IN ('primary_owner', 'partner'),
    zone, cut, bm.pnc_receipt_date(clock_timestamp(), zone, cut);
END $function$;

-- Active PNC Safe drops per PNC day.
CREATE FUNCTION bm.pnc_day_drops(t uuid, loc uuid, from_date date, through_date date, tz text, cutoff time)
RETURNS TABLE (receipt_date date, cents bigint, drops integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT bm.pnc_receipt_date(s.occurred_at, tz, cutoff), sum(s.amount_minor_units)::bigint, count(*)::integer
    FROM bm.safe_drop_revisions s
    JOIN bm.operation_records h ON h.tenant_id = s.tenant_id AND h.id = s.operation_record_id
     AND h.current_revision_id = s.operation_revision_id AND h.current_state = 'active'
   WHERE s.tenant_id = t AND s.location_id = loc AND s.category = 'PNC Safe'
     AND s.occurred_at >= ((from_date - 1) + cutoff) AT TIME ZONE tz
     AND s.occurred_at < (through_date + cutoff) AT TIME ZONE tz
   GROUP BY 1
$function$;

-- A receipt still "reading" whose reader gave up counts as can't be read.
CREATE FUNCTION bm.pnc_receipt_state(r bm.pnc_receipts) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT CASE WHEN r.state = 'reading' AND EXISTS (SELECT 1 FROM bm.durable_jobs j
      WHERE j.tenant_id = r.tenant_id AND j.consumer = 'pnc-foundation-worker'
        AND j.dedup_key = 'candidate:' || r.candidate_id::text || ':foundation:v1' AND j.status = 'quarantined')
    THEN 'unreadable' ELSE r.state END
$function$;

CREATE FUNCTION bm.pnc_user_name(u uuid) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT COALESCE(NULLIF(btrim(x.name), ''), 'Someone') FROM bm_auth.users x WHERE x.id = u
$function$;

CREATE FUNCTION bm.pnc_receipt_json(r bm.pnc_receipts) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT jsonb_build_object('id', r.id, 'version', r.version, 'state', bm.pnc_receipt_state(r), 'problem', r.problem,
    'receipt_date', r.receipt_date, 'report_number', r.report_number, 'total_cents', r.total_cents, 'cashiers', r.cashiers,
    'evidence_id', r.evidence_id, 'submitted_by', bm.pnc_user_name(r.submitted_by), 'submitted_at', bm.operations_utc_text(r.submitted_at),
    'typed_by', CASE WHEN r.typed_by IS NULL THEN NULL ELSE bm.pnc_user_name(r.typed_by) END,
    'sent_at', CASE WHEN r.sent_at IS NULL THEN NULL ELSE bm.operations_utc_text(r.sent_at) END)
$function$;

CREATE FUNCTION bm.pnc_days_actor() RETURNS jsonb LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $function$
  SELECT jsonb_build_object('id', md5('bm:pnc:service:pnc-days')::uuid, 'kind', 'service', 'support_grant_id', NULL)
$function$;

-- Tell managers and owners when a saved receipt differs from the drops (once per receipt and drops total).
CREATE FUNCTION bm.pnc_day_alert(t uuid, loc uuid, receipt uuid) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE r bm.pnc_receipts%ROWTYPE; zone text; cut time; dropped bigint;
BEGIN
  SELECT * INTO r FROM bm.pnc_receipts x WHERE x.tenant_id = t AND x.id = receipt AND x.state = 'saved';
  IF NOT FOUND THEN RETURN; END IF;
  SELECT l.timezone INTO zone FROM bm.locations l WHERE l.tenant_id = t AND l.id = loc;
  cut := bm.pnc_cutoff(t, loc);
  SELECT COALESCE(sum(d.cents), 0) INTO dropped FROM bm.pnc_day_drops(t, loc, r.receipt_date, r.receipt_date, zone, cut) d;
  IF dropped = r.total_cents OR EXISTS (SELECT 1 FROM bm.pnc_day_reasons x WHERE x.tenant_id = t AND x.location_id = loc AND x.receipt_date = r.receipt_date) THEN
    RETURN;
  END IF;
  PERFORM bm.notification_fanout(t, loc, 'pnc-receipt:' || r.id::text || ':' || dropped::text, NULL, 'pnc_issue', 'pnc_receipt', r.id, bm.pnc_days_actor());
END $function$;

-- File a receipt once the photo reader has read it.
CREATE FUNCTION bm.pnc_receipt_file(t uuid, cand uuid) RETURNS void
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
  ELSIF ext IS NULL OR jsonb_typeof(f->'total') IS DISTINCT FROM 'object' OR f->>'starts_at' IS NULL OR f->>'ends_at' IS NULL
    OR COALESCE(f->'total'->>'minor_units', '') !~ '^(0|[1-9][0-9]{0,10})$' THEN
    v_problem := 'unreadable';
  ELSE
    s_at := (f->>'starts_at')::timestamptz; e_at := (f->>'ends_at')::timestamptz;
    d := bm.pnc_receipt_date(e_at - interval '1 second', zone, cut);
    IF (e_at AT TIME ZONE zone) <> (d + cut) OR (s_at AT TIME ZONE zone) <> ((d - 1) + cut) THEN
      v_problem := 'not_cutoff';
    ELSIF d >= bm.pnc_receipt_date(clock_timestamp(), zone, cut) THEN
      v_problem := 'future';
    END IF;
  END IF;
  IF v_problem IS NOT NULL THEN
    UPDATE bm.pnc_receipts x SET state = 'unreadable', problem = v_problem, version = x.version + 1 WHERE x.tenant_id = t AND x.id = r.id;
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

CREATE FUNCTION bm.pnc_receipt_on_reading() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
BEGIN
  IF NEW.processor_kind = 'service' THEN PERFORM bm.pnc_receipt_file(NEW.tenant_id, NEW.candidate_id); END IF;
  RETURN NEW;
END $function$;
CREATE TRIGGER pnc_receipt_on_reading AFTER INSERT ON bm.pnc_candidate_revisions FOR EACH ROW EXECUTE FUNCTION bm.pnc_receipt_on_reading();

-- Upload a checked receipt photo. Employees: during their shift with the PNC duty. Returns the receipt.
CREATE FUNCTION bm.pnc_receipt_submit(session_id uuid, loc uuid, evidence uuid, evidence_version integer, command_key text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; assignment uuid; captured jsonb; cand uuid; r bm.pnc_receipts%ROWTYPE;
BEGIN
  SELECT * INTO ctx FROM bm.pnc_days_ctx(session_id, NULL, loc, false);
  IF NOT EXISTS (SELECT 1 FROM bm.pnc_site_settings x WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc) THEN
    RAISE EXCEPTION 'PNC setup required' USING ERRCODE = 'BM422', CONSTRAINT = 'pnc_setup_required';
  END IF;
  IF NOT ctx.manage THEN
    SELECT a.id INTO assignment FROM bm.shift_assignments a
      JOIN bm.schedule_versions s ON s.tenant_id = a.tenant_id AND s.id = a.schedule_version_id
      JOIN bm.shift_assignment_responsibilities d ON d.tenant_id = a.tenant_id AND d.shift_assignment_id = a.id AND d.responsibility = 'pnc_report'
      JOIN bm.employee_location_assignments e ON e.tenant_id = a.tenant_id AND e.id = a.employee_location_assignment_id
     WHERE a.tenant_id = ctx.tenant_id AND a.location_id = loc AND a.state = 'published' AND s.status = 'published'
       AND e.status = 'active' AND e.employee_membership_id = ctx.membership_id
       AND a.resolved_start_at - bm.effective_shift_grace_seconds(a.tenant_id, a.location_id, a.resolved_end_at, a.grace_before_seconds) * interval '1 second' <= clock_timestamp()
       AND clock_timestamp() < a.resolved_end_at + bm.effective_shift_grace_seconds(a.tenant_id, a.location_id, a.resolved_end_at, a.grace_after_seconds) * interval '1 second'
     ORDER BY a.resolved_start_at LIMIT 1;
    IF assignment IS NULL THEN
      RAISE EXCEPTION 'PNC duty required' USING ERRCODE = 'BM422', CONSTRAINT = 'pnc_receipt_not_your_shift';
    END IF;
  END IF;
  captured := bm.pnc_capture(session_id, NULL, loc, evidence, evidence_version, assignment, NULL, NULL,
    CASE WHEN assignment IS NULL THEN 'Uploaded on the PNC page' END, command_key);
  cand := (captured->>'id')::uuid;
  INSERT INTO bm.pnc_receipts (tenant_id, id, location_id, candidate_id, evidence_id, evidence_version, submitted_by, submitted_manager)
  VALUES (ctx.tenant_id, gen_random_uuid(), loc, cand, evidence, evidence_version, ctx.actor_id, ctx.manage)
  ON CONFLICT (tenant_id, candidate_id) DO NOTHING;
  PERFORM bm.pnc_receipt_file(ctx.tenant_id, cand);
  SELECT * INTO r FROM bm.pnc_receipts x WHERE x.tenant_id = ctx.tenant_id AND x.candidate_id = cand;
  IF r.location_id <> loc THEN RAISE EXCEPTION 'PNC unavailable' USING ERRCODE = 'BM404'; END IF;
  RETURN bm.pnc_receipt_json(r);
END $function$;

-- One upload: the person who uploaded it, or managers and owners.
CREATE FUNCTION bm.pnc_receipt_read(session_id uuid, loc uuid, receipt uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; r bm.pnc_receipts%ROWTYPE; unreadable integer;
BEGIN
  SELECT * INTO ctx FROM bm.pnc_days_ctx(session_id, NULL, loc, false);
  SELECT * INTO r FROM bm.pnc_receipts x WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.id = receipt;
  IF NOT FOUND OR NOT ctx.manage AND r.submitted_by <> ctx.actor_id THEN RAISE EXCEPTION 'PNC unavailable' USING ERRCODE = 'BM404'; END IF;
  SELECT count(*) INTO unreadable FROM bm.pnc_receipts x WHERE x.tenant_id = r.tenant_id AND x.location_id = loc
    AND x.submitted_by = r.submitted_by AND x.submitted_at > clock_timestamp() - interval '24 hours'
    AND bm.pnc_receipt_state(x) IN ('unreadable', 'sent');
  RETURN bm.pnc_receipt_json(r) || jsonb_build_object('unreadable_tries', unreadable,
    'can_send', bm.pnc_receipt_state(r) = 'unreadable' AND r.submitted_by = ctx.actor_id AND unreadable >= 2,
    'can_type', ctx.manage AND bm.pnc_receipt_state(r) IN ('unreadable', 'sent', 'duplicate'));
END $function$;

-- After two receipts that can't be read, the uploader asks the managers to check one.
CREATE FUNCTION bm.pnc_receipt_send(session_id uuid, loc uuid, receipt uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; r bm.pnc_receipts%ROWTYPE; info jsonb;
BEGIN
  SELECT * INTO ctx FROM bm.pnc_days_ctx(session_id, NULL, loc, false);
  PERFORM pg_advisory_xact_lock(hashtextextended('pnc-receipts:' || loc::text, 0));
  info := bm.pnc_receipt_read(session_id, loc, receipt);
  IF NOT (info->>'can_send')::boolean THEN
    RAISE EXCEPTION 'PNC send unavailable' USING ERRCODE = 'BM422', CONSTRAINT = 'pnc_receipt_send';
  END IF;
  UPDATE bm.pnc_receipts x SET state = 'sent', problem = COALESCE(x.problem, 'unreadable'), sent_at = clock_timestamp(), version = x.version + 1
   WHERE x.tenant_id = ctx.tenant_id AND x.id = receipt RETURNING * INTO r;
  PERFORM bm.notification_fanout(ctx.tenant_id, loc, 'pnc-receipt-check:' || r.id::text, NULL, 'pnc_receipt_check', 'pnc_receipt', r.id,
    jsonb_build_object('kind', 'user', 'id', ctx.membership_id));
  RETURN bm.pnc_receipt_json(r);
END $function$;

-- A manager or owner types the date and total of a receipt that couldn't be read (or uses a duplicate instead).
CREATE FUNCTION bm.pnc_receipt_type(session_id uuid, loc uuid, receipt uuid, expected integer, d date, cents bigint) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; r bm.pnc_receipts%ROWTYPE;
BEGIN
  SELECT * INTO ctx FROM bm.pnc_days_ctx(session_id, NULL, loc, true);
  IF NOT ctx.manage THEN RAISE EXCEPTION 'PNC unavailable' USING ERRCODE = 'BM404'; END IF;
  IF d IS NULL OR d >= ctx.today THEN RAISE EXCEPTION 'PNC day not over' USING ERRCODE = 'BM422', CONSTRAINT = 'pnc_receipt_future'; END IF;
  IF cents IS NULL OR cents < 0 OR cents > 10000000000 THEN RAISE EXCEPTION 'PNC total' USING ERRCODE = 'BM422', CONSTRAINT = 'pnc_receipt_total'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('pnc-receipts:' || loc::text, 0));
  SELECT * INTO r FROM bm.pnc_receipts x WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.id = receipt FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'PNC unavailable' USING ERRCODE = 'BM404'; END IF;
  IF r.version <> expected THEN RAISE EXCEPTION 'PNC receipt changed' USING ERRCODE = 'BM409', CONSTRAINT = 'pnc_receipt_version'; END IF;
  IF bm.pnc_receipt_state(r) NOT IN ('unreadable', 'sent', 'duplicate') THEN
    RAISE EXCEPTION 'PNC receipt not typeable' USING ERRCODE = 'BM422', CONSTRAINT = 'pnc_receipt_typeable';
  END IF;
  UPDATE bm.pnc_receipts x SET state = 'replaced', version = x.version + 1
   WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.receipt_date = d AND x.state = 'saved';
  UPDATE bm.pnc_receipts x SET state = 'saved', receipt_date = d, total_cents = cents, typed_by = ctx.actor_id, typed_at = clock_timestamp(),
    saved_at = clock_timestamp(), cashiers = CASE WHEN x.state = 'duplicate' AND x.total_cents = cents THEN x.cashiers ELSE '[]'::jsonb END,
    version = x.version + 1
   WHERE x.tenant_id = ctx.tenant_id AND x.id = r.id RETURNING * INTO r;
  INSERT INTO bm.audit_events (tenant_id, id, location_id, actor_id, actor_kind, action, record_type, record_id, record_version, details)
  VALUES (ctx.tenant_id, gen_random_uuid(), loc, ctx.actor_id, 'user', 'pnc.receipt.typed', 'pnc_receipt', r.id, r.version,
    jsonb_build_object('receipt_date', d, 'total_cents', cents));
  PERFORM bm.pnc_day_alert(ctx.tenant_id, loc, r.id);
  RETURN bm.pnc_receipt_json(r);
END $function$;

-- The reason for a day's difference (managers and owners). An empty reason removes it.
CREATE FUNCTION bm.pnc_reason_save(session_id uuid, loc uuid, d date, body text, expected integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; prior bm.pnc_day_reasons%ROWTYPE; text_value text := btrim(COALESCE(body, ''));
BEGIN
  SELECT * INTO ctx FROM bm.pnc_days_ctx(session_id, NULL, loc, true);
  IF NOT ctx.manage THEN RAISE EXCEPTION 'PNC unavailable' USING ERRCODE = 'BM404'; END IF;
  IF d IS NULL OR d > ctx.today OR length(text_value) > 1000 THEN RAISE EXCEPTION 'PNC reason' USING ERRCODE = 'BM422', CONSTRAINT = 'pnc_reason'; END IF;
  SELECT * INTO prior FROM bm.pnc_day_reasons x WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.receipt_date = d FOR UPDATE;
  IF COALESCE(prior.version, 0) <> expected THEN RAISE EXCEPTION 'PNC reason changed' USING ERRCODE = 'BM409', CONSTRAINT = 'pnc_reason_version'; END IF;
  IF text_value = '' THEN
    DELETE FROM bm.pnc_day_reasons x WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.receipt_date = d;
  ELSIF prior.version IS NULL THEN
    INSERT INTO bm.pnc_day_reasons (tenant_id, location_id, receipt_date, reason, written_by) VALUES (ctx.tenant_id, loc, d, text_value, ctx.actor_id);
  ELSE
    UPDATE bm.pnc_day_reasons x SET reason = text_value, written_by = ctx.actor_id, written_at = clock_timestamp(), version = x.version + 1
     WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.receipt_date = d;
  END IF;
  INSERT INTO bm.audit_events (tenant_id, id, location_id, actor_id, actor_kind, action, record_type, record_id, record_version, details)
  VALUES (ctx.tenant_id, gen_random_uuid(), loc, ctx.actor_id, 'user', 'pnc.day.reason', 'pnc_day', loc, COALESCE(prior.version, 0) + 1,
    jsonb_build_object('receipt_date', d, 'reason', NULLIF(text_value, '')));
  RETURN jsonb_build_object('status', 'saved');
END $function$;

-- Every PNC day of a month (through today) for managers and owners; employees get only their own uploads.
CREATE FUNCTION bm.pnc_month_read(session_id uuid, support_id uuid, loc uuid, month date) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; first_day date := date_trunc('month', month)::date; last_day date; settings bm.pnc_site_settings%ROWTYPE;
  can_upload boolean; v_days jsonb := '[]'::jsonb; v_mine jsonb; v_waiting jsonb := '[]'::jsonb;
BEGIN
  SELECT * INTO ctx FROM bm.pnc_days_ctx(session_id, support_id, loc, false);
  IF month IS NULL THEN RAISE EXCEPTION 'PNC month' USING ERRCODE = 'BM422'; END IF;
  last_day := LEAST((first_day + interval '1 month')::date - 1, ctx.today);
  SELECT * INTO settings FROM bm.pnc_site_settings x WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc;
  can_upload := support_id IS NULL AND settings.site_name IS NOT NULL AND (ctx.manage
    OR bm.employee_report_duty_live(ctx.tenant_id, loc, ctx.actor_id, 'pnc_report', clock_timestamp()));
  IF ctx.manage AND first_day <= ctx.today THEN
    WITH days AS (SELECT g::date AS d FROM generate_series(first_day, last_day, interval '1 day') g),
    drops AS (SELECT * FROM bm.pnc_day_drops(ctx.tenant_id, loc, first_day, last_day, ctx.tz, ctx.cutoff)),
    day_rows AS (
      SELECT days.d, COALESCE(drops.cents, 0) AS dropped, COALESCE(drops.drops, 0) AS drop_count, r AS receipt, why AS reason
        FROM days LEFT JOIN drops ON drops.receipt_date = days.d
        LEFT JOIN bm.pnc_receipts r ON r.tenant_id = ctx.tenant_id AND r.location_id = loc AND r.receipt_date = days.d AND r.state = 'saved'
        LEFT JOIN bm.pnc_day_reasons why ON why.tenant_id = ctx.tenant_id AND why.location_id = loc AND why.receipt_date = days.d)
    SELECT COALESCE(jsonb_agg(jsonb_build_object('date', day_rows.d, 'drops_cents', day_rows.dropped, 'drop_count', day_rows.drop_count,
      'receipt', CASE WHEN (day_rows.receipt).id IS NULL THEN NULL ELSE jsonb_build_object('id', (day_rows.receipt).id, 'total_cents', (day_rows.receipt).total_cents,
        'report_number', (day_rows.receipt).report_number, 'typed', (day_rows.receipt).typed_by IS NOT NULL) END,
      'difference_cents', CASE WHEN (day_rows.receipt).id IS NULL THEN NULL ELSE day_rows.dropped - (day_rows.receipt).total_cents END,
      'reason', CASE WHEN (day_rows.reason).reason IS NULL THEN NULL ELSE jsonb_build_object('text', (day_rows.reason).reason,
        'by', bm.pnc_user_name((day_rows.reason).written_by), 'version', (day_rows.reason).version) END,
      'status', CASE WHEN day_rows.d = ctx.today THEN 'open' WHEN (day_rows.receipt).id IS NULL THEN 'no_receipt'
        WHEN day_rows.dropped = (day_rows.receipt).total_cents THEN 'matched' WHEN (day_rows.reason).reason IS NOT NULL THEN 'explained' ELSE 'difference' END)
      ORDER BY day_rows.d DESC), '[]'::jsonb) INTO v_days FROM day_rows;
    IF support_id IS NULL THEN
      SELECT COALESCE(jsonb_agg(bm.pnc_receipt_json(r) ORDER BY r.sent_at), '[]'::jsonb) INTO v_waiting
        FROM bm.pnc_receipts r WHERE r.tenant_id = ctx.tenant_id AND r.location_id = loc AND r.state = 'sent';
    END IF;
  END IF;
  SELECT COALESCE(jsonb_agg(q.j ORDER BY q.at DESC), '[]'::jsonb) INTO v_mine
    FROM (SELECT bm.pnc_receipt_json(x) AS j, x.submitted_at AS at FROM bm.pnc_receipts x
           WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.submitted_by = ctx.actor_id
           ORDER BY x.submitted_at DESC LIMIT 8) q;
  RETURN jsonb_build_object('month', to_char(first_day, 'YYYY-MM'), 'today', ctx.today, 'manage', ctx.manage, 'owner', ctx.owner,
    'can_upload', can_upload, 'setup', settings.site_name IS NOT NULL, 'cutoff', to_char(ctx.cutoff, 'HH24:MI'),
    'days', v_days, 'waiting', v_waiting, 'mine', CASE WHEN support_id IS NULL THEN v_mine ELSE '[]'::jsonb END);
END $function$;

-- The details pop-up for one PNC day (managers, owners and support sessions).
CREATE FUNCTION bm.pnc_day_read(session_id uuid, support_id uuid, loc uuid, d date) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; r bm.pnc_receipts%ROWTYPE; why bm.pnc_day_reasons%ROWTYPE; v_drops jsonb; v_people jsonb; dropped bigint; v_earlier jsonb;
BEGIN
  SELECT * INTO ctx FROM bm.pnc_days_ctx(session_id, support_id, loc, false);
  IF NOT ctx.manage OR d IS NULL OR d > ctx.today THEN RAISE EXCEPTION 'PNC unavailable' USING ERRCODE = 'BM404'; END IF;
  SELECT * INTO r FROM bm.pnc_receipts x WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.receipt_date = d AND x.state = 'saved';
  SELECT * INTO why FROM bm.pnc_day_reasons x WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.receipt_date = d;
  WITH list AS (
    SELECT s.occurred_at, s.amount_minor_units AS cents,
      CASE WHEN h.original_author_kind = 'tenant_membership' THEN h.original_author_id END AS member
      FROM bm.safe_drop_revisions s
      JOIN bm.operation_records h ON h.tenant_id = s.tenant_id AND h.id = s.operation_record_id
       AND h.current_revision_id = s.operation_revision_id AND h.current_state = 'active'
     WHERE s.tenant_id = ctx.tenant_id AND s.location_id = loc AND s.category = 'PNC Safe'
       AND s.occurred_at >= ((d - 1) + ctx.cutoff) AT TIME ZONE ctx.tz AND s.occurred_at < (d + ctx.cutoff) AT TIME ZONE ctx.tz)
  SELECT COALESCE(jsonb_agg(jsonb_build_object('at', bm.operations_utc_text(list.occurred_at), 'cents', list.cents, 'member', list.member,
      'person', COALESCE((SELECT bm.pnc_user_name(m.user_id) FROM bm.tenant_memberships m WHERE m.tenant_id = ctx.tenant_id AND m.id = list.member), 'Someone'))
      ORDER BY list.occurred_at), '[]'::jsonb), COALESCE(sum(list.cents), 0)
    INTO v_drops, dropped FROM list;
  -- By person: drops per person, and the receipt's cashier totals for linked names (unlinked names on their own).
  WITH dropped_by AS (
    SELECT (x->>'member')::uuid AS member, max(x->>'person') AS person, sum((x->>'cents')::bigint) AS cents
      FROM jsonb_array_elements(v_drops) x GROUP BY 1),
  printed AS (
    SELECT c->>'name' AS name, (c->>'cents')::bigint AS cents, l.membership_id AS member
      FROM jsonb_array_elements(COALESCE(r.cashiers, '[]'::jsonb)) c
      LEFT JOIN bm.pnc_cashier_links l ON l.tenant_id = ctx.tenant_id AND l.location_id = loc AND l.printed_name = c->>'name'),
  joined AS (
    SELECT COALESCE(dropped_by.member, printed.member) AS member,
      COALESCE(dropped_by.person, (SELECT bm.pnc_user_name(m.user_id) FROM bm.tenant_memberships m WHERE m.tenant_id = ctx.tenant_id AND m.id = printed.member), printed.name) AS person,
      printed.name AS printed_name, printed.cents AS receipt_cents, dropped_by.cents AS drops_cents
      FROM dropped_by FULL JOIN printed ON printed.member IS NOT NULL AND printed.member = dropped_by.member)
  SELECT COALESCE(jsonb_agg(jsonb_build_object('person', joined.person, 'printed_name', joined.printed_name,
      'receipt_cents', joined.receipt_cents, 'drops_cents', COALESCE(joined.drops_cents, 0)) ORDER BY joined.person), '[]'::jsonb)
    INTO v_people FROM joined;
  SELECT COALESCE(jsonb_agg(bm.pnc_receipt_json(x) ORDER BY x.submitted_at DESC), '[]'::jsonb) INTO v_earlier
    FROM bm.pnc_receipts x WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.receipt_date = d AND x.state IN ('replaced', 'duplicate');
  RETURN jsonb_build_object('date', d, 'today', ctx.today,
    'starts_at', bm.operations_utc_text(((d - 1) + ctx.cutoff) AT TIME ZONE ctx.tz), 'ends_at', bm.operations_utc_text((d + ctx.cutoff) AT TIME ZONE ctx.tz),
    'receipt', CASE WHEN r.id IS NULL THEN NULL ELSE bm.pnc_receipt_json(r) END,
    'drops_cents', dropped, 'difference_cents', CASE WHEN r.id IS NULL THEN NULL ELSE dropped - r.total_cents END,
    'drops', v_drops, 'people', v_people, 'cashiers_read', jsonb_array_length(COALESCE(r.cashiers, '[]'::jsonb)) > 0,
    'reason', CASE WHEN why.reason IS NULL THEN NULL ELSE jsonb_build_object('text', why.reason, 'by', bm.pnc_user_name(why.written_by),
      'at', bm.operations_utc_text(why.written_at), 'version', why.version) END,
    'earlier', v_earlier, 'can_write', support_id IS NULL);
END $function$;

-- Setup: Site Name, safe serial and cashier names (owners and partners change it; managers see it).
CREATE FUNCTION bm.pnc_setup_read(session_id uuid, loc uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; settings bm.pnc_site_settings%ROWTYPE;
BEGIN
  SELECT * INTO ctx FROM bm.pnc_days_ctx(session_id, NULL, loc, false);
  IF NOT ctx.manage THEN RAISE EXCEPTION 'PNC unavailable' USING ERRCODE = 'BM404'; END IF;
  SELECT * INTO settings FROM bm.pnc_site_settings x WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc;
  RETURN jsonb_build_object('site_name', settings.site_name, 'safe_serial', settings.safe_serial, 'owner', ctx.owner,
    'version', COALESCE((SELECT max(s.version) FROM bm.pnc_source_revisions s WHERE s.tenant_id = ctx.tenant_id AND s.location_id = loc), 0),
    'cashiers', COALESCE((SELECT jsonb_agg(jsonb_build_object('name', n.name, 'membership_id', l.membership_id) ORDER BY n.name)
      FROM (SELECT DISTINCT c->>'name' AS name FROM bm.pnc_receipts r, jsonb_array_elements(r.cashiers) c
             WHERE r.tenant_id = ctx.tenant_id AND r.location_id = loc
            UNION SELECT l2.printed_name FROM bm.pnc_cashier_links l2 WHERE l2.tenant_id = ctx.tenant_id AND l2.location_id = loc) n
      LEFT JOIN bm.pnc_cashier_links l ON l.tenant_id = ctx.tenant_id AND l.location_id = loc AND l.printed_name = n.name), '[]'::jsonb),
    'people', COALESCE((SELECT jsonb_agg(jsonb_build_object('membership_id', m.id, 'name', bm.pnc_user_name(m.user_id)) ORDER BY bm.pnc_user_name(m.user_id))
      FROM bm.tenant_memberships m WHERE m.tenant_id = ctx.tenant_id AND m.status = 'active'
        AND EXISTS (SELECT 1 FROM bm.employee_location_assignments e WHERE e.tenant_id = m.tenant_id AND e.employee_membership_id = m.id
          AND e.location_id = loc AND e.status = 'active')), '[]'::jsonb));
END $function$;

CREATE FUNCTION bm.pnc_setup_save(session_id uuid, loc uuid, expected integer, site text, serial text, links jsonb) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; m bm.pnc_machines%ROWTYPE; head integer; prior bm.pnc_site_settings%ROWTYPE;
  v_site text := upper(btrim(COALESCE(site, '')) COLLATE "C"); v_serial text := NULLIF(upper(btrim(COALESCE(serial, '')) COLLATE "C"), '');
BEGIN
  SELECT * INTO ctx FROM bm.pnc_days_ctx(session_id, NULL, loc, true);
  IF NOT ctx.owner THEN RAISE EXCEPTION 'PNC unavailable' USING ERRCODE = 'BM404'; END IF;
  IF v_site !~ '^[A-Z0-9][A-Z0-9_-]{0,199}$' OR v_serial IS NOT NULL AND v_serial !~ '^[A-Z0-9][A-Z0-9_-]{0,199}$' THEN
    RAISE EXCEPTION 'PNC setup' USING ERRCODE = 'BM422', CONSTRAINT = 'pnc_setup_values';
  END IF;
  IF links IS NULL OR jsonb_typeof(links) <> 'array' OR jsonb_array_length(links) > 40 OR EXISTS (SELECT 1 FROM jsonb_array_elements(links) x
      WHERE jsonb_typeof(x) <> 'object' OR COALESCE(x->>'name', '') !~ '^[A-Z0-9][A-Z0-9 ._-]{0,39}$'
        OR NOT EXISTS (SELECT 1 FROM bm.tenant_memberships t WHERE t.tenant_id = ctx.tenant_id AND t.id::text = x->>'membership_id' AND t.status = 'active')) THEN
    RAISE EXCEPTION 'PNC setup' USING ERRCODE = 'BM422', CONSTRAINT = 'pnc_setup_values';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('pnc:' || loc::text, 0));
  PERFORM pg_advisory_xact_lock(hashtextextended('pnc-sites:' || ctx.tenant_id::text, 0));
  SELECT COALESCE(max(s.version), 0) INTO head FROM bm.pnc_source_revisions s WHERE s.tenant_id = ctx.tenant_id AND s.location_id = loc;
  IF head <> expected THEN RAISE EXCEPTION 'PNC setup changed' USING ERRCODE = 'BM409', CONSTRAINT = 'pnc_setup_version'; END IF;
  IF EXISTS (SELECT 1 FROM bm.pnc_site_settings s WHERE s.tenant_id = ctx.tenant_id AND s.site_name = v_site AND s.location_id <> loc) THEN
    RAISE EXCEPTION 'PNC site taken' USING ERRCODE = 'BM409', CONSTRAINT = 'pnc_setup_site_taken';
  END IF;
  SELECT * INTO prior FROM bm.pnc_site_settings s WHERE s.tenant_id = ctx.tenant_id AND s.location_id = loc;
  IF prior.site_name IS DISTINCT FROM v_site OR prior.safe_serial IS DISTINCT FROM v_serial THEN
    PERFORM bm.ensure_pnc_safe(ctx.tenant_id, loc);
    m := bm.pnc_single_safe(ctx.tenant_id, loc, clock_timestamp());
    INSERT INTO bm.pnc_source_revisions (tenant_id, location_id, version, machine_id, machine_version, printed_identifier, allow_missing_identifier,
      mapping_evidence_id, mapping_evidence_version, approved_by, approval_note, recorded_at)
    VALUES (ctx.tenant_id, loc, head + 1, m.id, m.version, v_site, false, NULL, NULL, ctx.actor_id, 'Set on the PNC setup page', clock_timestamp());
    INSERT INTO bm.pnc_site_settings VALUES (ctx.tenant_id, loc, v_site, v_serial, head + 1)
      ON CONFLICT (tenant_id, location_id) DO UPDATE SET site_name = EXCLUDED.site_name, safe_serial = EXCLUDED.safe_serial, source_version = EXCLUDED.source_version;
    PERFORM bm.pnc_emit(ctx.tenant_id, ctx.actor_id, NULL, loc, 'pnc_source', loc, head + 1, 'internal.pnc.source.changed.v1',
      jsonb_build_object('location_id', loc, 'version', head + 1, 'machine_id', m.id));
  END IF;
  DELETE FROM bm.pnc_cashier_links l WHERE l.tenant_id = ctx.tenant_id AND l.location_id = loc;
  INSERT INTO bm.pnc_cashier_links (tenant_id, location_id, printed_name, membership_id)
    SELECT DISTINCT ON (x->>'name') ctx.tenant_id, loc, x->>'name', (x->>'membership_id')::uuid FROM jsonb_array_elements(links) x;
  INSERT INTO bm.audit_events (tenant_id, id, location_id, actor_id, actor_kind, action, record_type, record_id, record_version, details)
  VALUES (ctx.tenant_id, gen_random_uuid(), loc, ctx.actor_id, 'user', 'pnc.setup.saved', 'pnc_setup', loc, head + 1,
    jsonb_build_object('site_name', v_site, 'safe_serial', v_serial, 'cashier_links', jsonb_array_length(links)));
  RETURN jsonb_build_object('status', 'saved');
END $function$;

-- Notices: the new kind, its title, and the link that opens the PNC page.
ALTER TABLE bm.notification_inbox DROP CONSTRAINT notification_inbox_kind_check;
ALTER TABLE bm.notification_inbox ADD CONSTRAINT notification_inbox_kind_check CHECK (kind IN (
  'correction','report_revision','pnc_issue','fuel_issue','advance','void_summary','source_failure',
  'schedule_change','import','owner_confirmation','report_replaced','pos_report_due','pos_report_missing',
  'cash_over_limit','fuel_variance','pnc_receipt_check'));

DO $patch$
DECLARE original text; anchor text;
BEGIN
  original := pg_get_functiondef('bm.notification_project(bm.notification_inbox)'::regprocedure);
  anchor := 'WHEN ''fuel_variance'' THEN ''Fuel inventory is over the allowed variance''';
  IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN
    RAISE EXCEPTION 'Unexpected notification_project definition';
  END IF;
  EXECUTE replace(original, anchor, anchor || ' WHEN ''pnc_receipt_check'' THEN ''A PNC receipt needs its total typed''');

  original := pg_get_functiondef('bm.notification_detail(uuid,uuid,boolean)'::regprocedure);
  anchor := $a$ ELSIF n.target_type IN('payout','safe_drop') AND result->>'href' LIKE '/operations%' THEN$a$;
  IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN
    RAISE EXCEPTION 'Unexpected notification_detail definition';
  END IF;
  EXECUTE replace(original, anchor, $r$ ELSIF n.target_type='pnc_receipt' THEN
  result:=jsonb_set(result,'{href}',to_jsonb('/operations?location='||n.location_id::text||'&module=pnc&receipt='||n.target_id::text));$r$ || anchor);

  -- A setup saved on the PNC setup page has no mapping photo: the reader skips that check only then.
  original := pg_get_functiondef('bm.pnc_worker_context(uuid)'::regprocedure);
  anchor := '  PERFORM bm.pnc_evidence(a.tenant_id,a.location_id,mapping_id,mapping_version);';
  IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN
    RAISE EXCEPTION 'Unexpected pnc_worker_context definition';
  END IF;
  EXECUTE replace(original, anchor, '  IF mapping_id IS NOT NULL THEN PERFORM bm.pnc_evidence(a.tenant_id,a.location_id,mapping_id,mapping_version); END IF;');

  -- Receipts uploaded on the PNC page are filed automatically: no "source needs attention" notice for them.
  original := pg_get_functiondef('bm.notification_outbox_enqueue()'::regprocedure);
  anchor := ' IF NEW.schema_version=1 AND NEW.location_id IS NOT NULL AND NEW.event_type IN(';
  IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN
    RAISE EXCEPTION 'Unexpected notification_outbox_enqueue definition';
  END IF;
  EXECUTE replace(original, anchor, ' IF NEW.event_type=''candidate.attention.v1'' AND EXISTS(SELECT 1 FROM bm.pnc_receipts x WHERE x.tenant_id=NEW.tenant_id AND x.candidate_id=NEW.aggregate_id) THEN RETURN NEW; END IF;' || chr(10) || anchor);
END $patch$;

DO $owners$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'bm.pnc_receipt_date(timestamptz,text,time)', 'bm.pnc_cutoff(uuid,uuid)', 'bm.pnc_days_ctx(uuid,uuid,uuid,boolean)',
    'bm.pnc_day_drops(uuid,uuid,date,date,text,time)', 'bm.pnc_receipt_state(bm.pnc_receipts)', 'bm.pnc_user_name(uuid)',
    'bm.pnc_receipt_json(bm.pnc_receipts)', 'bm.pnc_days_actor()', 'bm.pnc_day_alert(uuid,uuid,uuid)', 'bm.pnc_receipt_file(uuid,uuid)',
    'bm.pnc_receipt_on_reading()', 'bm.pnc_receipt_submit(uuid,uuid,uuid,integer,text)', 'bm.pnc_receipt_read(uuid,uuid,uuid)',
    'bm.pnc_receipt_send(uuid,uuid,uuid)', 'bm.pnc_receipt_type(uuid,uuid,uuid,integer,date,bigint)', 'bm.pnc_reason_save(uuid,uuid,date,text,integer)',
    'bm.pnc_month_read(uuid,uuid,uuid,date)', 'bm.pnc_day_read(uuid,uuid,uuid,date)', 'bm.pnc_setup_read(uuid,uuid)',
    'bm.pnc_setup_save(uuid,uuid,integer,text,text,jsonb)'
  ] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, bm_worker', f);
  END LOOP;
  FOREACH f IN ARRAY ARRAY[
    'bm.pnc_receipt_submit(uuid,uuid,uuid,integer,text)', 'bm.pnc_receipt_read(uuid,uuid,uuid)', 'bm.pnc_receipt_send(uuid,uuid,uuid)',
    'bm.pnc_receipt_type(uuid,uuid,uuid,integer,date,bigint)', 'bm.pnc_reason_save(uuid,uuid,date,text,integer)',
    'bm.pnc_month_read(uuid,uuid,uuid,date)', 'bm.pnc_day_read(uuid,uuid,uuid,date)', 'bm.pnc_setup_read(uuid,uuid)',
    'bm.pnc_setup_save(uuid,uuid,integer,text,text,jsonb)'
  ] LOOP
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO bm_app', f);
  END LOOP;
END $owners$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
