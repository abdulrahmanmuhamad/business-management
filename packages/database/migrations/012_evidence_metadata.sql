CREATE TABLE bm.evidence_objects (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  location_id uuid,
  purpose text NOT NULL CHECK (purpose IN ('entry_attachment', 'pos_report', 'pnc_report')),
  source_kind text NOT NULL CHECK (source_kind IN ('manual_upload', 'authorized_connector')),
  sensitivity text NOT NULL CHECK (sensitivity IN ('operational', 'payroll', 'mixed', 'unknown')),
  status text NOT NULL DEFAULT 'awaiting_content'
    CHECK (status IN ('awaiting_content', 'quarantined', 'clean', 'rejected')),
  current_object_version integer,
  created_by_actor_id uuid NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  retention_record_type text NOT NULL DEFAULT 'evidence'
    CHECK (length(retention_record_type) BETWEEN 1 AND 100 AND retention_record_type = btrim(retention_record_type)),
  retention_policy_version integer CHECK (retention_policy_version > 0),
  archive_after timestamptz,
  archived_at timestamptz,
  legal_hold boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id) REFERENCES bm.tenants(id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT,
  CHECK (current_object_version IS NULL OR current_object_version > 0),
  CHECK ((status = 'awaiting_content') = (current_object_version IS NULL)),
  CHECK (archive_after IS NULL OR archive_after >= created_at),
  CHECK (archived_at IS NULL OR archived_at >= created_at)
);

CREATE TABLE bm.evidence_object_versions (
  tenant_id uuid NOT NULL,
  evidence_id uuid NOT NULL,
  object_version integer NOT NULL CHECK (object_version > 0),
  original_filename text NOT NULL
    CHECK (length(original_filename) BETWEEN 1 AND 255)
    CHECK (length(btrim(original_filename)) > 0)
    CHECK (original_filename NOT IN ('.', '..'))
    CHECK (position('/' IN original_filename) = 0 AND position(chr(92) IN original_filename) = 0)
    CHECK (original_filename !~ '[[:cntrl:]]'),
  media_type text NOT NULL
    CHECK (media_type IN ('application/pdf', 'image/jpeg', 'image/png', 'text/csv')),
  byte_size bigint NOT NULL CHECK (byte_size BETWEEN 1 AND 20971520),
  checksum_algorithm text NOT NULL DEFAULT 'sha256' CHECK (checksum_algorithm = 'sha256'),
  checksum_sha256 text NOT NULL CHECK (checksum_sha256 ~ '^[a-f0-9]{64}$'),
  storage_provider text NOT NULL
    CHECK (storage_provider ~ '^[a-z][a-z0-9._-]{0,63}$'),
  storage_key text NOT NULL
    CHECK (length(storage_key) BETWEEN 1 AND 512)
    CHECK (storage_key ~ '^[A-Za-z0-9][A-Za-z0-9/_=.+-]{0,511}$')
    CHECK (storage_key !~ '(^|/)\.\.?(/|$)' AND storage_key !~ '//'),
  provider_object_version text
    CHECK (provider_object_version IS NULL OR (
      length(provider_object_version) BETWEEN 1 AND 200 AND
      provider_object_version !~ '[[:cntrl:]]'
    )),
  created_by_actor_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, evidence_id, object_version),
  UNIQUE (tenant_id, storage_provider, storage_key),
  FOREIGN KEY (tenant_id, evidence_id) REFERENCES bm.evidence_objects(tenant_id, id) ON DELETE RESTRICT
);

ALTER TABLE bm.evidence_objects
  ADD CONSTRAINT evidence_objects_current_version_fk
  FOREIGN KEY (tenant_id, id, current_object_version)
  REFERENCES bm.evidence_object_versions(tenant_id, evidence_id, object_version)
  DEFERRABLE INITIALLY DEFERRED;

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
  IF NEW.version <> OLD.version + 1 THEN
    RAISE EXCEPTION 'Evidence metadata updates must advance version by exactly one'
      USING ERRCODE = '40001';
  END IF;
  NEW.updated_at := transaction_timestamp();
  RETURN NEW;
END
$$;

CREATE TRIGGER evidence_objects_update_guard
BEFORE UPDATE ON bm.evidence_objects
FOR EACH ROW EXECUTE FUNCTION bm.guard_evidence_object_update();

CREATE TRIGGER evidence_object_versions_immutable
BEFORE UPDATE OR DELETE ON bm.evidence_object_versions
FOR EACH ROW EXECUTE FUNCTION bm.reject_immutable_change();

CREATE INDEX evidence_objects_location_created_idx
  ON bm.evidence_objects (tenant_id, location_id, created_at, id)
  WHERE location_id IS NOT NULL;

-- Intentionally non-unique: identical bytes may remain separate logical evidence.
-- Tenant leads the key so no cross-tenant checksum oracle or dedup identity exists.
CREATE INDEX evidence_object_versions_checksum_idx
  ON bm.evidence_object_versions (tenant_id, checksum_sha256, byte_size, evidence_id, object_version);

ALTER TABLE bm.evidence_objects ENABLE ROW LEVEL SECURITY;
ALTER TABLE bm.evidence_objects FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON bm.evidence_objects
  USING (tenant_id = bm.current_tenant_id() AND bm.current_support_grant_id() IS NULL)
  WITH CHECK (tenant_id = bm.current_tenant_id() AND bm.current_support_grant_id() IS NULL);

ALTER TABLE bm.evidence_object_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE bm.evidence_object_versions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON bm.evidence_object_versions
  USING (tenant_id = bm.current_tenant_id() AND bm.current_support_grant_id() IS NULL)
  WITH CHECK (tenant_id = bm.current_tenant_id() AND bm.current_support_grant_id() IS NULL);

GRANT SELECT, INSERT, UPDATE ON bm.evidence_objects TO bm_app;
GRANT SELECT, INSERT ON bm.evidence_object_versions TO bm_app;
