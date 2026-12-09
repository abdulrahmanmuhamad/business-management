-- SV-01 / SV-03 foundation. Repeatable operator-led setup is deliberately separate
-- from the one-use first-owner/first-business bootstrap. Existing tenants acquire
-- no commercial row and retain their current access and financial history.
GRANT CREATE ON SCHEMA bm TO bm_bootstrap_owner;
GRANT SELECT ON bm_auth.platform_administrators TO bm_bootstrap_owner;
GRANT UPDATE (id) ON bm_auth.sessions TO bm_bootstrap_owner;
GRANT UPDATE (user_id) ON bm_auth.platform_administrators TO bm_bootstrap_owner;

CREATE TABLE bm.customer_setups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  operator_user_id uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  command_key text NOT NULL CHECK (char_length(command_key) BETWEEN 8 AND 200 AND command_key !~ '[[:cntrl:]]'),
  intent jsonb NOT NULL CHECK (jsonb_typeof(intent) = 'object'),
  intent_sha256 text NOT NULL CHECK (intent_sha256 ~ '^[0-9a-f]{64}$'),
  owner_user_id uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  owner_accepted_at timestamptz,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  tenant_id uuid UNIQUE REFERENCES bm.tenants(id) ON DELETE RESTRICT,
  legal_entity_id uuid,
  location_id uuid,
  owner_membership_id uuid,
  provisioned_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (operator_user_id, command_key),
  FOREIGN KEY (tenant_id, legal_entity_id) REFERENCES bm.legal_entities(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, owner_membership_id) REFERENCES bm.tenant_memberships(tenant_id, id) ON DELETE RESTRICT,
  CHECK (expires_at > created_at),
  CHECK ((tenant_id IS NULL) = (provisioned_at IS NULL)),
  CHECK (tenant_id IS NULL OR (legal_entity_id IS NOT NULL AND location_id IS NOT NULL AND owner_membership_id IS NOT NULL)),
  CHECK (tenant_id IS NULL OR owner_accepted_at IS NOT NULL)
);
CREATE INDEX customer_setups_owner_pending ON bm.customer_setups(owner_user_id, created_at DESC, id DESC);

CREATE TABLE bm.customer_accounts (
  tenant_id uuid PRIMARY KEY REFERENCES bm.tenants(id) ON DELETE RESTRICT,
  setup_id uuid NOT NULL UNIQUE REFERENCES bm.customer_setups(id) ON DELETE RESTRICT,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  -- No destructive default. A future offboarding command must preserve the
  -- approved retention rules and cannot infer deletion from cancellation.
  retention_policy jsonb NOT NULL DEFAULT '{"automatic_deletion":false,"policy_status":"awaiting_owner_approval"}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (retention_policy->'automatic_deletion' = 'false'::jsonb)
);
CREATE TABLE bm.customer_lifecycle_events (
  tenant_id uuid NOT NULL REFERENCES bm.customer_accounts(tenant_id) ON DELETE RESTRICT,
  version integer NOT NULL CHECK (version > 0),
  state text NOT NULL CHECK (state IN ('trial','active','past_due','suspended','canceled')),
  effective_at timestamptz NOT NULL,
  grace_ends_at timestamptz,
  actor_user_id uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  reason text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 3 AND 500),
  command_key text NOT NULL CHECK (char_length(command_key) BETWEEN 8 AND 200 AND command_key !~ '[[:cntrl:]]'),
  intent_sha256 text NOT NULL CHECK (intent_sha256 ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, version),
  UNIQUE (tenant_id, actor_user_id, command_key),
  UNIQUE (tenant_id, effective_at),
  CHECK (grace_ends_at IS NULL OR (state = 'past_due' AND grace_ends_at >= effective_at))
);
CREATE INDEX customer_lifecycle_effective ON bm.customer_lifecycle_events(tenant_id, effective_at DESC);

DO $rls$ DECLARE tab text; BEGIN
  FOREACH tab IN ARRAY ARRAY['customer_setups','customer_accounts','customer_lifecycle_events'] LOOP
    EXECUTE format('ALTER TABLE bm.%I ENABLE ROW LEVEL SECURITY', tab);
    EXECUTE format('ALTER TABLE bm.%I FORCE ROW LEVEL SECURITY', tab);
    EXECUTE format('CREATE POLICY customer_control_plane ON bm.%I TO bm_bootstrap_owner USING (true) WITH CHECK (true)', tab);
    EXECUTE format('REVOKE ALL ON bm.%I FROM PUBLIC, bm_app, bm_worker, bm_queue_executor, bm_bootstrap_executor', tab);
  END LOOP;
END $rls$;
GRANT SELECT, INSERT, UPDATE ON bm.customer_setups, bm.customer_accounts TO bm_bootstrap_owner;
GRANT SELECT, INSERT ON bm.customer_lifecycle_events TO bm_bootstrap_owner;

-- Customer provisioning and commercial overrides require the actual operator's
-- verified passkey session. Row locks serialize principal revocation with commit.
CREATE FUNCTION bm.customer_operator(sid uuid) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE who uuid;
BEGIN
  SELECT u.id INTO who FROM bm_auth.sessions s
    JOIN bm_auth.users u ON u.id = s.user_id AND u.status = 'active' AND u.email_verified
    JOIN bm_auth.platform_administrators a ON a.user_id = u.id AND a.status = 'active'
   WHERE s.id = sid AND s.auth_method = 'passkey' AND s.selected_support_grant_id IS NULL
     AND s.authenticated_at <= clock_timestamp() AND s.expires_at > clock_timestamp()
   FOR SHARE OF s, u, a;
  IF who IS NULL THEN RAISE EXCEPTION 'Customer operations unavailable' USING ERRCODE = 'BM404'; END IF;
  RETURN who;
END $function$;

CREATE FUNCTION bm.customer_setup_projection(setup_id uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT jsonb_build_object('id', x.id, 'business_name', x.intent->>'business_name',
    'legal_name', x.intent->>'legal_name', 'location_name', x.intent->>'location_name',
    'location_type', x.intent->>'location_type', 'timezone', x.intent->>'timezone',
    'currency', 'USD', 'owner_user_id', x.owner_user_id,
    'owner_verified', u.email_verified AND u.status = 'active', 'owner_accepted_at', x.owner_accepted_at,
    'expires_at', x.expires_at, 'tenant_id', x.tenant_id, 'legal_entity_id', x.legal_entity_id,
    'location_id', x.location_id, 'owner_membership_id', x.owner_membership_id,
    'state', CASE WHEN x.tenant_id IS NOT NULL THEN 'provisioned'
      WHEN x.revoked_at IS NOT NULL THEN 'revoked' WHEN x.expires_at <= clock_timestamp() THEN 'expired'
      WHEN NOT u.email_verified OR u.status <> 'active' THEN 'awaiting_owner_verification'
      WHEN x.owner_accepted_at IS NULL THEN 'awaiting_owner_acceptance' ELSE 'ready_to_provision' END,
    -- Provisioning is not evidence of operational setup. The owner checks the
    -- existing location_setup_readiness endpoint, with its current permissions.
    'setup_status', CASE WHEN x.tenant_id IS NULL THEN 'not_provisioned' ELSE 'not_evaluated' END,
    'created_at', x.created_at, 'provisioned_at', x.provisioned_at)
  FROM bm.customer_setups x JOIN bm_auth.users u ON u.id = x.owner_user_id WHERE x.id = setup_id
$function$;

CREATE FUNCTION bm.customer_setup_start(sid uuid, input jsonb, request_key text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE operator_id uuid; owner_id uuid; normalized jsonb; intent_hash text; prior bm.customer_setups;
  setup_id uuid; owner_email text; field text;
BEGIN
  operator_id := bm.customer_operator(sid);
  IF request_key IS NULL OR char_length(request_key) NOT BETWEEN 8 AND 200 OR request_key ~ '[[:cntrl:]]'
    OR input IS NULL OR jsonb_typeof(input) <> 'object'
    OR NOT (input ?& ARRAY['owner_email','business_name','legal_name','location_name','location_type','timezone'])
    OR EXISTS (SELECT 1 FROM jsonb_object_keys(input) k WHERE k NOT IN
      ('owner_email','business_name','legal_name','location_name','location_type','timezone','business_day_cutoff','pnc_window_cutoff')) THEN
    RAISE EXCEPTION 'Invalid customer setup' USING ERRCODE = 'BM422';
  END IF;
  FOR field IN SELECT jsonb_object_keys(input) LOOP
    IF jsonb_typeof(input->field) <> 'string' OR input->>field ~ '[[:cntrl:]]' THEN
      RAISE EXCEPTION 'Invalid customer setup' USING ERRCODE = 'BM422'; END IF;
  END LOOP;
  owner_email := lower(btrim(input->>'owner_email'));
  IF octet_length(owner_email) > 254 OR owner_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'
    OR char_length(btrim(input->>'business_name')) NOT BETWEEN 1 AND 150
    OR char_length(btrim(input->>'legal_name')) NOT BETWEEN 1 AND 200
    OR char_length(btrim(input->>'location_name')) NOT BETWEEN 1 AND 150
    OR input->>'location_type' NOT IN ('gas_station','restaurant')
    OR NOT EXISTS (SELECT 1 FROM pg_timezone_names WHERE name = input->>'timezone')
    OR COALESCE(input->>'business_day_cutoff','00:00') !~ '^([01][0-9]|2[0-3]):[0-5][0-9](:00)?$'
    OR COALESCE(input->>'pnc_window_cutoff','22:00') !~ '^([01][0-9]|2[0-3]):[0-5][0-9](:00)?$' THEN
    RAISE EXCEPTION 'Invalid customer setup' USING ERRCODE = 'BM422';
  END IF;
  normalized := jsonb_build_object('owner_email', owner_email, 'business_name', btrim(input->>'business_name'),
    'legal_name', btrim(input->>'legal_name'), 'location_name', btrim(input->>'location_name'),
    'location_type', input->>'location_type', 'timezone', input->>'timezone',
    'business_day_cutoff', COALESCE(input->>'business_day_cutoff','00:00')::time::text,
    'pnc_window_cutoff', COALESCE(input->>'pnc_window_cutoff','22:00')::time::text);
  intent_hash := encode(sha256(convert_to(normalized::text,'UTF8')),'hex');
  PERFORM pg_advisory_xact_lock(hashtextextended(operator_id::text || ':' || request_key, 24601));
  SELECT * INTO prior FROM bm.customer_setups x WHERE x.operator_user_id = operator_id AND x.command_key = request_key;
  IF FOUND THEN
    IF prior.intent_sha256 <> intent_hash THEN RAISE EXCEPTION 'Customer setup intent changed' USING ERRCODE = 'BM409'; END IF;
    RETURN bm.customer_setup_projection(prior.id);
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(operator_id::text,24603));
  IF (SELECT count(*) FROM bm.customer_setups x WHERE x.operator_user_id=operator_id AND x.created_at>clock_timestamp()-interval '1 hour') >= 30 THEN
    RAISE EXCEPTION 'Too many new customer setups' USING ERRCODE='BM429'; END IF;
  -- Email-specific lock also serializes distinct setup keys for one new person.
  PERFORM pg_advisory_xact_lock(hashtextextended(owner_email, 24602));
  SELECT id INTO owner_id FROM bm_auth.users WHERE email = owner_email AND status = 'active' FOR SHARE;
  IF NOT FOUND THEN
    IF EXISTS (SELECT 1 FROM bm_auth.users WHERE email = owner_email) THEN
      RAISE EXCEPTION 'Owner account unavailable' USING ERRCODE = 'BM404'; END IF;
    INSERT INTO bm_auth.users (name,email,email_verified,status)
    VALUES ('Pending customer owner',owner_email,false,'active') RETURNING id INTO owner_id;
  END IF;
  INSERT INTO bm.customer_setups(operator_user_id,command_key,intent,intent_sha256,owner_user_id,expires_at)
  VALUES(operator_id,request_key,normalized,intent_hash,owner_id,clock_timestamp()+interval '7 days') RETURNING id INTO setup_id;
  RETURN bm.customer_setup_projection(setup_id);
END $function$;

-- Existing controlled enrollment remains unchanged; only an unexpired request
-- from a still-authorized operator additionally permits ordinary email OTP.
CREATE OR REPLACE FUNCTION bm.user_enrollment_email_eligible(requested_email text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT EXISTS(SELECT 1 FROM bm_auth.users identity WHERE identity.email=lower(btrim(requested_email))
    AND identity.email_verified AND identity.status='active') OR
    EXISTS(SELECT 1 FROM bm.first_owner_enrollment_records enrollment
      JOIN bm_auth.users identity ON identity.id=enrollment.user_id
      WHERE enrollment.normalized_email=lower(btrim(requested_email)) AND NOT identity.email_verified
        AND NOT EXISTS(SELECT 1 FROM bm.first_business_bootstrap_records)) OR
    EXISTS(SELECT 1 FROM bm.user_enrollment_invitations invitation
      WHERE invitation.recipient_email=lower(btrim(requested_email)) AND invitation.revoked_at IS NULL
        AND invitation.redeemed_at IS NULL AND statement_timestamp()<invitation.expires_at
        AND bm.enrollment_issuer_may_invite(invitation.tenant_id, invitation.issued_by_membership_id, invitation.location_id)) OR
    EXISTS(SELECT 1 FROM bm.customer_setups x JOIN bm_auth.users owner_account ON owner_account.id = x.owner_user_id AND owner_account.status = 'active'
      JOIN bm_auth.users operator_account ON operator_account.id = x.operator_user_id AND operator_account.status = 'active'
      JOIN bm_auth.platform_administrators operator_role ON operator_role.user_id = x.operator_user_id AND operator_role.status = 'active'
      WHERE owner_account.email = lower(btrim(requested_email)) AND x.revoked_at IS NULL AND x.tenant_id IS NULL
        AND x.expires_at > clock_timestamp())
$function$;

CREATE FUNCTION bm.customer_setup_read(sid uuid, setup_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
BEGIN
  PERFORM bm.customer_operator(sid);
  IF NOT EXISTS (SELECT 1 FROM bm.customer_setups x WHERE x.id = setup_id) THEN
    RAISE EXCEPTION 'Customer setup unavailable' USING ERRCODE = 'BM404'; END IF;
  RETURN bm.customer_setup_projection(setup_id);
END $function$;

CREATE FUNCTION bm.customer_setup_own(sid uuid, setup_id uuid DEFAULT NULL, accept_setup boolean DEFAULT false) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE who uuid; x bm.customer_setups; items jsonb := '[]'::jsonb;
BEGIN
  SELECT u.id INTO who FROM bm_auth.sessions s JOIN bm_auth.users u ON u.id=s.user_id AND u.status='active' AND u.email_verified
   WHERE s.id=sid AND s.auth_method IN ('email_otp','passkey') AND s.authenticated_at <= clock_timestamp()
     AND s.expires_at > clock_timestamp() AND s.selected_support_grant_id IS NULL FOR SHARE OF s,u;
  IF who IS NULL THEN RAISE EXCEPTION 'Sign in again' USING ERRCODE = 'BM401'; END IF;
  IF accept_setup THEN
    SELECT * INTO x FROM bm.customer_setups r WHERE r.id=setup_id AND r.owner_user_id=who FOR UPDATE;
    IF NOT FOUND OR x.revoked_at IS NOT NULL OR (x.tenant_id IS NULL AND x.expires_at <= clock_timestamp())
      OR NOT EXISTS (SELECT 1 FROM bm_auth.users u JOIN bm_auth.platform_administrators a ON a.user_id=u.id AND a.status='active'
        WHERE u.id=x.operator_user_id AND u.status='active') THEN
      RAISE EXCEPTION 'Customer setup unavailable' USING ERRCODE = 'BM404'; END IF;
    UPDATE bm.customer_setups SET owner_accepted_at=COALESCE(owner_accepted_at,clock_timestamp()) WHERE id=x.id;
    RETURN bm.customer_setup_projection(x.id);
  END IF;
  FOR x IN SELECT r.* FROM bm.customer_setups r WHERE r.owner_user_id=who
    AND (setup_id IS NULL OR r.id=setup_id) ORDER BY r.created_at DESC,r.id DESC LIMIT 50 LOOP
    items := items || jsonb_build_array(bm.customer_setup_projection(x.id));
  END LOOP;
  RETURN jsonb_build_object('items',items);
END $function$;

CREATE FUNCTION bm.customer_setup_provision(sid uuid, setup_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE operator_id uuid; x bm.customer_setups; new_tenant uuid := gen_random_uuid(); entity_id uuid := gen_random_uuid();
  loc_id uuid := gen_random_uuid(); member_id uuid := gen_random_uuid(); owner_id uuid; audit_id uuid := gen_random_uuid();
BEGIN
  operator_id := bm.customer_operator(sid);
  SELECT * INTO x FROM bm.customer_setups r WHERE r.id=setup_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Customer setup unavailable' USING ERRCODE = 'BM404'; END IF;
  SELECT u.id INTO owner_id FROM bm_auth.users u WHERE u.id=x.owner_user_id AND u.status='active' AND u.email_verified FOR SHARE;
  IF owner_id IS NULL THEN RAISE EXCEPTION 'Owner verification required' USING ERRCODE = 'BM409'; END IF;
  IF x.tenant_id IS NOT NULL THEN RETURN bm.customer_setup_projection(x.id); END IF;
  IF x.owner_accepted_at IS NULL OR x.revoked_at IS NOT NULL OR x.expires_at <= clock_timestamp() THEN
    RAISE EXCEPTION 'Owner acceptance required or setup expired' USING ERRCODE = 'BM409'; END IF;
  PERFORM set_config('app.tenant_id',new_tenant::text,true);
  INSERT INTO bm.tenants(id,name) VALUES(new_tenant,x.intent->>'business_name');
  INSERT INTO bm.legal_entities(tenant_id,id,name) VALUES(new_tenant,entity_id,x.intent->>'legal_name');
  INSERT INTO bm.locations(tenant_id,id,legal_entity_id,name,location_type,timezone,currency,currency_precision,business_day_cutoff,pnc_window_cutoff)
  VALUES(new_tenant,loc_id,entity_id,x.intent->>'location_name',x.intent->>'location_type',x.intent->>'timezone','USD',2,
    (x.intent->>'business_day_cutoff')::time,(x.intent->>'pnc_window_cutoff')::time);
  PERFORM bm.entry_photo_rule_default(new_tenant,loc_id);
  INSERT INTO bm.tenant_memberships(tenant_id,id,user_id,role,status,protected_primary,activated_at)
  VALUES(new_tenant,member_id,owner_id,'primary_owner','active',true,clock_timestamp());
  INSERT INTO bm.permission_grants(tenant_id,id,membership_id,location_id,feature,actions,fields,can_delegate,granted_by_membership_id,grant_source)
  SELECT new_tenant,gen_random_uuid(),member_id,NULL,f.name,
    ARRAY['view','create','edit','cancel','approve','export','manage_settings','manage_assignments']::text[],
    ARRAY['*']::text[],true,member_id,'role_template'
  FROM (VALUES('about'),('profitability'),('margins'),('payroll'),('employee_rates'),('bank_card_data'),
    ('financial_reports'),('tax_review_flags'),('integration_settings'),('support_grants'),('memberships'),
    ('location_assignments'),('permissions'),('evidence')) f(name)
  WHERE NOT EXISTS(SELECT 1 FROM bm.permission_grants p WHERE p.tenant_id=new_tenant AND p.membership_id=member_id AND p.feature=f.name AND p.revoked_at IS NULL);
  UPDATE bm.customer_setups SET tenant_id=new_tenant,legal_entity_id=entity_id,location_id=loc_id,owner_membership_id=member_id,
    provisioned_at=clock_timestamp() WHERE id=x.id;
  INSERT INTO bm.customer_accounts(tenant_id,setup_id) VALUES(new_tenant,x.id);
  INSERT INTO bm.customer_lifecycle_events(tenant_id,version,state,effective_at,actor_user_id,reason,command_key,intent_sha256)
  VALUES(new_tenant,1,'trial',clock_timestamp(),operator_id,'Operator provisioned customer',x.id::text,x.intent_sha256);
  INSERT INTO bm.audit_events(tenant_id,id,location_id,actor_id,actor_kind,action,record_type,record_id,record_version,details)
  VALUES(new_tenant,audit_id,loc_id,operator_id,'user','customer.provisioned','tenant',new_tenant,1,
    jsonb_build_object('setup_id',x.id,'owner_user_id',owner_id,'owner_membership_id',member_id,'owner_accepted_at',x.owner_accepted_at));
  INSERT INTO bm.outbox_events(tenant_id,id,location_id,aggregate_type,aggregate_id,aggregate_version,event_type,schema_version,actor,causation_id,payload,occurred_at)
  VALUES(new_tenant,gen_random_uuid(),loc_id,'tenant',new_tenant,1,'customer.provisioned.v1',1,
    jsonb_build_object('kind','user','id',operator_id),audit_id,
    jsonb_build_object('tenant_id',new_tenant,'setup_id',x.id,'owner_user_id',owner_id),clock_timestamp());
  RETURN bm.customer_setup_projection(x.id);
END $function$;

CREATE FUNCTION bm.customer_lifecycle_projection(t uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT COALESCE((SELECT jsonb_build_object('tenant_id',t,'commercial_customer',true,'version',a.version,
    'state',e.state,'effective_at',e.effective_at,'grace_ends_at',e.grace_ends_at,
    'writes_allowed',e.state IN ('trial','active') OR (e.state='past_due' AND (e.grace_ends_at IS NULL OR e.grace_ends_at>clock_timestamp())),
    'reads_allowed',true,'recovery_allowed',true,'export_allowed',true,'automatic_deletion',false)
   FROM bm.customer_accounts a JOIN LATERAL (SELECT * FROM bm.customer_lifecycle_events e
     WHERE e.tenant_id=a.tenant_id AND e.effective_at<=clock_timestamp() ORDER BY e.effective_at DESC LIMIT 1) e ON true WHERE a.tenant_id=t),
    jsonb_build_object('tenant_id',t,'commercial_customer',false,'version',0,'state','active','effective_at',NULL,
      'grace_ends_at',NULL,'writes_allowed',true,'reads_allowed',true,'recovery_allowed',true,'export_allowed',true,'automatic_deletion',false))
$function$;

CREATE FUNCTION bm.customer_lifecycle_read(sid uuid, t uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE who uuid; scope uuid; items jsonb;
BEGIN
  SELECT s.user_id,s.selected_tenant_id INTO who,scope FROM bm_auth.sessions s JOIN bm_auth.users u ON u.id=s.user_id AND u.status='active'
   WHERE s.id=sid AND s.expires_at>clock_timestamp() AND s.selected_support_grant_id IS NULL;
  IF who IS NULL OR scope IS DISTINCT FROM t OR NOT EXISTS (SELECT 1 FROM bm.tenant_memberships m
    WHERE m.tenant_id=t AND m.user_id=who AND m.status='active') THEN
    RAISE EXCEPTION 'Customer unavailable' USING ERRCODE = 'BM404'; END IF;
  RETURN bm.customer_lifecycle_projection(t);
END $function$;

CREATE FUNCTION bm.customer_lifecycle_transition(sid uuid, t uuid, new_state text, at_time timestamptz,
  grace_end timestamptz, expected_version integer, reason_text text, request_key text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE who uuid; current_version integer; intent_hash text; prior bm.customer_lifecycle_events;
BEGIN
  who := bm.customer_operator(sid);
  IF new_state IS NULL OR new_state NOT IN ('trial','active','past_due','suspended','canceled') OR at_time IS NULL OR NOT isfinite(at_time)
    OR reason_text IS NULL OR char_length(btrim(reason_text)) NOT BETWEEN 3 AND 500
    OR request_key IS NULL OR char_length(request_key) NOT BETWEEN 8 AND 200 OR request_key ~ '[[:cntrl:]]'
    OR (grace_end IS NOT NULL AND (NOT isfinite(grace_end) OR new_state<>'past_due' OR grace_end<at_time)) THEN
    RAISE EXCEPTION 'Invalid customer transition' USING ERRCODE = 'BM422'; END IF;
  SELECT version INTO current_version FROM bm.customer_accounts a WHERE a.tenant_id=t FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Customer unavailable' USING ERRCODE = 'BM404'; END IF;
  intent_hash:=encode(sha256(convert_to(jsonb_build_object('tenant_id',t,'state',new_state,'effective_at',at_time,
    'grace_ends_at',grace_end,'expected_version',expected_version,'reason',btrim(reason_text))::text,'UTF8')),'hex');
  SELECT * INTO prior FROM bm.customer_lifecycle_events e WHERE e.tenant_id=t AND e.actor_user_id=who AND e.command_key=request_key;
  IF FOUND THEN
    IF prior.intent_sha256<>intent_hash THEN RAISE EXCEPTION 'Customer transition intent changed' USING ERRCODE='BM409'; END IF;
    RETURN bm.customer_lifecycle_projection(t);
  END IF;
  IF current_version IS DISTINCT FROM expected_version THEN RAISE EXCEPTION 'Customer version changed' USING ERRCODE='BM409'; END IF;
  -- Append in effective order; never rewrite an accepted state or schedule a
  -- backdated event that changes an already observed access decision.
  IF at_time < clock_timestamp()-interval '1 minute' OR EXISTS(SELECT 1 FROM bm.customer_lifecycle_events e WHERE e.tenant_id=t AND e.effective_at>=at_time) THEN
    RAISE EXCEPTION 'Customer transition effective date conflicts' USING ERRCODE='BM409'; END IF;
  UPDATE bm.customer_accounts SET version=version+1 WHERE tenant_id=t;
  INSERT INTO bm.customer_lifecycle_events(tenant_id,version,state,effective_at,grace_ends_at,actor_user_id,reason,command_key,intent_sha256)
  VALUES(t,current_version+1,new_state,at_time,grace_end,who,btrim(reason_text),request_key,intent_hash);
  PERFORM set_config('app.tenant_id',t::text,true);
  INSERT INTO bm.audit_events(tenant_id,id,actor_id,actor_kind,action,record_type,record_id,record_version,details)
  VALUES(t,gen_random_uuid(),who,'user','customer.lifecycle.changed','customer',t,current_version+1,
    jsonb_build_object('state',new_state,'effective_at',at_time,'grace_ends_at',grace_end,'reason',btrim(reason_text)));
  RETURN bm.customer_lifecycle_projection(t);
END $function$;

DO $acl$ DECLARE f record; BEGIN
  FOR f IN SELECT p.oid::regprocedure signature FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='bm' AND p.proname IN ('customer_operator','customer_setup_projection','customer_setup_start','customer_setup_read',
      'customer_setup_own','customer_setup_provision','customer_lifecycle_projection','customer_lifecycle_read','customer_lifecycle_transition') LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_bootstrap_owner',f.signature);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC,bm_app,bm_worker,bm_queue_executor,bm_bootstrap_executor',f.signature);
  END LOOP;
END $acl$;
GRANT EXECUTE ON FUNCTION bm.customer_setup_start(uuid,jsonb,text),bm.customer_setup_read(uuid,uuid),
  bm.customer_setup_own(uuid,uuid,boolean),bm.customer_setup_provision(uuid,uuid),bm.customer_lifecycle_read(uuid,uuid),
  bm.customer_lifecycle_transition(uuid,uuid,text,timestamptz,timestamptz,integer,text,text) TO bm_app;
REVOKE CREATE ON SCHEMA bm FROM bm_bootstrap_owner;
