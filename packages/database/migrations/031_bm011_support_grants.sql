-- BM-011 Support Grant Management. Migrations 001-030 are immutable history.
-- Public record_types are authoritative. The older feature arrays are a
-- derived compatibility projection for existing Foundation consumers.

DO $migration$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bm_queue_executor') THEN
    RAISE EXCEPTION '031 requires the reviewed bm_queue_executor role';
  END IF;
  IF pg_has_role('bm_app', 'bm_queue_executor', 'MEMBER') OR
     pg_has_role('bm_worker', 'bm_queue_executor', 'MEMBER') THEN
    RAISE EXCEPTION '031: runtime roles must not assume bm_queue_executor';
  END IF;
END
$migration$;

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;
GRANT USAGE ON SCHEMA bm_auth TO bm_queue_executor;

ALTER TABLE bm.permission_grants
  DROP CONSTRAINT permission_grants_feature_check;
ALTER TABLE bm.permission_grants
  ADD CONSTRAINT permission_grants_feature_check CHECK (feature IN (
    'about', 'profitability', 'margins', 'payroll', 'employee_rates', 'bank_card_data',
    'financial_reports', 'tax_review_flags', 'integration_settings', 'support_grants',
    'memberships', 'location_assignments', 'permissions', 'evidence', 'schedules',
    'operations', 'advances', 'retention'
  ));

INSERT INTO bm.permission_grants (
  tenant_id, id, membership_id, location_id, feature, actions, fields,
  can_delegate, granted_by_membership_id, grant_source
)
SELECT membership.tenant_id, gen_random_uuid(), membership.id, NULL, feature.name,
       ARRAY['view','create','edit','cancel','approve','export','manage_settings','manage_assignments']::text[],
       ARRAY['*']::text[], true, membership.id, 'role_template'
  FROM bm.tenant_memberships AS membership
 CROSS JOIN (VALUES ('operations'), ('advances'), ('retention')) AS feature(name)
 WHERE membership.role = 'primary_owner'
   AND membership.protected_primary
   AND membership.status = 'active'
   AND NOT EXISTS (
     SELECT 1 FROM bm.permission_grants AS existing
      WHERE existing.tenant_id = membership.tenant_id
        AND existing.membership_id = membership.id
        AND existing.feature = feature.name
        AND existing.revoked_at IS NULL
   );

CREATE FUNCTION bm.seed_primary_owner_bm011_grants()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
BEGIN
  IF NEW.role = 'primary_owner' AND NEW.protected_primary AND NEW.status = 'active' THEN
    INSERT INTO bm.permission_grants (
      tenant_id, id, membership_id, location_id, feature, actions, fields,
      can_delegate, granted_by_membership_id, grant_source
    )
    SELECT NEW.tenant_id, gen_random_uuid(), NEW.id, NULL, feature.name,
           ARRAY['view','create','edit','cancel','approve','export','manage_settings','manage_assignments']::text[],
           ARRAY['*']::text[], true, NEW.id, 'role_template'
      FROM (VALUES ('operations'), ('advances'), ('retention')) AS feature(name);
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER tenant_memberships_seed_bm011_grants
AFTER INSERT ON bm.tenant_memberships
FOR EACH ROW EXECUTE FUNCTION bm.seed_primary_owner_bm011_grants();

ALTER TABLE bm.support_grants
  ADD COLUMN record_types text[] NOT NULL DEFAULT ARRAY[]::text[],
  ADD COLUMN public_actions text[] NOT NULL DEFAULT ARRAY[]::text[],
  ADD COLUMN public_fields text[] NOT NULL DEFAULT ARRAY[]::text[],
  ADD COLUMN notes text,
  ADD COLUMN scope_contract_version smallint NOT NULL DEFAULT 0,
  ADD COLUMN revoked_by_user_id uuid REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  ADD COLUMN revoked_actor_kind text;

UPDATE bm.support_grants AS support
   SET record_types = ARRAY(
         SELECT DISTINCT mapped.record_type
           FROM unnest(support.features) AS feature(name)
           CROSS JOIN LATERAL (
             VALUES
               (CASE WHEN feature.name = 'about' THEN 'locations' END),
               (CASE WHEN feature.name IN ('payroll','employee_rates') THEN 'payroll' END),
               (CASE WHEN feature.name = 'financial_reports' THEN 'reports' END),
               (CASE WHEN feature.name IN ('memberships','location_assignments','permissions')
                     THEN 'business_roles' END),
               (CASE WHEN feature.name = 'evidence' THEN 'evidence' END),
               (CASE WHEN feature.name = 'schedules' THEN 'scheduling' END)
           ) AS mapped(record_type)
          WHERE mapped.record_type IS NOT NULL
          ORDER BY mapped.record_type
       ),
       public_actions = ARRAY(
         SELECT DISTINCT CASE WHEN action.name = 'manage_settings' THEN 'settings' ELSE action.name END
           FROM unnest(support.actions) AS action(name)
          WHERE action.name IN ('view','create','edit','cancel','approve','export','manage_settings')
          ORDER BY CASE WHEN action.name = 'manage_settings' THEN 'settings' ELSE action.name END
       ),
       public_fields = ARRAY(
         SELECT field.name FROM unnest(support.fields) AS field(name)
          WHERE field.name <> '*' ORDER BY field.name
       );

UPDATE bm.support_grants AS support
   SET revoked_by_user_id = membership.user_id,
       revoked_actor_kind = 'owner'
  FROM bm.tenant_memberships AS membership
 WHERE support.status = 'revoked'
   AND support.revoked_by_membership_id = membership.id
   AND support.tenant_id = membership.tenant_id;

ALTER TABLE bm.support_grants
  ADD CONSTRAINT support_grants_record_types_check CHECK (
    record_types <@ ARRAY[
      'operations','payroll','advances','scheduling','locations','business_roles',
      'reports','evidence','retention'
    ]::text[] AND array_position(record_types, NULL) IS NULL
  ),
  ADD CONSTRAINT support_grants_public_actions_check CHECK (
    public_actions <@ ARRAY['view','create','edit','cancel','approve','export','settings']::text[]
    AND array_position(public_actions, NULL) IS NULL
  ),
  ADD CONSTRAINT support_grants_public_fields_check CHECK (
    array_position(public_fields, NULL) IS NULL
  ),
  ADD CONSTRAINT support_grants_notes_check CHECK (notes IS NULL OR length(notes) <= 4000),
  ADD CONSTRAINT support_grants_contract_version_check CHECK (scope_contract_version IN (0, 1)),
  ADD CONSTRAINT support_grants_public_scope_check CHECK (
    scope_contract_version = 0 OR (
      cardinality(locations) > 0 AND cardinality(record_types) > 0 AND
      cardinality(public_actions) > 0 AND
      (mode = 'FULL' OR public_actions <@ ARRAY['view','export']::text[])
    )
  ),
  ADD CONSTRAINT support_grants_revoked_actor_kind_check CHECK (
    revoked_actor_kind IS NULL OR revoked_actor_kind IN ('owner', 'support')
  );

-- Replace the legacy approval/revocation equivalence checks so a requested
-- grant can be relinquished by its exact administrator without inventing an
-- owner membership. Previously approved rows keep their approver metadata.
DO $drop_legacy_checks$
DECLARE
  item record;
BEGIN
  FOR item IN
    SELECT constraint_name, check_clause
      FROM information_schema.check_constraints
     WHERE constraint_schema = 'bm'
       AND constraint_name IN (
         SELECT constraint_name
           FROM information_schema.table_constraints
          WHERE table_schema = 'bm' AND table_name = 'support_grants'
       )
  LOOP
    IF item.check_clause LIKE '%approved_by_membership_id%approved_at%' OR
       item.check_clause LIKE '%revoked_by_membership_id%revoked_at%' THEN
      EXECUTE format('ALTER TABLE bm.support_grants DROP CONSTRAINT %I', item.constraint_name);
    END IF;
  END LOOP;
END
$drop_legacy_checks$;

ALTER TABLE bm.support_grants
  ADD CONSTRAINT support_grants_approval_metadata_check CHECK (
    (approved_by_membership_id IS NULL) = (approved_at IS NULL) AND
    (status <> 'approved' OR approved_by_membership_id IS NOT NULL) AND
    (status NOT IN ('requested','rejected') OR approved_by_membership_id IS NULL)
  ),
  ADD CONSTRAINT support_grants_revocation_metadata_check CHECK (
    (status = 'revoked') =
      (revoked_at IS NOT NULL AND revoked_by_user_id IS NOT NULL AND revoked_actor_kind IS NOT NULL)
  );

CREATE UNIQUE INDEX support_grants_one_successor_idx
  ON bm.support_grants(tenant_id, supersedes_grant_id)
  WHERE supersedes_grant_id IS NOT NULL;

CREATE FUNCTION bm.guard_bm011_support_grant_update()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
BEGIN
  IF OLD.scope_contract_version = 1 AND OLD.status = 'approved' AND (
    NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR
    NEW.administrator_user_id IS DISTINCT FROM OLD.administrator_user_id OR
    NEW.mode IS DISTINCT FROM OLD.mode OR NEW.locations IS DISTINCT FROM OLD.locations OR
    NEW.features IS DISTINCT FROM OLD.features OR NEW.actions IS DISTINCT FROM OLD.actions OR
    NEW.fields IS DISTINCT FROM OLD.fields OR NEW.starts_at IS DISTINCT FROM OLD.starts_at OR
    NEW.ends_at IS DISTINCT FROM OLD.ends_at OR NEW.record_types IS DISTINCT FROM OLD.record_types OR
    NEW.public_actions IS DISTINCT FROM OLD.public_actions OR
    NEW.public_fields IS DISTINCT FROM OLD.public_fields OR NEW.notes IS DISTINCT FROM OLD.notes OR
    NEW.supersedes_grant_id IS DISTINCT FROM OLD.supersedes_grant_id OR
    NEW.approved_by_membership_id IS DISTINCT FROM OLD.approved_by_membership_id OR
    NEW.approved_at IS DISTINCT FROM OLD.approved_at
  ) THEN
    RAISE EXCEPTION 'approved support scope is immutable; create an extension successor'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER support_grants_bm011_update_guard
BEFORE UPDATE ON bm.support_grants
FOR EACH ROW EXECUTE FUNCTION bm.guard_bm011_support_grant_update();

CREATE POLICY foundation_command_access ON bm.support_grant_history
  TO bm_queue_executor USING (true) WITH CHECK (true);

GRANT SELECT ON bm_auth.sessions, bm_auth.users, bm_auth.platform_administrators TO bm_queue_executor;
GRANT SELECT ON bm.locations, bm.tenant_memberships, bm.permission_grants TO bm_queue_executor;
GRANT SELECT, INSERT, UPDATE ON bm.support_grants TO bm_queue_executor;
GRANT SELECT, INSERT ON bm.support_grant_history TO bm_queue_executor;
GRANT SELECT, INSERT ON bm.audit_events, bm.outbox_events TO bm_queue_executor;
GRANT SELECT, INSERT, UPDATE ON bm.idempotency_records TO bm_queue_executor;

REVOKE INSERT, UPDATE, DELETE ON bm.support_grants FROM bm_app, bm_worker, PUBLIC;
REVOKE INSERT, UPDATE, DELETE ON bm.support_grant_history FROM bm_app, bm_worker, PUBLIC;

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
SET search_path = pg_catalog
AS $$
  SELECT EXISTS (
    SELECT 1 FROM bm.support_grants AS support
     WHERE support.tenant_id = row_tenant_id
       AND support.id = bm.current_support_grant_id()
       AND support.administrator_user_id = bm.current_actor_id()
       AND bm.is_active_platform_administrator(support.administrator_user_id)
       AND support.status = 'approved'
       AND support.starts_at <= statement_timestamp()
       AND statement_timestamp() < support.ends_at
       AND required_feature = ANY(support.features)
       AND required_action = ANY(support.actions)
       AND row_location_id IS NOT NULL
       AND row_location_id = ANY(support.locations)
  )
$$;

CREATE FUNCTION bm.support_internal_features(requested_record_types text[])
RETURNS text[]
LANGUAGE sql
IMMUTABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT COALESCE(array_agg(DISTINCT feature.name ORDER BY feature.name), ARRAY[]::text[])
    FROM unnest(requested_record_types) AS record_type(name)
   CROSS JOIN LATERAL unnest(CASE record_type.name
     WHEN 'operations' THEN ARRAY['operations']::text[]
     WHEN 'payroll' THEN ARRAY['payroll','employee_rates']::text[]
     WHEN 'advances' THEN ARRAY['advances']::text[]
     WHEN 'scheduling' THEN ARRAY['schedules']::text[]
     WHEN 'locations' THEN ARRAY['about']::text[]
     WHEN 'business_roles' THEN ARRAY['memberships','location_assignments','permissions']::text[]
     WHEN 'reports' THEN ARRAY['financial_reports']::text[]
     WHEN 'evidence' THEN ARRAY['evidence']::text[]
     WHEN 'retention' THEN ARRAY['retention']::text[]
     ELSE ARRAY[]::text[]
   END) AS feature(name)
$$;

CREATE FUNCTION bm.support_internal_actions(requested_actions text[])
RETURNS text[]
LANGUAGE sql
IMMUTABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT COALESCE(array_agg(CASE WHEN action.name = 'settings' THEN 'manage_settings'
                                 ELSE action.name END ORDER BY action.name), ARRAY[]::text[])
    FROM unnest(requested_actions) AS action(name)
$$;

CREATE FUNCTION bm.support_internal_fields(requested_fields text[])
RETURNS text[]
LANGUAGE sql
IMMUTABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT COALESCE(array_agg(CASE WHEN field.name = '*' THEN 'public-literal:*'
                                 ELSE field.name END ORDER BY field.name), ARRAY[]::text[])
    FROM unnest(requested_fields) AS field(name)
$$;

CREATE FUNCTION bm.support_public_grant(support_row bm.support_grants)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT jsonb_build_object(
    'id', support_row.id,
    'version', support_row.version,
    'administrator_id', support_row.administrator_user_id,
    'location_ids', to_jsonb(support_row.locations),
    'actions', to_jsonb(support_row.public_actions),
    'fields', to_jsonb(support_row.public_fields),
    'starts_at', support_row.starts_at,
    'ends_at', support_row.ends_at,
    'state', CASE
      WHEN support_row.status = 'approved' AND statement_timestamp() >= support_row.ends_at THEN 'expired'
      WHEN support_row.status = 'rejected' THEN 'revoked'
      ELSE support_row.status
    END,
    'approved_by', approver.user_id,
    'mode', support_row.mode,
    'record_types', to_jsonb(support_row.record_types)
  ) || CASE WHEN support_row.notes IS NULL THEN '{}'::jsonb
            ELSE jsonb_build_object('notes', support_row.notes) END
    FROM (SELECT 1) AS singleton
    LEFT JOIN bm.tenant_memberships AS approver
      ON approver.tenant_id = support_row.tenant_id
     AND approver.id = support_row.approved_by_membership_id
$$;

CREATE FUNCTION bm.support_session(
  requested_session_id uuid,
  require_passkey boolean DEFAULT false
)
RETURNS TABLE (
  actor_id uuid,
  selected_tenant_id uuid,
  selected_support_grant_id uuid,
  administrator_active boolean,
  membership_id uuid,
  membership_role text,
  protected_primary boolean
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
BEGIN
  IF current_setting('role', true) IS DISTINCT FROM 'bm_app' OR
     NOT pg_has_role(session_user, 'bm_app', 'MEMBER') OR
     pg_has_role(session_user, 'bm_worker', 'MEMBER') OR
     pg_has_role(session_user, 'bm_queue_executor', 'MEMBER') THEN
    RAISE EXCEPTION 'support capabilities require an authenticated application session'
      USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT session.user_id, session.selected_tenant_id, session.selected_support_grant_id,
         administrator.status = 'active', membership.id, membership.role,
         membership.protected_primary
    FROM bm_auth.sessions AS session
    JOIN bm_auth.users AS identity
      ON identity.id = session.user_id AND identity.status = 'active'
    LEFT JOIN bm_auth.platform_administrators AS administrator
      ON administrator.user_id = session.user_id
    LEFT JOIN bm.tenant_memberships AS membership
      ON membership.tenant_id = session.selected_tenant_id
     AND membership.user_id = session.user_id
     AND membership.status = 'active'
   WHERE session.id = requested_session_id
     AND session.auth_method IN ('email_otp','passkey')
     AND (NOT require_passkey OR session.auth_method = 'passkey')
     AND session.authenticated_at <= statement_timestamp()
     AND statement_timestamp() < session.expires_at;
END
$$;

CREATE FUNCTION bm.support_management_authorized(
  context_tenant_id uuid,
  context_actor_id uuid,
  context_membership_id uuid,
  required_action text
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  WITH RECURSIVE candidate AS (
    SELECT permission.*, membership.user_id,
           membership.role AS membership_role, membership.protected_primary
      FROM bm.permission_grants AS permission
      JOIN bm.tenant_memberships AS membership
        ON membership.tenant_id = permission.tenant_id
       AND membership.id = permission.membership_id
     WHERE permission.tenant_id = context_tenant_id
       AND membership.status = 'active'
       AND permission.revoked_at IS NULL
       AND permission.starts_at <= statement_timestamp()
       AND (permission.ends_at IS NULL OR statement_timestamp() < permission.ends_at)
  ), effective AS (
    SELECT permission.* FROM candidate AS permission
     WHERE permission.grant_source = 'role_template'
       AND permission.location_id IS NULL
       AND permission.membership_role = 'primary_owner'
       AND permission.protected_primary
    UNION
    SELECT child.* FROM candidate AS child
    JOIN effective AS parent ON parent.membership_id = child.granted_by_membership_id
   WHERE child.grant_source = 'owner_delegation'
     AND parent.can_delegate AND parent.feature = child.feature
     AND parent.location_id IS NOT DISTINCT FROM child.location_id
     AND child.actions <@ parent.actions
     AND (ARRAY['*']::text[] <@ parent.fields OR child.fields <@ parent.fields)
     AND child.membership_role = 'partner'
  )
  SELECT EXISTS (
    SELECT 1 FROM effective AS permission
     WHERE permission.membership_id = context_membership_id
       AND permission.user_id = context_actor_id
       AND permission.feature = 'support_grants'
       AND permission.location_id IS NULL
       AND required_action = ANY(permission.actions)
       AND ('*' = ANY(permission.fields) OR 'support_grant' = ANY(permission.fields))
       AND (
         (permission.membership_role = 'primary_owner' AND permission.protected_primary) OR
         (permission.membership_role = 'partner' AND permission.grant_source = 'owner_delegation')
       )
  )
$$;

CREATE FUNCTION bm.support_scope_authorized(
  context_tenant_id uuid,
  context_actor_id uuid,
  context_membership_id uuid,
  requested_locations uuid[],
  requested_record_types text[],
  requested_actions text[],
  requested_fields text[]
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  WITH RECURSIVE candidate AS (
    SELECT permission.*, membership.user_id,
           membership.role AS membership_role, membership.protected_primary
      FROM bm.permission_grants AS permission
      JOIN bm.tenant_memberships AS membership
        ON membership.tenant_id = permission.tenant_id
       AND membership.id = permission.membership_id
     WHERE permission.tenant_id = context_tenant_id
       AND membership.status = 'active'
       AND permission.revoked_at IS NULL
       AND permission.starts_at <= statement_timestamp()
       AND (permission.ends_at IS NULL OR statement_timestamp() < permission.ends_at)
  ), effective AS (
    SELECT permission.* FROM candidate AS permission
     WHERE permission.grant_source = 'role_template'
       AND permission.location_id IS NULL
       AND (
         (permission.membership_role = 'primary_owner' AND permission.protected_primary) OR
         permission.membership_role = 'partner'
       )
    UNION
    SELECT child.* FROM candidate AS child
    JOIN effective AS parent ON parent.membership_id = child.granted_by_membership_id
   WHERE child.grant_source = 'owner_delegation'
     AND parent.can_delegate AND parent.feature = child.feature
     AND (parent.location_id IS NOT DISTINCT FROM child.location_id OR
          parent.location_id IS NULL)
     AND child.actions <@ parent.actions
     AND (ARRAY['*']::text[] <@ parent.fields OR child.fields <@ parent.fields)
     AND child.membership_role IN ('primary_owner','partner','manager')
  ), requested AS (
    SELECT location_id, feature
      FROM unnest(requested_locations) AS location_id
     CROSS JOIN unnest(bm.support_internal_features(requested_record_types)) AS feature
  )
  SELECT NOT EXISTS (
    SELECT 1 FROM requested AS scope
     WHERE NOT EXISTS (
       SELECT 1 FROM effective AS permission
        WHERE permission.membership_id = context_membership_id
          AND permission.user_id = context_actor_id
          AND permission.feature = scope.feature
          AND (permission.location_id IS NULL OR permission.location_id = scope.location_id)
          AND bm.support_internal_actions(requested_actions) <@ permission.actions
          AND (ARRAY['*']::text[] <@ permission.fields OR requested_fields <@ permission.fields)
     )
  )
$$;

CREATE FUNCTION bm.write_support_change(
  changed_grant bm.support_grants,
  context_actor_id uuid,
  changed_state text,
  audit_action text,
  context_actor_representation text,
  previous_scope jsonb,
  change_notes text
)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
BEGIN
  INSERT INTO bm.support_grant_history
    (tenant_id, id, support_grant_id, actor_user_id, action, snapshot)
  VALUES
    (changed_grant.tenant_id, gen_random_uuid(), changed_grant.id, context_actor_id,
     changed_state, to_jsonb(changed_grant));

  INSERT INTO bm.audit_events
    (tenant_id, id, actor_id, actor_kind, action, record_type, record_id,
     record_version, details)
  VALUES
    (changed_grant.tenant_id, gen_random_uuid(), context_actor_id, 'user', audit_action,
     'support_grant', changed_grant.id, changed_grant.version,
     jsonb_build_object(
       'actor_representation', context_actor_representation,
       'administrator_id', changed_grant.administrator_user_id,
       'grant_id', changed_grant.id,
       'supersedes_grant_id', changed_grant.supersedes_grant_id,
       'mode', changed_grant.mode,
       'location_ids', changed_grant.locations,
       'record_types', changed_grant.record_types,
       'actions', changed_grant.public_actions,
       'fields', changed_grant.public_fields,
       'state', changed_state,
       'change_notes', change_notes,
       'old', previous_scope,
       'new', jsonb_build_object(
         'administrator_id', changed_grant.administrator_user_id,
         'mode', changed_grant.mode,
         'location_ids', changed_grant.locations,
         'record_types', changed_grant.record_types,
         'actions', changed_grant.public_actions,
         'fields', changed_grant.public_fields,
         'starts_at', changed_grant.starts_at,
         'ends_at', changed_grant.ends_at,
         'state', changed_state
       ),
       'source', 'bm-011'
     ));

  INSERT INTO bm.outbox_events
    (tenant_id, id, aggregate_type, aggregate_id, aggregate_version, event_type, payload)
  VALUES
    (changed_grant.tenant_id, gen_random_uuid(), 'support_grant', changed_grant.id,
     changed_grant.version, 'support.grant.changed.v1',
     jsonb_build_object(
       'grant_id', changed_grant.id,
       'version', changed_grant.version,
       'administrator_id', changed_grant.administrator_user_id,
       'mode', changed_grant.mode,
       'state', changed_state,
       'starts_at', changed_grant.starts_at,
       'ends_at', changed_grant.ends_at
     ));
END
$$;

CREATE FUNCTION bm.resolve_support_request_tenant(
  requested_session_id uuid,
  requested_location_ids uuid[]
)
RETURNS uuid
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  context record;
  resolved_tenant_id uuid;
  location_count integer;
  normalized_locations uuid[];
BEGIN
  SELECT * INTO context FROM bm.support_session(requested_session_id, false);
  IF NOT FOUND OR NOT context.administrator_active OR
     context.selected_support_grant_id IS NOT NULL THEN
    RAISE EXCEPTION 'active platform administrator session required' USING ERRCODE = '42501';
  END IF;
  normalized_locations := ARRAY(
    SELECT DISTINCT value FROM unnest(requested_location_ids) AS value ORDER BY value
  );
  IF requested_location_ids IS NULL OR cardinality(requested_location_ids) = 0 OR
     cardinality(normalized_locations) <> cardinality(requested_location_ids) THEN
    RAISE EXCEPTION 'support locations are invalid' USING ERRCODE = 'BM422';
  END IF;
  SELECT (array_agg(location.tenant_id ORDER BY location.tenant_id))[1], count(*)
    INTO resolved_tenant_id, location_count
    FROM bm.locations AS location
   WHERE location.id = ANY(normalized_locations);
  IF location_count <> cardinality(normalized_locations) OR
     EXISTS (
       SELECT 1 FROM bm.locations AS location
        WHERE location.id = ANY(normalized_locations) AND location.tenant_id <> resolved_tenant_id
     ) OR
     (context.selected_tenant_id IS NOT NULL AND
       context.selected_tenant_id <> resolved_tenant_id) THEN
    RAISE EXCEPTION 'support locations do not resolve to one tenant' USING ERRCODE = 'BM404';
  END IF;
  RETURN resolved_tenant_id;
END
$$;

CREATE FUNCTION bm.request_support_grant(
  requested_session_id uuid,
  requested_administrator_id uuid,
  requested_location_ids uuid[],
  requested_actions text[],
  requested_fields text[],
  requested_starts_at timestamptz,
  requested_ends_at timestamptz,
  requested_notes text,
  requested_mode text,
  requested_record_types text[],
  command_key text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  context record;
  context_tenant_id uuid;
  location_count integer;
  command record;
  normalized_locations uuid[];
  normalized_actions text[];
  normalized_fields text[];
  normalized_record_types text[];
  command_payload jsonb;
  changed bm.support_grants%ROWTYPE;
  response jsonb;
BEGIN
  SELECT * INTO context FROM bm.support_session(requested_session_id, false);
  IF NOT FOUND OR NOT context.administrator_active OR context.actor_id <> requested_administrator_id OR
     context.selected_support_grant_id IS NOT NULL THEN
    RAISE EXCEPTION 'active platform administrator session required' USING ERRCODE = '42501';
  END IF;

  normalized_locations := ARRAY(SELECT DISTINCT value FROM unnest(requested_location_ids) AS value ORDER BY value);
  normalized_actions := ARRAY(SELECT DISTINCT value FROM unnest(requested_actions) AS value ORDER BY value);
  normalized_fields := ARRAY(SELECT DISTINCT value FROM unnest(requested_fields) AS value ORDER BY value);
  normalized_record_types := ARRAY(SELECT DISTINCT value FROM unnest(requested_record_types) AS value ORDER BY value);
  IF requested_location_ids IS NULL OR cardinality(requested_location_ids) = 0 OR
     cardinality(normalized_locations) <> cardinality(requested_location_ids) OR
     requested_actions IS NULL OR cardinality(requested_actions) = 0 OR
     cardinality(normalized_actions) <> cardinality(requested_actions) OR
     requested_fields IS NULL OR cardinality(normalized_fields) <> cardinality(requested_fields) OR
     requested_record_types IS NULL OR cardinality(requested_record_types) = 0 OR
     cardinality(normalized_record_types) <> cardinality(requested_record_types) OR
     requested_actions <@ ARRAY['view','create','edit','cancel','approve','export','settings']::text[] IS NOT TRUE OR
     requested_record_types <@ ARRAY[
       'operations','payroll','advances','scheduling','locations','business_roles',
       'reports','evidence','retention'
     ]::text[] IS NOT TRUE OR
     requested_mode NOT IN ('READ_ONLY','FULL') OR
     (requested_mode = 'READ_ONLY' AND
       requested_actions <@ ARRAY['view','export']::text[] IS NOT TRUE) OR
     requested_ends_at <= requested_starts_at OR
     requested_notes IS NOT NULL AND length(requested_notes) > 4000 THEN
    RAISE EXCEPTION 'invalid support request scope' USING ERRCODE = 'BM422';
  END IF;

  SELECT (array_agg(location.tenant_id ORDER BY location.tenant_id))[1], count(*)
    INTO context_tenant_id, location_count
    FROM bm.locations AS location
   WHERE location.id = ANY(normalized_locations);
  IF location_count <> cardinality(normalized_locations) OR
     EXISTS (
       SELECT 1 FROM bm.locations AS location
        WHERE location.id = ANY(normalized_locations) AND location.tenant_id <> context_tenant_id
     ) OR
     (context.selected_tenant_id IS NOT NULL AND context.selected_tenant_id <> context_tenant_id) THEN
    RAISE EXCEPTION 'support locations do not resolve to one tenant' USING ERRCODE = 'BM404';
  END IF;

  command_payload := jsonb_build_object(
    'administrator_id', requested_administrator_id, 'location_ids', normalized_locations,
    'actions', normalized_actions, 'fields', normalized_fields,
    'starts_at', requested_starts_at, 'ends_at', requested_ends_at,
    'notes', requested_notes, 'mode', requested_mode,
    'record_types', normalized_record_types
  );
  SELECT * INTO command FROM bm.reserve_schedule_command(
    context_tenant_id, context.actor_id, 'support_grant.request', command_key, command_payload
  );
  IF command.replayed THEN RETURN command.stored_response; END IF;

  INSERT INTO bm.support_grants (
    tenant_id, id, administrator_user_id, mode, locations, features, actions, fields,
    starts_at, ends_at, status, requested_by_user_id, record_types, public_actions,
    public_fields, notes, scope_contract_version
  ) VALUES (
    context_tenant_id, gen_random_uuid(), context.actor_id, requested_mode,
    normalized_locations, bm.support_internal_features(normalized_record_types),
    bm.support_internal_actions(normalized_actions), bm.support_internal_fields(normalized_fields),
    requested_starts_at, requested_ends_at, 'requested', context.actor_id,
    normalized_record_types, normalized_actions, normalized_fields, requested_notes, 1
  ) RETURNING * INTO changed;

  PERFORM bm.write_support_change(
    changed, context.actor_id, 'requested', 'support_grant.requested',
    'platform_administrator', NULL, requested_notes
  );
  response := bm.support_public_grant(changed);
  PERFORM bm.complete_schedule_command(
    context_tenant_id, context.actor_id, 'support_grant.request', command_key, response
  );
  RETURN response;
END
$$;

CREATE FUNCTION bm.approve_or_extend_support_grant(
  requested_session_id uuid,
  requested_grant_id uuid,
  expected_version integer,
  requested_starts_at timestamptz,
  requested_ends_at timestamptz,
  requested_actions text[],
  requested_fields text[],
  requested_mode text,
  requested_record_types text[],
  command_key text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  context record;
  predecessor bm.support_grants%ROWTYPE;
  changed bm.support_grants%ROWTYPE;
  command record;
  normalized_actions text[];
  normalized_fields text[];
  normalized_record_types text[];
  command_payload jsonb;
  response jsonb;
BEGIN
  SELECT * INTO context FROM bm.support_session(requested_session_id, true);
  IF NOT FOUND OR context.selected_tenant_id IS NULL OR
     context.selected_support_grant_id IS NOT NULL OR context.membership_id IS NULL THEN
    RAISE EXCEPTION 'independent passkey owner session required' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO predecessor FROM bm.support_grants
   WHERE tenant_id = context.selected_tenant_id AND id = requested_grant_id
   FOR UPDATE;
  IF NOT FOUND OR predecessor.scope_contract_version <> 1 THEN
    RAISE EXCEPTION 'support grant not found' USING ERRCODE = 'BM404';
  END IF;
  IF predecessor.administrator_user_id = context.actor_id OR
     NOT bm.support_management_authorized(
       predecessor.tenant_id, context.actor_id, context.membership_id, 'approve'
     ) THEN
    RAISE EXCEPTION 'support approval is not authorized' USING ERRCODE = '42501';
  END IF;
  normalized_actions := ARRAY(SELECT DISTINCT value FROM unnest(requested_actions) AS value ORDER BY value);
  normalized_fields := ARRAY(SELECT DISTINCT value FROM unnest(requested_fields) AS value ORDER BY value);
  normalized_record_types := ARRAY(SELECT DISTINCT value FROM unnest(requested_record_types) AS value ORDER BY value);
  IF requested_actions IS NULL OR cardinality(requested_actions) = 0 OR
     cardinality(normalized_actions) <> cardinality(requested_actions) OR
     requested_fields IS NULL OR cardinality(normalized_fields) <> cardinality(requested_fields) OR
     requested_record_types IS NULL OR cardinality(requested_record_types) = 0 OR
     cardinality(normalized_record_types) <> cardinality(requested_record_types) OR
     normalized_actions <@ ARRAY['view','create','edit','cancel','approve','export','settings']::text[]
       IS NOT TRUE OR
     normalized_record_types <@ ARRAY[
       'operations','payroll','advances','scheduling','locations','business_roles',
       'reports','evidence','retention'
     ]::text[] IS NOT TRUE OR
     requested_mode NOT IN ('READ_ONLY','FULL') OR
     (requested_mode = 'READ_ONLY' AND normalized_actions <@ ARRAY['view','export']::text[] IS NOT TRUE) OR
     requested_ends_at <= requested_starts_at THEN
    RAISE EXCEPTION 'approval scope is invalid' USING ERRCODE = 'BM422';
  END IF;

  command_payload := jsonb_build_object(
    'grant_id', requested_grant_id, 'expected_version', expected_version,
    'starts_at', requested_starts_at, 'ends_at', requested_ends_at,
    'actions', normalized_actions, 'fields', normalized_fields, 'mode', requested_mode,
    'record_types', normalized_record_types
  );
  IF NOT bm.support_scope_authorized(
    predecessor.tenant_id, context.actor_id, context.membership_id, predecessor.locations,
    normalized_record_types, normalized_actions, normalized_fields
  ) THEN
    RAISE EXCEPTION 'approval exceeds current delegation ceiling' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO command FROM bm.reserve_schedule_command(
    predecessor.tenant_id, context.actor_id, 'support_grant.approve_or_extend',
    command_key, command_payload
  );
  IF command.replayed THEN RETURN command.stored_response; END IF;

  IF predecessor.version <> expected_version THEN
    RAISE EXCEPTION 'support grant version conflict' USING ERRCODE = '40001';
  END IF;
  IF normalized_actions <@ predecessor.public_actions IS NOT TRUE OR
     normalized_fields <@ predecessor.public_fields IS NOT TRUE OR
     normalized_record_types <@ predecessor.record_types IS NOT TRUE OR
     (predecessor.mode = 'READ_ONLY' AND requested_mode <> 'READ_ONLY') OR
     (predecessor.status = 'requested' AND (
       requested_starts_at < predecessor.starts_at OR requested_ends_at > predecessor.ends_at
     )) OR
     (predecessor.status = 'approved' AND requested_starts_at < predecessor.ends_at) OR
     predecessor.status NOT IN ('requested','approved') THEN
    RAISE EXCEPTION 'approval exceeds requested support scope' USING ERRCODE = 'BM422';
  END IF;
  IF predecessor.status = 'requested' THEN
    UPDATE bm.support_grants
       SET mode = requested_mode,
           features = bm.support_internal_features(normalized_record_types),
           actions = bm.support_internal_actions(normalized_actions),
           fields = bm.support_internal_fields(normalized_fields),
           starts_at = requested_starts_at, ends_at = requested_ends_at,
           status = 'approved', approved_by_membership_id = context.membership_id,
           approved_at = transaction_timestamp(), record_types = normalized_record_types,
           public_actions = normalized_actions, public_fields = normalized_fields,
           version = version + 1, updated_at = transaction_timestamp()
     WHERE tenant_id = predecessor.tenant_id AND id = predecessor.id
     RETURNING * INTO changed;
  ELSE
    INSERT INTO bm.support_grants (
      tenant_id, id, administrator_user_id, mode, locations, features, actions, fields,
      starts_at, ends_at, status, requested_by_user_id, approved_by_membership_id,
      approved_at, supersedes_grant_id, record_types, public_actions, public_fields,
      notes, scope_contract_version
    ) VALUES (
      predecessor.tenant_id, gen_random_uuid(), predecessor.administrator_user_id,
      requested_mode, predecessor.locations, bm.support_internal_features(normalized_record_types),
      bm.support_internal_actions(normalized_actions), bm.support_internal_fields(normalized_fields),
      requested_starts_at, requested_ends_at, 'approved', predecessor.requested_by_user_id,
      context.membership_id, transaction_timestamp(), predecessor.id, normalized_record_types,
      normalized_actions, normalized_fields, predecessor.notes, 1
    ) RETURNING * INTO changed;
  END IF;

  PERFORM bm.write_support_change(
    changed, context.actor_id, 'approved',
    CASE WHEN predecessor.status = 'requested' THEN 'support_grant.approved'
         ELSE 'support_grant.extended' END,
    CASE WHEN context.protected_primary THEN 'protected_primary_owner'
         ELSE 'delegated_partner' END,
    bm.support_public_grant(predecessor), NULL
  );
  response := bm.support_public_grant(changed);
  PERFORM bm.complete_schedule_command(
    predecessor.tenant_id, context.actor_id, 'support_grant.approve_or_extend', command_key, response
  );
  RETURN response;
END
$$;

CREATE FUNCTION bm.revoke_support_grant(
  requested_session_id uuid,
  requested_grant_id uuid,
  expected_version integer,
  requested_notes text,
  command_key text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  context record;
  current_grant bm.support_grants%ROWTYPE;
  changed bm.support_grants%ROWTYPE;
  command record;
  self_relinquish boolean;
  command_payload jsonb;
  response jsonb;
BEGIN
  SELECT * INTO context FROM bm.support_session(requested_session_id, false);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'authenticated support revocation session required' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO current_grant FROM bm.support_grants
   WHERE id = requested_grant_id
     AND (tenant_id = context.selected_tenant_id OR id = context.selected_support_grant_id)
   FOR UPDATE;
  IF NOT FOUND OR current_grant.scope_contract_version <> 1 THEN
    RAISE EXCEPTION 'support grant not found' USING ERRCODE = 'BM404';
  END IF;
  self_relinquish := context.administrator_active AND
    current_grant.administrator_user_id = context.actor_id AND
    (context.selected_support_grant_id IS NULL OR
     context.selected_support_grant_id = current_grant.id);
  IF NOT self_relinquish AND (
    context.selected_support_grant_id IS NOT NULL OR context.membership_id IS NULL OR
    NOT bm.support_management_authorized(
      current_grant.tenant_id, context.actor_id, context.membership_id, 'cancel'
    )
  ) THEN
    RAISE EXCEPTION 'support revocation is not authorized' USING ERRCODE = '42501';
  END IF;
  IF requested_notes IS NOT NULL AND length(requested_notes) > 4000 THEN
    RAISE EXCEPTION 'support revocation notes are invalid' USING ERRCODE = 'BM422';
  END IF;

  command_payload := jsonb_build_object(
    'grant_id', requested_grant_id, 'expected_version', expected_version, 'notes', requested_notes
  );
  SELECT * INTO command FROM bm.reserve_schedule_command(
    current_grant.tenant_id, context.actor_id, 'support_grant.revoke', command_key, command_payload
  );
  IF command.replayed THEN RETURN command.stored_response; END IF;

  IF current_grant.version <> expected_version THEN
    RAISE EXCEPTION 'support grant version conflict' USING ERRCODE = '40001';
  END IF;
  IF current_grant.status NOT IN ('requested','approved') THEN
    RAISE EXCEPTION 'support grant cannot be revoked' USING ERRCODE = '55000';
  END IF;

  UPDATE bm.support_grants
     SET status = 'revoked', revoked_by_membership_id = CASE WHEN self_relinquish THEN NULL
                                                             ELSE context.membership_id END,
         revoked_by_user_id = context.actor_id,
         revoked_actor_kind = CASE WHEN self_relinquish THEN 'support' ELSE 'owner' END,
         revoked_at = transaction_timestamp(), version = version + 1,
         updated_at = transaction_timestamp()
   WHERE tenant_id = current_grant.tenant_id AND id = current_grant.id
   RETURNING * INTO changed;

  PERFORM bm.write_support_change(
    changed, context.actor_id, 'revoked', 'support_grant.revoked',
    CASE WHEN self_relinquish THEN 'platform_administrator'
         WHEN context.protected_primary THEN 'protected_primary_owner'
         ELSE 'delegated_partner' END,
    bm.support_public_grant(current_grant), requested_notes
  );
  response := jsonb_build_object(
    'id', changed.id, 'version', changed.version, 'status', 'cancelled',
    'request_id', gen_random_uuid()::text
  );
  PERFORM bm.complete_schedule_command(
    current_grant.tenant_id, context.actor_id, 'support_grant.revoke', command_key, response
  );
  RETURN response;
END
$$;

ALTER FUNCTION bm.seed_primary_owner_bm011_grants() OWNER TO bm_queue_executor;
ALTER FUNCTION bm.guard_bm011_support_grant_update() OWNER TO bm_queue_executor;
ALTER FUNCTION bm.support_scope_allows(uuid, uuid, text, text) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.support_internal_features(text[]) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.support_internal_actions(text[]) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.support_internal_fields(text[]) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.support_public_grant(bm.support_grants) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.support_session(uuid, boolean) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.support_management_authorized(uuid, uuid, uuid, text) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.support_scope_authorized(uuid, uuid, uuid, uuid[], text[], text[], text[])
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.write_support_change(bm.support_grants, uuid, text, text, text, jsonb, text)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.resolve_support_request_tenant(uuid, uuid[]) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.request_support_grant(
  uuid, uuid, uuid[], text[], text[], timestamptz, timestamptz, text, text, text[], text
) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.approve_or_extend_support_grant(
  uuid, uuid, integer, timestamptz, timestamptz, text[], text[], text, text[], text
) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.revoke_support_grant(uuid, uuid, integer, text, text)
  OWNER TO bm_queue_executor;

REVOKE EXECUTE ON FUNCTION
  bm.seed_primary_owner_bm011_grants(),
  bm.guard_bm011_support_grant_update(),
  bm.support_scope_allows(uuid, uuid, text, text),
  bm.support_internal_features(text[]),
  bm.support_internal_actions(text[]),
  bm.support_internal_fields(text[]),
  bm.support_public_grant(bm.support_grants),
  bm.support_session(uuid, boolean),
  bm.support_management_authorized(uuid, uuid, uuid, text),
  bm.support_scope_authorized(uuid, uuid, uuid, uuid[], text[], text[], text[]),
  bm.write_support_change(bm.support_grants, uuid, text, text, text, jsonb, text),
  bm.resolve_support_request_tenant(uuid, uuid[]),
  bm.request_support_grant(
    uuid, uuid, uuid[], text[], text[], timestamptz, timestamptz, text, text, text[], text
  ),
  bm.approve_or_extend_support_grant(
    uuid, uuid, integer, timestamptz, timestamptz, text[], text[], text, text[], text
  ),
  bm.revoke_support_grant(uuid, uuid, integer, text, text)
  FROM PUBLIC, bm_worker;

GRANT EXECUTE ON FUNCTION bm.support_scope_allows(uuid, uuid, text, text) TO bm_app;

GRANT EXECUTE ON FUNCTION
  bm.resolve_support_request_tenant(uuid, uuid[]),
  bm.request_support_grant(
    uuid, uuid, uuid[], text[], text[], timestamptz, timestamptz, text, text, text[], text
  ),
  bm.approve_or_extend_support_grant(
    uuid, uuid, integer, timestamptz, timestamptz, text[], text[], text, text[], text
  ),
  bm.revoke_support_grant(uuid, uuid, integer, text, text)
  TO bm_app;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
