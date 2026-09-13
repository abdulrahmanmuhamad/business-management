-- MG-02 R2 remediation. Queue control remains forward-only: migrations 001-015
-- are immutable, and worker mutation is mediated by the commands below.

DO $migration$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bm_queue_executor') THEN
    CREATE ROLE bm_queue_executor
      NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_roles
    WHERE rolname = 'bm_queue_executor'
      AND (rolcanlogin OR rolsuper OR rolcreatedb OR rolcreaterole OR rolinherit OR
           rolreplication OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION '016: bm_queue_executor has unsafe role attributes';
  END IF;

  IF NOT pg_has_role(current_user, 'bm_queue_executor', 'MEMBER') THEN
    EXECUTE format('GRANT bm_queue_executor TO %I', current_user);
  END IF;

  IF pg_has_role('bm_worker', 'bm_queue_executor', 'MEMBER') OR
     pg_has_role('bm_app', 'bm_queue_executor', 'MEMBER') THEN
    RAISE EXCEPTION '016: runtime roles must not assume bm_queue_executor';
  END IF;
END
$migration$;

GRANT USAGE, CREATE ON SCHEMA bm TO bm_queue_executor;

-- Migration 013 created permissive PUBLIC policies. PostgreSQL ORs permissive
-- policies, so the later worker-only policy could not make an actor-contaminated
-- worker fail closed while these remained.
DROP POLICY tenant_isolation ON bm.durable_jobs;
DROP POLICY tenant_isolation ON bm.job_enqueue_receipts;
DROP POLICY tenant_isolation ON bm.job_attempts;

CREATE POLICY queue_executor_command_access ON bm.durable_jobs
  TO bm_queue_executor USING (true) WITH CHECK (true);
CREATE POLICY queue_executor_command_access ON bm.job_enqueue_receipts
  TO bm_queue_executor USING (true) WITH CHECK (true);
CREATE POLICY queue_executor_command_access ON bm.job_attempts
  TO bm_queue_executor USING (true) WITH CHECK (true);
CREATE POLICY queue_executor_command_read ON bm.evidence_objects
  FOR SELECT TO bm_queue_executor USING (true);

-- The executor cannot log in and is not inherited by either runtime role. It
-- owns the command routines and receives only the table operations they need.
GRANT SELECT, INSERT, UPDATE ON bm.durable_jobs TO bm_queue_executor;
GRANT SELECT, INSERT ON bm.job_enqueue_receipts TO bm_queue_executor;
GRANT SELECT, INSERT, UPDATE ON bm.job_attempts TO bm_queue_executor;
GRANT SELECT ON bm.evidence_objects, bm.outbox_events TO bm_queue_executor;
GRANT SELECT, UPDATE ON bm.outbox_deliveries TO bm_queue_executor;
GRANT SELECT, INSERT ON bm.consumer_effects TO bm_queue_executor;

CREATE OR REPLACE FUNCTION bm.queue_worker_context(expected_service text DEFAULT NULL)
RETURNS TABLE (tenant_id uuid, worker_service text)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  raw_tenant text;
  raw_service text;
BEGIN
  IF current_setting('role', true) IS DISTINCT FROM 'bm_worker' THEN
    RAISE EXCEPTION 'Queue commands require the bm_worker role'
      USING ERRCODE = '42501';
  END IF;
  IF NULLIF(current_setting('app.actor_id', true), '') IS NOT NULL OR
     NULLIF(current_setting('app.support_grant_id', true), '') IS NOT NULL THEN
    RAISE EXCEPTION 'Queue commands reject actor or support context'
      USING ERRCODE = '42501';
  END IF;

  raw_tenant := NULLIF(current_setting('app.tenant_id', true), '');
  raw_service := NULLIF(current_setting('app.worker_service', true), '');
  IF raw_tenant IS NULL OR raw_service IS NULL OR
     raw_service !~ '^[a-z][a-z0-9._:-]{0,99}$' OR
     (expected_service IS NOT NULL AND raw_service <> expected_service) THEN
    RAISE EXCEPTION 'Queue commands require authoritative tenant and service context'
      USING ERRCODE = '42501';
  END IF;

  BEGIN
    tenant_id := raw_tenant::uuid;
  EXCEPTION WHEN invalid_text_representation THEN
    RAISE EXCEPTION 'Queue commands require a valid tenant context'
      USING ERRCODE = '42501';
  END;
  worker_service := raw_service;
  RETURN NEXT;
END
$$;

CREATE OR REPLACE FUNCTION bm.queue_enqueue_evidence_noop(event_id uuid)
RETURNS uuid
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  context_tenant uuid;
  context_service text;
  event_row record;
  evidence_location uuid;
  resolved_job_id uuid;
  candidate_job_id uuid := gen_random_uuid();
  deduplication_key text;
  expected_payload jsonb;
  existing_receipt_job_id uuid;
  changed_rows integer;
BEGIN
  SELECT tenant_id, worker_service
    INTO STRICT context_tenant, context_service
    FROM bm.queue_worker_context('evidence-job-enqueuer');

  SELECT event.id, event.location_id, event.aggregate_type, event.aggregate_id,
         event.event_type, event.schema_version, event.payload
    INTO event_row
    FROM bm.outbox_deliveries AS delivery
    JOIN bm.outbox_events AS event
      ON event.tenant_id = delivery.tenant_id
     AND event.id = delivery.event_id
   WHERE delivery.tenant_id = context_tenant
     AND delivery.event_id = queue_enqueue_evidence_noop.event_id
     AND delivery.consumer = 'evidence-job-enqueuer'
     AND delivery.status IN ('pending', 'retryable')
     AND delivery.available_at <= clock_timestamp()
   FOR UPDATE OF delivery;

  IF NOT FOUND OR event_row.event_type <> 'internal.evidence.received.v1' OR
     event_row.schema_version <> 1 OR event_row.aggregate_type <> 'evidence' OR
     jsonb_typeof(event_row.payload) <> 'object' OR
     event_row.payload <> jsonb_build_object(
       'evidence_id', event_row.aggregate_id::text,
       'evidence_object_version', event_row.payload -> 'evidence_object_version'
     ) OR
     jsonb_typeof(event_row.payload -> 'evidence_object_version') <> 'number' OR
     (event_row.payload ->> 'evidence_object_version') !~ '^[1-9][0-9]*$' THEN
    RAISE EXCEPTION 'Evidence enqueue command rejected an ineligible or malformed delivery'
      USING ERRCODE = '55000';
  END IF;

  SELECT evidence.location_id
    INTO evidence_location
    FROM bm.evidence_objects AS evidence
   WHERE evidence.tenant_id = context_tenant
     AND evidence.id = event_row.aggregate_id
     AND evidence.current_object_version = (event_row.payload ->> 'evidence_object_version')::integer;

  IF NOT FOUND OR evidence_location IS DISTINCT FROM event_row.location_id THEN
    RAISE EXCEPTION 'Evidence enqueue command rejected mismatched authoritative scope'
      USING ERRCODE = '55000';
  END IF;

  expected_payload := jsonb_build_object(
    'evidence_id', event_row.aggregate_id::text,
    'evidence_object_version', (event_row.payload ->> 'evidence_object_version')::integer
  );
  deduplication_key := 'evidence:' || event_row.aggregate_id::text || ':object:' ||
    (event_row.payload ->> 'evidence_object_version') || ':noop:v1';

  INSERT INTO bm.durable_jobs
    (tenant_id, id, location_id, source_outbox_event_id, consumer, dedup_key,
     job_type, handler_version, payload, evidence_id, evidence_object_version)
  VALUES
    (context_tenant, candidate_job_id, event_row.location_id, event_row.id,
     'evidence-noop-worker', deduplication_key, 'internal.evidence.noop.v1', 1,
     expected_payload, event_row.aggregate_id,
     (event_row.payload ->> 'evidence_object_version')::integer)
  ON CONFLICT DO NOTHING
  RETURNING id INTO resolved_job_id;

  IF resolved_job_id IS NULL THEN
    SELECT job.id
      INTO resolved_job_id
      FROM bm.durable_jobs AS job
     WHERE job.tenant_id = context_tenant
       AND job.consumer = 'evidence-noop-worker'
       AND job.dedup_key = deduplication_key
       AND job.location_id IS NOT DISTINCT FROM event_row.location_id
       AND job.job_type = 'internal.evidence.noop.v1'
       AND job.handler_version = 1
       AND job.payload = expected_payload
       AND job.evidence_id = event_row.aggregate_id
       AND job.evidence_object_version =
         (event_row.payload ->> 'evidence_object_version')::integer
     FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Evidence enqueue deduplication conflicts with different work'
        USING ERRCODE = '55000';
    END IF;
  END IF;

  INSERT INTO bm.job_enqueue_receipts (tenant_id, outbox_event_id, consumer, job_id)
  VALUES (context_tenant, event_row.id, 'evidence-job-enqueuer', resolved_job_id)
  ON CONFLICT DO NOTHING;

  SELECT receipt.job_id
    INTO existing_receipt_job_id
    FROM bm.job_enqueue_receipts AS receipt
   WHERE receipt.tenant_id = context_tenant
     AND receipt.outbox_event_id = event_row.id
     AND receipt.consumer = 'evidence-job-enqueuer';
  IF existing_receipt_job_id IS DISTINCT FROM resolved_job_id THEN
    RAISE EXCEPTION 'Outbox delivery is linked to different durable work'
      USING ERRCODE = '55000';
  END IF;

  INSERT INTO bm.consumer_effects (tenant_id, consumer, event_id, effect)
  VALUES (
    context_tenant, 'evidence-job-enqueuer', event_row.id,
    jsonb_build_object('job_id', resolved_job_id::text)
  )
  ON CONFLICT DO NOTHING;

  UPDATE bm.outbox_deliveries AS delivery
     SET status = 'processed', attempt_count = delivery.attempt_count + 1,
         locked_at = NULL, processed_at = transaction_timestamp(), last_error = NULL
   WHERE delivery.tenant_id = context_tenant
     AND delivery.event_id = event_row.id
     AND delivery.consumer = 'evidence-job-enqueuer'
     AND delivery.status IN ('pending', 'retryable');
  GET DIAGNOSTICS changed_rows = ROW_COUNT;
  IF changed_rows <> 1 THEN
    RAISE EXCEPTION 'Evidence enqueue delivery state changed concurrently'
      USING ERRCODE = '40001';
  END IF;

  RETURN resolved_job_id;
END
$$;

CREATE OR REPLACE FUNCTION bm.queue_claim_next_durable_job(
  consumer_name text,
  lease_duration_seconds integer
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  context_tenant uuid;
  context_service text;
  job_row bm.durable_jobs%ROWTYPE;
  lease_started_at timestamptz;
  lease_token_value uuid;
  changed_rows integer;
BEGIN
  SELECT tenant_id, worker_service
    INTO STRICT context_tenant, context_service
    FROM bm.queue_worker_context(NULL);
  IF consumer_name IS NULL OR consumer_name !~ '^[a-z][a-z0-9._:-]{0,99}$' OR
     lease_duration_seconds NOT BETWEEN 1 AND 3600 THEN
    RAISE EXCEPTION 'Queue claim parameters are invalid' USING ERRCODE = '22023';
  END IF;

  SELECT job.*
    INTO job_row
    FROM bm.durable_jobs AS job
   WHERE job.tenant_id = context_tenant
     AND job.consumer = consumer_name
     AND (
       (job.status IN ('pending', 'retryable') AND job.available_at <= clock_timestamp()) OR
       (job.status = 'running' AND job.lease_expires_at <= clock_timestamp())
     )
   ORDER BY job.available_at, job.created_at, job.id
   FOR UPDATE SKIP LOCKED
   LIMIT 1;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'idle');
  END IF;

  IF job_row.status = 'running' THEN
    UPDATE bm.job_attempts AS attempt
       SET outcome = 'lease_expired', completed_at = transaction_timestamp(),
           error_code = 'LEASE_EXPIRED',
           error_message = 'Worker lease expired before durable completion.'
     WHERE attempt.tenant_id = context_tenant
       AND attempt.job_id = job_row.id
       AND attempt.attempt_number = job_row.attempt_count
       AND attempt.lease_token = job_row.lease_token
       AND attempt.worker_service = job_row.claimed_by_service
       AND attempt.lease_expires_at = job_row.lease_expires_at
       AND attempt.outcome = 'running'
       AND attempt.lease_expires_at <= clock_timestamp();
    GET DIAGNOSTICS changed_rows = ROW_COUNT;
    IF changed_rows <> 1 THEN
      RAISE EXCEPTION 'Expired durable job is missing its active attempt'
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
       WHERE job.tenant_id = context_tenant
         AND job.id = job_row.id
         AND job.status = 'running'
         AND job.version = job_row.version
         AND job.lease_token = job_row.lease_token
         AND job.lease_expires_at <= clock_timestamp();
      GET DIAGNOSTICS changed_rows = ROW_COUNT;
      IF changed_rows <> 1 THEN
        RAISE EXCEPTION 'Expired durable job changed concurrently'
          USING ERRCODE = '40001';
      END IF;
      RETURN jsonb_build_object(
        'status', 'quarantined', 'job_id', job_row.id,
        'error', 'Worker lease expired at the maximum attempt count.'
      );
    END IF;

    UPDATE bm.durable_jobs AS job
       SET status = 'retryable', claimed_at = NULL, lease_expires_at = NULL,
           lease_token = NULL, claimed_by_service = NULL,
           available_at = transaction_timestamp(), failed_at = transaction_timestamp(),
           last_error_code = 'LEASE_EXPIRED',
           last_error_message = 'Worker lease expired before durable completion.',
           version = job.version + 1
     WHERE job.tenant_id = context_tenant
       AND job.id = job_row.id
       AND job.status = 'running'
       AND job.version = job_row.version
       AND job.lease_token = job_row.lease_token
       AND job.lease_expires_at <= clock_timestamp()
    RETURNING job.* INTO job_row;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Expired durable job changed concurrently'
        USING ERRCODE = '40001';
    END IF;
  END IF;

  lease_started_at := clock_timestamp();
  lease_token_value := gen_random_uuid();
  UPDATE bm.durable_jobs AS job
     SET status = 'running', attempt_count = job.attempt_count + 1,
         claimed_at = lease_started_at,
         lease_expires_at = lease_started_at + lease_duration_seconds * interval '1 second',
         lease_token = lease_token_value, claimed_by_service = context_service,
         failed_at = NULL, quarantined_at = NULL,
         last_error_code = NULL, last_error_message = NULL,
         version = job.version + 1
   WHERE job.tenant_id = context_tenant
     AND job.id = job_row.id
     AND job.version = job_row.version
     AND job.status IN ('pending', 'retryable')
     AND job.available_at <= clock_timestamp()
  RETURNING job.* INTO job_row;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Durable job claim changed concurrently'
      USING ERRCODE = '40001';
  END IF;

  INSERT INTO bm.job_attempts
    (tenant_id, job_id, attempt_number, lease_token, worker_service,
     claimed_at, lease_expires_at)
  VALUES
    (context_tenant, job_row.id, job_row.attempt_count, lease_token_value,
     context_service, job_row.claimed_at, job_row.lease_expires_at);

  RETURN jsonb_build_object(
    'status', 'claimed',
    'job_id', job_row.id,
    'location_id', job_row.location_id,
    'source_outbox_event_id', job_row.source_outbox_event_id,
    'consumer', job_row.consumer,
    'job_type', job_row.job_type,
    'handler_version', job_row.handler_version,
    'payload', job_row.payload,
    'evidence_id', job_row.evidence_id,
    'evidence_object_version', job_row.evidence_object_version,
    'attempt_number', job_row.attempt_count,
    'max_attempts', job_row.max_attempts,
    'lease_token', lease_token_value,
    'worker_service', context_service,
    'job_version', job_row.version
  );
END
$$;

CREATE OR REPLACE FUNCTION bm.queue_settle_evidence_noop_success(
  job_id uuid,
  attempt_number integer,
  lease_token uuid,
  expected_job_version integer
)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  context_tenant uuid;
  context_service text;
  job_row bm.durable_jobs%ROWTYPE;
  expected_effect jsonb;
  changed_rows integer;
BEGIN
  SELECT tenant_id, worker_service
    INTO STRICT context_tenant, context_service
    FROM bm.queue_worker_context(NULL);

  SELECT job.*
    INTO job_row
    FROM bm.durable_jobs AS job
   WHERE job.tenant_id = context_tenant
     AND job.id = queue_settle_evidence_noop_success.job_id
     AND job.status = 'running'
     AND job.consumer = 'evidence-noop-worker'
     AND job.job_type = 'internal.evidence.noop.v1'
     AND job.handler_version = 1
     AND job.attempt_count = queue_settle_evidence_noop_success.attempt_number
     AND job.lease_token = queue_settle_evidence_noop_success.lease_token
     AND job.claimed_by_service = context_service
     AND job.version = expected_job_version
     AND job.payload = jsonb_build_object(
       'evidence_id', job.evidence_id::text,
       'evidence_object_version', job.evidence_object_version
     )
     AND clock_timestamp() < job.lease_expires_at
   FOR UPDATE;
  IF NOT FOUND THEN
    RETURN false;
  END IF;

  PERFORM 1
    FROM bm.job_attempts AS attempt
   WHERE attempt.tenant_id = context_tenant
     AND attempt.job_id = job_row.id
     AND attempt.attempt_number = job_row.attempt_count
     AND attempt.lease_token = job_row.lease_token
     AND attempt.worker_service = context_service
     AND attempt.lease_expires_at = job_row.lease_expires_at
     AND attempt.outcome = 'running'
     AND clock_timestamp() < attempt.lease_expires_at
   FOR UPDATE;
  IF NOT FOUND THEN
    RETURN false;
  END IF;

  expected_effect := jsonb_build_object('handled', true, 'job_id', job_row.id::text);
  INSERT INTO bm.consumer_effects (tenant_id, consumer, event_id, effect)
  VALUES (context_tenant, 'evidence-noop-worker', job_row.source_outbox_event_id, expected_effect)
  ON CONFLICT DO NOTHING;
  IF NOT EXISTS (
    SELECT 1
    FROM bm.consumer_effects AS effect
    WHERE effect.tenant_id = context_tenant
      AND effect.consumer = 'evidence-noop-worker'
      AND effect.event_id = job_row.source_outbox_event_id
      AND effect.effect = expected_effect
  ) THEN
    RAISE EXCEPTION 'Authoritative consumer effect conflicts with durable work'
      USING ERRCODE = '55000';
  END IF;

  UPDATE bm.job_attempts AS attempt
     SET outcome = 'succeeded', completed_at = transaction_timestamp()
   WHERE attempt.tenant_id = context_tenant
     AND attempt.job_id = job_row.id
     AND attempt.attempt_number = job_row.attempt_count
     AND attempt.lease_token = job_row.lease_token
     AND attempt.worker_service = context_service
     AND attempt.outcome = 'running'
     AND clock_timestamp() < attempt.lease_expires_at;
  GET DIAGNOSTICS changed_rows = ROW_COUNT;
  IF changed_rows <> 1 THEN
    RAISE EXCEPTION 'Durable job lease expired during success settlement'
      USING ERRCODE = '55000';
  END IF;

  UPDATE bm.durable_jobs AS job
     SET status = 'succeeded', claimed_at = NULL, lease_expires_at = NULL,
         lease_token = NULL, claimed_by_service = NULL,
         succeeded_at = transaction_timestamp(), version = job.version + 1
   WHERE job.tenant_id = context_tenant
     AND job.id = job_row.id
     AND job.status = 'running'
     AND job.attempt_count = job_row.attempt_count
     AND job.lease_token = job_row.lease_token
     AND job.claimed_by_service = context_service
     AND job.version = expected_job_version
     AND clock_timestamp() < job.lease_expires_at;
  GET DIAGNOSTICS changed_rows = ROW_COUNT;
  IF changed_rows <> 1 THEN
    RAISE EXCEPTION 'Durable job lease expired during success settlement'
      USING ERRCODE = '55000';
  END IF;
  RETURN true;
END
$$;

CREATE OR REPLACE FUNCTION bm.queue_settle_failure_internal(
  job_id uuid,
  attempt_number integer,
  lease_token uuid,
  expected_job_version integer,
  error_code text,
  error_message text,
  force_terminal boolean
)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  context_tenant uuid;
  context_service text;
  job_row bm.durable_jobs%ROWTYPE;
  resulting_status text;
  resulting_outcome text;
  retry_delay_seconds integer;
  changed_rows integer;
BEGIN
  SELECT tenant_id, worker_service
    INTO STRICT context_tenant, context_service
    FROM bm.queue_worker_context(NULL);
  IF error_code IS NULL OR error_code !~ '^[A-Z][A-Z0-9_]{0,63}$' OR
     error_message IS NULL OR length(error_message) NOT BETWEEN 1 AND 1000 OR
     error_message ~ '[[:cntrl:]]' THEN
    RAISE EXCEPTION 'Queue failure detail is invalid' USING ERRCODE = '22023';
  END IF;

  SELECT job.*
    INTO job_row
    FROM bm.durable_jobs AS job
   WHERE job.tenant_id = context_tenant
     AND job.id = queue_settle_failure_internal.job_id
     AND job.status = 'running'
     AND job.attempt_count = queue_settle_failure_internal.attempt_number
     AND job.lease_token = queue_settle_failure_internal.lease_token
     AND job.claimed_by_service = context_service
     AND job.version = expected_job_version
     AND clock_timestamp() < job.lease_expires_at
   FOR UPDATE;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  PERFORM 1
    FROM bm.job_attempts AS attempt
   WHERE attempt.tenant_id = context_tenant
     AND attempt.job_id = job_row.id
     AND attempt.attempt_number = job_row.attempt_count
     AND attempt.lease_token = job_row.lease_token
     AND attempt.worker_service = context_service
     AND attempt.lease_expires_at = job_row.lease_expires_at
     AND attempt.outcome = 'running'
     AND clock_timestamp() < attempt.lease_expires_at
   FOR UPDATE;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  resulting_status := CASE
    WHEN force_terminal OR job_row.attempt_count >= job_row.max_attempts THEN 'quarantined'
    ELSE 'retryable'
  END;
  resulting_outcome := resulting_status;
  retry_delay_seconds := LEAST(60, power(2, job_row.attempt_count - 1)::integer);

  UPDATE bm.job_attempts AS attempt
     SET outcome = resulting_outcome, completed_at = transaction_timestamp(),
         error_code = queue_settle_failure_internal.error_code,
         error_message = queue_settle_failure_internal.error_message
   WHERE attempt.tenant_id = context_tenant
     AND attempt.job_id = job_row.id
     AND attempt.attempt_number = job_row.attempt_count
     AND attempt.lease_token = job_row.lease_token
     AND attempt.worker_service = context_service
     AND attempt.outcome = 'running'
     AND clock_timestamp() < attempt.lease_expires_at;
  GET DIAGNOSTICS changed_rows = ROW_COUNT;
  IF changed_rows <> 1 THEN
    RAISE EXCEPTION 'Durable job lease expired during failure settlement'
      USING ERRCODE = '55000';
  END IF;

  UPDATE bm.durable_jobs AS job
     SET status = resulting_status, claimed_at = NULL, lease_expires_at = NULL,
         lease_token = NULL, claimed_by_service = NULL,
         available_at = transaction_timestamp() + retry_delay_seconds * interval '1 second',
         failed_at = transaction_timestamp(),
         quarantined_at = CASE WHEN resulting_status = 'quarantined'
           THEN transaction_timestamp() ELSE NULL END,
         last_error_code = queue_settle_failure_internal.error_code,
         last_error_message = queue_settle_failure_internal.error_message,
         version = job.version + 1
   WHERE job.tenant_id = context_tenant
     AND job.id = job_row.id
     AND job.status = 'running'
     AND job.attempt_count = job_row.attempt_count
     AND job.lease_token = job_row.lease_token
     AND job.claimed_by_service = context_service
     AND job.version = expected_job_version
     AND clock_timestamp() < job.lease_expires_at;
  GET DIAGNOSTICS changed_rows = ROW_COUNT;
  IF changed_rows <> 1 THEN
    RAISE EXCEPTION 'Durable job lease expired during failure settlement'
      USING ERRCODE = '55000';
  END IF;
  RETURN resulting_status;
END
$$;

CREATE OR REPLACE FUNCTION bm.queue_settle_retryable_failure(
  job_id uuid,
  attempt_number integer,
  lease_token uuid,
  expected_job_version integer,
  error_code text,
  error_message text
)
RETURNS text
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT bm.queue_settle_failure_internal(
    job_id, attempt_number, lease_token, expected_job_version,
    error_code, error_message, false
  )
$$;

CREATE OR REPLACE FUNCTION bm.queue_settle_terminal_failure(
  job_id uuid,
  attempt_number integer,
  lease_token uuid,
  expected_job_version integer,
  error_code text,
  error_message text
)
RETURNS text
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT bm.queue_settle_failure_internal(
    job_id, attempt_number, lease_token, expected_job_version,
    error_code, error_message, true
  )
$$;

ALTER FUNCTION bm.queue_worker_context(text) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.queue_enqueue_evidence_noop(uuid) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.queue_claim_next_durable_job(text, integer) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.queue_settle_evidence_noop_success(uuid, integer, uuid, integer)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.queue_settle_failure_internal(uuid, integer, uuid, integer, text, text, boolean)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.queue_settle_retryable_failure(uuid, integer, uuid, integer, text, text)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.queue_settle_terminal_failure(uuid, integer, uuid, integer, text, text)
  OWNER TO bm_queue_executor;

REVOKE ALL ON FUNCTION bm.queue_worker_context(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION bm.queue_enqueue_evidence_noop(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION bm.queue_claim_next_durable_job(text, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION bm.queue_settle_evidence_noop_success(uuid, integer, uuid, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION
  bm.queue_settle_failure_internal(uuid, integer, uuid, integer, text, text, boolean)
  FROM PUBLIC;
REVOKE ALL ON FUNCTION
  bm.queue_settle_retryable_failure(uuid, integer, uuid, integer, text, text)
  FROM PUBLIC;
REVOKE ALL ON FUNCTION
  bm.queue_settle_terminal_failure(uuid, integer, uuid, integer, text, text)
  FROM PUBLIC;

GRANT EXECUTE ON FUNCTION bm.queue_enqueue_evidence_noop(uuid) TO bm_worker;
GRANT EXECUTE ON FUNCTION bm.queue_claim_next_durable_job(text, integer) TO bm_worker;
GRANT EXECUTE ON FUNCTION
  bm.queue_settle_evidence_noop_success(uuid, integer, uuid, integer)
  TO bm_worker;
GRANT EXECUTE ON FUNCTION
  bm.queue_settle_retryable_failure(uuid, integer, uuid, integer, text, text)
  TO bm_worker;
GRANT EXECUTE ON FUNCTION
  bm.queue_settle_terminal_failure(uuid, integer, uuid, integer, text, text)
  TO bm_worker;

-- The worker may observe its tenant's queue but cannot mutate queue-control
-- tables except through the reviewed commands above.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER
  ON bm.durable_jobs, bm.job_enqueue_receipts, bm.job_attempts
  FROM bm_worker;
GRANT SELECT ON bm.durable_jobs, bm.job_enqueue_receipts, bm.job_attempts TO bm_worker;
REVOKE ALL ON bm.durable_jobs, bm.job_enqueue_receipts, bm.job_attempts FROM bm_app;
REVOKE SELECT ON bm.audit_events FROM bm_worker;
DROP POLICY worker_tenant_isolation ON bm.audit_events;
