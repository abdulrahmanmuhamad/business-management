-- An upload that is already filed is reported only to someone who can open the filed item now (post-#252 audit CP07).
--
-- When a retry or a second tab finished an upload first, the finish, ready and reserve commands answered "done" with
-- the filed item's id straight away, before any current access check. If the person lost access to the item in between
-- (its visibility was narrowed, it was deleted, or their location access ended), they were still told about it.
-- Each "done" answer now first reads the item through bm.doc_file, the same check that opening the file uses; when it
-- is not theirs to open, the command refuses as not found. The filed item, its file and the upload stay as they are.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

DO $patch$
DECLARE body text; anchor text; n integer;
BEGIN
  anchor := 'IF u.status = ''done'' THEN RETURN jsonb_build_object(''id'', u.item_id, ''status'', ''done''); END IF;';
  body := pg_get_functiondef('bm.doc_upload_finish(uuid,uuid,uuid,text,text,bigint,text)'::regprocedure);
  n := (length(body) - length(replace(body, anchor, ''))) / length(anchor);
  IF n <> 2 THEN RAISE EXCEPTION 'Unexpected doc_upload_finish definition (% exits)', n; END IF;
  EXECUTE replace(body, anchor, 'IF u.status = ''done'' THEN PERFORM bm.doc_file(session_id, u.item_id); RETURN jsonb_build_object(''id'', u.item_id, ''status'', ''done''); END IF;');

  anchor := 'IF u.status = ''done'' THEN RETURN jsonb_build_object(''status'', ''done'', ''item_id'', u.item_id); END IF;';
  body := pg_get_functiondef('bm.doc_upload_ready(uuid,uuid)'::regprocedure);
  IF (length(body) - length(replace(body, anchor, ''))) / length(anchor) <> 1 THEN RAISE EXCEPTION 'Unexpected doc_upload_ready definition'; END IF;
  EXECUTE replace(body, anchor, 'IF u.status = ''done'' THEN PERFORM bm.doc_file(session_id, u.item_id); RETURN jsonb_build_object(''status'', ''done'', ''item_id'', u.item_id); END IF;');

  anchor := 'IF u.status = ''done'' THEN RETURN jsonb_build_object(''status'', ''done'', ''id'', u.item_id); END IF;';
  body := pg_get_functiondef('bm.doc_upload_reserve(uuid,uuid,text)'::regprocedure);
  IF (length(body) - length(replace(body, anchor, ''))) / length(anchor) <> 1 THEN RAISE EXCEPTION 'Unexpected doc_upload_reserve definition'; END IF;
  EXECUTE replace(body, anchor, 'IF u.status = ''done'' THEN PERFORM bm.doc_file(session_id, u.item_id); RETURN jsonb_build_object(''status'', ''done'', ''id'', u.item_id); END IF;');
END $patch$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
