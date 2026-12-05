-- FX-08 (UX-03): location setup readiness derived from what is actually saved, never from an editable flag.
--
-- bm.location_setup_readiness(sid, location_ids): for at most 50 locations of the session's business, a versioned
-- projection (version 1) of the required setup checks, evaluated now:
--   legal_identity   the location belongs to a legal entity (always required)
--   calendar         a valid time zone and business-day cutoff (always required)
--   pnc_safe         gas stations only: exactly one active PNC safe (zero = missing, several = ambiguous; P1-11/D-41)
--   pnc_site_name    gas stations only: the printed Site Name that maps PNC receipts to this safe (D-43)
--   staff            at least one person with an active assignment at the location
--   pay_schedule     only when people are assigned: a location pay schedule (frequency) is set
--   pay_rates        only when people are assigned: every active assignment has an hourly rate (an AGGREGATE count only)
-- Optional modules (EBT, Lottery, Fuel tanks) and restaurants' absence of gas-only setup never block. Status: Draft
-- (nothing set up yet: no staff and, for a gas station, no PNC safe or Site Name), Setup needed, or Ready (every required
-- check passed). "Unavailable" is the caller's answer when this read fails; missing data is never read as complete.
-- Scope: owners and partners get every check; a manager of that location gets every check except the private pay
-- checks, which come back "redacted" (no counts, no names, no rates). Anyone else, and other businesses' locations,
-- are skipped without disclosure. This is setup readiness only: it says nothing about today's tasks or service health.
-- Grants: EXECUTE to bm_app; owner bm_queue_executor; read-only. Bounded: one pass per requested location over indexed
-- (tenant_id, location_id) lookups. Upgrade: additive; nothing is backfilled.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE FUNCTION bm.location_setup_readiness(sid uuid, location_ids uuid[]) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE a record; loc record; items jsonb := '[]'::jsonb; checks jsonb; manager_view boolean; owner_view boolean;
  safes integer; site text; staffed integer; frequency text; unrated integer; draft boolean; required_missing boolean; tz_ok boolean;
BEGIN
  IF location_ids IS NULL OR cardinality(location_ids) > 50 THEN RAISE EXCEPTION 'Too many locations' USING ERRCODE = 'BM422'; END IF;
  SELECT * INTO a FROM bm.draft_actor(sid);
  owner_view := a.role IN ('primary_owner', 'partner');
  FOR loc IN SELECT l.* FROM bm.locations l WHERE l.tenant_id = a.tenant_id AND l.id = ANY (location_ids) ORDER BY l.name, l.id LOOP
    manager_view := NOT owner_view AND a.role = 'manager' AND EXISTS (
      SELECT 1 FROM bm.employee_location_assignments x WHERE x.tenant_id = a.tenant_id AND x.employee_membership_id = a.membership_id
         AND x.location_id = loc.id AND x.status = 'active' AND x.location_role = 'manager'
         AND x.active_from <= (clock_timestamp() AT TIME ZONE loc.timezone)::date
         AND (x.active_until IS NULL OR x.active_until >= (clock_timestamp() AT TIME ZONE loc.timezone)::date));
    CONTINUE WHEN NOT owner_view AND NOT manager_view;
    tz_ok := EXISTS (SELECT 1 FROM pg_timezone_names z WHERE z.name = loc.timezone) AND loc.business_day_cutoff IS NOT NULL;
    checks := jsonb_build_array(
      jsonb_build_object('code', 'legal_identity', 'state', CASE WHEN loc.legal_entity_id IS NOT NULL THEN 'ok' ELSE 'missing' END, 'required', true),
      jsonb_build_object('code', 'calendar', 'state', CASE WHEN tz_ok THEN 'ok' ELSE 'missing' END, 'required', true));
    draft := true;
    IF loc.location_type = 'gas_station' THEN
      SELECT count(*) INTO safes FROM bm.pnc_machines m WHERE m.tenant_id = a.tenant_id AND m.location_id = loc.id
         AND m.active_from <= clock_timestamp() AND (m.active_until IS NULL OR m.active_until > clock_timestamp());
      SELECT NULLIF(btrim(s.site_name), '') INTO site FROM bm.pnc_site_settings s WHERE s.tenant_id = a.tenant_id AND s.location_id = loc.id;
      checks := checks || jsonb_build_array(
        jsonb_build_object('code', 'pnc_safe', 'state', CASE WHEN safes = 1 THEN 'ok' WHEN safes = 0 THEN 'missing' ELSE 'ambiguous' END, 'required', true),
        jsonb_build_object('code', 'pnc_site_name', 'state', CASE WHEN site IS NOT NULL THEN 'ok' ELSE 'missing' END, 'required', true));
      draft := draft AND safes = 0 AND site IS NULL;
    END IF;
    SELECT count(*) INTO staffed FROM bm.employee_location_assignments x WHERE x.tenant_id = a.tenant_id AND x.location_id = loc.id AND x.status = 'active'
       AND (x.active_until IS NULL OR x.active_until >= (clock_timestamp() AT TIME ZONE loc.timezone)::date);
    checks := checks || jsonb_build_array(jsonb_build_object('code', 'staff', 'state', CASE WHEN staffed > 0 THEN 'ok' ELSE 'missing' END, 'required', true));
    draft := draft AND staffed = 0;
    IF staffed > 0 THEN
      IF owner_view THEN
        SELECT p.default_frequency INTO frequency FROM bm.location_pay_settings p WHERE p.tenant_id = a.tenant_id AND p.location_id = loc.id;
        SELECT count(*) INTO unrated FROM bm.employee_location_assignments x WHERE x.tenant_id = a.tenant_id AND x.location_id = loc.id AND x.status = 'active'
           AND (x.active_until IS NULL OR x.active_until >= (clock_timestamp() AT TIME ZONE loc.timezone)::date)
           AND NOT EXISTS (SELECT 1 FROM bm.pay_rates r WHERE r.tenant_id = x.tenant_id AND r.employee_location_assignment_id = x.id
                             AND r.effective_from <= (clock_timestamp() AT TIME ZONE loc.timezone)::date);
        checks := checks || jsonb_build_array(
          jsonb_build_object('code', 'pay_schedule', 'state', CASE WHEN frequency IS NOT NULL THEN 'ok' ELSE 'missing' END, 'required', true),
          jsonb_build_object('code', 'pay_rates', 'state', CASE WHEN unrated = 0 THEN 'ok' ELSE 'missing' END, 'required', true, 'count', unrated));
      ELSE
        checks := checks || jsonb_build_array(
          jsonb_build_object('code', 'pay_schedule', 'state', 'redacted', 'required', true),
          jsonb_build_object('code', 'pay_rates', 'state', 'redacted', 'required', true));
      END IF;
    END IF;
    SELECT bool_or(c->>'state' IN ('missing', 'ambiguous') AND (c->>'required')::boolean) INTO required_missing FROM jsonb_array_elements(checks) c;
    items := items || jsonb_build_array(jsonb_build_object('location_id', loc.id, 'location_type', loc.location_type, 'version', 1,
      'evaluated_at', clock_timestamp(),
      'status', CASE WHEN draft THEN 'draft' WHEN COALESCE(required_missing, false) THEN 'setup_needed' ELSE 'ready' END,
      'checks', checks));
  END LOOP;
  RETURN jsonb_build_object('items', items);
END $function$;
ALTER FUNCTION bm.location_setup_readiness(uuid, uuid[]) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.location_setup_readiness(uuid, uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bm.location_setup_readiness(uuid, uuid[]) TO bm_app;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
