-- D-42. Authentication lifecycle and explicit queued-capture invalidation differ.
-- Identity-scoped security metadata, like bm_auth.sessions/security_events:
-- no business data, tenant selectors, bearer tokens or document claims.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;
CREATE TABLE bm_auth.pnc_capture_invalidations (
  originating_session_id uuid PRIMARY KEY,
  actor_id uuid NOT NULL REFERENCES bm_auth.users(id),
  security_event_id uuid NOT NULL UNIQUE REFERENCES bm_auth.security_events(id),
  invalidated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE bm_auth.pnc_capture_invalidations ENABLE ROW LEVEL SECURITY;
ALTER TABLE bm_auth.pnc_capture_invalidations FORCE ROW LEVEL SECURITY;
CREATE POLICY pnc_security_executor ON bm_auth.pnc_capture_invalidations TO bm_queue_executor USING(true) WITH CHECK(true);
REVOKE ALL ON bm_auth.pnc_capture_invalidations FROM PUBLIC,bm_app,bm_worker,bm_runtime,bm_test_runtime;
GRANT SELECT,INSERT ON bm_auth.pnc_capture_invalidations TO bm_queue_executor;
CREATE TRIGGER pnc_security_immutable BEFORE UPDATE OR DELETE ON bm_auth.pnc_capture_invalidations
  FOR EACH ROW EXECUTE FUNCTION bm.pnc_immutable();

CREATE FUNCTION bm.pnc_record_security_invalidation() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE origin uuid; subject uuid;
BEGIN
  IF NEW.action<>'session.queued_captures_invalidated' THEN RETURN NEW; END IF;
  IF NEW.actor_user_id IS NULL OR NEW.actor_user_id IS DISTINCT FROM NEW.subject_user_id OR
    jsonb_typeof(NEW.details)<>'object' OR (NEW.details-ARRAY['session_id'])<>'{}'::jsonb OR
    NOT COALESCE(NEW.details->>'session_id' ~ '^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$',false) THEN
    RAISE EXCEPTION 'Invalid capture security command' USING ERRCODE='22023'; END IF;
  origin:=(NEW.details->>'session_id')::uuid;
  -- Exclusive invalidation conflicts with the worker's shared transaction lock.
  -- No durable job row lock is needed, avoiding inversion of the settlement order.
  PERFORM pg_advisory_xact_lock(hashtextextended('pnc-capture-security:'||origin::text,0));
  SELECT s.user_id INTO subject FROM bm_auth.sessions s WHERE s.id=origin AND s.user_id=NEW.subject_user_id FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Capture security scope unavailable' USING ERRCODE='BM404'; END IF;
  INSERT INTO bm_auth.pnc_capture_invalidations(originating_session_id,actor_id,security_event_id)
    VALUES(origin,subject,NEW.id);
  RETURN NEW;
END $$;
CREATE TRIGGER pnc_explicit_security_invalidation AFTER INSERT ON bm_auth.security_events
  FOR EACH ROW EXECUTE FUNCTION bm.pnc_record_security_invalidation();

CREATE OR REPLACE FUNCTION bm.pnc_worker_context(job uuid)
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
  -- D-42: expiry/logout/deletion are independent of durable capture authority.
  -- Shared commit lock conflicts only with explicit security invalidation.
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('pnc-capture-security:'||a.originating_session_id::text,0));
  IF EXISTS(SELECT 1 FROM bm_auth.pnc_capture_invalidations i
    WHERE i.originating_session_id=a.originating_session_id AND i.actor_id=a.actor_id) THEN
    RAISE EXCEPTION 'PNC unavailable' USING ERRCODE='BM404'; END IF;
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


ALTER FUNCTION bm.pnc_record_security_invalidation() OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.pnc_record_security_invalidation() FROM PUBLIC,bm_app,bm_worker;
REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
