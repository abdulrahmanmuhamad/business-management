CREATE TABLE bm.durable_jobs (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  location_id uuid,
  source_outbox_event_id uuid NOT NULL,
  consumer text NOT NULL CHECK (consumer ~ '^[a-z][a-z0-9._-]{0,99}$'),
  dedup_key text NOT NULL CHECK (dedup_key ~ '^[A-Za-z0-9][A-Za-z0-9._:/=-]{0,199}$'),
  job_type text NOT NULL
    CHECK (job_type ~ '^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+\.v[1-9][0-9]*$'),
  handler_version integer NOT NULL CHECK (handler_version > 0),
  payload jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(payload) = 'object' AND octet_length(payload::text) <= 16384),
  evidence_id uuid,
  evidence_object_version integer,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'running', 'succeeded', 'retryable', 'quarantined')),
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  max_attempts integer NOT NULL DEFAULT 3 CHECK (max_attempts BETWEEN 1 AND 10),
  available_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  claimed_at timestamptz,
  lease_expires_at timestamptz,
  lease_token uuid,
  claimed_by_service text
    CHECK (claimed_by_service IS NULL OR claimed_by_service ~ '^[a-z][a-z0-9._:-]{0,99}$'),
  succeeded_at timestamptz,
  failed_at timestamptz,
  quarantined_at timestamptz,
  last_error_code text
    CHECK (last_error_code IS NULL OR last_error_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  last_error_message text
    CHECK (last_error_message IS NULL OR (
      length(last_error_message) BETWEEN 1 AND 1000 AND
      last_error_message !~ '[[:cntrl:]]'
    )),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, source_outbox_event_id, consumer),
  UNIQUE (tenant_id, consumer, dedup_key),
  FOREIGN KEY (tenant_id) REFERENCES bm.tenants(id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, source_outbox_event_id)
    REFERENCES bm.outbox_events(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, evidence_id, evidence_object_version)
    REFERENCES bm.evidence_object_versions(tenant_id, evidence_id, object_version) ON DELETE RESTRICT,
  CHECK ((evidence_id IS NULL) = (evidence_object_version IS NULL)),
  CHECK (attempt_count <= max_attempts),
  CHECK (
    (status = 'pending' AND attempt_count = 0 AND claimed_at IS NULL AND lease_expires_at IS NULL AND
      lease_token IS NULL AND claimed_by_service IS NULL AND succeeded_at IS NULL AND failed_at IS NULL AND
      quarantined_at IS NULL AND last_error_code IS NULL AND last_error_message IS NULL) OR
    (status = 'running' AND attempt_count > 0 AND claimed_at IS NOT NULL AND lease_expires_at > claimed_at AND
      lease_token IS NOT NULL AND claimed_by_service IS NOT NULL AND succeeded_at IS NULL AND failed_at IS NULL AND
      quarantined_at IS NULL AND last_error_code IS NULL AND last_error_message IS NULL) OR
    (status = 'succeeded' AND attempt_count > 0 AND claimed_at IS NULL AND lease_expires_at IS NULL AND
      lease_token IS NULL AND claimed_by_service IS NULL AND succeeded_at IS NOT NULL AND failed_at IS NULL AND
      quarantined_at IS NULL AND last_error_code IS NULL AND last_error_message IS NULL) OR
    (status = 'retryable' AND attempt_count > 0 AND attempt_count < max_attempts AND claimed_at IS NULL AND
      lease_expires_at IS NULL AND lease_token IS NULL AND claimed_by_service IS NULL AND succeeded_at IS NULL AND
      failed_at IS NOT NULL AND quarantined_at IS NULL AND last_error_code IS NOT NULL AND last_error_message IS NOT NULL) OR
    (status = 'quarantined' AND attempt_count > 0 AND claimed_at IS NULL AND lease_expires_at IS NULL AND
      lease_token IS NULL AND claimed_by_service IS NULL AND succeeded_at IS NULL AND failed_at IS NOT NULL AND
      quarantined_at IS NOT NULL AND last_error_code IS NOT NULL AND last_error_message IS NOT NULL)
  )
);

CREATE TABLE bm.job_enqueue_receipts (
  tenant_id uuid NOT NULL,
  outbox_event_id uuid NOT NULL,
  consumer text NOT NULL CHECK (consumer ~ '^[a-z][a-z0-9._-]{0,99}$'),
  job_id uuid NOT NULL,
  enqueued_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, outbox_event_id, consumer),
  FOREIGN KEY (tenant_id, outbox_event_id) REFERENCES bm.outbox_events(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, job_id) REFERENCES bm.durable_jobs(tenant_id, id) ON DELETE RESTRICT
);

CREATE TABLE bm.job_attempts (
  tenant_id uuid NOT NULL,
  job_id uuid NOT NULL,
  attempt_number integer NOT NULL CHECK (attempt_number > 0),
  lease_token uuid NOT NULL,
  worker_service text NOT NULL CHECK (worker_service ~ '^[a-z][a-z0-9._:-]{0,99}$'),
  claimed_at timestamptz NOT NULL,
  lease_expires_at timestamptz NOT NULL CHECK (lease_expires_at > claimed_at),
  completed_at timestamptz,
  outcome text NOT NULL DEFAULT 'running'
    CHECK (outcome IN ('running', 'succeeded', 'retryable', 'quarantined', 'lease_expired')),
  error_code text CHECK (error_code IS NULL OR error_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  error_message text CHECK (error_message IS NULL OR (
    length(error_message) BETWEEN 1 AND 1000 AND error_message !~ '[[:cntrl:]]'
  )),
  PRIMARY KEY (tenant_id, job_id, attempt_number),
  UNIQUE (tenant_id, job_id, lease_token),
  FOREIGN KEY (tenant_id, job_id) REFERENCES bm.durable_jobs(tenant_id, id) ON DELETE RESTRICT,
  CHECK (
    (outcome = 'running' AND completed_at IS NULL AND error_code IS NULL AND error_message IS NULL) OR
    (outcome = 'succeeded' AND completed_at IS NOT NULL AND error_code IS NULL AND error_message IS NULL) OR
    (outcome IN ('retryable', 'quarantined', 'lease_expired') AND completed_at IS NOT NULL AND
      error_code IS NOT NULL AND error_message IS NOT NULL)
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
      NEW.evidence_object_version, NEW.max_attempts, NEW.created_at) IS DISTINCT FROM
     (OLD.tenant_id, OLD.id, OLD.location_id, OLD.source_outbox_event_id, OLD.consumer,
      OLD.dedup_key, OLD.job_type, OLD.handler_version, OLD.payload, OLD.evidence_id,
      OLD.evidence_object_version, OLD.max_attempts, OLD.created_at) THEN
    RAISE EXCEPTION 'Durable job identity, ownership, handler, payload, and source are immutable'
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

CREATE TRIGGER durable_jobs_update_guard
BEFORE UPDATE ON bm.durable_jobs
FOR EACH ROW EXECUTE FUNCTION bm.guard_durable_job_update();

CREATE OR REPLACE FUNCTION bm.guard_job_attempt_update()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  IF (NEW.tenant_id, NEW.job_id, NEW.attempt_number, NEW.lease_token,
      NEW.worker_service, NEW.claimed_at) IS DISTINCT FROM
     (OLD.tenant_id, OLD.job_id, OLD.attempt_number, OLD.lease_token,
      OLD.worker_service, OLD.claimed_at) THEN
    RAISE EXCEPTION 'Job attempt identity and claimant are immutable' USING ERRCODE = '55000';
  END IF;
  IF OLD.outcome <> 'running' THEN
    RAISE EXCEPTION 'Completed job attempts are immutable' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER job_attempts_update_guard
BEFORE UPDATE ON bm.job_attempts
FOR EACH ROW EXECUTE FUNCTION bm.guard_job_attempt_update();

CREATE TRIGGER job_attempts_no_delete
BEFORE DELETE ON bm.job_attempts
FOR EACH ROW EXECUTE FUNCTION bm.reject_immutable_change();

CREATE TRIGGER job_enqueue_receipts_immutable
BEFORE UPDATE OR DELETE ON bm.job_enqueue_receipts
FOR EACH ROW EXECUTE FUNCTION bm.reject_immutable_change();

CREATE INDEX durable_jobs_available_idx
  ON bm.durable_jobs (tenant_id, consumer, available_at, created_at, id)
  WHERE status IN ('pending', 'retryable');

CREATE INDEX durable_jobs_expired_lease_idx
  ON bm.durable_jobs (tenant_id, consumer, lease_expires_at, id)
  WHERE status = 'running';

CREATE INDEX durable_jobs_evidence_idx
  ON bm.durable_jobs (tenant_id, evidence_id, evidence_object_version, status)
  WHERE evidence_id IS NOT NULL;

DO $rls$
DECLARE
  table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY[
    'durable_jobs', 'job_enqueue_receipts', 'job_attempts'
  ]
  LOOP
    EXECUTE format('ALTER TABLE bm.%I ENABLE ROW LEVEL SECURITY', table_name);
    EXECUTE format('ALTER TABLE bm.%I FORCE ROW LEVEL SECURITY', table_name);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON bm.%I USING (tenant_id = bm.current_tenant_id() AND bm.current_support_grant_id() IS NULL) WITH CHECK (tenant_id = bm.current_tenant_id() AND bm.current_support_grant_id() IS NULL)',
      table_name
    );
  END LOOP;
END
$rls$;

GRANT SELECT, INSERT, UPDATE ON bm.durable_jobs TO bm_app;
GRANT SELECT, INSERT ON bm.job_enqueue_receipts TO bm_app;
GRANT SELECT, INSERT, UPDATE ON bm.job_attempts TO bm_app;
