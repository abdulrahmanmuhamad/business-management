-- The current-time force policy must also evaluate a manager assignment's last
-- active day at the resumed instant. CURRENT_DATE is transaction-start time.
-- Preserve the legacy eight-argument policy's exact transaction-date semantics.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

DO $patch$
DECLARE body text; anchor text := 'policy_instant timestamp with time zone)';
BEGIN
  body := pg_get_functiondef('bm.schedule_action_authorized(uuid,uuid,uuid,uuid,uuid,text,boolean,boolean,timestamptz)'::regprocedure);
  IF (length(body)-length(replace(body,anchor,'')))/length(anchor) <> 1 OR
     (length(body)-length(replace(body,'CURRENT_DATE','')))/length('CURRENT_DATE') <> 2 THEN
    RAISE EXCEPTION 'Unexpected current schedule policy date definition';
  END IF;
  body := replace(body,anchor,'policy_instant timestamp with time zone, policy_date date)');
  body := replace(body,'CURRENT_DATE','policy_date');
  EXECUTE body;
END $patch$;
ALTER FUNCTION bm.schedule_action_authorized(uuid,uuid,uuid,uuid,uuid,text,boolean,boolean,timestamptz,date)
  OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.schedule_action_authorized(uuid,uuid,uuid,uuid,uuid,text,boolean,boolean,timestamptz,date)
  FROM PUBLIC,bm_app,bm_worker;

CREATE OR REPLACE FUNCTION bm.schedule_action_authorized(
  resolved_tenant_id uuid,resolved_actor_id uuid,resolved_membership_id uuid,
  resolved_support_grant_id uuid,requested_location_id uuid,requested_action text,
  requested_mutation boolean,requested_delegation boolean DEFAULT false
) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT bm.schedule_action_authorized(resolved_tenant_id,resolved_actor_id,resolved_membership_id,
    resolved_support_grant_id,requested_location_id,requested_action,requested_mutation,requested_delegation,
    statement_timestamp(),CURRENT_DATE)
$$;

CREATE OR REPLACE FUNCTION bm.schedule_action_authorized(
  resolved_tenant_id uuid,resolved_actor_id uuid,resolved_membership_id uuid,
  resolved_support_grant_id uuid,requested_location_id uuid,requested_action text,
  requested_mutation boolean,requested_delegation boolean,policy_instant timestamptz
) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT bm.schedule_action_authorized(resolved_tenant_id,resolved_actor_id,resolved_membership_id,
    resolved_support_grant_id,requested_location_id,requested_action,requested_mutation,requested_delegation,
    policy_instant,policy_instant::date)
$$;

DO $patch$
DECLARE body text;
BEGIN
  body := pg_get_functiondef('bm.clock_force_current_authority(uuid,uuid,uuid,uuid,text,uuid)'::regprocedure);
  IF (length(body)-length(replace(body,'CURRENT_DATE','')))/length('CURRENT_DATE') <> 2 THEN
    RAISE EXCEPTION 'Unexpected force-clock manager assignment date definition';
  END IF;
  EXECUTE replace(body,'CURRENT_DATE','clock_timestamp()::date');
END $patch$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
