-- BM-021 R1: shared EBT reads reuse the authoritative assignment-based
-- Operations view decision, locked and rechecked by the existing helper.
-- Mutation live windows, exact-shift checks and personal history are unchanged.
CREATE OR REPLACE FUNCTION bm.ebt_context(session_id uuid,support_id uuid,loc uuid,action text,
  mutation boolean,requested_date date DEFAULT NULL,personal boolean DEFAULT false,check_enabled boolean DEFAULT true)
RETURNS TABLE(tenant_id uuid,actor_id uuid,membership_id uuid,membership_role text,support_grant_id uuid,authority jsonb)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE ctx record; auth jsonb; live jsonb; today date;
BEGIN
  SELECT * INTO ctx FROM bm.resolve_schedule_session(session_id,support_id);
  IF NOT FOUND THEN RAISE EXCEPTION 'EBT unavailable' USING ERRCODE='BM404'; END IF;
  IF ctx.support_grant_id IS NULL AND EXISTS(SELECT 1 FROM bm_auth.platform_administrators a WHERE a.user_id=ctx.actor_id) THEN
    RAISE EXCEPTION 'EBT unavailable' USING ERRCODE='BM404'; END IF;
  IF personal AND NOT mutation THEN
    IF ctx.membership_id IS NULL OR ctx.support_grant_id IS NOT NULL THEN RAISE EXCEPTION 'EBT unavailable' USING ERRCODE='BM404'; END IF;
    PERFORM 1 FROM bm_auth.sessions s WHERE s.id=session_id FOR SHARE;
    PERFORM 1 FROM bm_auth.users u WHERE u.id=ctx.actor_id AND u.status='active' FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'EBT unavailable' USING ERRCODE='BM404'; END IF;
    PERFORM 1 FROM bm.tenant_memberships m WHERE m.tenant_id=ctx.tenant_id AND m.id=ctx.membership_id AND m.status='active' FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'EBT unavailable' USING ERRCODE='BM404'; END IF;
    auth:=bm.resolve_personal_operations_authority(ctx.tenant_id,ctx.actor_id,ctx.membership_id,ctx.membership_role,loc,action,ARRAY['operations.*'],clock_timestamp());
  ELSE
    auth:=bm.lock_timekeeping_replay_authority(session_id,ctx.tenant_id,ctx.actor_id,ctx.membership_id,
      ctx.membership_role,ctx.support_grant_id,loc,action,ARRAY['operations.*'],mutation,clock_timestamp());
  END IF;
  IF NOT COALESCE((auth->>'allowed')::boolean,false) THEN RAISE EXCEPTION 'EBT unavailable' USING ERRCODE='BM404'; END IF;
  IF check_enabled THEN
    PERFORM 1 FROM bm.ebt_settings s WHERE s.tenant_id=ctx.tenant_id AND s.location_id=loc AND s.enabled FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'EBT unavailable' USING ERRCODE='BM404'; END IF;
  END IF;
  IF NOT EXISTS(SELECT 1 FROM bm_auth.sessions s WHERE s.id=session_id AND s.expires_at>clock_timestamp()) OR
    ctx.support_grant_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM bm.support_grants s WHERE s.tenant_id=ctx.tenant_id AND s.id=ctx.support_grant_id
      AND s.starts_at<=clock_timestamp() AND clock_timestamp()<s.ends_at AND s.status='approved') THEN
    RAISE EXCEPTION 'EBT unavailable' USING ERRCODE='BM404';
  END IF;
  IF EXISTS(SELECT 1 FROM bm.permission_grants p WHERE p.tenant_id=ctx.tenant_id AND
      p.id IN(SELECT value::uuid FROM jsonb_array_elements_text(auth->'authorityPath')) AND
      (p.revoked_at IS NOT NULL OR p.starts_at>clock_timestamp() OR p.ends_at<=clock_timestamp())) THEN
    RAISE EXCEPTION 'EBT unavailable' USING ERRCODE='BM404';
  END IF;
  auth:=auth||jsonb_build_object('permission_versions',(SELECT jsonb_agg(jsonb_build_array(p.id,p.version) ORDER BY p.id)
    FROM bm.permission_grants p WHERE p.tenant_id=ctx.tenant_id AND p.id IN(SELECT value::uuid FROM jsonb_array_elements_text(auth->'authorityPath'))));
  IF ctx.support_grant_id IS NULL AND ctx.membership_role='employee' AND NOT personal THEN
    IF mutation THEN
    live:=bm.evaluate_live_subject_fact_at(ctx.tenant_id,ctx.membership_id,loc,action,ARRAY['operations.*'],clock_timestamp());
    IF NOT COALESCE((live->>'allowed')::boolean,false) THEN RAISE EXCEPTION 'EBT unavailable' USING ERRCODE='BM404'; END IF;
    END IF;
    SELECT day.business_date INTO today FROM bm.operations_business_day_for_instant(ctx.tenant_id,loc,clock_timestamp(),false) day;
    IF requested_date IS NOT NULL AND requested_date NOT IN(today,today-1) THEN RAISE EXCEPTION 'EBT unavailable' USING ERRCODE='BM404'; END IF;
    IF mutation THEN auth:=auth||jsonb_build_object('live_authority',live); END IF;
  END IF;
  RETURN QUERY SELECT ctx.tenant_id,ctx.actor_id,ctx.membership_id,ctx.membership_role,ctx.support_grant_id,auth;
END $$;

ALTER FUNCTION bm.ebt_context(uuid,uuid,uuid,text,boolean,date,boolean,boolean) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.ebt_context(uuid,uuid,uuid,text,boolean,date,boolean,boolean) FROM PUBLIC,bm_app,bm_worker;
