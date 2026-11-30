-- Repeating an advance decision replays its first answer (post-#240 audit CP24).
--
-- The Pay page's decision (bm.pay_advance_decide) read the advance's current version and passed it on with the
-- request's key. After the decision saved, the version had moved, so the same request repeated with the same key (a
-- retry after a lost answer) looked like a different request and was refused as an idempotency conflict. The page now
-- sends the version it showed; with it, the same request is the same command and gets the first answer back, and a
-- different decision with that key is still a conflict. Without a version (an older page), it behaves as before.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE FUNCTION bm.pay_advance_decide(session_id uuid, advance uuid, approve boolean, command_key text, expected_version integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE c record; adv bm.payroll_advances%ROWTYPE;
BEGIN
  SELECT * INTO c FROM bm.resolve_schedule_session(session_id, NULL);
  IF NOT FOUND OR c.support_grant_id IS NOT NULL OR c.membership_role NOT IN ('primary_owner', 'partner') THEN
    RAISE EXCEPTION 'advances are the owner''s' USING ERRCODE = 'BM403';
  END IF;
  PERFORM set_config('app.tenant_id', c.tenant_id::text, true);
  SELECT * INTO adv FROM bm.payroll_advances a WHERE a.tenant_id = c.tenant_id AND a.id = advance;
  IF NOT FOUND THEN RAISE EXCEPTION 'advance not found' USING ERRCODE = 'BM404'; END IF;
  PERFORM bm.decide_employee_advance(session_id, NULL, advance, COALESCE(expected_version, adv.version),
    CASE WHEN approve THEN 'approve' ELSE 'reject' END, NULL, command_key);
  SELECT * INTO adv FROM bm.payroll_advances a WHERE a.tenant_id = c.tenant_id AND a.id = advance;
  RETURN jsonb_build_object('status', 'saved', 'advance', bm.pay_advance_json(c.tenant_id, adv));
END $function$;
ALTER FUNCTION bm.pay_advance_decide(uuid, uuid, boolean, text, integer) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.pay_advance_decide(uuid, uuid, boolean, text, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bm.pay_advance_decide(uuid, uuid, boolean, text, integer) TO bm_app;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
