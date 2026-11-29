-- "Before" and "Since then" always show (post-#227 audit F14, UXN-04; plan W11B).
--
--   The notice summary takes the first six facts, so a long correction (a Vendor payout: entry, vendor, amount,
--   invoice, check, business day) left out "Before" and "Since then" (migration 201). The notices page now shows those
--   two on their own lines under the summary; they are left out of the summary line itself so they do not repeat.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

DO $patch$
DECLARE body text; anchor text := 'WHERE e->>''label'' NOT IN (''Time'', ''Note'', ''Reason'', ''Sent by'', ''Entered by'', ''Change'', ''How'', ''Published'') ORDER BY o LIMIT 6';
BEGIN
  body := pg_get_functiondef('bm.notification_facts(bm.notification_inbox)'::regprocedure);
  IF (length(body) - length(replace(body, anchor, ''))) / length(anchor) <> 1 THEN RAISE EXCEPTION 'Unexpected notification_facts definition'; END IF;
  EXECUTE replace(body, anchor, 'WHERE e->>''label'' NOT IN (''Time'', ''Note'', ''Reason'', ''Sent by'', ''Entered by'', ''Change'', ''How'', ''Published'', ''Before'', ''Since then'') ORDER BY o LIMIT 6');
  ALTER FUNCTION bm.notification_facts(bm.notification_inbox) OWNER TO bm_queue_executor;
END $patch$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
