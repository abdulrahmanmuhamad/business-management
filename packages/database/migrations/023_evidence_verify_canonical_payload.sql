-- BMF-QA-003: preserve verification-version lexical form at the internal
-- event boundary and reserve Foundation verification commands from bm_app.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

-- Application code still owns general outbox INSERT for the existing
-- transaction/outbox architecture. It must not manufacture Foundation-owned
-- verification commands. SECURITY INVOKER is intentional: a direct bm_app
-- INSERT is denied, while the reviewed SECURITY DEFINER content command runs
-- as the NOLOGIN queue executor and remains the trusted producer.
CREATE OR REPLACE FUNCTION bm.guard_reserved_evidence_verify_event_insert()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog
AS $$
BEGIN
  IF current_user = 'bm_app' AND NEW.event_type IN (
    'internal.evidence.verify.v1',
    'internal.evidence.verify.v2'
  ) THEN
    RAISE EXCEPTION 'Application role cannot create Foundation evidence verification events'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER outbox_reserved_evidence_verify_insert_guard
BEFORE INSERT ON bm.outbox_events
FOR EACH ROW EXECUTE FUNCTION bm.guard_reserved_evidence_verify_event_insert();

CREATE OR REPLACE FUNCTION bm.commit_evidence_content(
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
  authoritative_object_version integer;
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

  PERFORM 1
    FROM bm.evidence_async_operations AS operation
   WHERE operation.tenant_id = context.tenant_id
     AND operation.evidence_id = requested_evidence_id
     AND operation.evidence_object_version = evidence_row.current_object_version
     AND operation.state IN ('queued', 'running')
   FOR UPDATE;
  IF FOUND THEN
    RAISE EXCEPTION 'Evidence verification is still active'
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
     AND evidence.version = expected_evidence_version
  RETURNING evidence.current_object_version INTO authoritative_object_version;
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
       'source', 'bm-008-foundation', 'object_version', authoritative_object_version,
       'status', 'quarantined'
     ));

  INSERT INTO bm.outbox_events
    (tenant_id, id, location_id, aggregate_type, aggregate_id, aggregate_version,
     event_type, schema_version, payload)
  VALUES
    (context.tenant_id, outbox_event_id, evidence_row.location_id, 'evidence',
     requested_evidence_id, next_metadata_version, 'internal.evidence.verify.v2', 2,
     jsonb_build_object(
       'evidence_id', requested_evidence_id::text,
       'evidence_object_version', authoritative_object_version::text
     ));
  INSERT INTO bm.outbox_deliveries (tenant_id, event_id, consumer)
  VALUES (context.tenant_id, outbox_event_id, 'evidence-verify-job-enqueuer');

  INSERT INTO bm.evidence_async_operations
    (tenant_id, id, location_id, evidence_id, evidence_object_version,
     evidence_metadata_version, requested_by_actor_id, requested_support_grant_id,
     command_operation, command_idempotency_key)
  VALUES
    (context.tenant_id, operation_id, evidence_row.location_id, requested_evidence_id,
     authoritative_object_version, next_metadata_version, context.actor_id,
     context.support_grant_id, 'evidence.commit_content', command_key);

  response := jsonb_build_object(
    'evidence_id', requested_evidence_id,
    'evidence_version', next_metadata_version,
    'object_version', authoritative_object_version,
    'status', 'quarantined',
    'operation_id', operation_id,
    'audit_id', audit_id,
    'outbox_event_id', outbox_event_id
  );
  PERFORM bm.complete_evidence_command('evidence.commit_content', command_key, response);
  RETURN response;
END
$$;

CREATE OR REPLACE FUNCTION bm.queue_enqueue_next_evidence_verify()
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  principal text := bm.queue_worker_principal();
  event_row record;
  evidence_row bm.evidence_objects%ROWTYPE;
  operation_row bm.evidence_async_operations%ROWTYPE;
  resolved_job_id uuid;
  candidate_job_id uuid := gen_random_uuid();
  expected_payload jsonb;
  deduplication_key text;
  existing_receipt_job_id uuid;
  object_version_text text;
  object_version integer;
  changed_rows integer;
  failure text;
BEGIN
  SELECT delivery.tenant_id, event.id, event.location_id, event.aggregate_type,
         event.aggregate_id, event.aggregate_version, event.event_type,
         event.schema_version, event.payload
    INTO event_row
    FROM bm.outbox_deliveries AS delivery
    JOIN bm.outbox_events AS event
      ON event.tenant_id = delivery.tenant_id AND event.id = delivery.event_id
   WHERE delivery.consumer = 'evidence-verify-job-enqueuer'
     AND delivery.status IN ('pending', 'retryable')
     AND delivery.available_at <= clock_timestamp()
   ORDER BY delivery.available_at, event.occurred_at, event.id
   FOR UPDATE OF delivery SKIP LOCKED
   LIMIT 1;
  IF NOT FOUND THEN RETURN jsonb_build_object('status', 'idle'); END IF;

  IF event_row.aggregate_type <> 'evidence' OR
     jsonb_typeof(event_row.payload) <> 'object' OR
     jsonb_typeof(event_row.payload -> 'evidence_id') <> 'string' OR
     event_row.payload <> jsonb_build_object(
       'evidence_id', event_row.aggregate_id::text,
       'evidence_object_version', event_row.payload -> 'evidence_object_version'
     ) THEN
    failure := 'Unsupported or malformed evidence verification event.';
  ELSIF event_row.event_type = 'internal.evidence.verify.v1' AND
        event_row.schema_version = 1 THEN
    -- Legacy-only compatibility. Historical JSONB numbers have already lost
    -- their original lexeme, so this branch cannot distinguish 1000 from 1e3.
    -- Migration 023 prevents bm_app from creating any new v1 event.
    IF jsonb_typeof(event_row.payload -> 'evidence_object_version') <> 'number' THEN
      failure := 'Unsupported or malformed evidence verification event.';
    END IF;
  ELSIF event_row.event_type = 'internal.evidence.verify.v2' AND
        event_row.schema_version = 2 THEN
    IF jsonb_typeof(event_row.payload -> 'evidence_object_version') <> 'string' THEN
      failure := 'Unsupported or malformed evidence verification event.';
    END IF;
  ELSE
    failure := 'Unsupported or malformed evidence verification event.';
  END IF;

  IF failure IS NULL THEN
    object_version_text := event_row.payload ->> 'evidence_object_version';
    IF object_version_text !~ '^[1-9][0-9]*$' OR NOT pg_input_is_valid(
      object_version_text, 'pg_catalog.int4'
    ) THEN
      failure := 'Unsupported or malformed evidence verification event.';
    ELSE
      -- The only cast is reachable after canonical positive-decimal spelling
      -- and complete int4 input-range validation. v2 string lexemes survive
      -- JSONB unchanged; raw JSON numbers never reach this cast for v2.
      object_version := object_version_text::integer;
      SELECT * INTO evidence_row FROM bm.evidence_objects AS evidence
       WHERE evidence.tenant_id = event_row.tenant_id
         AND evidence.id = event_row.aggregate_id
         AND evidence.location_id = event_row.location_id
         AND evidence.current_object_version = object_version
         AND evidence.version = event_row.aggregate_version
         AND evidence.status = 'quarantined'
       FOR SHARE;
      IF NOT FOUND THEN
        failure := 'Evidence verification event has mismatched authoritative scope or version.';
      ELSE
        SELECT * INTO operation_row FROM bm.evidence_async_operations AS operation
         WHERE operation.tenant_id = event_row.tenant_id
           AND operation.evidence_id = event_row.aggregate_id
           AND operation.evidence_object_version = object_version
           AND operation.evidence_metadata_version = event_row.aggregate_version
         FOR UPDATE;
        IF NOT FOUND THEN
          failure := 'Evidence verification event has no matching async operation.';
        END IF;
      END IF;
    END IF;
  END IF;

  IF failure IS NOT NULL THEN
    UPDATE bm.outbox_deliveries AS delivery
       SET status = 'quarantined', attempt_count = delivery.attempt_count + 1,
           failed_at = transaction_timestamp(), quarantined_at = transaction_timestamp(),
           locked_at = NULL, lease_token = NULL, lease_expires_at = NULL,
           claimed_by_service = NULL, last_error = failure
     WHERE delivery.tenant_id = event_row.tenant_id
       AND delivery.event_id = event_row.id
       AND delivery.consumer = 'evidence-verify-job-enqueuer'
       AND delivery.status IN ('pending', 'retryable');
    RETURN jsonb_build_object(
      'status', 'quarantined', 'tenant_id', event_row.tenant_id,
      'event_id', event_row.id, 'error', failure
    );
  END IF;

  -- v2 is an ingress correction. It maps to the existing closed v1 durable
  -- job because the job is generated only after validation from authoritative
  -- typed columns; no caller lexeme is trusted at this boundary.
  expected_payload := jsonb_build_object(
    'evidence_id', event_row.aggregate_id::text,
    'evidence_object_version', object_version
  );
  deduplication_key := 'evidence:' || event_row.aggregate_id::text || ':object:' ||
    object_version::text || ':verify:v1';

  INSERT INTO bm.durable_jobs
    (tenant_id, id, location_id, source_outbox_event_id, consumer, dedup_key,
     job_type, handler_version, payload, evidence_id, evidence_object_version,
     operation_id, evidence_metadata_version)
  VALUES
    (event_row.tenant_id, candidate_job_id, event_row.location_id, event_row.id,
     'evidence-verify-worker', deduplication_key, 'internal.evidence.verify.v1', 1,
     expected_payload, event_row.aggregate_id, object_version, operation_row.id,
     event_row.aggregate_version)
  ON CONFLICT DO NOTHING
  RETURNING id INTO resolved_job_id;

  IF resolved_job_id IS NULL THEN
    SELECT job.id INTO resolved_job_id FROM bm.durable_jobs AS job
     WHERE job.tenant_id = event_row.tenant_id
       AND job.consumer = 'evidence-verify-worker'
       AND job.dedup_key = deduplication_key
       AND job.location_id = event_row.location_id
       AND job.source_outbox_event_id = event_row.id
       AND job.job_type = 'internal.evidence.verify.v1'
       AND job.handler_version = 1
       AND job.payload = expected_payload
       AND job.evidence_id = event_row.aggregate_id
       AND job.evidence_object_version = object_version
       AND job.operation_id = operation_row.id
       AND job.evidence_metadata_version = event_row.aggregate_version
     FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Evidence verification deduplication conflicts with different work'
        USING ERRCODE = '55000';
    END IF;
  END IF;

  INSERT INTO bm.job_enqueue_receipts (tenant_id, outbox_event_id, consumer, job_id)
  VALUES (event_row.tenant_id, event_row.id, 'evidence-verify-job-enqueuer', resolved_job_id)
  ON CONFLICT DO NOTHING;
  SELECT receipt.job_id INTO existing_receipt_job_id
    FROM bm.job_enqueue_receipts AS receipt
   WHERE receipt.tenant_id = event_row.tenant_id
     AND receipt.outbox_event_id = event_row.id
     AND receipt.consumer = 'evidence-verify-job-enqueuer';
  IF existing_receipt_job_id IS DISTINCT FROM resolved_job_id THEN
    RAISE EXCEPTION 'Evidence verification delivery is linked to different work'
      USING ERRCODE = '55000';
  END IF;

  INSERT INTO bm.consumer_effects (tenant_id, consumer, event_id, effect)
  VALUES (
    event_row.tenant_id, 'evidence-verify-job-enqueuer', event_row.id,
    jsonb_build_object('job_id', resolved_job_id::text)
  ) ON CONFLICT DO NOTHING;
  IF NOT EXISTS (
    SELECT 1 FROM bm.consumer_effects AS effect
     WHERE effect.tenant_id = event_row.tenant_id
       AND effect.consumer = 'evidence-verify-job-enqueuer'
       AND effect.event_id = event_row.id
       AND effect.effect = jsonb_build_object('job_id', resolved_job_id::text)
  ) THEN
    RAISE EXCEPTION 'Evidence verification enqueue effect conflicts with durable work'
      USING ERRCODE = '55000';
  END IF;

  UPDATE bm.evidence_async_operations AS operation
     SET job_id = resolved_job_id, version = operation.version + 1
   WHERE operation.tenant_id = event_row.tenant_id
     AND operation.id = operation_row.id
     AND operation.state = 'queued' AND operation.job_id IS NULL;
  GET DIAGNOSTICS changed_rows = ROW_COUNT;
  IF changed_rows = 0 AND NOT EXISTS (
    SELECT 1 FROM bm.evidence_async_operations AS operation
     WHERE operation.tenant_id = event_row.tenant_id
       AND operation.id = operation_row.id
       AND operation.job_id = resolved_job_id
  ) THEN
    RAISE EXCEPTION 'Evidence async operation changed concurrently'
      USING ERRCODE = '40001';
  END IF;

  UPDATE bm.outbox_deliveries AS delivery
     SET status = 'processed', attempt_count = delivery.attempt_count + 1,
         locked_at = NULL, processed_at = transaction_timestamp(), last_error = NULL,
         lease_token = NULL, lease_expires_at = NULL, claimed_by_service = NULL
   WHERE delivery.tenant_id = event_row.tenant_id
     AND delivery.event_id = event_row.id
     AND delivery.consumer = 'evidence-verify-job-enqueuer'
     AND delivery.status IN ('pending', 'retryable');
  GET DIAGNOSTICS changed_rows = ROW_COUNT;
  IF changed_rows <> 1 THEN
    RAISE EXCEPTION 'Evidence verification delivery changed concurrently'
      USING ERRCODE = '40001';
  END IF;

  RETURN jsonb_build_object(
    'status', 'enqueued', 'tenant_id', event_row.tenant_id,
    'event_id', event_row.id, 'job_id', resolved_job_id,
    'worker_principal', principal
  );
END
$$;

ALTER FUNCTION bm.guard_reserved_evidence_verify_event_insert() OWNER TO bm_queue_executor;
ALTER FUNCTION bm.commit_evidence_content(uuid, integer, integer, text, bigint, text, text, text, text, text)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.queue_enqueue_next_evidence_verify() OWNER TO bm_queue_executor;

REVOKE EXECUTE ON FUNCTION bm.guard_reserved_evidence_verify_event_insert()
  FROM PUBLIC, bm_app, bm_worker;
REVOKE EXECUTE ON FUNCTION
  bm.commit_evidence_content(uuid, integer, integer, text, bigint, text, text, text, text, text)
  FROM PUBLIC, bm_worker;
REVOKE EXECUTE ON FUNCTION bm.queue_enqueue_next_evidence_verify() FROM PUBLIC, bm_app;

GRANT EXECUTE ON FUNCTION
  bm.commit_evidence_content(uuid, integer, integer, text, bigint, text, text, text, text, text)
  TO bm_app;
GRANT EXECUTE ON FUNCTION bm.queue_enqueue_next_evidence_verify() TO bm_worker;

-- Reassert the global worker capability model after replacing fixed commands.
REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA bm FROM bm_worker;
REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA bm FROM bm_worker;
REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
