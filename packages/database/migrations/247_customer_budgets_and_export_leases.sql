-- SV-05: shared exact tenant budgets and bounded export leases. No commercial
-- allowance is invented: absent policies have an unlimited measured budget.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor, bm_bootstrap_owner;
-- Lock-only column privileges let the fixed-purpose context command serialize
-- account/administrator revocation with admission, without a runtime table ACL.
GRANT UPDATE(id) ON bm_auth.users TO bm_queue_executor;
GRANT UPDATE(user_id) ON bm_auth.platform_administrators TO bm_queue_executor;

CREATE TABLE bm.customer_budget_policies (
  tenant_id uuid NOT NULL REFERENCES bm.tenants(id) ON DELETE RESTRICT,
  resource text NOT NULL CHECK (resource IN ('ocr','storage_bytes','exports','api_requests')),
  limit_units numeric(20,0) CHECK (limit_units BETWEEN 0 AND 9223372036854775807),
  window_seconds integer CHECK (window_seconds BETWEEN 1 AND 2678400),
  version integer NOT NULL DEFAULT 1 CHECK (version>0),
  changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(tenant_id,resource),
  CHECK ((resource='storage_bytes')=(window_seconds IS NULL))
);
CREATE TABLE bm.customer_budget_policy_history (
  tenant_id uuid NOT NULL,
  resource text NOT NULL,
  version integer NOT NULL,
  limit_units numeric(20,0),
  window_seconds integer,
  actor_user_id uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  command_key text NOT NULL,
  intent_sha256 text NOT NULL CHECK(intent_sha256 ~ '^[0-9a-f]{64}$'),
  reason text NOT NULL CHECK(char_length(btrim(reason)) BETWEEN 3 AND 500),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(tenant_id,resource,version),
  UNIQUE(tenant_id,resource,actor_user_id,command_key),
  FOREIGN KEY(tenant_id,resource) REFERENCES bm.customer_budget_policies(tenant_id,resource) ON DELETE RESTRICT
);
CREATE TABLE bm.customer_budget_usage (
  tenant_id uuid NOT NULL REFERENCES bm.tenants(id) ON DELETE RESTRICT,
  resource text NOT NULL CHECK(resource IN ('ocr','storage_bytes','exports','api_requests')),
  bucket_start timestamptz NOT NULL,
  bucket_end timestamptz,
  used_units numeric(20,0) NOT NULL DEFAULT 0 CHECK(used_units>=0),
  reserved_units numeric(20,0) NOT NULL DEFAULT 0 CHECK(reserved_units>=0),
  measurement_started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(tenant_id,resource,bucket_start),
  CHECK(bucket_end IS NULL OR bucket_end>bucket_start)
);
CREATE TABLE bm.customer_budget_reservations (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  resource text NOT NULL,
  bucket_start timestamptz NOT NULL,
  actor_user_id uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  session_id uuid NOT NULL,
  location_id uuid,
  command_key text NOT NULL CHECK(char_length(command_key) BETWEEN 8 AND 200 AND command_key !~ '[[:cntrl:]]'),
  units numeric(20,0) NOT NULL CHECK(units BETWEEN 1 AND 9223372036854775807),
  state text NOT NULL CHECK(state IN ('reserved','committed','released')),
  lease_token uuid NOT NULL DEFAULT gen_random_uuid(),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(tenant_id,id),
  UNIQUE(tenant_id,actor_user_id,resource,command_key),
  FOREIGN KEY(tenant_id,resource,bucket_start) REFERENCES bm.customer_budget_usage(tenant_id,resource,bucket_start) ON DELETE RESTRICT,
  FOREIGN KEY(tenant_id,location_id) REFERENCES bm.locations(tenant_id,id) ON DELETE RESTRICT
);
CREATE INDEX customer_budget_expiry ON bm.customer_budget_reservations(tenant_id,resource,expires_at) WHERE state='reserved';

CREATE TABLE bm.customer_export_leases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES bm.tenants(id) ON DELETE RESTRICT,
  actor_user_id uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  session_id uuid NOT NULL,
  command_key text NOT NULL CHECK(char_length(command_key) BETWEEN 8 AND 200 AND command_key !~ '[[:cntrl:]]'),
  lease_token uuid NOT NULL DEFAULT gen_random_uuid(),
  expires_at timestamptz NOT NULL,
  released_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(tenant_id,actor_user_id,command_key)
);
CREATE INDEX customer_export_active ON bm.customer_export_leases(expires_at,tenant_id,actor_user_id) WHERE released_at IS NULL;
CREATE TRIGGER customer_budget_policy_history_immutable BEFORE UPDATE OR DELETE ON bm.customer_budget_policy_history
  FOR EACH ROW EXECUTE FUNCTION bm.reject_immutable_change();

DO $rls$ DECLARE tab text; BEGIN
  FOREACH tab IN ARRAY ARRAY['customer_budget_policies','customer_budget_policy_history','customer_budget_usage','customer_budget_reservations','customer_export_leases'] LOOP
    EXECUTE format('ALTER TABLE bm.%I ENABLE ROW LEVEL SECURITY',tab);
    EXECUTE format('ALTER TABLE bm.%I FORCE ROW LEVEL SECURITY',tab);
    EXECUTE format('CREATE POLICY customer_budget_executor ON bm.%I TO bm_queue_executor,bm_bootstrap_owner USING(true) WITH CHECK(true)',tab);
    EXECUTE format('REVOKE ALL ON bm.%I FROM PUBLIC,bm_app,bm_worker,bm_bootstrap_executor',tab);
    EXECUTE format('GRANT SELECT,INSERT,UPDATE ON bm.%I TO bm_queue_executor',tab);
  END LOOP;
END $rls$;
GRANT SELECT,INSERT,UPDATE ON bm.customer_budget_policies TO bm_bootstrap_owner;
GRANT SELECT,INSERT ON bm.customer_budget_policy_history TO bm_bootstrap_owner;
GRANT SELECT ON bm.customer_budget_usage TO bm_bootstrap_owner;

-- This checks identity/current tenant, not business action authority. Every
-- resource producer must first run its existing canonical action/field guard.
-- A quota allowance never grants access to a financial operation or evidence.
CREATE FUNCTION bm.customer_budget_context(sid uuid, loc uuid DEFAULT NULL)
RETURNS TABLE(tenant_id uuid,actor_id uuid,member_role text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $function$
DECLARE a record; membership_role text; support_found uuid;
BEGIN
  SELECT s.selected_tenant_id,s.user_id,s.selected_support_grant_id INTO a
  FROM bm_auth.sessions s JOIN bm_auth.users u ON u.id=s.user_id AND u.status='active'
  WHERE s.id=sid AND s.auth_method IN ('email_otp','passkey') AND s.authenticated_at<=clock_timestamp()
    AND s.expires_at>clock_timestamp() AND s.selected_tenant_id IS NOT NULL FOR SHARE OF s,u;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Customer resource unavailable' USING ERRCODE='BM404'; END IF;
  IF a.selected_support_grant_id IS NULL THEN
    SELECT m.role INTO membership_role FROM bm.tenant_memberships m WHERE m.tenant_id=a.selected_tenant_id AND m.user_id=a.user_id AND m.status='active' FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Customer resource unavailable' USING ERRCODE='BM404'; END IF;
  ELSE
    SELECT g.id INTO support_found FROM bm.support_grants g JOIN bm_auth.platform_administrators p ON p.user_id=g.administrator_user_id AND p.status='active'
    WHERE g.tenant_id=a.selected_tenant_id AND g.id=a.selected_support_grant_id AND g.administrator_user_id=a.user_id
      AND g.status='approved' AND g.starts_at<=clock_timestamp() AND g.ends_at>clock_timestamp()
      AND (loc IS NULL OR loc=ANY(g.locations)) FOR SHARE OF g,p;
    IF NOT FOUND THEN RAISE EXCEPTION 'Customer resource unavailable' USING ERRCODE='BM404'; END IF;
  END IF;
  PERFORM set_config('app.tenant_id',a.selected_tenant_id::text,true);
  IF loc IS NOT NULL AND NOT EXISTS(SELECT 1 FROM bm.locations l WHERE l.tenant_id=a.selected_tenant_id AND l.id=loc) THEN
    RAISE EXCEPTION 'Customer resource unavailable' USING ERRCODE='BM404'; END IF;
  RETURN QUERY SELECT a.selected_tenant_id,a.user_id,membership_role;
END $function$;

CREATE FUNCTION bm.customer_budget_configure(sid uuid,t uuid,kind text,max_units numeric,period_seconds integer,
  expected_version integer,request_key text,reason_text text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $function$
DECLARE who uuid; prior bm.customer_budget_policies; receipt bm.customer_budget_policy_history; hash text;
BEGIN
  who:=bm.customer_operator(sid);
  IF kind IS NULL OR kind NOT IN ('ocr','storage_bytes','exports','api_requests')
    OR (max_units IS NOT NULL AND (max_units<0 OR max_units>9223372036854775807 OR max_units<>trunc(max_units)))
    OR (kind='storage_bytes' AND period_seconds IS NOT NULL)
    OR (kind<>'storage_bytes' AND (period_seconds IS NULL OR period_seconds NOT BETWEEN 1 AND 2678400))
    OR request_key IS NULL OR char_length(request_key) NOT BETWEEN 8 AND 200 OR request_key~'[[:cntrl:]]'
    OR reason_text IS NULL OR char_length(btrim(reason_text)) NOT BETWEEN 3 AND 500 THEN
    RAISE EXCEPTION 'Invalid customer budget policy' USING ERRCODE='BM422'; END IF;
  PERFORM set_config('app.tenant_id',t::text,true);
  IF NOT EXISTS(SELECT 1 FROM bm.tenants WHERE id=t) THEN RAISE EXCEPTION 'Customer unavailable' USING ERRCODE='BM404'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(t::text||':'||kind,24701));
  hash:=encode(sha256(convert_to(jsonb_build_object('resource',kind,'limit',max_units,'window',period_seconds,
    'expected_version',expected_version,'reason',btrim(reason_text))::text,'UTF8')),'hex');
  SELECT * INTO receipt FROM bm.customer_budget_policy_history h WHERE h.tenant_id=t AND h.resource=kind AND h.actor_user_id=who AND h.command_key=request_key;
  IF FOUND THEN
    IF receipt.intent_sha256<>hash THEN RAISE EXCEPTION 'Budget policy intent changed' USING ERRCODE='BM409'; END IF;
    RETURN jsonb_build_object('version',receipt.version,'resource',kind,'limit_units',receipt.limit_units::text,'window_seconds',receipt.window_seconds);
  END IF;
  SELECT * INTO prior FROM bm.customer_budget_policies p WHERE p.tenant_id=t AND p.resource=kind FOR UPDATE;
  IF COALESCE(prior.version,0) IS DISTINCT FROM expected_version THEN RAISE EXCEPTION 'Budget policy version changed' USING ERRCODE='BM409'; END IF;
  -- A window cannot be changed after any usage has accrued: changing it would
  -- silently reset an in-force allowance. A reviewed new period needs a separate
  -- explicit migration/reconciliation rather than rewriting measured history.
  IF (CASE WHEN kind='storage_bytes' THEN prior.window_seconds ELSE COALESCE(prior.window_seconds,86400) END) IS DISTINCT FROM period_seconds
    AND EXISTS(SELECT 1 FROM bm.customer_budget_usage u WHERE u.tenant_id=t AND u.resource=kind) THEN
    RAISE EXCEPTION 'Budget window has measured usage' USING ERRCODE='BM409'; END IF;
  INSERT INTO bm.customer_budget_policies(tenant_id,resource,limit_units,window_seconds,version)
  VALUES(t,kind,max_units,period_seconds,COALESCE(prior.version,0)+1)
  ON CONFLICT(tenant_id,resource) DO UPDATE SET limit_units=EXCLUDED.limit_units,window_seconds=EXCLUDED.window_seconds,
    version=EXCLUDED.version,changed_at=clock_timestamp();
  INSERT INTO bm.customer_budget_policy_history(tenant_id,resource,version,limit_units,window_seconds,actor_user_id,command_key,intent_sha256,reason)
  VALUES(t,kind,COALESCE(prior.version,0)+1,max_units,period_seconds,who,request_key,hash,btrim(reason_text));
  RETURN jsonb_build_object('version',COALESCE(prior.version,0)+1,'resource',kind,'limit_units',max_units::text,'window_seconds',period_seconds);
END $function$;

-- Called under the tenant/resource lock. Expiry releases only uncommitted holds;
-- committed charges and command receipts survive cleanup and process restarts.
CREATE FUNCTION bm.customer_budget_expire_scope(t uuid,kind text) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $function$
DECLARE r bm.customer_budget_reservations; n integer:=0;
BEGIN
  FOR r IN SELECT * FROM bm.customer_budget_reservations x WHERE x.tenant_id=t AND x.resource=kind
    AND x.state='reserved' AND x.expires_at<=clock_timestamp() ORDER BY x.expires_at LIMIT 100 FOR UPDATE LOOP
    UPDATE bm.customer_budget_usage SET reserved_units=reserved_units-r.units WHERE tenant_id=t AND resource=kind AND bucket_start=r.bucket_start;
    UPDATE bm.customer_budget_reservations SET state='released',updated_at=clock_timestamp() WHERE tenant_id=t AND id=r.id;
    n:=n+1;
  END LOOP;
  RETURN n;
END $function$;

CREATE FUNCTION bm.customer_budget_reserve(sid uuid,kind text,requested_units numeric,request_key text,loc uuid DEFAULT NULL,
  lease_seconds integer DEFAULT 120) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $function$
DECLARE a record; policy bm.customer_budget_policies; prior bm.customer_budget_reservations;
  usage bm.customer_budget_usage; start_at timestamptz; end_at timestamptz; period integer; token uuid; reservation uuid;
BEGIN
  SELECT * INTO a FROM bm.customer_budget_context(sid,loc);
  IF kind IS NULL OR kind NOT IN ('ocr','storage_bytes','exports','api_requests') OR requested_units IS NULL
    OR requested_units<1 OR requested_units>9223372036854775807 OR requested_units<>trunc(requested_units)
    OR request_key IS NULL OR char_length(request_key) NOT BETWEEN 8 AND 200 OR request_key~'[[:cntrl:]]'
    OR lease_seconds IS NULL OR lease_seconds NOT BETWEEN 1 AND 600 THEN
    RAISE EXCEPTION 'Invalid customer budget request' USING ERRCODE='BM422'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(a.tenant_id::text||':'||kind,24701));
  PERFORM bm.customer_budget_context(sid,loc);
  PERFORM bm.customer_budget_expire_scope(a.tenant_id,kind);
  SELECT * INTO policy FROM bm.customer_budget_policies p WHERE p.tenant_id=a.tenant_id AND p.resource=kind;
  SELECT * INTO prior FROM bm.customer_budget_reservations r WHERE r.tenant_id=a.tenant_id AND r.actor_user_id=a.actor_id AND r.resource=kind AND r.command_key=request_key FOR UPDATE;
  IF FOUND THEN
    IF prior.units<>requested_units OR prior.location_id IS DISTINCT FROM loc THEN
      RAISE EXCEPTION 'Budget reservation intent changed' USING ERRCODE='BM409'; END IF;
    -- Always settle this exact receipt even if an imported/recovered state has
    -- more expired rows than the bounded housekeeping sweep can visit.
    IF prior.state='reserved' AND prior.expires_at<=clock_timestamp() THEN
      UPDATE bm.customer_budget_usage SET reserved_units=reserved_units-prior.units
        WHERE tenant_id=a.tenant_id AND resource=kind AND bucket_start=prior.bucket_start;
      UPDATE bm.customer_budget_reservations SET state='released',updated_at=clock_timestamp() WHERE tenant_id=a.tenant_id AND id=prior.id;
      prior.state:='released';
    END IF;
    IF prior.state<>'released' THEN
      RETURN jsonb_build_object('allowed',true,'reservation_id',prior.id,'lease_token',prior.lease_token,'resource',kind,
        'units',prior.units::text,'state',prior.state,'expires_at',prior.expires_at,'warning',false);
    END IF;
  END IF;
  period:=COALESCE(policy.window_seconds,86400);
  start_at:=CASE WHEN kind='storage_bytes' THEN '1970-01-01T00:00:00Z'::timestamptz
    ELSE to_timestamp(floor(extract(epoch FROM clock_timestamp())/period)*period) END;
  end_at:=CASE WHEN kind='storage_bytes' THEN NULL ELSE start_at+make_interval(secs=>period) END;
  INSERT INTO bm.customer_budget_usage(tenant_id,resource,bucket_start,bucket_end) VALUES(a.tenant_id,kind,start_at,end_at) ON CONFLICT DO NOTHING;
  SELECT * INTO usage FROM bm.customer_budget_usage u WHERE u.tenant_id=a.tenant_id AND u.resource=kind AND u.bucket_start=start_at FOR UPDATE;
  IF policy.limit_units IS NOT NULL AND usage.used_units+usage.reserved_units+requested_units>policy.limit_units THEN
    RETURN jsonb_build_object('allowed',false,'resource',kind,'state','refused','reason','quota','retry_after_seconds',
      CASE WHEN end_at IS NULL THEN NULL ELSE greatest(1,ceil(extract(epoch FROM end_at-clock_timestamp()))) END,'warning',true);
  END IF;
  -- Bound uncommitted holds independently of commercial allowances. One bounded
  -- expiry sweep can therefore clear every crashed holder in this scope.
  IF (SELECT count(*) FROM bm.customer_budget_reservations r WHERE r.tenant_id=a.tenant_id AND r.resource=kind AND r.state='reserved')>=100 THEN
    RETURN jsonb_build_object('allowed',false,'resource',kind,'state','refused','reason','busy','retry_after_seconds',5,'warning',true);
  END IF;
  UPDATE bm.customer_budget_usage SET reserved_units=reserved_units+requested_units WHERE tenant_id=a.tenant_id AND resource=kind AND bucket_start=start_at;
  token:=gen_random_uuid(); reservation:=COALESCE(prior.id,gen_random_uuid());
  IF prior.id IS NULL THEN
    INSERT INTO bm.customer_budget_reservations(tenant_id,id,resource,bucket_start,actor_user_id,session_id,location_id,command_key,units,state,lease_token,expires_at)
    VALUES(a.tenant_id,reservation,kind,start_at,a.actor_id,sid,loc,request_key,requested_units,'reserved',token,clock_timestamp()+make_interval(secs=>lease_seconds));
  ELSE
    UPDATE bm.customer_budget_reservations SET bucket_start=start_at,session_id=sid,state='reserved',lease_token=token,
      expires_at=clock_timestamp()+make_interval(secs=>lease_seconds),updated_at=clock_timestamp() WHERE tenant_id=a.tenant_id AND id=reservation;
  END IF;
  RETURN jsonb_build_object('allowed',true,'reservation_id',reservation,'lease_token',token,'resource',kind,'units',requested_units::text,
    'state','reserved','expires_at',clock_timestamp()+make_interval(secs=>lease_seconds),
    'warning',policy.limit_units IS NOT NULL AND usage.used_units+usage.reserved_units+requested_units>=policy.limit_units*0.8);
END $function$;

-- API attempts have no caller-replay identity. Charge each authenticated attempt
-- against one shared window counter instead of persisting a receipt per read.
-- Financial command recovery has its own retained canonical receipts and must
-- be explicitly exempted by the gateway from a quota-induced lockout.
CREATE FUNCTION bm.customer_api_budget_consume(sid uuid,loc uuid DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $function$
DECLARE a record; policy bm.customer_budget_policies; usage bm.customer_budget_usage; start_at timestamptz; end_at timestamptz; period integer;
BEGIN
  SELECT * INTO a FROM bm.customer_budget_context(sid,loc);
  PERFORM pg_advisory_xact_lock(hashtextextended(a.tenant_id::text||':api_requests',24701));
  PERFORM bm.customer_budget_context(sid,loc);
  PERFORM bm.customer_budget_expire_scope(a.tenant_id,'api_requests');
  SELECT * INTO policy FROM bm.customer_budget_policies p WHERE p.tenant_id=a.tenant_id AND p.resource='api_requests';
  period:=COALESCE(policy.window_seconds,86400);
  start_at:=to_timestamp(floor(extract(epoch FROM clock_timestamp())/period)*period); end_at:=start_at+make_interval(secs=>period);
  INSERT INTO bm.customer_budget_usage(tenant_id,resource,bucket_start,bucket_end) VALUES(a.tenant_id,'api_requests',start_at,end_at) ON CONFLICT DO NOTHING;
  SELECT * INTO usage FROM bm.customer_budget_usage u WHERE u.tenant_id=a.tenant_id AND u.resource='api_requests' AND u.bucket_start=start_at FOR UPDATE;
  IF policy.limit_units IS NOT NULL AND usage.used_units+usage.reserved_units+1>policy.limit_units THEN
    RETURN jsonb_build_object('allowed',false,'resource','api_requests','reason','quota',
      'retry_after_seconds',greatest(1,ceil(extract(epoch FROM end_at-clock_timestamp()))),'warning',true); END IF;
  UPDATE bm.customer_budget_usage SET used_units=used_units+1 WHERE tenant_id=a.tenant_id AND resource='api_requests' AND bucket_start=start_at;
  RETURN jsonb_build_object('allowed',true,'resource','api_requests','warning',policy.limit_units IS NOT NULL AND usage.used_units+usage.reserved_units+1>=policy.limit_units*0.8);
END $function$;

CREATE FUNCTION bm.customer_budget_finish(sid uuid,reservation uuid,token uuid,outcome text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $function$
DECLARE a record; r bm.customer_budget_reservations;
BEGIN
  SELECT * INTO a FROM bm.customer_budget_context(sid);
  IF outcome IS NULL OR outcome NOT IN ('commit','release') THEN RAISE EXCEPTION 'Invalid budget outcome' USING ERRCODE='BM422'; END IF;
  SELECT * INTO r FROM bm.customer_budget_reservations x WHERE x.tenant_id=a.tenant_id AND x.id=reservation AND x.actor_user_id=a.actor_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Budget reservation unavailable' USING ERRCODE='BM404'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(a.tenant_id::text||':'||r.resource,24701));
  PERFORM bm.customer_budget_context(sid);
  SELECT * INTO r FROM bm.customer_budget_reservations x WHERE x.tenant_id=a.tenant_id AND x.id=reservation FOR UPDATE;
  IF r.lease_token IS DISTINCT FROM token THEN RAISE EXCEPTION 'Budget lease changed' USING ERRCODE='BM409'; END IF;
  IF r.state='committed' THEN
    IF outcome<>'commit' THEN RAISE EXCEPTION 'Committed budget cannot be released' USING ERRCODE='BM409'; END IF;
    RETURN jsonb_build_object('state','committed','reservation_id',r.id);
  END IF;
  IF r.state='released' THEN
    IF outcome='commit' THEN RAISE EXCEPTION 'Budget lease no longer active' USING ERRCODE='BM409'; END IF;
    RETURN jsonb_build_object('state','released','reservation_id',r.id);
  END IF;
  IF outcome='commit' AND r.expires_at<=clock_timestamp() THEN RAISE EXCEPTION 'Budget lease expired' USING ERRCODE='BM409'; END IF;
  UPDATE bm.customer_budget_usage SET reserved_units=reserved_units-r.units,
    used_units=used_units+CASE WHEN outcome='commit' THEN r.units ELSE 0 END
    WHERE tenant_id=r.tenant_id AND resource=r.resource AND bucket_start=r.bucket_start;
  UPDATE bm.customer_budget_reservations SET state=CASE WHEN outcome='commit' THEN 'committed' ELSE 'released' END,updated_at=clock_timestamp()
    WHERE tenant_id=r.tenant_id AND id=r.id;
  RETURN jsonb_build_object('state',CASE WHEN outcome='commit' THEN 'committed' ELSE 'released' END,'reservation_id',r.id);
END $function$;

CREATE FUNCTION bm.customer_usage_read(sid uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $function$
DECLARE a record; items jsonb; resource_name text;
BEGIN
  SELECT * INTO a FROM bm.customer_budget_context(sid);
  IF a.member_role NOT IN ('primary_owner','partner') OR a.member_role IS NULL THEN
    RAISE EXCEPTION 'Customer usage unavailable' USING ERRCODE='BM404'; END IF;
  FOREACH resource_name IN ARRAY ARRAY['ocr','storage_bytes','exports','api_requests'] LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended(a.tenant_id::text||':'||resource_name,24701));
    PERFORM bm.customer_budget_expire_scope(a.tenant_id,resource_name);
  END LOOP;
  SELECT COALESCE(jsonb_agg(jsonb_build_object('resource',kind,'limit_units',p.limit_units::text,'policy_version',COALESCE(p.version,0),
    'window_seconds',CASE WHEN kind='storage_bytes' THEN NULL ELSE COALESCE(p.window_seconds,86400) END,
    'used_units',COALESCE(u.used_units,0)::text,'reserved_units',COALESCE(u.reserved_units,0)::text,
    'measurement_started_at',u.measurement_started_at,'bucket_end',u.bucket_end) ORDER BY kind),'[]'::jsonb) INTO items
  FROM unnest(ARRAY['ocr','storage_bytes','exports','api_requests']) kind
  LEFT JOIN bm.customer_budget_policies p ON p.tenant_id=a.tenant_id AND p.resource=kind
  LEFT JOIN bm.customer_budget_usage u ON u.tenant_id=a.tenant_id AND u.resource=kind AND (u.bucket_end IS NULL OR u.bucket_end>clock_timestamp());
  RETURN jsonb_build_object('tenant_id',a.tenant_id,'coverage','instrumented_resource_requests','items',items);
END $function$;

CREATE FUNCTION bm.customer_export_lease_acquire(sid uuid,request_key text,lease_seconds integer DEFAULT 120) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $function$
DECLARE a record; r bm.customer_export_leases; active integer;
BEGIN
  SELECT * INTO a FROM bm.customer_budget_context(sid);
  IF request_key IS NULL OR char_length(request_key) NOT BETWEEN 8 AND 200 OR request_key~'[[:cntrl:]]'
    OR lease_seconds IS NULL OR lease_seconds NOT BETWEEN 1 AND 600 THEN RAISE EXCEPTION 'Invalid export lease' USING ERRCODE='BM422'; END IF;
  PERFORM pg_advisory_xact_lock(24702,1);
  PERFORM bm.customer_budget_context(sid);
  SELECT * INTO r FROM bm.customer_export_leases x WHERE x.tenant_id=a.tenant_id AND x.actor_user_id=a.actor_id AND x.command_key=request_key FOR UPDATE;
  IF FOUND AND r.released_at IS NULL AND r.expires_at>clock_timestamp() THEN
    RETURN jsonb_build_object('allowed',true,'lease_id',r.id,'lease_token',r.lease_token,'expires_at',r.expires_at); END IF;
  IF EXISTS(SELECT 1 FROM bm.customer_export_leases x WHERE x.tenant_id=a.tenant_id AND x.actor_user_id=a.actor_id AND x.released_at IS NULL AND x.expires_at>clock_timestamp()) THEN
    RETURN jsonb_build_object('allowed',false,'reason','person_busy','retry_after_seconds',5); END IF;
  IF EXISTS(SELECT 1 FROM bm.customer_export_leases x WHERE x.tenant_id=a.tenant_id AND x.released_at IS NULL AND x.expires_at>clock_timestamp()) THEN
    RETURN jsonb_build_object('allowed',false,'reason','tenant_busy','retry_after_seconds',5); END IF;
  SELECT count(*) INTO active FROM bm.customer_export_leases x WHERE x.released_at IS NULL AND x.expires_at>clock_timestamp();
  IF active>=2 THEN RETURN jsonb_build_object('allowed',false,'reason','busy','retry_after_seconds',5); END IF;
  INSERT INTO bm.customer_export_leases(tenant_id,actor_user_id,session_id,command_key,expires_at)
  VALUES(a.tenant_id,a.actor_id,sid,request_key,clock_timestamp()+make_interval(secs=>lease_seconds))
  ON CONFLICT(tenant_id,actor_user_id,command_key) DO UPDATE SET session_id=EXCLUDED.session_id,lease_token=gen_random_uuid(),
    expires_at=EXCLUDED.expires_at,released_at=NULL RETURNING * INTO r;
  RETURN jsonb_build_object('allowed',true,'lease_id',r.id,'lease_token',r.lease_token,'expires_at',r.expires_at);
END $function$;

CREATE FUNCTION bm.customer_export_lease_release(sid uuid,lease uuid,token uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $function$
DECLARE a record; changed integer;
BEGIN
  SELECT * INTO a FROM bm.customer_budget_context(sid);
  UPDATE bm.customer_export_leases SET released_at=COALESCE(released_at,clock_timestamp())
   WHERE id=lease AND tenant_id=a.tenant_id AND actor_user_id=a.actor_id AND lease_token=token;
  GET DIAGNOSTICS changed=ROW_COUNT;
  RETURN changed=1;
END $function$;

CREATE FUNCTION bm.customer_export_lease_renew(sid uuid,lease uuid,token uuid,lease_seconds integer DEFAULT 120) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $function$
DECLARE a record; changed integer;
BEGIN
  SELECT * INTO a FROM bm.customer_budget_context(sid);
  IF lease_seconds IS NULL OR lease_seconds NOT BETWEEN 1 AND 600 THEN RAISE EXCEPTION 'Invalid export lease' USING ERRCODE='BM422'; END IF;
  PERFORM pg_advisory_xact_lock(24702,1);
  PERFORM bm.customer_budget_context(sid);
  UPDATE bm.customer_export_leases SET expires_at=clock_timestamp()+make_interval(secs=>lease_seconds)
   WHERE id=lease AND tenant_id=a.tenant_id AND actor_user_id=a.actor_id AND lease_token=token
     AND released_at IS NULL AND expires_at>clock_timestamp();
  GET DIAGNOSTICS changed=ROW_COUNT;
  RETURN changed=1;
END $function$;

DO $acl$ DECLARE f record; BEGIN
  FOR f IN SELECT p.oid::regprocedure signature FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='bm' AND p.proname IN ('customer_budget_context','customer_budget_expire_scope','customer_budget_reserve','customer_budget_finish','customer_api_budget_consume',
      'customer_usage_read','customer_export_lease_acquire','customer_export_lease_release','customer_export_lease_renew') LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor',f.signature);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC,bm_app,bm_worker,bm_bootstrap_executor',f.signature);
  END LOOP;
END $acl$;
ALTER FUNCTION bm.customer_budget_configure(uuid,uuid,text,numeric,integer,integer,text,text) OWNER TO bm_bootstrap_owner;
REVOKE ALL ON FUNCTION bm.customer_budget_configure(uuid,uuid,text,numeric,integer,integer,text,text) FROM PUBLIC,bm_app,bm_worker,bm_bootstrap_executor;
GRANT EXECUTE ON FUNCTION bm.customer_budget_configure(uuid,uuid,text,numeric,integer,integer,text,text),
  bm.customer_budget_reserve(uuid,text,numeric,text,uuid,integer),bm.customer_budget_finish(uuid,uuid,uuid,text),
  bm.customer_usage_read(uuid),bm.customer_export_lease_acquire(uuid,text,integer),bm.customer_export_lease_release(uuid,uuid,uuid),
  bm.customer_export_lease_renew(uuid,uuid,uuid,integer),bm.customer_api_budget_consume(uuid,uuid) TO bm_app;
-- Async producers charge the originating accepted request once, before work is
-- queued. The worker receives no generic quota or cross-tenant finalize command.
REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor,bm_bootstrap_owner;
