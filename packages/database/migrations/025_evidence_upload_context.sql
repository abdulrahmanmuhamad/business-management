-- BM-008 least-privilege upload preparation for create-authorized callers.
-- Ordinary evidence metadata/read RLS remains unchanged.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE FUNCTION bm.get_evidence_upload_context(requested_evidence_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  evidence_row bm.evidence_objects%ROWTYPE;
  declaration_row bm.evidence_intake_declarations%ROWTYPE;
  next_object_version integer;
BEGIN
  -- Definer ownership supplies only the table projection. The authenticated
  -- application principal and its transaction-local policy context remain the
  -- authority; worker/executor-capable logins may not use this entry point.
  IF current_setting('role', true) IS DISTINCT FROM 'bm_app' OR
     NOT pg_has_role(session_user, 'bm_app', 'MEMBER') OR
     pg_has_role(session_user, 'bm_worker', 'MEMBER') OR
     pg_has_role(session_user, 'bm_queue_executor', 'MEMBER') THEN
    RAISE EXCEPTION 'Evidence upload context requires an authenticated application principal'
      USING ERRCODE = '42501';
  END IF;

  IF bm.current_tenant_id() IS NULL OR bm.current_actor_id() IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT evidence.* INTO evidence_row
    FROM bm.evidence_objects AS evidence
   WHERE evidence.tenant_id = bm.current_tenant_id()
     AND evidence.id = requested_evidence_id;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  -- This is mutation preparation, so the exact create action and evidence
  -- field are required. Unknown sensitivity remains deliberately usable here;
  -- evidence_action_authorized continues to deny it for ordinary view.
  BEGIN
    PERFORM 1
      FROM bm.require_evidence_command_context(
        evidence_row.location_id, 'create', 'evidence', evidence_row.sensitivity
      );
  EXCEPTION WHEN insufficient_privilege THEN
    RETURN NULL;
  END;

  SELECT declaration.* INTO declaration_row
    FROM bm.evidence_intake_declarations AS declaration
   WHERE declaration.tenant_id = evidence_row.tenant_id
     AND declaration.evidence_id = evidence_row.id;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF evidence_row.status = 'awaiting_content' AND
     evidence_row.current_object_version IS NULL THEN
    next_object_version := 1;
  ELSIF evidence_row.status IN ('quarantined', 'clean') AND
        evidence_row.current_object_version IS NOT NULL THEN
    -- Content-bearing rows are exposed only so the application can resolve an
    -- exact completed-command replay. No fresh object version is advertised.
    next_object_version := NULL;
  ELSE
    -- Rejected or internally inconsistent lifecycle/head combinations fail
    -- closed. Existing content commands remain the only mutation authority.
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

ALTER FUNCTION bm.get_evidence_upload_context(uuid) OWNER TO bm_queue_executor;
REVOKE EXECUTE ON FUNCTION bm.get_evidence_upload_context(uuid)
  FROM PUBLIC, bm_worker;
GRANT EXECUTE ON FUNCTION bm.get_evidence_upload_context(uuid) TO bm_app;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
