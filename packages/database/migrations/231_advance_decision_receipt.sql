-- An advance decision keeps its first answer for any retry with the same key (post-#252 audit CP24).
--
-- Migration 222 replayed a retry only when the page sent the version it showed. A request without it (still accepted)
-- used the advance's current version, which had moved once the first request saved, so the identical retry was refused
-- as an idempotency conflict; and a replay re-read the advance, so it answered with later changes instead of the first
-- answer. The command now keeps its own receipt under the request's key before reading anything that can change:
--   the request is advance + decision + the version sent (or none);
--   the first call saves the decision and keeps its answer with that key, in the same transaction;
--   a retry of the same request gets that answer (after the owner check runs again); a different request with the
--   key is refused as a conflict; a stale version sent with a new key is refused by the advance's own version rule.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE OR REPLACE FUNCTION bm.pay_advance_decide(session_id uuid, advance uuid, approve boolean, command_key text, expected_version integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE c record; adv bm.payroll_advances%ROWTYPE; r record; answer jsonb;
BEGIN
  SELECT * INTO c FROM bm.resolve_schedule_session(session_id, NULL);
  IF NOT FOUND OR c.support_grant_id IS NOT NULL OR c.membership_role NOT IN ('primary_owner', 'partner') THEN
    RAISE EXCEPTION 'advances are the owner''s' USING ERRCODE = 'BM403';
  END IF;
  PERFORM set_config('app.tenant_id', c.tenant_id::text, true);
  SELECT * INTO r FROM bm.reserve_operations_command(c.tenant_id, c.actor_id, 'pay.advance.decide', command_key,
    jsonb_build_object('advance', advance, 'approve', approve, 'expected_version', expected_version));
  IF r.replayed THEN RETURN r.stored_response; END IF;
  SELECT * INTO adv FROM bm.payroll_advances a WHERE a.tenant_id = c.tenant_id AND a.id = advance;
  IF NOT FOUND THEN RAISE EXCEPTION 'advance not found' USING ERRCODE = 'BM404'; END IF;
  PERFORM bm.decide_employee_advance(session_id, NULL, advance, COALESCE(expected_version, adv.version),
    CASE WHEN approve THEN 'approve' ELSE 'reject' END, NULL, command_key);
  SELECT * INTO adv FROM bm.payroll_advances a WHERE a.tenant_id = c.tenant_id AND a.id = advance;
  answer := jsonb_build_object('status', 'saved', 'advance', bm.pay_advance_json(c.tenant_id, adv));
  PERFORM bm.complete_operations_command(c.tenant_id, c.actor_id, 'pay.advance.decide', command_key, answer);
  RETURN answer;
END $function$;

CREATE OR REPLACE FUNCTION bm.pay_advance_decide(session_id uuid, advance uuid, approve boolean, command_key text)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT bm.pay_advance_decide(session_id, advance, approve, command_key, NULL::integer)
$function$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
