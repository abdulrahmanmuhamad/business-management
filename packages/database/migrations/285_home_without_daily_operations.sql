-- The home page of a manager without Daily operations (owner, 25 Dec 2026).
--
-- The home page starts by reading the store's name, type, time zone and business date. That read borrowed the rule of
-- EBT and past sales (bm.sh_ctx), which needs Daily operations. When the owner switched Daily operations off for a
-- manager, the first read was refused and the whole page said "The overview is unavailable right now", although each
-- part of the page already checks its own access and is left out by itself.
--
-- Now the first read asks only what it needs: an owner or partner, or a manager who runs this store today and has
-- at least one of the areas this page shows: Daily operations, Schedules or Pay. With none of them there is nothing to
-- show, so the read is refused as before and the page says that. It returns the same facts as before, which the store picker already shows to these people. Every number on the page keeps its
-- own check.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE OR REPLACE FUNCTION bm.landing_location_info(session_id uuid, loc uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE s record; l record; d date;
BEGIN
  SELECT * INTO s FROM bm.cash_session(session_id);
  SELECT x.name, x.location_type AS type, x.timezone INTO l FROM bm.locations x WHERE x.tenant_id = s.tenant_id AND x.id = loc;
  IF NOT FOUND OR NOT (s.role IN ('primary_owner', 'partner') OR (bm.manager_runs_store(s.tenant_id, s.membership_id, loc, NULL)
       AND EXISTS (SELECT 1 FROM bm.permission_grants g WHERE g.tenant_id = s.tenant_id AND g.membership_id = s.membership_id
         AND (g.location_id = loc OR g.location_id IS NULL) AND 'view' = ANY (g.actions) AND g.revoked_at IS NULL
         AND bm.manager_area_of(g.feature) IN ('operations', 'schedules', 'pay')
         AND g.starts_at <= statement_timestamp() AND (g.ends_at IS NULL OR g.ends_at > statement_timestamp())))) THEN
    RAISE EXCEPTION 'Overview unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'landing_location';
  END IF;
  SELECT day.business_date INTO d FROM bm.operations_business_day_for_instant(s.tenant_id, loc, clock_timestamp(), false) day;
  RETURN jsonb_build_object('location_id', loc, 'name', l.name, 'type', l.type, 'timezone', l.timezone, 'today', d, 'owner', s.role IN ('primary_owner', 'partner'));
END $function$;
ALTER FUNCTION bm.landing_location_info(uuid, uuid) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.landing_location_info(uuid, uuid) FROM PUBLIC, bm_worker;
GRANT EXECUTE ON FUNCTION bm.landing_location_info(uuid, uuid) TO bm_app;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
