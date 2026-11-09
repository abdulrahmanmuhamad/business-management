-- Photo with every employee Safe Drop and Payout (owner decision, 8 Nov 2026).
--  * A photo (receipt, drop slip) can now be uploaded BEFORE the entry is saved, by anyone allowed
--    to create entries at the location (employees on a live shift, managers, owners). The upload is
--    bound to the person who started it (bm.entry_photo_drafts) and goes through the normal private
--    storage and verification pipeline; once clean it is attached when the entry is saved.
--  * Per-location rule bm.location_entry_photo_rule: when on, the database refuses an employee's
--    new Safe Drop or Payout that carries no photo (checked when the transaction commits).
--    Every existing location starts with the rule on; locations created in the app
--    (first-business setup and Add location) start with it on. Owners and partners can switch it off.
--  * Corrections are not checked by the rule; owners and managers are never required to attach one.
-- Append-only: earlier migrations are untouched.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE TABLE bm.entry_photo_drafts (
  tenant_id uuid NOT NULL,
  evidence_id uuid NOT NULL,
  location_id uuid NOT NULL,
  actor_membership_id uuid NOT NULL,
  created_by_actor_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, evidence_id),
  FOREIGN KEY (tenant_id, evidence_id, created_by_actor_id)
    REFERENCES bm.evidence_objects(tenant_id, id, created_by_actor_id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, actor_membership_id) REFERENCES bm.tenant_memberships(tenant_id, id) ON DELETE RESTRICT
);
CREATE TRIGGER immutable BEFORE UPDATE OR DELETE ON bm.entry_photo_drafts FOR EACH ROW EXECUTE FUNCTION bm.reject_immutable_change();
ALTER TABLE bm.entry_photo_drafts ENABLE ROW LEVEL SECURITY;
ALTER TABLE bm.entry_photo_drafts FORCE ROW LEVEL SECURITY;
CREATE POLICY executor ON bm.entry_photo_drafts TO bm_queue_executor USING (true) WITH CHECK (true);
REVOKE ALL ON bm.entry_photo_drafts FROM PUBLIC, bm_app, bm_worker;
GRANT SELECT, INSERT ON bm.entry_photo_drafts TO bm_queue_executor;

CREATE TABLE bm.location_entry_photo_rule (
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  required boolean NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_by_actor_id uuid REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  updated_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, location_id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT
);
ALTER TABLE bm.location_entry_photo_rule ENABLE ROW LEVEL SECURITY;
ALTER TABLE bm.location_entry_photo_rule FORCE ROW LEVEL SECURITY;
CREATE POLICY executor ON bm.location_entry_photo_rule TO bm_queue_executor USING (true) WITH CHECK (true);
REVOKE ALL ON bm.location_entry_photo_rule FROM PUBLIC, bm_app, bm_worker;
GRANT SELECT, INSERT, UPDATE ON bm.location_entry_photo_rule TO bm_queue_executor;

-- Every location that exists today starts with the rule on.
INSERT INTO bm.location_entry_photo_rule (tenant_id, location_id, required)
SELECT l.tenant_id, l.id, true FROM bm.locations l;

-- True when the person may create Safe Drops or Payouts at the location right now.
CREATE FUNCTION bm.entry_photo_draft_allowed(
  p_tenant uuid, p_actor uuid, p_membership uuid, p_role text, p_location uuid
) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
BEGIN
  IF p_tenant IS NULL OR p_actor IS NULL OR p_membership IS NULL OR p_location IS NULL THEN RETURN false; END IF;
  RETURN COALESCE((bm.resolve_operations_authority(
    p_tenant, p_actor, p_membership, p_role, NULL, p_location, 'create',
    ARRAY['operations.*']::text[], true, statement_timestamp()
  )->>'allowed')::boolean, false);
END $function$;

CREATE FUNCTION bm.entry_photo_required(p_tenant uuid, p_location uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT COALESCE((SELECT r.required FROM bm.location_entry_photo_rule r
                    WHERE r.tenant_id = p_tenant AND r.location_id = p_location), false);
$function$;

CREATE FUNCTION bm.start_entry_photo_intake(
  requested_session_id uuid, requested_location_id uuid,
  original_filename text, declared_media_type text, declared_byte_size bigint,
  declared_checksum_sha256 text, command_key text
)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog
AS $$
DECLARE context record; replay record;
  command_payload jsonb; evidence_id uuid:=gen_random_uuid(); audit_id uuid:=gen_random_uuid();
  response jsonb;
BEGIN
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id,NULL);
  IF NOT FOUND OR context.membership_id IS NULL OR context.support_grant_id IS NOT NULL OR
     original_filename IS NULL OR
     length(original_filename) NOT BETWEEN 1 AND 255 OR length(btrim(original_filename))=0 OR
     original_filename IN ('.','..') OR position('/' IN original_filename)>0 OR
     position(chr(92) IN original_filename)>0 OR original_filename~'[[:cntrl:]]' OR
     declared_media_type NOT IN ('application/pdf','image/jpeg','image/png') OR
     declared_byte_size NOT BETWEEN 1 AND 20971520 OR
     declared_checksum_sha256!~'^[a-f0-9]{64}$' OR
     NOT EXISTS (SELECT 1 FROM bm.locations l WHERE l.tenant_id=context.tenant_id AND l.id=requested_location_id) OR
     NOT bm.entry_photo_draft_allowed(
       context.tenant_id,context.actor_id,context.membership_id,context.membership_role,requested_location_id
     ) THEN RAISE EXCEPTION 'entry photo intake not authorized' USING ERRCODE='42501';
  END IF;
  command_payload:=jsonb_build_object(
    'location_id',requested_location_id,'original_filename',original_filename,
    'declared_media_type',declared_media_type,'declared_byte_size',declared_byte_size,
    'declared_checksum_sha256',declared_checksum_sha256,'purpose','entry_attachment'
  );
  SELECT * INTO replay FROM bm.reserve_operations_command(
    context.tenant_id,context.actor_id,'evidence.start_intake',command_key,command_payload
  );
  IF replay.replayed THEN RETURN replay.stored_response; END IF;
  INSERT INTO bm.evidence_objects
    (tenant_id,id,location_id,purpose,source_kind,sensitivity,status,
     created_by_actor_id,retention_record_type,archive_after)
  VALUES
    (context.tenant_id,evidence_id,requested_location_id,'entry_attachment','manual_upload',
     'operational','awaiting_content',context.actor_id,'evidence',
     transaction_timestamp()+interval '3 years');
  INSERT INTO bm.evidence_intake_declarations
    (tenant_id,evidence_id,original_filename,declared_media_type,
     declared_byte_size,declared_checksum_sha256,created_by_actor_id)
  VALUES
    (context.tenant_id,evidence_id,original_filename,declared_media_type,
     declared_byte_size,declared_checksum_sha256,context.actor_id);
  INSERT INTO bm.entry_photo_drafts
    (tenant_id,evidence_id,location_id,actor_membership_id,created_by_actor_id)
  VALUES
    (context.tenant_id,evidence_id,requested_location_id,context.membership_id,context.actor_id);
  INSERT INTO bm.audit_events
    (tenant_id,id,location_id,actor_id,actor_kind,support_grant_id,
     action,record_type,record_id,record_version,details)
  VALUES
    (context.tenant_id,audit_id,requested_location_id,context.actor_id,'user',NULL,
     'evidence.intake_started','evidence',evidence_id,1,
     jsonb_build_object('source','entry-photo','status','awaiting_content'));
  response:=jsonb_build_object('id',evidence_id,'version',1,'state','awaiting_content');
  PERFORM bm.complete_operations_command(
    context.tenant_id,context.actor_id,'evidence.start_intake',command_key,response
  );
  RETURN response;
END
$$;

CREATE FUNCTION bm.get_entry_photo_upload_context(
  requested_session_id uuid, requested_evidence_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog
AS $$
DECLARE context record; evidence bm.evidence_objects%ROWTYPE;
  declaration bm.evidence_intake_declarations%ROWTYPE; binding record;
  head bm.evidence_object_versions%ROWTYPE; next_version integer;
BEGIN
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id,NULL);
  IF NOT FOUND OR context.membership_id IS NULL OR context.support_grant_id IS NOT NULL THEN RETURN NULL; END IF;
  SELECT map.* INTO binding
    FROM bm.entry_photo_drafts AS map
   WHERE map.tenant_id=context.tenant_id AND map.evidence_id=requested_evidence_id
     AND map.actor_membership_id=context.membership_id
     AND map.created_by_actor_id=context.actor_id
     AND bm.entry_photo_draft_allowed(
       context.tenant_id,context.actor_id,context.membership_id,context.membership_role,map.location_id
     );
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT object.* INTO evidence FROM bm.evidence_objects AS object
   WHERE object.tenant_id=context.tenant_id AND object.id=requested_evidence_id
     AND object.location_id=binding.location_id AND object.purpose='entry_attachment'
     AND object.sensitivity='operational' AND object.created_by_actor_id=context.actor_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT intake.* INTO declaration FROM bm.evidence_intake_declarations AS intake
   WHERE intake.tenant_id=evidence.tenant_id AND intake.evidence_id=evidence.id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF evidence.status='awaiting_content' AND evidence.current_object_version IS NULL AND
     evidence.version=1 AND NOT EXISTS (
       SELECT 1 FROM bm.evidence_object_versions AS version
        WHERE version.tenant_id=evidence.tenant_id AND version.evidence_id=evidence.id
     ) THEN next_version:=1;
  ELSIF evidence.status IN ('quarantined','clean') AND evidence.current_object_version=1 AND
        ((evidence.status='quarantined' AND evidence.version>=2) OR
         (evidence.status='clean' AND evidence.version>=3)) THEN
    SELECT version.* INTO head FROM bm.evidence_object_versions AS version
     WHERE version.tenant_id=evidence.tenant_id AND version.evidence_id=evidence.id
       AND version.object_version=evidence.current_object_version;
    IF NOT FOUND OR (SELECT count(*) FROM bm.evidence_object_versions AS version
      WHERE version.tenant_id=evidence.tenant_id AND version.evidence_id=evidence.id)<>1 OR
      head.original_filename IS DISTINCT FROM declaration.original_filename OR
      head.media_type IS DISTINCT FROM declaration.declared_media_type OR
      head.byte_size IS DISTINCT FROM declaration.declared_byte_size OR
      head.checksum_sha256 IS DISTINCT FROM declaration.declared_checksum_sha256 THEN RETURN NULL; END IF;
    next_version:=NULL;
  ELSE RETURN NULL;
  END IF;
  RETURN jsonb_build_object(
    'metadataVersion',evidence.version,'currentObjectVersion',evidence.current_object_version,
    'nextObjectVersion',next_version,'purpose',evidence.purpose,
    'originalFilename',declaration.original_filename,
    'declaredMediaType',declaration.declared_media_type,
    'declaredByteSize',declaration.declared_byte_size,
    'declaredChecksumSha256',declaration.declared_checksum_sha256
  );
END
$$;

CREATE FUNCTION bm.get_entry_photo_content_replay(
  requested_session_id uuid, requested_evidence_id uuid, command_key text
)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog
AS $$
DECLARE context record; binding record; command record; object record;
BEGIN
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id,NULL);
  IF NOT FOUND OR context.membership_id IS NULL OR context.support_grant_id IS NOT NULL THEN
    RETURN jsonb_build_object('status','none');
  END IF;
  SELECT map.* INTO binding FROM bm.entry_photo_drafts AS map
   WHERE map.tenant_id=context.tenant_id AND map.evidence_id=requested_evidence_id
     AND map.actor_membership_id=context.membership_id AND map.created_by_actor_id=context.actor_id
     AND bm.entry_photo_draft_allowed(
       context.tenant_id,context.actor_id,context.membership_id,context.membership_role,map.location_id
     );
  IF NOT FOUND THEN RETURN jsonb_build_object('status','none'); END IF;
  SELECT idempotency.* INTO command FROM bm.idempotency_records AS idempotency
   WHERE idempotency.tenant_id=context.tenant_id AND idempotency.actor_id=context.actor_id
     AND idempotency.operation='evidence.commit_content' AND idempotency.idempotency_key=command_key;
  IF NOT FOUND THEN RETURN jsonb_build_object('status','none'); END IF;
  IF command.status<>'completed' OR command.response IS NULL OR
     command.response->>'evidence_id' IS DISTINCT FROM requested_evidence_id::text THEN
    RETURN jsonb_build_object('status','conflict');
  END IF;
  SELECT version.* INTO object FROM bm.evidence_object_versions AS version
   WHERE version.tenant_id=context.tenant_id AND version.evidence_id=requested_evidence_id
     AND version.object_version=(command.response->>'object_version')::integer;
  IF NOT FOUND THEN RETURN jsonb_build_object('status','conflict'); END IF;
  RETURN jsonb_build_object(
    'status','replay','expectedEvidenceVersion',(command.response->>'evidence_version')::integer-1,
    'objectVersion',object.object_version,'actualMediaType',object.media_type,
    'actualByteSize',object.byte_size,'actualChecksumSha256',object.checksum_sha256,
    'storageProvider',object.storage_provider,'storageKey',object.storage_key,
    'providerObjectVersion',object.provider_object_version
  );
EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN
  RETURN jsonb_build_object('status','conflict');
END
$$;

CREATE FUNCTION bm.commit_entry_photo_content(
  requested_session_id uuid, requested_evidence_id uuid,
  expected_evidence_version integer, requested_object_version integer,
  actual_media_type text, actual_byte_size bigint, actual_checksum_sha256 text,
  requested_storage_provider text, requested_storage_key text,
  requested_provider_object_version text, command_key text
)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog
AS $$
DECLARE context record; binding record; evidence bm.evidence_objects%ROWTYPE;
  declaration bm.evidence_intake_declarations%ROWTYPE; replay record;
  command_payload jsonb; next_metadata_version integer;
  operation_id uuid:=gen_random_uuid(); audit_id uuid:=gen_random_uuid();
  outbox_event_id uuid:=gen_random_uuid(); response jsonb;
BEGIN
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id,NULL);
  IF NOT FOUND OR context.membership_id IS NULL OR context.support_grant_id IS NOT NULL THEN
    RAISE EXCEPTION 'entry photo upload not authorized' USING ERRCODE='42501';
  END IF;
  SELECT map.* INTO binding
    FROM bm.entry_photo_drafts AS map
   WHERE map.tenant_id=context.tenant_id AND map.evidence_id=requested_evidence_id
     AND map.actor_membership_id=context.membership_id AND map.created_by_actor_id=context.actor_id
     AND bm.entry_photo_draft_allowed(
       context.tenant_id,context.actor_id,context.membership_id,context.membership_role,map.location_id
     );
  IF NOT FOUND THEN RAISE EXCEPTION 'entry photo upload not authorized' USING ERRCODE='42501'; END IF;
  SELECT object.* INTO evidence FROM bm.evidence_objects AS object
   WHERE object.tenant_id=context.tenant_id AND object.id=requested_evidence_id
     AND object.location_id=binding.location_id AND object.purpose='entry_attachment'
     AND object.sensitivity='operational' AND object.created_by_actor_id=context.actor_id
   FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'entry photo upload not authorized' USING ERRCODE='42501'; END IF;
  command_payload:=jsonb_build_object(
    'evidence_id',requested_evidence_id::text,
    'expected_evidence_version',expected_evidence_version,
    'object_version',requested_object_version,'actual_media_type',actual_media_type,
    'actual_byte_size',actual_byte_size,'actual_checksum_sha256',actual_checksum_sha256,
    'storage_provider',requested_storage_provider,'storage_key',requested_storage_key,
    'provider_object_version',requested_provider_object_version
  );
  SELECT * INTO replay FROM bm.reserve_operations_command(
    context.tenant_id,context.actor_id,'evidence.commit_content',command_key,command_payload
  );
  IF replay.replayed THEN RETURN replay.stored_response; END IF;
  SELECT intake.* INTO declaration FROM bm.evidence_intake_declarations AS intake
   WHERE intake.tenant_id=context.tenant_id AND intake.evidence_id=requested_evidence_id FOR SHARE;
  IF NOT FOUND OR evidence.version<>expected_evidence_version OR evidence.status<>'awaiting_content' OR
     requested_object_version<>1 OR evidence.current_object_version IS NOT NULL OR
     declaration.declared_media_type<>actual_media_type OR
     declaration.declared_byte_size<>actual_byte_size OR
     declaration.declared_checksum_sha256<>actual_checksum_sha256 THEN
    RAISE EXCEPTION 'entry photo content state conflict' USING ERRCODE='40001';
  END IF;
  INSERT INTO bm.evidence_object_versions
    (tenant_id,evidence_id,object_version,original_filename,media_type,byte_size,
     checksum_sha256,storage_provider,storage_key,provider_object_version,created_by_actor_id)
  VALUES
    (context.tenant_id,requested_evidence_id,requested_object_version,
     declaration.original_filename,actual_media_type,actual_byte_size,
     actual_checksum_sha256,requested_storage_provider,requested_storage_key,
     requested_provider_object_version,context.actor_id);
  next_metadata_version:=evidence.version+1;
  UPDATE bm.evidence_objects SET current_object_version=requested_object_version,
         status='quarantined',version=next_metadata_version
   WHERE tenant_id=context.tenant_id AND id=requested_evidence_id
     AND version=expected_evidence_version;
  IF NOT FOUND THEN RAISE EXCEPTION 'entry photo changed concurrently' USING ERRCODE='40001'; END IF;
  INSERT INTO bm.audit_events
    (tenant_id,id,location_id,actor_id,actor_kind,support_grant_id,
     action,record_type,record_id,record_version,details)
  VALUES
    (context.tenant_id,audit_id,binding.location_id,context.actor_id,'user',NULL,
     'evidence.content_committed','evidence',requested_evidence_id,next_metadata_version,
     jsonb_build_object('source','entry-photo','object_version',requested_object_version,
                        'status','quarantined','entry_photo_draft',true));
  INSERT INTO bm.outbox_events
    (tenant_id,id,location_id,aggregate_type,aggregate_id,aggregate_version,
     event_type,schema_version,payload)
  VALUES
    (context.tenant_id,outbox_event_id,binding.location_id,'evidence',requested_evidence_id,
     next_metadata_version,'internal.evidence.verify.v1',1,
     jsonb_build_object('evidence_id',requested_evidence_id::text,
                        'evidence_object_version',requested_object_version));
  INSERT INTO bm.outbox_deliveries(tenant_id,event_id,consumer)
  VALUES(context.tenant_id,outbox_event_id,'evidence-verify-job-enqueuer');
  INSERT INTO bm.evidence_async_operations
    (tenant_id,id,location_id,evidence_id,evidence_object_version,
     evidence_metadata_version,requested_by_actor_id,requested_support_grant_id,
     command_operation,command_idempotency_key)
  VALUES
    (context.tenant_id,operation_id,binding.location_id,requested_evidence_id,
     requested_object_version,next_metadata_version,context.actor_id,NULL,
     'evidence.commit_content',command_key);
  response:=jsonb_build_object(
    'evidence_id',requested_evidence_id,'evidence_version',next_metadata_version,
    'object_version',requested_object_version,'status','quarantined',
    'operation_id',operation_id,'audit_id',audit_id,'outbox_event_id',outbox_event_id
  );
  PERFORM bm.complete_operations_command(
    context.tenant_id,context.actor_id,'evidence.commit_content',command_key,response
  );
  RETURN response;
END
$$;

CREATE FUNCTION bm.record_entry_photo_reconciliation_marker(
  requested_session_id uuid, requested_evidence_id uuid, requested_object_version integer,
  requested_storage_provider text, requested_storage_key text,
  observed_byte_size bigint, observed_checksum_sha256 text,
  requested_provider_object_version text, command_key text
)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog
AS $$
DECLARE context record; binding record; replay record; command_payload jsonb;
  marker_id uuid:=gen_random_uuid(); audit_id uuid:=gen_random_uuid(); response jsonb;
BEGIN
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id,NULL);
  IF NOT FOUND OR context.membership_id IS NULL OR context.support_grant_id IS NOT NULL THEN
    RAISE EXCEPTION 'entry photo reconciliation not authorized' USING ERRCODE='42501';
  END IF;
  SELECT map.* INTO binding
    FROM bm.entry_photo_drafts AS map
   WHERE map.tenant_id=context.tenant_id AND map.evidence_id=requested_evidence_id
     AND map.actor_membership_id=context.membership_id AND map.created_by_actor_id=context.actor_id
     AND bm.entry_photo_draft_allowed(
       context.tenant_id,context.actor_id,context.membership_id,context.membership_role,map.location_id
     );
  IF NOT FOUND OR requested_object_version<1 OR observed_byte_size NOT BETWEEN 1 AND 20971520 OR
     observed_checksum_sha256!~'^[a-f0-9]{64}$' THEN
    RAISE EXCEPTION 'entry photo reconciliation not authorized' USING ERRCODE='42501';
  END IF;
  command_payload:=jsonb_build_object(
    'evidence_id',requested_evidence_id::text,'object_version',requested_object_version,
    'storage_provider',requested_storage_provider,'storage_key',requested_storage_key,
    'observed_byte_size',observed_byte_size,
    'observed_checksum_sha256',observed_checksum_sha256,
    'provider_object_version',requested_provider_object_version
  );
  SELECT * INTO replay FROM bm.reserve_operations_command(
    context.tenant_id,context.actor_id,'evidence.record_reconciliation',command_key,command_payload
  );
  IF replay.replayed THEN RETURN replay.stored_response; END IF;
  INSERT INTO bm.evidence_object_reconciliation_markers
    (tenant_id,id,evidence_id,object_version,storage_provider,storage_key,
     observed_byte_size,observed_checksum_sha256,provider_object_version,
     recorded_by_actor_id,recorded_support_grant_id)
  VALUES
    (context.tenant_id,marker_id,requested_evidence_id,requested_object_version,
     requested_storage_provider,requested_storage_key,observed_byte_size,
     observed_checksum_sha256,requested_provider_object_version,context.actor_id,NULL);
  INSERT INTO bm.audit_events
    (tenant_id,id,location_id,actor_id,actor_kind,support_grant_id,
     action,record_type,record_id,record_version,details)
  SELECT context.tenant_id,audit_id,binding.location_id,context.actor_id,'user',NULL,
         'evidence.reconciliation_recorded','evidence',requested_evidence_id,evidence.version,
         jsonb_build_object('source','entry-photo','object_version',requested_object_version,
                            'entry_photo_draft',true)
    FROM bm.evidence_objects AS evidence
   WHERE evidence.tenant_id=context.tenant_id AND evidence.id=requested_evidence_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'entry photo was not found' USING ERRCODE='P0002'; END IF;
  response:=jsonb_build_object(
    'marker_id',marker_id,'evidence_id',requested_evidence_id,
    'object_version',requested_object_version
  );
  PERFORM bm.complete_operations_command(
    context.tenant_id,context.actor_id,'evidence.record_reconciliation',command_key,response
  );
  RETURN response;
END
$$;

-- Status of a photo the person uploaded themselves (before or after it was attached).
CREATE FUNCTION bm.get_entry_photo_record(
  requested_session_id uuid, requested_evidence_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog
AS $$
DECLARE context record; evidence bm.evidence_objects%ROWTYPE;
  object bm.evidence_object_versions%ROWTYPE; declaration bm.evidence_intake_declarations%ROWTYPE;
BEGIN
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id,NULL);
  IF NOT FOUND OR context.membership_id IS NULL OR context.support_grant_id IS NOT NULL THEN RETURN NULL; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM bm.entry_photo_drafts AS map
     WHERE map.tenant_id=context.tenant_id AND map.evidence_id=requested_evidence_id
       AND map.actor_membership_id=context.membership_id AND map.created_by_actor_id=context.actor_id
  ) THEN RETURN NULL; END IF;
  SELECT item.* INTO evidence FROM bm.evidence_objects AS item
   WHERE item.tenant_id=context.tenant_id AND item.id=requested_evidence_id
     AND item.purpose='entry_attachment' AND item.sensitivity='operational';
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT version.* INTO object FROM bm.evidence_object_versions AS version
   WHERE version.tenant_id=evidence.tenant_id AND version.evidence_id=evidence.id
     AND version.object_version=evidence.current_object_version;
  SELECT intake.* INTO declaration FROM bm.evidence_intake_declarations AS intake
   WHERE intake.tenant_id=evidence.tenant_id AND intake.evidence_id=evidence.id;
  RETURN jsonb_build_object(
    'id',evidence.id,'version',evidence.version,'locationId',evidence.location_id,
    'createdBy',evidence.created_by_actor_id,'createdAt',evidence.created_at,
    'status',evidence.status,'sensitivity',evidence.sensitivity,
    'sourceKind',evidence.source_kind,'purpose',evidence.purpose,
    'objectVersion',object.object_version,'filename',object.original_filename,
    'mediaType',object.media_type,'byteSize',object.byte_size::text,
    'sha256',object.checksum_sha256,'storageProvider',object.storage_provider,
    'storageKey',object.storage_key,'providerObjectVersion',object.provider_object_version,
    'declaredFilename',declaration.original_filename,
    'declaredMediaType',declaration.declared_media_type,
    'declaredByteSize',declaration.declared_byte_size,
    'declaredSha256',declaration.declared_checksum_sha256
  );
END
$$;

-- Read the rule for a location (anyone in the business); owners and partners may change it.
CREATE FUNCTION bm.get_entry_photo_rule(requested_session_id uuid, requested_location_id uuid)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE context record; row_value record;
BEGIN
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id, NULL);
  IF NOT FOUND OR context.membership_id IS NULL THEN
    RAISE EXCEPTION 'entry photo rule is not authorized' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM bm.locations l WHERE l.tenant_id = context.tenant_id AND l.id = requested_location_id) THEN
    RAISE EXCEPTION 'location not found' USING ERRCODE = 'BM404';
  END IF;
  SELECT r.required, r.version INTO row_value FROM bm.location_entry_photo_rule r
   WHERE r.tenant_id = context.tenant_id AND r.location_id = requested_location_id;
  RETURN jsonb_build_object('location_id', requested_location_id,
    'required', COALESCE(row_value.required, false),
    'version', COALESCE(row_value.version, 0),
    'can_edit', context.membership_role IN ('primary_owner','partner') AND context.support_grant_id IS NULL);
END $function$;

CREATE FUNCTION bm.set_entry_photo_rule(
  requested_session_id uuid, requested_location_id uuid, requested_required boolean, expected_version integer
) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE context record; current_version integer; new_version integer;
BEGIN
  IF requested_required IS NULL OR expected_version IS NULL OR expected_version < 0 THEN
    RAISE EXCEPTION 'invalid entry photo rule' USING ERRCODE = 'BM422';
  END IF;
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id, NULL);
  IF NOT FOUND OR context.membership_role NOT IN ('primary_owner','partner') OR context.support_grant_id IS NOT NULL THEN
    RAISE EXCEPTION 'entry photo rule is not authorized' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM bm.locations l WHERE l.tenant_id = context.tenant_id AND l.id = requested_location_id) THEN
    RAISE EXCEPTION 'location not found' USING ERRCODE = 'BM404';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(context.tenant_id::text || ':' || requested_location_id::text, 123123));
  SELECT r.version INTO current_version FROM bm.location_entry_photo_rule r
   WHERE r.tenant_id = context.tenant_id AND r.location_id = requested_location_id FOR UPDATE;
  IF COALESCE(current_version, 0) <> expected_version THEN
    RAISE EXCEPTION 'stale entry photo rule' USING ERRCODE = 'BM409', CONSTRAINT = 'entry_photo_rule_state_conflict';
  END IF;
  new_version := expected_version + 1;
  IF expected_version = 0 THEN
    INSERT INTO bm.location_entry_photo_rule (tenant_id, location_id, required, version, updated_by_actor_id)
    VALUES (context.tenant_id, requested_location_id, requested_required, new_version, context.actor_id);
  ELSE
    UPDATE bm.location_entry_photo_rule
       SET required = requested_required, version = new_version,
           updated_by_actor_id = context.actor_id, updated_at = transaction_timestamp()
     WHERE tenant_id = context.tenant_id AND location_id = requested_location_id;
  END IF;
  INSERT INTO bm.audit_events (tenant_id, id, location_id, actor_id, action, record_type, record_id, record_version, details)
  VALUES (context.tenant_id, gen_random_uuid(), requested_location_id, context.actor_id,
          'settings.entry_photo_rule.changed', 'location', requested_location_id, new_version,
          jsonb_build_object('actor_kind','user','required', requested_required));
  RETURN jsonb_build_object('location_id', requested_location_id, 'required', requested_required,
    'version', new_version, 'can_edit', true);
END $function$;

-- When the transaction commits: an employee's new manual Safe Drop or Payout at a location with
-- the rule on must carry at least one attached file.
CREATE FUNCTION bm.enforce_entry_photo_rule() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
BEGIN
  IF NEW.kind IN ('safe_drop','payout') AND NEW.source_kind = 'manual'
     AND NEW.original_author_kind = 'tenant_membership'
     AND bm.entry_photo_required(NEW.tenant_id, NEW.location_id)
     AND EXISTS (SELECT 1 FROM bm.tenant_memberships m
                  WHERE m.tenant_id = NEW.tenant_id AND m.id = NEW.original_author_id AND m.role = 'employee')
     AND NOT EXISTS (SELECT 1 FROM bm.operation_revision_evidence link
                       JOIN bm.operation_record_revisions revision
                         ON revision.tenant_id = link.tenant_id AND revision.id = link.operation_revision_id
                      WHERE revision.tenant_id = NEW.tenant_id AND revision.operation_record_id = NEW.id) THEN
    RAISE EXCEPTION 'A photo is required with this entry' USING ERRCODE = 'BM422', CONSTRAINT = 'entry_photo_required';
  END IF;
  RETURN NULL;
END $function$;
CREATE CONSTRAINT TRIGGER entry_photo_required AFTER INSERT ON bm.operation_records
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION bm.enforce_entry_photo_rule();

-- Locations created in the app start with the rule on.
CREATE FUNCTION bm.entry_photo_rule_default(p_tenant uuid, p_location uuid) RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  INSERT INTO bm.location_entry_photo_rule (tenant_id, location_id, required)
  VALUES (p_tenant, p_location, true) ON CONFLICT DO NOTHING;
$function$;

DO $patch$
DECLARE original text; definition text; anchor text;
BEGIN
  original := pg_get_functiondef((SELECT p.oid FROM pg_proc p WHERE p.pronamespace = 'bm'::regnamespace AND p.proname = 'bootstrap_first_business'));
  anchor := 'currency_code, currency_precision, requested_pnc_window_cutoff, requested_business_day_cutoff);';
  IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN
    RAISE EXCEPTION 'Unexpected bootstrap_first_business definition';
  END IF;
  definition := replace(original, anchor, anchor || '
  PERFORM bm.entry_photo_rule_default(resolved_tenant_id, resolved_location_id);');
  EXECUTE definition;

  original := pg_get_functiondef((SELECT p.oid FROM pg_proc p WHERE p.pronamespace = 'bm'::regnamespace AND p.proname = 'create_location_v1'));
  anchor := 'requested_pnc_cutoff,requested_business_day_cutoff);';
  IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN
    RAISE EXCEPTION 'Unexpected create_location_v1 definition';
  END IF;
  definition := replace(original, anchor, anchor || '
  PERFORM bm.entry_photo_rule_default(context.tenant_id, resolved_location_id);');
  EXECUTE definition;
END
$patch$;

-- Payouts accept a photo the same person uploaded for this location (they cannot "view" evidence by grant).
DO $payout$
DECLARE original text; definition text; anchor text := 'AND (personal_allowed OR bm.evidence_action_authorized(';
BEGIN
  original := pg_get_functiondef('bm.payout_validate_evidence(uuid,uuid,uuid,uuid,uuid[])'::regprocedure);
  IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN
    RAISE EXCEPTION 'Unexpected payout_validate_evidence definition';
  END IF;
  definition := replace(original, anchor, 'AND (personal_allowed OR EXISTS (
         SELECT 1 FROM bm.entry_photo_drafts AS photo
          WHERE photo.tenant_id=evidence.tenant_id AND photo.evidence_id=evidence.id
            AND photo.location_id=requested_location_id AND photo.created_by_actor_id=context_actor_id
       ) OR bm.evidence_action_authorized(');
  EXECUTE definition;
END
$payout$;

-- create_payout keeps its own copy of the evidence check; it gets the same rule.
DO $create_payout$
DECLARE original text; definition text;
  anchor text := E'         AND bm.evidence_action_authorized(\n               evidence.tenant_id, evidence.location_id,\n               ''view'', ''evidence'', evidence.sensitivity\n             )\n    ) AS candidate;';
BEGIN
  original := pg_get_functiondef((SELECT p.oid FROM pg_proc p WHERE p.pronamespace = 'bm'::regnamespace AND p.proname = 'create_payout'));
  IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN
    RAISE EXCEPTION 'Unexpected create_payout definition';
  END IF;
  definition := replace(original, anchor, E'         AND (EXISTS (\n               SELECT 1 FROM bm.entry_photo_drafts AS photo\n                WHERE photo.tenant_id = evidence.tenant_id AND photo.evidence_id = evidence.id\n                  AND photo.location_id = requested_location_id AND photo.created_by_actor_id = context.actor_id\n             ) OR bm.evidence_action_authorized(\n               evidence.tenant_id, evidence.location_id,\n               ''view'', ''evidence'', evidence.sensitivity\n             ))\n    ) AS candidate;');
  EXECUTE definition;
END
$create_payout$;

DO $own$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'bm.entry_photo_draft_allowed(uuid,uuid,uuid,text,uuid)',
    'bm.entry_photo_required(uuid,uuid)',
    'bm.start_entry_photo_intake(uuid,uuid,text,text,bigint,text,text)',
    'bm.get_entry_photo_upload_context(uuid,uuid)',
    'bm.get_entry_photo_content_replay(uuid,uuid,text)',
    'bm.commit_entry_photo_content(uuid,uuid,integer,integer,text,bigint,text,text,text,text,text)',
    'bm.record_entry_photo_reconciliation_marker(uuid,uuid,integer,text,text,bigint,text,text,text)',
    'bm.get_entry_photo_record(uuid,uuid)',
    'bm.get_entry_photo_rule(uuid,uuid)',
    'bm.set_entry_photo_rule(uuid,uuid,boolean,integer)',
    'bm.enforce_entry_photo_rule()',
    'bm.entry_photo_rule_default(uuid,uuid)'
  ] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, bm_app, bm_worker', f);
  END LOOP;
END
$own$;
GRANT EXECUTE ON FUNCTION bm.start_entry_photo_intake(uuid,uuid,text,text,bigint,text,text) TO bm_app;
GRANT EXECUTE ON FUNCTION bm.get_entry_photo_upload_context(uuid,uuid) TO bm_app;
GRANT EXECUTE ON FUNCTION bm.get_entry_photo_content_replay(uuid,uuid,text) TO bm_app;
GRANT EXECUTE ON FUNCTION bm.commit_entry_photo_content(uuid,uuid,integer,integer,text,bigint,text,text,text,text,text) TO bm_app;
GRANT EXECUTE ON FUNCTION bm.record_entry_photo_reconciliation_marker(uuid,uuid,integer,text,text,bigint,text,text,text) TO bm_app;
GRANT EXECUTE ON FUNCTION bm.get_entry_photo_record(uuid,uuid) TO bm_app;
GRANT EXECUTE ON FUNCTION bm.get_entry_photo_rule(uuid,uuid) TO bm_app;
GRANT EXECUTE ON FUNCTION bm.set_entry_photo_rule(uuid,uuid,boolean,integer) TO bm_app;
-- First-business setup runs as its own owner role and starts the new location with the rule on.
GRANT EXECUTE ON FUNCTION bm.entry_photo_rule_default(uuid,uuid) TO bm_bootstrap_owner;
REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
