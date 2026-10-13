-- BM-020. Forward-only; 001-064 are unchanged.
-- Fuel-specific numeric(24,6) supports exact quantities above JS safe integers.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE TABLE bm.fuel_grades (
  tenant_id uuid NOT NULL, location_id uuid NOT NULL, id uuid NOT NULL,
  default_kind text CHECK (default_kind IN ('Regular','Premium')),
  PRIMARY KEY (tenant_id,id), UNIQUE (tenant_id,location_id,id),
  UNIQUE (tenant_id,location_id,default_kind),
  FOREIGN KEY (tenant_id,location_id) REFERENCES bm.locations(tenant_id,id)
);
CREATE TABLE bm.fuel_tanks (
  tenant_id uuid NOT NULL, location_id uuid NOT NULL, id uuid NOT NULL, grade_id uuid NOT NULL,
  PRIMARY KEY (tenant_id,id), UNIQUE (tenant_id,location_id,grade_id,id),
  FOREIGN KEY (tenant_id,location_id,grade_id) REFERENCES bm.fuel_grades(tenant_id,location_id,id)
);
CREATE TABLE bm.fuel_configuration_revisions (
  tenant_id uuid NOT NULL, location_id uuid NOT NULL, record_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('grade','tank')), version integer NOT NULL CHECK (version>0),
  label text NOT NULL CHECK (length(btrim(label)) BETWEEN 1 AND 100),
  active boolean NOT NULL, effective_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  actor_id uuid REFERENCES bm_auth.users(id),
  PRIMARY KEY (tenant_id,location_id,record_id,version)
);
CREATE TABLE bm.fuel_worksheets (
  tenant_id uuid NOT NULL, location_id uuid NOT NULL, id uuid NOT NULL,
  business_day_id uuid NOT NULL, business_date date NOT NULL, grade_id uuid NOT NULL, tank_id uuid NOT NULL,
  version integer NOT NULL DEFAULT 0 CHECK (version>=0), delivery_version integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id,id), UNIQUE (tenant_id,location_id,id),
  UNIQUE (tenant_id,location_id,business_date,grade_id,tank_id),
  FOREIGN KEY (tenant_id,location_id,business_day_id) REFERENCES bm.business_days(tenant_id,location_id,id),
  FOREIGN KEY (tenant_id,location_id,grade_id,tank_id) REFERENCES bm.fuel_tanks(tenant_id,location_id,grade_id,id)
);
CREATE TABLE bm.fuel_contributions (
  tenant_id uuid NOT NULL, location_id uuid NOT NULL, id uuid NOT NULL, worksheet_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('opening','delivery','sold','closing')),
  original_author_id uuid NOT NULL REFERENCES bm_auth.users(id),
  first_saved_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  version integer NOT NULL CHECK (version>0), status text NOT NULL CHECK (status IN ('active','cancelled')),
  PRIMARY KEY (tenant_id,id), UNIQUE (tenant_id,location_id,id),
  FOREIGN KEY (tenant_id,location_id,worksheet_id) REFERENCES bm.fuel_worksheets(tenant_id,location_id,id)
);
CREATE UNIQUE INDEX fuel_single_active_cell ON bm.fuel_contributions(tenant_id,worksheet_id,kind)
  WHERE status='active' AND kind<>'delivery';
CREATE INDEX fuel_contribution_page ON bm.fuel_contributions(tenant_id,location_id,worksheet_id,id);
CREATE TABLE bm.fuel_revisions (
  tenant_id uuid NOT NULL, location_id uuid NOT NULL, contribution_id uuid NOT NULL,
  version integer NOT NULL CHECK (version>0), gallons numeric(24,6) NOT NULL CHECK (gallons>=0),
  occurred_at timestamptz NOT NULL, shift_assignment_id uuid,
  notes text CHECK (length(notes)<=4000), reason text CHECK (length(reason)<=4000),
  actor_id uuid NOT NULL REFERENCES bm_auth.users(id), source text NOT NULL DEFAULT 'manual' CHECK (source='manual'),
  status text NOT NULL CHECK (status IN ('active','cancelled')),
  recorded_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id,contribution_id,version),
  FOREIGN KEY (tenant_id,location_id,contribution_id) REFERENCES bm.fuel_contributions(tenant_id,location_id,id),
  FOREIGN KEY (tenant_id,location_id,shift_assignment_id) REFERENCES bm.shift_assignments(tenant_id,location_id,id)
);
CREATE TABLE bm.fuel_coverage_revisions (
  tenant_id uuid NOT NULL, location_id uuid NOT NULL, worksheet_id uuid NOT NULL,
  id uuid NOT NULL, version integer NOT NULL, delivery_version integer NOT NULL,
  mode text NOT NULL CHECK (mode IN ('no_deliveries','complete_list')),
  confirmed_delivery_ids uuid[] NOT NULL,
  original_author_id uuid NOT NULL REFERENCES bm_auth.users(id),
  actor_id uuid NOT NULL REFERENCES bm_auth.users(id),
  first_saved_at timestamptz NOT NULL, recorded_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id,worksheet_id,version),
  FOREIGN KEY (tenant_id,location_id,worksheet_id) REFERENCES bm.fuel_worksheets(tenant_id,location_id,id),
  CHECK ((mode='no_deliveries')=(cardinality(confirmed_delivery_ids)=0))
);

CREATE FUNCTION bm.fuel_default_configuration() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE label text; grade uuid; tank uuid;
BEGIN
  IF NEW.location_type='gas_station' THEN
    FOREACH label IN ARRAY ARRAY['Regular','Premium'] LOOP
      grade:=gen_random_uuid(); tank:=gen_random_uuid();
      INSERT INTO bm.fuel_grades VALUES(NEW.tenant_id,NEW.id,grade,label);
      INSERT INTO bm.fuel_tanks VALUES(NEW.tenant_id,NEW.id,tank,grade);
      INSERT INTO bm.fuel_configuration_revisions(tenant_id,location_id,record_id,kind,version,label,active,effective_at)
      VALUES(NEW.tenant_id,NEW.id,grade,'grade',1,label,true,NEW.created_at),
        (NEW.tenant_id,NEW.id,tank,'tank',1,label||' tank',true,NEW.created_at);
    END LOOP;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER fuel_location_defaults AFTER INSERT ON bm.locations
  FOR EACH ROW EXECUTE FUNCTION bm.fuel_default_configuration();
DO $$
DECLARE loc record; label text; grade uuid; tank uuid;
BEGIN
  FOR loc IN SELECT * FROM bm.locations WHERE location_type='gas_station' LOOP
    FOREACH label IN ARRAY ARRAY['Regular','Premium'] LOOP
      grade:=gen_random_uuid(); tank:=gen_random_uuid();
      INSERT INTO bm.fuel_grades VALUES(loc.tenant_id,loc.id,grade,label);
      INSERT INTO bm.fuel_tanks VALUES(loc.tenant_id,loc.id,tank,grade);
      INSERT INTO bm.fuel_configuration_revisions(tenant_id,location_id,record_id,kind,version,label,active,effective_at)
      VALUES(loc.tenant_id,loc.id,grade,'grade',1,label,true,loc.created_at),
        (loc.tenant_id,loc.id,tank,'tank',1,label||' tank',true,loc.created_at);
    END LOOP;
  END LOOP;
END $$;

DO $$
DECLARE tab text;
BEGIN
  FOREACH tab IN ARRAY ARRAY['fuel_grades','fuel_tanks','fuel_configuration_revisions','fuel_worksheets',
    'fuel_contributions','fuel_revisions','fuel_coverage_revisions'] LOOP
    EXECUTE format('ALTER TABLE bm.%I ENABLE ROW LEVEL SECURITY',tab);
    EXECUTE format('ALTER TABLE bm.%I FORCE ROW LEVEL SECURITY',tab);
    EXECUTE format('CREATE POLICY fuel_executor ON bm.%I TO bm_queue_executor USING(true) WITH CHECK(true)',tab);
    EXECUTE format('REVOKE ALL ON bm.%I FROM PUBLIC,bm_app,bm_worker',tab);
    EXECUTE format('GRANT SELECT,INSERT ON bm.%I TO bm_queue_executor',tab);
  END LOOP;
  FOREACH tab IN ARRAY ARRAY['fuel_grades','fuel_tanks','fuel_configuration_revisions','fuel_revisions','fuel_coverage_revisions'] LOOP
    EXECUTE format('CREATE TRIGGER fuel_immutable BEFORE UPDATE OR DELETE ON bm.%I FOR EACH ROW EXECUTE FUNCTION bm.reject_immutable_change()',tab);
  END LOOP;
END $$;
GRANT UPDATE ON bm.fuel_worksheets,bm.fuel_contributions TO bm_queue_executor;

CREATE FUNCTION bm.fuel_decimal(value numeric) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog AS $$ SELECT trim_scale(value)::text $$;

-- All business capabilities resolve and lock the existing authority chain.
CREATE FUNCTION bm.fuel_context(session_id uuid,support_id uuid,location_id uuid,action text,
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
    live:=bm.evaluate_live_subject_fact_at(ctx.tenant_id,ctx.membership_id,location_id,action,ARRAY['operations.*'],clock_timestamp());
    IF NOT COALESCE((live->>'allowed')::boolean,false) THEN
      RAISE EXCEPTION 'Fuel scope unavailable' USING ERRCODE='BM404';
    END IF;
    SELECT day.business_date INTO today FROM bm.operations_business_day_for_instant(ctx.tenant_id,location_id,clock_timestamp(),false) day;
    IF business_date IS NOT NULL AND business_date NOT IN(today,today-1) THEN
      RAISE EXCEPTION 'Fuel date unavailable' USING ERRCODE='BM404';
    END IF;
    auth:=auth||jsonb_build_object('live_authority',live);
  END IF;
  RETURN QUERY SELECT ctx.tenant_id,ctx.actor_id,ctx.membership_id,ctx.membership_role,ctx.support_grant_id,auth;
END $$;

CREATE FUNCTION bm.fuel_emit(ctx_tenant uuid,ctx_actor uuid,ctx_support uuid,loc uuid,record uuid,
  version integer,previous integer,change text,business_date date)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE event_id uuid:=gen_random_uuid();
BEGIN
  INSERT INTO bm.audit_events(tenant_id,id,location_id,actor_id,actor_kind,support_grant_id,action,record_type,record_id,record_version,details)
  VALUES(ctx_tenant,gen_random_uuid(),loc,ctx_actor,CASE WHEN ctx_support IS NULL THEN 'user' ELSE 'support' END,
    ctx_support,'fuel.'||change,'fuel',record,version,jsonb_build_object('source','manual','business_date',business_date,
      'original_author_id',COALESCE((SELECT c.original_author_id FROM bm.fuel_contributions c WHERE c.tenant_id=ctx_tenant AND c.id=record),
        (SELECT c.original_author_id FROM bm.fuel_coverage_revisions c WHERE c.tenant_id=ctx_tenant AND c.id=record ORDER BY c.version LIMIT 1),ctx_actor),
      'before_gallons',(SELECT bm.fuel_decimal(r.gallons) FROM bm.fuel_revisions r WHERE r.tenant_id=ctx_tenant AND r.contribution_id=record AND r.version=previous),
      'after_gallons',(SELECT bm.fuel_decimal(r.gallons) FROM bm.fuel_revisions r WHERE r.tenant_id=ctx_tenant AND r.contribution_id=record AND r.version=fuel_emit.version),
      'reason',(SELECT r.reason FROM bm.fuel_revisions r WHERE r.tenant_id=ctx_tenant AND r.contribution_id=record AND r.version=fuel_emit.version)));
  INSERT INTO bm.outbox_events(tenant_id,id,location_id,aggregate_type,aggregate_id,aggregate_version,event_type,schema_version,actor,causation_id,payload)
  VALUES(ctx_tenant,event_id,loc,'fuel',record,version,'operation.changed.v1',1,
    jsonb_build_object('id',ctx_actor,'kind',CASE WHEN ctx_support IS NULL THEN 'user' ELSE 'support' END,'support_grant_id',ctx_support),
    gen_random_uuid(),jsonb_build_object('record_id',record,'record_kind','fuel','previous_version',previous,'new_version',version,'change',change,
      'affected_periods',CASE WHEN business_date IS NULL THEN '[]'::jsonb ELSE jsonb_build_array(jsonb_build_object('location_id',loc,
        'business_date',business_date,'pnc_window_id',NULL,'pnc_machine_ids','[]'::jsonb)) END));
  INSERT INTO bm.outbox_deliveries(tenant_id,event_id,consumer) VALUES(ctx_tenant,event_id,'foundation-worker');
END $$;

CREATE FUNCTION bm.fuel_configuration(session_id uuid,support_id uuid,loc uuid,kind text,record uuid,
  grade uuid,label text,active boolean,expected integer,command_key text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE ctx record; prior record; replay record; result jsonb; target uuid:=COALESCE(record,gen_random_uuid()); payload jsonb;
BEGIN
  IF kind NOT IN('grade','tank') OR label IS NULL OR length(btrim(label)) NOT BETWEEN 1 AND 100 OR active IS NULL OR
    expected IS NULL OR expected<0 OR (record IS NULL)<>(expected=0) THEN RAISE EXCEPTION 'invalid Fuel configuration' USING ERRCODE='BM422'; END IF;
  SELECT * INTO ctx FROM bm.fuel_context(session_id,support_id,loc,'settings',true);
  IF ctx.membership_role='employee' THEN RAISE EXCEPTION 'configuration unavailable' USING ERRCODE='BM404'; END IF;
  -- One configuration lock per location serializes version and creation checks.
  PERFORM pg_advisory_xact_lock(hashtextextended(ctx.tenant_id::text||loc::text||'fuel-config',0));
  payload:=jsonb_build_object('location',loc,'kind',kind,'record',record,'grade',grade,'label',btrim(label),'active',active,'expected',expected);
  BEGIN
    SELECT * INTO replay FROM bm.reserve_operations_command(ctx.tenant_id,ctx.actor_id,'fuel.configuration',command_key,payload);
  EXCEPTION WHEN SQLSTATE 'BM409' THEN RAISE EXCEPTION 'Fuel idempotency conflict' USING ERRCODE='BM409',CONSTRAINT='fuel_idempotency_conflict'; END;
  IF replay.replayed THEN
    PERFORM bm.fuel_context(session_id,support_id,loc,'settings',true);
    RETURN replay.stored_response;
  END IF;
  IF record IS NOT NULL THEN
    IF NOT EXISTS(SELECT 1 FROM bm.fuel_configuration_revisions r WHERE r.tenant_id=ctx.tenant_id AND r.location_id=loc AND r.record_id=record AND r.kind=fuel_configuration.kind) THEN
      RAISE EXCEPTION 'configuration unavailable' USING ERRCODE='BM404'; END IF;
    SELECT * INTO prior FROM bm.fuel_configuration_revisions r WHERE r.tenant_id=ctx.tenant_id AND r.location_id=loc AND r.record_id=record ORDER BY r.version DESC LIMIT 1;
    IF prior.version<>expected THEN RAISE EXCEPTION 'configuration version conflict' USING ERRCODE='BM409'; END IF;
  ELSE
    IF (SELECT count(*) FROM bm.fuel_configuration_revisions r WHERE r.tenant_id=ctx.tenant_id AND r.location_id=loc AND r.version=1)>=100 THEN
      RAISE EXCEPTION 'Fuel configuration bound exceeded' USING ERRCODE='BM422'; END IF;
    IF kind='grade' THEN INSERT INTO bm.fuel_grades VALUES(ctx.tenant_id,loc,target,NULL);
    ELSE INSERT INTO bm.fuel_tanks VALUES(ctx.tenant_id,loc,target,grade); END IF;
  END IF;
  INSERT INTO bm.fuel_configuration_revisions(tenant_id,location_id,record_id,kind,version,label,active,actor_id)
  VALUES(ctx.tenant_id,loc,target,kind,expected+1,btrim(label),active,ctx.actor_id);
  PERFORM bm.fuel_emit(ctx.tenant_id,ctx.actor_id,ctx.support_grant_id,loc,target,expected+1,NULLIF(expected,0),CASE WHEN expected=0 THEN 'created' ELSE 'corrected' END,NULL);
  result:=jsonb_build_object('id',target,'version',expected+1,'label',btrim(label),'active',active);
  PERFORM bm.complete_operations_command(ctx.tenant_id,ctx.actor_id,'fuel.configuration',command_key,result);
  PERFORM bm.fuel_context(session_id,support_id,loc,'settings',true);
  RETURN result;
END $$;

CREATE FUNCTION bm.fuel_project_contribution(tenant uuid,record uuid,requested_version integer,detail boolean)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT jsonb_build_object('id',c.id,'version',r.version,'worksheet_id',c.worksheet_id,'business_date',w.business_date,
   'grade_id',w.grade_id,'tank_id',w.tank_id,'kind',c.kind,'gallons',bm.fuel_decimal(r.gallons),
   'occurred_at',bm.operations_utc_text(r.occurred_at),'shift_assignment_id',r.shift_assignment_id,
   'author_id',c.original_author_id,'actor_id',r.actor_id,'source',r.source,'created_at',bm.operations_utc_text(c.first_saved_at),
   'recorded_at',bm.operations_utc_text(r.recorded_at),'editable_until',bm.operations_utc_text(c.first_saved_at+interval '36 hours'),'status',r.status)
   || CASE WHEN detail THEN jsonb_build_object('notes',r.notes,'reason',r.reason) ELSE '{}'::jsonb END
 FROM bm.fuel_contributions c JOIN bm.fuel_revisions r ON r.tenant_id=c.tenant_id AND r.contribution_id=c.id AND r.version=requested_version
 JOIN bm.fuel_worksheets w ON w.tenant_id=c.tenant_id AND w.id=c.worksheet_id WHERE c.tenant_id=tenant AND c.id=record
$$;

CREATE FUNCTION bm.fuel_mutate(session_id uuid,support_id uuid,loc uuid,action text,record uuid,payload jsonb,command_key text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE ctx record; w bm.fuel_worksheets%ROWTYPE; c bm.fuel_contributions%ROWTYPE; prior bm.fuel_revisions%ROWTYPE;
  coverage bm.fuel_coverage_revisions%ROWTYPE; day record; replay record; result jsonb; gallons numeric; version integer;
  occurred timestamptz; ids uuid[]; actual_ids uuid[]; target uuid:=COALESCE(record,gen_random_uuid()); first_at timestamptz;
  op text:='fuel.'||action; date_value date; grade uuid; tank uuid; shift uuid; live jsonb;
  first_coverage_version integer; confirmation_correction boolean:=false;
BEGIN
  IF action NOT IN('create','correct','cancel','confirm') OR jsonb_typeof(payload)<>'object' THEN RAISE EXCEPTION 'invalid Fuel command' USING ERRCODE='BM422'; END IF;
  IF EXISTS(SELECT 1 FROM jsonb_object_keys(payload) k WHERE k NOT IN('business_date','grade_id','tank_id','shift_assignment_id','kind','gallons','occurred_at','notes','reason','expected_version','expected_worksheet_version','mode','confirmed_delivery_ids')) THEN
    RAISE EXCEPTION 'invalid Fuel fields' USING ERRCODE='BM422'; END IF;
  IF action IN('create','confirm') THEN
    date_value:=(payload->>'business_date')::date; grade:=(payload->>'grade_id')::uuid; tank:=(payload->>'tank_id')::uuid;
    IF action='confirm' THEN
      SELECT * INTO ctx FROM bm.resolve_schedule_session(session_id,support_id);
      IF NOT FOUND THEN RAISE EXCEPTION 'Fuel scope unavailable' USING ERRCODE='BM404'; END IF;
      SELECT min(r.version) INTO first_coverage_version FROM bm.fuel_worksheets f JOIN bm.fuel_coverage_revisions r
        ON r.tenant_id=f.tenant_id AND r.worksheet_id=f.id
        WHERE f.tenant_id=ctx.tenant_id AND f.location_id=loc AND f.business_date=date_value AND f.grade_id=grade AND f.tank_id=tank;
      confirmation_correction:=first_coverage_version IS NOT NULL AND COALESCE((payload->>'expected_version')::integer,-1)+1<>first_coverage_version;
    END IF;
    SELECT * INTO ctx FROM bm.fuel_context(session_id,support_id,loc,CASE WHEN confirmation_correction THEN 'edit' ELSE 'create' END,true,
      CASE WHEN confirmation_correction THEN NULL ELSE date_value END,confirmation_correction);
    SELECT * INTO day FROM bm.operations_business_day_for_date(ctx.tenant_id,loc,date_value,true);
    IF date_value IS NULL OR grade IS NULL OR tank IS NULL OR NOT EXISTS(
      SELECT 1 FROM bm.fuel_tanks t WHERE t.tenant_id=ctx.tenant_id AND t.location_id=loc AND t.grade_id=grade AND t.id=tank
    ) THEN RAISE EXCEPTION 'Fuel configuration unavailable' USING ERRCODE='BM404'; END IF;
    IF NOT confirmation_correction AND (SELECT count(*) FROM (SELECT DISTINCT ON(r.record_id) r.* FROM bm.fuel_configuration_revisions r
      WHERE r.tenant_id=ctx.tenant_id AND r.location_id=loc AND r.record_id IN(grade,tank) AND r.effective_at<=clock_timestamp()
      ORDER BY r.record_id,r.version DESC) config WHERE config.active)<>2 THEN
      RAISE EXCEPTION 'inactive or undefined Fuel configuration' USING ERRCODE='BM422'; END IF;
    INSERT INTO bm.fuel_worksheets(tenant_id,location_id,id,business_day_id,business_date,grade_id,tank_id)
    VALUES(ctx.tenant_id,loc,gen_random_uuid(),day.id,date_value,grade,tank) ON CONFLICT(tenant_id,location_id,business_date,grade_id,tank_id) DO NOTHING;
    SELECT * INTO w FROM bm.fuel_worksheets f WHERE f.tenant_id=ctx.tenant_id AND f.location_id=loc AND f.business_date=date_value AND f.grade_id=grade AND f.tank_id=tank FOR UPDATE;
    IF action='confirm' THEN
      SELECT * INTO coverage FROM bm.fuel_coverage_revisions f WHERE f.tenant_id=ctx.tenant_id AND f.worksheet_id=w.id ORDER BY f.version DESC LIMIT 1;
      IF FOUND THEN
        SELECT min(f.version) INTO first_coverage_version FROM bm.fuel_coverage_revisions f WHERE f.tenant_id=ctx.tenant_id AND f.worksheet_id=w.id;
        confirmation_correction:=COALESCE((payload->>'expected_version')::integer,-1)+1<>first_coverage_version;
        IF confirmation_correction THEN
          SELECT * INTO ctx FROM bm.fuel_context(session_id,support_id,loc,'edit',true,NULL,true);
        END IF;
        IF ctx.support_grant_id IS NULL AND ctx.membership_role='employee' AND coverage.original_author_id<>ctx.actor_id OR
          confirmation_correction AND clock_timestamp()>=coverage.first_saved_at+interval '36 hours' AND
            ctx.support_grant_id IS NULL AND ctx.membership_role NOT IN('primary_owner','partner') THEN
          RAISE EXCEPTION 'Fuel confirmation correction unavailable' USING ERRCODE='BM404'; END IF;
      END IF;
    END IF;
  ELSE
    SELECT * INTO ctx FROM bm.fuel_context(session_id,support_id,loc,CASE WHEN action='cancel' THEN 'cancel' ELSE 'edit' END,true,NULL,true);
    SELECT * INTO c FROM bm.fuel_contributions f WHERE f.tenant_id=ctx.tenant_id AND f.location_id=loc AND f.id=record;
    IF NOT FOUND THEN RAISE EXCEPTION 'Fuel contribution unavailable' USING ERRCODE='BM404'; END IF;
    SELECT * INTO w FROM bm.fuel_worksheets f WHERE f.tenant_id=ctx.tenant_id AND f.id=c.worksheet_id FOR UPDATE;
    SELECT * INTO c FROM bm.fuel_contributions f WHERE f.tenant_id=ctx.tenant_id AND f.id=record FOR UPDATE;
    IF ctx.support_grant_id IS NULL AND ctx.membership_role='employee' AND c.original_author_id<>ctx.actor_id THEN
      RAISE EXCEPTION 'Fuel contribution unavailable' USING ERRCODE='BM404'; END IF;
    IF clock_timestamp()>=c.first_saved_at+interval '36 hours' AND ctx.support_grant_id IS NULL AND ctx.membership_role NOT IN('primary_owner','partner') THEN
      RAISE EXCEPTION 'Fuel correction deadline closed' USING ERRCODE='BM404'; END IF;
    date_value:=w.business_date;
    SELECT * INTO day FROM bm.business_days d WHERE d.tenant_id=ctx.tenant_id AND d.id=w.business_day_id;
  END IF;
  IF payload ? 'notes' AND jsonb_typeof(payload->'notes')<>'string' OR payload ? 'reason' AND jsonb_typeof(payload->'reason')<>'string' THEN
    RAISE EXCEPTION 'invalid Fuel text' USING ERRCODE='BM422'; END IF;
  IF action IN('create','correct') THEN
    IF jsonb_typeof(payload->'gallons')<>'string' OR COALESCE(payload->>'gallons','') !~ '^(0|[1-9][0-9]{0,17})(\.[0-9]{1,6})?$' THEN
      RAISE EXCEPTION 'invalid Fuel quantity' USING ERRCODE='BM422'; END IF;
    gallons:=(payload->>'gallons')::numeric(24,6); occurred:=(payload->>'occurred_at')::timestamptz;
    IF occurred IS NULL OR NOT(day.starts_at<=occurred AND occurred<day.ends_at) THEN
      RAISE EXCEPTION 'Fuel occurrence outside business day' USING ERRCODE='BM422'; END IF;
  END IF;
  IF length(COALESCE(payload->>'notes',''))>4000 OR length(COALESCE(payload->>'reason',''))>4000 THEN RAISE EXCEPTION 'Fuel text too long' USING ERRCODE='BM422'; END IF;
  -- Canonical quantity normalization makes equivalent decimal representations replay.
  IF gallons IS NOT NULL THEN payload:=jsonb_set(payload,'{gallons}',to_jsonb(bm.fuel_decimal(gallons))); END IF;
  IF action IN('create','confirm') AND NOT confirmation_correction AND ctx.membership_role='employee' AND ctx.support_grant_id IS NULL THEN
    shift:=(payload->>'shift_assignment_id')::uuid;
    live:=bm.evaluate_work_coverage(session_id,loc,COALESCE(occurred,statement_timestamp()),COALESCE(occurred,statement_timestamp())+interval '1 microsecond','create',ARRAY['operations.*']);
    IF NOT COALESCE((live->>'covered')::boolean,false) OR shift IS NULL OR live->>'authority' IS DISTINCT FROM 'published_assignment' OR
      (live->>'authorityId')::uuid IS DISTINCT FROM shift THEN RAISE EXCEPTION 'Fuel assignment unavailable' USING ERRCODE='BM404'; END IF;
  END IF;
  BEGIN
    SELECT * INTO replay FROM bm.reserve_operations_command(ctx.tenant_id,ctx.actor_id,op,command_key,
      jsonb_build_object('location',loc,'record',record,'payload',payload));
  EXCEPTION WHEN SQLSTATE 'BM409' THEN RAISE EXCEPTION 'Fuel idempotency conflict' USING ERRCODE='BM409',CONSTRAINT='fuel_idempotency_conflict'; END;
  IF replay.replayed THEN
    PERFORM bm.fuel_context(session_id,support_id,loc,CASE WHEN action='cancel' THEN 'cancel' WHEN action='correct' OR confirmation_correction THEN 'edit' ELSE 'create' END,true,
      CASE WHEN action IN('create','confirm') AND NOT confirmation_correction THEN date_value ELSE NULL END,action IN('correct','cancel') OR confirmation_correction);
    RETURN replay.stored_response;
  END IF;
  IF action='create' THEN
    IF COALESCE((payload->>'expected_worksheet_version')::integer,-1)<>w.version THEN RAISE EXCEPTION 'Fuel worksheet version conflict' USING ERRCODE='BM409'; END IF;
    IF payload->>'kind' NOT IN('opening','delivery','sold','closing') OR payload->>'kind' IS NULL THEN RAISE EXCEPTION 'invalid Fuel kind' USING ERRCODE='BM422'; END IF;
    IF (SELECT count(*) FROM bm.fuel_contributions f WHERE f.tenant_id=ctx.tenant_id AND f.location_id=loc AND f.worksheet_id=w.id)>=1000 THEN RAISE EXCEPTION 'Fuel worksheet contribution bound' USING ERRCODE='BM422'; END IF;
    IF payload->>'kind'<>'delivery' AND EXISTS(SELECT 1 FROM bm.fuel_contributions f WHERE f.tenant_id=ctx.tenant_id AND f.location_id=loc AND f.worksheet_id=w.id AND f.kind=payload->>'kind' AND f.status='active') THEN
      RAISE EXCEPTION 'Fuel cell already contributed' USING ERRCODE='BM409'; END IF;
    INSERT INTO bm.fuel_contributions VALUES(ctx.tenant_id,loc,target,w.id,payload->>'kind',ctx.actor_id,transaction_timestamp(),1,'active') RETURNING * INTO c;
    version:=1;
    INSERT INTO bm.fuel_revisions(tenant_id,location_id,contribution_id,version,gallons,occurred_at,shift_assignment_id,notes,actor_id,status)
    VALUES(ctx.tenant_id,loc,target,1,gallons,occurred,(payload->>'shift_assignment_id')::uuid,payload->>'notes',ctx.actor_id,'active');
  ELSIF action IN('correct','cancel') THEN
    IF COALESCE((payload->>'expected_version')::integer,-1)<>c.version OR c.status<>'active' THEN RAISE EXCEPTION 'Fuel contribution version conflict' USING ERRCODE='BM409'; END IF;
    IF length(btrim(COALESCE(payload->>'reason','')))=0 THEN RAISE EXCEPTION 'Fuel correction reason required' USING ERRCODE='BM422'; END IF;
    SELECT * INTO prior FROM bm.fuel_revisions r WHERE r.tenant_id=ctx.tenant_id AND r.contribution_id=c.id AND r.version=c.version;
    version:=c.version+1;
    INSERT INTO bm.fuel_revisions(tenant_id,location_id,contribution_id,version,gallons,occurred_at,shift_assignment_id,notes,reason,actor_id,status)
    VALUES(ctx.tenant_id,loc,c.id,version,CASE WHEN action='cancel' THEN prior.gallons ELSE gallons END,
      CASE WHEN action='cancel' THEN prior.occurred_at ELSE occurred END,prior.shift_assignment_id,
      CASE WHEN action='cancel' THEN prior.notes ELSE payload->>'notes' END,payload->>'reason',ctx.actor_id,CASE WHEN action='cancel' THEN 'cancelled' ELSE 'active' END);
    UPDATE bm.fuel_contributions SET version=c.version+1,status=CASE WHEN action='cancel' THEN 'cancelled' ELSE 'active' END WHERE tenant_id=ctx.tenant_id AND id=c.id;
  ELSE
    IF COALESCE((payload->>'expected_version')::integer,-1)<>w.version THEN RAISE EXCEPTION 'Fuel worksheet version conflict' USING ERRCODE='BM409'; END IF;
    IF jsonb_typeof(payload->'confirmed_delivery_ids')<>'array' OR jsonb_array_length(payload->'confirmed_delivery_ids')>1000 THEN RAISE EXCEPTION 'invalid Fuel coverage' USING ERRCODE='BM422'; END IF;
    SELECT COALESCE(array_agg(value::uuid ORDER BY value::uuid),ARRAY[]::uuid[]) INTO ids FROM jsonb_array_elements_text(payload->'confirmed_delivery_ids');
    SELECT COALESCE(array_agg(f.id ORDER BY f.id),ARRAY[]::uuid[]) INTO actual_ids FROM bm.fuel_contributions f WHERE f.tenant_id=ctx.tenant_id AND f.location_id=loc AND f.worksheet_id=w.id AND f.kind='delivery' AND f.status='active';
    IF ids IS DISTINCT FROM actual_ids OR payload->>'mode' IS DISTINCT FROM (CASE WHEN cardinality(ids)=0 THEN 'no_deliveries' ELSE 'complete_list' END) THEN
      RAISE EXCEPTION 'Fuel delivery list conflict' USING ERRCODE='BM409'; END IF;
    SELECT * INTO coverage FROM bm.fuel_coverage_revisions f WHERE f.tenant_id=ctx.tenant_id AND f.worksheet_id=w.id ORDER BY f.version DESC LIMIT 1;
    IF FOUND THEN
      IF ctx.support_grant_id IS NULL AND ctx.membership_role='employee' AND coverage.original_author_id<>ctx.actor_id OR
        clock_timestamp()>=coverage.first_saved_at+interval '36 hours' AND ctx.support_grant_id IS NULL AND ctx.membership_role NOT IN('primary_owner','partner') THEN
        RAISE EXCEPTION 'Fuel confirmation correction unavailable' USING ERRCODE='BM404'; END IF;
      target:=coverage.id; first_at:=coverage.first_saved_at;
    ELSE first_at:=transaction_timestamp(); END IF;
    INSERT INTO bm.fuel_coverage_revisions VALUES(ctx.tenant_id,loc,w.id,target,w.version+1,w.delivery_version,payload->>'mode',ids,
      COALESCE(coverage.original_author_id,ctx.actor_id),ctx.actor_id,first_at,transaction_timestamp());
    version:=w.version+1;
  END IF;
  UPDATE bm.fuel_worksheets SET version=w.version+1,delivery_version=w.delivery_version+CASE WHEN c.kind='delivery' THEN 1 ELSE 0 END WHERE tenant_id=ctx.tenant_id AND id=w.id;
  PERFORM bm.fuel_emit(ctx.tenant_id,ctx.actor_id,ctx.support_grant_id,loc,target,version,CASE WHEN action='create' THEN NULL ELSE version-1 END,
    CASE action WHEN 'create' THEN 'created' WHEN 'cancel' THEN 'cancelled' ELSE 'corrected' END,w.business_date);
  result:=CASE WHEN action='confirm' THEN jsonb_build_object('id',target,'version',version,'status','confirmed','worksheet_version',w.version+1)
    ELSE bm.fuel_project_contribution(ctx.tenant_id,target,version,false)||jsonb_build_object('worksheet_version',w.version+1) END;
  PERFORM bm.complete_operations_command(ctx.tenant_id,ctx.actor_id,op,command_key,result);
  PERFORM bm.fuel_context(session_id,support_id,loc,CASE WHEN action='cancel' THEN 'cancel' WHEN action='correct' OR confirmation_correction THEN 'edit' ELSE 'create' END,true,
    CASE WHEN action IN('create','confirm') AND NOT confirmation_correction THEN date_value ELSE NULL END,action IN('correct','cancel') OR confirmation_correction);
  RETURN result;
END $$;

CREATE FUNCTION bm.fuel_read_worksheet(session_id uuid,support_id uuid,loc uuid,business_date date,grade uuid,tank uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE ctx record; w bm.fuel_worksheets%ROWTYPE; coverage bm.fuel_coverage_revisions%ROWTYPE;
  opening numeric; sold numeric; closing numeric; delivered numeric; expected numeric; difference numeric; state text;
BEGIN
  SELECT * INTO ctx FROM bm.fuel_context(session_id,support_id,loc,'view',false,business_date);
  SELECT * INTO w FROM bm.fuel_worksheets f WHERE f.tenant_id=ctx.tenant_id AND f.location_id=loc AND f.business_date=fuel_read_worksheet.business_date AND f.grade_id=grade AND f.tank_id=tank;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO coverage FROM bm.fuel_coverage_revisions f WHERE f.tenant_id=ctx.tenant_id AND f.worksheet_id=w.id ORDER BY f.version DESC LIMIT 1;
  state:=CASE WHEN coverage.id IS NULL THEN 'unconfirmed' WHEN coverage.delivery_version=w.delivery_version THEN 'confirmed' ELSE 'stale' END;
  SELECT max(r.gallons) FILTER(WHERE c.kind='opening'),max(r.gallons) FILTER(WHERE c.kind='sold'),max(r.gallons) FILTER(WHERE c.kind='closing'),
    COALESCE(sum(r.gallons) FILTER(WHERE c.kind='delivery'),0) INTO opening,sold,closing,delivered
  FROM bm.fuel_contributions c CROSS JOIN LATERAL (
    SELECT revision.gallons FROM bm.fuel_revisions revision
    WHERE revision.tenant_id=c.tenant_id AND revision.contribution_id=c.id AND revision.version=c.version LIMIT 1
  ) r
  WHERE c.tenant_id=ctx.tenant_id AND c.location_id=loc AND c.worksheet_id=w.id AND c.status='active';
  IF state='confirmed' THEN expected:=opening+delivered-sold; difference:=closing-expected; END IF;
  PERFORM bm.fuel_context(session_id,support_id,loc,'view',false,business_date);
  RETURN jsonb_build_object('id',w.id,'version',w.version,'business_date',w.business_date,'grade_id',w.grade_id,'tank_id',w.tank_id,
    'opening',bm.fuel_decimal(opening),'delivery_total',CASE WHEN state='confirmed' THEN bm.fuel_decimal(delivered) ELSE NULL END,
    'sold',bm.fuel_decimal(sold),'measured_closing',bm.fuel_decimal(closing),'expected_closing',bm.fuel_decimal(expected),
    'over_short',bm.fuel_decimal(difference),'status',CASE WHEN difference IS NULL THEN 'incomplete' ELSE 'complete' END,
    'delivery_coverage',jsonb_build_object('id',coverage.id,'state',state,'mode',coverage.mode,'version',coverage.version,
      'original_author_id',coverage.original_author_id,'actor_id',coverage.actor_id,'created_at',bm.operations_utc_text(coverage.first_saved_at),
      'confirmed_at',bm.operations_utc_text(coverage.recorded_at),'editable_until',bm.operations_utc_text(coverage.first_saved_at+interval '36 hours'),
      'confirmed_delivery_ids',COALESCE(to_jsonb(coverage.confirmed_delivery_ids),'[]'::jsonb)));
END $$;

-- Internal helpers and tables are inaccessible to application and worker roles.
CREATE FUNCTION bm.fuel_discover(session_id uuid,support_id uuid,loc uuid,collection text,
  requested_date date,worksheet uuid,contribution uuid,page_limit integer,after_id uuid,
  after_version integer,snapshot_at timestamptz,authority_fence text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE ctx record; fence text; as_of timestamptz:=COALESCE(snapshot_at,statement_timestamp());
  rows jsonb; last_id uuid; last_version integer; has_more boolean; w bm.fuel_worksheets%ROWTYPE;
BEGIN
  IF page_limit IS NULL OR page_limit NOT BETWEEN 1 AND 100 OR collection NOT IN('configuration','worksheets','contributions','revisions','detail') OR
    as_of>statement_timestamp() OR as_of<statement_timestamp()-interval '15 minutes' THEN RAISE EXCEPTION 'invalid Fuel discovery' USING ERRCODE='BM422'; END IF;
  SELECT * INTO ctx FROM bm.fuel_context(session_id,support_id,loc,'view',false,requested_date);
  IF collection IN('contributions','revisions','detail') THEN
    IF contribution IS NOT NULL THEN
      SELECT f.* INTO w FROM bm.fuel_contributions c JOIN bm.fuel_worksheets f ON f.tenant_id=c.tenant_id AND f.id=c.worksheet_id
        WHERE c.tenant_id=ctx.tenant_id AND c.location_id=loc AND c.id=contribution;
    ELSE SELECT * INTO w FROM bm.fuel_worksheets f WHERE f.tenant_id=ctx.tenant_id AND f.location_id=loc AND f.id=worksheet; END IF;
    IF NOT FOUND THEN RAISE EXCEPTION 'Fuel record unavailable' USING ERRCODE='BM404'; END IF;
    PERFORM bm.fuel_context(session_id,support_id,loc,'view',false,w.business_date);
  END IF;
  fence:=bm.operations_command_hash(ctx.authority||jsonb_build_object('session',session_id,'worksheet_version',w.version));
  IF collection='worksheets' THEN
    fence:=bm.operations_command_hash(jsonb_build_object('authority',fence,'membership',(
      SELECT jsonb_build_object('rows',count(*),'versions',COALESCE(sum(f.version),0)) FROM bm.fuel_worksheets f
      WHERE f.tenant_id=ctx.tenant_id AND f.location_id=loc AND f.business_date=requested_date
    )));
  END IF;
  IF snapshot_at IS NOT NULL AND authority_fence IS DISTINCT FROM fence THEN RAISE EXCEPTION 'Fuel cursor authority changed' USING ERRCODE='BM409'; END IF;
  IF collection='configuration' THEN
    SELECT COALESCE(jsonb_agg(jsonb_build_object('id',r.record_id,'kind',r.kind,'version',r.version,'label',r.label,'active',r.active,
      'grade_id',t.grade_id) ORDER BY r.record_id),'[]'::jsonb) INTO rows
    FROM (SELECT DISTINCT ON(f.record_id) f.* FROM bm.fuel_configuration_revisions f WHERE f.tenant_id=ctx.tenant_id AND f.location_id=loc
      AND f.effective_at<=as_of ORDER BY f.record_id,f.version DESC) r
    LEFT JOIN bm.fuel_tanks t ON t.tenant_id=r.tenant_id AND t.id=r.record_id;
    PERFORM bm.fuel_context(session_id,support_id,loc,'view',false,requested_date);
    RETURN jsonb_build_object('items',rows,'next',NULL,'as_of',bm.operations_utc_text(as_of),'authority',fence);
  ELSIF collection='detail' THEN
    SELECT bm.fuel_project_contribution(ctx.tenant_id,c.id,c.version,true) INTO rows FROM bm.fuel_contributions c WHERE c.tenant_id=ctx.tenant_id AND c.id=contribution;
    PERFORM bm.fuel_context(session_id,support_id,loc,'view',false,w.business_date);
    RETURN rows;
  ELSIF collection='worksheets' THEN
    IF requested_date IS NULL THEN RAISE EXCEPTION 'Fuel discovery date required' USING ERRCODE='BM422'; END IF;
    WITH page AS MATERIALIZED(SELECT f.* FROM bm.fuel_worksheets f WHERE f.tenant_id=ctx.tenant_id AND f.location_id=loc
      AND f.business_date=requested_date AND f.created_at<=as_of AND (after_id IS NULL OR f.id>after_id) ORDER BY f.id LIMIT page_limit+1),
      bounded AS(SELECT * FROM page ORDER BY id LIMIT page_limit)
    SELECT COALESCE((SELECT jsonb_agg(jsonb_build_object('id',id,'business_date',business_date,'grade_id',grade_id,'tank_id',tank_id,'version',version) ORDER BY id) FROM bounded),'[]'::jsonb),
      (SELECT id FROM bounded ORDER BY id DESC LIMIT 1),(SELECT count(*)>page_limit FROM page) INTO rows,last_id,has_more;
  ELSIF collection='contributions' THEN
    WITH page AS MATERIALIZED(SELECT c.* FROM bm.fuel_contributions c WHERE c.tenant_id=ctx.tenant_id AND c.location_id=loc AND c.worksheet_id=w.id
      AND c.first_saved_at<=as_of AND (after_id IS NULL OR c.id>after_id) ORDER BY c.id LIMIT page_limit+1),
      bounded AS(SELECT * FROM page ORDER BY id LIMIT page_limit)
    SELECT COALESCE((SELECT jsonb_agg(bm.fuel_project_contribution(ctx.tenant_id,id,version,false) ORDER BY id) FROM bounded),'[]'::jsonb),
      (SELECT id FROM bounded ORDER BY id DESC LIMIT 1),(SELECT count(*)>page_limit FROM page) INTO rows,last_id,has_more;
  ELSE
    WITH page AS MATERIALIZED(SELECT r.* FROM bm.fuel_revisions r WHERE r.tenant_id=ctx.tenant_id AND r.contribution_id=contribution
      AND r.recorded_at<=as_of AND (after_version IS NULL OR r.version>after_version) ORDER BY r.version LIMIT page_limit+1),
      bounded AS(SELECT * FROM page ORDER BY version LIMIT page_limit)
    SELECT COALESCE((SELECT jsonb_agg(bm.fuel_project_contribution(ctx.tenant_id,contribution,version,false) ORDER BY version) FROM bounded),'[]'::jsonb),
      contribution,(SELECT version FROM bounded ORDER BY version DESC LIMIT 1),(SELECT count(*)>page_limit FROM page) INTO rows,last_id,last_version,has_more;
  END IF;
  PERFORM bm.fuel_context(session_id,support_id,loc,'view',false,COALESCE(w.business_date,requested_date));
  RETURN jsonb_build_object('items',rows,'next',CASE WHEN has_more THEN last_id ELSE NULL END,'last_version',last_version,
    'as_of',bm.operations_utc_text(as_of),'authority',fence);
END $$;

DO $$
DECLARE f record;
BEGIN
  FOR f IN SELECT oid::regprocedure AS signature FROM pg_proc WHERE pronamespace='bm'::regnamespace AND proname LIKE 'fuel_%' LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor',f.signature);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC,bm_app,bm_worker',f.signature);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION bm.fuel_configuration(uuid,uuid,uuid,text,uuid,uuid,text,boolean,integer,text),
  bm.fuel_mutate(uuid,uuid,uuid,text,uuid,jsonb,text),
  bm.fuel_read_worksheet(uuid,uuid,uuid,date,uuid,uuid) TO bm_app;
GRANT EXECUTE ON FUNCTION bm.fuel_discover(uuid,uuid,uuid,text,date,uuid,uuid,integer,uuid,integer,timestamptz,text) TO bm_app;
REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
