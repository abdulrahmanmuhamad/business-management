-- OP-04 (UX-07, SA-04): honest technical health for the platform operator.
--
-- bm.platform_health(sid): for an active platform administrator with a fresh first-factor session only
-- (bm.platform_operator_check, migration 234). Technical counts and ages, never job payloads, tenant names or business
-- data:
--   jobs.unresolved          per consumer, quarantined jobs/deliveries not resolved (bm.worker_unresolved_failures, the
--                            same durable rule worker readiness uses: one later success of another job never clears it)
--   jobs.waiting             pending or retryable durable jobs already due, and the age of the oldest one
--   jobs.running             claimed jobs whose lease has not expired; jobs.stale_leases those whose lease has expired
--   outbox.waiting           pending or retryable deliveries already due, and the age of the oldest one
-- The caller turns these into healthy / degraded; configuration and backup facts come from the web process itself.
-- Grants: EXECUTE to bm_app; owner bm_queue_executor; read-only; bounded aggregates on the status columns.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE FUNCTION bm.platform_health(sid uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE jobs jsonb; outbox jsonb;
BEGIN
  PERFORM bm.platform_operator_check(sid);
  SELECT jsonb_build_object(
      'unresolved', bm.worker_unresolved_failures(),
      'waiting', count(*) FILTER (WHERE j.status IN ('pending','retryable') AND j.available_at <= clock_timestamp()),
      'oldest_waiting_seconds', COALESCE(floor(extract(epoch FROM clock_timestamp() - min(j.available_at) FILTER (WHERE j.status IN ('pending','retryable') AND j.available_at <= clock_timestamp())))::bigint, 0),
      'running', count(*) FILTER (WHERE j.status = 'running' AND j.lease_expires_at > clock_timestamp()),
      'stale_leases', count(*) FILTER (WHERE j.status = 'running' AND j.lease_expires_at <= clock_timestamp()))
    INTO jobs
    FROM bm.durable_jobs j WHERE j.status IN ('pending','retryable','running');
  SELECT jsonb_build_object(
      'waiting', count(*) FILTER (WHERE d.status IN ('pending','retryable') AND d.available_at <= clock_timestamp()),
      'oldest_waiting_seconds', COALESCE(floor(extract(epoch FROM clock_timestamp() - min(d.available_at) FILTER (WHERE d.status IN ('pending','retryable') AND d.available_at <= clock_timestamp())))::bigint, 0))
    INTO outbox
    FROM bm.outbox_deliveries d WHERE d.status IN ('pending','retryable');
  RETURN jsonb_build_object('database', 'available', 'jobs', jobs, 'outbox', outbox, 'evaluated_at', clock_timestamp());
END $function$;
ALTER FUNCTION bm.platform_health(uuid) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.platform_health(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bm.platform_health(uuid) TO bm_app;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
