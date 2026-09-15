-- BMF-QA-003-R3-01: recover the current authoritative verification operation
-- after a malformed v2 delivery is quarantined, without rewriting history or
-- creating another operation.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

-- The original outbox identity deliberately allowed one event of a given type
-- per aggregate revision. A recovery event must retain that same authoritative
-- aggregate revision, so distinguish the one reviewed recovery from the
-- preserved original event while retaining the old NULL identity semantics for
-- every ordinary event.
ALTER TABLE bm.outbox_events
  DROP CONSTRAINT outbox_events_tenant_id_aggregate_type_aggregate_id_aggrega_key,
  ADD COLUMN recovery_operation_id uuid,
  ADD COLUMN recovery_source_event_id uuid,
  ADD CONSTRAINT outbox_events_recovery_pair CHECK (
    (recovery_operation_id IS NULL AND recovery_source_event_id IS NULL) OR (
      recovery_operation_id IS NOT NULL AND recovery_source_event_id IS NOT NULL
      AND recovery_source_event_id <> id
      AND aggregate_type = 'evidence'
      AND event_type = 'internal.evidence.verify.v2'
      AND schema_version = 2
    )
  ),
  ADD CONSTRAINT outbox_events_recovery_operation_fk
    FOREIGN KEY (tenant_id, recovery_operation_id)
    REFERENCES bm.evidence_async_operations(tenant_id, id) ON DELETE RESTRICT,
  ADD CONSTRAINT outbox_events_recovery_source_fk
    FOREIGN KEY (tenant_id, recovery_source_event_id)
    REFERENCES bm.outbox_events(tenant_id, id) ON DELETE RESTRICT,
  ADD CONSTRAINT outbox_events_aggregate_event_recovery_unique
    UNIQUE NULLS NOT DISTINCT (
      tenant_id, aggregate_type, aggregate_id, aggregate_version, event_type,
      recovery_operation_id
    );

CREATE UNIQUE INDEX outbox_events_recovery_operation_unique
  ON bm.outbox_events (tenant_id, recovery_operation_id)
  WHERE recovery_operation_id IS NOT NULL;

CREATE UNIQUE INDEX outbox_events_recovery_source_unique
  ON bm.outbox_events (tenant_id, recovery_source_event_id)
  WHERE recovery_source_event_id IS NOT NULL;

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
  recovery_evidence_row bm.evidence_objects%ROWTYPE;
  recovery_operation_row bm.evidence_async_operations%ROWTYPE;
  resolved_job_id uuid;
  candidate_job_id uuid := gen_random_uuid();
  expected_payload jsonb;
  deduplication_key text;
  existing_receipt_job_id uuid;
  object_version_text text;
  object_version integer;
  changed_rows integer;
  failure text;
  recovery_event_id uuid;
  source_event_for_recovery_id uuid;
  recovery_scan boolean := false;
  recovery_created boolean := false;
  recovery_terminal_code text;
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

  IF NOT FOUND THEN
    -- Migration-023 databases may already contain the exact stranded state.
    -- Select only an active operation attributed to a quarantined malformed v2
    -- event, with no job, processable canonical delivery, or prior recovery.
    SELECT source.tenant_id, source.id, source.location_id,
           source.aggregate_type, source.aggregate_id, source.aggregate_version,
           source.event_type, source.schema_version, source.payload
      INTO event_row
      FROM bm.evidence_async_operations AS operation
      JOIN bm.outbox_events AS source
        ON source.tenant_id = operation.tenant_id
       AND source.aggregate_type = 'evidence'
       AND source.aggregate_id = operation.evidence_id
       AND source.aggregate_version = operation.evidence_metadata_version
       AND source.location_id = operation.location_id
       AND source.event_type = 'internal.evidence.verify.v2'
       AND source.schema_version = 2
       AND source.recovery_operation_id IS NULL
      JOIN bm.outbox_deliveries AS source_delivery
        ON source_delivery.tenant_id = source.tenant_id
       AND source_delivery.event_id = source.id
       AND source_delivery.consumer = 'evidence-verify-job-enqueuer'
       AND source_delivery.status = 'quarantined'
     WHERE operation.state IN ('queued', 'running')
       AND operation.job_id IS NULL
       AND source.payload IS DISTINCT FROM jsonb_build_object(
         'evidence_id', operation.evidence_id::text,
         'evidence_object_version', operation.evidence_object_version::text
       )
       AND NOT EXISTS (
         SELECT 1 FROM bm.durable_jobs AS work
          WHERE work.tenant_id = operation.tenant_id
            AND work.operation_id = operation.id
       )
       AND NOT EXISTS (
         SELECT 1 FROM bm.outbox_events AS recovery
          WHERE recovery.tenant_id = operation.tenant_id
            AND recovery.recovery_operation_id = operation.id
       )
       AND NOT EXISTS (
         SELECT 1
           FROM bm.outbox_events AS candidate
           JOIN bm.outbox_deliveries AS candidate_delivery
             ON candidate_delivery.tenant_id = candidate.tenant_id
            AND candidate_delivery.event_id = candidate.id
            AND candidate_delivery.consumer = 'evidence-verify-job-enqueuer'
            AND candidate_delivery.status IN ('pending', 'retryable')
          WHERE candidate.tenant_id = operation.tenant_id
            AND candidate.aggregate_type = 'evidence'
            AND candidate.aggregate_id = operation.evidence_id
            AND candidate.aggregate_version = operation.evidence_metadata_version
            AND (
              (candidate.event_type = 'internal.evidence.verify.v2'
               AND candidate.schema_version = 2
               AND candidate.payload = jsonb_build_object(
                 'evidence_id', operation.evidence_id::text,
                 'evidence_object_version', operation.evidence_object_version::text
               )) OR
              (candidate.event_type = 'internal.evidence.verify.v1'
               AND candidate.schema_version = 1
               AND candidate.payload = jsonb_build_object(
                 'evidence_id', operation.evidence_id::text,
                 'evidence_object_version', operation.evidence_object_version
               ))
            )
       )
     ORDER BY operation.created_at, operation.id, source.occurred_at, source.id
     FOR UPDATE OF operation SKIP LOCKED
     LIMIT 1;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('status', 'idle');
    END IF;
    recovery_scan := true;
    failure := 'Existing malformed evidence verification delivery requires authoritative recovery.';
  END IF;

  IF failure IS NULL THEN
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
      -- their original lexeme. New and recovery work are v2 only.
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
  END IF;

  IF failure IS NULL THEN
    object_version_text := event_row.payload ->> 'evidence_object_version';
    IF object_version_text !~ '^[1-9][0-9]*$' OR NOT pg_input_is_valid(
      object_version_text, 'pg_catalog.int4'
    ) THEN
      failure := 'Unsupported or malformed evidence verification event.';
    ELSE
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
    IF NOT recovery_scan THEN
      UPDATE bm.outbox_deliveries AS delivery
         SET status = 'quarantined', attempt_count = delivery.attempt_count + 1,
             failed_at = transaction_timestamp(), quarantined_at = transaction_timestamp(),
             locked_at = NULL, lease_token = NULL, lease_expires_at = NULL,
             claimed_by_service = NULL, last_error = failure
       WHERE delivery.tenant_id = event_row.tenant_id
         AND delivery.event_id = event_row.id
         AND delivery.consumer = 'evidence-verify-job-enqueuer'
         AND delivery.status IN ('pending', 'retryable');
    END IF;

    source_event_for_recovery_id := event_row.id;
    recovery_operation_row.id := NULL;
    IF event_row.aggregate_type = 'evidence' AND
       event_row.event_type = 'internal.evidence.verify.v2' AND
       event_row.schema_version = 2 THEN
      SELECT * INTO recovery_operation_row
        FROM bm.evidence_async_operations AS operation
       WHERE operation.tenant_id = event_row.tenant_id
         AND operation.evidence_id = event_row.aggregate_id
         AND operation.evidence_metadata_version = event_row.aggregate_version
         AND operation.location_id = event_row.location_id
         AND operation.state IN ('queued', 'running')
       FOR UPDATE;
    END IF;

    IF recovery_operation_row.id IS NOT NULL THEN
      SELECT * INTO recovery_evidence_row
        FROM bm.evidence_objects AS evidence
       WHERE evidence.tenant_id = recovery_operation_row.tenant_id
         AND evidence.id = recovery_operation_row.evidence_id
         AND evidence.location_id = recovery_operation_row.location_id
         AND evidence.current_object_version = recovery_operation_row.evidence_object_version
         AND evidence.version = recovery_operation_row.evidence_metadata_version
         AND evidence.status = 'quarantined'
       FOR SHARE;

      IF recovery_evidence_row.id IS NOT NULL AND
         recovery_operation_row.state = 'queued' AND
         recovery_operation_row.job_id IS NULL AND
         NOT EXISTS (
           SELECT 1 FROM bm.durable_jobs AS work
            WHERE work.tenant_id = recovery_operation_row.tenant_id
              AND work.operation_id = recovery_operation_row.id
         ) AND NOT EXISTS (
           SELECT 1
             FROM bm.outbox_events AS candidate
             JOIN bm.outbox_deliveries AS candidate_delivery
               ON candidate_delivery.tenant_id = candidate.tenant_id
              AND candidate_delivery.event_id = candidate.id
              AND candidate_delivery.consumer = 'evidence-verify-job-enqueuer'
              AND candidate_delivery.status IN ('pending', 'retryable')
            WHERE candidate.tenant_id = recovery_operation_row.tenant_id
              AND candidate.id <> source_event_for_recovery_id
              AND candidate.aggregate_type = 'evidence'
              AND candidate.aggregate_id = recovery_operation_row.evidence_id
              AND candidate.aggregate_version = recovery_operation_row.evidence_metadata_version
              AND (
                (candidate.event_type = 'internal.evidence.verify.v2'
                 AND candidate.schema_version = 2
                 AND candidate.payload = jsonb_build_object(
                   'evidence_id', recovery_operation_row.evidence_id::text,
                   'evidence_object_version', recovery_operation_row.evidence_object_version::text
                 )) OR
                (candidate.event_type = 'internal.evidence.verify.v1'
                 AND candidate.schema_version = 1
                 AND candidate.payload = jsonb_build_object(
                   'evidence_id', recovery_operation_row.evidence_id::text,
                   'evidence_object_version', recovery_operation_row.evidence_object_version
                 ))
              )
         ) THEN
        SELECT recovery.id INTO recovery_event_id
          FROM bm.outbox_events AS recovery
         WHERE recovery.tenant_id = recovery_operation_row.tenant_id
           AND recovery.recovery_operation_id = recovery_operation_row.id;

        IF recovery_event_id IS NULL THEN
          recovery_event_id := gen_random_uuid();
          INSERT INTO bm.outbox_events
            (tenant_id, id, location_id, aggregate_type, aggregate_id,
             aggregate_version, event_type, schema_version, payload,
             recovery_operation_id, recovery_source_event_id)
          VALUES
            (recovery_operation_row.tenant_id, recovery_event_id,
             recovery_operation_row.location_id, 'evidence',
             recovery_operation_row.evidence_id,
             recovery_operation_row.evidence_metadata_version,
             'internal.evidence.verify.v2', 2,
             jsonb_build_object(
               'evidence_id', recovery_operation_row.evidence_id::text,
               'evidence_object_version',
                 recovery_operation_row.evidence_object_version::text
             ), recovery_operation_row.id, source_event_for_recovery_id)
          ON CONFLICT DO NOTHING
          RETURNING id INTO recovery_event_id;

          IF recovery_event_id IS NULL THEN
            SELECT recovery.id INTO recovery_event_id
              FROM bm.outbox_events AS recovery
             WHERE recovery.tenant_id = recovery_operation_row.tenant_id
               AND recovery.recovery_operation_id = recovery_operation_row.id
               AND recovery.recovery_source_event_id = source_event_for_recovery_id
               AND recovery.aggregate_type = 'evidence'
               AND recovery.aggregate_id = recovery_operation_row.evidence_id
               AND recovery.aggregate_version = recovery_operation_row.evidence_metadata_version
               AND recovery.event_type = 'internal.evidence.verify.v2'
               AND recovery.schema_version = 2
               AND recovery.payload = jsonb_build_object(
                 'evidence_id', recovery_operation_row.evidence_id::text,
                 'evidence_object_version', recovery_operation_row.evidence_object_version::text
               );
          END IF;
        END IF;

        IF recovery_event_id IS NOT NULL THEN
          INSERT INTO bm.outbox_deliveries (tenant_id, event_id, consumer)
          VALUES (
            recovery_operation_row.tenant_id, recovery_event_id,
            'evidence-verify-job-enqueuer'
          ) ON CONFLICT DO NOTHING;
          IF EXISTS (
            SELECT 1 FROM bm.outbox_deliveries AS recovery_delivery
             WHERE recovery_delivery.tenant_id = recovery_operation_row.tenant_id
               AND recovery_delivery.event_id = recovery_event_id
               AND recovery_delivery.consumer = 'evidence-verify-job-enqueuer'
               AND recovery_delivery.status IN ('pending', 'retryable')
          ) THEN
            recovery_created := true;
          ELSE
            recovery_terminal_code := 'VERIFICATION_RECOVERY_FAILED';
          END IF;
        ELSE
          recovery_terminal_code := 'VERIFICATION_RECOVERY_FAILED';
        END IF;
      ELSIF recovery_evidence_row.id IS NULL AND
            recovery_operation_row.job_id IS NULL AND NOT EXISTS (
              SELECT 1 FROM bm.durable_jobs AS work
               WHERE work.tenant_id = recovery_operation_row.tenant_id
                 AND work.operation_id = recovery_operation_row.id
            ) THEN
        recovery_terminal_code := 'VERIFICATION_SUPERSEDED';
      ELSIF recovery_evidence_row.id IS NOT NULL AND
            recovery_operation_row.state = 'running' AND
            recovery_operation_row.job_id IS NULL THEN
        recovery_terminal_code := 'VERIFICATION_RECOVERY_FAILED';
      END IF;

      IF recovery_terminal_code IS NOT NULL THEN
        UPDATE bm.evidence_async_operations AS operation
           SET state = 'failed', result_resource_type = 'evidence',
               result_resource_id = operation.evidence_id,
               error_code = recovery_terminal_code,
               version = operation.version + 1
         WHERE operation.tenant_id = recovery_operation_row.tenant_id
           AND operation.id = recovery_operation_row.id
           AND operation.state IN ('queued', 'running');
        GET DIAGNOSTICS changed_rows = ROW_COUNT;
        IF changed_rows = 1 THEN
          INSERT INTO bm.audit_events
            (tenant_id, id, location_id, actor_id, actor_kind, service_principal,
             action, record_type, record_id, record_version, details)
          VALUES
            (recovery_operation_row.tenant_id, gen_random_uuid(),
             recovery_operation_row.location_id, NULL, 'service', principal,
             CASE WHEN recovery_terminal_code = 'VERIFICATION_SUPERSEDED'
               THEN 'evidence.verification_superseded'
               ELSE 'evidence.verification_failed' END,
             'evidence', recovery_operation_row.evidence_id,
             recovery_operation_row.evidence_metadata_version,
             jsonb_build_object(
               'source', 'bm-008-foundation',
               'object_version', recovery_operation_row.evidence_object_version,
               'error_code', recovery_terminal_code,
               'source_outbox_event_id', source_event_for_recovery_id::text
             ));
        END IF;
      END IF;
    END IF;

    IF recovery_scan AND recovery_created THEN
      SELECT delivery.tenant_id, recovery.id, recovery.location_id,
             recovery.aggregate_type, recovery.aggregate_id,
             recovery.aggregate_version, recovery.event_type,
             recovery.schema_version, recovery.payload
        INTO event_row
        FROM bm.outbox_events AS recovery
        JOIN bm.outbox_deliveries AS delivery
          ON delivery.tenant_id = recovery.tenant_id
         AND delivery.event_id = recovery.id
         AND delivery.consumer = 'evidence-verify-job-enqueuer'
       WHERE recovery.tenant_id = recovery_operation_row.tenant_id
         AND recovery.id = recovery_event_id
       FOR UPDATE OF delivery;
      failure := NULL;
      object_version_text := recovery_operation_row.evidence_object_version::text;
      object_version := recovery_operation_row.evidence_object_version;
      evidence_row := recovery_evidence_row;
      operation_row := recovery_operation_row;
    ELSE
      RETURN jsonb_build_object(
        'status', 'quarantined', 'tenant_id', event_row.tenant_id,
        'event_id', event_row.id, 'error', failure,
        'recovery_event_id', recovery_event_id,
        'operation_id', recovery_operation_row.id,
        'operation_terminal_code', recovery_terminal_code
      );
    END IF;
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

ALTER FUNCTION bm.queue_enqueue_next_evidence_verify() OWNER TO bm_queue_executor;
REVOKE EXECUTE ON FUNCTION bm.queue_enqueue_next_evidence_verify() FROM PUBLIC, bm_app;
GRANT EXECUTE ON FUNCTION bm.queue_enqueue_next_evidence_verify() TO bm_worker;

-- Reassert the queue boundary after replacing the fixed worker command.
REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA bm FROM bm_worker;
REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA bm FROM bm_worker;
REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
