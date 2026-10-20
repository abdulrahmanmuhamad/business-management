-- BM-019. Reconciliation is a comparison, never an economic mutation.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE TABLE bm.pnc_comparison_epochs (
 tenant_id uuid NOT NULL, location_id uuid NOT NULL, version bigint NOT NULL DEFAULT 1,
 PRIMARY KEY(tenant_id,location_id), FOREIGN KEY(tenant_id,location_id) REFERENCES bm.locations(tenant_id,id)
);
CREATE TABLE bm.pnc_comparison_requests (
 tenant_id uuid NOT NULL, id uuid NOT NULL, location_id uuid NOT NULL, window_id uuid NOT NULL,
 actor_id uuid NOT NULL REFERENCES bm_auth.users(id), membership_id uuid, support_grant_id uuid,
 originating_session_id uuid NOT NULL, input_epoch bigint NOT NULL, command jsonb NOT NULL,
 inputs jsonb NOT NULL, accepted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id,id), FOREIGN KEY(tenant_id,location_id,window_id) REFERENCES bm.pnc_windows(tenant_id,location_id,id)
);
CREATE TABLE bm.pnc_comparison_runs (
 tenant_id uuid NOT NULL, id uuid NOT NULL, location_id uuid NOT NULL, window_id uuid NOT NULL,
 request_id uuid NOT NULL, version integer NOT NULL CHECK(version>0), supersedes_id uuid,
 result jsonb NOT NULL, completed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id,id), UNIQUE(tenant_id,window_id,version), UNIQUE(tenant_id,request_id),
 FOREIGN KEY(tenant_id,request_id) REFERENCES bm.pnc_comparison_requests(tenant_id,id),
 FOREIGN KEY(tenant_id,location_id,window_id) REFERENCES bm.pnc_windows(tenant_id,location_id,id),
 FOREIGN KEY(tenant_id,supersedes_id) REFERENCES bm.pnc_comparison_runs(tenant_id,id)
);
CREATE TABLE bm.pnc_comparison_heads (
 tenant_id uuid NOT NULL, window_id uuid NOT NULL, run_id uuid NOT NULL,
 PRIMARY KEY(tenant_id,window_id), FOREIGN KEY(tenant_id,window_id) REFERENCES bm.pnc_windows(tenant_id,id),
 FOREIGN KEY(tenant_id,run_id) REFERENCES bm.pnc_comparison_runs(tenant_id,id)
);
CREATE INDEX pnc_comparison_history ON bm.pnc_comparison_runs(tenant_id,window_id,version) INCLUDE(id,completed_at);
CREATE INDEX pnc_windows_discovery ON bm.pnc_windows(tenant_id,location_id,id);
CREATE INDEX pnc_drop_interval ON bm.safe_drop_revisions(tenant_id,location_id,pnc_machine_id,occurred_at,operation_revision_id)
 INCLUDE(operation_record_id,amount_minor_units,currency) WHERE category='PNC Safe';
DO $$ DECLARE t text; BEGIN
 FOREACH t IN ARRAY ARRAY['pnc_comparison_epochs','pnc_comparison_requests','pnc_comparison_runs','pnc_comparison_heads'] LOOP
  EXECUTE format('ALTER TABLE bm.%I ENABLE ROW LEVEL SECURITY',t);
  EXECUTE format('ALTER TABLE bm.%I FORCE ROW LEVEL SECURITY',t);
  EXECUTE format('CREATE POLICY pnc_executor ON bm.%I TO bm_queue_executor USING(true) WITH CHECK(true)',t);
  EXECUTE format('REVOKE ALL ON bm.%I FROM PUBLIC,bm_app,bm_worker',t);
  EXECUTE format('GRANT SELECT,INSERT ON bm.%I TO bm_queue_executor',t);
  IF t IN('pnc_comparison_requests','pnc_comparison_runs') THEN
   EXECUTE format('CREATE TRIGGER immutable BEFORE UPDATE OR DELETE ON bm.%I FOR EACH ROW EXECUTE FUNCTION bm.pnc_immutable()',t);
  ELSE EXECUTE format('GRANT UPDATE ON bm.%I TO bm_queue_executor',t); END IF;
 END LOOP;
END $$;

-- Every relevant write fences publication in the SAME transaction. Conservative
-- location invalidation deliberately includes date-only corrections, never changes
-- interval membership, and also covers both sides of a moved occurrence.
CREATE FUNCTION bm.pnc_comparison_invalidate() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE tenant uuid; loc uuid;
BEGIN
 IF TG_TABLE_NAME='locations' THEN
  IF TG_OP='UPDATE' AND (NEW.timezone,NEW.currency,NEW.version) IS NOT DISTINCT FROM
    (OLD.timezone,OLD.currency,OLD.version) THEN RETURN NEW; END IF;
  tenant:=NEW.tenant_id; loc:=NEW.id;
 ELSIF TG_TABLE_NAME='pnc_report_heads' THEN
  tenant:=NEW.tenant_id;
  SELECT w.location_id INTO loc FROM bm.pnc_windows w WHERE w.tenant_id=tenant AND w.id=NEW.window_id;
 ELSE
  IF TG_OP='DELETE' THEN tenant:=OLD.tenant_id; loc:=OLD.location_id;
  ELSE tenant:=NEW.tenant_id; loc:=NEW.location_id; END IF;
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('pnc:'||loc::text,0));
 INSERT INTO bm.pnc_comparison_epochs VALUES(tenant,loc,1)
  ON CONFLICT(tenant_id,location_id) DO UPDATE SET version=bm.pnc_comparison_epochs.version+1;
 IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
END $$;
CREATE TRIGGER pnc_comparison_invalidate AFTER INSERT OR UPDATE ON bm.operation_records
 FOR EACH ROW WHEN (NEW.kind='safe_drop') EXECUTE FUNCTION bm.pnc_comparison_invalidate();
CREATE TRIGGER pnc_comparison_invalidate AFTER INSERT OR UPDATE ON bm.pnc_report_heads FOR EACH ROW EXECUTE FUNCTION bm.pnc_comparison_invalidate();
CREATE TRIGGER pnc_comparison_invalidate AFTER INSERT ON bm.pnc_source_revisions FOR EACH ROW EXECUTE FUNCTION bm.pnc_comparison_invalidate();
CREATE TRIGGER pnc_comparison_invalidate AFTER INSERT OR UPDATE OR DELETE ON bm.location_pnc_reporting_policies FOR EACH ROW EXECUTE FUNCTION bm.pnc_comparison_invalidate();
CREATE TRIGGER pnc_comparison_invalidate AFTER INSERT OR UPDATE OR DELETE ON bm.pnc_machines FOR EACH ROW EXECUTE FUNCTION bm.pnc_comparison_invalidate();
CREATE TRIGGER pnc_comparison_invalidate AFTER UPDATE ON bm.locations FOR EACH ROW EXECUTE FUNCTION bm.pnc_comparison_invalidate();

CREATE FUNCTION bm.pnc_comparison_window(tenant uuid,loc uuid,win uuid) RETURNS jsonb
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT jsonb_build_object('id',w.id,'location_id',w.location_id,'timezone',w.timezone,
 'local_start_date',w.local_start_date,'local_end_date',w.local_start_date+1,
 'starts_at',bm.operations_utc_text(w.starts_at),'ends_at',bm.operations_utc_text(w.ends_at),
 'cutoff_local_time',to_char(w.cutoff_local_time,'HH24:MI'),'config_version_id',bm.operations_deterministic_uuid('pnc-window-config',
 jsonb_build_array(w.id,w.source_version,w.policy_effective_from,w.policy_version,w.timezone,w.cutoff_local_time,w.currency)::text),
 'applicable_machine_ids',jsonb_build_array(w.machine_id),'tolerance',jsonb_build_object('currency',w.currency,'minor_units','0'))
 FROM bm.pnc_windows w WHERE w.tenant_id=tenant AND w.location_id=loc AND w.id=win
$$;

CREATE FUNCTION bm.pnc_comparison_inputs(tenant uuid,loc uuid,win uuid,command jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE w bm.pnc_windows%ROWTYPE; report jsonb; drops jsonb; total numeric; compatible boolean; config_ok boolean;
BEGIN
 SELECT * INTO STRICT w FROM bm.pnc_windows p WHERE p.tenant_id=tenant AND p.location_id=loc AND p.id=win;
 SELECT COALESCE(jsonb_agg(jsonb_build_object('id',s.operation_revision_id,'record_id',s.operation_record_id,
 'version',h.current_version,'pnc_machine_id',s.pnc_machine_id,'machine_version',s.pnc_machine_version,
 'amount',s.amount_minor_units::text,'currency',s.currency,'occurred_at',bm.operations_utc_text(s.occurred_at)) ORDER BY s.operation_revision_id),'[]'::jsonb),
 COALESCE(sum(s.amount_minor_units),0),COALESCE(bool_and(s.currency=w.currency),true)
 INTO drops,total,compatible FROM bm.safe_drop_revisions s JOIN bm.operation_records h
 ON h.tenant_id=s.tenant_id AND h.id=s.operation_record_id AND h.current_revision_id=s.operation_revision_id AND h.current_state='active'
 WHERE s.tenant_id=tenant AND s.location_id=loc AND s.category='PNC Safe' AND s.pnc_machine_id=w.machine_id
 AND w.starts_at<=s.occurred_at AND s.occurred_at<w.ends_at;
 SELECT bm.pnc_project_report(tenant,r.id) INTO report FROM bm.pnc_report_heads h JOIN bm.pnc_reports r
 ON r.tenant_id=h.tenant_id AND r.id=h.report_id
 WHERE h.tenant_id=tenant AND h.window_id=win AND r.location_id=loc
 AND r.id=(command->'reports'->0->>'report_id')::uuid AND r.version=(command->'reports'->0->>'expected_report_version')::integer;
 IF report IS NULL THEN RAISE EXCEPTION 'PNC report changed' USING ERRCODE='BM409'; END IF;
 SELECT EXISTS(SELECT 1 FROM bm.locations l JOIN bm.location_pnc_reporting_policies p ON p.tenant_id=l.tenant_id AND p.location_id=l.id
 WHERE l.tenant_id=tenant AND l.id=loc AND l.timezone=w.timezone AND l.currency=w.currency
 AND p.effective_from=(SELECT max(q.effective_from) FROM bm.location_pnc_reporting_policies q WHERE q.tenant_id=tenant AND q.location_id=loc AND q.effective_from<=w.local_start_date)
 AND p.version=w.policy_version AND p.effective_from=w.policy_effective_from AND p.cutoff_local_time=w.cutoff_local_time
 AND bm.operations_resolve_local(w.local_start_date,p.cutoff_local_time,l.timezone)=w.starts_at
 AND bm.operations_resolve_local(w.local_start_date+1,p.cutoff_local_time,l.timezone)=w.ends_at)
 AND EXISTS(SELECT 1 FROM bm.pnc_source_revisions s JOIN bm.pnc_machines m ON m.tenant_id=s.tenant_id AND m.id=s.machine_id
 WHERE s.tenant_id=tenant AND s.location_id=loc AND s.version=w.source_version
 AND s.version=(SELECT max(x.version) FROM bm.pnc_source_revisions x WHERE x.tenant_id=tenant AND x.location_id=loc)
 AND s.machine_id=w.machine_id AND s.machine_version=m.version AND m.location_id=loc AND m.active_from<=w.starts_at
 AND (m.active_until IS NULL OR w.ends_at<=m.active_until))
 AND NOT EXISTS(SELECT 1 FROM bm.pnc_machines m WHERE m.tenant_id=tenant AND m.location_id=loc AND m.id<>w.machine_id
 AND m.active_from<w.ends_at AND (m.active_until IS NULL OR w.starts_at<m.active_until)) INTO config_ok;
 RETURN jsonb_build_object('window',bm.pnc_comparison_window(tenant,loc,win),'source_version',w.source_version,
 'policy_version',w.policy_version,'machine_id',w.machine_id,'drops',drops,'report',report,
 'recorded_total',CASE WHEN compatible THEN jsonb_build_object('currency',w.currency,'minor_units',total::text) ELSE NULL END,
 'valid',COALESCE(compatible AND config_ok AND report->'machine_total'->>'currency'=w.currency
 AND (report->>'source_starts_at')::timestamptz=w.starts_at AND (report->>'source_ends_at')::timestamptz=w.ends_at
 AND report->'coverage'->>'mode'='ONE_MACHINE' AND report->'coverage'->'machine_ids'=jsonb_build_array(w.machine_id)
 AND EXISTS(SELECT 1 FROM bm.pnc_reports p JOIN bm.pnc_candidate_revisions r ON r.tenant_id=p.tenant_id AND r.candidate_id=p.candidate_id AND r.version=p.candidate_version
  WHERE p.tenant_id=tenant AND p.id=(report->>'id')::uuid AND r.status='validated' AND cardinality(r.validation_reasons)=0
   AND r.fields->'coverage_evidence'->>'claim'='ONE_MACHINE'),false));
END $$;

CREATE FUNCTION bm.pnc_comparison_enqueue(session_id uuid,support_id uuid,loc uuid,win uuid,command jsonb,command_key text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE ctx record; replay record; window_json jsonb; inputs jsonb; target uuid:=gen_random_uuid(); event_id uuid; epoch bigint; result jsonb;
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended('pnc:'||loc::text,0));
 SELECT * INTO ctx FROM bm.pnc_context(session_id,support_id,loc,'approve',true);
 window_json:=bm.pnc_comparison_window(ctx.tenant_id,loc,win);
 IF window_json IS NULL THEN RAISE EXCEPTION 'PNC unavailable' USING ERRCODE='BM404'; END IF;
 IF command IS NULL OR jsonb_typeof(command)<>'object' OR command-ARRAY['scope','machine_id','reports','expected_window_config_version_id']<>'{}'::jsonb
 OR NOT command ?& ARRAY['scope','machine_id','reports','expected_window_config_version_id']
 OR NOT COALESCE(command->>'scope' IN('ONE_MACHINE','ALL_APPLICABLE'),false) OR jsonb_typeof(command->'reports')<>'array' OR jsonb_array_length(command->'reports')<>1
 OR (command->'reports'->0)-ARRAY['report_id','expected_report_version']<>'{}'::jsonb
 OR NOT (command->'reports'->0) ?& ARRAY['report_id','expected_report_version']
 OR NOT COALESCE(command->'reports'->0->>'report_id' ~ '^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$',false)
 OR NOT COALESCE(command->'reports'->0->>'expected_report_version' ~ '^[1-9][0-9]{0,8}$',false)
 OR jsonb_typeof(command->'reports'->0->'expected_report_version')<>'number'
 OR NOT COALESCE(command->>'expected_window_config_version_id'=window_json->>'config_version_id',false)
 OR command->>'scope'='ONE_MACHINE' AND NOT COALESCE(command->>'machine_id'=window_json->'applicable_machine_ids'->>0,false)
 OR command->>'scope'='ALL_APPLICABLE' AND command->'machine_id'<>'null'::jsonb THEN
 RAISE EXCEPTION 'Invalid PNC comparison' USING ERRCODE='BM422'; END IF;
 SELECT * INTO replay FROM bm.reserve_operations_command(ctx.tenant_id,ctx.actor_id,'pnc.reconcile',command_key,jsonb_build_object('location',loc,'window',win,'command',command));
 IF replay.replayed THEN PERFORM bm.pnc_context(session_id,support_id,loc,'approve',true); RETURN replay.stored_response; END IF;
 inputs:=bm.pnc_comparison_inputs(ctx.tenant_id,loc,win,command);
 SELECT COALESCE((SELECT version FROM bm.pnc_comparison_epochs WHERE tenant_id=ctx.tenant_id AND location_id=loc),0) INTO epoch;
 INSERT INTO bm.pnc_comparison_requests VALUES(ctx.tenant_id,target,loc,win,ctx.actor_id,ctx.membership_id,ctx.support_grant_id,session_id,epoch,command,inputs,clock_timestamp());
 PERFORM bm.pnc_emit(ctx.tenant_id,ctx.actor_id,ctx.support_grant_id,loc,'pnc_comparison_request',target,1,'internal.pnc.reconciliation.queued.v1',jsonb_build_object('operation_id',target,'window_id',win));
 SELECT id INTO STRICT event_id FROM bm.outbox_events WHERE tenant_id=ctx.tenant_id AND aggregate_id=target AND event_type='internal.pnc.reconciliation.queued.v1';
 INSERT INTO bm.durable_jobs(tenant_id,id,location_id,source_outbox_event_id,consumer,dedup_key,job_type,handler_version,payload)
 VALUES(ctx.tenant_id,target,loc,event_id,'pnc-reconciliation-worker','comparison:'||target,'internal.pnc.reconciliation.v1',1,jsonb_build_object('request_id',target));
 INSERT INTO bm.job_enqueue_receipts VALUES(ctx.tenant_id,event_id,'pnc-reconciliation-worker',target,clock_timestamp());
 result:=jsonb_build_object('operation_id',target);
 PERFORM bm.pnc_context(session_id,support_id,loc,'approve',true);
 PERFORM bm.complete_operations_command(ctx.tenant_id,ctx.actor_id,'pnc.reconcile',command_key,result);
 RETURN result;
END $$;

CREATE FUNCTION bm.pnc_comparison_authority(request bm.pnc_comparison_requests) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE role_name text; auth jsonb;
BEGIN
 PERFORM bm.queue_worker_principal();
 PERFORM pg_advisory_xact_lock_shared(hashtextextended('pnc-capture-security:'||request.originating_session_id::text,0));
 IF EXISTS(SELECT 1 FROM bm_auth.pnc_capture_invalidations i WHERE i.originating_session_id=request.originating_session_id AND i.actor_id=request.actor_id) THEN
 RAISE EXCEPTION 'PNC unavailable' USING ERRCODE='BM404'; END IF;
 PERFORM 1 FROM bm_auth.users u WHERE u.id=request.actor_id AND u.status='active' FOR SHARE;
 IF NOT FOUND THEN RAISE EXCEPTION 'PNC unavailable' USING ERRCODE='BM404'; END IF;
 SELECT role INTO role_name FROM bm.tenant_memberships WHERE tenant_id=request.tenant_id AND id=request.membership_id AND user_id=request.actor_id AND status='active';
 IF request.support_grant_id IS NULL AND NOT FOUND THEN RAISE EXCEPTION 'PNC unavailable' USING ERRCODE='BM404'; END IF;
 auth:=bm.pnc_lock_capture_authority(request.tenant_id,request.actor_id,request.membership_id,role_name,request.support_grant_id,request.location_id,'approve',ARRAY['operations.*'],true,clock_timestamp());
 IF NOT COALESCE((auth->>'allowed')::boolean,false) THEN RAISE EXCEPTION 'PNC unavailable' USING ERRCODE='BM404'; END IF;
END $$;

CREATE FUNCTION bm.pnc_comparison_project(tenant uuid,loc uuid,run uuid) RETURNS jsonb
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT r.result || jsonb_build_object('status',CASE WHEN q.input_epoch<>COALESCE(e.version,0) OR h.run_id<>r.id THEN 'stale' ELSE r.result->>'status' END)
 FROM bm.pnc_comparison_runs r JOIN bm.pnc_comparison_requests q ON q.tenant_id=r.tenant_id AND q.id=r.request_id
 JOIN bm.pnc_comparison_heads h ON h.tenant_id=r.tenant_id AND h.window_id=r.window_id
 LEFT JOIN bm.pnc_comparison_epochs e ON e.tenant_id=r.tenant_id AND e.location_id=r.location_id
 WHERE r.tenant_id=tenant AND r.location_id=loc AND r.id=run
$$;

CREATE FUNCTION bm.pnc_comparison_settle(job uuid,attempt integer,token uuid,expected integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE principal text:=bm.queue_worker_principal(); j bm.durable_jobs%ROWTYPE; q bm.pnc_comparison_requests%ROWTYPE;
 code text; state text; effect jsonb; prior bm.pnc_comparison_runs%ROWTYPE; result jsonb; target uuid:=gen_random_uuid();
 inputs jsonb; machine jsonb; recorded jsonb; difference jsonb; status text; version integer; epoch bigint; drop_refs jsonb;
BEGIN
 SELECT * INTO j FROM bm.durable_jobs WHERE id=job AND consumer='pnc-reconciliation-worker' AND job_type='internal.pnc.reconciliation.v1' AND handler_version=1 FOR UPDATE;
 IF NOT FOUND THEN RETURN jsonb_build_object('status','stale'); END IF;
 IF j.status='succeeded' AND EXISTS(SELECT 1 FROM bm.job_attempts a WHERE a.tenant_id=j.tenant_id AND a.job_id=j.id AND a.attempt_number=attempt AND a.lease_token=token AND a.worker_service=principal AND a.outcome='succeeded') THEN
  SELECT e.effect INTO effect FROM bm.consumer_effects e WHERE e.tenant_id=j.tenant_id AND e.consumer=j.consumer AND e.event_id=j.source_outbox_event_id;
  RETURN jsonb_build_object('status','succeeded','result',effect->'result');
 END IF;
 IF j.status<>'running' OR j.attempt_count<>attempt OR j.lease_token<>token OR j.version<>expected OR j.claimed_by_service<>principal OR j.lease_expires_at<=clock_timestamp() THEN RETURN jsonb_build_object('status','stale'); END IF;
 PERFORM 1 FROM bm.job_attempts a WHERE a.tenant_id=j.tenant_id AND a.job_id=j.id AND a.attempt_number=attempt AND a.lease_token=token AND a.worker_service=principal AND a.outcome='running' AND a.lease_expires_at>clock_timestamp() FOR UPDATE;
 IF NOT FOUND THEN RETURN jsonb_build_object('status','stale'); END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('pnc:'||j.location_id::text,0));
 SELECT * INTO q FROM bm.pnc_comparison_requests p WHERE p.tenant_id=j.tenant_id AND p.id=j.id AND p.location_id=j.location_id AND j.payload=jsonb_build_object('request_id',p.id) AND j.dedup_key='comparison:'||p.id;
 IF NOT FOUND THEN code:='INVALID_JOB_PAYLOAD'; ELSE
  BEGIN PERFORM bm.pnc_comparison_authority(q); EXCEPTION WHEN SQLSTATE 'BM404' THEN code:='AUTHORITY_UNAVAILABLE'; END;
 END IF;
 IF code IS NULL THEN
  inputs:=q.inputs; recorded:=inputs->'recorded_total';
  IF (inputs->>'valid')::boolean THEN
   machine:=inputs->'report'->'machine_total';
   difference:=jsonb_build_object('currency',machine->>'currency','minor_units',((machine->>'minor_units')::numeric-(recorded->>'minor_units')::numeric)::text);
   status:=CASE WHEN difference->>'minor_units'='0' THEN 'matched' ELSE 'mismatch' END;
  ELSE machine:=NULL; difference:=NULL; status:='needs_attention'; END IF;
  SELECT r.* INTO prior FROM bm.pnc_comparison_runs r JOIN bm.pnc_comparison_heads h ON h.tenant_id=r.tenant_id AND h.run_id=r.id WHERE h.tenant_id=q.tenant_id AND h.window_id=q.window_id;
  version:=COALESCE(prior.version,0)+1;
  SELECT COALESCE((SELECT e.version FROM bm.pnc_comparison_epochs e WHERE e.tenant_id=q.tenant_id AND e.location_id=q.location_id),0) INTO epoch;
  IF epoch<>q.input_epoch THEN status:='stale'; END IF;
  SELECT COALESCE(jsonb_agg(d-ARRAY['record_id','machine_version','amount','currency','occurred_at'] ORDER BY d->>'id'),'[]'::jsonb) INTO drop_refs FROM jsonb_array_elements(inputs->'drops') d;
  result:=jsonb_build_object('id',target,'version',version,'window_id',q.window_id,'scope',q.command->>'scope',
   'selected_machine_ids',jsonb_build_array(inputs->>'machine_id'),'applicable_machine_ids',jsonb_build_array(inputs->>'machine_id'),
   'missing_machine_ids',CASE WHEN (inputs->>'valid')::boolean THEN '[]'::jsonb ELSE jsonb_build_array(inputs->>'machine_id') END,
   'scope_results',CASE WHEN (inputs->>'valid')::boolean THEN jsonb_build_array(jsonb_build_object('machine_ids',jsonb_build_array(inputs->>'machine_id'),
    'report_id',inputs->'report'->>'id','report_version',inputs->'report'->'version','recorded_total',recorded,'machine_total',machine,'difference',difference,
    'status',CASE WHEN difference->>'minor_units'='0' THEN 'matched' ELSE 'mismatch' END)) ELSE '[]'::jsonb END,
   'recorded_total',recorded,'machine_total',machine,'difference',difference,'tolerance',inputs->'window'->'tolerance','drop_revisions',drop_refs,
   'status',status,'location_coverage_status',CASE WHEN (inputs->>'valid')::boolean THEN 'complete' ELSE 'needs_attention' END,'supersedes_id',prior.id);
  INSERT INTO bm.pnc_comparison_runs VALUES(q.tenant_id,target,q.location_id,q.window_id,q.id,version,prior.id,result,clock_timestamp());
  INSERT INTO bm.pnc_comparison_heads VALUES(q.tenant_id,q.window_id,target) ON CONFLICT(tenant_id,window_id) DO UPDATE SET run_id=EXCLUDED.run_id;
  PERFORM bm.pnc_emit(q.tenant_id,q.actor_id,q.support_grant_id,q.location_id,'pnc_reconciliation',target,version,'pnc.reconciliation.completed.v1',
   jsonb_build_object('reconciliation_id',target,'version',version,'window_id',q.window_id,'selected_machine_ids',jsonb_build_array(inputs->>'machine_id'),
    'status',status,'location_coverage_status',result->>'location_coverage_status','affected_periods','[]'::jsonb));
  effect:=jsonb_build_object('result',jsonb_build_object('resource_type','reconciliation','resource_id',target));
  INSERT INTO bm.consumer_effects(tenant_id,consumer,event_id,effect) VALUES(j.tenant_id,j.consumer,j.source_outbox_event_id,effect);
 END IF;
 state:=CASE WHEN code IS NULL THEN 'succeeded' ELSE 'quarantined' END;
 UPDATE bm.job_attempts a SET outcome=state,completed_at=clock_timestamp(),error_code=code,error_message=CASE WHEN code IS NULL THEN NULL ELSE 'PNC comparison unavailable.' END
 WHERE a.tenant_id=j.tenant_id AND a.job_id=j.id AND a.attempt_number=attempt AND a.outcome='running' AND a.lease_expires_at>clock_timestamp();
 IF NOT FOUND THEN RAISE EXCEPTION 'Stale PNC lease' USING ERRCODE='40001'; END IF;
 UPDATE bm.durable_jobs d SET status=state,claimed_at=NULL,lease_expires_at=NULL,lease_token=NULL,claimed_by_service=NULL,
 succeeded_at=CASE WHEN code IS NULL THEN clock_timestamp() ELSE NULL END,failed_at=CASE WHEN code IS NULL THEN NULL ELSE clock_timestamp() END,
 quarantined_at=CASE WHEN code IS NULL THEN NULL ELSE clock_timestamp() END,last_error_code=code,
 last_error_message=CASE WHEN code IS NULL THEN NULL ELSE 'PNC comparison unavailable.' END,version=d.version+1
 WHERE d.tenant_id=j.tenant_id AND d.id=j.id AND d.version=expected AND d.lease_expires_at>clock_timestamp();
 IF NOT FOUND THEN RAISE EXCEPTION 'Stale PNC lease' USING ERRCODE='40001'; END IF;
 IF code IS NULL THEN PERFORM bm.pnc_comparison_authority(q); END IF;
 RETURN jsonb_build_object('status',state,'result',effect->'result','error_code',code);
END $$;

CREATE FUNCTION bm.pnc_comparison_read(session_id uuid,support_id uuid,loc uuid,kind text,record uuid,
 page_limit integer,after_id uuid,after_version integer,snapshot_at timestamptz,authority_fence text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE ctx record; final_ctx record; result jsonb; fence text; as_of timestamptz:=COALESCE(snapshot_at,clock_timestamp());
 items jsonb; next_id uuid; next_version integer; more boolean; target uuid; can_rerun boolean:=false; q bm.pnc_comparison_requests%ROWTYPE; j bm.durable_jobs%ROWTYPE;
BEGIN
 IF kind IS NULL OR kind NOT IN('windows','window','overview','current','run','history','status','inputs') OR page_limit IS NULL OR page_limit NOT BETWEEN 1 AND 100
 OR as_of>clock_timestamp() OR as_of<clock_timestamp()-interval '15 minutes' OR (snapshot_at IS NULL)<>(authority_fence IS NULL)
 OR snapshot_at IS NULL AND (after_id IS NOT NULL OR after_version IS NOT NULL) OR (kind='windows')<>(record IS NULL) THEN RAISE EXCEPTION 'Invalid comparison read' USING ERRCODE='BM422'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('pnc:'||loc::text,0));
 SELECT * INTO ctx FROM bm.pnc_context(session_id,support_id,loc,'view',false);
 fence:=encode(sha256(convert_to(jsonb_build_array(ctx.tenant_id,ctx.actor_id,loc,kind,record,ctx.authority)::text,'UTF8')),'hex');
 IF authority_fence IS NOT NULL AND authority_fence<>fence THEN RAISE EXCEPTION 'PNC authority changed' USING ERRCODE='BM409'; END IF;
 IF kind='windows' THEN
  WITH page AS MATERIALIZED(SELECT w.id FROM bm.pnc_windows w WHERE w.tenant_id=ctx.tenant_id AND w.location_id=loc AND (after_id IS NULL OR w.id>after_id)
   AND EXISTS(SELECT 1 FROM bm.pnc_reports r WHERE r.tenant_id=w.tenant_id AND r.window_id=w.id AND r.recorded_at<=as_of) ORDER BY w.id LIMIT page_limit+1),
  bounded AS(SELECT * FROM page ORDER BY id LIMIT page_limit)
  SELECT COALESCE((SELECT jsonb_agg(bm.pnc_comparison_window(ctx.tenant_id,loc,id) ORDER BY id) FROM bounded),'[]'::jsonb),
   (SELECT id FROM bounded ORDER BY id DESC LIMIT 1),(SELECT count(*)>page_limit FROM page) INTO items,next_id,more;
 ELSIF kind IN('window','overview','current','history') THEN
  result:=bm.pnc_comparison_window(ctx.tenant_id,loc,record);
  IF result IS NULL THEN RAISE EXCEPTION 'PNC unavailable' USING ERRCODE='BM404'; END IF;
  IF kind='overview' THEN
   BEGIN PERFORM bm.pnc_context(session_id,support_id,loc,'approve',true); can_rerun:=true;
    EXCEPTION WHEN SQLSTATE 'BM404' THEN can_rerun:=false; END;
   SELECT h.run_id INTO target FROM bm.pnc_comparison_heads h WHERE h.tenant_id=ctx.tenant_id AND h.window_id=record;
   result:=jsonb_build_object('window',result,'current',bm.pnc_comparison_project(ctx.tenant_id,loc,target),'can_rerun',can_rerun,
    'report',(SELECT bm.pnc_project_report(ctx.tenant_id,h.report_id) FROM bm.pnc_report_heads h WHERE h.tenant_id=ctx.tenant_id AND h.window_id=record));
  ELSIF kind='current' THEN
   SELECT h.run_id INTO target FROM bm.pnc_comparison_heads h WHERE h.tenant_id=ctx.tenant_id AND h.window_id=record;
   IF target IS NULL THEN RAISE EXCEPTION 'No PNC comparison yet' USING ERRCODE='BM404'; END IF;
   result:=bm.pnc_comparison_project(ctx.tenant_id,loc,target);
  ELSIF kind='history' THEN
   result:=NULL;
   WITH page AS MATERIALIZED(SELECT r.id,r.version FROM bm.pnc_comparison_runs r WHERE r.tenant_id=ctx.tenant_id AND r.window_id=record AND r.completed_at<=as_of
    AND (after_version IS NULL OR r.version>after_version) ORDER BY r.version LIMIT page_limit+1),bounded AS(SELECT * FROM page ORDER BY version LIMIT page_limit)
   SELECT COALESCE((SELECT jsonb_agg(bm.pnc_comparison_project(ctx.tenant_id,loc,id) ORDER BY version) FROM bounded),'[]'::jsonb),
    (SELECT version FROM bounded ORDER BY version DESC LIMIT 1),(SELECT count(*)>page_limit FROM page) INTO items,next_version,more;
  END IF;
 ELSIF kind='run' THEN
  result:=bm.pnc_comparison_project(ctx.tenant_id,loc,record);
 ELSIF kind='inputs' THEN
  SELECT p.* INTO q FROM bm.pnc_comparison_requests p JOIN bm.pnc_comparison_runs r ON r.tenant_id=p.tenant_id AND r.request_id=p.id
   WHERE r.tenant_id=ctx.tenant_id AND r.location_id=loc AND r.id=record;
  IF NOT FOUND THEN RAISE EXCEPTION 'PNC unavailable' USING ERRCODE='BM404'; END IF;
  -- References and exact contributions only. No notes, OCR or cashier data.
  result:=jsonb_build_object('window',q.inputs->'window','report',q.inputs->'report',
   'drops',q.inputs->'drops','source_version',q.inputs->'source_version','policy_version',q.inputs->'policy_version','input_epoch',q.input_epoch::text);
 ELSE
  SELECT * INTO j FROM bm.durable_jobs d WHERE d.tenant_id=ctx.tenant_id AND d.location_id=loc AND d.id=record AND d.consumer='pnc-reconciliation-worker';
  IF NOT FOUND THEN RAISE EXCEPTION 'PNC unavailable' USING ERRCODE='BM404'; END IF;
  SELECT e.effect->'result'->>'resource_id' INTO target FROM bm.consumer_effects e WHERE e.tenant_id=j.tenant_id AND e.consumer=j.consumer AND e.event_id=j.source_outbox_event_id;
  result:=jsonb_build_object('operation_id',j.id,'state',CASE j.status WHEN 'pending' THEN 'queued' WHEN 'retryable' THEN 'queued' WHEN 'quarantined' THEN 'failed' ELSE j.status END,
   'result',CASE WHEN target IS NULL THEN NULL ELSE jsonb_build_object('resource_type','reconciliation','resource_id',target) END,'error_code',j.last_error_code,'updated_at',bm.operations_utc_text(j.updated_at));
 END IF;
 IF result IS NULL AND kind NOT IN('windows','history') THEN RAISE EXCEPTION 'PNC unavailable' USING ERRCODE='BM404'; END IF;
 SELECT * INTO final_ctx FROM bm.pnc_context(session_id,support_id,loc,'view',false);
 IF final_ctx.authority IS DISTINCT FROM ctx.authority THEN RAISE EXCEPTION 'PNC authority changed' USING ERRCODE='BM409'; END IF;
 RETURN COALESCE(result,jsonb_build_object('items',items,'next_id',CASE WHEN more THEN next_id ELSE NULL END,'next_version',CASE WHEN more THEN next_version ELSE NULL END,'as_of',bm.operations_utc_text(as_of),'authority',fence));
END $$;

-- Claim uses the established durable lease/attempt state machine, installed below.

CREATE FUNCTION bm.pnc_comparison_claim(lease_duration_seconds integer)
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
   WHERE job.consumer = 'pnc-reconciliation-worker' AND job.job_type='internal.pnc.reconciliation.v1' AND job.handler_version=1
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

  RETURN jsonb_build_object('status','claimed','job_id',job_row.id,'attempt_number',job_row.attempt_count,'lease_token',capability,'job_version',job_row.version);
END
$$;

DO $$ DECLARE f record; BEGIN
 FOR f IN SELECT oid::regprocedure AS signature FROM pg_proc WHERE pronamespace='bm'::regnamespace AND proname LIKE 'pnc_comparison_%' LOOP
  EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor',f.signature);
  EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC,bm_app,bm_worker',f.signature);
 END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION bm.pnc_comparison_enqueue(uuid,uuid,uuid,uuid,jsonb,text),bm.pnc_comparison_read(uuid,uuid,uuid,text,uuid,integer,uuid,integer,timestamptz,text) TO bm_app;
GRANT EXECUTE ON FUNCTION bm.pnc_comparison_claim(integer),bm.pnc_comparison_settle(uuid,integer,uuid,integer) TO bm_worker;
REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
