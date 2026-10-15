-- R1: authenticated admission is separate from durable, worker-scoped authority.
-- Existing migrations are immutable. No session is extended or created.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;
GRANT UPDATE(id) ON bm.pnc_machines TO bm_queue_executor;
-- Row-lock privilege only, matching the existing authority-graph lock pattern.
CREATE POLICY pnc_capture_source_lock ON bm.pnc_machines FOR UPDATE TO bm_queue_executor USING(true) WITH CHECK(true);
CREATE TABLE bm.pnc_capture_authorities (
  tenant_id uuid NOT NULL, job_id uuid NOT NULL, location_id uuid NOT NULL,
  candidate_id uuid NOT NULL, actor_id uuid NOT NULL, actor_kind text NOT NULL CHECK(actor_kind IN('user','support')),
  membership_id uuid, support_grant_id uuid, originating_session_id uuid NOT NULL,
  evidence_id uuid NOT NULL, evidence_version integer NOT NULL, checksum_sha256 text NOT NULL,
  source_version integer NOT NULL, shift_assignment_id uuid, required_action text NOT NULL CHECK(required_action IN('create','approve')),
  source_event_id uuid NOT NULL, accepted_payload jsonb NOT NULL, captured_at timestamptz NOT NULL,
  PRIMARY KEY(tenant_id,job_id), UNIQUE(tenant_id,candidate_id),
  FOREIGN KEY(tenant_id,job_id) REFERENCES bm.durable_jobs(tenant_id,id),
  FOREIGN KEY(tenant_id,location_id,candidate_id) REFERENCES bm.pnc_candidates(tenant_id,location_id,id),
  CHECK((actor_kind='support')=(support_grant_id IS NOT NULL)),
  CHECK(actor_kind='support' OR membership_id IS NOT NULL),
  CHECK((required_action='create')=(shift_assignment_id IS NOT NULL))
);
ALTER TABLE bm.pnc_capture_authorities ENABLE ROW LEVEL SECURITY;
ALTER TABLE bm.pnc_capture_authorities FORCE ROW LEVEL SECURITY;
CREATE POLICY pnc_executor ON bm.pnc_capture_authorities TO bm_queue_executor USING(true) WITH CHECK(true);
REVOKE ALL ON bm.pnc_capture_authorities FROM PUBLIC,bm_app,bm_worker;
GRANT SELECT,INSERT ON bm.pnc_capture_authorities TO bm_queue_executor;
CREATE TRIGGER pnc_immutable BEFORE UPDATE OR DELETE ON bm.pnc_capture_authorities FOR EACH ROW EXECUTE FUNCTION bm.pnc_immutable();

-- The receipt is written only after authenticated capture has written its
-- immutable candidate, initial revision, outbox and exact job in one transaction.
CREATE FUNCTION bm.pnc_store_capture() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF NEW.consumer<>'pnc-foundation-worker' THEN RETURN NEW; END IF;
  INSERT INTO bm.pnc_capture_authorities
  SELECT c.tenant_id,j.id,c.location_id,c.id,c.submitted_by,r.processor_kind,m.id,r.support_grant_id,s.id,
    c.evidence_id,c.evidence_version,c.checksum_sha256,c.source_version,c.shift_assignment_id,
    CASE WHEN c.shift_assignment_id IS NULL THEN 'approve' ELSE 'create' END,j.source_outbox_event_id,j.payload,c.submitted_at
  FROM bm.durable_jobs j JOIN bm.pnc_candidates c ON c.tenant_id=j.tenant_id AND c.location_id=j.location_id
    AND c.id=(j.payload->>'candidate_id')::uuid AND c.evidence_id=j.evidence_id AND c.evidence_version=j.evidence_object_version
  JOIN bm.pnc_candidate_revisions r ON r.tenant_id=c.tenant_id AND r.candidate_id=c.id AND r.version=1 AND r.processor_id=c.submitted_by
  JOIN bm_auth.sessions s ON s.id=(j.payload->>'session_id')::uuid AND s.user_id=c.submitted_by
    AND s.selected_tenant_id=c.tenant_id AND s.selected_support_grant_id IS NOT DISTINCT FROM r.support_grant_id
    AND s.auth_method IN('email_otp','passkey') AND s.authenticated_at<=clock_timestamp() AND s.expires_at>clock_timestamp()
  LEFT JOIN bm.tenant_memberships m ON m.tenant_id=c.tenant_id AND m.user_id=c.submitted_by AND m.status='active'
  JOIN bm.outbox_events e ON e.tenant_id=j.tenant_id AND e.id=j.source_outbox_event_id AND e.aggregate_id=c.id
    AND e.aggregate_version=1 AND e.event_type='internal.pnc.captured.v1' AND e.actor->>'id'=c.submitted_by::text
    AND e.actor->>'kind'=r.processor_kind AND (e.actor->>'support_grant_id')::uuid IS NOT DISTINCT FROM r.support_grant_id
  WHERE j.tenant_id=NEW.tenant_id AND j.id=NEW.job_id AND j.source_outbox_event_id=NEW.outbox_event_id
    AND j.consumer=NEW.consumer AND j.job_type='internal.pnc.foundation.v1' AND j.handler_version=1
    AND j.dedup_key='candidate:'||c.id::text||':foundation:v1'
    AND j.payload=jsonb_build_object('candidate_id',c.id,'session_id',s.id,'support_id',r.support_grant_id,
      'action',CASE WHEN c.shift_assignment_id IS NULL THEN 'approve' ELSE 'create' END);
  IF NOT FOUND THEN RAISE EXCEPTION 'PNC capture unavailable' USING ERRCODE='BM404'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER pnc_capture_authority AFTER INSERT ON bm.job_enqueue_receipts FOR EACH ROW EXECUTE FUNCTION bm.pnc_store_capture();

-- Upgrade accepted 070 captures from immutable server history, never current
-- session selectors. Missing or contradictory provenance stays unprocessable.
SET LOCAL ROLE bm_queue_executor;
INSERT INTO bm.pnc_capture_authorities
SELECT c.tenant_id,j.id,c.location_id,c.id,c.submitted_by,r.processor_kind,m.id,r.support_grant_id,(j.payload->>'session_id')::uuid,
  c.evidence_id,c.evidence_version,c.checksum_sha256,c.source_version,c.shift_assignment_id,
  CASE WHEN c.shift_assignment_id IS NULL THEN 'approve' ELSE 'create' END,j.source_outbox_event_id,j.payload,c.submitted_at
FROM bm.durable_jobs j JOIN bm.pnc_candidates c ON c.tenant_id=j.tenant_id AND c.location_id=j.location_id
  AND c.id=(j.payload->>'candidate_id')::uuid AND c.evidence_id=j.evidence_id AND c.evidence_version=j.evidence_object_version
JOIN bm.pnc_candidate_revisions r ON r.tenant_id=c.tenant_id AND r.candidate_id=c.id AND r.version=1 AND r.processor_id=c.submitted_by
LEFT JOIN bm.tenant_memberships m ON m.tenant_id=c.tenant_id AND m.user_id=c.submitted_by
JOIN bm.job_enqueue_receipts q ON q.tenant_id=j.tenant_id AND q.job_id=j.id AND q.outbox_event_id=j.source_outbox_event_id AND q.consumer=j.consumer
JOIN bm.outbox_events e ON e.tenant_id=j.tenant_id AND e.id=q.outbox_event_id AND e.aggregate_id=c.id AND e.aggregate_version=1
  AND e.event_type='internal.pnc.captured.v1' AND e.actor->>'id'=c.submitted_by::text AND e.actor->>'kind'=r.processor_kind
  AND (e.actor->>'support_grant_id')::uuid IS NOT DISTINCT FROM r.support_grant_id
WHERE j.consumer='pnc-foundation-worker' AND j.job_type='internal.pnc.foundation.v1' AND j.handler_version=1
  AND j.dedup_key='candidate:'||c.id::text||':foundation:v1' AND (r.processor_kind='support' OR m.id IS NOT NULL)
  AND j.payload=jsonb_build_object('candidate_id',c.id,'session_id',(j.payload->>'session_id')::uuid,'support_id',r.support_grant_id,
    'action',CASE WHEN c.shift_assignment_id IS NULL THEN 'approve' ELSE 'create' END);
RESET ROLE;


CREATE OR REPLACE FUNCTION bm.pnc_context(session_id uuid,support_id uuid,loc uuid,action text,mutation boolean)
RETURNS TABLE(tenant_id uuid,actor_id uuid,membership_id uuid,membership_role text,support_grant_id uuid,authority jsonb)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE ctx record; auth jsonb;
BEGIN
  SELECT * INTO ctx FROM bm.resolve_schedule_session(session_id,support_id);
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


CREATE FUNCTION bm.pnc_lock_capture_authority(
  resolved_tenant_id uuid,
  resolved_actor_id uuid,
  resolved_membership_id uuid,
  resolved_membership_role text,
  resolved_support_grant_id uuid,
  requested_location_id uuid,
  requested_action text,
  requested_fields text[],
  requested_mutation boolean,
  policy_instant timestamptz
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  initial_authority jsonb;
  final_authority jsonb;
  authority_ids uuid[];
  membership_ids uuid[];
  locked_count integer;
BEGIN
  -- Same business graph lock order as interactive replay, without login lifetime.
  PERFORM identity.id
    FROM bm_auth.users AS identity
   WHERE identity.id = resolved_actor_id AND identity.status = 'active'
   FOR SHARE;
  IF NOT FOUND THEN RETURN jsonb_build_object('allowed', false); END IF;

  PERFORM location.id
    FROM bm.locations AS location
   WHERE location.tenant_id = resolved_tenant_id
     AND location.id = requested_location_id
   FOR SHARE;
  IF NOT FOUND THEN RETURN jsonb_build_object('allowed', false); END IF;

  initial_authority := bm.resolve_operations_authority(
    resolved_tenant_id, resolved_actor_id, resolved_membership_id,
    resolved_membership_role, resolved_support_grant_id, requested_location_id,
    requested_action, requested_fields, requested_mutation, policy_instant
  );
  IF COALESCE((initial_authority->>'allowed')::boolean, false) IS NOT TRUE THEN
    RETURN jsonb_build_object('allowed', false);
  END IF;

  IF initial_authority->>'authorityKind' = 'support_grant' THEN
    PERFORM administrator.user_id
      FROM bm_auth.platform_administrators AS administrator
     WHERE administrator.user_id = resolved_actor_id
       AND administrator.status = 'active'
     FOR SHARE;
    IF NOT FOUND THEN RETURN jsonb_build_object('allowed', false); END IF;

    PERFORM support.id
      FROM bm.support_grants AS support
     WHERE support.tenant_id = resolved_tenant_id
       AND support.id = (initial_authority->>'authorityId')::uuid
       AND support.version = (initial_authority->>'authorityVersion')::integer
     FOR SHARE;
    IF NOT FOUND THEN RETURN jsonb_build_object('allowed', false); END IF;
  ELSE
    SELECT array_agg(DISTINCT value::uuid ORDER BY value::uuid)
      INTO membership_ids
      FROM jsonb_array_elements_text(initial_authority->'membershipPath') AS path(value);
    SELECT count(*)::integer INTO locked_count
      FROM (
        SELECT membership.id
          FROM bm.tenant_memberships AS membership
         WHERE membership.tenant_id = resolved_tenant_id
           AND membership.id = ANY(membership_ids)
         ORDER BY membership.id
         FOR SHARE
      ) AS locked;
    IF locked_count <> cardinality(membership_ids) THEN
      RETURN jsonb_build_object('allowed', false);
    END IF;

    SELECT array_agg(DISTINCT value::uuid ORDER BY value::uuid)
      INTO authority_ids
      FROM jsonb_array_elements_text(initial_authority->'authorityPath') AS path(value);
    SELECT count(*)::integer INTO locked_count
      FROM (
        SELECT permission.id
          FROM bm.permission_grants AS permission
         WHERE permission.tenant_id = resolved_tenant_id
           AND permission.id = ANY(authority_ids)
         ORDER BY permission.id
         FOR SHARE
      ) AS locked;
    IF locked_count <> cardinality(authority_ids) THEN
      RETURN jsonb_build_object('allowed', false);
    END IF;

    IF initial_authority->>'employeeLocationId' IS NOT NULL THEN
      PERFORM employee_location.id
        FROM bm.employee_location_assignments AS employee_location
       WHERE employee_location.tenant_id = resolved_tenant_id
         AND employee_location.location_id = requested_location_id
         AND employee_location.id = (initial_authority->>'employeeLocationId')::uuid
       FOR SHARE;
      IF NOT FOUND THEN RETURN jsonb_build_object('allowed', false); END IF;
    END IF;
  END IF;

  final_authority := bm.resolve_operations_authority(
    resolved_tenant_id, resolved_actor_id, resolved_membership_id,
    resolved_membership_role, resolved_support_grant_id, requested_location_id,
    requested_action, requested_fields, requested_mutation, policy_instant
  );
  IF final_authority IS DISTINCT FROM initial_authority THEN
    RETURN jsonb_build_object('allowed', false);
  END IF;
  RETURN final_authority;
END
$$;


-- Private worker boundary: the argument selects an accepted operation, not an actor.
CREATE FUNCTION bm.pnc_worker_context(job uuid)
RETURNS TABLE(tenant_id uuid,actor_id uuid,membership_id uuid,membership_role text,support_grant_id uuid,authority jsonb)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE a bm.pnc_capture_authorities%ROWTYPE; j bm.durable_jobs%ROWTYPE; role_name text; auth jsonb; mapping_id uuid; mapping_version integer;
BEGIN
  PERFORM bm.queue_worker_principal();
  SELECT * INTO j FROM bm.durable_jobs d WHERE d.id=job AND d.consumer='pnc-foundation-worker'
    AND d.job_type='internal.pnc.foundation.v1' AND d.handler_version=1 FOR UPDATE;
  SELECT * INTO a FROM bm.pnc_capture_authorities p WHERE p.tenant_id=j.tenant_id AND p.job_id=j.id;
  IF NOT FOUND OR (a.location_id,a.evidence_id,a.evidence_version,a.source_event_id,a.accepted_payload)
    IS DISTINCT FROM (j.location_id,j.evidence_id,j.evidence_object_version,j.source_outbox_event_id,j.payload)
    OR j.dedup_key<>'candidate:'||a.candidate_id::text||':foundation:v1' THEN
    RAISE EXCEPTION 'PNC unavailable' USING ERRCODE='BM404'; END IF;
  -- Deletion is the existing explicit session-revocation signal; expiry is not.
  -- Mutable tenant/support selectors never provide background authority.
  PERFORM 1 FROM bm_auth.sessions s WHERE s.id=a.originating_session_id AND s.user_id=a.actor_id FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'PNC unavailable' USING ERRCODE='BM404'; END IF;
  SELECT m.role INTO role_name FROM bm.tenant_memberships m WHERE m.tenant_id=a.tenant_id AND m.id=a.membership_id
    AND m.user_id=a.actor_id AND m.status='active';
  IF a.actor_kind='user' AND NOT FOUND THEN RAISE EXCEPTION 'PNC unavailable' USING ERRCODE='BM404'; END IF;
  auth:=bm.pnc_lock_capture_authority(a.tenant_id,a.actor_id,a.membership_id,role_name,a.support_grant_id,
    a.location_id,a.required_action,ARRAY['operations.*'],true,clock_timestamp());
  IF NOT COALESCE((auth->>'allowed')::boolean,false) OR
    a.support_grant_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM bm.support_grants s WHERE s.tenant_id=a.tenant_id AND s.id=a.support_grant_id
      AND s.status='approved' AND s.starts_at<=clock_timestamp() AND clock_timestamp()<s.ends_at) THEN
    RAISE EXCEPTION 'PNC unavailable' USING ERRCODE='BM404'; END IF;
  -- Business grants also have clock boundaries; statement_timestamp alone
  -- cannot fence expiry during one long-running settlement statement.
  IF a.actor_kind='user' AND EXISTS(SELECT 1 FROM bm.permission_grants p WHERE p.tenant_id=a.tenant_id
    AND p.id IN(SELECT value::uuid FROM jsonb_array_elements_text(auth->'authorityPath'))
    AND (p.revoked_at IS NOT NULL OR p.starts_at>clock_timestamp() OR p.ends_at<=clock_timestamp())) THEN
    RAISE EXCEPTION 'PNC unavailable' USING ERRCODE='BM404'; END IF;
  -- Preserve the exact original responsible assignment; shift end alone is not
  -- authority loss. Current relationship/publication/revocation remains relevant.
  IF a.shift_assignment_id IS NOT NULL THEN
    PERFORM 1 FROM bm.shift_assignments s JOIN bm.schedule_versions v ON v.tenant_id=s.tenant_id AND v.id=s.schedule_version_id
      JOIN bm.shift_assignment_responsibilities r ON r.tenant_id=s.tenant_id AND r.shift_assignment_id=s.id AND r.responsibility='pnc_report'
      JOIN bm.employee_location_assignments e ON e.tenant_id=s.tenant_id AND e.id=s.employee_location_assignment_id
      WHERE s.tenant_id=a.tenant_id AND s.location_id=a.location_id AND s.id=a.shift_assignment_id AND s.state='published'
        AND v.status='published' AND e.status='active' AND e.employee_membership_id=a.membership_id FOR SHARE OF s,v,e;
    IF NOT FOUND THEN RAISE EXCEPTION 'PNC unavailable' USING ERRCODE='BM404'; END IF;
  END IF;
  SELECT s.mapping_evidence_id,s.mapping_evidence_version INTO mapping_id,mapping_version
    FROM bm.pnc_source_revisions s JOIN bm.pnc_machines m ON m.tenant_id=s.tenant_id AND m.id=s.machine_id
    WHERE s.tenant_id=a.tenant_id AND s.location_id=a.location_id AND s.version=a.source_version AND m.location_id=a.location_id
      AND m.version=s.machine_version AND m.active_from<=clock_timestamp() AND (m.active_until IS NULL OR clock_timestamp()<m.active_until) FOR SHARE OF m;
  IF NOT FOUND OR bm.pnc_evidence(a.tenant_id,a.location_id,a.evidence_id,a.evidence_version)<>a.checksum_sha256 THEN
    RAISE EXCEPTION 'PNC unavailable' USING ERRCODE='BM404'; END IF;
  PERFORM bm.pnc_evidence(a.tenant_id,a.location_id,mapping_id,mapping_version);
  RETURN QUERY SELECT a.tenant_id,a.actor_id,a.membership_id,role_name,a.support_grant_id,auth;
END $$;

CREATE OR REPLACE FUNCTION bm.pnc_settle_job(job_id uuid,attempt_number integer,lease_token uuid,expected_job_version integer,outcome text)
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
    SELECT * INTO ctx FROM bm.pnc_worker_context(j.id);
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
    PERFORM bm.pnc_worker_context(j.id);
  END IF;
  RETURN jsonb_build_object('status',target_state,'result',effect->'result','synthetic',code IS NULL,'error_code',code);
END $$;


ALTER FUNCTION bm.pnc_lock_capture_authority(uuid,uuid,uuid,text,uuid,uuid,text,text[],boolean,timestamptz) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.pnc_worker_context(uuid) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.pnc_store_capture() OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.pnc_lock_capture_authority(uuid,uuid,uuid,text,uuid,uuid,text,text[],boolean,timestamptz),bm.pnc_worker_context(uuid),bm.pnc_store_capture() FROM PUBLIC,bm_app,bm_worker;
REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
