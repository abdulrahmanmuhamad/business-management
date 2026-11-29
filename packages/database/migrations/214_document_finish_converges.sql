-- Two finishes of one upload end with one filed document and no leftover reservation (post-#227 audit F08,
-- SEC209-02; plan W05).
--
--   doc_upload_reserve checked "done" without locking the upload, so a second request could reserve just after the
--   first finished and cleared its reservation, leaving a pending row (seen in CI: "two finishes at the same time").
--   It now locks the upload row and reads it again before deciding, the same lock doc_upload_finish takes.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

DO $patch$
DECLARE body text; anchor text := E'BEGIN\n  IF u.status = ''done'' THEN RETURN jsonb_build_object(''status'', ''done'', ''id'', u.item_id); END IF;';
BEGIN
  body := pg_get_functiondef('bm.doc_upload_reserve(uuid,uuid,text)'::regprocedure);
  IF (length(body) - length(replace(body, anchor, ''))) / length(anchor) <> 1 THEN RAISE EXCEPTION 'Unexpected doc_upload_reserve definition'; END IF;
  EXECUTE replace(body, anchor, E'BEGIN\n'
    || E'  -- Post-#227 audit F08: lock the upload and read it again, so a finish that just completed is seen.\n'
    || E'  PERFORM 1 FROM bm.document_uploads x WHERE x.tenant_id = u.tenant_id AND x.id = u.id FOR UPDATE;\n'
    || E'  SELECT x.* INTO u FROM bm.document_uploads x WHERE x.tenant_id = u.tenant_id AND x.id = u.id;\n'
    || E'  IF u.status = ''done'' THEN RETURN jsonb_build_object(''status'', ''done'', ''id'', u.item_id); END IF;');
  ALTER FUNCTION bm.doc_upload_reserve(uuid, uuid, text) OWNER TO bm_queue_executor;
END $patch$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
