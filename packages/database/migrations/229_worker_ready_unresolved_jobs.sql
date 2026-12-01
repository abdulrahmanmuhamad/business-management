-- Worker readiness follows the jobs that are still failed, not the last result of a consumer (post-#252 audit CP16).
--
-- The worker kept one failure per consumer in memory and cleared it on any success of that consumer, so report B
-- succeeding hid report A that was still quarantined; a restart forgot every failure. Readiness now reads the jobs:
--
--   bm.worker_unresolved_failures(): per consumer, how many durable jobs and outbox deliveries are quarantined (they
--     will not be tried again) and not resolved. Only identifiers and counts, never job contents. A job waiting for an
--     automatic retry is not counted: it is retried, and counts once it is quarantined.
--   bm.worker_failure_resolutions: an operator's record that a quarantined job was looked at and needs nothing more
--     (bm.worker_failure_resolve). A job that is requeued and fails again is unresolved again (its new quarantine time
--     is after the resolution). Succeeding on retry resolves a job by itself.
--   The generic foundation consumer's "unsupported event type" stops for business events are not failures (it is sent
--   the business events and handles only internal ones); they are not counted.
--   Jobs already quarantined before this rule were never shown as failing after a restart; they are recorded as
--   resolved 'before_readiness_rule' so this deploy does not turn the worker unready for old history. They stay
--   quarantined and visible.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE TABLE bm.worker_failure_resolutions (
  tenant_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('durable_job', 'outbox_delivery')),
  record_key text NOT NULL,
  resolved_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  resolved_by text NOT NULL,
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 3 AND 500),
  PRIMARY KEY (tenant_id, kind, record_key, resolved_at)
);
ALTER TABLE bm.worker_failure_resolutions OWNER TO bm_queue_executor;
ALTER TABLE bm.worker_failure_resolutions ENABLE ROW LEVEL SECURITY;
ALTER TABLE bm.worker_failure_resolutions FORCE ROW LEVEL SECURITY;
CREATE POLICY worker_failure_resolutions_executor ON bm.worker_failure_resolutions TO bm_queue_executor USING (true) WITH CHECK (true);
REVOKE ALL ON bm.worker_failure_resolutions FROM PUBLIC;

CREATE INDEX durable_jobs_unresolved_idx ON bm.durable_jobs (consumer) WHERE status = 'quarantined';
CREATE INDEX outbox_deliveries_unresolved_idx ON bm.outbox_deliveries (consumer) WHERE status = 'quarantined';

-- The failed jobs by identifier (for an operator and for tests; no job contents).
CREATE FUNCTION bm.worker_unresolved_jobs() RETURNS TABLE (tenant_id uuid, kind text, record_key text, consumer text, status text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT j.tenant_id, 'durable_job', j.id::text, j.consumer, j.status FROM bm.durable_jobs j
   WHERE j.status = 'quarantined'
     AND NOT EXISTS (SELECT 1 FROM bm.worker_failure_resolutions r WHERE r.tenant_id = j.tenant_id AND r.kind = 'durable_job'
                        AND r.record_key = j.id::text AND r.resolved_at >= COALESCE(j.quarantined_at, j.failed_at))
  UNION ALL
  SELECT d.tenant_id, 'outbox_delivery', d.event_id::text || '/' || d.consumer, d.consumer, d.status FROM bm.outbox_deliveries d
   WHERE d.status = 'quarantined'
     -- The generic foundation consumer is also sent the business events (fuel, EBT, lottery, POS) and handles only its
     -- internal events; it stops the business ones as unsupported by design. That is routing, not a failed job. An
     -- internal event it does not support is a real failure and counts.
     AND NOT (d.consumer = 'foundation-worker' AND d.last_error = 'Unsupported foundation event type or schema version.'
              AND EXISTS (SELECT 1 FROM bm.outbox_events e WHERE e.tenant_id = d.tenant_id AND e.id = d.event_id AND e.event_type NOT LIKE 'internal.%'))
     AND NOT EXISTS (SELECT 1 FROM bm.worker_failure_resolutions r WHERE r.tenant_id = d.tenant_id AND r.kind = 'outbox_delivery'
                        AND r.record_key = d.event_id::text || '/' || d.consumer AND r.resolved_at >= COALESCE(d.quarantined_at, d.failed_at))
$function$;
ALTER FUNCTION bm.worker_unresolved_jobs() OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.worker_unresolved_jobs() FROM PUBLIC;

CREATE FUNCTION bm.worker_unresolved_failures() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT COALESCE(jsonb_object_agg(consumer, n), '{}'::jsonb) FROM (SELECT u.consumer, count(*)::integer AS n FROM bm.worker_unresolved_jobs() u GROUP BY u.consumer) x
$function$;
ALTER FUNCTION bm.worker_unresolved_failures() OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.worker_unresolved_failures() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bm.worker_unresolved_failures() TO bm_worker;

-- For an operator (run as bm_queue_executor): a quarantined job needs nothing more.
CREATE FUNCTION bm.worker_failure_resolve(requested_tenant uuid, requested_kind text, requested_key text, requested_by text, requested_reason text) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
BEGIN
  IF requested_kind = 'durable_job' AND NOT EXISTS (SELECT 1 FROM bm.durable_jobs j WHERE j.tenant_id = requested_tenant AND j.id::text = requested_key AND j.status = 'quarantined')
     OR requested_kind = 'outbox_delivery' AND NOT EXISTS (SELECT 1 FROM bm.outbox_deliveries d WHERE d.tenant_id = requested_tenant
          AND d.event_id::text || '/' || d.consumer = requested_key AND d.status = 'quarantined') THEN
    RAISE EXCEPTION 'no quarantined job' USING ERRCODE = 'BM404';
  END IF;
  INSERT INTO bm.worker_failure_resolutions (tenant_id, kind, record_key, resolved_by, reason)
  VALUES (requested_tenant, requested_kind, requested_key, requested_by, requested_reason);
  RETURN true;
END $function$;
ALTER FUNCTION bm.worker_failure_resolve(uuid, text, text, text, text) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.worker_failure_resolve(uuid, text, text, text, text) FROM PUBLIC;

INSERT INTO bm.worker_failure_resolutions (tenant_id, kind, record_key, resolved_by, reason)
SELECT j.tenant_id, 'durable_job', j.id::text, 'migration 229', 'before_readiness_rule' FROM bm.durable_jobs j WHERE j.status = 'quarantined'
UNION ALL
SELECT d.tenant_id, 'outbox_delivery', d.event_id::text || '/' || d.consumer, 'migration 229', 'before_readiness_rule' FROM bm.outbox_deliveries d WHERE d.status = 'quarantined';

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
