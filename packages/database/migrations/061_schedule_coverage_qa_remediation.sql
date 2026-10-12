-- P1-GAP-02 R1: bounded personal coverage lookup and replacement-impact review.
-- Migrations 001-060 are immutable history. This migration is expand-only.

DO $migration$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bm_queue_executor') THEN
    RAISE EXCEPTION '061 requires the reviewed bm_queue_executor role';
  END IF;
  IF pg_has_role('bm_app', 'bm_queue_executor', 'MEMBER') OR
     pg_has_role('bm_worker', 'bm_queue_executor', 'MEMBER') THEN
    RAISE EXCEPTION '061: runtime roles must not assume bm_queue_executor';
  END IF;
END
$migration$;

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

-- Keep the subject identity beside the grant so a personal query does not scan
-- tenant-wide coverage before resolving employee-location history. The trigger
-- derives the value from the authoritative assignment and rejects inconsistent
-- direct executor writes.
ALTER TABLE bm.temporary_coverage_grants
  ADD COLUMN subject_membership_id uuid;

UPDATE bm.temporary_coverage_grants AS coverage
   SET subject_membership_id = assignment.employee_membership_id
  FROM bm.employee_location_assignments AS assignment
 WHERE assignment.tenant_id = coverage.tenant_id
   AND assignment.location_id = coverage.location_id
   AND assignment.id = coverage.employee_location_assignment_id;

ALTER TABLE bm.temporary_coverage_grants
  ALTER COLUMN subject_membership_id SET NOT NULL,
  ADD CONSTRAINT temporary_coverage_subject_membership_fk
    FOREIGN KEY (tenant_id, subject_membership_id)
    REFERENCES bm.tenant_memberships(tenant_id, id) ON DELETE RESTRICT;

CREATE FUNCTION bm.set_temporary_coverage_subject()
RETURNS trigger
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  authoritative_subject uuid;
BEGIN
  SELECT assignment.employee_membership_id INTO authoritative_subject
    FROM bm.employee_location_assignments AS assignment
   WHERE assignment.tenant_id = NEW.tenant_id
     AND assignment.location_id = NEW.location_id
     AND assignment.id = NEW.employee_location_assignment_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'temporary coverage assignment relationship not found'
      USING ERRCODE = '23503';
  END IF;
  IF NEW.subject_membership_id IS NOT NULL AND
     NEW.subject_membership_id <> authoritative_subject THEN
    RAISE EXCEPTION 'temporary coverage subject does not match assignment'
      USING ERRCODE = '23514';
  END IF;
  NEW.subject_membership_id := authoritative_subject;
  RETURN NEW;
END
$$;

CREATE TRIGGER temporary_coverage_subject_authoritative
BEFORE INSERT OR UPDATE OF tenant_id, location_id, employee_location_assignment_id,
  subject_membership_id ON bm.temporary_coverage_grants
FOR EACH ROW EXECUTE FUNCTION bm.set_temporary_coverage_subject();

CREATE INDEX temporary_coverage_subject_list_idx
  ON bm.temporary_coverage_grants (tenant_id, subject_membership_id, id);

CREATE OR REPLACE FUNCTION bm.list_own_temporary_coverage_grants(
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

  WITH page AS MATERIALIZED (
    SELECT coverage.id, coverage.version, coverage.subject_membership_id,
           coverage.location_id, coverage.starts_at, coverage.ends_at,
           coverage.allowed_actions, coverage.allowed_fields, coverage.status
      FROM bm.temporary_coverage_grants AS coverage
     WHERE coverage.tenant_id = context.tenant_id
       AND coverage.subject_membership_id = context.membership_id
       AND (requested_after_id IS NULL OR coverage.id > requested_after_id)
     ORDER BY coverage.id
     LIMIT requested_limit + 1
  ), projected AS (
    SELECT page.*, location.name AS location_label, location.timezone,
           CASE
             WHEN page.status IN ('revoked','superseded') THEN 'revoked'
             WHEN statement_timestamp() < page.starts_at THEN 'scheduled'
             WHEN page.starts_at <= statement_timestamp() AND statement_timestamp() < page.ends_at THEN 'active'
             ELSE 'expired'
           END AS effective_status,
           row_number() OVER (ORDER BY page.id) AS ordinal
      FROM page
      JOIN bm.locations AS location
        ON location.tenant_id = context.tenant_id AND location.id = page.location_id
  )
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'temporaryCoverageGrantId', projected.id,
           'version', projected.version,
           'subjectMembershipId', projected.subject_membership_id,
           'locationId', projected.location_id,
           'locationLabel', projected.location_label,
           'timezone', projected.timezone,
           'startsAt', projected.starts_at,
           'endsAt', projected.ends_at,
           'actions', projected.allowed_actions,
           'fields', projected.allowed_fields,
           'status', projected.effective_status,
           'responsibilityAuthority', 'descriptive_labels_only'
         ) ORDER BY projected.id) FILTER (WHERE projected.ordinal <= requested_limit), '[]'::jsonb),
         count(*) > requested_limit
    INTO page_items, has_more
    FROM projected;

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

-- Return every effective dated override in the replacement range together with
-- the complete proposed output for that local date. History remains retained;
-- the disposition describes whether the effective result survives publication.
CREATE FUNCTION bm.review_schedule_replacement_overrides(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_schedule_version_id uuid,
  requested_assignments jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  context record;
  draft_row bm.schedule_draft_intents%ROWTYPE;
  schedule_row bm.schedule_versions%ROWTYPE;
  current_row bm.schedule_versions%ROWTYPE;
  impacts jsonb;
BEGIN
  IF jsonb_typeof(requested_assignments) <> 'array' OR
     jsonb_array_length(requested_assignments) NOT BETWEEN 1 AND 1000 THEN
    RAISE EXCEPTION 'replacement review requires proposed assignments' USING ERRCODE = 'BM422';
  END IF;
  SELECT * INTO context
    FROM bm.resolve_schedule_session(requested_session_id, requested_support_grant_id);
  SELECT * INTO schedule_row FROM bm.schedule_versions
   WHERE tenant_id = context.tenant_id AND id = requested_schedule_version_id;
  IF NOT FOUND OR NOT bm.schedule_action_authorized(
    context.tenant_id, context.actor_id, context.membership_id,
    context.support_grant_id, schedule_row.location_id, 'approve', true
  ) THEN
    RETURN NULL;
  END IF;
  SELECT * INTO draft_row FROM bm.schedule_draft_intents
   WHERE tenant_id = context.tenant_id AND schedule_version_id = schedule_row.id;
  IF NOT FOUND OR schedule_row.status <> 'draft' THEN
    RAISE EXCEPTION 'replacement review requires a current draft' USING ERRCODE = 'BM409';
  END IF;
  SELECT * INTO current_row FROM bm.schedule_versions
   WHERE tenant_id = context.tenant_id AND location_id = schedule_row.location_id
     AND status = 'published';
  IF current_row.id IS DISTINCT FROM schedule_row.based_on_published_schedule_version_id THEN
    RAISE EXCEPTION 'replacement review baseline changed' USING ERRCODE = 'BM409';
  END IF;

  WITH proposed AS (
    SELECT value AS item, (value->>'localDate')::date AS local_date
      FROM jsonb_array_elements(requested_assignments)
  ), effective_override AS (
    SELECT override_row.id, override_row.version, override_row.target_local_date,
           resulting.id AS resulting_assignment_id,
           employee_location.employee_membership_id AS effective_subject_membership_id,
           resulting.resolved_start_at, resulting.resolved_end_at
      FROM bm.schedule_overrides AS override_row
      JOIN bm.shift_assignments AS resulting
        ON resulting.tenant_id = override_row.tenant_id
       AND resulting.location_id = override_row.location_id
       AND resulting.id = override_row.resulting_assignment_id
       AND resulting.state = 'published'
      JOIN bm.employee_location_assignments AS employee_location
        ON employee_location.tenant_id = resulting.tenant_id
       AND employee_location.location_id = resulting.location_id
       AND employee_location.id = resulting.employee_location_assignment_id
     WHERE override_row.tenant_id = context.tenant_id
       AND override_row.location_id = schedule_row.location_id
       AND override_row.schedule_version_id = current_row.id
       AND override_row.status = 'active'
       AND override_row.target_local_date BETWEEN draft_row.from_date AND draft_row.through_date
  )
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'overrideId', effective_override.id,
           'overrideVersion', effective_override.version,
           'localDate', effective_override.target_local_date,
           'effectiveAssignmentId', effective_override.resulting_assignment_id,
           'effectiveSubjectMembershipId', effective_override.effective_subject_membership_id,
           'effectiveStartsAt', bm.operations_utc_text(effective_override.resolved_start_at),
           'effectiveEndsAt', bm.operations_utc_text(effective_override.resolved_end_at),
           'proposedAssignments', COALESCE((
             SELECT jsonb_agg(jsonb_build_object(
               'subjectMembershipId', proposed.item->>'subjectMembershipId',
               'startsAt', proposed.item->>'resolvedStartAt',
               'endsAt', proposed.item->>'resolvedEndAt'
             ) ORDER BY proposed.item->>'resolvedStartAt', proposed.item->>'subjectMembershipId')
               FROM proposed WHERE proposed.local_date = effective_override.target_local_date
           ), '[]'::jsonb),
           'disposition', CASE WHEN EXISTS (
             SELECT 1 FROM proposed
              WHERE proposed.local_date = effective_override.target_local_date
                AND proposed.item->>'subjectMembershipId' = effective_override.effective_subject_membership_id::text
                AND (proposed.item->>'resolvedStartAt')::timestamptz = effective_override.resolved_start_at
                AND (proposed.item->>'resolvedEndAt')::timestamptz = effective_override.resolved_end_at
           ) THEN 'effect_preserved' ELSE 'superseded' END,
           'historyRetained', true
         ) ORDER BY effective_override.target_local_date, effective_override.id), '[]'::jsonb)
    INTO impacts FROM effective_override;

  RETURN jsonb_build_object(
    'publishedScheduleId', current_row.id,
    'publishedScheduleVersion', current_row.version,
    'draftScheduleId', schedule_row.id,
    'draftScheduleVersion', schedule_row.version,
    'impacts', impacts
  );
END
$$;

-- Serialize the final acknowledgment check with the current published schedule.
-- Any new override or schedule mutation changes the locked baseline and makes the
-- reviewed draft stale. Exact affected IDs prevent a partial/stale acknowledgment.
CREATE FUNCTION bm.publish_schedule_draft_intent_reviewed(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_schedule_version_id uuid,
  expected_schedule_version integer,
  requested_assignments jsonb,
  reviewed_published_schedule_version integer,
  acknowledged_override_ids uuid[],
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
  schedule_row bm.schedule_versions%ROWTYPE;
  draft_row bm.schedule_draft_intents%ROWTYPE;
  current_row bm.schedule_versions%ROWTYPE;
  has_current boolean := false;
  affected_ids uuid[];
  normalized_acknowledgments uuid[];
BEGIN
  SELECT * INTO context
    FROM bm.resolve_schedule_session(requested_session_id, requested_support_grant_id);
  SELECT * INTO schedule_row FROM bm.schedule_versions
   WHERE tenant_id = context.tenant_id AND id = requested_schedule_version_id;
  IF NOT FOUND OR NOT bm.schedule_action_authorized(
    context.tenant_id, context.actor_id, context.membership_id,
    context.support_grant_id, schedule_row.location_id, 'approve', true
  ) THEN
    RAISE EXCEPTION 'schedule publication access denied' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO draft_row FROM bm.schedule_draft_intents
   WHERE tenant_id = context.tenant_id AND schedule_version_id = schedule_row.id;
  IF NOT FOUND THEN RAISE EXCEPTION 'persisted schedule draft intent not found' USING ERRCODE = 'BM404'; END IF;
  SELECT * INTO current_row FROM bm.schedule_versions
   WHERE tenant_id = context.tenant_id AND location_id = schedule_row.location_id
     AND status = 'published' FOR UPDATE;
  has_current := FOUND;
  IF current_row.id IS DISTINCT FROM schedule_row.based_on_published_schedule_version_id THEN
    RAISE EXCEPTION 'draft is not based on the current published schedule' USING ERRCODE = 'BM409';
  END IF;
  SELECT COALESCE(array_agg(override_row.id ORDER BY override_row.id), ARRAY[]::uuid[])
    INTO affected_ids
    FROM bm.schedule_overrides AS override_row
    JOIN bm.shift_assignments AS resulting
      ON resulting.tenant_id = override_row.tenant_id
     AND resulting.location_id = override_row.location_id
     AND resulting.id = override_row.resulting_assignment_id
     AND resulting.state = 'published'
   WHERE override_row.tenant_id = context.tenant_id
     AND override_row.location_id = schedule_row.location_id
     AND override_row.schedule_version_id = current_row.id
     AND override_row.status = 'active'
     AND override_row.target_local_date BETWEEN draft_row.from_date AND draft_row.through_date;
  SELECT COALESCE(array_agg(DISTINCT value ORDER BY value), ARRAY[]::uuid[])
    INTO normalized_acknowledgments FROM unnest(COALESCE(acknowledged_override_ids, ARRAY[]::uuid[])) AS value;
  IF (reviewed_published_schedule_version IS NOT NULL AND
      (NOT has_current OR reviewed_published_schedule_version IS DISTINCT FROM current_row.version)) OR
     (cardinality(affected_ids) > 0 AND reviewed_published_schedule_version IS NULL) THEN
    RAISE EXCEPTION 'dated override review baseline is missing or stale'
      USING ERRCODE = 'BM409', CONSTRAINT = 'schedule_override_review_conflict';
  END IF;
  IF affected_ids <> normalized_acknowledgments THEN
    RAISE EXCEPTION 'dated override impact acknowledgment is missing or stale'
      USING ERRCODE = 'BM409', CONSTRAINT = 'schedule_override_review_conflict';
  END IF;
  RETURN bm.publish_schedule_draft_intent(
    requested_session_id, requested_support_grant_id, requested_schedule_version_id,
    expected_schedule_version, requested_assignments, command_key
  );
END
$$;

ALTER FUNCTION bm.set_temporary_coverage_subject() OWNER TO bm_queue_executor;
ALTER FUNCTION bm.list_own_temporary_coverage_grants(uuid,uuid,integer) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.review_schedule_replacement_overrides(uuid,uuid,uuid,jsonb) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.publish_schedule_draft_intent_reviewed(uuid,uuid,uuid,integer,jsonb,integer,uuid[],text) OWNER TO bm_queue_executor;

REVOKE ALL ON FUNCTION
  bm.set_temporary_coverage_subject(),
  bm.review_schedule_replacement_overrides(uuid,uuid,uuid,jsonb),
  bm.publish_schedule_draft_intent_reviewed(uuid,uuid,uuid,integer,jsonb,integer,uuid[],text)
  FROM PUBLIC, bm_worker;

REVOKE EXECUTE ON FUNCTION
  bm.publish_schedule_draft_intent(uuid,uuid,uuid,integer,jsonb,text)
  FROM bm_app;

GRANT EXECUTE ON FUNCTION
  bm.review_schedule_replacement_overrides(uuid,uuid,uuid,jsonb),
  bm.publish_schedule_draft_intent_reviewed(uuid,uuid,uuid,integer,jsonb,integer,uuid[],text)
  TO bm_app;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
