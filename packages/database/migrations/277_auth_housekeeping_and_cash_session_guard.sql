-- Security and performance review, 20 Dec 2026 (low-risk findings L3 and L9).
--
-- L3: nothing removed expired sign-in rows. bm_auth.sessions, bm_auth.verifications and bm_auth.rate_limits grew
-- forever, and every sign-out scanned bm.notification_subscriptions because its session_id foreign key had no index.
-- bm.auth_housekeeping() is called by the worker (about once an hour) and removes, a bounded batch at a time:
--   * sessions that expired more than 7 days ago. A push subscription that pointed at one keeps its row and is
--     detached (ON DELETE SET NULL + migration 081), exactly as after a sign-out; push already needed a live session;
--   * one-time-code and other verification rows that expired more than 1 day ago;
--   * rate-limit counters untouched for more than 1 day (the longest window in use is 5 minutes).
-- D-42 is unchanged: queued PNC captures never depended on the originating session row existing.
--
-- L9: bm.cash_session() now has the same runtime-role guard as bm.resolve_schedule_session() and the other
-- session resolvers: only the web application role (SET LOCAL ROLE bm_app) may resolve a business session.
-- Grants already limited it to bm_app; this is defence in depth, with no behaviour change for the web app.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE INDEX IF NOT EXISTS notification_subscriptions_session_id_idx
  ON bm.notification_subscriptions (session_id);

GRANT SELECT, DELETE ON bm_auth.verifications, bm_auth.rate_limits TO bm_queue_executor;

CREATE FUNCTION bm.auth_housekeeping(batch_limit integer DEFAULT 500) RETURNS jsonb
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $housekeeping$
DECLARE
  removed_sessions integer := 0;
  removed_verifications integer := 0;
  removed_rate_limits integer := 0;
  cutoff_milliseconds bigint := (extract(epoch FROM statement_timestamp() - interval '1 day') * 1000)::bigint;
BEGIN
  IF batch_limit IS NULL OR batch_limit < 1 OR batch_limit > 5000 THEN
    RAISE EXCEPTION 'invalid housekeeping batch' USING ERRCODE = 'BM422';
  END IF;

  WITH doomed AS (
    SELECT s.id FROM bm_auth.sessions AS s
     WHERE s.expires_at < statement_timestamp() - interval '7 days'
     ORDER BY s.expires_at
     LIMIT batch_limit
  )
  DELETE FROM bm_auth.sessions AS s USING doomed WHERE s.id = doomed.id;
  GET DIAGNOSTICS removed_sessions = ROW_COUNT;

  WITH doomed AS (
    SELECT v.id FROM bm_auth.verifications AS v
     WHERE v.expires_at < statement_timestamp() - interval '1 day'
     ORDER BY v.expires_at
     LIMIT batch_limit
  )
  DELETE FROM bm_auth.verifications AS v USING doomed WHERE v.id = doomed.id;
  GET DIAGNOSTICS removed_verifications = ROW_COUNT;

  WITH doomed AS (
    SELECT r.id FROM bm_auth.rate_limits AS r
     WHERE r.last_request < cutoff_milliseconds
     ORDER BY r.last_request
     LIMIT batch_limit
  )
  DELETE FROM bm_auth.rate_limits AS r USING doomed WHERE r.id = doomed.id;
  GET DIAGNOSTICS removed_rate_limits = ROW_COUNT;

  RETURN jsonb_build_object(
    'status', CASE WHEN removed_sessions + removed_verifications + removed_rate_limits = 0 THEN 'idle' ELSE 'processed' END,
    'sessions', removed_sessions,
    'verifications', removed_verifications,
    'rate_limits', removed_rate_limits,
    'more', removed_sessions = batch_limit OR removed_verifications = batch_limit OR removed_rate_limits = batch_limit
  );
END
$housekeeping$;

ALTER FUNCTION bm.auth_housekeeping(integer) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.auth_housekeeping(integer) FROM PUBLIC, bm_app;
GRANT EXECUTE ON FUNCTION bm.auth_housekeeping(integer) TO bm_worker;

-- L9: the body of migration 149 unchanged, plus the runtime-role guard the other session resolvers use.
CREATE OR REPLACE FUNCTION bm.cash_session(session_id uuid)
 RETURNS TABLE(tenant_id uuid, actor_id uuid, membership_id uuid, role text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE c record;
BEGIN
  IF current_setting('role', true) IS DISTINCT FROM 'bm_app' OR NOT pg_has_role(session_user, 'bm_app', 'MEMBER')
     OR pg_has_role(session_user, 'bm_worker', 'MEMBER') OR pg_has_role(session_user, 'bm_queue_executor', 'MEMBER') THEN
    RAISE EXCEPTION 'Cash unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'cash_access';
  END IF;
  SELECT s.selected_tenant_id AS t, s.user_id AS a, m.id AS m, m.role AS r INTO c
    FROM bm_auth.sessions s
    JOIN bm_auth.users u ON u.id = s.user_id AND u.status = 'active'
    JOIN bm.tenant_memberships m ON m.tenant_id = s.selected_tenant_id AND m.user_id = s.user_id AND m.status = 'active'
   WHERE s.id = session_id AND s.selected_support_grant_id IS NULL AND s.selected_tenant_id IS NOT NULL
     AND s.authenticated_at <= statement_timestamp() AND statement_timestamp() < s.expires_at;
  IF NOT FOUND THEN RAISE EXCEPTION 'Cash unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'cash_access'; END IF;
  PERFORM set_config('app.tenant_id', c.t::text, true);
  RETURN QUERY SELECT c.t, c.a, c.m, c.r::text;
END $function$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
