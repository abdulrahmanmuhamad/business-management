-- MG-04 Operations Foundation slice for BM-012 Safe Drops.
-- Migrations 001-031 are immutable history. This migration intentionally adds
-- no HTTP route, payout/workforce/allocation/advance storage, PNC reconciliation,
-- accounting mapping, journal, ledger, or P&L behavior.

DO $migration$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bm_queue_executor') THEN
    RAISE EXCEPTION '032 requires the reviewed bm_queue_executor role';
  END IF;
  IF pg_has_role('bm_app', 'bm_queue_executor', 'MEMBER') OR
     pg_has_role('bm_worker', 'bm_queue_executor', 'MEMBER') THEN
    RAISE EXCEPTION '032: runtime roles must not assume bm_queue_executor';
  END IF;
END
$migration$;

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;
GRANT USAGE ON SCHEMA bm_auth TO bm_queue_executor;

-- Preserve location identity in the Safe Drop fact foreign key without
-- weakening the original tenant-scoped primary key.
ALTER TABLE bm.pnc_machines
  ADD CONSTRAINT pnc_machines_tenant_location_id_key
  UNIQUE (tenant_id, location_id, id);

-- The legacy outbox stores the frozen event envelope across relational columns.
-- MG-04 adds the two envelope fields that were not previously persisted. Earlier
-- event families remain nullable; every operation.changed.v1 row is complete.
ALTER TABLE bm.outbox_events
  ADD COLUMN actor jsonb,
  ADD COLUMN causation_id uuid,
  ADD CONSTRAINT outbox_operation_changed_envelope_check CHECK (
    event_type <> 'operation.changed.v1' OR
    (actor IS NOT NULL AND causation_id IS NOT NULL)
  );

CREATE TABLE bm.business_days (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  location_id uuid NOT NULL,
  business_date date NOT NULL,
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  timezone_snapshot text NOT NULL CHECK (length(btrim(timezone_snapshot)) > 0),
  business_day_cutoff_snapshot time NOT NULL,
  currency_snapshot text NOT NULL CHECK (currency_snapshot ~ '^[A-Z]{3}$'),
  currency_precision_snapshot smallint NOT NULL CHECK (currency_precision_snapshot BETWEEN 0 AND 9),
  location_configuration_version integer NOT NULL CHECK (location_configuration_version > 0),
  snapshot_version integer NOT NULL DEFAULT 1 CHECK (snapshot_version > 0),
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, location_id, id),
  UNIQUE (tenant_id, location_id, business_date),
  FOREIGN KEY (tenant_id, location_id)
    REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT,
  CHECK (ends_at > starts_at)
);

CREATE TABLE bm.economic_events (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  location_id uuid NOT NULL,
  occurred_at timestamptz NOT NULL,
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, location_id)
    REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT
);

CREATE TABLE bm.operation_records (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  location_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind = 'safe_drop'),
  economic_event_id uuid NOT NULL,
  original_author_kind text NOT NULL
    CHECK (original_author_kind IN ('tenant_membership','support_user')),
  original_author_id uuid NOT NULL,
  first_saved_at timestamptz NOT NULL,
  source_kind text NOT NULL CHECK (source_kind IN ('manual','validated_import')),
  current_revision_id uuid NOT NULL,
  current_version integer NOT NULL CHECK (current_version > 0),
  current_state text NOT NULL CHECK (current_state IN ('active','cancelled')),
  retention_record_type text NOT NULL CHECK (retention_record_type = 'safe_drop'),
  retention_policy_version integer NOT NULL CHECK (retention_policy_version > 0),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, location_id, id),
  UNIQUE (tenant_id, economic_event_id),
  FOREIGN KEY (tenant_id, location_id)
    REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, location_id, economic_event_id)
    REFERENCES bm.economic_events(tenant_id, location_id, id) ON DELETE RESTRICT,
  CHECK (created_at = first_saved_at AND updated_at >= created_at)
);

CREATE TABLE bm.operation_record_revisions (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  location_id uuid NOT NULL,
  operation_record_id uuid NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  predecessor_revision_id uuid,
  actor_user_id uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  actor_kind text NOT NULL CHECK (actor_kind IN ('user','support')),
  support_grant_id uuid,
  saved_at timestamptz NOT NULL,
  state text NOT NULL CHECK (state IN ('active','cancelled')),
  change text NOT NULL CHECK (change IN ('created','corrected','cancelled')),
  business_day_id uuid NOT NULL,
  occurred_at timestamptz NOT NULL,
  source_utc_offset_minutes smallint NOT NULL CHECK (source_utc_offset_minutes BETWEEN -840 AND 840),
  employee_location_assignment_id uuid,
  permission_grant_id uuid,
  permission_grant_version integer CHECK (permission_grant_version IS NULL OR permission_grant_version > 0),
  work_authority_kind text NOT NULL CHECK (work_authority_kind IN (
    'operations_permission','published_assignment','temporary_coverage','support_grant'
  )),
  work_authority_id uuid NOT NULL,
  work_authority_version integer NOT NULL CHECK (work_authority_version > 0),
  asserted_shift_assignment_id uuid,
  command_id uuid NOT NULL,
  notes text NOT NULL DEFAULT '' CHECK (length(notes) <= 4000),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, location_id, id),
  UNIQUE (tenant_id, operation_record_id, version),
  UNIQUE (tenant_id, operation_record_id, id),
  UNIQUE (tenant_id, operation_record_id, id, version),
  FOREIGN KEY (tenant_id, location_id, operation_record_id)
    REFERENCES bm.operation_records(tenant_id, location_id, id)
    DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY (tenant_id, location_id, business_day_id)
    REFERENCES bm.business_days(tenant_id, location_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, operation_record_id, predecessor_revision_id)
    REFERENCES bm.operation_record_revisions(tenant_id, operation_record_id, id)
    ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, support_grant_id)
    REFERENCES bm.support_grants(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, location_id, employee_location_assignment_id)
    REFERENCES bm.employee_location_assignments(tenant_id, location_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, permission_grant_id)
    REFERENCES bm.permission_grants(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, location_id, asserted_shift_assignment_id)
    REFERENCES bm.shift_assignments(tenant_id, location_id, id) ON DELETE RESTRICT,
  CHECK ((version = 1) = (predecessor_revision_id IS NULL)),
  CHECK ((actor_kind = 'support') = (support_grant_id IS NOT NULL))
);

ALTER TABLE bm.operation_records
  ADD CONSTRAINT operation_records_current_revision_fk
  FOREIGN KEY (tenant_id, id, current_revision_id, current_version)
  REFERENCES bm.operation_record_revisions(tenant_id, operation_record_id, id, version)
  DEFERRABLE INITIALLY DEFERRED;

CREATE TABLE bm.safe_drop_revisions (
  tenant_id uuid NOT NULL,
  operation_revision_id uuid NOT NULL,
  operation_record_id uuid NOT NULL,
  location_id uuid NOT NULL,
  business_day_id uuid NOT NULL,
  category text NOT NULL CHECK (category IN ('PNC Safe','Reg Safe','Liquid Cash')),
  amount_minor_units bigint NOT NULL CHECK (amount_minor_units > 0),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  occurred_at timestamptz NOT NULL,
  pnc_machine_id uuid,
  pnc_machine_version integer,
  pnc_machine_label_snapshot text,
  pnc_machine_external_reference_snapshot text,
  pnc_machine_active_from_snapshot timestamptz,
  pnc_machine_active_until_snapshot timestamptz,
  PRIMARY KEY (tenant_id, operation_revision_id),
  UNIQUE (tenant_id, location_id, operation_revision_id),
  FOREIGN KEY (tenant_id, location_id, operation_revision_id)
    REFERENCES bm.operation_record_revisions(tenant_id, location_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, location_id, operation_record_id)
    REFERENCES bm.operation_records(tenant_id, location_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, location_id, business_day_id)
    REFERENCES bm.business_days(tenant_id, location_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, location_id, pnc_machine_id)
    REFERENCES bm.pnc_machines(tenant_id, location_id, id) ON DELETE RESTRICT,
  CHECK (
    (category = 'PNC Safe' AND pnc_machine_id IS NOT NULL AND
      pnc_machine_version IS NOT NULL AND pnc_machine_version > 0 AND
      pnc_machine_label_snapshot IS NOT NULL AND length(btrim(pnc_machine_label_snapshot)) > 0 AND
      pnc_machine_active_from_snapshot IS NOT NULL) OR
    (category <> 'PNC Safe' AND pnc_machine_id IS NULL AND
      pnc_machine_version IS NULL AND pnc_machine_label_snapshot IS NULL AND
      pnc_machine_external_reference_snapshot IS NULL AND
      pnc_machine_active_from_snapshot IS NULL AND pnc_machine_active_until_snapshot IS NULL)
  ),
  CHECK (pnc_machine_active_until_snapshot IS NULL OR
         pnc_machine_active_until_snapshot > pnc_machine_active_from_snapshot)
);

CREATE TABLE bm.operation_revision_evidence (
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  operation_revision_id uuid NOT NULL,
  evidence_id uuid NOT NULL,
  evidence_object_version integer NOT NULL CHECK (evidence_object_version > 0),
  linked_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, operation_revision_id, evidence_id),
  FOREIGN KEY (tenant_id, location_id, operation_revision_id)
    REFERENCES bm.operation_record_revisions(tenant_id, location_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, evidence_id, evidence_object_version)
    REFERENCES bm.evidence_object_versions(tenant_id, evidence_id, object_version) ON DELETE RESTRICT
);

CREATE INDEX business_days_interval_idx
  ON bm.business_days (tenant_id, location_id, starts_at, ends_at, id);
CREATE INDEX operation_records_current_location_idx
  ON bm.operation_records (tenant_id, location_id, current_state, current_revision_id, id);
CREATE INDEX operation_records_original_author_idx
  ON bm.operation_records
    (tenant_id, original_author_kind, original_author_id, first_saved_at, id);
CREATE INDEX operation_revisions_visible_head_idx
  ON bm.operation_record_revisions
    (tenant_id, location_id, operation_record_id, version DESC, id DESC)
  INCLUDE (saved_at, business_day_id, state, occurred_at);
CREATE INDEX operation_revisions_lineage_idx
  ON bm.operation_record_revisions
    (tenant_id, operation_record_id, predecessor_revision_id, version);
CREATE INDEX safe_drop_pnc_window_idx
  ON bm.safe_drop_revisions
    (tenant_id, location_id, pnc_machine_id, occurred_at, operation_record_id, operation_revision_id)
  WHERE category = 'PNC Safe';
CREATE INDEX operation_revision_evidence_object_idx
  ON bm.operation_revision_evidence
    (tenant_id, evidence_id, evidence_object_version, operation_revision_id);

CREATE FUNCTION bm.reject_operations_immutable_change()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  RAISE EXCEPTION '% rows are immutable', TG_TABLE_NAME USING ERRCODE = '55000';
END
$$;

CREATE FUNCTION bm.guard_operation_record_head()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
  successor record;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'operation records cannot be deleted' USING ERRCODE = '55000';
  END IF;
  IF (NEW.tenant_id, NEW.id, NEW.location_id, NEW.kind, NEW.economic_event_id,
      NEW.original_author_kind, NEW.original_author_id, NEW.first_saved_at,
      NEW.source_kind, NEW.retention_record_type, NEW.retention_policy_version,
      NEW.created_at) IS DISTINCT FROM
     (OLD.tenant_id, OLD.id, OLD.location_id, OLD.kind, OLD.economic_event_id,
      OLD.original_author_kind, OLD.original_author_id, OLD.first_saved_at,
      OLD.source_kind, OLD.retention_record_type, OLD.retention_policy_version,
      OLD.created_at) THEN
    RAISE EXCEPTION 'operation identity, provenance, first save, economic event and retention are immutable'
      USING ERRCODE = '55000';
  END IF;
  IF NEW.current_version <> OLD.current_version + 1 OR
     NEW.current_revision_id = OLD.current_revision_id OR
     NEW.updated_at < OLD.updated_at THEN
    RAISE EXCEPTION 'operation head must advance by one immutable revision'
      USING ERRCODE = '40001';
  END IF;
  SELECT revision.tenant_id, revision.location_id,
         revision.operation_record_id, revision.id, revision.version,
         revision.predecessor_revision_id, revision.state
    INTO successor
    FROM bm.operation_record_revisions AS revision
   WHERE revision.tenant_id = OLD.tenant_id
     AND revision.operation_record_id = OLD.id
     AND revision.id = NEW.current_revision_id
     AND revision.version = NEW.current_version;
  IF NOT FOUND OR
     successor.location_id IS DISTINCT FROM OLD.location_id OR
     successor.predecessor_revision_id IS DISTINCT FROM OLD.current_revision_id OR
     successor.state IS DISTINCT FROM NEW.current_state THEN
    RAISE EXCEPTION 'operation head must use the direct successor revision with matching state'
      USING ERRCODE = '40001';
  END IF;
  NEW.updated_at := transaction_timestamp();
  RETURN NEW;
END
$$;

CREATE FUNCTION bm.guard_operation_revision_lineage()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
  predecessor record;
  referenced_day record;
BEGIN
  IF NEW.version > 1 THEN
    SELECT revision.location_id, revision.version
      INTO predecessor
      FROM bm.operation_record_revisions AS revision
     WHERE revision.tenant_id = NEW.tenant_id
       AND revision.operation_record_id = NEW.operation_record_id
       AND revision.id = NEW.predecessor_revision_id;
    IF NOT FOUND OR
       predecessor.location_id IS DISTINCT FROM NEW.location_id OR
       predecessor.version IS DISTINCT FROM NEW.version - 1 THEN
      RAISE EXCEPTION 'operation revision must directly supersede the prior version'
        USING ERRCODE = '40001';
    END IF;
  END IF;

  -- The generic revision spine may eventually admit operation kinds without a
  -- business-day reference. Whenever both facts are present, however, the
  -- referenced immutable day must contain the occurrence at the database layer.
  IF NEW.business_day_id IS NOT NULL AND NEW.occurred_at IS NOT NULL THEN
    SELECT day.starts_at, day.ends_at
      INTO referenced_day
      FROM bm.business_days AS day
     WHERE day.tenant_id = NEW.tenant_id
       AND day.location_id = NEW.location_id
       AND day.id = NEW.business_day_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'operation revision business day does not match tenant and location'
        USING ERRCODE = '23503';
    END IF;
    IF NEW.occurred_at < referenced_day.starts_at OR
       NEW.occurred_at >= referenced_day.ends_at THEN
      RAISE EXCEPTION 'operation revision occurrence is outside its business day'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NEW;
END
$$;

-- A Safe Drop record is not valid merely because its generic revision spine is
-- valid. The authoritative head must also resolve to exactly one complete,
-- identity-consistent Safe Drop subtype. This is deferred so initial creation
-- and head advancement may write the generic revision, subtype, and stable head
-- in their normal transactional order while still rejecting an invalid commit.
CREATE FUNCTION bm.enforce_safe_drop_current_head()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
  stable_record record;
  matching_rows integer;
  consistent_rows boolean;
BEGIN
  SELECT record.id, record.location_id, record.kind,
         record.current_revision_id, record.current_version,
         record.current_state
    INTO stable_record
    FROM bm.operation_records AS record
   WHERE record.tenant_id = NEW.tenant_id
     AND record.id = NEW.id;

  IF NOT FOUND OR stable_record.kind <> 'safe_drop' THEN
    RETURN NEW;
  END IF;

  SELECT count(*)::integer,
         COALESCE(bool_and(
           revision.operation_record_id = stable_record.id AND
           revision.location_id = stable_record.location_id AND
           revision.version = stable_record.current_version AND
           revision.state = stable_record.current_state AND
           safe_drop.operation_record_id = stable_record.id AND
           safe_drop.location_id = stable_record.location_id AND
           safe_drop.business_day_id = revision.business_day_id AND
           safe_drop.occurred_at = revision.occurred_at
         ), false)
    INTO matching_rows, consistent_rows
    FROM bm.operation_record_revisions AS revision
    JOIN bm.safe_drop_revisions AS safe_drop
      ON safe_drop.tenant_id = revision.tenant_id
     AND safe_drop.operation_revision_id = revision.id
   WHERE revision.tenant_id = NEW.tenant_id
     AND revision.id = stable_record.current_revision_id;

  IF matching_rows <> 1 OR NOT consistent_rows THEN
    RAISE EXCEPTION 'safe drop current head requires exactly one consistent subtype revision'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END
$$;

-- Subtype identity is independently guarded even while a complete future
-- revision is not yet the stable record's head. That keeps every committed
-- subtype internally consistent without requiring incomplete draft revisions to
-- acquire a subtype before they become current.
CREATE FUNCTION bm.enforce_safe_drop_revision_consistency()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
  authoritative record;
  machine_row record;
BEGIN
  SELECT record.kind, record.location_id AS record_location_id,
         record.economic_event_id,
         revision.operation_record_id, revision.location_id,
         revision.business_day_id, revision.occurred_at,
         day.currency_snapshot AS business_day_currency,
         economic_event.currency AS economic_event_currency
    INTO authoritative
    FROM bm.operation_record_revisions AS revision
    JOIN bm.operation_records AS record
      ON record.tenant_id = revision.tenant_id
     AND record.id = NEW.operation_record_id
    JOIN bm.business_days AS day
      ON day.tenant_id = revision.tenant_id
     AND day.location_id = revision.location_id
     AND day.id = revision.business_day_id
    JOIN bm.economic_events AS economic_event
      ON economic_event.tenant_id = record.tenant_id
     AND economic_event.location_id = record.location_id
     AND economic_event.id = record.economic_event_id
   WHERE revision.tenant_id = NEW.tenant_id
     AND revision.id = NEW.operation_revision_id;

  IF NOT FOUND OR authoritative.kind <> 'safe_drop' OR
     authoritative.operation_record_id <> NEW.operation_record_id OR
     authoritative.location_id <> NEW.location_id OR
     authoritative.record_location_id <> NEW.location_id OR
     authoritative.business_day_id <> NEW.business_day_id OR
     authoritative.occurred_at <> NEW.occurred_at THEN
    RAISE EXCEPTION 'safe drop subtype must match its generic revision and stable record'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.currency <> authoritative.business_day_currency OR
     NEW.currency <> authoritative.economic_event_currency THEN
    RAISE EXCEPTION 'safe drop subtype currency must match its frozen business day and economic event'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.category = 'PNC Safe' THEN
    SELECT machine.id, machine.version, machine.label, machine.external_reference,
           machine.active_from, machine.active_until
      INTO machine_row
      FROM bm.pnc_machines AS machine
     WHERE machine.tenant_id = NEW.tenant_id
       AND machine.location_id = NEW.location_id
       AND machine.id = NEW.pnc_machine_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'PNC Safe subtype machine must match its tenant and location'
        USING ERRCODE = '23514';
    END IF;

    IF machine_row.version IS DISTINCT FROM NEW.pnc_machine_version OR
       machine_row.label IS DISTINCT FROM NEW.pnc_machine_label_snapshot OR
       machine_row.external_reference IS DISTINCT FROM
         NEW.pnc_machine_external_reference_snapshot OR
       machine_row.active_from IS DISTINCT FROM NEW.pnc_machine_active_from_snapshot OR
       machine_row.active_until IS DISTINCT FROM NEW.pnc_machine_active_until_snapshot THEN
      RAISE EXCEPTION 'PNC Safe subtype snapshot must match the authoritative machine'
        USING ERRCODE = '23514';
    END IF;

    IF machine_row.active_from > authoritative.occurred_at OR
       (machine_row.active_until IS NOT NULL AND
        authoritative.occurred_at >= machine_row.active_until) THEN
      RAISE EXCEPTION 'PNC Safe machine must be effective at the generic revision occurrence'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NEW;
END
$$;

CREATE TRIGGER business_days_immutable
BEFORE UPDATE OR DELETE ON bm.business_days
FOR EACH ROW EXECUTE FUNCTION bm.reject_operations_immutable_change();
CREATE TRIGGER economic_events_immutable
BEFORE UPDATE OR DELETE ON bm.economic_events
FOR EACH ROW EXECUTE FUNCTION bm.reject_operations_immutable_change();
CREATE TRIGGER operation_records_head_guard
BEFORE UPDATE OR DELETE ON bm.operation_records
FOR EACH ROW EXECUTE FUNCTION bm.guard_operation_record_head();
CREATE TRIGGER operation_record_revisions_lineage_guard
BEFORE INSERT ON bm.operation_record_revisions
FOR EACH ROW EXECUTE FUNCTION bm.guard_operation_revision_lineage();
CREATE TRIGGER operation_record_revisions_immutable
BEFORE UPDATE OR DELETE ON bm.operation_record_revisions
FOR EACH ROW EXECUTE FUNCTION bm.reject_operations_immutable_change();
CREATE TRIGGER safe_drop_revisions_immutable
BEFORE UPDATE OR DELETE ON bm.safe_drop_revisions
FOR EACH ROW EXECUTE FUNCTION bm.reject_operations_immutable_change();
CREATE CONSTRAINT TRIGGER operation_records_safe_drop_head_complete
AFTER INSERT OR UPDATE ON bm.operation_records
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION bm.enforce_safe_drop_current_head();
CREATE CONSTRAINT TRIGGER safe_drop_revisions_identity_consistent
AFTER INSERT ON bm.safe_drop_revisions
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION bm.enforce_safe_drop_revision_consistency();
CREATE TRIGGER operation_revision_evidence_immutable
BEFORE UPDATE OR DELETE ON bm.operation_revision_evidence
FOR EACH ROW EXECUTE FUNCTION bm.reject_operations_immutable_change();

DO $rls$
DECLARE
  table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY[
    'business_days', 'economic_events', 'operation_records',
    'operation_record_revisions', 'safe_drop_revisions', 'operation_revision_evidence'
  ]
  LOOP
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

GRANT SELECT, INSERT ON bm.business_days, bm.economic_events TO bm_queue_executor;
GRANT SELECT, INSERT, UPDATE ON bm.operation_records TO bm_queue_executor;
GRANT SELECT, INSERT ON bm.operation_record_revisions, bm.safe_drop_revisions,
  bm.operation_revision_evidence TO bm_queue_executor;
GRANT SELECT ON bm_auth.sessions, bm_auth.users, bm_auth.platform_administrators TO bm_queue_executor;
GRANT SELECT ON bm.locations, bm.pnc_machines, bm.tenant_memberships,
  bm.employee_location_assignments, bm.permission_grants, bm.support_grants,
  bm.shift_assignments, bm.schedule_versions, bm.temporary_coverage_grants,
  bm.evidence_objects, bm.evidence_object_versions, bm.retention_policies TO bm_queue_executor;
GRANT SELECT, INSERT, UPDATE ON bm.idempotency_records TO bm_queue_executor;
GRANT SELECT, INSERT ON bm.audit_events, bm.outbox_events TO bm_queue_executor;

-- These two pre-MG-04 catalog tables previously had only application-context
-- RLS policies. The capability owner needs read-only catalog access while the
-- command itself has already resolved tenant, location, and caller authority.
CREATE POLICY operations_executor_read ON bm.pnc_machines
  FOR SELECT TO bm_queue_executor USING (true);
CREATE POLICY operations_executor_read ON bm.retention_policies
  FOR SELECT TO bm_queue_executor USING (true);

CREATE FUNCTION bm.operations_utc_text(value timestamptz)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT rtrim(rtrim(to_char(value AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US'), '0'), '.') || '+00:00'
$$;

CREATE FUNCTION bm.operations_deterministic_uuid(namespace_name text, material text)
RETURNS uuid
LANGUAGE sql
IMMUTABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT (
    substr(encoded.value, 1, 8) || '-' || substr(encoded.value, 9, 4) || '-5' ||
    substr(encoded.value, 14, 3) || '-8' || substr(encoded.value, 18, 3) || '-' ||
    substr(encoded.value, 21, 12)
  )::uuid
  FROM (SELECT encode(sha256(convert_to(namespace_name || E'\x1f' || material, 'UTF8')), 'hex') AS value) AS encoded
$$;

CREATE FUNCTION bm.operations_command_hash(command_payload jsonb)
RETURNS text
LANGUAGE sql
IMMUTABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT encode(sha256(convert_to(command_payload::text, 'UTF8')), 'hex')
$$;

CREATE FUNCTION bm.resolve_operations_authority(
  resolved_tenant_id uuid,
  resolved_actor_id uuid,
  resolved_membership_id uuid,
  resolved_membership_role text,
  resolved_support_grant_id uuid,
  requested_location_id uuid,
  requested_action text,
  requested_fields text[],
  requested_mutation boolean,
  policy_instant timestamptz
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  authority_row record;
BEGIN
  IF requested_action IS NULL OR requested_action NOT IN (
       'view','create','edit','cancel','approve','export','settings'
     ) OR requested_fields IS NULL OR cardinality(requested_fields) = 0 OR
     array_position(requested_fields, NULL) IS NOT NULL THEN
    RETURN jsonb_build_object('allowed', false);
  END IF;

  IF resolved_support_grant_id IS NOT NULL THEN
    SELECT support.id, support.version
      INTO authority_row
      FROM bm.support_grants AS support
      JOIN bm_auth.platform_administrators AS administrator
        ON administrator.user_id = support.administrator_user_id
       AND administrator.status = 'active'
     WHERE support.tenant_id = resolved_tenant_id
       AND support.id = resolved_support_grant_id
       AND support.administrator_user_id = resolved_actor_id
       AND support.status = 'approved'
       AND support.scope_contract_version = 1
       AND support.starts_at <= statement_timestamp()
       AND statement_timestamp() < support.ends_at
       AND requested_location_id = ANY(support.locations)
       AND 'operations' = ANY(support.record_types)
       AND requested_action = ANY(support.public_actions)
       AND requested_fields <@ support.public_fields
       AND (NOT requested_mutation OR support.mode = 'FULL');
    IF NOT FOUND THEN RETURN jsonb_build_object('allowed', false); END IF;
    RETURN jsonb_build_object(
      'allowed', true, 'authorityKind', 'support_grant',
      'authorityId', authority_row.id, 'authorityVersion', authority_row.version,
      'employeeLocationId', NULL
    );
  END IF;

  WITH RECURSIVE location_context AS (
    SELECT (policy_instant AT TIME ZONE location.timezone)::date AS effective_date
      FROM bm.locations AS location
     WHERE location.tenant_id = resolved_tenant_id
       AND location.id = requested_location_id
  ), candidate AS (
    SELECT permission.*, membership.user_id,
           membership.role AS membership_role, membership.protected_primary
      FROM bm.permission_grants AS permission
      JOIN bm.tenant_memberships AS membership
        ON membership.tenant_id = permission.tenant_id
       AND membership.id = permission.membership_id
     WHERE permission.tenant_id = resolved_tenant_id
       AND membership.status = 'active'
       AND permission.revoked_at IS NULL
       AND permission.starts_at <= statement_timestamp()
       AND (permission.ends_at IS NULL OR statement_timestamp() < permission.ends_at)
  ), effective AS (
    SELECT permission.* FROM candidate AS permission
     WHERE permission.grant_source = 'role_template'
       AND permission.location_id IS NULL
       AND permission.feature = 'operations'
       AND permission.membership_role = 'primary_owner'
       AND permission.protected_primary
    UNION
    SELECT child.* FROM candidate AS child
      JOIN effective AS parent
        ON parent.membership_id = child.granted_by_membership_id
     WHERE child.grant_source = 'owner_delegation'
       AND parent.can_delegate
       AND parent.feature = child.feature
       AND child.feature = 'operations'
       AND (parent.location_id IS NULL OR parent.location_id = child.location_id)
       AND child.actions <@ parent.actions
       AND ('*' = ANY(parent.fields) OR child.fields <@ parent.fields)
       AND (
         child.membership_role = 'partner' OR
         EXISTS (
           SELECT 1
             FROM bm.employee_location_assignments AS employee_location
             CROSS JOIN location_context
            WHERE employee_location.tenant_id = child.tenant_id
              AND employee_location.employee_membership_id = child.membership_id
              AND employee_location.location_id = requested_location_id
              AND child.location_id = requested_location_id
              AND employee_location.status = 'active'
              AND employee_location.active_from <= location_context.effective_date
              AND (employee_location.active_until IS NULL OR
                   employee_location.active_until >= location_context.effective_date)
              AND (
                (child.membership_role = 'manager' AND employee_location.location_role = 'manager') OR
                (child.membership_role = 'employee' AND employee_location.location_role = 'employee')
              )
         )
       )
  )
  SELECT permission.id, permission.version,
         (
           SELECT employee_location.id
             FROM bm.employee_location_assignments AS employee_location
             CROSS JOIN location_context
            WHERE employee_location.tenant_id = permission.tenant_id
              AND employee_location.employee_membership_id = permission.membership_id
              AND employee_location.location_id = requested_location_id
              AND employee_location.status = 'active'
              AND employee_location.active_from <= location_context.effective_date
              AND (employee_location.active_until IS NULL OR
                   employee_location.active_until >= location_context.effective_date)
            ORDER BY employee_location.id
            LIMIT 1
         ) AS employee_location_id
    INTO authority_row
    FROM effective AS permission
   WHERE permission.membership_id = resolved_membership_id
     AND permission.user_id = resolved_actor_id
     AND permission.membership_role = resolved_membership_role
     AND (permission.location_id IS NULL OR permission.location_id = requested_location_id)
     AND (CASE WHEN requested_action = 'settings' THEN 'manage_settings' ELSE requested_action END) = ANY(permission.actions)
     AND ('*' = ANY(permission.fields) OR requested_fields <@ permission.fields)
   ORDER BY CASE permission.membership_role
     WHEN 'primary_owner' THEN 1 WHEN 'partner' THEN 2 WHEN 'manager' THEN 3 ELSE 4 END,
     permission.id
   LIMIT 1;

  IF NOT FOUND THEN RETURN jsonb_build_object('allowed', false); END IF;
  RETURN jsonb_build_object(
    'allowed', true, 'authorityKind', 'operations_permission',
    'authorityId', authority_row.id, 'authorityVersion', authority_row.version,
    'employeeLocationId', authority_row.employee_location_id
  );
END
$$;

CREATE FUNCTION bm.operations_resolve_local(
  requested_local_date date,
  requested_local_time time,
  requested_timezone text
)
RETURNS timestamptz
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
BEGIN
  IF requested_local_date IS NULL OR requested_local_time IS NULL OR
     requested_timezone IS NULL THEN
    RAISE EXCEPTION 'location business calendar unavailable' USING ERRCODE = 'BM503';
  END IF;

  -- PostgreSQL resolves an ordinary wall time to its unique instant, uses the
  -- pre-transition offset for a nonexistent time (thereby shifting it forward
  -- by the exact gap), and the post-transition standard offset for an overlap
  -- (the later absolute occurrence). Those are the frozen D-20 rules.
  RETURN (requested_local_date + requested_local_time) AT TIME ZONE requested_timezone;
END
$$;

CREATE FUNCTION bm.operations_business_day_for_date(
  resolved_tenant_id uuid,
  requested_location_id uuid,
  requested_business_date date,
  persist_snapshot boolean
)
RETURNS TABLE (
  tenant_id uuid, id uuid, location_id uuid, business_date date,
  starts_at timestamptz, ends_at timestamptz, timezone_snapshot text,
  business_day_cutoff_snapshot time, currency_snapshot text,
  currency_precision_snapshot smallint, location_configuration_version integer,
  snapshot_version integer
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  location_row record;
  resolved_id uuid;
  resolved_start timestamptz;
  resolved_end timestamptz;
BEGIN
  RETURN QUERY
  SELECT day.tenant_id, day.id, day.location_id, day.business_date,
         day.starts_at, day.ends_at, day.timezone_snapshot,
         day.business_day_cutoff_snapshot, day.currency_snapshot,
         day.currency_precision_snapshot, day.location_configuration_version,
         day.snapshot_version
    FROM bm.business_days AS day
   WHERE day.tenant_id = resolved_tenant_id
     AND day.location_id = requested_location_id
     AND day.business_date = requested_business_date;
  IF FOUND THEN RETURN; END IF;

  SELECT location.timezone, location.business_day_cutoff, location.currency,
         location.currency_precision, location.version
    INTO location_row
    FROM bm.locations AS location
   WHERE location.tenant_id = resolved_tenant_id
     AND location.id = requested_location_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'location business calendar unavailable' USING ERRCODE = 'BM503';
  END IF;

  resolved_id := bm.operations_deterministic_uuid(
    'business-day', resolved_tenant_id::text || ':' || requested_location_id::text || ':' || requested_business_date::text
  );
  resolved_start := bm.operations_resolve_local(
    requested_business_date, location_row.business_day_cutoff, location_row.timezone
  );
  resolved_end := bm.operations_resolve_local(
    requested_business_date + 1, location_row.business_day_cutoff, location_row.timezone
  );

  IF persist_snapshot THEN
    IF EXISTS (
         SELECT 1 FROM bm.business_days AS adjacent
          WHERE adjacent.tenant_id = resolved_tenant_id
            AND adjacent.location_id = requested_location_id
            AND (
              (adjacent.business_date = requested_business_date - 1 AND
               adjacent.ends_at <> resolved_start) OR
              (adjacent.business_date = requested_business_date + 1 AND
               adjacent.starts_at <> resolved_end) OR
              (adjacent.business_date <> requested_business_date AND
               tstzrange(adjacent.starts_at, adjacent.ends_at, '[)') &&
               tstzrange(resolved_start, resolved_end, '[)'))
            )
       ) THEN
      RAISE EXCEPTION 'business calendar configuration conflicts with persisted history'
        USING ERRCODE = 'BM422';
    END IF;
    INSERT INTO bm.business_days
      (tenant_id, id, location_id, business_date, starts_at, ends_at,
       timezone_snapshot, business_day_cutoff_snapshot, currency_snapshot,
       currency_precision_snapshot, location_configuration_version)
    VALUES
      (resolved_tenant_id, resolved_id, requested_location_id, requested_business_date,
       resolved_start, resolved_end, location_row.timezone,
       location_row.business_day_cutoff, location_row.currency,
       location_row.currency_precision, location_row.version)
    ON CONFLICT ON CONSTRAINT business_days_tenant_id_location_id_business_date_key
    DO NOTHING;
    RETURN QUERY
    SELECT day.tenant_id, day.id, day.location_id, day.business_date,
           day.starts_at, day.ends_at, day.timezone_snapshot,
           day.business_day_cutoff_snapshot, day.currency_snapshot,
           day.currency_precision_snapshot, day.location_configuration_version,
           day.snapshot_version
      FROM bm.business_days AS day
     WHERE day.tenant_id = resolved_tenant_id
       AND day.location_id = requested_location_id
       AND day.business_date = requested_business_date;
    RETURN;
  END IF;

  tenant_id := resolved_tenant_id;
  id := resolved_id;
  location_id := requested_location_id;
  business_date := requested_business_date;
  starts_at := resolved_start;
  ends_at := resolved_end;
  timezone_snapshot := location_row.timezone;
  business_day_cutoff_snapshot := location_row.business_day_cutoff;
  currency_snapshot := location_row.currency;
  currency_precision_snapshot := location_row.currency_precision;
  location_configuration_version := location_row.version;
  snapshot_version := 1;
  RETURN NEXT;
END
$$;

CREATE FUNCTION bm.operations_business_day_for_instant(
  resolved_tenant_id uuid,
  requested_location_id uuid,
  requested_occurred_at timestamptz,
  persist_snapshot boolean
)
RETURNS TABLE (
  tenant_id uuid, id uuid, location_id uuid, business_date date,
  starts_at timestamptz, ends_at timestamptz, timezone_snapshot text,
  business_day_cutoff_snapshot time, currency_snapshot text,
  currency_precision_snapshot smallint, location_configuration_version integer,
  snapshot_version integer
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  location_row record;
  existing_day record;
  containing_count integer;
  local_date date;
  resolved_date date;
  resolved_id uuid;
  resolved_start timestamptz;
  resolved_end timestamptz;
BEGIN
  SELECT count(*)::integer
    INTO containing_count
    FROM bm.business_days AS day
   WHERE day.tenant_id = resolved_tenant_id
     AND day.location_id = requested_location_id
     AND day.starts_at <= requested_occurred_at
     AND requested_occurred_at < day.ends_at;
  IF containing_count > 1 THEN
    RAISE EXCEPTION 'persisted business calendar intervals overlap'
      USING ERRCODE = 'BM422';
  END IF;
  IF containing_count = 1 THEN
    RETURN QUERY
    SELECT day.tenant_id, day.id, day.location_id, day.business_date,
           day.starts_at, day.ends_at, day.timezone_snapshot,
           day.business_day_cutoff_snapshot, day.currency_snapshot,
           day.currency_precision_snapshot, day.location_configuration_version,
           day.snapshot_version
      FROM bm.business_days AS day
     WHERE day.tenant_id = resolved_tenant_id
       AND day.location_id = requested_location_id
       AND day.starts_at <= requested_occurred_at
       AND requested_occurred_at < day.ends_at;
    RETURN;
  END IF;

  SELECT location.timezone, location.business_day_cutoff, location.currency,
         location.currency_precision, location.version
    INTO location_row
    FROM bm.locations AS location
   WHERE location.tenant_id = resolved_tenant_id
     AND location.id = requested_location_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'location business calendar unavailable' USING ERRCODE = 'BM503';
  END IF;

  local_date := (requested_occurred_at AT TIME ZONE location_row.timezone)::date;
  resolved_date := local_date;
  resolved_start := bm.operations_resolve_local(
    resolved_date, location_row.business_day_cutoff, location_row.timezone
  );
  resolved_end := bm.operations_resolve_local(
    resolved_date + 1, location_row.business_day_cutoff, location_row.timezone
  );
  IF NOT (resolved_start <= requested_occurred_at AND requested_occurred_at < resolved_end) THEN
    resolved_date := local_date - 1;
    resolved_start := bm.operations_resolve_local(
      resolved_date, location_row.business_day_cutoff, location_row.timezone
    );
    resolved_end := bm.operations_resolve_local(
      resolved_date + 1, location_row.business_day_cutoff, location_row.timezone
    );
  END IF;
  IF NOT (resolved_start <= requested_occurred_at AND requested_occurred_at < resolved_end) THEN
    RAISE EXCEPTION 'occurrence is not contained by the current business calendar'
      USING ERRCODE = 'BM422';
  END IF;

  SELECT day.* INTO existing_day
    FROM bm.business_days AS day
   WHERE day.tenant_id = resolved_tenant_id
     AND day.location_id = requested_location_id
     AND day.business_date = resolved_date;
  IF FOUND THEN
    RAISE EXCEPTION 'business calendar label conflicts with its persisted interval'
      USING ERRCODE = 'BM422';
  END IF;

  IF EXISTS (
       SELECT 1 FROM bm.business_days AS adjacent
        WHERE adjacent.tenant_id = resolved_tenant_id
          AND adjacent.location_id = requested_location_id
          AND (
            (adjacent.business_date = resolved_date - 1 AND
             adjacent.ends_at <> resolved_start) OR
            (adjacent.business_date = resolved_date + 1 AND
             adjacent.starts_at <> resolved_end) OR
            (adjacent.business_date <> resolved_date AND
             tstzrange(adjacent.starts_at, adjacent.ends_at, '[)') &&
             tstzrange(resolved_start, resolved_end, '[)'))
          )
     ) THEN
    RAISE EXCEPTION 'business calendar configuration conflicts with persisted history'
      USING ERRCODE = 'BM422';
  END IF;

  resolved_id := bm.operations_deterministic_uuid(
    'business-day', resolved_tenant_id::text || ':' || requested_location_id::text || ':' || resolved_date::text
  );
  IF persist_snapshot THEN
    INSERT INTO bm.business_days
      (tenant_id, id, location_id, business_date, starts_at, ends_at,
       timezone_snapshot, business_day_cutoff_snapshot, currency_snapshot,
       currency_precision_snapshot, location_configuration_version)
    VALUES
      (resolved_tenant_id, resolved_id, requested_location_id, resolved_date,
       resolved_start, resolved_end, location_row.timezone,
       location_row.business_day_cutoff, location_row.currency,
       location_row.currency_precision, location_row.version)
    ON CONFLICT ON CONSTRAINT business_days_tenant_id_location_id_business_date_key
    DO NOTHING;

    SELECT day.* INTO existing_day
      FROM bm.business_days AS day
     WHERE day.tenant_id = resolved_tenant_id
       AND day.location_id = requested_location_id
       AND day.business_date = resolved_date;
    IF NOT FOUND OR existing_day.starts_at IS DISTINCT FROM resolved_start OR
       existing_day.ends_at IS DISTINCT FROM resolved_end OR
       existing_day.timezone_snapshot IS DISTINCT FROM location_row.timezone OR
       existing_day.business_day_cutoff_snapshot IS DISTINCT FROM location_row.business_day_cutoff OR
       existing_day.currency_snapshot IS DISTINCT FROM location_row.currency OR
       existing_day.currency_precision_snapshot IS DISTINCT FROM location_row.currency_precision OR
       existing_day.location_configuration_version IS DISTINCT FROM location_row.version OR
       NOT (existing_day.starts_at <= requested_occurred_at AND
            requested_occurred_at < existing_day.ends_at) THEN
      RAISE EXCEPTION 'concurrent business calendar configuration conflict'
        USING ERRCODE = 'BM422';
    END IF;
    RETURN QUERY
    SELECT existing_day.tenant_id, existing_day.id, existing_day.location_id,
           existing_day.business_date, existing_day.starts_at, existing_day.ends_at,
           existing_day.timezone_snapshot, existing_day.business_day_cutoff_snapshot,
           existing_day.currency_snapshot, existing_day.currency_precision_snapshot,
           existing_day.location_configuration_version, existing_day.snapshot_version;
    RETURN;
  END IF;

  tenant_id := resolved_tenant_id;
  id := resolved_id;
  location_id := requested_location_id;
  business_date := resolved_date;
  starts_at := resolved_start;
  ends_at := resolved_end;
  timezone_snapshot := location_row.timezone;
  business_day_cutoff_snapshot := location_row.business_day_cutoff;
  currency_snapshot := location_row.currency;
  currency_precision_snapshot := location_row.currency_precision;
  location_configuration_version := location_row.version;
  snapshot_version := 1;
  RETURN NEXT;
END
$$;

CREATE FUNCTION bm.reserve_operations_command(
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
    RAISE EXCEPTION 'operations idempotency conflict' USING ERRCODE = 'BM409';
  END IF;
  replayed := true;
  stored_response := existing.response;
  RETURN NEXT;
END
$$;

CREATE FUNCTION bm.complete_operations_command(
  context_tenant_id uuid,
  context_actor_id uuid,
  command_operation text,
  command_key text,
  command_response jsonb
)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
BEGIN
  UPDATE bm.idempotency_records
     SET status = 'completed', response = command_response,
         completed_at = transaction_timestamp()
   WHERE tenant_id = context_tenant_id
     AND actor_id = context_actor_id
     AND operation = command_operation
     AND idempotency_key = command_key
     AND status = 'in_progress';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'operations command completion conflict' USING ERRCODE = 'BM409';
  END IF;
END
$$;

CREATE FUNCTION bm.project_safe_drop_revision(
  resolved_tenant_id uuid,
  resolved_record_id uuid,
  resolved_revision_id uuid
)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT jsonb_build_object(
    'id', record.id,
    'tenantId', record.tenant_id,
    'locationId', record.location_id,
    'version', revision.version,
    'originalAuthorId', record.original_author_id,
    'createdAt', bm.operations_utc_text(record.first_saved_at),
    'updatedAt', bm.operations_utc_text(revision.saved_at),
    'occurredAt', bm.operations_utc_text(revision.occurred_at),
    'businessDate', to_char(day.business_date, 'YYYY-MM-DD'),
    'shiftAssignmentId', revision.asserted_shift_assignment_id,
    'editableUntil', bm.operations_utc_text(record.first_saved_at + interval '36 hours'),
    'sourceKind', record.source_kind,
    'status', revision.state,
    'economicEventId', record.economic_event_id,
    'notes', revision.notes,
    'evidenceIds', COALESCE((
      SELECT jsonb_agg(link.evidence_id ORDER BY link.evidence_id)
        FROM bm.operation_revision_evidence AS link
       WHERE link.tenant_id = revision.tenant_id
         AND link.operation_revision_id = revision.id
    ), '[]'::jsonb),
    'category', safe_drop.category,
    'amount', jsonb_build_object(
      'currency', safe_drop.currency,
      'minorUnits', safe_drop.amount_minor_units::text
    ),
    'pncMachineId', safe_drop.pnc_machine_id
  )
    FROM bm.operation_records AS record
    JOIN bm.operation_record_revisions AS revision
      ON revision.tenant_id = record.tenant_id
     AND revision.operation_record_id = record.id
     AND revision.id = resolved_revision_id
    JOIN bm.safe_drop_revisions AS safe_drop
      ON safe_drop.tenant_id = revision.tenant_id
     AND safe_drop.operation_revision_id = revision.id
    JOIN bm.business_days AS day
      ON day.tenant_id = revision.tenant_id
     AND day.id = revision.business_day_id
   WHERE record.tenant_id = resolved_tenant_id
     AND record.id = resolved_record_id
$$;

CREATE FUNCTION bm.create_safe_drop(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_location_id uuid,
  requested_occurred_at timestamptz,
  requested_source_utc_offset_minutes smallint,
  requested_shift_assignment_id uuid,
  requested_notes text,
  requested_evidence_ids uuid[],
  requested_category text,
  requested_currency text,
  requested_amount_minor_units text,
  requested_pnc_machine_id uuid,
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
  amount_value bigint;
  day_row record;
  machine_row record;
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
  result jsonb;
BEGIN
  IF requested_occurred_at IS NULL OR requested_source_utc_offset_minutes IS NULL OR
     requested_category NOT IN ('PNC Safe','Reg Safe','Liquid Cash') OR
     requested_currency IS NULL OR requested_currency !~ '^[A-Z]{3}$' OR
     requested_amount_minor_units IS NULL OR requested_amount_minor_units !~ '^[1-9][0-9]{0,18}$' OR
     length(normalized_notes) > 4000 OR requested_evidence_ids IS NULL OR
     cardinality(requested_evidence_ids) > 20 OR
     array_position(requested_evidence_ids, NULL) IS NOT NULL OR
     (requested_category = 'PNC Safe') <> (requested_pnc_machine_id IS NOT NULL) THEN
    RAISE EXCEPTION 'invalid safe drop input' USING ERRCODE = 'BM422';
  END IF;
  BEGIN
    amount_value := requested_amount_minor_units::bigint;
  EXCEPTION WHEN numeric_value_out_of_range THEN
    RAISE EXCEPTION 'safe drop amount exceeds bigint range' USING ERRCODE = 'BM422';
  END;
  IF amount_value <= 0 THEN RAISE EXCEPTION 'safe drop amount must be positive' USING ERRCODE = 'BM422'; END IF;

  SELECT COALESCE(array_agg(evidence_id ORDER BY evidence_id), ARRAY[]::uuid[])
    INTO normalized_evidence_ids
    FROM (SELECT DISTINCT unnest(requested_evidence_ids) AS evidence_id) AS normalized;
  IF cardinality(normalized_evidence_ids) <> cardinality(requested_evidence_ids) THEN
    RAISE EXCEPTION 'safe drop evidence ids must be unique' USING ERRCODE = 'BM422';
  END IF;

  SELECT * INTO context
    FROM bm.resolve_schedule_session(requested_session_id, requested_support_grant_id);
  IF NOT FOUND THEN RAISE EXCEPTION 'operations session not authorized' USING ERRCODE = '42501'; END IF;

  operations_authority := bm.resolve_operations_authority(
    context.tenant_id, context.actor_id, context.membership_id, context.membership_role,
    context.support_grant_id, requested_location_id, 'create',
    ARRAY['operations.*']::text[], true, statement_timestamp()
  );
  IF COALESCE((operations_authority->>'allowed')::boolean, false) IS NOT TRUE THEN
    RAISE EXCEPTION 'safe drop create not authorized' USING ERRCODE = '42501';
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
        NULLIF(work_coverage->>'authorityId','')::uuid IS DISTINCT FROM requested_shift_assignment_id
      ) THEN
        RAISE EXCEPTION 'asserted shift assignment does not match work authority' USING ERRCODE = 'BM422';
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

  command_payload := jsonb_build_object(
    'location_id', requested_location_id,
    'occurred_at', bm.operations_utc_text(requested_occurred_at),
    'source_utc_offset_minutes', requested_source_utc_offset_minutes,
    'shift_assignment_id', requested_shift_assignment_id,
    'notes', normalized_notes,
    'evidence_ids', to_jsonb(normalized_evidence_ids),
    'category', requested_category,
    'currency', requested_currency,
    'amount_minor_units', requested_amount_minor_units,
    'pnc_machine_id', requested_pnc_machine_id
  );
  SELECT * INTO replay FROM bm.reserve_operations_command(
    context.tenant_id, context.actor_id, 'operations.safe_drop.create',
    command_key, command_payload
  );
  IF replay.replayed THEN RETURN replay.stored_response; END IF;

  SELECT * INTO day_row FROM bm.operations_business_day_for_instant(
    context.tenant_id, requested_location_id, requested_occurred_at, true
  );
  IF NOT FOUND THEN RAISE EXCEPTION 'business day unavailable' USING ERRCODE = 'BM503'; END IF;
  IF requested_currency <> day_row.currency_snapshot THEN
    RAISE EXCEPTION 'safe drop currency does not match business day currency' USING ERRCODE = 'BM422';
  END IF;

  IF requested_category = 'PNC Safe' THEN
    SELECT machine.id, machine.version, machine.label, machine.external_reference,
           machine.active_from, machine.active_until
      INTO machine_row
      FROM bm.pnc_machines AS machine
     WHERE machine.tenant_id = context.tenant_id
       AND machine.location_id = requested_location_id
       AND machine.id = requested_pnc_machine_id
       AND machine.active_from <= requested_occurred_at
       AND (machine.active_until IS NULL OR requested_occurred_at < machine.active_until);
    IF NOT FOUND THEN
      RAISE EXCEPTION 'PNC machine is unavailable for this occurrence' USING ERRCODE = 'BM422';
    END IF;
  ELSE
    SELECT NULL::uuid AS id, NULL::integer AS version, NULL::text AS label,
           NULL::text AS external_reference, NULL::timestamptz AS active_from,
           NULL::timestamptz AS active_until
      INTO machine_row;
  END IF;

  IF cardinality(normalized_evidence_ids) > 0 AND (
    SELECT count(*)
      FROM bm.evidence_objects AS evidence
      JOIN bm.evidence_object_versions AS version
        ON version.tenant_id = evidence.tenant_id
       AND version.evidence_id = evidence.id
       AND version.object_version = evidence.current_object_version
     WHERE evidence.tenant_id = context.tenant_id
       AND evidence.location_id = requested_location_id
       AND evidence.id = ANY(normalized_evidence_ids)
       AND evidence.purpose = 'entry_attachment'
       AND evidence.sensitivity = 'operational'
       AND evidence.status = 'clean'
  ) <> cardinality(normalized_evidence_ids) THEN
    RAISE EXCEPTION 'evidence is unavailable for this operation' USING ERRCODE = 'BM404';
  END IF;

  SELECT COALESCE((
    SELECT policy.version FROM bm.retention_policies AS policy
     WHERE policy.tenant_id = context.tenant_id AND policy.record_type = 'safe_drop'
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
    (context.tenant_id, record_id, requested_location_id, 'safe_drop', economic_event_id,
     original_author_kind, original_author_id, first_saved_at, 'manual',
     revision_id, 1, 'active', 'safe_drop', retention_version,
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

  INSERT INTO bm.safe_drop_revisions
    (tenant_id, operation_revision_id, operation_record_id, location_id,
     business_day_id, category, amount_minor_units, currency, occurred_at,
     pnc_machine_id, pnc_machine_version, pnc_machine_label_snapshot,
     pnc_machine_external_reference_snapshot, pnc_machine_active_from_snapshot,
     pnc_machine_active_until_snapshot)
  VALUES
    (context.tenant_id, revision_id, record_id, requested_location_id,
     day_row.id, requested_category, amount_value, requested_currency,
     requested_occurred_at, machine_row.id, machine_row.version, machine_row.label,
     machine_row.external_reference, machine_row.active_from, machine_row.active_until);

  INSERT INTO bm.operation_revision_evidence
    (tenant_id, location_id, operation_revision_id, evidence_id, evidence_object_version)
  SELECT context.tenant_id, requested_location_id, revision_id,
         evidence.id, evidence.current_object_version
    FROM bm.evidence_objects AS evidence
   WHERE evidence.tenant_id = context.tenant_id
     AND evidence.id = ANY(normalized_evidence_ids)
   ORDER BY evidence.id;

  INSERT INTO bm.audit_events
    (tenant_id, id, location_id, actor_id, actor_kind, support_grant_id,
     action, record_type, record_id, record_version, details)
  VALUES
    (context.tenant_id, audit_id, requested_location_id, context.actor_id,
     actor_kind, context.support_grant_id, 'operations.safe_drop.created',
     'safe_drop', record_id, 1,
     jsonb_build_object(
       'actual_actor_id', context.actor_id,
       'actor_kind', actor_kind,
       'support_grant_id', context.support_grant_id,
       'original_author_kind', original_author_kind,
       'original_author_id', original_author_id,
       'tenant_id', context.tenant_id,
       'location_id', requested_location_id,
       'record_id', record_id,
       'revision_id', revision_id,
       'version', 1,
       'category', requested_category,
       'amount_minor_units', requested_amount_minor_units,
       'currency', requested_currency,
       'pnc_machine_id', requested_pnc_machine_id,
       'employee_location_id', employee_location_id,
       'permission_grant_id', permission_grant_id,
       'permission_grant_version', permission_grant_version,
       'work_authority_kind', work_authority_kind,
       'work_authority_id', work_authority_id,
       'work_authority_version', work_authority_version,
       'shift_assignment_id', requested_shift_assignment_id,
       'occurred_at', bm.operations_utc_text(requested_occurred_at),
       'source_utc_offset_minutes', requested_source_utc_offset_minutes,
       'business_date', to_char(day_row.business_date, 'YYYY-MM-DD'),
       'command_id', command_id,
       'idempotency_key_hash', encode(sha256(convert_to(command_key, 'UTF8')), 'hex'),
       'notes', normalized_notes,
       'evidence_ids', to_jsonb(normalized_evidence_ids)
     ));

  INSERT INTO bm.outbox_events
    (tenant_id, id, location_id, aggregate_type, aggregate_id,
     aggregate_version, event_type, schema_version, actor, causation_id,
     payload, occurred_at)
  VALUES
    (context.tenant_id, outbox_event_id, requested_location_id, 'safe_drop',
     record_id, 1, 'operation.changed.v1', 1,
      jsonb_build_object(
        'id', context.actor_id,
        'kind', actor_kind,
        'support_grant_id', context.support_grant_id
      ),
      command_id,
      jsonb_build_object(
       'record_id', record_id,
       'record_kind', 'safe_drop',
       'previous_version', NULL,
       'new_version', 1,
       'affected_periods', jsonb_build_array(jsonb_build_object(
         'location_id', requested_location_id,
         'business_date', to_char(day_row.business_date, 'YYYY-MM-DD'),
         'pnc_window_id', NULL,
         'pnc_machine_ids', CASE WHEN requested_pnc_machine_id IS NULL
           THEN '[]'::jsonb ELSE jsonb_build_array(requested_pnc_machine_id) END
       )),
       'change', 'created'
     ), first_saved_at);

  result := bm.project_safe_drop_revision(context.tenant_id, record_id, revision_id) ||
    jsonb_build_object('auditId', audit_id, 'outboxEventId', outbox_event_id,
                       'commandId', command_id);
  PERFORM bm.complete_operations_command(
    context.tenant_id, context.actor_id, 'operations.safe_drop.create',
    command_key, result
  );
  RETURN result;
END
$$;

CREATE FUNCTION bm.get_safe_drop(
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
BEGIN
  SELECT * INTO context FROM bm.resolve_schedule_session(
    requested_session_id, requested_support_grant_id
  );
  IF NOT FOUND THEN RETURN NULL; END IF;
  authority := bm.resolve_operations_authority(
    context.tenant_id, context.actor_id, context.membership_id, context.membership_role,
    context.support_grant_id, requested_location_id, 'view',
    ARRAY['operations.*']::text[], false, statement_timestamp()
  );
  IF COALESCE((authority->>'allowed')::boolean, false) IS NOT TRUE THEN RETURN NULL; END IF;
  IF context.support_grant_id IS NULL AND context.membership_role = 'employee' THEN
    live_authority := bm.evaluate_live_subject_fact_at(
      context.tenant_id, context.membership_id, requested_location_id,
      'view', ARRAY['operations.*']::text[], statement_timestamp()
    );
    IF COALESCE((live_authority->>'allowed')::boolean, false) IS NOT TRUE THEN RETURN NULL; END IF;
  END IF;
  SELECT record.id, record.current_revision_id INTO record_row
    FROM bm.operation_records AS record
   WHERE record.tenant_id = context.tenant_id
     AND record.location_id = requested_location_id
     AND record.id = requested_record_id
     AND record.kind = 'safe_drop';
  IF NOT FOUND THEN RETURN NULL; END IF;
  RETURN bm.project_safe_drop_revision(
    context.tenant_id, record_row.id, record_row.current_revision_id
  );
END
$$;

CREATE FUNCTION bm.operations_snapshot_id(
  resolved_tenant_id uuid,
  requested_location_id uuid,
  requested_business_day_id uuid,
  requested_business_day_snapshot_version integer,
  resolved_actor_id uuid,
  policy_fence text,
  snapshot_as_of timestamptz,
  head_fence text
)
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT bm.operations_deterministic_uuid(
    'safe-drop-snapshot',
    resolved_tenant_id::text || ':' || requested_location_id::text || ':' ||
    requested_business_day_id::text || ':' || requested_business_day_snapshot_version::text || ':' ||
    resolved_actor_id::text || ':' || policy_fence || ':' ||
    bm.operations_utc_text(snapshot_as_of) || ':' || head_fence
  )
$$;

-- One global-head definition is shared by snapshot fencing, page projection,
-- and totals. Fresh reads consume the stable record's authoritative current
-- head. Bound reads reconstruct the globally visible head under the original
-- as-of fence before any business-day or active-state filter is applied.
CREATE FUNCTION bm.operation_visible_heads_at(
  resolved_tenant_id uuid,
  requested_location_id uuid,
  snapshot_as_of timestamptz,
  use_authoritative_current boolean
)
RETURNS TABLE (
  operation_record_id uuid,
  revision_id uuid,
  version integer,
  state text,
  business_day_id uuid,
  occurred_at timestamptz
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT record.id, revision.id, revision.version, revision.state,
         revision.business_day_id, revision.occurred_at
    FROM bm.operation_records AS record
    JOIN bm.operation_record_revisions AS revision
      ON revision.tenant_id = record.tenant_id
     AND revision.operation_record_id = record.id
     AND revision.id = record.current_revision_id
     AND revision.version = record.current_version
   WHERE use_authoritative_current
     AND record.tenant_id = resolved_tenant_id
     AND record.location_id = requested_location_id

  UNION ALL

  SELECT historical.operation_record_id, historical.revision_id,
         historical.version, historical.state,
         historical.business_day_id, historical.occurred_at
    FROM (
      SELECT DISTINCT ON (record.id)
             record.id AS operation_record_id,
             revision.id AS revision_id,
             revision.version,
             revision.state,
             revision.business_day_id,
             revision.occurred_at
        FROM bm.operation_records AS record
        JOIN bm.operation_record_revisions AS revision
          ON revision.tenant_id = record.tenant_id
         AND revision.operation_record_id = record.id
       WHERE NOT use_authoritative_current
         AND record.tenant_id = resolved_tenant_id
         AND record.location_id = requested_location_id
         AND revision.saved_at <= snapshot_as_of
       ORDER BY record.id, revision.version DESC, revision.id DESC
    ) AS historical
$$;

CREATE FUNCTION bm.list_safe_drops(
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
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  context record;
  authority jsonb;
  live_authority jsonb;
  day_row record;
  snapshot_as_of timestamptz;
  head_fence text;
  policy_fence text;
  resolved_snapshot_id uuid;
  current_business_date date;
  pnc_total numeric;
  reg_total numeric;
  liquid_total numeric;
  grand_total numeric;
  page_items jsonb;
  page_has_more boolean;
  next_occurred_at timestamptz;
  next_record_id uuid;
  use_authoritative_current boolean;
BEGIN
  IF requested_limit IS NULL OR requested_limit < 1 OR requested_limit > 100 OR
     (requested_snapshot_id IS NULL) <> (requested_as_of IS NULL) OR
     (after_occurred_at IS NULL) <> (after_record_id IS NULL) OR
     (requested_snapshot_id IS NULL AND after_record_id IS NOT NULL) THEN
    RAISE EXCEPTION 'invalid safe drop page request' USING ERRCODE = 'BM422';
  END IF;

  SELECT * INTO context FROM bm.resolve_schedule_session(
    requested_session_id, requested_support_grant_id
  );
  IF NOT FOUND THEN RAISE EXCEPTION 'operations read not authorized' USING ERRCODE = '42501'; END IF;
  authority := bm.resolve_operations_authority(
    context.tenant_id, context.actor_id, context.membership_id, context.membership_role,
    context.support_grant_id, requested_location_id, 'view',
    ARRAY['operations.*']::text[], false, statement_timestamp()
  );
  IF COALESCE((authority->>'allowed')::boolean, false) IS NOT TRUE THEN
    RAISE EXCEPTION 'operations read not authorized' USING ERRCODE = '42501';
  END IF;

  policy_fence := COALESCE(authority->>'authorityId','') || ':' ||
    COALESCE(authority->>'authorityVersion','');
  IF context.support_grant_id IS NULL AND context.membership_role = 'employee' THEN
    live_authority := bm.evaluate_live_subject_fact_at(
      context.tenant_id, context.membership_id, requested_location_id,
      'view', ARRAY['operations.*']::text[], statement_timestamp()
    );
    IF COALESCE((live_authority->>'allowed')::boolean, false) IS NOT TRUE THEN
      RAISE EXCEPTION 'current live access required' USING ERRCODE = '42501';
    END IF;
    policy_fence := policy_fence || ':' || COALESCE(live_authority->>'authorityId','');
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
  IF NOT FOUND THEN RAISE EXCEPTION 'business day unavailable' USING ERRCODE = 'BM503'; END IF;
  use_authoritative_current := requested_as_of IS NULL;
  snapshot_as_of := COALESCE(requested_as_of, statement_timestamp());

  WITH global_heads AS MATERIALIZED (
    SELECT *
      FROM bm.operation_visible_heads_at(
        context.tenant_id, requested_location_id, snapshot_as_of,
        use_authoritative_current
      )
  ), day_heads AS (
    SELECT * FROM global_heads WHERE business_day_id = day_row.id
  )
  SELECT encode(sha256(convert_to(COALESCE(string_agg(
           day_heads.operation_record_id::text || ':' || day_heads.version::text || ':' ||
           day_heads.revision_id::text || ':' || day_heads.state,
           ',' ORDER BY day_heads.operation_record_id
         ), ''), 'UTF8')), 'hex')
    INTO head_fence FROM day_heads;

  resolved_snapshot_id := bm.operations_snapshot_id(
    context.tenant_id, requested_location_id, day_row.id, day_row.snapshot_version,
    context.actor_id, policy_fence, snapshot_as_of, head_fence
  );
  IF requested_snapshot_id IS NOT NULL AND requested_snapshot_id <> resolved_snapshot_id THEN
    RAISE EXCEPTION 'safe drop snapshot conflict' USING ERRCODE = 'BM409';
  END IF;

  WITH global_heads AS MATERIALIZED (
    SELECT *
      FROM bm.operation_visible_heads_at(
        context.tenant_id, requested_location_id, snapshot_as_of,
        use_authoritative_current
      )
  ), day_heads AS (
    SELECT * FROM global_heads WHERE business_day_id = day_row.id
  ), page AS (
    SELECT day_heads.*, row_number() OVER (
             ORDER BY day_heads.occurred_at, day_heads.operation_record_id
           ) AS page_number
      FROM day_heads
     WHERE day_heads.state = 'active'
       AND (after_occurred_at IS NULL OR
             (day_heads.occurred_at, day_heads.operation_record_id) >
             (after_occurred_at, after_record_id))
       ORDER BY day_heads.occurred_at, day_heads.operation_record_id
       LIMIT requested_limit + 1
  ), selected AS (
    SELECT page.*
      FROM page
     WHERE page.page_number <= requested_limit
  ), evidence_by_revision AS (
    SELECT link.operation_revision_id,
           jsonb_agg(link.evidence_id ORDER BY link.evidence_id) AS evidence_ids
      FROM bm.operation_revision_evidence AS link
     WHERE link.tenant_id = context.tenant_id
       AND link.operation_revision_id IN (SELECT selected.revision_id FROM selected)
     GROUP BY link.operation_revision_id
  ), item_rows AS (
    SELECT selected.page_number, selected.occurred_at,
           selected.operation_record_id,
           jsonb_build_object(
             'id', record.id,
             'tenantId', record.tenant_id,
             'locationId', record.location_id,
             'version', selected.version,
             'originalAuthorId', record.original_author_id,
             'createdAt', bm.operations_utc_text(record.first_saved_at),
             'updatedAt', bm.operations_utc_text(revision.saved_at),
             'occurredAt', bm.operations_utc_text(selected.occurred_at),
             'businessDate', to_char(day.business_date, 'YYYY-MM-DD'),
             'shiftAssignmentId', revision.asserted_shift_assignment_id,
             'editableUntil', bm.operations_utc_text(record.first_saved_at + interval '36 hours'),
             'sourceKind', record.source_kind,
             'status', selected.state,
             'economicEventId', record.economic_event_id,
             'notes', revision.notes,
             'evidenceIds', COALESCE(evidence.evidence_ids, '[]'::jsonb),
             'category', safe_drop.category,
             'amount', jsonb_build_object(
               'currency', safe_drop.currency,
               'minorUnits', safe_drop.amount_minor_units::text
             ),
             'pncMachineId', safe_drop.pnc_machine_id
           ) AS item
      FROM selected
      JOIN bm.operation_records AS record
        ON record.tenant_id = context.tenant_id
       AND record.id = selected.operation_record_id
      JOIN bm.operation_record_revisions AS revision
        ON revision.tenant_id = context.tenant_id
       AND revision.id = selected.revision_id
      JOIN bm.safe_drop_revisions AS safe_drop
        ON safe_drop.tenant_id = context.tenant_id
       AND safe_drop.operation_revision_id = selected.revision_id
      JOIN bm.business_days AS day
        ON day.tenant_id = context.tenant_id
       AND day.id = revision.business_day_id
      LEFT JOIN evidence_by_revision AS evidence
        ON evidence.operation_revision_id = selected.revision_id
  )
  SELECT COALESCE((
           SELECT jsonb_agg(item_rows.item ORDER BY item_rows.page_number)
             FROM item_rows
         ), '[]'::jsonb),
         (SELECT count(*) > requested_limit FROM page),
         (SELECT page.occurred_at FROM page
           WHERE page.page_number = requested_limit),
         (SELECT page.operation_record_id FROM page
           WHERE page.page_number = requested_limit)
    INTO page_items, page_has_more, next_occurred_at, next_record_id
  ;

  WITH global_heads AS MATERIALIZED (
    SELECT *
      FROM bm.operation_visible_heads_at(
        context.tenant_id, requested_location_id, snapshot_as_of,
        use_authoritative_current
      )
  ), day_heads AS (
    SELECT * FROM global_heads WHERE business_day_id = day_row.id
  )
  SELECT COALESCE(sum(safe_drop.amount_minor_units) FILTER (
           WHERE safe_drop.category = 'PNC Safe' AND day_heads.state = 'active'), 0),
         COALESCE(sum(safe_drop.amount_minor_units) FILTER (
           WHERE safe_drop.category = 'Reg Safe' AND day_heads.state = 'active'), 0),
         COALESCE(sum(safe_drop.amount_minor_units) FILTER (
           WHERE safe_drop.category = 'Liquid Cash' AND day_heads.state = 'active'), 0)
    INTO pnc_total, reg_total, liquid_total
    FROM day_heads
    JOIN bm.safe_drop_revisions AS safe_drop
      ON safe_drop.tenant_id = context.tenant_id
     AND safe_drop.operation_revision_id = day_heads.revision_id;
  grand_total := pnc_total + reg_total + liquid_total;
  IF pnc_total > 9223372036854775807 OR reg_total > 9223372036854775807 OR
     liquid_total > 9223372036854775807 OR grand_total > 9223372036854775807 THEN
    RAISE EXCEPTION 'safe drop total exceeds bigint range' USING ERRCODE = '22003';
  END IF;

  RETURN jsonb_build_object(
    'businessDay', jsonb_build_object(
      'id', day_row.id,
      'version', day_row.snapshot_version,
      'businessDate', to_char(day_row.business_date, 'YYYY-MM-DD'),
      'startsAt', bm.operations_utc_text(day_row.starts_at),
      'endsAt', bm.operations_utc_text(day_row.ends_at),
      'timezone', day_row.timezone_snapshot,
      'businessDayCutoff', day_row.business_day_cutoff_snapshot::text,
      'currency', day_row.currency_snapshot,
      'minorUnitPrecision', day_row.currency_precision_snapshot,
      'locationConfigurationVersion', day_row.location_configuration_version
    ),
    'snapshotId', resolved_snapshot_id,
    'asOf', bm.operations_utc_text(snapshot_as_of),
    'items', page_items,
    'hasMore', page_has_more,
    'nextKey', CASE WHEN page_has_more THEN jsonb_build_object(
      'occurredAt', bm.operations_utc_text(next_occurred_at),
      'recordId', next_record_id
    ) ELSE NULL END,
    'totals', jsonb_build_object(
      'businessDate', to_char(day_row.business_date, 'YYYY-MM-DD'),
      'asOf', bm.operations_utc_text(snapshot_as_of),
      'snapshotId', resolved_snapshot_id,
      'pncSafe', jsonb_build_object('currency', day_row.currency_snapshot,
                                    'minorUnits', pnc_total::text),
      'regSafe', jsonb_build_object('currency', day_row.currency_snapshot,
                                    'minorUnits', reg_total::text),
      'liquidCash', jsonb_build_object('currency', day_row.currency_snapshot,
                                       'minorUnits', liquid_total::text),
      'total', jsonb_build_object('currency', day_row.currency_snapshot,
                                  'minorUnits', grand_total::text)
    )
  );
END
$$;

ALTER FUNCTION bm.reject_operations_immutable_change() OWNER TO bm_queue_executor;
ALTER FUNCTION bm.guard_operation_record_head() OWNER TO bm_queue_executor;
ALTER FUNCTION bm.guard_operation_revision_lineage() OWNER TO bm_queue_executor;
ALTER FUNCTION bm.enforce_safe_drop_current_head() OWNER TO bm_queue_executor;
ALTER FUNCTION bm.enforce_safe_drop_revision_consistency() OWNER TO bm_queue_executor;
ALTER FUNCTION bm.operations_utc_text(timestamptz) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.operations_deterministic_uuid(text, text) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.operations_command_hash(jsonb) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.resolve_operations_authority(uuid, uuid, uuid, text, uuid, uuid, text, text[], boolean, timestamptz)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.operations_resolve_local(date, time, text) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.operations_business_day_for_date(uuid, uuid, date, boolean)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.operations_business_day_for_instant(uuid, uuid, timestamptz, boolean)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.reserve_operations_command(uuid, uuid, text, text, jsonb)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.complete_operations_command(uuid, uuid, text, text, jsonb)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.project_safe_drop_revision(uuid, uuid, uuid) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.create_safe_drop(uuid, uuid, uuid, timestamptz, smallint, uuid, text, uuid[], text, text, text, uuid, text)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.get_safe_drop(uuid, uuid, uuid, uuid) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.operations_snapshot_id(uuid, uuid, uuid, integer, uuid, text, timestamptz, text)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.operation_visible_heads_at(uuid, uuid, timestamptz, boolean)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.list_safe_drops(uuid, uuid, uuid, date, uuid, timestamptz, timestamptz, uuid, integer)
  OWNER TO bm_queue_executor;

REVOKE ALL ON FUNCTION bm.reject_operations_immutable_change() FROM PUBLIC, bm_app, bm_worker;
REVOKE ALL ON FUNCTION bm.guard_operation_record_head() FROM PUBLIC, bm_app, bm_worker;
REVOKE ALL ON FUNCTION bm.guard_operation_revision_lineage() FROM PUBLIC, bm_app, bm_worker;
REVOKE ALL ON FUNCTION bm.enforce_safe_drop_current_head() FROM PUBLIC, bm_app, bm_worker;
REVOKE ALL ON FUNCTION bm.enforce_safe_drop_revision_consistency() FROM PUBLIC, bm_app, bm_worker;
REVOKE ALL ON FUNCTION bm.operations_utc_text(timestamptz) FROM PUBLIC, bm_app, bm_worker;
REVOKE ALL ON FUNCTION bm.operations_deterministic_uuid(text, text) FROM PUBLIC, bm_app, bm_worker;
REVOKE ALL ON FUNCTION bm.operations_command_hash(jsonb) FROM PUBLIC, bm_app, bm_worker;
REVOKE ALL ON FUNCTION bm.resolve_operations_authority(uuid, uuid, uuid, text, uuid, uuid, text, text[], boolean, timestamptz)
  FROM PUBLIC, bm_app, bm_worker;
REVOKE ALL ON FUNCTION bm.operations_resolve_local(date, time, text)
  FROM PUBLIC, bm_app, bm_worker;
REVOKE ALL ON FUNCTION bm.operations_business_day_for_date(uuid, uuid, date, boolean)
  FROM PUBLIC, bm_app, bm_worker;
REVOKE ALL ON FUNCTION bm.operations_business_day_for_instant(uuid, uuid, timestamptz, boolean)
  FROM PUBLIC, bm_app, bm_worker;
REVOKE ALL ON FUNCTION bm.reserve_operations_command(uuid, uuid, text, text, jsonb)
  FROM PUBLIC, bm_app, bm_worker;
REVOKE ALL ON FUNCTION bm.complete_operations_command(uuid, uuid, text, text, jsonb)
  FROM PUBLIC, bm_app, bm_worker;
REVOKE ALL ON FUNCTION bm.project_safe_drop_revision(uuid, uuid, uuid)
  FROM PUBLIC, bm_app, bm_worker;
REVOKE ALL ON FUNCTION bm.create_safe_drop(uuid, uuid, uuid, timestamptz, smallint, uuid, text, uuid[], text, text, text, uuid, text)
  FROM PUBLIC, bm_worker;
REVOKE ALL ON FUNCTION bm.get_safe_drop(uuid, uuid, uuid, uuid) FROM PUBLIC, bm_worker;
REVOKE ALL ON FUNCTION bm.operations_snapshot_id(uuid, uuid, uuid, integer, uuid, text, timestamptz, text)
  FROM PUBLIC, bm_app, bm_worker;
REVOKE ALL ON FUNCTION bm.operation_visible_heads_at(uuid, uuid, timestamptz, boolean)
  FROM PUBLIC, bm_app, bm_worker;
REVOKE ALL ON FUNCTION bm.list_safe_drops(uuid, uuid, uuid, date, uuid, timestamptz, timestamptz, uuid, integer)
  FROM PUBLIC, bm_worker;

GRANT EXECUTE ON FUNCTION
  bm.create_safe_drop(uuid, uuid, uuid, timestamptz, smallint, uuid, text, uuid[], text, text, text, uuid, text)
  TO bm_app;
GRANT EXECUTE ON FUNCTION bm.get_safe_drop(uuid, uuid, uuid, uuid) TO bm_app;
GRANT EXECUTE ON FUNCTION
  bm.list_safe_drops(uuid, uuid, uuid, date, uuid, timestamptz, timestamptz, uuid, integer)
  TO bm_app;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
