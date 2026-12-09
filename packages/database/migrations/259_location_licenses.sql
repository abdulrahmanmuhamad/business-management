-- License records, reviewed extraction, preserved originals and independent email/app reminders.
-- Owner 8 Dec 2026: renewal approach is user-entered (never overwritten by document reading).
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE TABLE bm.location_licenses (
  tenant_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), location_id uuid NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK(version>0), cycle integer NOT NULL DEFAULT 0 CHECK(cycle>=0),
  current_fields jsonb, current_document_id uuid, current_reminders jsonb NOT NULL DEFAULT '[]', current_recipients jsonb NOT NULL DEFAULT '[]',
  confirmed_at timestamptz, draft_renewal boolean NOT NULL DEFAULT false, draft_fields jsonb, draft_document_id uuid, draft_reminders jsonb, draft_recipients jsonb,
  created_by uuid NOT NULL REFERENCES bm_auth.users(id), created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(tenant_id,id), FOREIGN KEY(tenant_id,location_id) REFERENCES bm.locations(tenant_id,id),
  FOREIGN KEY(tenant_id,current_document_id) REFERENCES bm.document_items(tenant_id,id),
  FOREIGN KEY(tenant_id,draft_document_id) REFERENCES bm.document_items(tenant_id,id)
);
CREATE INDEX location_licenses_location ON bm.location_licenses(tenant_id,location_id,created_at DESC,id);
CREATE TABLE bm.license_history (
  tenant_id uuid NOT NULL, license_id uuid NOT NULL, version integer NOT NULL, action text NOT NULL,
  fields jsonb NOT NULL, document_id uuid, reminders jsonb NOT NULL, recipients jsonb NOT NULL,
  created_by uuid REFERENCES bm_auth.users(id), created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(tenant_id,license_id,version), FOREIGN KEY(tenant_id,license_id) REFERENCES bm.location_licenses(tenant_id,id),
  FOREIGN KEY(tenant_id,document_id) REFERENCES bm.document_items(tenant_id,id)
);
CREATE TRIGGER immutable BEFORE UPDATE OR DELETE ON bm.license_history FOR EACH ROW EXECUTE FUNCTION bm.reject_immutable_change();
CREATE TABLE bm.license_readings (
  tenant_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), license_id uuid NOT NULL, document_id uuid NOT NULL,
  expected_version integer NOT NULL, status text NOT NULL DEFAULT 'queued' CHECK(status IN('queued','reading','read','failed','stale')),
  fields jsonb, problem text, attempts integer NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 3),
  token uuid, principal text, lease_expires_at timestamptz, available_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  created_by uuid NOT NULL REFERENCES bm_auth.users(id), created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(tenant_id,id), FOREIGN KEY(tenant_id,license_id) REFERENCES bm.location_licenses(tenant_id,id),
  FOREIGN KEY(tenant_id,document_id) REFERENCES bm.document_items(tenant_id,id)
);
CREATE INDEX license_readings_due ON bm.license_readings(available_at,id) WHERE status IN('queued','reading');
CREATE TABLE bm.license_reminder_events (
  tenant_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), license_id uuid NOT NULL, cycle integer NOT NULL,
  license_version integer NOT NULL CHECK(license_version>0), days_before integer NOT NULL CHECK(days_before BETWEEN 0 AND 3650), scheduled_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'scheduled' CHECK(status IN('scheduled','processed','cancelled')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(), PRIMARY KEY(tenant_id,id),
  UNIQUE(tenant_id,license_id,cycle,days_before), FOREIGN KEY(tenant_id,license_id) REFERENCES bm.location_licenses(tenant_id,id)
);
CREATE INDEX license_reminders_due ON bm.license_reminder_events(scheduled_at,id) WHERE status='scheduled';
CREATE TABLE bm.license_deliveries (
  tenant_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), event_id uuid NOT NULL, recipient_id uuid NOT NULL,
  channel text NOT NULL CHECK(channel IN('email','push')), subscription_id uuid,
  status text NOT NULL DEFAULT 'queued' CHECK(status IN('queued','attempted','accepted','unknown','failed','suppressed')),
  attempts integer NOT NULL DEFAULT 0 CHECK(attempts>=0), retry_count integer NOT NULL DEFAULT 0 CHECK(retry_count BETWEEN 0 AND 3), token uuid, principal text,
  lease_expires_at timestamptz, available_at timestamptz NOT NULL DEFAULT clock_timestamp(), outcome text,
  PRIMARY KEY(tenant_id,id), UNIQUE NULLS NOT DISTINCT(tenant_id,event_id,recipient_id,channel,subscription_id),
  FOREIGN KEY(tenant_id,event_id) REFERENCES bm.license_reminder_events(tenant_id,id),
  FOREIGN KEY(tenant_id,recipient_id) REFERENCES bm.tenant_memberships(tenant_id,id),
  FOREIGN KEY(tenant_id,subscription_id) REFERENCES bm.notification_subscriptions(tenant_id,id)
);
CREATE INDEX license_delivery_due ON bm.license_deliveries(available_at,id) WHERE status IN('queued','attempted');
CREATE TABLE bm.license_delivery_attempts (
  tenant_id uuid NOT NULL, delivery_id uuid NOT NULL, attempt integer NOT NULL, token uuid NOT NULL, principal text NOT NULL,
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(), outcome text NOT NULL DEFAULT 'attempted',
  PRIMARY KEY(tenant_id,delivery_id,attempt), FOREIGN KEY(tenant_id,delivery_id) REFERENCES bm.license_deliveries(tenant_id,id)
);
DO $rls$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['location_licenses','license_history','license_readings','license_reminder_events','license_deliveries','license_delivery_attempts'] LOOP
    EXECUTE format('ALTER TABLE bm.%I ENABLE ROW LEVEL SECURITY',t);
    EXECUTE format('ALTER TABLE bm.%I FORCE ROW LEVEL SECURITY',t);
    EXECUTE format('CREATE POLICY executor ON bm.%I TO bm_queue_executor USING(true) WITH CHECK(true)',t);
    EXECUTE format('REVOKE ALL ON bm.%I FROM PUBLIC,bm_app,bm_worker',t);
    EXECUTE format('GRANT SELECT,INSERT,UPDATE ON bm.%I TO bm_queue_executor',t);
  END LOOP;
END $rls$;
REVOKE UPDATE ON bm.license_history FROM bm_queue_executor;

CREATE FUNCTION bm.license_member_allowed(t uuid,membership uuid,loc uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT bm.location_active_at(t,loc,statement_timestamp()) AND EXISTS (
    SELECT 1 FROM bm.tenant_memberships m JOIN bm_auth.users u ON u.id=m.user_id AND u.status='active'
    JOIN bm.locations l ON l.tenant_id=m.tenant_id AND l.id=loc
    WHERE m.tenant_id=t AND m.id=membership AND m.status='active'
    AND (m.role IN('primary_owner','partner') OR m.role='manager' AND EXISTS (
      SELECT 1 FROM bm.employee_location_assignments a WHERE a.tenant_id=t AND a.employee_membership_id=m.id
      AND a.location_id=loc AND a.location_role='manager' AND a.status='active'
      AND a.active_from<=(statement_timestamp() AT TIME ZONE l.timezone)::date
      AND (a.active_until IS NULL OR a.active_until>=(statement_timestamp() AT TIME ZONE l.timezone)::date))))
$$;
-- All preserved originals participate in record visibility. Restricted originals never leak via extracted metadata.
CREATE FUNCTION bm.license_record_allowed(t uuid,membership uuid,lic uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT EXISTS(SELECT 1 FROM bm.location_licenses l JOIN bm.tenant_memberships m ON m.tenant_id=l.tenant_id AND m.id=membership
    WHERE l.tenant_id=t AND l.id=lic AND bm.license_member_allowed(t,membership,l.location_id)
    AND NOT EXISTS(SELECT 1 FROM bm.license_history h LEFT JOIN bm.doc_tree(t,l.location_id) tr ON tr.id=h.document_id
      WHERE h.tenant_id=t AND h.license_id=lic AND h.document_id IS NOT NULL AND COALESCE(tr.vis,2)>CASE WHEN m.role IN('primary_owner','partner') THEN 2 ELSE 1 END))
$$;
CREATE FUNCTION bm.license_context(sid uuid,loc uuid)
RETURNS TABLE(tenant_id uuid,actor_id uuid,level integer,tz text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE c record;
BEGIN
  IF loc IS NULL THEN RAISE EXCEPTION 'License unavailable' USING ERRCODE='BM404'; END IF;
  SELECT * INTO c FROM bm.doc_ctx(sid,loc);
  IF c.level<1 THEN RAISE EXCEPTION 'License unavailable' USING ERRCODE='BM404'; END IF;
  RETURN QUERY SELECT c.tenant_id,c.actor_id,c.level,c.tz;
END $$;
CREATE FUNCTION bm.license_fields_valid(f jsonb,confirmed boolean) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE SET search_path=pg_catalog AS $$
DECLARE k text; d date;
BEGIN
  IF f IS NULL OR jsonb_typeof(f)<>'object' OR f-ARRAY['name','number','issuer','issue_date','effective_date','expiry_date','no_expiration','licensed_business','address','notes','renewal_approach','renewal_method','renewal_url','renewal_address']<>'{}'::jsonb
    OR jsonb_typeof(f->'name') IS DISTINCT FROM 'string' OR length(f->>'name')>200
    OR jsonb_typeof(f->'no_expiration') IS DISTINCT FROM 'boolean'
    OR f->>'renewal_method' NOT IN('online','in_person','other') OR f->>'renewal_method' IS NULL THEN RETURN false; END IF;
  FOREACH k IN ARRAY ARRAY['number','issuer','licensed_business','address','notes','renewal_approach','renewal_url','renewal_address'] LOOP
    IF f ? k AND jsonb_typeof(f->k) NOT IN('string','null') OR length(f->>k)>(CASE WHEN k IN('notes','renewal_approach') THEN 4000 WHEN k='renewal_url' THEN 2048 WHEN k IN('address','renewal_address') THEN 1000 ELSE 500 END) THEN RETURN false; END IF;
  END LOOP;
  IF NULLIF(f->>'renewal_url','') IS NOT NULL AND (f->>'renewal_url' !~ '^https://[^[:space:]/?#]+([/?#][^[:space:]]*)?$' OR f->>'renewal_url' ~ '^https://[^/]*@') THEN RETURN false; END IF;
  FOREACH k IN ARRAY ARRAY['issue_date','effective_date','expiry_date'] LOOP
    IF NULLIF(f->>k,'') IS NOT NULL THEN
      IF f->>k !~ '^\d{4}-\d{2}-\d{2}$' THEN RETURN false; END IF;
      d:=(f->>k)::date;
      IF to_char(d,'YYYY-MM-DD')<>f->>k THEN RETURN false; END IF;
    END IF;
  END LOOP;
  IF (f->>'no_expiration')::boolean AND NULLIF(f->>'expiry_date','') IS NOT NULL THEN RETURN false; END IF;
  IF confirmed AND (length(btrim(f->>'name'))=0 OR NOT (f->>'no_expiration')::boolean AND NULLIF(f->>'expiry_date','') IS NULL) THEN RETURN false; END IF;
  IF NULLIF(f->>'expiry_date','') IS NOT NULL AND (NULLIF(f->>'issue_date','') IS NOT NULL AND (f->>'expiry_date')::date<(f->>'issue_date')::date
    OR NULLIF(f->>'effective_date','') IS NOT NULL AND (f->>'expiry_date')::date<(f->>'effective_date')::date) THEN RETURN false; END IF;
  RETURN true;
EXCEPTION WHEN invalid_datetime_format OR datetime_field_overflow THEN RETURN false;
END $$;
CREATE FUNCTION bm.license_record(l bm.location_licenses,details boolean DEFAULT true) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE f jsonb:=COALESCE(l.draft_fields,l.current_fields); timezone text; r record; status_name text;
  h jsonb:='[]'; deliveries jsonb:='[]'; extraction jsonb;
BEGIN
  SELECT loc.timezone INTO timezone FROM bm.locations loc WHERE loc.tenant_id=l.tenant_id AND loc.id=l.location_id;
  status_name:=CASE WHEN l.current_fields IS NULL THEN 'needs_review'
    WHEN (l.current_fields->>'no_expiration')::boolean THEN 'no_expiration'
    WHEN (l.current_fields->>'expiry_date')::date<(statement_timestamp() AT TIME ZONE timezone)::date THEN 'expired'
    WHEN (l.current_fields->>'expiry_date')::date<=(statement_timestamp() AT TIME ZONE timezone)::date+COALESCE((SELECT max((x->>'days_before')::integer) FROM jsonb_array_elements(l.current_reminders) x),30) THEN 'expiring_soon'
    ELSE 'active' END;
  SELECT x.* INTO r FROM bm.license_readings x WHERE x.tenant_id=l.tenant_id AND x.license_id=l.id ORDER BY x.created_at DESC,x.id DESC LIMIT 1;
  IF FOUND THEN extraction:=jsonb_build_object('status',r.status,'problem',r.problem,'fields',r.fields); END IF;
  IF details THEN
    SELECT COALESCE(jsonb_agg(jsonb_build_object('version',x.version,'action',x.action,'created_at',bm.operations_utc_text(x.created_at),
      'created_by',u.name,'fields',x.fields,'document_id',x.document_id) ORDER BY x.version DESC),'[]') INTO h
      FROM (SELECT * FROM bm.license_history WHERE tenant_id=l.tenant_id AND license_id=l.id ORDER BY version DESC LIMIT 100) x LEFT JOIN bm_auth.users u ON u.id=x.created_by;
    SELECT COALESCE(jsonb_agg(jsonb_build_object('channel',d.channel,'status',d.status,'scheduled_at',bm.operations_utc_text(e.scheduled_at),
      'days_before',e.days_before,'recipient_name',u.name) ORDER BY e.scheduled_at DESC,d.id),'[]') INTO deliveries
      FROM (SELECT * FROM bm.license_deliveries WHERE tenant_id=l.tenant_id AND event_id IN (SELECT id FROM bm.license_reminder_events WHERE tenant_id=l.tenant_id AND license_id=l.id) ORDER BY available_at DESC LIMIT 100) d
      JOIN bm.license_reminder_events e ON e.tenant_id=d.tenant_id AND e.id=d.event_id
      JOIN bm.tenant_memberships m ON m.tenant_id=d.tenant_id AND m.id=d.recipient_id JOIN bm_auth.users u ON u.id=m.user_id;
  END IF;
  RETURN jsonb_build_object('id',l.id,'location_id',l.location_id,'version',l.version,'status',status_name,'fields',f,
    'document_id',CASE WHEN l.draft_fields IS NOT NULL THEN l.draft_document_id ELSE l.current_document_id END,
    'reminders',COALESCE(l.draft_reminders,l.current_reminders),'recipients',COALESCE(l.draft_recipients,l.current_recipients),
    'document',(SELECT jsonb_build_object('id',i.id,'name',i.name,'media_type',o.media_type) FROM bm.document_items i JOIN bm.document_objects o ON o.tenant_id=i.tenant_id AND o.id=i.object_id WHERE i.tenant_id=l.tenant_id AND i.id=CASE WHEN l.draft_fields IS NOT NULL THEN l.draft_document_id ELSE l.current_document_id END),
    'draft_renewal',l.draft_renewal,'confirmed',l.current_fields IS NOT NULL,'has_draft',l.draft_fields IS NOT NULL,
    'current',CASE WHEN l.current_fields IS NOT NULL THEN jsonb_build_object('fields',l.current_fields,'document_id',l.current_document_id,
      'reminders',l.current_reminders,'recipients',l.current_recipients,'cycle',l.cycle,'confirmed_at',bm.operations_utc_text(l.confirmed_at)) END,
    'extraction',extraction,'history',h,'deliveries',deliveries);
END $$;
CREATE FUNCTION bm.license_list(sid uuid,loc uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE c record; items jsonb; people jsonb;
BEGIN
  SELECT * INTO c FROM bm.license_context(sid,loc);
  SELECT COALESCE(jsonb_agg(bm.license_record(l,false) ORDER BY l.created_at DESC,l.id),'[]') INTO items FROM bm.location_licenses l WHERE l.tenant_id=c.tenant_id AND l.location_id=loc AND EXISTS(SELECT 1 FROM bm.tenant_memberships m WHERE m.tenant_id=c.tenant_id AND m.user_id=c.actor_id AND bm.license_record_allowed(c.tenant_id,m.id,l.id));
  SELECT COALESCE(jsonb_agg(jsonb_build_object('membership_id',m.id,'name',u.name,'email_available',u.email_verified) ORDER BY u.name,m.id),'[]') INTO people
    FROM bm.tenant_memberships m JOIN bm_auth.users u ON u.id=m.user_id WHERE m.tenant_id=c.tenant_id AND bm.license_member_allowed(c.tenant_id,m.id,loc);
  RETURN jsonb_build_object('items',items,'recipients',people,'timezone',c.tz);
END $$;
CREATE FUNCTION bm.license_get(sid uuid,loc uuid,lic uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE c record; l bm.location_licenses%ROWTYPE;
BEGIN
  SELECT * INTO c FROM bm.license_context(sid,loc);
  SELECT * INTO l FROM bm.location_licenses WHERE tenant_id=c.tenant_id AND id=lic AND location_id=loc;
  IF NOT FOUND OR NOT EXISTS(SELECT 1 FROM bm.tenant_memberships m WHERE m.tenant_id=c.tenant_id AND m.user_id=c.actor_id AND bm.license_record_allowed(c.tenant_id,m.id,l.id)) THEN RAISE EXCEPTION 'License unavailable' USING ERRCODE='BM404'; END IF;
  RETURN bm.license_record(l);
END $$;
CREATE FUNCTION bm.license_save(sid uuid,loc uuid,lic uuid,command jsonb,command_key text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE c record; l bm.location_licenses%ROWTYPE; f jsonb:=command->'fields'; reminders jsonb:=command->'reminders'; recipients jsonb:=command->'recipients';
  r jsonb; old_document uuid; doc uuid; conf boolean; renewal boolean; reschedule boolean; replay record; result jsonb; due timestamptz; action_name text; n integer;
BEGIN
  SELECT * INTO c FROM bm.license_context(sid,loc);
  IF command IS NULL OR jsonb_typeof(command)<>'object' OR command-ARRAY['expected_version','document_id','fields','reminders','recipients','confirm','renewal']<>'{}'::jsonb
    OR jsonb_typeof(command->'confirm') IS DISTINCT FROM 'boolean' OR jsonb_typeof(command->'renewal') IS DISTINCT FROM 'boolean'
    OR jsonb_typeof(reminders) IS DISTINCT FROM 'array' OR jsonb_array_length(reminders)>3
    OR jsonb_typeof(recipients) IS DISTINCT FROM 'array' OR jsonb_array_length(recipients)>100 THEN RAISE EXCEPTION 'Invalid license' USING ERRCODE='BM422'; END IF;
  conf:=(command->>'confirm')::boolean; renewal:=(command->>'renewal')::boolean;
  IF NOT bm.license_fields_valid(f,conf) THEN RAISE EXCEPTION 'Invalid license fields' USING ERRCODE='BM422'; END IF;
  FOR r IN SELECT * FROM jsonb_array_elements(reminders) LOOP
    IF jsonb_typeof(r)<>'object' OR r-ARRAY['days_before','time']<>'{}'::jsonb OR r->>'days_before' !~ '^\d{1,4}$'
      OR (r->>'days_before')::integer NOT BETWEEN 0 AND 3650 OR r->>'time' !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' OR r->>'time' IS NULL THEN
      RAISE EXCEPTION 'Invalid reminder' USING ERRCODE='BM422'; END IF;
  END LOOP;
  SELECT count(DISTINCT x->>'days_before') INTO n FROM jsonb_array_elements(reminders) x;
  IF n<>jsonb_array_length(reminders) THEN RAISE EXCEPTION 'Duplicate reminder' USING ERRCODE='BM422'; END IF;
  FOR r IN SELECT * FROM jsonb_array_elements(recipients) LOOP
    IF jsonb_typeof(r)<>'object' OR r-ARRAY['membership_id','email','app']<>'{}'::jsonb OR jsonb_typeof(r->'email') IS DISTINCT FROM 'boolean'
      OR jsonb_typeof(r->'app') IS DISTINCT FROM 'boolean' OR NOT ((r->>'email')::boolean OR (r->>'app')::boolean)
      OR NULLIF(r->>'membership_id','') IS NULL THEN RAISE EXCEPTION 'Invalid recipient' USING ERRCODE='BM422'; END IF;
  END LOOP;
  SELECT count(DISTINCT x->>'membership_id') INTO n FROM jsonb_array_elements(recipients) x;
  IF n<>jsonb_array_length(recipients) THEN RAISE EXCEPTION 'Duplicate recipient' USING ERRCODE='BM422'; END IF;
  SELECT * INTO replay FROM bm.reserve_operations_command(c.tenant_id,c.actor_id,'licenses.save',command_key,jsonb_build_object('location',loc,'license',lic,'command',command));
  IF replay.replayed THEN RETURN bm.license_get(sid,loc,(replay.stored_response->>'id')::uuid); END IF;
  FOR r IN SELECT * FROM jsonb_array_elements(recipients) LOOP
    IF NOT bm.license_member_allowed(c.tenant_id,(r->>'membership_id')::uuid,loc) THEN RAISE EXCEPTION 'Invalid recipient' USING ERRCODE='BM422'; END IF;
  END LOOP;
  doc:=NULLIF(command->>'document_id','')::uuid;
  IF doc IS NOT NULL THEN
    PERFORM 1 FROM bm.document_items i JOIN bm.doc_tree(c.tenant_id,loc) tr ON tr.id=i.id WHERE i.tenant_id=c.tenant_id AND i.id=doc
      AND i.location_id=loc AND i.kind='file' AND i.deleted_at IS NULL AND tr.vis BETWEEN 1 AND c.level AND (NOT tr.archived OR EXISTS(SELECT 1 FROM bm.license_history h WHERE h.tenant_id=c.tenant_id AND h.license_id=lic AND h.document_id=doc)) FOR UPDATE OF i;
    IF NOT FOUND THEN RAISE EXCEPTION 'License document unavailable' USING ERRCODE='BM404'; END IF;
  END IF;
  IF doc IS NOT NULL THEN
    UPDATE bm.document_items SET visibility='managers' WHERE tenant_id=c.tenant_id AND id=doc AND visibility='everyone';
  END IF;
  IF lic IS NOT NULL THEN
    SELECT * INTO l FROM bm.location_licenses WHERE tenant_id=c.tenant_id AND id=lic AND location_id=loc FOR UPDATE;
    IF NOT FOUND OR NOT EXISTS(SELECT 1 FROM bm.tenant_memberships m WHERE m.tenant_id=c.tenant_id AND m.user_id=c.actor_id AND bm.license_record_allowed(c.tenant_id,m.id,l.id)) THEN RAISE EXCEPTION 'License unavailable' USING ERRCODE='BM404'; END IF;
  END IF;
  IF lic IS NULL THEN
    IF command->>'expected_version' IS NOT NULL OR renewal THEN RAISE EXCEPTION 'Invalid license version' USING ERRCODE='BM422'; END IF;
    INSERT INTO bm.location_licenses(tenant_id,location_id,created_by) VALUES(c.tenant_id,loc,c.actor_id) RETURNING * INTO l;
  ELSE
    IF (command->>'expected_version')::integer IS DISTINCT FROM l.version THEN RAISE EXCEPTION 'License changed' USING ERRCODE='BM409'; END IF;
    l.version:=l.version+1;
  END IF;
  renewal:=renewal OR l.draft_renewal;
  old_document:=COALESCE(l.draft_document_id,l.current_document_id);
  UPDATE bm.license_readings SET status='stale',problem='record_changed',token=NULL,lease_expires_at=NULL
    WHERE tenant_id=l.tenant_id AND license_id=l.id AND status IN('queued','reading');
  action_name:=CASE WHEN conf THEN CASE WHEN l.current_fields IS NULL THEN 'confirmed' WHEN renewal THEN 'renewed' ELSE 'updated' END ELSE 'draft_saved' END;
  IF conf THEN
    reschedule:=l.current_fields IS NULL OR renewal OR l.current_fields->>'expiry_date' IS DISTINCT FROM f->>'expiry_date'
      OR l.current_fields->>'no_expiration' IS DISTINCT FROM f->>'no_expiration' OR l.current_reminders IS DISTINCT FROM reminders OR l.current_recipients IS DISTINCT FROM recipients;
    l.current_fields:=f; l.current_document_id:=doc; l.current_reminders:=reminders; l.current_recipients:=recipients;
    l.confirmed_at:=clock_timestamp(); l.cycle:=l.cycle+CASE WHEN reschedule THEN 1 ELSE 0 END; l.draft_fields:=NULL; l.draft_document_id:=NULL; l.draft_reminders:=NULL; l.draft_recipients:=NULL; l.draft_renewal:=false;
    IF reschedule THEN
    UPDATE bm.license_reminder_events SET status='cancelled' WHERE tenant_id=l.tenant_id AND license_id=l.id AND status='scheduled';
    UPDATE bm.license_deliveries SET status=CASE WHEN status='attempted' THEN 'unknown' ELSE 'suppressed' END,outcome='record_changed'
      WHERE tenant_id=l.tenant_id AND event_id IN(SELECT id FROM bm.license_reminder_events WHERE tenant_id=l.tenant_id AND license_id=l.id) AND status IN('queued','attempted');
    IF NOT (f->>'no_expiration')::boolean THEN
      FOR r IN SELECT * FROM jsonb_array_elements(reminders) LOOP
        due:=(((f->>'expiry_date')::date-(r->>'days_before')::integer)+(r->>'time')::time) AT TIME ZONE c.tz;
        -- Newly saved dates in the past are not backfilled. A worker outage preserves already scheduled events.
        INSERT INTO bm.license_reminder_events(tenant_id,license_id,cycle,license_version,days_before,scheduled_at,status)
          VALUES(l.tenant_id,l.id,l.cycle,l.version,(r->>'days_before')::integer,due,CASE WHEN due<clock_timestamp() THEN 'cancelled' ELSE 'scheduled' END);
      END LOOP;
    END IF;
    END IF;
  ELSE
    l.draft_fields:=f; l.draft_renewal:=renewal; l.draft_document_id:=doc; l.draft_reminders:=reminders; l.draft_recipients:=recipients;
  END IF;
  UPDATE bm.location_licenses SET version=l.version,cycle=l.cycle,current_fields=l.current_fields,current_document_id=l.current_document_id,
    current_reminders=l.current_reminders,current_recipients=l.current_recipients,confirmed_at=l.confirmed_at,draft_fields=l.draft_fields,
    draft_document_id=l.draft_document_id,draft_reminders=l.draft_reminders,draft_recipients=l.draft_recipients,draft_renewal=l.draft_renewal,updated_at=clock_timestamp()
    WHERE tenant_id=l.tenant_id AND id=l.id RETURNING * INTO l;
  INSERT INTO bm.license_history(tenant_id,license_id,version,action,fields,document_id,reminders,recipients,created_by)
    VALUES(l.tenant_id,l.id,l.version,action_name,f,doc,reminders,recipients,c.actor_id);
  FOR r IN SELECT * FROM jsonb_array_elements(recipients) LOOP
    IF NOT bm.license_record_allowed(c.tenant_id,(r->>'membership_id')::uuid,l.id) THEN RAISE EXCEPTION 'Recipient cannot access license document' USING ERRCODE='BM422'; END IF;
  END LOOP;
  IF NOT conf AND doc IS NOT NULL AND doc IS DISTINCT FROM old_document THEN
    INSERT INTO bm.license_readings(tenant_id,license_id,document_id,expected_version,created_by) VALUES(l.tenant_id,l.id,doc,l.version,c.actor_id);
  END IF;
  PERFORM bm.doc_audit(c.tenant_id,loc,c.actor_id,'license.'||action_name,l.id,jsonb_build_object('version',l.version));
  result:=bm.license_record(l);
  PERFORM bm.complete_operations_command(c.tenant_id,c.actor_id,'licenses.save',command_key,result);
  RETURN result;
END $$;
CREATE FUNCTION bm.license_document(sid uuid,loc uuid,lic uuid,doc uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE c record; result jsonb;
BEGIN
  SELECT * INTO c FROM bm.license_context(sid,loc);
  IF NOT EXISTS(SELECT 1 FROM bm.location_licenses l JOIN bm.tenant_memberships m ON m.tenant_id=l.tenant_id AND m.user_id=c.actor_id WHERE l.tenant_id=c.tenant_id AND l.location_id=loc AND l.id=lic AND bm.license_record_allowed(c.tenant_id,m.id,lic))
    OR NOT EXISTS(SELECT 1 FROM bm.license_history h WHERE h.tenant_id=c.tenant_id AND h.license_id=lic AND h.document_id=doc) THEN RAISE EXCEPTION 'License document unavailable' USING ERRCODE='BM404'; END IF;
  SELECT jsonb_build_object('tenant_id',o.tenant_id,'object_id',o.id,'object_version',1,'storage_key',o.storage_key,
    'provider_object_version',o.provider_object_version,'byte_size',o.byte_size,'sha256',o.checksum_sha256,'media_type',o.media_type,'name',i.name)
    INTO result FROM bm.document_items i JOIN bm.document_objects o ON o.tenant_id=i.tenant_id AND o.id=i.object_id WHERE i.tenant_id=c.tenant_id AND i.id=doc;
  IF result IS NULL THEN RAISE EXCEPTION 'License document unavailable' USING ERRCODE='BM404'; END IF;
  RETURN result;
END $$;
-- A linked original cannot be exposed through the general Documents surface or hard-deleted. Archive is safe;
-- license_document checks current license authority and retains the original independently of folder browsing.
CREATE FUNCTION bm.license_document_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF EXISTS(SELECT 1 FROM bm.license_history h WHERE h.tenant_id=OLD.tenant_id AND h.document_id=OLD.id)
    AND (TG_OP='DELETE' OR NEW.object_id IS DISTINCT FROM OLD.object_id OR NEW.location_id IS DISTINCT FROM OLD.location_id
      OR NEW.visibility='everyone' OR NEW.deleted_at IS NOT NULL) THEN
    RAISE EXCEPTION 'License original is retained' USING ERRCODE='BM409';
  END IF;
  IF (TG_OP='DELETE' OR NEW.deleted_at IS NOT NULL) AND EXISTS(SELECT 1 FROM bm.license_history h JOIN bm.document_items i ON i.tenant_id=h.tenant_id AND i.id=h.document_id JOIN bm.doc_tree(i.tenant_id,i.location_id) tr ON tr.id=i.id WHERE h.tenant_id=OLD.tenant_id AND OLD.id=ANY(tr.path)) THEN
    RAISE EXCEPTION 'License original is retained' USING ERRCODE='BM409';
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER license_document_guard BEFORE UPDATE OR DELETE ON bm.document_items FOR EACH ROW EXECUTE FUNCTION bm.license_document_guard();

CREATE FUNCTION bm.license_read_claim() RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE p text:=bm.queue_worker_principal(); r bm.license_readings%ROWTYPE; l bm.location_licenses%ROWTYPE; document jsonb;
BEGIN
  SELECT * INTO r FROM bm.license_readings x WHERE x.status IN('queued','reading') AND x.available_at<=clock_timestamp()
    AND (x.status='queued' OR x.lease_expires_at<=clock_timestamp()) ORDER BY x.available_at,x.id LIMIT 1 FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN RETURN jsonb_build_object('status','idle'); END IF;
  PERFORM set_config('app.tenant_id',r.tenant_id::text,true);
  SELECT * INTO l FROM bm.location_licenses WHERE tenant_id=r.tenant_id AND id=r.license_id FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN RETURN jsonb_build_object('status','idle'); END IF;
  IF r.expected_version<>l.version OR r.document_id IS DISTINCT FROM l.draft_document_id
    OR NOT EXISTS(SELECT 1 FROM bm.tenant_memberships m WHERE m.tenant_id=r.tenant_id AND m.user_id=r.created_by AND bm.license_record_allowed(m.tenant_id,m.id,l.id)) THEN
    UPDATE bm.license_readings SET status='stale',problem='record_changed' WHERE tenant_id=r.tenant_id AND id=r.id;
    RETURN jsonb_build_object('status','idle');
  END IF;
  IF r.attempts>=3 THEN
    UPDATE bm.license_readings SET status='failed',problem='unreadable' WHERE tenant_id=r.tenant_id AND id=r.id;
    RETURN jsonb_build_object('status','idle');
  END IF;
  UPDATE bm.license_readings SET status='reading',attempts=attempts+1,token=gen_random_uuid(),principal=p,lease_expires_at=clock_timestamp()+interval '90 seconds'
    WHERE tenant_id=r.tenant_id AND id=r.id RETURNING * INTO r;
  SELECT jsonb_build_object('object_id',o.id,'storage_key',o.storage_key,'provider_object_version',o.provider_object_version,'byte_size',o.byte_size,
    'sha256',o.checksum_sha256,'media_type',o.media_type,'name',i.name) INTO document
    FROM bm.document_items i JOIN bm.document_objects o ON o.tenant_id=i.tenant_id AND o.id=i.object_id WHERE i.tenant_id=r.tenant_id AND i.id=r.document_id;
  RETURN jsonb_build_object('status','claimed','id',r.id,'license_id',r.license_id,'token',r.token,'tenant_id',r.tenant_id,'document',document);
END $$;
CREATE FUNCTION bm.license_read_authorize(reading uuid,lease uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE p text:=bm.queue_worker_principal(); r bm.license_readings%ROWTYPE; l bm.location_licenses%ROWTYPE; document jsonb;
BEGIN
  SELECT * INTO r FROM bm.license_readings WHERE id=reading AND token=lease AND principal=p AND status='reading' AND lease_expires_at>clock_timestamp() FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('status','suppressed'); END IF;
  SELECT * INTO l FROM bm.location_licenses WHERE tenant_id=r.tenant_id AND id=r.license_id;
  IF l.version<>r.expected_version OR l.draft_document_id IS DISTINCT FROM r.document_id
    OR NOT EXISTS(SELECT 1 FROM bm.tenant_memberships m WHERE m.tenant_id=r.tenant_id AND m.user_id=r.created_by AND bm.license_record_allowed(m.tenant_id,m.id,l.id)) THEN
    UPDATE bm.license_readings SET status='stale',problem='record_changed' WHERE tenant_id=r.tenant_id AND id=r.id;
    RETURN jsonb_build_object('status','suppressed');
  END IF;
  SELECT jsonb_build_object('object_id',o.id,'storage_key',o.storage_key,'provider_object_version',o.provider_object_version,'byte_size',o.byte_size,
    'sha256',o.checksum_sha256,'media_type',o.media_type,'name',i.name) INTO document
    FROM bm.document_items i JOIN bm.document_objects o ON o.tenant_id=i.tenant_id AND o.id=i.object_id WHERE i.tenant_id=r.tenant_id AND i.id=r.document_id;
  RETURN jsonb_build_object('status','claimed','id',r.id,'license_id',r.license_id,'token',r.token,'tenant_id',r.tenant_id,'document',document);
END $$;
CREATE FUNCTION bm.license_read_settle(reading uuid,lease uuid,result jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE p text:=bm.queue_worker_principal(); r bm.license_readings%ROWTYPE; l bm.location_licenses%ROWTYPE; f jsonb; candidate jsonb;
BEGIN
  SELECT * INTO r FROM bm.license_readings WHERE id=reading AND token=lease AND principal=p AND status='reading' AND lease_expires_at>clock_timestamp() FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('status','stale'); END IF;
  SELECT * INTO l FROM bm.location_licenses WHERE tenant_id=r.tenant_id AND id=r.license_id FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN RETURN jsonb_build_object('status','retryable'); END IF;
  IF l.version<>r.expected_version OR l.draft_document_id IS DISTINCT FROM r.document_id
    OR NOT EXISTS(SELECT 1 FROM bm.tenant_memberships m WHERE m.tenant_id=r.tenant_id AND m.user_id=r.created_by AND bm.license_record_allowed(m.tenant_id,m.id,l.id)) THEN
    UPDATE bm.license_readings SET status='stale',problem='record_changed' WHERE tenant_id=r.tenant_id AND id=r.id;
    RETURN jsonb_build_object('status','stale');
  END IF;
  IF result->>'ok' IS DISTINCT FROM 'true' OR jsonb_typeof(result->'fields') IS DISTINCT FROM 'object' THEN
    UPDATE bm.license_readings SET status=CASE WHEN result->>'problem'='wrong_paper' OR attempts>=3 THEN 'failed' ELSE 'queued' END,
      problem=CASE WHEN result->>'problem'='wrong_paper' THEN 'wrong_paper' ELSE 'unreadable' END,available_at=clock_timestamp()+interval '30 seconds',token=NULL,lease_expires_at=NULL
      WHERE tenant_id=r.tenant_id AND id=r.id RETURNING * INTO r;
    RETURN jsonb_build_object('status',CASE WHEN r.status='queued' THEN 'retryable' ELSE 'failed' END);
  END IF;
  -- Only printed license fields are accepted. User-entered renewal instructions are immutable to this reader.
  SELECT COALESCE(jsonb_object_agg(key,value),'{}') INTO candidate FROM jsonb_each(result->'fields')
    WHERE key=ANY(ARRAY['name','number','issuer','issue_date','effective_date','expiry_date','no_expiration','licensed_business','address','notes']);
  f:=l.draft_fields||candidate||jsonb_build_object('name',COALESCE(candidate->>'name',''),'no_expiration',CASE WHEN jsonb_typeof(candidate->'no_expiration')='boolean' THEN (candidate->>'no_expiration')::boolean ELSE false END);
  IF NOT bm.license_fields_valid(f,false) THEN
    UPDATE bm.license_readings SET status='failed',problem='unreadable',fields=candidate WHERE tenant_id=r.tenant_id AND id=r.id;
    RETURN jsonb_build_object('status','failed');
  END IF;
  UPDATE bm.license_readings SET status='read',fields=candidate,problem=NULL,token=NULL,lease_expires_at=NULL WHERE tenant_id=r.tenant_id AND id=r.id;
  UPDATE bm.location_licenses SET draft_fields=f,version=version+1,updated_at=clock_timestamp() WHERE tenant_id=l.tenant_id AND id=l.id RETURNING * INTO l;
  INSERT INTO bm.license_history(tenant_id,license_id,version,action,fields,document_id,reminders,recipients)
    VALUES(l.tenant_id,l.id,l.version,'extracted',f,l.draft_document_id,l.draft_reminders,l.draft_recipients);
  RETURN jsonb_build_object('status','read');
END $$;
CREATE FUNCTION bm.license_reminders_schedule() RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE p text:=bm.queue_worker_principal(); e bm.license_reminder_events%ROWTYPE; l bm.location_licenses%ROWTYPE; recipient jsonb; s record; n bm.notification_inbox%ROWTYPE;
BEGIN
  SELECT * INTO e FROM bm.license_reminder_events x WHERE x.status='scheduled' AND x.scheduled_at<=clock_timestamp()
    ORDER BY x.scheduled_at,x.id LIMIT 1 FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN RETURN jsonb_build_object('status','idle'); END IF;
  PERFORM set_config('app.tenant_id',e.tenant_id::text,true);
  SELECT * INTO l FROM bm.location_licenses WHERE tenant_id=e.tenant_id AND id=e.license_id FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN RETURN jsonb_build_object('status','idle'); END IF;
  IF l.cycle<>e.cycle OR NOT bm.location_active_at(l.tenant_id,l.location_id,clock_timestamp()) THEN
    UPDATE bm.license_reminder_events SET status='cancelled' WHERE tenant_id=e.tenant_id AND id=e.id;
    RETURN jsonb_build_object('status','processed');
  END IF;
  -- Match canonical financial writers and notification fanout: location FK
  -- protection must precede every recipient inbox advisory lock.
  PERFORM location.id FROM bm.locations location WHERE location.tenant_id=l.tenant_id AND location.id=l.location_id FOR KEY SHARE;
  FOR recipient IN SELECT * FROM jsonb_array_elements(l.current_recipients) LOOP
    IF NOT bm.license_record_allowed(l.tenant_id,(recipient->>'membership_id')::uuid,l.id) THEN CONTINUE; END IF;
    IF (recipient->>'email')::boolean THEN
      INSERT INTO bm.license_deliveries(tenant_id,event_id,recipient_id,channel) VALUES(e.tenant_id,e.id,(recipient->>'membership_id')::uuid,'email') ON CONFLICT DO NOTHING;
    END IF;
    IF (recipient->>'app')::boolean THEN
      PERFORM pg_advisory_xact_lock(hashtextextended('inbox:'||(recipient->>'membership_id'),0));
      INSERT INTO bm.notification_inbox(tenant_id,recipient_id,location_id,source_key,kind,target_type,target_id,actor,sequence)
        VALUES(e.tenant_id,(recipient->>'membership_id')::uuid,l.location_id,'license:'||e.id::text,'license_expiry','license_reminder',e.id,
          jsonb_build_object('kind','service','service','license-reminders'),(SELECT COALESCE(max(i.sequence),0)+1 FROM bm.notification_inbox i WHERE i.tenant_id=e.tenant_id AND i.recipient_id=(recipient->>'membership_id')::uuid))
        ON CONFLICT DO NOTHING RETURNING * INTO n;
      FOR s IN SELECT x.id FROM bm.notification_subscriptions x JOIN bm.notification_preferences pref ON pref.tenant_id=x.tenant_id AND pref.recipient_id=x.recipient_id AND pref.push_opt_in
        JOIN bm_auth.sessions session ON session.id=x.session_id AND session.expires_at>clock_timestamp() AND session.selected_tenant_id=e.tenant_id AND session.selected_support_grant_id IS NULL
        WHERE x.tenant_id=e.tenant_id AND x.recipient_id=(recipient->>'membership_id')::uuid AND x.active LOOP
        INSERT INTO bm.license_deliveries(tenant_id,event_id,recipient_id,channel,subscription_id) VALUES(e.tenant_id,e.id,(recipient->>'membership_id')::uuid,'push',s.id) ON CONFLICT DO NOTHING;
      END LOOP;
    END IF;
  END LOOP;
  UPDATE bm.license_reminder_events SET status='processed' WHERE tenant_id=e.tenant_id AND id=e.id;
  RETURN jsonb_build_object('status','processed');
END $$;
CREATE FUNCTION bm.license_delivery_authorize(delivery uuid,lease uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE p text:=bm.queue_worker_principal(); d bm.license_deliveries%ROWTYPE; e bm.license_reminder_events%ROWTYPE; l bm.location_licenses%ROWTYPE;
  recipient jsonb; email_value text; sub jsonb; loc_name text;
BEGIN
  SELECT * INTO d FROM bm.license_deliveries WHERE id=delivery AND token=lease AND principal=p AND status IN('queued','attempted') AND lease_expires_at>clock_timestamp() FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('status','suppressed'); END IF;
  SELECT * INTO STRICT e FROM bm.license_reminder_events WHERE tenant_id=d.tenant_id AND id=d.event_id;
  SELECT * INTO STRICT l FROM bm.location_licenses WHERE tenant_id=e.tenant_id AND id=e.license_id;
  SELECT x INTO recipient FROM jsonb_array_elements(l.current_recipients) x WHERE x->>'membership_id'=d.recipient_id::text;
  IF e.cycle<>l.cycle OR NOT bm.license_record_allowed(l.tenant_id,d.recipient_id,l.id) OR recipient IS NULL
    OR NOT COALESCE((recipient->>CASE WHEN d.channel='email' THEN 'email' ELSE 'app' END)::boolean,false) THEN
    UPDATE bm.license_deliveries SET status='suppressed',outcome='not_authorized' WHERE tenant_id=d.tenant_id AND id=d.id;
    RETURN jsonb_build_object('status','suppressed');
  END IF;
  IF d.channel='email' THEN
    SELECT u.email INTO email_value FROM bm.tenant_memberships m JOIN bm_auth.users u ON u.id=m.user_id AND u.status='active' AND u.email_verified WHERE m.tenant_id=d.tenant_id AND m.id=d.recipient_id AND m.status='active';
    IF email_value IS NULL THEN
      UPDATE bm.license_deliveries SET status='suppressed',outcome='email_unverified' WHERE tenant_id=d.tenant_id AND id=d.id;
      RETURN jsonb_build_object('status','suppressed');
    END IF;
  ELSE
    SELECT jsonb_build_object('endpoint',s.endpoint,'keys',jsonb_build_object('p256dh',s.p256dh,'auth',s.auth)) INTO sub
      FROM bm.notification_subscriptions s JOIN bm.notification_preferences pref ON pref.tenant_id=s.tenant_id AND pref.recipient_id=s.recipient_id AND pref.push_opt_in
      JOIN bm_auth.sessions session ON session.id=s.session_id AND session.expires_at>clock_timestamp() AND session.selected_tenant_id=d.tenant_id AND session.selected_support_grant_id IS NULL
      WHERE s.tenant_id=d.tenant_id AND s.id=d.subscription_id AND s.active;
    IF sub IS NULL THEN
      UPDATE bm.license_deliveries SET status='suppressed',outcome='push_unavailable' WHERE tenant_id=d.tenant_id AND id=d.id;
      RETURN jsonb_build_object('status','suppressed');
    END IF;
  END IF;
  IF d.status='queued' THEN
    UPDATE bm.license_deliveries SET status='attempted',attempts=attempts+1 WHERE tenant_id=d.tenant_id AND id=d.id RETURNING * INTO d;
    INSERT INTO bm.license_delivery_attempts(tenant_id,delivery_id,attempt,token,principal) VALUES(d.tenant_id,d.id,d.attempts,d.token,p);
  END IF;
  SELECT name INTO loc_name FROM bm.locations WHERE tenant_id=l.tenant_id AND id=l.location_id;
  RETURN jsonb_build_object('status','claimed','id',d.id,'token',d.token,'channel',d.channel,'email',email_value,'subscription',sub,
    'license_id',l.id,'location_id',l.location_id,'location_name',loc_name,'license_name',l.current_fields->>'name','expiry_date',l.current_fields->>'expiry_date','days_before',e.days_before);
END $$;
CREATE FUNCTION bm.license_delivery_claim() RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE p text:=bm.queue_worker_principal(); d bm.license_deliveries%ROWTYPE;
BEGIN
  SELECT * INTO d FROM bm.license_deliveries x WHERE x.status IN('queued','attempted') AND x.available_at<=clock_timestamp()
    AND (x.lease_expires_at IS NULL OR x.lease_expires_at<=clock_timestamp()) ORDER BY x.available_at,x.id LIMIT 1 FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN RETURN jsonb_build_object('status','idle'); END IF;
  IF d.status='attempted' THEN
    UPDATE bm.license_deliveries SET status='unknown',outcome='lease_expired' WHERE tenant_id=d.tenant_id AND id=d.id;
    UPDATE bm.license_delivery_attempts SET outcome='unknown' WHERE tenant_id=d.tenant_id AND delivery_id=d.id AND attempt=d.attempts;
    RETURN jsonb_build_object('status','unknown');
  END IF;
  UPDATE bm.license_deliveries SET token=gen_random_uuid(),principal=p,lease_expires_at=clock_timestamp()+interval '45 seconds'
    WHERE tenant_id=d.tenant_id AND id=d.id RETURNING * INTO d;
  -- Claim returns the envelope but authorize rechecks immediately before send. Marking attempted here is conservative:
  -- a crash between these boundaries becomes unknown and is never blindly resent.
  RETURN bm.license_delivery_authorize(d.id,d.token);
END $$;
CREATE FUNCTION bm.license_delivery_settle(delivery uuid,lease uuid,result text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE p text:=bm.queue_worker_principal(); d bm.license_deliveries%ROWTYPE; state text;
BEGIN
  IF result NOT IN('accepted','retryable','invalid_endpoint','unknown','unconfigured') OR result IS NULL THEN RAISE EXCEPTION 'Invalid outcome' USING ERRCODE='BM422'; END IF;
  SELECT * INTO d FROM bm.license_deliveries WHERE id=delivery AND token=lease AND principal=p AND status='attempted' FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  state:=CASE WHEN result='accepted' THEN 'accepted' WHEN result='unknown' THEN 'unknown' WHEN result='invalid_endpoint' THEN 'failed'
    WHEN result='retryable' AND d.retry_count+1>=3 THEN 'failed' ELSE 'queued' END;
  UPDATE bm.license_delivery_attempts SET outcome=result WHERE tenant_id=d.tenant_id AND delivery_id=d.id AND attempt=d.attempts;
  UPDATE bm.license_deliveries SET status=state,outcome=result,retry_count=retry_count+CASE WHEN result='retryable' THEN 1 ELSE 0 END,available_at=clock_timestamp()+CASE WHEN result='unconfigured' THEN interval '5 minutes' WHEN result='retryable' THEN make_interval(secs=>power(2,least(d.retry_count+1,3))::integer) ELSE interval '0 seconds' END,
    token=NULL,lease_expires_at=NULL WHERE tenant_id=d.tenant_id AND id=d.id;
  IF result='invalid_endpoint' AND d.subscription_id IS NOT NULL THEN
    UPDATE bm.notification_subscriptions SET active=false WHERE tenant_id=d.tenant_id AND id=d.subscription_id;
  END IF;
  RETURN true;
END $$;
CREATE FUNCTION bm.license_delivery_healthy() RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  PERFORM bm.queue_worker_principal();
  RETURN NOT EXISTS(SELECT 1 FROM bm.license_deliveries d JOIN bm.license_reminder_events e ON e.tenant_id=d.tenant_id AND e.id=d.event_id
    JOIN bm.location_licenses l ON l.tenant_id=e.tenant_id AND l.id=e.license_id AND l.cycle=e.cycle
    WHERE (d.status IN('failed','unknown') OR d.status='queued' AND d.outcome='unconfigured') AND bm.license_record_allowed(l.tenant_id,d.recipient_id,l.id));
END $$;

ALTER TABLE bm.notification_inbox DROP CONSTRAINT notification_inbox_kind_check;
ALTER TABLE bm.notification_inbox ADD CONSTRAINT notification_inbox_kind_check CHECK(kind IN(
  'correction','report_revision','pnc_issue','fuel_issue','advance','void_summary','source_failure','schedule_change','import',
  'owner_confirmation','report_replaced','pos_report_due','pos_report_missing','cash_over_limit','fuel_variance','pnc_receipt_check','schedule_autocopy',
  'clock_autostop','clock_autostop_team','clock_forced','pos_flag','pos_till_alert','fuel_invoice_missing','pos_rescan','license_expiry'));
ALTER FUNCTION bm.notification_visible(bm.notification_inbox) RENAME TO notification_visible_before_licenses;
CREATE FUNCTION bm.notification_visible(n bm.notification_inbox) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE e bm.license_reminder_events%ROWTYPE; l bm.location_licenses%ROWTYPE;
BEGIN
  IF n.kind<>'license_expiry' THEN RETURN bm.notification_visible_before_licenses(n); END IF;
  SELECT * INTO e FROM bm.license_reminder_events WHERE tenant_id=n.tenant_id AND id=n.target_id;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT * INTO l FROM bm.location_licenses WHERE tenant_id=e.tenant_id AND id=e.license_id AND location_id=n.location_id;
  RETURN FOUND AND bm.license_record_allowed(n.tenant_id,n.recipient_id,l.id);
END $$;
ALTER FUNCTION bm.notification_done(bm.notification_inbox) RENAME TO notification_done_before_licenses;
CREATE FUNCTION bm.notification_done(n bm.notification_inbox) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF n.kind<>'license_expiry' THEN RETURN bm.notification_done_before_licenses(n); END IF;
  RETURN NOT EXISTS(SELECT 1 FROM bm.license_reminder_events e JOIN bm.location_licenses l ON l.tenant_id=e.tenant_id AND l.id=e.license_id
    JOIN bm.license_history h ON h.tenant_id=e.tenant_id AND h.license_id=e.license_id AND h.version=e.license_version
    WHERE e.tenant_id=n.tenant_id AND e.id=n.target_id AND l.current_fields->>'expiry_date' IS NOT DISTINCT FROM h.fields->>'expiry_date'
      AND NOT COALESCE((l.current_fields->>'no_expiration')::boolean,false)
      AND NOT EXISTS(SELECT 1 FROM bm.license_history renewal WHERE renewal.tenant_id=e.tenant_id AND renewal.license_id=e.license_id
        AND renewal.version>e.license_version AND renewal.action='renewed'));
END $$;
ALTER FUNCTION bm.notification_action_kinds() RENAME TO notification_action_kinds_before_licenses;
CREATE FUNCTION bm.notification_action_kinds() RETURNS text[] LANGUAGE sql IMMUTABLE SET search_path=pg_catalog AS $$
  SELECT bm.notification_action_kinds_before_licenses()||ARRAY['license_expiry']
$$;
ALTER FUNCTION bm.notification_project(bm.notification_inbox) RENAME TO notification_project_before_licenses;
CREATE FUNCTION bm.notification_project(n bm.notification_inbox) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE e bm.license_reminder_events%ROWTYPE; l bm.location_licenses%ROWTYPE; loc_name text; name text;
BEGIN
  IF n.kind<>'license_expiry' THEN RETURN bm.notification_project_before_licenses(n); END IF;
  SELECT * INTO e FROM bm.license_reminder_events WHERE tenant_id=n.tenant_id AND id=n.target_id;
  SELECT * INTO l FROM bm.location_licenses WHERE tenant_id=e.tenant_id AND id=e.license_id;
  SELECT x.fields->>'name' INTO name FROM bm.license_history x WHERE x.tenant_id=l.tenant_id AND x.license_id=l.id AND x.version=e.license_version LIMIT 1;
  name:=COALESCE(name,l.current_fields->>'name','License');
  SELECT x.name INTO loc_name FROM bm.locations x WHERE x.tenant_id=n.tenant_id AND x.id=n.location_id;
  RETURN jsonb_build_object('id',n.id,'created_at',bm.operations_utc_text(n.created_at),'kind',n.kind,'title','License renewal reminder','read',n.read,
    'target_id',n.target_id,'station',loc_name,'who','Automatic','summary_line',loc_name||' · '||name,
    'details',jsonb_build_array(jsonb_build_object('label','License','value',name),jsonb_build_object('label','Reminder','value',e.days_before::text||' days before expiry')));
END $$;
ALTER FUNCTION bm.notification_detail(uuid,uuid,boolean) RENAME TO notification_detail_before_licenses;
CREATE FUNCTION bm.notification_detail(sid uuid,notification uuid,read_state boolean DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE c record; n bm.notification_inbox%ROWTYPE; e bm.license_reminder_events%ROWTYPE;
BEGIN
  SELECT * INTO c FROM bm.notification_context(sid);
  SELECT * INTO n FROM bm.notification_inbox WHERE tenant_id=c.tenant_id AND recipient_id=c.membership_id AND id=notification FOR UPDATE;
  IF NOT FOUND OR NOT bm.notification_visible(n) THEN RAISE EXCEPTION 'Notification unavailable' USING ERRCODE='BM404'; END IF;
  IF n.kind<>'license_expiry' THEN RETURN bm.notification_detail_before_licenses(sid,notification,read_state); END IF;
  IF read_state IS NOT NULL THEN UPDATE bm.notification_inbox SET read=read_state,read_at=CASE WHEN read_state THEN clock_timestamp() END WHERE tenant_id=n.tenant_id AND id=n.id; n.read:=read_state; END IF;
  SELECT * INTO STRICT e FROM bm.license_reminder_events WHERE tenant_id=n.tenant_id AND id=n.target_id;
  RETURN bm.notification_project(n)||jsonb_build_object('done',bm.notification_done(n),'action',true,
    'href','/documents/licenses?location='||n.location_id::text||'&license='||e.license_id::text);
END $$;

DO $permissions$
DECLARE f record;
BEGIN
  FOR f IN SELECT p.oid::regprocedure AS signature FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='bm' AND (p.proname LIKE 'license_%' OR p.proname IN('notification_visible','notification_done','notification_project','notification_detail','notification_action_kinds')) LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor',f.signature);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC,bm_app,bm_worker',f.signature);
  END LOOP;
END $permissions$;
GRANT EXECUTE ON FUNCTION bm.license_list(uuid,uuid),bm.license_get(uuid,uuid,uuid),bm.license_save(uuid,uuid,uuid,jsonb,text),bm.license_document(uuid,uuid,uuid,uuid),bm.notification_detail(uuid,uuid,boolean) TO bm_app;
GRANT EXECUTE ON FUNCTION bm.license_read_claim(),bm.license_read_authorize(uuid,uuid),bm.license_read_settle(uuid,uuid,jsonb),bm.license_reminders_schedule(),
  bm.license_delivery_claim(),bm.license_delivery_authorize(uuid,uuid),bm.license_delivery_settle(uuid,uuid,text),bm.license_delivery_healthy() TO bm_worker;
REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;

-- Customer portability must classify every newly introduced relation and column.
-- License data and retained outcomes are business history; worker capabilities
-- and service-principal bindings never belong in a customer archive. Original
-- license bytes already participate through the retained document catalog.
INSERT INTO bm.customer_export_registry(schema_name,table_name,columns,row_scope,actor_column,excluded_fields,reason) VALUES
  ('bm','location_licenses',ARRAY['tenant_id','id','location_id','version','cycle','current_fields','current_document_id','current_reminders','current_recipients','confirmed_at','draft_renewal','draft_fields','draft_document_id','draft_reminders','draft_recipients','created_by','created_at','updated_at']::text[],'tenant',NULL,ARRAY[]::text[],'License records, current confirmed fields, pending renewal review and source references.'),
  ('bm','license_history',ARRAY['tenant_id','license_id','version','action','fields','document_id','reminders','recipients','created_by','created_at']::text[],'tenant',NULL,ARRAY[]::text[],'Immutable license versions, renewal instructions and retained original document references.'),
  ('bm','license_readings',ARRAY['tenant_id','id','license_id','document_id','expected_version','status','fields','problem','attempts','token','principal','lease_expires_at','available_at','created_by','created_at']::text[],'tenant',NULL,ARRAY['token','principal']::text[],'License reading candidates and outcomes; worker lease capabilities and service binding excluded.'),
  ('bm','license_reminder_events',ARRAY['tenant_id','id','license_id','cycle','license_version','days_before','scheduled_at','status','created_at']::text[],'tenant',NULL,ARRAY[]::text[],'Configured license reminder occasions and preserved processing state.'),
  ('bm','license_deliveries',ARRAY['tenant_id','id','event_id','recipient_id','channel','subscription_id','status','attempts','retry_count','token','principal','lease_expires_at','available_at','outcome']::text[],'tenant',NULL,ARRAY['token','principal']::text[],'Recipient/channel delivery outcomes without worker lease capabilities or service binding.'),
  ('bm','license_delivery_attempts',ARRAY['tenant_id','delivery_id','attempt','token','principal','started_at','outcome']::text[],'tenant',NULL,ARRAY['token','principal']::text[],'Retained delivery-attempt history without worker lease capabilities or service binding.');
DO $license_export$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['location_licenses','license_history','license_readings','license_reminder_events','license_deliveries','license_delivery_attempts'] LOOP
    EXECUTE format('GRANT SELECT ON bm.%I TO bm_bootstrap_owner',table_name);
    EXECUTE format('CREATE POLICY customer_export_reader ON bm.%I FOR SELECT TO bm_bootstrap_owner USING(tenant_id=NULLIF(current_setting(''app.customer_export_tenant'',true),'''')::uuid)',table_name);
  END LOOP;
END $license_export$;
