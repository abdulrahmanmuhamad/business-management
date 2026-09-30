-- V1 Operations administration UX. Migrations 001-055 remain immutable.
-- This capability exposes only the bounded member, assignment, and grant state
-- needed to administer one already-authorized location.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE FUNCTION bm.project_location_access_setup(
  requested_session_id uuid,
  requested_location_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  context record;
  can_view boolean := false;
  can_manage boolean := false;
  manager_operations boolean := false;
  manager_schedules boolean := false;
  members jsonb := '[]'::jsonb;
  assignments jsonb := '[]'::jsonb;
  grants jsonb := '[]'::jsonb;
  effective_permission_ids uuid[] := ARRAY[]::uuid[];
BEGIN
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id, NULL);
  IF NOT FOUND OR context.membership_id IS NULL OR context.support_grant_id IS NOT NULL THEN
    RETURN NULL;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM bm.locations AS location
     WHERE location.tenant_id = context.tenant_id
       AND location.id = requested_location_id
  ) THEN
    RETURN NULL;
  END IF;

  WITH RECURSIVE candidate AS (
    SELECT permission.*, membership.user_id,
           membership.role AS membership_role, membership.protected_primary
      FROM bm.permission_grants AS permission
      JOIN bm.tenant_memberships AS membership
        ON membership.tenant_id = permission.tenant_id
       AND membership.id = permission.membership_id
     WHERE permission.tenant_id = context.tenant_id
       AND membership.status = 'active'
       AND permission.revoked_at IS NULL
       AND permission.starts_at <= statement_timestamp()
       AND (permission.ends_at IS NULL OR statement_timestamp() < permission.ends_at)
  ), effective AS (
    SELECT permission.* FROM candidate AS permission
     WHERE permission.grant_source = 'role_template'
       AND (
         (permission.protected_primary AND permission.membership_role = 'primary_owner'
           AND permission.location_id IS NULL) OR
         (permission.membership_role = 'partner' AND permission.location_id IS NULL) OR
         (permission.membership_role = 'manager'
           AND permission.location_id = requested_location_id
           AND EXISTS (
             SELECT 1 FROM bm.employee_location_assignments AS assignment
              WHERE assignment.tenant_id = permission.tenant_id
                AND assignment.employee_membership_id = permission.membership_id
                AND assignment.location_id = requested_location_id
                AND assignment.location_role = 'manager'
                AND assignment.status = 'active'
                AND assignment.active_from <=
                    (statement_timestamp() AT TIME ZONE (
                      SELECT location.timezone FROM bm.locations AS location
                       WHERE location.tenant_id = context.tenant_id
                         AND location.id = requested_location_id
                    ))::date
                AND (assignment.active_until IS NULL OR assignment.active_until >=
                    (statement_timestamp() AT TIME ZONE (
                      SELECT location.timezone FROM bm.locations AS location
                       WHERE location.tenant_id = context.tenant_id
                         AND location.id = requested_location_id
                    ))::date)
           ))
       )
    UNION
    SELECT child.* FROM candidate AS child
      JOIN effective AS parent ON parent.membership_id = child.granted_by_membership_id
     WHERE child.grant_source = 'owner_delegation'
       AND parent.can_delegate
       AND parent.feature = child.feature
       AND (parent.location_id IS NOT DISTINCT FROM child.location_id OR
            (parent.location_id IS NULL AND parent.feature IN
              ('evidence','schedules','operations','sales_categories')
             AND child.location_id IS NOT NULL))
       AND child.actions <@ parent.actions
       AND ('*' = ANY(parent.fields) OR child.fields <@ parent.fields)
  )
  SELECT
    EXISTS (
      SELECT 1 FROM effective AS permission
       WHERE permission.membership_id = context.membership_id
         AND permission.user_id = context.actor_id
         AND permission.feature = 'location_assignments'
         AND (permission.location_id IS NULL OR permission.location_id = requested_location_id)
         AND ('view' = ANY(permission.actions) OR 'manage_assignments' = ANY(permission.actions))
    ),
    EXISTS (
      SELECT 1 FROM effective AS permission
       WHERE permission.membership_id = context.membership_id
         AND permission.user_id = context.actor_id
         AND permission.feature = 'location_assignments'
         AND (permission.location_id IS NULL OR permission.location_id = requested_location_id)
         AND 'manage_assignments' = ANY(permission.actions)
    ),
    EXISTS (
      SELECT 1 FROM effective AS permission
       WHERE permission.membership_id = context.membership_id
         AND permission.user_id = context.actor_id
         AND permission.feature = 'operations'
         AND permission.location_id = requested_location_id
         AND permission.can_delegate
         AND ARRAY['view','create','edit']::text[] <@ permission.actions
         AND ('*' = ANY(permission.fields) OR 'operations.*' = ANY(permission.fields))
    ),
    EXISTS (
      SELECT 1 FROM effective AS permission
       WHERE permission.membership_id = context.membership_id
         AND permission.user_id = context.actor_id
         AND permission.feature = 'schedules'
         AND permission.location_id = requested_location_id
         AND permission.can_delegate
         AND ARRAY['view','create','edit','cancel','approve']::text[] <@ permission.actions
         AND ('*' = ANY(permission.fields) OR ARRAY['schedule','operations.*']::text[] <@ permission.fields)
    )
    INTO can_view, can_manage, manager_operations, manager_schedules;

  IF context.membership_role = 'manager' THEN
    can_view := can_view AND manager_operations AND manager_schedules;
    can_manage := can_manage AND can_view;
  END IF;

  IF NOT can_view THEN
    RAISE EXCEPTION 'location access setup is not authorized' USING ERRCODE = '42501';
  END IF;

  WITH RECURSIVE candidate AS (
    SELECT permission.*, membership.role AS membership_role,
           membership.protected_primary
      FROM bm.permission_grants AS permission
      JOIN bm.tenant_memberships AS membership
        ON membership.tenant_id = permission.tenant_id
       AND membership.id = permission.membership_id
     WHERE membership.status = 'active'
       AND permission.revoked_at IS NULL
       AND permission.starts_at <= statement_timestamp()
       AND (permission.ends_at IS NULL OR statement_timestamp() < permission.ends_at)
  ), role_valid AS (
    SELECT permission.* FROM candidate AS permission
     WHERE permission.grant_source = 'role_template'
       AND (
         (permission.protected_primary AND permission.membership_role = 'primary_owner'
           AND permission.location_id IS NULL) OR
         (permission.membership_role = 'partner' AND permission.location_id IS NULL) OR
         EXISTS (
           SELECT 1 FROM bm.employee_location_assignments AS assignment
            WHERE assignment.tenant_id = permission.tenant_id
              AND assignment.employee_membership_id = permission.membership_id
              AND assignment.location_id = permission.location_id
              AND assignment.status = 'active'
              AND assignment.active_from <= CURRENT_DATE
              AND (assignment.active_until IS NULL OR assignment.active_until >= CURRENT_DATE)
              AND (
                (assignment.location_role = 'manager'
                  AND permission.membership_role = 'manager'
                  AND (
                    (permission.feature = 'about'
                      AND permission.actions <@ ARRAY['view']::text[]
                      AND NOT permission.can_delegate) OR
                    (permission.feature = 'location_assignments'
                      AND permission.actions <@ ARRAY['view','manage_assignments']::text[])
                  )) OR
                (assignment.location_role = 'employee'
                  AND permission.membership_role IN ('manager','employee')
                  AND permission.feature = 'about'
                  AND permission.actions <@ ARRAY['view']::text[]
                  AND permission.fields <@ ARRAY['name','location_type','timezone','currency']::text[]
                  AND NOT permission.can_delegate)
              )
         )
       )
  ), effective AS (
    SELECT * FROM role_valid
    UNION
    SELECT child.* FROM candidate AS child
      JOIN effective AS parent ON parent.membership_id = child.granted_by_membership_id
     WHERE child.grant_source = 'owner_delegation'
       AND parent.can_delegate
       AND parent.feature = child.feature
       AND (parent.location_id IS NOT DISTINCT FROM child.location_id OR
            (parent.location_id IS NULL AND parent.feature IN
              ('evidence','schedules','operations','sales_categories')
             AND child.location_id IS NOT NULL))
       AND child.actions <@ parent.actions
       AND ('*' = ANY(parent.fields) OR child.fields <@ parent.fields)
       AND (
         child.membership_role = 'partner' OR
         (child.membership_role = 'manager' AND child.feature = 'memberships'
           AND child.location_id IS NULL) OR
         (child.feature = 'sales_categories' AND child.location_id IS NULL
           AND child.membership_role = 'manager' AND EXISTS (
             SELECT 1 FROM bm.employee_location_assignments AS tenant_assignment
              WHERE tenant_assignment.tenant_id = child.tenant_id
                AND tenant_assignment.employee_membership_id = child.membership_id
                AND tenant_assignment.status = 'active'
                AND tenant_assignment.active_from <= CURRENT_DATE
                AND (tenant_assignment.active_until IS NULL
                  OR tenant_assignment.active_until >= CURRENT_DATE)
           )) OR
         EXISTS (
           SELECT 1 FROM bm.employee_location_assignments AS assignment
            WHERE assignment.tenant_id = child.tenant_id
              AND assignment.employee_membership_id = child.membership_id
              AND assignment.location_id = child.location_id
              AND assignment.status = 'active'
              AND assignment.active_from <= CURRENT_DATE
              AND (assignment.active_until IS NULL OR assignment.active_until >= CURRENT_DATE)
         )
       )
  )
  SELECT COALESCE(array_agg(effective.id), ARRAY[]::uuid[])
    INTO effective_permission_ids
    FROM effective;

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'id', membership.id,
    'label', identity.name,
    'role', membership.role,
    'status', membership.status,
    'version', membership.version
  ) ORDER BY lower(identity.name), membership.id), '[]'::jsonb)
    INTO members
    FROM bm.tenant_memberships AS membership
    JOIN bm_auth.users AS identity ON identity.id = membership.user_id
   WHERE membership.tenant_id = context.tenant_id
     AND membership.status = 'active'
     AND membership.role IN ('manager','employee');

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'id', assignment.id,
    'version', assignment.version,
    'membership_id', assignment.employee_membership_id,
    'member_label', identity.name,
    'location_id', assignment.location_id,
    'location_label', location.name,
    'role', assignment.location_role,
    'status', assignment.status,
    'active_from', to_char(assignment.active_from, 'YYYY-MM-DD'),
    'active_until', CASE WHEN assignment.active_until IS NULL THEN NULL
      ELSE to_char(assignment.active_until, 'YYYY-MM-DD') END
  ) ORDER BY lower(identity.name), assignment.id), '[]'::jsonb)
    INTO assignments
    FROM bm.employee_location_assignments AS assignment
    JOIN bm.tenant_memberships AS membership
      ON membership.tenant_id = assignment.tenant_id
     AND membership.id = assignment.employee_membership_id
    JOIN bm_auth.users AS identity ON identity.id = membership.user_id
    JOIN bm.locations AS location
      ON location.tenant_id = assignment.tenant_id
     AND location.id = assignment.location_id
   WHERE assignment.tenant_id = context.tenant_id
     AND assignment.location_id = requested_location_id;

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'id', permission.id,
    'version', permission.version,
    'membership_id', permission.membership_id,
    'member_label', identity.name,
    'location_id', permission.location_id,
    'feature', permission.feature,
    'actions', permission.actions,
    'fields', permission.fields,
    'can_delegate', permission.can_delegate,
    'starts_at', bm.operations_utc_text(permission.starts_at),
    'ends_at', CASE WHEN permission.ends_at IS NULL THEN NULL
      ELSE bm.operations_utc_text(permission.ends_at) END,
    'revoked_at', CASE WHEN permission.revoked_at IS NULL THEN NULL
      ELSE bm.operations_utc_text(permission.revoked_at) END,
    'effective', permission.id = ANY(effective_permission_ids),
    'assignment_default', permission.assignment_default,
    'grant_source', permission.grant_source
  ) ORDER BY lower(identity.name), permission.feature, permission.id), '[]'::jsonb)
    INTO grants
    FROM bm.permission_grants AS permission
    JOIN bm.tenant_memberships AS membership
      ON membership.tenant_id = permission.tenant_id
     AND membership.id = permission.membership_id
    JOIN bm_auth.users AS identity ON identity.id = membership.user_id
   WHERE permission.tenant_id = context.tenant_id
     AND permission.location_id = requested_location_id
     AND permission.feature IN ('operations','schedules');

  RETURN jsonb_build_object(
    'location_id', requested_location_id,
    'can_manage_assignments', can_manage,
    'members', members,
    'assignments', assignments,
    'grants', grants
  );
END
$$;

ALTER FUNCTION bm.project_location_access_setup(uuid, uuid) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.project_location_access_setup(uuid, uuid) FROM PUBLIC, bm_worker;
GRANT EXECUTE ON FUNCTION bm.project_location_access_setup(uuid, uuid) TO bm_app;

CREATE FUNCTION bm.list_location_shift_templates(
  requested_session_id uuid,
  requested_location_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  context record;
BEGIN
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id, NULL);
  IF NOT FOUND OR NOT bm.schedule_action_authorized(
    context.tenant_id, context.actor_id, context.membership_id,
    context.support_grant_id, requested_location_id, 'view', false
  ) THEN
    RETURN NULL;
  END IF;

  RETURN COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
      'locationShiftTemplateId', template.id,
      'version', template.version,
      'locationId', template.location_id,
      'name', template.name,
      'localStartTime', to_char(template.local_start_time, 'HH24:MI'),
      'localEndTime', to_char(template.local_end_time, 'HH24:MI'),
      'endDayOffset', template.end_day_offset,
      'graceBeforeSeconds', template.grace_before_seconds,
      'graceAfterSeconds', template.grace_after_seconds
    ) ORDER BY lower(template.name), template.created_at, template.id)
      FROM bm.location_shift_templates AS template
     WHERE template.tenant_id = context.tenant_id
       AND template.location_id = requested_location_id
  ), '[]'::jsonb);
END
$$;

ALTER FUNCTION bm.list_location_shift_templates(uuid, uuid) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.list_location_shift_templates(uuid, uuid) FROM PUBLIC, bm_worker;
GRANT EXECUTE ON FUNCTION bm.list_location_shift_templates(uuid, uuid) TO bm_app;
REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
