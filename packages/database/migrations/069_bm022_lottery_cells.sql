-- BM-022. Independently attributed manual comparisons; no POS or cash effect.
-- Approved amendment: one active cell per day/component/field, optional shift.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE TABLE bm.lottery_settings (
  tenant_id uuid NOT NULL, location_id uuid NOT NULL, enabled boolean NOT NULL,
  version integer NOT NULL CHECK(version>0),
  PRIMARY KEY(tenant_id,location_id),
  FOREIGN KEY(tenant_id,location_id) REFERENCES bm.locations(tenant_id,id)
);
CREATE TABLE bm.lottery_contributions (
  tenant_id uuid NOT NULL, location_id uuid NOT NULL, id uuid NOT NULL,
  business_day_id uuid NOT NULL, shift_assignment_id uuid,
  component text NOT NULL CHECK(component IN('Lottery Sales','Lottery Payouts','Scratch-Off Sales')),
  field text NOT NULL CHECK(field IN('Actual','Registered')),
  original_author_id uuid NOT NULL REFERENCES bm_auth.users(id),
  original_membership_id uuid, original_author_kind text NOT NULL CHECK(original_author_kind IN('tenant_membership','support_user')),
  first_saved_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  version integer NOT NULL CHECK(version>0), status text NOT NULL CHECK(status IN('active','cancelled')),
  PRIMARY KEY(tenant_id,id), UNIQUE(tenant_id,location_id,id),
  FOREIGN KEY(tenant_id,location_id,business_day_id) REFERENCES bm.business_days(tenant_id,location_id,id),
  FOREIGN KEY(tenant_id,location_id,shift_assignment_id) REFERENCES bm.shift_assignments(tenant_id,location_id,id),
  FOREIGN KEY(tenant_id,original_membership_id) REFERENCES bm.tenant_memberships(tenant_id,id),
  CHECK((original_author_kind='tenant_membership')=(original_membership_id IS NOT NULL))
);
CREATE UNIQUE INDEX lottery_one_active ON bm.lottery_contributions(tenant_id,location_id,business_day_id,component,field) WHERE status='active';
CREATE INDEX lottery_personal_page ON bm.lottery_contributions(tenant_id,original_membership_id,id);
CREATE TABLE bm.lottery_revisions (
  tenant_id uuid NOT NULL, location_id uuid NOT NULL, contribution_id uuid NOT NULL,
  version integer NOT NULL CHECK(version>0), minor_units bigint NOT NULL CHECK(minor_units>=0),
  actor_id uuid NOT NULL REFERENCES bm_auth.users(id),
  status text NOT NULL CHECK(status IN('active','cancelled')), reason text CHECK(length(reason) BETWEEN 1 AND 4000),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(tenant_id,contribution_id,version),
  FOREIGN KEY(tenant_id,location_id,contribution_id) REFERENCES bm.lottery_contributions(tenant_id,location_id,id)
);
DO $$ DECLARE tab text; BEGIN
  FOREACH tab IN ARRAY ARRAY['lottery_settings','lottery_contributions','lottery_revisions'] LOOP
    EXECUTE format('ALTER TABLE bm.%I ENABLE ROW LEVEL SECURITY',tab);
    EXECUTE format('ALTER TABLE bm.%I FORCE ROW LEVEL SECURITY',tab);
    EXECUTE format('CREATE POLICY lottery_executor ON bm.%I TO bm_queue_executor USING(true) WITH CHECK(true)',tab);
    EXECUTE format('REVOKE ALL ON bm.%I FROM PUBLIC,bm_app,bm_worker',tab);
    EXECUTE format('GRANT SELECT,INSERT ON bm.%I TO bm_queue_executor',tab);
  END LOOP;
  FOREACH tab IN ARRAY ARRAY['lottery_revisions'] LOOP
    EXECUTE format('CREATE TRIGGER lottery_immutable BEFORE UPDATE OR DELETE ON bm.%I FOR EACH ROW EXECUTE FUNCTION bm.reject_immutable_change()',tab);
  END LOOP;
END $$;
GRANT UPDATE ON bm.lottery_settings,bm.lottery_contributions TO bm_queue_executor;

CREATE FUNCTION bm.lottery_preserve_identity() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF TG_OP='DELETE' OR (to_jsonb(NEW)-'version'-'status') IS DISTINCT FROM (to_jsonb(OLD)-'version'-'status') THEN
    RAISE EXCEPTION 'immutable Lottery identity' USING ERRCODE='23514';
  END IF;
  IF NEW.version<>OLD.version+1 OR OLD.status<>'active' THEN
    RAISE EXCEPTION 'invalid Lottery transition' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER lottery_identity BEFORE UPDATE OR DELETE ON bm.lottery_contributions FOR EACH ROW EXECUTE FUNCTION bm.lottery_preserve_identity();

-- Shared authority semantics with BM-020, without the gas-only constraint.
CREATE FUNCTION bm.lottery_context(session_id uuid,support_id uuid,loc uuid,action text,
  mutation boolean,requested_date date DEFAULT NULL,personal boolean DEFAULT false,check_enabled boolean DEFAULT true)
RETURNS TABLE(tenant_id uuid,actor_id uuid,membership_id uuid,membership_role text,support_grant_id uuid,authority jsonb)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE ctx record; auth jsonb; today date;
BEGIN
  SELECT * INTO ctx FROM bm.resolve_schedule_session(session_id,support_id);
  IF NOT FOUND THEN RAISE EXCEPTION 'Lottery unavailable' USING ERRCODE='BM404'; END IF;
  IF ctx.support_grant_id IS NULL AND EXISTS(SELECT 1 FROM bm_auth.platform_administrators a WHERE a.user_id=ctx.actor_id) THEN
    RAISE EXCEPTION 'Lottery unavailable' USING ERRCODE='BM404'; END IF;
  IF personal AND ctx.membership_role='employee' THEN
    IF ctx.membership_id IS NULL OR ctx.support_grant_id IS NOT NULL THEN RAISE EXCEPTION 'Lottery unavailable' USING ERRCODE='BM404'; END IF;
    PERFORM 1 FROM bm_auth.sessions s WHERE s.id=session_id FOR SHARE;
    PERFORM 1 FROM bm_auth.users u WHERE u.id=ctx.actor_id AND u.status='active' FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Lottery unavailable' USING ERRCODE='BM404'; END IF;
    PERFORM 1 FROM bm.tenant_memberships m WHERE m.tenant_id=ctx.tenant_id AND m.id=ctx.membership_id AND m.status='active' FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Lottery unavailable' USING ERRCODE='BM404'; END IF;
    PERFORM 1 FROM bm.permission_grants p WHERE p.tenant_id=ctx.tenant_id ORDER BY p.id FOR SHARE;
    auth:=bm.resolve_personal_operations_authority(ctx.tenant_id,ctx.actor_id,ctx.membership_id,ctx.membership_role,loc,action,ARRAY['operations.*'],clock_timestamp());
  ELSE
    auth:=bm.lock_timekeeping_replay_authority(session_id,ctx.tenant_id,ctx.actor_id,ctx.membership_id,
      ctx.membership_role,ctx.support_grant_id,loc,action,ARRAY['operations.*'],mutation,clock_timestamp());
  END IF;
  IF NOT COALESCE((auth->>'allowed')::boolean,false) THEN RAISE EXCEPTION 'Lottery unavailable' USING ERRCODE='BM404'; END IF;
  IF check_enabled THEN
    PERFORM 1 FROM bm.lottery_settings s WHERE s.tenant_id=ctx.tenant_id AND s.location_id=loc AND s.enabled FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Lottery unavailable' USING ERRCODE='BM404'; END IF;
  END IF;
  IF NOT EXISTS(SELECT 1 FROM bm_auth.sessions s WHERE s.id=session_id AND s.expires_at>clock_timestamp()) OR
    ctx.support_grant_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM bm.support_grants s WHERE s.tenant_id=ctx.tenant_id AND s.id=ctx.support_grant_id
      AND s.starts_at<=clock_timestamp() AND clock_timestamp()<s.ends_at AND s.status='approved') THEN
    RAISE EXCEPTION 'Lottery unavailable' USING ERRCODE='BM404';
  END IF;
  IF EXISTS(SELECT 1 FROM bm.permission_grants p WHERE p.tenant_id=ctx.tenant_id AND
      p.id IN(SELECT value::uuid FROM jsonb_array_elements_text(auth->'authorityPath')) AND
      (p.revoked_at IS NOT NULL OR p.starts_at>clock_timestamp() OR p.ends_at<=clock_timestamp())) THEN
    RAISE EXCEPTION 'Lottery unavailable' USING ERRCODE='BM404';
  END IF;
  auth:=auth||jsonb_build_object('permission_versions',(SELECT jsonb_agg(jsonb_build_array(p.id,p.version) ORDER BY p.id)
    FROM bm.permission_grants p WHERE p.tenant_id=ctx.tenant_id AND p.id IN(SELECT value::uuid FROM jsonb_array_elements_text(auth->'authorityPath'))));
  IF ctx.support_grant_id IS NULL AND ctx.membership_role='employee' AND NOT personal THEN
    SELECT day.business_date INTO today FROM bm.operations_business_day_for_instant(ctx.tenant_id,loc,clock_timestamp(),false) day;
    IF requested_date IS NOT NULL AND requested_date NOT IN(today,today-1) THEN RAISE EXCEPTION 'Lottery unavailable' USING ERRCODE='BM404'; END IF;

  END IF;
  RETURN QUERY SELECT ctx.tenant_id,ctx.actor_id,ctx.membership_id,ctx.membership_role,ctx.support_grant_id,auth;
END $$;


CREATE FUNCTION bm.lottery_configuration(session_id uuid,support_id uuid,loc uuid,enabled boolean,expected integer,command_key text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE ctx record; prior bm.lottery_settings%ROWTYPE; replay record; result jsonb;
BEGIN
  SELECT * INTO ctx FROM bm.lottery_context(session_id,support_id,loc,CASE WHEN enabled IS NULL THEN 'view' ELSE 'settings' END,
    enabled IS NOT NULL,NULL,false,false);
  IF enabled IS NOT NULL THEN
    IF ctx.membership_role='employee' OR expected IS NULL OR expected<0 THEN RAISE EXCEPTION 'Lottery unavailable' USING ERRCODE='BM404'; END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(ctx.tenant_id::text||loc::text||'lottery-settings',0));
    BEGIN
      SELECT * INTO replay FROM bm.reserve_operations_command(ctx.tenant_id,ctx.actor_id,'lottery.settings',command_key,
        jsonb_build_object('location',loc,'enabled',enabled,'expected_version',expected));
    EXCEPTION WHEN SQLSTATE 'BM409' THEN RAISE EXCEPTION 'Lottery idempotency conflict' USING ERRCODE='BM409',CONSTRAINT='lottery_idempotency_conflict'; END;
    IF replay.replayed THEN
      PERFORM bm.lottery_context(session_id,support_id,loc,'settings',true,NULL,false,false);
      RETURN replay.stored_response;
    END IF;
    SELECT * INTO prior FROM bm.lottery_settings s WHERE s.tenant_id=ctx.tenant_id AND s.location_id=loc FOR UPDATE;
    IF COALESCE(prior.version,0)<>expected THEN RAISE EXCEPTION 'Lottery version conflict' USING ERRCODE='BM409'; END IF;
    INSERT INTO bm.lottery_settings VALUES(ctx.tenant_id,loc,enabled,expected+1)
      ON CONFLICT(tenant_id,location_id) DO UPDATE SET enabled=EXCLUDED.enabled,version=EXCLUDED.version;
    INSERT INTO bm.audit_events(tenant_id,id,location_id,actor_id,actor_kind,support_grant_id,action,record_type,record_id,record_version,details)
      VALUES(ctx.tenant_id,gen_random_uuid(),loc,ctx.actor_id,CASE WHEN ctx.support_grant_id IS NULL THEN 'user' ELSE 'support' END,
        ctx.support_grant_id,'lottery.settings','lottery',loc,expected+1,jsonb_build_object('enabled',enabled));
  END IF;
  SELECT jsonb_build_object('enabled',COALESCE(s.enabled,false),'version',COALESCE(s.version,0)) INTO result
    FROM (SELECT 1) dummy LEFT JOIN bm.lottery_settings s ON s.tenant_id=ctx.tenant_id AND s.location_id=loc;
  IF enabled IS NOT NULL THEN PERFORM bm.complete_operations_command(ctx.tenant_id,ctx.actor_id,'lottery.settings',command_key,result); END IF;
  PERFORM bm.lottery_context(session_id,support_id,loc,CASE WHEN enabled IS NULL THEN 'view' ELSE 'settings' END,enabled IS NOT NULL,NULL,false,false);
  RETURN result;
END $$;

CREATE FUNCTION bm.lottery_ensure_day(tenant uuid,loc uuid,requested_date date) RETURNS uuid
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT id FROM bm.operations_business_day_for_date(tenant,loc,requested_date,true)
$$;

CREATE FUNCTION bm.lottery_within_deadline(first_save timestamptz,at_instant timestamptz) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog AS $$ SELECT at_instant<first_save+interval '36 hours' $$;

CREATE FUNCTION bm.lottery_can_mutate(session_id uuid,support_id uuid,tenant uuid,record uuid,action text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE ctx record; c bm.lottery_contributions%ROWTYPE;
BEGIN
  SELECT * INTO c FROM bm.lottery_contributions f WHERE f.tenant_id=tenant AND f.id=record;
  IF NOT FOUND OR c.status<>'active' THEN RETURN false; END IF;
  SELECT * INTO ctx FROM bm.lottery_context(session_id,support_id,c.location_id,action,true,NULL,true);
  RETURN ctx.tenant_id=tenant AND
    (ctx.support_grant_id IS NOT NULL OR ctx.membership_role<>'employee' OR
      c.original_author_kind='tenant_membership' AND c.original_membership_id=ctx.membership_id AND c.original_author_id=ctx.actor_id) AND
    (ctx.support_grant_id IS NOT NULL OR ctx.membership_role IN('primary_owner','partner') OR bm.lottery_within_deadline(c.first_saved_at,clock_timestamp()));
EXCEPTION WHEN SQLSTATE 'BM404' THEN RETURN false;
END $$;

CREATE FUNCTION bm.lottery_project(tenant uuid,record uuid,revision integer,session_id uuid,support_id uuid,detail boolean)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT jsonb_build_object('id',c.id,'version',r.version,'author_id',c.original_author_id,'actor_id',r.actor_id,
    'created_at',bm.operations_utc_text(c.first_saved_at),'recorded_at',bm.operations_utc_text(r.recorded_at),
    'editable_until',bm.operations_utc_text(c.first_saved_at+interval '36 hours'),'business_date',d.business_date,
    'shift_assignment_id',c.shift_assignment_id,'component',c.component,'field',c.field,'amount',jsonb_build_object('currency',d.currency_snapshot,'minor_units',r.minor_units::text),
    'status',r.status,'location',jsonb_build_object('id',l.id,'name',l.name),'source','manual','currency_precision',d.currency_precision_snapshot,
    'capabilities',jsonb_build_object('can_view_history',true,
      'can_correct',r.version=c.version AND bm.lottery_can_mutate(session_id,support_id,tenant,record,'edit'),
      'can_cancel',r.version=c.version AND bm.lottery_can_mutate(session_id,support_id,tenant,record,'cancel')))
    ||CASE WHEN detail THEN jsonb_build_object('reason',r.reason) ELSE '{}'::jsonb END
  FROM bm.lottery_contributions c JOIN bm.lottery_revisions r ON r.tenant_id=c.tenant_id AND r.contribution_id=c.id AND r.version=revision
    JOIN bm.business_days d ON d.tenant_id=c.tenant_id AND d.id=c.business_day_id
    JOIN bm.locations l ON l.tenant_id=c.tenant_id AND l.id=c.location_id WHERE c.tenant_id=tenant AND c.id=record
$$;

CREATE FUNCTION bm.lottery_mutate(session_id uuid,support_id uuid,loc uuid,action text,record uuid,payload jsonb,command_key text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
<<lottery_command>>
DECLARE ctx record; c bm.lottery_contributions%ROWTYPE; day bm.business_days%ROWTYPE; assignment bm.shift_assignments%ROWTYPE;
  replay record; result jsonb; target uuid:=COALESCE(record,gen_random_uuid()); day_id uuid; shift uuid; units bigint;
  version integer; previous integer; change text; event_id uuid:=gen_random_uuid();
BEGIN
  IF action IS NULL OR action NOT IN('create','correct','cancel') OR payload IS NULL OR jsonb_typeof(payload)<>'object' OR
    EXISTS(SELECT 1 FROM jsonb_object_keys(payload) k WHERE k NOT IN(
      SELECT unnest(CASE action WHEN 'create' THEN ARRAY['business_date','shift_assignment_id','component','field','amount']
        WHEN 'correct' THEN ARRAY['expected_version','amount','reason'] ELSE ARRAY['expected_version','reason'] END))) THEN
    RAISE EXCEPTION 'invalid Lottery fields' USING ERRCODE='BM422'; END IF;
  SELECT * INTO ctx FROM bm.lottery_context(session_id,support_id,loc,CASE action WHEN 'create' THEN 'create' WHEN 'correct' THEN 'edit' ELSE 'cancel' END,
    true,CASE WHEN action='create' THEN (payload->>'business_date')::date ELSE NULL END,action<>'create');
  IF action='create' THEN
    IF record IS NOT NULL OR jsonb_typeof(payload->'business_date') IS DISTINCT FROM 'string' OR
      payload->>'component' IS NULL OR payload->>'component' NOT IN('Lottery Sales','Lottery Payouts','Scratch-Off Sales') OR
      payload->>'field' IS NULL OR payload->>'field' NOT IN('Actual','Registered') THEN RAISE EXCEPTION 'invalid Lottery identity' USING ERRCODE='BM422'; END IF;
    day_id:=bm.lottery_ensure_day(ctx.tenant_id,loc,(payload->>'business_date')::date); shift:=(payload->>'shift_assignment_id')::uuid;
    IF shift IS NOT NULL THEN
      SELECT * INTO assignment FROM bm.shift_assignments a WHERE a.tenant_id=ctx.tenant_id AND a.location_id=loc AND a.id=shift FOR SHARE;
      IF NOT FOUND OR assignment.state<>'published' OR assignment.local_assignment_date<>(payload->>'business_date')::date OR
        NOT EXISTS(SELECT 1 FROM bm.schedule_versions v WHERE v.tenant_id=ctx.tenant_id AND v.id=assignment.schedule_version_id AND v.status='published') OR
        ctx.membership_role='employee' AND NOT EXISTS(SELECT 1 FROM bm.employee_location_assignments e WHERE e.tenant_id=ctx.tenant_id
          AND e.id=assignment.employee_location_assignment_id AND e.employee_membership_id=ctx.membership_id AND e.location_id=loc) THEN
        RAISE EXCEPTION 'Lottery unavailable' USING ERRCODE='BM404'; END IF;
    END IF;
  ELSE
    SELECT * INTO c FROM bm.lottery_contributions f WHERE f.tenant_id=ctx.tenant_id AND f.location_id=loc AND f.id=record FOR UPDATE;
    IF NOT FOUND OR ctx.support_grant_id IS NULL AND ctx.membership_role='employee' AND
      (c.original_author_kind<>'tenant_membership' OR c.original_membership_id IS DISTINCT FROM ctx.membership_id OR c.original_author_id<>ctx.actor_id) OR
      ctx.support_grant_id IS NULL AND ctx.membership_role NOT IN('primary_owner','partner') AND NOT bm.lottery_within_deadline(c.first_saved_at,clock_timestamp()) THEN
      RAISE EXCEPTION 'Lottery unavailable' USING ERRCODE='BM404'; END IF;
    day_id:=c.business_day_id;shift:=c.shift_assignment_id;
    IF jsonb_typeof(payload->'expected_version') IS DISTINCT FROM 'number' OR (payload->>'expected_version') !~ '^[1-9][0-9]*$' OR
      jsonb_typeof(payload->'reason') IS DISTINCT FROM 'string' OR length(btrim(payload->>'reason')) NOT BETWEEN 1 AND 4000 THEN
      RAISE EXCEPTION 'invalid Lottery correction' USING ERRCODE='BM422'; END IF;
  END IF;
  SELECT * INTO day FROM bm.business_days d WHERE d.tenant_id=ctx.tenant_id AND d.id=day_id;
  IF action<>'cancel' THEN
    IF jsonb_typeof(payload->'amount') IS DISTINCT FROM 'object' OR
      EXISTS(SELECT 1 FROM jsonb_object_keys(payload->'amount') k WHERE k NOT IN('currency','minor_units')) OR
      jsonb_typeof(payload->'amount'->'minor_units') IS DISTINCT FROM 'string' OR
      COALESCE(payload->'amount'->>'minor_units','') !~ '^(0|[1-9][0-9]{0,18})$' OR
      (payload->'amount'->>'minor_units')::numeric>9223372036854775807 OR
      payload->'amount'->>'currency' IS DISTINCT FROM day.currency_snapshot THEN
      RAISE EXCEPTION 'invalid Lottery amount' USING ERRCODE='BM422'; END IF;
    units:=(payload->'amount'->>'minor_units')::bigint;
  END IF;
  BEGIN
    SELECT * INTO replay FROM bm.reserve_operations_command(ctx.tenant_id,ctx.actor_id,'lottery.'||action,command_key,
      jsonb_build_object('location',loc,'record',record,'payload',payload));
  EXCEPTION WHEN SQLSTATE 'BM409' THEN RAISE EXCEPTION 'Lottery idempotency conflict' USING ERRCODE='BM409',CONSTRAINT='lottery_idempotency_conflict'; END;
  IF replay.replayed THEN
    PERFORM bm.lottery_context(session_id,support_id,loc,CASE action WHEN 'create' THEN 'create' WHEN 'correct' THEN 'edit' ELSE 'cancel' END,true,
      CASE WHEN action='create' THEN day.business_date ELSE NULL END,action<>'create');
    IF action<>'create' AND ctx.support_grant_id IS NULL AND ctx.membership_role NOT IN('primary_owner','partner') AND
        NOT bm.lottery_within_deadline(c.first_saved_at,clock_timestamp()) THEN RAISE EXCEPTION 'Lottery unavailable' USING ERRCODE='BM404'; END IF;
    RETURN replay.stored_response;
  END IF;
  IF action<>'create' AND ctx.support_grant_id IS NULL AND ctx.membership_role NOT IN('primary_owner','partner') AND
    NOT bm.lottery_within_deadline(c.first_saved_at,clock_timestamp()) THEN RAISE EXCEPTION 'Lottery unavailable' USING ERRCODE='BM404'; END IF;
  IF action='create' THEN
    -- The unique active index is the final race arbiter; losing transactions
    -- roll back day, command reservation, revision, audit and outbox together.
    INSERT INTO bm.lottery_contributions VALUES(ctx.tenant_id,loc,target,day_id,shift,payload->>'component',payload->>'field',ctx.actor_id,
      CASE WHEN ctx.support_grant_id IS NULL THEN ctx.membership_id ELSE NULL END,
      CASE WHEN ctx.support_grant_id IS NULL THEN 'tenant_membership' ELSE 'support_user' END,clock_timestamp(),1,'active');
    version:=1;change:='created';
  ELSE
    IF c.status<>'active' OR c.version<>(payload->>'expected_version')::integer THEN RAISE EXCEPTION 'Lottery version conflict' USING ERRCODE='BM409'; END IF;
    previous:=c.version;version:=c.version+1;change:=CASE WHEN action='cancel' THEN 'cancelled' ELSE 'corrected' END;
    IF action='cancel' THEN SELECT r.minor_units INTO units FROM bm.lottery_revisions r WHERE r.tenant_id=ctx.tenant_id AND r.contribution_id=c.id AND r.version=c.version; END IF;
    UPDATE bm.lottery_contributions SET version=lottery_command.version,status=CASE WHEN action='cancel' THEN 'cancelled' ELSE 'active' END
      WHERE tenant_id=ctx.tenant_id AND id=c.id;
  END IF;
  INSERT INTO bm.lottery_revisions VALUES(ctx.tenant_id,loc,target,version,units,ctx.actor_id,
    CASE WHEN action='cancel' THEN 'cancelled' ELSE 'active' END,payload->>'reason',clock_timestamp());
  INSERT INTO bm.audit_events(tenant_id,id,location_id,actor_id,actor_kind,support_grant_id,action,record_type,record_id,record_version,details)
    VALUES(ctx.tenant_id,gen_random_uuid(),loc,ctx.actor_id,CASE WHEN ctx.support_grant_id IS NULL THEN 'user' ELSE 'support' END,
      ctx.support_grant_id,'lottery.'||change,'lottery',target,version,jsonb_build_object('previous_version',previous,'business_date',day.business_date));
  INSERT INTO bm.outbox_events(tenant_id,id,location_id,aggregate_type,aggregate_id,aggregate_version,event_type,schema_version,actor,causation_id,payload)
    VALUES(ctx.tenant_id,event_id,loc,'lottery',target,version,'operation.changed.v1',1,
      jsonb_build_object('id',ctx.actor_id,'kind',CASE WHEN ctx.support_grant_id IS NULL THEN 'user' ELSE 'support' END,'support_grant_id',ctx.support_grant_id),
      gen_random_uuid(),jsonb_build_object('record_id',target,'record_kind','lottery','previous_version',previous,'new_version',version,'change',change,
        'affected_periods',jsonb_build_array(jsonb_build_object('location_id',loc,'business_date',day.business_date,'pnc_window_id',NULL,'pnc_machine_ids','[]'::jsonb))));
  INSERT INTO bm.outbox_deliveries(tenant_id,event_id,consumer) VALUES(ctx.tenant_id,event_id,'foundation-worker');
  result:=bm.lottery_project(ctx.tenant_id,target,version,session_id,support_id,false);
  PERFORM bm.complete_operations_command(ctx.tenant_id,ctx.actor_id,'lottery.'||action,command_key,result);
  PERFORM bm.lottery_context(session_id,support_id,loc,CASE action WHEN 'create' THEN 'create' WHEN 'correct' THEN 'edit' ELSE 'cancel' END,true,
    CASE WHEN action='create' THEN day.business_date ELSE NULL END,action<>'create');
  IF action<>'create' AND ctx.support_grant_id IS NULL AND ctx.membership_role NOT IN('primary_owner','partner') AND
      NOT bm.lottery_within_deadline(c.first_saved_at,clock_timestamp()) THEN RAISE EXCEPTION 'Lottery unavailable' USING ERRCODE='BM404'; END IF;
  RETURN result;
END $$;

CREATE FUNCTION bm.lottery_read_day(session_id uuid,support_id uuid,loc uuid,requested_date date)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE ctx record; day record; rows jsonb:='{}'; comp text; a jsonb; r jsonb; key text; can_create boolean;
BEGIN
  SELECT * INTO ctx FROM bm.lottery_context(session_id,support_id,loc,'view',false,requested_date);
  SELECT * INTO day FROM bm.operations_business_day_for_date(ctx.tenant_id,loc,requested_date,false);
  can_create:=COALESCE((bm.resolve_operations_authority(ctx.tenant_id,ctx.actor_id,ctx.membership_id,ctx.membership_role,
    ctx.support_grant_id,loc,'create',ARRAY['operations.*'],true,clock_timestamp())->>'allowed')::boolean,false);
  FOREACH comp IN ARRAY ARRAY['Lottery Sales','Lottery Payouts','Scratch-Off Sales'] LOOP
    SELECT bm.lottery_project(ctx.tenant_id,c.id,c.version,session_id,support_id,false) INTO a FROM bm.lottery_contributions c
      WHERE c.tenant_id=ctx.tenant_id AND c.location_id=loc AND c.business_day_id=day.id AND c.component=comp AND c.field='Actual' AND c.status='active';
    SELECT bm.lottery_project(ctx.tenant_id,c.id,c.version,session_id,support_id,false) INTO r FROM bm.lottery_contributions c
      WHERE c.tenant_id=ctx.tenant_id AND c.location_id=loc AND c.business_day_id=day.id AND c.component=comp AND c.field='Registered' AND c.status='active';
    key:=CASE comp WHEN 'Lottery Sales' THEN 'lottery_sales' WHEN 'Lottery Payouts' THEN 'lottery_payouts' ELSE 'scratch_off_sales' END;
    rows:=rows||jsonb_build_object(key,jsonb_build_object('actual',a,'registered',r,'status',CASE WHEN a IS NULL OR r IS NULL THEN 'incomplete' ELSE 'complete' END,
      'difference',CASE WHEN a IS NULL OR r IS NULL THEN NULL ELSE jsonb_build_object('currency',day.currency_snapshot,
        'minor_units',((a->'amount'->>'minor_units')::bigint-(r->'amount'->>'minor_units')::bigint)::text) END));
  END LOOP;
  PERFORM bm.lottery_context(session_id,support_id,loc,'view',false,requested_date);
  RETURN rows||jsonb_build_object('business_date',requested_date,'currency',day.currency_snapshot,'currency_precision',day.currency_precision_snapshot,
    'can_create',can_create,'timezone',day.timezone_snapshot);
END $$;

CREATE FUNCTION bm.lottery_discover(session_id uuid,support_id uuid,loc uuid,personal boolean,collection text,record uuid,
  page_limit integer,after_id uuid,after_version integer,snapshot_at timestamptz,authority_fence text,head_version integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE ctx record; final_ctx record; c bm.lottery_contributions%ROWTYPE; fence text; final_fence text;
  as_of timestamptz:=COALESCE(snapshot_at,statement_timestamp());rows jsonb;last_id uuid;last_version integer;has_more boolean;head integer; item jsonb;
BEGIN
  IF personal IS NULL OR collection IS NULL OR collection NOT IN('contributions','detail','revisions') OR page_limit IS NULL OR page_limit NOT BETWEEN 1 AND 100 OR
    as_of>statement_timestamp() OR as_of<statement_timestamp()-interval '15 minutes' OR (snapshot_at IS NULL)<>(authority_fence IS NULL) OR
    (snapshot_at IS NULL AND (after_id IS NOT NULL OR after_version IS NOT NULL OR head_version IS NOT NULL)) OR
    (collection='contributions' AND (NOT personal OR loc IS NOT NULL OR record IS NOT NULL OR after_version IS NOT NULL OR head_version IS NOT NULL)) OR
    (collection<>'contributions' AND record IS NULL) OR (personal AND (support_id IS NOT NULL OR loc IS NOT NULL)) OR
    (NOT personal AND loc IS NULL) THEN RAISE EXCEPTION 'invalid Lottery request' USING ERRCODE='BM422'; END IF;
  SELECT * INTO ctx FROM bm.resolve_schedule_session(session_id,support_id);
  IF NOT FOUND OR personal AND (ctx.membership_id IS NULL OR ctx.support_grant_id IS NOT NULL) THEN RAISE EXCEPTION 'Lottery unavailable' USING ERRCODE='BM404'; END IF;
  IF personal AND EXISTS(SELECT 1 FROM bm_auth.platform_administrators a WHERE a.user_id=ctx.actor_id) THEN
    RAISE EXCEPTION 'Lottery unavailable' USING ERRCODE='BM404'; END IF;
  IF collection<>'contributions' THEN
    SELECT * INTO c FROM bm.lottery_contributions f WHERE f.tenant_id=ctx.tenant_id AND f.id=record
      AND (personal AND f.original_author_kind='tenant_membership' AND f.original_membership_id=ctx.membership_id AND f.original_author_id=ctx.actor_id OR NOT personal AND f.location_id=loc);
    IF NOT FOUND THEN RAISE EXCEPTION 'Lottery unavailable' USING ERRCODE='BM404'; END IF;
    PERFORM bm.lottery_context(session_id,support_id,c.location_id,'view',false,NULL,personal);
    IF NOT personal THEN
      PERFORM bm.lottery_context(session_id,support_id,c.location_id,'view',false,(SELECT d.business_date FROM bm.business_days d WHERE d.tenant_id=ctx.tenant_id AND d.id=c.business_day_id));
    END IF;
    head:=COALESCE(head_version,c.version);
    IF head<1 OR head>c.version OR after_version<1 THEN RAISE EXCEPTION 'invalid Lottery head' USING ERRCODE='BM422'; END IF;
  END IF;
  fence:=bm.personal_operations_authority_fence(ctx.tenant_id,ctx.actor_id,ctx.membership_id,ctx.membership_role,clock_timestamp());
  IF NOT personal THEN
    SELECT * INTO final_ctx FROM bm.lottery_context(session_id,support_id,loc,'view',false);
    fence:=encode(sha256(convert_to(final_ctx.authority::text,'UTF8')),'hex');
  END IF;
  IF snapshot_at IS NOT NULL AND authority_fence IS DISTINCT FROM fence THEN RAISE EXCEPTION 'Lottery authority changed' USING ERRCODE='BM409'; END IF;
  IF collection='detail' THEN rows:=bm.lottery_project(ctx.tenant_id,c.id,c.version,session_id,support_id,NOT personal);
  ELSIF collection='contributions' THEN
    WITH page AS MATERIALIZED(
      SELECT f.id,s.version FROM bm.lottery_contributions f CROSS JOIN LATERAL(
        SELECT r.version FROM bm.lottery_revisions r WHERE r.tenant_id=f.tenant_id AND r.contribution_id=f.id AND r.recorded_at<=as_of ORDER BY r.version DESC LIMIT 1) s
      WHERE f.tenant_id=ctx.tenant_id AND f.original_author_kind='tenant_membership' AND f.original_membership_id=ctx.membership_id AND f.original_author_id=ctx.actor_id
        AND f.first_saved_at<=as_of AND (after_id IS NULL OR f.id>after_id)
        AND EXISTS(SELECT 1 FROM bm.lottery_settings config WHERE config.tenant_id=f.tenant_id AND config.location_id=f.location_id AND config.enabled)
        AND COALESCE((bm.resolve_personal_operations_authority(ctx.tenant_id,ctx.actor_id,ctx.membership_id,ctx.membership_role,f.location_id,'view',ARRAY['operations.*'],clock_timestamp())->>'allowed')::boolean,false)
      ORDER BY f.id LIMIT page_limit+1),bounded AS(SELECT * FROM page ORDER BY id LIMIT page_limit)
    SELECT COALESCE((SELECT jsonb_agg(bm.lottery_project(ctx.tenant_id,id,version,session_id,NULL,false) ORDER BY id) FROM bounded),'[]'::jsonb),
      (SELECT id FROM bounded ORDER BY id DESC LIMIT 1),(SELECT count(*)>page_limit FROM page) INTO rows,last_id,has_more;
  ELSE
    WITH page AS MATERIALIZED(SELECT r.version FROM bm.lottery_revisions r WHERE r.tenant_id=ctx.tenant_id AND r.contribution_id=c.id AND r.version<=head
      AND r.recorded_at<=as_of AND (after_version IS NULL OR r.version>after_version) ORDER BY r.version LIMIT page_limit+1),
      bounded AS(SELECT * FROM page ORDER BY version LIMIT page_limit)
    SELECT COALESCE((SELECT jsonb_agg(bm.lottery_project(ctx.tenant_id,c.id,version,session_id,support_id,false) ORDER BY version) FROM bounded),'[]'::jsonb),
      (SELECT version FROM bounded ORDER BY version DESC LIMIT 1),(SELECT count(*)>page_limit FROM page) INTO rows,last_version,has_more;
    last_id:=c.id;
  END IF;
  SELECT * INTO final_ctx FROM bm.resolve_schedule_session(session_id,support_id);
  IF NOT FOUND OR (final_ctx.tenant_id,final_ctx.actor_id,final_ctx.membership_id,final_ctx.support_grant_id) IS DISTINCT FROM
    (ctx.tenant_id,ctx.actor_id,ctx.membership_id,ctx.support_grant_id) THEN RAISE EXCEPTION 'Lottery unavailable' USING ERRCODE='BM404'; END IF;
  final_fence:=bm.personal_operations_authority_fence(ctx.tenant_id,ctx.actor_id,ctx.membership_id,ctx.membership_role,clock_timestamp());
  IF NOT personal THEN
    SELECT * INTO final_ctx FROM bm.lottery_context(session_id,support_id,loc,'view',false);
    final_fence:=encode(sha256(convert_to(final_ctx.authority::text,'UTF8')),'hex');
  END IF;
  IF final_fence IS DISTINCT FROM fence THEN RAISE EXCEPTION 'Lottery authority changed' USING ERRCODE='BM409'; END IF;
  IF personal THEN
    IF collection='detail' THEN PERFORM bm.lottery_context(session_id,NULL,c.location_id,'view',false,NULL,true);
    ELSE
      FOR item IN SELECT value FROM jsonb_array_elements(rows) LOOP
        PERFORM bm.lottery_context(session_id,NULL,(item->'location'->>'id')::uuid,'view',false,NULL,true);
      END LOOP;
    END IF;
  END IF;
  IF collection='detail' THEN RETURN rows; END IF;
  RETURN jsonb_build_object('items',rows,'next',CASE WHEN has_more THEN last_id ELSE NULL END,'last_version',last_version,
    'as_of',bm.operations_utc_text(as_of),'authority',fence,'head_version',head);
END $$;

DO $$ DECLARE f record; BEGIN
  FOR f IN SELECT oid::regprocedure AS signature FROM pg_proc WHERE pronamespace='bm'::regnamespace AND proname LIKE 'lottery_%' LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor',f.signature);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC,bm_app,bm_worker',f.signature);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION bm.lottery_configuration(uuid,uuid,uuid,boolean,integer,text),bm.lottery_mutate(uuid,uuid,uuid,text,uuid,jsonb,text),
  bm.lottery_read_day(uuid,uuid,uuid,date),bm.lottery_discover(uuid,uuid,uuid,boolean,text,uuid,integer,uuid,integer,timestamptz,text,integer) TO bm_app;
REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
