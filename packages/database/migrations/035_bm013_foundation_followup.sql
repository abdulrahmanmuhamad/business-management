-- BM-013 Foundation follow-up. Forward-only: migration 034 and all earlier
-- migrations remain immutable.

DO $migration$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bm_queue_executor') THEN
    RAISE EXCEPTION '035 requires the reviewed executor role';
  END IF;
  IF EXISTS (SELECT 1 FROM bm.permanent_vendors LIMIT 1) THEN
    -- Deliberately bounded: never disclose vendor identity or tenant data.
    RAISE EXCEPTION '035 requires empty permanent-vendor state';
  END IF;
END
$migration$;

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE OR REPLACE FUNCTION bm.reserve_operations_command(
  context_tenant_id uuid,
  context_actor_id uuid,
  command_operation text,
  command_key text,
  command_payload jsonb
)
RETURNS TABLE (replayed boolean, stored_response jsonb)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  request_hash text := bm.operations_command_hash(command_payload);
  existing record;
BEGIN
  IF command_key IS NULL OR length(btrim(command_key)) = 0 OR length(command_key) > 200 THEN
    RAISE EXCEPTION 'invalid operations idempotency key' USING ERRCODE = 'BM422';
  END IF;
  INSERT INTO bm.idempotency_records
    (tenant_id, actor_id, operation, idempotency_key, request_hash, status)
  VALUES
    (context_tenant_id, context_actor_id, command_operation, command_key, request_hash, 'in_progress')
  ON CONFLICT DO NOTHING;
  IF FOUND THEN
    replayed := false;
    stored_response := NULL;
    RETURN NEXT;
    RETURN;
  END IF;

  SELECT command_record.request_hash AS prior_hash, command_record.response
    INTO existing
    FROM bm.idempotency_records AS command_record
   WHERE command_record.tenant_id = context_tenant_id
     AND command_record.actor_id = context_actor_id
     AND command_record.operation = command_operation
     AND command_record.idempotency_key = command_key
   FOR UPDATE;
  IF NOT FOUND OR existing.prior_hash <> request_hash OR existing.response IS NULL THEN
    RAISE EXCEPTION 'operations idempotency conflict'
      USING ERRCODE = 'BM409', CONSTRAINT = 'operations_idempotency_conflict';
  END IF;
  replayed := true;
  stored_response := existing.response;
  RETURN NEXT;
END
$$;

ALTER TABLE bm.permanent_vendors
  ADD COLUMN normalized_name text NOT NULL,
  ADD CONSTRAINT permanent_vendors_tenant_normalized_name_key
    UNIQUE (tenant_id, normalized_name),
  ADD CONSTRAINT permanent_vendors_normalized_name_length
    CHECK (length(normalized_name) BETWEEN 1 AND 200);

DROP INDEX bm.permanent_vendors_name_idx;

CREATE TABLE bm.location_lifecycle_facts (
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  effective_at timestamptz NOT NULL,
  state text NOT NULL CHECK (state IN ('active','inactive')),
  recorded_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, location_id, effective_at),
  FOREIGN KEY (tenant_id, location_id)
    REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT
);

CREATE TABLE bm.permanent_vendor_lifecycle_facts (
  tenant_id uuid NOT NULL,
  vendor_id uuid NOT NULL,
  effective_at timestamptz NOT NULL,
  state text NOT NULL CHECK (state IN ('active','inactive')),
  recorded_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, vendor_id, effective_at),
  FOREIGN KEY (tenant_id, vendor_id)
    REFERENCES bm.permanent_vendors(tenant_id, id) ON DELETE RESTRICT
);

CREATE TABLE bm.permanent_vendor_location_lifecycle_facts (
  tenant_id uuid NOT NULL,
  vendor_id uuid NOT NULL,
  location_id uuid NOT NULL,
  effective_at timestamptz NOT NULL,
  state text NOT NULL CHECK (state IN ('active','inactive')),
  recorded_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, vendor_id, location_id, effective_at),
  FOREIGN KEY (tenant_id, vendor_id, location_id)
    REFERENCES bm.permanent_vendor_locations(tenant_id, vendor_id, location_id)
    ON DELETE RESTRICT
);

INSERT INTO bm.location_lifecycle_facts
  (tenant_id, location_id, effective_at, state, recorded_at)
SELECT tenant_id, id, created_at, 'active', GREATEST(created_at, transaction_timestamp())
  FROM bm.locations;

CREATE INDEX location_lifecycle_current_idx
  ON bm.location_lifecycle_facts
    (tenant_id, location_id, effective_at DESC) INCLUDE (state);
CREATE INDEX permanent_vendor_lifecycle_current_idx
  ON bm.permanent_vendor_lifecycle_facts
    (tenant_id, vendor_id, effective_at DESC) INCLUDE (state);
CREATE INDEX permanent_vendor_location_lifecycle_current_idx
  ON bm.permanent_vendor_location_lifecycle_facts
    (tenant_id, location_id, vendor_id, effective_at DESC) INCLUDE (state);
CREATE INDEX permanent_vendor_read_idx
  ON bm.permanent_vendors (tenant_id, id) INCLUDE (version, name);

CREATE TABLE bm.payout_read_snapshots (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  location_id uuid NOT NULL,
  business_day_id uuid NOT NULL,
  business_date date NOT NULL,
  as_of timestamptz NOT NULL,
  head_fence timestamptz NOT NULL,
  actor_id uuid NOT NULL,
  membership_id uuid,
  support_grant_id uuid,
  effective_limit integer NOT NULL CHECK (effective_limit BETWEEN 1 AND 100),
  complete_filter text NOT NULL CHECK (length(complete_filter) > 0),
  operations_authority_id uuid NOT NULL,
  operations_authority_version integer NOT NULL CHECK (operations_authority_version > 0),
  payroll_projection_authority_id uuid,
  payroll_projection_authority_version integer,
  employee_authority_id uuid,
  employee_authority_version integer,
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, location_id, business_day_id)
    REFERENCES bm.business_days(tenant_id, location_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, support_grant_id)
    REFERENCES bm.support_grants(tenant_id, id) ON DELETE RESTRICT,
  CHECK ((payroll_projection_authority_id IS NULL) =
         (payroll_projection_authority_version IS NULL)),
  CHECK ((employee_authority_id IS NULL) = (employee_authority_version IS NULL))
);

CREATE TABLE bm.payout_read_snapshot_rows (
  tenant_id uuid NOT NULL,
  snapshot_id uuid NOT NULL,
  location_id uuid NOT NULL,
  business_day_id uuid NOT NULL,
  operation_record_id uuid NOT NULL,
  operation_revision_id uuid NOT NULL,
  occurred_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, snapshot_id, operation_record_id),
  FOREIGN KEY (tenant_id, snapshot_id)
    REFERENCES bm.payout_read_snapshots(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, location_id, operation_revision_id)
    REFERENCES bm.operation_record_revisions(tenant_id, location_id, id) ON DELETE RESTRICT
);

CREATE INDEX payout_snapshot_traversal_idx
  ON bm.payout_read_snapshot_rows
    (tenant_id, snapshot_id, occurred_at, operation_record_id)
    INCLUDE (operation_revision_id);

CREATE TRIGGER location_lifecycle_facts_immutable
BEFORE UPDATE OR DELETE ON bm.location_lifecycle_facts
FOR EACH ROW EXECUTE FUNCTION bm.reject_operations_immutable_change();
CREATE TRIGGER permanent_vendor_lifecycle_facts_immutable
BEFORE UPDATE OR DELETE ON bm.permanent_vendor_lifecycle_facts
FOR EACH ROW EXECUTE FUNCTION bm.reject_operations_immutable_change();
CREATE TRIGGER permanent_vendor_location_lifecycle_facts_immutable
BEFORE UPDATE OR DELETE ON bm.permanent_vendor_location_lifecycle_facts
FOR EACH ROW EXECUTE FUNCTION bm.reject_operations_immutable_change();
CREATE TRIGGER payout_read_snapshots_immutable
BEFORE UPDATE OR DELETE ON bm.payout_read_snapshots
FOR EACH ROW EXECUTE FUNCTION bm.reject_operations_immutable_change();
CREATE TRIGGER payout_read_snapshot_rows_immutable
BEFORE UPDATE OR DELETE ON bm.payout_read_snapshot_rows
FOR EACH ROW EXECUTE FUNCTION bm.reject_operations_immutable_change();

DO $rls$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY[
    'location_lifecycle_facts', 'permanent_vendor_lifecycle_facts',
    'permanent_vendor_location_lifecycle_facts', 'payout_read_snapshots',
    'payout_read_snapshot_rows'
  ] LOOP
    EXECUTE format('ALTER TABLE bm.%I ENABLE ROW LEVEL SECURITY', table_name);
    EXECUTE format('ALTER TABLE bm.%I FORCE ROW LEVEL SECURITY', table_name);
    EXECUTE format(
      'CREATE POLICY operations_executor_access ON bm.%I TO bm_queue_executor USING (true) WITH CHECK (true)',
      table_name
    );
    EXECUTE format('REVOKE ALL ON TABLE bm.%I FROM bm_app, bm_worker, PUBLIC', table_name);
  END LOOP;
END
$rls$;

GRANT SELECT, INSERT ON
  bm.location_lifecycle_facts,
  bm.permanent_vendor_lifecycle_facts,
  bm.permanent_vendor_location_lifecycle_facts,
  bm.payout_read_snapshots,
  bm.payout_read_snapshot_rows
TO bm_queue_executor;

CREATE FUNCTION bm.location_active_at(
  resolved_tenant_id uuid, requested_location_id uuid, authoritative_instant timestamptz
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT COALESCE((
    SELECT fact.state = 'active'
      FROM bm.location_lifecycle_facts AS fact
     WHERE fact.tenant_id = resolved_tenant_id
       AND fact.location_id = requested_location_id
       AND fact.effective_at <= authoritative_instant
     ORDER BY fact.effective_at DESC
     LIMIT 1
  ), false)
$$;

CREATE FUNCTION bm.seed_location_lifecycle_fact()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
BEGIN
  INSERT INTO bm.location_lifecycle_facts
    (tenant_id, location_id, effective_at, state, recorded_at)
  VALUES (NEW.tenant_id, NEW.id, NEW.created_at, 'active', transaction_timestamp());
  RETURN NEW;
END
$$;

CREATE TRIGGER locations_seed_lifecycle_fact
AFTER INSERT ON bm.locations
FOR EACH ROW EXECUTE FUNCTION bm.seed_location_lifecycle_fact();

CREATE FUNCTION bm.permanent_vendor_binding_active_at(
  resolved_tenant_id uuid, requested_vendor_id uuid, requested_location_id uuid,
  authoritative_instant timestamptz
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT COALESCE((
    SELECT fact.state = 'active'
      FROM bm.permanent_vendor_lifecycle_facts AS fact
     WHERE fact.tenant_id = resolved_tenant_id
       AND fact.vendor_id = requested_vendor_id
       AND fact.effective_at <= authoritative_instant
     ORDER BY fact.effective_at DESC LIMIT 1
  ), false) AND COALESCE((
    SELECT fact.state = 'active'
      FROM bm.permanent_vendor_location_lifecycle_facts AS fact
     WHERE fact.tenant_id = resolved_tenant_id
       AND fact.vendor_id = requested_vendor_id
       AND fact.location_id = requested_location_id
       AND fact.effective_at <= authoritative_instant
     ORDER BY fact.effective_at DESC LIMIT 1
  ), false)
$$;

CREATE FUNCTION bm.enforce_bm013_payout_eligibility()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE assignment_row record;
BEGIN
  IF NOT bm.location_active_at(NEW.tenant_id, NEW.location_id, statement_timestamp()) THEN
    RAISE EXCEPTION 'payout create not authorized' USING ERRCODE = '42501';
  END IF;
  IF NEW.vendor_id IS NOT NULL AND NOT bm.permanent_vendor_binding_active_at(
       NEW.tenant_id, NEW.vendor_id, NEW.location_id, statement_timestamp()
     ) THEN
    RAISE EXCEPTION 'vendor is unavailable for this location' USING ERRCODE = 'BM404';
  END IF;
  IF NEW.pay_subject_id IS NOT NULL THEN
    SELECT assignment.id, assignment.active_from, assignment.active_until,
           membership.activated_at, membership.revoked_at,
           (NEW.occurred_at AT TIME ZONE location.timezone)::date AS local_date
      INTO assignment_row
      FROM bm.employee_location_assignments AS assignment
      JOIN bm.tenant_memberships AS membership
        ON membership.tenant_id = assignment.tenant_id
       AND membership.id = assignment.employee_membership_id
      JOIN bm.locations AS location
        ON location.tenant_id = assignment.tenant_id
       AND location.id = assignment.location_id
     WHERE assignment.tenant_id = NEW.tenant_id
       AND assignment.location_id = NEW.location_id
       AND assignment.id = NEW.pay_subject_id
       AND assignment.location_role = 'employee'
     FOR UPDATE OF assignment, membership;
    IF NOT FOUND OR assignment_row.activated_at IS NULL OR
       assignment_row.activated_at > NEW.occurred_at OR
       (assignment_row.revoked_at IS NOT NULL AND
        NEW.occurred_at >= assignment_row.revoked_at) OR
       assignment_row.active_from > assignment_row.local_date OR
       (assignment_row.active_until IS NOT NULL AND
        assignment_row.active_until < assignment_row.local_date) THEN
      RAISE EXCEPTION 'pay subject is unavailable for this location' USING ERRCODE = 'BM404';
    END IF;
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER payout_revisions_bm013_eligibility
BEFORE INSERT ON bm.payout_revisions
FOR EACH ROW EXECUTE FUNCTION bm.enforce_bm013_payout_eligibility();

CREATE POLICY bm013_executor_assignment_lock
  ON bm.employee_location_assignments
  FOR SELECT TO bm_queue_executor USING (true);
GRANT SELECT, UPDATE ON bm.employee_location_assignments TO bm_queue_executor;
GRANT UPDATE (id) ON bm.tenant_memberships TO bm_queue_executor;

DROP FUNCTION bm.create_permanent_vendor(uuid, uuid, text, uuid[], text);

CREATE FUNCTION bm.project_permanent_vendor(
  context_tenant_id uuid,
  context_actor_id uuid,
  context_membership_id uuid,
  context_membership_role text,
  context_support_grant_id uuid,
  path_location_id uuid,
  requested_vendor_id uuid,
  authoritative_instant timestamptz
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE vendor_row record; link_row record; authority jsonb; bindings jsonb := '[]'::jsonb;
BEGIN
  IF NOT bm.location_active_at(context_tenant_id, path_location_id, authoritative_instant) OR
     NOT bm.permanent_vendor_binding_active_at(
       context_tenant_id, requested_vendor_id, path_location_id, authoritative_instant
     ) THEN RETURN NULL; END IF;
  authority := bm.resolve_operations_authority(
    context_tenant_id, context_actor_id, context_membership_id,
    context_membership_role, context_support_grant_id, path_location_id,
    'view', ARRAY['operations.vendors']::text[], false, authoritative_instant
  );
  IF COALESCE((authority->>'allowed')::boolean, false) IS NOT TRUE THEN RETURN NULL; END IF;
  SELECT vendor.id, vendor.version, vendor.name INTO vendor_row
    FROM bm.permanent_vendors AS vendor
   WHERE vendor.tenant_id = context_tenant_id AND vendor.id = requested_vendor_id;
  IF NOT FOUND THEN RETURN NULL; END IF;

  FOR link_row IN
    SELECT link.location_id
      FROM bm.permanent_vendor_locations AS link
     WHERE link.tenant_id = context_tenant_id AND link.vendor_id = requested_vendor_id
     ORDER BY link.location_id
  LOOP
    authority := bm.resolve_operations_authority(
      context_tenant_id, context_actor_id, context_membership_id,
      context_membership_role, context_support_grant_id, link_row.location_id,
      'view', ARRAY['operations.vendors']::text[], false, authoritative_instant
    );
    IF COALESCE((authority->>'allowed')::boolean, false) AND
       bm.location_active_at(context_tenant_id, link_row.location_id, authoritative_instant) AND
       bm.permanent_vendor_binding_active_at(
         context_tenant_id, requested_vendor_id, link_row.location_id, authoritative_instant
       ) THEN
      bindings := bindings || jsonb_build_array(
        jsonb_build_object('locationId', link_row.location_id)
      );
    END IF;
  END LOOP;
  RETURN jsonb_build_object(
    'id', vendor_row.id, 'version', vendor_row.version,
    'name', vendor_row.name, 'locationBindings', bindings
  );
END
$$;

CREATE FUNCTION bm.project_created_permanent_vendor(
  context_tenant_id uuid, requested_vendor_id uuid
)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT jsonb_build_object(
    'id', vendor.id, 'version', vendor.version, 'name', vendor.name,
    'locationBindings', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('locationId', link.location_id)
                       ORDER BY link.location_id)
        FROM bm.permanent_vendor_locations AS link
       WHERE link.tenant_id=vendor.tenant_id AND link.vendor_id=vendor.id
    ), '[]'::jsonb)
  )
    FROM bm.permanent_vendors AS vendor
   WHERE vendor.tenant_id=context_tenant_id AND vendor.id=requested_vendor_id
$$;

CREATE FUNCTION bm.create_permanent_vendor(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_path_location_id uuid,
  requested_display_name text,
  requested_location_ids uuid[],
  requested_normalized_name text,
  command_key text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  context record; authority jsonb; anchor_authority jsonb; location_id uuid;
  normalized_location_ids uuid[]; replay record; command_payload jsonb;
  vendor_id uuid := gen_random_uuid(); audit_id uuid := gen_random_uuid();
  effective_instant timestamptz := transaction_timestamp(); result jsonb;
  violated_constraint text;
BEGIN
  IF requested_display_name IS NULL OR length(btrim(requested_display_name)) NOT BETWEEN 1 AND 200 OR
     requested_normalized_name IS NULL OR length(requested_normalized_name) NOT BETWEEN 1 AND 200 OR
     requested_location_ids IS NULL OR cardinality(requested_location_ids) = 0 OR
     array_position(requested_location_ids, NULL) IS NOT NULL OR
     requested_path_location_id IS NULL OR
     NOT requested_path_location_id = ANY(requested_location_ids) THEN
    RAISE EXCEPTION 'invalid permanent vendor input' USING ERRCODE = 'BM422';
  END IF;
  SELECT array_agg(candidate ORDER BY candidate) INTO normalized_location_ids
    FROM (SELECT DISTINCT unnest(requested_location_ids) AS candidate) AS normalized;
  IF cardinality(normalized_location_ids) <> cardinality(requested_location_ids) THEN
    RAISE EXCEPTION 'permanent vendor locations must be unique' USING ERRCODE = 'BM422';
  END IF;
  SELECT * INTO context
    FROM bm.resolve_schedule_session(requested_session_id, requested_support_grant_id);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'operations session not authorized' USING ERRCODE = '42501';
  END IF;
  FOREACH location_id IN ARRAY normalized_location_ids LOOP
    IF NOT bm.location_active_at(context.tenant_id, location_id, statement_timestamp()) THEN
      RAISE EXCEPTION 'permanent vendor creation not authorized' USING ERRCODE = '42501';
    END IF;
    authority := bm.resolve_operations_authority(
      context.tenant_id, context.actor_id, context.membership_id,
      context.membership_role, context.support_grant_id, location_id,
      'settings', ARRAY['operations.vendors']::text[], true, statement_timestamp()
    );
    IF COALESCE((authority->>'allowed')::boolean, false) IS NOT TRUE THEN
      RAISE EXCEPTION 'permanent vendor creation not authorized' USING ERRCODE = '42501';
    END IF;
    IF location_id = requested_path_location_id THEN anchor_authority := authority; END IF;
  END LOOP;
  FOREACH location_id IN ARRAY normalized_location_ids LOOP
    authority := bm.resolve_operations_authority(
      context.tenant_id, context.actor_id, context.membership_id,
      context.membership_role, context.support_grant_id, location_id,
      'settings', ARRAY['operations.vendors']::text[], true, statement_timestamp()
    );
    IF authority->>'authorityKind' IS DISTINCT FROM anchor_authority->>'authorityKind' OR
       authority->>'authorityId' IS DISTINCT FROM anchor_authority->>'authorityId' OR
       authority->>'authorityVersion' IS DISTINCT FROM anchor_authority->>'authorityVersion' THEN
      RAISE EXCEPTION 'permanent vendor creation not authorized' USING ERRCODE = '42501';
    END IF;
  END LOOP;

  command_payload := jsonb_build_object(
    'path_location_id', requested_path_location_id,
    'name', requested_display_name,
    'normalized_name', requested_normalized_name,
    'location_ids', to_jsonb(normalized_location_ids)
  );
  SELECT * INTO replay FROM bm.reserve_operations_command(
    context.tenant_id, context.actor_id, 'operations.vendor.create',
    command_key, command_payload
  );
  IF replay.replayed THEN
    RETURN bm.project_created_permanent_vendor(
      context.tenant_id, (replay.stored_response->>'vendorId')::uuid
    );
  END IF;

  BEGIN
    INSERT INTO bm.permanent_vendors
      (tenant_id, id, name, normalized_name, created_by_actor_id,
       created_by_support_grant_id)
    VALUES
      (context.tenant_id, vendor_id, requested_display_name,
       requested_normalized_name, context.actor_id, context.support_grant_id);
  EXCEPTION WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS violated_constraint = CONSTRAINT_NAME;
    IF violated_constraint = 'permanent_vendors_tenant_normalized_name_key' THEN
      RAISE EXCEPTION 'permanent vendor state conflict'
        USING ERRCODE = 'BM409',
              CONSTRAINT = 'permanent_vendor_normalized_name_state_conflict';
    END IF;
    RAISE;
  END;
  INSERT INTO bm.permanent_vendor_lifecycle_facts
    (tenant_id, vendor_id, effective_at, state)
  VALUES (context.tenant_id, vendor_id, effective_instant, 'active');
  INSERT INTO bm.permanent_vendor_locations (tenant_id, vendor_id, location_id)
  SELECT context.tenant_id, vendor_id, candidate
    FROM unnest(normalized_location_ids) AS candidate ORDER BY candidate;
  INSERT INTO bm.permanent_vendor_location_lifecycle_facts
    (tenant_id, vendor_id, location_id, effective_at, state)
  SELECT context.tenant_id, vendor_id, candidate, effective_instant, 'active'
    FROM unnest(normalized_location_ids) AS candidate ORDER BY candidate;
  INSERT INTO bm.audit_events
    (tenant_id, id, location_id, actor_id, actor_kind, support_grant_id,
     action, record_type, record_id, record_version, details)
  VALUES
    (context.tenant_id, audit_id, requested_path_location_id, context.actor_id,
     CASE WHEN context.support_grant_id IS NULL THEN 'user' ELSE 'support' END,
     context.support_grant_id, 'operations.vendor.created', 'vendor', vendor_id, 1,
     jsonb_build_object(
       'actual_actor_id', context.actor_id,
       'support_grant_id', context.support_grant_id,
       'tenant_id', context.tenant_id, 'vendor_id', vendor_id,
       'location_ids', to_jsonb(normalized_location_ids),
       'command_operation', 'operations.vendor.create'
     ));
  PERFORM bm.complete_operations_command(
    context.tenant_id, context.actor_id, 'operations.vendor.create', command_key,
    jsonb_build_object('vendorId', vendor_id)
  );
  RETURN bm.project_created_permanent_vendor(context.tenant_id, vendor_id);
END
$$;

CREATE FUNCTION bm.get_permanent_vendor(
  requested_session_id uuid, requested_support_grant_id uuid,
  requested_path_location_id uuid, requested_vendor_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE context record;
BEGIN
  SELECT * INTO context FROM bm.resolve_schedule_session(
    requested_session_id, requested_support_grant_id
  );
  IF NOT FOUND THEN RETURN NULL; END IF;
  RETURN bm.project_permanent_vendor(
    context.tenant_id, context.actor_id, context.membership_id,
    context.membership_role, context.support_grant_id,
    requested_path_location_id, requested_vendor_id, statement_timestamp()
  );
END
$$;

CREATE FUNCTION bm.list_permanent_vendors(
  requested_session_id uuid, requested_support_grant_id uuid,
  requested_path_location_id uuid, after_vendor_id uuid, requested_limit integer
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE context record; authority jsonb; page_items jsonb; next_vendor_id uuid;
BEGIN
  IF requested_limit IS NULL OR requested_limit < 1 OR requested_limit > 100 THEN
    RAISE EXCEPTION 'invalid permanent vendor page request' USING ERRCODE = 'BM422';
  END IF;
  SELECT * INTO context FROM bm.resolve_schedule_session(
    requested_session_id, requested_support_grant_id
  );
  IF NOT FOUND OR NOT bm.location_active_at(
       context.tenant_id, requested_path_location_id, statement_timestamp()
     ) THEN
    RETURN jsonb_build_object('items', '[]'::jsonb, 'nextVendorId', NULL);
  END IF;
  authority := bm.resolve_operations_authority(
    context.tenant_id, context.actor_id, context.membership_id,
    context.membership_role, context.support_grant_id, requested_path_location_id,
    'view', ARRAY['operations.vendors']::text[], false, statement_timestamp()
  );
  IF COALESCE((authority->>'allowed')::boolean, false) IS NOT TRUE THEN
    RETURN jsonb_build_object('items', '[]'::jsonb, 'nextVendorId', NULL);
  END IF;
  WITH candidates AS MATERIALIZED (
    SELECT vendor.id
      FROM bm.permanent_vendors AS vendor
     WHERE vendor.tenant_id = context.tenant_id
       AND (after_vendor_id IS NULL OR vendor.id > after_vendor_id)
       AND bm.permanent_vendor_binding_active_at(
         context.tenant_id, vendor.id, requested_path_location_id, statement_timestamp()
       )
     ORDER BY vendor.id LIMIT requested_limit + 1
  ), selected AS (
    SELECT id, row_number() OVER (ORDER BY id) AS ordinal FROM candidates
     ORDER BY id LIMIT requested_limit
  )
  SELECT COALESCE(jsonb_agg(
           bm.project_permanent_vendor(
             context.tenant_id, context.actor_id, context.membership_id,
             context.membership_role, context.support_grant_id,
             requested_path_location_id, selected.id, statement_timestamp()
           ) ORDER BY selected.ordinal
         ), '[]'::jsonb),
         CASE WHEN (SELECT count(*) FROM candidates) > requested_limit
              THEN (SELECT id FROM selected ORDER BY ordinal DESC LIMIT 1)
              ELSE NULL END
    INTO page_items, next_vendor_id
    FROM selected;
  RETURN jsonb_build_object('items', page_items, 'nextVendorId', next_vendor_id);
END
$$;

ALTER FUNCTION bm.get_payout(uuid, uuid, uuid, uuid) RENAME TO get_payout_034;
REVOKE ALL ON FUNCTION bm.get_payout_034(uuid, uuid, uuid, uuid)
  FROM PUBLIC, bm_app, bm_worker;

CREATE FUNCTION bm.get_payout(
  requested_session_id uuid, requested_support_grant_id uuid,
  requested_location_id uuid, requested_record_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE context record;
BEGIN
  SELECT * INTO context FROM bm.resolve_schedule_session(
    requested_session_id, requested_support_grant_id
  );
  IF NOT FOUND OR NOT bm.location_active_at(
       context.tenant_id, requested_location_id, statement_timestamp()
     ) THEN RETURN NULL; END IF;
  RETURN bm.get_payout_034(
    requested_session_id, requested_support_grant_id,
    requested_location_id, requested_record_id
  );
END
$$;

CREATE FUNCTION bm.list_payouts_frozen(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_location_id uuid,
  requested_business_date date,
  requested_snapshot_id uuid,
  requested_as_of timestamptz,
  after_occurred_at timestamptz,
  after_record_id uuid,
  requested_limit integer
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  context record; authority jsonb; live_authority jsonb; snapshot_row record;
  day_row record; resolved_snapshot_id uuid; resolved_as_of timestamptz;
  authority_id uuid; authority_version integer; employee_id uuid; employee_version integer;
  payroll_allowed boolean; payroll_id uuid; payroll_version integer;
  page_items jsonb; page_has_more boolean; next_occurred_at timestamptz;
  next_record_id uuid;
BEGIN
  IF requested_limit IS NULL OR requested_limit < 1 OR requested_limit > 100 OR
     (after_occurred_at IS NULL) <> (after_record_id IS NULL) OR
     (requested_snapshot_id IS NULL) <> (requested_as_of IS NULL) OR
     (requested_snapshot_id IS NULL AND after_record_id IS NOT NULL) THEN
    RAISE EXCEPTION 'invalid payout page request' USING ERRCODE = 'BM422';
  END IF;
  SELECT * INTO context FROM bm.resolve_schedule_session(
    requested_session_id, requested_support_grant_id
  );
  IF NOT FOUND OR NOT bm.location_active_at(
       context.tenant_id, requested_location_id, statement_timestamp()
     ) THEN
    RAISE EXCEPTION 'operations read not authorized' USING ERRCODE = '42501';
  END IF;
  authority := bm.resolve_operations_authority(
    context.tenant_id, context.actor_id, context.membership_id,
    context.membership_role, context.support_grant_id, requested_location_id,
    'view', ARRAY['operations.*']::text[], false, statement_timestamp()
  );
  IF COALESCE((authority->>'allowed')::boolean, false) IS NOT TRUE THEN
    RAISE EXCEPTION 'operations read not authorized' USING ERRCODE = '42501';
  END IF;
  authority_id := NULLIF(authority->>'authorityId','')::uuid;
  authority_version := NULLIF(authority->>'authorityVersion','')::integer;
  IF context.support_grant_id IS NULL AND context.membership_role = 'employee' THEN
    live_authority := bm.evaluate_live_subject_fact_at(
      context.tenant_id, context.membership_id, requested_location_id,
      'view', ARRAY['operations.*']::text[], statement_timestamp()
    );
    IF COALESCE((live_authority->>'allowed')::boolean, false) IS NOT TRUE THEN
      RAISE EXCEPTION 'current live access required' USING ERRCODE = '42501';
    END IF;
    employee_id := NULLIF(live_authority->>'authorityId','')::uuid;
    employee_version := COALESCE(NULLIF(live_authority->>'authorityVersion','')::integer, 1);
  END IF;
  payroll_allowed := bm.payout_payroll_private_authorized(
    context.tenant_id, context.actor_id, context.membership_id,
    context.membership_role, context.support_grant_id, requested_location_id
  );
  IF payroll_allowed THEN
    IF context.support_grant_id IS NOT NULL THEN
      SELECT support.id, support.version INTO payroll_id, payroll_version
        FROM bm.support_grants AS support
       WHERE support.tenant_id = context.tenant_id
         AND support.id = context.support_grant_id;
    ELSE
      SELECT permission.id, permission.version INTO payroll_id, payroll_version
        FROM bm.permission_grants AS permission
       WHERE permission.tenant_id = context.tenant_id
         AND permission.membership_id = context.membership_id
         AND permission.feature = 'payroll'
         AND permission.revoked_at IS NULL
         AND permission.starts_at <= statement_timestamp()
         AND (permission.ends_at IS NULL OR statement_timestamp() < permission.ends_at)
         AND (permission.location_id IS NULL OR permission.location_id = requested_location_id)
         AND 'view' = ANY(permission.actions)
       ORDER BY permission.location_id NULLS FIRST, permission.id LIMIT 1;
    END IF;
    IF payroll_id IS NULL THEN
      -- Primary-owner role templates are still concrete permission rows; fail closed otherwise.
      RAISE EXCEPTION 'payroll projection authority unavailable' USING ERRCODE = '42501';
    END IF;
  END IF;

  IF requested_snapshot_id IS NULL THEN
    SELECT * INTO day_row FROM bm.operations_business_day_for_date(
      context.tenant_id, requested_location_id, requested_business_date, false
    );
    IF NOT FOUND THEN RAISE EXCEPTION 'business day unavailable' USING ERRCODE = 'BM503'; END IF;
    resolved_snapshot_id := gen_random_uuid();
    resolved_as_of := statement_timestamp();
    INSERT INTO bm.payout_read_snapshots
      (tenant_id,id,location_id,business_day_id,business_date,as_of,head_fence,
       actor_id,membership_id,support_grant_id,effective_limit,complete_filter,
       operations_authority_id,operations_authority_version,
       payroll_projection_authority_id,payroll_projection_authority_version,
       employee_authority_id,employee_authority_version)
    VALUES
      (context.tenant_id,resolved_snapshot_id,requested_location_id,day_row.id,
       requested_business_date,resolved_as_of,resolved_as_of,context.actor_id,
       context.membership_id,context.support_grant_id,requested_limit,'all',
       authority_id,authority_version,payroll_id,payroll_version,
       employee_id,employee_version);
    INSERT INTO bm.payout_read_snapshot_rows
      (tenant_id,snapshot_id,location_id,business_day_id,operation_record_id,
       operation_revision_id,occurred_at)
    SELECT context.tenant_id,resolved_snapshot_id,requested_location_id,day_row.id,
           candidate.operation_record_id,candidate.revision_id,candidate.occurred_at
      FROM (
        SELECT DISTINCT ON (revision.operation_record_id)
               revision.operation_record_id,revision.id AS revision_id,
               revision.occurred_at,revision.state,revision.business_day_id
          FROM bm.operation_record_revisions AS revision
          JOIN bm.operation_records AS stable
            ON stable.tenant_id=revision.tenant_id
           AND stable.id=revision.operation_record_id
           AND stable.kind='payout'
         WHERE revision.tenant_id=context.tenant_id
           AND revision.location_id=requested_location_id
           AND revision.saved_at <= resolved_as_of
         ORDER BY revision.operation_record_id, revision.version DESC
      ) AS candidate
     WHERE candidate.business_day_id=day_row.id AND candidate.state='active';
  ELSE
    SELECT * INTO snapshot_row
      FROM bm.payout_read_snapshots AS snapshot
     WHERE snapshot.tenant_id=context.tenant_id AND snapshot.id=requested_snapshot_id;
    IF NOT FOUND OR snapshot_row.location_id <> requested_location_id OR
       snapshot_row.business_date <> requested_business_date OR
       snapshot_row.as_of <> requested_as_of OR
       snapshot_row.actor_id <> context.actor_id OR
       snapshot_row.membership_id IS DISTINCT FROM context.membership_id OR
       snapshot_row.support_grant_id IS DISTINCT FROM context.support_grant_id OR
       snapshot_row.effective_limit <> requested_limit OR
       snapshot_row.complete_filter <> 'all' OR
       snapshot_row.operations_authority_id <> authority_id OR
       snapshot_row.operations_authority_version <> authority_version OR
       snapshot_row.payroll_projection_authority_id IS DISTINCT FROM payroll_id OR
       snapshot_row.payroll_projection_authority_version IS DISTINCT FROM payroll_version OR
       snapshot_row.employee_authority_id IS DISTINCT FROM employee_id OR
       snapshot_row.employee_authority_version IS DISTINCT FROM employee_version THEN
      RAISE EXCEPTION 'payout snapshot state conflict' USING ERRCODE = 'BM409';
    END IF;
    resolved_snapshot_id := requested_snapshot_id;
    resolved_as_of := requested_as_of;
  END IF;

  WITH page AS (
    SELECT row.operation_record_id,row.operation_revision_id,row.occurred_at,
           row_number() OVER (ORDER BY row.occurred_at,row.operation_record_id) AS ordinal
      FROM bm.payout_read_snapshot_rows AS row
     WHERE row.tenant_id=context.tenant_id AND row.snapshot_id=resolved_snapshot_id
       AND (after_occurred_at IS NULL OR
            (row.occurred_at,row.operation_record_id) > (after_occurred_at,after_record_id))
     ORDER BY row.occurred_at,row.operation_record_id
     LIMIT requested_limit + 1
  ), selected AS (
    SELECT * FROM page WHERE ordinal <= requested_limit
  )
  SELECT COALESCE(jsonb_agg(
           bm.project_payout_revision(
             context.tenant_id,selected.operation_record_id,
             selected.operation_revision_id,context.actor_id,context.membership_id,
             context.membership_role,context.support_grant_id
           ) ORDER BY selected.ordinal
         ), '[]'::jsonb),
         (SELECT count(*) > requested_limit FROM page),
         (SELECT occurred_at FROM selected ORDER BY ordinal DESC LIMIT 1),
         (SELECT operation_record_id FROM selected ORDER BY ordinal DESC LIMIT 1)
    INTO page_items,page_has_more,next_occurred_at,next_record_id FROM selected;
  RETURN jsonb_build_object(
    'snapshotId',resolved_snapshot_id,
    'asOf',bm.operations_utc_text(resolved_as_of),
    'items',page_items,'hasMore',page_has_more,
    'nextKey',CASE WHEN page_has_more THEN jsonb_build_object(
      'occurredAt',bm.operations_utc_text(next_occurred_at),'recordId',next_record_id
    ) ELSE NULL END
  );
END
$$;

ALTER FUNCTION bm.location_active_at(uuid, uuid, timestamptz) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.seed_location_lifecycle_fact() OWNER TO bm_queue_executor;
ALTER FUNCTION bm.permanent_vendor_binding_active_at(uuid, uuid, uuid, timestamptz)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.enforce_bm013_payout_eligibility() OWNER TO bm_queue_executor;
ALTER FUNCTION bm.project_permanent_vendor(uuid,uuid,uuid,text,uuid,uuid,uuid,timestamptz)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.project_created_permanent_vendor(uuid,uuid) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.create_permanent_vendor(uuid,uuid,uuid,text,uuid[],text,text)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.get_permanent_vendor(uuid,uuid,uuid,uuid) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.list_permanent_vendors(uuid,uuid,uuid,uuid,integer)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.get_payout(uuid,uuid,uuid,uuid) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.list_payouts_frozen(uuid,uuid,uuid,date,uuid,timestamptz,timestamptz,uuid,integer)
  OWNER TO bm_queue_executor;

REVOKE ALL ON FUNCTION bm.location_active_at(uuid, uuid, timestamptz)
  FROM PUBLIC, bm_app, bm_worker;
REVOKE ALL ON FUNCTION bm.seed_location_lifecycle_fact()
  FROM PUBLIC, bm_app, bm_worker;
REVOKE ALL ON FUNCTION bm.permanent_vendor_binding_active_at(uuid,uuid,uuid,timestamptz)
  FROM PUBLIC, bm_app, bm_worker;
REVOKE ALL ON FUNCTION bm.enforce_bm013_payout_eligibility()
  FROM PUBLIC, bm_app, bm_worker;
REVOKE ALL ON FUNCTION bm.project_permanent_vendor(uuid,uuid,uuid,text,uuid,uuid,uuid,timestamptz)
  FROM PUBLIC, bm_app, bm_worker;
REVOKE ALL ON FUNCTION bm.project_created_permanent_vendor(uuid,uuid)
  FROM PUBLIC, bm_app, bm_worker;
REVOKE ALL ON FUNCTION bm.create_permanent_vendor(uuid,uuid,uuid,text,uuid[],text,text)
  FROM PUBLIC, bm_worker;
REVOKE ALL ON FUNCTION bm.get_permanent_vendor(uuid,uuid,uuid,uuid)
  FROM PUBLIC, bm_worker;
REVOKE ALL ON FUNCTION bm.list_permanent_vendors(uuid,uuid,uuid,uuid,integer)
  FROM PUBLIC, bm_worker;
REVOKE ALL ON FUNCTION bm.get_payout(uuid,uuid,uuid,uuid)
  FROM PUBLIC, bm_worker;
REVOKE ALL ON FUNCTION bm.list_payouts_frozen(uuid,uuid,uuid,date,uuid,timestamptz,timestamptz,uuid,integer)
  FROM PUBLIC, bm_worker;
GRANT EXECUTE ON FUNCTION bm.create_permanent_vendor(uuid,uuid,uuid,text,uuid[],text,text)
  TO bm_app;
GRANT EXECUTE ON FUNCTION bm.get_permanent_vendor(uuid,uuid,uuid,uuid) TO bm_app;
GRANT EXECUTE ON FUNCTION bm.list_permanent_vendors(uuid,uuid,uuid,uuid,integer)
  TO bm_app;
GRANT EXECUTE ON FUNCTION bm.get_payout(uuid,uuid,uuid,uuid) TO bm_app;
GRANT EXECUTE ON FUNCTION bm.list_payouts_frozen(uuid,uuid,uuid,date,uuid,timestamptz,timestamptz,uuid,integer)
  TO bm_app;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
