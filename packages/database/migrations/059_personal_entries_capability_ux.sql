-- Personal own-entry history and mutation authority.
-- Forward-only: migrations 001-058 remain immutable.

DO $migration$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bm_queue_executor') THEN
    RAISE EXCEPTION '059 requires the isolated executor role';
  END IF;
  -- Some bounded integration fixtures apply the reviewed SQL files directly
  -- rather than through the migrator. PostgreSQL resolves a relation mentioned
  -- in a combined boolean expression even when to_regclass returned NULL, so
  -- keep the history lookup in a separately prepared statement.
  IF to_regclass('bm_migrations.applied') IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM bm_migrations.applied
       WHERE name = '058_employee_operations_defaults_and_schedule_picker.sql'
    ) THEN
      RAISE EXCEPTION '059 requires the reviewed 058 boundary';
    END IF;
  END IF;
  IF pg_has_role('bm_app', 'bm_queue_executor', 'MEMBER') OR
     pg_has_role('bm_worker', 'bm_queue_executor', 'MEMBER') THEN
    RAISE EXCEPTION '059: runtime roles must not assume bm_queue_executor';
  END IF;
END
$migration$;

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

-- This resolver deliberately does not consult employee-location assignment
-- state. It is usable only for an active membership's immutable own records,
-- and retains the exact action/field/location and delegation-chain checks.
CREATE FUNCTION bm.resolve_personal_operations_authority(
  context_tenant_id uuid,
  context_actor_id uuid,
  context_membership_id uuid,
  context_membership_role text,
  requested_location_id uuid,
  requested_action text,
  requested_fields text[],
  policy_instant timestamptz
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE authority_row record;
BEGIN
  IF context_tenant_id IS NULL OR context_actor_id IS NULL OR
     context_membership_id IS NULL OR requested_location_id IS NULL OR
     requested_action NOT IN ('view','edit','cancel') OR requested_fields IS NULL OR
     cardinality(requested_fields) = 0 OR array_position(requested_fields, NULL) IS NOT NULL OR
     NOT EXISTS (
       SELECT 1 FROM bm.tenant_memberships AS membership
        WHERE membership.tenant_id = context_tenant_id
          AND membership.id = context_membership_id
          AND membership.user_id = context_actor_id
          AND membership.role = context_membership_role
          AND membership.status = 'active'
     ) THEN
    RETURN jsonb_build_object('allowed', false);
  END IF;

  WITH RECURSIVE candidate AS (
    SELECT permission.*, membership.user_id,
           membership.role AS membership_role, membership.protected_primary
      FROM bm.permission_grants AS permission
      JOIN bm.tenant_memberships AS membership
        ON membership.tenant_id = permission.tenant_id
       AND membership.id = permission.membership_id
     WHERE permission.tenant_id = context_tenant_id
       AND membership.status = 'active'
       AND permission.revoked_at IS NULL
       AND permission.starts_at <= policy_instant
       AND (permission.ends_at IS NULL OR policy_instant < permission.ends_at)
  ), effective AS (
    SELECT permission.* FROM candidate AS permission
     WHERE permission.grant_source = 'role_template'
       AND permission.location_id IS NULL
       AND permission.feature = 'operations'
       AND permission.membership_role = 'primary_owner'
       AND permission.protected_primary
    UNION
    SELECT child.* FROM candidate AS child
      JOIN effective AS parent
        ON parent.membership_id = child.granted_by_membership_id
     WHERE child.grant_source = 'owner_delegation'
       AND parent.can_delegate
       AND parent.feature = child.feature
       AND child.feature = 'operations'
       AND (parent.location_id IS NULL OR parent.location_id = child.location_id)
       AND child.actions <@ parent.actions
       AND ('*' = ANY(parent.fields) OR child.fields <@ parent.fields)
  )
  SELECT permission.id, permission.version
    INTO authority_row
    FROM effective AS permission
   WHERE permission.membership_id = context_membership_id
     AND permission.user_id = context_actor_id
     AND permission.membership_role = context_membership_role
     AND (permission.location_id IS NULL OR permission.location_id = requested_location_id)
     AND requested_action = ANY(permission.actions)
     AND ('*' = ANY(permission.fields) OR requested_fields <@ permission.fields)
   ORDER BY permission.location_id NULLS FIRST, permission.id
   LIMIT 1;

  IF NOT FOUND THEN RETURN jsonb_build_object('allowed', false); END IF;
  RETURN jsonb_build_object(
    'allowed', true,
    'authorityKind', 'personal_operations_permission',
    'authorityId', authority_row.id,
    'authorityVersion', authority_row.version,
    'employeeLocationId', NULL
  );
END
$$;

CREATE FUNCTION bm.personal_operations_authority_fence(
  context_tenant_id uuid,
  context_actor_id uuid,
  context_membership_id uuid,
  context_membership_role text,
  policy_instant timestamptz
)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  WITH RECURSIVE candidate AS (
    SELECT permission.*, membership.user_id,
           membership.role AS membership_role, membership.protected_primary
      FROM bm.permission_grants AS permission
      JOIN bm.tenant_memberships AS membership
        ON membership.tenant_id = permission.tenant_id
       AND membership.id = permission.membership_id
     WHERE permission.tenant_id = context_tenant_id
       AND membership.status = 'active'
       AND permission.revoked_at IS NULL
       AND permission.starts_at <= policy_instant
       AND (permission.ends_at IS NULL OR policy_instant < permission.ends_at)
  ), effective AS (
    SELECT permission.* FROM candidate AS permission
     WHERE permission.grant_source = 'role_template'
       AND permission.location_id IS NULL
       AND permission.feature = 'operations'
       AND permission.membership_role = 'primary_owner'
       AND permission.protected_primary
    UNION
    SELECT child.* FROM candidate AS child
      JOIN effective AS parent ON parent.membership_id = child.granted_by_membership_id
     WHERE child.grant_source = 'owner_delegation'
       AND parent.can_delegate AND parent.feature = child.feature
       AND child.feature = 'operations'
       AND (parent.location_id IS NULL OR parent.location_id = child.location_id)
       AND child.actions <@ parent.actions
       AND ('*' = ANY(parent.fields) OR child.fields <@ parent.fields)
  ), material AS (
    SELECT permission.id::text || ':' || permission.version::text || ':' ||
           COALESCE(permission.location_id::text, '*') || ':' ||
           array_to_string(permission.actions, ',') || ':' ||
           array_to_string(permission.fields, ',') AS value
      FROM effective AS permission
     WHERE permission.membership_id = context_membership_id
       AND permission.user_id = context_actor_id
       AND permission.membership_role = context_membership_role
  )
  SELECT encode(sha256(convert_to(COALESCE(string_agg(value, '|' ORDER BY value), ''), 'UTF8')), 'hex')
    FROM material
$$;

-- A personal evidence intake is bound to one immutable own record before any
-- bytes are accepted. The binding is not a location grant and never appears in
-- general evidence discovery.
CREATE TABLE bm.personal_entry_evidence_bindings (
  tenant_id uuid NOT NULL,
  evidence_id uuid NOT NULL,
  operation_record_id uuid NOT NULL,
  actor_membership_id uuid NOT NULL,
  created_by_actor_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id,evidence_id),
  FOREIGN KEY (tenant_id,evidence_id,created_by_actor_id)
    REFERENCES bm.evidence_objects(tenant_id,id,created_by_actor_id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id,operation_record_id)
    REFERENCES bm.operation_records(tenant_id,id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id,actor_membership_id)
    REFERENCES bm.tenant_memberships(tenant_id,id) ON DELETE RESTRICT
);
CREATE INDEX personal_entry_evidence_record_idx
  ON bm.personal_entry_evidence_bindings(tenant_id,operation_record_id,evidence_id);
CREATE TRIGGER personal_entry_evidence_bindings_immutable
BEFORE UPDATE OR DELETE ON bm.personal_entry_evidence_bindings
FOR EACH ROW EXECUTE FUNCTION bm.reject_immutable_change();
ALTER TABLE bm.personal_entry_evidence_bindings ENABLE ROW LEVEL SECURITY;
ALTER TABLE bm.personal_entry_evidence_bindings FORCE ROW LEVEL SECURITY;
GRANT SELECT,INSERT ON bm.personal_entry_evidence_bindings TO bm_queue_executor;
CREATE POLICY personal_entry_evidence_executor_access
  ON bm.personal_entry_evidence_bindings TO bm_queue_executor
  USING (true) WITH CHECK (true);

CREATE FUNCTION bm.personal_entry_record_action_allowed(
  context_tenant_id uuid, context_actor_id uuid, context_membership_id uuid,
  context_membership_role text, requested_record_id uuid,
  requested_action text, authoritative_instant timestamptz
)
RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog
AS $$
DECLARE stable bm.operation_records%ROWTYPE; authority jsonb; payout_projection jsonb;
BEGIN
  IF requested_action NOT IN ('view','edit') THEN RETURN false; END IF;
  SELECT record.* INTO stable FROM bm.operation_records AS record
   WHERE record.tenant_id=context_tenant_id AND record.id=requested_record_id
     AND record.kind IN ('safe_drop','payout')
     AND record.original_author_kind='tenant_membership'
     AND record.original_author_id=context_membership_id;
  IF NOT FOUND THEN RETURN false; END IF;
  authority:=bm.resolve_personal_operations_authority(
    context_tenant_id,context_actor_id,context_membership_id,context_membership_role,
    stable.location_id,requested_action,ARRAY['operations.*']::text[],authoritative_instant
  );
  IF COALESCE((authority->>'allowed')::boolean,false) IS NOT TRUE THEN RETURN false; END IF;
  IF requested_action='view' THEN RETURN true; END IF;
  IF stable.current_state<>'active' OR stable.source_kind<>'manual' OR
     authoritative_instant>=stable.first_saved_at+interval '36 hours' THEN RETURN false; END IF;
  IF stable.kind='payout' THEN
    payout_projection:=bm.project_payout_revision(
      context_tenant_id,stable.id,stable.current_revision_id,context_actor_id,
      context_membership_id,context_membership_role,NULL
    );
    IF payout_projection IS NULL OR payout_projection->>'projection'='creator_amount' THEN
      RETURN false;
    END IF;
  END IF;
  RETURN true;
END
$$;

CREATE FUNCTION bm.start_personal_entry_evidence_intake(
  requested_session_id uuid, requested_record_id uuid,
  original_filename text, declared_media_type text, declared_byte_size bigint,
  declared_checksum_sha256 text, evidence_purpose text, command_key text
)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog
AS $$
DECLARE context record; stable bm.operation_records%ROWTYPE; replay record;
  command_payload jsonb; evidence_id uuid:=gen_random_uuid(); audit_id uuid:=gen_random_uuid();
  response jsonb;
BEGIN
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id,NULL);
  IF NOT FOUND OR context.membership_id IS NULL OR context.support_grant_id IS NOT NULL OR
     evidence_purpose<>'entry_attachment' OR original_filename IS NULL OR
     length(original_filename) NOT BETWEEN 1 AND 255 OR length(btrim(original_filename))=0 OR
     original_filename IN ('.','..') OR position('/' IN original_filename)>0 OR
     position(chr(92) IN original_filename)>0 OR original_filename~'[[:cntrl:]]' OR
     declared_media_type NOT IN ('application/pdf','image/jpeg','image/png','text/csv') OR
     declared_byte_size NOT BETWEEN 1 AND 20971520 OR
     declared_checksum_sha256!~'^[a-f0-9]{64}$' OR
     NOT bm.personal_entry_record_action_allowed(
       context.tenant_id,context.actor_id,context.membership_id,context.membership_role,
       requested_record_id,'edit',statement_timestamp()
     ) THEN RAISE EXCEPTION 'personal entry evidence intake not authorized' USING ERRCODE='42501';
  END IF;
  SELECT record.* INTO stable FROM bm.operation_records AS record
   WHERE record.tenant_id=context.tenant_id AND record.id=requested_record_id;
  command_payload:=jsonb_build_object(
    'record_id',requested_record_id,'original_filename',original_filename,
    'declared_media_type',declared_media_type,'declared_byte_size',declared_byte_size,
    'declared_checksum_sha256',declared_checksum_sha256,'purpose',evidence_purpose
  );
  SELECT * INTO replay FROM bm.reserve_operations_command(
    context.tenant_id,context.actor_id,'evidence.start_intake',command_key,command_payload
  );
  IF replay.replayed THEN RETURN replay.stored_response; END IF;
  INSERT INTO bm.evidence_objects
    (tenant_id,id,location_id,purpose,source_kind,sensitivity,status,
     created_by_actor_id,retention_record_type,archive_after)
  VALUES
    (context.tenant_id,evidence_id,stable.location_id,'entry_attachment','manual_upload',
     'operational','awaiting_content',context.actor_id,'evidence',
     transaction_timestamp()+interval '3 years');
  INSERT INTO bm.evidence_intake_declarations
    (tenant_id,evidence_id,original_filename,declared_media_type,
     declared_byte_size,declared_checksum_sha256,created_by_actor_id)
  VALUES
    (context.tenant_id,evidence_id,original_filename,declared_media_type,
     declared_byte_size,declared_checksum_sha256,context.actor_id);
  INSERT INTO bm.personal_entry_evidence_bindings
    (tenant_id,evidence_id,operation_record_id,actor_membership_id,created_by_actor_id)
  VALUES
    (context.tenant_id,evidence_id,requested_record_id,context.membership_id,context.actor_id);
  INSERT INTO bm.audit_events
    (tenant_id,id,location_id,actor_id,actor_kind,support_grant_id,
     action,record_type,record_id,record_version,details)
  VALUES
    (context.tenant_id,audit_id,stable.location_id,context.actor_id,'user',NULL,
     'evidence.intake_started','evidence',evidence_id,1,
     jsonb_build_object('source','personal-entry','status','awaiting_content',
                        'operation_record_id',requested_record_id));
  response:=jsonb_build_object('id',evidence_id,'version',1,'state','awaiting_content');
  PERFORM bm.complete_operations_command(
    context.tenant_id,context.actor_id,'evidence.start_intake',command_key,response
  );
  RETURN response;
END
$$;

CREATE FUNCTION bm.get_personal_entry_evidence_upload_context(
  requested_session_id uuid, requested_evidence_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog
AS $$
DECLARE context record; evidence bm.evidence_objects%ROWTYPE;
  declaration bm.evidence_intake_declarations%ROWTYPE; binding record;
  head bm.evidence_object_versions%ROWTYPE; next_version integer;
BEGIN
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id,NULL);
  IF NOT FOUND OR context.membership_id IS NULL OR context.support_grant_id IS NOT NULL THEN RETURN NULL; END IF;
  SELECT map.*,record.location_id INTO binding
    FROM bm.personal_entry_evidence_bindings AS map
    JOIN bm.operation_records AS record ON record.tenant_id=map.tenant_id
     AND record.id=map.operation_record_id
   WHERE map.tenant_id=context.tenant_id AND map.evidence_id=requested_evidence_id
     AND map.actor_membership_id=context.membership_id
     AND map.created_by_actor_id=context.actor_id
     AND bm.personal_entry_record_action_allowed(
       context.tenant_id,context.actor_id,context.membership_id,context.membership_role,
       map.operation_record_id,'edit',statement_timestamp()
     );
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT object.* INTO evidence FROM bm.evidence_objects AS object
   WHERE object.tenant_id=context.tenant_id AND object.id=requested_evidence_id
     AND object.location_id=binding.location_id AND object.purpose='entry_attachment'
     AND object.sensitivity='operational' AND object.created_by_actor_id=context.actor_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT intake.* INTO declaration FROM bm.evidence_intake_declarations AS intake
   WHERE intake.tenant_id=evidence.tenant_id AND intake.evidence_id=evidence.id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF evidence.status='awaiting_content' AND evidence.current_object_version IS NULL AND
     evidence.version=1 AND NOT EXISTS (
       SELECT 1 FROM bm.evidence_object_versions AS version
        WHERE version.tenant_id=evidence.tenant_id AND version.evidence_id=evidence.id
     ) THEN next_version:=1;
  ELSIF evidence.status IN ('quarantined','clean') AND evidence.current_object_version=1 AND
        ((evidence.status='quarantined' AND evidence.version>=2) OR
         (evidence.status='clean' AND evidence.version>=3)) THEN
    SELECT version.* INTO head FROM bm.evidence_object_versions AS version
     WHERE version.tenant_id=evidence.tenant_id AND version.evidence_id=evidence.id
       AND version.object_version=evidence.current_object_version;
    IF NOT FOUND OR (SELECT count(*) FROM bm.evidence_object_versions AS version
      WHERE version.tenant_id=evidence.tenant_id AND version.evidence_id=evidence.id)<>1 OR
      head.original_filename IS DISTINCT FROM declaration.original_filename OR
      head.media_type IS DISTINCT FROM declaration.declared_media_type OR
      head.byte_size IS DISTINCT FROM declaration.declared_byte_size OR
      head.checksum_sha256 IS DISTINCT FROM declaration.declared_checksum_sha256 THEN RETURN NULL; END IF;
    next_version:=NULL;
  ELSE RETURN NULL;
  END IF;
  RETURN jsonb_build_object(
    'metadataVersion',evidence.version,'currentObjectVersion',evidence.current_object_version,
    'nextObjectVersion',next_version,'purpose',evidence.purpose,
    'originalFilename',declaration.original_filename,
    'declaredMediaType',declaration.declared_media_type,
    'declaredByteSize',declaration.declared_byte_size,
    'declaredChecksumSha256',declaration.declared_checksum_sha256
  );
END
$$;

CREATE FUNCTION bm.get_personal_entry_evidence_content_replay(
  requested_session_id uuid, requested_evidence_id uuid, command_key text
)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog
AS $$
DECLARE context record; binding record; command record; object record;
BEGIN
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id,NULL);
  IF NOT FOUND OR context.membership_id IS NULL OR context.support_grant_id IS NOT NULL THEN
    RETURN jsonb_build_object('status','none');
  END IF;
  SELECT map.* INTO binding FROM bm.personal_entry_evidence_bindings AS map
   WHERE map.tenant_id=context.tenant_id AND map.evidence_id=requested_evidence_id
     AND map.actor_membership_id=context.membership_id AND map.created_by_actor_id=context.actor_id
     AND bm.personal_entry_record_action_allowed(
       context.tenant_id,context.actor_id,context.membership_id,context.membership_role,
       map.operation_record_id,'edit',statement_timestamp()
     );
  IF NOT FOUND THEN RETURN jsonb_build_object('status','none'); END IF;
  SELECT idempotency.* INTO command FROM bm.idempotency_records AS idempotency
   WHERE idempotency.tenant_id=context.tenant_id AND idempotency.actor_id=context.actor_id
     AND idempotency.operation='evidence.commit_content' AND idempotency.idempotency_key=command_key;
  IF NOT FOUND THEN RETURN jsonb_build_object('status','none'); END IF;
  IF command.status<>'completed' OR command.response IS NULL OR
     command.response->>'evidence_id' IS DISTINCT FROM requested_evidence_id::text THEN
    RETURN jsonb_build_object('status','conflict');
  END IF;
  SELECT version.* INTO object FROM bm.evidence_object_versions AS version
   WHERE version.tenant_id=context.tenant_id AND version.evidence_id=requested_evidence_id
     AND version.object_version=(command.response->>'object_version')::integer;
  IF NOT FOUND THEN RETURN jsonb_build_object('status','conflict'); END IF;
  RETURN jsonb_build_object(
    'status','replay','expectedEvidenceVersion',(command.response->>'evidence_version')::integer-1,
    'objectVersion',object.object_version,'actualMediaType',object.media_type,
    'actualByteSize',object.byte_size,'actualChecksumSha256',object.checksum_sha256,
    'storageProvider',object.storage_provider,'storageKey',object.storage_key,
    'providerObjectVersion',object.provider_object_version
  );
EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN
  RETURN jsonb_build_object('status','conflict');
END
$$;

CREATE FUNCTION bm.commit_personal_entry_evidence_content(
  requested_session_id uuid, requested_evidence_id uuid,
  expected_evidence_version integer, requested_object_version integer,
  actual_media_type text, actual_byte_size bigint, actual_checksum_sha256 text,
  requested_storage_provider text, requested_storage_key text,
  requested_provider_object_version text, command_key text
)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog
AS $$
DECLARE context record; binding record; evidence bm.evidence_objects%ROWTYPE;
  declaration bm.evidence_intake_declarations%ROWTYPE; replay record;
  command_payload jsonb; next_metadata_version integer;
  operation_id uuid:=gen_random_uuid(); audit_id uuid:=gen_random_uuid();
  outbox_event_id uuid:=gen_random_uuid(); response jsonb;
BEGIN
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id,NULL);
  IF NOT FOUND OR context.membership_id IS NULL OR context.support_grant_id IS NOT NULL THEN
    RAISE EXCEPTION 'personal evidence upload not authorized' USING ERRCODE='42501';
  END IF;
  SELECT map.*,record.location_id INTO binding
    FROM bm.personal_entry_evidence_bindings AS map
    JOIN bm.operation_records AS record ON record.tenant_id=map.tenant_id
     AND record.id=map.operation_record_id
   WHERE map.tenant_id=context.tenant_id AND map.evidence_id=requested_evidence_id
     AND map.actor_membership_id=context.membership_id AND map.created_by_actor_id=context.actor_id
     AND bm.personal_entry_record_action_allowed(
       context.tenant_id,context.actor_id,context.membership_id,context.membership_role,
       map.operation_record_id,'edit',statement_timestamp()
     );
  IF NOT FOUND THEN RAISE EXCEPTION 'personal evidence upload not authorized' USING ERRCODE='42501'; END IF;
  SELECT object.* INTO evidence FROM bm.evidence_objects AS object
   WHERE object.tenant_id=context.tenant_id AND object.id=requested_evidence_id
     AND object.location_id=binding.location_id AND object.purpose='entry_attachment'
     AND object.sensitivity='operational' AND object.created_by_actor_id=context.actor_id
   FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'personal evidence upload not authorized' USING ERRCODE='42501'; END IF;
  command_payload:=jsonb_build_object(
    'evidence_id',requested_evidence_id::text,
    'expected_evidence_version',expected_evidence_version,
    'object_version',requested_object_version,'actual_media_type',actual_media_type,
    'actual_byte_size',actual_byte_size,'actual_checksum_sha256',actual_checksum_sha256,
    'storage_provider',requested_storage_provider,'storage_key',requested_storage_key,
    'provider_object_version',requested_provider_object_version
  );
  SELECT * INTO replay FROM bm.reserve_operations_command(
    context.tenant_id,context.actor_id,'evidence.commit_content',command_key,command_payload
  );
  IF replay.replayed THEN RETURN replay.stored_response; END IF;
  SELECT intake.* INTO declaration FROM bm.evidence_intake_declarations AS intake
   WHERE intake.tenant_id=context.tenant_id AND intake.evidence_id=requested_evidence_id FOR SHARE;
  IF NOT FOUND OR evidence.version<>expected_evidence_version OR evidence.status<>'awaiting_content' OR
     requested_object_version<>1 OR evidence.current_object_version IS NOT NULL OR
     declaration.declared_media_type<>actual_media_type OR
     declaration.declared_byte_size<>actual_byte_size OR
     declaration.declared_checksum_sha256<>actual_checksum_sha256 THEN
    RAISE EXCEPTION 'personal evidence content state conflict' USING ERRCODE='40001';
  END IF;
  INSERT INTO bm.evidence_object_versions
    (tenant_id,evidence_id,object_version,original_filename,media_type,byte_size,
     checksum_sha256,storage_provider,storage_key,provider_object_version,created_by_actor_id)
  VALUES
    (context.tenant_id,requested_evidence_id,requested_object_version,
     declaration.original_filename,actual_media_type,actual_byte_size,
     actual_checksum_sha256,requested_storage_provider,requested_storage_key,
     requested_provider_object_version,context.actor_id);
  next_metadata_version:=evidence.version+1;
  UPDATE bm.evidence_objects SET current_object_version=requested_object_version,
         status='quarantined',version=next_metadata_version
   WHERE tenant_id=context.tenant_id AND id=requested_evidence_id
     AND version=expected_evidence_version;
  IF NOT FOUND THEN RAISE EXCEPTION 'personal evidence changed concurrently' USING ERRCODE='40001'; END IF;
  INSERT INTO bm.audit_events
    (tenant_id,id,location_id,actor_id,actor_kind,support_grant_id,
     action,record_type,record_id,record_version,details)
  VALUES
    (context.tenant_id,audit_id,binding.location_id,context.actor_id,'user',NULL,
     'evidence.content_committed','evidence',requested_evidence_id,next_metadata_version,
     jsonb_build_object('source','personal-entry','object_version',requested_object_version,
                        'status','quarantined','operation_record_id',binding.operation_record_id));
  INSERT INTO bm.outbox_events
    (tenant_id,id,location_id,aggregate_type,aggregate_id,aggregate_version,
     event_type,schema_version,payload)
  VALUES
    (context.tenant_id,outbox_event_id,binding.location_id,'evidence',requested_evidence_id,
     next_metadata_version,'internal.evidence.verify.v1',1,
     jsonb_build_object('evidence_id',requested_evidence_id::text,
                        'evidence_object_version',requested_object_version));
  INSERT INTO bm.outbox_deliveries(tenant_id,event_id,consumer)
  VALUES(context.tenant_id,outbox_event_id,'evidence-verify-job-enqueuer');
  INSERT INTO bm.evidence_async_operations
    (tenant_id,id,location_id,evidence_id,evidence_object_version,
     evidence_metadata_version,requested_by_actor_id,requested_support_grant_id,
     command_operation,command_idempotency_key)
  VALUES
    (context.tenant_id,operation_id,binding.location_id,requested_evidence_id,
     requested_object_version,next_metadata_version,context.actor_id,NULL,
     'evidence.commit_content',command_key);
  response:=jsonb_build_object(
    'evidence_id',requested_evidence_id,'evidence_version',next_metadata_version,
    'object_version',requested_object_version,'status','quarantined',
    'operation_id',operation_id,'audit_id',audit_id,'outbox_event_id',outbox_event_id
  );
  PERFORM bm.complete_operations_command(
    context.tenant_id,context.actor_id,'evidence.commit_content',command_key,response
  );
  RETURN response;
END
$$;

CREATE FUNCTION bm.get_personal_entry_evidence_record(
  requested_session_id uuid, requested_evidence_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog
AS $$
DECLARE context record; evidence bm.evidence_objects%ROWTYPE; record_id uuid;
  object bm.evidence_object_versions%ROWTYPE; declaration bm.evidence_intake_declarations%ROWTYPE;
BEGIN
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id,NULL);
  IF NOT FOUND OR context.membership_id IS NULL OR context.support_grant_id IS NOT NULL THEN RETURN NULL; END IF;
  SELECT candidate.operation_record_id INTO record_id FROM (
    SELECT map.operation_record_id
      FROM bm.personal_entry_evidence_bindings AS map
     WHERE map.tenant_id=context.tenant_id AND map.evidence_id=requested_evidence_id
       AND map.actor_membership_id=context.membership_id AND map.created_by_actor_id=context.actor_id
       AND bm.personal_entry_record_action_allowed(
         context.tenant_id,context.actor_id,context.membership_id,context.membership_role,
         map.operation_record_id,'edit',statement_timestamp()
       )
    UNION
    SELECT revision.operation_record_id
      FROM bm.operation_revision_evidence AS link
      JOIN bm.operation_record_revisions AS revision
        ON revision.tenant_id=link.tenant_id AND revision.id=link.operation_revision_id
     WHERE link.tenant_id=context.tenant_id AND link.evidence_id=requested_evidence_id
       AND bm.personal_entry_record_action_allowed(
         context.tenant_id,context.actor_id,context.membership_id,context.membership_role,
         revision.operation_record_id,'view',statement_timestamp()
       )
  ) AS candidate LIMIT 1;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT item.* INTO evidence FROM bm.evidence_objects AS item
   WHERE item.tenant_id=context.tenant_id AND item.id=requested_evidence_id
     AND item.purpose='entry_attachment' AND item.sensitivity='operational';
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT version.* INTO object FROM bm.evidence_object_versions AS version
   WHERE version.tenant_id=evidence.tenant_id AND version.evidence_id=evidence.id
     AND version.object_version=evidence.current_object_version;
  SELECT intake.* INTO declaration FROM bm.evidence_intake_declarations AS intake
   WHERE intake.tenant_id=evidence.tenant_id AND intake.evidence_id=evidence.id;
  RETURN jsonb_build_object(
    'id',evidence.id,'version',evidence.version,'locationId',evidence.location_id,
    'createdBy',evidence.created_by_actor_id,'createdAt',evidence.created_at,
    'status',evidence.status,'sensitivity',evidence.sensitivity,
    'sourceKind',evidence.source_kind,'purpose',evidence.purpose,
    'objectVersion',object.object_version,'filename',object.original_filename,
    'mediaType',object.media_type,'byteSize',object.byte_size::text,
    'sha256',object.checksum_sha256,'storageProvider',object.storage_provider,
    'storageKey',object.storage_key,'providerObjectVersion',object.provider_object_version,
    'declaredFilename',declaration.original_filename,
    'declaredMediaType',declaration.declared_media_type,
    'declaredByteSize',declaration.declared_byte_size,
    'declaredSha256',declaration.declared_checksum_sha256
  );
END
$$;

CREATE FUNCTION bm.record_personal_entry_evidence_reconciliation_marker(
  requested_session_id uuid, requested_evidence_id uuid, requested_object_version integer,
  requested_storage_provider text, requested_storage_key text,
  observed_byte_size bigint, observed_checksum_sha256 text,
  requested_provider_object_version text, command_key text
)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog
AS $$
DECLARE context record; binding record; replay record; command_payload jsonb;
  marker_id uuid:=gen_random_uuid(); audit_id uuid:=gen_random_uuid(); response jsonb;
BEGIN
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id,NULL);
  IF NOT FOUND OR context.membership_id IS NULL OR context.support_grant_id IS NOT NULL THEN
    RAISE EXCEPTION 'personal evidence reconciliation not authorized' USING ERRCODE='42501';
  END IF;
  SELECT map.*,record.location_id INTO binding
    FROM bm.personal_entry_evidence_bindings AS map
    JOIN bm.operation_records AS record ON record.tenant_id=map.tenant_id
     AND record.id=map.operation_record_id
   WHERE map.tenant_id=context.tenant_id AND map.evidence_id=requested_evidence_id
     AND map.actor_membership_id=context.membership_id AND map.created_by_actor_id=context.actor_id
     AND bm.personal_entry_record_action_allowed(
       context.tenant_id,context.actor_id,context.membership_id,context.membership_role,
       map.operation_record_id,'edit',statement_timestamp()
     );
  IF NOT FOUND OR requested_object_version<1 OR observed_byte_size NOT BETWEEN 1 AND 20971520 OR
     observed_checksum_sha256!~'^[a-f0-9]{64}$' THEN
    RAISE EXCEPTION 'personal evidence reconciliation not authorized' USING ERRCODE='42501';
  END IF;
  command_payload:=jsonb_build_object(
    'evidence_id',requested_evidence_id::text,'object_version',requested_object_version,
    'storage_provider',requested_storage_provider,'storage_key',requested_storage_key,
    'observed_byte_size',observed_byte_size,
    'observed_checksum_sha256',observed_checksum_sha256,
    'provider_object_version',requested_provider_object_version
  );
  SELECT * INTO replay FROM bm.reserve_operations_command(
    context.tenant_id,context.actor_id,'evidence.record_reconciliation',command_key,command_payload
  );
  IF replay.replayed THEN RETURN replay.stored_response; END IF;
  INSERT INTO bm.evidence_object_reconciliation_markers
    (tenant_id,id,evidence_id,object_version,storage_provider,storage_key,
     observed_byte_size,observed_checksum_sha256,provider_object_version,
     recorded_by_actor_id,recorded_support_grant_id)
  VALUES
    (context.tenant_id,marker_id,requested_evidence_id,requested_object_version,
     requested_storage_provider,requested_storage_key,observed_byte_size,
     observed_checksum_sha256,requested_provider_object_version,context.actor_id,NULL);
  INSERT INTO bm.audit_events
    (tenant_id,id,location_id,actor_id,actor_kind,support_grant_id,
     action,record_type,record_id,record_version,details)
  SELECT context.tenant_id,audit_id,binding.location_id,context.actor_id,'user',NULL,
         'evidence.reconciliation_recorded','evidence',requested_evidence_id,evidence.version,
         jsonb_build_object('source','personal-entry','object_version',requested_object_version,
                            'operation_record_id',binding.operation_record_id)
    FROM bm.evidence_objects AS evidence
   WHERE evidence.tenant_id=context.tenant_id AND evidence.id=requested_evidence_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'personal evidence was not found' USING ERRCODE='P0002'; END IF;
  response:=jsonb_build_object(
    'marker_id',marker_id,'evidence_id',requested_evidence_id,
    'object_version',requested_object_version
  );
  PERFORM bm.complete_operations_command(
    context.tenant_id,context.actor_id,'evidence.record_reconciliation',command_key,response
  );
  RETURN response;
END
$$;

CREATE FUNCTION bm.personal_entry_evidence_change_allowed(
  requested_session_id uuid, requested_record_id uuid, requested_evidence_ids uuid[]
)
RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog
AS $$
DECLARE context record; current_revision_id uuid; current_ids uuid[];
BEGIN
  IF requested_evidence_ids IS NULL OR cardinality(requested_evidence_ids)>20 OR
     array_position(requested_evidence_ids,NULL) IS NOT NULL OR
     cardinality(requested_evidence_ids)<>(
       SELECT count(DISTINCT requested.id) FROM unnest(requested_evidence_ids) AS requested(id)
     ) THEN
    RETURN false;
  END IF;
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id,NULL);
  IF NOT FOUND OR context.membership_id IS NULL OR context.support_grant_id IS NOT NULL OR
     NOT bm.personal_entry_record_action_allowed(
       context.tenant_id,context.actor_id,context.membership_id,context.membership_role,
       requested_record_id,'edit',statement_timestamp()
     ) THEN RETURN false; END IF;
  SELECT record.current_revision_id INTO current_revision_id FROM bm.operation_records AS record
   WHERE record.tenant_id=context.tenant_id AND record.id=requested_record_id;
  SELECT COALESCE(array_agg(link.evidence_id ORDER BY link.evidence_id),ARRAY[]::uuid[])
    INTO current_ids FROM bm.operation_revision_evidence AS link
   WHERE link.tenant_id=context.tenant_id AND link.operation_revision_id=current_revision_id;
  IF NOT current_ids<@requested_evidence_ids THEN RETURN false; END IF;
  RETURN NOT EXISTS (
    SELECT 1 FROM unnest(requested_evidence_ids) AS requested(id)
     WHERE requested.id<>ALL(current_ids) AND NOT EXISTS (
       SELECT 1 FROM bm.personal_entry_evidence_bindings AS map
       JOIN bm.evidence_objects AS evidence ON evidence.tenant_id=map.tenant_id
        AND evidence.id=map.evidence_id
        WHERE map.tenant_id=context.tenant_id AND map.evidence_id=requested.id
          AND map.operation_record_id=requested_record_id
          AND map.actor_membership_id=context.membership_id
          AND map.created_by_actor_id=context.actor_id
          AND evidence.location_id=(SELECT location_id FROM bm.operation_records
             WHERE tenant_id=context.tenant_id AND id=requested_record_id)
          AND evidence.purpose='entry_attachment' AND evidence.sensitivity='operational'
          AND evidence.status='clean' AND evidence.current_object_version IS NOT NULL
     )
  );
END
$$;

-- Payout correction historically required live evidence-view permission. A
-- personal correction may instead reuse every current link and add only clean
-- intake already bound to that same own record. The route installs the record
-- identity transaction-locally; this function independently proves it.
CREATE OR REPLACE FUNCTION bm.payout_validate_evidence(
  context_tenant_id uuid, context_actor_id uuid, context_support_grant_id uuid,
  requested_location_id uuid, normalized_evidence_ids uuid[]
)
RETURNS TABLE (evidence_id uuid, evidence_object_version integer)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog
AS $$
DECLARE prior_actor_setting text; prior_tenant_setting text; prior_support_setting text;
  configured_record text:=current_setting('app.personal_entry_record_id',true);
  personal_record_id uuid; personal_allowed boolean:=false; membership record;
BEGIN
  IF configured_record IS NOT NULL AND configured_record<>'' THEN
    BEGIN personal_record_id:=configured_record::uuid;
    EXCEPTION WHEN invalid_text_representation THEN personal_record_id:=NULL; END;
  END IF;
  IF personal_record_id IS NOT NULL AND context_support_grant_id IS NULL THEN
    SELECT member.id,member.role INTO membership FROM bm.tenant_memberships AS member
     WHERE member.tenant_id=context_tenant_id AND member.user_id=context_actor_id
       AND member.status='active';
    IF FOUND THEN
      SELECT EXISTS (
        SELECT 1 FROM bm.operation_records AS record
         WHERE record.tenant_id=context_tenant_id AND record.id=personal_record_id
           AND record.location_id=requested_location_id AND record.kind='payout'
           AND record.original_author_kind='tenant_membership'
           AND record.original_author_id=membership.id
           AND bm.personal_entry_record_action_allowed(
             context_tenant_id,context_actor_id,membership.id,membership.role,
             record.id,'edit',statement_timestamp()
           )
           AND NOT EXISTS (
             SELECT 1 FROM bm.operation_revision_evidence AS current_link
              WHERE current_link.tenant_id=context_tenant_id
                AND current_link.operation_revision_id=record.current_revision_id
                AND NOT (current_link.evidence_id=ANY(normalized_evidence_ids))
           )
           AND NOT EXISTS (
             SELECT 1 FROM unnest(normalized_evidence_ids) AS requested(id)
              WHERE NOT EXISTS (
                SELECT 1 FROM bm.operation_revision_evidence AS current_link
                 WHERE current_link.tenant_id=context_tenant_id
                   AND current_link.operation_revision_id=record.current_revision_id
                   AND current_link.evidence_id=requested.id
              ) AND NOT EXISTS (
                SELECT 1 FROM bm.personal_entry_evidence_bindings AS map
                JOIN bm.evidence_objects AS bound ON bound.tenant_id=map.tenant_id
                 AND bound.id=map.evidence_id
                 WHERE map.tenant_id=context_tenant_id AND map.evidence_id=requested.id
                   AND map.operation_record_id=record.id
                   AND map.actor_membership_id=membership.id
                   AND map.created_by_actor_id=context_actor_id
                   AND bound.location_id=requested_location_id
                   AND bound.purpose='entry_attachment' AND bound.sensitivity='operational'
                   AND bound.status='clean' AND bound.current_object_version IS NOT NULL
              )
           )
      ) INTO personal_allowed;
    END IF;
  END IF;
  prior_actor_setting:=current_setting('app.actor_id',true);
  prior_tenant_setting:=current_setting('app.tenant_id',true);
  prior_support_setting:=current_setting('app.support_grant_id',true);
  PERFORM set_config('app.actor_id',context_actor_id::text,true);
  PERFORM set_config('app.tenant_id',context_tenant_id::text,true);
  PERFORM set_config('app.support_grant_id',COALESCE(context_support_grant_id::text,''),true);
  RETURN QUERY
    SELECT evidence.id,evidence.current_object_version
      FROM bm.evidence_objects AS evidence
      JOIN bm.evidence_object_versions AS version
        ON version.tenant_id=evidence.tenant_id AND version.evidence_id=evidence.id
       AND version.object_version=evidence.current_object_version
     WHERE evidence.tenant_id=context_tenant_id
       AND evidence.location_id=requested_location_id
       AND evidence.id=ANY(normalized_evidence_ids)
       AND evidence.purpose='entry_attachment'
       AND evidence.sensitivity IN ('operational','payroll','mixed')
       AND evidence.status='clean'
       AND (personal_allowed OR bm.evidence_action_authorized(
         evidence.tenant_id,evidence.location_id,'view','evidence',evidence.sensitivity
       ))
     ORDER BY evidence.id;
  PERFORM set_config('app.actor_id',COALESCE(prior_actor_setting,''),true);
  PERFORM set_config('app.tenant_id',COALESCE(prior_tenant_setting,''),true);
  PERFORM set_config('app.support_grant_id',COALESCE(prior_support_setting,''),true);
END
$$;

CREATE FUNCTION bm.project_own_entry(
  context_tenant_id uuid,
  context_actor_id uuid,
  context_membership_id uuid,
  context_membership_role text,
  requested_record_id uuid,
  requested_revision_id uuid,
  authoritative_instant timestamptz
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE record_row bm.operation_records%ROWTYPE; revision_state text;
  revision_business_date date;
  projected jsonb; view_authority jsonb; edit_authority jsonb; cancel_authority jsonb;
  location_name text; can_correct boolean; can_cancel boolean;
BEGIN
  SELECT stable.*
    INTO record_row
    FROM bm.operation_records AS stable
    JOIN bm.operation_record_revisions AS revision
      ON revision.tenant_id = stable.tenant_id
     AND revision.operation_record_id = stable.id
     AND revision.id = requested_revision_id
    JOIN bm.business_days AS day
      ON day.tenant_id = revision.tenant_id AND day.id = revision.business_day_id
   WHERE stable.tenant_id = context_tenant_id
     AND stable.id = requested_record_id
     AND stable.kind IN ('safe_drop','payout')
     AND stable.original_author_kind = 'tenant_membership'
     AND stable.original_author_id = context_membership_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT revision.state, day.business_date
    INTO revision_state, revision_business_date
    FROM bm.operation_record_revisions AS revision
    JOIN bm.business_days AS day
      ON day.tenant_id = revision.tenant_id AND day.id = revision.business_day_id
   WHERE revision.tenant_id = context_tenant_id
     AND revision.operation_record_id = requested_record_id
     AND revision.id = requested_revision_id;
  IF NOT FOUND THEN RETURN NULL; END IF;

  view_authority := bm.resolve_personal_operations_authority(
    context_tenant_id, context_actor_id, context_membership_id, context_membership_role,
    record_row.location_id, 'view', ARRAY['operations.*']::text[], authoritative_instant
  );
  IF COALESCE((view_authority->>'allowed')::boolean, false) IS NOT TRUE THEN RETURN NULL; END IF;

  IF record_row.kind = 'safe_drop' THEN
    projected := bm.project_safe_drop_revision(
      context_tenant_id, requested_record_id, requested_revision_id
    );
  ELSE
    projected := bm.project_payout_revision(
      context_tenant_id, requested_record_id, requested_revision_id,
      context_actor_id, context_membership_id, context_membership_role, NULL
    );
  END IF;
  IF projected IS NULL OR projected->>'projection' = 'restricted' THEN RETURN NULL; END IF;

  edit_authority := bm.resolve_personal_operations_authority(
    context_tenant_id, context_actor_id, context_membership_id, context_membership_role,
    record_row.location_id, 'edit', ARRAY['operations.*']::text[], authoritative_instant
  );
  cancel_authority := bm.resolve_personal_operations_authority(
    context_tenant_id, context_actor_id, context_membership_id, context_membership_role,
    record_row.location_id, 'cancel', ARRAY['operations.*']::text[], authoritative_instant
  );
  can_correct := record_row.current_state = 'active' AND record_row.source_kind = 'manual' AND
    authoritative_instant < record_row.first_saved_at + interval '36 hours' AND
    COALESCE((edit_authority->>'allowed')::boolean, false) AND
    COALESCE(projected->>'projection', 'authorized') <> 'creator_amount';
  can_cancel := record_row.current_state = 'active' AND record_row.source_kind = 'manual' AND
    authoritative_instant < record_row.first_saved_at + interval '36 hours' AND
    COALESCE((cancel_authority->>'allowed')::boolean, false);
  SELECT location.name INTO location_name FROM bm.locations AS location
   WHERE location.tenant_id = context_tenant_id AND location.id = record_row.location_id;

  RETURN jsonb_build_object(
    'id', record_row.id,
    'entry_type', record_row.kind,
    'location', jsonb_build_object('id', record_row.location_id, 'name', location_name),
    'status', revision_state,
    'original_saved_at', bm.operations_utc_text(record_row.first_saved_at),
    'correction_deadline_at', bm.operations_utc_text(record_row.first_saved_at + interval '36 hours'),
    'business_date', to_char(revision_business_date, 'YYYY-MM-DD'),
    'amount', projected->'amount',
    'capabilities', jsonb_build_object(
      'can_view_history', true, 'can_correct', can_correct, 'can_cancel', can_cancel
    ),
    'record', projected
  );
END
$$;

CREATE FUNCTION bm.list_own_entries(
  requested_session_id uuid,
  requested_status text,
  requested_type text,
  requested_as_of timestamptz,
  expected_authority_fence text,
  after_first_saved_at timestamptz,
  after_kind text,
  after_record_id uuid,
  requested_limit integer
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE context record; resolved_as_of timestamptz; authority_fence text;
  items jsonb; has_more boolean; next_saved_at timestamptz; next_kind text; next_id uuid;
BEGIN
  IF requested_status NOT IN ('active','cancelled','all') OR
     requested_type NOT IN ('safe_drop','payout','all') OR
     requested_limit IS NULL OR requested_limit < 1 OR requested_limit > 100 OR
     (after_first_saved_at IS NULL) <> (after_kind IS NULL) OR
     (after_kind IS NULL) <> (after_record_id IS NULL) OR
     (after_kind IS NOT NULL AND after_kind NOT IN ('safe_drop','payout')) OR
     (requested_as_of IS NULL) <> (expected_authority_fence IS NULL) OR
     (requested_as_of IS NULL AND after_record_id IS NOT NULL) OR
     (requested_as_of IS NOT NULL AND requested_as_of > statement_timestamp()) THEN
    RAISE EXCEPTION 'invalid own-entry page request' USING ERRCODE = 'BM422';
  END IF;
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id, NULL);
  IF NOT FOUND OR context.membership_id IS NULL OR context.support_grant_id IS NOT NULL THEN
    RAISE EXCEPTION 'personal entry session not authorized' USING ERRCODE = '42501';
  END IF;
  authority_fence := bm.personal_operations_authority_fence(
    context.tenant_id, context.actor_id, context.membership_id,
    context.membership_role, statement_timestamp()
  );
  IF expected_authority_fence IS NOT NULL AND expected_authority_fence <> authority_fence THEN
    RAISE EXCEPTION 'personal entry authority changed' USING ERRCODE = 'BM409';
  END IF;
  resolved_as_of := COALESCE(requested_as_of, statement_timestamp());

  WITH candidate AS (
    SELECT stable.id, stable.kind, stable.first_saved_at, snapshot.id AS revision_id,
           snapshot.state
      FROM bm.operation_records AS stable
      CROSS JOIN LATERAL (
        SELECT revision.id, revision.state
          FROM bm.operation_record_revisions AS revision
         WHERE revision.tenant_id = stable.tenant_id
           AND revision.operation_record_id = stable.id
           AND revision.saved_at <= resolved_as_of
         ORDER BY revision.version DESC LIMIT 1
      ) AS snapshot
     WHERE stable.tenant_id = context.tenant_id
       AND stable.original_author_kind = 'tenant_membership'
       AND stable.original_author_id = context.membership_id
       AND stable.kind IN ('safe_drop','payout')
       AND (requested_type = 'all' OR stable.kind = requested_type)
       AND (requested_status = 'all' OR snapshot.state = requested_status)
       AND (after_record_id IS NULL OR
            (stable.first_saved_at,stable.kind,stable.id) <
            (after_first_saved_at,after_kind,after_record_id))
       AND COALESCE((bm.resolve_personal_operations_authority(
             context.tenant_id,context.actor_id,context.membership_id,
             context.membership_role,stable.location_id,'view',
             ARRAY['operations.*']::text[],statement_timestamp()
           )->>'allowed')::boolean,false)
     ORDER BY stable.first_saved_at DESC, stable.kind DESC, stable.id DESC
     LIMIT requested_limit + 1
  ), numbered AS (
    SELECT candidate.*, row_number() OVER (
      ORDER BY first_saved_at DESC,kind DESC,id DESC
    ) AS ordinal FROM candidate
  ), selected AS (SELECT * FROM numbered WHERE ordinal <= requested_limit)
  SELECT COALESCE(jsonb_agg(bm.project_own_entry(
           context.tenant_id,context.actor_id,context.membership_id,
           context.membership_role,selected.id,selected.revision_id,
           statement_timestamp()
         ) ORDER BY selected.ordinal),'[]'::jsonb),
         (SELECT count(*) > requested_limit FROM numbered),
         (SELECT first_saved_at FROM selected ORDER BY ordinal DESC LIMIT 1),
         (SELECT kind FROM selected ORDER BY ordinal DESC LIMIT 1),
         (SELECT id FROM selected ORDER BY ordinal DESC LIMIT 1)
    INTO items,has_more,next_saved_at,next_kind,next_id FROM selected;
  RETURN jsonb_build_object(
    'asOf', bm.operations_utc_text(resolved_as_of),
    'authorityFence', authority_fence,
    'items', items,
    'hasMore', has_more,
    'nextKey', CASE WHEN has_more THEN jsonb_build_object(
      'firstSavedAt',bm.operations_utc_text(next_saved_at),'kind',next_kind,'recordId',next_id
    ) ELSE NULL END
  );
END
$$;

CREATE FUNCTION bm.get_own_entry(requested_session_id uuid, requested_record_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE context record; record_row record;
BEGIN
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id, NULL);
  IF NOT FOUND OR context.membership_id IS NULL OR context.support_grant_id IS NOT NULL THEN RETURN NULL; END IF;
  SELECT stable.id, stable.current_revision_id INTO record_row
    FROM bm.operation_records AS stable
   WHERE stable.tenant_id = context.tenant_id
     AND stable.id = requested_record_id
     AND stable.kind IN ('safe_drop','payout')
     AND stable.original_author_kind = 'tenant_membership'
     AND stable.original_author_id = context.membership_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  RETURN bm.project_own_entry(
    context.tenant_id,context.actor_id,context.membership_id,context.membership_role,
    record_row.id,record_row.current_revision_id,statement_timestamp()
  );
END
$$;

CREATE FUNCTION bm.list_own_entry_revisions(
  requested_session_id uuid,
  requested_record_id uuid,
  after_revision_number integer,
  requested_limit integer
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE context record; record_row record; items jsonb; next_revision integer;
BEGIN
  IF requested_limit IS NULL OR requested_limit < 1 OR requested_limit > 100 OR
     (after_revision_number IS NOT NULL AND after_revision_number < 1) THEN
    RAISE EXCEPTION 'invalid own-entry history request' USING ERRCODE = 'BM422';
  END IF;
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id, NULL);
  IF NOT FOUND OR context.membership_id IS NULL OR context.support_grant_id IS NOT NULL THEN RETURN NULL; END IF;
  SELECT stable.id INTO record_row FROM bm.operation_records AS stable
   WHERE stable.tenant_id = context.tenant_id AND stable.id = requested_record_id
     AND stable.kind IN ('safe_drop','payout')
     AND stable.original_author_kind = 'tenant_membership'
     AND stable.original_author_id = context.membership_id
     AND COALESCE((bm.resolve_personal_operations_authority(
       context.tenant_id,context.actor_id,context.membership_id,context.membership_role,
       stable.location_id,'view',ARRAY['operations.*']::text[],statement_timestamp()
     )->>'allowed')::boolean,false);
  IF NOT FOUND THEN RETURN NULL; END IF;
  WITH page AS (
    SELECT revision.id,revision.version,revision.saved_at,revision.change,
           row_number() OVER (ORDER BY revision.version) AS ordinal
      FROM bm.operation_record_revisions AS revision
     WHERE revision.tenant_id=context.tenant_id
       AND revision.operation_record_id=requested_record_id
       AND (after_revision_number IS NULL OR revision.version>after_revision_number)
     ORDER BY revision.version LIMIT requested_limit+1
  ), selected AS (SELECT * FROM page WHERE ordinal<=requested_limit)
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'revision_number',selected.version,'version',selected.version,
           'committed_at',bm.operations_utc_text(selected.saved_at),
           'transition',selected.change,
           'entry',bm.project_own_entry(
             context.tenant_id,context.actor_id,context.membership_id,
             context.membership_role,requested_record_id,selected.id,statement_timestamp()
           )
         ) ORDER BY selected.version),'[]'::jsonb),
         CASE WHEN (SELECT count(*) FROM page)>requested_limit
              THEN (SELECT version FROM selected ORDER BY version DESC LIMIT 1) ELSE NULL END
    INTO items,next_revision FROM selected;
  RETURN jsonb_build_object('items',items,'nextRevisionNumber',next_revision);
END
$$;

-- Live authority keeps its existing rules. Only an employee's own manual
-- record may fall back to retained personal authority, and that fallback ends
-- strictly at the original save instant plus 36 elapsed hours.
CREATE OR REPLACE FUNCTION bm.safe_drop_mutation_authority(
  context_tenant_id uuid, context_actor_id uuid, context_membership_id uuid,
  context_membership_role text, context_support_grant_id uuid,
  requested_location_id uuid, record_original_author_kind text,
  record_original_author_id uuid, record_first_saved_at timestamptz,
  requested_action text, authoritative_instant timestamptz
)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog
AS $$
DECLARE authority jsonb;
BEGIN
  IF requested_action NOT IN ('edit','cancel') THEN RETURN jsonb_build_object('allowed',false); END IF;
  IF requested_action='edit' AND authoritative_instant>=record_first_saved_at+interval '36 hours' THEN
    IF context_support_grant_id IS NULL AND bm.safe_drop_primary_owner_authorized(
         context_tenant_id,context_actor_id,context_membership_id,context_membership_role
       ) THEN
      authority:=bm.resolve_operations_authority(
        context_tenant_id,context_actor_id,context_membership_id,context_membership_role,
        NULL,requested_location_id,'edit',ARRAY['operations.*']::text[],true,authoritative_instant
      );
      IF COALESCE((authority->>'allowed')::boolean,false) THEN
        RETURN authority||jsonb_build_object('mutationRole','primary_owner_after_window');
      END IF;
    END IF;
    RETURN jsonb_build_object('allowed',false);
  END IF;
  authority:=bm.resolve_operations_authority(
    context_tenant_id,context_actor_id,context_membership_id,context_membership_role,
    context_support_grant_id,requested_location_id,requested_action,
    ARRAY['operations.*']::text[],true,authoritative_instant
  );
  IF COALESCE((authority->>'allowed')::boolean,false) THEN
    IF context_support_grant_id IS NULL AND context_membership_role='employee' AND
       (record_original_author_kind<>'tenant_membership' OR
        record_original_author_id IS DISTINCT FROM context_membership_id) THEN
      RETURN jsonb_build_object('allowed',false);
    END IF;
    RETURN authority||jsonb_build_object('mutationRole',CASE
      WHEN context_membership_role='employee' THEN 'employee_own'
      WHEN bm.safe_drop_primary_owner_authorized(
        context_tenant_id,context_actor_id,context_membership_id,context_membership_role
      ) THEN 'primary_owner' ELSE context_membership_role END);
  END IF;
  IF context_support_grant_id IS NOT NULL OR context_membership_role<>'employee' OR
     record_original_author_kind<>'tenant_membership' OR
     record_original_author_id IS DISTINCT FROM context_membership_id OR
     authoritative_instant>=record_first_saved_at+interval '36 hours' OR
     NOT EXISTS (
       SELECT 1 FROM bm.operation_records AS stable
        WHERE stable.tenant_id=context_tenant_id AND stable.location_id=requested_location_id
          AND stable.kind='safe_drop' AND stable.original_author_kind=record_original_author_kind
          AND stable.original_author_id=record_original_author_id
          AND stable.first_saved_at=record_first_saved_at AND stable.source_kind='manual'
     ) OR EXISTS (
       SELECT 1 FROM bm.operation_records AS stable
        WHERE stable.tenant_id=context_tenant_id AND stable.location_id=requested_location_id
          AND stable.kind='safe_drop' AND stable.original_author_kind=record_original_author_kind
          AND stable.original_author_id=record_original_author_id
          AND stable.first_saved_at=record_first_saved_at AND stable.source_kind<>'manual'
     ) THEN RETURN jsonb_build_object('allowed',false); END IF;
  authority:=bm.resolve_personal_operations_authority(
    context_tenant_id,context_actor_id,context_membership_id,context_membership_role,
    requested_location_id,requested_action,ARRAY['operations.*']::text[],authoritative_instant
  );
  IF COALESCE((authority->>'allowed')::boolean,false) IS NOT TRUE THEN
    RETURN jsonb_build_object('allowed',false);
  END IF;
  RETURN authority||jsonb_build_object('mutationRole','employee_own_personal');
END
$$;

CREATE OR REPLACE FUNCTION bm.payout_mutation_authority(
  context_tenant_id uuid, context_actor_id uuid, context_membership_id uuid,
  context_membership_role text, context_support_grant_id uuid,
  requested_location_id uuid, record_original_author_kind text,
  record_original_author_id uuid, record_first_saved_at timestamptz,
  requested_action text, authoritative_instant timestamptz
)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog
AS $$
DECLARE authority jsonb;
BEGIN
  IF requested_action NOT IN ('edit','cancel') THEN RETURN jsonb_build_object('allowed',false); END IF;
  IF requested_action='edit' AND authoritative_instant>=record_first_saved_at+interval '36 hours' THEN
    IF context_support_grant_id IS NULL AND bm.payout_primary_owner_authorized(
         context_tenant_id,context_actor_id,context_membership_id,context_membership_role
       ) THEN
      authority:=bm.resolve_operations_authority(
        context_tenant_id,context_actor_id,context_membership_id,context_membership_role,
        NULL,requested_location_id,'edit',ARRAY['operations.*']::text[],true,authoritative_instant
      );
      IF COALESCE((authority->>'allowed')::boolean,false) THEN
        RETURN authority||jsonb_build_object('mutationRole','primary_owner_after_window');
      END IF;
    END IF;
    RETURN jsonb_build_object('allowed',false);
  END IF;
  authority:=bm.resolve_operations_authority(
    context_tenant_id,context_actor_id,context_membership_id,context_membership_role,
    context_support_grant_id,requested_location_id,requested_action,
    ARRAY['operations.*']::text[],true,authoritative_instant
  );
  IF COALESCE((authority->>'allowed')::boolean,false) THEN
    IF context_support_grant_id IS NULL AND context_membership_role='employee' AND
       (record_original_author_kind<>'tenant_membership' OR
        record_original_author_id IS DISTINCT FROM context_membership_id) THEN
      RETURN jsonb_build_object('allowed',false);
    END IF;
    RETURN authority||jsonb_build_object(
      'mutationRole',CASE WHEN context_membership_role='employee'
        THEN 'employee_own' ELSE context_membership_role END
    );
  END IF;
  IF context_support_grant_id IS NOT NULL OR context_membership_role<>'employee' OR
     record_original_author_kind<>'tenant_membership' OR
     record_original_author_id IS DISTINCT FROM context_membership_id OR
     authoritative_instant>=record_first_saved_at+interval '36 hours' OR
     NOT EXISTS (
       SELECT 1 FROM bm.operation_records AS stable
        WHERE stable.tenant_id=context_tenant_id AND stable.location_id=requested_location_id
          AND stable.kind='payout' AND stable.original_author_kind=record_original_author_kind
          AND stable.original_author_id=record_original_author_id
          AND stable.first_saved_at=record_first_saved_at AND stable.source_kind='manual'
     ) OR EXISTS (
       SELECT 1 FROM bm.operation_records AS stable
        WHERE stable.tenant_id=context_tenant_id AND stable.location_id=requested_location_id
          AND stable.kind='payout' AND stable.original_author_kind=record_original_author_kind
          AND stable.original_author_id=record_original_author_id
          AND stable.first_saved_at=record_first_saved_at AND stable.source_kind<>'manual'
     ) THEN RETURN jsonb_build_object('allowed',false); END IF;
  authority:=bm.resolve_personal_operations_authority(
    context_tenant_id,context_actor_id,context_membership_id,context_membership_role,
    requested_location_id,requested_action,ARRAY['operations.*']::text[],authoritative_instant
  );
  IF COALESCE((authority->>'allowed')::boolean,false) IS NOT TRUE THEN
    RETURN jsonb_build_object('allowed',false);
  END IF;
  RETURN authority||jsonb_build_object('mutationRole','employee_own_personal');
END
$$;

ALTER FUNCTION bm.resolve_personal_operations_authority(uuid,uuid,uuid,text,uuid,text,text[],timestamptz)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.personal_operations_authority_fence(uuid,uuid,uuid,text,timestamptz)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.personal_entry_record_action_allowed(uuid,uuid,uuid,text,uuid,text,timestamptz)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.start_personal_entry_evidence_intake(uuid,uuid,text,text,bigint,text,text,text)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.get_personal_entry_evidence_upload_context(uuid,uuid)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.get_personal_entry_evidence_content_replay(uuid,uuid,text)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.commit_personal_entry_evidence_content(uuid,uuid,integer,integer,text,bigint,text,text,text,text,text)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.get_personal_entry_evidence_record(uuid,uuid)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.record_personal_entry_evidence_reconciliation_marker(uuid,uuid,integer,text,text,bigint,text,text,text)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.personal_entry_evidence_change_allowed(uuid,uuid,uuid[])
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.project_own_entry(uuid,uuid,uuid,text,uuid,uuid,timestamptz)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.list_own_entries(uuid,text,text,timestamptz,text,timestamptz,text,uuid,integer)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.get_own_entry(uuid,uuid) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.list_own_entry_revisions(uuid,uuid,integer,integer) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.safe_drop_mutation_authority(uuid,uuid,uuid,text,uuid,uuid,text,uuid,timestamptz,text,timestamptz)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.payout_mutation_authority(uuid,uuid,uuid,text,uuid,uuid,text,uuid,timestamptz,text,timestamptz)
  OWNER TO bm_queue_executor;

REVOKE ALL ON FUNCTION bm.resolve_personal_operations_authority(uuid,uuid,uuid,text,uuid,text,text[],timestamptz)
  FROM PUBLIC,bm_app,bm_worker;
REVOKE ALL ON FUNCTION bm.personal_operations_authority_fence(uuid,uuid,uuid,text,timestamptz)
  FROM PUBLIC,bm_app,bm_worker;
REVOKE ALL ON FUNCTION bm.personal_entry_record_action_allowed(uuid,uuid,uuid,text,uuid,text,timestamptz)
  FROM PUBLIC,bm_app,bm_worker;
REVOKE ALL ON FUNCTION bm.start_personal_entry_evidence_intake(uuid,uuid,text,text,bigint,text,text,text)
  FROM PUBLIC,bm_worker;
REVOKE ALL ON FUNCTION bm.get_personal_entry_evidence_upload_context(uuid,uuid)
  FROM PUBLIC,bm_worker;
REVOKE ALL ON FUNCTION bm.get_personal_entry_evidence_content_replay(uuid,uuid,text)
  FROM PUBLIC,bm_worker;
REVOKE ALL ON FUNCTION bm.commit_personal_entry_evidence_content(uuid,uuid,integer,integer,text,bigint,text,text,text,text,text)
  FROM PUBLIC,bm_worker;
REVOKE ALL ON FUNCTION bm.get_personal_entry_evidence_record(uuid,uuid)
  FROM PUBLIC,bm_worker;
REVOKE ALL ON FUNCTION bm.record_personal_entry_evidence_reconciliation_marker(uuid,uuid,integer,text,text,bigint,text,text,text)
  FROM PUBLIC,bm_worker;
REVOKE ALL ON FUNCTION bm.personal_entry_evidence_change_allowed(uuid,uuid,uuid[])
  FROM PUBLIC,bm_worker;
REVOKE ALL ON FUNCTION bm.project_own_entry(uuid,uuid,uuid,text,uuid,uuid,timestamptz)
  FROM PUBLIC,bm_app,bm_worker;
REVOKE ALL ON FUNCTION bm.list_own_entries(uuid,text,text,timestamptz,text,timestamptz,text,uuid,integer)
  FROM PUBLIC,bm_worker;
REVOKE ALL ON FUNCTION bm.get_own_entry(uuid,uuid) FROM PUBLIC,bm_worker;
REVOKE ALL ON FUNCTION bm.list_own_entry_revisions(uuid,uuid,integer,integer) FROM PUBLIC,bm_worker;
GRANT EXECUTE ON FUNCTION bm.list_own_entries(uuid,text,text,timestamptz,text,timestamptz,text,uuid,integer)
  TO bm_app;
GRANT EXECUTE ON FUNCTION bm.get_own_entry(uuid,uuid) TO bm_app;
GRANT EXECUTE ON FUNCTION bm.list_own_entry_revisions(uuid,uuid,integer,integer) TO bm_app;
GRANT EXECUTE ON FUNCTION bm.start_personal_entry_evidence_intake(uuid,uuid,text,text,bigint,text,text,text)
  TO bm_app;
GRANT EXECUTE ON FUNCTION bm.get_personal_entry_evidence_upload_context(uuid,uuid) TO bm_app;
GRANT EXECUTE ON FUNCTION bm.get_personal_entry_evidence_content_replay(uuid,uuid,text) TO bm_app;
GRANT EXECUTE ON FUNCTION bm.commit_personal_entry_evidence_content(uuid,uuid,integer,integer,text,bigint,text,text,text,text,text)
  TO bm_app;
GRANT EXECUTE ON FUNCTION bm.get_personal_entry_evidence_record(uuid,uuid) TO bm_app;
GRANT EXECUTE ON FUNCTION bm.record_personal_entry_evidence_reconciliation_marker(uuid,uuid,integer,text,text,bigint,text,text,text)
  TO bm_app;
GRANT EXECUTE ON FUNCTION bm.personal_entry_evidence_change_allowed(uuid,uuid,uuid[]) TO bm_app;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
