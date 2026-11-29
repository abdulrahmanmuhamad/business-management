-- A closed month version is kept before the month can be reopened (post-#227 audit F02, FIN-D; plan W03).
--
--   The worker copies each closed version (migration 194), but reopening did not wait for it. Close, reopen before the
--   worker saved the copy, change something and close again: month_copy_save dropped the pending copy as stale, the
--   worker moved on to version 2, and version 1 was never kept.
--
--   bm.month_version_kept(tenant, location, month) is true when the version that is closed now has a frozen copy for
--   every profile it needs (the owner's full copy and each accountant's view, bm.month_copy_profiles), or when no copy
--   is made for it (it closed before copies began). bm.month_reopen checks it, for every location it would reopen,
--   before recording any reopening; when a copy is missing it refuses the whole request with month_copy_pending
--   (retryable). The Months page says the closed copy is being saved and to try again in a minute.
--   A later accountant gets a copy of that version from the next worker pass; earlier copies are untouched.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE FUNCTION bm.month_version_kept(t uuid, loc uuid, m date) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE reopened integer; last bm.month_reopenings; closed_at timestamptz; started timestamptz; v integer;
BEGIN
  SELECT count(*) INTO reopened FROM bm.month_reopenings x WHERE x.tenant_id = t AND x.location_id = loc AND x.month = m;
  SELECT x.* INTO last FROM bm.month_reopenings x WHERE x.tenant_id = t AND x.location_id = loc AND x.month = m ORDER BY x.opened_at DESC, x.id DESC LIMIT 1;
  closed_at := CASE WHEN reopened = 0 THEN bm.month_closes_at(t, loc, m) ELSE COALESCE(last.closed_at, last.ends_at) END;
  SELECT s.started_at INTO started FROM bm.month_close_settings s WHERE s.tenant_id = t;
  -- The same rule the worker uses: versions that closed before copies began get no copy, so nothing to wait for.
  IF closed_at IS NULL OR started IS NULL OR closed_at < started THEN RETURN true; END IF;
  v := reopened + 1;
  RETURN NOT EXISTS (
    SELECT 1 FROM bm.month_copy_profiles(t, loc) p
     WHERE NOT EXISTS (SELECT 1 FROM bm.month_copies k WHERE k.tenant_id = t AND k.location_id = loc AND k.month = m
                          AND k.version = v AND k.profile = p.profile AND k.status = 'frozen'));
END $function$;
ALTER FUNCTION bm.month_version_kept(uuid, uuid, date) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.month_version_kept(uuid, uuid, date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bm.month_version_kept(uuid, uuid, date) TO bm_app;

DO $patch$
DECLARE body text; anchor text := '    new_id := NULL;
    INSERT INTO bm.month_reopenings (tenant_id, location_id, month, reason, managers_may_fix, opened_by, ends_at)';
BEGIN
  body := pg_get_functiondef('bm.month_reopen(uuid,uuid,date,text,boolean)'::regprocedure);
  IF (length(body) - length(replace(body, anchor, ''))) / length(anchor) <> 1 THEN RAISE EXCEPTION 'Unexpected month_reopen definition'; END IF;
  body := replace(body, anchor, '    -- Post-#227 audit F02: the closed version must be kept before it can be reopened (no reopening is recorded otherwise).
    IF NOT EXISTS (SELECT 1 FROM bm.month_reopenings x WHERE x.tenant_id = c.tenant_id AND x.location_id = l.id AND x.month = m AND x.closed_at IS NULL)
       AND NOT bm.month_version_kept(c.tenant_id, l.id, m) THEN
      RAISE EXCEPTION ''closed copy still being saved'' USING ERRCODE = ''BM409'', CONSTRAINT = ''month_copy_pending'', DETAIL = to_char(m, ''FMMonth YYYY'');
    END IF;
' || anchor);
  EXECUTE body;
  ALTER FUNCTION bm.month_reopen(uuid, uuid, date, text, boolean) OWNER TO bm_queue_executor;
END $patch$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
