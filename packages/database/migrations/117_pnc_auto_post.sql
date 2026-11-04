-- Phase 2 step 6 (D-47): PNC auto-post when the totals match.
--  * bm.pnc_auto_post_settings: one switch per location, OFF by default. Only owners and partners change it.
--  * A PNC photo reading that nobody has reviewed yet is posted by the system only when every check passes:
--    report number (D + at least six digits), site name and safe serial match the location's PNC settings,
--    start and end are exactly the location's PNC window (10 pm to 10 pm), the window has ended, currency
--    and total are readable and the total is above zero, one safe is active for the whole window, the PNC
--    setup has not changed since the capture, the photo file is still the clean original, and the report
--    either starts the window or replaces exactly the current report for it. On top of that the report total
--    must equal the PNC Safe Drop total for the window (current, active drops only).
--  * Totals differ: nothing is posted; managers and owners get the existing "PNC comparison needs attention"
--    notice (one per distinct Safe Drop total).
--  * Recheck: whenever a Safe Drop is created or changed (at commit), and when the switch is turned on, the
--    location's waiting photo readings from the last 40 days are checked again. Reports posted automatically
--    are checked against the current drops; if they no longer match, managers and owners are alerted. The
--    report stays posted.
--  * Every automatic post is recorded in bm.pnc_auto_posts (daily list) and in the audit log as a service
--    action. The candidate and report reads say "posted_automatically"; the candidate read also gives the
--    submitter's name and the report it replaces.
-- Append-only: earlier migrations are untouched.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE TABLE bm.pnc_auto_post_settings (
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  enabled boolean NOT NULL DEFAULT false,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_by_actor_id uuid REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  updated_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, location_id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT
);
CREATE TABLE bm.pnc_auto_posts (
  tenant_id uuid NOT NULL,
  report_id uuid NOT NULL,
  location_id uuid NOT NULL,
  window_id uuid NOT NULL,
  candidate_id uuid NOT NULL,
  local_date date NOT NULL,
  currency text NOT NULL,
  report_total numeric NOT NULL CHECK (report_total > 0),
  safe_drop_total numeric NOT NULL,
  safe_drop_revisions jsonb NOT NULL,
  posted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, report_id),
  UNIQUE (tenant_id, candidate_id),
  FOREIGN KEY (tenant_id, report_id) REFERENCES bm.pnc_reports(tenant_id, id),
  FOREIGN KEY (tenant_id, location_id, window_id) REFERENCES bm.pnc_windows(tenant_id, location_id, id),
  CHECK (report_total = safe_drop_total)
);
CREATE INDEX pnc_auto_posts_daily ON bm.pnc_auto_posts (tenant_id, location_id, local_date, posted_at);
CREATE TRIGGER immutable BEFORE UPDATE OR DELETE ON bm.pnc_auto_posts FOR EACH ROW EXECUTE FUNCTION bm.pnc_immutable();
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['pnc_auto_post_settings','pnc_auto_posts'] LOOP
    EXECUTE format('ALTER TABLE bm.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE bm.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY executor ON bm.%I TO bm_queue_executor USING (true) WITH CHECK (true)', t);
    EXECUTE format('REVOKE ALL ON bm.%I FROM PUBLIC, bm_app, bm_worker', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON bm.pnc_auto_post_settings TO bm_queue_executor;
GRANT SELECT, INSERT ON bm.pnc_auto_posts TO bm_queue_executor;

-- Current, active PNC Safe drops for one window (the same set the PNC comparison uses).
CREATE FUNCTION bm.pnc_auto_post_drops(tenant uuid, loc uuid, machine uuid, start_at timestamptz, end_at timestamptz, currency_code text)
RETURNS TABLE(total numeric, compatible boolean, revisions jsonb)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT COALESCE(sum(s.amount_minor_units), 0), COALESCE(bool_and(s.currency = currency_code), true),
         COALESCE(jsonb_agg(s.operation_revision_id ORDER BY s.operation_revision_id), '[]'::jsonb)
    FROM bm.safe_drop_revisions s JOIN bm.operation_records h
      ON h.tenant_id = s.tenant_id AND h.id = s.operation_record_id AND h.current_revision_id = s.operation_revision_id
     AND h.current_state = 'active'
   WHERE s.tenant_id = tenant AND s.location_id = loc AND s.category = 'PNC Safe' AND s.pnc_machine_id = machine
     AND start_at <= s.occurred_at AND s.occurred_at < end_at
$$;

CREATE FUNCTION bm.pnc_auto_post_actor() RETURNS jsonb LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT jsonb_build_object('id', md5('bm:pnc:service:pnc-auto-post')::uuid, 'kind', 'service', 'support_grant_id', NULL)
$$;

-- Returns 'disabled', 'ineligible', 'mismatch' or 'posted'. The caller holds no special authority: this is
-- a service decision made only from stored facts. Errors are left to bm.pnc_auto_post_try.
CREATE FUNCTION bm.pnc_auto_post_evaluate(tenant uuid, loc uuid, record uuid) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c bm.pnc_candidates%ROWTYPE; r bm.pnc_candidate_revisions%ROWTYPE; s bm.pnc_source_revisions%ROWTYPE;
  settings bm.pnc_site_settings%ROWTYPE; original bm.pnc_image_extractions%ROWTYPE; location bm.locations%ROWTYPE;
  policy bm.location_pnc_reporting_policies%ROWTYPE; m bm.pnc_machines%ROWTYPE; w bm.pnc_windows%ROWTYPE; head bm.pnc_reports%ROWTYPE;
  head_found boolean := false; start_at timestamptz; end_at timestamptz; local_date date; total numeric; drops record;
  target uuid := gen_random_uuid(); next_version integer; new_fields jsonb; refs jsonb;
  service_id uuid := md5('bm:pnc:service:pnc-auto-post')::uuid;
BEGIN
  -- Same lock order as a manager's post: location -> candidate -> report head.
  PERFORM pg_advisory_xact_lock(hashtextextended('pnc:' || loc::text, 0));
  PERFORM set_config('app.tenant_id', tenant::text, true);
  IF NOT EXISTS (SELECT 1 FROM bm.pnc_auto_post_settings a WHERE a.tenant_id = tenant AND a.location_id = loc AND a.enabled) THEN
    RETURN 'disabled';
  END IF;
  SELECT * INTO location FROM bm.locations l WHERE l.tenant_id = tenant AND l.id = loc FOR SHARE;
  SELECT * INTO c FROM bm.pnc_candidates p WHERE p.tenant_id = tenant AND p.location_id = loc AND p.id = record;
  IF NOT FOUND THEN RETURN 'ineligible'; END IF;
  SELECT * INTO r FROM bm.pnc_candidate_revisions v WHERE v.tenant_id = tenant AND v.candidate_id = record ORDER BY v.version DESC LIMIT 1;
  -- Only a photo reading nobody has reviewed or changed, whose only open point is the review itself.
  IF r.status <> 'needs_attention' OR r.processor_kind <> 'service' OR r.parser_version <> 'pnc-day-report-rapidocr-v1'
     OR r.validation_reasons <> ARRAY['source_review_required']::text[] THEN
    RETURN 'ineligible';
  END IF;
  SELECT * INTO original FROM bm.pnc_image_extractions x WHERE x.tenant_id = tenant AND x.candidate_id = record;
  IF NOT FOUND THEN RETURN 'ineligible'; END IF;
  SELECT * INTO settings FROM bm.pnc_site_settings x WHERE x.tenant_id = tenant AND x.location_id = loc;
  IF NOT FOUND THEN RETURN 'ineligible'; END IF;
  SELECT * INTO s FROM bm.pnc_source_revisions p WHERE p.tenant_id = tenant AND p.location_id = loc ORDER BY p.version DESC LIMIT 1;
  IF NOT FOUND OR settings.source_version <> c.source_version OR s.version <> c.source_version
     OR COALESCE(r.fields->>'report_identifier', '') !~ '^D[0-9]{6,}$'
     OR r.fields->>'machine_identifier' IS DISTINCT FROM settings.site_name
     OR settings.safe_serial IS NOT NULL AND original.extraction->>'safe_serial' IS DISTINCT FROM settings.safe_serial
     OR jsonb_typeof(r.fields->'total') IS DISTINCT FROM 'object'
     OR r.fields->'total'->>'currency' IS DISTINCT FROM location.currency
     OR COALESCE(r.fields->'total'->>'minor_units', '') !~ '^[1-9][0-9]{0,18}$'
     OR COALESCE(r.fields->>'starts_at', '') !~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$'
     OR COALESCE(r.fields->>'ends_at', '') !~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$' THEN
    RETURN 'ineligible';
  END IF;
  total := (r.fields->'total'->>'minor_units')::numeric;
  IF total > 9223372036854775807 THEN RETURN 'ineligible'; END IF;
  start_at := (r.fields->>'starts_at')::timestamptz; end_at := (r.fields->>'ends_at')::timestamptz;
  IF NOT isfinite(start_at) OR NOT isfinite(end_at) OR end_at <= start_at OR end_at > clock_timestamp() THEN RETURN 'ineligible'; END IF;
  IF bm.pnc_evidence(tenant, loc, c.evidence_id, c.evidence_version) <> c.checksum_sha256 THEN RETURN 'ineligible'; END IF;
  local_date := (start_at AT TIME ZONE location.timezone)::date;
  SELECT * INTO policy FROM bm.location_pnc_reporting_policies p
   WHERE p.tenant_id = tenant AND p.location_id = loc AND p.effective_from <= local_date ORDER BY p.effective_from DESC LIMIT 1;
  IF NOT FOUND OR start_at <> bm.operations_resolve_local(local_date, policy.cutoff_local_time, location.timezone)
     OR end_at <> bm.operations_resolve_local(local_date + 1, policy.cutoff_local_time, location.timezone) THEN
    RETURN 'ineligible';
  END IF;
  m := bm.pnc_single_safe(tenant, loc, start_at);
  IF m.id <> s.machine_id OR m.version <> s.machine_version OR m.active_until < end_at OR EXISTS (
       SELECT 1 FROM bm.pnc_machines p WHERE p.tenant_id = tenant AND p.location_id = loc AND p.id <> m.id
          AND p.active_from < end_at AND (p.active_until IS NULL OR p.active_until > start_at)) THEN
    RETURN 'ineligible';
  END IF;
  SELECT * INTO w FROM bm.pnc_windows p
   WHERE p.tenant_id = tenant AND p.location_id = loc AND p.machine_id = m.id AND p.starts_at = start_at AND p.ends_at = end_at;
  IF FOUND THEN
    IF (w.timezone, w.local_start_date, w.cutoff_local_time, w.currency) IS DISTINCT FROM
       (location.timezone, local_date, policy.cutoff_local_time, location.currency) THEN
      RETURN 'ineligible';
    END IF;
    SELECT p.* INTO head FROM bm.pnc_report_heads h JOIN bm.pnc_reports p ON p.tenant_id = h.tenant_id AND p.id = h.report_id
     WHERE h.tenant_id = tenant AND h.window_id = w.id FOR UPDATE OF h;
    head_found := FOUND;
  ELSIF EXISTS (SELECT 1 FROM bm.pnc_windows p WHERE p.tenant_id = tenant AND p.location_id = loc AND p.machine_id = m.id
                  AND p.starts_at < end_at AND start_at < p.ends_at) THEN
    RETURN 'ineligible';
  END IF;
  -- A replacement follows the same rule, but only for the report that is current right now.
  IF head_found THEN
    IF c.replaces_report_id IS DISTINCT FROM head.id OR c.expected_replaced_version IS DISTINCT FROM head.version THEN
      RETURN 'ineligible';
    END IF;
  ELSIF c.replaces_report_id IS NOT NULL THEN
    RETURN 'ineligible';
  END IF;
  SELECT * INTO drops FROM bm.pnc_auto_post_drops(tenant, loc, m.id, start_at, end_at, location.currency);
  IF NOT drops.compatible OR drops.total <> total THEN
    PERFORM bm.notification_fanout(tenant, loc, 'pnc-auto-mismatch:' || record::text || ':' || drops.total::text, NULL,
      'pnc_issue', 'pnc_candidate', record, bm.pnc_auto_post_actor());
    RETURN 'mismatch';
  END IF;

  IF w.id IS NULL THEN
    INSERT INTO bm.pnc_windows VALUES (tenant, gen_random_uuid(), loc, m.id, s.version, location.timezone, local_date,
      policy.cutoff_local_time, start_at, end_at, location.currency, policy.effective_from, policy.version) RETURNING * INTO w;
  END IF;
  next_version := CASE WHEN head_found THEN head.version + 1 ELSE 1 END;
  new_fields := r.fields || jsonb_build_object('coverage_evidence', jsonb_build_object('claim', 'ONE_MACHINE',
    'source_machine_identifiers', jsonb_build_array(r.fields->>'machine_identifier'),
    'source_statement', 'Posted automatically: totals matched'));
  refs := r.field_evidence;
  IF NOT EXISTS (SELECT 1 FROM jsonb_array_elements(refs) e WHERE e->>'field' = 'coverage_evidence') THEN
    refs := refs || jsonb_build_array(jsonb_build_object('field', 'coverage_evidence', 'page', 1));
  END IF;
  INSERT INTO bm.pnc_candidate_revisions VALUES (tenant, record, r.version + 1, 'validated', new_fields, refs, ARRAY[]::text[],
    service_id, 'service', NULL, 'pnc-auto-post-v1', r.schema_version, gen_random_uuid(), NULL, clock_timestamp());
  INSERT INTO bm.pnc_reports VALUES (tenant, target, loc, w.id, next_version, record, r.version + 1,
    CASE WHEN head_found THEN head.id ELSE NULL END, clock_timestamp());
  INSERT INTO bm.pnc_report_heads VALUES (tenant, w.id, target)
    ON CONFLICT (tenant_id, window_id) DO UPDATE SET report_id = EXCLUDED.report_id;
  INSERT INTO bm.pnc_candidate_revisions VALUES (tenant, record, r.version + 2, 'posted', new_fields, refs, ARRAY[]::text[],
    service_id, 'service', NULL, 'pnc-auto-post-v1', r.schema_version, gen_random_uuid(), target, clock_timestamp());
  INSERT INTO bm.pnc_auto_posts VALUES (tenant, target, loc, w.id, record, local_date, location.currency, total, drops.total,
    drops.revisions, clock_timestamp());
  INSERT INTO bm.audit_events (tenant_id, id, location_id, actor_id, actor_kind, service_principal, action, record_type, record_id, record_version, details)
  VALUES (tenant, gen_random_uuid(), loc, NULL, 'service', 'pnc-auto-post', 'pnc.report.posted_automatically', 'pnc_report', target, next_version,
    jsonb_build_object('candidate_id', record, 'window_id', w.id, 'supersedes_id', CASE WHEN head_found THEN head.id ELSE NULL END,
      'report_total', total::text, 'safe_drop_total', drops.total::text, 'safe_drop_revisions', drops.revisions,
      'reason', 'Posted automatically: totals matched'));
  INSERT INTO bm.outbox_events (tenant_id, id, location_id, aggregate_type, aggregate_id, aggregate_version, event_type, schema_version, actor, causation_id, payload)
  VALUES (tenant, gen_random_uuid(), loc, 'pnc_report', target, next_version, 'pnc.report.posted.v1', 1, bm.pnc_auto_post_actor(), record,
    jsonb_build_object('report_id', target, 'report_version', next_version, 'supersedes_id', CASE WHEN head_found THEN head.id ELSE NULL END,
      'window_id', w.id,
      'coverage', jsonb_build_object('mode', 'ONE_MACHINE', 'machine_ids', jsonb_build_array(w.machine_id), 'evidence_field_refs', jsonb_build_array('coverage_evidence')),
      'affected_periods', '[]'::jsonb));
  RETURN 'posted';
END $$;

-- Never lets an automatic check break the write that triggered it; lock and serialization errors still surface.
CREATE FUNCTION bm.pnc_auto_post_try(tenant uuid, loc uuid, record uuid) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  RETURN bm.pnc_auto_post_evaluate(tenant, loc, record);
EXCEPTION
  WHEN serialization_failure OR deadlock_detected OR query_canceled OR lock_not_available THEN RAISE;
  WHEN OTHERS THEN RETURN 'ineligible';
END $$;

-- Waiting photo readings from the last 40 days are checked again; automatic posts are checked for drift.
CREATE FUNCTION bm.pnc_auto_post_recheck(tenant uuid, loc uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE item record; drops record;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('pnc:' || loc::text, 0));
  PERFORM set_config('app.tenant_id', tenant::text, true);
  IF EXISTS (SELECT 1 FROM bm.pnc_auto_post_settings a WHERE a.tenant_id = tenant AND a.location_id = loc AND a.enabled) THEN
    FOR item IN
      SELECT c.id FROM bm.pnc_candidates c
       WHERE c.tenant_id = tenant AND c.location_id = loc AND c.submitted_at > clock_timestamp() - interval '40 days'
         AND EXISTS (SELECT 1 FROM bm.pnc_image_extractions x WHERE x.tenant_id = c.tenant_id AND x.candidate_id = c.id)
         AND (SELECT v.status FROM bm.pnc_candidate_revisions v WHERE v.tenant_id = c.tenant_id AND v.candidate_id = c.id
               ORDER BY v.version DESC LIMIT 1) = 'needs_attention'
       ORDER BY c.submitted_at, c.id
    LOOP
      PERFORM bm.pnc_auto_post_try(tenant, loc, item.id);
    END LOOP;
  END IF;
  FOR item IN
    SELECT a.report_id, a.report_total, w.machine_id, w.starts_at, w.ends_at, w.currency
      FROM bm.pnc_auto_posts a
      JOIN bm.pnc_report_heads h ON h.tenant_id = a.tenant_id AND h.report_id = a.report_id
      JOIN bm.pnc_windows w ON w.tenant_id = a.tenant_id AND w.id = a.window_id
     WHERE a.tenant_id = tenant AND a.location_id = loc AND a.posted_at > clock_timestamp() - interval '40 days'
  LOOP
    SELECT * INTO drops FROM bm.pnc_auto_post_drops(tenant, loc, item.machine_id, item.starts_at, item.ends_at, item.currency);
    IF NOT drops.compatible OR drops.total <> item.report_total THEN
      PERFORM bm.notification_fanout(tenant, loc, 'pnc-auto-drift:' || item.report_id::text || ':' || drops.total::text, NULL,
        'pnc_issue', 'pnc_report', item.report_id, bm.pnc_auto_post_actor());
    END IF;
  END LOOP;
END $$;

-- Runs at commit of any transaction that created or changed a Safe Drop: once per location per transaction,
-- since every row of that transaction is already written by then.
CREATE FUNCTION bm.pnc_auto_post_on_drop() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE marker text := 'bm_pnc_auto.l' || replace(NEW.location_id::text, '-', '');
BEGIN
  IF current_setting(marker, true) = '1' THEN RETURN NULL; END IF;
  PERFORM set_config(marker, '1', true);
  BEGIN
    PERFORM bm.pnc_auto_post_recheck(NEW.tenant_id, NEW.location_id);
  EXCEPTION
    WHEN serialization_failure OR deadlock_detected OR query_canceled OR lock_not_available THEN RAISE;
    WHEN OTHERS THEN NULL;
  END;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER pnc_auto_post_recheck AFTER INSERT OR UPDATE ON bm.operation_records
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.kind = 'safe_drop') EXECUTE FUNCTION bm.pnc_auto_post_on_drop();

-- The photo reader settles a capture: try the automatic post straight away.
DO $patch$
DECLARE original text; anchor text := '    effect:=jsonb_build_object(''synthetic'',false,''result'',jsonb_build_object(''resource_type'',''candidate'',''resource_id'',c.id));';
BEGIN
  original := pg_get_functiondef('bm.pnc_settle_image(uuid,integer,uuid,integer,jsonb)'::regprocedure);
  IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN
    RAISE EXCEPTION 'Unexpected pnc_settle_image definition';
  END IF;
  EXECUTE replace(original, anchor,
    '    -- D-47: post automatically when the location allows it and every check passes with matching totals.' || chr(10) ||
    '    IF r.status=''queued'' THEN PERFORM bm.pnc_auto_post_try(c.tenant_id,c.location_id,c.id); END IF;' || chr(10) || anchor);
END
$patch$;

-- Reads: who submitted (name), what it replaces, and whether it was posted automatically.
CREATE OR REPLACE FUNCTION bm.pnc_project_candidate(tenant uuid,record uuid,requested_version integer DEFAULT NULL)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT jsonb_build_object('id',c.id,'version',r.version,'evidence_id',c.evidence_id,'evidence_version',c.evidence_version,'submitted_by',c.submitted_by,
    'processor_actor',jsonb_build_object('id',r.processor_id,'kind',r.processor_kind,'support_grant_id',r.support_grant_id),'run_id',r.run_id,
    'provider',NULL,'model_version',NULL,'parser_version',r.parser_version,'prompt_version',NULL,'schema_version',r.schema_version,
    'status',r.status,'fields',r.fields,'field_evidence',r.field_evidence,'validation_reasons',to_jsonb(r.validation_reasons),'matched_report_id',r.matched_report_id,
    'submitted_by_name',(SELECT u.name FROM bm_auth.users u WHERE u.id=c.submitted_by),
    'submitted_at',bm.operations_utc_text(c.submitted_at),
    'replaces_report_id',c.replaces_report_id,
    'posted_automatically',EXISTS(SELECT 1 FROM bm.pnc_auto_posts a WHERE a.tenant_id=c.tenant_id AND a.candidate_id=c.id AND a.report_id=r.matched_report_id))
  FROM bm.pnc_candidates c JOIN LATERAL(SELECT * FROM bm.pnc_candidate_revisions v WHERE v.tenant_id=c.tenant_id AND v.candidate_id=c.id
    AND (requested_version IS NULL OR v.version=requested_version) ORDER BY v.version DESC LIMIT 1) r ON true WHERE c.tenant_id=tenant AND c.id=record
$$;

CREATE OR REPLACE FUNCTION bm.pnc_project_report(tenant uuid,record uuid)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT jsonb_build_object('id',p.id,'version',p.version,'window_id',p.window_id,'evidence_id',c.evidence_id,'candidate_id',c.id,
    'report_identifier',r.fields->'report_identifier','machine_identifier',r.fields->'machine_identifier',
    'source_starts_at',r.fields->'starts_at','source_ends_at',r.fields->'ends_at','machine_total',r.fields->'total',
    'coverage',jsonb_build_object('mode','ONE_MACHINE','machine_ids',jsonb_build_array(w.machine_id),'evidence_field_refs',jsonb_build_array('coverage_evidence')),
    'supersedes_id',p.supersedes_id,'location_id',p.location_id,
    'posted_automatically',EXISTS(SELECT 1 FROM bm.pnc_auto_posts a WHERE a.tenant_id=p.tenant_id AND a.report_id=p.id))
    FROM bm.pnc_reports p JOIN bm.pnc_candidates c ON c.tenant_id=p.tenant_id AND c.id=p.candidate_id
    JOIN bm.pnc_candidate_revisions r ON r.tenant_id=p.tenant_id AND r.candidate_id=p.candidate_id AND r.version=p.candidate_version
    JOIN bm.pnc_windows w ON w.tenant_id=p.tenant_id AND w.id=p.window_id WHERE p.tenant_id=tenant AND p.id=record
$$;

-- Setting: any active member may read it; only owners and partners change it. Turning it on rechecks at once.
CREATE FUNCTION bm.get_pnc_auto_post(requested_session_id uuid, requested_location_id uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE context record; row_value record;
BEGIN
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id, NULL);
  IF NOT FOUND OR context.membership_id IS NULL THEN
    RAISE EXCEPTION 'PNC auto-post is not authorized' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM bm.locations l WHERE l.tenant_id = context.tenant_id AND l.id = requested_location_id) THEN
    RAISE EXCEPTION 'location not found' USING ERRCODE = 'BM404';
  END IF;
  SELECT a.enabled, a.version INTO row_value FROM bm.pnc_auto_post_settings a
   WHERE a.tenant_id = context.tenant_id AND a.location_id = requested_location_id;
  RETURN jsonb_build_object('location_id', requested_location_id, 'enabled', COALESCE(row_value.enabled, false),
    'version', COALESCE(row_value.version, 0),
    'can_edit', context.membership_role IN ('primary_owner','partner') AND context.support_grant_id IS NULL);
END $function$;

CREATE FUNCTION bm.set_pnc_auto_post(requested_session_id uuid, requested_location_id uuid, requested_enabled boolean, expected_version integer)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE context record; current_version integer; new_version integer;
BEGIN
  IF requested_enabled IS NULL OR expected_version IS NULL OR expected_version < 0 THEN
    RAISE EXCEPTION 'invalid PNC auto-post setting' USING ERRCODE = 'BM422';
  END IF;
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id, NULL);
  IF NOT FOUND OR context.membership_role NOT IN ('primary_owner','partner') OR context.support_grant_id IS NOT NULL THEN
    RAISE EXCEPTION 'PNC auto-post is not authorized' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM bm.locations l WHERE l.tenant_id = context.tenant_id AND l.id = requested_location_id) THEN
    RAISE EXCEPTION 'location not found' USING ERRCODE = 'BM404';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('pnc:' || requested_location_id::text, 0));
  SELECT a.version INTO current_version FROM bm.pnc_auto_post_settings a
   WHERE a.tenant_id = context.tenant_id AND a.location_id = requested_location_id FOR UPDATE;
  IF COALESCE(current_version, 0) <> expected_version THEN
    RAISE EXCEPTION 'stale PNC auto-post setting' USING ERRCODE = 'BM409', CONSTRAINT = 'pnc_auto_post_state_conflict';
  END IF;
  new_version := expected_version + 1;
  IF expected_version = 0 THEN
    INSERT INTO bm.pnc_auto_post_settings (tenant_id, location_id, enabled, version, updated_by_actor_id)
    VALUES (context.tenant_id, requested_location_id, requested_enabled, new_version, context.actor_id);
  ELSE
    UPDATE bm.pnc_auto_post_settings SET enabled = requested_enabled, version = new_version,
           updated_by_actor_id = context.actor_id, updated_at = transaction_timestamp()
     WHERE tenant_id = context.tenant_id AND location_id = requested_location_id;
  END IF;
  INSERT INTO bm.audit_events (tenant_id, id, location_id, actor_id, action, record_type, record_id, record_version, details)
  VALUES (context.tenant_id, gen_random_uuid(), requested_location_id, context.actor_id,
          'settings.pnc_auto_post.changed', 'location', requested_location_id, new_version,
          jsonb_build_object('actor_kind', 'user', 'enabled', requested_enabled));
  IF requested_enabled THEN PERFORM bm.pnc_auto_post_recheck(context.tenant_id, requested_location_id); END IF;
  RETURN jsonb_build_object('location_id', requested_location_id, 'enabled', requested_enabled, 'version', new_version, 'can_edit', true);
END $function$;

-- Daily list of reports posted automatically, with whether they still match the current drops.
CREATE FUNCTION bm.list_pnc_auto_posts(requested_session_id uuid, requested_location_id uuid, from_date date, to_date date)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE context record;
BEGIN
  IF from_date IS NULL OR to_date IS NULL OR to_date < from_date OR to_date - from_date > 92 THEN
    RAISE EXCEPTION 'invalid PNC auto-post range' USING ERRCODE = 'BM422';
  END IF;
  SELECT * INTO context FROM bm.pnc_context(requested_session_id, NULL, requested_location_id, 'view', false);
  RETURN COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
      'report_id', a.report_id, 'report_version', p.version, 'candidate_id', a.candidate_id, 'local_date', a.local_date,
      'report_identifier', r.fields->>'report_identifier',
      'report_total', jsonb_build_object('currency', a.currency, 'minor_units', a.report_total::text),
      'safe_drop_total_at_post', jsonb_build_object('currency', a.currency, 'minor_units', a.safe_drop_total::text),
      'safe_drop_total_now', jsonb_build_object('currency', a.currency, 'minor_units', d.total::text),
      'still_matches', d.compatible AND d.total = a.report_total,
      'is_current', EXISTS (SELECT 1 FROM bm.pnc_report_heads h WHERE h.tenant_id = a.tenant_id AND h.report_id = a.report_id),
      'posted_at', bm.operations_utc_text(a.posted_at)) ORDER BY a.local_date DESC, a.posted_at DESC)
      FROM bm.pnc_auto_posts a
      JOIN bm.pnc_reports p ON p.tenant_id = a.tenant_id AND p.id = a.report_id
      JOIN bm.pnc_candidate_revisions r ON r.tenant_id = p.tenant_id AND r.candidate_id = p.candidate_id AND r.version = p.candidate_version
      JOIN bm.pnc_windows w ON w.tenant_id = a.tenant_id AND w.id = a.window_id
      CROSS JOIN LATERAL bm.pnc_auto_post_drops(a.tenant_id, a.location_id, w.machine_id, w.starts_at, w.ends_at, w.currency) d
     WHERE a.tenant_id = context.tenant_id AND a.location_id = requested_location_id
       AND a.local_date BETWEEN from_date AND to_date
  ), '[]'::jsonb);
END $function$;

DO $$ DECLARE f text; BEGIN
  FOREACH f IN ARRAY ARRAY[
    'bm.pnc_auto_post_drops(uuid,uuid,uuid,timestamptz,timestamptz,text)', 'bm.pnc_auto_post_actor()',
    'bm.pnc_auto_post_evaluate(uuid,uuid,uuid)', 'bm.pnc_auto_post_try(uuid,uuid,uuid)', 'bm.pnc_auto_post_recheck(uuid,uuid)',
    'bm.pnc_auto_post_on_drop()', 'bm.get_pnc_auto_post(uuid,uuid)', 'bm.set_pnc_auto_post(uuid,uuid,boolean,integer)',
    'bm.list_pnc_auto_posts(uuid,uuid,date,date)'] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, bm_worker, bm_app', f);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION bm.get_pnc_auto_post(uuid,uuid), bm.set_pnc_auto_post(uuid,uuid,boolean,integer),
  bm.list_pnc_auto_posts(uuid,uuid,date,date) TO bm_app;
REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
