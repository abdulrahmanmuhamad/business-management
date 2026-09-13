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
      AND row_location_id IS NOT NULL
      AND row_location_id = ANY(support.locations)
  )
$$;

REVOKE ALL ON FUNCTION bm.support_scope_allows(uuid, uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bm.support_scope_allows(uuid, uuid, text, text) TO bm_app;

-- Existing empty approved grants are immediately non-authorizing under the
-- function above. The NOT VALID constraint protects every new or updated row
-- without making a forward deployment fail before a legacy empty grant can be
-- reviewed and explicitly revoked.
ALTER TABLE bm.support_grants
  ADD CONSTRAINT support_grants_active_locations_nonempty
  CHECK (status <> 'approved' OR cardinality(locations) > 0) NOT VALID;
