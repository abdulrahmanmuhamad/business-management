-- BM-008 Foundation prerequisite: fixed real evidence verification work and
-- capability-mediated settlement. The synthetic MG-02 path remains unchanged.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

ALTER TABLE bm.durable_jobs
  ADD COLUMN operation_id uuid,
  ADD COLUMN evidence_metadata_version integer CHECK (evidence_metadata_version > 0),
  ADD CONSTRAINT durable_jobs_operation_fk
    FOREIGN KEY (tenant_id, operation_id)
    REFERENCES bm.evidence_async_operations(tenant_id, id) ON DELETE RESTRICT,
  ADD CONSTRAINT durable_jobs_verification_authority_pair CHECK (
    (operation_id IS NULL) = (evidence_metadata_version IS NULL)
  );

ALTER TABLE bm.evidence_async_operations
  ADD CONSTRAINT evidence_async_operations_job_fk
  FOREIGN KEY (tenant_id, job_id) REFERENCES bm.durable_jobs(tenant_id, id) ON DELETE RESTRICT;

ALTER TABLE bm.durable_jobs
  DROP CONSTRAINT durable_jobs_registered_payload_shape;
ALTER TABLE bm.durable_jobs
  ADD CONSTRAINT durable_jobs_registered_payload_shape CHECK (
    (
      job_type <> 'internal.evidence.noop.v1' OR (
        handler_version = 1
        AND evidence_id IS NOT NULL
        AND evidence_object_version IS NOT NULL
        AND operation_id IS NULL
        AND evidence_metadata_version IS NULL
        AND payload = jsonb_build_object(
          'evidence_id', evidence_id::text,
          'evidence_object_version', evidence_object_version
        )
      )
    ) AND (
      job_type <> 'internal.evidence.verify.v1' OR (
        consumer = 'evidence-verify-worker'
        AND handler_version = 1
        AND evidence_id IS NOT NULL
        AND evidence_object_version IS NOT NULL
        AND operation_id IS NOT NULL
        AND evidence_metadata_version IS NOT NULL
        AND payload = jsonb_build_object(
          'evidence_id', evidence_id::text,
          'evidence_object_version', evidence_object_version
        )
      )
    )
  );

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
    (OLD.status IN ('pending', 'retryable') AND NEW.status = 'running') OR
    (OLD.status = 'running' AND NEW.status IN ('running', 'succeeded', 'retryable', 'quarantined'))
  ) THEN
    RAISE EXCEPTION 'Invalid durable job state transition from % to %', OLD.status, NEW.status
      USING ERRCODE = '55000';
  END IF;
  NEW.updated_at := transaction_timestamp();
  RETURN NEW;
END
$$;

CREATE FUNCTION bm.queue_enqueue_next_evidence_verify()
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
     ) OR jsonb_typeof(event_row.payload -> 'evidence_object_version') <> 'number' OR
     (event_row.payload ->> 'evidence_object_version') !~ '^[1-9][0-9]*$' THEN
    failure := 'Unsupported or malformed evidence verification event.';
  ELSE
    object_version := (event_row.payload ->> 'evidence_object_version')::integer;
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

CREATE FUNCTION bm.queue_claim_next_evidence_verify_job(lease_duration_seconds integer)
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
  lease_started_at timestamptz;
  capability uuid;
  changed_rows integer;
BEGIN
  IF lease_duration_seconds NOT BETWEEN 1 AND 3600 THEN
    RAISE EXCEPTION 'Lease duration must be between 1 and 3600 seconds'
      USING ERRCODE = '22023';
  END IF;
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
  IF NOT FOUND THEN RETURN jsonb_build_object('status', 'idle'); END IF;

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

  SELECT * INTO evidence_row FROM bm.evidence_objects AS evidence
   WHERE evidence.tenant_id = job_row.tenant_id AND evidence.id = job_row.evidence_id
     AND evidence.location_id = job_row.location_id
     AND evidence.current_object_version = job_row.evidence_object_version
     AND evidence.version = job_row.evidence_metadata_version
     AND evidence.status = 'quarantined'
   FOR SHARE;
  SELECT * INTO version_row FROM bm.evidence_object_versions AS version
   WHERE version.tenant_id = job_row.tenant_id AND version.evidence_id = job_row.evidence_id
     AND version.object_version = job_row.evidence_object_version
   FOR SHARE;
  SELECT * INTO declaration_row FROM bm.evidence_intake_declarations AS declaration
   WHERE declaration.tenant_id = job_row.tenant_id
     AND declaration.evidence_id = job_row.evidence_id
   FOR SHARE;
  IF evidence_row.id IS NULL OR version_row.evidence_id IS NULL OR declaration_row.evidence_id IS NULL OR
     job_row.payload <> jsonb_build_object(
       'evidence_id', job_row.evidence_id::text,
       'evidence_object_version', job_row.evidence_object_version
     ) THEN
    RAISE EXCEPTION 'Evidence verification job lost authoritative scope'
      USING ERRCODE = '55000';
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
END
$$;

CREATE FUNCTION bm.queue_settle_evidence_verify_success(
  requested_job_id uuid,
  requested_attempt_number integer,
  requested_lease_token uuid,
  expected_job_version integer,
  observed_object_state text,
  observed_checksum_sha256 text,
  observed_byte_size bigint,
  detected_media_type text
)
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
  lifecycle_result text;
  operation_result text;
  public_result text;
  result_error_code text;
  next_evidence_version integer;
  expected_effect jsonb;
  outbox_event_id uuid := gen_random_uuid();
  changed_rows integer;
BEGIN
  IF observed_object_state NOT IN ('present', 'missing') OR
     (observed_object_state = 'missing' AND
       (observed_checksum_sha256 IS NOT NULL OR observed_byte_size IS NOT NULL OR detected_media_type IS NOT NULL)) OR
     (observed_object_state = 'present' AND (
       observed_checksum_sha256 !~ '^[a-f0-9]{64}$' OR
       observed_byte_size NOT BETWEEN 0 AND 1073741824 OR
       detected_media_type IS NULL OR length(detected_media_type) NOT BETWEEN 1 AND 100 OR
       detected_media_type ~ '[[:cntrl:]]'
     )) THEN
    RAISE EXCEPTION 'Evidence verification observation is invalid' USING ERRCODE = '22023';
  END IF;

  SELECT job.* INTO job_row FROM bm.durable_jobs AS job
   WHERE job.id = requested_job_id
     AND job.status = 'running'
     AND job.consumer = 'evidence-verify-worker'
     AND job.job_type = 'internal.evidence.verify.v1'
     AND job.handler_version = 1
     AND job.attempt_count = requested_attempt_number
     AND job.lease_token = requested_lease_token
     AND job.claimed_by_service = principal
     AND job.version = expected_job_version
     AND clock_timestamp() < job.lease_expires_at
   FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  PERFORM 1 FROM bm.job_attempts AS attempt
   WHERE attempt.tenant_id = job_row.tenant_id AND attempt.job_id = job_row.id
     AND attempt.attempt_number = job_row.attempt_count
     AND attempt.lease_token = job_row.lease_token
     AND attempt.worker_service = principal
     AND attempt.lease_expires_at = job_row.lease_expires_at
     AND attempt.outcome = 'running' AND clock_timestamp() < attempt.lease_expires_at
   FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO evidence_row FROM bm.evidence_objects AS evidence
   WHERE evidence.tenant_id = job_row.tenant_id AND evidence.id = job_row.evidence_id
     AND evidence.location_id = job_row.location_id
     AND evidence.current_object_version = job_row.evidence_object_version
     AND evidence.version = job_row.evidence_metadata_version
     AND evidence.status = 'quarantined'
   FOR UPDATE;
  SELECT * INTO version_row FROM bm.evidence_object_versions AS version
   WHERE version.tenant_id = job_row.tenant_id AND version.evidence_id = job_row.evidence_id
     AND version.object_version = job_row.evidence_object_version FOR SHARE;
  SELECT * INTO declaration_row FROM bm.evidence_intake_declarations AS declaration
   WHERE declaration.tenant_id = job_row.tenant_id
     AND declaration.evidence_id = job_row.evidence_id FOR SHARE;
  IF evidence_row.id IS NULL OR version_row.evidence_id IS NULL OR declaration_row.evidence_id IS NULL OR
     job_row.payload <> jsonb_build_object(
       'evidence_id', job_row.evidence_id::text,
       'evidence_object_version', job_row.evidence_object_version
     ) THEN
    RAISE EXCEPTION 'Evidence verification settlement lost authoritative state'
      USING ERRCODE = '55000';
  END IF;

  IF observed_object_state = 'missing' THEN
    lifecycle_result := 'rejected';
    operation_result := 'failed';
    public_result := 'failed';
    result_error_code := 'OBJECT_MISSING';
  ELSIF observed_checksum_sha256 <> version_row.checksum_sha256 OR
        observed_checksum_sha256 <> declaration_row.declared_checksum_sha256 OR
        observed_byte_size <> version_row.byte_size OR
        observed_byte_size <> declaration_row.declared_byte_size THEN
    lifecycle_result := 'rejected';
    operation_result := 'failed';
    public_result := 'failed';
    result_error_code := 'CONTENT_INTEGRITY_MISMATCH';
  ELSIF detected_media_type NOT IN ('application/pdf', 'image/jpeg', 'image/png', 'text/csv') OR
        detected_media_type <> version_row.media_type OR
        detected_media_type <> declaration_row.declared_media_type THEN
    lifecycle_result := 'quarantined';
    operation_result := 'needs_attention';
    public_result := 'needs_attention';
    result_error_code := 'MEDIA_TYPE_MISMATCH';
  ELSE
    lifecycle_result := 'clean';
    operation_result := 'succeeded';
    public_result := 'clean';
    result_error_code := NULL;
  END IF;

  next_evidence_version := evidence_row.version + 1;
  UPDATE bm.evidence_objects AS evidence
     SET status = lifecycle_result, version = next_evidence_version
   WHERE evidence.tenant_id = job_row.tenant_id AND evidence.id = job_row.evidence_id
     AND evidence.version = job_row.evidence_metadata_version
     AND evidence.status = 'quarantined';
  GET DIAGNOSTICS changed_rows = ROW_COUNT;
  IF changed_rows <> 1 THEN
    RAISE EXCEPTION 'Evidence lifecycle changed during verification settlement'
      USING ERRCODE = '40001';
  END IF;

  expected_effect := jsonb_build_object(
    'job_id', job_row.id::text,
    'evidence_id', job_row.evidence_id::text,
    'evidence_object_version', job_row.evidence_object_version,
    'lifecycle_result', lifecycle_result
  );
  INSERT INTO bm.consumer_effects (tenant_id, consumer, event_id, effect)
  VALUES (job_row.tenant_id, 'evidence-verify-worker', job_row.source_outbox_event_id, expected_effect)
  ON CONFLICT DO NOTHING;
  IF NOT EXISTS (
    SELECT 1 FROM bm.consumer_effects AS effect
     WHERE effect.tenant_id = job_row.tenant_id
       AND effect.consumer = 'evidence-verify-worker'
       AND effect.event_id = job_row.source_outbox_event_id
       AND effect.effect = expected_effect
  ) THEN
    RAISE EXCEPTION 'Evidence verification effect conflicts with durable work'
      USING ERRCODE = '55000';
  END IF;

  UPDATE bm.job_attempts AS attempt
     SET outcome = 'succeeded', completed_at = transaction_timestamp()
   WHERE attempt.tenant_id = job_row.tenant_id AND attempt.job_id = job_row.id
     AND attempt.attempt_number = job_row.attempt_count
     AND attempt.lease_token = job_row.lease_token
     AND attempt.worker_service = principal AND attempt.outcome = 'running'
     AND clock_timestamp() < attempt.lease_expires_at;
  GET DIAGNOSTICS changed_rows = ROW_COUNT;
  IF changed_rows <> 1 THEN
    RAISE EXCEPTION 'Evidence verification lease expired during settlement'
      USING ERRCODE = '55000';
  END IF;
  UPDATE bm.durable_jobs AS job
     SET status = 'succeeded', claimed_at = NULL, lease_expires_at = NULL,
         lease_token = NULL, claimed_by_service = NULL,
         succeeded_at = transaction_timestamp(), version = job.version + 1
   WHERE job.tenant_id = job_row.tenant_id AND job.id = job_row.id
     AND job.status = 'running' AND job.attempt_count = job_row.attempt_count
     AND job.lease_token = requested_lease_token
     AND job.claimed_by_service = principal AND job.version = expected_job_version
     AND clock_timestamp() < job.lease_expires_at;
  GET DIAGNOSTICS changed_rows = ROW_COUNT;
  IF changed_rows <> 1 THEN
    RAISE EXCEPTION 'Evidence verification lease expired during settlement'
      USING ERRCODE = '55000';
  END IF;
  UPDATE bm.evidence_async_operations AS operation
     SET state = operation_result, result_resource_type = 'evidence',
         result_resource_id = job_row.evidence_id, error_code = result_error_code,
         version = operation.version + 1
   WHERE operation.tenant_id = job_row.tenant_id
     AND operation.id = job_row.operation_id
     AND operation.job_id = job_row.id AND operation.state = 'running';
  GET DIAGNOSTICS changed_rows = ROW_COUNT;
  IF changed_rows <> 1 THEN
    RAISE EXCEPTION 'Evidence operation changed during verification settlement'
      USING ERRCODE = '40001';
  END IF;

  INSERT INTO bm.audit_events
    (tenant_id, id, location_id, actor_id, actor_kind, service_principal,
     action, record_type, record_id, record_version, details)
  VALUES
    (job_row.tenant_id, gen_random_uuid(), job_row.location_id, NULL, 'service',
     principal, 'evidence.verification_' || lifecycle_result, 'evidence',
     job_row.evidence_id, next_evidence_version,
     jsonb_build_object(
       'source', 'bm-008-foundation',
       'object_version', job_row.evidence_object_version,
       'result', lifecycle_result,
       'error_code', result_error_code
     ));
  INSERT INTO bm.outbox_events
    (tenant_id, id, location_id, aggregate_type, aggregate_id, aggregate_version,
     event_type, schema_version, payload)
  VALUES
    (job_row.tenant_id, outbox_event_id, job_row.location_id, 'evidence',
     job_row.evidence_id, next_evidence_version, 'evidence.accepted.v1', 1,
     jsonb_build_object(
       'evidence_id', job_row.evidence_id::text,
       'evidence_version', next_evidence_version,
       'candidate_id', NULL,
       'status', public_result
     ));
  RETURN jsonb_build_object(
    'status', lifecycle_result, 'evidence_id', job_row.evidence_id,
    'evidence_version', next_evidence_version,
    'operation_id', job_row.operation_id,
    'outbox_event_id', outbox_event_id
  );
END
$$;

CREATE FUNCTION bm.queue_settle_evidence_verify_failure(
  requested_job_id uuid,
  requested_attempt_number integer,
  requested_lease_token uuid,
  expected_job_version integer,
  error_message text
)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  principal text := bm.queue_worker_principal();
  job_row bm.durable_jobs%ROWTYPE;
  resulting_status text;
  retry_delay_seconds integer;
  changed_rows integer;
BEGIN
  IF error_message IS NULL OR length(error_message) NOT BETWEEN 1 AND 1000 OR
     error_message ~ '[[:cntrl:]]' THEN
    RAISE EXCEPTION 'Evidence verification failure detail is invalid' USING ERRCODE = '22023';
  END IF;
  SELECT job.* INTO job_row FROM bm.durable_jobs AS job
   WHERE job.id = requested_job_id AND job.status = 'running'
     AND job.consumer = 'evidence-verify-worker'
     AND job.job_type = 'internal.evidence.verify.v1' AND job.handler_version = 1
     AND job.attempt_count = requested_attempt_number
     AND job.lease_token = requested_lease_token
     AND job.claimed_by_service = principal AND job.version = expected_job_version
     AND clock_timestamp() < job.lease_expires_at FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  PERFORM 1 FROM bm.job_attempts AS attempt
   WHERE attempt.tenant_id = job_row.tenant_id AND attempt.job_id = job_row.id
     AND attempt.attempt_number = job_row.attempt_count
     AND attempt.lease_token = job_row.lease_token
     AND attempt.worker_service = principal AND attempt.outcome = 'running'
     AND clock_timestamp() < attempt.lease_expires_at FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  resulting_status := CASE WHEN job_row.attempt_count >= job_row.max_attempts
    THEN 'quarantined' ELSE 'retryable' END;
  retry_delay_seconds := LEAST(60, power(2, job_row.attempt_count - 1)::integer);
  UPDATE bm.job_attempts AS attempt
     SET outcome = resulting_status, completed_at = transaction_timestamp(),
         error_code = 'HANDLER_FAILED', error_message = queue_settle_evidence_verify_failure.error_message
   WHERE attempt.tenant_id = job_row.tenant_id AND attempt.job_id = job_row.id
     AND attempt.attempt_number = job_row.attempt_count
     AND attempt.lease_token = job_row.lease_token
     AND attempt.worker_service = principal AND attempt.outcome = 'running'
     AND clock_timestamp() < attempt.lease_expires_at;
  GET DIAGNOSTICS changed_rows = ROW_COUNT;
  IF changed_rows <> 1 THEN
    RAISE EXCEPTION 'Evidence verification lease expired during failure settlement'
      USING ERRCODE = '55000';
  END IF;
  UPDATE bm.durable_jobs AS job
     SET status = resulting_status, claimed_at = NULL, lease_expires_at = NULL,
         lease_token = NULL, claimed_by_service = NULL,
         available_at = transaction_timestamp() + retry_delay_seconds * interval '1 second',
         failed_at = transaction_timestamp(),
         quarantined_at = CASE WHEN resulting_status = 'quarantined'
           THEN transaction_timestamp() ELSE NULL END,
         last_error_code = 'HANDLER_FAILED',
         last_error_message = queue_settle_evidence_verify_failure.error_message,
         version = job.version + 1
   WHERE job.tenant_id = job_row.tenant_id AND job.id = job_row.id
     AND job.status = 'running' AND job.attempt_count = job_row.attempt_count
     AND job.lease_token = requested_lease_token
     AND job.claimed_by_service = principal AND job.version = expected_job_version
     AND clock_timestamp() < job.lease_expires_at;
  GET DIAGNOSTICS changed_rows = ROW_COUNT;
  IF changed_rows <> 1 THEN
    RAISE EXCEPTION 'Evidence verification lease expired during failure settlement'
      USING ERRCODE = '55000';
  END IF;
  UPDATE bm.evidence_async_operations AS operation
     SET state = CASE WHEN resulting_status = 'quarantined' THEN 'failed' ELSE 'queued' END,
         result_resource_type = CASE WHEN resulting_status = 'quarantined' THEN 'evidence' ELSE NULL END,
         result_resource_id = CASE WHEN resulting_status = 'quarantined' THEN job_row.evidence_id ELSE NULL END,
         error_code = CASE WHEN resulting_status = 'quarantined' THEN 'HANDLER_FAILED' ELSE NULL END,
         version = operation.version + 1
   WHERE operation.tenant_id = job_row.tenant_id
     AND operation.id = job_row.operation_id
     AND operation.job_id = job_row.id AND operation.state = 'running';
  GET DIAGNOSTICS changed_rows = ROW_COUNT;
  IF changed_rows <> 1 THEN
    RAISE EXCEPTION 'Evidence operation changed during failure settlement'
      USING ERRCODE = '40001';
  END IF;
  IF resulting_status = 'quarantined' THEN
    INSERT INTO bm.audit_events
      (tenant_id, id, location_id, actor_id, actor_kind, service_principal,
       action, record_type, record_id, record_version, details)
    VALUES
      (job_row.tenant_id, gen_random_uuid(), job_row.location_id, NULL, 'service',
       principal, 'evidence.verification_failed', 'evidence', job_row.evidence_id,
       job_row.evidence_metadata_version,
       jsonb_build_object('source', 'bm-008-foundation', 'error_code', 'HANDLER_FAILED'));
  END IF;
  RETURN resulting_status;
END
$$;

ALTER FUNCTION bm.guard_durable_job_update() OWNER TO bm_queue_executor;
ALTER FUNCTION bm.queue_enqueue_next_evidence_verify() OWNER TO bm_queue_executor;
ALTER FUNCTION bm.queue_claim_next_evidence_verify_job(integer) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.queue_settle_evidence_verify_success(uuid, integer, uuid, integer, text, text, bigint, text)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.queue_settle_evidence_verify_failure(uuid, integer, uuid, integer, text)
  OWNER TO bm_queue_executor;

REVOKE EXECUTE ON FUNCTION bm.queue_enqueue_next_evidence_verify() FROM PUBLIC, bm_app;
REVOKE EXECUTE ON FUNCTION bm.queue_claim_next_evidence_verify_job(integer) FROM PUBLIC, bm_app;
REVOKE EXECUTE ON FUNCTION
  bm.queue_settle_evidence_verify_success(uuid, integer, uuid, integer, text, text, bigint, text)
  FROM PUBLIC, bm_app;
REVOKE EXECUTE ON FUNCTION
  bm.queue_settle_evidence_verify_failure(uuid, integer, uuid, integer, text)
  FROM PUBLIC, bm_app;

GRANT EXECUTE ON FUNCTION bm.queue_enqueue_next_evidence_verify() TO bm_worker;
GRANT EXECUTE ON FUNCTION bm.queue_claim_next_evidence_verify_job(integer) TO bm_worker;
GRANT EXECUTE ON FUNCTION
  bm.queue_settle_evidence_verify_success(uuid, integer, uuid, integer, text, text, bigint, text)
  TO bm_worker;
GRANT EXECUTE ON FUNCTION
  bm.queue_settle_evidence_verify_failure(uuid, integer, uuid, integer, text)
  TO bm_worker;

-- Reassert the global worker capability model after adding new objects.
REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA bm FROM bm_worker;
REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA bm FROM bm_worker;
REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
