-- P1-GAP-02 R2: exact draft-bound publication review receipts.
-- Migrations 001-061 are immutable history. This migration is forward-only.

DO $migration$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bm_queue_executor') THEN
    RAISE EXCEPTION '062 requires the reviewed bm_queue_executor role';
  END IF;
  IF pg_has_role('bm_app', 'bm_queue_executor', 'MEMBER') OR
     pg_has_role('bm_worker', 'bm_queue_executor', 'MEMBER') THEN
    RAISE EXCEPTION '062: runtime roles must not assume bm_queue_executor';
  END IF;
END
$migration$;

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

-- The opaque UUID returned to the browser is only a lookup capability. Every
-- authoritative binding remains server-owned and inaccessible to runtime roles.
CREATE TABLE bm.schedule_publication_review_receipts (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  actor_id uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  membership_id uuid,
  support_grant_id uuid,
  location_id uuid NOT NULL,
  draft_schedule_version_id uuid NOT NULL,
  draft_schedule_version integer NOT NULL CHECK (draft_schedule_version > 0),
  published_schedule_version_id uuid,
  published_schedule_version integer,
  proposal_hash text NOT NULL CHECK (proposal_hash ~ '^[0-9a-f]{64}$'),
  impact_hash text NOT NULL CHECK (impact_hash ~ '^[0-9a-f]{64}$'),
  issued_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, membership_id)
    REFERENCES bm.tenant_memberships(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, support_grant_id)
    REFERENCES bm.support_grants(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, location_id, draft_schedule_version_id)
    REFERENCES bm.schedule_versions(tenant_id, location_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, location_id, published_schedule_version_id)
    REFERENCES bm.schedule_versions(tenant_id, location_id, id) ON DELETE RESTRICT,
  CHECK (membership_id IS NOT NULL OR support_grant_id IS NOT NULL),
  CHECK ((published_schedule_version_id IS NULL) = (published_schedule_version IS NULL)),
  CHECK (expires_at > issued_at),
  CHECK (consumed_at IS NULL OR consumed_at >= issued_at)
);

CREATE INDEX schedule_publication_review_receipts_expiry_idx
  ON bm.schedule_publication_review_receipts (expires_at, tenant_id, id);

ALTER TABLE bm.schedule_publication_review_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE bm.schedule_publication_review_receipts FORCE ROW LEVEL SECURITY;
CREATE POLICY schedule_publication_review_executor_access
  ON bm.schedule_publication_review_receipts
  TO bm_queue_executor USING (true) WITH CHECK (true);

ALTER TABLE bm.schedule_publication_review_receipts OWNER TO bm_queue_executor;
REVOKE ALL ON TABLE bm.schedule_publication_review_receipts FROM PUBLIC, bm_app, bm_worker;
GRANT SELECT, INSERT, UPDATE ON bm.schedule_publication_review_receipts TO bm_queue_executor;

-- Normalize every value used by publication. JSON object spelling, array order,
-- UUID case, timestamp offsets and timestamptz display variants therefore do not
-- create distinct proposal identities, while any material value change does.
CREATE FUNCTION bm.canonical_schedule_publication_proposal(requested_assignments jsonb)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  canonical jsonb;
BEGIN
  IF jsonb_typeof(requested_assignments) <> 'array' OR
     jsonb_array_length(requested_assignments) NOT BETWEEN 1 AND 1000 THEN
    RAISE EXCEPTION 'publication review requires one to 1000 assignments'
      USING ERRCODE = 'BM422';
  END IF;

  BEGIN
    WITH normalized AS (
      SELECT jsonb_build_object(
        'subjectMembershipId', (item->>'subjectMembershipId')::uuid,
        'employeeLocationId', (item->>'employeeLocationId')::uuid,
        'locationShiftTemplateId', (item->>'locationShiftTemplateId')::uuid,
        'localDate', (item->>'localDate')::date,
        'localStartAt', (item->>'localStartAt')::timestamp,
        'localEndAt', (item->>'localEndAt')::timestamp,
        'resolvedStartAt', bm.operations_utc_text((item->>'resolvedStartAt')::timestamptz),
        'resolvedEndAt', bm.operations_utc_text((item->>'resolvedEndAt')::timestamptz),
        'startUtcOffsetSeconds', (item->>'startUtcOffsetSeconds')::integer,
        'endUtcOffsetSeconds', (item->>'endUtcOffsetSeconds')::integer,
        'overlapApproved', (item->>'overlapApproved')::boolean
      ) AS value
      FROM jsonb_array_elements(requested_assignments) AS item
      WHERE jsonb_typeof(item) = 'object'
        AND item - ARRAY[
          'subjectMembershipId','employeeLocationId','locationShiftTemplateId',
          'localDate','localStartAt','localEndAt','resolvedStartAt','resolvedEndAt',
          'startUtcOffsetSeconds','endUtcOffsetSeconds','overlapApproved'
        ]::text[] = '{}'::jsonb
        AND item ?& ARRAY[
          'subjectMembershipId','employeeLocationId','locationShiftTemplateId',
          'localDate','localStartAt','localEndAt','resolvedStartAt','resolvedEndAt',
          'startUtcOffsetSeconds','endUtcOffsetSeconds','overlapApproved'
        ]::text[]
        AND jsonb_typeof(item->'overlapApproved') = 'boolean'
    )
    SELECT COALESCE(jsonb_agg(value ORDER BY value::text), '[]'::jsonb)
      INTO canonical FROM normalized;
  EXCEPTION WHEN OTHERS THEN
    RAISE EXCEPTION 'malformed publication review assignment values'
      USING ERRCODE = 'BM422';
  END;

  IF jsonb_array_length(canonical) <> jsonb_array_length(requested_assignments) THEN
    RAISE EXCEPTION 'malformed publication review assignment'
      USING ERRCODE = 'BM422';
  END IF;
  RETURN canonical;
END
$$;

-- One implementation produces both the reviewed display and the identity that
-- publication recomputes. It includes the exact override and assignment heads,
-- not merely a caller-acknowledged list of override IDs.
CREATE FUNCTION bm.schedule_replacement_impact_identity(
  requested_tenant_id uuid,
  requested_location_id uuid,
  requested_published_schedule_version_id uuid,
  requested_from_date date,
  requested_through_date date,
  canonical_assignments jsonb
)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  WITH proposed AS (
    SELECT value AS item, (value->>'localDate')::date AS local_date
      FROM jsonb_array_elements(canonical_assignments)
  ), effective_override AS (
    SELECT override_row.id, override_row.version, override_row.target_local_date,
           target.id AS target_assignment_id, target.version AS target_assignment_version,
           resulting.id AS resulting_assignment_id,
           resulting.version AS resulting_assignment_version,
           employee_location.employee_membership_id AS effective_subject_membership_id,
           resulting.resolved_start_at, resulting.resolved_end_at
      FROM bm.schedule_overrides AS override_row
      JOIN bm.shift_assignments AS target
        ON target.tenant_id = override_row.tenant_id
       AND target.location_id = override_row.location_id
       AND target.id = override_row.target_assignment_id
      JOIN bm.shift_assignments AS resulting
        ON resulting.tenant_id = override_row.tenant_id
       AND resulting.location_id = override_row.location_id
       AND resulting.id = override_row.resulting_assignment_id
       AND resulting.state = 'published'
      JOIN bm.employee_location_assignments AS employee_location
        ON employee_location.tenant_id = resulting.tenant_id
       AND employee_location.location_id = resulting.location_id
       AND employee_location.id = resulting.employee_location_assignment_id
     WHERE override_row.tenant_id = requested_tenant_id
       AND override_row.location_id = requested_location_id
       AND override_row.schedule_version_id = requested_published_schedule_version_id
       AND override_row.status = 'active'
       AND override_row.target_local_date BETWEEN requested_from_date AND requested_through_date
  )
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'overrideId', effective_override.id,
           'overrideVersion', effective_override.version,
           'localDate', effective_override.target_local_date,
           'targetAssignmentId', effective_override.target_assignment_id,
           'targetAssignmentVersion', effective_override.target_assignment_version,
           'effectiveAssignmentId', effective_override.resulting_assignment_id,
           'effectiveAssignmentVersion', effective_override.resulting_assignment_version,
           'effectiveSubjectMembershipId', effective_override.effective_subject_membership_id,
           'effectiveStartsAt', bm.operations_utc_text(effective_override.resolved_start_at),
           'effectiveEndsAt', bm.operations_utc_text(effective_override.resolved_end_at),
           'proposedAssignments', COALESCE((
             SELECT jsonb_agg(jsonb_build_object(
               'subjectMembershipId', proposed.item->>'subjectMembershipId',
               'employeeLocationId', proposed.item->>'employeeLocationId',
               'locationShiftTemplateId', proposed.item->>'locationShiftTemplateId',
               'startsAt', proposed.item->>'resolvedStartAt',
               'endsAt', proposed.item->>'resolvedEndAt'
             ) ORDER BY proposed.item::text)
               FROM proposed WHERE proposed.local_date = effective_override.target_local_date
           ), '[]'::jsonb),
           'disposition', CASE WHEN EXISTS (
             SELECT 1 FROM proposed
              WHERE proposed.local_date = effective_override.target_local_date
                AND (proposed.item->>'subjectMembershipId')::uuid = effective_override.effective_subject_membership_id
                AND (proposed.item->>'resolvedStartAt')::timestamptz = effective_override.resolved_start_at
                AND (proposed.item->>'resolvedEndAt')::timestamptz = effective_override.resolved_end_at
           ) THEN 'effect_preserved' ELSE 'superseded' END,
           'historyRetained', true
         ) ORDER BY effective_override.target_local_date, effective_override.id), '[]'::jsonb)
    FROM effective_override
$$;

CREATE OR REPLACE FUNCTION bm.review_schedule_replacement_overrides(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_schedule_version_id uuid,
  requested_assignments jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  context record;
  draft_row bm.schedule_draft_intents%ROWTYPE;
  schedule_row bm.schedule_versions%ROWTYPE;
  current_row bm.schedule_versions%ROWTYPE;
  has_current boolean := false;
  canonical_assignments jsonb;
  impacts jsonb;
  receipt_id uuid := gen_random_uuid();
  receipt_expires_at timestamptz := transaction_timestamp() + interval '15 minutes';
BEGIN
  SELECT * INTO context
    FROM bm.resolve_schedule_session(requested_session_id, requested_support_grant_id);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'schedule publication review access denied' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO schedule_row FROM bm.schedule_versions
   WHERE tenant_id = context.tenant_id AND id = requested_schedule_version_id;
  IF NOT FOUND OR NOT bm.schedule_action_authorized(
    context.tenant_id, context.actor_id, context.membership_id,
    context.support_grant_id, schedule_row.location_id, 'approve', true
  ) THEN
    RETURN NULL;
  END IF;
  SELECT * INTO draft_row FROM bm.schedule_draft_intents
   WHERE tenant_id = context.tenant_id AND location_id = schedule_row.location_id
     AND schedule_version_id = schedule_row.id;
  IF NOT FOUND OR schedule_row.status <> 'draft' THEN
    RAISE EXCEPTION 'replacement review requires a current draft' USING ERRCODE = 'BM409';
  END IF;
  SELECT * INTO current_row FROM bm.schedule_versions
   WHERE tenant_id = context.tenant_id AND location_id = schedule_row.location_id
     AND status = 'published';
  has_current := FOUND;
  IF current_row.id IS DISTINCT FROM schedule_row.based_on_published_schedule_version_id THEN
    RAISE EXCEPTION 'replacement review baseline changed' USING ERRCODE = 'BM409';
  END IF;

  canonical_assignments := bm.canonical_schedule_publication_proposal(requested_assignments);
  impacts := bm.schedule_replacement_impact_identity(
    context.tenant_id, schedule_row.location_id, current_row.id,
    draft_row.from_date, draft_row.through_date, canonical_assignments
  );

  INSERT INTO bm.schedule_publication_review_receipts (
    tenant_id, id, actor_id, membership_id, support_grant_id, location_id,
    draft_schedule_version_id, draft_schedule_version,
    published_schedule_version_id, published_schedule_version,
    proposal_hash, impact_hash, expires_at
  ) VALUES (
    context.tenant_id, receipt_id, context.actor_id, context.membership_id,
    context.support_grant_id, schedule_row.location_id, schedule_row.id,
    schedule_row.version, CASE WHEN has_current THEN current_row.id ELSE NULL END,
    CASE WHEN has_current THEN current_row.version ELSE NULL END,
    bm.schedule_command_hash(canonical_assignments), bm.schedule_command_hash(impacts),
    receipt_expires_at
  );

  RETURN jsonb_build_object(
    'reviewReceiptId', receipt_id,
    'reviewExpiresAt', bm.operations_utc_text(receipt_expires_at),
    'publishedScheduleId', CASE WHEN has_current THEN current_row.id ELSE NULL END,
    'publishedScheduleVersion', CASE WHEN has_current THEN current_row.version ELSE NULL END,
    'draftScheduleId', schedule_row.id,
    'draftScheduleVersion', schedule_row.version,
    'impacts', impacts
  );
END
$$;

-- New exact-evidence publication boundary. The legacy reviewed signature and
-- the underlying unreviewed function stay non-executable by bm_app.
CREATE FUNCTION bm.publish_schedule_draft_intent_reviewed(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_schedule_version_id uuid,
  expected_schedule_version integer,
  requested_assignments jsonb,
  requested_review_receipt_id uuid,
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
  reviewed_command_exists boolean;
  legacy_command record;
  schedule_row bm.schedule_versions%ROWTYPE;
  draft_row bm.schedule_draft_intents%ROWTYPE;
  current_row bm.schedule_versions%ROWTYPE;
  receipt_row bm.schedule_publication_review_receipts%ROWTYPE;
  canonical_assignments jsonb;
  current_impacts jsonb;
  result jsonb;
BEGIN
  SELECT * INTO context
    FROM bm.resolve_schedule_session(requested_session_id, requested_support_grant_id);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'schedule publication access denied' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO schedule_row FROM bm.schedule_versions
   WHERE tenant_id = context.tenant_id AND id = requested_schedule_version_id;
  IF NOT FOUND OR NOT bm.schedule_action_authorized(
    context.tenant_id, context.actor_id, context.membership_id,
    context.support_grant_id, schedule_row.location_id, 'approve', true
  ) THEN
    RAISE EXCEPTION 'schedule publication access denied' USING ERRCODE = '42501';
  END IF;

  canonical_assignments := bm.canonical_schedule_publication_proposal(requested_assignments);

  -- A command first committed through this reviewed boundary takes precedence
  -- over the nested legacy operation written by the underlying publisher. This
  -- preserves exact reviewed replays while rejecting a changed receipt or
  -- changed proposal under the same key.
  SELECT EXISTS (
    SELECT 1 FROM bm.idempotency_records AS command_record
     WHERE command_record.tenant_id = context.tenant_id
       AND command_record.actor_id = context.actor_id
       AND command_record.operation = 'schedule.draft_intent.publish.reviewed'
       AND command_record.idempotency_key = command_key
  ) INTO reviewed_command_exists;
  IF reviewed_command_exists THEN
    SELECT * INTO command_state FROM bm.reserve_schedule_command(
      context.tenant_id, context.actor_id, 'schedule.draft_intent.publish.reviewed', command_key,
      jsonb_build_object(
        'scheduleVersionId', requested_schedule_version_id,
        'expectedScheduleVersion', expected_schedule_version,
        'assignments', canonical_assignments,
        'reviewReceiptId', requested_review_receipt_id
      )
    );
    IF command_state.replayed THEN RETURN command_state.stored_response; END IF;
    RAISE EXCEPTION 'schedule idempotency conflict' USING ERRCODE = 'BM409';
  END IF;

  -- A committed pre-062 replay is side-effect free and remains available only
  -- for its exact historical business payload and currently authorized actor.
  SELECT command_record.request_hash, command_record.response INTO legacy_command
    FROM bm.idempotency_records AS command_record
   WHERE command_record.tenant_id = context.tenant_id
     AND command_record.actor_id = context.actor_id
     AND command_record.operation = 'schedule.draft_intent.publish'
     AND command_record.idempotency_key = command_key
   FOR UPDATE;
  IF FOUND THEN
    IF legacy_command.request_hash <> bm.schedule_command_hash(jsonb_build_object(
         'scheduleVersionId', requested_schedule_version_id,
         'expectedScheduleVersion', expected_schedule_version,
         'assignments', requested_assignments
       )) OR legacy_command.response IS NULL THEN
      RAISE EXCEPTION 'schedule idempotency conflict' USING ERRCODE = 'BM409';
    END IF;
    RETURN legacy_command.response;
  END IF;

  -- Match the established publication lock order. These locks remain held while
  -- the receipt identity is recomputed and while the underlying mutation runs.
  PERFORM 1 FROM bm.schedule_location_settings
   WHERE tenant_id = context.tenant_id AND location_id = schedule_row.location_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'schedule location settings not found' USING ERRCODE = 'BM409';
  END IF;
  SELECT * INTO schedule_row FROM bm.schedule_versions
   WHERE tenant_id = context.tenant_id AND id = requested_schedule_version_id FOR UPDATE;

  SELECT * INTO command_state FROM bm.reserve_schedule_command(
    context.tenant_id, context.actor_id, 'schedule.draft_intent.publish.reviewed', command_key,
    jsonb_build_object(
      'scheduleVersionId', requested_schedule_version_id,
      'expectedScheduleVersion', expected_schedule_version,
      'assignments', canonical_assignments,
      'reviewReceiptId', requested_review_receipt_id
    )
  );
  IF command_state.replayed THEN RETURN command_state.stored_response; END IF;

  IF schedule_row.status <> 'draft' OR schedule_row.version <> expected_schedule_version THEN
    RAISE EXCEPTION 'stale or non-draft schedule version' USING ERRCODE = 'BM409';
  END IF;
  SELECT * INTO draft_row FROM bm.schedule_draft_intents
   WHERE tenant_id = context.tenant_id AND location_id = schedule_row.location_id
     AND schedule_version_id = schedule_row.id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'persisted schedule draft intent not found' USING ERRCODE = 'BM404';
  END IF;
  SELECT * INTO current_row FROM bm.schedule_versions
   WHERE tenant_id = context.tenant_id AND location_id = schedule_row.location_id
     AND status = 'published' FOR UPDATE;
  IF current_row.id IS DISTINCT FROM schedule_row.based_on_published_schedule_version_id THEN
    RAISE EXCEPTION 'draft is not based on the current published schedule' USING ERRCODE = 'BM409';
  END IF;

  current_impacts := bm.schedule_replacement_impact_identity(
    context.tenant_id, schedule_row.location_id, current_row.id,
    draft_row.from_date, draft_row.through_date, canonical_assignments
  );

  -- Preserve the documented legacy shape only when authoritative review has
  -- nothing to acknowledge. It cannot authorize a publication that affects an
  -- override, while unchanged no-impact clients retain their existing path.
  IF requested_review_receipt_id IS NULL THEN
    IF jsonb_array_length(current_impacts) > 0 THEN
      RAISE EXCEPTION 'schedule publication review evidence is required'
        USING ERRCODE = 'BM409', CONSTRAINT = 'schedule_publication_review_conflict';
    END IF;
    result := bm.publish_schedule_draft_intent(
      requested_session_id, requested_support_grant_id, requested_schedule_version_id,
      expected_schedule_version, requested_assignments, command_key
    );
    PERFORM bm.complete_schedule_command(
      context.tenant_id, context.actor_id, 'schedule.draft_intent.publish.reviewed',
      command_key, result
    );
    RETURN result;
  END IF;

  SELECT * INTO receipt_row FROM bm.schedule_publication_review_receipts
   WHERE tenant_id = context.tenant_id AND id = requested_review_receipt_id
   FOR UPDATE;
  IF NOT FOUND OR receipt_row.actor_id <> context.actor_id OR
     receipt_row.membership_id IS DISTINCT FROM context.membership_id OR
     receipt_row.support_grant_id IS DISTINCT FROM context.support_grant_id OR
     receipt_row.location_id <> schedule_row.location_id OR
     receipt_row.draft_schedule_version_id <> schedule_row.id OR
     receipt_row.draft_schedule_version <> schedule_row.version OR
     receipt_row.published_schedule_version_id IS DISTINCT FROM current_row.id OR
     receipt_row.published_schedule_version IS DISTINCT FROM current_row.version OR
     receipt_row.proposal_hash <> bm.schedule_command_hash(canonical_assignments) OR
     receipt_row.consumed_at IS NOT NULL OR
     statement_timestamp() >= receipt_row.expires_at THEN
    RAISE EXCEPTION 'schedule publication review evidence is missing, stale, or mismatched'
      USING ERRCODE = 'BM409', CONSTRAINT = 'schedule_publication_review_conflict';
  END IF;

  IF receipt_row.impact_hash <> bm.schedule_command_hash(current_impacts) THEN
    RAISE EXCEPTION 'schedule publication review impact changed'
      USING ERRCODE = 'BM409', CONSTRAINT = 'schedule_publication_review_conflict';
  END IF;

  UPDATE bm.schedule_publication_review_receipts
     SET consumed_at = transaction_timestamp()
   WHERE tenant_id = context.tenant_id AND id = receipt_row.id;

  result := bm.publish_schedule_draft_intent(
    requested_session_id, requested_support_grant_id, requested_schedule_version_id,
    expected_schedule_version, requested_assignments, command_key
  );
  PERFORM bm.complete_schedule_command(
    context.tenant_id, context.actor_id, 'schedule.draft_intent.publish.reviewed',
    command_key, result
  );
  RETURN result;
END
$$;

ALTER FUNCTION bm.canonical_schedule_publication_proposal(jsonb) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.schedule_replacement_impact_identity(uuid,uuid,uuid,date,date,jsonb)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.review_schedule_replacement_overrides(uuid,uuid,uuid,jsonb)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.publish_schedule_draft_intent_reviewed(uuid,uuid,uuid,integer,jsonb,uuid,text)
  OWNER TO bm_queue_executor;

REVOKE ALL ON FUNCTION
  bm.canonical_schedule_publication_proposal(jsonb),
  bm.schedule_replacement_impact_identity(uuid,uuid,uuid,date,date,jsonb),
  bm.publish_schedule_draft_intent_reviewed(uuid,uuid,uuid,integer,jsonb,integer,uuid[],text),
  bm.publish_schedule_draft_intent_reviewed(uuid,uuid,uuid,integer,jsonb,uuid,text),
  bm.publish_schedule_draft_intent(uuid,uuid,uuid,integer,jsonb,text)
  FROM PUBLIC, bm_app, bm_worker;

REVOKE ALL ON FUNCTION bm.review_schedule_replacement_overrides(uuid,uuid,uuid,jsonb)
  FROM PUBLIC, bm_worker;
GRANT EXECUTE ON FUNCTION
  bm.review_schedule_replacement_overrides(uuid,uuid,uuid,jsonb),
  bm.publish_schedule_draft_intent_reviewed(uuid,uuid,uuid,integer,jsonb,uuid,text)
  TO bm_app;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
