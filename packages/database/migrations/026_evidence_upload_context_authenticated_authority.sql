-- BMF-UC-QA-001: bind upload-context authority to the authoritative Better
-- Auth session instead of caller-installed actor, tenant, or support GUCs.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

-- The command executor receives only the session columns needed to resolve an
-- already-authenticated server-side session. Runtime application roles retain
-- no raw bm_auth.sessions access through bm_app.
GRANT SELECT (
  id, user_id, expires_at, authenticated_at, auth_method,
  selected_tenant_id, selected_support_grant_id
) ON bm_auth.sessions TO bm_queue_executor;

CREATE FUNCTION bm.get_evidence_upload_context(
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

ALTER FUNCTION bm.get_evidence_upload_context(uuid, uuid, uuid)
  OWNER TO bm_queue_executor;
REVOKE EXECUTE ON FUNCTION bm.get_evidence_upload_context(uuid, uuid, uuid)
  FROM PUBLIC, bm_worker;
GRANT EXECUTE ON FUNCTION bm.get_evidence_upload_context(uuid, uuid, uuid)
  TO bm_app;

-- Migration 025 remains byte-identical for history, but its GUC-authorized
-- signature is no longer an application capability after this migration.
REVOKE ALL ON FUNCTION bm.get_evidence_upload_context(uuid)
  FROM PUBLIC, bm_app, bm_worker;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
