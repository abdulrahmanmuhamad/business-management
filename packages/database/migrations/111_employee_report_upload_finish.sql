-- Phase 2 step 1 (D-44): finishing what 2a started.
--  * get_evidence_upload_context has its own inline permission check (migration 026) that still
--    refused every employee, so the step that receives the file bytes could not run for an
--    employee. It now also accepts the employee who started a POS/PNC report upload while their
--    duty is live, and nobody else. This also closes the leftover where another employee on duty
--    could read an upload's declared file details.
--  * A retried upload (same idempotency key) needs the stored command result back; employees
--    cannot read evidence rows, so a narrow own-upload read is added.
--  * The reconciliation marker is limited to the employee's own report upload.
--  * The PNC capture accepts the responsible shift's grace before and after (60 minutes in
--    the agreed setting), not only the strict shift interval.
-- Append-only: earlier migrations are untouched.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE OR REPLACE FUNCTION bm.get_evidence_upload_context(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_evidence_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  authenticated_actor_id uuid;
  selected_tenant_id uuid;
  selected_support_grant_id uuid;
  evidence_row bm.evidence_objects%ROWTYPE;
  declaration_row bm.evidence_intake_declarations%ROWTYPE;
  head_row bm.evidence_object_versions%ROWTYPE;
  authorized boolean := false;
  next_object_version integer;
BEGIN
  IF current_setting('role', true) IS DISTINCT FROM 'bm_app' OR
     NOT pg_has_role(session_user, 'bm_app', 'MEMBER') OR
     pg_has_role(session_user, 'bm_worker', 'MEMBER') OR
     pg_has_role(session_user, 'bm_queue_executor', 'MEMBER') THEN
    RAISE EXCEPTION 'Evidence upload context requires an authenticated application session'
      USING ERRCODE = '42501';
  END IF;

  -- Session UUID is the opaque server-side identifier returned by successful
  -- BM-007 authentication. The bearer token remains inside Better Auth and is
  -- never accepted, returned, persisted, or logged by this capability.
  SELECT session.user_id, session.selected_tenant_id,
         session.selected_support_grant_id
    INTO authenticated_actor_id, selected_tenant_id,
         selected_support_grant_id
    FROM bm_auth.sessions AS session
    JOIN bm_auth.users AS identity ON identity.id = session.user_id
   WHERE session.id = requested_session_id
     AND session.auth_method IN ('email_otp', 'passkey')
     AND session.authenticated_at <= statement_timestamp()
     AND statement_timestamp() < session.expires_at
     AND identity.status = 'active';
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  -- Evidence UUIDs are generated internally but are not schema-constrained to
  -- be globally unique. Fail closed on a missing or ambiguous UUID rather than
  -- letting caller context select one tenant's row.
  BEGIN
    SELECT evidence.* INTO STRICT evidence_row
      FROM bm.evidence_objects AS evidence
     WHERE evidence.id = requested_evidence_id;
  EXCEPTION
    WHEN no_data_found OR too_many_rows THEN
      RETURN NULL;
  END;

  -- The tenant is authoritative only because it came from the evidence row.
  -- The server-maintained session selection narrows that derived scope and
  -- prevents a multi-tenant session from preparing an upload under a different
  -- application tenant context.
  IF selected_tenant_id IS DISTINCT FROM evidence_row.tenant_id OR
     selected_support_grant_id IS DISTINCT FROM requested_support_grant_id THEN
    RETURN NULL;
  END IF;

  IF requested_support_grant_id IS NULL THEN
    -- Preserve the recursive BM-007 role/delegation rules while binding the
    -- final candidate to the principal resolved from the session row.
    WITH RECURSIVE candidate AS (
      SELECT grant_row.*, membership.user_id,
             membership.role AS membership_role,
             membership.protected_primary,
             membership.status AS membership_status
        FROM bm.permission_grants AS grant_row
        JOIN bm.tenant_memberships AS membership
          ON membership.tenant_id = grant_row.tenant_id
         AND membership.id = grant_row.membership_id
       WHERE grant_row.tenant_id = evidence_row.tenant_id
         AND membership.status = 'active'
         AND grant_row.revoked_at IS NULL
         AND grant_row.starts_at <= statement_timestamp()
         AND (grant_row.ends_at IS NULL OR statement_timestamp() < grant_row.ends_at)
    ), effective AS (
      SELECT grant_row.*
        FROM candidate AS grant_row
       WHERE grant_row.grant_source = 'role_template'
         AND grant_row.location_id IS NULL
         AND ((grant_row.protected_primary AND grant_row.membership_role = 'primary_owner') OR
              grant_row.membership_role = 'partner')
      UNION
      SELECT child.*
        FROM candidate AS child
        JOIN effective AS parent
          ON parent.membership_id = child.granted_by_membership_id
       WHERE child.grant_source = 'owner_delegation'
         AND parent.can_delegate
         AND parent.feature = child.feature
         AND (
           parent.location_id IS NOT DISTINCT FROM child.location_id OR
           (parent.location_id IS NULL AND child.feature = 'evidence' AND
             child.location_id IS NOT NULL)
         )
         AND child.actions <@ parent.actions
         AND (ARRAY['*']::text[] <@ parent.fields OR child.fields <@ parent.fields)
         AND (
           (child.location_id IS NULL AND child.membership_role IN ('primary_owner', 'partner')) OR
           EXISTS (
             SELECT 1 FROM bm.employee_location_assignments AS assignment
              WHERE assignment.tenant_id = child.tenant_id
                AND assignment.employee_membership_id = child.membership_id
                AND assignment.location_id = child.location_id
                AND assignment.location_role = 'manager'
                AND assignment.status = 'active'
                AND assignment.active_from <= CURRENT_DATE
                AND (assignment.active_until IS NULL OR assignment.active_until >= CURRENT_DATE)
           )
         )
    )
    SELECT EXISTS (
      SELECT 1 FROM effective AS grant_row
       WHERE grant_row.user_id = authenticated_actor_id
         AND grant_row.membership_role IN ('primary_owner', 'partner', 'manager')
         AND grant_row.feature = 'evidence'
         AND 'create' = ANY(grant_row.actions)
         AND (grant_row.location_id IS NULL OR
              grant_row.location_id = evidence_row.location_id)
         AND ('*' = ANY(grant_row.fields) OR 'evidence' = ANY(grant_row.fields))
    ) INTO authorized;
  ELSE
    SELECT EXISTS (
      SELECT 1
        FROM bm.support_grants AS support
        JOIN bm_auth.platform_administrators AS administrator
          ON administrator.user_id = support.administrator_user_id
       WHERE support.tenant_id = evidence_row.tenant_id
         AND support.id = requested_support_grant_id
         AND support.administrator_user_id = authenticated_actor_id
         AND administrator.status = 'active'
         AND support.status = 'approved'
         AND support.mode = 'FULL'
         AND support.starts_at <= statement_timestamp()
         AND statement_timestamp() < support.ends_at
         AND evidence_row.location_id IS NOT NULL
         AND evidence_row.location_id = ANY(support.locations)
         AND 'evidence' = ANY(support.features)
         AND 'create' = ANY(support.actions)
         AND ('*' = ANY(support.fields) OR 'evidence' = ANY(support.fields))
    ) INTO authorized;
  END IF;

  -- An employee may prepare content only for a POS or PNC report upload they started
  -- themselves, while their own shift (with grace) still carries that duty.
  IF NOT authorized AND requested_support_grant_id IS NULL THEN
    authorized := evidence_row.created_by_actor_id = authenticated_actor_id
      AND evidence_row.purpose IN ('pos_report', 'pnc_report')
      AND evidence_row.sensitivity = 'operational'
      AND evidence_row.location_id IS NOT NULL
      AND bm.employee_report_duty_live(
        evidence_row.tenant_id, evidence_row.location_id, authenticated_actor_id,
        evidence_row.purpose, statement_timestamp());
  END IF;

  IF NOT authorized THEN
    RETURN NULL;
  END IF;

  SELECT declaration.* INTO declaration_row
    FROM bm.evidence_intake_declarations AS declaration
   WHERE declaration.tenant_id = evidence_row.tenant_id
     AND declaration.evidence_id = evidence_row.id;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF evidence_row.status = 'awaiting_content' AND
     evidence_row.current_object_version IS NULL AND
     evidence_row.version = 1 AND
     NOT EXISTS (
       SELECT 1 FROM bm.evidence_object_versions AS version
        WHERE version.tenant_id = evidence_row.tenant_id
          AND version.evidence_id = evidence_row.id
     ) THEN
    next_object_version := 1;
  ELSIF evidence_row.status IN ('quarantined', 'clean') AND
        evidence_row.current_object_version = 1 AND
        ((evidence_row.status = 'quarantined' AND evidence_row.version >= 2) OR
         (evidence_row.status = 'clean' AND evidence_row.version >= 3)) THEN
    SELECT version.* INTO head_row
      FROM bm.evidence_object_versions AS version
     WHERE version.tenant_id = evidence_row.tenant_id
       AND version.evidence_id = evidence_row.id
       AND version.object_version = evidence_row.current_object_version;
    IF NOT FOUND OR
       (SELECT count(*) FROM bm.evidence_object_versions AS version
         WHERE version.tenant_id = evidence_row.tenant_id
           AND version.evidence_id = evidence_row.id) <> 1 OR
       head_row.original_filename IS DISTINCT FROM declaration_row.original_filename OR
       head_row.media_type IS DISTINCT FROM declaration_row.declared_media_type OR
       head_row.byte_size IS DISTINCT FROM declaration_row.declared_byte_size OR
       head_row.checksum_sha256 IS DISTINCT FROM declaration_row.declared_checksum_sha256 THEN
      RETURN NULL;
    END IF;
    -- Content-bearing rows are replay-only and advertise no fresh version.
    next_object_version := NULL;
  ELSE
    -- Rejected and every inconsistent lifecycle/head/metadata combination fail
    -- closed. Actual content mutation remains command-only.
    RETURN NULL;
  END IF;

  RETURN jsonb_build_object(
    'metadataVersion', evidence_row.version,
    'currentObjectVersion', evidence_row.current_object_version,
    'nextObjectVersion', next_object_version,
    'purpose', evidence_row.purpose,
    'originalFilename', declaration_row.original_filename,
    'declaredMediaType', declaration_row.declared_media_type,
    'declaredByteSize', declaration_row.declared_byte_size,
    'declaredChecksumSha256', declaration_row.declared_checksum_sha256
  );
END
$$;

CREATE OR REPLACE FUNCTION bm.record_evidence_reconciliation_marker(
  requested_evidence_id uuid,
  requested_object_version integer,
  requested_storage_provider text,
  requested_storage_key text,
  observed_byte_size bigint,
  observed_checksum_sha256 text,
  requested_provider_object_version text,
  command_key text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  evidence_row bm.evidence_objects%ROWTYPE;
  context record;
  idempotency record;
  command_payload jsonb;
  marker_id uuid := gen_random_uuid();
  audit_id uuid := gen_random_uuid();
  response jsonb;
BEGIN
  SELECT * INTO evidence_row FROM bm.evidence_objects AS evidence
   WHERE evidence.tenant_id = bm.current_tenant_id() AND evidence.id = requested_evidence_id
   FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Evidence was not found' USING ERRCODE = 'P0002'; END IF;
  -- An employee may record a marker only for a report upload they started themselves.
  IF EXISTS (
    SELECT 1 FROM bm.tenant_memberships AS membership
     WHERE membership.tenant_id = evidence_row.tenant_id AND membership.user_id = bm.current_actor_id()
       AND membership.role = 'employee' AND membership.status = 'active'
  ) AND NOT (evidence_row.created_by_actor_id = bm.current_actor_id()
             AND evidence_row.purpose IN ('pos_report', 'pnc_report')) THEN
    RAISE EXCEPTION 'Evidence command scope is not authorized' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO STRICT context FROM bm.require_evidence_command_context(
    evidence_row.location_id, 'create', 'evidence', evidence_row.sensitivity
  );
  command_payload := jsonb_build_object(
    'evidence_id', requested_evidence_id::text,
    'object_version', requested_object_version,
    'storage_provider', requested_storage_provider,
    'storage_key', requested_storage_key,
    'observed_byte_size', observed_byte_size,
    'observed_checksum_sha256', observed_checksum_sha256,
    'provider_object_version', requested_provider_object_version
  );
  SELECT * INTO STRICT idempotency
    FROM bm.reserve_evidence_command('evidence.record_reconciliation', command_key, command_payload);
  IF idempotency.replayed THEN RETURN idempotency.stored_response; END IF;
  INSERT INTO bm.evidence_object_reconciliation_markers
    (tenant_id, id, evidence_id, object_version, storage_provider, storage_key,
     observed_byte_size, observed_checksum_sha256, provider_object_version,
     recorded_by_actor_id, recorded_support_grant_id)
  VALUES
    (context.tenant_id, marker_id, requested_evidence_id, requested_object_version,
     requested_storage_provider, requested_storage_key, observed_byte_size,
     observed_checksum_sha256, requested_provider_object_version, context.actor_id,
     context.support_grant_id);
  INSERT INTO bm.audit_events
    (tenant_id, id, location_id, actor_id, actor_kind, support_grant_id,
     action, record_type, record_id, record_version, details)
  VALUES
    (context.tenant_id, audit_id, evidence_row.location_id, context.actor_id,
     CASE WHEN context.support_grant_id IS NULL THEN 'user' ELSE 'support' END,
     context.support_grant_id, 'evidence.reconciliation_recorded', 'evidence',
     requested_evidence_id, evidence_row.version,
     jsonb_build_object('source', 'bm-008-foundation', 'object_version', requested_object_version));
  response := jsonb_build_object(
    'marker_id', marker_id, 'evidence_id', requested_evidence_id,
    'object_version', requested_object_version
  );
  PERFORM bm.complete_evidence_command('evidence.record_reconciliation', command_key, response);
  RETURN response;
END
$$;

CREATE OR REPLACE FUNCTION bm.pnc_capture(session_id uuid,support_id uuid,loc uuid,evidence uuid,evidence_version integer,assignment uuid,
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
      AND e.status='active' AND e.employee_membership_id=ctx.membership_id AND a.resolved_start_at-a.grace_before_seconds*interval '1 second'<=clock_timestamp()
      AND clock_timestamp()<a.resolved_end_at+a.grace_after_seconds*interval '1 second') THEN RAISE EXCEPTION 'PNC responsible assignment unavailable' USING ERRCODE='BM404'; END IF;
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

-- The stored result of an upload-content command the signed-in employee made for their own report
-- upload, so an identical retry can be replayed. Same fields the general replay reads.
CREATE FUNCTION bm.get_my_report_content_replay(
  requested_session_id uuid, requested_evidence_id uuid, requested_key text
) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE context record; command record; object record;
BEGIN
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id, NULL);
  IF NOT FOUND OR context.membership_id IS NULL OR context.support_grant_id IS NOT NULL THEN RETURN NULL; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM bm.evidence_objects AS evidence
     WHERE evidence.tenant_id = context.tenant_id AND evidence.id = requested_evidence_id
       AND evidence.created_by_actor_id = context.actor_id
       AND evidence.purpose IN ('pos_report', 'pnc_report')
  ) THEN RETURN NULL; END IF;
  SELECT command_row.status, command_row.response INTO command
    FROM bm.idempotency_records AS command_row
   WHERE command_row.tenant_id = context.tenant_id AND command_row.actor_id = context.actor_id
     AND command_row.operation = 'evidence.commit_content' AND command_row.idempotency_key = requested_key;
  IF NOT FOUND THEN RETURN jsonb_build_object('status', 'none'); END IF;
  IF command.status <> 'completed' OR command.response IS NULL OR jsonb_typeof(command.response) <> 'object' OR
     jsonb_typeof(command.response -> 'evidence_id') <> 'string' OR
     (command.response ->> 'evidence_id')::uuid <> requested_evidence_id OR
     jsonb_typeof(command.response -> 'object_version') <> 'number' THEN
    RETURN jsonb_build_object('status', 'conflict');
  END IF;
  SELECT version.* INTO object FROM bm.evidence_object_versions AS version
   WHERE version.tenant_id = context.tenant_id AND version.evidence_id = requested_evidence_id
     AND version.object_version = (command.response ->> 'object_version')::integer;
  IF NOT FOUND THEN RETURN jsonb_build_object('status', 'conflict'); END IF;
  RETURN jsonb_build_object('status', 'replay', 'response', command.response,
    'objectVersion', object.object_version, 'mediaType', object.media_type,
    'byteSize', object.byte_size::text, 'checksumSha256', object.checksum_sha256,
    'storageProvider', object.storage_provider, 'storageKey', object.storage_key,
    'providerObjectVersion', object.provider_object_version);
END $function$;
ALTER FUNCTION bm.get_my_report_content_replay(uuid, uuid, text) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.get_my_report_content_replay(uuid, uuid, text) FROM PUBLIC, bm_worker;
GRANT EXECUTE ON FUNCTION bm.get_my_report_content_replay(uuid, uuid, text) TO bm_app;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
