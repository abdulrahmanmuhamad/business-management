-- MG-04 Operations Foundation prerequisite for BM-013 Payouts.
-- Migrations 001-033 remain immutable. This forward migration adds only
-- payout/vendor persistence and executor-owned database capabilities.

DO $migration$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bm_queue_executor') THEN
    RAISE EXCEPTION '034 requires the reviewed bm_queue_executor role';
  END IF;
  IF pg_has_role('bm_app', 'bm_queue_executor', 'MEMBER') OR
     pg_has_role('bm_worker', 'bm_queue_executor', 'MEMBER') THEN
    RAISE EXCEPTION '034: runtime roles must not assume bm_queue_executor';
  END IF;
END
$migration$;

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;
GRANT USAGE ON SCHEMA bm_auth TO bm_queue_executor;

-- Preserve the approved evidence authorization model while allowing the same
-- exact-location owner delegation for its payroll-sensitivity prerequisite that
-- the helper already recognizes for Evidence. All other chain, actor, assignment,
-- action, field, and freshness constraints remain unchanged.
CREATE OR REPLACE FUNCTION bm.evidence_business_permission_allows(
  row_tenant_id uuid,
  row_location_id uuid,
  required_feature text,
  required_action text,
  required_field text
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  WITH RECURSIVE candidate AS (
    SELECT grant_row.*, membership.user_id, membership.role AS membership_role,
           membership.protected_primary, membership.status AS membership_status
      FROM bm.permission_grants AS grant_row
      JOIN bm.tenant_memberships AS membership
        ON membership.tenant_id = grant_row.tenant_id
       AND membership.id = grant_row.membership_id
     WHERE grant_row.tenant_id = row_tenant_id
       AND membership.status = 'active'
       AND grant_row.revoked_at IS NULL
       AND grant_row.starts_at <= statement_timestamp()
       AND (grant_row.ends_at IS NULL OR statement_timestamp() < grant_row.ends_at)
  ), effective AS (
    SELECT grant_row.*
      FROM candidate AS grant_row
     WHERE grant_row.grant_source = 'role_template'
       AND grant_row.location_id IS NULL
       AND ((grant_row.protected_primary AND grant_row.membership_role = 'primary_owner') OR
            grant_row.membership_role = 'partner')
    UNION
    SELECT child.*
      FROM candidate AS child
      JOIN effective AS parent
        ON parent.membership_id = child.granted_by_membership_id
     WHERE child.grant_source = 'owner_delegation'
       AND parent.can_delegate
       AND parent.feature = child.feature
       AND (
         parent.location_id IS NOT DISTINCT FROM child.location_id OR
         (parent.location_id IS NULL AND child.feature IN ('evidence','payroll') AND
          child.location_id IS NOT NULL)
       )
       AND child.actions <@ parent.actions
       AND (ARRAY['*']::text[] <@ parent.fields OR child.fields <@ parent.fields)
       AND (
         (child.location_id IS NULL AND child.membership_role IN ('primary_owner', 'partner')) OR
         EXISTS (
           SELECT 1 FROM bm.employee_location_assignments AS assignment
            WHERE assignment.tenant_id = child.tenant_id
              AND assignment.employee_membership_id = child.membership_id
              AND assignment.location_id = child.location_id
              AND assignment.location_role = 'manager'
              AND assignment.status = 'active'
              AND assignment.active_from <= CURRENT_DATE
              AND (assignment.active_until IS NULL OR assignment.active_until >= CURRENT_DATE)
         )
       )
  )
  SELECT EXISTS (
    SELECT 1 FROM effective AS grant_row
     WHERE grant_row.user_id = bm.current_actor_id()
       AND grant_row.membership_role IN ('primary_owner', 'partner', 'manager')
       AND grant_row.feature = required_feature
       AND required_action = ANY(grant_row.actions)
       AND (grant_row.location_id IS NULL OR grant_row.location_id = row_location_id)
       AND ('*' = ANY(grant_row.fields) OR required_field = ANY(grant_row.fields))
  )
$$;

ALTER TABLE bm.operation_records
  DROP CONSTRAINT operation_records_kind_check,
  ADD CONSTRAINT operation_records_kind_check
    CHECK (kind IN ('safe_drop','payout'));
ALTER TABLE bm.operation_records
  DROP CONSTRAINT operation_records_retention_record_type_check,
  ADD CONSTRAINT operation_records_retention_record_type_check
    CHECK (retention_record_type IN ('safe_drop','payout'));

CREATE TABLE bm.location_payout_policies (
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  check_number_required boolean NOT NULL DEFAULT false,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, location_id),
  FOREIGN KEY (tenant_id, location_id)
    REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT
);

CREATE TABLE bm.permanent_vendors (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 200),
  created_by_actor_id uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  created_by_support_grant_id uuid,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by_support_grant_id)
    REFERENCES bm.support_grants(tenant_id, id) ON DELETE RESTRICT
);

CREATE TABLE bm.permanent_vendor_locations (
  tenant_id uuid NOT NULL,
  vendor_id uuid NOT NULL,
  location_id uuid NOT NULL,
  linked_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, vendor_id, location_id),
  FOREIGN KEY (tenant_id, vendor_id)
    REFERENCES bm.permanent_vendors(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, location_id)
    REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT
);

CREATE TABLE bm.payout_revisions (
  tenant_id uuid NOT NULL,
  operation_revision_id uuid NOT NULL,
  operation_record_id uuid NOT NULL,
  location_id uuid NOT NULL,
  business_day_id uuid NOT NULL,
  occurred_at timestamptz NOT NULL,
  method text NOT NULL CHECK (method IN ('Cash','Check')),
  purpose text NOT NULL CHECK (purpose IN ('Vendor','Payroll','Owner Expense')),
  amount_minor_units bigint NOT NULL CHECK (amount_minor_units > 0),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  vendor_id uuid,
  other_vendor_name_snapshot text,
  invoice_number text,
  check_number text,
  pay_subject_id uuid,
  PRIMARY KEY (tenant_id, operation_revision_id),
  UNIQUE (tenant_id, location_id, operation_revision_id),
  FOREIGN KEY (tenant_id, location_id, operation_revision_id)
    REFERENCES bm.operation_record_revisions(tenant_id, location_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, location_id, operation_record_id)
    REFERENCES bm.operation_records(tenant_id, location_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, location_id, business_day_id)
    REFERENCES bm.business_days(tenant_id, location_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, vendor_id, location_id)
    REFERENCES bm.permanent_vendor_locations(tenant_id, vendor_id, location_id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, location_id, pay_subject_id)
    REFERENCES bm.employee_location_assignments(tenant_id, location_id, id) ON DELETE RESTRICT,
  CHECK (other_vendor_name_snapshot IS NULL OR
         length(btrim(other_vendor_name_snapshot)) BETWEEN 1 AND 200),
  CHECK (invoice_number IS NULL OR length(btrim(invoice_number)) BETWEEN 1 AND 120),
  CHECK (check_number IS NULL OR length(btrim(check_number)) BETWEEN 1 AND 80),
  CHECK (
    (purpose = 'Vendor' AND invoice_number IS NOT NULL AND
      ((vendor_id IS NOT NULL AND other_vendor_name_snapshot IS NULL) OR
       (vendor_id IS NULL AND other_vendor_name_snapshot IS NOT NULL))) OR
    (purpose <> 'Vendor' AND vendor_id IS NULL AND other_vendor_name_snapshot IS NULL)
  ),
  CHECK ((purpose = 'Payroll') = (pay_subject_id IS NOT NULL)),
  CHECK ((method = 'Cash' AND check_number IS NULL) OR method = 'Check')
);

CREATE INDEX operation_records_payout_current_idx
  ON bm.operation_records
    (tenant_id, location_id, kind, current_state, current_revision_id, id)
  WHERE kind = 'payout';
CREATE INDEX payout_revisions_business_day_idx
  ON bm.payout_revisions
    (tenant_id, location_id, business_day_id, occurred_at,
     operation_record_id, operation_revision_id);
CREATE INDEX payout_revisions_pay_subject_idx
  ON bm.payout_revisions
    (tenant_id, location_id, pay_subject_id, occurred_at, operation_record_id)
  WHERE pay_subject_id IS NOT NULL;
CREATE INDEX permanent_vendor_locations_location_idx
  ON bm.permanent_vendor_locations (tenant_id, location_id, vendor_id);
CREATE INDEX permanent_vendors_name_idx
  ON bm.permanent_vendors (tenant_id, lower(name), id);

CREATE TRIGGER permanent_vendors_immutable
BEFORE UPDATE OR DELETE ON bm.permanent_vendors
FOR EACH ROW EXECUTE FUNCTION bm.reject_operations_immutable_change();
CREATE TRIGGER permanent_vendor_locations_immutable
BEFORE UPDATE OR DELETE ON bm.permanent_vendor_locations
FOR EACH ROW EXECUTE FUNCTION bm.reject_operations_immutable_change();
CREATE TRIGGER payout_revisions_immutable
BEFORE UPDATE OR DELETE ON bm.payout_revisions
FOR EACH ROW EXECUTE FUNCTION bm.reject_operations_immutable_change();

-- The existing deferred head trigger is widened in place. Its identity remains
-- stable for Safe Drop regression/catalog checks while it now proves exactly
-- one kind-correct subtype and rejects mixed subtypes for either operation kind.
CREATE OR REPLACE FUNCTION bm.enforce_safe_drop_current_head()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
  stable_record record;
  safe_rows integer;
  payout_rows integer;
  safe_consistent boolean;
  payout_consistent boolean;
BEGIN
  SELECT record.id, record.location_id, record.kind,
         record.current_revision_id, record.current_version,
         record.current_state
    INTO stable_record
    FROM bm.operation_records AS record
   WHERE record.tenant_id = NEW.tenant_id
     AND record.id = NEW.id;
  IF NOT FOUND THEN RETURN NEW; END IF;

  SELECT count(*)::integer,
         COALESCE(bool_and(
           revision.operation_record_id = stable_record.id AND
           revision.location_id = stable_record.location_id AND
           revision.version = stable_record.current_version AND
           revision.state = stable_record.current_state AND
           subtype.operation_record_id = stable_record.id AND
           subtype.location_id = stable_record.location_id AND
           subtype.business_day_id = revision.business_day_id AND
           subtype.occurred_at = revision.occurred_at
         ), false)
    INTO safe_rows, safe_consistent
    FROM bm.operation_record_revisions AS revision
    JOIN bm.safe_drop_revisions AS subtype
      ON subtype.tenant_id = revision.tenant_id
     AND subtype.operation_revision_id = revision.id
   WHERE revision.tenant_id = NEW.tenant_id
     AND revision.id = stable_record.current_revision_id;

  SELECT count(*)::integer,
         COALESCE(bool_and(
           revision.operation_record_id = stable_record.id AND
           revision.location_id = stable_record.location_id AND
           revision.version = stable_record.current_version AND
           revision.state = stable_record.current_state AND
           subtype.operation_record_id = stable_record.id AND
           subtype.location_id = stable_record.location_id AND
           subtype.business_day_id = revision.business_day_id AND
           subtype.occurred_at = revision.occurred_at
         ), false)
    INTO payout_rows, payout_consistent
    FROM bm.operation_record_revisions AS revision
    JOIN bm.payout_revisions AS subtype
      ON subtype.tenant_id = revision.tenant_id
     AND subtype.operation_revision_id = revision.id
   WHERE revision.tenant_id = NEW.tenant_id
     AND revision.id = stable_record.current_revision_id;

  IF stable_record.kind = 'safe_drop' THEN
    IF safe_rows <> 1 OR NOT safe_consistent OR payout_rows <> 0 THEN
      RAISE EXCEPTION 'safe drop current head requires exactly one kind-consistent subtype revision'
        USING ERRCODE = '23514';
    END IF;
  ELSIF stable_record.kind = 'payout' THEN
    IF payout_rows <> 1 OR NOT payout_consistent OR safe_rows <> 0 THEN
      RAISE EXCEPTION 'payout current head requires exactly one kind-consistent subtype revision'
        USING ERRCODE = '23514';
    END IF;
  ELSE
    RAISE EXCEPTION 'unsupported operation record kind' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;

CREATE FUNCTION bm.create_payout(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_location_id uuid,
  requested_occurred_at timestamptz,
  requested_source_utc_offset_minutes smallint,
  requested_shift_assignment_id uuid,
  requested_notes text,
  requested_evidence_ids uuid[],
  requested_method text,
  requested_purpose text,
  requested_currency text,
  requested_amount_minor_units text,
  requested_vendor_id uuid,
  requested_other_vendor_name text,
  requested_invoice_number text,
  requested_check_number text,
  requested_pay_subject_id uuid,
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
  operations_authority jsonb;
  work_coverage jsonb;
  permission_grant_id uuid;
  permission_grant_version integer;
  employee_location_id uuid;
  work_authority_kind text;
  work_authority_id uuid;
  work_authority_version integer;
  normalized_notes text := COALESCE(requested_notes, '');
  normalized_evidence_ids uuid[];
  validated_evidence_ids uuid[];
  validated_evidence_object_versions integer[];
  normalized_other_vendor_name text := NULLIF(btrim(requested_other_vendor_name), '');
  normalized_invoice_number text := NULLIF(btrim(requested_invoice_number), '');
  normalized_check_number text := NULLIF(btrim(requested_check_number), '');
  amount_value bigint;
  day_row record;
  replay record;
  command_payload jsonb;
  record_id uuid := gen_random_uuid();
  revision_id uuid := gen_random_uuid();
  economic_event_id uuid := gen_random_uuid();
  command_id uuid := gen_random_uuid();
  audit_id uuid := gen_random_uuid();
  outbox_event_id uuid := gen_random_uuid();
  first_saved_at timestamptz := transaction_timestamp();
  original_author_kind text;
  original_author_id uuid;
  actor_kind text;
  retention_version integer;
  check_required boolean;
  result jsonb;
  prior_actor_setting text;
  prior_tenant_setting text;
  prior_support_setting text;
BEGIN
  IF requested_occurred_at IS NULL OR requested_source_utc_offset_minutes IS NULL OR
     requested_method NOT IN ('Cash','Check') OR
     requested_purpose NOT IN ('Vendor','Payroll','Owner Expense') OR
     requested_currency IS NULL OR requested_currency !~ '^[A-Z]{3}$' OR
     requested_amount_minor_units IS NULL OR
     requested_amount_minor_units !~ '^[1-9][0-9]{0,18}$' OR
     length(normalized_notes) > 4000 OR requested_evidence_ids IS NULL OR
     cardinality(requested_evidence_ids) > 20 OR
     array_position(requested_evidence_ids, NULL) IS NOT NULL OR
     (requested_other_vendor_name IS NOT NULL AND
       (normalized_other_vendor_name IS NULL OR length(normalized_other_vendor_name) > 200)) OR
     (requested_invoice_number IS NOT NULL AND
       (normalized_invoice_number IS NULL OR length(normalized_invoice_number) > 120)) OR
     (requested_check_number IS NOT NULL AND
       (normalized_check_number IS NULL OR length(normalized_check_number) > 80)) OR
     (requested_purpose = 'Vendor' AND (
       normalized_invoice_number IS NULL OR
       ((requested_vendor_id IS NULL)::integer +
        (normalized_other_vendor_name IS NULL)::integer) <> 1
     )) OR
     (requested_purpose <> 'Vendor' AND
       (requested_vendor_id IS NOT NULL OR normalized_other_vendor_name IS NOT NULL)) OR
     ((requested_purpose = 'Payroll') <> (requested_pay_subject_id IS NOT NULL)) OR
     (requested_method = 'Cash' AND normalized_check_number IS NOT NULL) THEN
    RAISE EXCEPTION 'invalid payout input' USING ERRCODE = 'BM422';
  END IF;
  BEGIN
    amount_value := requested_amount_minor_units::bigint;
  EXCEPTION WHEN numeric_value_out_of_range THEN
    RAISE EXCEPTION 'payout amount exceeds bigint range' USING ERRCODE = 'BM422';
  END;
  IF amount_value <= 0 THEN
    RAISE EXCEPTION 'payout amount must be positive' USING ERRCODE = 'BM422';
  END IF;

  SELECT COALESCE(array_agg(evidence_id ORDER BY evidence_id), ARRAY[]::uuid[])
    INTO normalized_evidence_ids
    FROM (SELECT DISTINCT unnest(requested_evidence_ids) AS evidence_id) AS normalized;

  SELECT * INTO context
    FROM bm.resolve_schedule_session(requested_session_id, requested_support_grant_id);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'operations session not authorized' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM bm.locations AS location
     WHERE location.tenant_id = context.tenant_id
       AND location.id = requested_location_id
  ) THEN
    RAISE EXCEPTION 'payout create not authorized' USING ERRCODE = '42501';
  END IF;
  operations_authority := bm.resolve_operations_authority(
    context.tenant_id, context.actor_id, context.membership_id, context.membership_role,
    context.support_grant_id, requested_location_id, 'create',
    ARRAY['operations.*']::text[], true, statement_timestamp()
  );
  IF COALESCE((operations_authority->>'allowed')::boolean, false) IS NOT TRUE THEN
    RAISE EXCEPTION 'payout create not authorized' USING ERRCODE = '42501';
  END IF;

  permission_grant_id := NULLIF(operations_authority->>'authorityId','')::uuid;
  permission_grant_version := NULLIF(operations_authority->>'authorityVersion','')::integer;
  employee_location_id := NULLIF(operations_authority->>'employeeLocationId','')::uuid;
  IF context.support_grant_id IS NOT NULL THEN
    original_author_kind := 'support_user';
    original_author_id := context.actor_id;
    actor_kind := 'support';
    work_authority_kind := 'support_grant';
    work_authority_id := context.support_grant_id;
    work_authority_version := permission_grant_version;
    permission_grant_id := NULL;
    permission_grant_version := NULL;
  ELSE
    IF context.membership_id IS NULL THEN
      RAISE EXCEPTION 'tenant membership required' USING ERRCODE = '42501';
    END IF;
    original_author_kind := 'tenant_membership';
    original_author_id := context.membership_id;
    actor_kind := 'user';
    work_authority_kind := 'operations_permission';
    work_authority_id := permission_grant_id;
    work_authority_version := permission_grant_version;

    IF context.membership_role = 'employee' OR requested_shift_assignment_id IS NOT NULL THEN
      work_coverage := bm.evaluate_work_coverage(
        requested_session_id, requested_location_id,
        requested_occurred_at, requested_occurred_at + interval '1 microsecond',
        'create', ARRAY['operations.*']::text[]
      );
      IF COALESCE((work_coverage->>'covered')::boolean, false) IS NOT TRUE THEN
        RAISE EXCEPTION 'approved work coverage required' USING ERRCODE = '42501';
      END IF;
      IF requested_shift_assignment_id IS NOT NULL AND (
        work_coverage->>'authority' IS DISTINCT FROM 'published_assignment' OR
        NULLIF(work_coverage->>'authorityId','')::uuid IS DISTINCT FROM
          requested_shift_assignment_id
      ) THEN
        RAISE EXCEPTION 'asserted shift assignment does not match work authority'
          USING ERRCODE = 'BM422';
      END IF;
      work_authority_kind := work_coverage->>'authority';
      work_authority_id := NULLIF(work_coverage->>'authorityId','')::uuid;
      employee_location_id := NULLIF(work_coverage->>'employeeLocationId','')::uuid;
      IF work_authority_kind = 'published_assignment' THEN
        SELECT assignment.version INTO work_authority_version
          FROM bm.shift_assignments AS assignment
         WHERE assignment.tenant_id = context.tenant_id
           AND assignment.location_id = requested_location_id
           AND assignment.id = work_authority_id;
      ELSE
        SELECT coverage.version INTO work_authority_version
          FROM bm.temporary_coverage_grants AS coverage
         WHERE coverage.tenant_id = context.tenant_id
           AND coverage.location_id = requested_location_id
           AND coverage.id = work_authority_id;
      END IF;
      IF work_authority_version IS NULL THEN
        RAISE EXCEPTION 'work authority unavailable' USING ERRCODE = '42501';
      END IF;
    END IF;
  END IF;

  -- The payout entry point resolves its principal from the authoritative session
  -- parameter. Bridge that resolved identity into the approved evidence policy's
  -- transaction-local context only for the evidence decision, then restore it.
  prior_actor_setting := current_setting('app.actor_id', true);
  prior_tenant_setting := current_setting('app.tenant_id', true);
  prior_support_setting := current_setting('app.support_grant_id', true);
  PERFORM set_config('app.actor_id', context.actor_id::text, true);
  PERFORM set_config('app.tenant_id', context.tenant_id::text, true);
  PERFORM set_config(
    'app.support_grant_id', COALESCE(context.support_grant_id::text, ''), true
  );
  SELECT
      COALESCE(array_agg(candidate.evidence_id ORDER BY candidate.evidence_id), ARRAY[]::uuid[]),
      COALESCE(array_agg(candidate.object_version ORDER BY candidate.evidence_id), ARRAY[]::integer[])
    INTO validated_evidence_ids, validated_evidence_object_versions
    FROM (
      SELECT evidence.id AS evidence_id,
             evidence.current_object_version AS object_version
        FROM bm.evidence_objects AS evidence
        JOIN bm.evidence_object_versions AS version
          ON version.tenant_id = evidence.tenant_id
         AND version.evidence_id = evidence.id
         AND version.object_version = evidence.current_object_version
       WHERE evidence.tenant_id = context.tenant_id
         AND evidence.location_id = requested_location_id
         AND evidence.id = ANY(normalized_evidence_ids)
         AND evidence.purpose = 'entry_attachment'
         AND evidence.sensitivity IN ('operational','payroll','mixed')
         AND evidence.status = 'clean'
         AND bm.evidence_action_authorized(
               evidence.tenant_id, evidence.location_id,
               'view', 'evidence', evidence.sensitivity
             )
    ) AS candidate;
  PERFORM set_config('app.actor_id', COALESCE(prior_actor_setting, ''), true);
  PERFORM set_config('app.tenant_id', COALESCE(prior_tenant_setting, ''), true);
  PERFORM set_config('app.support_grant_id', COALESCE(prior_support_setting, ''), true);
  IF cardinality(validated_evidence_ids) <> cardinality(normalized_evidence_ids) THEN
    RAISE EXCEPTION 'evidence is unavailable for this operation' USING ERRCODE = 'BM404';
  END IF;

  command_payload := jsonb_build_object(
    'location_id', requested_location_id,
    'occurred_at', bm.operations_utc_text(requested_occurred_at),
    'source_utc_offset_minutes', requested_source_utc_offset_minutes,
    'shift_assignment_id', requested_shift_assignment_id,
    'notes', normalized_notes,
    'evidence_ids', to_jsonb(normalized_evidence_ids),
    'method', requested_method, 'purpose', requested_purpose,
    'currency', requested_currency,
    'amount_minor_units', requested_amount_minor_units,
    'vendor_id', requested_vendor_id,
    'other_vendor_name', normalized_other_vendor_name,
    'invoice_number', normalized_invoice_number,
    'check_number', normalized_check_number,
    'pay_subject_id', requested_pay_subject_id
  );
  SELECT * INTO replay FROM bm.reserve_operations_command(
    context.tenant_id, context.actor_id, 'operations.payout.create',
    command_key, command_payload
  );
  IF replay.replayed THEN
    RETURN bm.project_payout_revision(
      context.tenant_id, (replay.stored_response->>'recordId')::uuid,
      (replay.stored_response->>'revisionId')::uuid, context.actor_id,
      context.membership_id, context.membership_role, context.support_grant_id
    );
  END IF;

  SELECT * INTO day_row FROM bm.operations_business_day_for_instant(
    context.tenant_id, requested_location_id, requested_occurred_at, true
  );
  IF NOT FOUND THEN
    RAISE EXCEPTION 'business day unavailable' USING ERRCODE = 'BM503';
  END IF;
  IF requested_currency <> day_row.currency_snapshot THEN
    RAISE EXCEPTION 'payout currency does not match business day currency'
      USING ERRCODE = 'BM422';
  END IF;
  SELECT COALESCE(policy.check_number_required, false)
    INTO check_required
    FROM (SELECT 1) AS singleton
    LEFT JOIN bm.location_payout_policies AS policy
      ON policy.tenant_id = context.tenant_id
     AND policy.location_id = requested_location_id;
  IF requested_method = 'Check' AND check_required AND normalized_check_number IS NULL THEN
    RAISE EXCEPTION 'location policy requires a check number' USING ERRCODE = 'BM422';
  END IF;

  IF requested_vendor_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM bm.permanent_vendor_locations AS link
     WHERE link.tenant_id = context.tenant_id
       AND link.location_id = requested_location_id
       AND link.vendor_id = requested_vendor_id
  ) THEN
    RAISE EXCEPTION 'vendor is unavailable for this location' USING ERRCODE = 'BM404';
  END IF;
  IF requested_pay_subject_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM bm.employee_location_assignments AS assignment
     WHERE assignment.tenant_id = context.tenant_id
       AND assignment.location_id = requested_location_id
       AND assignment.id = requested_pay_subject_id
  ) THEN
    RAISE EXCEPTION 'pay subject is unavailable for this location' USING ERRCODE = 'BM404';
  END IF;

  SELECT COALESCE((
    SELECT policy.version FROM bm.retention_policies AS policy
     WHERE policy.tenant_id = context.tenant_id
       AND policy.record_type = 'payout'
  ), 1) INTO retention_version;

  INSERT INTO bm.economic_events
    (tenant_id, id, location_id, occurred_at, currency, created_at)
  VALUES
    (context.tenant_id, economic_event_id, requested_location_id,
     requested_occurred_at, requested_currency, first_saved_at);
  INSERT INTO bm.operation_records
    (tenant_id, id, location_id, kind, economic_event_id,
     original_author_kind, original_author_id, first_saved_at, source_kind,
     current_revision_id, current_version, current_state,
     retention_record_type, retention_policy_version, created_at, updated_at)
  VALUES
    (context.tenant_id, record_id, requested_location_id, 'payout', economic_event_id,
     original_author_kind, original_author_id, first_saved_at, 'manual',
     revision_id, 1, 'active', 'payout', retention_version,
     first_saved_at, first_saved_at);
  INSERT INTO bm.operation_record_revisions
    (tenant_id, id, location_id, operation_record_id, version,
     actor_user_id, actor_kind, support_grant_id, saved_at, state, change,
     business_day_id, occurred_at, source_utc_offset_minutes,
     employee_location_assignment_id, permission_grant_id, permission_grant_version,
     work_authority_kind, work_authority_id, work_authority_version,
     asserted_shift_assignment_id, command_id, notes)
  VALUES
    (context.tenant_id, revision_id, requested_location_id, record_id, 1,
     context.actor_id, actor_kind, context.support_grant_id, first_saved_at,
     'active', 'created', day_row.id, requested_occurred_at,
     requested_source_utc_offset_minutes, employee_location_id,
     permission_grant_id, permission_grant_version,
     work_authority_kind, work_authority_id, work_authority_version,
     requested_shift_assignment_id, command_id, normalized_notes);
  INSERT INTO bm.payout_revisions
    (tenant_id, operation_revision_id, operation_record_id, location_id,
     business_day_id, occurred_at, method, purpose, amount_minor_units, currency,
     vendor_id, other_vendor_name_snapshot, invoice_number, check_number,
     pay_subject_id)
  VALUES
    (context.tenant_id, revision_id, record_id, requested_location_id,
     day_row.id, requested_occurred_at, requested_method, requested_purpose,
     amount_value, requested_currency, requested_vendor_id,
     normalized_other_vendor_name, normalized_invoice_number,
     normalized_check_number, requested_pay_subject_id);
  INSERT INTO bm.operation_revision_evidence
    (tenant_id, location_id, operation_revision_id, evidence_id,
     evidence_object_version)
  SELECT context.tenant_id, requested_location_id, revision_id,
         validated.evidence_id, validated.evidence_object_version
    FROM unnest(validated_evidence_ids, validated_evidence_object_versions)
      AS validated(evidence_id, evidence_object_version)
   ORDER BY validated.evidence_id;

  -- Generic audit metadata deliberately omits payout amount, pay subject,
  -- notes, evidence, vendor, invoice, and check number.
  INSERT INTO bm.audit_events
    (tenant_id, id, location_id, actor_id, actor_kind, support_grant_id,
     action, record_type, record_id, record_version, details)
  VALUES
    (context.tenant_id, audit_id, requested_location_id, context.actor_id,
     actor_kind, context.support_grant_id, 'operations.payout.created',
     'payout', record_id, 1,
     jsonb_build_object(
       'actual_actor_id', context.actor_id, 'actor_kind', actor_kind,
       'support_grant_id', context.support_grant_id,
       'original_author_kind', original_author_kind,
       'original_author_id', original_author_id,
       'tenant_id', context.tenant_id, 'location_id', requested_location_id,
       'record_id', record_id, 'revision_id', revision_id, 'version', 1,
       'permission_grant_id', permission_grant_id,
       'permission_grant_version', permission_grant_version,
       'work_authority_kind', work_authority_kind,
       'work_authority_id', work_authority_id,
       'work_authority_version', work_authority_version,
       'shift_assignment_id', requested_shift_assignment_id,
       'business_date', to_char(day_row.business_date, 'YYYY-MM-DD'),
       'command_id', command_id,
       'idempotency_key_hash', encode(sha256(convert_to(command_key, 'UTF8')), 'hex')
     ));
  INSERT INTO bm.outbox_events
    (tenant_id, id, location_id, aggregate_type, aggregate_id,
     aggregate_version, event_type, schema_version, actor, causation_id,
     payload, occurred_at)
  VALUES
    (context.tenant_id, outbox_event_id, requested_location_id, 'payout',
     record_id, 1, 'operation.changed.v1', 1,
     jsonb_build_object('id', context.actor_id, 'kind', actor_kind,
                        'support_grant_id', context.support_grant_id),
     command_id,
     jsonb_build_object(
       'record_id', record_id, 'record_kind', 'payout',
       'previous_version', NULL, 'new_version', 1,
       'affected_periods', jsonb_build_array(jsonb_build_object(
         'location_id', requested_location_id,
         'business_date', to_char(day_row.business_date, 'YYYY-MM-DD'),
         'pnc_window_id', NULL, 'pnc_machine_ids', '[]'::jsonb
       )), 'change', 'created'
     ), first_saved_at);

  PERFORM bm.complete_operations_command(
    context.tenant_id, context.actor_id, 'operations.payout.create', command_key,
    jsonb_build_object('recordId', record_id, 'revisionId', revision_id,
                       'economicEventId', economic_event_id,
                       'auditId', audit_id, 'outboxEventId', outbox_event_id,
                       'commandId', command_id)
  );
  result := bm.project_payout_revision(
    context.tenant_id, record_id, revision_id, context.actor_id,
    context.membership_id, context.membership_role, context.support_grant_id
  );
  RETURN result;
END
$$;

CREATE FUNCTION bm.get_payout(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_location_id uuid,
  requested_record_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  context record;
  authority jsonb;
  live_authority jsonb;
  record_row record;
  current_business_date date;
BEGIN
  SELECT * INTO context FROM bm.resolve_schedule_session(
    requested_session_id, requested_support_grant_id
  );
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM bm.locations AS location
     WHERE location.tenant_id = context.tenant_id
       AND location.id = requested_location_id
  ) THEN RETURN NULL; END IF;
  authority := bm.resolve_operations_authority(
    context.tenant_id, context.actor_id, context.membership_id,
    context.membership_role, context.support_grant_id, requested_location_id,
    'view', ARRAY['operations.*']::text[], false, statement_timestamp()
  );
  IF COALESCE((authority->>'allowed')::boolean, false) IS NOT TRUE THEN RETURN NULL; END IF;
  SELECT record.id, record.current_revision_id, day.business_date INTO record_row
    FROM bm.operation_records AS record
    JOIN bm.operation_record_revisions AS revision
      ON revision.tenant_id = record.tenant_id
     AND revision.operation_record_id = record.id
     AND revision.id = record.current_revision_id
     AND revision.version = record.current_version
    JOIN bm.business_days AS day
      ON day.tenant_id = revision.tenant_id
     AND day.location_id = revision.location_id
     AND day.id = revision.business_day_id
   WHERE record.tenant_id = context.tenant_id
     AND record.location_id = requested_location_id
     AND record.id = requested_record_id
     AND record.kind = 'payout';
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF context.support_grant_id IS NULL AND context.membership_role = 'employee' THEN
    live_authority := bm.evaluate_live_subject_fact_at(
      context.tenant_id, context.membership_id, requested_location_id,
      'view', ARRAY['operations.*']::text[], statement_timestamp()
    );
    IF COALESCE((live_authority->>'allowed')::boolean, false) IS NOT TRUE THEN RETURN NULL; END IF;
    SELECT derived.business_date INTO current_business_date
      FROM bm.operations_business_day_for_instant(
        context.tenant_id, requested_location_id, statement_timestamp(), false
      ) AS derived;
    IF record_row.business_date NOT IN (current_business_date, current_business_date - 1) THEN
      RETURN NULL;
    END IF;
  END IF;
  RETURN bm.project_payout_revision(
    context.tenant_id, record_row.id, record_row.current_revision_id,
    context.actor_id, context.membership_id, context.membership_role,
    context.support_grant_id
  );
END
$$;


CREATE FUNCTION bm.enforce_payout_revision_consistency()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
  authoritative record;
  policy_requires_check boolean;
BEGIN
  SELECT record.kind, record.location_id AS record_location_id,
         record.economic_event_id, revision.operation_record_id,
         revision.location_id, revision.business_day_id,
         revision.occurred_at, day.currency_snapshot AS business_day_currency,
         economic.currency AS economic_event_currency
    INTO authoritative
    FROM bm.operation_record_revisions AS revision
    JOIN bm.operation_records AS record
      ON record.tenant_id = revision.tenant_id
     AND record.id = NEW.operation_record_id
    JOIN bm.business_days AS day
      ON day.tenant_id = revision.tenant_id
     AND day.location_id = revision.location_id
     AND day.id = revision.business_day_id
    JOIN bm.economic_events AS economic
      ON economic.tenant_id = record.tenant_id
     AND economic.location_id = record.location_id
     AND economic.id = record.economic_event_id
   WHERE revision.tenant_id = NEW.tenant_id
     AND revision.id = NEW.operation_revision_id;

  IF NOT FOUND OR authoritative.kind <> 'payout' OR
     authoritative.operation_record_id <> NEW.operation_record_id OR
     authoritative.location_id <> NEW.location_id OR
     authoritative.record_location_id <> NEW.location_id OR
     authoritative.business_day_id <> NEW.business_day_id OR
     authoritative.occurred_at <> NEW.occurred_at THEN
    RAISE EXCEPTION 'payout subtype must match its generic revision and stable record'
      USING ERRCODE = '23514';
  END IF;
  IF NEW.currency <> authoritative.business_day_currency OR
     NEW.currency <> authoritative.economic_event_currency THEN
    RAISE EXCEPTION 'payout subtype currency must match its frozen business day and economic event'
      USING ERRCODE = '23514';
  END IF;
  SELECT COALESCE(policy.check_number_required, false)
    INTO policy_requires_check
    FROM (SELECT 1) AS singleton
    LEFT JOIN bm.location_payout_policies AS policy
      ON policy.tenant_id = NEW.tenant_id
     AND policy.location_id = NEW.location_id;
  IF NEW.method = 'Check' AND policy_requires_check AND NEW.check_number IS NULL THEN
    RAISE EXCEPTION 'location policy requires a check number' USING ERRCODE = 'BM422';
  END IF;
  RETURN NEW;
END
$$;

CREATE CONSTRAINT TRIGGER payout_revisions_identity_consistent
AFTER INSERT ON bm.payout_revisions
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION bm.enforce_payout_revision_consistency();

DO $rls$
DECLARE
  table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY[
    'location_payout_policies', 'permanent_vendors',
    'permanent_vendor_locations', 'payout_revisions'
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

GRANT SELECT, INSERT, UPDATE ON bm.location_payout_policies TO bm_queue_executor;
GRANT SELECT, INSERT ON bm.permanent_vendors, bm.permanent_vendor_locations,
  bm.payout_revisions TO bm_queue_executor;

CREATE FUNCTION bm.payout_payroll_private_authorized(
  context_tenant_id uuid,
  context_actor_id uuid,
  context_membership_id uuid,
  context_membership_role text,
  context_support_grant_id uuid,
  requested_location_id uuid
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT CASE WHEN context_support_grant_id IS NOT NULL THEN EXISTS (
    SELECT 1
      FROM bm.support_grants AS support
      JOIN bm_auth.platform_administrators AS administrator
        ON administrator.user_id = support.administrator_user_id
       AND administrator.status = 'active'
     WHERE support.tenant_id = context_tenant_id
       AND support.id = context_support_grant_id
       AND support.administrator_user_id = context_actor_id
       AND support.status = 'approved'
       AND support.scope_contract_version = 1
       AND support.starts_at <= statement_timestamp()
       AND statement_timestamp() < support.ends_at
       AND requested_location_id = ANY(support.locations)
       AND 'operations' = ANY(support.record_types)
       AND 'payroll' = ANY(support.record_types)
       AND 'view' = ANY(support.public_actions)
       AND ('*' = ANY(support.public_fields) OR
            'payroll.*' = ANY(support.public_fields))
  ) ELSE EXISTS (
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
         AND permission.feature = 'payroll'
         AND permission.membership_role = 'primary_owner'
         AND permission.protected_primary
      UNION
      SELECT child.* FROM candidate AS child
        JOIN effective AS parent
          ON parent.membership_id = child.granted_by_membership_id
       WHERE child.grant_source = 'owner_delegation'
         AND parent.can_delegate
         AND parent.feature = child.feature
         AND child.feature = 'payroll'
         AND (parent.location_id IS NULL OR parent.location_id = child.location_id)
         AND child.actions <@ parent.actions
         AND ('*' = ANY(parent.fields) OR child.fields <@ parent.fields)
         AND (
           child.membership_role = 'partner' OR
           EXISTS (
             SELECT 1 FROM bm.employee_location_assignments AS assignment
              WHERE assignment.tenant_id = child.tenant_id
                AND assignment.employee_membership_id = child.membership_id
                AND assignment.location_id = requested_location_id
                AND child.location_id = requested_location_id
                AND assignment.location_role = 'manager'
                AND assignment.status = 'active'
                AND assignment.active_from <=
                    (statement_timestamp() AT TIME ZONE (
                      SELECT location.timezone FROM bm.locations AS location
                       WHERE location.tenant_id = child.tenant_id
                         AND location.id = requested_location_id
                    ))::date
                AND (assignment.active_until IS NULL OR assignment.active_until >=
                    (statement_timestamp() AT TIME ZONE (
                      SELECT location.timezone FROM bm.locations AS location
                       WHERE location.tenant_id = child.tenant_id
                         AND location.id = requested_location_id
                    ))::date)
           )
         )
    )
    SELECT 1 FROM effective AS permission
     WHERE permission.membership_id = context_membership_id
       AND permission.user_id = context_actor_id
       AND permission.membership_role = context_membership_role
       AND (permission.location_id IS NULL OR
            permission.location_id = requested_location_id)
       AND 'view' = ANY(permission.actions)
       AND ('*' = ANY(permission.fields) OR
            'payroll.*' = ANY(permission.fields))
  ) END
$$;

CREATE FUNCTION bm.project_payout_revision(
  resolved_tenant_id uuid,
  resolved_record_id uuid,
  resolved_revision_id uuid,
  context_actor_id uuid,
  context_membership_id uuid,
  context_membership_role text,
  context_support_grant_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  row_data record;
  evidence_ids jsonb;
  private_allowed boolean;
  common jsonb;
BEGIN
  SELECT record.*, revision.version AS revision_version,
         revision.saved_at, revision.occurred_at,
         revision.asserted_shift_assignment_id, revision.state,
         revision.notes, day.business_date, payout.method, payout.purpose,
         payout.amount_minor_units, payout.currency, payout.vendor_id,
         payout.other_vendor_name_snapshot, payout.invoice_number,
         payout.check_number, payout.pay_subject_id
    INTO row_data
    FROM bm.operation_records AS record
    JOIN bm.operation_record_revisions AS revision
      ON revision.tenant_id = record.tenant_id
     AND revision.operation_record_id = record.id
     AND revision.id = resolved_revision_id
    JOIN bm.payout_revisions AS payout
      ON payout.tenant_id = revision.tenant_id
     AND payout.operation_revision_id = revision.id
    JOIN bm.business_days AS day
      ON day.tenant_id = revision.tenant_id
     AND day.id = revision.business_day_id
   WHERE record.tenant_id = resolved_tenant_id
     AND record.id = resolved_record_id
     AND record.kind = 'payout';
  IF NOT FOUND THEN RETURN NULL; END IF;

  IF row_data.purpose = 'Payroll' THEN
    private_allowed := bm.payout_payroll_private_authorized(
      resolved_tenant_id, context_actor_id, context_membership_id,
      context_membership_role, context_support_grant_id, row_data.location_id
    );
    IF NOT private_allowed AND row_data.original_author_kind = 'tenant_membership' AND
       row_data.original_author_id = context_membership_id THEN
      RETURN jsonb_build_object(
        'id', row_data.id, 'tenantId', row_data.tenant_id,
        'locationId', row_data.location_id, 'version', row_data.revision_version,
        'originalAuthorId', row_data.original_author_id,
        'createdAt', bm.operations_utc_text(row_data.first_saved_at),
        'updatedAt', bm.operations_utc_text(row_data.saved_at),
        'occurredAt', bm.operations_utc_text(row_data.occurred_at),
        'businessDate', to_char(row_data.business_date, 'YYYY-MM-DD'),
        'shiftAssignmentId', row_data.asserted_shift_assignment_id,
        'editableUntil', bm.operations_utc_text(row_data.first_saved_at + interval '36 hours'),
        'sourceKind', row_data.source_kind, 'status', row_data.state,
        'economicEventId', row_data.economic_event_id,
        'method', row_data.method,
        'amount', jsonb_build_object('currency', row_data.currency,
                                     'minorUnits', row_data.amount_minor_units::text),
        'purpose', 'Payroll', 'projection', 'creator_amount'
      );
    ELSIF NOT private_allowed THEN
      RETURN jsonb_build_object(
        'id', row_data.id, 'version', row_data.revision_version,
        'originalAuthorId', row_data.original_author_id,
        'businessDate', to_char(row_data.business_date, 'YYYY-MM-DD'),
        'status', row_data.state, 'purpose', 'Payroll',
        'projection', 'restricted'
      );
    END IF;
  END IF;

  SELECT COALESCE(jsonb_agg(link.evidence_id ORDER BY link.evidence_id), '[]'::jsonb)
    INTO evidence_ids
    FROM bm.operation_revision_evidence AS link
   WHERE link.tenant_id = resolved_tenant_id
     AND link.operation_revision_id = resolved_revision_id;
  common := jsonb_build_object(
    'id', row_data.id, 'tenantId', row_data.tenant_id,
    'locationId', row_data.location_id, 'version', row_data.revision_version,
    'originalAuthorId', row_data.original_author_id,
    'createdAt', bm.operations_utc_text(row_data.first_saved_at),
    'updatedAt', bm.operations_utc_text(row_data.saved_at),
    'occurredAt', bm.operations_utc_text(row_data.occurred_at),
    'businessDate', to_char(row_data.business_date, 'YYYY-MM-DD'),
    'shiftAssignmentId', row_data.asserted_shift_assignment_id,
    'editableUntil', bm.operations_utc_text(row_data.first_saved_at + interval '36 hours'),
    'sourceKind', row_data.source_kind, 'status', row_data.state,
    'economicEventId', row_data.economic_event_id,
    'notes', row_data.notes, 'evidenceIds', evidence_ids,
    'method', row_data.method, 'purpose', row_data.purpose,
    'amount', jsonb_build_object('currency', row_data.currency,
                                 'minorUnits', row_data.amount_minor_units::text),
    'projection', 'authorized'
  );
  RETURN common || jsonb_strip_nulls(jsonb_build_object(
    'vendor', CASE
      WHEN row_data.vendor_id IS NOT NULL THEN jsonb_build_object('vendorId', row_data.vendor_id)
      WHEN row_data.other_vendor_name_snapshot IS NOT NULL THEN
        jsonb_build_object('otherName', row_data.other_vendor_name_snapshot)
      ELSE NULL END,
    'invoiceNumber', row_data.invoice_number,
    'checkNumber', row_data.check_number,
    'paySubjectId', row_data.pay_subject_id
  ));
END
$$;

CREATE FUNCTION bm.list_payouts(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_location_id uuid,
  requested_business_date date,
  after_occurred_at timestamptz,
  after_record_id uuid,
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
  authority jsonb;
  live_authority jsonb;
  day_row record;
  current_business_date date;
  page_items jsonb;
  page_has_more boolean;
  next_occurred_at timestamptz;
  next_record_id uuid;
BEGIN
  IF requested_limit IS NULL OR requested_limit < 1 OR requested_limit > 100 OR
     (after_occurred_at IS NULL) <> (after_record_id IS NULL) THEN
    RAISE EXCEPTION 'invalid payout page request' USING ERRCODE = 'BM422';
  END IF;
  SELECT * INTO context FROM bm.resolve_schedule_session(
    requested_session_id, requested_support_grant_id
  );
  IF NOT FOUND THEN
    RAISE EXCEPTION 'operations read not authorized' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM bm.locations AS location
     WHERE location.tenant_id = context.tenant_id
       AND location.id = requested_location_id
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
  IF context.support_grant_id IS NULL AND context.membership_role = 'employee' THEN
    live_authority := bm.evaluate_live_subject_fact_at(
      context.tenant_id, context.membership_id, requested_location_id,
      'view', ARRAY['operations.*']::text[], statement_timestamp()
    );
    IF COALESCE((live_authority->>'allowed')::boolean, false) IS NOT TRUE THEN
      RAISE EXCEPTION 'current live access required' USING ERRCODE = '42501';
    END IF;
    SELECT derived.business_date INTO current_business_date
      FROM bm.operations_business_day_for_instant(
        context.tenant_id, requested_location_id, statement_timestamp(), false
      ) AS derived;
    IF requested_business_date NOT IN (current_business_date, current_business_date - 1) THEN
      RAISE EXCEPTION 'employee day selection not authorized' USING ERRCODE = '42501';
    END IF;
  END IF;
  SELECT * INTO day_row FROM bm.operations_business_day_for_date(
    context.tenant_id, requested_location_id, requested_business_date, false
  );
  IF NOT FOUND THEN
    RAISE EXCEPTION 'business day unavailable' USING ERRCODE = 'BM503';
  END IF;

  WITH current_heads AS MATERIALIZED (
    SELECT record.id AS operation_record_id,
           revision.id AS revision_id,
           revision.occurred_at, revision.business_day_id, revision.state
      FROM bm.operation_records AS record
      JOIN bm.operation_record_revisions AS revision
        ON revision.tenant_id = record.tenant_id
       AND revision.operation_record_id = record.id
       AND revision.id = record.current_revision_id
       AND revision.version = record.current_version
     WHERE record.tenant_id = context.tenant_id
       AND record.location_id = requested_location_id
       AND record.kind = 'payout'
  ), day_heads AS (
    SELECT * FROM current_heads
     WHERE business_day_id = day_row.id AND state = 'active'
  ), page AS (
    SELECT day_heads.*, row_number() OVER (
             ORDER BY day_heads.occurred_at, day_heads.operation_record_id
           ) AS page_number
      FROM day_heads
     WHERE after_occurred_at IS NULL OR
           (day_heads.occurred_at, day_heads.operation_record_id) >
           (after_occurred_at, after_record_id)
     ORDER BY day_heads.occurred_at, day_heads.operation_record_id
     LIMIT requested_limit + 1
  ), selected AS (
    SELECT * FROM page WHERE page_number <= requested_limit
  ), projected AS (
    SELECT selected.page_number, selected.occurred_at,
           selected.operation_record_id,
           bm.project_payout_revision(
             context.tenant_id, selected.operation_record_id,
             selected.revision_id, context.actor_id, context.membership_id,
             context.membership_role, context.support_grant_id
           ) AS item
      FROM selected
  )
  SELECT COALESCE((
           SELECT jsonb_agg(projected.item ORDER BY projected.page_number)
             FROM projected
         ), '[]'::jsonb),
         (SELECT count(*) > requested_limit FROM page),
         (SELECT page.occurred_at FROM page
           WHERE page.page_number = requested_limit),
         (SELECT page.operation_record_id FROM page
           WHERE page.page_number = requested_limit)
    INTO page_items, page_has_more, next_occurred_at, next_record_id;

  RETURN jsonb_build_object(
    'items', page_items,
    'hasMore', page_has_more,
    'nextKey', CASE WHEN page_has_more THEN jsonb_build_object(
      'occurredAt', bm.operations_utc_text(next_occurred_at),
      'recordId', next_record_id
    ) ELSE NULL END
  );
END
$$;

CREATE FUNCTION bm.create_permanent_vendor(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_name text,
  requested_location_ids uuid[],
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
  authority jsonb;
  location_id uuid;
  normalized_name text := NULLIF(btrim(requested_name), '');
  normalized_location_ids uuid[];
  replay record;
  command_payload jsonb;
  vendor_id uuid := gen_random_uuid();
  audit_id uuid := gen_random_uuid();
  result jsonb;
BEGIN
  IF normalized_name IS NULL OR length(normalized_name) > 200 OR
     requested_location_ids IS NULL OR cardinality(requested_location_ids) = 0 OR
     array_position(requested_location_ids, NULL) IS NOT NULL THEN
    RAISE EXCEPTION 'invalid permanent vendor input' USING ERRCODE = 'BM422';
  END IF;
  SELECT array_agg(candidate ORDER BY candidate)
    INTO normalized_location_ids
    FROM (SELECT DISTINCT unnest(requested_location_ids) AS candidate) AS normalized;
  IF cardinality(normalized_location_ids) <> cardinality(requested_location_ids) THEN
    RAISE EXCEPTION 'permanent vendor locations must be unique' USING ERRCODE = 'BM422';
  END IF;

  SELECT * INTO context FROM bm.resolve_schedule_session(
    requested_session_id, requested_support_grant_id
  );
  IF NOT FOUND THEN
    RAISE EXCEPTION 'operations session not authorized' USING ERRCODE = '42501';
  END IF;
  FOREACH location_id IN ARRAY normalized_location_ids LOOP
    IF NOT EXISTS (
      SELECT 1 FROM bm.locations AS location
       WHERE location.tenant_id = context.tenant_id
         AND location.id = location_id
    ) THEN
      RAISE EXCEPTION 'permanent vendor creation not authorized' USING ERRCODE = '42501';
    END IF;
    authority := bm.resolve_operations_authority(
      context.tenant_id, context.actor_id, context.membership_id,
      context.membership_role, context.support_grant_id, location_id,
      'settings', ARRAY['operations.vendors']::text[], true,
      statement_timestamp()
    );
    IF COALESCE((authority->>'allowed')::boolean, false) IS NOT TRUE THEN
      RAISE EXCEPTION 'permanent vendor creation not authorized' USING ERRCODE = '42501';
    END IF;
  END LOOP;

  command_payload := jsonb_build_object(
    'name', normalized_name, 'location_ids', to_jsonb(normalized_location_ids)
  );
  SELECT * INTO replay FROM bm.reserve_operations_command(
    context.tenant_id, context.actor_id, 'operations.vendor.create',
    command_key, command_payload
  );
  IF replay.replayed THEN RETURN replay.stored_response; END IF;

  INSERT INTO bm.permanent_vendors
    (tenant_id, id, name, created_by_actor_id, created_by_support_grant_id)
  VALUES
    (context.tenant_id, vendor_id, normalized_name, context.actor_id,
     context.support_grant_id);
  INSERT INTO bm.permanent_vendor_locations (tenant_id, vendor_id, location_id)
  SELECT context.tenant_id, vendor_id, candidate
    FROM unnest(normalized_location_ids) AS candidate
   ORDER BY candidate;
  INSERT INTO bm.audit_events
    (tenant_id, id, location_id, actor_id, actor_kind, support_grant_id,
     action, record_type, record_id, record_version, details)
  VALUES
    (context.tenant_id, audit_id, normalized_location_ids[1], context.actor_id,
     CASE WHEN context.support_grant_id IS NULL THEN 'user' ELSE 'support' END,
     context.support_grant_id, 'operations.vendor.created', 'vendor',
     vendor_id, 1,
     jsonb_build_object(
       'actual_actor_id', context.actor_id,
       'support_grant_id', context.support_grant_id,
       'tenant_id', context.tenant_id, 'vendor_id', vendor_id,
       'location_ids', to_jsonb(normalized_location_ids),
       'command_operation', 'operations.vendor.create'
     ));
  result := jsonb_build_object(
    'id', vendor_id, 'tenantId', context.tenant_id,
    'name', normalized_name, 'locationIds', to_jsonb(normalized_location_ids),
    'version', 1
  );
  PERFORM bm.complete_operations_command(
    context.tenant_id, context.actor_id, 'operations.vendor.create',
    command_key, result
  );
  RETURN result;
END
$$;

ALTER FUNCTION bm.enforce_safe_drop_current_head() OWNER TO bm_queue_executor;
ALTER FUNCTION bm.enforce_payout_revision_consistency() OWNER TO bm_queue_executor;
ALTER FUNCTION bm.payout_payroll_private_authorized(uuid, uuid, uuid, text, uuid, uuid)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.project_payout_revision(uuid, uuid, uuid, uuid, uuid, text, uuid)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.create_payout(uuid, uuid, uuid, timestamptz, smallint, uuid,
  text, uuid[], text, text, text, text, uuid, text, text, text, uuid, text)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.get_payout(uuid, uuid, uuid, uuid) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.list_payouts(uuid, uuid, uuid, date, timestamptz, uuid, integer)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.create_permanent_vendor(uuid, uuid, text, uuid[], text)
  OWNER TO bm_queue_executor;

REVOKE ALL ON FUNCTION bm.enforce_payout_revision_consistency()
  FROM PUBLIC, bm_app, bm_worker;
REVOKE ALL ON FUNCTION bm.payout_payroll_private_authorized(uuid, uuid, uuid, text, uuid, uuid)
  FROM PUBLIC, bm_app, bm_worker;
REVOKE ALL ON FUNCTION bm.project_payout_revision(uuid, uuid, uuid, uuid, uuid, text, uuid)
  FROM PUBLIC, bm_app, bm_worker;
REVOKE ALL ON FUNCTION bm.create_payout(uuid, uuid, uuid, timestamptz, smallint, uuid,
  text, uuid[], text, text, text, text, uuid, text, text, text, uuid, text)
  FROM PUBLIC, bm_worker;
REVOKE ALL ON FUNCTION bm.get_payout(uuid, uuid, uuid, uuid)
  FROM PUBLIC, bm_worker;
REVOKE ALL ON FUNCTION bm.list_payouts(uuid, uuid, uuid, date, timestamptz, uuid, integer)
  FROM PUBLIC, bm_worker;
REVOKE ALL ON FUNCTION bm.create_permanent_vendor(uuid, uuid, text, uuid[], text)
  FROM PUBLIC, bm_worker;

GRANT EXECUTE ON FUNCTION bm.create_payout(uuid, uuid, uuid, timestamptz, smallint, uuid,
  text, uuid[], text, text, text, text, uuid, text, text, text, uuid, text)
  TO bm_app;
GRANT EXECUTE ON FUNCTION bm.get_payout(uuid, uuid, uuid, uuid) TO bm_app;
GRANT EXECUTE ON FUNCTION bm.list_payouts(uuid, uuid, uuid, date, timestamptz, uuid, integer)
  TO bm_app;
GRANT EXECUTE ON FUNCTION bm.create_permanent_vendor(uuid, uuid, text, uuid[], text)
  TO bm_app;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
