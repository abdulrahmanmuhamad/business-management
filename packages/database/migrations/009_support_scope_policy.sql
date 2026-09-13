CREATE OR REPLACE FUNCTION bm.support_scope_allows(
  row_tenant_id uuid,
  row_location_id uuid,
  required_feature text,
  required_action text
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, bm
AS $$
  SELECT EXISTS (
    SELECT 1 FROM bm.support_grants support
    WHERE support.tenant_id = row_tenant_id
      AND support.id = bm.current_support_grant_id()
      AND support.administrator_user_id = bm.current_actor_id()
      AND support.status = 'approved'
      AND support.starts_at <= statement_timestamp()
      AND statement_timestamp() < support.ends_at
      AND required_feature = ANY(support.features)
      AND required_action = ANY(support.actions)
      AND (
        (row_location_id IS NULL AND cardinality(support.locations) = 0) OR
        row_location_id = ANY(support.locations)
      )
  )
$$;

REVOKE ALL ON FUNCTION bm.support_scope_allows(uuid, uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bm.support_scope_allows(uuid, uuid, text, text) TO bm_app;

DROP POLICY tenant_isolation ON bm.locations;
CREATE POLICY tenant_isolation ON bm.locations
  USING (
    tenant_id = bm.current_tenant_id() AND
    (bm.current_support_grant_id() IS NULL OR bm.support_scope_allows(tenant_id, id, 'about', 'view'))
  )
  WITH CHECK (
    tenant_id = bm.current_tenant_id() AND
    (bm.current_support_grant_id() IS NULL OR bm.support_scope_allows(tenant_id, id, 'about', 'edit'))
  );

DROP POLICY tenant_isolation ON bm.employee_location_assignments;
CREATE POLICY tenant_isolation ON bm.employee_location_assignments
  USING (
    tenant_id = bm.current_tenant_id() AND
    (bm.current_support_grant_id() IS NULL OR
      bm.support_scope_allows(tenant_id, location_id, 'location_assignments', 'view'))
  )
  WITH CHECK (
    tenant_id = bm.current_tenant_id() AND
    (bm.current_support_grant_id() IS NULL OR
      bm.support_scope_allows(tenant_id, location_id, 'location_assignments', 'manage_assignments'))
  );

DROP POLICY tenant_isolation ON bm.pnc_machines;
CREATE POLICY tenant_isolation ON bm.pnc_machines
  USING (
    tenant_id = bm.current_tenant_id() AND
    (bm.current_support_grant_id() IS NULL OR
      bm.support_scope_allows(tenant_id, location_id, 'integration_settings', 'view'))
  )
  WITH CHECK (
    tenant_id = bm.current_tenant_id() AND
    (bm.current_support_grant_id() IS NULL OR
      bm.support_scope_allows(tenant_id, location_id, 'integration_settings', 'manage_settings'))
  );

DROP POLICY tenant_isolation ON bm.permission_grants;
CREATE POLICY tenant_isolation ON bm.permission_grants
  USING (tenant_id = bm.current_tenant_id() AND bm.current_support_grant_id() IS NULL)
  WITH CHECK (tenant_id = bm.current_tenant_id() AND bm.current_support_grant_id() IS NULL);

DROP POLICY tenant_memberships_context ON bm.tenant_memberships;
CREATE POLICY tenant_memberships_context ON bm.tenant_memberships
  USING (
    bm.current_support_grant_id() IS NULL AND
    (tenant_id = bm.current_tenant_id() OR user_id = bm.current_actor_id())
  )
  WITH CHECK (tenant_id = bm.current_tenant_id() AND bm.current_support_grant_id() IS NULL);

DROP POLICY tenant_isolation ON bm.support_grants;
CREATE POLICY tenant_isolation ON bm.support_grants
  USING (
    tenant_id = bm.current_tenant_id() AND
    (bm.current_support_grant_id() IS NULL OR
      (id = bm.current_support_grant_id() AND administrator_user_id = bm.current_actor_id()))
  )
  WITH CHECK (tenant_id = bm.current_tenant_id() AND bm.current_support_grant_id() IS NULL);

DROP POLICY tenant_isolation ON bm.support_grant_history;
CREATE POLICY tenant_isolation ON bm.support_grant_history
  USING (tenant_id = bm.current_tenant_id() AND bm.current_support_grant_id() IS NULL)
  WITH CHECK (tenant_id = bm.current_tenant_id() AND bm.current_support_grant_id() IS NULL);

DO $policy$
DECLARE
  table_name text;
  tenant_expression text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY[
    'tenants', 'legal_entities', 'tenant_settings', 'retention_policies',
    'foundation_counters', 'audit_events', 'outbox_events', 'outbox_deliveries',
    'consumer_effects', 'idempotency_records'
  ]
  LOOP
    tenant_expression := CASE WHEN table_name = 'tenants' THEN 'id' ELSE 'tenant_id' END;
    EXECUTE format('DROP POLICY tenant_isolation ON bm.%I', table_name);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON bm.%I USING (%s = bm.current_tenant_id() AND bm.current_support_grant_id() IS NULL) WITH CHECK (%s = bm.current_tenant_id() AND bm.current_support_grant_id() IS NULL)',
      table_name, tenant_expression, tenant_expression
    );
  END LOOP;
END
$policy$;
