-- Documents shows the photos of POS reports sent the current way (post-#240 audit CP09; plan R05).
--
-- POS reports have been sent as pos_docs with pos_doc_photos since migration 160; the Documents archive's POS
-- section still read only the old pos_reports table, so new POS photos never appeared there. They are now listed
-- under POS on their report's business day, alongside the old ones, with every POS report kept (replaced and
-- not-used ones included, as the old source was). Who sees them is unchanged: the Documents list and file apply the
-- location's Documents access, an employee sees the photos they added, and the one photo sensitivity rule
-- (migrations 207 and 217) applies to each.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

DO $patch$
DECLARE body text; n integer;
  anchor text := $a$      SELECT 'pos', p.business_date, p.evidence_id FROM bm.pos_reports p WHERE p.tenant_id = t AND p.location_id = loc$a$;
BEGIN
  body := pg_get_functiondef('bm.doc_ops_photos(uuid,uuid,text)'::regprocedure);
  n := (length(body) - length(replace(body, anchor, ''))) / length(anchor);
  IF n <> 1 THEN RAISE EXCEPTION 'doc_ops_photos anchor found % times', n; END IF;
  EXECUTE replace(body, anchor, anchor || $a$
      UNION ALL
      SELECT 'pos', d.business_date, p.evidence_id FROM bm.pos_doc_photos p
        JOIN bm.pos_docs d ON d.tenant_id = p.tenant_id AND d.id = p.doc_id
       WHERE d.tenant_id = t AND d.location_id = loc$a$);
END $patch$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
