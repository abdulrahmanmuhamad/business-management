-- FX-04 (UX-05, SA-03): the signed-in person's businesses by name, and an atomic business selection.
--
-- bm.business_directory(sid): for the session's own user, every ACTIVE membership with the business display name and
--   the membership role, nothing else. It does not broaden any read policy: it sets the tenant context to each of the
--   person's own active memberships in turn and reads that one tenant's name under the existing tenant_isolation
--   policy (bm_queue_executor receives column SELECT on bm.tenants(id, name) only; RLS still applies). An unrelated
--   business can never be listed because only the person's active memberships are visited. Support sessions get none.
-- bm.session_select_business(sid, tenant): selects a business for the session only if the person has an active
--   membership there at that moment. The membership row is locked FOR SHARE in the same statement, so a revocation
--   that commits first wins and one that commits later blocks until the selection is done (no stale selection).
--
-- Grants: EXECUTE to bm_app only; owner bm_queue_executor; no table grants to bm_app. Locking: FOR SHARE on one
-- membership row; UPDATE of one session row. Upgrade: additive; the old /api/v1/session/tenant check stays valid.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;
GRANT SELECT (id, name) ON bm.tenants TO bm_queue_executor;
GRANT SELECT, UPDATE (selected_tenant_id, selected_support_grant_id, updated_at) ON bm_auth.sessions TO bm_queue_executor;

CREATE FUNCTION bm.business_directory(sid uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE who uuid; item record; items jsonb := '[]'::jsonb; business_name text;
  prior_tenant text := current_setting('app.tenant_id', true); prior_grant text := current_setting('app.support_grant_id', true);
BEGIN
  SELECT s.user_id INTO who FROM bm_auth.sessions s JOIN bm_auth.users u ON u.id = s.user_id AND u.status = 'active'
   WHERE s.id = sid AND s.expires_at > clock_timestamp() AND s.selected_support_grant_id IS NULL;
  IF who IS NULL THEN RAISE EXCEPTION 'Business directory unavailable' USING ERRCODE = 'BM404'; END IF;
  FOR item IN SELECT m.tenant_id, m.role FROM bm.tenant_memberships m
               WHERE m.user_id = who AND m.status = 'active' ORDER BY m.created_at, m.id LIMIT 50 LOOP
    PERFORM set_config('app.tenant_id', item.tenant_id::text, true);
    PERFORM set_config('app.support_grant_id', '', true);
    SELECT t.name INTO business_name FROM bm.tenants t WHERE t.id = item.tenant_id;
    items := items || jsonb_build_array(jsonb_build_object('tenant_id', item.tenant_id, 'name', COALESCE(business_name, 'Business'), 'role', item.role));
  END LOOP;
  PERFORM set_config('app.tenant_id', COALESCE(prior_tenant, ''), true);
  PERFORM set_config('app.support_grant_id', COALESCE(prior_grant, ''), true);
  RETURN jsonb_build_object('items', items);
END $function$;

CREATE FUNCTION bm.session_select_business(sid uuid, p_tenant_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE who uuid; membership uuid; changed integer;
BEGIN
  SELECT s.user_id INTO who FROM bm_auth.sessions s JOIN bm_auth.users u ON u.id = s.user_id AND u.status = 'active'
   WHERE s.id = sid AND s.expires_at > clock_timestamp() FOR UPDATE OF s;
  IF who IS NULL THEN RAISE EXCEPTION 'Sign in again' USING ERRCODE = 'BM401'; END IF;
  SELECT m.id INTO membership FROM bm.tenant_memberships m
   WHERE m.tenant_id = p_tenant_id AND m.user_id = who AND m.status = 'active' FOR SHARE;
  IF membership IS NULL THEN RAISE EXCEPTION 'Business not available' USING ERRCODE = 'BM404'; END IF;
  UPDATE bm_auth.sessions SET selected_tenant_id = p_tenant_id, selected_support_grant_id = NULL, updated_at = transaction_timestamp()
   WHERE id = sid AND user_id = who;
  GET DIAGNOSTICS changed = ROW_COUNT;
  IF changed <> 1 THEN RAISE EXCEPTION 'Sign in again' USING ERRCODE = 'BM401'; END IF;
  RETURN jsonb_build_object('selected', true, 'tenant_id', p_tenant_id);
END $function$;

DO $acl$ DECLARE f record; BEGIN
  FOR f IN SELECT p.oid::regprocedure AS signature FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'bm' AND p.proname IN ('business_directory', 'session_select_business') LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f.signature);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f.signature);
  END LOOP;
END $acl$;
GRANT EXECUTE ON FUNCTION bm.business_directory(uuid), bm.session_select_business(uuid, uuid) TO bm_app;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
