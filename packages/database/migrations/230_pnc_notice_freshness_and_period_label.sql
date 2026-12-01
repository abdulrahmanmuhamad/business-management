-- PNC: a mismatch notice is done only while the window's comparison is matched and current; a receipt's period is
-- "printed" only when both ends were read (post-#252 audit CP20, CP03).
--
-- CP20: migration 219 marked a legacy mismatch notice done when the window's latest comparison said matched. After a
--   counted entry changed, that comparison is out of date (bm.pnc_comparison_project says "stale") but the notice stayed
--   done. It now asks the same projection the PNC page uses: done only while the head comparison is matched and fresh.
--   A notice whose comparison is gone stays done, as before.
-- CP03: pnc_receipt_json said a receipt's period was "printed" when the reader found the end time alone. Before
--   migration 218 a receipt with one end missing was filed on the day the uploader picked. It is "printed" only when
--   the reader found both the start and the end; otherwise, for a filed receipt, the picked day. This is worked out
--   when the receipt is read, so older receipts show the right source at once; amounts, days and comparisons are
--   unchanged.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

DO $patch$
DECLARE body text; anchor text;
BEGIN
  anchor := 'WHERE old.tenant_id = n.tenant_id AND old.id = n.target_id AND cur.result->>''status'' = ''matched'');';
  body := pg_get_functiondef('bm.notification_done(bm.notification_inbox)'::regprocedure);
  IF (length(body) - length(replace(body, anchor, ''))) / length(anchor) <> 1 THEN RAISE EXCEPTION 'Unexpected notification_done definition'; END IF;
  EXECUTE replace(body, anchor, 'WHERE old.tenant_id = n.tenant_id AND old.id = n.target_id
                      -- Post-#252 audit CP20: matched now, with the inputs it was compared on still current.
                      AND bm.pnc_comparison_project(cur.tenant_id, cur.location_id, cur.id)->>''status'' = ''matched'');');

  anchor := 'WHEN (SELECT v.fields->>''ends_at'' FROM bm.pnc_candidate_revisions v WHERE v.tenant_id = r.tenant_id AND v.candidate_id = r.candidate_id
              AND v.processor_kind = ''service'' ORDER BY v.version LIMIT 1) IS NOT NULL THEN ''printed''';
  body := pg_get_functiondef('bm.pnc_receipt_json(bm.pnc_receipts)'::regprocedure);
  IF (length(body) - length(replace(body, anchor, ''))) / length(anchor) <> 1 THEN RAISE EXCEPTION 'Unexpected pnc_receipt_json definition'; END IF;
  EXECUTE replace(body, anchor, 'WHEN (SELECT v.fields->>''starts_at'' IS NOT NULL AND v.fields->>''ends_at'' IS NOT NULL FROM bm.pnc_candidate_revisions v
               WHERE v.tenant_id = r.tenant_id AND v.candidate_id = r.candidate_id AND v.processor_kind = ''service'' ORDER BY v.version LIMIT 1)
              THEN ''printed''');
END $patch$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
