-- MG-05 prerequisite only. No parser, provider, reconciliation or cash posting.
-- Source mappings are explicitly approved configuration, never inferred from a file.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE TABLE bm.pnc_source_revisions (
  tenant_id uuid NOT NULL, location_id uuid NOT NULL, version integer NOT NULL CHECK(version>0),
  machine_id uuid NOT NULL, machine_version integer NOT NULL CHECK(machine_version>0),
  printed_identifier text NOT NULL CHECK(length(btrim(printed_identifier)) BETWEEN 1 AND 200),
  allow_missing_identifier boolean NOT NULL,
  mapping_evidence_id uuid NOT NULL, mapping_evidence_version integer NOT NULL,
  approved_by uuid NOT NULL REFERENCES bm_auth.users(id),
  approval_note text NOT NULL CHECK(length(btrim(approval_note)) BETWEEN 1 AND 2000),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(tenant_id,location_id,version),
  FOREIGN KEY(tenant_id,location_id) REFERENCES bm.locations(tenant_id,id),
  FOREIGN KEY(tenant_id,machine_id) REFERENCES bm.pnc_machines(tenant_id,id),
  FOREIGN KEY(tenant_id,mapping_evidence_id,mapping_evidence_version)
    REFERENCES bm.evidence_object_versions(tenant_id,evidence_id,object_version)
);
CREATE TABLE bm.pnc_candidates (
  tenant_id uuid NOT NULL, id uuid NOT NULL, location_id uuid NOT NULL,
  source_version integer NOT NULL, evidence_id uuid NOT NULL, evidence_version integer NOT NULL,
  checksum_sha256 text NOT NULL CHECK(checksum_sha256 ~ '^[a-f0-9]{64}$'),
  submitted_by uuid NOT NULL REFERENCES bm_auth.users(id),
  submitted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  shift_assignment_id uuid, replaces_report_id uuid, expected_replaced_version integer,
  override_note text,
  PRIMARY KEY(tenant_id,id),
  CONSTRAINT pnc_candidates_discovery UNIQUE(tenant_id,location_id,id) INCLUDE(submitted_at),
  UNIQUE(tenant_id,location_id,evidence_id,evidence_version),
  FOREIGN KEY(tenant_id,location_id,source_version) REFERENCES bm.pnc_source_revisions(tenant_id,location_id,version),
  FOREIGN KEY(tenant_id,evidence_id,evidence_version) REFERENCES bm.evidence_object_versions(tenant_id,evidence_id,object_version),
  FOREIGN KEY(tenant_id,location_id,shift_assignment_id) REFERENCES bm.shift_assignments(tenant_id,location_id,id),
  CHECK((replaces_report_id IS NULL)=(expected_replaced_version IS NULL)),
  CHECK(expected_replaced_version IS NULL OR expected_replaced_version>0),
  CHECK((shift_assignment_id IS NULL)=(override_note IS NOT NULL)),
  CHECK(override_note IS NULL OR length(btrim(override_note)) BETWEEN 1 AND 4000)
);
CREATE TABLE bm.pnc_candidate_revisions (
  tenant_id uuid NOT NULL, candidate_id uuid NOT NULL, version integer NOT NULL CHECK(version>0),
  status text NOT NULL CHECK(status IN('queued','needs_attention','validated','posted')),
  fields jsonb NOT NULL, field_evidence jsonb NOT NULL,
  validation_reasons text[] NOT NULL CHECK(cardinality(validation_reasons)<=15),
  -- Service IDs are namespace-derived authenticated principal origins, not user accounts.
  processor_id uuid NOT NULL, processor_kind text NOT NULL CHECK(processor_kind IN('user','support','service')),
  support_grant_id uuid, parser_version text NOT NULL CHECK(length(parser_version) BETWEEN 1 AND 100),
  schema_version text NOT NULL CHECK(length(schema_version) BETWEEN 1 AND 100),
  run_id uuid NOT NULL, matched_report_id uuid,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(tenant_id,candidate_id,version),
  FOREIGN KEY(tenant_id,candidate_id) REFERENCES bm.pnc_candidates(tenant_id,id),
  CHECK((status IN('validated','posted'))=(cardinality(validation_reasons)=0)),
  CHECK((status='posted')=(matched_report_id IS NOT NULL))
);
CREATE TABLE bm.pnc_windows (
  tenant_id uuid NOT NULL, id uuid NOT NULL, location_id uuid NOT NULL,
  machine_id uuid NOT NULL, source_version integer NOT NULL,
  timezone text NOT NULL, local_start_date date NOT NULL, cutoff_local_time time NOT NULL,
  starts_at timestamptz NOT NULL, ends_at timestamptz NOT NULL,
  currency text NOT NULL CHECK(currency ~ '^[A-Z]{3}$'),
  policy_effective_from date NOT NULL, policy_version integer NOT NULL,
  PRIMARY KEY(tenant_id,id), UNIQUE(tenant_id,location_id,id),
  UNIQUE(tenant_id,location_id,machine_id,starts_at,ends_at),
  FOREIGN KEY(tenant_id,location_id,source_version) REFERENCES bm.pnc_source_revisions(tenant_id,location_id,version),
  CHECK(isfinite(starts_at) AND isfinite(ends_at) AND starts_at<ends_at)
);
CREATE TABLE bm.pnc_reports (
  tenant_id uuid NOT NULL, id uuid NOT NULL, location_id uuid NOT NULL, window_id uuid NOT NULL,
  version integer NOT NULL CHECK(version>0), candidate_id uuid NOT NULL, candidate_version integer NOT NULL,
  supersedes_id uuid, recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(tenant_id,id),
  CONSTRAINT pnc_reports_discovery UNIQUE(tenant_id,location_id,id) INCLUDE(recorded_at), UNIQUE(tenant_id,window_id,version),
  UNIQUE(tenant_id,candidate_id),
  FOREIGN KEY(tenant_id,location_id,window_id) REFERENCES bm.pnc_windows(tenant_id,location_id,id),
  FOREIGN KEY(tenant_id,location_id,candidate_id) REFERENCES bm.pnc_candidates(tenant_id,location_id,id),
  FOREIGN KEY(tenant_id,candidate_id,candidate_version) REFERENCES bm.pnc_candidate_revisions(tenant_id,candidate_id,version),
  FOREIGN KEY(tenant_id,location_id,supersedes_id) REFERENCES bm.pnc_reports(tenant_id,location_id,id),
  CHECK((version=1)=(supersedes_id IS NULL))
);
CREATE TABLE bm.pnc_report_heads (
  tenant_id uuid NOT NULL, window_id uuid NOT NULL, report_id uuid NOT NULL,
  PRIMARY KEY(tenant_id,window_id),
  FOREIGN KEY(tenant_id,window_id) REFERENCES bm.pnc_windows(tenant_id,id),
  FOREIGN KEY(tenant_id,report_id) REFERENCES bm.pnc_reports(tenant_id,id)
);
ALTER TABLE bm.pnc_candidates ADD FOREIGN KEY(tenant_id,location_id,replaces_report_id) REFERENCES bm.pnc_reports(tenant_id,location_id,id);
ALTER TABLE bm.pnc_candidate_revisions ADD FOREIGN KEY(tenant_id,matched_report_id) REFERENCES bm.pnc_reports(tenant_id,id);

CREATE FUNCTION bm.pnc_immutable() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN RAISE EXCEPTION 'PNC history is immutable' USING ERRCODE='55000'; END $$;
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['pnc_source_revisions','pnc_candidates','pnc_candidate_revisions','pnc_windows','pnc_reports','pnc_report_heads'] LOOP
    EXECUTE format('ALTER TABLE bm.%I ENABLE ROW LEVEL SECURITY',t);
    EXECUTE format('ALTER TABLE bm.%I FORCE ROW LEVEL SECURITY',t);
    EXECUTE format('CREATE POLICY pnc_executor ON bm.%I TO bm_queue_executor USING(true) WITH CHECK(true)',t);
    EXECUTE format('REVOKE ALL ON TABLE bm.%I FROM PUBLIC,bm_app,bm_worker',t);
    EXECUTE format('GRANT SELECT,INSERT ON bm.%I TO bm_queue_executor',t);
    IF t<>'pnc_report_heads' THEN
      EXECUTE format('CREATE TRIGGER pnc_immutable BEFORE UPDATE OR DELETE ON bm.%I FOR EACH ROW EXECUTE FUNCTION bm.pnc_immutable()',t);
    END IF;
  END LOOP;
END $$;
GRANT UPDATE ON bm.pnc_report_heads TO bm_queue_executor;

-- Every public command authenticates and locks the existing authority graph.
-- No tenant, author, actor kind or support authority is accepted from payloads.
CREATE FUNCTION bm.pnc_context(session_id uuid,support_id uuid,loc uuid,action text,mutation boolean)
RETURNS TABLE(tenant_id uuid,actor_id uuid,membership_id uuid,membership_role text,support_grant_id uuid,authority jsonb)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE ctx record; auth jsonb;
BEGIN
  IF pg_has_role(session_user,'bm_worker','MEMBER') THEN
    -- Only private worker settlement reaches this branch. Authenticate the
    -- service separately, then recheck the stored capture session and graph.
    PERFORM bm.queue_worker_principal();
    SELECT s.selected_tenant_id AS tenant_id,s.user_id AS actor_id,m.id AS membership_id,
      m.role AS membership_role,s.selected_support_grant_id AS support_grant_id INTO ctx
      FROM bm_auth.sessions s JOIN bm_auth.users u ON u.id=s.user_id AND u.status='active'
      LEFT JOIN bm.tenant_memberships m ON m.tenant_id=s.selected_tenant_id AND m.user_id=s.user_id AND m.status='active'
      WHERE s.id=session_id AND s.auth_method IN('email_otp','passkey') AND s.authenticated_at<=clock_timestamp()
        AND s.expires_at>clock_timestamp() AND s.selected_tenant_id IS NOT NULL
        AND s.selected_support_grant_id IS NOT DISTINCT FROM support_id;
  ELSE
    SELECT * INTO ctx FROM bm.resolve_schedule_session(session_id,support_id);
  END IF;
  IF NOT FOUND THEN RAISE EXCEPTION 'PNC unavailable' USING ERRCODE='BM404'; END IF;
  auth:=bm.lock_timekeeping_replay_authority(session_id,ctx.tenant_id,ctx.actor_id,ctx.membership_id,ctx.membership_role,
    ctx.support_grant_id,loc,action,ARRAY['operations.*'],mutation,clock_timestamp());
  IF NOT COALESCE((auth->>'allowed')::boolean,false) OR NOT EXISTS(SELECT 1 FROM bm.locations l WHERE l.tenant_id=ctx.tenant_id AND l.id=loc) OR
    NOT EXISTS(SELECT 1 FROM bm_auth.sessions s WHERE s.id=session_id AND s.expires_at>clock_timestamp()) OR
    ctx.support_grant_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM bm.support_grants s WHERE s.tenant_id=ctx.tenant_id AND s.id=ctx.support_grant_id
      AND s.status='approved' AND s.starts_at<=clock_timestamp() AND clock_timestamp()<s.ends_at) THEN
    RAISE EXCEPTION 'PNC unavailable' USING ERRCODE='BM404';
  END IF;
  RETURN QUERY SELECT ctx.tenant_id,ctx.actor_id,ctx.membership_id,ctx.membership_role,ctx.support_grant_id,auth;
END $$;

CREATE FUNCTION bm.pnc_single_safe(tenant uuid,loc uuid,at_instant timestamptz)
RETURNS bm.pnc_machines LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE machines bm.pnc_machines[]; n integer;
BEGIN
  -- Location lock serializes Foundation configuration commands; no creation/backfill.
  PERFORM 1 FROM bm.locations l WHERE l.tenant_id=tenant AND l.id=loc FOR SHARE;
  -- Count and attribution share one snapshot. Two rows suffice to prove
  -- ambiguity; never count in one statement and choose a row in another.
  SELECT count(*),array_agg(eligible.machine) INTO n,machines FROM (
    SELECT p AS machine FROM bm.pnc_machines p WHERE p.tenant_id=tenant AND p.location_id=loc
      AND p.active_from<=at_instant AND (p.active_until IS NULL OR at_instant<p.active_until)
    LIMIT 2
  ) eligible;
  IF at_instant IS NULL OR NOT isfinite(at_instant) OR n<>1 THEN RAISE EXCEPTION 'PNC configuration required' USING ERRCODE='BM422'; END IF;
  RETURN machines[1];
END $$;

CREATE FUNCTION bm.pnc_evidence(tenant uuid,loc uuid,evidence uuid,version integer)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE checksum text;
BEGIN
  SELECT v.checksum_sha256 INTO checksum FROM bm.evidence_objects e JOIN bm.evidence_object_versions v
    ON v.tenant_id=e.tenant_id AND v.evidence_id=e.id AND v.object_version=pnc_evidence.version
    WHERE e.tenant_id=tenant AND e.location_id=loc AND e.id=evidence AND e.purpose='pnc_report'
      AND e.sensitivity='operational' AND e.status='clean' AND e.current_object_version=pnc_evidence.version FOR SHARE OF e;
  IF NOT FOUND THEN RAISE EXCEPTION 'PNC evidence unavailable' USING ERRCODE='BM404'; END IF;
  RETURN checksum;
END $$;

CREATE FUNCTION bm.pnc_emit(tenant uuid,actor uuid,support uuid,loc uuid,kind text,record uuid,version integer,event_type text,payload jsonb)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE event_id uuid:=gen_random_uuid(); command_id uuid:=gen_random_uuid();
BEGIN
  INSERT INTO bm.audit_events(tenant_id,id,location_id,actor_id,actor_kind,support_grant_id,action,record_type,record_id,record_version,details)
    VALUES(tenant,gen_random_uuid(),loc,actor,CASE WHEN support IS NULL THEN 'user' ELSE 'support' END,support,event_type,kind,record,version,payload);
  INSERT INTO bm.outbox_events(tenant_id,id,location_id,aggregate_type,aggregate_id,aggregate_version,event_type,schema_version,actor,causation_id,payload)
    VALUES(tenant,event_id,loc,kind,record,version,event_type,1,jsonb_build_object('id',actor,'kind',CASE WHEN support IS NULL THEN 'user' ELSE 'support' END,
      'support_grant_id',support),command_id,payload);
  -- No generic test/no-op consumer is registered for PNC business events.
  -- Capture enqueues its dedicated durable job atomically below; later business
  -- consumers must explicitly register a handoff for these immutable references.
END $$;

CREATE FUNCTION bm.pnc_configure(session_id uuid,support_id uuid,loc uuid,expected integer,machine uuid,identifier text,
  missing_allowed boolean,mapping_evidence uuid,mapping_version integer,note text,command_key text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE ctx record; replay record; m bm.pnc_machines%ROWTYPE; head integer; result jsonb;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('pnc:'||loc::text,0));
  SELECT * INTO ctx FROM bm.pnc_context(session_id,support_id,loc,'settings',true);
  IF expected IS NULL OR expected<0 OR machine IS NULL OR missing_allowed IS NULL OR identifier IS NULL OR length(btrim(identifier)) NOT BETWEEN 1 AND 200 OR
    note IS NULL OR length(btrim(note)) NOT BETWEEN 1 AND 2000 THEN RAISE EXCEPTION 'invalid PNC configuration' USING ERRCODE='BM422'; END IF;
  SELECT * INTO replay FROM bm.reserve_operations_command(ctx.tenant_id,ctx.actor_id,'pnc.configure',command_key,
    jsonb_build_object('location',loc,'expected',expected,'machine',machine,'identifier',identifier,'missing_allowed',missing_allowed,
      'evidence',mapping_evidence,'evidence_version',mapping_version,'note',note));
  IF replay.replayed THEN PERFORM bm.pnc_context(session_id,support_id,loc,'settings',true); RETURN replay.stored_response; END IF;
  m:=bm.pnc_single_safe(ctx.tenant_id,loc,clock_timestamp());
  IF m.id<>machine THEN RAISE EXCEPTION 'PNC configuration required' USING ERRCODE='BM422'; END IF;
  PERFORM bm.pnc_evidence(ctx.tenant_id,loc,mapping_evidence,mapping_version);
  SELECT COALESCE(max(s.version),0) INTO head FROM bm.pnc_source_revisions s WHERE s.tenant_id=ctx.tenant_id AND s.location_id=loc;
  IF head<>expected THEN RAISE EXCEPTION 'PNC configuration version conflict' USING ERRCODE='BM409'; END IF;
  INSERT INTO bm.pnc_source_revisions VALUES(ctx.tenant_id,loc,head+1,m.id,m.version,btrim(identifier),missing_allowed,mapping_evidence,mapping_version,
    ctx.actor_id,btrim(note),clock_timestamp());
  result:=jsonb_build_object('location_id',loc,'version',head+1,'machine_id',m.id);
  PERFORM bm.pnc_emit(ctx.tenant_id,ctx.actor_id,ctx.support_grant_id,loc,'pnc_source',loc,head+1,'internal.pnc.source.changed.v1',result);
  PERFORM bm.pnc_context(session_id,support_id,loc,'settings',true);
  PERFORM bm.complete_operations_command(ctx.tenant_id,ctx.actor_id,'pnc.configure',command_key,result);
  RETURN result;
END $$;

CREATE FUNCTION bm.pnc_project_candidate(tenant uuid,record uuid,requested_version integer DEFAULT NULL)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT jsonb_build_object('id',c.id,'version',r.version,'evidence_id',c.evidence_id,'evidence_version',c.evidence_version,'submitted_by',c.submitted_by,
    'processor_actor',jsonb_build_object('id',r.processor_id,'kind',r.processor_kind,'support_grant_id',r.support_grant_id),'run_id',r.run_id,
    'provider',NULL,'model_version',NULL,'parser_version',r.parser_version,'prompt_version',NULL,'schema_version',r.schema_version,
    'status',r.status,'fields',r.fields,'field_evidence',r.field_evidence,'validation_reasons',to_jsonb(r.validation_reasons),'matched_report_id',r.matched_report_id)
  FROM bm.pnc_candidates c JOIN LATERAL(SELECT * FROM bm.pnc_candidate_revisions v WHERE v.tenant_id=c.tenant_id AND v.candidate_id=c.id
    AND (requested_version IS NULL OR v.version=requested_version) ORDER BY v.version DESC LIMIT 1) r ON true WHERE c.tenant_id=tenant AND c.id=record
$$;

CREATE FUNCTION bm.pnc_capture(session_id uuid,support_id uuid,loc uuid,evidence uuid,evidence_version integer,assignment uuid,
  replaces uuid,expected_replaced integer,override_note text,command_key text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE ctx record; replay record; source bm.pnc_source_revisions%ROWTYPE; m bm.pnc_machines%ROWTYPE; checksum text; target uuid:=gen_random_uuid(); result jsonb; event_id uuid; job_id uuid:=gen_random_uuid();
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('pnc:'||loc::text,0));
  SELECT * INTO ctx FROM bm.pnc_context(session_id,support_id,loc,CASE WHEN assignment IS NULL THEN 'approve' ELSE 'create' END,true);
  IF evidence IS NULL OR evidence_version IS NULL OR evidence_version<1 OR (replaces IS NULL)<>(expected_replaced IS NULL) OR expected_replaced<1 OR
    (assignment IS NULL)<>(override_note IS NOT NULL) OR override_note IS NOT NULL AND length(btrim(override_note)) NOT BETWEEN 1 AND 4000 THEN
    RAISE EXCEPTION 'invalid PNC capture' USING ERRCODE='BM422'; END IF;
  IF assignment IS NOT NULL AND NOT EXISTS(SELECT 1 FROM bm.shift_assignments a JOIN bm.schedule_versions s ON s.tenant_id=a.tenant_id AND s.id=a.schedule_version_id
    JOIN bm.shift_assignment_responsibilities r ON r.tenant_id=a.tenant_id AND r.shift_assignment_id=a.id AND r.responsibility='pnc_report'
    JOIN bm.employee_location_assignments e ON e.tenant_id=a.tenant_id AND e.id=a.employee_location_assignment_id
    WHERE a.tenant_id=ctx.tenant_id AND a.location_id=loc AND a.id=assignment AND a.state='published' AND s.status='published'
      AND e.status='active' AND e.employee_membership_id=ctx.membership_id AND a.resolved_start_at<=clock_timestamp()
      AND clock_timestamp()<a.resolved_end_at) THEN RAISE EXCEPTION 'PNC responsible assignment unavailable' USING ERRCODE='BM404'; END IF;
  SELECT * INTO replay FROM bm.reserve_operations_command(ctx.tenant_id,ctx.actor_id,'pnc.capture',command_key,jsonb_build_object(
    'location',loc,'evidence',evidence,'evidence_version',evidence_version,'assignment',assignment,'replaces',replaces,'expected_replaced',expected_replaced,'override_note',override_note));
  IF replay.replayed THEN PERFORM bm.pnc_context(session_id,support_id,loc,CASE WHEN assignment IS NULL THEN 'approve' ELSE 'create' END,true); RETURN replay.stored_response; END IF;
  m:=bm.pnc_single_safe(ctx.tenant_id,loc,clock_timestamp());
  SELECT * INTO source FROM bm.pnc_source_revisions s WHERE s.tenant_id=ctx.tenant_id AND s.location_id=loc ORDER BY s.version DESC LIMIT 1;
  IF NOT FOUND OR source.machine_id<>m.id OR source.machine_version<>m.version THEN RAISE EXCEPTION 'PNC source configuration required' USING ERRCODE='BM422'; END IF;
  checksum:=bm.pnc_evidence(ctx.tenant_id,loc,evidence,evidence_version);
  IF replaces IS NOT NULL AND NOT EXISTS(SELECT 1 FROM bm.pnc_reports p JOIN bm.pnc_report_heads h ON h.tenant_id=p.tenant_id AND h.report_id=p.id
    WHERE p.tenant_id=ctx.tenant_id AND p.location_id=loc AND p.id=replaces AND p.version=expected_replaced) THEN
    RAISE EXCEPTION 'PNC report head conflict' USING ERRCODE='BM409'; END IF;
  SELECT c.id INTO target FROM bm.pnc_candidates c WHERE c.tenant_id=ctx.tenant_id AND c.location_id=loc AND c.evidence_id=evidence AND c.evidence_version=pnc_capture.evidence_version;
  IF FOUND THEN
    IF EXISTS(SELECT 1 FROM bm.pnc_candidates c WHERE c.tenant_id=ctx.tenant_id AND c.id=target AND
      (c.replaces_report_id,c.expected_replaced_version) IS DISTINCT FROM (replaces,expected_replaced)) THEN
      RAISE EXCEPTION 'PNC evidence identity conflict' USING ERRCODE='BM409'; END IF;
  ELSE
    target:=gen_random_uuid();
    INSERT INTO bm.pnc_candidates VALUES(ctx.tenant_id,target,loc,source.version,evidence,evidence_version,checksum,ctx.actor_id,clock_timestamp(),assignment,replaces,expected_replaced,override_note);
    INSERT INTO bm.pnc_candidate_revisions VALUES(ctx.tenant_id,target,1,'queued',jsonb_build_object('report_identifier',NULL,'machine_identifier',NULL,'starts_at',NULL,'ends_at',NULL,'total',NULL,
      'coverage_evidence',jsonb_build_object('claim','UNRESOLVED','source_machine_identifiers','[]'::jsonb,'source_statement',NULL)),'[]'::jsonb,
      ARRAY['missing_interval','unreadable_total','machine_scope_unknown'],ctx.actor_id,CASE WHEN ctx.support_grant_id IS NULL THEN 'user' ELSE 'support' END,
      ctx.support_grant_id,'foundation-capture-only','0.2.0',gen_random_uuid(),NULL,clock_timestamp());
    PERFORM bm.pnc_emit(ctx.tenant_id,ctx.actor_id,ctx.support_grant_id,loc,'candidate',target,1,'internal.pnc.captured.v1',jsonb_build_object('candidate_id',target,'evidence_id',evidence,'evidence_version',evidence_version));
    SELECT e.id INTO STRICT event_id FROM bm.outbox_events e WHERE e.tenant_id=ctx.tenant_id AND e.aggregate_id=target
      AND e.event_type='internal.pnc.captured.v1' AND e.aggregate_version=1;
    INSERT INTO bm.durable_jobs(tenant_id,id,location_id,source_outbox_event_id,consumer,dedup_key,job_type,handler_version,payload,evidence_id,evidence_object_version)
      VALUES(ctx.tenant_id,job_id,loc,event_id,'pnc-foundation-worker','candidate:'||target::text||':foundation:v1','internal.pnc.foundation.v1',1,
        jsonb_build_object('candidate_id',target,'session_id',session_id,'support_id',support_id,'action',CASE WHEN assignment IS NULL THEN 'approve' ELSE 'create' END),evidence,evidence_version);
    INSERT INTO bm.job_enqueue_receipts VALUES(ctx.tenant_id,event_id,'pnc-foundation-worker',job_id,clock_timestamp());
  END IF;
  result:=bm.pnc_project_candidate(ctx.tenant_id,target);
  PERFORM bm.pnc_context(session_id,support_id,loc,CASE WHEN assignment IS NULL THEN 'approve' ELSE 'create' END,true);
  PERFORM bm.complete_operations_command(ctx.tenant_id,ctx.actor_id,'pnc.capture',command_key,result);
  RETURN result;
END $$;

-- Private authorized candidate correction, not an extraction provider or report submission.
CREATE FUNCTION bm.pnc_resolve_candidate(session_id uuid,support_id uuid,loc uuid,record uuid,expected integer,fields jsonb,field_evidence jsonb,command_key text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE ctx record; replay record; c bm.pnc_candidates%ROWTYPE; prior bm.pnc_candidate_revisions%ROWTYPE; source bm.pnc_source_revisions%ROWTYPE;
  reasons text[]:=ARRAY[]::text[]; start_at timestamptz; end_at timestamptz; local_date date; policy record; location record; result jsonb; m bm.pnc_machines%ROWTYPE;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('pnc:'||loc::text,0));
  SELECT * INTO ctx FROM bm.pnc_context(session_id,support_id,loc,'approve',true);
  IF fields IS NULL OR jsonb_typeof(fields)<>'object' OR NOT fields ?& ARRAY['report_identifier','machine_identifier','starts_at','ends_at','total','coverage_evidence'] OR
    (fields-ARRAY['report_identifier','machine_identifier','starts_at','ends_at','total','coverage_evidence'])<>'{}'::jsonb OR
    field_evidence IS NULL OR jsonb_typeof(field_evidence)<>'array' OR jsonb_array_length(field_evidence)>100 OR octet_length(fields::text)>16384 OR octet_length(field_evidence::text)>65536 THEN
    RAISE EXCEPTION 'invalid PNC candidate fields' USING ERRCODE='BM422'; END IF;
  IF EXISTS(SELECT 1 FROM jsonb_each(fields) f WHERE f.key IN('report_identifier','machine_identifier','starts_at','ends_at') AND
    jsonb_typeof(f.value) NOT IN('null','string')) OR
    fields->>'report_identifier' IS NOT NULL AND length(fields->>'report_identifier') NOT BETWEEN 1 AND 200 OR
    fields->>'machine_identifier' IS NOT NULL AND length(fields->>'machine_identifier') NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'invalid PNC field types' USING ERRCODE='BM422'; END IF;
  IF EXISTS(SELECT 1 FROM jsonb_array_elements(field_evidence) e WHERE jsonb_typeof(e)<>'object' OR NOT e ?& ARRAY['field','page'] OR
    (e-ARRAY['field','page','text','bounding_box'])<>'{}'::jsonb OR jsonb_typeof(e->'field')<>'string' OR length(e->>'field') NOT BETWEEN 1 AND 100 OR
    jsonb_typeof(e->'page')<>'number' OR COALESCE(e->>'page','')!~'^[1-9][0-9]{0,5}$' OR e ? 'text' AND (jsonb_typeof(e->'text')<>'string' OR length(e->>'text')>1000)) THEN
    RAISE EXCEPTION 'invalid PNC field evidence' USING ERRCODE='BM422'; END IF;
  IF EXISTS(SELECT 1 FROM jsonb_array_elements(field_evidence) e WHERE e ? 'bounding_box' AND jsonb_typeof(e->'bounding_box')<>'array') THEN
    RAISE EXCEPTION 'invalid PNC bounding box' USING ERRCODE='BM422'; END IF;
  IF EXISTS(SELECT 1 FROM jsonb_array_elements(field_evidence) e WHERE e ? 'bounding_box' AND
    (jsonb_array_length(e->'bounding_box')<>4 OR EXISTS(SELECT 1 FROM jsonb_array_elements(e->'bounding_box') b WHERE
      CASE WHEN jsonb_typeof(b)='number' THEN (b#>>'{}')::numeric NOT BETWEEN 0 AND 1 ELSE true END))) THEN
    RAISE EXCEPTION 'invalid PNC bounding box' USING ERRCODE='BM422'; END IF;
  SELECT * INTO replay FROM bm.reserve_operations_command(ctx.tenant_id,ctx.actor_id,'pnc.resolve',command_key,jsonb_build_object('location',loc,'id',record,'expected',expected,'fields',fields,'field_evidence',field_evidence));
  IF replay.replayed THEN PERFORM bm.pnc_context(session_id,support_id,loc,'approve',true); RETURN replay.stored_response; END IF;
  SELECT * INTO c FROM bm.pnc_candidates p WHERE p.tenant_id=ctx.tenant_id AND p.location_id=loc AND p.id=record;
  IF NOT FOUND THEN RAISE EXCEPTION 'PNC candidate unavailable' USING ERRCODE='BM404'; END IF;
  SELECT * INTO prior FROM bm.pnc_candidate_revisions r WHERE r.tenant_id=ctx.tenant_id AND r.candidate_id=record ORDER BY r.version DESC LIMIT 1;
  IF expected IS NULL OR prior.version<>expected OR prior.status='posted' THEN RAISE EXCEPTION 'PNC candidate version conflict' USING ERRCODE='BM409'; END IF;
  PERFORM bm.pnc_evidence(ctx.tenant_id,loc,c.evidence_id,c.evidence_version);
  SELECT * INTO source FROM bm.pnc_source_revisions s WHERE s.tenant_id=ctx.tenant_id AND s.location_id=loc AND s.version=c.source_version;
  SELECT * INTO location FROM bm.locations l WHERE l.tenant_id=ctx.tenant_id AND l.id=loc;
  IF fields->>'starts_at' IS NULL OR fields->>'ends_at' IS NULL THEN reasons:=array_append(reasons,'missing_interval');
  ELSE
    IF fields->>'starts_at' !~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$' OR fields->>'ends_at' !~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$' THEN
      RAISE EXCEPTION 'invalid PNC instant' USING ERRCODE='BM422'; END IF;
    start_at:=(fields->>'starts_at')::timestamptz; end_at:=(fields->>'ends_at')::timestamptz;
    local_date:=(start_at AT TIME ZONE location.timezone)::date;
    SELECT * INTO policy FROM bm.location_pnc_reporting_policies p WHERE p.tenant_id=ctx.tenant_id AND p.location_id=loc AND p.effective_from<=local_date ORDER BY p.effective_from DESC LIMIT 1;
    IF NOT FOUND OR NOT isfinite(start_at) OR NOT isfinite(end_at) OR end_at<=start_at OR start_at<>bm.operations_resolve_local(local_date,policy.cutoff_local_time,location.timezone) OR
      end_at<>bm.operations_resolve_local(local_date+1,policy.cutoff_local_time,location.timezone) THEN reasons:=array_append(reasons,'interval_mismatch'); END IF;
    IF EXISTS(SELECT 1 FROM bm.pnc_machines p WHERE p.tenant_id=ctx.tenant_id AND p.location_id=loc AND p.active_from<end_at AND
      (p.active_until IS NULL OR p.active_until>start_at) AND (p.id<>source.machine_id OR p.active_from>start_at OR p.active_until<end_at)) OR
      NOT EXISTS(SELECT 1 FROM bm.pnc_machines p WHERE p.tenant_id=ctx.tenant_id AND p.location_id=loc AND p.id=source.machine_id AND p.version=source.machine_version
        AND p.active_from<=start_at AND (p.active_until IS NULL OR p.active_until>=end_at)) THEN reasons:=array_append(reasons,'machine_scope_unknown'); END IF;
  END IF;
  IF fields->'total'='null'::jsonb THEN reasons:=array_append(reasons,'unreadable_total');
  ELSE
    IF jsonb_typeof(fields->'total')<>'object' OR NOT fields->'total' ?& ARRAY['currency','minor_units'] OR
      ((fields->'total')-ARRAY['currency','minor_units'])<>'{}'::jsonb OR jsonb_typeof(fields->'total'->'minor_units')<>'string' OR
      COALESCE(fields->'total'->>'minor_units','')!~'^(0|[1-9][0-9]{0,18})$' OR (fields->'total'->>'minor_units')::numeric>9223372036854775807 OR
      COALESCE(fields->'total'->>'currency','')!~'^[A-Z]{3}$' THEN RAISE EXCEPTION 'invalid PNC money' USING ERRCODE='BM422'; END IF;
    IF fields->'total'->>'currency'<>location.currency THEN reasons:=array_append(reasons,'currency_mismatch'); END IF;
  END IF;
  IF fields->>'machine_identifier' IS NULL THEN
    IF NOT source.allow_missing_identifier THEN reasons:=array_append(reasons,'machine_mapping_missing'); END IF;
  ELSIF fields->>'machine_identifier'<>source.printed_identifier THEN reasons:=array_append(reasons,'source_conflict'); END IF;
  IF jsonb_typeof(fields->'coverage_evidence')<>'object' OR NOT fields->'coverage_evidence' ?& ARRAY['claim','source_machine_identifiers','source_statement'] OR
    ((fields->'coverage_evidence')-ARRAY['claim','source_machine_identifiers','source_statement'])<>'{}'::jsonb OR
    jsonb_typeof(fields->'coverage_evidence'->'source_machine_identifiers')<>'array' THEN RAISE EXCEPTION 'invalid PNC coverage' USING ERRCODE='BM422'; END IF;
  IF jsonb_typeof(fields->'coverage_evidence'->'claim')<>'string' OR
    fields->'coverage_evidence'->>'claim' NOT IN('ONE_MACHINE','ALL_APPLICABLE','PARTIAL','AMBIGUOUS','UNRESOLVED') OR
    jsonb_typeof(fields->'coverage_evidence'->'source_statement') NOT IN('null','string') OR
    length(fields->'coverage_evidence'->>'source_statement')>2000 OR
    EXISTS(SELECT 1 FROM jsonb_array_elements(fields->'coverage_evidence'->'source_machine_identifiers') i
      WHERE jsonb_typeof(i)<>'string' OR length(i#>>'{}') NOT BETWEEN 1 AND 200) OR
    (SELECT count(*)<>count(DISTINCT i) FROM jsonb_array_elements(fields->'coverage_evidence'->'source_machine_identifiers') i) THEN
    RAISE EXCEPTION 'invalid PNC coverage values' USING ERRCODE='BM422'; END IF;
  IF fields->'coverage_evidence'->>'claim'<>'ONE_MACHINE' THEN reasons:=array_append(reasons,'partial_machine_coverage'); END IF;
  IF EXISTS(SELECT 1 FROM jsonb_array_elements_text(fields->'coverage_evidence'->'source_machine_identifiers') i WHERE i<>source.printed_identifier) THEN reasons:=array_append(reasons,'source_conflict'); END IF;
  IF NOT EXISTS(SELECT 1 FROM jsonb_array_elements(field_evidence) e WHERE e->>'field'='coverage_evidence') THEN reasons:=array_append(reasons,'ambiguous_machine_coverage'); END IF;
  IF source.version<>(SELECT max(s.version) FROM bm.pnc_source_revisions s WHERE s.tenant_id=ctx.tenant_id AND s.location_id=loc) THEN reasons:=array_append(reasons,'machine_mapping_missing'); END IF;
  SELECT COALESCE(array_agg(DISTINCT r ORDER BY r),ARRAY[]::text[]) INTO reasons FROM unnest(reasons) r;
  INSERT INTO bm.pnc_candidate_revisions VALUES(ctx.tenant_id,record,expected+1,CASE WHEN cardinality(reasons)=0 THEN 'validated' ELSE 'needs_attention' END,
    fields,field_evidence,reasons,ctx.actor_id,CASE WHEN ctx.support_grant_id IS NULL THEN 'user' ELSE 'support' END,ctx.support_grant_id,
    'authorized-candidate-resolution','0.2.0',gen_random_uuid(),NULL,clock_timestamp());
  result:=bm.pnc_project_candidate(ctx.tenant_id,record);
  PERFORM bm.pnc_emit(ctx.tenant_id,ctx.actor_id,ctx.support_grant_id,loc,'candidate',record,expected+1,
    CASE WHEN cardinality(reasons)=0 THEN 'candidate.validated.v1' ELSE 'candidate.attention.v1' END,
    jsonb_build_object('candidate_id',record,'status',CASE WHEN cardinality(reasons)=0 THEN 'validated' ELSE 'needs_attention' END,'evidence_id',c.evidence_id,'evidence_version',c.evidence_version));
  PERFORM bm.pnc_context(session_id,support_id,loc,'approve',true);
  PERFORM bm.complete_operations_command(ctx.tenant_id,ctx.actor_id,'pnc.resolve',command_key,result);
  RETURN result;
END $$;

CREATE FUNCTION bm.pnc_project_report(tenant uuid,record uuid)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT jsonb_build_object('id',p.id,'version',p.version,'window_id',p.window_id,'evidence_id',c.evidence_id,'candidate_id',c.id,
    'report_identifier',r.fields->'report_identifier','machine_identifier',r.fields->'machine_identifier',
    'source_starts_at',r.fields->'starts_at','source_ends_at',r.fields->'ends_at','machine_total',r.fields->'total',
    'coverage',jsonb_build_object('mode','ONE_MACHINE','machine_ids',jsonb_build_array(w.machine_id),'evidence_field_refs',jsonb_build_array('coverage_evidence')),
    'supersedes_id',p.supersedes_id,'location_id',p.location_id)
    FROM bm.pnc_reports p JOIN bm.pnc_candidates c ON c.tenant_id=p.tenant_id AND c.id=p.candidate_id
    JOIN bm.pnc_candidate_revisions r ON r.tenant_id=p.tenant_id AND r.candidate_id=p.candidate_id AND r.version=p.candidate_version
    JOIN bm.pnc_windows w ON w.tenant_id=p.tenant_id AND w.id=p.window_id WHERE p.tenant_id=tenant AND p.id=record
$$;

CREATE FUNCTION bm.pnc_post_report(session_id uuid,support_id uuid,loc uuid,record uuid,expected integer,command_key text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE ctx record; replay record; c bm.pnc_candidates%ROWTYPE; r bm.pnc_candidate_revisions%ROWTYPE; s bm.pnc_source_revisions%ROWTYPE;
  w bm.pnc_windows%ROWTYPE; m bm.pnc_machines%ROWTYPE; location bm.locations%ROWTYPE; policy bm.location_pnc_reporting_policies%ROWTYPE;
  start_at timestamptz; end_at timestamptz; local_date date; head bm.pnc_reports%ROWTYPE; target uuid:=gen_random_uuid(); result jsonb; next_version integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('pnc:'||loc::text,0));
  SELECT * INTO ctx FROM bm.pnc_context(session_id,support_id,loc,'approve',true);
  SELECT * INTO replay FROM bm.reserve_operations_command(ctx.tenant_id,ctx.actor_id,'pnc.post',command_key,jsonb_build_object('location',loc,'candidate',record,'expected',expected));
  IF replay.replayed THEN PERFORM bm.pnc_context(session_id,support_id,loc,'approve',true); RETURN replay.stored_response; END IF;
  -- Lock order is location -> candidate -> report head for every posting command.
  SELECT * INTO location FROM bm.locations l WHERE l.tenant_id=ctx.tenant_id AND l.id=loc FOR SHARE;
  SELECT * INTO c FROM bm.pnc_candidates p WHERE p.tenant_id=ctx.tenant_id AND p.location_id=loc AND p.id=record;
  IF NOT FOUND THEN RAISE EXCEPTION 'PNC candidate unavailable' USING ERRCODE='BM404'; END IF;
  SELECT * INTO r FROM bm.pnc_candidate_revisions p WHERE p.tenant_id=ctx.tenant_id AND p.candidate_id=record ORDER BY p.version DESC LIMIT 1;
  IF expected IS NULL OR r.version<>expected OR r.status<>'validated' THEN RAISE EXCEPTION 'PNC candidate state conflict' USING ERRCODE='BM409'; END IF;
  IF bm.pnc_evidence(ctx.tenant_id,loc,c.evidence_id,c.evidence_version)<>c.checksum_sha256 THEN RAISE EXCEPTION 'PNC evidence conflict' USING ERRCODE='BM409'; END IF;
  SELECT * INTO s FROM bm.pnc_source_revisions p WHERE p.tenant_id=ctx.tenant_id AND p.location_id=loc ORDER BY p.version DESC LIMIT 1;
  IF s.version<>c.source_version THEN RAISE EXCEPTION 'PNC configuration changed' USING ERRCODE='BM409'; END IF;
  start_at:=(r.fields->>'starts_at')::timestamptz; end_at:=(r.fields->>'ends_at')::timestamptz;
  m:=bm.pnc_single_safe(ctx.tenant_id,loc,start_at);
  IF m.id<>s.machine_id OR m.version<>s.machine_version OR m.active_until<end_at OR
    EXISTS(SELECT 1 FROM bm.pnc_machines p WHERE p.tenant_id=ctx.tenant_id AND p.location_id=loc AND p.id<>m.id AND p.active_from<end_at AND (p.active_until IS NULL OR p.active_until>start_at)) THEN
    RAISE EXCEPTION 'PNC configuration changed' USING ERRCODE='BM409'; END IF;
  local_date:=(start_at AT TIME ZONE location.timezone)::date;
  SELECT * INTO policy FROM bm.location_pnc_reporting_policies p WHERE p.tenant_id=ctx.tenant_id AND p.location_id=loc AND p.effective_from<=local_date ORDER BY p.effective_from DESC LIMIT 1;
  IF NOT FOUND OR start_at<>bm.operations_resolve_local(local_date,policy.cutoff_local_time,location.timezone) OR
    end_at<>bm.operations_resolve_local(local_date+1,policy.cutoff_local_time,location.timezone) OR r.fields->'total'->>'currency'<>location.currency THEN
    RAISE EXCEPTION 'PNC interval configuration changed' USING ERRCODE='BM409'; END IF;
  SELECT * INTO w FROM bm.pnc_windows p WHERE p.tenant_id=ctx.tenant_id AND p.location_id=loc AND p.machine_id=m.id AND p.starts_at=start_at AND p.ends_at=end_at;
  IF NOT FOUND THEN
    IF EXISTS(SELECT 1 FROM bm.pnc_windows p WHERE p.tenant_id=ctx.tenant_id AND p.location_id=loc AND p.machine_id=m.id AND p.starts_at<end_at AND start_at<p.ends_at) THEN
      RAISE EXCEPTION 'PNC window overlap' USING ERRCODE='BM409'; END IF;
    INSERT INTO bm.pnc_windows VALUES(ctx.tenant_id,gen_random_uuid(),loc,m.id,s.version,location.timezone,local_date,policy.cutoff_local_time,
      start_at,end_at,location.currency,policy.effective_from,policy.version) RETURNING * INTO w;
  ELSIF (w.timezone,w.local_start_date,w.cutoff_local_time,w.currency) IS DISTINCT FROM (location.timezone,local_date,policy.cutoff_local_time,location.currency) THEN
    RAISE EXCEPTION 'PNC historical window configuration conflict' USING ERRCODE='BM409';
  END IF;
  SELECT p.* INTO head FROM bm.pnc_report_heads h JOIN bm.pnc_reports p ON p.tenant_id=h.tenant_id AND p.id=h.report_id
    WHERE h.tenant_id=ctx.tenant_id AND h.window_id=w.id FOR UPDATE OF h;
  IF FOUND THEN
    IF c.replaces_report_id IS DISTINCT FROM head.id OR c.expected_replaced_version IS DISTINCT FROM head.version THEN RAISE EXCEPTION 'PNC report head conflict' USING ERRCODE='BM409'; END IF;
    next_version:=head.version+1;
  ELSE
    IF c.replaces_report_id IS NOT NULL THEN RAISE EXCEPTION 'PNC replacement window conflict' USING ERRCODE='BM409'; END IF;
    next_version:=1;
  END IF;
  INSERT INTO bm.pnc_reports VALUES(ctx.tenant_id,target,loc,w.id,next_version,c.id,r.version,head.id,clock_timestamp());
  INSERT INTO bm.pnc_report_heads VALUES(ctx.tenant_id,w.id,target) ON CONFLICT(tenant_id,window_id) DO UPDATE SET report_id=EXCLUDED.report_id;
  INSERT INTO bm.pnc_candidate_revisions VALUES(ctx.tenant_id,c.id,r.version+1,'posted',r.fields,r.field_evidence,ARRAY[]::text[],ctx.actor_id,
    CASE WHEN ctx.support_grant_id IS NULL THEN 'user' ELSE 'support' END,ctx.support_grant_id,r.parser_version,r.schema_version,r.run_id,target,clock_timestamp());
  PERFORM bm.pnc_emit(ctx.tenant_id,ctx.actor_id,ctx.support_grant_id,loc,'pnc_report',target,next_version,'pnc.report.posted.v1',
    jsonb_build_object('report_id',target,'report_version',next_version,'supersedes_id',head.id,'window_id',w.id,
      'coverage',jsonb_build_object('mode','ONE_MACHINE','machine_ids',jsonb_build_array(w.machine_id),'evidence_field_refs',jsonb_build_array('coverage_evidence')),
      'affected_periods','[]'::jsonb));
  result:=bm.pnc_project_report(ctx.tenant_id,target);
  PERFORM bm.pnc_context(session_id,support_id,loc,'approve',true);
  PERFORM bm.complete_operations_command(ctx.tenant_id,ctx.actor_id,'pnc.post',command_key,result);
  RETURN result;
END $$;

-- IDs/versions are capability inputs, never authority. Lists are keyset-bounded.
-- Foundation cursors bind an as-of and the current authority hash; API signing
-- and opaque encoding belong to the BM-018 HTTP adapter.
CREATE FUNCTION bm.pnc_discover(session_id uuid,support_id uuid,loc uuid,kind text,record uuid,page_limit integer,
  after_id uuid,after_version integer,snapshot_at timestamptz,authority_fence text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE ctx record; final_ctx record; fence text; result jsonb; as_of timestamptz:=COALESCE(snapshot_at,clock_timestamp());
  items jsonb; next_id uuid; next_version integer; more boolean;
BEGIN
  IF kind IS NULL OR kind NOT IN('candidates','reports','candidate','report','candidate_history','report_history','source_history') OR
    page_limit IS NULL OR page_limit NOT BETWEEN 1 AND 100 OR as_of>clock_timestamp() OR as_of<clock_timestamp()-interval '15 minutes' OR
    (snapshot_at IS NULL)<>(authority_fence IS NULL) OR snapshot_at IS NULL AND (after_id IS NOT NULL OR after_version IS NOT NULL) OR
    (kind IN('candidate','report','candidate_history','report_history'))<>(record IS NOT NULL) THEN RAISE EXCEPTION 'invalid PNC discovery' USING ERRCODE='BM422'; END IF;
  SELECT * INTO ctx FROM bm.pnc_context(session_id,support_id,loc,'view',false);
  fence:=encode(sha256(convert_to(jsonb_build_array(ctx.tenant_id,ctx.actor_id,loc,kind,record,ctx.authority)::text,'UTF8')),'hex');
  IF authority_fence IS NOT NULL AND authority_fence<>fence THEN RAISE EXCEPTION 'PNC discovery authority changed' USING ERRCODE='BM409'; END IF;
  IF kind IN('candidate','candidate_history') AND NOT EXISTS(SELECT 1 FROM bm.pnc_candidates c WHERE c.tenant_id=ctx.tenant_id AND c.location_id=loc AND c.id=record) OR
    kind IN('report','report_history') AND NOT EXISTS(SELECT 1 FROM bm.pnc_reports p WHERE p.tenant_id=ctx.tenant_id AND p.location_id=loc AND p.id=record) THEN
    RAISE EXCEPTION 'PNC resource unavailable' USING ERRCODE='BM404'; END IF;
  IF kind='candidate' THEN result:=bm.pnc_project_candidate(ctx.tenant_id,record);
  ELSIF kind='report' THEN result:=bm.pnc_project_report(ctx.tenant_id,record);
  ELSIF kind='candidates' THEN
    WITH page AS MATERIALIZED(SELECT c.id,r.version FROM bm.pnc_candidates c JOIN LATERAL(SELECT v.version FROM bm.pnc_candidate_revisions v
      WHERE v.tenant_id=c.tenant_id AND v.candidate_id=c.id AND v.recorded_at<=as_of ORDER BY v.version DESC LIMIT 1) r ON true
      WHERE c.tenant_id=ctx.tenant_id AND c.location_id=loc AND c.submitted_at<=as_of AND (after_id IS NULL OR c.id>after_id) ORDER BY c.id LIMIT page_limit+1),
    bounded AS(SELECT * FROM page ORDER BY id LIMIT page_limit)
    SELECT COALESCE((SELECT jsonb_agg(bm.pnc_project_candidate(ctx.tenant_id,id,version) ORDER BY id) FROM bounded),'[]'::jsonb),
      (SELECT id FROM bounded ORDER BY id DESC LIMIT 1),(SELECT count(*)>page_limit FROM page) INTO items,next_id,more;
  ELSIF kind IN('candidate_history','source_history') THEN
    IF kind='candidate_history' THEN
      WITH page AS MATERIALIZED(SELECT r.version FROM bm.pnc_candidate_revisions r WHERE r.tenant_id=ctx.tenant_id AND r.candidate_id=record AND r.recorded_at<=as_of
        AND (after_version IS NULL OR r.version>after_version) ORDER BY r.version LIMIT page_limit+1),bounded AS(SELECT * FROM page ORDER BY version LIMIT page_limit)
      SELECT COALESCE((SELECT jsonb_agg(bm.pnc_project_candidate(ctx.tenant_id,record,version) ORDER BY version) FROM bounded),'[]'::jsonb),
        (SELECT version FROM bounded ORDER BY version DESC LIMIT 1),(SELECT count(*)>page_limit FROM page) INTO items,next_version,more;
    ELSE
      WITH page AS MATERIALIZED(SELECT r.* FROM bm.pnc_source_revisions r WHERE r.tenant_id=ctx.tenant_id AND r.location_id=loc AND r.recorded_at<=as_of
        AND (after_version IS NULL OR r.version>after_version) ORDER BY r.version LIMIT page_limit+1),bounded AS(SELECT * FROM page ORDER BY version LIMIT page_limit)
      SELECT COALESCE((SELECT jsonb_agg(jsonb_build_object('location_id',location_id,'version',version,'machine_id',machine_id,
        'mapping_evidence_id',mapping_evidence_id,'mapping_evidence_version',mapping_evidence_version,'approved_by',approved_by,'recorded_at',bm.operations_utc_text(recorded_at)) ORDER BY version) FROM bounded),'[]'::jsonb),
        (SELECT version FROM bounded ORDER BY version DESC LIMIT 1),(SELECT count(*)>page_limit FROM page) INTO items,next_version,more;
    END IF;
  ELSE
    WITH page AS MATERIALIZED(SELECT p.id FROM bm.pnc_reports p WHERE p.tenant_id=ctx.tenant_id AND p.location_id=loc AND p.recorded_at<=as_of
      AND (after_id IS NULL OR p.id>after_id) AND (kind='reports' OR p.window_id=(SELECT q.window_id FROM bm.pnc_reports q WHERE q.tenant_id=ctx.tenant_id AND q.id=record))
      ORDER BY p.id LIMIT page_limit+1),bounded AS(SELECT * FROM page ORDER BY id LIMIT page_limit)
    SELECT COALESCE((SELECT jsonb_agg(bm.pnc_project_report(ctx.tenant_id,id) ORDER BY id) FROM bounded),'[]'::jsonb),
      (SELECT id FROM bounded ORDER BY id DESC LIMIT 1),(SELECT count(*)>page_limit FROM page) INTO items,next_id,more;
  END IF;
  SELECT * INTO final_ctx FROM bm.pnc_context(session_id,support_id,loc,'view',false);
  IF encode(sha256(convert_to(jsonb_build_array(final_ctx.tenant_id,final_ctx.actor_id,loc,kind,record,final_ctx.authority)::text,'UTF8')),'hex')<>fence THEN RAISE EXCEPTION 'PNC discovery authority changed' USING ERRCODE='BM409'; END IF;
  RETURN COALESCE(result,jsonb_build_object('items',items,'next_id',CASE WHEN more THEN next_id ELSE NULL END,
    'next_version',CASE WHEN more THEN next_version ELSE NULL END,'as_of',bm.operations_utc_text(as_of),'authority',fence));
END $$;

-- Processing operations are projections of existing durable jobs; no parallel
-- queue or operation table. Exact capture context stays private in the job.
CREATE FUNCTION bm.pnc_operation_status(session_id uuid,support_id uuid,loc uuid,operation uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE ctx record; j bm.durable_jobs%ROWTYPE; c bm.pnc_candidates%ROWTYPE; result jsonb; state text;
BEGIN
  SELECT * INTO ctx FROM bm.pnc_context(session_id,support_id,loc,'view',false);
  SELECT * INTO j FROM bm.durable_jobs d WHERE d.tenant_id=ctx.tenant_id AND d.location_id=loc
    AND d.id=operation AND d.consumer='pnc-foundation-worker' AND d.job_type='internal.pnc.foundation.v1';
  IF NOT FOUND THEN RAISE EXCEPTION 'PNC unavailable' USING ERRCODE='BM404'; END IF;
  SELECT * INTO c FROM bm.pnc_candidates p WHERE p.tenant_id=j.tenant_id AND p.location_id=loc AND p.id=(j.payload->>'candidate_id')::uuid;
  IF NOT FOUND OR (c.submitted_by<>ctx.actor_id AND ctx.support_grant_id IS NULL
      AND ctx.membership_role NOT IN('primary_owner','partner','manager')) THEN
    RAISE EXCEPTION 'PNC unavailable' USING ERRCODE='BM404';
  END IF;
  state:=CASE j.status WHEN 'running' THEN 'running' WHEN 'quarantined' THEN 'failed'
    WHEN 'succeeded' THEN 'needs_attention' ELSE 'queued' END;
  IF j.status='succeeded' THEN
    SELECT effect->'result' INTO result FROM bm.consumer_effects e
      WHERE e.tenant_id=j.tenant_id AND e.consumer=j.consumer AND e.event_id=j.source_outbox_event_id;
    IF result IS NULL THEN RAISE EXCEPTION 'PNC unavailable' USING ERRCODE='BM404'; END IF;
    IF (bm.pnc_project_candidate(j.tenant_id,c.id)->>'status') IN('validated','posted') THEN state:='succeeded'; END IF;
  END IF;
  PERFORM bm.pnc_context(session_id,support_id,loc,'view',false);
  RETURN jsonb_build_object('operation_id',j.id,'state',state,'result',result,'error_code',j.last_error_code,
    'updated_at',bm.operations_utc_text(j.updated_at));
END $$;

CREATE FUNCTION bm.pnc_candidate_operation(session_id uuid,support_id uuid,loc uuid,candidate uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE ctx record; target uuid;
BEGIN
  SELECT * INTO ctx FROM bm.pnc_context(session_id,support_id,loc,'view',false);
  SELECT d.id INTO target FROM bm.durable_jobs d WHERE d.tenant_id=ctx.tenant_id AND d.location_id=loc
    AND d.consumer='pnc-foundation-worker' AND d.dedup_key='candidate:'||candidate::text||':foundation:v1';
  RETURN bm.pnc_operation_status(session_id,support_id,loc,target);
END $$;

CREATE FUNCTION bm.pnc_settle_job(job_id uuid,attempt_number integer,lease_token uuid,expected_job_version integer,outcome text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE principal text:=bm.queue_worker_principal(); j bm.durable_jobs%ROWTYPE; c bm.pnc_candidates%ROWTYPE;
  r bm.pnc_candidate_revisions%ROWTYPE; ctx record; code text; target_state text; effect jsonb; service_id uuid;
BEGIN
  -- Closed results: no provider text, model-supplied authority, amounts or errors.
  IF outcome IS NULL OR outcome NOT IN('synthetic_attention','adapter_unavailable','transient_failure') THEN
    RAISE EXCEPTION 'Invalid Foundation outcome' USING ERRCODE='22023'; END IF;
  SELECT * INTO j FROM bm.durable_jobs d WHERE d.id=job_id AND d.consumer='pnc-foundation-worker'
    AND d.job_type='internal.pnc.foundation.v1' AND d.handler_version=1 FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('status','stale'); END IF;
  -- A repeated acknowledgement can read the original receipt; it cannot execute effects.
  IF j.status='succeeded' THEN
    SELECT e.effect INTO effect FROM bm.consumer_effects e WHERE e.tenant_id=j.tenant_id AND e.consumer=j.consumer AND e.event_id=j.source_outbox_event_id;
    IF EXISTS(SELECT 1 FROM bm.job_attempts a WHERE a.tenant_id=j.tenant_id AND a.job_id=j.id
      AND a.attempt_number=pnc_settle_job.attempt_number AND a.lease_token=pnc_settle_job.lease_token
      AND a.worker_service=principal AND a.outcome='succeeded') AND outcome='synthetic_attention' THEN
      RETURN jsonb_build_object('status','succeeded','result',effect->'result','synthetic',true,'error_code',NULL);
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
    SELECT * INTO ctx FROM bm.pnc_context((j.payload->>'session_id')::uuid,(j.payload->>'support_id')::uuid,j.location_id,j.payload->>'action',true);
    IF ctx.tenant_id<>j.tenant_id OR ctx.actor_id<>c.submitted_by OR
      bm.pnc_evidence(j.tenant_id,j.location_id,j.evidence_id,j.evidence_object_version)<>c.checksum_sha256 THEN code:='AUTHORITY_UNAVAILABLE'; END IF;
  EXCEPTION WHEN SQLSTATE 'BM404' THEN code:='AUTHORITY_UNAVAILABLE'; END;
  IF outcome='transient_failure' AND code IS NULL THEN code:='HANDOFF_RETRY';
  ELSIF outcome='adapter_unavailable' AND code IS NULL THEN code:='ADAPTER_NOT_CONFIGURED'; END IF;
  IF code IS NULL THEN
    SELECT * INTO r FROM bm.pnc_candidate_revisions v WHERE v.tenant_id=c.tenant_id AND v.candidate_id=c.id ORDER BY v.version DESC LIMIT 1;
    -- The synthetic handoff cannot overwrite human resolutions or post a report.
    IF r.status='queued' THEN
      service_id:=md5('bm:pnc:service:'||principal)::uuid;
      INSERT INTO bm.pnc_candidate_revisions VALUES(c.tenant_id,c.id,r.version+1,'needs_attention',r.fields,r.field_evidence,
        r.validation_reasons,service_id,'service',NULL,'synthetic-foundation-handoff-v1',r.schema_version,j.id,NULL,clock_timestamp());
      INSERT INTO bm.audit_events(tenant_id,id,location_id,actor_id,actor_kind,service_principal,action,record_type,record_id,record_version,details)
        VALUES(c.tenant_id,gen_random_uuid(),c.location_id,NULL,'service',principal,'internal.pnc.synthetic.handoff.v1','candidate',c.id,r.version+1,
          jsonb_build_object('job_id',j.id,'synthetic',true));
      INSERT INTO bm.outbox_events(tenant_id,id,location_id,aggregate_type,aggregate_id,aggregate_version,event_type,schema_version,actor,causation_id,payload)
        VALUES(c.tenant_id,gen_random_uuid(),c.location_id,'candidate',c.id,r.version+1,'candidate.attention.v1',1,
          jsonb_build_object('id',service_id,'kind','service','support_grant_id',NULL),j.id,
          jsonb_build_object('evidence_id',c.evidence_id,'evidence_version',c.evidence_version,'candidate_id',c.id));
    END IF;
    effect:=jsonb_build_object('synthetic',true,'result',jsonb_build_object('resource_type','candidate','resource_id',c.id));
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
    PERFORM bm.pnc_context((j.payload->>'session_id')::uuid,(j.payload->>'support_id')::uuid,j.location_id,j.payload->>'action',true);
  END IF;
  RETURN jsonb_build_object('status',target_state,'result',effect->'result','synthetic',code IS NULL,'error_code',code);
END $$;

CREATE FUNCTION bm.pnc_claim_next_job(lease_duration_seconds integer)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  principal text := bm.queue_worker_principal();
  job_row bm.durable_jobs%ROWTYPE;
  lease_started_at timestamptz;
  capability uuid;
  changed_rows integer;
BEGIN
  IF lease_duration_seconds NOT BETWEEN 1 AND 3600 THEN
    RAISE EXCEPTION 'Lease duration must be between 1 and 3600 seconds'
      USING ERRCODE = '22023';
  END IF;

  SELECT job.*
    INTO job_row
    FROM bm.durable_jobs AS job
   WHERE job.consumer = 'pnc-foundation-worker' AND job.job_type='internal.pnc.foundation.v1' AND job.handler_version=1
     AND (
       (job.status IN ('pending', 'retryable') AND job.available_at <= clock_timestamp()) OR
       (job.status = 'running' AND job.lease_expires_at <= clock_timestamp())
     )
   ORDER BY job.available_at, job.created_at, job.id
   FOR UPDATE SKIP LOCKED
   LIMIT 1;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'idle');
  END IF;

  IF job_row.status = 'running' THEN
    UPDATE bm.job_attempts AS attempt
       SET outcome = 'lease_expired', completed_at = transaction_timestamp(),
           error_code = 'LEASE_EXPIRED',
           error_message = 'Worker lease expired before durable completion.'
     WHERE attempt.tenant_id = job_row.tenant_id AND attempt.job_id = job_row.id
       AND attempt.attempt_number = job_row.attempt_count
       AND attempt.lease_token = job_row.lease_token
       AND attempt.worker_service = job_row.claimed_by_service
       AND attempt.lease_expires_at = job_row.lease_expires_at
       AND attempt.outcome = 'running' AND attempt.lease_expires_at <= clock_timestamp();
    GET DIAGNOSTICS changed_rows = ROW_COUNT;
    IF changed_rows <> 1 THEN
      RAISE EXCEPTION 'Expired durable job is missing its active attempt'
        USING ERRCODE = '55000';
    END IF;

    IF job_row.attempt_count >= job_row.max_attempts THEN
      UPDATE bm.durable_jobs AS job
         SET status = 'quarantined', claimed_at = NULL, lease_expires_at = NULL,
             lease_token = NULL, claimed_by_service = NULL,
             failed_at = transaction_timestamp(), quarantined_at = transaction_timestamp(),
             last_error_code = 'LEASE_EXPIRED',
             last_error_message = 'Worker lease expired at the maximum attempt count.',
             version = job.version + 1
       WHERE job.tenant_id = job_row.tenant_id AND job.id = job_row.id
         AND job.status = 'running' AND job.version = job_row.version
         AND job.lease_token = job_row.lease_token
         AND job.lease_expires_at <= clock_timestamp();
      GET DIAGNOSTICS changed_rows = ROW_COUNT;
      IF changed_rows <> 1 THEN
        RAISE EXCEPTION 'Expired durable job changed concurrently'
          USING ERRCODE = '40001';
      END IF;
      RETURN jsonb_build_object(
        'status', 'quarantined', 'tenant_id', job_row.tenant_id,
        'job_id', job_row.id,
        'error', 'Worker lease expired at the maximum attempt count.'
      );
    END IF;

    UPDATE bm.durable_jobs AS job
       SET status = 'retryable', claimed_at = NULL, lease_expires_at = NULL,
           lease_token = NULL, claimed_by_service = NULL,
           available_at = transaction_timestamp(), failed_at = transaction_timestamp(),
           last_error_code = 'LEASE_EXPIRED',
           last_error_message = 'Worker lease expired before durable completion.',
           version = job.version + 1
     WHERE job.tenant_id = job_row.tenant_id AND job.id = job_row.id
       AND job.status = 'running' AND job.version = job_row.version
       AND job.lease_token = job_row.lease_token
       AND job.lease_expires_at <= clock_timestamp()
    RETURNING job.* INTO job_row;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Expired durable job changed concurrently'
        USING ERRCODE = '40001';
    END IF;
  END IF;

  lease_started_at := clock_timestamp();
  capability := gen_random_uuid();
  UPDATE bm.durable_jobs AS job
     SET status = 'running', attempt_count = job.attempt_count + 1,
         claimed_at = lease_started_at,
         lease_expires_at = lease_started_at + lease_duration_seconds * interval '1 second',
         lease_token = capability, claimed_by_service = principal,
         failed_at = NULL, quarantined_at = NULL,
         last_error_code = NULL, last_error_message = NULL,
         version = job.version + 1
   WHERE job.tenant_id = job_row.tenant_id AND job.id = job_row.id
     AND job.version = job_row.version AND job.status IN ('pending', 'retryable')
     AND job.available_at <= clock_timestamp()
  RETURNING job.* INTO job_row;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Durable job claim changed concurrently'
      USING ERRCODE = '40001';
  END IF;

  INSERT INTO bm.job_attempts
    (tenant_id, job_id, attempt_number, lease_token, worker_service,
     claimed_at, lease_expires_at)
  VALUES
    (job_row.tenant_id, job_row.id, job_row.attempt_count, capability,
     principal, job_row.claimed_at, job_row.lease_expires_at);

  RETURN jsonb_build_object(
    'status', 'claimed', 'tenant_id', job_row.tenant_id, 'job_id', job_row.id,
    'location_id', job_row.location_id,
    'source_outbox_event_id', job_row.source_outbox_event_id,
    'consumer', job_row.consumer, 'job_type', job_row.job_type,
    'handler_version', job_row.handler_version, 'payload', job_row.payload,
    'evidence_id', job_row.evidence_id,
    'evidence_object_version', job_row.evidence_object_version,
    'attempt_number', job_row.attempt_count, 'max_attempts', job_row.max_attempts,
    'lease_token', capability, 'worker_principal', principal,
    'job_version', job_row.version
  );
END
$$;


DO $$ DECLARE f record; BEGIN
  FOR f IN SELECT oid::regprocedure AS signature FROM pg_proc WHERE pronamespace='bm'::regnamespace AND proname LIKE 'pnc_%' LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor',f.signature);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC,bm_app,bm_worker',f.signature);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION bm.pnc_configure(uuid,uuid,uuid,integer,uuid,text,boolean,uuid,integer,text,text),
  bm.pnc_capture(uuid,uuid,uuid,uuid,integer,uuid,uuid,integer,text,text),
  bm.pnc_resolve_candidate(uuid,uuid,uuid,uuid,integer,jsonb,jsonb,text),
  bm.pnc_post_report(uuid,uuid,uuid,uuid,integer,text),
  bm.pnc_discover(uuid,uuid,uuid,text,uuid,integer,uuid,integer,timestamptz,text) TO bm_app;
CREATE OR REPLACE FUNCTION bm.create_safe_drop(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_location_id uuid,
  requested_occurred_at timestamptz,
  requested_source_utc_offset_minutes smallint,
  requested_shift_assignment_id uuid,
  requested_notes text,
  requested_evidence_ids uuid[],
  requested_category text,
  requested_currency text,
  requested_amount_minor_units text,
  requested_pnc_machine_id uuid,
  command_key text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  context record;
  operations_authority jsonb;
  permission_grant_id uuid;
  permission_grant_version integer;
  employee_location_id uuid;
  work_authority_kind text;
  work_authority_id uuid;
  work_authority_version integer;
  normalized_notes text := COALESCE(requested_notes, '');
  normalized_evidence_ids uuid[];
  amount_value bigint;
  day_row record;
  machine_row record;
  replay record;
  command_payload jsonb;
  record_id uuid := gen_random_uuid();
  revision_id uuid := gen_random_uuid();
  economic_event_id uuid := gen_random_uuid();
  command_id uuid := gen_random_uuid();
  audit_id uuid := gen_random_uuid();
  outbox_event_id uuid := gen_random_uuid();
  first_saved_at timestamptz := transaction_timestamp();
  original_author_kind text;
  original_author_id uuid;
  actor_kind text;
  retention_version integer;
  result jsonb;
BEGIN
  IF requested_occurred_at IS NULL OR requested_source_utc_offset_minutes IS NULL OR
     requested_category NOT IN ('PNC Safe','Reg Safe','Liquid Cash') OR
     requested_currency IS NULL OR requested_currency !~ '^[A-Z]{3}$' OR
     requested_amount_minor_units IS NULL OR requested_amount_minor_units !~ '^[1-9][0-9]{0,18}$' OR
     length(normalized_notes) > 4000 OR requested_evidence_ids IS NULL OR
     cardinality(requested_evidence_ids) > 20 OR
     array_position(requested_evidence_ids, NULL) IS NOT NULL OR
     (requested_category <> 'PNC Safe' AND requested_pnc_machine_id IS NOT NULL) THEN
    RAISE EXCEPTION 'invalid safe drop input' USING ERRCODE = 'BM422';
  END IF;
  BEGIN
    amount_value := requested_amount_minor_units::bigint;
  EXCEPTION WHEN numeric_value_out_of_range THEN
    RAISE EXCEPTION 'safe drop amount exceeds bigint range' USING ERRCODE = 'BM422';
  END;
  IF amount_value <= 0 THEN RAISE EXCEPTION 'safe drop amount must be positive' USING ERRCODE = 'BM422'; END IF;

  SELECT COALESCE(array_agg(evidence_id ORDER BY evidence_id), ARRAY[]::uuid[])
    INTO normalized_evidence_ids
    FROM (SELECT DISTINCT unnest(requested_evidence_ids) AS evidence_id) AS normalized;
  IF cardinality(normalized_evidence_ids) <> cardinality(requested_evidence_ids) THEN
    RAISE EXCEPTION 'safe drop evidence ids must be unique' USING ERRCODE = 'BM422';
  END IF;

  SELECT * INTO context
    FROM bm.resolve_schedule_session(requested_session_id, requested_support_grant_id);
  IF NOT FOUND THEN RAISE EXCEPTION 'operations session not authorized' USING ERRCODE = '42501'; END IF;

  operations_authority := bm.resolve_operations_authority(
    context.tenant_id, context.actor_id, context.membership_id, context.membership_role,
    context.support_grant_id, requested_location_id, 'create',
    ARRAY['operations.*']::text[], true, statement_timestamp()
  );
  IF COALESCE((operations_authority->>'allowed')::boolean, false) IS NOT TRUE THEN
    RAISE EXCEPTION 'safe drop create not authorized' USING ERRCODE = '42501';
  END IF;

  permission_grant_id := NULLIF(operations_authority->>'authorityId','')::uuid;
  permission_grant_version := NULLIF(operations_authority->>'authorityVersion','')::integer;
  employee_location_id := NULLIF(operations_authority->>'employeeLocationId','')::uuid;

  IF context.support_grant_id IS NOT NULL THEN
    original_author_kind := 'support_user';
    original_author_id := context.actor_id;
    actor_kind := 'support';
    work_authority_kind := 'support_grant';
    work_authority_id := context.support_grant_id;
    work_authority_version := permission_grant_version;
    permission_grant_id := NULL;
    permission_grant_version := NULL;
  ELSE
    IF context.membership_id IS NULL THEN
      RAISE EXCEPTION 'tenant membership required' USING ERRCODE = '42501';
    END IF;
    original_author_kind := 'tenant_membership';
    original_author_id := context.membership_id;
    actor_kind := 'user';
    work_authority_kind := 'operations_permission';
    work_authority_id := permission_grant_id;
    work_authority_version := permission_grant_version;

    IF requested_shift_assignment_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM bm.shift_assignments AS assignment
      JOIN bm.employee_location_assignments AS relationship
        ON relationship.tenant_id = assignment.tenant_id
       AND relationship.location_id = assignment.location_id
       AND relationship.id = assignment.employee_location_assignment_id
       WHERE assignment.tenant_id = context.tenant_id
         AND assignment.location_id = requested_location_id
         AND assignment.id = requested_shift_assignment_id
         AND relationship.employee_membership_id = context.membership_id
    ) THEN
      RAISE EXCEPTION 'asserted shift assignment does not match the actor'
        USING ERRCODE = 'BM422';
    END IF;
  END IF;

  command_payload := jsonb_build_object(
    'location_id', requested_location_id,
    'occurred_at', bm.operations_utc_text(requested_occurred_at),
    'source_utc_offset_minutes', requested_source_utc_offset_minutes,
    'shift_assignment_id', requested_shift_assignment_id,
    'notes', normalized_notes,
    'evidence_ids', to_jsonb(normalized_evidence_ids),
    'category', requested_category,
    'currency', requested_currency,
    'amount_minor_units', requested_amount_minor_units,
    'pnc_machine_id', requested_pnc_machine_id
  );
  SELECT * INTO replay FROM bm.reserve_operations_command(
    context.tenant_id, context.actor_id, 'operations.safe_drop.create',
    command_key, command_payload
  );
  IF replay.replayed THEN RETURN replay.stored_response; END IF;

  SELECT * INTO day_row FROM bm.operations_business_day_for_instant(
    context.tenant_id, requested_location_id, requested_occurred_at, true
  );
  IF NOT FOUND THEN RAISE EXCEPTION 'business day unavailable' USING ERRCODE = 'BM503'; END IF;
  IF requested_currency <> day_row.currency_snapshot THEN
    RAISE EXCEPTION 'safe drop currency does not match business day currency' USING ERRCODE = 'BM422';
  END IF;

  IF requested_category = 'PNC Safe' THEN
    SELECT * INTO machine_row FROM bm.pnc_single_safe(context.tenant_id,requested_location_id,requested_occurred_at);
    IF requested_pnc_machine_id IS NOT NULL AND requested_pnc_machine_id<>machine_row.id THEN
      RAISE EXCEPTION 'PNC configuration required' USING ERRCODE='BM422';
    END IF;
    requested_pnc_machine_id:=machine_row.id;
  ELSE
    SELECT NULL::uuid AS id, NULL::integer AS version, NULL::text AS label,
           NULL::text AS external_reference, NULL::timestamptz AS active_from,
           NULL::timestamptz AS active_until
      INTO machine_row;
  END IF;

  IF cardinality(normalized_evidence_ids) > 0 AND (
    SELECT count(*)
      FROM bm.evidence_objects AS evidence
      JOIN bm.evidence_object_versions AS version
        ON version.tenant_id = evidence.tenant_id
       AND version.evidence_id = evidence.id
       AND version.object_version = evidence.current_object_version
     WHERE evidence.tenant_id = context.tenant_id
       AND evidence.location_id = requested_location_id
       AND evidence.id = ANY(normalized_evidence_ids)
       AND evidence.purpose = 'entry_attachment'
       AND evidence.sensitivity = 'operational'
       AND evidence.status = 'clean'
  ) <> cardinality(normalized_evidence_ids) THEN
    RAISE EXCEPTION 'evidence is unavailable for this operation' USING ERRCODE = 'BM404';
  END IF;

  SELECT COALESCE((
    SELECT policy.version FROM bm.retention_policies AS policy
     WHERE policy.tenant_id = context.tenant_id AND policy.record_type = 'safe_drop'
  ), 1) INTO retention_version;

  INSERT INTO bm.economic_events
    (tenant_id, id, location_id, occurred_at, currency, created_at)
  VALUES
    (context.tenant_id, economic_event_id, requested_location_id,
     requested_occurred_at, requested_currency, first_saved_at);

  INSERT INTO bm.operation_records
    (tenant_id, id, location_id, kind, economic_event_id,
     original_author_kind, original_author_id, first_saved_at, source_kind,
     current_revision_id, current_version, current_state,
     retention_record_type, retention_policy_version, created_at, updated_at)
  VALUES
    (context.tenant_id, record_id, requested_location_id, 'safe_drop', economic_event_id,
     original_author_kind, original_author_id, first_saved_at, 'manual',
     revision_id, 1, 'active', 'safe_drop', retention_version,
     first_saved_at, first_saved_at);

  INSERT INTO bm.operation_record_revisions
    (tenant_id, id, location_id, operation_record_id, version,
     actor_user_id, actor_kind, support_grant_id, saved_at, state, change,
     business_day_id, occurred_at, source_utc_offset_minutes,
     employee_location_assignment_id, permission_grant_id, permission_grant_version,
     work_authority_kind, work_authority_id, work_authority_version,
     asserted_shift_assignment_id, command_id, notes)
  VALUES
    (context.tenant_id, revision_id, requested_location_id, record_id, 1,
     context.actor_id, actor_kind, context.support_grant_id, first_saved_at,
     'active', 'created', day_row.id, requested_occurred_at,
     requested_source_utc_offset_minutes, employee_location_id,
     permission_grant_id, permission_grant_version,
     work_authority_kind, work_authority_id, work_authority_version,
     requested_shift_assignment_id, command_id, normalized_notes);

  INSERT INTO bm.safe_drop_revisions
    (tenant_id, operation_revision_id, operation_record_id, location_id,
     business_day_id, category, amount_minor_units, currency, occurred_at,
     pnc_machine_id, pnc_machine_version, pnc_machine_label_snapshot,
     pnc_machine_external_reference_snapshot, pnc_machine_active_from_snapshot,
     pnc_machine_active_until_snapshot)
  VALUES
    (context.tenant_id, revision_id, record_id, requested_location_id,
     day_row.id, requested_category, amount_value, requested_currency,
     requested_occurred_at, machine_row.id, machine_row.version, machine_row.label,
     machine_row.external_reference, machine_row.active_from, machine_row.active_until);

  INSERT INTO bm.operation_revision_evidence
    (tenant_id, location_id, operation_revision_id, evidence_id, evidence_object_version)
  SELECT context.tenant_id, requested_location_id, revision_id,
         evidence.id, evidence.current_object_version
    FROM bm.evidence_objects AS evidence
   WHERE evidence.tenant_id = context.tenant_id
     AND evidence.id = ANY(normalized_evidence_ids)
   ORDER BY evidence.id;

  INSERT INTO bm.audit_events
    (tenant_id, id, location_id, actor_id, actor_kind, support_grant_id,
     action, record_type, record_id, record_version, details)
  VALUES
    (context.tenant_id, audit_id, requested_location_id, context.actor_id,
     actor_kind, context.support_grant_id, 'operations.safe_drop.created',
     'safe_drop', record_id, 1,
     jsonb_build_object(
       'actual_actor_id', context.actor_id,
       'actor_kind', actor_kind,
       'support_grant_id', context.support_grant_id,
       'original_author_kind', original_author_kind,
       'original_author_id', original_author_id,
       'tenant_id', context.tenant_id,
       'location_id', requested_location_id,
       'record_id', record_id,
       'revision_id', revision_id,
       'version', 1,
       'category', requested_category,
       'amount_minor_units', requested_amount_minor_units,
       'currency', requested_currency,
       'pnc_machine_id', requested_pnc_machine_id,
       'employee_location_id', employee_location_id,
       'permission_grant_id', permission_grant_id,
       'permission_grant_version', permission_grant_version,
       'work_authority_kind', work_authority_kind,
       'work_authority_id', work_authority_id,
       'work_authority_version', work_authority_version,
       'shift_assignment_id', requested_shift_assignment_id,
       'occurred_at', bm.operations_utc_text(requested_occurred_at),
       'source_utc_offset_minutes', requested_source_utc_offset_minutes,
       'business_date', to_char(day_row.business_date, 'YYYY-MM-DD'),
       'command_id', command_id,
       'idempotency_key_hash', encode(sha256(convert_to(command_key, 'UTF8')), 'hex'),
       'notes', normalized_notes,
       'evidence_ids', to_jsonb(normalized_evidence_ids)
     ));

  INSERT INTO bm.outbox_events
    (tenant_id, id, location_id, aggregate_type, aggregate_id,
     aggregate_version, event_type, schema_version, actor, causation_id,
     payload, occurred_at)
  VALUES
    (context.tenant_id, outbox_event_id, requested_location_id, 'safe_drop',
     record_id, 1, 'operation.changed.v1', 1,
      jsonb_build_object(
        'id', context.actor_id,
        'kind', actor_kind,
        'support_grant_id', context.support_grant_id
      ),
      command_id,
      jsonb_build_object(
       'record_id', record_id,
       'record_kind', 'safe_drop',
       'previous_version', NULL,
       'new_version', 1,
       'affected_periods', jsonb_build_array(jsonb_build_object(
         'location_id', requested_location_id,
         'business_date', to_char(day_row.business_date, 'YYYY-MM-DD'),
         'pnc_window_id', NULL,
         'pnc_machine_ids', CASE WHEN requested_pnc_machine_id IS NULL
           THEN '[]'::jsonb ELSE jsonb_build_array(requested_pnc_machine_id) END
       )),
       'change', 'created'
     ), first_saved_at);

  result := bm.project_safe_drop_revision(context.tenant_id, record_id, revision_id) ||
    jsonb_build_object('auditId', audit_id, 'outboxEventId', outbox_event_id,
                       'commandId', command_id);
  PERFORM bm.complete_operations_command(
    context.tenant_id, context.actor_id, 'operations.safe_drop.create',
    command_key, result
  );
  RETURN result;
END
$$;


CREATE OR REPLACE FUNCTION bm.correct_safe_drop(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_location_id uuid,
  requested_record_id uuid,
  expected_version integer,
  expected_revision_id uuid,
  requested_occurred_at timestamptz,
  requested_source_utc_offset_minutes smallint,
  requested_notes text,
  requested_evidence_ids uuid[],
  requested_category text,
  requested_currency text,
  requested_amount_minor_units text,
  requested_pnc_machine_id uuid,
  command_key text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  context record; current_row record; authority jsonb; day_row record; machine_row record;
  replay record; command_payload jsonb; normalized_evidence_ids uuid[];
  normalized_notes text := COALESCE(requested_notes,''); amount_value bigint;
  revision_id uuid := gen_random_uuid(); command_id uuid := gen_random_uuid();
  audit_id uuid := gen_random_uuid(); outbox_event_id uuid := gen_random_uuid();
  resolved_actor_kind text; permission_grant_id uuid; permission_grant_version integer;
  employee_location_id uuid; work_authority_kind text; work_authority_id uuid;
  work_authority_version integer; violated_constraint text; prior_day date;
  prior_machine_id uuid; projected jsonb; revision_json jsonb;
BEGIN
  IF (expected_version IS NULL) = (expected_revision_id IS NULL) OR
     requested_occurred_at IS NULL OR requested_source_utc_offset_minutes IS NULL OR
     requested_category NOT IN ('PNC Safe','Reg Safe','Liquid Cash') OR
     requested_currency IS NULL OR requested_currency !~ '^[A-Z]{3}$' OR
     requested_amount_minor_units IS NULL OR requested_amount_minor_units !~ '^[1-9][0-9]{0,18}$' OR
     length(normalized_notes)>4000 OR requested_evidence_ids IS NULL OR
     cardinality(requested_evidence_ids)>20 OR array_position(requested_evidence_ids,NULL) IS NOT NULL OR
     (requested_category<>'PNC Safe' AND requested_pnc_machine_id IS NOT NULL) THEN
    RAISE EXCEPTION 'invalid safe drop correction input' USING ERRCODE='BM422';
  END IF;
  BEGIN amount_value := requested_amount_minor_units::bigint;
  EXCEPTION WHEN numeric_value_out_of_range THEN
    RAISE EXCEPTION 'safe drop amount exceeds bigint range' USING ERRCODE='BM422';
  END;
  IF amount_value<=0 THEN RAISE EXCEPTION 'safe drop amount must be positive' USING ERRCODE='BM422'; END IF;
  SELECT COALESCE(array_agg(evidence_id ORDER BY evidence_id),ARRAY[]::uuid[])
    INTO normalized_evidence_ids
    FROM (SELECT DISTINCT unnest(requested_evidence_ids) AS evidence_id) AS normalized;
  IF cardinality(normalized_evidence_ids)<>cardinality(requested_evidence_ids) THEN
    RAISE EXCEPTION 'safe drop evidence ids must be unique' USING ERRCODE='BM422';
  END IF;

  SELECT * INTO context FROM bm.resolve_schedule_session(
    requested_session_id,requested_support_grant_id
  );
  IF NOT FOUND OR NOT bm.location_active_at(
       context.tenant_id,requested_location_id,statement_timestamp()
     ) THEN
    RAISE EXCEPTION 'safe drop correction not authorized' USING ERRCODE='42501';
  END IF;
  SELECT record.*,revision.business_day_id AS current_business_day_id,
         revision.occurred_at AS current_occurred_at,
         revision.asserted_shift_assignment_id,
         safe_drop.pnc_machine_id AS current_pnc_machine_id
    INTO current_row
    FROM bm.operation_records AS record
    JOIN bm.operation_record_revisions AS revision
      ON revision.tenant_id=record.tenant_id AND revision.id=record.current_revision_id
     AND revision.operation_record_id=record.id
    JOIN bm.safe_drop_revisions AS safe_drop
      ON safe_drop.tenant_id=revision.tenant_id AND safe_drop.operation_revision_id=revision.id
   WHERE record.tenant_id=context.tenant_id AND record.location_id=requested_location_id
     AND record.id=requested_record_id AND record.kind='safe_drop'
   FOR UPDATE OF record;
  IF NOT FOUND THEN RAISE EXCEPTION 'safe drop correction not authorized' USING ERRCODE='42501'; END IF;
  authority := bm.safe_drop_mutation_authority(
    context.tenant_id,context.actor_id,context.membership_id,context.membership_role,
    context.support_grant_id,requested_location_id,current_row.original_author_kind,
    current_row.original_author_id,current_row.first_saved_at,'edit',statement_timestamp()
  );
  IF COALESCE((authority->>'allowed')::boolean,false) IS NOT TRUE THEN
    RAISE EXCEPTION 'safe drop correction not authorized' USING ERRCODE='42501';
  END IF;

  command_payload := jsonb_build_object(
    'record_id',requested_record_id,'expected_version',expected_version,
    'expected_revision_id',expected_revision_id,
    'occurred_at',bm.operations_utc_text(requested_occurred_at),
    'source_utc_offset_minutes',requested_source_utc_offset_minutes,
    'notes',normalized_notes,'evidence_ids',to_jsonb(normalized_evidence_ids),
    'category',requested_category,'currency',requested_currency,
    'amount_minor_units',requested_amount_minor_units,'pnc_machine_id',requested_pnc_machine_id
  );
  SELECT * INTO replay FROM bm.reserve_operations_command(
    context.tenant_id,context.actor_id,'operations.safe_drop.correct',command_key,command_payload
  );
  IF replay.replayed THEN
    projected := bm.project_safe_drop_revision(
      context.tenant_id,requested_record_id,(replay.stored_response->>'revisionId')::uuid
    );
    revision_json := bm.safe_drop_mutation_revision(
      context.tenant_id,requested_record_id,(replay.stored_response->>'revisionId')::uuid
    );
    IF projected IS NULL OR revision_json IS NULL THEN
      RAISE EXCEPTION 'safe drop correction not authorized' USING ERRCODE='42501';
    END IF;
    RETURN jsonb_build_object('safeDrop',projected,'revision',revision_json);
  END IF;
  IF current_row.current_state<>'active' OR
     (expected_version IS NOT NULL AND current_row.current_version<>expected_version) OR
     (expected_revision_id IS NOT NULL AND current_row.current_revision_id<>expected_revision_id) THEN
    RAISE EXCEPTION 'safe drop current head conflict'
      USING ERRCODE='BM409',CONSTRAINT='safe_drop_current_head_state_conflict';
  END IF;

  SELECT * INTO day_row FROM bm.operations_business_day_for_instant(
    context.tenant_id,requested_location_id,requested_occurred_at,true
  );
  IF NOT FOUND THEN RAISE EXCEPTION 'business day unavailable' USING ERRCODE='BM503'; END IF;
  IF requested_currency<>day_row.currency_snapshot THEN
    RAISE EXCEPTION 'safe drop currency does not match business day currency' USING ERRCODE='BM422';
  END IF;
  IF requested_category='PNC Safe' THEN
    -- An unchanged historical occurrence retains its original safe, even if new
    -- configuration is now ambiguous. Category/time changes resolve afresh.
    IF current_row.current_pnc_machine_id IS NOT NULL AND requested_occurred_at=current_row.current_occurred_at THEN
      IF requested_pnc_machine_id IS NOT NULL AND requested_pnc_machine_id<>current_row.current_pnc_machine_id THEN
        RAISE EXCEPTION 'PNC attribution conflict' USING ERRCODE='BM422';
      END IF;
      requested_pnc_machine_id:=current_row.current_pnc_machine_id;
      SELECT machine.id,machine.version,machine.label,machine.external_reference,machine.active_from,machine.active_until
        INTO machine_row FROM bm.pnc_machines machine WHERE machine.tenant_id=context.tenant_id
        AND machine.location_id=requested_location_id AND machine.id=requested_pnc_machine_id;
    ELSE
      SELECT * INTO machine_row FROM bm.pnc_single_safe(context.tenant_id,requested_location_id,requested_occurred_at);
      IF requested_pnc_machine_id IS NOT NULL AND requested_pnc_machine_id<>machine_row.id THEN
        RAISE EXCEPTION 'PNC configuration required' USING ERRCODE='BM422';
      END IF;
      requested_pnc_machine_id:=machine_row.id;
    END IF;
  ELSE
    SELECT NULL::uuid AS id,NULL::integer AS version,NULL::text AS label,
           NULL::text AS external_reference,NULL::timestamptz AS active_from,
           NULL::timestamptz AS active_until
      INTO machine_row;
  END IF;
  IF cardinality(normalized_evidence_ids)>0 AND (
    SELECT count(*) FROM bm.evidence_objects AS evidence
    JOIN bm.evidence_object_versions AS version
      ON version.tenant_id=evidence.tenant_id AND version.evidence_id=evidence.id
     AND version.object_version=evidence.current_object_version
    WHERE evidence.tenant_id=context.tenant_id AND evidence.location_id=requested_location_id
      AND evidence.id=ANY(normalized_evidence_ids) AND evidence.purpose='entry_attachment'
      AND evidence.sensitivity='operational' AND evidence.status='clean'
  )<>cardinality(normalized_evidence_ids) THEN
    RAISE EXCEPTION 'evidence is unavailable for this operation' USING ERRCODE='BM404';
  END IF;

  resolved_actor_kind := CASE WHEN context.support_grant_id IS NULL THEN 'user' ELSE 'support' END;
  permission_grant_id := NULLIF(authority->>'authorityId','')::uuid;
  permission_grant_version := NULLIF(authority->>'authorityVersion','')::integer;
  employee_location_id := NULLIF(authority->>'employeeLocationId','')::uuid;
  work_authority_kind := CASE WHEN context.support_grant_id IS NULL THEN 'operations_permission' ELSE 'support_grant' END;
  work_authority_id := COALESCE(context.support_grant_id,permission_grant_id);
  work_authority_version := COALESCE(permission_grant_version,1);
  IF context.support_grant_id IS NOT NULL THEN permission_grant_id:=NULL; permission_grant_version:=NULL; END IF;

  BEGIN
    INSERT INTO bm.operation_record_revisions
      (tenant_id,id,location_id,operation_record_id,version,predecessor_revision_id,
       actor_user_id,actor_kind,support_grant_id,saved_at,state,change,business_day_id,
       occurred_at,source_utc_offset_minutes,employee_location_assignment_id,
       permission_grant_id,permission_grant_version,work_authority_kind,work_authority_id,
       work_authority_version,asserted_shift_assignment_id,command_id,notes)
    VALUES
      (context.tenant_id,revision_id,requested_location_id,requested_record_id,
       current_row.current_version+1,current_row.current_revision_id,context.actor_id,
       resolved_actor_kind,context.support_grant_id,transaction_timestamp(),'active','corrected',
       day_row.id,requested_occurred_at,requested_source_utc_offset_minutes,
       employee_location_id,permission_grant_id,permission_grant_version,
       work_authority_kind,work_authority_id,work_authority_version,
       current_row.asserted_shift_assignment_id,command_id,normalized_notes);
    INSERT INTO bm.safe_drop_revisions
      (tenant_id,operation_revision_id,operation_record_id,location_id,business_day_id,
       category,amount_minor_units,currency,occurred_at,pnc_machine_id,pnc_machine_version,
       pnc_machine_label_snapshot,pnc_machine_external_reference_snapshot,
       pnc_machine_active_from_snapshot,pnc_machine_active_until_snapshot)
    VALUES
      (context.tenant_id,revision_id,requested_record_id,requested_location_id,day_row.id,
       requested_category,amount_value,requested_currency,requested_occurred_at,
       machine_row.id,machine_row.version,machine_row.label,machine_row.external_reference,
       machine_row.active_from,machine_row.active_until);
  EXCEPTION WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS violated_constraint=CONSTRAINT_NAME;
    IF violated_constraint='operation_record_revisions_tenant_id_operation_record_id_version_key' THEN
      RAISE EXCEPTION 'safe drop current head conflict'
        USING ERRCODE='BM409',CONSTRAINT='safe_drop_current_head_state_conflict';
    END IF;
    RAISE;
  END;
  INSERT INTO bm.operation_revision_evidence
    (tenant_id,location_id,operation_revision_id,evidence_id,evidence_object_version)
  SELECT context.tenant_id,requested_location_id,revision_id,evidence.id,
         evidence.current_object_version
    FROM bm.evidence_objects AS evidence
   WHERE evidence.tenant_id=context.tenant_id AND evidence.id=ANY(normalized_evidence_ids)
   ORDER BY evidence.id;
  UPDATE bm.operation_records SET current_revision_id=revision_id,
         current_version=current_version+1,current_state='active',updated_at=transaction_timestamp()
   WHERE tenant_id=context.tenant_id AND id=requested_record_id
     AND current_revision_id=current_row.current_revision_id
     AND current_version=current_row.current_version AND current_state='active';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'safe drop current head conflict'
      USING ERRCODE='BM409',CONSTRAINT='safe_drop_current_head_state_conflict';
  END IF;
  SELECT business_date INTO prior_day FROM bm.business_days
   WHERE tenant_id=context.tenant_id AND id=current_row.current_business_day_id;
  prior_machine_id := current_row.current_pnc_machine_id;
  INSERT INTO bm.audit_events
    (tenant_id,id,location_id,actor_id,actor_kind,support_grant_id,action,record_type,
     record_id,record_version,details)
  VALUES
    (context.tenant_id,audit_id,requested_location_id,context.actor_id,resolved_actor_kind,
     context.support_grant_id,'operations.safe_drop.corrected','safe_drop',requested_record_id,
     current_row.current_version+1,jsonb_build_object(
       'actual_actor_id',context.actor_id,'actor_kind',resolved_actor_kind,
       'support_grant_id',context.support_grant_id,'tenant_id',context.tenant_id,
       'location_id',requested_location_id,'record_id',requested_record_id,
       'revision_id',revision_id,'previous_revision_id',current_row.current_revision_id,
       'previous_version',current_row.current_version,'new_version',current_row.current_version+1,
       'command_id',command_id,
       'idempotency_key_hash',encode(sha256(convert_to(command_key,'UTF8')),'hex')));
  INSERT INTO bm.outbox_events
    (tenant_id,id,location_id,aggregate_type,aggregate_id,aggregate_version,event_type,
     schema_version,actor,causation_id,payload,occurred_at)
  VALUES
    (context.tenant_id,outbox_event_id,requested_location_id,'safe_drop',requested_record_id,
     current_row.current_version+1,'operation.changed.v1',1,
     jsonb_build_object('id',context.actor_id,'kind',resolved_actor_kind,
                        'support_grant_id',context.support_grant_id),command_id,
     jsonb_build_object('record_id',requested_record_id,'record_kind','safe_drop',
       'previous_version',current_row.current_version,'new_version',current_row.current_version+1,
       'affected_periods',jsonb_build_array(
         jsonb_build_object('location_id',requested_location_id,
           'business_date',to_char(prior_day,'YYYY-MM-DD'),'pnc_window_id',NULL,
           'pnc_machine_ids',CASE WHEN prior_machine_id IS NULL THEN '[]'::jsonb ELSE jsonb_build_array(prior_machine_id) END),
         jsonb_build_object('location_id',requested_location_id,
           'business_date',to_char(day_row.business_date,'YYYY-MM-DD'),'pnc_window_id',NULL,
           'pnc_machine_ids',CASE WHEN requested_pnc_machine_id IS NULL THEN '[]'::jsonb ELSE jsonb_build_array(requested_pnc_machine_id) END)),
       'change','corrected'),transaction_timestamp());
  PERFORM bm.complete_operations_command(
    context.tenant_id,context.actor_id,'operations.safe_drop.correct',command_key,
    jsonb_build_object('recordId',requested_record_id,'revisionId',revision_id,
      'auditId',audit_id,'outboxEventId',outbox_event_id,'commandId',command_id)
  );
  projected := bm.project_safe_drop_revision(context.tenant_id,requested_record_id,revision_id);
  revision_json := bm.safe_drop_mutation_revision(context.tenant_id,requested_record_id,revision_id);
  RETURN jsonb_build_object('safeDrop',projected,'revision',revision_json);
END
$$;


GRANT EXECUTE ON FUNCTION bm.pnc_operation_status(uuid,uuid,uuid,uuid),bm.pnc_candidate_operation(uuid,uuid,uuid,uuid) TO bm_app;
GRANT EXECUTE ON FUNCTION bm.pnc_claim_next_job(integer),bm.pnc_settle_job(uuid,integer,uuid,integer,text) TO bm_worker;
REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
