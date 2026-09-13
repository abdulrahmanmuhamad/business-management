CREATE OR REPLACE FUNCTION bm.current_support_grant_id()
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog
AS $$
  SELECT NULLIF(current_setting('app.support_grant_id', true), '')::uuid
$$;

CREATE TABLE bm.support_grants (
  tenant_id uuid NOT NULL REFERENCES bm.tenants(id),
  id uuid NOT NULL,
  administrator_user_id uuid NOT NULL REFERENCES bm_auth.platform_administrators(user_id) ON DELETE RESTRICT,
  mode text NOT NULL CHECK (mode IN ('READ_ONLY', 'FULL')),
  locations uuid[] NOT NULL DEFAULT ARRAY[]::uuid[],
  features text[] NOT NULL,
  actions text[] NOT NULL,
  fields text[] NOT NULL DEFAULT ARRAY[]::text[],
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'requested' CHECK (status IN ('requested', 'approved', 'revoked', 'rejected')),
  requested_by_user_id uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  requested_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  approved_by_membership_id uuid,
  approved_at timestamptz,
  revoked_by_membership_id uuid,
  revoked_at timestamptz,
  supersedes_grant_id uuid,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, approved_by_membership_id) REFERENCES bm.tenant_memberships(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, revoked_by_membership_id) REFERENCES bm.tenant_memberships(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, supersedes_grant_id) REFERENCES bm.support_grants(tenant_id, id) ON DELETE RESTRICT,
  CHECK (ends_at > starts_at),
  CHECK (cardinality(features) > 0 AND cardinality(actions) > 0),
  CHECK (array_position(locations, NULL) IS NULL AND array_position(features, NULL) IS NULL AND
         array_position(actions, NULL) IS NULL AND array_position(fields, NULL) IS NULL),
  CHECK (actions <@ ARRAY['view','create','edit','cancel','approve','export','manage_settings','manage_assignments']::text[]),
  CHECK (mode = 'FULL' OR actions <@ ARRAY['view','export']::text[]),
  CHECK ((status IN ('approved', 'revoked')) =
         (approved_by_membership_id IS NOT NULL AND approved_at IS NOT NULL)),
  CHECK ((status = 'revoked') = (revoked_by_membership_id IS NOT NULL AND revoked_at IS NOT NULL))
);

CREATE INDEX support_grants_admin_validity_idx
  ON bm.support_grants(administrator_user_id, status, starts_at, ends_at);

ALTER TABLE bm_auth.sessions
  ADD CONSTRAINT sessions_selected_support_grant_fk
  FOREIGN KEY (selected_tenant_id, selected_support_grant_id)
  REFERENCES bm.support_grants(tenant_id, id) ON DELETE SET NULL;

CREATE TABLE bm.support_grant_history (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  support_grant_id uuid NOT NULL,
  actor_user_id uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  action text NOT NULL CHECK (action IN ('requested', 'approved', 'revoked', 'rejected')),
  snapshot jsonb NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, support_grant_id) REFERENCES bm.support_grants(tenant_id, id) ON DELETE RESTRICT
);

CREATE TRIGGER support_grant_history_immutable
BEFORE UPDATE OR DELETE ON bm.support_grant_history
FOR EACH ROW EXECUTE FUNCTION bm.reject_immutable_change();

ALTER TABLE bm.support_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE bm.support_grants FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON bm.support_grants
  USING (tenant_id = bm.current_tenant_id())
  WITH CHECK (tenant_id = bm.current_tenant_id());

ALTER TABLE bm.support_grant_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE bm.support_grant_history FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON bm.support_grant_history
  USING (tenant_id = bm.current_tenant_id())
  WITH CHECK (tenant_id = bm.current_tenant_id());

GRANT SELECT, INSERT, UPDATE ON bm.support_grants TO bm_app;
GRANT SELECT, INSERT ON bm.support_grant_history TO bm_app;
