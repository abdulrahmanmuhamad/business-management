-- P1-GAP-02 persisted coverage discovery and personal visibility.
-- Migrations 001-059 are immutable history. This migration is expand-only.

DO $migration$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bm_queue_executor') THEN
    RAISE EXCEPTION '060 requires the reviewed bm_queue_executor role';
  END IF;
  IF pg_has_role('bm_app', 'bm_queue_executor', 'MEMBER') OR
     pg_has_role('bm_worker', 'bm_queue_executor', 'MEMBER') THEN
    RAISE EXCEPTION '060: runtime roles must not assume bm_queue_executor';
  END IF;
END
$migration$;

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE INDEX temporary_coverage_location_list_idx
  ON bm.temporary_coverage_grants (tenant_id, location_id, id);

CREATE INDEX temporary_coverage_employee_list_idx
  ON bm.temporary_coverage_grants (tenant_id, employee_location_assignment_id, id);

-- Reuse the existing personal projection version so any coverage mutation
-- invalidates a partially consumed personal cursor just like a shift change.
CREATE FUNCTION bm.bump_personal_schedule_from_coverage()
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

CREATE TRIGGER temporary_coverage_personal_projection_version
AFTER INSERT OR UPDATE ON bm.temporary_coverage_grants
FOR EACH ROW EXECUTE FUNCTION bm.bump_personal_schedule_from_coverage();

CREATE FUNCTION bm.list_temporary_coverage_grants(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_location_id uuid,
  requested_status text,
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
  page_items jsonb;
  has_more boolean;
  can_revoke boolean;
BEGIN
  IF requested_limit IS NULL OR requested_limit < 1 OR requested_limit > 100 OR
     requested_status IS NULL OR
     requested_status NOT IN ('all','scheduled','active','expired','revoked') THEN
    RAISE EXCEPTION 'invalid coverage list request' USING ERRCODE = 'BM422';
  END IF;

  SELECT * INTO context
    FROM bm.resolve_schedule_session(requested_session_id, requested_support_grant_id);
  IF NOT FOUND OR NOT bm.schedule_action_authorized(
    context.tenant_id, context.actor_id, context.membership_id,
    context.support_grant_id, requested_location_id, 'view', false, true
  ) THEN
    RETURN NULL;
  END IF;

  can_revoke := bm.schedule_action_authorized(
    context.tenant_id, context.actor_id, context.membership_id,
    context.support_grant_id, requested_location_id, 'cancel', true
  );

  WITH candidate AS (
    SELECT coverage.id,
           coverage.version,
           employee_location.employee_membership_id AS subject_membership_id,
           identity.name AS employee_label,
           coverage.location_id,
           location.name AS location_label,
           location.timezone,
           coverage.starts_at,
           coverage.ends_at,
           coverage.allowed_actions,
           coverage.allowed_fields,
           CASE
             WHEN coverage.status IN ('revoked','superseded') THEN 'revoked'
             WHEN statement_timestamp() < coverage.starts_at THEN 'scheduled'
             WHEN coverage.starts_at <= statement_timestamp() AND
                  statement_timestamp() < coverage.ends_at THEN 'active'
             ELSE 'expired'
           END AS effective_status,
           coverage.status = 'active' AND statement_timestamp() < coverage.ends_at AND can_revoke AS can_revoke
      FROM bm.temporary_coverage_grants AS coverage
      JOIN bm.employee_location_assignments AS employee_location
        ON employee_location.tenant_id = coverage.tenant_id
       AND employee_location.location_id = coverage.location_id
       AND employee_location.id = coverage.employee_location_assignment_id
      JOIN bm.tenant_memberships AS membership
        ON membership.tenant_id = employee_location.tenant_id
       AND membership.id = employee_location.employee_membership_id
      JOIN bm_auth.users AS identity ON identity.id = membership.user_id
      JOIN bm.locations AS location
        ON location.tenant_id = coverage.tenant_id
       AND location.id = coverage.location_id
     WHERE coverage.tenant_id = context.tenant_id
       AND coverage.location_id = requested_location_id
       AND (requested_after_id IS NULL OR coverage.id > requested_after_id)
  ), filtered AS (
    SELECT * FROM candidate
     WHERE requested_status = 'all' OR effective_status = requested_status
     ORDER BY id
     LIMIT requested_limit + 1
  ), numbered AS (
    SELECT filtered.*, row_number() OVER (ORDER BY filtered.id) AS ordinal
      FROM filtered
  )
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'temporaryCoverageGrantId', numbered.id,
           'version', numbered.version,
           'subjectMembershipId', numbered.subject_membership_id,
           'employeeLabel', numbered.employee_label,
           'locationId', numbered.location_id,
           'locationLabel', numbered.location_label,
           'timezone', numbered.timezone,
           'startsAt', numbered.starts_at,
           'endsAt', numbered.ends_at,
           'actions', numbered.allowed_actions,
           'fields', numbered.allowed_fields,
           'status', numbered.effective_status,
           'canRevoke', numbered.can_revoke,
           'responsibilityAuthority', 'descriptive_labels_only'
         ) ORDER BY numbered.id) FILTER (WHERE numbered.ordinal <= requested_limit), '[]'::jsonb),
         count(*) > requested_limit
    INTO page_items, has_more
    FROM numbered;

  RETURN jsonb_build_object('items', page_items, 'hasMore', has_more);
END
$$;

CREATE FUNCTION bm.list_own_temporary_coverage_grants(
  requested_session_id uuid,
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
  membership_version integer;
  projection_version bigint;
  page_items jsonb;
  has_more boolean;
BEGIN
  IF requested_limit IS NULL OR requested_limit < 1 OR requested_limit > 100 THEN
    RAISE EXCEPTION 'invalid personal coverage request' USING ERRCODE = 'BM422';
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
    SELECT coverage.id,
           coverage.version,
           employee_location.employee_membership_id AS subject_membership_id,
           coverage.location_id,
           location.name AS location_label,
           location.timezone,
           coverage.starts_at,
           coverage.ends_at,
           coverage.allowed_actions,
           coverage.allowed_fields,
           CASE
             WHEN coverage.status IN ('revoked','superseded') THEN 'revoked'
             WHEN statement_timestamp() < coverage.starts_at THEN 'scheduled'
             WHEN coverage.starts_at <= statement_timestamp() AND
                  statement_timestamp() < coverage.ends_at THEN 'active'
             ELSE 'expired'
           END AS effective_status
      FROM bm.temporary_coverage_grants AS coverage
      JOIN bm.employee_location_assignments AS employee_location
        ON employee_location.tenant_id = coverage.tenant_id
       AND employee_location.location_id = coverage.location_id
       AND employee_location.id = coverage.employee_location_assignment_id
      JOIN bm.locations AS location
        ON location.tenant_id = coverage.tenant_id
       AND location.id = coverage.location_id
     WHERE coverage.tenant_id = context.tenant_id
       AND employee_location.employee_membership_id = context.membership_id
       AND (requested_after_id IS NULL OR coverage.id > requested_after_id)
     ORDER BY coverage.id
     LIMIT requested_limit + 1
  ), numbered AS (
    SELECT page.*, row_number() OVER (ORDER BY page.id) AS ordinal FROM page
  )
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'temporaryCoverageGrantId', numbered.id,
           'version', numbered.version,
           'subjectMembershipId', numbered.subject_membership_id,
           'locationId', numbered.location_id,
           'locationLabel', numbered.location_label,
           'timezone', numbered.timezone,
           'startsAt', numbered.starts_at,
           'endsAt', numbered.ends_at,
           'actions', numbered.allowed_actions,
           'fields', numbered.allowed_fields,
           'status', numbered.effective_status,
           'responsibilityAuthority', 'descriptive_labels_only'
         ) ORDER BY numbered.id) FILTER (WHERE numbered.ordinal <= requested_limit), '[]'::jsonb),
         count(*) > requested_limit
    INTO page_items, has_more
    FROM numbered;

  RETURN jsonb_build_object(
    'snapshot', jsonb_build_object(
      'membershipId', context.membership_id,
      'membershipVersion', membership_version,
      'projectionVersion', projection_version
    ),
    'items', page_items,
    'hasMore', has_more
  );
END
$$;

ALTER FUNCTION bm.bump_personal_schedule_from_coverage() OWNER TO bm_queue_executor;
ALTER FUNCTION bm.list_temporary_coverage_grants(uuid,uuid,uuid,text,uuid,integer) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.list_own_temporary_coverage_grants(uuid,uuid,integer) OWNER TO bm_queue_executor;

REVOKE ALL ON FUNCTION
  bm.bump_personal_schedule_from_coverage(),
  bm.list_temporary_coverage_grants(uuid,uuid,uuid,text,uuid,integer),
  bm.list_own_temporary_coverage_grants(uuid,uuid,integer)
  FROM PUBLIC, bm_worker;

GRANT EXECUTE ON FUNCTION
  bm.list_temporary_coverage_grants(uuid,uuid,uuid,text,uuid,integer),
  bm.list_own_temporary_coverage_grants(uuid,uuid,integer)
  TO bm_app;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
