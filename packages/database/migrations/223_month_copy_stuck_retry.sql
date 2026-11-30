-- A closed-month copy that kept failing is shown and can be tried again (post-#240 audit CP25).
--
-- The worker gives up on a copy after five failed tries (migration 194). The month then stayed closed and could never be
-- reopened (migration 209 waits for the copy), with nothing on the page saying why and no way to try again.
--
--   bm.month_copy_stuck(t, loc, m): the version that is closed now has a copy the worker gave up on.
--   bm.months_overview shows it per month and station (copy_stuck), and reopening says so (month_copy_stuck) instead
--   of "still being saved".
--   bm.month_copy_retry(session, location, month): the owner gives the worker five more tries at that same version and
--   view. Nothing kept is touched; reopening still waits until the copy is frozen.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE FUNCTION bm.month_copy_stuck(t uuid, loc uuid, m date) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT EXISTS (SELECT 1 FROM bm.month_copies k
                  WHERE k.tenant_id = t AND k.location_id = loc AND k.month = m AND k.status = 'building' AND k.attempts >= 5
                    AND k.lease_until <= clock_timestamp()
                    AND k.version = (SELECT count(*) + 1 FROM bm.month_reopenings x WHERE x.tenant_id = t AND x.location_id = loc AND x.month = m))
$function$;
ALTER FUNCTION bm.month_copy_stuck(uuid, uuid, date) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.month_copy_stuck(uuid, uuid, date) FROM PUBLIC;

CREATE FUNCTION bm.month_copy_retry(requested_session_id uuid, requested_location_id uuid, requested_month date) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE c record; v integer; n integer;
BEGIN
  SELECT * INTO c FROM bm.month_owner_context(requested_session_id, false);
  IF NOT FOUND THEN RAISE EXCEPTION 'months are unavailable' USING ERRCODE = 'BM403'; END IF;
  PERFORM set_config('app.tenant_id', c.tenant_id::text, true);
  IF NOT EXISTS (SELECT 1 FROM bm.locations l WHERE l.tenant_id = c.tenant_id AND l.id = requested_location_id) THEN
    RAISE EXCEPTION 'station not found' USING ERRCODE = 'BM404';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('month-copy:' || requested_location_id::text || ':' || requested_month::text, 0));
  SELECT count(*) + 1 INTO v FROM bm.month_reopenings x WHERE x.tenant_id = c.tenant_id AND x.location_id = requested_location_id AND x.month = requested_month;
  UPDATE bm.month_copies k SET attempts = 0, lease_token = NULL, lease_until = clock_timestamp() - interval '1 second'
   WHERE k.tenant_id = c.tenant_id AND k.location_id = requested_location_id AND k.month = requested_month AND k.version = v
     AND k.status = 'building' AND k.attempts >= 5 AND k.lease_until <= clock_timestamp();
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n > 0 THEN
    INSERT INTO bm.audit_events (tenant_id, id, actor_id, actor_kind, action, record_type, record_id, record_version, details)
    VALUES (c.tenant_id, gen_random_uuid(), c.actor_id, 'user', 'month.copy_retried', 'location', requested_location_id, v,
            jsonb_build_object('month', requested_month, 'version', v, 'views', n));
  END IF;
  RETURN jsonb_build_object('retried', n, 'version', v);
END $function$;
ALTER FUNCTION bm.month_copy_retry(uuid, uuid, date) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.month_copy_retry(uuid, uuid, date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bm.month_copy_retry(uuid, uuid, date) TO bm_app;

DO $patch$
DECLARE body text; anchor text := '      RAISE EXCEPTION ''closed copy still being saved''';
BEGIN
  body := pg_get_functiondef('bm.month_reopen(uuid,uuid,date,text,boolean)'::regprocedure);
  IF (length(body) - length(replace(body, anchor, ''))) / length(anchor) <> 1 THEN RAISE EXCEPTION 'Unexpected month_reopen definition'; END IF;
  body := replace(body, anchor, '      IF bm.month_copy_stuck(c.tenant_id, l.id, m) THEN
        RAISE EXCEPTION ''closed copy could not be saved'' USING ERRCODE = ''BM409'', CONSTRAINT = ''month_copy_stuck'', DETAIL = to_char(m, ''FMMonth YYYY'');
      END IF;
' || anchor);
  EXECUTE body;
  ALTER FUNCTION bm.month_reopen(uuid, uuid, date, text, boolean) OWNER TO bm_queue_executor;

  anchor := '''closed'', bm.month_is_closed(c.tenant_id, l.id, m.month),';
  body := pg_get_functiondef('bm.months_overview(uuid)'::regprocedure);
  IF (length(body) - length(replace(body, anchor, ''))) / length(anchor) <> 1 THEN RAISE EXCEPTION 'Unexpected months_overview definition'; END IF;
  body := replace(body, anchor, anchor || ' ''copy_stuck'', bm.month_copy_stuck(c.tenant_id, l.id, m.month),');
  EXECUTE body;
  ALTER FUNCTION bm.months_overview(uuid) OWNER TO bm_queue_executor;
END $patch$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
