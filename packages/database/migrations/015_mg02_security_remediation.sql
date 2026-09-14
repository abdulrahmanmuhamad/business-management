-- MG-02 QA remediation. This is intentionally forward-only; migrations 001-014
-- remain immutable.

DO $migration$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bm_worker') THEN
    CREATE ROLE bm_worker NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
  END IF;
END
$migration$;

GRANT USAGE ON SCHEMA bm TO bm_worker;

-- Evidence access is business-actor authority, not caller-selected tenant
-- context. The check is deliberately current and database-authoritative.
CREATE OR REPLACE FUNCTION bm.evidence_actor_authorized(
  row_tenant_id uuid,
  row_location_id uuid
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, bm, bm_auth
AS $$
  SELECT bm.current_support_grant_id() IS NULL
    AND bm.current_actor_id() IS NOT NULL
    AND EXISTS (
      SELECT 1
      FROM bm_auth.users identity
      JOIN bm.tenant_memberships membership
        ON membership.user_id = identity.id
       AND membership.tenant_id = row_tenant_id
       AND membership.status = 'active'
      WHERE identity.id = bm.current_actor_id()
        AND identity.status = 'active'
        AND (
          membership.role IN ('primary_owner', 'partner')
          OR (
            row_location_id IS NOT NULL
            AND EXISTS (
              SELECT 1
              FROM bm.employee_location_assignments assignment
              WHERE assignment.tenant_id = membership.tenant_id
                AND assignment.employee_membership_id = membership.id
                AND assignment.location_id = row_location_id
                AND assignment.status = 'active'
                AND assignment.active_from <= CURRENT_DATE
                AND (assignment.active_until IS NULL OR assignment.active_until >= CURRENT_DATE)
            )
          )
        )
    )
$$;

REVOKE ALL ON FUNCTION bm.evidence_actor_authorized(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bm.evidence_actor_authorized(uuid, uuid) TO bm_app;

DROP POLICY tenant_isolation ON bm.evidence_objects;
CREATE POLICY evidence_business_actor_read ON bm.evidence_objects
  FOR SELECT TO bm_app
  USING (
    tenant_id = bm.current_tenant_id()
    AND bm.evidence_actor_authorized(tenant_id, location_id)
  );

CREATE POLICY evidence_business_actor_insert ON bm.evidence_objects
  FOR INSERT TO bm_app
  WITH CHECK (
    tenant_id = bm.current_tenant_id()
    AND created_by_actor_id = bm.current_actor_id()
    AND bm.evidence_actor_authorized(tenant_id, location_id)
  );

CREATE POLICY evidence_business_actor_update ON bm.evidence_objects
  FOR UPDATE TO bm_app
  USING (
    tenant_id = bm.current_tenant_id()
    AND bm.evidence_actor_authorized(tenant_id, location_id)
  )
  WITH CHECK (
    tenant_id = bm.current_tenant_id()
    AND bm.evidence_actor_authorized(tenant_id, location_id)
  );

DROP POLICY tenant_isolation ON bm.evidence_object_versions;
CREATE POLICY evidence_version_business_actor_read ON bm.evidence_object_versions
  FOR SELECT TO bm_app
  USING (
    tenant_id = bm.current_tenant_id()
    AND EXISTS (
      SELECT 1 FROM bm.evidence_objects evidence
      WHERE evidence.tenant_id = evidence_object_versions.tenant_id
        AND evidence.id = evidence_object_versions.evidence_id
    )
  );

CREATE POLICY evidence_version_business_actor_insert ON bm.evidence_object_versions
  FOR INSERT TO bm_app
  WITH CHECK (
    tenant_id = bm.current_tenant_id()
    AND created_by_actor_id = bm.current_actor_id()
    AND EXISTS (
      SELECT 1 FROM bm.evidence_objects evidence
      WHERE evidence.tenant_id = evidence_object_versions.tenant_id
        AND evidence.id = evidence_object_versions.evidence_id
    )
  );

CREATE POLICY evidence_worker_read ON bm.evidence_objects
  FOR SELECT TO bm_worker
  USING (
    current_user = 'bm_worker'
    AND tenant_id = bm.current_tenant_id()
    AND bm.current_actor_id() IS NULL
    AND bm.current_support_grant_id() IS NULL
  );

CREATE POLICY evidence_version_worker_read ON bm.evidence_object_versions
  FOR SELECT TO bm_worker
  USING (
    current_user = 'bm_worker'
    AND tenant_id = bm.current_tenant_id()
    AND bm.current_actor_id() IS NULL
    AND bm.current_support_grant_id() IS NULL
  );

-- Existing physical references must already be canonical and globally unique.
-- Abort atomically rather than guessing or rewriting storage ownership.
ALTER TABLE bm.evidence_object_versions NO FORCE ROW LEVEL SECURITY;

DO $migration$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM bm.evidence_object_versions
    WHERE storage_key <> 'tenants/' || tenant_id::text || '/evidence/' || evidence_id::text ||
      '/versions/' || object_version::text || '/original'
  ) THEN
    RAISE EXCEPTION '015: existing evidence storage key is not canonical for its tenant/evidence/version; no ownership rewrite was attempted';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM bm.evidence_object_versions
    GROUP BY storage_provider, storage_key
    HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION '015: a physical evidence provider/key is referenced more than once; no ownership rewrite was attempted';
  END IF;
END
$migration$;

ALTER TABLE bm.evidence_object_versions
  ADD CONSTRAINT evidence_object_versions_canonical_storage_key
  CHECK (
    storage_key = 'tenants/' || tenant_id::text || '/evidence/' || evidence_id::text ||
      '/versions/' || object_version::text || '/original'
  );

ALTER TABLE bm.evidence_object_versions
  DROP CONSTRAINT evidence_object_versions_tenant_id_storage_provider_storage_key_key;
ALTER TABLE bm.evidence_object_versions
  ADD CONSTRAINT evidence_object_versions_physical_identity_unique
  UNIQUE (storage_provider, storage_key);

ALTER TABLE bm.evidence_object_versions FORCE ROW LEVEL SECURITY;

-- Historical versions are immutable. The generic MG-02 metadata primitive may
-- advance a head, but lifecycle changes await a reviewed BM-008 command.
CREATE OR REPLACE FUNCTION bm.guard_evidence_object_update()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  IF (NEW.tenant_id, NEW.id, NEW.location_id, NEW.purpose, NEW.source_kind,
      NEW.sensitivity, NEW.created_by_actor_id, NEW.created_at) IS DISTINCT FROM
     (OLD.tenant_id, OLD.id, OLD.location_id, OLD.purpose, OLD.source_kind,
      OLD.sensitivity, OLD.created_by_actor_id, OLD.created_at) THEN
    RAISE EXCEPTION 'Evidence identity, scope, provenance, and sensitivity are immutable'
      USING ERRCODE = '55000';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    RAISE EXCEPTION 'Evidence lifecycle changes require a reviewed command'
      USING ERRCODE = '42501';
  END IF;
  IF NEW.current_object_version IS DISTINCT FROM OLD.current_object_version
     AND (OLD.current_object_version IS NOT NULL AND (
       NEW.current_object_version IS NULL OR NEW.current_object_version < OLD.current_object_version
     )) THEN
    RAISE EXCEPTION 'Evidence current head cannot move backward'
      USING ERRCODE = '55000';
  END IF;
  IF NEW.version <> OLD.version + 1 THEN
    RAISE EXCEPTION 'Evidence metadata updates must advance version by exactly one'
      USING ERRCODE = '40001';
  END IF;
  NEW.updated_at := transaction_timestamp();
  RETURN NEW;
END
$$;

-- Every registered MG-02 job has a closed schema at the database boundary.
-- Unknown job types remain representable so the worker can quarantine poison
-- work, but application runtime cannot directly insert any durable job.
ALTER TABLE bm.durable_jobs
  ADD CONSTRAINT durable_jobs_registered_payload_shape
  CHECK (
    job_type <> 'internal.evidence.noop.v1'
    OR (
      handler_version = 1
      AND evidence_id IS NOT NULL
      AND evidence_object_version IS NOT NULL
      AND payload = jsonb_build_object(
        'evidence_id', evidence_id::text,
        'evidence_object_version', evidence_object_version
      )
    )
  );

REVOKE ALL ON bm.durable_jobs, bm.job_enqueue_receipts, bm.job_attempts FROM bm_app;

GRANT SELECT ON bm.tenants, bm.evidence_objects, bm.evidence_object_versions,
  bm.audit_events, bm.outbox_events TO bm_worker;
GRANT SELECT, UPDATE ON bm.outbox_deliveries TO bm_worker;
GRANT SELECT, INSERT ON bm.consumer_effects TO bm_worker;
GRANT SELECT, INSERT, UPDATE ON bm.durable_jobs TO bm_worker;
GRANT SELECT, INSERT ON bm.job_enqueue_receipts TO bm_worker;
GRANT SELECT, INSERT, UPDATE ON bm.job_attempts TO bm_worker;

DO $policy$
DECLARE
  table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY[
    'tenants', 'audit_events', 'outbox_events', 'outbox_deliveries', 'consumer_effects',
    'durable_jobs', 'job_enqueue_receipts', 'job_attempts'
  ]
  LOOP
    EXECUTE format(
      'CREATE POLICY worker_tenant_isolation ON bm.%I TO bm_worker USING (current_user = ''bm_worker'' AND %s = bm.current_tenant_id() AND bm.current_actor_id() IS NULL AND bm.current_support_grant_id() IS NULL) WITH CHECK (current_user = ''bm_worker'' AND %s = bm.current_tenant_id() AND bm.current_actor_id() IS NULL AND bm.current_support_grant_id() IS NULL)',
      table_name,
      CASE WHEN table_name = 'tenants' THEN 'id' ELSE 'tenant_id' END,
      CASE WHEN table_name = 'tenants' THEN 'id' ELSE 'tenant_id' END
    );
  END LOOP;
END
$policy$;
