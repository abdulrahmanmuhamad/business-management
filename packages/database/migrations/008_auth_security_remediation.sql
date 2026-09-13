CREATE TABLE bm_auth.rate_limits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  key text NOT NULL UNIQUE,
  count integer NOT NULL CHECK (count >= 0),
  last_request bigint NOT NULL
);

GRANT SELECT, INSERT, UPDATE, DELETE ON bm_auth.rate_limits TO bm_runtime, bm_test_runtime;

UPDATE bm_auth.sessions
SET expires_at = LEAST(expires_at, authenticated_at + INTERVAL '12 hours')
WHERE expires_at > authenticated_at + INTERVAL '12 hours';

ALTER TABLE bm_auth.sessions
  ADD CONSTRAINT sessions_absolute_lifetime
  CHECK (expires_at <= authenticated_at + INTERVAL '12 hours');

CREATE OR REPLACE FUNCTION bm_auth.enforce_absolute_session_lifetime()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.authenticated_at IS DISTINCT FROM OLD.authenticated_at THEN
    RAISE EXCEPTION 'session authenticated_at is immutable' USING ERRCODE = '42501';
  END IF;
  NEW.expires_at := LEAST(NEW.expires_at, NEW.authenticated_at + INTERVAL '12 hours');
  RETURN NEW;
END
$$;

CREATE TRIGGER sessions_absolute_lifetime_guard
BEFORE INSERT OR UPDATE ON bm_auth.sessions
FOR EACH ROW EXECUTE FUNCTION bm_auth.enforce_absolute_session_lifetime();

CREATE OR REPLACE FUNCTION bm.protect_primary_owner_permission_grants()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, bm
AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM bm.tenant_memberships membership
    WHERE membership.tenant_id = OLD.tenant_id
      AND membership.id = OLD.membership_id
      AND membership.protected_primary
  ) THEN
    RAISE EXCEPTION 'protected primary owner permission grants cannot be changed or removed'
      USING ERRCODE = '42501';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER permission_grants_protect_primary_owner
BEFORE UPDATE OR DELETE ON bm.permission_grants
FOR EACH ROW EXECUTE FUNCTION bm.protect_primary_owner_permission_grants();

CREATE OR REPLACE FUNCTION bm.is_active_platform_administrator(candidate_user_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, bm_auth
AS $$
  SELECT EXISTS (
    SELECT 1 FROM bm_auth.platform_administrators administrator
    WHERE administrator.user_id = candidate_user_id AND administrator.status = 'active'
  )
$$;

REVOKE ALL ON FUNCTION bm.is_active_platform_administrator(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bm.is_active_platform_administrator(uuid) TO bm_app;
