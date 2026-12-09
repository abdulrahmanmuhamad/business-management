-- A force-clock request can wait behind another clock writer. Its acting
-- principal and schedule permission must still be current after that wait and
-- through the save, including session/permission expiry during later waits.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;
GRANT UPDATE(id) ON bm_auth.users,bm_auth.sessions TO bm_queue_executor;

-- Share the canonical schedule policy, with an explicit instant for this
-- command's fresh checks. Existing callers keep their original statement-time
-- behavior through the unchanged signature below.
DO $patch$
DECLARE body text; anchor text := 'requested_delegation boolean DEFAULT false)';
BEGIN
  body := pg_get_functiondef('bm.schedule_action_authorized(uuid,uuid,uuid,uuid,uuid,text,boolean,boolean)'::regprocedure);
  IF (length(body)-length(replace(body,anchor,'')))/length(anchor) <> 1 OR
     position('statement_timestamp()' IN body)=0 THEN
    RAISE EXCEPTION 'Unexpected canonical schedule authority definition';
  END IF;
  body := replace(body,anchor,'requested_delegation boolean, policy_instant timestamp with time zone)');
  body := replace(body,'statement_timestamp()','policy_instant');
  EXECUTE body;
END $patch$;
ALTER FUNCTION bm.schedule_action_authorized(uuid,uuid,uuid,uuid,uuid,text,boolean,boolean,timestamptz)
  OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.schedule_action_authorized(uuid,uuid,uuid,uuid,uuid,text,boolean,boolean,timestamptz)
  FROM PUBLIC,bm_app,bm_worker;

CREATE OR REPLACE FUNCTION bm.schedule_action_authorized(
  resolved_tenant_id uuid,resolved_actor_id uuid,resolved_membership_id uuid,
  resolved_support_grant_id uuid,requested_location_id uuid,requested_action text,
  requested_mutation boolean,requested_delegation boolean DEFAULT false
) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT bm.schedule_action_authorized(resolved_tenant_id,resolved_actor_id,resolved_membership_id,
    resolved_support_grant_id,requested_location_id,requested_action,requested_mutation,requested_delegation,statement_timestamp())
$$;

CREATE FUNCTION bm.clock_force_current_authority(sid uuid,t uuid,actor uuid,member uuid,member_role text,loc uuid)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE live_role text; members uuid[];
BEGIN
  -- The caller has already locked the exact clock. Acquire principal/policy
  -- locks in the existing timekeeping order; every check uses a fresh snapshot.
  PERFORM s.id FROM bm_auth.sessions s WHERE s.id=sid AND s.user_id=actor
    AND s.selected_tenant_id=t AND s.selected_support_grant_id IS NULL
    AND s.auth_method IN ('email_otp','passkey') AND s.authenticated_at<=clock_timestamp()
    AND s.expires_at>clock_timestamp() FOR SHARE;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM u.id FROM bm_auth.users u WHERE u.id=actor AND u.status='active' FOR SHARE;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM l.id FROM bm.locations l WHERE l.tenant_id=t AND l.id=loc FOR SHARE;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT m.role INTO live_role FROM bm.tenant_memberships m WHERE m.tenant_id=t AND m.id=member
    AND m.user_id=actor AND m.status='active' FOR SHARE;
  IF NOT FOUND OR live_role IS DISTINCT FROM member_role OR live_role NOT IN ('primary_owner','partner','manager') THEN
    RETURN false;
  END IF;

  -- Bound locks to this membership's possible schedule-delegation ancestors,
  -- rather than locking unrelated people or customers. UNION terminates cycles.
  WITH RECURSIVE ancestors(id) AS (
    SELECT member
    UNION
    SELECT g.granted_by_membership_id FROM bm.permission_grants g JOIN ancestors a ON a.id=g.membership_id
      WHERE g.tenant_id=t AND g.feature='schedules' AND g.revoked_at IS NULL
        AND (g.location_id IS NULL OR g.location_id=loc) AND g.granted_by_membership_id IS NOT NULL
  ) SELECT array_agg(id ORDER BY id) INTO members FROM ancestors;
  PERFORM m.id FROM bm.tenant_memberships m WHERE m.tenant_id=t AND m.id=ANY(members) ORDER BY m.id FOR SHARE;
  PERFORM g.id FROM bm.permission_grants g WHERE g.tenant_id=t AND g.membership_id=ANY(members)
    AND g.feature='schedules' AND g.revoked_at IS NULL AND (g.location_id IS NULL OR g.location_id=loc)
    ORDER BY g.id FOR SHARE;
  IF live_role='manager' THEN
    PERFORM a.id FROM bm.employee_location_assignments a WHERE a.tenant_id=t AND a.location_id=loc
      AND a.employee_membership_id=member AND a.location_role='manager' AND a.status='active'
      AND a.active_from<=CURRENT_DATE AND (a.active_until IS NULL OR a.active_until>=CURRENT_DATE)
      ORDER BY a.id FOR SHARE;
    IF NOT FOUND THEN RETURN false; END IF;
  END IF;

  -- Expiry is time-based, so row locks alone cannot keep it valid. Repeat the
  -- session deadline after every potentially blocking authority lock.
  PERFORM s.id FROM bm_auth.sessions s WHERE s.id=sid AND s.user_id=actor
    AND s.authenticated_at<=clock_timestamp() AND s.expires_at>clock_timestamp();
  IF NOT FOUND THEN RETURN false; END IF;
  RETURN bm.schedule_action_authorized(t,actor,member,NULL,loc,'view',false,false,clock_timestamp());
END $$;
ALTER FUNCTION bm.clock_force_current_authority(uuid,uuid,uuid,uuid,text,uuid) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.clock_force_current_authority(uuid,uuid,uuid,uuid,text,uuid) FROM PUBLIC,bm_app,bm_worker;

DO $patch$
DECLARE body text; spec text[];
  specs text[][] := ARRAY[
    ARRAY[$anchor$  IF c.membership_id = context.membership_id THEN$anchor$,$replacement$  IF NOT bm.clock_force_current_authority(requested_session_id,context.tenant_id,context.actor_id,
    context.membership_id,context.membership_role,requested_location_id) THEN
    RAISE EXCEPTION 'not authorized' USING ERRCODE='42501';
  END IF;
  IF c.membership_id = context.membership_id THEN$replacement$],
    ARRAY[$anchor$  RETURN jsonb_build_object('status', 'stopped');$anchor$,$replacement$  IF NOT bm.clock_force_current_authority(requested_session_id,context.tenant_id,context.actor_id,
    context.membership_id,context.membership_role,requested_location_id) THEN
    RAISE EXCEPTION 'not authorized' USING ERRCODE='42501';
  END IF;
  RETURN jsonb_build_object('status', 'stopped');$replacement$]
  ];
BEGIN
  body := pg_get_functiondef('bm.work_clock_force(uuid,uuid,uuid,timestamptz,text)'::regprocedure);
  FOREACH spec SLICE 1 IN ARRAY specs LOOP
    IF (length(body)-length(replace(body,spec[1],'')))/length(spec[1]) <> 1 THEN
      RAISE EXCEPTION 'Unexpected force-clock authority anchor';
    END IF;
    body := replace(body,spec[1],spec[2]);
  END LOOP;
  EXECUTE body;
END $patch$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
