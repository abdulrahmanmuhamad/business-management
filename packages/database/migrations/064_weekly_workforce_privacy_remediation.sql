-- P1-GAP-03 R1: explicit weekly-safe projections and complete data-version fence.
-- 001-063 remain immutable. The real migration runner supplies the transaction.
-- No business-row backfill, new event, or runtime table privilege.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

-- Natural representative plans showed historical-start scans for a recent week.
-- End-first bounds exclude the unrelated completed history before projection.
CREATE INDEX shift_assignments_weekly_end_idx
  ON bm.shift_assignments (tenant_id, location_id, resolved_end_at, resolved_start_at, id)
  WHERE state = 'published';
CREATE INDEX time_log_revisions_weekly_end_idx
  ON bm.time_log_revisions (tenant_id, location_id, ends_at, starts_at, time_log_id);
CREATE INDEX unscheduled_work_revisions_weekly_end_idx
  ON bm.unscheduled_work_revisions (tenant_id, location_id, ends_at, starts_at, unscheduled_work_id);

CREATE OR REPLACE FUNCTION bm.weekly_workforce_rows(
  context_tenant_id uuid,
  context_location_id uuid,
  context_membership_id uuid,
  subject_self boolean,
  requested_employee_location_id uuid,
  week_start_at timestamptz,
  week_end_at timestamptz,
  classification_as_of timestamptz,
  can_edit_time boolean,
  can_edit_unscheduled boolean,
  can_cancel_unscheduled boolean,
  can_approve_unscheduled boolean,
  has_late_correction_authority boolean
)
RETURNS TABLE (
  sort_at timestamptz,
  sort_kind smallint,
  row_id uuid,
  statuses text[],
  planned_seconds numeric,
  recorded_gross_seconds numeric,
  break_seconds numeric,
  recorded_net_seconds numeric,
  item jsonb
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  WITH effective_plans AS MATERIALIZED (
    SELECT assignment.id,
           assignment.employee_location_assignment_id AS employee_location_id,
           employee_location.employee_membership_id AS subject_membership_id,
           CASE WHEN subject_self THEN 'You' ELSE identity.name END AS employee_label,
           employee_location.status AS employee_status,
           assignment.schedule_version_id,
           assignment.local_assignment_date,
           assignment.local_start_at,
           assignment.local_end_at,
           assignment.resolved_start_at,
           assignment.resolved_end_at,
           assignment.timezone_snapshot,
           EXTRACT(EPOCH FROM
             LEAST(assignment.resolved_end_at, week_end_at) -
             GREATEST(assignment.resolved_start_at, week_start_at)
           )::numeric AS clipped_planned_seconds
      FROM bm.shift_assignments AS assignment
      JOIN bm.schedule_versions AS schedule
        ON schedule.tenant_id = assignment.tenant_id
       AND schedule.location_id = assignment.location_id
       AND schedule.id = assignment.schedule_version_id
       AND schedule.status = 'published'
      JOIN bm.employee_location_assignments AS employee_location
        ON employee_location.tenant_id = assignment.tenant_id
       AND employee_location.location_id = assignment.location_id
       AND employee_location.id = assignment.employee_location_assignment_id
      JOIN bm.tenant_memberships AS membership
        ON membership.tenant_id = employee_location.tenant_id
       AND membership.id = employee_location.employee_membership_id
      JOIN bm_auth.users AS identity ON identity.id = membership.user_id
     WHERE assignment.tenant_id = context_tenant_id
       AND assignment.location_id = context_location_id
       AND assignment.state = 'published'
       AND assignment.resolved_start_at < week_end_at
       AND week_start_at < assignment.resolved_end_at
       AND (NOT subject_self OR employee_location.employee_membership_id = context_membership_id)
       AND (requested_employee_location_id IS NULL OR
            assignment.employee_location_assignment_id = requested_employee_location_id)
  ), current_logs AS MATERIALIZED (
    SELECT log.id,
           log.current_version,
           log.current_revision_id,
           log.employee_location_assignment_id AS employee_location_id,
           log.subject_membership_id,
           CASE WHEN subject_self THEN 'You' ELSE identity.name END AS employee_label,
           employee_location.status AS employee_status,
           log.authorization_basis,
           log.editable_until,
           log.original_author_id,
           revision.shift_assignment_id,
           revision.planned_start,
           revision.planned_end,
           revision.starts_at,
           revision.ends_at,
           revision.flags AS stored_flags,
           EXTRACT(EPOCH FROM
             LEAST(revision.ends_at, week_end_at) -
             GREATEST(revision.starts_at, week_start_at)
           )::numeric AS clipped_gross_seconds,
           COALESCE((
             SELECT SUM(EXTRACT(EPOCH FROM
               LEAST(work_break.ends_at, week_end_at) -
               GREATEST(work_break.starts_at, week_start_at)
             ))::numeric
               FROM bm.time_log_breaks AS work_break
              WHERE work_break.tenant_id = revision.tenant_id
                AND work_break.time_log_revision_id = revision.id
                AND work_break.starts_at < week_end_at
                AND week_start_at < work_break.ends_at
           ), 0::numeric) AS clipped_break_seconds,
           jsonb_build_object(
             'id', log.id, 'version', log.current_version,
             'shift_assignment_id', revision.shift_assignment_id,
             'unscheduled_work_id', log.unscheduled_work_id,
             'authorization_basis', log.authorization_basis,
             'starts_at', bm.operations_utc_text(revision.starts_at),
             'ends_at', bm.operations_utc_text(revision.ends_at),
             'worked_seconds', revision.worked_seconds::text,
             'flags', to_jsonb(revision.flags)
           ) AS projection,
           can_edit_time AND
             (has_late_correction_authority OR classification_as_of < log.editable_until) AND
             (NOT subject_self OR (
               log.subject_membership_id = context_membership_id AND
               log.original_author_kind = 'tenant_membership' AND
               log.original_author_id = context_membership_id
             )) AS can_correct
      FROM bm.time_logs AS log
      JOIN bm.time_log_revisions AS revision
        ON revision.tenant_id = log.tenant_id
       AND revision.id = log.current_revision_id
       AND revision.state = 'active'
      JOIN bm.employee_location_assignments AS employee_location
        ON employee_location.tenant_id = log.tenant_id
       AND employee_location.location_id = log.location_id
       AND employee_location.id = log.employee_location_assignment_id
      JOIN bm.tenant_memberships AS membership
        ON membership.tenant_id = employee_location.tenant_id
       AND membership.id = employee_location.employee_membership_id
      JOIN bm_auth.users AS identity ON identity.id = membership.user_id
     WHERE log.tenant_id = context_tenant_id
       AND log.location_id = context_location_id
       AND log.current_state = 'active'
       AND (log.unscheduled_work_id IS NULL OR EXISTS (
         SELECT 1 FROM bm.unscheduled_work AS exception
          WHERE exception.tenant_id = log.tenant_id AND exception.location_id = log.location_id
            AND exception.id = log.unscheduled_work_id AND exception.current_state = 'approved'
            AND exception.approved_time_log_id = log.id
       ))
       AND revision.starts_at < week_end_at
       AND week_start_at < revision.ends_at
       AND (NOT subject_self OR log.subject_membership_id = context_membership_id)
       AND (requested_employee_location_id IS NULL OR
            log.employee_location_assignment_id = requested_employee_location_id)
  ), plan_data AS MATERIALIZED (
    SELECT plan.*,
           matched.count AS log_count,
           matched.first_start,
           matched.last_end,
           matched.gross_seconds,
           matched.break_seconds,
           matched.net_seconds,
           matched.records,
           ARRAY_REMOVE(ARRAY[
             CASE WHEN classification_as_of < plan.resolved_start_at THEN 'upcoming' END,
             CASE WHEN plan.resolved_start_at <= classification_as_of AND
                            classification_as_of < plan.resolved_end_at THEN 'in_progress' END,
             CASE WHEN plan.resolved_end_at <= classification_as_of AND matched.count = 0
                       THEN 'no_submitted_log' END,
             CASE WHEN matched.count > 0 THEN 'recorded' END,
             CASE WHEN matched.first_start > plan.resolved_start_at THEN 'late_start' END,
             CASE WHEN matched.first_start < plan.resolved_start_at OR
                            matched.last_end > plan.resolved_end_at THEN 'extra_recorded_time' END
           ]::text[], NULL) AS row_statuses
      FROM effective_plans AS plan
      LEFT JOIN LATERAL (
        SELECT count(log.id)::integer AS count,
               min(log.starts_at) AS first_start,
               max(log.ends_at) AS last_end,
               COALESCE(sum(log.clipped_gross_seconds), 0::numeric) AS gross_seconds,
               COALESCE(sum(log.clipped_break_seconds), 0::numeric) AS break_seconds,
               COALESCE(sum(log.clipped_gross_seconds - log.clipped_break_seconds), 0::numeric) AS net_seconds,
               COALESCE(jsonb_agg(
                 log.projection || jsonb_build_object(
                   'capabilities', jsonb_build_object(
                     'view', true,
                     'correct', log.can_correct
                   )
                 ) ORDER BY log.starts_at, log.id
               ), '[]'::jsonb) AS records
          FROM current_logs AS log
         WHERE log.shift_assignment_id = plan.id
      ) AS matched ON true
  ), plan_rows AS (
    SELECT plan.resolved_start_at AS sort_at,
           1::smallint AS sort_kind,
           plan.id AS row_id,
           plan.row_statuses AS statuses,
           plan.clipped_planned_seconds AS planned_seconds,
           plan.gross_seconds AS recorded_gross_seconds,
           plan.break_seconds,
           plan.net_seconds AS recorded_net_seconds,
           jsonb_build_object(
             'row_id', plan.id,
             'kind', 'planned',
             'employee_location_id', plan.employee_location_id,
             'subject_membership_id', plan.subject_membership_id,
             'employee_label', plan.employee_label,
             'employee_status', plan.employee_status,
             'statuses', to_jsonb(plan.row_statuses),
             'planned', jsonb_build_object(
               'assignment_id', plan.id,
               'schedule_version_id', plan.schedule_version_id,
               'local_date', to_char(plan.local_assignment_date, 'YYYY-MM-DD'),
               'local_start_at', to_char(plan.local_start_at, 'YYYY-MM-DD"T"HH24:MI:SS'),
               'local_end_at', to_char(plan.local_end_at, 'YYYY-MM-DD"T"HH24:MI:SS'),
               'starts_at', bm.operations_utc_text(plan.resolved_start_at),
               'ends_at', bm.operations_utc_text(plan.resolved_end_at),
               'timezone', plan.timezone_snapshot,
               'duration_seconds', plan.clipped_planned_seconds::text,
               'context', 'current_effective_plan'
             ),
             'recorded', CASE WHEN plan.log_count = 0 THEN NULL ELSE jsonb_build_object(
               'starts_at', bm.operations_utc_text(plan.first_start),
               'ends_at', bm.operations_utc_text(plan.last_end),
               'gross_seconds', plan.gross_seconds::text,
               'break_seconds', plan.break_seconds::text,
               'net_seconds', plan.net_seconds::text,
               'records', plan.records
             ) END,
             'differences', CASE WHEN plan.log_count = 0 THEN NULL ELSE jsonb_build_object(
               'start_seconds', EXTRACT(EPOCH FROM plan.first_start - plan.resolved_start_at)::numeric::text,
               'end_seconds', EXTRACT(EPOCH FROM plan.last_end - plan.resolved_end_at)::numeric::text,
               'gross_variance_seconds', (plan.gross_seconds - plan.clipped_planned_seconds)::text,
               'net_variance_seconds', (plan.net_seconds - plan.clipped_planned_seconds)::text
             ) END,
             'request', NULL,
             'capabilities', jsonb_build_object('view_plan', true)
           ) AS item
      FROM plan_data AS plan
  ), unmatched_log_rows AS (
    SELECT log.starts_at AS sort_at,
           2::smallint AS sort_kind,
           log.id AS row_id,
           ARRAY_REMOVE(ARRAY[
             'recorded',
             CASE WHEN log.authorization_basis = 'temporary_assignment' THEN 'temporary_coverage' END,
             CASE WHEN log.authorization_basis = 'approved_exception' THEN 'approved_exception' END,
             CASE WHEN log.shift_assignment_id IS NOT NULL THEN 'plan_context_changed' END,
             CASE WHEN 'late' = ANY(log.stored_flags) THEN 'late_start' END,
             CASE WHEN 'extra' = ANY(log.stored_flags) THEN 'extra_recorded_time' END
           ]::text[], NULL) AS statuses,
           0::numeric AS planned_seconds,
           log.clipped_gross_seconds AS recorded_gross_seconds,
           log.clipped_break_seconds AS break_seconds,
           log.clipped_gross_seconds - log.clipped_break_seconds AS recorded_net_seconds,
           jsonb_build_object(
             'row_id', log.id,
             'kind', 'recorded',
             'employee_location_id', log.employee_location_id,
             'subject_membership_id', log.subject_membership_id,
             'employee_label', log.employee_label,
             'employee_status', log.employee_status,
             'statuses', to_jsonb(ARRAY_REMOVE(ARRAY[
               'recorded',
               CASE WHEN log.authorization_basis = 'temporary_assignment' THEN 'temporary_coverage' END,
               CASE WHEN log.authorization_basis = 'approved_exception' THEN 'approved_exception' END,
               CASE WHEN log.shift_assignment_id IS NOT NULL THEN 'plan_context_changed' END,
               CASE WHEN 'late' = ANY(log.stored_flags) THEN 'late_start' END,
               CASE WHEN 'extra' = ANY(log.stored_flags) THEN 'extra_recorded_time' END
             ]::text[], NULL)),
             'planned', CASE WHEN log.planned_start IS NULL THEN NULL ELSE jsonb_build_object(
               'assignment_id', log.shift_assignment_id,
               'starts_at', bm.operations_utc_text(log.planned_start),
               'ends_at', bm.operations_utc_text(log.planned_end),
               'duration_seconds', GREATEST(0::numeric, EXTRACT(EPOCH FROM LEAST(log.planned_end, week_end_at) - GREATEST(log.planned_start, week_start_at)))::text,
               'context', 'original_recorded_plan_not_current_effective'
             ) END,
             'recorded', jsonb_build_object(
               'starts_at', bm.operations_utc_text(log.starts_at),
               'ends_at', bm.operations_utc_text(log.ends_at),
               'gross_seconds', log.clipped_gross_seconds::text,
               'break_seconds', log.clipped_break_seconds::text,
               'net_seconds', (log.clipped_gross_seconds - log.clipped_break_seconds)::text,
               'records', jsonb_build_array(log.projection || jsonb_build_object(
                 'capabilities', jsonb_build_object('view', true, 'correct', log.can_correct)
               ))
             ),
             'differences', CASE WHEN log.planned_start IS NULL THEN NULL ELSE jsonb_build_object(
               'start_seconds', EXTRACT(EPOCH FROM log.starts_at - log.planned_start)::numeric::text,
               'end_seconds', EXTRACT(EPOCH FROM log.ends_at - log.planned_end)::numeric::text,
               'gross_variance_seconds', (
                 log.clipped_gross_seconds - EXTRACT(EPOCH FROM
                   LEAST(log.planned_end, week_end_at) - GREATEST(log.planned_start, week_start_at)
                 )::numeric
               )::text,
               'net_variance_seconds', (
                 log.clipped_gross_seconds - log.clipped_break_seconds - EXTRACT(EPOCH FROM
                   LEAST(log.planned_end, week_end_at) - GREATEST(log.planned_start, week_start_at)
                 )::numeric
               )::text
             ) END,
             'request', NULL,
             'capabilities', jsonb_build_object('view_record', true, 'correct_record', log.can_correct)
           ) AS item
      FROM current_logs AS log
     WHERE log.shift_assignment_id IS NULL OR NOT EXISTS (
       SELECT 1 FROM effective_plans AS plan WHERE plan.id = log.shift_assignment_id
     )
  ), request_rows AS (
    SELECT revision.starts_at AS sort_at,
           3::smallint AS sort_kind,
           request.id AS row_id,
           ARRAY[revision.state]::text[] AS statuses,
           0::numeric AS planned_seconds,
           0::numeric AS recorded_gross_seconds,
           0::numeric AS break_seconds,
           0::numeric AS recorded_net_seconds,
           jsonb_build_object(
             'row_id', request.id,
             'kind', 'unscheduled_request',
             'employee_location_id', request.employee_location_assignment_id,
             'subject_membership_id', request.subject_membership_id,
             'employee_label', CASE WHEN subject_self THEN 'You' ELSE identity.name END,
             'employee_status', employee_location.status,
             'statuses', jsonb_build_array(revision.state),
             'planned', NULL,
             'recorded', NULL,
             'differences', NULL,
             'request', jsonb_build_object(
               'id', request.id, 'version', request.current_version,
               'starts_at', bm.operations_utc_text(revision.starts_at),
               'ends_at', bm.operations_utc_text(revision.ends_at),
               'state', revision.state,
               'approved_time_log_id', request.approved_time_log_id
             ) || jsonb_build_object(
               'counts_toward_recorded_totals', false,
               'capabilities', jsonb_build_object(
                 'view', true,
                 'correct', can_edit_unscheduled AND
                   (has_late_correction_authority OR classification_as_of < request.editable_until) AND
                   (NOT subject_self OR (
                     request.subject_membership_id = context_membership_id AND
                     request.original_author_kind = 'tenant_membership' AND
                     request.original_author_id = context_membership_id
                   )) AND revision.state <> 'cancelled',
                 'cancel', can_cancel_unscheduled AND
                   classification_as_of < request.editable_until AND
                   request.original_author_kind = 'tenant_membership' AND
                   request.original_author_id = context_membership_id AND
                   revision.state <> 'cancelled',
                 'review', can_approve_unscheduled AND revision.state = 'pending'
               )
             ),
             'capabilities', jsonb_build_object('view_request', true)
           ) AS item
      FROM bm.unscheduled_work AS request
      JOIN bm.unscheduled_work_revisions AS revision
        ON revision.tenant_id = request.tenant_id
       AND revision.id = request.current_revision_id
      JOIN bm.employee_location_assignments AS employee_location
        ON employee_location.tenant_id = request.tenant_id
       AND employee_location.location_id = request.location_id
       AND employee_location.id = request.employee_location_assignment_id
      JOIN bm.tenant_memberships AS membership
        ON membership.tenant_id = employee_location.tenant_id
       AND membership.id = employee_location.employee_membership_id
      JOIN bm_auth.users AS identity ON identity.id = membership.user_id
     WHERE request.tenant_id = context_tenant_id
       AND request.location_id = context_location_id
       AND revision.starts_at < week_end_at
       AND week_start_at < revision.ends_at
       AND (NOT subject_self OR request.subject_membership_id = context_membership_id)
       AND (requested_employee_location_id IS NULL OR
            request.employee_location_assignment_id = requested_employee_location_id)
  )
  SELECT * FROM plan_rows
  UNION ALL
  SELECT * FROM unmatched_log_rows
  UNION ALL
  SELECT * FROM request_rows
$$;

CREATE OR REPLACE FUNCTION bm.get_weekly_workforce_comparison(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_location_id uuid,
  requested_week_start date,
  requested_subject_self boolean,
  requested_employee_location_id uuid,
  requested_statuses text[],
  requested_as_of timestamptz,
  expected_head_fence text,
  after_sort_at timestamptz,
  after_sort_kind smallint,
  after_row_id uuid,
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
  week_start_at timestamptz;
  week_end_at timestamptz;
  classification_as_of timestamptz := COALESCE(requested_as_of, statement_timestamp());
  operations_view jsonb;
  can_edit_time boolean := false;
  can_edit_unscheduled boolean := false;
  can_cancel_unscheduled boolean := false;
  can_approve_unscheduled boolean := false;
  has_late_correction_authority boolean := false;
  head_fence text;
  summary_row record;
  page_items jsonb;
  has_more boolean;
  last_sort_at timestamptz;
  last_sort_kind smallint;
  last_row_id uuid;
  employee_options jsonb;
BEGIN
  IF requested_week_start IS NULL OR
     EXTRACT(ISODOW FROM requested_week_start)::integer <> 1 OR
     requested_limit IS NULL OR requested_limit < 1 OR requested_limit > 100 OR
     requested_statuses IS NULL OR array_position(requested_statuses, NULL) IS NOT NULL OR
     NOT requested_statuses <@ ARRAY[
       'upcoming','in_progress','no_submitted_log','recorded','late_start',
       'extra_recorded_time','temporary_coverage','approved_exception',
       'plan_context_changed','pending','approved','rejected','cancelled'
     ]::text[] OR
     ((after_sort_at IS NULL) <> (after_sort_kind IS NULL)) OR
     ((after_sort_at IS NULL) <> (after_row_id IS NULL)) OR
     (after_sort_kind IS NOT NULL AND after_sort_kind NOT BETWEEN 1 AND 3) OR
     (expected_head_fence IS NOT NULL AND expected_head_fence !~ '^[0-9a-f]{64}$') OR
     (requested_as_of IS NULL) <> (expected_head_fence IS NULL) THEN
    RAISE EXCEPTION 'invalid weekly workforce comparison input' USING ERRCODE = 'BM422';
  END IF;

  SELECT * INTO context
    FROM bm.timekeeping_context(requested_session_id, requested_support_grant_id);
  SELECT * INTO location_row
    FROM bm.locations
   WHERE tenant_id = context.tenant_id AND id = requested_location_id;
  IF NOT FOUND THEN RETURN NULL; END IF;

  week_start_at := requested_week_start::timestamp AT TIME ZONE location_row.timezone;
  week_end_at := (requested_week_start + 7)::timestamp AT TIME ZONE location_row.timezone;

  IF requested_subject_self THEN
    IF context.support_grant_id IS NOT NULL OR context.membership_id IS NULL OR NOT EXISTS (
      SELECT 1
        FROM bm.employee_location_assignments AS employee_location
       WHERE employee_location.tenant_id = context.tenant_id
         AND employee_location.location_id = requested_location_id
         AND employee_location.employee_membership_id = context.membership_id
         AND employee_location.active_from <= requested_week_start + 6
         AND (employee_location.active_until IS NULL OR
              employee_location.active_until >= requested_week_start)
    ) THEN RETURN NULL; END IF;
  ELSE
    operations_view := bm.resolve_operations_authority(
      context.tenant_id, context.actor_id, context.membership_id,
      context.membership_role, context.support_grant_id, requested_location_id,
      'view', ARRAY['operations.*']::text[], false, statement_timestamp()
    );
    IF COALESCE((operations_view->>'allowed')::boolean, false) IS NOT TRUE OR
       NOT bm.schedule_action_authorized(
         context.tenant_id, context.actor_id, context.membership_id,
         context.support_grant_id, requested_location_id, 'view', false
       ) THEN RETURN NULL; END IF;
  END IF;

  IF requested_employee_location_id IS NOT NULL AND NOT EXISTS (
    SELECT 1
      FROM bm.employee_location_assignments AS employee_location
     WHERE employee_location.tenant_id = context.tenant_id
       AND employee_location.location_id = requested_location_id
       AND employee_location.id = requested_employee_location_id
       AND (NOT requested_subject_self OR
            employee_location.employee_membership_id = context.membership_id)
  ) THEN RETURN NULL; END IF;

  can_edit_time := COALESCE((bm.resolve_operations_authority(
    context.tenant_id, context.actor_id, context.membership_id,
    context.membership_role, context.support_grant_id, requested_location_id,
    'edit', ARRAY['operations.*']::text[], true, statement_timestamp()
  )->>'allowed')::boolean, false);
  can_edit_unscheduled := COALESCE((bm.resolve_operations_authority(
    context.tenant_id, context.actor_id, context.membership_id,
    context.membership_role, context.support_grant_id, requested_location_id,
    'edit', ARRAY['operations.*','payroll']::text[], true, statement_timestamp()
  )->>'allowed')::boolean, false);
  can_cancel_unscheduled := COALESCE((bm.resolve_operations_authority(
    context.tenant_id, context.actor_id, context.membership_id,
    context.membership_role, context.support_grant_id, requested_location_id,
    'cancel', ARRAY['operations.*','payroll']::text[], true, statement_timestamp()
  )->>'allowed')::boolean, false);
  can_approve_unscheduled := COALESCE((bm.resolve_operations_authority(
    context.tenant_id, context.actor_id, context.membership_id,
    context.membership_role, context.support_grant_id, requested_location_id,
    'approve', ARRAY['operations.*']::text[], true, statement_timestamp()
  )->>'allowed')::boolean, false);
  has_late_correction_authority := context.membership_role = 'primary_owner' OR
    (context.support_grant_id IS NOT NULL AND (can_edit_time OR can_edit_unscheduled));

  SELECT encode(sha256(convert_to(jsonb_build_object(
    'location', jsonb_build_object(
      'id', location_row.id, 'timezone', location_row.timezone,
      'name', location_row.name
    ),
    'membership', (SELECT to_jsonb(membership.*) - 'user_id'
      FROM bm.tenant_memberships AS membership
     WHERE membership.tenant_id = context.tenant_id
       AND membership.id = context.membership_id),
    'support', (SELECT jsonb_build_object(
        'id', support.id, 'version', support.version, 'status', support.status,
        'starts_at', support.starts_at, 'ends_at', support.ends_at,
        'mode', support.mode, 'locations', support.locations,
        'features', support.features, 'actions', support.actions,
        'fields', support.fields, 'record_types', support.record_types,
        'public_actions', support.public_actions, 'public_fields', support.public_fields
      ) FROM bm.support_grants AS support
     WHERE support.tenant_id = context.tenant_id
       AND support.id = context.support_grant_id),
    'permissions', COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'id', permission.id, 'membership_id', permission.membership_id,
        'location_id', permission.location_id, 'feature', permission.feature,
        'actions', permission.actions, 'fields', permission.fields,
        'can_delegate', permission.can_delegate, 'grantor', permission.granted_by_membership_id,
        'starts_at', permission.starts_at, 'ends_at', permission.ends_at,
        'revoked_at', permission.revoked_at, 'version', permission.version
      ) ORDER BY permission.id)
      FROM bm.permission_grants AS permission
     WHERE permission.tenant_id = context.tenant_id
       AND permission.feature IN ('operations','schedules')
       AND (permission.location_id IS NULL OR permission.location_id = requested_location_id)), '[]'::jsonb),
    'schedule', COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'id', schedule.id, 'version', schedule.version, 'status', schedule.status
      ) ORDER BY schedule.id)
      FROM bm.schedule_versions AS schedule
     WHERE schedule.tenant_id = context.tenant_id
       AND schedule.location_id = requested_location_id
       AND schedule.status = 'published'), '[]'::jsonb),
    'assignments', COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'id', assignment.id, 'version', assignment.version, 'state', assignment.state,
        'employee', assignment.employee_location_assignment_id,
        'start', assignment.resolved_start_at, 'end', assignment.resolved_end_at
      ) ORDER BY assignment.id)
      FROM bm.shift_assignments AS assignment
      JOIN bm.schedule_versions AS schedule
        ON schedule.tenant_id = assignment.tenant_id
       AND schedule.id = assignment.schedule_version_id
       AND schedule.status = 'published'
     WHERE assignment.tenant_id = context.tenant_id
       AND assignment.location_id = requested_location_id
       AND assignment.state = 'published'
       AND assignment.resolved_start_at < week_end_at
       AND week_start_at < assignment.resolved_end_at), '[]'::jsonb),
    'logs', COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'id', log.id, 'version', log.current_version, 'state', log.current_state,
        'revision', log.current_revision_id, 'start', revision.starts_at, 'end', revision.ends_at
      ) ORDER BY log.id)
      FROM bm.time_logs AS log
      JOIN bm.time_log_revisions AS revision
        ON revision.tenant_id = log.tenant_id AND revision.id = log.current_revision_id
     WHERE log.tenant_id = context.tenant_id
       AND log.location_id = requested_location_id
       AND revision.starts_at < week_end_at
       AND week_start_at < revision.ends_at), '[]'::jsonb),
    'requests', COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'id', request.id, 'version', request.current_version, 'state', request.current_state,
        'revision', request.current_revision_id, 'start', revision.starts_at, 'end', revision.ends_at
      ) ORDER BY request.id)
      FROM bm.unscheduled_work AS request
      JOIN bm.unscheduled_work_revisions AS revision
        ON revision.tenant_id = request.tenant_id AND revision.id = request.current_revision_id
     WHERE request.tenant_id = context.tenant_id
       AND request.location_id = requested_location_id
       AND revision.starts_at < week_end_at
       AND week_start_at < revision.ends_at), '[]'::jsonb),
    'coverage', COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'id', coverage.id, 'version', coverage.version, 'status', coverage.status,
        'employee', coverage.employee_location_assignment_id,
        'start', coverage.starts_at, 'end', coverage.ends_at,
        'actions', coverage.allowed_actions, 'fields', coverage.allowed_fields
      ) ORDER BY coverage.id)
      FROM bm.temporary_coverage_grants AS coverage
     WHERE coverage.tenant_id = context.tenant_id AND coverage.location_id = requested_location_id
       AND coverage.starts_at < week_end_at AND week_start_at < coverage.ends_at), '[]'::jsonb),
    'relationships', COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'id', employee_location.id,
        'status', employee_location.status, 'active_from', employee_location.active_from,
        'active_until', employee_location.active_until,
        'membership_status', membership.status, 'membership_version', membership.version,
        'label', identity.name
      ) ORDER BY employee_location.id)
      FROM bm.employee_location_assignments AS employee_location
      JOIN bm.tenant_memberships AS membership ON membership.tenant_id = employee_location.tenant_id
       AND membership.id = employee_location.employee_membership_id
      JOIN bm_auth.users AS identity ON identity.id = membership.user_id
     WHERE employee_location.tenant_id = context.tenant_id
       AND employee_location.location_id = requested_location_id), '[]'::jsonb)
  )::text, 'UTF8')), 'hex') INTO head_fence;

  IF expected_head_fence IS NOT NULL AND expected_head_fence <> head_fence THEN
    RAISE EXCEPTION 'weekly workforce comparison changed' USING ERRCODE = 'BM409',
      CONSTRAINT = 'weekly_workforce_snapshot_conflict';
  END IF;

  SELECT COALESCE(sum(rows.planned_seconds), 0::numeric) AS planned,
         COALESCE(sum(rows.recorded_gross_seconds), 0::numeric) AS gross,
         COALESCE(sum(rows.break_seconds), 0::numeric) AS breaks,
         COALESCE(sum(rows.recorded_net_seconds), 0::numeric) AS net,
         count(*)::integer AS row_count
    INTO summary_row
    FROM bm.weekly_workforce_rows(
      context.tenant_id, requested_location_id, context.membership_id,
      requested_subject_self, requested_employee_location_id,
      week_start_at, week_end_at, classification_as_of,
      can_edit_time, can_edit_unscheduled, can_cancel_unscheduled,
      can_approve_unscheduled, has_late_correction_authority
    ) AS rows
   WHERE cardinality(requested_statuses) = 0 OR rows.statuses && requested_statuses;

  WITH candidates AS (
    SELECT rows.*
      FROM bm.weekly_workforce_rows(
        context.tenant_id, requested_location_id, context.membership_id,
        requested_subject_self, requested_employee_location_id,
        week_start_at, week_end_at, classification_as_of,
        can_edit_time, can_edit_unscheduled, can_cancel_unscheduled,
        can_approve_unscheduled, has_late_correction_authority
      ) AS rows
     WHERE (cardinality(requested_statuses) = 0 OR rows.statuses && requested_statuses)
       AND (after_sort_at IS NULL OR
            ROW(rows.sort_at, rows.sort_kind, rows.row_id) >
            ROW(after_sort_at, after_sort_kind, after_row_id))
     ORDER BY rows.sort_at, rows.sort_kind, rows.row_id
     LIMIT requested_limit + 1
  ), numbered AS (
    SELECT candidates.*,
           row_number() OVER (ORDER BY sort_at, sort_kind, row_id) AS ordinal
      FROM candidates
  )
  SELECT COALESCE(jsonb_agg(item ORDER BY sort_at, sort_kind, row_id)
           FILTER (WHERE ordinal <= requested_limit), '[]'::jsonb),
         count(*) > requested_limit,
         (SELECT sort_at FROM numbered WHERE ordinal = requested_limit),
         (SELECT sort_kind FROM numbered WHERE ordinal = requested_limit),
         (SELECT row_id FROM numbered WHERE ordinal = requested_limit)
    INTO page_items, has_more, last_sort_at, last_sort_kind, last_row_id
    FROM numbered;

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'employee_location_id', options.id,
      'label', CASE WHEN requested_subject_self THEN 'You' ELSE options.name END,
      'status', options.status
    ) ORDER BY options.name, options.id), '[]'::jsonb)
    INTO employee_options
    FROM (
      SELECT employee_location.id, employee_location.status, identity.name
        FROM bm.employee_location_assignments AS employee_location
        JOIN bm.tenant_memberships AS membership
          ON membership.tenant_id = employee_location.tenant_id
         AND membership.id = employee_location.employee_membership_id
        JOIN bm_auth.users AS identity ON identity.id = membership.user_id
       WHERE employee_location.tenant_id = context.tenant_id
         AND employee_location.location_id = requested_location_id
         AND employee_location.active_from <= requested_week_start + 6
         AND (employee_location.active_until IS NULL OR
              employee_location.active_until >= requested_week_start)
         AND (NOT requested_subject_self OR
              employee_location.employee_membership_id = context.membership_id)
       ORDER BY identity.name, employee_location.id
       LIMIT 500
    ) AS options;

  RETURN jsonb_build_object(
    'location', jsonb_build_object(
      'id', location_row.id, 'name', location_row.name, 'timezone', location_row.timezone
    ),
    'week', jsonb_build_object(
      'start_date', to_char(requested_week_start, 'YYYY-MM-DD'),
      'end_date_exclusive', to_char(requested_week_start + 7, 'YYYY-MM-DD'),
      'starts_at', bm.operations_utc_text(week_start_at),
      'ends_at', bm.operations_utc_text(week_end_at)
    ),
    'as_of', bm.operations_utc_text(classification_as_of),
    'scope', CASE WHEN requested_subject_self THEN 'self' ELSE 'management' END,
    'employees', employee_options,
    'summary', jsonb_build_object(
      'planned_seconds', summary_row.planned::text,
      'recorded_gross_seconds', summary_row.gross::text,
      'break_seconds', summary_row.breaks::text,
      'recorded_net_seconds', summary_row.net::text,
      'gross_variance_seconds', (summary_row.gross - summary_row.planned)::text,
      'net_variance_seconds', (summary_row.net - summary_row.planned)::text,
      'row_count', summary_row.row_count,
      'complete', true,
      'attendance_claim', false
    ),
    'items', page_items,
    'head_fence', head_fence,
    'next_key', CASE WHEN has_more THEN jsonb_build_object(
      'sort_at', bm.operations_utc_text(last_sort_at),
      'sort_kind', last_sort_kind,
      'row_id', last_row_id
    ) ELSE NULL END
  );
END
$$;

ALTER FUNCTION bm.weekly_workforce_rows(
  uuid,uuid,uuid,boolean,uuid,timestamptz,timestamptz,timestamptz,
  boolean,boolean,boolean,boolean,boolean
) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.get_weekly_workforce_comparison(
  uuid,uuid,uuid,date,boolean,uuid,text[],timestamptz,text,timestamptz,smallint,uuid,integer
) OWNER TO bm_queue_executor;

REVOKE ALL ON FUNCTION bm.weekly_workforce_rows(
  uuid,uuid,uuid,boolean,uuid,timestamptz,timestamptz,timestamptz,
  boolean,boolean,boolean,boolean,boolean
) FROM PUBLIC,bm_app,bm_worker;
REVOKE ALL ON FUNCTION bm.get_weekly_workforce_comparison(
  uuid,uuid,uuid,date,boolean,uuid,text[],timestamptz,text,timestamptz,smallint,uuid,integer
) FROM PUBLIC,bm_app,bm_worker;
GRANT EXECUTE ON FUNCTION bm.get_weekly_workforce_comparison(
  uuid,uuid,uuid,date,boolean,uuid,text[],timestamptz,text,timestamptz,smallint,uuid,integer
) TO bm_app;

-- Direct linked-log correction must enter the established exception re-review.
-- Existing ownership and ACLs are retained by CREATE OR REPLACE.
CREATE OR REPLACE FUNCTION bm.correct_time_log(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_location_id uuid,
  requested_time_log_id uuid,
  expected_version integer,
  requested_starts_at timestamptz,
  requested_ends_at timestamptz,
  requested_source_utc_offset_minutes smallint,
  requested_breaks jsonb,
  requested_notes text,
  command_key text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE linked_exception record; context record; current_row record; authority jsonb; employee_row record;
  coverage_row record;
  day_row record; worked numeric; whole_minutes bigint; remaining_seconds numeric;
  flags text[]; command_payload jsonb; replay record; existing_command record;
  replay_response jsonb;
  request_hash text; revision_id uuid := gen_random_uuid();
  command_id uuid := gen_random_uuid(); audit_id uuid := gen_random_uuid();
  outbox_event_id uuid := gen_random_uuid(); saved_at timestamptz := transaction_timestamp();
BEGIN
  IF expected_version IS NULL OR expected_version < 1 THEN RAISE EXCEPTION 'expected version required' USING ERRCODE = 'BM422'; END IF;
  SELECT * INTO context FROM bm.timekeeping_context(requested_session_id, requested_support_grant_id);
  command_payload := jsonb_build_object('time_log_id',requested_time_log_id,'expected_version',expected_version,
    'starts_at',bm.operations_utc_text(requested_starts_at),'ends_at',bm.operations_utc_text(requested_ends_at),
    'source_utc_offset_minutes',requested_source_utc_offset_minutes,'breaks',requested_breaks,'notes',COALESCE(requested_notes,''));
  request_hash := bm.operations_command_hash(command_payload);
  IF command_key IS NULL OR length(btrim(command_key)) = 0 OR length(command_key) > 200 THEN
    RAISE EXCEPTION 'invalid operations idempotency key' USING ERRCODE = 'BM422';
  END IF;
  -- Identify a completed replay without disclosing it. Changed payloads retain
  -- idempotency-conflict precedence even when current authority has since ended.
  SELECT command_record.request_hash AS prior_hash, command_record.response
    INTO existing_command
    FROM bm.idempotency_records AS command_record
   WHERE command_record.tenant_id = context.tenant_id
     AND command_record.actor_id = context.actor_id
     AND command_record.operation = 'timekeeping.time_log.correct'
     AND command_record.idempotency_key = command_key
   FOR UPDATE;
  IF FOUND THEN
    IF existing_command.prior_hash <> request_hash OR existing_command.response IS NULL THEN
      RAISE EXCEPTION 'operations idempotency conflict'
        USING ERRCODE = 'BM409', CONSTRAINT = 'operations_idempotency_conflict';
    END IF;
    replay_response := existing_command.response;
  END IF;
  -- Keep request-before-log lock order used by exception review/correction.
  SELECT exception.*, revision.reason INTO linked_exception
    FROM bm.unscheduled_work AS exception
    JOIN bm.unscheduled_work_revisions AS revision
      ON revision.tenant_id=exception.tenant_id AND revision.id=exception.current_revision_id
    JOIN bm.time_logs AS log ON log.tenant_id=exception.tenant_id
      AND log.location_id=exception.location_id AND log.unscheduled_work_id=exception.id
   WHERE log.tenant_id=context.tenant_id AND log.location_id=requested_location_id
     AND log.id=requested_time_log_id
   FOR UPDATE OF exception;
  SELECT log.*, revision.planned_start, revision.planned_end, revision.shift_assignment_id
    INTO current_row
    FROM bm.time_logs AS log
    JOIN bm.time_log_revisions AS revision ON revision.tenant_id=log.tenant_id AND revision.id=log.current_revision_id
   WHERE log.tenant_id=context.tenant_id AND log.location_id=requested_location_id AND log.id=requested_time_log_id
   FOR UPDATE OF log;
  IF NOT FOUND THEN RAISE EXCEPTION 'time log not authorized' USING ERRCODE = 'BM403'; END IF;
  IF replay_response IS NOT NULL OR current_setting('bm.timekeeping_personal',true) = 'on' THEN
    authority := bm.lock_timekeeping_replay_authority(
      requested_session_id, context.tenant_id, context.actor_id, context.membership_id,
      context.membership_role, context.support_grant_id, requested_location_id, 'edit',
      ARRAY['operations.*']::text[], true, statement_timestamp()
    );
  ELSE
    authority := bm.resolve_operations_authority(
      context.tenant_id, context.actor_id, context.membership_id, context.membership_role,
      context.support_grant_id, requested_location_id, 'edit',
      ARRAY['operations.*']::text[], true, statement_timestamp()
    );
  END IF;
  IF COALESCE((authority->>'allowed')::boolean, false) IS NOT TRUE THEN RAISE EXCEPTION 'time log correction not authorized' USING ERRCODE='BM403'; END IF;
  IF current_setting('bm.timekeeping_personal',true) = 'on' THEN
    IF context.support_grant_id IS NOT NULL OR
       current_row.subject_membership_id IS DISTINCT FROM context.membership_id OR
       current_row.original_author_kind <> 'tenant_membership' OR
       current_row.original_author_id IS DISTINCT FROM context.membership_id OR
       statement_timestamp() >= current_row.editable_until THEN
      RAISE EXCEPTION 'personal time log unavailable' USING ERRCODE='BM403';
    END IF;
    PERFORM bm.assert_personal_timekeeping(requested_session_id,context.tenant_id,
      context.actor_id,context.membership_id,requested_location_id,
      current_row.employee_location_assignment_id);
  END IF;
  IF context.support_grant_id IS NULL AND context.membership_role='employee' AND (
       current_row.original_author_kind <> 'tenant_membership' OR current_row.original_author_id <> context.membership_id OR
       statement_timestamp() >= current_row.editable_until
     ) THEN
    RAISE EXCEPTION 'time log correction not authorized' USING ERRCODE='BM403';
  END IF;
  IF context.support_grant_id IS NULL AND context.membership_role <> 'primary_owner' AND statement_timestamp() >= current_row.editable_until THEN
    RAISE EXCEPTION 'time log correction window closed' USING ERRCODE='BM403';
  END IF;
  SELECT * INTO employee_row FROM bm.timekeeping_assert_employee_location(
    context.tenant_id, requested_location_id, current_row.employee_location_assignment_id, requested_starts_at
  );
  IF NOT FOUND THEN RAISE EXCEPTION 'employee-location unavailable' USING ERRCODE='BM403'; END IF;
  IF current_row.authorization_basis = 'approved_exception' THEN
    -- Invoke the existing exception correction policy, with its independently
    -- checked fields, support mode, original authorship and save-clock rules.
    IF replay_response IS NOT NULL THEN
      authority := bm.lock_timekeeping_replay_authority(
        requested_session_id,context.tenant_id,context.actor_id,context.membership_id,
        context.membership_role,context.support_grant_id,requested_location_id,'edit',
        ARRAY['operations.*','payroll']::text[],true,statement_timestamp());
      IF COALESCE((authority->>'allowed')::boolean,false) IS NOT TRUE THEN
        RAISE EXCEPTION 'exception correction not authorized' USING ERRCODE='BM403';
      END IF;
      RETURN replay_response;
    END IF;
    IF current_row.current_version <> expected_version OR current_row.current_state <> 'active' THEN
      RAISE EXCEPTION 'time log current head conflict' USING ERRCODE='BM409', CONSTRAINT='timekeeping_current_head_state_conflict';
    END IF;
    IF linked_exception.id IS NULL OR linked_exception.current_state <> 'approved' OR
       linked_exception.approved_time_log_id IS DISTINCT FROM requested_time_log_id THEN
      RAISE EXCEPTION 'approved exception unavailable' USING ERRCODE='BM403';
    END IF;
    SELECT * INTO replay FROM bm.reserve_operations_command(context.tenant_id,context.actor_id,
      'timekeeping.time_log.correct',command_key,command_payload);
    IF replay.replayed THEN RETURN replay.stored_response; END IF;
    PERFORM bm.correct_unscheduled_work(requested_session_id,requested_support_grant_id,
      linked_exception.id,linked_exception.current_version,requested_starts_at,requested_ends_at,
      requested_source_utc_offset_minutes,requested_breaks,
      COALESCE(NULLIF(btrim(requested_notes),''),linked_exception.reason),
      'linked-log:' || encode(sha256(convert_to(command_key,'UTF8')),'hex'));
    replay_response := jsonb_build_object('id',requested_time_log_id,
      'version',current_row.current_version+1,'status','cancelled','request_id',command_id::text);
    PERFORM bm.complete_operations_command(context.tenant_id,context.actor_id,
      'timekeeping.time_log.correct',command_key,replay_response);
    RETURN replay_response;
  END IF;
  IF current_row.authorization_basis = 'published_assignment' THEN
    SELECT assignment.id INTO coverage_row
      FROM bm.shift_assignments AS assignment
      JOIN bm.schedule_versions AS schedule
        ON schedule.tenant_id = assignment.tenant_id
       AND schedule.location_id = assignment.location_id
       AND schedule.id = assignment.schedule_version_id
      JOIN bm.employee_location_assignments AS employee_location
        ON employee_location.tenant_id = assignment.tenant_id
       AND employee_location.location_id = assignment.location_id
       AND employee_location.id = assignment.employee_location_assignment_id
      JOIN bm.tenant_memberships AS membership
        ON membership.tenant_id = employee_location.tenant_id
       AND membership.id = employee_location.employee_membership_id
      JOIN bm.locations AS location
        ON location.tenant_id = employee_location.tenant_id
       AND location.id = employee_location.location_id
     WHERE assignment.tenant_id = context.tenant_id
       AND assignment.location_id = requested_location_id
       AND assignment.id = current_row.shift_assignment_id
       AND assignment.employee_location_assignment_id = current_row.employee_location_assignment_id
       AND assignment.state = 'published'
       AND schedule.status = 'published'
       AND employee_location.status = 'active'
       AND membership.status = 'active'
       AND employee_location.active_from <= (requested_starts_at AT TIME ZONE location.timezone)::date
       AND (employee_location.active_until IS NULL OR employee_location.active_until >=
           ((requested_ends_at - interval '1 microsecond') AT TIME ZONE location.timezone)::date)
       AND assignment.resolved_start_at <= requested_starts_at
       AND requested_ends_at <= assignment.resolved_end_at
     FOR SHARE OF assignment, schedule, employee_location, membership;
    IF NOT FOUND THEN RAISE EXCEPTION 'approved work coverage required' USING ERRCODE='BM403'; END IF;
  ELSIF current_row.authorization_basis = 'temporary_assignment' THEN
    SELECT coverage.id INTO coverage_row
      FROM bm.temporary_coverage_grants AS coverage
      JOIN bm.employee_location_assignments AS employee_location
        ON employee_location.tenant_id = coverage.tenant_id
       AND employee_location.location_id = coverage.location_id
       AND employee_location.id = coverage.employee_location_assignment_id
      JOIN bm.tenant_memberships AS membership
        ON membership.tenant_id = employee_location.tenant_id
       AND membership.id = employee_location.employee_membership_id
      JOIN bm.locations AS location
        ON location.tenant_id = employee_location.tenant_id
       AND location.id = employee_location.location_id
     WHERE coverage.tenant_id = context.tenant_id
       AND coverage.location_id = requested_location_id
       AND coverage.id = current_row.schedule_authority_id
       AND coverage.employee_location_assignment_id = current_row.employee_location_assignment_id
       AND employee_location.employee_membership_id = current_row.subject_membership_id
       AND coverage.status = 'active'
       AND employee_location.status = 'active'
       AND membership.status = 'active'
       AND employee_location.active_from <= (requested_starts_at AT TIME ZONE location.timezone)::date
       AND (employee_location.active_until IS NULL OR employee_location.active_until >=
           ((requested_ends_at - interval '1 microsecond') AT TIME ZONE location.timezone)::date)
       AND coverage.starts_at <= requested_starts_at
       AND requested_ends_at <= coverage.ends_at
       AND 'create' = ANY(coverage.allowed_actions)
       AND ARRAY['operations.*']::text[] <@ coverage.allowed_fields
     FOR SHARE OF coverage, employee_location, membership;
    IF NOT FOUND THEN RAISE EXCEPTION 'approved work coverage required' USING ERRCODE='BM403'; END IF;
  END IF;
  worked := bm.timekeeping_worked_seconds(requested_starts_at, requested_ends_at, requested_breaks);
  IF worked <= 0 THEN RAISE EXCEPTION 'worked interval must be positive' USING ERRCODE='BM422'; END IF;
  IF replay_response IS NOT NULL THEN RETURN replay_response; END IF;
  whole_minutes := floor(worked / 60); remaining_seconds := worked - whole_minutes * 60;
  SELECT * INTO replay FROM bm.reserve_operations_command(context.tenant_id, context.actor_id, 'timekeeping.time_log.correct', command_key, command_payload);
  IF replay.replayed THEN RETURN replay.stored_response; END IF;
  IF current_row.current_version <> expected_version OR current_row.current_state <> 'active' THEN
    RAISE EXCEPTION 'time log current head conflict' USING ERRCODE='BM409', CONSTRAINT='timekeeping_current_head_state_conflict';
  END IF;
  flags := bm.timekeeping_flags(requested_starts_at, requested_ends_at, current_row.planned_start, current_row.planned_end,
    current_row.unscheduled_work_id IS NOT NULL);
  SELECT * INTO day_row FROM bm.operations_business_day_for_instant(context.tenant_id, requested_location_id, requested_starts_at, true);
  INSERT INTO bm.time_log_revisions
    (tenant_id,id,time_log_id,location_id,employee_location_assignment_id,subject_membership_id,version,predecessor_revision_id,
     actor_user_id,actor_kind,support_grant_id,saved_at,starts_at,ends_at,source_utc_offset_minutes,business_day_id,monday_week,
     shift_assignment_id,planned_start,planned_end,worked_seconds,worked_whole_minutes,worked_remaining_seconds,flags,notes,change,state,command_id)
  VALUES
    (context.tenant_id,revision_id,requested_time_log_id,requested_location_id,current_row.employee_location_assignment_id,
     current_row.subject_membership_id,current_row.current_version+1,current_row.current_revision_id,context.actor_id,context.actor_kind,
     context.support_grant_id,saved_at,requested_starts_at,requested_ends_at,requested_source_utc_offset_minutes,day_row.id,
     bm.timekeeping_monday_week(requested_starts_at,employee_row.timezone),current_row.shift_assignment_id,current_row.planned_start,
     current_row.planned_end,worked,whole_minutes,remaining_seconds,flags,COALESCE(requested_notes,''),'corrected','active',command_id);
  INSERT INTO bm.time_log_breaks (tenant_id,time_log_revision_id,ordinal,starts_at,ends_at)
  SELECT context.tenant_id, revision_id, item.ordinal, item.starts_at, item.ends_at
    FROM bm.timekeeping_validate_breaks(requested_starts_at, requested_ends_at, requested_breaks) AS item;
  UPDATE bm.time_logs SET current_revision_id=revision_id,current_version=current_version+1,updated_at=saved_at
   WHERE tenant_id=context.tenant_id AND id=requested_time_log_id AND current_version=expected_version;
  INSERT INTO bm.audit_events (tenant_id,id,location_id,actor_id,actor_kind,support_grant_id,action,record_type,record_id,record_version,details)
  VALUES (context.tenant_id,audit_id,requested_location_id,context.actor_id,context.actor_kind,context.support_grant_id,
    'workforce.time_log.corrected','time_log',requested_time_log_id,current_row.current_version+1,
    jsonb_build_object('record_id',requested_time_log_id,'revision_id',revision_id,'previous_revision_id',current_row.current_revision_id));
  INSERT INTO bm.outbox_events (tenant_id,id,location_id,aggregate_type,aggregate_id,aggregate_version,event_type,schema_version,actor,causation_id,payload,occurred_at)
  VALUES (context.tenant_id,outbox_event_id,requested_location_id,'time_log',requested_time_log_id,current_row.current_version+1,
    'workforce.time_log.changed.v1',1,jsonb_build_object('id',context.actor_id,'kind',context.actor_kind,'support_grant_id',context.support_grant_id),
    command_id,jsonb_build_object('time_log_id',requested_time_log_id,'change','corrected'),saved_at);
  PERFORM bm.complete_operations_command(context.tenant_id, context.actor_id, 'timekeeping.time_log.correct', command_key,
    jsonb_build_object('id',requested_time_log_id,'version',current_row.current_version+1,'status','active','request_id',command_id::text));
  RETURN jsonb_build_object('id',requested_time_log_id,'version',current_row.current_version+1,'status','active','request_id',command_id::text);
END
$$;


REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
