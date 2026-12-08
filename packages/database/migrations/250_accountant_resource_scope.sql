-- SV-05 accountant resource scope. Accountant authority is deliberately not a
-- membership and can select a different business than the membership shell.
-- Server adapters opt into this path only after the canonical accountant guard.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor,bm_bootstrap_owner;
GRANT EXECUTE ON FUNCTION bm.customer_budget_context(uuid,uuid) TO bm_bootstrap_owner;

CREATE FUNCTION bm.customer_budget_context(sid uuid,loc uuid,as_accountant boolean)
RETURNS TABLE(tenant_id uuid,actor_id uuid,member_role text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $function$
DECLARE a record; selected record; verified_access uuid;
BEGIN
 IF as_accountant IS NULL THEN RAISE EXCEPTION 'Invalid resource context' USING ERRCODE='BM422'; END IF;
 IF NOT as_accountant THEN
  RETURN QUERY SELECT * FROM bm.customer_budget_context(sid,loc); RETURN;
 END IF;
 -- Lock the actual session/account; the selected membership is intentionally
 -- irrelevant to the accountant's canonical access and cannot select a tenant.
 SELECT s.user_id INTO a FROM bm_auth.sessions s JOIN bm_auth.users u ON u.id=s.user_id AND u.status='active'
  WHERE s.id=sid AND s.selected_support_grant_id IS NULL AND s.auth_method IN ('email_otp','passkey')
    AND s.authenticated_at<=clock_timestamp() AND s.expires_at>clock_timestamp() FOR SHARE OF s,u;
 IF NOT FOUND THEN RAISE EXCEPTION 'Customer resource unavailable' USING ERRCODE='BM404'; END IF;
 SELECT * INTO selected FROM bm.accountant_session(sid);
 IF NOT FOUND THEN RAISE EXCEPTION 'Accountant resource unavailable' USING ERRCODE='BM404'; END IF;
 SELECT x.id INTO verified_access FROM bm.accountant_access x
  WHERE x.tenant_id=selected.tenant_id AND x.id=selected.access_id AND x.user_id=a.user_id AND x.status='active'
   AND (x.ends_on IS NULL OR x.ends_on>=bm.accountant_today(x.tenant_id)) FOR SHARE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Accountant resource unavailable' USING ERRCODE='BM404'; END IF;
 IF loc IS NOT NULL AND NOT EXISTS(SELECT 1 FROM bm.accountant_locations(selected.tenant_id,selected.access_id) x WHERE x.location_id=loc) THEN
  RAISE EXCEPTION 'Accountant resource unavailable' USING ERRCODE='BM404'; END IF;
 PERFORM set_config('app.tenant_id',selected.tenant_id::text,true);
 RETURN QUERY SELECT selected.tenant_id,a.user_id,'accountant'::text;
END $function$;

CREATE FUNCTION bm.customer_budget_reserve(sid uuid,kind text,requested_units numeric,request_key text,loc uuid,
  lease_seconds integer,as_accountant boolean) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $function$
DECLARE a record; policy bm.customer_budget_policies; prior bm.customer_budget_reservations;
  usage bm.customer_budget_usage; start_at timestamptz; end_at timestamptz; period integer; token uuid; reservation uuid;
BEGIN
  IF as_accountant AND kind NOT IN ('exports','api_requests') THEN RAISE EXCEPTION 'Accountant resource unavailable' USING ERRCODE='BM403'; END IF;
  SELECT * INTO a FROM bm.customer_budget_context(sid,loc,as_accountant);
  IF kind IS NULL OR kind NOT IN ('ocr','storage_bytes','exports','api_requests') OR requested_units IS NULL
    OR requested_units<1 OR requested_units>9223372036854775807 OR requested_units<>trunc(requested_units)
    OR request_key IS NULL OR char_length(request_key) NOT BETWEEN 8 AND 200 OR request_key~'[[:cntrl:]]'
    OR lease_seconds IS NULL OR lease_seconds NOT BETWEEN 1 AND 600 THEN
    RAISE EXCEPTION 'Invalid customer budget request' USING ERRCODE='BM422'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(a.tenant_id::text||':'||kind,24701));
  PERFORM bm.customer_budget_context(sid,loc,as_accountant);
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

CREATE FUNCTION bm.customer_api_budget_consume(sid uuid,loc uuid,as_accountant boolean) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $function$
DECLARE a record; policy bm.customer_budget_policies; usage bm.customer_budget_usage; start_at timestamptz; end_at timestamptz; period integer;
BEGIN
  SELECT * INTO a FROM bm.customer_budget_context(sid,loc,as_accountant);
  PERFORM pg_advisory_xact_lock(hashtextextended(a.tenant_id::text||':api_requests',24701));
  PERFORM bm.customer_budget_context(sid,loc,as_accountant);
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

CREATE FUNCTION bm.customer_budget_finish(sid uuid,reservation uuid,token uuid,outcome text,as_accountant boolean) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $function$
DECLARE a record; r bm.customer_budget_reservations;
BEGIN
  SELECT * INTO a FROM bm.customer_budget_context(sid,NULL::uuid,as_accountant);
  IF outcome IS NULL OR outcome NOT IN ('commit','release') THEN RAISE EXCEPTION 'Invalid budget outcome' USING ERRCODE='BM422'; END IF;
  SELECT * INTO r FROM bm.customer_budget_reservations x WHERE x.tenant_id=a.tenant_id AND x.id=reservation AND x.actor_user_id=a.actor_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Budget reservation unavailable' USING ERRCODE='BM404'; END IF;
  IF as_accountant AND r.resource NOT IN ('exports','api_requests') THEN RAISE EXCEPTION 'Accountant resource unavailable' USING ERRCODE='BM403'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(a.tenant_id::text||':'||r.resource,24701));
  PERFORM bm.customer_budget_context(sid,NULL::uuid,as_accountant);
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

CREATE FUNCTION bm.customer_export_lease_acquire(sid uuid,request_key text,lease_seconds integer,as_accountant boolean) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $function$
DECLARE a record; r bm.customer_export_leases; active integer;
BEGIN
  SELECT * INTO a FROM bm.customer_budget_context(sid,NULL::uuid,as_accountant);
  IF request_key IS NULL OR char_length(request_key) NOT BETWEEN 8 AND 200 OR request_key~'[[:cntrl:]]'
    OR lease_seconds IS NULL OR lease_seconds NOT BETWEEN 1 AND 600 THEN RAISE EXCEPTION 'Invalid export lease' USING ERRCODE='BM422'; END IF;
  PERFORM pg_advisory_xact_lock(24702,1);
  PERFORM bm.customer_budget_context(sid,NULL::uuid,as_accountant);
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

CREATE FUNCTION bm.customer_export_lease_release(sid uuid,lease uuid,token uuid,as_accountant boolean) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $function$
DECLARE a record; changed integer;
BEGIN
  SELECT * INTO a FROM bm.customer_budget_context(sid,NULL::uuid,as_accountant);
  UPDATE bm.customer_export_leases SET released_at=COALESCE(released_at,clock_timestamp())
   WHERE id=lease AND tenant_id=a.tenant_id AND actor_user_id=a.actor_id AND lease_token=token;
  GET DIAGNOSTICS changed=ROW_COUNT;
  RETURN changed=1;
END $function$;

CREATE FUNCTION bm.customer_export_lease_renew(sid uuid,lease uuid,token uuid,lease_seconds integer,as_accountant boolean) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $function$
DECLARE a record; changed integer;
BEGIN
  SELECT * INTO a FROM bm.customer_budget_context(sid,NULL::uuid,as_accountant);
  IF lease_seconds IS NULL OR lease_seconds NOT BETWEEN 1 AND 600 THEN RAISE EXCEPTION 'Invalid export lease' USING ERRCODE='BM422'; END IF;
  PERFORM pg_advisory_xact_lock(24702,1);
  PERFORM bm.customer_budget_context(sid,NULL::uuid,as_accountant);
  UPDATE bm.customer_export_leases SET expires_at=clock_timestamp()+make_interval(secs=>lease_seconds)
   WHERE id=lease AND tenant_id=a.tenant_id AND actor_user_id=a.actor_id AND lease_token=token
     AND released_at IS NULL AND expires_at>clock_timestamp();
  GET DIAGNOSTICS changed=ROW_COUNT;
  RETURN changed=1;
END $function$;

-- Preserve every old member/support signature, including defaults. Both paths
-- share the same quota/lease implementation and global admission mutex.
CREATE OR REPLACE FUNCTION bm.customer_budget_reserve(sid uuid,kind text,requested_units numeric,request_key text,loc uuid DEFAULT NULL,lease_seconds integer DEFAULT 120)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$ SELECT bm.customer_budget_reserve(sid,kind,requested_units,request_key,loc,lease_seconds,false) $$;
CREATE OR REPLACE FUNCTION bm.customer_api_budget_consume(sid uuid,loc uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$ SELECT bm.customer_api_budget_consume(sid,loc,false) $$;
CREATE OR REPLACE FUNCTION bm.customer_budget_finish(sid uuid,reservation uuid,token uuid,outcome text)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$ SELECT bm.customer_budget_finish(sid,reservation,token,outcome,false) $$;
CREATE OR REPLACE FUNCTION bm.customer_export_lease_acquire(sid uuid,request_key text,lease_seconds integer DEFAULT 120)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$ SELECT bm.customer_export_lease_acquire(sid,request_key,lease_seconds,false) $$;
CREATE OR REPLACE FUNCTION bm.customer_export_lease_release(sid uuid,lease uuid,token uuid)
RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$ SELECT bm.customer_export_lease_release(sid,lease,token,false) $$;
CREATE OR REPLACE FUNCTION bm.customer_export_lease_renew(sid uuid,lease uuid,token uuid,lease_seconds integer DEFAULT 120)
RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$ SELECT bm.customer_export_lease_renew(sid,lease,token,lease_seconds,false) $$;

DO $acl$ DECLARE signature text; BEGIN
 FOREACH signature IN ARRAY ARRAY[
  'bm.customer_budget_context(uuid,uuid,boolean)',
  'bm.customer_budget_reserve(uuid,text,numeric,text,uuid,integer,boolean)',
  'bm.customer_api_budget_consume(uuid,uuid,boolean)',
  'bm.customer_budget_finish(uuid,uuid,uuid,text,boolean)',
  'bm.customer_export_lease_acquire(uuid,text,integer,boolean)',
  'bm.customer_export_lease_release(uuid,uuid,uuid,boolean)',
  'bm.customer_export_lease_renew(uuid,uuid,uuid,integer,boolean)'
 ] LOOP
  EXECUTE format('ALTER FUNCTION %s OWNER TO %I',signature,
    CASE WHEN signature='bm.customer_budget_context(uuid,uuid,boolean)' THEN 'bm_bootstrap_owner' ELSE 'bm_queue_executor' END);
  EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC,bm_app,bm_worker,bm_bootstrap_executor',signature);
  IF signature<>'bm.customer_budget_context(uuid,uuid,boolean)' THEN EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO bm_app',signature);
  ELSE EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO bm_queue_executor',signature); END IF;
 END LOOP;
END $acl$;
REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor,bm_bootstrap_owner;
