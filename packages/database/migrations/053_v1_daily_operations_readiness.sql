-- V1 daily-operations readiness. Migrations 001-052 remain immutable history.

DO $migration$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bm_queue_executor') THEN
    RAISE EXCEPTION '053 requires the reviewed bm_queue_executor role';
  END IF;
  IF pg_has_role('bm_app', 'bm_queue_executor', 'MEMBER') OR
     pg_has_role('bm_worker', 'bm_queue_executor', 'MEMBER') THEN
    RAISE EXCEPTION '053: runtime roles must not assume bm_queue_executor';
  END IF;
END
$migration$;

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

ALTER TABLE bm.permission_grants
  ADD COLUMN assignment_default boolean NOT NULL DEFAULT false;
COMMENT ON COLUMN bm.permission_grants.assignment_default IS
  'True only for narrow grants derived from an active employee location assignment.';

-- A manual location-scoped operations grant is the owner's explicit
-- replacement for the assignment-derived default. Keeping this rule in the
-- schema preserves rolling compatibility for application code that is also
-- exercised against pre-053 databases during migration verification.
CREATE FUNCTION bm.replace_employee_operations_default()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
BEGIN
  IF NEW.feature = 'operations' AND NEW.location_id IS NOT NULL
     AND NOT NEW.assignment_default THEN
    UPDATE bm.permission_grants AS existing
       SET revoked_at = transaction_timestamp(), version = existing.version + 1
     WHERE existing.tenant_id = NEW.tenant_id
       AND existing.membership_id = NEW.membership_id
       AND existing.location_id = NEW.location_id
       AND existing.feature = 'operations'
       AND existing.assignment_default
       AND existing.revoked_at IS NULL;
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER replace_employee_operations_default
BEFORE INSERT ON bm.permission_grants
FOR EACH ROW EXECUTE FUNCTION bm.replace_employee_operations_default();

-- An active employee-location assignment carries the narrow operational default
-- requested for V1: read/create and own-entry correction. Cancellation remains
-- a separate explicit grant. Any historical operations grant, including a
-- revoked one, is treated as a deliberate owner decision and is never replaced.
CREATE FUNCTION bm.ensure_employee_operations_default()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  owner_membership_id uuid;
BEGIN
  IF NEW.status <> 'active' OR NEW.location_role <> 'employee' OR NOT EXISTS (
    SELECT 1
      FROM bm.tenant_memberships AS subject
     WHERE subject.tenant_id = NEW.tenant_id
       AND subject.id = NEW.employee_membership_id
       AND subject.role = 'employee'
       AND subject.status = 'active'
  ) OR EXISTS (
    SELECT 1
      FROM bm.permission_grants AS existing
     WHERE existing.tenant_id = NEW.tenant_id
       AND existing.membership_id = NEW.employee_membership_id
       AND existing.location_id = NEW.location_id
       AND existing.feature = 'operations'
  ) THEN
    RETURN NEW;
  END IF;

  SELECT owner.id
    INTO owner_membership_id
    FROM bm.tenant_memberships AS owner
   WHERE owner.tenant_id = NEW.tenant_id
     AND owner.role = 'primary_owner'
     AND owner.protected_primary
     AND owner.status = 'active'
   ORDER BY owner.id
   LIMIT 1;

  IF owner_membership_id IS NULL THEN
    RETURN NEW;
  END IF;

  INSERT INTO bm.permission_grants
    (tenant_id, id, membership_id, location_id, feature, actions, fields,
     can_delegate, granted_by_membership_id, grant_source, assignment_default)
  SELECT NEW.tenant_id, gen_random_uuid(), NEW.employee_membership_id,
         NEW.location_id, default_grant.feature, default_grant.actions,
         ARRAY['operations.*']::text[], false, owner_membership_id,
         'owner_delegation', true
    FROM (VALUES
      ('operations'::text, ARRAY['view','create','edit']::text[]),
      -- Published-assignment coverage deliberately retains the existing
      -- schedules scope gate. This grant satisfies only that internal gate;
      -- its operations.* field cannot authorize schedule reads or mutations.
      ('schedules'::text, ARRAY['view','create','edit','cancel']::text[])
    ) AS default_grant(feature, actions);
  RETURN NEW;
END
$$;

CREATE TRIGGER employee_location_operations_default
AFTER INSERT OR UPDATE OF status, location_role, active_from, active_until
ON bm.employee_location_assignments
FOR EACH ROW EXECUTE FUNCTION bm.ensure_employee_operations_default();

-- Bounded existing-assignment upgrade. The NOT EXISTS predicate is intentionally
-- not limited to active grants: an explicit prior revocation remains effective.
INSERT INTO bm.permission_grants
  (tenant_id, id, membership_id, location_id, feature, actions, fields,
   can_delegate, granted_by_membership_id, grant_source, assignment_default)
SELECT assignment.tenant_id, gen_random_uuid(), assignment.employee_membership_id,
       assignment.location_id, default_grant.feature, default_grant.actions,
       ARRAY['operations.*']::text[], false, owner.id, 'owner_delegation', true
  FROM bm.employee_location_assignments AS assignment
  JOIN bm.tenant_memberships AS subject
    ON subject.tenant_id = assignment.tenant_id
   AND subject.id = assignment.employee_membership_id
   AND subject.role = 'employee'
   AND subject.status = 'active'
  JOIN bm.tenant_memberships AS owner
    ON owner.tenant_id = assignment.tenant_id
   AND owner.role = 'primary_owner'
   AND owner.protected_primary
   AND owner.status = 'active'
 CROSS JOIN (VALUES
   ('operations'::text, ARRAY['view','create','edit']::text[]),
   ('schedules'::text, ARRAY['view','create','edit','cancel']::text[])
 ) AS default_grant(feature, actions)
 WHERE assignment.status = 'active'
   AND assignment.location_role = 'employee'
   AND NOT EXISTS (
     SELECT 1
       FROM bm.permission_grants AS existing
      WHERE existing.tenant_id = assignment.tenant_id
        AND existing.membership_id = assignment.employee_membership_id
        AND existing.location_id = assignment.location_id
        AND existing.feature = 'operations'
   );

CREATE TABLE bm.location_pnc_reporting_policies (
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  effective_from date NOT NULL,
  cutoff_local_time time NOT NULL,
  tolerance_minor_units bigint NOT NULL DEFAULT 0 CHECK (tolerance_minor_units = 0),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, location_id, effective_from),
  FOREIGN KEY (tenant_id, location_id)
    REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT
);

ALTER TABLE bm.location_pnc_reporting_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE bm.location_pnc_reporting_policies FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON bm.location_pnc_reporting_policies
  USING (tenant_id = bm.current_tenant_id())
  WITH CHECK (tenant_id = bm.current_tenant_id());
CREATE POLICY v1_configuration_executor_access ON bm.location_pnc_reporting_policies
  TO bm_queue_executor USING (true) WITH CHECK (true);

-- The capability resolves tenant and owner from the authenticated session. The
-- executor policy is intentionally confined to this non-login function owner;
-- bm_app retains only the existing tenant-context policy.
CREATE POLICY v1_configuration_executor_access ON bm.legal_entities
  TO bm_queue_executor USING (true) WITH CHECK (true);

CREATE FUNCTION bm.v1_owner_context(requested_session_id uuid)
RETURNS TABLE (tenant_id uuid, actor_id uuid, membership_id uuid)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE context record;
BEGIN
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id, NULL);
  IF NOT FOUND OR context.membership_id IS NULL OR
     context.membership_role <> 'primary_owner' OR NOT EXISTS (
       SELECT 1
         FROM bm.tenant_memberships AS membership
        WHERE membership.tenant_id = context.tenant_id
          AND membership.id = context.membership_id
          AND membership.user_id = context.actor_id
          AND membership.status = 'active'
          AND membership.role = 'primary_owner'
          AND membership.protected_primary
     ) THEN
    RAISE EXCEPTION 'primary owner authority required' USING ERRCODE = 'BM403';
  END IF;
  tenant_id := context.tenant_id;
  actor_id := context.actor_id;
  membership_id := context.membership_id;
  RETURN NEXT;
END
$$;

CREATE FUNCTION bm.list_legal_entities_v1(requested_session_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE context record; items jsonb;
BEGIN
  SELECT * INTO context FROM bm.v1_owner_context(requested_session_id);
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'id', entity.id, 'name', entity.name, 'version', entity.version
         ) ORDER BY lower(entity.name), entity.id), '[]'::jsonb)
    INTO items
    FROM bm.legal_entities AS entity
   WHERE entity.tenant_id = context.tenant_id;
  RETURN jsonb_build_object('items', items, 'next_cursor', NULL);
END
$$;

CREATE FUNCTION bm.create_legal_entity_v1(
  requested_session_id uuid,
  requested_name text,
  command_key text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  context record; replay record; response jsonb;
  entity_id uuid := gen_random_uuid(); command_id uuid := gen_random_uuid();
BEGIN
  IF requested_name IS NULL OR length(btrim(requested_name)) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'invalid legal entity name' USING ERRCODE = 'BM422';
  END IF;
  SELECT * INTO context FROM bm.v1_owner_context(requested_session_id);
  SELECT * INTO replay FROM bm.reserve_operations_command(
    context.tenant_id, context.actor_id, 'legal_entity.create', command_key,
    jsonb_build_object('name', btrim(requested_name))
  );
  IF replay.replayed THEN RETURN replay.stored_response; END IF;

  INSERT INTO bm.legal_entities (tenant_id, id, name)
  VALUES (context.tenant_id, entity_id, btrim(requested_name));
  response := jsonb_build_object('id', entity_id, 'name', btrim(requested_name), 'version', 1);

  INSERT INTO bm.audit_events
    (tenant_id,id,location_id,actor_id,actor_kind,action,record_type,record_id,record_version,details)
  VALUES
    (context.tenant_id,gen_random_uuid(),NULL,context.actor_id,'user','legal_entity.created',
     'legal_entity',entity_id,1,jsonb_build_object('name',btrim(requested_name)));
  INSERT INTO bm.outbox_events
    (tenant_id,id,location_id,aggregate_type,aggregate_id,aggregate_version,event_type,
     schema_version,actor,causation_id,payload,occurred_at)
  VALUES
    (context.tenant_id,gen_random_uuid(),NULL,'legal_entity',entity_id,1,'legal_entity.created.v1',1,
     jsonb_build_object('id',context.actor_id,'kind','user','support_grant_id',NULL),command_id,
     jsonb_build_object('legal_entity_id',entity_id),transaction_timestamp());
  PERFORM bm.complete_operations_command(
    context.tenant_id,context.actor_id,'legal_entity.create',command_key,response
  );
  RETURN response;
END
$$;

CREATE FUNCTION bm.create_location_v1(
  requested_session_id uuid,
  requested_legal_entity_id uuid,
  requested_name text,
  requested_type text,
  requested_timezone text,
  requested_business_day_cutoff time,
  requested_currency text,
  requested_pnc_cutoff time,
  requested_pnc_tolerance text,
  requested_pnc_effective_from date,
  command_key text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  context record; replay record; response jsonb;
  resolved_location_id uuid := gen_random_uuid(); command_id uuid := gen_random_uuid();
  currency_precision smallint;
BEGIN
  IF requested_legal_entity_id IS NULL OR requested_name IS NULL OR
     length(btrim(requested_name)) NOT BETWEEN 1 AND 200 OR
     requested_type NOT IN ('gas_station','restaurant') OR
     requested_timezone IS NULL OR length(btrim(requested_timezone)) NOT BETWEEN 1 AND 100 OR
     requested_business_day_cutoff IS NULL OR requested_currency !~ '^[A-Z]{3}$' OR
     requested_pnc_cutoff IS NULL OR requested_pnc_tolerance IS DISTINCT FROM '0' OR
     requested_pnc_effective_from IS NULL OR NOT EXISTS (
       SELECT 1 FROM pg_timezone_names WHERE name = btrim(requested_timezone)
     ) THEN
    RAISE EXCEPTION 'invalid location input' USING ERRCODE = 'BM422';
  END IF;
  SELECT * INTO context FROM bm.v1_owner_context(requested_session_id);
  IF NOT EXISTS (
    SELECT 1 FROM bm.legal_entities AS entity
     WHERE entity.tenant_id = context.tenant_id AND entity.id = requested_legal_entity_id
  ) THEN
    RAISE EXCEPTION 'legal entity unavailable' USING ERRCODE = 'BM404';
  END IF;
  currency_precision := CASE requested_currency
    WHEN 'JPY' THEN 0 WHEN 'BHD' THEN 3 WHEN 'KWD' THEN 3 WHEN 'OMR' THEN 3 ELSE 2 END;

  SELECT * INTO replay FROM bm.reserve_operations_command(
    context.tenant_id, context.actor_id, 'location.create', command_key,
    jsonb_build_object(
      'legal_entity_id',requested_legal_entity_id,'name',btrim(requested_name),
      'type',requested_type,'timezone',btrim(requested_timezone),
      'business_day_cutoff',to_char(requested_business_day_cutoff,'HH24:MI'),
      'currency',requested_currency,'pnc_reporting_policy',jsonb_build_object(
        'cutoff_local_time',to_char(requested_pnc_cutoff,'HH24:MI'),
        'tolerance_minor_units',requested_pnc_tolerance,
        'effective_from',requested_pnc_effective_from::text
      )
    )
  );
  IF replay.replayed THEN RETURN replay.stored_response; END IF;

  INSERT INTO bm.locations
    (tenant_id,id,legal_entity_id,name,location_type,timezone,currency,
     currency_precision,pnc_window_cutoff,business_day_cutoff)
  VALUES
    (context.tenant_id,resolved_location_id,requested_legal_entity_id,btrim(requested_name),
     requested_type,btrim(requested_timezone),requested_currency,currency_precision,
     requested_pnc_cutoff,requested_business_day_cutoff);
  INSERT INTO bm.location_pnc_reporting_policies
    (tenant_id,location_id,effective_from,cutoff_local_time,tolerance_minor_units)
  VALUES
    (context.tenant_id,resolved_location_id,requested_pnc_effective_from,requested_pnc_cutoff,0);
  INSERT INTO bm.sales_category_location_availability
    (tenant_id,category_id,location_id,available,updated_by_actor_id)
  SELECT category.tenant_id,category.id,resolved_location_id,true,context.actor_id
    FROM bm.sales_categories AS category
   WHERE category.tenant_id = context.tenant_id;
  INSERT INTO bm.sales_category_availability_history
    (tenant_id,category_id,location_id,version,available,changed_by_actor_id)
  SELECT availability.tenant_id,availability.category_id,availability.location_id,
         1,true,context.actor_id
    FROM bm.sales_category_location_availability AS availability
   WHERE availability.tenant_id = context.tenant_id
     AND availability.location_id = resolved_location_id;

  response := jsonb_build_object(
    'id',resolved_location_id,'legal_entity_id',requested_legal_entity_id,
    'name',btrim(requested_name),'type',requested_type,
    'timezone',btrim(requested_timezone),
    'business_day_cutoff',to_char(requested_business_day_cutoff,'HH24:MI'),
    'currency',requested_currency,'version',1,
    'pnc_reporting_policy',jsonb_build_object(
      'cutoff_local_time',to_char(requested_pnc_cutoff,'HH24:MI'),
      'tolerance_minor_units','0','effective_from',requested_pnc_effective_from::text
    )
  );
  INSERT INTO bm.audit_events
    (tenant_id,id,location_id,actor_id,actor_kind,action,record_type,record_id,record_version,details)
  VALUES
    (context.tenant_id,gen_random_uuid(),resolved_location_id,context.actor_id,'user','location.created',
     'location',resolved_location_id,1,jsonb_build_object('legal_entity_id',requested_legal_entity_id));
  INSERT INTO bm.outbox_events
    (tenant_id,id,location_id,aggregate_type,aggregate_id,aggregate_version,event_type,
     schema_version,actor,causation_id,payload,occurred_at)
  VALUES
    (context.tenant_id,gen_random_uuid(),resolved_location_id,'location',resolved_location_id,1,'location.created.v1',1,
     jsonb_build_object('id',context.actor_id,'kind','user','support_grant_id',NULL),command_id,
     jsonb_build_object('location_id',resolved_location_id,'legal_entity_id',requested_legal_entity_id),
     transaction_timestamp());
  PERFORM bm.complete_operations_command(
    context.tenant_id,context.actor_id,'location.create',command_key,response
  );
  RETURN response;
END
$$;

GRANT SELECT, INSERT ON bm.legal_entities, bm.locations,
  bm.location_lifecycle_facts, bm.location_pnc_reporting_policies,
  bm.sales_categories, bm.sales_category_location_availability,
  bm.sales_category_availability_history,
  bm.tenant_memberships TO bm_queue_executor;
GRANT SELECT, INSERT, UPDATE ON bm.permission_grants TO bm_queue_executor;

ALTER FUNCTION bm.replace_employee_operations_default() OWNER TO bm_queue_executor;
ALTER FUNCTION bm.ensure_employee_operations_default() OWNER TO bm_queue_executor;
ALTER FUNCTION bm.v1_owner_context(uuid) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.list_legal_entities_v1(uuid) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.create_legal_entity_v1(uuid,text,text) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.create_location_v1(uuid,uuid,text,text,text,time,text,time,text,date,text)
  OWNER TO bm_queue_executor;

REVOKE ALL ON FUNCTION bm.replace_employee_operations_default() FROM PUBLIC,bm_app,bm_worker;
REVOKE ALL ON FUNCTION bm.ensure_employee_operations_default() FROM PUBLIC,bm_app,bm_worker;
REVOKE ALL ON FUNCTION bm.v1_owner_context(uuid) FROM PUBLIC,bm_app,bm_worker;
REVOKE ALL ON FUNCTION bm.list_legal_entities_v1(uuid) FROM PUBLIC,bm_worker;
REVOKE ALL ON FUNCTION bm.create_legal_entity_v1(uuid,text,text) FROM PUBLIC,bm_worker;
REVOKE ALL ON FUNCTION bm.create_location_v1(uuid,uuid,text,text,text,time,text,time,text,date,text)
  FROM PUBLIC,bm_worker;
GRANT EXECUTE ON FUNCTION bm.list_legal_entities_v1(uuid) TO bm_app;
GRANT EXECUTE ON FUNCTION bm.create_legal_entity_v1(uuid,text,text) TO bm_app;
GRANT EXECUTE ON FUNCTION bm.create_location_v1(uuid,uuid,text,text,text,time,text,time,text,date,text)
  TO bm_app;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
