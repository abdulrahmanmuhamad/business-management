-- BM-025A. Approved migrations 001-076 remain immutable.
-- Fixed-purpose projections reuse module authority and calculation capabilities.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE INDEX pnc_windows_dashboard_date ON bm.pnc_windows(tenant_id,location_id,local_start_date,id);

CREATE TABLE bm.location_settings_revisions (
 tenant_id uuid NOT NULL, location_id uuid NOT NULL, version integer NOT NULL,
 actor_id uuid NOT NULL REFERENCES bm_auth.users(id), support_grant_id uuid,
 snapshot jsonb NOT NULL, recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id,location_id,version),
 FOREIGN KEY(tenant_id,location_id) REFERENCES bm.locations(tenant_id,id)
);
ALTER TABLE bm.location_settings_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE bm.location_settings_revisions FORCE ROW LEVEL SECURITY;
CREATE POLICY executor ON bm.location_settings_revisions TO bm_queue_executor USING(true) WITH CHECK(true);
REVOKE ALL ON bm.location_settings_revisions FROM PUBLIC,bm_app,bm_worker;
GRANT SELECT,INSERT ON bm.location_settings_revisions TO bm_queue_executor;
CREATE TRIGGER immutable BEFORE UPDATE OR DELETE ON bm.location_settings_revisions
 FOR EACH ROW EXECUTE FUNCTION bm.reject_immutable_change();
GRANT UPDATE ON bm.locations TO bm_queue_executor;

-- All core settings are one closed projection. A caller needs the explicit
-- locations.settings field; view does not confer manage_settings authority.
CREATE FUNCTION bm.location_settings_context(sid uuid,gid uuid,loc uuid,mutation boolean)
RETURNS TABLE(tenant_id uuid,actor_id uuid,support_grant_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE ctx record; allowed boolean:=false; required_action text:=CASE WHEN mutation THEN 'manage_settings' ELSE 'view' END;
BEGIN
 SELECT * INTO ctx FROM bm.resolve_schedule_session(sid,gid);
 IF NOT FOUND OR ctx.membership_role='employee' THEN RAISE EXCEPTION 'Settings unavailable' USING ERRCODE='BM404'; END IF;
 PERFORM 1 FROM bm_auth.sessions s WHERE s.id=sid AND s.expires_at>clock_timestamp() FOR SHARE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Settings unavailable' USING ERRCODE='BM404'; END IF;
 PERFORM 1 FROM bm_auth.users u WHERE u.id=ctx.actor_id AND u.status='active' FOR SHARE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Settings unavailable' USING ERRCODE='BM404'; END IF;
 PERFORM 1 FROM bm.locations l WHERE l.tenant_id=ctx.tenant_id AND l.id=loc AND bm.location_active_at(l.tenant_id,l.id,clock_timestamp()) FOR SHARE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Settings unavailable' USING ERRCODE='BM404'; END IF;
 IF ctx.support_grant_id IS NOT NULL THEN
  PERFORM 1 FROM bm.support_grants s JOIN bm_auth.platform_administrators a ON a.user_id=s.administrator_user_id AND a.status='active'
   WHERE s.tenant_id=ctx.tenant_id AND s.id=ctx.support_grant_id AND s.administrator_user_id=ctx.actor_id
   AND s.status='approved' AND s.starts_at<=clock_timestamp() AND clock_timestamp()<s.ends_at
   AND loc=ANY(s.locations) AND 'locations'=ANY(s.record_types)
   AND (CASE WHEN mutation THEN 'settings' ELSE 'view' END)=ANY(s.public_actions)
   AND (NOT mutation OR 'view'=ANY(s.public_actions))
   AND 'locations.settings'=ANY(s.public_fields) AND (NOT mutation OR s.mode='FULL') FOR SHARE OF s,a;
  allowed:=FOUND;
 ELSE
  -- Reuse the current recursive grant loader's semantics without composing
  -- separate fields/actions across grants. Lock the graph before evaluation.
  PERFORM 1 FROM bm.tenant_memberships m WHERE m.tenant_id=ctx.tenant_id FOR SHARE;
  PERFORM 1 FROM bm.employee_location_assignments a WHERE a.tenant_id=ctx.tenant_id AND a.location_id=loc FOR SHARE;
  PERFORM 1 FROM bm.permission_grants p WHERE p.tenant_id=ctx.tenant_id FOR SHARE;
  WITH RECURSIVE candidate AS (
   SELECT p.*,m.role,m.protected_primary FROM bm.permission_grants p JOIN bm.tenant_memberships m
    ON m.tenant_id=p.tenant_id AND m.id=p.membership_id
   WHERE p.tenant_id=ctx.tenant_id AND m.status='active' AND p.revoked_at IS NULL
    AND p.starts_at<=clock_timestamp() AND (p.ends_at IS NULL OR clock_timestamp()<p.ends_at)
    AND p.feature='about'
  ), effective AS (
   SELECT * FROM candidate WHERE grant_source='role_template' AND (
    role='primary_owner' AND protected_primary AND location_id IS NULL OR
    role='partner' AND location_id IS NULL OR
    role='manager' AND location_id=loc AND EXISTS(SELECT 1 FROM bm.employee_location_assignments a JOIN bm.locations l ON l.tenant_id=a.tenant_id AND l.id=a.location_id
     WHERE a.tenant_id=candidate.tenant_id AND a.employee_membership_id=candidate.membership_id AND a.location_id=loc AND a.location_role='manager' AND a.status='active'
     AND a.active_from<=(clock_timestamp() AT TIME ZONE l.timezone)::date AND (a.active_until IS NULL OR a.active_until>=(clock_timestamp() AT TIME ZONE l.timezone)::date)))
   UNION
   SELECT c.* FROM candidate c JOIN effective p ON p.membership_id=c.granted_by_membership_id
    WHERE c.grant_source='owner_delegation' AND p.can_delegate AND c.actions<@p.actions
    AND ('*'=ANY(p.fields) OR c.fields<@p.fields)
    AND (p.location_id IS NULL OR p.location_id=c.location_id)
    AND (c.role='partner' OR EXISTS(SELECT 1 FROM bm.employee_location_assignments a JOIN bm.locations l ON l.tenant_id=a.tenant_id AND l.id=a.location_id
     WHERE a.tenant_id=c.tenant_id AND a.employee_membership_id=c.membership_id AND a.location_id=loc AND a.location_role='manager' AND a.status='active'
      AND a.active_from<=(clock_timestamp() AT TIME ZONE l.timezone)::date
      AND (a.active_until IS NULL OR a.active_until>=(clock_timestamp() AT TIME ZONE l.timezone)::date)))
  ) SELECT EXISTS(SELECT 1 FROM effective p WHERE p.membership_id=ctx.membership_id
    AND (p.location_id IS NULL OR p.location_id=loc) AND required_action=ANY(p.actions) AND (NOT mutation OR 'view'=ANY(p.actions))
    AND ('*'=ANY(p.fields) OR 'locations.settings'=ANY(p.fields))) INTO allowed;
 END IF;
 IF NOT allowed THEN RAISE EXCEPTION 'Settings unavailable' USING ERRCODE='BM404'; END IF;
 RETURN QUERY SELECT ctx.tenant_id,ctx.actor_id,ctx.support_grant_id;
END $$;

CREATE FUNCTION bm.location_settings_read(sid uuid,gid uuid,loc uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE ctx record; result jsonb;
BEGIN
 SELECT * INTO ctx FROM bm.location_settings_context(sid,gid,loc,false);
 SELECT jsonb_build_object('id',l.id,'version',l.version,'name',l.name,'legal_entity_id',l.legal_entity_id,
  'type',l.location_type,'timezone',l.timezone,'currency',l.currency,'currency_precision',l.currency_precision,
  'business_day_cutoff',to_char(l.business_day_cutoff,'HH24:MI'),'pnc_cutoff',to_char(l.pnc_window_cutoff,'HH24:MI')) INTO result
 FROM bm.locations l WHERE l.tenant_id=ctx.tenant_id AND l.id=loc;
 PERFORM bm.location_settings_context(sid,gid,loc,false);
 RETURN result;
END $$;

CREATE FUNCTION bm.location_settings_update(sid uuid,gid uuid,loc uuid,command jsonb,command_key text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE ctx record; l bm.locations%ROWTYPE; replay record; result jsonb; changed boolean;
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended('location-settings:'||loc::text,0));
 -- Lock location first in both reads and mutations; dependent facts never change.
 SELECT * INTO ctx FROM bm.location_settings_context(sid,gid,loc,true);
 SELECT * INTO l FROM bm.locations x WHERE x.tenant_id=ctx.tenant_id AND x.id=loc FOR UPDATE;
 IF command IS NULL OR jsonb_typeof(command)<>'object' OR command-ARRAY['expected_version','name','timezone','currency','business_day_cutoff','pnc_cutoff','legal_entity_id']<>'{}'::jsonb
  OR NOT command ? 'expected_version' OR NOT COALESCE(command->>'expected_version' ~ '^[1-9][0-9]{0,8}$',false)
  OR jsonb_typeof(command->'expected_version')<>'number' OR (SELECT count(*) FROM jsonb_object_keys(command))<2
  OR EXISTS(SELECT 1 FROM jsonb_each(command) e WHERE e.key<>'expected_version' AND jsonb_typeof(e.value)<>'string')
  OR command ? 'name' AND length(btrim(command->>'name')) NOT BETWEEN 1 AND 200
  OR command ? 'timezone' AND NOT EXISTS(SELECT 1 FROM pg_timezone_names WHERE name=command->>'timezone')
  OR command ? 'currency' AND NOT COALESCE(command->>'currency' ~ '^[A-Z]{3}$',false)
  OR command ? 'business_day_cutoff' AND NOT COALESCE(command->>'business_day_cutoff' ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$',false)
  OR command ? 'pnc_cutoff' AND NOT COALESCE(command->>'pnc_cutoff' ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$',false)
  OR command ? 'legal_entity_id' AND NOT COALESCE(command->>'legal_entity_id' ~ '^[a-f0-9-]{36}$',false)
 THEN RAISE EXCEPTION 'Invalid settings' USING ERRCODE='BM422'; END IF;
 SELECT * INTO replay FROM bm.reserve_operations_command(ctx.tenant_id,ctx.actor_id,'location.settings',command_key,jsonb_build_object('location',loc,'command',command));
 IF replay.replayed THEN PERFORM bm.location_settings_context(sid,gid,loc,true); RETURN replay.stored_response; END IF;
 IF l.version<>(command->>'expected_version')::integer THEN RAISE EXCEPTION 'Settings conflict' USING ERRCODE='BM409'; END IF;
 changed:=COALESCE(command->>'timezone',l.timezone)<>l.timezone OR COALESCE(command->>'currency',l.currency)<>l.currency
  OR COALESCE(command->>'business_day_cutoff',to_char(l.business_day_cutoff,'HH24:MI'))<>to_char(l.business_day_cutoff,'HH24:MI')
  OR COALESCE(command->>'pnc_cutoff',to_char(l.pnc_window_cutoff,'HH24:MI'))<>to_char(l.pnc_window_cutoff,'HH24:MI')
  OR COALESCE(command->>'legal_entity_id',l.legal_entity_id::text)<>l.legal_entity_id::text;
 -- Conservative safe rule: identity/clocks/money are creation-time settings.
 -- Existing modules snapshot independently, but not every reader is effective-
 -- dated. Reject reinterpretation until a dedicated transition workflow exists.
 IF changed THEN RAISE EXCEPTION 'Historical settings require a versioned transition' USING ERRCODE='BM409'; END IF;
 INSERT INTO bm.location_settings_revisions(tenant_id,location_id,version,actor_id,support_grant_id,snapshot)
 VALUES(ctx.tenant_id,loc,l.version,ctx.actor_id,ctx.support_grant_id,bm.location_settings_read(sid,gid,loc)) ON CONFLICT DO NOTHING;
 UPDATE bm.locations SET name=COALESCE(btrim(command->>'name'),name),version=version+1,updated_at=clock_timestamp()
  WHERE tenant_id=ctx.tenant_id AND id=loc;
 result:=bm.location_settings_read(sid,gid,loc);
 INSERT INTO bm.location_settings_revisions(tenant_id,location_id,version,actor_id,support_grant_id,snapshot)
 VALUES(ctx.tenant_id,loc,(result->>'version')::integer,ctx.actor_id,ctx.support_grant_id,result);
 INSERT INTO bm.audit_events(tenant_id,id,location_id,actor_id,actor_kind,support_grant_id,action,record_type,record_id,record_version,details)
 VALUES(ctx.tenant_id,gen_random_uuid(),loc,ctx.actor_id,CASE WHEN gid IS NULL THEN 'user' ELSE 'support' END,gid,'location.settings','location',loc,(result->>'version')::integer,
  jsonb_build_object('support_grant_id',ctx.support_grant_id));
 -- Existing reference-only event. Never include setting contents.
 INSERT INTO bm.outbox_events(tenant_id,id,location_id,aggregate_type,aggregate_id,aggregate_version,event_type,schema_version,actor,causation_id,payload,occurred_at)
 VALUES(ctx.tenant_id,gen_random_uuid(),loc,'location',loc,(result->>'version')::integer,'location.config.changed.v1',1,
  jsonb_build_object('id',ctx.actor_id,'kind',CASE WHEN gid IS NULL THEN 'user' ELSE 'support' END,'support_grant_id',gid),gen_random_uuid(),
  jsonb_build_object('record_kind','location','record_id',loc,'previous_version',l.version,'new_version',(result->>'version')::integer,'change','corrected','affected_periods','[]'::jsonb),clock_timestamp());
 PERFORM bm.location_settings_context(sid,gid,loc,true);
 PERFORM bm.complete_operations_command(ctx.tenant_id,ctx.actor_id,'location.settings',command_key,result);
 RETURN result;
END $$;

-- Fuel shared reads follow the amended Operations policy; mutations retain live checks.
CREATE OR REPLACE FUNCTION bm.fuel_context(session_id uuid,support_id uuid,location_id uuid,action text,
  mutation boolean,business_date date DEFAULT NULL,personal boolean DEFAULT false)
RETURNS TABLE(tenant_id uuid,actor_id uuid,membership_id uuid,membership_role text,support_grant_id uuid,authority jsonb)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE ctx record; auth jsonb; live jsonb; today date;
BEGIN
  SELECT * INTO ctx FROM bm.resolve_schedule_session(session_id,support_id);
  IF NOT FOUND THEN RAISE EXCEPTION 'Fuel scope unavailable' USING ERRCODE='BM404'; END IF;
  auth:=bm.lock_timekeeping_replay_authority(session_id,ctx.tenant_id,ctx.actor_id,ctx.membership_id,
    ctx.membership_role,ctx.support_grant_id,location_id,action,ARRAY['operations.*'],mutation,clock_timestamp());
  IF NOT COALESCE((auth->>'allowed')::boolean,false) OR NOT EXISTS(
    SELECT 1 FROM bm.locations l WHERE l.tenant_id=ctx.tenant_id AND l.id=location_id AND l.location_type='gas_station'
  ) THEN RAISE EXCEPTION 'Fuel scope unavailable' USING ERRCODE='BM404'; END IF;
  IF NOT EXISTS(SELECT 1 FROM bm_auth.sessions s WHERE s.id=session_id AND s.expires_at>clock_timestamp()) OR
    ctx.support_grant_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM bm.support_grants s WHERE s.tenant_id=ctx.tenant_id AND s.id=ctx.support_grant_id
      AND s.starts_at<=clock_timestamp() AND clock_timestamp()<s.ends_at AND s.status='approved') THEN
    RAISE EXCEPTION 'Fuel scope unavailable' USING ERRCODE='BM404'; END IF;
  IF EXISTS(SELECT 1 FROM bm.permission_grants p WHERE p.tenant_id=ctx.tenant_id AND
      p.id IN(SELECT value::uuid FROM jsonb_array_elements_text(auth->'authorityPath')) AND
      (p.revoked_at IS NOT NULL OR p.starts_at>clock_timestamp() OR p.ends_at<=clock_timestamp())) THEN
    RAISE EXCEPTION 'Fuel authority window closed' USING ERRCODE='BM404'; END IF;
  auth:=auth||jsonb_build_object('permission_versions',(SELECT jsonb_agg(jsonb_build_array(p.id,p.version) ORDER BY p.id)
    FROM bm.permission_grants p WHERE p.tenant_id=ctx.tenant_id AND p.id IN(SELECT value::uuid FROM jsonb_array_elements_text(auth->'authorityPath'))));
  IF ctx.support_grant_id IS NULL AND ctx.membership_role='employee' AND NOT personal THEN
    IF mutation THEN
    live:=bm.evaluate_live_subject_fact_at(ctx.tenant_id,ctx.membership_id,location_id,action,ARRAY['operations.*'],clock_timestamp());
    IF NOT COALESCE((live->>'allowed')::boolean,false) THEN
      RAISE EXCEPTION 'Fuel scope unavailable' USING ERRCODE='BM404';
    END IF;
    END IF;
    SELECT day.business_date INTO today FROM bm.operations_business_day_for_instant(ctx.tenant_id,location_id,clock_timestamp(),false) day;
    IF business_date IS NOT NULL AND business_date NOT IN(today,today-1) THEN
      RAISE EXCEPTION 'Fuel date unavailable' USING ERRCODE='BM404';
    END IF;
    IF mutation THEN auth:=auth||jsonb_build_object('live_authority',live); END IF;
  END IF;
  RETURN QUERY SELECT ctx.tenant_id,ctx.actor_id,ctx.membership_id,ctx.membership_role,ctx.support_grant_id,auth;
END $$;

ALTER FUNCTION bm.fuel_context(uuid,uuid,uuid,text,boolean,date,boolean) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.fuel_context(uuid,uuid,uuid,text,boolean,date,boolean) FROM PUBLIC,bm_app,bm_worker;

CREATE FUNCTION bm.dashboard_location(sid uuid,gid uuid,loc uuid,requested_date date) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE ctx record; final_ctx record; l bm.locations%ROWTYPE; pos jsonb; pnc jsonb; fuel jsonb; ebt jsonb; lottery jsonb;
 raw jsonb; row record; win record; current_run jsonb; result jsonb; components jsonb; state text;
BEGIN
 IF requested_date IS NULL OR NOT isfinite(requested_date) THEN RAISE EXCEPTION 'Invalid date' USING ERRCODE='BM422'; END IF;
 -- Amended current-assignment Operations View, including current/prior day for
 -- employees; no historical personal entitlement or blanket live-shift gate.
 SELECT * INTO ctx FROM bm.ebt_context(sid,gid,loc,'view',false,requested_date,false,false);
 SELECT * INTO l FROM bm.locations x WHERE x.tenant_id=ctx.tenant_id AND x.id=loc;
 IF NOT FOUND THEN RAISE EXCEPTION 'Dashboard unavailable' USING ERRCODE='BM404'; END IF;
 pos:=jsonb_build_object('state','unavailable');
 IF bm.pos_report_context_authorized(ctx.tenant_id,ctx.actor_id,ctx.membership_id,ctx.membership_role,gid,loc,'view') THEN
  SELECT jsonb_build_object('state',CASE WHEN r.receipt='rejected' THEN 'incomplete' ELSE 'complete' END,
   'receipt',r.receipt,'review',r.review,'version',r.version,'updated_at',bm.operations_utc_text(r.submitted_at)) INTO pos
   FROM bm.pos_reports r WHERE r.tenant_id=ctx.tenant_id AND r.location_id=loc AND r.business_date=requested_date AND r.is_current;
  pos:=COALESCE(pos,jsonb_build_object('state','missing'));
 END IF;
 -- Explicit PNC local-start date; never relabel this as the business interval.
 pnc:=jsonb_build_object('state','missing');
 SELECT count(*) AS n INTO row FROM (SELECT w.id FROM bm.pnc_windows w WHERE w.tenant_id=ctx.tenant_id AND w.location_id=loc AND w.local_start_date=requested_date LIMIT 3) w;
 IF row.n>1 THEN pnc:=jsonb_build_object('state','unavailable');
 ELSE
  SELECT w.* INTO win FROM bm.pnc_windows w WHERE w.tenant_id=ctx.tenant_id AND w.location_id=loc AND w.local_start_date=requested_date LIMIT 1;
  IF FOUND THEN
   SELECT bm.pnc_comparison_project(ctx.tenant_id,loc,h.run_id) INTO current_run FROM bm.pnc_comparison_heads h WHERE h.tenant_id=ctx.tenant_id AND h.window_id=win.id;
   pnc:=jsonb_build_object('state',CASE WHEN current_run IS NULL THEN 'incomplete' WHEN current_run->>'status'='stale' THEN 'stale' WHEN current_run->>'status'='matched' THEN 'complete' ELSE 'incomplete' END,
    'starts_at',bm.operations_utc_text(win.starts_at),'ends_at',bm.operations_utc_text(win.ends_at),
    'report_state',CASE WHEN EXISTS(SELECT 1 FROM bm.pnc_report_heads h WHERE h.tenant_id=ctx.tenant_id AND h.window_id=win.id) THEN 'received' ELSE 'missing' END,
    'comparison',current_run->>'status','difference',current_run->'difference');
  END IF;
 END IF;
 -- Fuel calculation is performed by the authoritative module. A denied or
 -- bounded-out component is explicitly unavailable, never an invented zero.
 fuel:=jsonb_build_object('state',CASE WHEN l.location_type='restaurant' THEN 'not_applicable' ELSE 'missing' END,'items','[]'::jsonb);
 IF l.location_type='gas_station' THEN
  BEGIN
   raw:=bm.fuel_discover(sid,gid,loc,'worksheets',requested_date,NULL,NULL,100,NULL,NULL,NULL,NULL);
   IF raw->>'next' IS NOT NULL THEN fuel:=jsonb_build_object('state','unavailable','items','[]'::jsonb);
   ELSE
    components:='[]'::jsonb;
    FOR row IN SELECT value AS item FROM jsonb_array_elements(raw->'items') LOOP
     raw:=bm.fuel_read_worksheet(sid,gid,loc,requested_date,(row.item->>'grade_id')::uuid,(row.item->>'tank_id')::uuid);
     components:=components||jsonb_build_array(jsonb_build_object('id',raw->'id','version',raw->'version','state',raw->>'status','over_short',raw->'over_short','delivery_state',raw->'delivery_coverage'->>'state'));
    END LOOP;
    state:=CASE WHEN jsonb_array_length(components)=0 THEN 'missing' WHEN EXISTS(SELECT 1 FROM jsonb_array_elements(components) c WHERE c->>'delivery_state'='stale') THEN 'stale'
     WHEN EXISTS(SELECT 1 FROM jsonb_array_elements(components) c WHERE c->>'state'<>'complete') THEN 'incomplete' ELSE 'complete' END;
    -- Existing worksheets alone cannot prove coverage of configured tanks.
    IF state='complete' AND (SELECT count(*) FROM bm.fuel_tanks t WHERE t.tenant_id=ctx.tenant_id AND t.location_id=loc)>jsonb_array_length(components) THEN state:='incomplete'; END IF;
    fuel:=jsonb_build_object('state',state,'items',components);
   END IF;
  EXCEPTION WHEN SQLSTATE 'BM404' OR SQLSTATE 'BM422' THEN fuel:=jsonb_build_object('state','unavailable','items','[]'::jsonb); END;
 END IF;
 ebt:=jsonb_build_object('state','unavailable');
 BEGIN
  PERFORM bm.ebt_context(sid,gid,loc,'view',false,requested_date,false,false);
  IF NOT EXISTS(SELECT 1 FROM bm.ebt_settings s WHERE s.tenant_id=ctx.tenant_id AND s.location_id=loc AND s.enabled) THEN ebt:=jsonb_build_object('state','disabled');
  ELSE
   raw:=bm.ebt_read_day(sid,gid,loc,requested_date);
   state:=CASE WHEN jsonb_array_length(raw->'expected_shift_ids')=0 THEN 'missing' WHEN jsonb_array_length(raw->'missing_shift_ids')>0 THEN 'incomplete' ELSE 'complete' END;
   ebt:=jsonb_build_object('state',state,'subtotal',raw->'subtotal');
  END IF;
 EXCEPTION WHEN SQLSTATE 'BM404' OR SQLSTATE 'BM422' THEN ebt:=jsonb_build_object('state','unavailable'); END;
 lottery:=jsonb_build_object('state','unavailable');
 BEGIN
  IF NOT EXISTS(SELECT 1 FROM bm.lottery_settings s WHERE s.tenant_id=ctx.tenant_id AND s.location_id=loc AND s.enabled) THEN lottery:=jsonb_build_object('state','disabled');
  ELSE
   raw:=bm.lottery_read_day(sid,gid,loc,requested_date); components:='{}'::jsonb; state:='complete';
   FOR row IN SELECT key,value FROM jsonb_each(raw) WHERE key IN('lottery_sales','lottery_payouts','scratch_off_sales') LOOP
    IF row.value->>'status'<>'complete' THEN state:='incomplete'; END IF;
    components:=components||jsonb_build_object(row.key,jsonb_build_object('state',row.value->>'status','difference',row.value->'difference'));
   END LOOP;
   lottery:=jsonb_build_object('state',state,'rows',components);
  END IF;
 EXCEPTION WHEN SQLSTATE 'BM404' OR SQLSTATE 'BM422' THEN lottery:=jsonb_build_object('state','unavailable'); END;
 components:=jsonb_build_array(pos,pnc,fuel,ebt,lottery);
 result:=jsonb_build_object('location_id',loc,'name',l.name,'type',l.location_type,'business_date',requested_date,'pnc_local_start_date',requested_date,
  'as_of',bm.operations_utc_text(clock_timestamp()),'pos',pos,'pnc',pnc,'fuel',fuel,'ebt',ebt,'lottery',lottery,
  'completeness',CASE WHEN EXISTS(SELECT 1 FROM jsonb_array_elements(components) c WHERE c->>'state'='unavailable') THEN 'unavailable'
   WHEN EXISTS(SELECT 1 FROM jsonb_array_elements(components) c WHERE c->>'state' NOT IN('complete','disabled','not_applicable')) THEN 'incomplete' ELSE 'complete' END);
 SELECT * INTO final_ctx FROM bm.ebt_context(sid,gid,loc,'view',false,requested_date,false,false);
 IF final_ctx.authority IS DISTINCT FROM ctx.authority THEN RAISE EXCEPTION 'Authority changed' USING ERRCODE='BM409'; END IF;
 RETURN result;
END $$;

CREATE FUNCTION bm.dashboard_managed(sid uuid,gid uuid,requested_date date,after_id uuid,page_limit integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE ctx record; item record; items jsonb:='[]'::jsonb; last_id uuid; more boolean:=false;
BEGIN
 IF page_limit IS NULL OR page_limit NOT BETWEEN 1 AND 10 THEN RAISE EXCEPTION 'Invalid limit' USING ERRCODE='BM422'; END IF;
 SELECT * INTO ctx FROM bm.resolve_schedule_session(sid,gid);
 IF NOT FOUND THEN RAISE EXCEPTION 'Dashboard unavailable' USING ERRCODE='BM404'; END IF;
 FOR item IN SELECT l.id FROM bm.locations l WHERE l.tenant_id=ctx.tenant_id AND (after_id IS NULL OR l.id>after_id)
  AND bm.location_active_at(l.tenant_id,l.id,clock_timestamp())
  AND COALESCE((bm.resolve_operations_authority(ctx.tenant_id,ctx.actor_id,ctx.membership_id,ctx.membership_role,gid,l.id,'view',ARRAY['operations.*'],false,clock_timestamp())->>'allowed')::boolean,false)
  ORDER BY l.id LIMIT page_limit+1 LOOP
  IF jsonb_array_length(items)=page_limit THEN more:=true; EXIT; END IF;
  items:=items||jsonb_build_array(bm.dashboard_location(sid,gid,item.id,requested_date)); last_id:=item.id;
 END LOOP;
 FOR item IN SELECT value AS projection FROM jsonb_array_elements(items) LOOP
  PERFORM bm.ebt_context(sid,gid,(item.projection->>'location_id')::uuid,'view',false,requested_date,false,false);
 END LOOP;
 -- These are independent location projections. No aggregate payroll/revenue,
 -- hidden counts or misleading across-page complete state is returned.
 RETURN jsonb_build_object('items',items,'next_id',CASE WHEN more THEN last_id ELSE NULL END);
END $$;

CREATE FUNCTION bm.dashboard_technical(sid uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 PERFORM 1 FROM bm_auth.sessions s JOIN bm_auth.users u ON u.id=s.user_id AND u.status='active'
 JOIN bm_auth.platform_administrators a ON a.user_id=u.id AND a.status='active'
 WHERE s.id=sid AND s.expires_at>clock_timestamp() AND s.auth_method IN('email_otp','passkey') AND s.authenticated_at<=clock_timestamp() FOR SHARE OF s,u,a;
 IF NOT FOUND THEN RAISE EXCEPTION 'Technical status unavailable' USING ERRCODE='BM404'; END IF;
 RETURN jsonb_build_object('status','ready','database','available');
END $$;

DO $acl$ DECLARE f record; BEGIN
 FOR f IN SELECT p.oid::regprocedure AS signature FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
 WHERE n.nspname='bm' AND p.proname IN('location_settings_context','location_settings_read','location_settings_update','dashboard_location','dashboard_managed','dashboard_technical') LOOP
  EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor',f.signature);
  EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC,bm_app,bm_worker',f.signature);
 END LOOP;
END $acl$;
GRANT EXECUTE ON FUNCTION bm.location_settings_read(uuid,uuid,uuid),bm.location_settings_update(uuid,uuid,uuid,jsonb,text),bm.dashboard_location(uuid,uuid,uuid,date),
 bm.dashboard_managed(uuid,uuid,date,uuid,integer),bm.dashboard_technical(uuid) TO bm_app;
REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
