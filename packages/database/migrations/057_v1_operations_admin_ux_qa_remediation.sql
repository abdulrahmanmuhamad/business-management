-- V1 Operations administration UX independent-QA remediation.
-- Migrations 001-056 are immutable history. This forward migration replaces
-- only bounded projections and adds one atomic exact-location preset command.

DO $migration$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bm_queue_executor') THEN
    RAISE EXCEPTION '057 requires the reviewed bm_queue_executor role';
  END IF;
  IF pg_has_role('bm_app', 'bm_queue_executor', 'MEMBER') OR
     pg_has_role('bm_worker', 'bm_queue_executor', 'MEMBER') OR
     to_regprocedure('bm.project_location_access_setup(uuid,uuid)') IS NULL THEN
    RAISE EXCEPTION '057 requires the reviewed 056 boundary and isolated executor role';
  END IF;
END
$migration$;

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

ALTER TABLE bm.permission_grants
  ADD COLUMN operations_preset boolean NOT NULL DEFAULT false;

CREATE INDEX location_shift_templates_location_keyset_idx
  ON bm.location_shift_templates (tenant_id, location_id, id);
CREATE INDEX employee_location_assignments_location_keyset_idx
  ON bm.employee_location_assignments (tenant_id, location_id, id);
CREATE INDEX permission_grants_location_keyset_idx
  ON bm.permission_grants (tenant_id, location_id, id)
  WHERE location_id IS NOT NULL;
CREATE INDEX shift_assignments_published_schedule_keyset_idx
  ON bm.shift_assignments (tenant_id, location_id, schedule_version_id, id)
  WHERE state = 'published';

CREATE FUNCTION bm.resolve_location_access_setup(
  requested_session_id uuid,
  requested_location_id uuid
)
RETURNS TABLE (
  context_tenant_id uuid,
  context_actor_id uuid,
  context_membership_id uuid,
  context_membership_role text,
  can_manage_assignments boolean
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  context record;
  location_timezone text;
  can_view boolean := false;
  can_manage boolean := false;
  manager_operations boolean := false;
  manager_schedules boolean := false;
BEGIN
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id, NULL);
  IF NOT FOUND OR context.membership_id IS NULL OR context.support_grant_id IS NOT NULL THEN
    RAISE EXCEPTION 'location access setup is not authorized' USING ERRCODE = '42501';
  END IF;
  SELECT location.timezone INTO location_timezone
    FROM bm.locations AS location
   WHERE location.tenant_id = context.tenant_id
     AND location.id = requested_location_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'location access setup is not authorized' USING ERRCODE = '42501';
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
                    (statement_timestamp() AT TIME ZONE location_timezone)::date
                AND (assignment.active_until IS NULL OR assignment.active_until >=
                    (statement_timestamp() AT TIME ZONE location_timezone)::date)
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
         AND ('*' = ANY(permission.fields) OR
              ARRAY['schedule','operations.*']::text[] <@ permission.fields)
    )
    INTO can_view, can_manage, manager_operations, manager_schedules;

  IF context.membership_role = 'manager' THEN
    can_view := can_view AND manager_operations AND manager_schedules;
    can_manage := can_manage AND can_view;
  END IF;
  IF NOT can_view THEN
    RAISE EXCEPTION 'location access setup is not authorized' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY SELECT context.tenant_id, context.actor_id, context.membership_id,
    context.membership_role, can_manage;
END
$$;

CREATE FUNCTION bm.page_location_access_setup(
  requested_session_id uuid,
  requested_location_id uuid,
  requested_collection text,
  requested_after_id uuid,
  requested_limit integer
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  auth_context record;
  location_timezone text;
  items jsonb := '[]'::jsonb;
  has_more boolean := false;
BEGIN
  IF requested_collection NOT IN ('members','assignments','grants') OR
     requested_limit IS NULL OR requested_limit < 1 OR requested_limit > 100 THEN
    RAISE EXCEPTION 'invalid access setup page request' USING ERRCODE = 'BM422';
  END IF;
  SELECT * INTO auth_context
    FROM bm.resolve_location_access_setup(requested_session_id, requested_location_id);
  SELECT timezone INTO location_timezone FROM bm.locations
   WHERE tenant_id = auth_context.context_tenant_id AND id = requested_location_id;

  IF requested_collection = 'members' THEN
    WITH page AS (
      SELECT membership.id, identity.name AS label, membership.role,
             membership.status, membership.version
        FROM bm.tenant_memberships AS membership
        JOIN bm_auth.users AS identity ON identity.id = membership.user_id
       WHERE membership.tenant_id = auth_context.context_tenant_id
         AND membership.status = 'active'
         AND membership.role IN ('manager','employee')
         AND (requested_after_id IS NULL OR membership.id > requested_after_id)
          AND (auth_context.context_membership_role <> 'manager' OR (
            EXISTS (
              SELECT 1 FROM bm.employee_location_assignments AS assignment
               WHERE assignment.tenant_id = membership.tenant_id
                 AND assignment.employee_membership_id = membership.id
                 AND assignment.location_id = requested_location_id
            )
            AND NOT EXISTS (
              SELECT 1 FROM bm.employee_location_assignments AS other_assignment
               WHERE other_assignment.tenant_id = membership.tenant_id
                 AND other_assignment.employee_membership_id = membership.id
                 AND other_assignment.location_id <> requested_location_id
                 AND other_assignment.status = 'active'
                 AND other_assignment.active_from <=
                     (statement_timestamp() AT TIME ZONE location_timezone)::date
                 AND (other_assignment.active_until IS NULL OR other_assignment.active_until >=
                     (statement_timestamp() AT TIME ZONE location_timezone)::date)
            )
          ))
       ORDER BY membership.id
       LIMIT requested_limit + 1
    ), numbered AS (
      SELECT page.*, row_number() OVER (ORDER BY page.id) AS ordinal FROM page
    )
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
             'id', id, 'label', label, 'role', role,
             'status', status, 'version', version
           ) ORDER BY id) FILTER (WHERE ordinal <= requested_limit), '[]'::jsonb),
           count(*) > requested_limit
      INTO items, has_more FROM numbered;
  ELSIF requested_collection = 'assignments' THEN
    WITH page AS (
      SELECT assignment.id, assignment.version,
             assignment.employee_membership_id AS membership_id,
             identity.name AS member_label, assignment.location_id,
             location.name AS location_label, assignment.location_role AS role,
             assignment.status, assignment.active_from, assignment.active_until
        FROM bm.employee_location_assignments AS assignment
        JOIN bm.tenant_memberships AS membership
          ON membership.tenant_id = assignment.tenant_id
         AND membership.id = assignment.employee_membership_id
        JOIN bm_auth.users AS identity ON identity.id = membership.user_id
        JOIN bm.locations AS location
          ON location.tenant_id = assignment.tenant_id
         AND location.id = assignment.location_id
       WHERE assignment.tenant_id = auth_context.context_tenant_id
         AND assignment.location_id = requested_location_id
         AND (requested_after_id IS NULL OR assignment.id > requested_after_id)
          AND (auth_context.context_membership_role <> 'manager' OR (
            membership.status = 'active' AND NOT EXISTS (
              SELECT 1 FROM bm.employee_location_assignments AS other_assignment
               WHERE other_assignment.tenant_id = membership.tenant_id
                 AND other_assignment.employee_membership_id = membership.id
                 AND other_assignment.location_id <> requested_location_id
                 AND other_assignment.status = 'active'
                 AND other_assignment.active_from <=
                     (statement_timestamp() AT TIME ZONE location_timezone)::date
                 AND (other_assignment.active_until IS NULL OR other_assignment.active_until >=
                     (statement_timestamp() AT TIME ZONE location_timezone)::date)
            )
          ))
       ORDER BY assignment.id
       LIMIT requested_limit + 1
    ), numbered AS (
      SELECT page.*, row_number() OVER (ORDER BY page.id) AS ordinal FROM page
    )
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
             'id', id, 'version', version, 'membership_id', membership_id,
             'member_label', member_label, 'location_id', location_id,
             'location_label', location_label, 'role', role, 'status', status,
             'active_from', to_char(active_from, 'YYYY-MM-DD'),
             'active_until', CASE WHEN active_until IS NULL THEN NULL
               ELSE to_char(active_until, 'YYYY-MM-DD') END
           ) ORDER BY id) FILTER (WHERE ordinal <= requested_limit), '[]'::jsonb),
           count(*) > requested_limit
      INTO items, has_more FROM numbered;
  ELSE
    WITH RECURSIVE candidate AS (
      SELECT permission.*, membership.role AS membership_role,
             membership.protected_primary
        FROM bm.permission_grants AS permission
        JOIN bm.tenant_memberships AS membership
          ON membership.tenant_id = permission.tenant_id
         AND membership.id = permission.membership_id
       WHERE permission.tenant_id = auth_context.context_tenant_id
         AND membership.status = 'active'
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
                AND assignment.active_from <=
                    (statement_timestamp() AT TIME ZONE location_timezone)::date
                AND (assignment.active_until IS NULL OR assignment.active_until >=
                    (statement_timestamp() AT TIME ZONE location_timezone)::date)
           )
         )
    ), effective AS (
      SELECT * FROM role_valid
      UNION
      SELECT child.* FROM candidate AS child
        JOIN effective AS parent ON parent.membership_id = child.granted_by_membership_id
       WHERE child.grant_source = 'owner_delegation'
         AND parent.can_delegate AND parent.feature = child.feature
         AND (parent.location_id IS NOT DISTINCT FROM child.location_id OR
              (parent.location_id IS NULL AND parent.feature IN
                ('evidence','schedules','operations','sales_categories')
               AND child.location_id IS NOT NULL))
         AND child.actions <@ parent.actions
         AND ('*' = ANY(parent.fields) OR child.fields <@ parent.fields)
    ), effective_ids AS (
      SELECT DISTINCT id FROM effective
    ), page AS (
      SELECT permission.id, permission.version, permission.membership_id,
             identity.name AS member_label, permission.location_id,
             permission.feature, permission.actions, permission.fields,
             permission.can_delegate, permission.starts_at, permission.ends_at,
             permission.revoked_at, effective_ids.id IS NOT NULL AS effective,
             permission.assignment_default, permission.grant_source
        FROM bm.permission_grants AS permission
        JOIN bm.tenant_memberships AS membership
          ON membership.tenant_id = permission.tenant_id
         AND membership.id = permission.membership_id
        JOIN bm_auth.users AS identity ON identity.id = membership.user_id
        LEFT JOIN effective_ids ON effective_ids.id = permission.id
       WHERE permission.tenant_id = auth_context.context_tenant_id
         AND permission.location_id = requested_location_id
         AND permission.feature IN ('operations','schedules')
         AND (requested_after_id IS NULL OR permission.id > requested_after_id)
         AND (auth_context.context_membership_role <> 'manager' OR EXISTS (
           SELECT 1 FROM bm.employee_location_assignments AS assignment
            WHERE assignment.tenant_id = permission.tenant_id
              AND assignment.employee_membership_id = permission.membership_id
              AND assignment.location_id = requested_location_id
              AND assignment.status = 'active'
              AND assignment.active_from <=
                  (statement_timestamp() AT TIME ZONE location_timezone)::date
              AND (assignment.active_until IS NULL OR assignment.active_until >=
                  (statement_timestamp() AT TIME ZONE location_timezone)::date)
         ))
       ORDER BY permission.id
       LIMIT requested_limit + 1
    ), numbered AS (
      SELECT page.*, row_number() OVER (ORDER BY page.id) AS ordinal FROM page
    )
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
             'id', id, 'version', version, 'membership_id', membership_id,
             'member_label', member_label, 'location_id', location_id,
             'feature', feature, 'actions', actions, 'fields', fields,
             'can_delegate', can_delegate,
             'starts_at', bm.operations_utc_text(starts_at),
             'ends_at', CASE WHEN ends_at IS NULL THEN NULL
               ELSE bm.operations_utc_text(ends_at) END,
             'revoked_at', CASE WHEN revoked_at IS NULL THEN NULL
               ELSE bm.operations_utc_text(revoked_at) END,
             'effective', effective, 'assignment_default', assignment_default,
             'grant_source', grant_source
           ) ORDER BY id) FILTER (WHERE ordinal <= requested_limit), '[]'::jsonb),
           count(*) > requested_limit
      INTO items, has_more FROM numbered;
  END IF;

  RETURN jsonb_build_object(
    'locationId', requested_location_id,
    'collection', requested_collection,
    'canManageAssignments', auth_context.can_manage_assignments,
    'items', items,
    'hasMore', has_more
  );
END
$$;

CREATE OR REPLACE FUNCTION bm.project_location_access_setup(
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
  member_page jsonb;
  assignment_page jsonb;
  grant_page jsonb;
BEGIN
  member_page := bm.page_location_access_setup(
    requested_session_id, requested_location_id, 'members', NULL, 100
  );
  assignment_page := bm.page_location_access_setup(
    requested_session_id, requested_location_id, 'assignments', NULL, 100
  );
  grant_page := bm.page_location_access_setup(
    requested_session_id, requested_location_id, 'grants', NULL, 100
  );
  RETURN jsonb_build_object(
    'location_id', requested_location_id,
    'can_manage_assignments', COALESCE((member_page->>'canManageAssignments')::boolean, false),
    'members', member_page->'items',
    'assignments', assignment_page->'items',
    'grants', grant_page->'items'
  );
END
$$;

CREATE FUNCTION bm.page_location_shift_templates(
  requested_session_id uuid,
  requested_location_id uuid,
  requested_after_id uuid,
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
  items jsonb;
  has_more boolean;
BEGIN
  IF requested_limit IS NULL OR requested_limit < 1 OR requested_limit > 100 THEN
    RAISE EXCEPTION 'invalid shift template page request' USING ERRCODE = 'BM422';
  END IF;
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id, NULL);
  IF NOT FOUND OR NOT bm.schedule_action_authorized(
    context.tenant_id, context.actor_id, context.membership_id,
    context.support_grant_id, requested_location_id, 'view', false
  ) THEN
    RETURN NULL;
  END IF;

  WITH page AS (
    SELECT template.*
      FROM bm.location_shift_templates AS template
     WHERE template.tenant_id = context.tenant_id
       AND template.location_id = requested_location_id
       AND (requested_after_id IS NULL OR template.id > requested_after_id)
     ORDER BY template.id
     LIMIT requested_limit + 1
  ), numbered AS (
    SELECT page.*, row_number() OVER (ORDER BY page.id) AS ordinal FROM page
  )
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'locationShiftTemplateId', id, 'version', version,
           'locationId', location_id, 'name', name,
           'localStartTime', to_char(local_start_time, 'HH24:MI'),
           'localEndTime', to_char(local_end_time, 'HH24:MI'),
           'endDayOffset', end_day_offset,
           'graceBeforeSeconds', grace_before_seconds,
           'graceAfterSeconds', grace_after_seconds
         ) ORDER BY id) FILTER (WHERE ordinal <= requested_limit), '[]'::jsonb),
         count(*) > requested_limit
    INTO items, has_more FROM numbered;
  RETURN jsonb_build_object('items', items, 'hasMore', has_more);
END
$$;

CREATE OR REPLACE FUNCTION bm.list_location_shift_templates(
  requested_session_id uuid,
  requested_location_id uuid
)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT page->'items'
    FROM (SELECT bm.page_location_shift_templates(
      requested_session_id, requested_location_id, NULL, 100
    ) AS page) AS bounded
$$;

CREATE FUNCTION bm.page_current_published_schedule_assignments(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_location_id uuid,
  expected_schedule_id uuid,
  expected_schedule_version integer,
  requested_after_id uuid,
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
  location_row bm.locations%ROWTYPE;
  schedule_row bm.schedule_versions%ROWTYPE;
  draft_row bm.schedule_draft_intents%ROWTYPE;
  has_draft boolean := false;
  items jsonb := '[]'::jsonb;
  has_more boolean := false;
BEGIN
  IF requested_limit IS NULL OR requested_limit < 1 OR requested_limit > 100 OR
     ((expected_schedule_id IS NULL) <> (expected_schedule_version IS NULL)) OR
     (requested_after_id IS NOT NULL AND expected_schedule_id IS NULL) THEN
    RAISE EXCEPTION 'invalid published assignment page request' USING ERRCODE = 'BM422';
  END IF;
  SELECT * INTO context
    FROM bm.resolve_schedule_session(requested_session_id, requested_support_grant_id);
  IF NOT FOUND OR
     (context.support_grant_id IS NULL AND
      (context.membership_role IS NULL OR
       context.membership_role NOT IN ('primary_owner','partner','manager'))) THEN
    RETURN NULL;
  END IF;
  SELECT * INTO location_row FROM bm.locations
   WHERE tenant_id = context.tenant_id AND id = requested_location_id;
  IF NOT FOUND OR NOT bm.schedule_action_authorized(
    context.tenant_id, context.actor_id, context.membership_id,
    context.support_grant_id, requested_location_id, 'view', false
  ) THEN RETURN NULL; END IF;

  SELECT * INTO schedule_row FROM bm.schedule_versions
   WHERE tenant_id = context.tenant_id
     AND location_id = requested_location_id
     AND status = 'published';
  IF NOT FOUND THEN
    IF expected_schedule_id IS NOT NULL THEN
      RAISE EXCEPTION 'published assignment snapshot changed'
        USING ERRCODE = 'BM409', CONSTRAINT = 'schedule_pagination_snapshot_conflict';
    END IF;
    RETURN jsonb_build_object(
      'locationId', location_row.id, 'locationLabel', location_row.name,
      'timezone', location_row.timezone, 'currentScheduleVersionId', NULL,
      'currentScheduleVersion', NULL, 'scheduleStatus', NULL,
      'fromDate', NULL, 'throughDate', NULL,
      'items', jsonb_build_array(), 'hasMore', false
    );
  END IF;
  IF expected_schedule_id IS NOT NULL AND
     (schedule_row.id <> expected_schedule_id OR schedule_row.version <> expected_schedule_version) THEN
    RAISE EXCEPTION 'published assignment snapshot changed'
      USING ERRCODE = 'BM409', CONSTRAINT = 'schedule_pagination_snapshot_conflict';
  END IF;
  SELECT * INTO draft_row FROM bm.schedule_draft_intents
   WHERE tenant_id = schedule_row.tenant_id
     AND location_id = schedule_row.location_id
     AND schedule_version_id = schedule_row.id;
  has_draft := FOUND;

  WITH page AS (
    SELECT assignment.*, employee_location.employee_membership_id
      FROM bm.shift_assignments AS assignment
      JOIN bm.employee_location_assignments AS employee_location
        ON employee_location.tenant_id = assignment.tenant_id
       AND employee_location.location_id = assignment.location_id
       AND employee_location.id = assignment.employee_location_assignment_id
     WHERE assignment.tenant_id = schedule_row.tenant_id
       AND assignment.location_id = schedule_row.location_id
       AND assignment.schedule_version_id = schedule_row.id
       AND assignment.state = 'published'
       AND (requested_after_id IS NULL OR assignment.id > requested_after_id)
     ORDER BY assignment.id
     LIMIT requested_limit + 1
  ), numbered AS (
    SELECT page.*, row_number() OVER (ORDER BY page.id) AS ordinal FROM page
  )
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'assignmentId', id, 'version', version,
           'scheduleVersionId', schedule_version_id,
           'subjectMembershipId', employee_membership_id,
           'locationId', location_id, 'locationLabel', location_row.name,
           'timezone', timezone_snapshot, 'localDate', local_assignment_date,
           'localStartAt', local_start_at, 'localEndAt', local_end_at,
           'resolvedStartAt', bm.operations_utc_text(resolved_start_at),
           'resolvedEndAt', bm.operations_utc_text(resolved_end_at),
           'graceBeforeSeconds', grace_before_seconds,
           'graceAfterSeconds', grace_after_seconds,
           'responsibilities', COALESCE((
             SELECT jsonb_agg(item.responsibility ORDER BY item.responsibility)
               FROM bm.shift_assignment_responsibilities AS item
              WHERE item.tenant_id = numbered.tenant_id
                AND item.shift_assignment_id = numbered.id
           ), '[]'::jsonb),
           'state', state
         ) ORDER BY id) FILTER (WHERE ordinal <= requested_limit), '[]'::jsonb),
         count(*) > requested_limit
    INTO items, has_more FROM numbered;

  RETURN jsonb_build_object(
    'locationId', location_row.id, 'locationLabel', location_row.name,
    'timezone', location_row.timezone,
    'currentScheduleVersionId', schedule_row.id,
    'currentScheduleVersion', schedule_row.version,
    'scheduleStatus', schedule_row.status,
    'fromDate', CASE WHEN has_draft THEN draft_row.from_date ELSE NULL END,
    'throughDate', CASE WHEN has_draft THEN draft_row.through_date ELSE NULL END,
    'items', items, 'hasMore', has_more
  );
END
$$;

CREATE FUNCTION bm.apply_location_operations_preset(
  requested_session_id uuid,
  requested_location_id uuid,
  requested_membership_id uuid,
  requested_kind text,
  requested_include_cancel boolean,
  expected_assignment_version integer,
  command_key text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  auth_context record;
  assignment_row record;
  target_row record;
  command_state record;
  operations_actions text[];
  schedules_actions text[];
  schedules_fields text[];
  preset_can_delegate boolean;
  operations_grant_id uuid;
  schedules_grant_id uuid;
  inserted_ids uuid[] := ARRAY[]::uuid[];
  event_id uuid := gen_random_uuid();
  result jsonb;
BEGIN
  IF requested_kind NOT IN ('employee','manager') OR requested_include_cancel IS NULL OR
     expected_assignment_version IS NULL OR expected_assignment_version < 1 THEN
    RAISE EXCEPTION 'invalid Operations preset request' USING ERRCODE = 'BM422';
  END IF;
  SELECT * INTO auth_context
    FROM bm.resolve_location_access_setup(requested_session_id, requested_location_id);
  IF auth_context.context_membership_role = 'manager' AND requested_kind <> 'employee' THEN
    RAISE EXCEPTION 'location Operations preset is not authorized' USING ERRCODE = '42501';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(
    auth_context.context_tenant_id::text || ':' || requested_location_id::text || ':' ||
    requested_membership_id::text, 57057
  ));
  SELECT assignment.id, assignment.version, assignment.status,
         assignment.location_role, assignment.active_from, assignment.active_until
    INTO assignment_row
    FROM bm.employee_location_assignments AS assignment
   WHERE assignment.tenant_id = auth_context.context_tenant_id
     AND assignment.location_id = requested_location_id
     AND assignment.employee_membership_id = requested_membership_id
   ORDER BY assignment.active_from DESC, assignment.id DESC
   LIMIT 1
   FOR UPDATE;
  SELECT membership.role, membership.status, membership.protected_primary
    INTO target_row
    FROM bm.tenant_memberships AS membership
   WHERE membership.tenant_id = auth_context.context_tenant_id
     AND membership.id = requested_membership_id
   FOR SHARE;
  IF NOT FOUND OR assignment_row.id IS NULL OR target_row.protected_primary OR
     target_row.status <> 'active' OR target_row.role <> requested_kind OR
     assignment_row.status <> 'active' OR assignment_row.location_role <> requested_kind OR
     assignment_row.active_from >
       (statement_timestamp() AT TIME ZONE (
         SELECT timezone FROM bm.locations
          WHERE tenant_id = auth_context.context_tenant_id AND id = requested_location_id
       ))::date OR
     (assignment_row.active_until IS NOT NULL AND assignment_row.active_until <
       (statement_timestamp() AT TIME ZONE (
         SELECT timezone FROM bm.locations
          WHERE tenant_id = auth_context.context_tenant_id AND id = requested_location_id
       ))::date) THEN
    RAISE EXCEPTION 'active exact-location target assignment is required' USING ERRCODE = 'BM422';
  END IF;

  operations_actions := ARRAY['view','create','edit']::text[] ||
    CASE WHEN requested_include_cancel THEN ARRAY['cancel']::text[] ELSE ARRAY[]::text[] END;
  schedules_actions := ARRAY['view','create','edit','cancel']::text[] ||
    CASE WHEN requested_kind = 'manager' THEN ARRAY['approve']::text[] ELSE ARRAY[]::text[] END;
  schedules_fields := CASE WHEN requested_kind = 'manager'
    THEN ARRAY['schedule','operations.*']::text[] ELSE ARRAY['operations.*']::text[] END;
  preset_can_delegate := requested_kind = 'manager';

  SELECT * INTO command_state FROM bm.reserve_operations_command(
    auth_context.context_tenant_id, auth_context.context_actor_id,
    'access.location_operations_preset.apply', command_key,
    jsonb_build_object(
      'locationId', requested_location_id, 'membershipId', requested_membership_id,
      'kind', requested_kind, 'includeCancel', requested_include_cancel,
      'expectedAssignmentVersion', expected_assignment_version
    )
  );
  IF command_state.replayed THEN RETURN command_state.stored_response; END IF;
  IF assignment_row.version <> expected_assignment_version THEN
    RAISE EXCEPTION 'stale target assignment version'
      USING ERRCODE = 'BM409', CONSTRAINT = 'operations_preset_state_conflict';
  END IF;

  UPDATE bm.permission_grants AS permission
     SET revoked_at = transaction_timestamp(), version = permission.version + 1
   WHERE permission.tenant_id = auth_context.context_tenant_id
     AND permission.membership_id = requested_membership_id
     AND permission.location_id = requested_location_id
     AND permission.operations_preset
     AND permission.revoked_at IS NULL
     AND (
       (permission.feature = 'operations' AND (
         permission.actions <> operations_actions OR
         permission.fields <> ARRAY['operations.*']::text[] OR
         permission.can_delegate <> preset_can_delegate
       )) OR
       (permission.feature = 'schedules' AND (
         permission.actions <> schedules_actions OR
         permission.fields <> schedules_fields OR
         permission.can_delegate <> preset_can_delegate
       ))
     );

  SELECT permission.id INTO operations_grant_id
    FROM bm.permission_grants AS permission
   WHERE permission.tenant_id = auth_context.context_tenant_id
     AND permission.membership_id = requested_membership_id
     AND permission.location_id = requested_location_id
     AND permission.feature = 'operations'
     AND permission.operations_preset
     AND permission.actions = operations_actions
     AND permission.fields = ARRAY['operations.*']::text[]
     AND permission.can_delegate = preset_can_delegate
     AND permission.revoked_at IS NULL
     AND permission.starts_at <= statement_timestamp()
     AND (permission.ends_at IS NULL OR statement_timestamp() < permission.ends_at)
   ORDER BY permission.id LIMIT 1;
  IF operations_grant_id IS NULL THEN
    operations_grant_id := gen_random_uuid();
    INSERT INTO bm.permission_grants
      (tenant_id,id,membership_id,location_id,feature,actions,fields,can_delegate,
       granted_by_membership_id,grant_source,operations_preset)
    VALUES
      (auth_context.context_tenant_id,operations_grant_id,requested_membership_id,
       requested_location_id,'operations',operations_actions,ARRAY['operations.*']::text[],
       preset_can_delegate,auth_context.context_membership_id,'owner_delegation',true);
    inserted_ids := array_append(inserted_ids, operations_grant_id);
  END IF;

  SELECT permission.id INTO schedules_grant_id
    FROM bm.permission_grants AS permission
   WHERE permission.tenant_id = auth_context.context_tenant_id
     AND permission.membership_id = requested_membership_id
     AND permission.location_id = requested_location_id
     AND permission.feature = 'schedules'
     AND permission.operations_preset
     AND permission.actions = schedules_actions
     AND permission.fields = schedules_fields
     AND permission.can_delegate = preset_can_delegate
     AND permission.revoked_at IS NULL
     AND permission.starts_at <= statement_timestamp()
     AND (permission.ends_at IS NULL OR statement_timestamp() < permission.ends_at)
   ORDER BY permission.id LIMIT 1;
  IF schedules_grant_id IS NULL THEN
    schedules_grant_id := gen_random_uuid();
    INSERT INTO bm.permission_grants
      (tenant_id,id,membership_id,location_id,feature,actions,fields,can_delegate,
       granted_by_membership_id,grant_source,operations_preset)
    VALUES
      (auth_context.context_tenant_id,schedules_grant_id,requested_membership_id,
       requested_location_id,'schedules',schedules_actions,schedules_fields,
       preset_can_delegate,auth_context.context_membership_id,'owner_delegation',true);
    inserted_ids := array_append(inserted_ids, schedules_grant_id);
  END IF;

  IF cardinality(inserted_ids) > 0 THEN
    INSERT INTO bm.audit_events
      (tenant_id,id,location_id,actor_id,action,record_type,record_id,record_version,details)
    VALUES
      (auth_context.context_tenant_id,gen_random_uuid(),requested_location_id,
       auth_context.context_actor_id,'permission.operations_preset.applied','access',
       requested_membership_id,assignment_row.version,
       jsonb_build_object('actor_kind','user','preset_kind',requested_kind,
         'include_cancel',requested_include_cancel,'grant_ids',to_jsonb(inserted_ids)));
    INSERT INTO bm.outbox_events
      (tenant_id,id,location_id,aggregate_type,aggregate_id,aggregate_version,
       event_type,schema_version,payload)
    VALUES
      (auth_context.context_tenant_id,event_id,requested_location_id,'access',event_id,1,
       'access.changed.v1',1,jsonb_build_object(
         'record_id',requested_membership_id,'record_kind','access',
         'previous_version',NULL,'new_version',assignment_row.version,
         'affected_periods',jsonb_build_array(),'change','created'));
  END IF;

  result := jsonb_build_object(
    'locationId', requested_location_id, 'membershipId', requested_membership_id,
    'assignmentId', assignment_row.id, 'assignmentVersion', assignment_row.version,
    'kind', requested_kind, 'includeCancel', requested_include_cancel,
    'operationsGrantId', operations_grant_id, 'schedulesGrantId', schedules_grant_id,
    'createdGrantIds', to_jsonb(inserted_ids)
  );
  PERFORM bm.complete_operations_command(
    auth_context.context_tenant_id, auth_context.context_actor_id,
    'access.location_operations_preset.apply', command_key, result
  );
  RETURN result;
END
$$;

ALTER FUNCTION bm.resolve_location_access_setup(uuid,uuid) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.page_location_access_setup(uuid,uuid,text,uuid,integer) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.project_location_access_setup(uuid,uuid) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.page_location_shift_templates(uuid,uuid,uuid,integer) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.list_location_shift_templates(uuid,uuid) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.page_current_published_schedule_assignments(uuid,uuid,uuid,uuid,integer,uuid,integer)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.apply_location_operations_preset(uuid,uuid,uuid,text,boolean,integer,text)
  OWNER TO bm_queue_executor;

REVOKE ALL ON FUNCTION bm.resolve_location_access_setup(uuid,uuid) FROM PUBLIC,bm_app,bm_worker;
REVOKE ALL ON FUNCTION bm.page_location_access_setup(uuid,uuid,text,uuid,integer) FROM PUBLIC,bm_worker;
REVOKE ALL ON FUNCTION bm.project_location_access_setup(uuid,uuid) FROM PUBLIC,bm_worker;
REVOKE ALL ON FUNCTION bm.page_location_shift_templates(uuid,uuid,uuid,integer) FROM PUBLIC,bm_worker;
REVOKE ALL ON FUNCTION bm.list_location_shift_templates(uuid,uuid) FROM PUBLIC,bm_worker;
REVOKE ALL ON FUNCTION bm.page_current_published_schedule_assignments(uuid,uuid,uuid,uuid,integer,uuid,integer)
  FROM PUBLIC,bm_worker;
REVOKE ALL ON FUNCTION bm.apply_location_operations_preset(uuid,uuid,uuid,text,boolean,integer,text)
  FROM PUBLIC,bm_worker;

GRANT EXECUTE ON FUNCTION bm.page_location_access_setup(uuid,uuid,text,uuid,integer) TO bm_app;
GRANT EXECUTE ON FUNCTION bm.project_location_access_setup(uuid,uuid) TO bm_app;
GRANT EXECUTE ON FUNCTION bm.page_location_shift_templates(uuid,uuid,uuid,integer) TO bm_app;
GRANT EXECUTE ON FUNCTION bm.list_location_shift_templates(uuid,uuid) TO bm_app;
GRANT EXECUTE ON FUNCTION bm.page_current_published_schedule_assignments(uuid,uuid,uuid,uuid,integer,uuid,integer)
  TO bm_app;
GRANT EXECUTE ON FUNCTION bm.apply_location_operations_preset(uuid,uuid,uuid,text,boolean,integer,text)
  TO bm_app;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
