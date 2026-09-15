-- BM-008 Foundation prerequisite: authoritative evidence intake declarations
-- and permission-mediated evidence access. Migrations 001-018 remain immutable.

-- Ownership changes require temporary schema CREATE membership. The executor
-- remains NOLOGIN and loses this privilege again before the migration commits.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;
GRANT USAGE ON SCHEMA bm_auth TO bm_queue_executor;

ALTER TABLE bm.permission_grants
  DROP CONSTRAINT permission_grants_feature_check;
ALTER TABLE bm.permission_grants
  ADD CONSTRAINT permission_grants_feature_check CHECK (feature IN (
    'about', 'profitability', 'margins', 'payroll', 'employee_rates', 'bank_card_data',
    'financial_reports', 'tax_review_flags', 'integration_settings', 'support_grants',
    'memberships', 'location_assignments', 'permissions', 'evidence'
  ));

-- Existing primary-owner and partner role templates were created before the
-- evidence feature existed. Their role-template authority is unambiguous, so
-- add the same explicit reviewed feature grant used for future provisioning.
ALTER TABLE bm.tenant_memberships NO FORCE ROW LEVEL SECURITY;
ALTER TABLE bm.permission_grants NO FORCE ROW LEVEL SECURITY;
INSERT INTO bm.permission_grants
  (tenant_id, id, membership_id, location_id, feature, actions, fields,
   can_delegate, granted_by_membership_id, grant_source)
SELECT membership.tenant_id, gen_random_uuid(), membership.id, NULL, 'evidence',
       ARRAY['view','create','edit','cancel','approve','export','manage_settings','manage_assignments']::text[],
       ARRAY['*']::text[], true, membership.id, 'role_template'
  FROM bm.tenant_memberships AS membership
 WHERE membership.status = 'active'
   AND (membership.protected_primary OR membership.role = 'partner')
   AND NOT EXISTS (
     SELECT 1 FROM bm.permission_grants AS existing
      WHERE existing.tenant_id = membership.tenant_id
        AND existing.membership_id = membership.id
        AND existing.location_id IS NULL
        AND existing.feature = 'evidence'
        AND existing.grant_source = 'role_template'
   );
ALTER TABLE bm.permission_grants FORCE ROW LEVEL SECURITY;
ALTER TABLE bm.tenant_memberships FORCE ROW LEVEL SECURITY;

-- Preserve actual user/support/service attribution on new evidence audit rows.
-- Existing audit rows are user-attributed and satisfy the new constraint.
ALTER TABLE bm.audit_events
  ALTER COLUMN actor_id DROP NOT NULL,
  ADD COLUMN actor_kind text NOT NULL DEFAULT 'user'
    CHECK (actor_kind IN ('user', 'support', 'service')),
  ADD COLUMN support_grant_id uuid,
  ADD COLUMN service_principal text
    CHECK (service_principal IS NULL OR service_principal ~ '^[a-z][a-z0-9._:-]{0,99}$'),
  ADD CONSTRAINT audit_events_support_grant_fk
    FOREIGN KEY (tenant_id, support_grant_id)
    REFERENCES bm.support_grants(tenant_id, id) ON DELETE RESTRICT,
  ADD CONSTRAINT audit_events_actor_attribution CHECK (
    (actor_kind = 'user' AND actor_id IS NOT NULL AND support_grant_id IS NULL AND service_principal IS NULL) OR
    (actor_kind = 'support' AND actor_id IS NOT NULL AND support_grant_id IS NOT NULL AND service_principal IS NULL) OR
    (actor_kind = 'service' AND actor_id IS NULL AND support_grant_id IS NULL AND service_principal IS NOT NULL)
  );

-- The declaration actor is the same database-authoritative actor recorded on
-- its evidence identity; a declaration cannot be attached to a different
-- tenant, evidence row, or creator.
ALTER TABLE bm.evidence_objects
  ADD CONSTRAINT evidence_objects_creator_identity_unique
  UNIQUE (tenant_id, id, created_by_actor_id);

CREATE TABLE bm.evidence_intake_declarations (
  tenant_id uuid NOT NULL,
  evidence_id uuid NOT NULL,
  original_filename text NOT NULL
    CHECK (length(original_filename) BETWEEN 1 AND 255)
    CHECK (length(btrim(original_filename)) > 0)
    CHECK (original_filename NOT IN ('.', '..'))
    CHECK (position('/' IN original_filename) = 0 AND position(chr(92) IN original_filename) = 0)
    CHECK (original_filename !~ '[[:cntrl:]]'),
  declared_media_type text NOT NULL
    CHECK (declared_media_type IN ('application/pdf', 'image/jpeg', 'image/png', 'text/csv')),
  declared_byte_size bigint NOT NULL CHECK (declared_byte_size BETWEEN 1 AND 20971520),
  declared_checksum_sha256 text NOT NULL
    CHECK (declared_checksum_sha256 ~ '^[a-f0-9]{64}$'),
  created_by_actor_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, evidence_id),
  FOREIGN KEY (tenant_id, evidence_id)
    REFERENCES bm.evidence_objects(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, evidence_id, created_by_actor_id)
    REFERENCES bm.evidence_objects(tenant_id, id, created_by_actor_id) ON DELETE RESTRICT
);

CREATE TRIGGER evidence_intake_declarations_immutable
BEFORE UPDATE OR DELETE ON bm.evidence_intake_declarations
FOR EACH ROW EXECUTE FUNCTION bm.reject_immutable_change();

CREATE INDEX evidence_intake_declaration_digest_idx
  ON bm.evidence_intake_declarations
    (tenant_id, declared_checksum_sha256, declared_byte_size, evidence_id);

ALTER TABLE bm.evidence_intake_declarations ENABLE ROW LEVEL SECURITY;
ALTER TABLE bm.evidence_intake_declarations FORCE ROW LEVEL SECURITY;

-- The existing NOLOGIN queue executor is also the already-reviewed Foundation
-- command executor. Runtime roles cannot assume it and receive only fixed
-- function entry points.
GRANT SELECT ON bm_auth.users, bm_auth.platform_administrators TO bm_queue_executor;
GRANT EXECUTE ON FUNCTION bm.current_tenant_id(), bm.current_actor_id(),
  bm.current_support_grant_id(), bm.is_active_platform_administrator(uuid)
  TO bm_queue_executor;
GRANT SELECT ON bm.locations, bm.tenant_memberships, bm.employee_location_assignments,
  bm.permission_grants, bm.support_grants TO bm_queue_executor;
GRANT SELECT, INSERT, UPDATE ON bm.idempotency_records TO bm_queue_executor;
GRANT SELECT, INSERT ON bm.audit_events TO bm_queue_executor;
GRANT SELECT, INSERT, UPDATE ON bm.evidence_objects TO bm_queue_executor;
GRANT SELECT, INSERT, UPDATE ON bm.evidence_object_versions TO bm_queue_executor;
-- UPDATE is needed only for row-lock authority (`FOR SHARE`); the immutable
-- trigger rejects every actual UPDATE/DELETE.
GRANT SELECT, INSERT, UPDATE ON bm.evidence_intake_declarations TO bm_queue_executor;

CREATE POLICY foundation_command_access ON bm.locations
  TO bm_queue_executor USING (true) WITH CHECK (true);
CREATE POLICY foundation_command_access ON bm.tenant_memberships
  TO bm_queue_executor USING (true) WITH CHECK (true);
CREATE POLICY foundation_command_access ON bm.employee_location_assignments
  TO bm_queue_executor USING (true) WITH CHECK (true);
CREATE POLICY foundation_command_access ON bm.permission_grants
  TO bm_queue_executor USING (true) WITH CHECK (true);
CREATE POLICY foundation_command_access ON bm.support_grants
  TO bm_queue_executor USING (true) WITH CHECK (true);
CREATE POLICY foundation_command_access ON bm.idempotency_records
  TO bm_queue_executor USING (true) WITH CHECK (true);
CREATE POLICY foundation_command_access ON bm.audit_events
  TO bm_queue_executor USING (true) WITH CHECK (true);
CREATE POLICY foundation_command_access ON bm.evidence_intake_declarations
  TO bm_queue_executor USING (true) WITH CHECK (true);
CREATE POLICY foundation_command_write ON bm.evidence_objects
  TO bm_queue_executor USING (true) WITH CHECK (true);
CREATE POLICY foundation_command_write ON bm.evidence_object_versions
  TO bm_queue_executor USING (true) WITH CHECK (true);

-- Resolve the existing recursive BM-007 delegation chain. A role label alone
-- grants nothing: the final actor must hold an effective evidence permission.
CREATE FUNCTION bm.evidence_business_permission_allows(
  row_tenant_id uuid,
  row_location_id uuid,
  required_feature text,
  required_action text,
  required_field text
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  WITH RECURSIVE candidate AS (
    SELECT grant_row.*, membership.user_id, membership.role AS membership_role,
           membership.protected_primary, membership.status AS membership_status
      FROM bm.permission_grants AS grant_row
      JOIN bm.tenant_memberships AS membership
        ON membership.tenant_id = grant_row.tenant_id
       AND membership.id = grant_row.membership_id
     WHERE grant_row.tenant_id = row_tenant_id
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
         (parent.location_id IS NULL AND child.feature = 'evidence' AND child.location_id IS NOT NULL)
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
     WHERE grant_row.user_id = bm.current_actor_id()
       AND grant_row.membership_role IN ('primary_owner', 'partner', 'manager')
       AND grant_row.feature = required_feature
       AND required_action = ANY(grant_row.actions)
       AND (grant_row.location_id IS NULL OR grant_row.location_id = row_location_id)
       AND ('*' = ANY(grant_row.fields) OR required_field = ANY(grant_row.fields))
  )
$$;

CREATE FUNCTION bm.evidence_action_authorized(
  row_tenant_id uuid,
  row_location_id uuid,
  required_action text,
  required_field text,
  row_sensitivity text
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT row_tenant_id = bm.current_tenant_id()
    AND row_location_id IS NOT NULL
    AND bm.current_actor_id() IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM bm_auth.users AS identity
       WHERE identity.id = bm.current_actor_id() AND identity.status = 'active'
    )
    AND (
      (
        bm.current_support_grant_id() IS NULL
        AND bm.evidence_business_permission_allows(
          row_tenant_id, row_location_id, 'evidence', required_action, required_field
        )
        AND (
          required_action <> 'view' OR row_sensitivity = 'operational' OR
          (row_sensitivity IN ('payroll', 'mixed') AND
            bm.evidence_business_permission_allows(
              row_tenant_id, row_location_id, 'payroll', 'view', required_field
            ))
        )
      ) OR (
        bm.current_support_grant_id() IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM bm.support_grants AS support
           WHERE support.tenant_id = row_tenant_id
             AND support.id = bm.current_support_grant_id()
             AND support.administrator_user_id = bm.current_actor_id()
             AND support.status = 'approved'
             AND support.starts_at <= statement_timestamp()
             AND statement_timestamp() < support.ends_at
             AND row_location_id = ANY(support.locations)
             AND 'evidence' = ANY(support.features)
             AND required_action = ANY(support.actions)
             AND ('*' = ANY(support.fields) OR required_field = ANY(support.fields))
             AND (support.mode = 'FULL' OR required_action IN ('view', 'export'))
             AND (
               required_action <> 'view' OR row_sensitivity = 'operational' OR
               (row_sensitivity IN ('payroll', 'mixed') AND 'payroll' = ANY(support.features))
             )
        )
        AND bm.is_active_platform_administrator(bm.current_actor_id())
      )
    )
$$;

-- Preserve the public database-package helper signature while tightening it to
-- explicit evidence permissions. Tenant-wide NULL scope remains fail-closed.
CREATE OR REPLACE FUNCTION bm.evidence_actor_authorized(
  row_tenant_id uuid,
  row_location_id uuid
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT bm.evidence_action_authorized(
    row_tenant_id, row_location_id, 'view', 'evidence', 'operational'
  )
$$;

DROP POLICY evidence_business_actor_read ON bm.evidence_objects;
DROP POLICY evidence_business_actor_insert ON bm.evidence_objects;
DROP POLICY evidence_business_actor_update ON bm.evidence_objects;
CREATE POLICY evidence_application_read ON bm.evidence_objects
  FOR SELECT TO bm_app
  USING (
    bm.evidence_action_authorized(
      tenant_id, location_id, 'view', 'evidence', sensitivity
    )
  );

DROP POLICY evidence_version_business_actor_read ON bm.evidence_object_versions;
DROP POLICY evidence_version_business_actor_insert ON bm.evidence_object_versions;
CREATE POLICY evidence_version_application_read ON bm.evidence_object_versions
  FOR SELECT TO bm_app
  USING (
    tenant_id = bm.current_tenant_id() AND EXISTS (
      SELECT 1 FROM bm.evidence_objects AS evidence
       WHERE evidence.tenant_id = evidence_object_versions.tenant_id
         AND evidence.id = evidence_object_versions.evidence_id
    )
  );

CREATE POLICY evidence_declaration_application_read ON bm.evidence_intake_declarations
  FOR SELECT TO bm_app
  USING (
    tenant_id = bm.current_tenant_id() AND EXISTS (
      SELECT 1 FROM bm.evidence_objects AS evidence
       WHERE evidence.tenant_id = evidence_intake_declarations.tenant_id
         AND evidence.id = evidence_intake_declarations.evidence_id
    )
  );

-- Runtime creation and lifecycle/version mutation are command-only.
REVOKE INSERT, UPDATE, DELETE ON bm.evidence_objects FROM bm_app, PUBLIC;
REVOKE INSERT, UPDATE, DELETE ON bm.evidence_object_versions FROM bm_app, PUBLIC;
REVOKE INSERT, UPDATE, DELETE ON bm.evidence_intake_declarations FROM bm_app, PUBLIC;
GRANT SELECT ON bm.evidence_intake_declarations TO bm_app;

CREATE FUNCTION bm.require_evidence_command_context(
  requested_location_id uuid,
  required_action text,
  required_field text,
  requested_sensitivity text
)
RETURNS TABLE (tenant_id uuid, actor_id uuid, support_grant_id uuid)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  resolved_tenant_id uuid;
  resolved_actor_id uuid;
  resolved_support_grant_id uuid;
BEGIN
  IF current_setting('role', true) IS DISTINCT FROM 'bm_app' OR
     NOT pg_has_role(session_user, 'bm_app', 'MEMBER') OR
     pg_has_role(session_user, 'bm_worker', 'MEMBER') OR
     pg_has_role(session_user, 'bm_queue_executor', 'MEMBER') THEN
    RAISE EXCEPTION 'Evidence commands require an authenticated application principal'
      USING ERRCODE = '42501';
  END IF;

  resolved_tenant_id := bm.current_tenant_id();
  resolved_actor_id := bm.current_actor_id();
  resolved_support_grant_id := bm.current_support_grant_id();
  IF resolved_tenant_id IS NULL OR resolved_actor_id IS NULL OR requested_location_id IS NULL OR
     NOT EXISTS (
       SELECT 1 FROM bm.locations AS location
        WHERE location.tenant_id = resolved_tenant_id AND location.id = requested_location_id
     ) OR NOT bm.evidence_action_authorized(
       resolved_tenant_id, requested_location_id, required_action, required_field, requested_sensitivity
     ) THEN
    RAISE EXCEPTION 'Evidence command scope is not authorized' USING ERRCODE = '42501';
  END IF;
  tenant_id := resolved_tenant_id;
  actor_id := resolved_actor_id;
  support_grant_id := resolved_support_grant_id;
  RETURN NEXT;
END
$$;

CREATE FUNCTION bm.evidence_command_hash(command_payload jsonb)
RETURNS text
LANGUAGE sql
IMMUTABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT encode(sha256(convert_to(command_payload::text, 'UTF8')), 'hex')
$$;

CREATE FUNCTION bm.reserve_evidence_command(
  command_operation text,
  command_key text,
  command_payload jsonb
)
RETURNS TABLE (replayed boolean, stored_response jsonb)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  context_tenant uuid := bm.current_tenant_id();
  context_actor uuid := bm.current_actor_id();
  expected_hash text := bm.evidence_command_hash(command_payload);
  existing record;
  inserted_rows integer;
BEGIN
  IF command_operation IS NULL OR command_operation !~ '^evidence\.[a-z_]+$' OR
     command_key IS NULL OR length(command_key) NOT BETWEEN 1 AND 128 OR
     command_key ~ '[[:cntrl:]]' OR jsonb_typeof(command_payload) <> 'object' THEN
    RAISE EXCEPTION 'Evidence idempotency command is invalid' USING ERRCODE = '22023';
  END IF;

  INSERT INTO bm.idempotency_records
    (tenant_id, actor_id, operation, idempotency_key, request_hash, status)
  VALUES
    (context_tenant, context_actor, command_operation, command_key, expected_hash, 'in_progress')
  ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS inserted_rows = ROW_COUNT;
  IF inserted_rows = 1 THEN
    replayed := false;
    stored_response := NULL;
    RETURN NEXT;
    RETURN;
  END IF;

  SELECT record.request_hash, record.status, record.response
    INTO existing
    FROM bm.idempotency_records AS record
   WHERE record.tenant_id = context_tenant
     AND record.actor_id = context_actor
     AND record.operation = command_operation
     AND record.idempotency_key = command_key
   FOR UPDATE;
  IF NOT FOUND OR existing.request_hash <> expected_hash THEN
    RAISE EXCEPTION 'Idempotency key conflicts with a different evidence command'
      USING ERRCODE = '23505';
  END IF;
  IF existing.status <> 'completed' OR existing.response IS NULL THEN
    RAISE EXCEPTION 'Evidence command is still in progress' USING ERRCODE = '55000';
  END IF;
  replayed := true;
  stored_response := existing.response;
  RETURN NEXT;
END
$$;

CREATE FUNCTION bm.complete_evidence_command(
  command_operation text,
  command_key text,
  command_response jsonb
)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  changed_rows integer;
BEGIN
  UPDATE bm.idempotency_records AS record
     SET status = 'completed', response = command_response,
         completed_at = transaction_timestamp()
   WHERE record.tenant_id = bm.current_tenant_id()
     AND record.actor_id = bm.current_actor_id()
     AND record.operation = command_operation
     AND record.idempotency_key = command_key
     AND record.status = 'in_progress';
  GET DIAGNOSTICS changed_rows = ROW_COUNT;
  IF changed_rows <> 1 THEN
    RAISE EXCEPTION 'Evidence idempotency completion changed concurrently'
      USING ERRCODE = '40001';
  END IF;
END
$$;

CREATE FUNCTION bm.start_evidence_intake(
  requested_location_id uuid,
  original_filename text,
  declared_media_type text,
  declared_byte_size bigint,
  declared_checksum_sha256 text,
  evidence_purpose text,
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
  idempotency record;
  command_payload jsonb;
  created_evidence_id uuid := gen_random_uuid();
  audit_id uuid := gen_random_uuid();
  evidence_sensitivity text := CASE WHEN evidence_purpose = 'entry_attachment'
    THEN 'unknown' ELSE 'operational' END;
  response jsonb;
BEGIN
  SELECT * INTO STRICT context FROM bm.require_evidence_command_context(
    requested_location_id, 'create', 'evidence', evidence_sensitivity
  );
  command_payload := jsonb_build_object(
    'location_id', requested_location_id::text,
    'original_filename', original_filename,
    'declared_media_type', declared_media_type,
    'declared_byte_size', declared_byte_size,
    'declared_checksum_sha256', declared_checksum_sha256,
    'purpose', evidence_purpose
  );
  SELECT * INTO STRICT idempotency
    FROM bm.reserve_evidence_command('evidence.start_intake', command_key, command_payload);
  IF idempotency.replayed THEN
    RETURN idempotency.stored_response;
  END IF;

  INSERT INTO bm.evidence_objects
    (tenant_id, id, location_id, purpose, source_kind, sensitivity, status,
     created_by_actor_id, retention_record_type, archive_after)
  VALUES
    (context.tenant_id, created_evidence_id, requested_location_id, evidence_purpose,
     'manual_upload', evidence_sensitivity, 'awaiting_content', context.actor_id,
     'evidence', transaction_timestamp() + interval '3 years');

  INSERT INTO bm.evidence_intake_declarations
    (tenant_id, evidence_id, original_filename, declared_media_type,
     declared_byte_size, declared_checksum_sha256, created_by_actor_id)
  VALUES
    (context.tenant_id, created_evidence_id, original_filename, declared_media_type,
     declared_byte_size, declared_checksum_sha256, context.actor_id);

  INSERT INTO bm.audit_events
    (tenant_id, id, location_id, actor_id, actor_kind, support_grant_id,
     action, record_type, record_id, record_version, details)
  VALUES
    (context.tenant_id, audit_id, requested_location_id, context.actor_id,
     CASE WHEN context.support_grant_id IS NULL THEN 'user' ELSE 'support' END,
     context.support_grant_id, 'evidence.intake_started', 'evidence',
     created_evidence_id, 1,
     jsonb_build_object('source', 'bm-008-foundation', 'status', 'awaiting_content'));

  response := jsonb_build_object(
    'id', created_evidence_id, 'version', 1, 'state', 'awaiting_content'
  );
  PERFORM bm.complete_evidence_command('evidence.start_intake', command_key, response);
  RETURN response;
END
$$;

ALTER FUNCTION bm.evidence_business_permission_allows(uuid, uuid, text, text, text)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.evidence_action_authorized(uuid, uuid, text, text, text)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.evidence_actor_authorized(uuid, uuid) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.require_evidence_command_context(uuid, text, text, text)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.evidence_command_hash(jsonb) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.reserve_evidence_command(text, text, jsonb) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.complete_evidence_command(text, text, jsonb) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.start_evidence_intake(uuid, text, text, bigint, text, text, text)
  OWNER TO bm_queue_executor;

REVOKE EXECUTE ON FUNCTION
  bm.evidence_business_permission_allows(uuid, uuid, text, text, text) FROM PUBLIC, bm_worker;
REVOKE EXECUTE ON FUNCTION
  bm.evidence_action_authorized(uuid, uuid, text, text, text) FROM PUBLIC, bm_worker;
REVOKE EXECUTE ON FUNCTION bm.evidence_actor_authorized(uuid, uuid) FROM PUBLIC, bm_worker;
REVOKE EXECUTE ON FUNCTION
  bm.require_evidence_command_context(uuid, text, text, text) FROM PUBLIC, bm_worker;
REVOKE EXECUTE ON FUNCTION bm.evidence_command_hash(jsonb) FROM PUBLIC, bm_worker;
REVOKE EXECUTE ON FUNCTION bm.reserve_evidence_command(text, text, jsonb) FROM PUBLIC, bm_worker;
REVOKE EXECUTE ON FUNCTION bm.complete_evidence_command(text, text, jsonb) FROM PUBLIC, bm_worker;
REVOKE EXECUTE ON FUNCTION
  bm.start_evidence_intake(uuid, text, text, bigint, text, text, text) FROM PUBLIC, bm_worker;

GRANT EXECUTE ON FUNCTION bm.evidence_actor_authorized(uuid, uuid) TO bm_app;
GRANT EXECUTE ON FUNCTION
  bm.evidence_action_authorized(uuid, uuid, text, text, text) TO bm_app;
GRANT EXECUTE ON FUNCTION
  bm.start_evidence_intake(uuid, text, text, bigint, text, text, text) TO bm_app;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
