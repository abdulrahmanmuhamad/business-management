-- BM-008 Foundation prerequisite: reviewed immutable-content transitions,
-- authorization-mediated async operations, and private-object reconciliation.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE TABLE bm.evidence_async_operations (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  location_id uuid NOT NULL,
  evidence_id uuid NOT NULL,
  evidence_object_version integer NOT NULL CHECK (evidence_object_version > 0),
  evidence_metadata_version integer NOT NULL CHECK (evidence_metadata_version > 0),
  requested_by_actor_id uuid NOT NULL,
  requested_support_grant_id uuid,
  command_operation text NOT NULL CHECK (command_operation = 'evidence.commit_content'),
  command_idempotency_key text NOT NULL CHECK (length(command_idempotency_key) BETWEEN 1 AND 128),
  state text NOT NULL DEFAULT 'queued'
    CHECK (state IN ('queued', 'running', 'succeeded', 'needs_attention', 'failed')),
  job_id uuid,
  result_resource_type text CHECK (result_resource_type IS NULL OR result_resource_type = 'evidence'),
  result_resource_id uuid,
  error_code text CHECK (error_code IS NULL OR error_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, evidence_id, evidence_object_version),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, evidence_id) REFERENCES bm.evidence_objects(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, evidence_id, evidence_object_version)
    REFERENCES bm.evidence_object_versions(tenant_id, evidence_id, object_version) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, requested_support_grant_id)
    REFERENCES bm.support_grants(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, requested_by_actor_id, command_operation, command_idempotency_key)
    REFERENCES bm.idempotency_records(tenant_id, actor_id, operation, idempotency_key) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, result_resource_id)
    REFERENCES bm.evidence_objects(tenant_id, id) ON DELETE RESTRICT,
  CHECK ((result_resource_type IS NULL) = (result_resource_id IS NULL)),
  CHECK (
    (state IN ('queued', 'running') AND result_resource_id IS NULL AND error_code IS NULL) OR
    (state = 'succeeded' AND result_resource_id IS NOT NULL AND error_code IS NULL) OR
    (state IN ('needs_attention', 'failed') AND result_resource_id IS NOT NULL AND error_code IS NOT NULL)
  )
);

CREATE INDEX evidence_async_operations_actor_idx
  ON bm.evidence_async_operations (tenant_id, requested_by_actor_id, created_at, id);

CREATE TABLE bm.evidence_object_reconciliation_markers (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  evidence_id uuid NOT NULL,
  object_version integer NOT NULL CHECK (object_version > 0),
  storage_provider text NOT NULL CHECK (storage_provider ~ '^[a-z][a-z0-9._-]{0,63}$'),
  storage_key text NOT NULL
    CHECK (length(storage_key) BETWEEN 1 AND 512)
    CHECK (storage_key ~ '^[A-Za-z0-9][A-Za-z0-9/_=.+-]*$')
    CHECK (storage_key !~ '(^|/)\.\.?(/|$)' AND storage_key !~ '//')
    CHECK (storage_key = 'tenants/' || tenant_id::text || '/evidence/' || evidence_id::text ||
      '/versions/' || object_version::text || '/original'),
  observed_byte_size bigint NOT NULL CHECK (observed_byte_size BETWEEN 1 AND 20971520),
  observed_checksum_sha256 text NOT NULL CHECK (observed_checksum_sha256 ~ '^[a-f0-9]{64}$'),
  provider_object_version text CHECK (provider_object_version IS NULL OR (
    length(provider_object_version) BETWEEN 1 AND 200 AND provider_object_version !~ '[[:cntrl:]]'
  )),
  recorded_by_actor_id uuid NOT NULL,
  recorded_support_grant_id uuid,
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (storage_provider, storage_key),
  FOREIGN KEY (tenant_id, evidence_id) REFERENCES bm.evidence_objects(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, recorded_support_grant_id)
    REFERENCES bm.support_grants(tenant_id, id) ON DELETE RESTRICT
);

CREATE TRIGGER evidence_reconciliation_markers_immutable
BEFORE UPDATE OR DELETE ON bm.evidence_object_reconciliation_markers
FOR EACH ROW EXECUTE FUNCTION bm.reject_immutable_change();

CREATE OR REPLACE FUNCTION bm.guard_evidence_object_update()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  IF (NEW.tenant_id, NEW.id, NEW.location_id, NEW.purpose, NEW.source_kind,
      NEW.sensitivity, NEW.created_by_actor_id, NEW.created_at) IS DISTINCT FROM
     (OLD.tenant_id, OLD.id, OLD.location_id, OLD.purpose, OLD.source_kind,
      OLD.sensitivity, OLD.created_by_actor_id, OLD.created_at) THEN
    RAISE EXCEPTION 'Evidence identity, scope, provenance, and sensitivity are immutable'
      USING ERRCODE = '55000';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status OR
     NEW.current_object_version IS DISTINCT FROM OLD.current_object_version THEN
    IF current_user <> 'bm_queue_executor' THEN
      RAISE EXCEPTION 'Evidence lifecycle and current head changes require a reviewed command'
        USING ERRCODE = '42501';
    END IF;
    IF NEW.status IS DISTINCT FROM OLD.status AND NOT (
      (OLD.status = 'awaiting_content' AND NEW.status = 'quarantined') OR
      (OLD.status = 'quarantined' AND NEW.status IN ('clean', 'rejected')) OR
      (OLD.status = 'clean' AND NEW.status IN ('quarantined', 'rejected'))
    ) THEN
      RAISE EXCEPTION 'Invalid reviewed evidence lifecycle transition from % to %', OLD.status, NEW.status
        USING ERRCODE = '55000';
    END IF;
    IF NEW.current_object_version IS DISTINCT FROM OLD.current_object_version AND
       (NEW.current_object_version IS NULL OR
        (OLD.current_object_version IS NOT NULL AND NEW.current_object_version <= OLD.current_object_version)) THEN
      RAISE EXCEPTION 'Evidence current head must advance monotonically'
        USING ERRCODE = '55000';
    END IF;
  END IF;
  IF NEW.version <> OLD.version + 1 THEN
    RAISE EXCEPTION 'Evidence metadata updates must advance version by exactly one'
      USING ERRCODE = '40001';
  END IF;
  NEW.updated_at := transaction_timestamp();
  RETURN NEW;
END
$$;

CREATE FUNCTION bm.guard_evidence_async_operation_update()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  IF current_user <> 'bm_queue_executor' THEN
    RAISE EXCEPTION 'Evidence operation changes require a reviewed command'
      USING ERRCODE = '42501';
  END IF;
  IF (NEW.tenant_id, NEW.id, NEW.location_id, NEW.evidence_id,
      NEW.evidence_object_version, NEW.evidence_metadata_version,
      NEW.requested_by_actor_id, NEW.requested_support_grant_id,
      NEW.command_operation, NEW.command_idempotency_key, NEW.created_at) IS DISTINCT FROM
     (OLD.tenant_id, OLD.id, OLD.location_id, OLD.evidence_id,
      OLD.evidence_object_version, OLD.evidence_metadata_version,
      OLD.requested_by_actor_id, OLD.requested_support_grant_id,
      OLD.command_operation, OLD.command_idempotency_key, OLD.created_at) THEN
    RAISE EXCEPTION 'Evidence operation identity and command attribution are immutable'
      USING ERRCODE = '55000';
  END IF;
  IF NEW.version <> OLD.version + 1 THEN
    RAISE EXCEPTION 'Evidence operation updates must advance version by exactly one'
      USING ERRCODE = '40001';
  END IF;
  IF NOT (
    (OLD.state = 'queued' AND NEW.state IN ('queued', 'running', 'succeeded', 'needs_attention', 'failed')) OR
    (OLD.state = 'running' AND NEW.state IN ('queued', 'succeeded', 'needs_attention', 'failed'))
  ) THEN
    RAISE EXCEPTION 'Invalid evidence operation transition from % to %', OLD.state, NEW.state
      USING ERRCODE = '55000';
  END IF;
  IF OLD.job_id IS NOT NULL AND NEW.job_id IS DISTINCT FROM OLD.job_id THEN
    RAISE EXCEPTION 'Evidence operation job identity is immutable after selection'
      USING ERRCODE = '55000';
  END IF;
  NEW.updated_at := transaction_timestamp();
  RETURN NEW;
END
$$;

CREATE TRIGGER evidence_async_operations_update_guard
BEFORE UPDATE ON bm.evidence_async_operations
FOR EACH ROW EXECUTE FUNCTION bm.guard_evidence_async_operation_update();

ALTER TABLE bm.evidence_async_operations ENABLE ROW LEVEL SECURITY;
ALTER TABLE bm.evidence_async_operations FORCE ROW LEVEL SECURITY;
ALTER TABLE bm.evidence_object_reconciliation_markers ENABLE ROW LEVEL SECURITY;
ALTER TABLE bm.evidence_object_reconciliation_markers FORCE ROW LEVEL SECURITY;

CREATE POLICY foundation_command_access ON bm.evidence_async_operations
  TO bm_queue_executor USING (true) WITH CHECK (true);
CREATE POLICY foundation_command_access ON bm.evidence_object_reconciliation_markers
  TO bm_queue_executor USING (true) WITH CHECK (true);
CREATE POLICY outbox_events_foundation_insert ON bm.outbox_events
  FOR INSERT TO bm_queue_executor WITH CHECK (true);

GRANT SELECT, INSERT, UPDATE ON bm.evidence_async_operations TO bm_queue_executor;
GRANT SELECT, INSERT ON bm.evidence_object_reconciliation_markers TO bm_queue_executor;
GRANT SELECT, INSERT ON bm.outbox_events TO bm_queue_executor;
GRANT SELECT, INSERT, UPDATE ON bm.outbox_deliveries TO bm_queue_executor;

CREATE FUNCTION bm.commit_evidence_content(
  requested_evidence_id uuid,
  expected_evidence_version integer,
  requested_object_version integer,
  actual_media_type text,
  actual_byte_size bigint,
  actual_checksum_sha256 text,
  requested_storage_provider text,
  requested_storage_key text,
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
  declaration_row bm.evidence_intake_declarations%ROWTYPE;
  context record;
  idempotency record;
  command_payload jsonb;
  next_metadata_version integer;
  operation_id uuid := gen_random_uuid();
  audit_id uuid := gen_random_uuid();
  outbox_event_id uuid := gen_random_uuid();
  response jsonb;
BEGIN
  SELECT * INTO evidence_row
    FROM bm.evidence_objects AS evidence
   WHERE evidence.tenant_id = bm.current_tenant_id()
     AND evidence.id = requested_evidence_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Evidence was not found' USING ERRCODE = 'P0002';
  END IF;
  SELECT * INTO STRICT context FROM bm.require_evidence_command_context(
    evidence_row.location_id, 'create', 'evidence', evidence_row.sensitivity
  );

  command_payload := jsonb_build_object(
    'evidence_id', requested_evidence_id::text,
    'expected_evidence_version', expected_evidence_version,
    'object_version', requested_object_version,
    'actual_media_type', actual_media_type,
    'actual_byte_size', actual_byte_size,
    'actual_checksum_sha256', actual_checksum_sha256,
    'storage_provider', requested_storage_provider,
    'storage_key', requested_storage_key,
    'provider_object_version', requested_provider_object_version
  );
  SELECT * INTO STRICT idempotency
    FROM bm.reserve_evidence_command('evidence.commit_content', command_key, command_payload);
  IF idempotency.replayed THEN
    RETURN idempotency.stored_response;
  END IF;

  SELECT * INTO declaration_row
    FROM bm.evidence_intake_declarations AS declaration
   WHERE declaration.tenant_id = context.tenant_id
     AND declaration.evidence_id = requested_evidence_id
   FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Evidence intake declaration was not found' USING ERRCODE = '55000';
  END IF;
  IF evidence_row.version <> expected_evidence_version THEN
    RAISE EXCEPTION 'Evidence metadata version conflict' USING ERRCODE = '40001';
  END IF;
  IF evidence_row.status = 'rejected' THEN
    RAISE EXCEPTION 'Rejected evidence cannot accept a new content version'
      USING ERRCODE = '55000';
  END IF;
  IF requested_object_version <> COALESCE(evidence_row.current_object_version, 0) + 1 THEN
    RAISE EXCEPTION 'Evidence object version must advance the current head by one'
      USING ERRCODE = '40001';
  END IF;
  IF declaration_row.declared_byte_size <> actual_byte_size OR
     declaration_row.declared_checksum_sha256 <> actual_checksum_sha256 THEN
    RAISE EXCEPTION 'Verified content does not match its immutable intake declaration'
      USING ERRCODE = '22023';
  END IF;

  INSERT INTO bm.evidence_object_versions
    (tenant_id, evidence_id, object_version, original_filename, media_type,
     byte_size, checksum_sha256, storage_provider, storage_key,
     provider_object_version, created_by_actor_id)
  VALUES
    (context.tenant_id, requested_evidence_id, requested_object_version,
     declaration_row.original_filename, actual_media_type, actual_byte_size,
     actual_checksum_sha256, requested_storage_provider, requested_storage_key,
     requested_provider_object_version, context.actor_id);

  next_metadata_version := evidence_row.version + 1;
  UPDATE bm.evidence_objects AS evidence
     SET current_object_version = requested_object_version,
         status = 'quarantined', version = next_metadata_version
   WHERE evidence.tenant_id = context.tenant_id
     AND evidence.id = requested_evidence_id
     AND evidence.version = expected_evidence_version;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Evidence metadata changed concurrently' USING ERRCODE = '40001';
  END IF;

  INSERT INTO bm.audit_events
    (tenant_id, id, location_id, actor_id, actor_kind, support_grant_id,
     action, record_type, record_id, record_version, details)
  VALUES
    (context.tenant_id, audit_id, evidence_row.location_id, context.actor_id,
     CASE WHEN context.support_grant_id IS NULL THEN 'user' ELSE 'support' END,
     context.support_grant_id, 'evidence.content_committed', 'evidence',
     requested_evidence_id, next_metadata_version,
     jsonb_build_object(
       'source', 'bm-008-foundation', 'object_version', requested_object_version,
       'status', 'quarantined'
     ));

  INSERT INTO bm.outbox_events
    (tenant_id, id, location_id, aggregate_type, aggregate_id, aggregate_version,
     event_type, schema_version, payload)
  VALUES
    (context.tenant_id, outbox_event_id, evidence_row.location_id, 'evidence',
     requested_evidence_id, next_metadata_version, 'internal.evidence.verify.v1', 1,
     jsonb_build_object(
       'evidence_id', requested_evidence_id::text,
       'evidence_object_version', requested_object_version
     ));
  INSERT INTO bm.outbox_deliveries (tenant_id, event_id, consumer)
  VALUES (context.tenant_id, outbox_event_id, 'evidence-verify-job-enqueuer');

  INSERT INTO bm.evidence_async_operations
    (tenant_id, id, location_id, evidence_id, evidence_object_version,
     evidence_metadata_version, requested_by_actor_id, requested_support_grant_id,
     command_operation, command_idempotency_key)
  VALUES
    (context.tenant_id, operation_id, evidence_row.location_id, requested_evidence_id,
     requested_object_version, next_metadata_version, context.actor_id,
     context.support_grant_id, 'evidence.commit_content', command_key);

  response := jsonb_build_object(
    'evidence_id', requested_evidence_id,
    'evidence_version', next_metadata_version,
    'object_version', requested_object_version,
    'status', 'quarantined',
    'operation_id', operation_id,
    'audit_id', audit_id,
    'outbox_event_id', outbox_event_id
  );
  PERFORM bm.complete_evidence_command('evidence.commit_content', command_key, response);
  RETURN response;
END
$$;

CREATE FUNCTION bm.quarantine_evidence_content(
  requested_evidence_id uuid,
  expected_evidence_version integer,
  reason_code text,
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
  next_metadata_version integer;
  audit_id uuid := gen_random_uuid();
  outbox_event_id uuid := gen_random_uuid();
  response jsonb;
BEGIN
  SELECT * INTO evidence_row FROM bm.evidence_objects AS evidence
   WHERE evidence.tenant_id = bm.current_tenant_id() AND evidence.id = requested_evidence_id
   FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Evidence was not found' USING ERRCODE = 'P0002'; END IF;
  SELECT * INTO STRICT context FROM bm.require_evidence_command_context(
    evidence_row.location_id, 'edit', 'evidence', evidence_row.sensitivity
  );
  IF reason_code NOT IN ('INTEGRITY_RECHECK_REQUIRED', 'MANUAL_REVIEW_REQUIRED') THEN
    RAISE EXCEPTION 'Evidence quarantine reason is not reviewed' USING ERRCODE = '22023';
  END IF;
  command_payload := jsonb_build_object(
    'evidence_id', requested_evidence_id::text,
    'expected_evidence_version', expected_evidence_version,
    'reason_code', reason_code
  );
  SELECT * INTO STRICT idempotency
    FROM bm.reserve_evidence_command('evidence.quarantine', command_key, command_payload);
  IF idempotency.replayed THEN RETURN idempotency.stored_response; END IF;
  IF evidence_row.version <> expected_evidence_version OR evidence_row.status <> 'clean' OR
     evidence_row.current_object_version IS NULL THEN
    RAISE EXCEPTION 'Only current clean evidence can be quarantined' USING ERRCODE = '40001';
  END IF;
  next_metadata_version := evidence_row.version + 1;
  UPDATE bm.evidence_objects SET status = 'quarantined', version = next_metadata_version
   WHERE tenant_id = context.tenant_id AND id = requested_evidence_id
     AND version = expected_evidence_version;
  INSERT INTO bm.audit_events
    (tenant_id, id, location_id, actor_id, actor_kind, support_grant_id,
     action, record_type, record_id, record_version, details)
  VALUES
    (context.tenant_id, audit_id, evidence_row.location_id, context.actor_id,
     CASE WHEN context.support_grant_id IS NULL THEN 'user' ELSE 'support' END,
     context.support_grant_id, 'evidence.quarantined', 'evidence', requested_evidence_id,
     next_metadata_version,
     jsonb_build_object('source', 'bm-008-foundation', 'reason_code', reason_code));
  INSERT INTO bm.outbox_events
    (tenant_id, id, location_id, aggregate_type, aggregate_id, aggregate_version,
     event_type, schema_version, payload)
  VALUES
    (context.tenant_id, outbox_event_id, evidence_row.location_id, 'evidence',
     requested_evidence_id, next_metadata_version, 'evidence.accepted.v1', 1,
     jsonb_build_object(
       'evidence_id', requested_evidence_id::text,
       'evidence_version', next_metadata_version,
       'candidate_id', NULL,
       'status', 'needs_attention'
     ));
  response := jsonb_build_object(
    'evidence_id', requested_evidence_id, 'evidence_version', next_metadata_version,
    'status', 'quarantined', 'audit_id', audit_id, 'outbox_event_id', outbox_event_id
  );
  PERFORM bm.complete_evidence_command('evidence.quarantine', command_key, response);
  RETURN response;
END
$$;

CREATE FUNCTION bm.reject_evidence_content(
  requested_evidence_id uuid,
  expected_evidence_version integer,
  reason_code text,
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
  next_metadata_version integer;
  audit_id uuid := gen_random_uuid();
  outbox_event_id uuid := gen_random_uuid();
  response jsonb;
BEGIN
  SELECT * INTO evidence_row FROM bm.evidence_objects AS evidence
   WHERE evidence.tenant_id = bm.current_tenant_id() AND evidence.id = requested_evidence_id
   FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Evidence was not found' USING ERRCODE = 'P0002'; END IF;
  SELECT * INTO STRICT context FROM bm.require_evidence_command_context(
    evidence_row.location_id, 'edit', 'evidence', evidence_row.sensitivity
  );
  IF reason_code NOT IN ('MALFORMED_CONTENT', 'UNSUPPORTED_CONTENT', 'SECURITY_POLICY') THEN
    RAISE EXCEPTION 'Evidence rejection reason is not reviewed' USING ERRCODE = '22023';
  END IF;
  command_payload := jsonb_build_object(
    'evidence_id', requested_evidence_id::text,
    'expected_evidence_version', expected_evidence_version,
    'reason_code', reason_code
  );
  SELECT * INTO STRICT idempotency
    FROM bm.reserve_evidence_command('evidence.reject', command_key, command_payload);
  IF idempotency.replayed THEN RETURN idempotency.stored_response; END IF;
  IF evidence_row.version <> expected_evidence_version OR
     evidence_row.status NOT IN ('clean', 'quarantined') OR
     evidence_row.current_object_version IS NULL THEN
    RAISE EXCEPTION 'Only current content-bearing evidence can be rejected'
      USING ERRCODE = '40001';
  END IF;
  IF EXISTS (
    SELECT 1 FROM bm.evidence_async_operations AS operation
     WHERE operation.tenant_id = context.tenant_id
       AND operation.evidence_id = requested_evidence_id
       AND operation.evidence_object_version = evidence_row.current_object_version
       AND operation.state IN ('queued', 'running')
  ) THEN
    RAISE EXCEPTION 'Evidence verification is still active'
      USING ERRCODE = '55000';
  END IF;
  next_metadata_version := evidence_row.version + 1;
  UPDATE bm.evidence_objects SET status = 'rejected', version = next_metadata_version
   WHERE tenant_id = context.tenant_id AND id = requested_evidence_id
     AND version = expected_evidence_version;
  INSERT INTO bm.audit_events
    (tenant_id, id, location_id, actor_id, actor_kind, support_grant_id,
     action, record_type, record_id, record_version, details)
  VALUES
    (context.tenant_id, audit_id, evidence_row.location_id, context.actor_id,
     CASE WHEN context.support_grant_id IS NULL THEN 'user' ELSE 'support' END,
     context.support_grant_id, 'evidence.rejected', 'evidence', requested_evidence_id,
     next_metadata_version,
     jsonb_build_object('source', 'bm-008-foundation', 'reason_code', reason_code));
  INSERT INTO bm.outbox_events
    (tenant_id, id, location_id, aggregate_type, aggregate_id, aggregate_version,
     event_type, schema_version, payload)
  VALUES
    (context.tenant_id, outbox_event_id, evidence_row.location_id, 'evidence',
     requested_evidence_id, next_metadata_version, 'evidence.accepted.v1', 1,
     jsonb_build_object(
       'evidence_id', requested_evidence_id::text,
       'evidence_version', next_metadata_version,
       'candidate_id', NULL,
       'status', 'failed'
     ));
  response := jsonb_build_object(
    'evidence_id', requested_evidence_id, 'evidence_version', next_metadata_version,
    'status', 'rejected', 'audit_id', audit_id, 'outbox_event_id', outbox_event_id
  );
  PERFORM bm.complete_evidence_command('evidence.reject', command_key, response);
  RETURN response;
END
$$;

CREATE FUNCTION bm.find_evidence_duplicate_candidates(
  requested_location_id uuid,
  requested_checksum_sha256 text,
  requested_byte_size bigint
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  context record;
  result jsonb;
BEGIN
  SELECT * INTO STRICT context FROM bm.require_evidence_command_context(
    requested_location_id, 'create', 'evidence', 'operational'
  );
  IF requested_checksum_sha256 !~ '^[a-f0-9]{64}$' OR
     requested_byte_size NOT BETWEEN 1 AND 20971520 THEN
    RAISE EXCEPTION 'Evidence duplicate candidate input is invalid' USING ERRCODE = '22023';
  END IF;
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'evidence_id', version.evidence_id,
      'object_version', version.object_version
    ) ORDER BY version.evidence_id, version.object_version), '[]'::jsonb)
    INTO result
    FROM bm.evidence_object_versions AS version
    JOIN bm.evidence_objects AS evidence
      ON evidence.tenant_id = version.tenant_id AND evidence.id = version.evidence_id
   WHERE version.tenant_id = context.tenant_id
     AND evidence.location_id = requested_location_id
     AND version.checksum_sha256 = requested_checksum_sha256
     AND version.byte_size = requested_byte_size
     AND bm.evidence_action_authorized(
       evidence.tenant_id, evidence.location_id, 'view', 'evidence', evidence.sensitivity
     );
  RETURN result;
END
$$;

CREATE FUNCTION bm.get_evidence_operation(requested_operation_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  operation_row bm.evidence_async_operations%ROWTYPE;
  evidence_sensitivity text;
BEGIN
  SELECT operation.* INTO operation_row
    FROM bm.evidence_async_operations AS operation
   WHERE operation.tenant_id = bm.current_tenant_id()
     AND operation.id = requested_operation_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT evidence.sensitivity INTO evidence_sensitivity
    FROM bm.evidence_objects AS evidence
   WHERE evidence.tenant_id = operation_row.tenant_id
     AND evidence.id = operation_row.evidence_id;
  IF NOT FOUND OR NOT (
    (
      operation_row.requested_by_actor_id = bm.current_actor_id() AND
      bm.evidence_action_authorized(
        operation_row.tenant_id, operation_row.location_id, 'create', 'evidence', evidence_sensitivity
      )
    ) OR bm.evidence_action_authorized(
      operation_row.tenant_id, operation_row.location_id, 'view', 'evidence', evidence_sensitivity
    )
  ) THEN
    RETURN NULL;
  END IF;
  RETURN jsonb_build_object(
    'operation_id', operation_row.id,
    'state', operation_row.state,
    'result', CASE WHEN operation_row.result_resource_id IS NULL THEN NULL ELSE
      jsonb_build_object(
        'resource_type', operation_row.result_resource_type,
        'resource_id', operation_row.result_resource_id
      ) END,
    'error_code', operation_row.error_code,
    'updated_at', operation_row.updated_at
  );
END
$$;

CREATE FUNCTION bm.record_evidence_reconciliation_marker(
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

CREATE FUNCTION bm.list_evidence_reconciliation_markers(requested_evidence_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  evidence_row bm.evidence_objects%ROWTYPE;
  result jsonb;
BEGIN
  SELECT * INTO evidence_row FROM bm.evidence_objects AS evidence
   WHERE evidence.tenant_id = bm.current_tenant_id() AND evidence.id = requested_evidence_id;
  IF NOT FOUND OR NOT bm.evidence_action_authorized(
    evidence_row.tenant_id, evidence_row.location_id, 'view', 'evidence', evidence_row.sensitivity
  ) THEN
    RETURN NULL;
  END IF;
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'marker_id', marker.id,
      'evidence_id', marker.evidence_id,
      'object_version', marker.object_version,
      'storage_provider', marker.storage_provider,
      'storage_key', marker.storage_key,
      'observed_byte_size', marker.observed_byte_size,
      'observed_checksum_sha256', marker.observed_checksum_sha256,
      'provider_object_version', marker.provider_object_version,
      'disposition', CASE
        WHEN version.evidence_id IS NULL THEN 'unlinked_private_object'
        WHEN (version.storage_provider, version.storage_key, version.byte_size,
              version.checksum_sha256, version.provider_object_version) IS NOT DISTINCT FROM
             (marker.storage_provider, marker.storage_key, marker.observed_byte_size,
              marker.observed_checksum_sha256, marker.provider_object_version) THEN 'linked'
        ELSE 'identity_conflict'
      END,
      'recorded_at', marker.created_at
    ) ORDER BY marker.created_at, marker.id), '[]'::jsonb)
    INTO result
    FROM bm.evidence_object_reconciliation_markers AS marker
    LEFT JOIN bm.evidence_object_versions AS version
      ON version.tenant_id = marker.tenant_id
     AND version.evidence_id = marker.evidence_id
     AND version.object_version = marker.object_version
   WHERE marker.tenant_id = evidence_row.tenant_id
     AND marker.evidence_id = evidence_row.id;
  RETURN result;
END
$$;

ALTER FUNCTION bm.guard_evidence_object_update() OWNER TO bm_queue_executor;
ALTER FUNCTION bm.guard_evidence_async_operation_update() OWNER TO bm_queue_executor;
ALTER FUNCTION bm.commit_evidence_content(uuid, integer, integer, text, bigint, text, text, text, text, text)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.quarantine_evidence_content(uuid, integer, text, text)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.reject_evidence_content(uuid, integer, text, text)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.find_evidence_duplicate_candidates(uuid, text, bigint)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.get_evidence_operation(uuid) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.record_evidence_reconciliation_marker(uuid, integer, text, text, bigint, text, text, text)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.list_evidence_reconciliation_markers(uuid) OWNER TO bm_queue_executor;

REVOKE EXECUTE ON FUNCTION bm.guard_evidence_object_update() FROM PUBLIC, bm_app, bm_worker;
REVOKE EXECUTE ON FUNCTION bm.guard_evidence_async_operation_update() FROM PUBLIC, bm_app, bm_worker;
REVOKE EXECUTE ON FUNCTION
  bm.commit_evidence_content(uuid, integer, integer, text, bigint, text, text, text, text, text)
  FROM PUBLIC, bm_worker;
REVOKE EXECUTE ON FUNCTION bm.quarantine_evidence_content(uuid, integer, text, text)
  FROM PUBLIC, bm_worker;
REVOKE EXECUTE ON FUNCTION bm.reject_evidence_content(uuid, integer, text, text)
  FROM PUBLIC, bm_worker;
REVOKE EXECUTE ON FUNCTION bm.find_evidence_duplicate_candidates(uuid, text, bigint)
  FROM PUBLIC, bm_worker;
REVOKE EXECUTE ON FUNCTION bm.get_evidence_operation(uuid) FROM PUBLIC, bm_worker;
REVOKE EXECUTE ON FUNCTION
  bm.record_evidence_reconciliation_marker(uuid, integer, text, text, bigint, text, text, text)
  FROM PUBLIC, bm_worker;
REVOKE EXECUTE ON FUNCTION bm.list_evidence_reconciliation_markers(uuid)
  FROM PUBLIC, bm_worker;

GRANT EXECUTE ON FUNCTION
  bm.commit_evidence_content(uuid, integer, integer, text, bigint, text, text, text, text, text)
  TO bm_app;
GRANT EXECUTE ON FUNCTION bm.quarantine_evidence_content(uuid, integer, text, text)
  TO bm_app;
GRANT EXECUTE ON FUNCTION bm.reject_evidence_content(uuid, integer, text, text)
  TO bm_app;
GRANT EXECUTE ON FUNCTION bm.find_evidence_duplicate_candidates(uuid, text, bigint)
  TO bm_app;
GRANT EXECUTE ON FUNCTION bm.get_evidence_operation(uuid) TO bm_app;
GRANT EXECUTE ON FUNCTION
  bm.record_evidence_reconciliation_marker(uuid, integer, text, text, bigint, text, text, text)
  TO bm_app;
GRANT EXECUTE ON FUNCTION bm.list_evidence_reconciliation_markers(uuid) TO bm_app;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
