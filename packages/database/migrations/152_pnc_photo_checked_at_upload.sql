-- PNC receipt photos are ready as soon as they are uploaded (owner, 17 Nov 2026).
--
-- On staging the receipt photo stayed on "Checking the photo…" until the page gave up, because the check
-- waited for the background verification queue. The upload request already reads the whole file, checks its
-- real type and decodes every pixel (EvidenceContentInspector with decodePixels) before this command runs, and
-- this command refuses any file whose size or checksum differs from its declaration. So a PNC receipt photo
-- whose real type matches its declaration is marked clean in the same transaction, its operation is recorded
-- as finished and no background verification job is queued for it (the same rule as Safe Drop and Payout
-- photos, migration 125). Reading the receipt still happens in the worker. Other evidence is unchanged.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

DO $patch$
DECLARE original text; definition text;
  checks text[][] := ARRAY[
    ARRAY['  response jsonb;
BEGIN', '  response jsonb;
  instant boolean := false;
BEGIN'],
    ARRAY['    RAISE EXCEPTION ''Evidence metadata changed concurrently'' USING ERRCODE = ''40001'';
  END IF;
', '    RAISE EXCEPTION ''Evidence metadata changed concurrently'' USING ERRCODE = ''40001'';
  END IF;
  -- PNC receipt photos were checked in full during the upload: ready straight away.
  IF evidence_row.purpose = ''pnc_report'' AND actual_media_type = declaration_row.declared_media_type THEN
    UPDATE bm.evidence_objects AS evidence SET status = ''clean'', version = next_metadata_version + 1
     WHERE evidence.tenant_id = context.tenant_id AND evidence.id = requested_evidence_id
       AND evidence.version = next_metadata_version AND evidence.status = ''quarantined'';
    IF NOT FOUND THEN
      RAISE EXCEPTION ''Evidence metadata changed concurrently'' USING ERRCODE = ''40001'';
    END IF;
    next_metadata_version := next_metadata_version + 1;
    instant := true;
  END IF;
'],
    ARRAY['  INSERT INTO bm.outbox_deliveries (tenant_id, event_id, consumer)
  VALUES (context.tenant_id, outbox_event_id, ''evidence-verify-job-enqueuer'');
', '  IF NOT instant THEN
    INSERT INTO bm.outbox_deliveries (tenant_id, event_id, consumer)
    VALUES (context.tenant_id, outbox_event_id, ''evidence-verify-job-enqueuer'');
  END IF;
'],
    ARRAY['     context.support_grant_id, ''evidence.commit_content'', command_key);
', '     context.support_grant_id, ''evidence.commit_content'', command_key);
  IF instant THEN
    UPDATE bm.evidence_async_operations AS operation
       SET state = ''succeeded'', result_resource_type = ''evidence'', result_resource_id = requested_evidence_id,
           version = operation.version + 1
     WHERE operation.tenant_id = context.tenant_id AND operation.id = operation_id;
  END IF;
'],
    ARRAY['    ''status'', ''quarantined'',
    ''operation_id'', operation_id,', '    ''status'', CASE WHEN instant THEN ''clean'' ELSE ''quarantined'' END,
    ''operation_id'', operation_id,']
  ];
  i int;
BEGIN
  original := pg_get_functiondef((SELECT p.oid FROM pg_proc p
    WHERE p.pronamespace = 'bm'::regnamespace AND p.proname = 'commit_evidence_content'));
  definition := original;
  FOR i IN 1 .. array_length(checks, 1) LOOP
    IF (length(definition) - length(replace(definition, checks[i][1], ''))) / length(checks[i][1]) <> 1 THEN
      RAISE EXCEPTION 'Unexpected commit_evidence_content definition (anchor %)', i;
    END IF;
    definition := replace(definition, checks[i][1], checks[i][2]);
  END LOOP;
  EXECUTE definition;
END $patch$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
