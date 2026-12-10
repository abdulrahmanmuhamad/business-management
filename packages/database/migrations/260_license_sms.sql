-- LIC-08: Telnyx license reminders, separately enabled after provider registration.
-- Existing migrations 001–259 remain immutable.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;
CREATE TABLE bm.license_sms_contacts (
 tenant_id uuid NOT NULL, membership_id uuid NOT NULL, version integer NOT NULL DEFAULT 1,
 phone text CHECK(phone ~ '^\+1[2-9][0-9]{2}[2-9][0-9]{6}$'), verified_at timestamptz,
 consented_at timestamptz, consent_version text, stopped_at timestamptz,
 pending_phone text, challenge_id uuid, code_hash text, expires_at timestamptz, failures integer NOT NULL DEFAULT 0,
 requested_at timestamptz, request_date date, request_count integer NOT NULL DEFAULT 0,
 PRIMARY KEY(tenant_id,membership_id), FOREIGN KEY(tenant_id,membership_id) REFERENCES bm.tenant_memberships(tenant_id,id)
);
CREATE TABLE bm.license_sms_consent_events (
 tenant_id uuid NOT NULL, membership_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(),
 action text NOT NULL CHECK(action IN('verification_requested','consented','disabled','stop')),
 phone_last_four text, consent_version text, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id,id), FOREIGN KEY(tenant_id,membership_id) REFERENCES bm.tenant_memberships(tenant_id,id)
);
CREATE TABLE bm.license_sms_recipients (
 tenant_id uuid NOT NULL, license_id uuid NOT NULL, membership_id uuid NOT NULL, selected_at timestamptz NOT NULL DEFAULT clock_timestamp(), enabled boolean NOT NULL,
 PRIMARY KEY(tenant_id,license_id,membership_id), FOREIGN KEY(tenant_id,license_id) REFERENCES bm.location_licenses(tenant_id,id),
 FOREIGN KEY(tenant_id,membership_id) REFERENCES bm.tenant_memberships(tenant_id,id)
);
CREATE TABLE bm.license_sms_deliveries (
 tenant_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), event_id uuid NOT NULL, recipient_id uuid NOT NULL,
 contact_version integer NOT NULL, phone text NOT NULL,
 status text NOT NULL DEFAULT 'queued' CHECK(status IN('queued','attempted','accepted','unknown','suppressed','failed','sent','delivered','delivery_failed')),
 token uuid, principal text, lease_expires_at timestamptz, attempted_at timestamptz,
 provider_message_id uuid, provider_event_at timestamptz, error_code text,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id,id), UNIQUE(tenant_id,event_id,recipient_id),
 FOREIGN KEY(tenant_id,event_id) REFERENCES bm.license_reminder_events(tenant_id,id),
 FOREIGN KEY(tenant_id,recipient_id) REFERENCES bm.tenant_memberships(tenant_id,id)
);
CREATE UNIQUE INDEX license_sms_provider_message ON bm.license_sms_deliveries(provider_message_id) WHERE provider_message_id IS NOT NULL;
CREATE INDEX license_sms_due ON bm.license_sms_deliveries(created_at,id) WHERE status IN('queued','attempted');
CREATE TABLE bm.license_sms_receipts (id uuid PRIMARY KEY, kind text NOT NULL, received_at timestamptz NOT NULL DEFAULT clock_timestamp());
ALTER TABLE bm.location_licenses ADD COLUMN sms_revision integer NOT NULL DEFAULT 0;
ALTER TABLE bm.license_reminder_events ADD COLUMN sms_processed boolean NOT NULL DEFAULT false;
-- Events already processed before deployment never acquire a new SMS retroactively.
UPDATE bm.license_reminder_events SET sms_processed=true WHERE status<>'scheduled';
DO $$ DECLARE t text; BEGIN
 FOREACH t IN ARRAY ARRAY['license_sms_contacts','license_sms_recipients','license_sms_deliveries','license_sms_receipts','license_sms_consent_events'] LOOP
  EXECUTE format('ALTER TABLE bm.%I ENABLE ROW LEVEL SECURITY',t);
  EXECUTE format('ALTER TABLE bm.%I FORCE ROW LEVEL SECURITY',t);
  EXECUTE format('CREATE POLICY executor ON bm.%I TO bm_queue_executor USING(true) WITH CHECK(true)',t);
  EXECUTE format('REVOKE ALL ON bm.%I FROM PUBLIC,bm_app,bm_worker',t);
  EXECUTE format('GRANT SELECT,INSERT,UPDATE ON bm.%I TO bm_queue_executor',t);
 END LOOP;
END $$;
REVOKE UPDATE ON bm.license_sms_consent_events FROM bm_queue_executor;

CREATE FUNCTION bm.license_sms_context(sid uuid) RETURNS TABLE(tenant_id uuid,actor_id uuid,membership_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE c record;
BEGIN
 SELECT * INTO c FROM bm.notification_context(sid);
 IF NOT EXISTS(SELECT 1 FROM bm.tenant_memberships m WHERE m.tenant_id=c.tenant_id AND m.id=c.membership_id AND m.status='active' AND m.role IN('primary_owner','partner','manager')) THEN
  RAISE EXCEPTION 'SMS settings unavailable' USING ERRCODE='BM404';
 END IF;
 RETURN QUERY SELECT c.tenant_id,c.actor_id,c.membership_id;
END $$;
CREATE FUNCTION bm.license_sms_contact(sid uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE c record; p bm.license_sms_contacts%ROWTYPE;
BEGIN
 SELECT * INTO c FROM bm.license_sms_context(sid);
 SELECT * INTO p FROM bm.license_sms_contacts WHERE tenant_id=c.tenant_id AND membership_id=c.membership_id;
 RETURN jsonb_build_object('phone',p.phone,'verified',p.verified_at IS NOT NULL,'opted_in',p.consented_at IS NOT NULL AND p.stopped_at IS NULL,
  'challenge_id',CASE WHEN p.expires_at>clock_timestamp() THEN p.challenge_id END);
END $$;
CREATE FUNCTION bm.license_sms_request(sid uuid,phone_number text,challenge uuid,hash text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE c record; p bm.license_sms_contacts%ROWTYPE;
BEGIN
 SELECT * INTO c FROM bm.license_sms_context(sid);
 IF phone_number IS NULL OR phone_number !~ '^\+1[2-9][0-9]{2}[2-9][0-9]{6}$' OR challenge IS NULL OR hash IS NULL OR hash !~ '^[a-f0-9]{64}$' THEN RAISE EXCEPTION 'Invalid phone' USING ERRCODE='BM422'; END IF;
 INSERT INTO bm.license_sms_contacts(tenant_id,membership_id) VALUES(c.tenant_id,c.membership_id) ON CONFLICT DO NOTHING;
 SELECT * INTO p FROM bm.license_sms_contacts WHERE tenant_id=c.tenant_id AND membership_id=c.membership_id FOR UPDATE;
 IF p.requested_at>clock_timestamp()-interval '60 seconds' OR p.request_date=CURRENT_DATE AND p.request_count>=5 THEN RETURN false; END IF;
 -- Beginning a phone change stops reminders until ownership and consent are confirmed again.
 UPDATE bm.license_sms_contacts SET version=version+1,consented_at=NULL,pending_phone=phone_number,challenge_id=challenge,code_hash=hash,
  expires_at=clock_timestamp()+interval '10 minutes',failures=0,requested_at=clock_timestamp(),request_date=CURRENT_DATE,
  request_count=CASE WHEN request_date=CURRENT_DATE THEN request_count+1 ELSE 1 END WHERE tenant_id=c.tenant_id AND membership_id=c.membership_id;
 INSERT INTO bm.license_sms_consent_events(tenant_id,membership_id,action,phone_last_four) VALUES(c.tenant_id,c.membership_id,'verification_requested',right(phone_number,4));
 RETURN true;
END $$;
CREATE FUNCTION bm.license_sms_confirm(sid uuid,challenge uuid,hash text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE c record; p bm.license_sms_contacts%ROWTYPE;
BEGIN
 SELECT * INTO c FROM bm.license_sms_context(sid);
 SELECT * INTO p FROM bm.license_sms_contacts WHERE tenant_id=c.tenant_id AND membership_id=c.membership_id FOR UPDATE;
 IF NOT FOUND OR p.challenge_id IS DISTINCT FROM challenge OR p.expires_at<=clock_timestamp() OR p.expires_at IS NULL OR p.failures>=5 THEN RETURN false; END IF;
 IF p.code_hash IS DISTINCT FROM hash THEN UPDATE bm.license_sms_contacts SET failures=failures+1 WHERE tenant_id=c.tenant_id AND membership_id=c.membership_id; RETURN false; END IF;
 UPDATE bm.license_sms_contacts SET version=version+1,phone=p.pending_phone,verified_at=clock_timestamp(),consented_at=clock_timestamp(),consent_version='fuel-hub-license-sms-v1',
  stopped_at=NULL,pending_phone=NULL,challenge_id=NULL,code_hash=NULL,expires_at=NULL WHERE tenant_id=c.tenant_id AND membership_id=c.membership_id;
 INSERT INTO bm.license_sms_consent_events(tenant_id,membership_id,action,phone_last_four,consent_version) VALUES(c.tenant_id,c.membership_id,'consented',right(p.pending_phone,4),'fuel-hub-license-sms-v1');
 RETURN true;
END $$;
CREATE FUNCTION bm.license_sms_disable(sid uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE c record;
BEGIN
 SELECT * INTO c FROM bm.license_sms_context(sid);
 UPDATE bm.license_sms_contacts SET version=version+1,consented_at=NULL,stopped_at=clock_timestamp(),pending_phone=NULL,challenge_id=NULL,code_hash=NULL,expires_at=NULL
  WHERE tenant_id=c.tenant_id AND membership_id=c.membership_id;
 INSERT INTO bm.license_sms_consent_events(tenant_id,membership_id,action,phone_last_four) SELECT c.tenant_id,c.membership_id,'disabled',right(phone,4) FROM bm.license_sms_contacts WHERE tenant_id=c.tenant_id AND membership_id=c.membership_id;
 RETURN true;
END $$;

CREATE FUNCTION bm.license_sms_settings(sid uuid,loc uuid,lic uuid,expected_version integer DEFAULT NULL,members jsonb DEFAULT NULL,expected_revision integer DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE c record; l bm.location_licenses%ROWTYPE; m uuid; people jsonb;
BEGIN
 SELECT * INTO c FROM bm.license_context(sid,loc);
 -- The license getter includes all retained source visibility and current membership checks.
 PERFORM bm.license_get(sid,loc,lic);
 SELECT * INTO l FROM bm.location_licenses WHERE tenant_id=c.tenant_id AND id=lic FOR UPDATE;
 IF members IS NOT NULL THEN
  IF expected_version IS DISTINCT FROM l.version OR expected_revision IS DISTINCT FROM l.sms_revision OR l.confirmed_at IS NULL THEN RAISE EXCEPTION 'License changed' USING ERRCODE='BM409'; END IF;
  IF jsonb_typeof(members)<>'array' OR jsonb_array_length(members)>100 THEN RAISE EXCEPTION 'Invalid SMS recipients' USING ERRCODE='BM422'; END IF;
  UPDATE bm.license_sms_recipients SET enabled=false WHERE tenant_id=c.tenant_id AND license_id=lic AND NOT members @> jsonb_build_array(membership_id::text);
  FOR m IN SELECT value::uuid FROM jsonb_array_elements_text(members) LOOP
   IF NOT bm.license_record_allowed(c.tenant_id,m,lic) OR NOT EXISTS(SELECT 1 FROM bm.license_sms_contacts p WHERE p.tenant_id=c.tenant_id AND p.membership_id=m AND p.verified_at IS NOT NULL AND p.consented_at IS NOT NULL AND p.stopped_at IS NULL) THEN
    RAISE EXCEPTION 'Recipient must enable SMS first' USING ERRCODE='BM422';
   END IF;
   INSERT INTO bm.license_sms_recipients(tenant_id,license_id,membership_id,enabled) VALUES(c.tenant_id,lic,m,true)
    ON CONFLICT(tenant_id,license_id,membership_id) DO UPDATE SET enabled=true,selected_at=CASE WHEN bm.license_sms_recipients.enabled THEN bm.license_sms_recipients.selected_at ELSE clock_timestamp() END;
  END LOOP;
  UPDATE bm.location_licenses SET sms_revision=sms_revision+1 WHERE tenant_id=c.tenant_id AND id=lic RETURNING * INTO l;
  PERFORM bm.doc_audit(c.tenant_id,loc,c.actor_id,'license.sms_recipients',lic,jsonb_build_object('count',jsonb_array_length(members)));
 END IF;
 SELECT COALESCE(jsonb_agg(jsonb_build_object('membership_id',m.id,'name',u.name,'available',p.verified_at IS NOT NULL AND p.consented_at IS NOT NULL AND p.stopped_at IS NULL,
  'selected',COALESCE(r.enabled,false)) ORDER BY u.name,m.id),'[]') INTO people FROM bm.tenant_memberships m JOIN bm_auth.users u ON u.id=m.user_id
  LEFT JOIN bm.license_sms_contacts p ON p.tenant_id=m.tenant_id AND p.membership_id=m.id
  LEFT JOIN bm.license_sms_recipients r ON r.tenant_id=m.tenant_id AND r.license_id=lic AND r.membership_id=m.id
  WHERE m.tenant_id=c.tenant_id AND bm.license_record_allowed(c.tenant_id,m.id,lic);
 RETURN jsonb_build_object('version',l.version,'revision',l.sms_revision,'recipients',people,'deliveries',(SELECT COALESCE(jsonb_agg(jsonb_build_object('status',d.status,'error_code',d.error_code,'created_at',bm.operations_utc_text(d.created_at)) ORDER BY d.created_at DESC),'[]') FROM
  (SELECT x.status,x.error_code,x.created_at FROM bm.license_sms_deliveries x JOIN bm.license_reminder_events e ON e.tenant_id=x.tenant_id AND e.id=x.event_id WHERE e.tenant_id=c.tenant_id AND e.license_id=lic ORDER BY x.created_at DESC LIMIT 100) d));
END $$;

CREATE FUNCTION bm.license_sms_schedule() RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE e bm.license_reminder_events%ROWTYPE; l bm.location_licenses%ROWTYPE;
BEGIN
 PERFORM bm.queue_worker_principal();
 SELECT * INTO e FROM bm.license_reminder_events WHERE status='processed' AND NOT sms_processed ORDER BY scheduled_at,id LIMIT 1 FOR UPDATE SKIP LOCKED;
 IF NOT FOUND THEN RETURN false; END IF;
 SELECT * INTO l FROM bm.location_licenses WHERE tenant_id=e.tenant_id AND id=e.license_id FOR UPDATE SKIP LOCKED;
 IF NOT FOUND THEN RETURN false; END IF;
 IF l.cycle=e.cycle AND bm.location_active_at(l.tenant_id,l.location_id,clock_timestamp()) THEN
  INSERT INTO bm.license_sms_deliveries(tenant_id,event_id,recipient_id,contact_version,phone)
  SELECT e.tenant_id,e.id,p.membership_id,p.version,p.phone FROM bm.license_sms_recipients r JOIN bm.license_sms_contacts p ON p.tenant_id=r.tenant_id AND p.membership_id=r.membership_id
   WHERE r.tenant_id=e.tenant_id AND r.license_id=e.license_id AND r.enabled AND r.selected_at<=e.scheduled_at AND p.consented_at<=e.scheduled_at AND p.verified_at IS NOT NULL AND p.stopped_at IS NULL
    AND bm.license_record_allowed(l.tenant_id,p.membership_id,l.id) ON CONFLICT DO NOTHING;
 END IF;
 UPDATE bm.license_reminder_events SET sms_processed=true WHERE tenant_id=e.tenant_id AND id=e.id;
 RETURN true;
END $$;
CREATE FUNCTION bm.license_sms_authorize(delivery uuid,lease uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE p text:=bm.queue_worker_principal(); d bm.license_sms_deliveries%ROWTYPE; e bm.license_reminder_events%ROWTYPE; l bm.location_licenses%ROWTYPE;
BEGIN
 SELECT * INTO d FROM bm.license_sms_deliveries WHERE id=delivery AND token=lease AND principal=p AND status='attempted' AND lease_expires_at>clock_timestamp() FOR UPDATE;
 IF NOT FOUND THEN RETURN jsonb_build_object('status','suppressed'); END IF;
 SELECT * INTO e FROM bm.license_reminder_events WHERE tenant_id=d.tenant_id AND id=d.event_id;
 SELECT * INTO l FROM bm.location_licenses WHERE tenant_id=e.tenant_id AND id=e.license_id;
 IF l.cycle IS DISTINCT FROM e.cycle OR NOT bm.license_record_allowed(d.tenant_id,d.recipient_id,l.id)
  OR NOT EXISTS(SELECT 1 FROM bm.license_sms_recipients r WHERE r.tenant_id=d.tenant_id AND r.license_id=l.id AND r.membership_id=d.recipient_id AND r.enabled)
  OR NOT EXISTS(SELECT 1 FROM bm.license_sms_contacts c WHERE c.tenant_id=d.tenant_id AND c.membership_id=d.recipient_id AND c.version=d.contact_version AND c.phone=d.phone AND c.verified_at IS NOT NULL AND c.consented_at IS NOT NULL AND c.stopped_at IS NULL) THEN
  UPDATE bm.license_sms_deliveries SET status='suppressed' WHERE tenant_id=d.tenant_id AND id=d.id;
  RETURN jsonb_build_object('status','suppressed');
 END IF;
 RETURN jsonb_build_object('status','claimed','id',d.id,'token',d.token,'phone',d.phone,'location_id',l.location_id,'license_id',l.id);
END $$;
CREATE FUNCTION bm.license_sms_claim() RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE p text:=bm.queue_worker_principal(); d bm.license_sms_deliveries%ROWTYPE;
BEGIN
 SELECT * INTO d FROM bm.license_sms_deliveries WHERE status IN('queued','attempted') AND (lease_expires_at IS NULL OR lease_expires_at<=clock_timestamp()) ORDER BY created_at,id LIMIT 1 FOR UPDATE SKIP LOCKED;
 IF NOT FOUND THEN RETURN jsonb_build_object('status','idle'); END IF;
 IF d.status='attempted' THEN UPDATE bm.license_sms_deliveries SET status='unknown' WHERE tenant_id=d.tenant_id AND id=d.id; RETURN jsonb_build_object('status','unknown'); END IF;
 UPDATE bm.license_sms_deliveries SET status='attempted',attempted_at=clock_timestamp(),token=gen_random_uuid(),principal=p,lease_expires_at=clock_timestamp()+interval '45 seconds'
  WHERE tenant_id=d.tenant_id AND id=d.id RETURNING * INTO d;
 RETURN bm.license_sms_authorize(d.id,d.token);
END $$;
CREATE FUNCTION bm.license_sms_settle(delivery uuid,lease uuid,result text,message uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE p text:=bm.queue_worker_principal();
BEGIN
 IF result NOT IN('accepted','unknown','suppressed','failed') OR result IS NULL OR result='accepted' AND message IS NULL THEN RAISE EXCEPTION 'Invalid SMS outcome' USING ERRCODE='BM422'; END IF;
 UPDATE bm.license_sms_deliveries SET status=CASE WHEN status IN('sent','delivered','delivery_failed') THEN status ELSE result END,provider_message_id=COALESCE(provider_message_id,message),token=NULL,lease_expires_at=NULL
  WHERE id=delivery AND token=lease AND principal=p AND status IN('attempted','sent','delivered','delivery_failed')
   AND (provider_message_id IS NULL OR message IS NULL OR provider_message_id=message);
 RETURN FOUND;
END $$;
-- Only the web server calls after exact signature/profile/from checks. Do not store raw webhook content.
CREATE FUNCTION bm.license_sms_callback(event uuid,kind text,message uuid,occurred timestamptz,from_number text,to_number text,delivery uuid,delivery_status text,provider_error_code text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE d bm.license_sms_deliveries%ROWTYPE; c record;
BEGIN
 IF event IS NULL OR message IS NULL OR occurred IS NULL OR kind NOT IN('status','stop','help') THEN RAISE EXCEPTION 'Invalid SMS event' USING ERRCODE='BM422'; END IF;
 INSERT INTO bm.license_sms_receipts(id,kind) VALUES(event,kind) ON CONFLICT DO NOTHING;
 IF NOT FOUND THEN RETURN true; END IF;
 IF kind='stop' THEN
  FOR c IN UPDATE bm.license_sms_contacts SET version=version+1,stopped_at=clock_timestamp(),consented_at=NULL,pending_phone=NULL,challenge_id=NULL,code_hash=NULL,expires_at=NULL WHERE phone=from_number OR pending_phone=from_number RETURNING tenant_id,membership_id LOOP
   INSERT INTO bm.license_sms_consent_events(tenant_id,membership_id,action,phone_last_four) VALUES(c.tenant_id,c.membership_id,'stop',right(from_number,4));
  END LOOP;
  RETURN true;
 END IF;
 IF kind='help' THEN RETURN true; END IF;
 IF delivery_status NOT IN('sent','delivered','delivery_failed') OR delivery_status IS NULL THEN RAISE EXCEPTION 'Invalid SMS status' USING ERRCODE='BM422'; END IF;
 SELECT * INTO d FROM bm.license_sms_deliveries WHERE id=delivery AND phone=to_number AND status IN('attempted','accepted','unknown','sent','delivered','delivery_failed')
  AND (provider_message_id IS NULL OR provider_message_id=message) FOR UPDATE;
 IF NOT FOUND THEN
  -- Do not consume the event ID when the correlated attempt cannot yet be reconciled.
  RAISE EXCEPTION 'SMS attempt unavailable' USING ERRCODE='BM409';
 END IF;
 -- Final states cannot regress to sent or be reversed by delayed/replayed contradictory events.
 IF d.status IN('delivered','delivery_failed') OR d.provider_event_at>occurred THEN RETURN true; END IF;
 UPDATE bm.license_sms_deliveries SET status=delivery_status,provider_message_id=message,provider_event_at=occurred,error_code=CASE WHEN provider_error_code ~ '^[0-9]{1,8}$' THEN provider_error_code END
  WHERE tenant_id=d.tenant_id AND id=d.id;
 RETURN true;
END $$;

CREATE FUNCTION bm.license_sms_healthy() RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 PERFORM bm.queue_worker_principal();
 RETURN NOT EXISTS(SELECT 1 FROM bm.license_sms_deliveries d JOIN bm.license_reminder_events e ON e.tenant_id=d.tenant_id AND e.id=d.event_id
  JOIN bm.location_licenses l ON l.tenant_id=e.tenant_id AND l.id=e.license_id AND l.cycle=e.cycle
  WHERE (d.status IN('failed','unknown','delivery_failed') OR d.status='attempted' AND d.lease_expires_at<clock_timestamp()
   OR d.status='queued' AND d.created_at<clock_timestamp()-interval '10 minutes') AND bm.license_record_allowed(l.tenant_id,d.recipient_id,l.id));
END $$;

DO $$ DECLARE f record; BEGIN
 FOR f IN SELECT p.oid::regprocedure sig FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='bm' AND p.proname LIKE 'license_sms_%' LOOP
  EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor',f.sig); EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC,bm_app,bm_worker',f.sig);
 END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION bm.license_sms_contact(uuid),bm.license_sms_request(uuid,text,uuid,text),bm.license_sms_confirm(uuid,uuid,text),bm.license_sms_disable(uuid),bm.license_sms_settings(uuid,uuid,uuid,integer,jsonb,integer),bm.license_sms_callback(uuid,text,uuid,timestamptz,text,text,uuid,text,text) TO bm_app;
GRANT EXECUTE ON FUNCTION bm.license_sms_healthy(),bm.license_sms_schedule(),bm.license_sms_claim(),bm.license_sms_authorize(uuid,uuid),bm.license_sms_settle(uuid,uuid,text,uuid) TO bm_worker;
REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;

UPDATE bm.customer_export_registry SET columns=columns||ARRAY['sms_revision'] WHERE schema_name='bm' AND table_name='location_licenses';
UPDATE bm.customer_export_registry SET columns=columns||ARRAY['sms_processed'] WHERE schema_name='bm' AND table_name='license_reminder_events';
INSERT INTO bm.customer_export_registry(schema_name,table_name,columns,row_scope,actor_column,excluded_fields,reason) VALUES
 ('bm','license_sms_contacts',ARRAY['tenant_id','membership_id','version','phone','verified_at','consented_at','consent_version','stopped_at','pending_phone','challenge_id','code_hash','expires_at','failures','requested_at','request_date','request_count'],'tenant',NULL,ARRAY['pending_phone','challenge_id','code_hash','expires_at'],'Self-owned SMS settings and consent; pending verification capabilities excluded.'),
 ('bm','license_sms_consent_events',ARRAY['tenant_id','membership_id','id','action','phone_last_four','consent_version','created_at'],'own_membership','membership_id',ARRAY[]::text[],'Append-only evidence of the recipient consent and opt-out actions.'),
 ('bm','license_sms_recipients',ARRAY['tenant_id','license_id','membership_id','selected_at','enabled'],'tenant',NULL,ARRAY[]::text[],'Explicit per-license SMS choices.'),
 ('bm','license_sms_deliveries',ARRAY['tenant_id','id','event_id','recipient_id','contact_version','phone','status','token','principal','lease_expires_at','attempted_at','provider_message_id','provider_event_at','error_code','created_at'],'tenant',NULL,ARRAY['token','principal'],'SMS attempts and delivery outcomes; worker capabilities excluded.'),
 ('bm','license_sms_receipts',ARRAY['id','kind','received_at'],'excluded',NULL,ARRAY[]::text[],'Provider event replay protection; contains no business contents.');
DO $$ DECLARE t text; BEGIN
 FOREACH t IN ARRAY ARRAY['license_sms_contacts','license_sms_recipients','license_sms_deliveries','license_sms_consent_events'] LOOP
  EXECUTE format('GRANT SELECT ON bm.%I TO bm_bootstrap_owner',t);
  EXECUTE format('CREATE POLICY customer_export_reader ON bm.%I FOR SELECT TO bm_bootstrap_owner USING(tenant_id=NULLIF(current_setting(''app.customer_export_tenant'',true),'''')::uuid)',t);
 END LOOP;
END $$;
