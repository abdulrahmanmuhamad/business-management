-- BM-027A reporting-only projection guard. Preserve 001-087 and source-module
-- policies; require the explicit approved public Payroll field for reports.
CREATE OR REPLACE FUNCTION bm.reporting_context(sid uuid,gid uuid,loc uuid,exporting boolean DEFAULT false) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
#variable_conflict use_variable
DECLARE c record; report_ok boolean; sales_ok boolean; pay_ok boolean; auth jsonb;
BEGIN
 IF current_setting('role',true)='bm_worker' THEN
  PERFORM bm.queue_worker_principal();
  SELECT s.selected_tenant_id tenant_id,s.user_id actor_id,m.id membership_id,m.role membership_role,s.selected_support_grant_id support_grant_id INTO c
   FROM bm_auth.sessions s JOIN bm_auth.users u ON u.id=s.user_id AND u.status='active'
   LEFT JOIN bm.tenant_memberships m ON m.tenant_id=s.selected_tenant_id AND m.user_id=s.user_id AND m.status='active'
   WHERE s.id=sid AND s.auth_method IN('email_otp','passkey') AND s.authenticated_at<=clock_timestamp() AND s.expires_at>clock_timestamp()
   AND s.selected_tenant_id IS NOT NULL AND s.selected_support_grant_id IS NOT DISTINCT FROM gid FOR SHARE OF s,u;
  IF NOT FOUND OR c.support_grant_id IS NULL AND c.membership_id IS NULL THEN RAISE EXCEPTION 'Report unavailable' USING ERRCODE='BM404'; END IF;
  IF gid IS NULL AND EXISTS(SELECT 1 FROM bm_auth.platform_administrators a WHERE a.user_id=c.actor_id) THEN RAISE EXCEPTION 'Report unavailable' USING ERRCODE='BM404'; END IF;
  auth:=bm.pnc_lock_capture_authority(c.tenant_id,c.actor_id,c.membership_id,c.membership_role,gid,loc,'view',ARRAY['operations.*'],false,clock_timestamp());
  IF NOT COALESCE((auth->>'allowed')::boolean,false) THEN RAISE EXCEPTION 'Report unavailable' USING ERRCODE='BM404'; END IF;
 ELSE
  SELECT * INTO c FROM bm.ebt_context(sid,gid,loc,'view',false,NULL,false,false);
 END IF;
 IF c.membership_role='employee' THEN RAISE EXCEPTION 'Report unavailable' USING ERRCODE='BM404'; END IF;
 -- Serialize field/report permission loss with publication. The Operations
 -- helper already locks its authority graph; these are separate features.
 PERFORM 1 FROM bm.permission_grants p WHERE p.tenant_id=c.tenant_id AND p.feature IN('financial_reports','sales_categories','payroll') ORDER BY p.id FOR SHARE;
 IF gid IS NOT NULL THEN
  SELECT EXISTS(SELECT 1 FROM bm.support_grants s WHERE s.tenant_id=c.tenant_id AND s.id=gid
   AND s.status='approved' AND s.starts_at<=clock_timestamp() AND clock_timestamp()<s.ends_at
   AND 'reports'=ANY(s.record_types) AND 'view'=ANY(s.public_actions)
   AND (NOT exporting OR 'export'=ANY(s.public_actions))
   AND 'reports.*'=ANY(s.public_fields)) INTO report_ok;
  sales_ok:=false; -- Current support contract has no sales_categories scope.
 ELSE
  report_ok:=bm.reporting_feature_allowed(c.tenant_id,c.membership_id,loc,'financial_reports',CASE WHEN exporting THEN 'export' ELSE 'view' END,ARRAY['reports.*']);
  sales_ok:=bm.reporting_feature_allowed(c.tenant_id,c.membership_id,loc,'sales_categories','view',ARRAY['operations.*']);
 END IF;
 IF NOT report_ok THEN RAISE EXCEPTION 'Report unavailable' USING ERRCODE='BM404'; END IF;
 pay_ok:=bm.payout_payroll_private_authorized(c.tenant_id,c.actor_id,c.membership_id,c.membership_role,gid,loc);
 IF gid IS NULL THEN pay_ok:=pay_ok AND bm.reporting_feature_allowed(c.tenant_id,c.membership_id,loc,'payroll','view',ARRAY['payroll.*']);
 ELSE
  -- Public support star is a literal label, never an all-field wildcard.
  pay_ok:=pay_ok AND EXISTS(SELECT 1 FROM bm.support_grants s WHERE s.tenant_id=c.tenant_id AND s.id=gid AND 'payroll.*'=ANY(s.public_fields));
 END IF;
 RETURN jsonb_build_object('tenant_id',c.tenant_id,'actor_id',c.actor_id,'payroll',pay_ok,'sales',sales_ok);
END $$;


ALTER FUNCTION bm.reporting_context(uuid,uuid,uuid,boolean) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.reporting_context(uuid,uuid,uuid,boolean) FROM PUBLIC,bm_app,bm_worker;
