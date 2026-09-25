-- BM-017 POS report and evidenced-sales Foundation.
-- Adds persistence and restricted application functions only; no HTTP, UI,
-- extraction, reconciliation, reporting export, accounting, or PNC behavior.

DO $migration$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bm_queue_executor') THEN
    RAISE EXCEPTION '044 requires the reviewed bm_queue_executor role';
  END IF;
  IF pg_has_role('bm_app', 'bm_queue_executor', 'MEMBER') OR
     pg_has_role('bm_worker', 'bm_queue_executor', 'MEMBER') THEN
    RAISE EXCEPTION '044: runtime roles must not assume bm_queue_executor';
  END IF;
END
$migration$;

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;
GRANT USAGE ON SCHEMA bm_auth TO bm_queue_executor;

CREATE TABLE bm.pos_reports (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  location_id uuid NOT NULL,
  business_day_id uuid NOT NULL,
  business_date date NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  evidence_id uuid NOT NULL,
  evidence_object_version integer NOT NULL CHECK (evidence_object_version > 0),
  submitted_by_actor_id uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  submitted_at timestamptz NOT NULL,
  shift_assignment_id uuid,
  supersedes_id uuid,
  receipt text NOT NULL CHECK (receipt IN ('received','replaced','rejected')),
  review text NOT NULL DEFAULT 'not_reviewed'
    CHECK (review IN ('not_reviewed','acknowledged','needs_followup')),
  is_current boolean NOT NULL,
  override_note text,
  command_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, location_id, id),
  UNIQUE (tenant_id, location_id, business_date, version),
  FOREIGN KEY (tenant_id, location_id)
    REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, location_id, business_day_id)
    REFERENCES bm.business_days(tenant_id, location_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, evidence_id, evidence_object_version)
    REFERENCES bm.evidence_object_versions(tenant_id, evidence_id, object_version) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, location_id, shift_assignment_id)
    REFERENCES bm.shift_assignments(tenant_id, location_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, location_id, supersedes_id)
    REFERENCES bm.pos_reports(tenant_id, location_id, id) ON DELETE RESTRICT,
  CHECK ((version = 1) = (supersedes_id IS NULL)),
  CHECK ((shift_assignment_id IS NULL) = (override_note IS NOT NULL)),
  CHECK (override_note IS NULL OR length(btrim(override_note)) BETWEEN 1 AND 4000)
);

CREATE UNIQUE INDEX pos_reports_current_head_idx
  ON bm.pos_reports (tenant_id, location_id, business_date)
  WHERE is_current;
CREATE INDEX pos_reports_exact_read_idx
  ON bm.pos_reports (tenant_id, location_id, id)
  INCLUDE (version, is_current, business_date);
CREATE INDEX pos_reports_evidence_idx
  ON bm.pos_reports (tenant_id, evidence_id, evidence_object_version, id);

CREATE FUNCTION bm.evidenced_sales_categories_canonical(categories jsonb)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog
AS $$
  SELECT categories IS NOT NULL
     AND jsonb_typeof(categories) = 'array'
     AND NOT EXISTS (
       SELECT 1
         FROM jsonb_array_elements(categories) AS item(value)
        WHERE jsonb_typeof(item.value) <> 'object'
           OR jsonb_typeof(item.value->'amount') <> 'object'
           OR COALESCE(item.value->'amount'->>'minor_units', '') !~ '^(0|[1-9][0-9]{0,18})$'
           OR CASE
                WHEN COALESCE(item.value->'amount'->>'minor_units', '') ~ '^(0|[1-9][0-9]{0,18})$'
                THEN (item.value->'amount'->>'minor_units')::numeric(19,0) > 9223372036854775807
                ELSE true
              END
     )
$$;

CREATE TABLE bm.evidenced_sales (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  location_id uuid NOT NULL,
  business_day_id uuid NOT NULL,
  business_date date NOT NULL,
  report_id uuid NOT NULL,
  report_version integer NOT NULL CHECK (report_version > 0),
  source_evidence_id uuid NOT NULL,
  source_evidence_object_version integer NOT NULL CHECK (source_evidence_object_version > 0),
  gross_currency text NOT NULL CHECK (gross_currency ~ '^[A-Z]{3}$'),
  gross_minor_units numeric(19,0) NOT NULL CHECK (gross_minor_units >= 0 AND gross_minor_units <= 9223372036854775807),
  void_currency text,
  void_minor_units numeric(19,0) CHECK (void_minor_units IS NULL OR (void_minor_units >= 0 AND void_minor_units <= 9223372036854775807)),
  categories jsonb NOT NULL CHECK (bm.evidenced_sales_categories_canonical(categories)),
  submitted_by_actor_id uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  submitted_at timestamptz NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  status text NOT NULL DEFAULT 'accepted' CHECK (status = 'accepted'),
  command_id uuid NOT NULL,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, location_id, id),
  UNIQUE (tenant_id, report_id, report_version, source_evidence_id, source_evidence_object_version),
  FOREIGN KEY (tenant_id, location_id)
    REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, location_id, business_day_id)
    REFERENCES bm.business_days(tenant_id, location_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, location_id, report_id)
    REFERENCES bm.pos_reports(tenant_id, location_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, source_evidence_id, source_evidence_object_version)
    REFERENCES bm.evidence_object_versions(tenant_id, evidence_id, object_version) ON DELETE RESTRICT,
  CHECK ((void_currency IS NULL) = (void_minor_units IS NULL)),
  CHECK (void_currency IS NULL OR void_currency = gross_currency)
);

CREATE INDEX evidenced_sales_report_idx
  ON bm.evidenced_sales (tenant_id, location_id, report_id, report_version, id);

ALTER TABLE bm.pos_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE bm.pos_reports FORCE ROW LEVEL SECURITY;
ALTER TABLE bm.evidenced_sales ENABLE ROW LEVEL SECURITY;
ALTER TABLE bm.evidenced_sales FORCE ROW LEVEL SECURITY;
CREATE POLICY pos_reports_executor_access ON bm.pos_reports
  TO bm_queue_executor USING (true) WITH CHECK (true);
CREATE POLICY evidenced_sales_executor_access ON bm.evidenced_sales
  TO bm_queue_executor USING (true) WITH CHECK (true);
REVOKE ALL ON TABLE bm.pos_reports, bm.evidenced_sales FROM bm_app, bm_worker, PUBLIC;
GRANT SELECT, INSERT, UPDATE ON bm.pos_reports TO bm_queue_executor;
GRANT SELECT, INSERT ON bm.evidenced_sales TO bm_queue_executor;
GRANT SELECT ON bm.locations, bm.business_days, bm.evidence_objects, bm.evidence_object_versions,
  bm.shift_assignments, bm.shift_assignment_responsibilities, bm.employee_location_assignments,
  bm.schedule_versions TO bm_queue_executor;
GRANT SELECT, INSERT, UPDATE ON bm.idempotency_records TO bm_queue_executor;
GRANT SELECT, INSERT ON bm.audit_events, bm.outbox_events, bm.outbox_deliveries TO bm_queue_executor;

CREATE FUNCTION bm.project_pos_report(report_row bm.pos_reports)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT jsonb_build_object(
    'id', report_row.id,
    'version', report_row.version,
    'business_date', to_char(report_row.business_date, 'YYYY-MM-DD'),
    'evidence_id', report_row.evidence_id,
    'evidence_version', report_row.evidence_object_version,
    'submitted_by', report_row.submitted_by_actor_id,
    'submitted_at', bm.operations_utc_text(report_row.submitted_at),
    'shift_assignment_id', report_row.shift_assignment_id,
    'receipt', report_row.receipt,
    'review', report_row.review,
    'supersedes_id', report_row.supersedes_id
  )
$$;

CREATE FUNCTION bm.pos_report_context_authorized(
  context_tenant_id uuid,
  context_actor_id uuid,
  context_membership_id uuid,
  context_membership_role text,
  context_support_grant_id uuid,
  requested_location_id uuid,
  requested_action text
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT COALESCE((bm.resolve_operations_authority(
    context_tenant_id, context_actor_id, context_membership_id, context_membership_role,
    context_support_grant_id, requested_location_id, requested_action,
    ARRAY['operations.*']::text[], false, statement_timestamp()
  )->>'allowed')::boolean, false)
$$;

CREATE FUNCTION bm.submit_pos_report(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_location_id uuid,
  requested_business_date date,
  requested_shift_assignment_id uuid,
  requested_evidence_id uuid,
  requested_evidence_version integer,
  requested_replaces_report_id uuid,
  requested_override_note text,
  requested_expected_replaced_version integer,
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
  day_row record;
  evidence_row record;
  assignment_row record;
  replaced_row bm.pos_reports%ROWTYPE;
  replay record;
  command_payload jsonb;
  report_row bm.pos_reports%ROWTYPE;
  report_id uuid := gen_random_uuid();
  command_id uuid := gen_random_uuid();
  audit_id uuid := gen_random_uuid();
  outbox_event_id uuid := gen_random_uuid();
  submitted_at timestamptz := transaction_timestamp();
  next_version integer := 1;
  result jsonb;
BEGIN
  IF requested_business_date IS NULL OR requested_evidence_id IS NULL OR
     requested_evidence_version IS NULL OR requested_evidence_version < 1 OR
     (requested_replaces_report_id IS NULL) <> (requested_expected_replaced_version IS NULL) THEN
    RAISE EXCEPTION 'invalid POS report input' USING ERRCODE = 'BM422';
  END IF;
  IF requested_shift_assignment_id IS NULL AND
     (requested_override_note IS NULL OR length(btrim(requested_override_note)) = 0 OR
      length(requested_override_note) > 4000) THEN
    RAISE EXCEPTION 'override note is required without a responsible shift assignment'
      USING ERRCODE = 'BM422';
  END IF;

  SELECT * INTO context
    FROM bm.resolve_schedule_session(requested_session_id, requested_support_grant_id);
  IF NOT FOUND THEN RAISE EXCEPTION 'POS report session not authorized' USING ERRCODE = '42501'; END IF;

  IF NOT bm.pos_report_context_authorized(
    context.tenant_id, context.actor_id, context.membership_id, context.membership_role,
    context.support_grant_id, requested_location_id,
    CASE WHEN requested_shift_assignment_id IS NULL THEN 'approve' ELSE 'create' END
  ) THEN
    RAISE EXCEPTION 'POS report submission not authorized' USING ERRCODE = '42501';
  END IF;

  command_payload := jsonb_build_object(
    'location_id', requested_location_id,
    'business_date', to_char(requested_business_date, 'YYYY-MM-DD'),
    'shift_assignment_id', requested_shift_assignment_id,
    'evidence_id', requested_evidence_id,
    'evidence_version', requested_evidence_version,
    'replaces_report_id', requested_replaces_report_id,
    'override_note', requested_override_note,
    'expected_replaced_version', requested_expected_replaced_version
  );
  SELECT * INTO replay FROM bm.reserve_operations_command(
    context.tenant_id, context.actor_id, 'pos_report.submit', command_key, command_payload
  );
  IF replay.replayed THEN RETURN replay.stored_response; END IF;

  SELECT * INTO day_row FROM bm.operations_business_day_for_date(
    context.tenant_id, requested_location_id, requested_business_date, true
  );

  SELECT evidence.*, version.object_version INTO evidence_row
    FROM bm.evidence_objects AS evidence
    JOIN bm.evidence_object_versions AS version
      ON version.tenant_id = evidence.tenant_id
     AND version.evidence_id = evidence.id
     AND version.object_version = requested_evidence_version
   WHERE evidence.tenant_id = context.tenant_id
     AND evidence.location_id = requested_location_id
     AND evidence.id = requested_evidence_id
     AND evidence.current_object_version = requested_evidence_version
     AND evidence.purpose = 'pos_report'
     AND evidence.sensitivity = 'operational'
     AND evidence.status = 'clean'
   FOR UPDATE OF evidence;
  IF NOT FOUND THEN RAISE EXCEPTION 'POS report evidence unavailable' USING ERRCODE = 'BM404'; END IF;

  IF requested_shift_assignment_id IS NOT NULL THEN
    SELECT assignment.* INTO assignment_row
      FROM bm.shift_assignments AS assignment
      JOIN bm.schedule_versions AS schedule
        ON schedule.tenant_id = assignment.tenant_id
       AND schedule.location_id = assignment.location_id
       AND schedule.id = assignment.schedule_version_id
      JOIN bm.shift_assignment_responsibilities AS responsibility
        ON responsibility.tenant_id = assignment.tenant_id
       AND responsibility.shift_assignment_id = assignment.id
       AND responsibility.responsibility = 'pos_report'
     WHERE assignment.tenant_id = context.tenant_id
       AND assignment.location_id = requested_location_id
       AND assignment.id = requested_shift_assignment_id
       AND assignment.local_assignment_date = requested_business_date
       AND assignment.state = 'published'
       AND schedule.status = 'published'
     FOR UPDATE OF assignment;
    IF NOT FOUND THEN RAISE EXCEPTION 'responsible POS shift unavailable' USING ERRCODE = '42501'; END IF;
    IF context.support_grant_id IS NULL THEN
      IF NOT EXISTS (
        SELECT 1 FROM bm.employee_location_assignments AS employee_location
         WHERE employee_location.tenant_id = context.tenant_id
           AND employee_location.location_id = requested_location_id
           AND employee_location.id = assignment_row.employee_location_assignment_id
           AND employee_location.employee_membership_id = context.membership_id
      ) THEN
        RAISE EXCEPTION 'actor is not the responsible POS assignee' USING ERRCODE = '42501';
      END IF;
    END IF;
  END IF;

  IF requested_replaces_report_id IS NOT NULL THEN
    SELECT * INTO replaced_row
      FROM bm.pos_reports AS report
     WHERE report.tenant_id = context.tenant_id
       AND report.location_id = requested_location_id
       AND report.id = requested_replaces_report_id
       AND report.is_current
     FOR UPDATE;
    IF NOT FOUND OR replaced_row.version <> requested_expected_replaced_version OR
       replaced_row.business_date <> requested_business_date THEN
      RAISE EXCEPTION 'POS report current head conflict' USING ERRCODE = 'BM409';
    END IF;
    next_version := replaced_row.version + 1;
    UPDATE bm.pos_reports
       SET is_current = false, receipt = 'replaced'
     WHERE tenant_id = context.tenant_id
       AND location_id = requested_location_id
       AND id = replaced_row.id;
  ELSIF EXISTS (
    SELECT 1 FROM bm.pos_reports AS report
     WHERE report.tenant_id = context.tenant_id
       AND report.location_id = requested_location_id
       AND report.business_date = requested_business_date
       AND report.is_current
     FOR UPDATE
  ) THEN
    RAISE EXCEPTION 'POS report current head already exists' USING ERRCODE = 'BM409';
  END IF;

  INSERT INTO bm.pos_reports
    (tenant_id, id, location_id, business_day_id, business_date, version,
     evidence_id, evidence_object_version, submitted_by_actor_id, submitted_at,
     shift_assignment_id, supersedes_id, receipt, review, is_current,
     override_note, command_id)
  VALUES
    (context.tenant_id, report_id, requested_location_id, day_row.id,
     requested_business_date, next_version, requested_evidence_id,
     requested_evidence_version, context.actor_id, submitted_at,
     requested_shift_assignment_id, requested_replaces_report_id, 'received',
     'not_reviewed', true, NULLIF(btrim(requested_override_note), ''), command_id)
  RETURNING * INTO report_row;

  INSERT INTO bm.audit_events
    (tenant_id, id, location_id, actor_id, actor_kind, support_grant_id,
     action, record_type, record_id, record_version, details)
  VALUES
    (context.tenant_id, audit_id, requested_location_id, context.actor_id,
     CASE WHEN context.support_grant_id IS NULL THEN 'user' ELSE 'support' END,
     context.support_grant_id, 'pos.report.submitted', 'pos_report',
     report_id, next_version,
     jsonb_build_object(
       'tenant_id', context.tenant_id,
       'location_id', requested_location_id,
       'business_date', to_char(requested_business_date, 'YYYY-MM-DD'),
       'report_id', report_id,
       'report_version', next_version,
       'evidence_id', requested_evidence_id,
       'evidence_version', requested_evidence_version,
       'supersedes_id', requested_replaces_report_id,
       'shift_assignment_id', requested_shift_assignment_id,
       'override_note_present', requested_shift_assignment_id IS NULL
     ));

  INSERT INTO bm.outbox_events
    (tenant_id, id, location_id, aggregate_type, aggregate_id, aggregate_version,
     event_type, schema_version, actor, causation_id, payload, occurred_at)
  VALUES
    (context.tenant_id, outbox_event_id, requested_location_id, 'pos_report',
     report_id, next_version, 'pos.report.submitted.v1', 1,
     jsonb_build_object('id', context.actor_id,
       'kind', CASE WHEN context.support_grant_id IS NULL THEN 'user' ELSE 'support' END,
       'support_grant_id', context.support_grant_id),
     command_id,
     jsonb_build_object(
       'report_id', report_id,
       'report_version', next_version,
       'supersedes_id', requested_replaces_report_id,
       'window_id', NULL,
       'affected_periods', jsonb_build_array(jsonb_build_object(
         'location_id', requested_location_id,
         'business_date', to_char(requested_business_date, 'YYYY-MM-DD'),
         'pnc_window_id', NULL,
         'pnc_machine_ids', '[]'::jsonb
       ))
     ), submitted_at);
  INSERT INTO bm.outbox_deliveries (tenant_id, event_id, consumer)
  VALUES (context.tenant_id, outbox_event_id, 'foundation-worker');

  result := bm.project_pos_report(report_row);
  PERFORM bm.complete_operations_command(
    context.tenant_id, context.actor_id, 'pos_report.submit', command_key, result
  );
  RETURN result;
END
$$;

CREATE FUNCTION bm.get_pos_report(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_location_id uuid,
  requested_report_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  context record;
  report_row bm.pos_reports%ROWTYPE;
BEGIN
  SELECT * INTO context FROM bm.resolve_schedule_session(
    requested_session_id, requested_support_grant_id
  );
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF NOT bm.pos_report_context_authorized(
    context.tenant_id, context.actor_id, context.membership_id, context.membership_role,
    context.support_grant_id, requested_location_id, 'view'
  ) THEN RETURN NULL; END IF;
  SELECT * INTO report_row
    FROM bm.pos_reports AS report
   WHERE report.tenant_id = context.tenant_id
     AND report.location_id = requested_location_id
     AND report.id = requested_report_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  RETURN bm.project_pos_report(report_row);
END
$$;

CREATE FUNCTION bm.record_evidenced_sales(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_location_id uuid,
  requested_business_date date,
  requested_report_id uuid,
  requested_report_version integer,
  requested_gross_currency text,
  requested_gross_minor_units text,
  requested_void_currency text,
  requested_void_minor_units text,
  requested_categories jsonb,
  requested_evidence_id uuid,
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
  day_row record;
  report_row bm.pos_reports%ROWTYPE;
  evidence_row bm.evidence_objects%ROWTYPE;
  replay record;
  command_payload jsonb;
  sales_id uuid := gen_random_uuid();
  command_id uuid := gen_random_uuid();
  audit_id uuid := gen_random_uuid();
  outbox_event_id uuid := gen_random_uuid();
  submitted_at timestamptz := transaction_timestamp();
  gross_value numeric(19,0);
  void_value numeric(19,0);
  inserted_sales boolean := false;
  existing_sales bm.evidenced_sales%ROWTYPE;
  result jsonb;
BEGIN
  IF requested_business_date IS NULL OR requested_report_id IS NULL OR
     requested_report_version IS NULL OR requested_report_version < 1 OR
     requested_evidence_id IS NULL OR requested_gross_currency !~ '^[A-Z]{3}$' OR
     requested_gross_minor_units !~ '^(0|[1-9][0-9]{0,18})$' OR
     requested_gross_minor_units::numeric(19,0) > 9223372036854775807 OR
     requested_categories IS NULL OR jsonb_typeof(requested_categories) <> 'array' THEN
    RAISE EXCEPTION 'invalid evidenced sales input' USING ERRCODE = 'BM422';
  END IF;
  IF (requested_void_currency IS NULL) <> (requested_void_minor_units IS NULL) OR
     (requested_void_currency IS NOT NULL AND
      (requested_void_currency <> requested_gross_currency OR
       requested_void_minor_units !~ '^(0|[1-9][0-9]{0,18})$' OR
       requested_void_minor_units::numeric(19,0) > 9223372036854775807)) THEN
    RAISE EXCEPTION 'invalid void total' USING ERRCODE = 'BM422';
  END IF;
  gross_value := requested_gross_minor_units::numeric(19,0);
  IF requested_void_minor_units IS NOT NULL THEN
    void_value := requested_void_minor_units::numeric(19,0);
  END IF;
  IF EXISTS (
    SELECT 1
      FROM jsonb_array_elements(requested_categories) AS item(value)
     WHERE jsonb_typeof(item.value) <> 'object'
        OR NOT (item.value ? 'category_id')
        OR NOT (item.value ? 'amount')
        OR (item.value->>'category_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
        OR jsonb_typeof(item.value->'amount') <> 'object'
        OR (item.value->'amount'->>'currency') IS DISTINCT FROM requested_gross_currency
        OR COALESCE(item.value->'amount'->>'minor_units', '') !~ '^(0|[1-9][0-9]{0,18})$'
        OR CASE
             WHEN COALESCE(item.value->'amount'->>'minor_units', '') ~ '^(0|[1-9][0-9]{0,18})$'
             THEN (item.value->'amount'->>'minor_units')::numeric(19,0) > 9223372036854775807
             ELSE true
           END
  ) OR (
    SELECT count(*) <> count(DISTINCT item.value->>'category_id')
      FROM jsonb_array_elements(requested_categories) AS item(value)
  ) THEN
    RAISE EXCEPTION 'invalid evidenced sales categories' USING ERRCODE = 'BM422';
  END IF;

  SELECT * INTO context
    FROM bm.resolve_schedule_session(requested_session_id, requested_support_grant_id);
  IF NOT FOUND THEN RAISE EXCEPTION 'sales session not authorized' USING ERRCODE = '42501'; END IF;
  IF NOT bm.pos_report_context_authorized(
    context.tenant_id, context.actor_id, context.membership_id, context.membership_role,
    context.support_grant_id, requested_location_id, 'create'
  ) THEN
    RAISE EXCEPTION 'sales record not authorized' USING ERRCODE = '42501';
  END IF;

  command_payload := jsonb_build_object(
    'location_id', requested_location_id,
    'business_date', to_char(requested_business_date, 'YYYY-MM-DD'),
    'report_id', requested_report_id,
    'report_version', requested_report_version,
    'gross_sales', jsonb_build_object('currency', requested_gross_currency,
      'minor_units', requested_gross_minor_units),
    'void_total', CASE WHEN requested_void_minor_units IS NULL THEN NULL ELSE
      jsonb_build_object('currency', requested_void_currency,
        'minor_units', requested_void_minor_units) END,
    'categories', requested_categories,
    'evidence_id', requested_evidence_id
  );
  SELECT * INTO replay FROM bm.reserve_operations_command(
    context.tenant_id, context.actor_id, 'sales.record_evidenced', command_key, command_payload
  );
  IF replay.replayed THEN RETURN replay.stored_response; END IF;

  SELECT * INTO day_row FROM bm.operations_business_day_for_date(
    context.tenant_id, requested_location_id, requested_business_date, true
  );
  IF requested_gross_currency <> day_row.currency_snapshot THEN
    RAISE EXCEPTION 'sales currency does not match business day currency' USING ERRCODE = 'BM422';
  END IF;

  SELECT * INTO report_row
    FROM bm.pos_reports AS report
   WHERE report.tenant_id = context.tenant_id
     AND report.location_id = requested_location_id
     AND report.id = requested_report_id
     AND report.version = requested_report_version
     AND report.business_date = requested_business_date
     AND report.is_current
     AND report.receipt = 'received'
   FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'current POS report unavailable for sales' USING ERRCODE = 'BM409'; END IF;

  SELECT * INTO evidence_row
    FROM bm.evidence_objects AS evidence
   WHERE evidence.tenant_id = context.tenant_id
     AND evidence.location_id = requested_location_id
     AND evidence.id = requested_evidence_id
     AND evidence.id = report_row.evidence_id
     AND evidence.current_object_version = report_row.evidence_object_version
     AND evidence.purpose = 'pos_report'
     AND evidence.status = 'clean'
   FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'sales source evidence unavailable' USING ERRCODE = 'BM404'; END IF;

  INSERT INTO bm.evidenced_sales
    (tenant_id, id, location_id, business_day_id, business_date, report_id,
     report_version, source_evidence_id, source_evidence_object_version,
     gross_currency, gross_minor_units, void_currency, void_minor_units,
     categories, submitted_by_actor_id, submitted_at, command_id)
  VALUES
    (context.tenant_id, sales_id, requested_location_id, day_row.id,
     requested_business_date, requested_report_id, requested_report_version,
     requested_evidence_id, report_row.evidence_object_version,
     requested_gross_currency, gross_value, requested_void_currency, void_value,
     requested_categories, context.actor_id, submitted_at, command_id)
  ON CONFLICT (tenant_id, report_id, report_version, source_evidence_id, source_evidence_object_version)
  DO NOTHING
  RETURNING id INTO sales_id;
  inserted_sales := FOUND;

  IF NOT inserted_sales THEN
    SELECT * INTO existing_sales
      FROM bm.evidenced_sales AS existing
     WHERE existing.tenant_id = context.tenant_id
       AND existing.location_id = requested_location_id
       AND existing.report_id = requested_report_id
       AND existing.report_version = requested_report_version
       AND existing.source_evidence_id = requested_evidence_id
       AND existing.source_evidence_object_version = report_row.evidence_object_version;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'sales source identity conflict'
        USING ERRCODE = 'BM409', CONSTRAINT = 'evidenced_sales_source_state_conflict';
    END IF;
    IF existing_sales.gross_currency IS DISTINCT FROM requested_gross_currency OR
       existing_sales.gross_minor_units IS DISTINCT FROM gross_value OR
       existing_sales.void_currency IS DISTINCT FROM requested_void_currency OR
       existing_sales.void_minor_units IS DISTINCT FROM void_value OR
       existing_sales.categories IS DISTINCT FROM requested_categories THEN
      RAISE EXCEPTION 'sales source economic values conflict'
        USING ERRCODE = 'BM409', CONSTRAINT = 'evidenced_sales_source_state_conflict';
    END IF;
    sales_id := existing_sales.id;
  END IF;

  IF inserted_sales THEN
    INSERT INTO bm.audit_events
      (tenant_id, id, location_id, actor_id, actor_kind, support_grant_id,
       action, record_type, record_id, record_version, details)
    VALUES
      (context.tenant_id, audit_id, requested_location_id, context.actor_id,
       CASE WHEN context.support_grant_id IS NULL THEN 'user' ELSE 'support' END,
       context.support_grant_id, 'sales.evidenced.recorded', 'evidenced_sales',
       sales_id, 1,
       jsonb_build_object(
         'tenant_id', context.tenant_id,
         'location_id', requested_location_id,
         'business_date', to_char(requested_business_date, 'YYYY-MM-DD'),
         'report_id', requested_report_id,
         'report_version', requested_report_version,
         'evidence_id', requested_evidence_id
       ));

    INSERT INTO bm.outbox_events
      (tenant_id, id, location_id, aggregate_type, aggregate_id, aggregate_version,
       event_type, schema_version, actor, causation_id, payload, occurred_at)
    VALUES
      (context.tenant_id, outbox_event_id, requested_location_id, 'evidenced_sales',
       sales_id, 1, 'operation.changed.v1', 1,
       jsonb_build_object('id', context.actor_id,
         'kind', CASE WHEN context.support_grant_id IS NULL THEN 'user' ELSE 'support' END,
         'support_grant_id', context.support_grant_id),
       command_id,
       jsonb_build_object(
         'record_id', sales_id,
         'record_kind', 'evidenced_sales',
         'previous_version', NULL,
         'new_version', 1,
         'affected_periods', jsonb_build_array(jsonb_build_object(
           'location_id', requested_location_id,
           'business_date', to_char(requested_business_date, 'YYYY-MM-DD'),
           'pnc_window_id', NULL,
           'pnc_machine_ids', '[]'::jsonb
         )),
         'change', 'created'
       ), submitted_at);
    INSERT INTO bm.outbox_deliveries (tenant_id, event_id, consumer)
    VALUES (context.tenant_id, outbox_event_id, 'foundation-worker');
  END IF;

  result := jsonb_build_object(
    'id', sales_id,
    'version', 1,
    'status', 'accepted',
    'request_id', CASE WHEN inserted_sales THEN command_id ELSE existing_sales.command_id END
  );
  PERFORM bm.complete_operations_command(
    context.tenant_id, context.actor_id, 'sales.record_evidenced', command_key, result
  );
  RETURN result;
END
$$;

ALTER FUNCTION bm.project_pos_report(bm.pos_reports) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.evidenced_sales_categories_canonical(jsonb) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.pos_report_context_authorized(uuid,uuid,uuid,text,uuid,uuid,text)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.submit_pos_report(uuid,uuid,uuid,date,uuid,uuid,integer,uuid,text,integer,text)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.get_pos_report(uuid,uuid,uuid,uuid) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.record_evidenced_sales(uuid,uuid,uuid,date,uuid,integer,text,text,text,text,jsonb,uuid,text)
  OWNER TO bm_queue_executor;

REVOKE ALL ON FUNCTION bm.project_pos_report(bm.pos_reports) FROM PUBLIC;
REVOKE ALL ON FUNCTION bm.evidenced_sales_categories_canonical(jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION bm.pos_report_context_authorized(uuid,uuid,uuid,text,uuid,uuid,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION bm.submit_pos_report(uuid,uuid,uuid,date,uuid,uuid,integer,uuid,text,integer,text)
  FROM PUBLIC;
REVOKE ALL ON FUNCTION bm.get_pos_report(uuid,uuid,uuid,uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION bm.record_evidenced_sales(uuid,uuid,uuid,date,uuid,integer,text,text,text,text,jsonb,uuid,text)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bm.submit_pos_report(uuid,uuid,uuid,date,uuid,uuid,integer,uuid,text,integer,text)
  TO bm_app;
GRANT EXECUTE ON FUNCTION bm.get_pos_report(uuid,uuid,uuid,uuid) TO bm_app;
GRANT EXECUTE ON FUNCTION bm.record_evidenced_sales(uuid,uuid,uuid,date,uuid,integer,text,text,text,text,jsonb,uuid,text)
  TO bm_app;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
