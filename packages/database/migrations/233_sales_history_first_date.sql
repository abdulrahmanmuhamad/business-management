-- The Years chart starts at the earliest uploaded history the person may read (post-#252 audit CP12).
--
-- The past-sales upload accepts dates before 2000, but the Years chart read history from 1 January 2000, so an accepted
-- 1999 row never showed. bm.sales_history_first(session, location) gives the first day of active uploaded history at
-- that station, under the same check as reading it (bm.sh_ctx), or null when there is none. The chart reads from there,
-- in windows the read accepts.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE FUNCTION bm.sales_history_first(session_id uuid, loc uuid) RETURNS date
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; first_day date;
BEGIN
  SELECT * INTO ctx FROM bm.sh_ctx(session_id, loc, false);
  SELECT min(h.period_start) INTO first_day
    FROM bm.sales_history h JOIN bm.sales_history_uploads u ON u.tenant_id = h.tenant_id AND u.id = h.upload_id
   WHERE h.tenant_id = ctx.tenant_id AND h.location_id = loc AND u.status = 'active';
  RETURN first_day;
END $function$;
ALTER FUNCTION bm.sales_history_first(uuid, uuid) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.sales_history_first(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bm.sales_history_first(uuid, uuid) TO bm_app;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
