-- Photos with Safe Drops and Payouts are ready as soon as they are uploaded (owner decision, 9 Nov 2026).
--
-- Before this, an uploaded photo waited in the background verification queue before the entry could be
-- saved, which kept staff waiting at the counter. The upload request itself already reads the whole file,
-- checks its real type and decodes the picture before this command runs, and this command refuses any file
-- whose actual type, size or checksum differs from its declaration. So an entry photo is now marked clean
-- in the same transaction, and no background verification job is queued for it. Other evidence (POS, PNC,
-- report files, attachments added later in My entries) is unchanged.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

DO $patch$
DECLARE original text; definition text;
  checks text[][] := ARRAY[
    ARRAY['  IF NOT FOUND THEN RAISE EXCEPTION ''entry photo changed concurrently'' USING ERRCODE=''40001''; END IF;',
          '  IF NOT FOUND THEN RAISE EXCEPTION ''entry photo changed concurrently'' USING ERRCODE=''40001''; END IF;
  -- Checked while uploading: ready straight away.
  UPDATE bm.evidence_objects SET status=''clean'',version=next_metadata_version+1
   WHERE tenant_id=context.tenant_id AND id=requested_evidence_id AND version=next_metadata_version
     AND status=''quarantined'';
  IF NOT FOUND THEN RAISE EXCEPTION ''entry photo changed concurrently'' USING ERRCODE=''40001''; END IF;
  next_metadata_version:=next_metadata_version+1;'],
    ARRAY['''status'',''quarantined'',''entry_photo_draft'',true',
          '''status'',''clean'',''entry_photo_draft'',true,''checked_at_upload'',true'],
    ARRAY['  INSERT INTO bm.outbox_deliveries(tenant_id,event_id,consumer)
  VALUES(context.tenant_id,outbox_event_id,''evidence-verify-job-enqueuer'');
', ''],
    ARRAY['''object_version'',requested_object_version,''status'',''quarantined'',',
          '''object_version'',requested_object_version,''status'',''clean'',']
  ];
  i int;
BEGIN
  original := pg_get_functiondef((SELECT p.oid FROM pg_proc p
    WHERE p.pronamespace = 'bm'::regnamespace AND p.proname = 'commit_entry_photo_content'));
  definition := original;
  FOR i IN 1 .. array_length(checks, 1) LOOP
    IF (length(definition) - length(replace(definition, checks[i][1], ''))) / length(checks[i][1]) <> 1 THEN
      RAISE EXCEPTION 'Unexpected commit_entry_photo_content definition (anchor %)', i;
    END IF;
    definition := replace(definition, checks[i][1], checks[i][2]);
  END LOOP;
  EXECUTE definition;
END $patch$;

-- Photos already uploaded and still waiting for the background check become ready now, so entries that
-- staff could not save can be saved. Only unattached Safe Drop/Payout draft photos whose stored type matches
-- the declaration are released.
SET ROLE bm_queue_executor;
UPDATE bm.evidence_objects AS evidence SET status = 'clean', version = evidence.version + 1
  FROM bm.entry_photo_drafts AS draft, bm.evidence_object_versions AS object, bm.evidence_intake_declarations AS intake
 WHERE draft.tenant_id = evidence.tenant_id AND draft.evidence_id = evidence.id
   AND object.tenant_id = evidence.tenant_id AND object.evidence_id = evidence.id
   AND object.object_version = evidence.current_object_version
   AND intake.tenant_id = evidence.tenant_id AND intake.evidence_id = evidence.id
   AND intake.declared_media_type = object.media_type
   AND evidence.status = 'quarantined' AND evidence.purpose = 'entry_attachment';
RESET ROLE;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
