-- BM-008 Foundation QA remediation: serialize evidence heads, safely retire
-- stale verification work, and range-check the closed verification payload.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

-- Stale pending/retryable verification work is data to retire, not work that
-- must first be leased. Only the fixed SECURITY DEFINER claim command can use
-- this additional reviewed transition; runtime roles retain zero table DML.
CREATE OR REPLACE FUNCTION bm.guard_durable_job_update()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  IF (NEW.tenant_id, NEW.id, NEW.location_id, NEW.source_outbox_event_id, NEW.consumer,
      NEW.dedup_key, NEW.job_type, NEW.handler_version, NEW.payload, NEW.evidence_id,
      NEW.evidence_object_version, NEW.operation_id, NEW.evidence_metadata_version,
      NEW.max_attempts, NEW.created_at) IS DISTINCT FROM
     (OLD.tenant_id, OLD.id, OLD.location_id, OLD.source_outbox_event_id, OLD.consumer,
      OLD.dedup_key, OLD.job_type, OLD.handler_version, OLD.payload, OLD.evidence_id,
      OLD.evidence_object_version, OLD.operation_id, OLD.evidence_metadata_version,
      OLD.max_attempts, OLD.created_at) THEN
    RAISE EXCEPTION 'Durable job identity, ownership, handler, payload, operation, and source are immutable'
      USING ERRCODE = '55000';
  END IF;
  IF NEW.version <> OLD.version + 1 THEN
    RAISE EXCEPTION 'Durable job updates must advance version by exactly one'
      USING ERRCODE = '40001';
  END IF;
  IF NOT (
    (OLD.status IN ('pending', 'retryable') AND NEW.status IN ('running', 'quarantined')) OR
    (OLD.status = 'running' AND NEW.status IN ('running', 'succeeded', 'retryable', 'quarantined'))
  ) THEN
    RAISE EXCEPTION 'Invalid durable job state transition from % to %', OLD.status, NEW.status
      USING ERRCODE = '55000';
  END IF;
  NEW.updated_at := transaction_timestamp();
  RETURN NEW;
END
$$;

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

  -- Operation queued covers an unenqueued/pending job and retryable work;
  -- operation running covers a live or reclaimable attempt. Terminal operation
  -- states do not block a later immutable object version.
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

  IF event_row.event_type <> 'internal.evidence.verify.v1' OR
     event_row.schema_version <> 1 OR event_row.aggregate_type <> 'evidence' OR
     jsonb_typeof(event_row.payload) <> 'object' OR
     event_row.payload <> jsonb_build_object(
       'evidence_id', event_row.aggregate_id::text,
       'evidence_object_version', event_row.payload -> 'evidence_object_version'
     ) OR jsonb_typeof(event_row.payload -> 'evidence_object_version') <> 'number' THEN
    failure := 'Unsupported or malformed evidence verification event.';
  ELSE
    object_version_text := event_row.payload ->> 'evidence_object_version';
    IF object_version_text !~ '^[1-9][0-9]*$' OR NOT pg_input_is_valid(
      object_version_text, 'pg_catalog.int4'
    ) THEN
      failure := 'Unsupported or malformed evidence verification event.';
    ELSE
      -- The cast is reachable only after canonical positive shape and int4
      -- input-range validation, so untrusted payload text cannot raise 22003.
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

CREATE OR REPLACE FUNCTION bm.queue_claim_next_evidence_verify_job(lease_duration_seconds integer)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  principal text := bm.queue_worker_principal();
  job_row bm.durable_jobs%ROWTYPE;
  evidence_row bm.evidence_objects%ROWTYPE;
  version_row bm.evidence_object_versions%ROWTYPE;
  declaration_row bm.evidence_intake_declarations%ROWTYPE;
  operation_row bm.evidence_async_operations%ROWTYPE;
  lease_started_at timestamptz;
  capability uuid;
  retirement_capability uuid;
  retired_job_id uuid;
  retired_error text;
  stale_reason text;
  changed_rows integer;
  scan_count integer;
BEGIN
  IF lease_duration_seconds NOT BETWEEN 1 AND 3600 THEN
    RAISE EXCEPTION 'Lease duration must be between 1 and 3600 seconds'
      USING ERRCODE = '22023';
  END IF;

  -- Bound one poll even if legacy/manual corruption left many stale rows.
  -- Every stale row selected is terminally changed, so subsequent polls also
  -- make progress and the same poison row cannot be selected again.
  FOR scan_count IN 1..100 LOOP
    SELECT job.* INTO job_row FROM bm.durable_jobs AS job
     WHERE job.consumer = 'evidence-verify-worker'
       AND job.job_type = 'internal.evidence.verify.v1'
       AND job.handler_version = 1
       AND (
         (job.status IN ('pending', 'retryable') AND job.available_at <= clock_timestamp()) OR
         (job.status = 'running' AND job.lease_expires_at <= clock_timestamp())
       )
     ORDER BY job.available_at, job.created_at, job.id
     FOR UPDATE SKIP LOCKED LIMIT 1;
    IF NOT FOUND THEN
      IF retired_job_id IS NOT NULL THEN
        RETURN jsonb_build_object(
          'status', 'quarantined', 'job_id', retired_job_id, 'error', retired_error
        );
      END IF;
      RETURN jsonb_build_object('status', 'idle');
    END IF;

    SELECT * INTO evidence_row FROM bm.evidence_objects AS evidence
     WHERE evidence.tenant_id = job_row.tenant_id
       AND evidence.id = job_row.evidence_id
     FOR SHARE;
    SELECT * INTO version_row FROM bm.evidence_object_versions AS version
     WHERE version.tenant_id = job_row.tenant_id
       AND version.evidence_id = job_row.evidence_id
       AND version.object_version = job_row.evidence_object_version
     FOR SHARE;
    SELECT * INTO declaration_row FROM bm.evidence_intake_declarations AS declaration
     WHERE declaration.tenant_id = job_row.tenant_id
       AND declaration.evidence_id = job_row.evidence_id
     FOR SHARE;
    SELECT * INTO operation_row FROM bm.evidence_async_operations AS operation
     WHERE operation.tenant_id = job_row.tenant_id
       AND operation.id = job_row.operation_id
     FOR UPDATE;

    stale_reason := NULL;
    IF evidence_row.id IS NULL OR version_row.evidence_id IS NULL OR
       declaration_row.evidence_id IS NULL OR operation_row.id IS NULL THEN
      stale_reason := 'Evidence verification no longer has complete authoritative scope.';
    ELSIF evidence_row.location_id IS DISTINCT FROM job_row.location_id OR
          evidence_row.current_object_version IS DISTINCT FROM job_row.evidence_object_version OR
          evidence_row.version IS DISTINCT FROM job_row.evidence_metadata_version OR
          evidence_row.status <> 'quarantined' THEN
      stale_reason := 'Evidence verification was superseded by authoritative evidence state.';
    ELSIF operation_row.evidence_id IS DISTINCT FROM job_row.evidence_id OR
          operation_row.evidence_object_version IS DISTINCT FROM job_row.evidence_object_version OR
          operation_row.evidence_metadata_version IS DISTINCT FROM job_row.evidence_metadata_version OR
          operation_row.job_id IS DISTINCT FROM job_row.id OR
          operation_row.state <> (CASE
            WHEN job_row.status = 'running' THEN 'running' ELSE 'queued'
          END) THEN
      stale_reason := 'Evidence verification operation is no longer compatible with this work.';
    ELSIF job_row.payload <> jsonb_build_object(
      'evidence_id', job_row.evidence_id::text,
      'evidence_object_version', job_row.evidence_object_version
    ) THEN
      stale_reason := 'Evidence verification payload no longer matches authoritative work.';
    END IF;

    IF stale_reason IS NOT NULL THEN
      IF job_row.status = 'pending' THEN
        -- Preserve the existing durable-job consistency contract by recording
        -- a closed internal retirement attempt; its capability is never
        -- returned and is not active on the terminal job.
        lease_started_at := transaction_timestamp();
        retirement_capability := gen_random_uuid();
        INSERT INTO bm.job_attempts
          (tenant_id, job_id, attempt_number, lease_token, worker_service,
           claimed_at, lease_expires_at, completed_at, outcome, error_code, error_message)
        VALUES
          (job_row.tenant_id, job_row.id, 1, retirement_capability, principal,
           lease_started_at, lease_started_at + interval '1 second', transaction_timestamp(),
           'quarantined', 'VERIFICATION_SUPERSEDED', stale_reason);
        UPDATE bm.durable_jobs AS job
           SET status = 'quarantined', attempt_count = 1,
               claimed_at = NULL, lease_expires_at = NULL, lease_token = NULL,
               claimed_by_service = NULL, failed_at = transaction_timestamp(),
               quarantined_at = transaction_timestamp(),
               last_error_code = 'VERIFICATION_SUPERSEDED',
               last_error_message = stale_reason, version = job.version + 1
         WHERE job.tenant_id = job_row.tenant_id AND job.id = job_row.id
           AND job.status = 'pending' AND job.version = job_row.version;
      ELSIF job_row.status = 'retryable' THEN
        UPDATE bm.durable_jobs AS job
           SET status = 'quarantined', claimed_at = NULL, lease_expires_at = NULL,
               lease_token = NULL, claimed_by_service = NULL,
               failed_at = transaction_timestamp(), quarantined_at = transaction_timestamp(),
               last_error_code = 'VERIFICATION_SUPERSEDED',
               last_error_message = stale_reason, version = job.version + 1
         WHERE job.tenant_id = job_row.tenant_id AND job.id = job_row.id
           AND job.status = 'retryable' AND job.version = job_row.version;
      ELSE
        UPDATE bm.job_attempts AS attempt
           SET outcome = 'quarantined', completed_at = transaction_timestamp(),
               error_code = 'VERIFICATION_SUPERSEDED', error_message = stale_reason
         WHERE attempt.tenant_id = job_row.tenant_id AND attempt.job_id = job_row.id
           AND attempt.attempt_number = job_row.attempt_count
           AND attempt.lease_token = job_row.lease_token
           AND attempt.worker_service = job_row.claimed_by_service
           AND attempt.lease_expires_at = job_row.lease_expires_at
           AND attempt.outcome = 'running' AND attempt.lease_expires_at <= clock_timestamp();
        GET DIAGNOSTICS changed_rows = ROW_COUNT;
        IF changed_rows <> 1 THEN
          RAISE EXCEPTION 'Expired stale evidence verification is missing its attempt'
            USING ERRCODE = '55000';
        END IF;
        UPDATE bm.durable_jobs AS job
           SET status = 'quarantined', claimed_at = NULL, lease_expires_at = NULL,
               lease_token = NULL, claimed_by_service = NULL,
               failed_at = transaction_timestamp(), quarantined_at = transaction_timestamp(),
               last_error_code = 'VERIFICATION_SUPERSEDED',
               last_error_message = stale_reason, version = job.version + 1
         WHERE job.tenant_id = job_row.tenant_id AND job.id = job_row.id
           AND job.status = 'running' AND job.version = job_row.version
           AND job.lease_token = job_row.lease_token
           AND job.lease_expires_at <= clock_timestamp();
      END IF;
      GET DIAGNOSTICS changed_rows = ROW_COUNT;
      IF changed_rows <> 1 THEN
        RAISE EXCEPTION 'Stale evidence verification changed concurrently'
          USING ERRCODE = '40001';
      END IF;

      UPDATE bm.evidence_async_operations AS operation
         SET state = 'failed', result_resource_type = 'evidence',
             result_resource_id = operation.evidence_id,
             error_code = 'VERIFICATION_SUPERSEDED', version = operation.version + 1
       WHERE operation.tenant_id = job_row.tenant_id
         AND operation.id = job_row.operation_id
         AND operation.state IN ('queued', 'running');
      GET DIAGNOSTICS changed_rows = ROW_COUNT;
      IF operation_row.state IN ('queued', 'running') AND changed_rows <> 1 THEN
        RAISE EXCEPTION 'Stale evidence verification operation changed concurrently'
          USING ERRCODE = '40001';
      END IF;

      INSERT INTO bm.audit_events
        (tenant_id, id, location_id, actor_id, actor_kind, service_principal,
         action, record_type, record_id, record_version, details)
      VALUES
        (job_row.tenant_id, gen_random_uuid(), job_row.location_id, NULL, 'service',
         principal, 'evidence.verification_superseded', 'evidence', job_row.evidence_id,
         evidence_row.version,
         jsonb_build_object(
           'source', 'bm-008-foundation',
           'object_version', job_row.evidence_object_version,
           'error_code', 'VERIFICATION_SUPERSEDED'
         ));
      retired_job_id := job_row.id;
      retired_error := stale_reason;
      CONTINUE;
    END IF;

    IF job_row.status = 'running' THEN
      UPDATE bm.job_attempts AS attempt
         SET outcome = 'lease_expired', completed_at = transaction_timestamp(),
             error_code = 'LEASE_EXPIRED',
             error_message = 'Worker lease expired before evidence verification completed.'
       WHERE attempt.tenant_id = job_row.tenant_id AND attempt.job_id = job_row.id
         AND attempt.attempt_number = job_row.attempt_count
         AND attempt.lease_token = job_row.lease_token
         AND attempt.worker_service = job_row.claimed_by_service
         AND attempt.lease_expires_at = job_row.lease_expires_at
         AND attempt.outcome = 'running' AND attempt.lease_expires_at <= clock_timestamp();
      GET DIAGNOSTICS changed_rows = ROW_COUNT;
      IF changed_rows <> 1 THEN
        RAISE EXCEPTION 'Expired evidence verification is missing its attempt'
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
          RAISE EXCEPTION 'Expired evidence verification changed concurrently'
            USING ERRCODE = '40001';
        END IF;
        UPDATE bm.evidence_async_operations AS operation
           SET state = 'failed', result_resource_type = 'evidence',
               result_resource_id = operation.evidence_id, error_code = 'LEASE_EXPIRED',
               version = operation.version + 1
         WHERE operation.tenant_id = job_row.tenant_id
           AND operation.id = job_row.operation_id
           AND operation.state = 'running' AND operation.job_id = job_row.id;
        INSERT INTO bm.audit_events
          (tenant_id, id, location_id, actor_id, actor_kind, service_principal,
           action, record_type, record_id, record_version, details)
        VALUES
          (job_row.tenant_id, gen_random_uuid(), job_row.location_id, NULL, 'service',
           principal, 'evidence.verification_failed', 'evidence', job_row.evidence_id,
           job_row.evidence_metadata_version,
           jsonb_build_object('source', 'bm-008-foundation', 'error_code', 'LEASE_EXPIRED'));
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
             last_error_message = 'Worker lease expired before evidence verification completed.',
             version = job.version + 1
       WHERE job.tenant_id = job_row.tenant_id AND job.id = job_row.id
         AND job.status = 'running' AND job.version = job_row.version
         AND job.lease_token = job_row.lease_token
         AND job.lease_expires_at <= clock_timestamp()
      RETURNING job.* INTO job_row;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'Expired evidence verification changed concurrently'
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
      RAISE EXCEPTION 'Evidence verification claim changed concurrently'
        USING ERRCODE = '40001';
    END IF;
    INSERT INTO bm.job_attempts
      (tenant_id, job_id, attempt_number, lease_token, worker_service,
       claimed_at, lease_expires_at)
    VALUES
      (job_row.tenant_id, job_row.id, job_row.attempt_count, capability,
       principal, job_row.claimed_at, job_row.lease_expires_at);
    UPDATE bm.evidence_async_operations AS operation
       SET state = 'running', version = operation.version + 1
     WHERE operation.tenant_id = job_row.tenant_id
       AND operation.id = job_row.operation_id
       AND operation.state = 'queued' AND operation.job_id = job_row.id;

    RETURN jsonb_build_object(
      'status', 'claimed', 'tenant_id', job_row.tenant_id, 'job_id', job_row.id,
      'location_id', job_row.location_id,
      'source_outbox_event_id', job_row.source_outbox_event_id,
      'consumer', job_row.consumer, 'job_type', job_row.job_type,
      'handler_version', job_row.handler_version, 'payload', job_row.payload,
      'evidence_id', job_row.evidence_id,
      'evidence_object_version', job_row.evidence_object_version,
      'evidence_metadata_version', job_row.evidence_metadata_version,
      'operation_id', job_row.operation_id,
      'storage_provider', version_row.storage_provider,
      'storage_key', version_row.storage_key,
      'provider_object_version', version_row.provider_object_version,
      'original_filename', version_row.original_filename,
      'stored_media_type', version_row.media_type,
      'stored_byte_size', version_row.byte_size,
      'stored_checksum_sha256', version_row.checksum_sha256,
      'declared_media_type', declaration_row.declared_media_type,
      'declared_byte_size', declaration_row.declared_byte_size,
      'declared_checksum_sha256', declaration_row.declared_checksum_sha256,
      'attempt_number', job_row.attempt_count, 'max_attempts', job_row.max_attempts,
      'lease_token', capability, 'worker_principal', principal,
      'job_version', job_row.version
    );
  END LOOP;

  RETURN jsonb_build_object(
    'status', 'quarantined', 'job_id', retired_job_id,
    'error', 'Bounded stale evidence verification retirement limit reached.'
  );
END
$$;

ALTER FUNCTION bm.guard_durable_job_update() OWNER TO bm_queue_executor;
ALTER FUNCTION bm.commit_evidence_content(uuid, integer, integer, text, bigint, text, text, text, text, text)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.queue_enqueue_next_evidence_verify() OWNER TO bm_queue_executor;
ALTER FUNCTION bm.queue_claim_next_evidence_verify_job(integer) OWNER TO bm_queue_executor;

REVOKE EXECUTE ON FUNCTION bm.guard_durable_job_update() FROM PUBLIC, bm_app, bm_worker;
REVOKE EXECUTE ON FUNCTION
  bm.commit_evidence_content(uuid, integer, integer, text, bigint, text, text, text, text, text)
  FROM PUBLIC, bm_worker;
REVOKE EXECUTE ON FUNCTION bm.queue_enqueue_next_evidence_verify() FROM PUBLIC, bm_app;
REVOKE EXECUTE ON FUNCTION bm.queue_claim_next_evidence_verify_job(integer) FROM PUBLIC, bm_app;

GRANT EXECUTE ON FUNCTION
  bm.commit_evidence_content(uuid, integer, integer, text, bigint, text, text, text, text, text)
  TO bm_app;
GRANT EXECUTE ON FUNCTION bm.queue_enqueue_next_evidence_verify() TO bm_worker;
GRANT EXECUTE ON FUNCTION bm.queue_claim_next_evidence_verify_job(integer) TO bm_worker;

-- Reassert the global worker capability model after replacing fixed commands.
REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA bm FROM bm_worker;
REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA bm FROM bm_worker;
REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
