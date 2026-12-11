-- SAAS-01.RECOVERY contractv1.1: atomic opt-in setup recovery. No provisioning, messages, jobs or billing starts here.
-- All001-263 bodies/rows remain intact. A NEW alias-reserved key cannot be reused by a historical start command.
SET LOCAL lock_timeout='2s';
GRANT CREATE ON SCHEMA bm TO bm_bootstrap_owner;

CREATE TABLE bm.customer_onboarding_recovery_control(
  singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
  enabled boolean NOT NULL DEFAULT false
);
INSERT INTO bm.customer_onboarding_recovery_control(singleton,enabled) VALUES(true,false);
CREATE TABLE bm.customer_onboarding_recovery_users(
  user_id uuid PRIMARY KEY REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  enabled boolean NOT NULL DEFAULT false
);
CREATE TABLE bm.customer_setup_recovery_receipts(
  operator_user_id uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  request_key text NOT NULL CHECK(char_length(request_key) BETWEEN 8 AND 200 AND request_key !~ '[[:cntrl:]]'),
  setup_id uuid NOT NULL REFERENCES bm.customer_setups(id) ON DELETE RESTRICT,
  intent_sha256 text NOT NULL CHECK(intent_sha256 ~ '^[a-f0-9]{64}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(operator_user_id,request_key)
);
CREATE INDEX customer_setups_recovery_intent ON bm.customer_setups(operator_user_id,intent_sha256);
CREATE INDEX customer_setups_recovery_page ON bm.customer_setups(operator_user_id,created_at DESC,id DESC);

DO $rls$
DECLARE tab text;
BEGIN
  FOREACH tab IN ARRAY ARRAY['customer_onboarding_recovery_control','customer_onboarding_recovery_users','customer_setup_recovery_receipts'] LOOP
    EXECUTE format('ALTER TABLE bm.%I ENABLE ROW LEVEL SECURITY',tab);
    EXECUTE format('ALTER TABLE bm.%I FORCE ROW LEVEL SECURITY',tab);
    EXECUTE format('CREATE POLICY control_reader ON bm.%I FOR SELECT TO bm_bootstrap_owner USING(true)',tab);
    EXECUTE format('CREATE POLICY migration_administration ON bm.%I TO %I USING(true) WITH CHECK(true)',tab,current_user);
    EXECUTE format('REVOKE ALL ON bm.%I FROM PUBLIC,bm_app,bm_worker,bm_queue_executor,bm_bootstrap_executor,bm_bootstrap_owner',tab);
  END LOOP;
END $rls$;
GRANT SELECT ON bm.customer_onboarding_recovery_control,bm.customer_onboarding_recovery_users,bm.customer_setup_recovery_receipts TO bm_bootstrap_owner;
GRANT INSERT ON bm.customer_setup_recovery_receipts TO bm_bootstrap_owner;
CREATE POLICY control_insert ON bm.customer_setup_recovery_receipts FOR INSERT TO bm_bootstrap_owner WITH CHECK(true);
CREATE TRIGGER customer_setup_recovery_receipts_immutable BEFORE UPDATE OR DELETE ON bm.customer_setup_recovery_receipts
  FOR EACH ROW EXECUTE FUNCTION bm.reject_immutable_change();
CREATE TRIGGER customer_setup_recovery_receipts_no_truncate BEFORE TRUNCATE ON bm.customer_setup_recovery_receipts
  FOR EACH STATEMENT EXECUTE FUNCTION bm.reject_immutable_change();

-- Shared/exclusive transaction fencing also covers absent allowlist entries. Runtime roles receive no config writes.
CREATE FUNCTION bm.customer_onboarding_recovery_configuration_fence() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $function$
BEGIN PERFORM pg_advisory_xact_lock(264,1); RETURN NULL; END $function$;
CREATE TRIGGER customer_onboarding_recovery_control_fence BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON bm.customer_onboarding_recovery_control
  FOR EACH STATEMENT EXECUTE FUNCTION bm.customer_onboarding_recovery_configuration_fence();
CREATE TRIGGER customer_onboarding_recovery_users_fence BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON bm.customer_onboarding_recovery_users
  FOR EACH STATEMENT EXECUTE FUNCTION bm.customer_onboarding_recovery_configuration_fence();

CREATE FUNCTION bm.customer_onboarding_recovery_gate(who uuid) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $function$
BEGIN
  PERFORM pg_advisory_xact_lock_shared(264,1);
  IF NOT EXISTS(SELECT 1 FROM bm.customer_onboarding_recovery_control c WHERE c.singleton AND c.enabled)
    OR NOT EXISTS(SELECT 1 FROM bm.customer_onboarding_recovery_users u WHERE u.user_id=who AND u.enabled) THEN
    RAISE EXCEPTION 'Customer onboarding unavailable' USING ERRCODE='BM404';
  END IF;
END $function$;

-- Exactly246's existing normalization/defaults, without creating an account or setup.
CREATE FUNCTION bm.customer_setup_recovery_normalize(input jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $function$
DECLARE owner_email text; field text;
BEGIN
  IF input IS NULL OR jsonb_typeof(input)<>'object' THEN RAISE EXCEPTION 'Invalid customer setup' USING ERRCODE='BM422'; END IF;
  IF NOT(input ?& ARRAY['owner_email','business_name','legal_name','location_name','location_type','timezone'])
    OR EXISTS(SELECT 1 FROM jsonb_object_keys(input) k WHERE k NOT IN
      ('owner_email','business_name','legal_name','location_name','location_type','timezone','business_day_cutoff','pnc_window_cutoff')) THEN
    RAISE EXCEPTION 'Invalid customer setup' USING ERRCODE='BM422';
  END IF;
  FOR field IN SELECT jsonb_object_keys(input) LOOP
    IF jsonb_typeof(input->field)<>'string' OR input->>field ~ '[[:cntrl:]]' THEN
      RAISE EXCEPTION 'Invalid customer setup' USING ERRCODE='BM422'; END IF;
  END LOOP;
  owner_email:=lower(btrim(input->>'owner_email'));
  IF octet_length(owner_email)>254 OR owner_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'
    OR char_length(btrim(input->>'business_name')) NOT BETWEEN 1 AND 150
    OR char_length(btrim(input->>'legal_name')) NOT BETWEEN 1 AND 200
    OR char_length(btrim(input->>'location_name')) NOT BETWEEN 1 AND 150
    OR input->>'location_type' NOT IN('gas_station','restaurant')
    OR NOT EXISTS(SELECT 1 FROM pg_timezone_names WHERE name=input->>'timezone')
    OR COALESCE(input->>'business_day_cutoff','00:00') !~ '^([01][0-9]|2[0-3]):[0-5][0-9](:00)?$'
    OR COALESCE(input->>'pnc_window_cutoff','22:00') !~ '^([01][0-9]|2[0-3]):[0-5][0-9](:00)?$' THEN
    RAISE EXCEPTION 'Invalid customer setup' USING ERRCODE='BM422';
  END IF;
  RETURN jsonb_build_object('owner_email',owner_email,'business_name',btrim(input->>'business_name'),
    'legal_name',btrim(input->>'legal_name'),'location_name',btrim(input->>'location_name'),
    'location_type',input->>'location_type','timezone',input->>'timezone',
    'business_day_cutoff',COALESCE(input->>'business_day_cutoff','00:00')::time::text,
    'pnc_window_cutoff',COALESCE(input->>'pnc_window_cutoff','22:00')::time::text);
END $function$;

CREATE FUNCTION bm.customer_setup_recovery_projection(requested_setup uuid,requested_operator uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $function$
DECLARE x bm.customer_setups; normalized jsonb;
BEGIN
  SELECT * INTO x FROM bm.customer_setups s WHERE s.id=requested_setup AND s.operator_user_id=requested_operator;
  IF NOT FOUND THEN RAISE EXCEPTION 'Customer setup unavailable' USING ERRCODE='BM404'; END IF;
  BEGIN normalized:=bm.customer_setup_recovery_normalize(x.intent);
  EXCEPTION WHEN SQLSTATE 'BM422' THEN RAISE EXCEPTION 'Stored setup intent requires review' USING ERRCODE='BM409'; END;
  IF normalized IS DISTINCT FROM x.intent OR x.intent_sha256<>encode(sha256(convert_to(x.intent::text,'UTF8')),'hex') THEN
    RAISE EXCEPTION 'Stored setup intent requires review' USING ERRCODE='BM409';
  END IF;
  RETURN jsonb_build_object('setup',bm.customer_setup_projection(x.id),'intent',x.intent,
    'command_key',x.command_key,'intent_sha256',x.intent_sha256);
END $function$;

-- This guard is independent of feature activation: kill/rollback cannot free an accepted command identity.
-- Existing canonical246 replays return before INSERT and remain untouched. New alias collisions safely hold BM409.
CREATE FUNCTION bm.customer_setup_recovery_alias_guard() RETURNS trigger
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $function$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(NEW.operator_user_id::text||':'||NEW.command_key,24601));
  PERFORM pg_advisory_xact_lock(hashtextextended(NEW.operator_user_id::text,24603));
  IF EXISTS(SELECT 1 FROM bm.customer_setup_recovery_receipts r WHERE r.operator_user_id=NEW.operator_user_id AND r.request_key=NEW.command_key) THEN
    RAISE EXCEPTION 'Customer setup request identity is already bound' USING ERRCODE='BM409';
  END IF;
  RETURN NEW;
END $function$;
CREATE TRIGGER customer_setup_recovery_alias_guard BEFORE INSERT ON bm.customer_setups
  FOR EACH ROW EXECUTE FUNCTION bm.customer_setup_recovery_alias_guard();

CREATE FUNCTION bm.customer_setup_start_recoverable(sid uuid,input jsonb,requested_key text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $function$
DECLARE who uuid; normalized jsonb; intent_hash text; receipt bm.customer_setup_recovery_receipts;
  canonical bm.customer_setups; target bm.customer_setups; receipt_found boolean; canonical_found boolean; matching uuid[]; result jsonb;
BEGIN
  PERFORM pg_advisory_xact_lock_shared(264,1);
  who:=bm.customer_operator(sid); PERFORM bm.customer_onboarding_recovery_gate(who);
  IF requested_key IS NULL OR char_length(requested_key) NOT BETWEEN 8 AND 200 OR requested_key ~ '[[:cntrl:]]' THEN
    RAISE EXCEPTION 'Invalid customer setup' USING ERRCODE='BM422'; END IF;
  normalized:=bm.customer_setup_recovery_normalize(input);
  intent_hash:=encode(sha256(convert_to(normalized::text,'UTF8')),'hex');
  -- Preserve246's key -> operator -> eventual email ordering across old and new callers.
  PERFORM pg_advisory_xact_lock(hashtextextended(who::text||':'||requested_key,24601));
  PERFORM pg_advisory_xact_lock(hashtextextended(who::text,24603));
  IF bm.customer_operator(sid) IS DISTINCT FROM who THEN RAISE EXCEPTION 'Customer operations unavailable' USING ERRCODE='BM404'; END IF;
  PERFORM bm.customer_onboarding_recovery_gate(who);
  -- Receipt rows are immutable and the key lock serializes creation; no UPDATE privilege is granted merely to read them.
  SELECT * INTO receipt FROM bm.customer_setup_recovery_receipts r WHERE r.operator_user_id=who AND r.request_key=requested_key;
  receipt_found:=FOUND;
  SELECT * INTO canonical FROM bm.customer_setups s WHERE s.operator_user_id=who AND s.command_key=requested_key FOR SHARE;
  canonical_found:=FOUND;
  IF receipt_found THEN
    IF receipt.intent_sha256<>intent_hash OR (canonical_found AND canonical.id<>receipt.setup_id) THEN
      RAISE EXCEPTION 'Customer setup intent changed' USING ERRCODE='BM409'; END IF;
    SELECT * INTO target FROM bm.customer_setups s WHERE s.id=receipt.setup_id AND s.operator_user_id=who FOR SHARE;
    IF NOT FOUND OR target.intent_sha256<>intent_hash OR target.intent IS DISTINCT FROM normalized THEN
      RAISE EXCEPTION 'Customer setup intent changed' USING ERRCODE='BM409'; END IF;
  ELSIF canonical_found THEN
    target:=canonical;
    IF target.intent_sha256<>intent_hash OR target.intent IS DISTINCT FROM normalized THEN
      RAISE EXCEPTION 'Customer setup intent changed' USING ERRCODE='BM409'; END IF;
  ELSE
    SELECT array_agg(s.id) INTO matching FROM(SELECT x.id FROM bm.customer_setups x
      WHERE x.operator_user_id=who AND x.intent_sha256=intent_hash AND x.intent=normalized
      ORDER BY x.created_at,x.id LIMIT 2) s;
    IF cardinality(matching)>1 THEN RAISE EXCEPTION 'Multiple matching setups require review' USING ERRCODE='BM409'; END IF;
    IF cardinality(matching)=1 THEN
      SELECT * INTO target FROM bm.customer_setups s WHERE s.id=matching[1] AND s.operator_user_id=who FOR SHARE;
    ELSE
      result:=bm.customer_setup_start(sid,normalized,requested_key);
      SELECT * INTO target FROM bm.customer_setups s WHERE s.id=(result->>'id')::uuid AND s.operator_user_id=who FOR SHARE;
    END IF;
  END IF;
  IF target.id IS NULL THEN RAISE EXCEPTION 'Customer setup unavailable' USING ERRCODE='BM404'; END IF;
  IF NOT receipt_found THEN
    INSERT INTO bm.customer_setup_recovery_receipts(operator_user_id,request_key,setup_id,intent_sha256)
      VALUES(who,requested_key,target.id,intent_hash);
  END IF;
  IF bm.customer_operator(sid) IS DISTINCT FROM who THEN RAISE EXCEPTION 'Customer operations unavailable' USING ERRCODE='BM404'; END IF;
  PERFORM bm.customer_onboarding_recovery_gate(who);
  RETURN bm.customer_setup_recovery_projection(target.id,who);
END $function$;

CREATE FUNCTION bm.customer_setup_operator_recovery(sid uuid,cursor_created_at timestamptz DEFAULT NULL,cursor_id uuid DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $function$
DECLARE who uuid; x bm.customer_setups; items jsonb:='[]'::jsonb; last_created timestamptz; last_id uuid; more boolean:=false; n integer:=0;
BEGIN
  PERFORM pg_advisory_xact_lock_shared(264,1);
  who:=bm.customer_operator(sid); PERFORM bm.customer_onboarding_recovery_gate(who);
  IF (cursor_created_at IS NULL)<>(cursor_id IS NULL) OR (cursor_created_at IS NOT NULL AND NOT isfinite(cursor_created_at)) THEN
    RAISE EXCEPTION 'Invalid recovery cursor' USING ERRCODE='BM422'; END IF;
  FOR x IN SELECT s.* FROM bm.customer_setups s WHERE s.operator_user_id=who
    AND (cursor_created_at IS NULL OR (s.created_at,s.id)<(cursor_created_at,cursor_id))
    ORDER BY s.created_at DESC,s.id DESC LIMIT 51 FOR SHARE LOOP
    IF n=50 THEN more:=true; EXIT; END IF;
    items:=items||jsonb_build_array(bm.customer_setup_recovery_projection(x.id,who));
    n:=n+1; last_created:=x.created_at; last_id:=x.id;
  END LOOP;
  IF bm.customer_operator(sid) IS DISTINCT FROM who THEN RAISE EXCEPTION 'Customer operations unavailable' USING ERRCODE='BM404'; END IF;
  PERFORM bm.customer_onboarding_recovery_gate(who);
  RETURN jsonb_build_object('items',items,'next_cursor',CASE WHEN more THEN jsonb_build_object('created_at',last_created,'id',last_id) ELSE NULL END);
END $function$;

CREATE FUNCTION bm.customer_setup_recovery_owner(sid uuid) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $function$
DECLARE who uuid;
BEGIN
  SELECT u.id INTO who FROM bm_auth.sessions s JOIN bm_auth.users u ON u.id=s.user_id AND u.status='active' AND u.email_verified
    WHERE s.id=sid AND s.auth_method IN('email_otp','passkey') AND s.selected_support_grant_id IS NULL
      AND s.authenticated_at<=clock_timestamp() AND s.expires_at>clock_timestamp() FOR SHARE OF s,u;
  IF who IS NULL THEN RAISE EXCEPTION 'Sign in again' USING ERRCODE='BM401'; END IF;
  RETURN who;
END $function$;

CREATE FUNCTION bm.customer_setup_owner_review(sid uuid,requested_setup uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $function$
DECLARE who uuid; x bm.customer_setups; recovery jsonb;
BEGIN
  PERFORM pg_advisory_xact_lock_shared(264,1);
  who:=bm.customer_setup_recovery_owner(sid); PERFORM bm.customer_onboarding_recovery_gate(who);
  SELECT * INTO x FROM bm.customer_setups s WHERE s.id=requested_setup AND s.owner_user_id=who FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Customer setup unavailable' USING ERRCODE='BM404'; END IF;
  recovery:=bm.customer_setup_recovery_projection(x.id,x.operator_user_id);
  IF bm.customer_setup_recovery_owner(sid) IS DISTINCT FROM who THEN RAISE EXCEPTION 'Sign in again' USING ERRCODE='BM401'; END IF;
  PERFORM bm.customer_onboarding_recovery_gate(who);
  RETURN jsonb_build_object('setup',recovery->'setup','intent',recovery->'intent');
END $function$;

DO $acl$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY['bm.customer_onboarding_recovery_configuration_fence()','bm.customer_onboarding_recovery_gate(uuid)',
    'bm.customer_setup_recovery_normalize(jsonb)','bm.customer_setup_recovery_projection(uuid,uuid)',
    'bm.customer_setup_recovery_alias_guard()','bm.customer_setup_start_recoverable(uuid,jsonb,text)',
    'bm.customer_setup_operator_recovery(uuid,timestamptz,uuid)','bm.customer_setup_recovery_owner(uuid)','bm.customer_setup_owner_review(uuid,uuid)'] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_bootstrap_owner',f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC,bm_app,bm_worker,bm_queue_executor,bm_bootstrap_executor',f);
  END LOOP;
END $acl$;
GRANT EXECUTE ON FUNCTION bm.customer_setup_start_recoverable(uuid,jsonb,text),bm.customer_setup_operator_recovery(uuid,timestamptz,uuid),bm.customer_setup_owner_review(uuid,uuid) TO bm_app;
REVOKE CREATE ON SCHEMA bm FROM bm_bootstrap_owner;

-- These are global/actor control-plane records, never tenant financial evidence or portable activation commands.
-- Full-service backups retain aliases with canonical setups. Selective tenant repair must preserve all three tables.
INSERT INTO bm.customer_export_registry(schema_name,table_name,columns,row_scope,actor_column,excluded_fields,reason) VALUES
 ('bm','customer_onboarding_recovery_control',ARRAY['singleton','enabled']::text[],'excluded',NULL,ARRAY[]::text[],
  'Global onboarding rollout switch; preserve current control state during selective tenant recovery.'),
 ('bm','customer_onboarding_recovery_users',ARRAY['user_id','enabled']::text[],'excluded',NULL,ARRAY[]::text[],
  'Explicit actor rollout authority; never export or reactivate it through tenant data restore.'),
 ('bm','customer_setup_recovery_receipts',ARRAY['operator_user_id','request_key','setup_id','intent_sha256','created_at']::text[],'excluded',NULL,ARRAY[]::text[],
  'Immutable platform operator request aliases; retained with source setup history in full-service backups, preserved during selective tenant repair.');
