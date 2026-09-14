-- MG-02 R3 security remediation. Migrations 001-016 remain immutable.
-- Mutable session settings are context hints only; queue authority is derived
-- from locked database rows and the authenticated worker database principal.

DO $migration$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bm_worker') OR
     NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bm_queue_executor') THEN
    RAISE EXCEPTION '017: required queue roles are missing';
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_roles
    WHERE rolname IN ('bm_worker', 'bm_queue_executor')
      AND (rolcanlogin OR rolsuper OR rolcreatedb OR rolcreaterole OR rolinherit OR
           rolreplication OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION '017: queue roles have unsafe attributes';
  END IF;

  IF pg_has_role('bm_worker', 'bm_queue_executor', 'MEMBER') OR
     pg_has_role('bm_app', 'bm_queue_executor', 'MEMBER') THEN
    RAISE EXCEPTION '017: runtime roles must not assume bm_queue_executor';
  END IF;
END
$migration$;

GRANT USAGE, CREATE ON SCHEMA bm TO bm_queue_executor;

-- A delivery capability has the same invariant as a durable-job lease. A
-- legacy committed processing row may have no capability; the new claim
-- command can recover it without inventing tenant or service authority.
ALTER TABLE bm.outbox_deliveries
  ADD COLUMN lease_token uuid,
  ADD COLUMN lease_expires_at timestamptz,
  ADD COLUMN claimed_by_service text
    CHECK (claimed_by_service IS NULL OR claimed_by_service ~ '^[a-z][a-z0-9._:-]{0,99}$'),
  ADD CONSTRAINT outbox_deliveries_capability_pair
    CHECK (
      (lease_token IS NULL) = (claimed_by_service IS NULL) AND
      (lease_token IS NULL) = (lease_expires_at IS NULL)
    ),
  ADD CONSTRAINT outbox_deliveries_capability_state
    CHECK (
      lease_token IS NULL OR
      (status = 'processing' AND locked_at IS NOT NULL AND lease_expires_at > locked_at)
    );

CREATE UNIQUE INDEX outbox_deliveries_active_lease_token_unique
  ON bm.outbox_deliveries (lease_token) WHERE lease_token IS NOT NULL;
CREATE UNIQUE INDEX durable_jobs_active_lease_token_unique
  ON bm.durable_jobs (lease_token) WHERE lease_token IS NOT NULL;

-- PUBLIC policies are permissive and combine with OR. Queue data therefore
-- has explicit, non-overlapping policies for the business runtime and the
-- NOLOGIN command executor. The worker has no table policy or table ACL.
DROP POLICY tenant_isolation ON bm.outbox_events;
DROP POLICY tenant_isolation ON bm.outbox_deliveries;
DROP POLICY tenant_isolation ON bm.consumer_effects;

CREATE POLICY outbox_events_app_access ON bm.outbox_events
  TO bm_app
  USING (tenant_id = bm.current_tenant_id() AND bm.current_support_grant_id() IS NULL)
  WITH CHECK (tenant_id = bm.current_tenant_id() AND bm.current_support_grant_id() IS NULL);
CREATE POLICY outbox_deliveries_app_access ON bm.outbox_deliveries
  TO bm_app
  USING (tenant_id = bm.current_tenant_id() AND bm.current_support_grant_id() IS NULL)
  WITH CHECK (tenant_id = bm.current_tenant_id() AND bm.current_support_grant_id() IS NULL);
CREATE POLICY consumer_effects_app_read ON bm.consumer_effects
  FOR SELECT TO bm_app
  USING (tenant_id = bm.current_tenant_id() AND bm.current_support_grant_id() IS NULL);

CREATE POLICY outbox_events_executor_read ON bm.outbox_events
  FOR SELECT TO bm_queue_executor USING (true);
CREATE POLICY outbox_deliveries_executor_access ON bm.outbox_deliveries
  TO bm_queue_executor USING (true) WITH CHECK (true);
CREATE POLICY consumer_effects_executor_access ON bm.consumer_effects
  TO bm_queue_executor USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS evidence_worker_read ON bm.evidence_objects;
DROP POLICY IF EXISTS evidence_version_worker_read ON bm.evidence_object_versions;
DROP POLICY IF EXISTS worker_tenant_isolation ON bm.tenants;
DROP POLICY IF EXISTS worker_tenant_isolation ON bm.audit_events;
DROP POLICY IF EXISTS worker_tenant_isolation ON bm.outbox_events;
DROP POLICY IF EXISTS worker_tenant_isolation ON bm.outbox_deliveries;
DROP POLICY IF EXISTS worker_tenant_isolation ON bm.consumer_effects;
DROP POLICY IF EXISTS worker_tenant_isolation ON bm.durable_jobs;
DROP POLICY IF EXISTS worker_tenant_isolation ON bm.job_enqueue_receipts;
DROP POLICY IF EXISTS worker_tenant_isolation ON bm.job_attempts;

REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA bm FROM bm_worker;
REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA bm FROM bm_worker;
REVOKE UPDATE ON bm.outbox_deliveries FROM bm_app;
REVOKE INSERT ON bm.consumer_effects FROM bm_app;

GRANT SELECT ON bm.outbox_events TO bm_queue_executor;
GRANT SELECT, UPDATE ON bm.outbox_deliveries TO bm_queue_executor;
GRANT SELECT, INSERT ON bm.consumer_effects TO bm_queue_executor;
GRANT SELECT ON bm.evidence_objects TO bm_queue_executor;
GRANT SELECT, INSERT, UPDATE ON bm.durable_jobs TO bm_queue_executor;
GRANT SELECT, INSERT ON bm.job_enqueue_receipts TO bm_queue_executor;
GRANT SELECT, INSERT, UPDATE ON bm.job_attempts TO bm_queue_executor;

-- Remove every R2 entry point before replacing it with fixed-purpose commands.
REVOKE ALL ON FUNCTION bm.queue_worker_context(text) FROM bm_worker, PUBLIC;
REVOKE ALL ON FUNCTION bm.queue_enqueue_evidence_noop(uuid) FROM bm_worker, PUBLIC;
REVOKE ALL ON FUNCTION bm.queue_claim_next_durable_job(text, integer) FROM bm_worker, PUBLIC;
REVOKE ALL ON FUNCTION bm.queue_settle_evidence_noop_success(uuid, integer, uuid, integer)
  FROM bm_worker, PUBLIC;
REVOKE ALL ON FUNCTION bm.queue_settle_retryable_failure(uuid, integer, uuid, integer, text, text)
  FROM bm_worker, PUBLIC;
REVOKE ALL ON FUNCTION bm.queue_settle_terminal_failure(uuid, integer, uuid, integer, text, text)
  FROM bm_worker, PUBLIC;

DROP FUNCTION bm.queue_settle_retryable_failure(uuid, integer, uuid, integer, text, text);
DROP FUNCTION bm.queue_settle_terminal_failure(uuid, integer, uuid, integer, text, text);
DROP FUNCTION bm.queue_settle_failure_internal(uuid, integer, uuid, integer, text, text, boolean);
DROP FUNCTION bm.queue_settle_evidence_noop_success(uuid, integer, uuid, integer);
DROP FUNCTION bm.queue_claim_next_durable_job(text, integer);
DROP FUNCTION bm.queue_enqueue_evidence_noop(uuid);
DROP FUNCTION bm.queue_worker_context(text);

CREATE FUNCTION bm.queue_worker_principal()
RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  principal text := session_user;
BEGIN
  IF current_setting('role', true) IS DISTINCT FROM 'bm_worker' OR
     NOT pg_has_role(session_user, 'bm_worker', 'MEMBER') OR
     pg_has_role(session_user, 'bm_app', 'MEMBER') OR
     pg_has_role(session_user, 'bm_queue_executor', 'MEMBER') OR
     principal !~ '^[a-z][a-z0-9._:-]{0,99}$' THEN
    RAISE EXCEPTION 'Queue commands require a dedicated authenticated worker principal'
      USING ERRCODE = '42501';
  END IF;
  IF NULLIF(current_setting('app.actor_id', true), '') IS NOT NULL OR
     NULLIF(current_setting('app.support_grant_id', true), '') IS NOT NULL THEN
    RAISE EXCEPTION 'Queue commands reject actor or support context'
      USING ERRCODE = '42501';
  END IF;
  RETURN principal;
END
$$;

CREATE FUNCTION bm.queue_claim_next_foundation_delivery()
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  principal text := bm.queue_worker_principal();
  delivery_row record;
  capability uuid := gen_random_uuid();
BEGIN
  SELECT delivery.tenant_id, delivery.event_id, delivery.attempt_count,
         delivery.max_attempts, event.event_type, event.schema_version,
         event.payload
    INTO delivery_row
    FROM bm.outbox_deliveries AS delivery
    JOIN bm.outbox_events AS event
      ON event.tenant_id = delivery.tenant_id AND event.id = delivery.event_id
   WHERE delivery.consumer = 'foundation-worker'
     AND (
       (delivery.status IN ('pending', 'retryable') AND delivery.available_at <= clock_timestamp()) OR
       (delivery.status = 'processing' AND (
         delivery.lease_token IS NULL OR delivery.lease_expires_at <= clock_timestamp()
       ))
     )
   ORDER BY delivery.available_at, event.occurred_at, event.id
   FOR UPDATE OF delivery SKIP LOCKED
   LIMIT 1;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'idle');
  END IF;

  IF delivery_row.attempt_count >= delivery_row.max_attempts AND
     delivery_row.attempt_count > 0 THEN
    UPDATE bm.outbox_deliveries AS delivery
       SET status = 'quarantined', failed_at = transaction_timestamp(),
           quarantined_at = transaction_timestamp(), locked_at = NULL,
           lease_token = NULL, lease_expires_at = NULL, claimed_by_service = NULL,
           last_error = 'Worker lease expired at the maximum attempt count.'
     WHERE delivery.tenant_id = delivery_row.tenant_id
       AND delivery.event_id = delivery_row.event_id
       AND delivery.consumer = 'foundation-worker';
    RETURN jsonb_build_object(
      'status', 'quarantined', 'tenant_id', delivery_row.tenant_id,
      'event_id', delivery_row.event_id,
      'error', 'Worker lease expired at the maximum attempt count.'
    );
  END IF;

  UPDATE bm.outbox_deliveries AS delivery
     SET status = 'processing',
         attempt_count = delivery.attempt_count + 1,
         locked_at = transaction_timestamp(), lease_token = capability,
         lease_expires_at = transaction_timestamp() + interval '30 seconds',
         claimed_by_service = principal, quarantined_at = NULL
   WHERE delivery.tenant_id = delivery_row.tenant_id
     AND delivery.event_id = delivery_row.event_id
     AND delivery.consumer = 'foundation-worker';

  RETURN jsonb_build_object(
    'status', 'claimed', 'tenant_id', delivery_row.tenant_id,
    'event_id', delivery_row.event_id, 'event_type', delivery_row.event_type,
    'schema_version', delivery_row.schema_version, 'payload', delivery_row.payload,
    'lease_token', capability,
    'worker_principal', principal
  );
END
$$;

CREATE FUNCTION bm.queue_settle_foundation_delivery_success(
  event_id uuid,
  lease_token uuid
)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  principal text := bm.queue_worker_principal();
  delivery_row record;
  expected_effect jsonb;
  changed_rows integer;
BEGIN
  SELECT delivery.tenant_id, delivery.event_id, event.payload
    INTO delivery_row
    FROM bm.outbox_deliveries AS delivery
    JOIN bm.outbox_events AS event
      ON event.tenant_id = delivery.tenant_id AND event.id = delivery.event_id
   WHERE delivery.event_id = queue_settle_foundation_delivery_success.event_id
     AND delivery.consumer = 'foundation-worker'
     AND delivery.status = 'processing'
     AND delivery.lease_token = queue_settle_foundation_delivery_success.lease_token
     AND delivery.claimed_by_service = principal
     AND event.event_type = 'internal.foundation.test.v1'
     AND event.schema_version = 1
     AND clock_timestamp() < delivery.lease_expires_at
   FOR UPDATE OF delivery;
  IF NOT FOUND THEN
    RETURN false;
  END IF;

  expected_effect := jsonb_build_object('handled', true, 'payload', delivery_row.payload);
  INSERT INTO bm.consumer_effects (tenant_id, consumer, event_id, effect)
  VALUES (delivery_row.tenant_id, 'foundation-worker', delivery_row.event_id, expected_effect)
  ON CONFLICT DO NOTHING;
  IF NOT EXISTS (
    SELECT 1 FROM bm.consumer_effects AS effect
    WHERE effect.tenant_id = delivery_row.tenant_id
      AND effect.consumer = 'foundation-worker'
      AND effect.event_id = delivery_row.event_id
      AND effect.effect = expected_effect
  ) THEN
    RAISE EXCEPTION 'Authoritative foundation effect conflicts with delivery'
      USING ERRCODE = '55000';
  END IF;

  UPDATE bm.outbox_deliveries AS delivery
     SET status = 'processed', processed_at = transaction_timestamp(), locked_at = NULL,
         lease_token = NULL, lease_expires_at = NULL, claimed_by_service = NULL
   WHERE delivery.tenant_id = delivery_row.tenant_id
     AND delivery.event_id = delivery_row.event_id
     AND delivery.consumer = 'foundation-worker'
     AND delivery.status = 'processing'
     AND delivery.lease_token = queue_settle_foundation_delivery_success.lease_token
     AND delivery.claimed_by_service = principal
     AND clock_timestamp() < delivery.lease_expires_at;
  GET DIAGNOSTICS changed_rows = ROW_COUNT;
  IF changed_rows <> 1 THEN
    RAISE EXCEPTION 'Foundation delivery capability changed concurrently'
      USING ERRCODE = '40001';
  END IF;
  RETURN true;
END
$$;

CREATE FUNCTION bm.queue_settle_foundation_delivery_failure(
  event_id uuid,
  lease_token uuid,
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
  delivery_row record;
  resulting_status text;
  retry_delay_seconds integer;
  changed_rows integer;
BEGIN
  IF error_message IS NULL OR length(error_message) NOT BETWEEN 1 AND 1000 OR
     error_message ~ '[[:cntrl:]]' THEN
    RAISE EXCEPTION 'Foundation delivery failure detail is invalid' USING ERRCODE = '22023';
  END IF;

  SELECT delivery.tenant_id, delivery.event_id, delivery.attempt_count,
         delivery.max_attempts, event.event_type, event.schema_version
    INTO delivery_row
    FROM bm.outbox_deliveries AS delivery
    JOIN bm.outbox_events AS event
      ON event.tenant_id = delivery.tenant_id AND event.id = delivery.event_id
   WHERE delivery.event_id = queue_settle_foundation_delivery_failure.event_id
     AND delivery.consumer = 'foundation-worker'
     AND delivery.status = 'processing'
     AND delivery.lease_token = queue_settle_foundation_delivery_failure.lease_token
     AND delivery.claimed_by_service = principal
     AND clock_timestamp() < delivery.lease_expires_at
   FOR UPDATE OF delivery;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  resulting_status := CASE
    WHEN delivery_row.event_type <> 'internal.foundation.test.v1' OR
         delivery_row.schema_version <> 1 OR
         delivery_row.attempt_count >= delivery_row.max_attempts THEN 'quarantined'
    ELSE 'retryable'
  END;
  retry_delay_seconds := LEAST(60, power(2, delivery_row.attempt_count - 1)::integer);

  UPDATE bm.outbox_deliveries AS delivery
     SET status = resulting_status, failed_at = transaction_timestamp(),
         quarantined_at = CASE WHEN resulting_status = 'quarantined'
           THEN transaction_timestamp() ELSE NULL END,
         available_at = transaction_timestamp() + retry_delay_seconds * interval '1 second',
         locked_at = NULL, lease_token = NULL, lease_expires_at = NULL,
         claimed_by_service = NULL,
         last_error = queue_settle_foundation_delivery_failure.error_message
   WHERE delivery.tenant_id = delivery_row.tenant_id
     AND delivery.event_id = delivery_row.event_id
     AND delivery.consumer = 'foundation-worker'
     AND delivery.status = 'processing'
     AND delivery.lease_token = queue_settle_foundation_delivery_failure.lease_token
     AND delivery.claimed_by_service = principal
     AND clock_timestamp() < delivery.lease_expires_at;
  GET DIAGNOSTICS changed_rows = ROW_COUNT;
  IF changed_rows <> 1 THEN
    RAISE EXCEPTION 'Foundation delivery capability changed concurrently'
      USING ERRCODE = '40001';
  END IF;
  RETURN resulting_status;
END
$$;

CREATE FUNCTION bm.queue_enqueue_next_evidence_noop()
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  principal text := bm.queue_worker_principal();
  event_row record;
  evidence_location uuid;
  resolved_job_id uuid;
  candidate_job_id uuid := gen_random_uuid();
  deduplication_key text;
  expected_payload jsonb;
  existing_receipt_job_id uuid;
  object_version integer;
  failure text;
  changed_rows integer;
BEGIN
  SELECT delivery.tenant_id, event.id, event.location_id, event.aggregate_type,
         event.aggregate_id, event.event_type, event.schema_version, event.payload
    INTO event_row
    FROM bm.outbox_deliveries AS delivery
    JOIN bm.outbox_events AS event
      ON event.tenant_id = delivery.tenant_id AND event.id = delivery.event_id
   WHERE delivery.consumer = 'evidence-job-enqueuer'
     AND delivery.status IN ('pending', 'retryable')
     AND delivery.available_at <= clock_timestamp()
   ORDER BY delivery.available_at, event.occurred_at, event.id
   FOR UPDATE OF delivery SKIP LOCKED
   LIMIT 1;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'idle');
  END IF;

  IF event_row.event_type <> 'internal.evidence.received.v1' OR
     event_row.schema_version <> 1 OR event_row.aggregate_type <> 'evidence' OR
     jsonb_typeof(event_row.payload) <> 'object' OR
     event_row.payload <> jsonb_build_object(
       'evidence_id', event_row.aggregate_id::text,
       'evidence_object_version', event_row.payload -> 'evidence_object_version'
     ) OR
     jsonb_typeof(event_row.payload -> 'evidence_object_version') <> 'number' OR
     (event_row.payload ->> 'evidence_object_version') !~ '^[1-9][0-9]*$' THEN
    failure := 'Unsupported or malformed evidence enqueue event.';
  ELSE
    object_version := (event_row.payload ->> 'evidence_object_version')::integer;
    SELECT evidence.location_id
      INTO evidence_location
      FROM bm.evidence_objects AS evidence
     WHERE evidence.tenant_id = event_row.tenant_id
       AND evidence.id = event_row.aggregate_id
       AND evidence.current_object_version = object_version;
    IF NOT FOUND OR evidence_location IS DISTINCT FROM event_row.location_id THEN
      failure := 'Evidence enqueue event has mismatched authoritative scope.';
    END IF;
  END IF;

  IF failure IS NOT NULL THEN
    UPDATE bm.outbox_deliveries AS delivery
       SET status = 'quarantined', attempt_count = delivery.attempt_count + 1,
           failed_at = transaction_timestamp(), quarantined_at = transaction_timestamp(),
           locked_at = NULL, lease_token = NULL, lease_expires_at = NULL,
           claimed_by_service = NULL,
           last_error = failure
     WHERE delivery.tenant_id = event_row.tenant_id
       AND delivery.event_id = event_row.id
       AND delivery.consumer = 'evidence-job-enqueuer'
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
    object_version::text || ':noop:v1';

  INSERT INTO bm.durable_jobs
    (tenant_id, id, location_id, source_outbox_event_id, consumer, dedup_key,
     job_type, handler_version, payload, evidence_id, evidence_object_version)
  VALUES
    (event_row.tenant_id, candidate_job_id, event_row.location_id, event_row.id,
     'evidence-noop-worker', deduplication_key, 'internal.evidence.noop.v1', 1,
     expected_payload, event_row.aggregate_id, object_version)
  ON CONFLICT DO NOTHING
  RETURNING id INTO resolved_job_id;

  IF resolved_job_id IS NULL THEN
    SELECT job.id
      INTO resolved_job_id
      FROM bm.durable_jobs AS job
     WHERE job.tenant_id = event_row.tenant_id
       AND job.consumer = 'evidence-noop-worker'
       AND job.dedup_key = deduplication_key
       AND job.location_id IS NOT DISTINCT FROM event_row.location_id
       AND job.source_outbox_event_id = event_row.id
       AND job.job_type = 'internal.evidence.noop.v1'
       AND job.handler_version = 1 AND job.payload = expected_payload
       AND job.evidence_id = event_row.aggregate_id
       AND job.evidence_object_version = object_version
     FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Evidence enqueue deduplication conflicts with different work'
        USING ERRCODE = '55000';
    END IF;
  END IF;

  INSERT INTO bm.job_enqueue_receipts (tenant_id, outbox_event_id, consumer, job_id)
  VALUES (event_row.tenant_id, event_row.id, 'evidence-job-enqueuer', resolved_job_id)
  ON CONFLICT DO NOTHING;
  SELECT receipt.job_id
    INTO existing_receipt_job_id
    FROM bm.job_enqueue_receipts AS receipt
   WHERE receipt.tenant_id = event_row.tenant_id
     AND receipt.outbox_event_id = event_row.id
     AND receipt.consumer = 'evidence-job-enqueuer';
  IF existing_receipt_job_id IS DISTINCT FROM resolved_job_id THEN
    RAISE EXCEPTION 'Outbox delivery is linked to different durable work'
      USING ERRCODE = '55000';
  END IF;

  INSERT INTO bm.consumer_effects (tenant_id, consumer, event_id, effect)
  VALUES (
    event_row.tenant_id, 'evidence-job-enqueuer', event_row.id,
    jsonb_build_object('job_id', resolved_job_id::text)
  ) ON CONFLICT DO NOTHING;
  IF NOT EXISTS (
    SELECT 1 FROM bm.consumer_effects AS effect
    WHERE effect.tenant_id = event_row.tenant_id
      AND effect.consumer = 'evidence-job-enqueuer'
      AND effect.event_id = event_row.id
      AND effect.effect = jsonb_build_object('job_id', resolved_job_id::text)
  ) THEN
    RAISE EXCEPTION 'Authoritative enqueue effect conflicts with durable work'
      USING ERRCODE = '55000';
  END IF;

  UPDATE bm.outbox_deliveries AS delivery
     SET status = 'processed', attempt_count = delivery.attempt_count + 1,
         locked_at = NULL, processed_at = transaction_timestamp(), last_error = NULL,
         lease_token = NULL, lease_expires_at = NULL, claimed_by_service = NULL
   WHERE delivery.tenant_id = event_row.tenant_id
     AND delivery.event_id = event_row.id
     AND delivery.consumer = 'evidence-job-enqueuer'
     AND delivery.status IN ('pending', 'retryable');
  GET DIAGNOSTICS changed_rows = ROW_COUNT;
  IF changed_rows <> 1 THEN
    RAISE EXCEPTION 'Evidence enqueue delivery changed concurrently'
      USING ERRCODE = '40001';
  END IF;

  RETURN jsonb_build_object(
    'status', 'enqueued', 'tenant_id', event_row.tenant_id,
    'event_id', event_row.id, 'job_id', resolved_job_id,
    'worker_principal', principal
  );
END
$$;

CREATE FUNCTION bm.queue_claim_next_evidence_noop_job(lease_duration_seconds integer)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  principal text := bm.queue_worker_principal();
  job_row bm.durable_jobs%ROWTYPE;
  lease_started_at timestamptz;
  capability uuid;
  changed_rows integer;
BEGIN
  IF lease_duration_seconds NOT BETWEEN 1 AND 3600 THEN
    RAISE EXCEPTION 'Lease duration must be between 1 and 3600 seconds'
      USING ERRCODE = '22023';
  END IF;

  SELECT job.*
    INTO job_row
    FROM bm.durable_jobs AS job
   WHERE job.consumer = 'evidence-noop-worker'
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
     WHERE attempt.tenant_id = job_row.tenant_id AND attempt.job_id = job_row.id
       AND attempt.attempt_number = job_row.attempt_count
       AND attempt.lease_token = job_row.lease_token
       AND attempt.worker_service = job_row.claimed_by_service
       AND attempt.lease_expires_at = job_row.lease_expires_at
       AND attempt.outcome = 'running' AND attempt.lease_expires_at <= clock_timestamp();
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
       WHERE job.tenant_id = job_row.tenant_id AND job.id = job_row.id
         AND job.status = 'running' AND job.version = job_row.version
         AND job.lease_token = job_row.lease_token
         AND job.lease_expires_at <= clock_timestamp();
      GET DIAGNOSTICS changed_rows = ROW_COUNT;
      IF changed_rows <> 1 THEN
        RAISE EXCEPTION 'Expired durable job changed concurrently'
          USING ERRCODE = '40001';
      END IF;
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
           last_error_message = 'Worker lease expired before durable completion.',
           version = job.version + 1
     WHERE job.tenant_id = job_row.tenant_id AND job.id = job_row.id
       AND job.status = 'running' AND job.version = job_row.version
       AND job.lease_token = job_row.lease_token
       AND job.lease_expires_at <= clock_timestamp()
    RETURNING job.* INTO job_row;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Expired durable job changed concurrently'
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
    RAISE EXCEPTION 'Durable job claim changed concurrently'
      USING ERRCODE = '40001';
  END IF;

  INSERT INTO bm.job_attempts
    (tenant_id, job_id, attempt_number, lease_token, worker_service,
     claimed_at, lease_expires_at)
  VALUES
    (job_row.tenant_id, job_row.id, job_row.attempt_count, capability,
     principal, job_row.claimed_at, job_row.lease_expires_at);

  RETURN jsonb_build_object(
    'status', 'claimed', 'tenant_id', job_row.tenant_id, 'job_id', job_row.id,
    'location_id', job_row.location_id,
    'source_outbox_event_id', job_row.source_outbox_event_id,
    'consumer', job_row.consumer, 'job_type', job_row.job_type,
    'handler_version', job_row.handler_version, 'payload', job_row.payload,
    'evidence_id', job_row.evidence_id,
    'evidence_object_version', job_row.evidence_object_version,
    'attempt_number', job_row.attempt_count, 'max_attempts', job_row.max_attempts,
    'lease_token', capability, 'worker_principal', principal,
    'job_version', job_row.version
  );
END
$$;

CREATE FUNCTION bm.queue_settle_evidence_noop_success(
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
  principal text := bm.queue_worker_principal();
  job_row bm.durable_jobs%ROWTYPE;
  expected_effect jsonb;
  changed_rows integer;
BEGIN
  SELECT job.* INTO job_row
    FROM bm.durable_jobs AS job
   WHERE job.id = queue_settle_evidence_noop_success.job_id
     AND job.status = 'running' AND job.consumer = 'evidence-noop-worker'
     AND job.job_type = 'internal.evidence.noop.v1' AND job.handler_version = 1
     AND job.attempt_count = queue_settle_evidence_noop_success.attempt_number
     AND job.lease_token = queue_settle_evidence_noop_success.lease_token
     AND job.claimed_by_service = principal AND job.version = expected_job_version
     AND job.payload = jsonb_build_object(
       'evidence_id', job.evidence_id::text,
       'evidence_object_version', job.evidence_object_version
     )
     AND clock_timestamp() < job.lease_expires_at
   FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;

  PERFORM 1 FROM bm.job_attempts AS attempt
   WHERE attempt.tenant_id = job_row.tenant_id AND attempt.job_id = job_row.id
     AND attempt.attempt_number = job_row.attempt_count
     AND attempt.lease_token = job_row.lease_token
     AND attempt.worker_service = principal
     AND attempt.lease_expires_at = job_row.lease_expires_at
     AND attempt.outcome = 'running' AND clock_timestamp() < attempt.lease_expires_at
   FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;

  expected_effect := jsonb_build_object('handled', true, 'job_id', job_row.id::text);
  INSERT INTO bm.consumer_effects (tenant_id, consumer, event_id, effect)
  VALUES (job_row.tenant_id, 'evidence-noop-worker', job_row.source_outbox_event_id, expected_effect)
  ON CONFLICT DO NOTHING;
  IF NOT EXISTS (
    SELECT 1 FROM bm.consumer_effects AS effect
    WHERE effect.tenant_id = job_row.tenant_id
      AND effect.consumer = 'evidence-noop-worker'
      AND effect.event_id = job_row.source_outbox_event_id
      AND effect.effect = expected_effect
  ) THEN
    RAISE EXCEPTION 'Authoritative consumer effect conflicts with durable work'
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
    RAISE EXCEPTION 'Durable job lease expired during success settlement'
      USING ERRCODE = '55000';
  END IF;

  UPDATE bm.durable_jobs AS job
     SET status = 'succeeded', claimed_at = NULL, lease_expires_at = NULL,
         lease_token = NULL, claimed_by_service = NULL,
         succeeded_at = transaction_timestamp(), version = job.version + 1
   WHERE job.tenant_id = job_row.tenant_id AND job.id = job_row.id
     AND job.status = 'running' AND job.attempt_count = job_row.attempt_count
     AND job.lease_token = queue_settle_evidence_noop_success.lease_token
     AND job.claimed_by_service = principal AND job.version = expected_job_version
     AND clock_timestamp() < job.lease_expires_at;
  GET DIAGNOSTICS changed_rows = ROW_COUNT;
  IF changed_rows <> 1 THEN
    RAISE EXCEPTION 'Durable job lease expired during success settlement'
      USING ERRCODE = '55000';
  END IF;
  RETURN true;
END
$$;

CREATE FUNCTION bm.queue_settle_evidence_noop_failure(
  job_id uuid,
  attempt_number integer,
  lease_token uuid,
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
  resolved_error_code text;
  retry_delay_seconds integer;
  changed_rows integer;
BEGIN
  IF error_message IS NULL OR length(error_message) NOT BETWEEN 1 AND 1000 OR
     error_message ~ '[[:cntrl:]]' THEN
    RAISE EXCEPTION 'Durable job failure detail is invalid' USING ERRCODE = '22023';
  END IF;

  SELECT job.* INTO job_row
    FROM bm.durable_jobs AS job
   WHERE job.id = queue_settle_evidence_noop_failure.job_id
     AND job.status = 'running'
     AND job.attempt_count = queue_settle_evidence_noop_failure.attempt_number
     AND job.lease_token = queue_settle_evidence_noop_failure.lease_token
     AND job.claimed_by_service = principal AND job.version = expected_job_version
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

  IF job_row.consumer <> 'evidence-noop-worker' OR
     job_row.job_type <> 'internal.evidence.noop.v1' OR job_row.handler_version <> 1 THEN
    resolved_error_code := 'UNSUPPORTED_JOB';
    resulting_status := 'quarantined';
  ELSIF job_row.payload <> jsonb_build_object(
      'evidence_id', job_row.evidence_id::text,
      'evidence_object_version', job_row.evidence_object_version
    ) THEN
    resolved_error_code := 'INVALID_JOB_PAYLOAD';
    resulting_status := 'quarantined';
  ELSE
    resolved_error_code := 'HANDLER_FAILED';
    resulting_status := CASE WHEN job_row.attempt_count >= job_row.max_attempts
      THEN 'quarantined' ELSE 'retryable' END;
  END IF;
  retry_delay_seconds := LEAST(60, power(2, job_row.attempt_count - 1)::integer);

  UPDATE bm.job_attempts AS attempt
     SET outcome = resulting_status, completed_at = transaction_timestamp(),
         error_code = resolved_error_code,
         error_message = queue_settle_evidence_noop_failure.error_message
   WHERE attempt.tenant_id = job_row.tenant_id AND attempt.job_id = job_row.id
     AND attempt.attempt_number = job_row.attempt_count
     AND attempt.lease_token = job_row.lease_token
     AND attempt.worker_service = principal AND attempt.outcome = 'running'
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
         last_error_code = resolved_error_code,
         last_error_message = queue_settle_evidence_noop_failure.error_message,
         version = job.version + 1
   WHERE job.tenant_id = job_row.tenant_id AND job.id = job_row.id
     AND job.status = 'running' AND job.attempt_count = job_row.attempt_count
     AND job.lease_token = queue_settle_evidence_noop_failure.lease_token
     AND job.claimed_by_service = principal AND job.version = expected_job_version
     AND clock_timestamp() < job.lease_expires_at;
  GET DIAGNOSTICS changed_rows = ROW_COUNT;
  IF changed_rows <> 1 THEN
    RAISE EXCEPTION 'Durable job lease expired during failure settlement'
      USING ERRCODE = '55000';
  END IF;
  RETURN resulting_status;
END
$$;

ALTER FUNCTION bm.queue_worker_principal() OWNER TO bm_queue_executor;
ALTER FUNCTION bm.queue_claim_next_foundation_delivery() OWNER TO bm_queue_executor;
ALTER FUNCTION bm.queue_settle_foundation_delivery_success(uuid, uuid) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.queue_settle_foundation_delivery_failure(uuid, uuid, text) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.queue_enqueue_next_evidence_noop() OWNER TO bm_queue_executor;
ALTER FUNCTION bm.queue_claim_next_evidence_noop_job(integer) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.queue_settle_evidence_noop_success(uuid, integer, uuid, integer)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.queue_settle_evidence_noop_failure(uuid, integer, uuid, integer, text)
  OWNER TO bm_queue_executor;

-- Eliminate implicit PUBLIC execution across the schema, then expose only the
-- context helpers needed by bm_app and the fixed queue commands needed by the
-- worker. Trigger routines remain callable only through their triggers.
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA bm FROM PUBLIC;
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA bm FROM bm_worker;

GRANT EXECUTE ON FUNCTION bm.current_tenant_id() TO bm_app;
GRANT EXECUTE ON FUNCTION bm.current_actor_id() TO bm_app;
GRANT EXECUTE ON FUNCTION bm.current_support_grant_id() TO bm_app;
GRANT EXECUTE ON FUNCTION bm.is_active_platform_administrator(uuid) TO bm_app;
GRANT EXECUTE ON FUNCTION bm.support_scope_allows(uuid, uuid, text, text) TO bm_app;
GRANT EXECUTE ON FUNCTION bm.evidence_actor_authorized(uuid, uuid) TO bm_app;

GRANT EXECUTE ON FUNCTION bm.queue_claim_next_foundation_delivery() TO bm_worker;
GRANT EXECUTE ON FUNCTION bm.queue_settle_foundation_delivery_success(uuid, uuid) TO bm_worker;
GRANT EXECUTE ON FUNCTION bm.queue_settle_foundation_delivery_failure(uuid, uuid, text) TO bm_worker;
GRANT EXECUTE ON FUNCTION bm.queue_enqueue_next_evidence_noop() TO bm_worker;
GRANT EXECUTE ON FUNCTION bm.queue_claim_next_evidence_noop_job(integer) TO bm_worker;
GRANT EXECUTE ON FUNCTION
  bm.queue_settle_evidence_noop_success(uuid, integer, uuid, integer) TO bm_worker;
GRANT EXECUTE ON FUNCTION
  bm.queue_settle_evidence_noop_failure(uuid, integer, uuid, integer, text) TO bm_worker;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
