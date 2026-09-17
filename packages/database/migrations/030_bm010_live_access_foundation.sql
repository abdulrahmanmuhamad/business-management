-- BM-010 Foundation live access and personal schedule bridge.
-- Migrations 001-029 are immutable history. This migration is expand-only and
-- adds no HTTP route or caller-controlled production clock.

DO $migration$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bm_queue_executor') THEN
    RAISE EXCEPTION '030 requires the reviewed bm_queue_executor role';
  END IF;
  IF pg_has_role('bm_app', 'bm_queue_executor', 'MEMBER') OR
     pg_has_role('bm_worker', 'bm_queue_executor', 'MEMBER') THEN
    RAISE EXCEPTION '030: runtime roles must not assume bm_queue_executor';
  END IF;
END
$migration$;

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

-- Coverage fields are authorization facts. Existing grants receive an empty
-- field set, which is fail-closed for any later field-scoped request.
ALTER TABLE bm.temporary_coverage_grants
  ADD COLUMN allowed_fields text[] NOT NULL DEFAULT ARRAY[]::text[];

ALTER TABLE bm.temporary_coverage_grants
  DROP CONSTRAINT temporary_coverage_grants_allowed_actions_check;
ALTER TABLE bm.temporary_coverage_grants
  ADD CONSTRAINT temporary_coverage_grants_allowed_actions_check CHECK (
    allowed_actions <@ ARRAY['view','create','edit','cancel','approve','export','settings']::text[]
  );

CREATE FUNCTION bm.coverage_fields_are_normalized(candidate text[])
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT candidate IS NOT NULL
     AND array_position(candidate, NULL) IS NULL
     AND NOT EXISTS (
       SELECT 1 FROM unnest(candidate) AS item(value)
        WHERE length(btrim(item.value)) = 0 OR length(btrim(item.value)) > 100
     )
     AND cardinality(candidate) = (
       SELECT count(DISTINCT btrim(item.value)) FROM unnest(candidate) AS item(value)
     )
     AND candidate = COALESCE((
       SELECT array_agg(btrim(item.value) ORDER BY btrim(item.value))
         FROM unnest(candidate) AS item(value)
     ), ARRAY[]::text[])
$$;

ALTER TABLE bm.temporary_coverage_grants
  ADD CONSTRAINT temporary_coverage_grants_allowed_fields_check
  CHECK (bm.coverage_fields_are_normalized(allowed_fields));

CREATE FUNCTION bm.protect_temporary_coverage_scope()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'temporary coverage history cannot be deleted' USING ERRCODE = '55000';
  END IF;
  IF ROW(
    NEW.tenant_id, NEW.id, NEW.location_id, NEW.employee_location_assignment_id,
    NEW.starts_at, NEW.ends_at, NEW.allowed_actions, NEW.allowed_fields,
    NEW.allowed_responsibilities, NEW.supersedes_grant_id, NEW.approved_by_actor_id,
    NEW.created_at
  ) IS DISTINCT FROM ROW(
    OLD.tenant_id, OLD.id, OLD.location_id, OLD.employee_location_assignment_id,
    OLD.starts_at, OLD.ends_at, OLD.allowed_actions, OLD.allowed_fields,
    OLD.allowed_responsibilities, OLD.supersedes_grant_id, OLD.approved_by_actor_id,
    OLD.created_at
  ) THEN
    RAISE EXCEPTION 'temporary coverage authority facts are immutable' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER temporary_coverage_scope_immutable
BEFORE UPDATE OF tenant_id, id, location_id, employee_location_assignment_id,
  starts_at, ends_at, allowed_actions, allowed_fields, allowed_responsibilities,
  supersedes_grant_id, approved_by_actor_id, created_at
ON bm.temporary_coverage_grants
FOR EACH ROW EXECUTE FUNCTION bm.protect_temporary_coverage_scope();

CREATE TRIGGER temporary_coverage_history_no_delete
BEFORE DELETE ON bm.temporary_coverage_grants
FOR EACH ROW EXECUTE FUNCTION bm.protect_temporary_coverage_scope();

-- A compact subject revision lets Workforce bind an opaque cursor to a stable
-- personal projection without hashing or scanning all historical assignments.
CREATE TABLE bm.personal_schedule_projection_versions (
  tenant_id uuid NOT NULL,
  membership_id uuid NOT NULL,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, membership_id),
  FOREIGN KEY (tenant_id, membership_id)
    REFERENCES bm.tenant_memberships(tenant_id, id) ON DELETE RESTRICT
);

INSERT INTO bm.personal_schedule_projection_versions (tenant_id, membership_id, version)
SELECT DISTINCT assignment.tenant_id, employee_location.employee_membership_id, 1
  FROM bm.shift_assignments AS assignment
  JOIN bm.employee_location_assignments AS employee_location
    ON employee_location.tenant_id = assignment.tenant_id
   AND employee_location.location_id = assignment.location_id
   AND employee_location.id = assignment.employee_location_assignment_id;

ALTER TABLE bm.personal_schedule_projection_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE bm.personal_schedule_projection_versions FORCE ROW LEVEL SECURITY;
CREATE POLICY schedule_executor_access ON bm.personal_schedule_projection_versions
  TO bm_queue_executor USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE ON bm.personal_schedule_projection_versions TO bm_queue_executor;

CREATE FUNCTION bm.bump_personal_schedule_projection(
  affected_tenant_id uuid,
  affected_employee_location_id uuid
)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  affected_membership_id uuid;
BEGIN
  SELECT employee_membership_id INTO affected_membership_id
    FROM bm.employee_location_assignments
   WHERE tenant_id = affected_tenant_id
     AND id = affected_employee_location_id;
  IF FOUND THEN
    INSERT INTO bm.personal_schedule_projection_versions
      (tenant_id, membership_id, version, updated_at)
    VALUES
      (affected_tenant_id, affected_membership_id, 1, transaction_timestamp())
    ON CONFLICT (tenant_id, membership_id) DO UPDATE
      SET version = bm.personal_schedule_projection_versions.version + 1,
          updated_at = transaction_timestamp();
  END IF;
END
$$;

CREATE FUNCTION bm.bump_personal_schedule_from_assignment()
RETURNS trigger
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
BEGIN
  PERFORM bm.bump_personal_schedule_projection(
    COALESCE(NEW.tenant_id, OLD.tenant_id),
    COALESCE(NEW.employee_location_assignment_id, OLD.employee_location_assignment_id)
  );
  RETURN COALESCE(NEW, OLD);
END
$$;

CREATE TRIGGER shift_assignments_personal_projection_version
AFTER INSERT OR UPDATE ON bm.shift_assignments
FOR EACH ROW EXECUTE FUNCTION bm.bump_personal_schedule_from_assignment();

CREATE FUNCTION bm.bump_personal_schedule_from_responsibility()
RETURNS trigger
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  assignment_employee_location_id uuid;
BEGIN
  SELECT employee_location_assignment_id INTO assignment_employee_location_id
    FROM bm.shift_assignments
   WHERE tenant_id = COALESCE(NEW.tenant_id, OLD.tenant_id)
     AND id = COALESCE(NEW.shift_assignment_id, OLD.shift_assignment_id);
  IF FOUND THEN
    PERFORM bm.bump_personal_schedule_projection(
      COALESCE(NEW.tenant_id, OLD.tenant_id), assignment_employee_location_id
    );
  END IF;
  RETURN COALESCE(NEW, OLD);
END
$$;

CREATE TRIGGER shift_assignment_responsibilities_personal_projection_version
AFTER INSERT OR UPDATE OR DELETE ON bm.shift_assignment_responsibilities
FOR EACH ROW EXECUTE FUNCTION bm.bump_personal_schedule_from_responsibility();

CREATE FUNCTION bm.bump_personal_schedule_from_location()
RETURNS trigger
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
BEGIN
  IF NEW.name IS DISTINCT FROM OLD.name THEN
    INSERT INTO bm.personal_schedule_projection_versions
      (tenant_id, membership_id, version, updated_at)
    SELECT DISTINCT NEW.tenant_id, employee_location.employee_membership_id, 1,
           transaction_timestamp()
      FROM bm.employee_location_assignments AS employee_location
     WHERE employee_location.tenant_id = NEW.tenant_id
       AND employee_location.location_id = NEW.id
       AND EXISTS (
         SELECT 1 FROM bm.shift_assignments AS assignment
          WHERE assignment.tenant_id = employee_location.tenant_id
            AND assignment.employee_location_assignment_id = employee_location.id
       )
    ON CONFLICT (tenant_id, membership_id) DO UPDATE
      SET version = bm.personal_schedule_projection_versions.version + 1,
          updated_at = transaction_timestamp();
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER locations_personal_schedule_projection_version
AFTER UPDATE OF name ON bm.locations
FOR EACH ROW EXECUTE FUNCTION bm.bump_personal_schedule_from_location();

CREATE FUNCTION bm.bump_personal_schedule_from_schedule()
RETURNS trigger
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    INSERT INTO bm.personal_schedule_projection_versions
      (tenant_id, membership_id, version, updated_at)
    SELECT DISTINCT NEW.tenant_id, employee_location.employee_membership_id, 1,
           transaction_timestamp()
      FROM bm.shift_assignments AS assignment
      JOIN bm.employee_location_assignments AS employee_location
        ON employee_location.tenant_id = assignment.tenant_id
       AND employee_location.location_id = assignment.location_id
       AND employee_location.id = assignment.employee_location_assignment_id
     WHERE assignment.tenant_id = NEW.tenant_id
       AND assignment.schedule_version_id = NEW.id
    ON CONFLICT (tenant_id, membership_id) DO UPDATE
      SET version = bm.personal_schedule_projection_versions.version + 1,
          updated_at = transaction_timestamp();
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER schedule_versions_personal_projection_version
AFTER UPDATE OF status ON bm.schedule_versions
FOR EACH ROW EXECUTE FUNCTION bm.bump_personal_schedule_from_schedule();

-- Lookup support for subject resolution, current live facts, history keysets,
-- and exact work-interval containment. The existing active-coverage index is
-- retained and reused.
CREATE INDEX employee_location_subject_location_effective_idx
  ON bm.employee_location_assignments
    (tenant_id, employee_membership_id, location_id, status, active_from, active_until, id);

CREATE INDEX shift_assignments_employee_personal_keyset_idx
  ON bm.shift_assignments
    (tenant_id, employee_location_assignment_id, local_assignment_date, resolved_start_at, id);

-- One current permission/support fact must contain every requested action and
-- field. This deliberately cannot union partial scope across grants.
CREATE FUNCTION bm.schedule_scope_authorized(
  resolved_tenant_id uuid,
  resolved_actor_id uuid,
  resolved_membership_id uuid,
  resolved_support_grant_id uuid,
  requested_location_id uuid,
  requested_public_actions text[],
  requested_fields text[],
  policy_instant timestamptz,
  requested_mutation boolean,
  requested_delegation boolean DEFAULT false
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  WITH location_context AS (
    SELECT (policy_instant AT TIME ZONE location.timezone)::date AS effective_date
      FROM bm.locations AS location
     WHERE location.tenant_id = resolved_tenant_id
       AND location.id = requested_location_id
  ), mapped AS (
    SELECT COALESCE(array_agg(
      CASE WHEN requested.action = 'settings' THEN 'manage_settings' ELSE requested.action END
      ORDER BY CASE requested.action
        WHEN 'view' THEN 1 WHEN 'create' THEN 2 WHEN 'edit' THEN 3
        WHEN 'cancel' THEN 4 WHEN 'approve' THEN 5 WHEN 'export' THEN 6
        WHEN 'settings' THEN 7 ELSE 100 END
    ), ARRAY[]::text[]) AS actions
      FROM unnest(requested_public_actions) AS requested(action)
  )
  SELECT CASE
    WHEN resolved_support_grant_id IS NOT NULL THEN EXISTS (
      SELECT 1
        FROM bm.support_grants AS support
        JOIN bm_auth.platform_administrators AS administrator
          ON administrator.user_id = support.administrator_user_id
        CROSS JOIN mapped
       WHERE support.tenant_id = resolved_tenant_id
         AND support.id = resolved_support_grant_id
         AND support.administrator_user_id = resolved_actor_id
         AND administrator.status = 'active'
         AND support.status = 'approved'
         AND (NOT requested_mutation OR support.mode = 'FULL')
         AND support.starts_at <= statement_timestamp()
         AND statement_timestamp() < support.ends_at
         AND requested_location_id = ANY(support.locations)
         AND 'schedules' = ANY(support.features)
         AND mapped.actions <@ support.actions
         AND ('*' = ANY(support.fields) OR requested_fields <@ support.fields)
    )
    ELSE EXISTS (
      WITH RECURSIVE candidate AS (
        SELECT grant_row.*, membership.user_id,
               membership.role AS membership_role,
               membership.protected_primary
          FROM bm.permission_grants AS grant_row
          JOIN bm.tenant_memberships AS membership
            ON membership.tenant_id = grant_row.tenant_id
           AND membership.id = grant_row.membership_id
         WHERE grant_row.tenant_id = resolved_tenant_id
           AND membership.status = 'active'
           AND grant_row.revoked_at IS NULL
           AND grant_row.starts_at <= statement_timestamp()
           AND (grant_row.ends_at IS NULL OR statement_timestamp() < grant_row.ends_at)
      ), effective AS (
        SELECT grant_row.* FROM candidate AS grant_row
         WHERE grant_row.grant_source = 'role_template'
           AND grant_row.location_id IS NULL
           AND grant_row.feature = 'schedules'
           AND grant_row.protected_primary
           AND grant_row.membership_role = 'primary_owner'
        UNION
        SELECT child.* FROM candidate AS child
        JOIN effective AS parent
          ON parent.membership_id = child.granted_by_membership_id
       WHERE child.grant_source = 'owner_delegation'
         AND parent.can_delegate
         AND parent.feature = child.feature
         AND parent.feature = 'schedules'
         AND (parent.location_id IS NULL OR parent.location_id = child.location_id)
         AND child.actions <@ parent.actions
         AND (ARRAY['*']::text[] <@ parent.fields OR child.fields <@ parent.fields)
         AND (
           child.membership_role = 'partner' OR
           EXISTS (
             SELECT 1 FROM bm.employee_location_assignments AS manager_assignment
             CROSS JOIN location_context
              WHERE manager_assignment.tenant_id = child.tenant_id
                AND manager_assignment.employee_membership_id = child.membership_id
                AND manager_assignment.location_id = child.location_id
                AND manager_assignment.status = 'active'
                AND manager_assignment.active_from <= location_context.effective_date
                AND (manager_assignment.active_until IS NULL OR
                     manager_assignment.active_until >= location_context.effective_date)
                AND (NOT requested_delegation OR manager_assignment.location_role = 'manager')
           )
         )
      )
      SELECT 1 FROM effective AS grant_row
      CROSS JOIN mapped
       WHERE grant_row.membership_id = resolved_membership_id
         AND grant_row.user_id = resolved_actor_id
         AND (grant_row.location_id IS NULL OR grant_row.location_id = requested_location_id)
         AND mapped.actions <@ grant_row.actions
         AND ('*' = ANY(grant_row.fields) OR requested_fields <@ grant_row.fields)
         AND (NOT requested_delegation OR grant_row.can_delegate)
    )
  END
$$;

CREATE FUNCTION bm.create_subject_temporary_coverage_grant(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_location_id uuid,
  requested_subject_membership_id uuid,
  requested_starts_at timestamptz,
  requested_ends_at timestamptz,
  requested_actions text[],
  requested_fields text[],
  requested_supersedes_grant_id uuid,
  requested_overlap_approved boolean,
  requested_reason text,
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
  command_state record;
  prior_grant bm.temporary_coverage_grants%ROWTYPE;
  normalized_actions text[];
  normalized_fields text[];
  resolved_employee_location_id uuid;
  subject_user_id uuid;
  resolution_count integer;
  grant_id uuid := gen_random_uuid();
  event_id uuid := gen_random_uuid();
  result jsonb;
BEGIN
  SELECT * INTO context
    FROM bm.resolve_schedule_session(requested_session_id, requested_support_grant_id);
  IF NOT FOUND OR NOT bm.schedule_action_authorized(
    context.tenant_id, context.actor_id, context.membership_id,
    context.support_grant_id, requested_location_id, 'approve', true
  ) THEN
    RAISE EXCEPTION 'temporary coverage approval denied' USING ERRCODE = '42501';
  END IF;

  IF requested_starts_at IS NULL OR requested_ends_at IS NULL OR
     requested_ends_at <= requested_starts_at OR requested_actions IS NULL OR
     requested_fields IS NULL OR cardinality(requested_actions) < 1 OR
     array_position(requested_actions, NULL) IS NOT NULL OR
     array_position(requested_fields, NULL) IS NOT NULL OR
     NOT requested_actions <@ ARRAY['view','create','edit','cancel','approve','export','settings']::text[] OR
     cardinality(requested_actions) <> (
       SELECT count(DISTINCT action) FROM unnest(requested_actions) AS item(action)
     ) OR EXISTS (
       SELECT 1 FROM unnest(requested_fields) AS item(field)
        WHERE length(btrim(item.field)) = 0 OR length(btrim(item.field)) > 100
     ) OR cardinality(requested_fields) <> (
       SELECT count(DISTINCT btrim(field)) FROM unnest(requested_fields) AS item(field)
     ) OR (requested_reason IS NOT NULL AND length(btrim(requested_reason)) = 0) THEN
    RAISE EXCEPTION 'invalid temporary coverage grant' USING ERRCODE = 'BM422';
  END IF;

  SELECT array_agg(action ORDER BY CASE action
      WHEN 'view' THEN 1 WHEN 'create' THEN 2 WHEN 'edit' THEN 3
      WHEN 'cancel' THEN 4 WHEN 'approve' THEN 5 WHEN 'export' THEN 6
      WHEN 'settings' THEN 7 END)
    INTO normalized_actions
    FROM unnest(requested_actions) AS item(action);
  SELECT COALESCE(array_agg(btrim(field) ORDER BY btrim(field)), ARRAY[]::text[])
    INTO normalized_fields
    FROM unnest(requested_fields) AS item(field);

  IF NOT bm.schedule_scope_authorized(
    context.tenant_id, context.actor_id, context.membership_id,
    context.support_grant_id, requested_location_id, normalized_actions,
    normalized_fields, statement_timestamp(), true, true
  ) THEN
    RAISE EXCEPTION 'temporary coverage delegation exceeds current authority'
      USING ERRCODE = '42501';
  END IF;

  SELECT count(*)::integer,
         (array_agg(assignment.id ORDER BY assignment.id))[1],
         (array_agg(membership.user_id ORDER BY assignment.id))[1]
    INTO resolution_count, resolved_employee_location_id, subject_user_id
    FROM bm.employee_location_assignments AS assignment
    JOIN bm.tenant_memberships AS membership
      ON membership.tenant_id = assignment.tenant_id
     AND membership.id = assignment.employee_membership_id
    JOIN bm.locations AS location
      ON location.tenant_id = assignment.tenant_id
     AND location.id = assignment.location_id
   WHERE assignment.tenant_id = context.tenant_id
     AND assignment.location_id = requested_location_id
     AND assignment.employee_membership_id = requested_subject_membership_id
     AND assignment.status = 'active'
     AND membership.status = 'active'
     AND assignment.active_from <= (requested_starts_at AT TIME ZONE location.timezone)::date
     AND (assignment.active_until IS NULL OR assignment.active_until >=
       ((requested_ends_at - interval '1 microsecond') AT TIME ZONE location.timezone)::date);
  IF resolution_count <> 1 THEN
    RAISE EXCEPTION 'active employee-location relationship not found' USING ERRCODE = 'BM422';
  END IF;
  IF requested_subject_membership_id IS NOT DISTINCT FROM context.membership_id OR
     subject_user_id = context.actor_id THEN
    RAISE EXCEPTION 'temporary coverage cannot be self-granted' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO command_state FROM bm.reserve_schedule_command(
    context.tenant_id, context.actor_id, 'schedule.coverage.subject.create', command_key,
    jsonb_build_object(
      'locationId', requested_location_id,
      'subjectMembershipId', requested_subject_membership_id,
      'startsAt', requested_starts_at,
      'endsAt', requested_ends_at,
      'actions', normalized_actions,
      'fields', normalized_fields,
      'supersedesGrantId', requested_supersedes_grant_id,
      'overlapApproved', requested_overlap_approved,
      'reason', requested_reason
    )
  );
  IF command_state.replayed THEN RETURN command_state.stored_response; END IF;

  IF requested_supersedes_grant_id IS NOT NULL THEN
    SELECT * INTO prior_grant FROM bm.temporary_coverage_grants
     WHERE tenant_id = context.tenant_id
       AND location_id = requested_location_id
       AND id = requested_supersedes_grant_id FOR UPDATE;
    IF NOT FOUND OR
       prior_grant.employee_location_assignment_id <> resolved_employee_location_id OR
       prior_grant.status <> 'active' THEN
      RAISE EXCEPTION 'temporary coverage predecessor is not current' USING ERRCODE = 'BM409';
    END IF;
  END IF;

  IF EXISTS (
    SELECT 1 FROM bm.shift_assignments AS assignment
    JOIN bm.schedule_versions AS current_schedule
      ON current_schedule.tenant_id = assignment.tenant_id
     AND current_schedule.id = assignment.schedule_version_id
     AND current_schedule.status = 'published'
     WHERE assignment.tenant_id = context.tenant_id
       AND assignment.employee_location_assignment_id = resolved_employee_location_id
       AND assignment.state = 'published'
       AND assignment.resolved_start_at < requested_ends_at
       AND requested_starts_at < assignment.resolved_end_at
  ) OR EXISTS (
    SELECT 1 FROM bm.temporary_coverage_grants AS coverage
     WHERE coverage.tenant_id = context.tenant_id
       AND coverage.employee_location_assignment_id = resolved_employee_location_id
       AND coverage.status = 'active'
       AND coverage.id IS DISTINCT FROM requested_supersedes_grant_id
       AND coverage.starts_at < requested_ends_at
       AND requested_starts_at < coverage.ends_at
  ) THEN
    IF NOT requested_overlap_approved THEN
      RAISE EXCEPTION 'temporary coverage overlap requires explicit approval' USING ERRCODE = 'BM409';
    END IF;
  END IF;

  INSERT INTO bm.temporary_coverage_grants (
    tenant_id, id, location_id, employee_location_assignment_id,
    starts_at, ends_at, allowed_actions, allowed_fields,
    allowed_responsibilities, reason, supersedes_grant_id,
    overlap_approved_by_actor_id, overlap_approved_at, approved_by_actor_id
  ) VALUES (
    context.tenant_id, grant_id, requested_location_id,
    resolved_employee_location_id, requested_starts_at, requested_ends_at,
    normalized_actions, normalized_fields, ARRAY[]::text[],
    NULLIF(btrim(requested_reason), ''), requested_supersedes_grant_id,
    CASE WHEN requested_overlap_approved THEN context.actor_id ELSE NULL END,
    CASE WHEN requested_overlap_approved THEN transaction_timestamp() ELSE NULL END,
    context.actor_id
  );
  IF requested_supersedes_grant_id IS NOT NULL THEN
    UPDATE bm.temporary_coverage_grants
       SET status = 'superseded', superseded_by_grant_id = grant_id,
           version = version + 1, updated_at = transaction_timestamp()
     WHERE tenant_id = context.tenant_id AND id = requested_supersedes_grant_id;
  END IF;

  INSERT INTO bm.audit_events
    (tenant_id, id, location_id, actor_id, action, record_type, record_id,
     record_version, details)
  VALUES
    (context.tenant_id, gen_random_uuid(), requested_location_id, context.actor_id,
     'schedule.coverage.created', 'temporary_coverage_grant', grant_id, 1,
     jsonb_build_object(
       'actor_kind', CASE WHEN context.support_grant_id IS NULL THEN 'user' ELSE 'support' END,
       'support_grant_id', context.support_grant_id,
       'subject_membership_id', requested_subject_membership_id,
       'supersedes_grant_id', requested_supersedes_grant_id,
       'overlap_approved', requested_overlap_approved
     ));
  INSERT INTO bm.outbox_events
    (tenant_id, id, location_id, aggregate_type, aggregate_id,
     aggregate_version, event_type, schema_version, payload)
  VALUES
    (context.tenant_id, event_id, requested_location_id, 'access', grant_id, 1,
     'access.changed.v1', 1,
     jsonb_build_object(
       'record_id', grant_id, 'record_kind', 'access',
       'previous_version', NULL, 'new_version', 1,
       'affected_periods', jsonb_build_array(), 'change', 'created'
     ));
  result := jsonb_build_object(
    'temporaryCoverageGrantId', grant_id,
    'subjectMembershipId', requested_subject_membership_id,
    'version', 1, 'status', 'active', 'outboxEventId', event_id,
    'actions', normalized_actions, 'fields', normalized_fields
  );
  PERFORM bm.complete_schedule_command(
    context.tenant_id, context.actor_id, 'schedule.coverage.subject.create', command_key, result
  );
  RETURN result;
END
$$;

CREATE FUNCTION bm.revoke_subject_temporary_coverage_grant(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_location_id uuid,
  requested_grant_id uuid,
  expected_version integer,
  requested_reason text,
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
  command_state record;
  grant_row bm.temporary_coverage_grants%ROWTYPE;
  resulting_version integer;
  event_id uuid := gen_random_uuid();
  result jsonb;
BEGIN
  SELECT * INTO context
    FROM bm.resolve_schedule_session(requested_session_id, requested_support_grant_id);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'schedule session not authorized' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO grant_row FROM bm.temporary_coverage_grants
   WHERE tenant_id = context.tenant_id
     AND location_id = requested_location_id
     AND id = requested_grant_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'temporary coverage grant not found' USING ERRCODE = 'BM404';
  END IF;
  IF NOT bm.schedule_action_authorized(
    context.tenant_id, context.actor_id, context.membership_id,
    context.support_grant_id, requested_location_id, 'cancel', true
  ) THEN
    RAISE EXCEPTION 'temporary coverage revocation denied' USING ERRCODE = '42501';
  END IF;
  IF requested_reason IS NULL OR length(btrim(requested_reason)) = 0 THEN
    RAISE EXCEPTION 'temporary coverage revocation reason is required' USING ERRCODE = 'BM422';
  END IF;
  SELECT * INTO command_state FROM bm.reserve_schedule_command(
    context.tenant_id, context.actor_id, 'schedule.coverage.subject.revoke', command_key,
    jsonb_build_object(
      'locationId', requested_location_id,
      'temporaryCoverageGrantId', requested_grant_id,
      'expectedVersion', expected_version,
      'reason', requested_reason
    )
  );
  IF command_state.replayed THEN RETURN command_state.stored_response; END IF;

  IF grant_row.status <> 'active' OR grant_row.version <> expected_version THEN
    RAISE EXCEPTION 'stale temporary coverage grant' USING ERRCODE = 'BM409';
  END IF;
  UPDATE bm.temporary_coverage_grants
     SET status = 'revoked', revoked_by_actor_id = context.actor_id,
         revoked_at = transaction_timestamp(), version = version + 1,
         updated_at = transaction_timestamp()
   WHERE tenant_id = context.tenant_id AND id = grant_row.id
   RETURNING version INTO resulting_version;

  INSERT INTO bm.audit_events
    (tenant_id, id, location_id, actor_id, action, record_type, record_id,
     record_version, details)
  VALUES
    (context.tenant_id, gen_random_uuid(), requested_location_id, context.actor_id,
     'schedule.coverage.revoked', 'temporary_coverage_grant', grant_row.id,
     resulting_version,
     jsonb_build_object(
       'actor_kind', CASE WHEN context.support_grant_id IS NULL THEN 'user' ELSE 'support' END,
       'support_grant_id', context.support_grant_id,
       'reason', btrim(requested_reason)
     ));
  INSERT INTO bm.outbox_events
    (tenant_id, id, location_id, aggregate_type, aggregate_id,
     aggregate_version, event_type, schema_version, payload)
  VALUES
    (context.tenant_id, event_id, requested_location_id, 'access', grant_row.id,
     resulting_version, 'access.changed.v1', 1,
     jsonb_build_object(
       'record_id', grant_row.id, 'record_kind', 'access',
       'previous_version', expected_version, 'new_version', resulting_version,
       'affected_periods', jsonb_build_array(), 'change', 'revoked'
     ));
  result := jsonb_build_object(
    'temporaryCoverageGrantId', grant_row.id,
    'version', resulting_version, 'status', 'revoked',
    'outboxEventId', event_id
  );
  PERFORM bm.complete_schedule_command(
    context.tenant_id, context.actor_id, 'schedule.coverage.subject.revoke', command_key, result
  );
  RETURN result;
END
$$;

-- Private fact evaluator used by both the production wrapper and deterministic
-- boundary tests. It accepts already resolved server identity, is not executable
-- by application/worker roles, and therefore is not a caller-controlled clock.
CREATE FUNCTION bm.evaluate_live_subject_fact_at(
  resolved_tenant_id uuid,
  resolved_membership_id uuid,
  requested_location_id uuid,
  requested_action text,
  normalized_fields text[],
  evaluated_at timestamptz
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  authority_row record;
  subject_user_id uuid;
  assignment_scope_authorized boolean;
BEGIN
  SELECT membership.user_id INTO subject_user_id
    FROM bm.tenant_memberships AS membership
    JOIN bm_auth.users AS identity
      ON identity.id = membership.user_id AND identity.status = 'active'
   WHERE membership.tenant_id = resolved_tenant_id
     AND membership.id = resolved_membership_id
     AND membership.status = 'active';
  IF NOT FOUND THEN
    RETURN jsonb_build_object('allowed', false, 'authority', NULL,
      'authorityId', NULL, 'employeeLocationId', NULL);
  END IF;
  assignment_scope_authorized := bm.schedule_scope_authorized(
    resolved_tenant_id, subject_user_id, resolved_membership_id, NULL,
    requested_location_id, ARRAY[requested_action]::text[], normalized_fields,
    evaluated_at, false, false
  );

  SELECT candidate.authority, candidate.authority_id,
         candidate.employee_location_assignment_id
    INTO authority_row
    FROM (
      SELECT 'published_assignment'::text AS authority,
             assignment.id AS authority_id,
             employee_location.id AS employee_location_assignment_id,
             1 AS priority
        FROM bm.employee_location_assignments AS employee_location
        JOIN bm.shift_assignments AS assignment
          ON assignment.tenant_id = employee_location.tenant_id
         AND assignment.location_id = employee_location.location_id
         AND assignment.employee_location_assignment_id = employee_location.id
         AND assignment.state = 'published'
        JOIN bm.schedule_versions AS schedule
          ON schedule.tenant_id = assignment.tenant_id
         AND schedule.location_id = assignment.location_id
         AND schedule.id = assignment.schedule_version_id
         AND schedule.status = 'published'
        JOIN bm.locations AS location
          ON location.tenant_id = employee_location.tenant_id
         AND location.id = employee_location.location_id
       WHERE employee_location.tenant_id = resolved_tenant_id
         AND employee_location.employee_membership_id = resolved_membership_id
         AND employee_location.location_id = requested_location_id
         AND employee_location.status = 'active'
         AND employee_location.active_from <=
             (evaluated_at AT TIME ZONE location.timezone)::date
         AND (employee_location.active_until IS NULL OR employee_location.active_until >=
             (evaluated_at AT TIME ZONE location.timezone)::date)
         AND assignment_scope_authorized
         AND assignment.resolved_start_at - assignment.grace_before_seconds * interval '1 second' <= evaluated_at
         AND evaluated_at < assignment.resolved_end_at + assignment.grace_after_seconds * interval '1 second'
      UNION ALL
      SELECT 'temporary_coverage'::text AS authority,
             coverage.id AS authority_id,
             employee_location.id AS employee_location_assignment_id,
             2 AS priority
        FROM bm.employee_location_assignments AS employee_location
        JOIN bm.temporary_coverage_grants AS coverage
          ON coverage.tenant_id = employee_location.tenant_id
         AND coverage.location_id = employee_location.location_id
         AND coverage.employee_location_assignment_id = employee_location.id
         AND coverage.status = 'active'
        JOIN bm.locations AS location
          ON location.tenant_id = employee_location.tenant_id
         AND location.id = employee_location.location_id
       WHERE employee_location.tenant_id = resolved_tenant_id
         AND employee_location.employee_membership_id = resolved_membership_id
         AND employee_location.location_id = requested_location_id
         AND employee_location.status = 'active'
         AND employee_location.active_from <=
             (evaluated_at AT TIME ZONE location.timezone)::date
         AND (employee_location.active_until IS NULL OR employee_location.active_until >=
             (evaluated_at AT TIME ZONE location.timezone)::date)
         AND coverage.starts_at <= evaluated_at
         AND evaluated_at < coverage.ends_at
         AND requested_action = ANY(coverage.allowed_actions)
         AND normalized_fields <@ coverage.allowed_fields
    ) AS candidate
   ORDER BY candidate.priority, candidate.authority_id
   LIMIT 1;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('allowed', false, 'authority', NULL,
      'authorityId', NULL, 'employeeLocationId', NULL);
  END IF;
  RETURN jsonb_build_object(
    'allowed', true,
    'authority', authority_row.authority,
    'authorityId', authority_row.authority_id,
    'employeeLocationId', authority_row.employee_location_assignment_id
  );
END
$$;

-- The bm_app-facing wrapper always supplies statement_timestamp(); no
-- production caller can select an authorization time.
CREATE FUNCTION bm.evaluate_live_location_access_at(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_location_id uuid,
  requested_action text,
  requested_fields text[],
  evaluated_at timestamptz
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  context record;
  normalized_fields text[];
BEGIN
  IF requested_action IS NULL OR
     requested_action NOT IN ('view','create','edit','cancel','approve','export','settings') OR
     requested_fields IS NULL OR array_position(requested_fields, NULL) IS NOT NULL OR
     EXISTS (
       SELECT 1 FROM unnest(requested_fields) AS item(field)
        WHERE length(btrim(item.field)) = 0 OR length(btrim(item.field)) > 100
     ) OR cardinality(requested_fields) <> (
       SELECT count(DISTINCT btrim(field)) FROM unnest(requested_fields) AS item(field)
     ) THEN
    RAISE EXCEPTION 'invalid live access scope' USING ERRCODE = 'BM422';
  END IF;
  SELECT COALESCE(array_agg(btrim(field) ORDER BY btrim(field)), ARRAY[]::text[])
    INTO normalized_fields FROM unnest(requested_fields) AS item(field);

  SELECT * INTO context
    FROM bm.resolve_schedule_session(requested_session_id, requested_support_grant_id);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'live access session not authorized' USING ERRCODE = '42501';
  END IF;
  IF context.support_grant_id IS NOT NULL OR context.membership_id IS NULL THEN
    RETURN jsonb_build_object('allowed', false, 'authority', NULL,
      'authorityId', NULL, 'employeeLocationId', NULL);
  END IF;

  RETURN bm.evaluate_live_subject_fact_at(
    context.tenant_id, context.membership_id, requested_location_id,
    requested_action, normalized_fields, evaluated_at
  );
END
$$;

CREATE FUNCTION bm.evaluate_live_location_access(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_location_id uuid,
  requested_action text,
  requested_fields text[]
)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT bm.evaluate_live_location_access_at(
    requested_session_id, requested_support_grant_id, requested_location_id,
    requested_action, requested_fields, statement_timestamp()
  )
$$;

CREATE FUNCTION bm.list_personal_schedule_page(
  requested_session_id uuid,
  requested_after_local_date date,
  requested_after_resolved_start_at timestamptz,
  requested_after_assignment_id uuid,
  requested_limit integer
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  context record;
  membership_version integer;
  projection_version bigint;
  page_items jsonb;
  has_more boolean;
  last_item jsonb;
BEGIN
  IF requested_limit IS NULL OR requested_limit < 1 OR requested_limit > 100 OR
     NOT (
       (requested_after_local_date IS NULL AND
        requested_after_resolved_start_at IS NULL AND
        requested_after_assignment_id IS NULL) OR
       (requested_after_local_date IS NOT NULL AND
        requested_after_resolved_start_at IS NOT NULL AND
        requested_after_assignment_id IS NOT NULL)
     ) THEN
    RAISE EXCEPTION 'invalid personal schedule keyset' USING ERRCODE = 'BM422';
  END IF;

  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id, NULL);
  IF NOT FOUND OR context.support_grant_id IS NOT NULL OR context.membership_id IS NULL THEN
    RETURN NULL;
  END IF;
  SELECT membership.version INTO membership_version
    FROM bm.tenant_memberships AS membership
   WHERE membership.tenant_id = context.tenant_id
     AND membership.id = context.membership_id
     AND membership.user_id = context.actor_id
     AND membership.status = 'active';
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT COALESCE(version, 0) INTO projection_version
    FROM bm.personal_schedule_projection_versions
   WHERE tenant_id = context.tenant_id AND membership_id = context.membership_id;
  projection_version := COALESCE(projection_version, 0);

  WITH page AS (
    SELECT assignment.id AS assignment_id,
           assignment.version AS assignment_version,
           assignment.schedule_version_id,
           employee_location.employee_membership_id AS subject_membership_id,
           assignment.location_id,
           location.name AS location_label,
           assignment.timezone_snapshot,
           assignment.local_assignment_date,
           assignment.local_start_at,
           assignment.local_end_at,
           assignment.resolved_start_at,
           assignment.resolved_end_at,
           assignment.grace_before_seconds,
           assignment.grace_after_seconds,
           CASE
             WHEN assignment.state = 'published' AND schedule.status = 'superseded'
               THEN 'superseded'
             ELSE assignment.state
           END AS state,
           COALESCE((
             SELECT jsonb_agg(item.responsibility ORDER BY item.responsibility)
               FROM bm.shift_assignment_responsibilities AS item
              WHERE item.tenant_id = assignment.tenant_id
                AND item.shift_assignment_id = assignment.id
           ), '[]'::jsonb) AS responsibilities
      FROM bm.shift_assignments AS assignment
      JOIN bm.employee_location_assignments AS employee_location
        ON employee_location.tenant_id = assignment.tenant_id
       AND employee_location.location_id = assignment.location_id
       AND employee_location.id = assignment.employee_location_assignment_id
      JOIN bm.locations AS location
        ON location.tenant_id = assignment.tenant_id
       AND location.id = assignment.location_id
      JOIN bm.schedule_versions AS schedule
        ON schedule.tenant_id = assignment.tenant_id
       AND schedule.location_id = assignment.location_id
       AND schedule.id = assignment.schedule_version_id
     WHERE assignment.tenant_id = context.tenant_id
       AND employee_location.employee_membership_id = context.membership_id
       AND (
         requested_after_assignment_id IS NULL OR
         ROW(assignment.local_assignment_date, assignment.resolved_start_at, assignment.id) >
         ROW(requested_after_local_date, requested_after_resolved_start_at, requested_after_assignment_id)
       )
     ORDER BY assignment.local_assignment_date, assignment.resolved_start_at, assignment.id
     LIMIT requested_limit + 1
  ), numbered AS (
    SELECT page.*, row_number() OVER (
      ORDER BY page.local_assignment_date, page.resolved_start_at, page.assignment_id
    ) AS ordinal
      FROM page
  )
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'assignmentId', numbered.assignment_id,
           'version', numbered.assignment_version,
           'scheduleVersionId', numbered.schedule_version_id,
           'subjectMembershipId', numbered.subject_membership_id,
           'locationId', numbered.location_id,
           'locationLabel', numbered.location_label,
           'timezone', numbered.timezone_snapshot,
           'localDate', numbered.local_assignment_date,
           'localStartAt', numbered.local_start_at,
           'localEndAt', numbered.local_end_at,
           'resolvedStartAt', pg_catalog.rtrim(pg_catalog.rtrim(pg_catalog.to_char(
             numbered.resolved_start_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US'
           ), '0'), '.') || '+00:00',
           'resolvedEndAt', pg_catalog.rtrim(pg_catalog.rtrim(pg_catalog.to_char(
             numbered.resolved_end_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US'
           ), '0'), '.') || '+00:00',
           'graceBeforeSeconds', numbered.grace_before_seconds,
           'graceAfterSeconds', numbered.grace_after_seconds,
           'responsibilities', numbered.responsibilities,
           'state', numbered.state
         ) ORDER BY numbered.local_assignment_date, numbered.resolved_start_at,
                    numbered.assignment_id) FILTER (WHERE numbered.ordinal <= requested_limit),
         '[]'::jsonb),
         count(*) > requested_limit
    INTO page_items, has_more
    FROM numbered;

  last_item := CASE WHEN jsonb_array_length(page_items) = 0
    THEN NULL ELSE page_items -> (jsonb_array_length(page_items) - 1) END;
  RETURN jsonb_build_object(
    'snapshot', jsonb_build_object(
      'membershipId', context.membership_id,
      'membershipVersion', membership_version,
      'projectionVersion', projection_version
    ),
    'items', page_items,
    'hasMore', has_more,
    'nextKey', CASE WHEN has_more AND last_item IS NOT NULL THEN jsonb_build_object(
      'localDate', last_item->>'localDate',
      'resolvedStartAt', last_item->>'resolvedStartAt',
      'assignmentId', last_item->>'assignmentId'
    ) ELSE NULL END
  );
END
$$;

CREATE FUNCTION bm.evaluate_work_coverage(
  requested_session_id uuid,
  requested_location_id uuid,
  requested_work_start_at timestamptz,
  requested_work_end_at timestamptz,
  requested_action text,
  requested_fields text[]
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  context record;
  normalized_fields text[];
  authority_row record;
  assignment_scope_authorized boolean;
BEGIN
  IF requested_work_start_at IS NULL OR requested_work_end_at IS NULL OR
     requested_work_end_at <= requested_work_start_at OR
     requested_action IS NULL OR
     requested_action NOT IN ('view','create','edit','cancel','approve','export','settings') OR
     requested_fields IS NULL OR array_position(requested_fields, NULL) IS NOT NULL OR
     EXISTS (
       SELECT 1 FROM unnest(requested_fields) AS item(field)
        WHERE length(btrim(item.field)) = 0 OR length(btrim(item.field)) > 100
     ) OR cardinality(requested_fields) <> (
       SELECT count(DISTINCT btrim(field)) FROM unnest(requested_fields) AS item(field)
     ) THEN
    RAISE EXCEPTION 'invalid work coverage request' USING ERRCODE = 'BM422';
  END IF;
  SELECT COALESCE(array_agg(btrim(field) ORDER BY btrim(field)), ARRAY[]::text[])
    INTO normalized_fields FROM unnest(requested_fields) AS item(field);
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id, NULL);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'work coverage session not authorized' USING ERRCODE = '42501';
  END IF;
  IF context.support_grant_id IS NOT NULL OR context.membership_id IS NULL THEN
    RETURN jsonb_build_object('covered', false, 'authority', NULL,
      'authorityId', NULL, 'employeeLocationId', NULL);
  END IF;
  assignment_scope_authorized := bm.schedule_scope_authorized(
    context.tenant_id, context.actor_id, context.membership_id, NULL,
    requested_location_id, ARRAY[requested_action]::text[], normalized_fields,
    requested_work_start_at, false, false
  );

  SELECT candidate.authority, candidate.authority_id,
         candidate.employee_location_assignment_id
    INTO authority_row
    FROM (
      SELECT 'published_assignment'::text AS authority,
             assignment.id AS authority_id,
             employee_location.id AS employee_location_assignment_id,
             1 AS priority
        FROM bm.employee_location_assignments AS employee_location
        JOIN bm.shift_assignments AS assignment
          ON assignment.tenant_id = employee_location.tenant_id
         AND assignment.location_id = employee_location.location_id
         AND assignment.employee_location_assignment_id = employee_location.id
         AND assignment.state = 'published'
        JOIN bm.schedule_versions AS schedule
          ON schedule.tenant_id = assignment.tenant_id
         AND schedule.location_id = assignment.location_id
         AND schedule.id = assignment.schedule_version_id
         AND schedule.status = 'published'
        JOIN bm.locations AS location
          ON location.tenant_id = employee_location.tenant_id
         AND location.id = employee_location.location_id
       WHERE employee_location.tenant_id = context.tenant_id
         AND employee_location.employee_membership_id = context.membership_id
         AND employee_location.location_id = requested_location_id
         AND employee_location.status = 'active'
         AND employee_location.active_from <=
             (requested_work_start_at AT TIME ZONE location.timezone)::date
         AND (employee_location.active_until IS NULL OR employee_location.active_until >=
             ((requested_work_end_at - interval '1 microsecond') AT TIME ZONE location.timezone)::date)
         AND assignment_scope_authorized
         AND assignment.resolved_start_at <= requested_work_start_at
         AND requested_work_end_at <= assignment.resolved_end_at
      UNION ALL
      SELECT 'temporary_coverage'::text AS authority,
             coverage.id AS authority_id,
             employee_location.id AS employee_location_assignment_id,
             2 AS priority
        FROM bm.employee_location_assignments AS employee_location
        JOIN bm.temporary_coverage_grants AS coverage
          ON coverage.tenant_id = employee_location.tenant_id
         AND coverage.location_id = employee_location.location_id
         AND coverage.employee_location_assignment_id = employee_location.id
         AND coverage.status = 'active'
        JOIN bm.locations AS location
          ON location.tenant_id = employee_location.tenant_id
         AND location.id = employee_location.location_id
       WHERE employee_location.tenant_id = context.tenant_id
         AND employee_location.employee_membership_id = context.membership_id
         AND employee_location.location_id = requested_location_id
         AND employee_location.status = 'active'
         AND employee_location.active_from <=
             (requested_work_start_at AT TIME ZONE location.timezone)::date
         AND (employee_location.active_until IS NULL OR employee_location.active_until >=
             ((requested_work_end_at - interval '1 microsecond') AT TIME ZONE location.timezone)::date)
         AND coverage.starts_at <= requested_work_start_at
         AND requested_work_end_at <= coverage.ends_at
         AND requested_action = ANY(coverage.allowed_actions)
         AND normalized_fields <@ coverage.allowed_fields
    ) AS candidate
   ORDER BY candidate.priority, candidate.authority_id
   LIMIT 1;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('covered', false, 'authority', NULL,
      'authorityId', NULL, 'employeeLocationId', NULL);
  END IF;
  RETURN jsonb_build_object(
    'covered', true,
    'authority', authority_row.authority,
    'authorityId', authority_row.authority_id,
    'employeeLocationId', authority_row.employee_location_assignment_id
  );
END
$$;

ALTER FUNCTION bm.coverage_fields_are_normalized(text[]) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.protect_temporary_coverage_scope() OWNER TO bm_queue_executor;
ALTER FUNCTION bm.bump_personal_schedule_projection(uuid, uuid) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.bump_personal_schedule_from_assignment() OWNER TO bm_queue_executor;
ALTER FUNCTION bm.bump_personal_schedule_from_responsibility() OWNER TO bm_queue_executor;
ALTER FUNCTION bm.bump_personal_schedule_from_location() OWNER TO bm_queue_executor;
ALTER FUNCTION bm.bump_personal_schedule_from_schedule() OWNER TO bm_queue_executor;
ALTER FUNCTION bm.schedule_scope_authorized(uuid, uuid, uuid, uuid, uuid, text[], text[], timestamptz, boolean, boolean)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.create_subject_temporary_coverage_grant(uuid, uuid, uuid, uuid, timestamptz, timestamptz, text[], text[], uuid, boolean, text, text)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.revoke_subject_temporary_coverage_grant(uuid, uuid, uuid, uuid, integer, text, text)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.evaluate_live_subject_fact_at(uuid, uuid, uuid, text, text[], timestamptz)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.evaluate_live_location_access_at(uuid, uuid, uuid, text, text[], timestamptz)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.evaluate_live_location_access(uuid, uuid, uuid, text, text[])
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.list_personal_schedule_page(uuid, date, timestamptz, uuid, integer)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.evaluate_work_coverage(uuid, uuid, timestamptz, timestamptz, text, text[])
  OWNER TO bm_queue_executor;

REVOKE ALL ON TABLE bm.personal_schedule_projection_versions
  FROM PUBLIC, bm_app, bm_worker;

REVOKE EXECUTE ON FUNCTION
  bm.coverage_fields_are_normalized(text[]),
  bm.protect_temporary_coverage_scope(),
  bm.bump_personal_schedule_projection(uuid, uuid),
  bm.bump_personal_schedule_from_assignment(),
  bm.bump_personal_schedule_from_responsibility(),
  bm.bump_personal_schedule_from_location(),
  bm.bump_personal_schedule_from_schedule(),
  bm.schedule_scope_authorized(uuid, uuid, uuid, uuid, uuid, text[], text[], timestamptz, boolean, boolean),
  bm.create_subject_temporary_coverage_grant(uuid, uuid, uuid, uuid, timestamptz, timestamptz, text[], text[], uuid, boolean, text, text),
  bm.revoke_subject_temporary_coverage_grant(uuid, uuid, uuid, uuid, integer, text, text),
  bm.evaluate_live_subject_fact_at(uuid, uuid, uuid, text, text[], timestamptz),
  bm.evaluate_live_location_access_at(uuid, uuid, uuid, text, text[], timestamptz),
  bm.evaluate_live_location_access(uuid, uuid, uuid, text, text[]),
  bm.list_personal_schedule_page(uuid, date, timestamptz, uuid, integer),
  bm.evaluate_work_coverage(uuid, uuid, timestamptz, timestamptz, text, text[])
  FROM PUBLIC, bm_worker;

GRANT EXECUTE ON FUNCTION
  bm.create_subject_temporary_coverage_grant(uuid, uuid, uuid, uuid, timestamptz, timestamptz, text[], text[], uuid, boolean, text, text),
  bm.revoke_subject_temporary_coverage_grant(uuid, uuid, uuid, uuid, integer, text, text),
  bm.evaluate_live_location_access(uuid, uuid, uuid, text, text[]),
  bm.list_personal_schedule_page(uuid, date, timestamptz, uuid, integer),
  bm.evaluate_work_coverage(uuid, uuid, timestamptz, timestamptz, text, text[])
  TO bm_app;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
