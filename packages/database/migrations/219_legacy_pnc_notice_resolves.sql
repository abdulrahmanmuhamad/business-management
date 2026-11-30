-- A legacy PNC comparison notice leaves Needs action once its window matches (post-#240 audit CP20; plan R08).
--
-- The legacy reconciliation worker (migration 075) files its pnc_issue notices against the comparison run
-- (target_type pnc_reconciliation). bm.notification_done only knew receipt targets, so after the window was compared
-- again and matched, the old mismatch notice stayed actionable. It is now done when the window's current comparison
-- (its head run) is matched, or when the run it names no longer exists. The notice itself, its facts and who caused
-- it are unchanged; only whether it still needs action is worked out from the current comparison.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

DO $patch$
DECLARE body text; anchor text := '  ELSIF n.kind IN (''pnc_issue'', ''pnc_receipt_check'') AND n.target_type = ''pnc_receipt'' THEN'; n integer;
BEGIN
  body := pg_get_functiondef('bm.notification_done(bm.notification_inbox)'::regprocedure);
  n := (length(body) - length(replace(body, anchor, ''))) / length(anchor);
  IF n <> 1 THEN RAISE EXCEPTION 'notification_done anchor found % times', n; END IF;
  EXECUTE replace(body, anchor, $a$  ELSIF n.kind = 'pnc_issue' AND n.target_type IN ('pnc_reconciliation', 'pnc_comparison') THEN
    RETURN NOT EXISTS (SELECT 1 FROM bm.pnc_comparison_runs old WHERE old.tenant_id = n.tenant_id AND old.id = n.target_id)
        OR EXISTS (SELECT 1 FROM bm.pnc_comparison_runs old
                     JOIN bm.pnc_comparison_heads h ON h.tenant_id = old.tenant_id AND h.window_id = old.window_id
                     JOIN bm.pnc_comparison_runs cur ON cur.tenant_id = h.tenant_id AND cur.id = h.run_id
                    WHERE old.tenant_id = n.tenant_id AND old.id = n.target_id AND cur.result->>'status' = 'matched');
$a$ || anchor);
END $patch$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
