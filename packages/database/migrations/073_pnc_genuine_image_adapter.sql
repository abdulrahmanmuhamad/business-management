-- BM-018: local image extraction and owner-configured printed Site Name.
-- 001-072 remain immutable. No actual location mappings are seeded.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;
CREATE TABLE bm.pnc_site_settings (
 tenant_id uuid NOT NULL, location_id uuid NOT NULL, site_name text NOT NULL,
 safe_serial text, source_version integer NOT NULL,
 PRIMARY KEY(tenant_id,location_id), UNIQUE(tenant_id,site_name),
 FOREIGN KEY(tenant_id,location_id,source_version) REFERENCES bm.pnc_source_revisions(tenant_id,location_id,version),
 CHECK(site_name ~ '^[A-Z0-9][A-Z0-9_-]{0,199}$'),
 CHECK(safe_serial IS NULL OR safe_serial ~ '^[A-Z0-9][A-Z0-9_-]{0,199}$')
);
CREATE TABLE bm.pnc_image_extractions (
 tenant_id uuid NOT NULL, candidate_id uuid NOT NULL, job_id uuid NOT NULL,
 extraction jsonb NOT NULL CHECK(octet_length(extraction::text)<=262144),
 recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id,candidate_id),
 FOREIGN KEY(tenant_id,candidate_id) REFERENCES bm.pnc_candidates(tenant_id,id),
 FOREIGN KEY(tenant_id,job_id) REFERENCES bm.durable_jobs(tenant_id,id)
);
CREATE TRIGGER pnc_image_immutable BEFORE UPDATE OR DELETE ON bm.pnc_image_extractions FOR EACH ROW EXECUTE FUNCTION bm.pnc_immutable();
DO $$ DECLARE t text; BEGIN
 FOREACH t IN ARRAY ARRAY['pnc_site_settings','pnc_image_extractions'] LOOP
  EXECUTE format('ALTER TABLE bm.%I ENABLE ROW LEVEL SECURITY',t);
  EXECUTE format('ALTER TABLE bm.%I FORCE ROW LEVEL SECURITY',t);
  EXECUTE format('CREATE POLICY pnc_executor ON bm.%I TO bm_queue_executor USING(true) WITH CHECK(true)',t);
  EXECUTE format('REVOKE ALL ON bm.%I FROM PUBLIC,bm_app,bm_worker',t);
 END LOOP;
END $$;
GRANT SELECT,INSERT,UPDATE ON bm.pnc_site_settings TO bm_queue_executor;
GRANT SELECT,INSERT ON bm.pnc_image_extractions TO bm_queue_executor;

CREATE FUNCTION bm.pnc_site_settings(session_id uuid,support_id uuid,loc uuid,command jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE ctx record; m bm.pnc_machines%ROWTYPE; prior bm.pnc_site_settings%ROWTYPE; result jsonb; site text; serial text; replay record;
BEGIN
 -- Tenant lock serializes normalized identity reservations across locations.
 SELECT * INTO ctx FROM bm.pnc_context(session_id,support_id,loc,'settings',command IS NOT NULL);
 PERFORM pg_advisory_xact_lock(hashtextextended('pnc:'||loc::text,0));
 PERFORM pg_advisory_xact_lock(hashtextextended('pnc-sites:'||ctx.tenant_id::text,0));
 SELECT * INTO prior FROM bm.pnc_site_settings s WHERE s.tenant_id=ctx.tenant_id AND s.location_id=loc;
 IF command IS NULL THEN RETURN jsonb_build_object('site_name',prior.site_name,'safe_serial',prior.safe_serial,'version',
  COALESCE((SELECT max(s.version) FROM bm.pnc_source_revisions s WHERE s.tenant_id=ctx.tenant_id AND s.location_id=loc),0)); END IF;
 IF jsonb_typeof(command)<>'object' OR NOT command ?& ARRAY['expected_version','site_name','safe_serial','mapping_evidence_id','mapping_evidence_version','approval_note','idempotency_key'] OR
  (command-ARRAY['expected_version','site_name','safe_serial','mapping_evidence_id','mapping_evidence_version','approval_note','idempotency_key'])<>'{}'::jsonb OR
  jsonb_typeof(command->'site_name')<>'string' OR jsonb_typeof(command->'safe_serial') NOT IN('string','null') THEN
  RAISE EXCEPTION 'Invalid PNC settings' USING ERRCODE='BM422'; END IF;
 site:=upper(btrim(command->>'site_name') COLLATE "C"); serial:=nullif(upper(btrim(command->>'safe_serial') COLLATE "C"),'');
 IF site !~ '^[A-Z0-9][A-Z0-9_-]{0,199}$' OR serial IS NOT NULL AND serial !~ '^[A-Z0-9][A-Z0-9_-]{0,199}$' THEN
  RAISE EXCEPTION 'Invalid PNC settings' USING ERRCODE='BM422'; END IF;
 SELECT * INTO replay FROM bm.reserve_operations_command(ctx.tenant_id,ctx.actor_id,'pnc.site_settings',command->>'idempotency_key',
  jsonb_build_object('location',loc,'command',command-'idempotency_key'));
 IF replay.replayed THEN RETURN replay.stored_response; END IF;
 IF EXISTS(SELECT 1 FROM bm.pnc_site_settings s WHERE s.tenant_id=ctx.tenant_id AND s.site_name=site AND s.location_id<>loc) OR
  EXISTS(SELECT 1 FROM bm.pnc_source_revisions s WHERE s.tenant_id=ctx.tenant_id AND s.location_id<>loc AND upper(btrim(s.printed_identifier) COLLATE "C")=site
   AND s.version=(SELECT max(v.version) FROM bm.pnc_source_revisions v WHERE v.tenant_id=s.tenant_id AND v.location_id=s.location_id)) THEN
  RAISE EXCEPTION 'PNC identity unavailable' USING ERRCODE='BM409'; END IF;
 m:=bm.pnc_single_safe(ctx.tenant_id,loc,clock_timestamp());
 result:=bm.pnc_configure(session_id,support_id,loc,(command->>'expected_version')::integer,m.id,site,false,
  (command->>'mapping_evidence_id')::uuid,(command->>'mapping_evidence_version')::integer,command->>'approval_note',command->>'idempotency_key');
 INSERT INTO bm.pnc_site_settings VALUES(ctx.tenant_id,loc,site,serial,(result->>'version')::integer)
  ON CONFLICT(tenant_id,location_id) DO UPDATE SET site_name=EXCLUDED.site_name,safe_serial=EXCLUDED.safe_serial,source_version=EXCLUDED.source_version;
 PERFORM bm.pnc_context(session_id,support_id,loc,'settings',true);
 result:=jsonb_build_object('site_name',site,'safe_serial',serial,'version',result->'version');
 PERFORM bm.complete_operations_command(ctx.tenant_id,ctx.actor_id,'pnc.site_settings',command->>'idempotency_key',result);
 RETURN result;
END $$;

-- Preserve the existing configure capability while preventing it from bypassing
-- current tenant-wide printed-code uniqueness. No historical row is rewritten.
CREATE FUNCTION bm.pnc_site_identity_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE normalized text:=upper(btrim(NEW.printed_identifier) COLLATE "C");
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended('pnc-sites:'||NEW.tenant_id::text,0));
 IF EXISTS(SELECT 1 FROM bm.pnc_site_settings s WHERE s.tenant_id=NEW.tenant_id AND s.location_id<>NEW.location_id AND s.site_name=normalized) OR
  EXISTS(SELECT 1 FROM bm.pnc_source_revisions s WHERE s.tenant_id=NEW.tenant_id AND s.location_id<>NEW.location_id
    AND upper(btrim(s.printed_identifier) COLLATE "C")=normalized AND s.version=(SELECT max(v.version) FROM bm.pnc_source_revisions v
      WHERE v.tenant_id=s.tenant_id AND v.location_id=s.location_id)) THEN
  RAISE EXCEPTION 'PNC identity unavailable' USING ERRCODE='BM409'; END IF;
 RETURN NEW;
END $$;
ALTER FUNCTION bm.pnc_site_identity_guard() OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.pnc_site_identity_guard() FROM PUBLIC,bm_app,bm_worker;
CREATE TRIGGER pnc_site_identity BEFORE INSERT ON bm.pnc_source_revisions FOR EACH ROW EXECUTE FUNCTION bm.pnc_site_identity_guard();

CREATE FUNCTION bm.pnc_image_source(job uuid,attempt integer,token uuid,version integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE j bm.durable_jobs%ROWTYPE; result jsonb;
BEGIN
 SELECT * INTO j FROM bm.durable_jobs d WHERE d.id=job AND d.consumer='pnc-foundation-worker'
  AND d.job_type='internal.pnc.foundation.v1' AND d.handler_version=1 FOR UPDATE;
 IF NOT FOUND OR j.status<>'running' OR j.attempt_count<>attempt OR j.lease_token<>token OR j.version<>version OR
  j.claimed_by_service<>bm.queue_worker_principal() OR j.lease_expires_at<=clock_timestamp() THEN RETURN NULL; END IF;
 PERFORM bm.pnc_worker_context(j.id);
 SELECT jsonb_build_object('tenant_id',v.tenant_id,'evidence_id',v.evidence_id,'evidence_version',v.object_version,
  'storage_key',v.storage_key,'media_type',v.media_type,'checksum_sha256',v.checksum_sha256,'byte_size',v.byte_size::text)
 INTO result FROM bm.evidence_object_versions v WHERE v.tenant_id=j.tenant_id AND v.evidence_id=j.evidence_id
  AND v.object_version=j.evidence_object_version AND v.storage_provider='local-private';
 RETURN result;
END $$;

CREATE FUNCTION bm.pnc_settle_image(job_id uuid,attempt_number integer,lease_token uuid,expected_job_version integer,extraction jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE principal text:=bm.queue_worker_principal(); j bm.durable_jobs%ROWTYPE; c bm.pnc_candidates%ROWTYPE;
  r bm.pnc_candidate_revisions%ROWTYPE; ctx record; code text; target_state text; effect jsonb; service_id uuid; outcome text:='image_attention'; observed jsonb; refs jsonb; reasons text[]; settings bm.pnc_site_settings%ROWTYPE;
BEGIN
  -- Closed results: no provider text, model-supplied authority, amounts or errors.
  IF extraction IS NULL OR jsonb_typeof(extraction)<>'object' OR octet_length(extraction::text)>262144 OR NOT extraction ?& ARRAY['fields','field_evidence','safe_serial','raw_text','reasons'] OR jsonb_typeof(extraction->'fields')<>'object' OR jsonb_typeof(extraction->'field_evidence')<>'array' OR jsonb_typeof(extraction->'reasons')<>'array' OR jsonb_typeof(extraction->'raw_text')<>'string' THEN
    RAISE EXCEPTION 'Invalid Foundation outcome' USING ERRCODE='22023'; END IF;
  SELECT * INTO j FROM bm.durable_jobs d WHERE d.id=job_id AND d.consumer='pnc-foundation-worker'
    AND d.job_type='internal.pnc.foundation.v1' AND d.handler_version=1 FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('status','stale'); END IF;
  -- A repeated acknowledgement can read the original receipt; it cannot execute effects.
  IF j.status='succeeded' THEN
    SELECT e.effect INTO effect FROM bm.consumer_effects e WHERE e.tenant_id=j.tenant_id AND e.consumer=j.consumer AND e.event_id=j.source_outbox_event_id;
    IF EXISTS(SELECT 1 FROM bm.job_attempts a WHERE a.tenant_id=j.tenant_id AND a.job_id=j.id
      AND a.attempt_number=pnc_settle_image.attempt_number AND a.lease_token=pnc_settle_image.lease_token
      AND a.worker_service=principal AND a.outcome='succeeded') AND outcome='image_attention' THEN
      RETURN jsonb_build_object('status','succeeded','result',effect->'result','synthetic',false,'error_code',NULL);
    END IF;
    RETURN jsonb_build_object('status','stale');
  END IF;
  IF j.status<>'running' OR j.attempt_count<>attempt_number OR j.lease_token<>lease_token
    OR j.version<>expected_job_version OR j.claimed_by_service<>principal OR j.lease_expires_at<=clock_timestamp() THEN
    RETURN jsonb_build_object('status','stale'); END IF;
  PERFORM 1 FROM bm.job_attempts a WHERE a.tenant_id=j.tenant_id AND a.job_id=j.id AND a.attempt_number=j.attempt_count
    AND a.lease_token=j.lease_token AND a.worker_service=principal AND a.outcome='running' AND a.lease_expires_at>clock_timestamp() FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('status','stale'); END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('pnc:'||j.location_id::text,0));
  SELECT * INTO c FROM bm.pnc_candidates p WHERE p.tenant_id=j.tenant_id AND p.location_id=j.location_id
    AND p.id=(j.payload->>'candidate_id')::uuid AND p.evidence_id=j.evidence_id AND p.evidence_version=j.evidence_object_version;
  IF NOT FOUND THEN code:='INVALID_JOB_PAYLOAD'; END IF;
  BEGIN
    SELECT * INTO ctx FROM bm.pnc_worker_context(j.id);
    IF ctx.tenant_id<>j.tenant_id OR ctx.actor_id<>c.submitted_by OR
      bm.pnc_evidence(j.tenant_id,j.location_id,j.evidence_id,j.evidence_object_version)<>c.checksum_sha256 THEN code:='AUTHORITY_UNAVAILABLE'; END IF;
  EXCEPTION WHEN SQLSTATE 'BM404' THEN code:='AUTHORITY_UNAVAILABLE'; END;
  IF outcome='transient_failure' AND code IS NULL THEN code:='HANDOFF_RETRY';
  ELSIF outcome='adapter_unavailable' AND code IS NULL THEN code:='ADAPTER_NOT_CONFIGURED'; END IF;
  IF code IS NULL THEN
    SELECT * INTO r FROM bm.pnc_candidate_revisions v WHERE v.tenant_id=c.tenant_id AND v.candidate_id=c.id ORDER BY v.version DESC LIMIT 1;
    -- OCR is always a review candidate; current authority and immutable input remain fenced.
    observed:=extraction->'fields';
    IF NOT observed ?& ARRAY['report_identifier','machine_identifier','starts_at','ends_at','total','coverage_evidence'] OR
      (observed-ARRAY['report_identifier','machine_identifier','starts_at','ends_at','total','coverage_evidence'])<>'{}'::jsonb OR
      EXISTS(SELECT 1 FROM jsonb_each(observed) f WHERE f.key IN('report_identifier','machine_identifier','starts_at','ends_at') AND
        (jsonb_typeof(f.value) NOT IN('string','null') OR length(f.value#>>'{}')>200)) OR
      jsonb_typeof(observed->'coverage_evidence')<>'object' OR
      (observed->'coverage_evidence') IS DISTINCT FROM jsonb_build_object('claim','UNRESOLVED','source_machine_identifiers',
        CASE WHEN observed->>'machine_identifier' IS NULL THEN '[]'::jsonb ELSE jsonb_build_array(observed->>'machine_identifier') END,'source_statement',NULL) OR
      observed->'total'<>'null'::jsonb AND (jsonb_typeof(observed->'total')<>'object' OR
        ((observed->'total')-ARRAY['currency','minor_units'])<>'{}'::jsonb OR observed->'total'->>'currency'<>'USD' OR
        jsonb_typeof(observed->'total'->'minor_units')<>'string' OR COALESCE(observed->'total'->>'minor_units','')!~'^(0|[1-9][0-9]{0,18})$') THEN
      RAISE EXCEPTION 'Invalid PNC extraction fields' USING ERRCODE='22023'; END IF;
    -- Full selected source text stays in the immutable private extraction, never
    -- in public candidates/audit/events. Public references carry only field/page.
    IF jsonb_array_length(extraction->'field_evidence')>100 OR EXISTS(SELECT 1 FROM jsonb_array_elements(extraction->'field_evidence') e
      WHERE e->>'field' NOT IN('report_identifier','machine_identifier','starts_at','ends_at','total','safe_serial','coverage_evidence')) THEN
      RAISE EXCEPTION 'Invalid PNC extraction references' USING ERRCODE='22023'; END IF;
    SELECT COALESCE(jsonb_agg(jsonb_build_object('field',e->>'field','page',1)),'[]'::jsonb) INTO refs
      FROM jsonb_array_elements(extraction->'field_evidence') e;
    reasons:=ARRAY['source_review_required'];
    SELECT * INTO settings FROM bm.pnc_site_settings s WHERE s.tenant_id=c.tenant_id AND s.location_id=c.location_id;
    IF NOT FOUND OR settings.source_version<>c.source_version THEN reasons:=array_append(reasons,'machine_mapping_missing');
    ELSIF upper(btrim(observed->>'machine_identifier') COLLATE "C") IS DISTINCT FROM settings.site_name OR
      settings.safe_serial IS NOT NULL AND extraction->>'safe_serial' IS DISTINCT FROM settings.safe_serial THEN reasons:=array_append(reasons,'source_conflict'); END IF;
    INSERT INTO bm.pnc_image_extractions VALUES(c.tenant_id,c.id,j.id,extraction,clock_timestamp());
    IF r.status='queued' THEN
      service_id:=md5('bm:pnc:service:'||principal)::uuid;
      INSERT INTO bm.pnc_candidate_revisions VALUES(c.tenant_id,c.id,r.version+1,'needs_attention',observed,refs,
        reasons,service_id,'service',NULL,'pnc-day-report-rapidocr-v1',r.schema_version,j.id,NULL,clock_timestamp());
      INSERT INTO bm.audit_events(tenant_id,id,location_id,actor_id,actor_kind,service_principal,action,record_type,record_id,record_version,details)
        VALUES(c.tenant_id,gen_random_uuid(),c.location_id,NULL,'service',principal,'internal.pnc.image.handoff.v1','candidate',c.id,r.version+1,
          jsonb_build_object('job_id',j.id,'synthetic',false));
      INSERT INTO bm.outbox_events(tenant_id,id,location_id,aggregate_type,aggregate_id,aggregate_version,event_type,schema_version,actor,causation_id,payload)
        VALUES(c.tenant_id,gen_random_uuid(),c.location_id,'candidate',c.id,r.version+1,'candidate.attention.v1',1,
          jsonb_build_object('id',service_id,'kind','service','support_grant_id',NULL),j.id,
          jsonb_build_object('evidence_id',c.evidence_id,'evidence_version',c.evidence_version,'candidate_id',c.id));
    END IF;
    effect:=jsonb_build_object('synthetic',false,'result',jsonb_build_object('resource_type','candidate','resource_id',c.id));
    INSERT INTO bm.consumer_effects(tenant_id,consumer,event_id,effect) VALUES(j.tenant_id,j.consumer,j.source_outbox_event_id,effect);
    target_state:='succeeded';
  ELSE
    target_state:=CASE WHEN code='HANDOFF_RETRY' AND j.attempt_count<j.max_attempts THEN 'retryable' ELSE 'quarantined' END;
  END IF;
  UPDATE bm.job_attempts a SET outcome=target_state,completed_at=clock_timestamp(),error_code=code,
    error_message=CASE WHEN code IS NULL THEN NULL ELSE 'PNC Foundation processing unavailable.' END
    WHERE a.tenant_id=j.tenant_id AND a.job_id=j.id AND a.attempt_number=j.attempt_count AND a.outcome='running' AND a.lease_expires_at>clock_timestamp();
  IF NOT FOUND THEN RAISE EXCEPTION 'Stale PNC lease' USING ERRCODE='40001'; END IF;
  UPDATE bm.durable_jobs d SET status=target_state,claimed_at=NULL,lease_expires_at=NULL,lease_token=NULL,claimed_by_service=NULL,
    succeeded_at=CASE WHEN code IS NULL THEN clock_timestamp() ELSE NULL END,failed_at=CASE WHEN code IS NULL THEN NULL ELSE clock_timestamp() END,
    quarantined_at=CASE WHEN target_state='quarantined' THEN clock_timestamp() ELSE NULL END,
    available_at=clock_timestamp()+interval '1 second',last_error_code=code,
    last_error_message=CASE WHEN code IS NULL THEN NULL ELSE 'PNC Foundation processing unavailable.' END,version=d.version+1
    WHERE d.tenant_id=j.tenant_id AND d.id=j.id AND d.version=expected_job_version AND d.lease_expires_at>clock_timestamp();
  IF NOT FOUND THEN RAISE EXCEPTION 'Stale PNC lease' USING ERRCODE='40001'; END IF;
  -- Row locks prevent revocation races, but not clock expiry. A failed final
  -- authority check rolls back effects, receipt and settlement together; lease
  -- recovery can subsequently record the safe terminal technical failure.
  IF code IS NULL THEN
    PERFORM bm.pnc_worker_context(j.id);
  END IF;
  RETURN jsonb_build_object('status',target_state,'result',effect->'result','synthetic',false,'error_code',code);
END $$;


ALTER FUNCTION bm.pnc_site_settings(uuid,uuid,uuid,jsonb) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.pnc_image_source(uuid,integer,uuid,integer) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.pnc_settle_image(uuid,integer,uuid,integer,jsonb) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.pnc_site_settings(uuid,uuid,uuid,jsonb),bm.pnc_image_source(uuid,integer,uuid,integer),bm.pnc_settle_image(uuid,integer,uuid,integer,jsonb) FROM PUBLIC,bm_app,bm_worker;
GRANT EXECUTE ON FUNCTION bm.pnc_site_settings(uuid,uuid,uuid,jsonb) TO bm_app;
GRANT EXECUTE ON FUNCTION bm.pnc_image_source(uuid,integer,uuid,integer),bm.pnc_settle_image(uuid,integer,uuid,integer,jsonb) TO bm_worker;
CREATE FUNCTION bm.pnc_image_post_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE original bm.pnc_image_extractions%ROWTYPE; candidate bm.pnc_candidates%ROWTYPE; reviewed bm.pnc_candidate_revisions%ROWTYPE;
 settings bm.pnc_site_settings%ROWTYPE; media text;
BEGIN
 SELECT * INTO candidate FROM bm.pnc_candidates c WHERE c.tenant_id=NEW.tenant_id AND c.id=NEW.candidate_id;
 SELECT v.media_type INTO media FROM bm.evidence_object_versions v WHERE v.tenant_id=NEW.tenant_id AND v.evidence_id=candidate.evidence_id AND v.object_version=candidate.evidence_version;
 IF media NOT IN('image/jpeg','image/png') THEN RETURN NEW; END IF;
 -- A failed/not-yet-run worker does not bypass required photo identity checks.
 SELECT * INTO original FROM bm.pnc_image_extractions x WHERE x.tenant_id=NEW.tenant_id AND x.candidate_id=NEW.candidate_id;
 SELECT * INTO reviewed FROM bm.pnc_candidate_revisions r WHERE r.tenant_id=NEW.tenant_id AND r.candidate_id=NEW.candidate_id AND r.version=NEW.candidate_version;
 SELECT * INTO settings FROM bm.pnc_site_settings s WHERE s.tenant_id=NEW.tenant_id AND s.location_id=NEW.location_id;
 IF NOT FOUND OR settings.source_version<>candidate.source_version OR
  COALESCE(reviewed.fields->>'report_identifier','') !~ '^D[0-9]{6,}$' OR
  reviewed.fields->>'machine_identifier' IS DISTINCT FROM settings.site_name OR
  settings.safe_serial IS NOT NULL AND original.extraction->>'safe_serial' IS DISTINCT FROM settings.safe_serial THEN
  RAISE EXCEPTION 'PNC source identity requires attention' USING ERRCODE='BM422'; END IF;
 RETURN NEW;
END $$;
ALTER FUNCTION bm.pnc_image_post_guard() OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.pnc_image_post_guard() FROM PUBLIC,bm_app,bm_worker;
CREATE TRIGGER pnc_image_identity BEFORE INSERT ON bm.pnc_reports FOR EACH ROW EXECUTE FUNCTION bm.pnc_image_post_guard();
REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
