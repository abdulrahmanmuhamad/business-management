-- A document upload is filed once (audit SEC209-02, 27 Nov 2026).
--
--   * Before, each "finish" made a new random file id, stored the file, then filed it. Two tabs, or a retry after a
--     lost answer, could both file the same upload (two copies in the folder), and a failure after storing left a file
--     nobody pointed to, one more for every retry.
--   * Now the upload's own id is the file's id, so every finish of one upload writes the same file (storage keeps one
--     copy of identical bytes). Before storing, the app records the file as pending (bm.doc_upload_reserve); filing
--     it clears that. Filing re-reads the upload after taking its lock and answers with the first result if another
--     finish got there first.
--   * A pending file older than a day was stored but never filed. bm.doc_orphan_candidates lists them (a dry run for
--     the operator); nothing is deleted automatically.
-- Append-only: earlier migrations are untouched; existing functions are patched with exact anchors.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE TABLE bm.document_objects_pending (
  tenant_id uuid NOT NULL,
  object_id uuid NOT NULL,
  storage_key text NOT NULL,
  upload_id uuid NOT NULL,
  reserved_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, object_id)
);
ALTER TABLE bm.document_objects_pending ENABLE ROW LEVEL SECURITY;
ALTER TABLE bm.document_objects_pending FORCE ROW LEVEL SECURITY;
CREATE POLICY executor ON bm.document_objects_pending TO bm_queue_executor USING (true) WITH CHECK (true);
REVOKE ALL ON bm.document_objects_pending FROM PUBLIC, bm_app, bm_worker;
GRANT SELECT, INSERT, DELETE ON bm.document_objects_pending TO bm_queue_executor;

-- Before the file is stored: remember it, under the upload's own id.
CREATE FUNCTION bm.doc_upload_reserve(session_id uuid, upload uuid, storage_key text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE u bm.document_uploads%ROWTYPE := bm.doc_upload_mine(session_id, upload);
BEGIN
  IF u.status = 'done' THEN RETURN jsonb_build_object('status', 'done', 'id', u.item_id); END IF;
  IF storage_key IS NULL OR length(storage_key) NOT BETWEEN 1 AND 500 THEN RAISE EXCEPTION 'key' USING ERRCODE = 'BM422', CONSTRAINT = 'doc_upload_part'; END IF;
  INSERT INTO bm.document_objects_pending (tenant_id, object_id, storage_key, upload_id) VALUES (u.tenant_id, u.id, storage_key, u.id)
  ON CONFLICT (tenant_id, object_id) DO NOTHING;
  RETURN jsonb_build_object('status', 'reserved', 'object_id', u.id);
END $function$;
ALTER FUNCTION bm.doc_upload_reserve(uuid, uuid, text) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.doc_upload_reserve(uuid, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bm.doc_upload_reserve(uuid, uuid, text) TO bm_app;

-- Files stored more than a day ago and never filed (for the operator to review; nothing is deleted here).
CREATE FUNCTION bm.doc_orphan_candidates() RETURNS TABLE(tenant_id uuid, object_id uuid, storage_key text, reserved_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT p.tenant_id, p.object_id, p.storage_key, p.reserved_at FROM bm.document_objects_pending p
   WHERE p.reserved_at < clock_timestamp() - interval '1 day'
     AND NOT EXISTS (SELECT 1 FROM bm.document_objects o WHERE o.tenant_id = p.tenant_id AND o.id = p.object_id)
   ORDER BY p.reserved_at
$function$;
ALTER FUNCTION bm.doc_orphan_candidates() OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.doc_orphan_candidates() FROM PUBLIC;

DO $patch$
DECLARE body text; spec text[]; n integer;
  specs text[] := ARRAY[
    -- Re-read the upload after the lock: a finish that waited answers with the first one's result.
    [$a$  PERFORM 1 FROM bm.document_uploads x WHERE x.tenant_id = u.tenant_id AND x.id = u.id FOR UPDATE;$a$,
     $a$  SELECT * INTO u FROM bm.document_uploads x WHERE x.tenant_id = u.tenant_id AND x.id = u.id FOR UPDATE;
  IF u.status = 'done' THEN RETURN jsonb_build_object('id', u.item_id, 'status', 'done'); END IF;
  -- The file is the upload's own (one file per upload, whatever the retries).
  IF object_id IS DISTINCT FROM u.id THEN RAISE EXCEPTION 'file id' USING ERRCODE = 'BM422', CONSTRAINT = 'doc_upload_part'; END IF;$a$],
    [$a$  DELETE FROM bm.document_upload_chunks c WHERE c.tenant_id = u.tenant_id AND c.upload_id = u.id;$a$,
     $a$  DELETE FROM bm.document_upload_chunks c WHERE c.tenant_id = u.tenant_id AND c.upload_id = u.id;
  DELETE FROM bm.document_objects_pending p WHERE p.tenant_id = u.tenant_id AND p.object_id = doc_upload_finish.object_id;$a$]];
BEGIN
  body := pg_get_functiondef('bm.doc_upload_finish(uuid,uuid,uuid,text,text,bigint,text)'::regprocedure);
  FOREACH spec SLICE 1 IN ARRAY specs LOOP
    n := (length(body) - length(replace(body, spec[1], ''))) / length(spec[1]);
    IF n <> 1 THEN RAISE EXCEPTION 'Unexpected doc_upload_finish definition (% matches): %', n, spec[1]; END IF;
    body := replace(body, spec[1], spec[2]);
  END LOOP;
  EXECUTE body;
  ALTER FUNCTION bm.doc_upload_finish(uuid,uuid,uuid,text,text,bigint,text) OWNER TO bm_queue_executor;
END $patch$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
