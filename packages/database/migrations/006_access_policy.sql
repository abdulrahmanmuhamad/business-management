CREATE OR REPLACE FUNCTION bm.current_actor_id()
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog
AS $$
  SELECT NULLIF(current_setting('app.actor_id', true), '')::uuid
$$;

CREATE TABLE bm.tenant_memberships (
  tenant_id uuid NOT NULL REFERENCES bm.tenants(id),
  id uuid NOT NULL,
  user_id uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  role text NOT NULL CHECK (role IN ('primary_owner', 'partner', 'manager', 'employee')),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('pending', 'active', 'suspended', 'revoked')),
  protected_primary boolean NOT NULL DEFAULT false,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  activated_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, user_id),
  CHECK (NOT protected_primary OR (role = 'primary_owner' AND status = 'active')),
  CHECK ((status = 'revoked') = (revoked_at IS NOT NULL))
);

CREATE UNIQUE INDEX one_protected_primary_owner_per_tenant
  ON bm.tenant_memberships(tenant_id) WHERE protected_primary;
CREATE INDEX tenant_memberships_user_idx ON bm.tenant_memberships(user_id) WHERE status = 'active';

CREATE OR REPLACE FUNCTION bm.protect_primary_owner()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' AND OLD.protected_primary THEN
    RAISE EXCEPTION 'protected primary owner cannot be removed, demoted, reassigned, or revoked'
      USING ERRCODE = '42501';
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.protected_primary AND (
    NEW.protected_primary IS DISTINCT FROM true OR
    NEW.role IS DISTINCT FROM 'primary_owner' OR NEW.status IS DISTINCT FROM 'active' OR
    NEW.user_id IS DISTINCT FROM OLD.user_id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
  ) THEN
    RAISE EXCEPTION 'protected primary owner cannot be removed, demoted, reassigned, or revoked'
      USING ERRCODE = '42501';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER tenant_memberships_protect_primary_owner
BEFORE UPDATE OR DELETE ON bm.tenant_memberships
FOR EACH ROW EXECUTE FUNCTION bm.protect_primary_owner();

ALTER TABLE bm.employee_location_assignments
  ADD COLUMN location_role text,
  ADD CONSTRAINT employee_location_assignments_role_check
    CHECK (location_role IN ('primary_owner', 'partner', 'manager', 'employee'));

UPDATE bm.employee_location_assignments SET location_role = 'employee' WHERE location_role IS NULL;

ALTER TABLE bm.employee_location_assignments
  ALTER COLUMN location_role SET NOT NULL,
  ADD CONSTRAINT employee_location_assignments_membership_fk
    FOREIGN KEY (tenant_id, employee_membership_id)
    REFERENCES bm.tenant_memberships(tenant_id, id) ON DELETE RESTRICT;

CREATE TABLE bm.permission_grants (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  membership_id uuid NOT NULL,
  location_id uuid,
  feature text NOT NULL CHECK (feature IN (
    'about', 'profitability', 'margins', 'payroll', 'employee_rates', 'bank_card_data',
    'financial_reports', 'tax_review_flags', 'integration_settings', 'support_grants',
    'memberships', 'location_assignments', 'permissions'
  )),
  actions text[] NOT NULL,
  fields text[] NOT NULL DEFAULT ARRAY[]::text[],
  can_delegate boolean NOT NULL DEFAULT false,
  granted_by_membership_id uuid NOT NULL,
  grant_source text NOT NULL CHECK (grant_source IN ('role_template', 'owner_delegation')),
  starts_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  ends_at timestamptz,
  revoked_at timestamptz,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, membership_id) REFERENCES bm.tenant_memberships(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, granted_by_membership_id) REFERENCES bm.tenant_memberships(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT,
  CHECK (cardinality(actions) > 0),
  CHECK (actions <@ ARRAY['view','create','edit','cancel','approve','export','manage_settings','manage_assignments']::text[]),
  CHECK (array_position(actions, NULL) IS NULL AND array_position(fields, NULL) IS NULL),
  CHECK (ends_at IS NULL OR ends_at > starts_at),
  CHECK (revoked_at IS NULL OR revoked_at >= starts_at)
);

CREATE INDEX permission_grants_membership_idx
  ON bm.permission_grants(tenant_id, membership_id, location_id, feature);

ALTER TABLE bm.tenant_memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE bm.tenant_memberships FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_memberships_context ON bm.tenant_memberships
  USING (tenant_id = bm.current_tenant_id() OR user_id = bm.current_actor_id())
  WITH CHECK (tenant_id = bm.current_tenant_id());

ALTER TABLE bm.permission_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE bm.permission_grants FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON bm.permission_grants
  USING (tenant_id = bm.current_tenant_id())
  WITH CHECK (tenant_id = bm.current_tenant_id());

GRANT SELECT, INSERT, UPDATE, DELETE ON bm.tenant_memberships TO bm_app;
GRANT SELECT, INSERT, UPDATE ON bm.permission_grants TO bm_app;
