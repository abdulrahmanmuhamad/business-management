-- Phase 1c (D-46): the owner queue also holds Payroll allocations, and "Reverse" now requires a reason
-- and runs the existing undo path in the same transaction:
--   Payroll payout            -> bm.cancel_payout
--   Own unscheduled hours     -> bm.cancel_unscheduled_work
--   Own pay rate              -> no undo path (rates are immutable and cannot overlap); Confirm only
--   Own advance (approved)    -> cancelled when nothing has been repaid against it
--   Payroll allocation        -> no undo path exists; it can be Confirmed only
-- Append-only: earlier migrations are untouched.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

ALTER TABLE bm.owner_confirmations DROP CONSTRAINT owner_confirmations_kind_check;
ALTER TABLE bm.owner_confirmations ADD CONSTRAINT owner_confirmations_kind_check
  CHECK (kind IN ('own_unscheduled_hours','own_pay_rate','own_advance','payroll_payout','payroll_allocation'));
ALTER TABLE bm.owner_confirmations DROP CONSTRAINT owner_confirmations_target_type_check;
ALTER TABLE bm.owner_confirmations ADD CONSTRAINT owner_confirmations_target_type_check
  CHECK (target_type IN ('unscheduled_work','employee_rate','payroll_advance','payout','payroll_allocation'));
ALTER TABLE bm.owner_confirmations ADD COLUMN resolution_reason text
  CHECK (resolution_reason IS NULL OR length(btrim(resolution_reason)) BETWEEN 1 AND 500);

-- Payroll allocations recorded by anyone but the primary owner are queued too.
CREATE FUNCTION bm.owner_confirmation_allocation_trigger() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
BEGIN
  PERFORM bm.record_owner_confirmation(NEW.tenant_id, NEW.location_id, 'payroll_allocation',
    'payroll_allocation', NEW.id, NULL, false);
  RETURN NEW;
END $function$;
ALTER FUNCTION bm.owner_confirmation_allocation_trigger() OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.owner_confirmation_allocation_trigger() FROM PUBLIC, bm_worker;
CREATE TRIGGER owner_confirmation_allocation AFTER INSERT ON bm.payroll_payment_allocations
  FOR EACH ROW EXECUTE FUNCTION bm.owner_confirmation_allocation_trigger();

-- Facts the executor-owned reversal needs from tables it cannot read. Owned by the migration role.
CREATE FUNCTION bm.owner_reversal_facts(p_tenant uuid, p_kind text, p_target uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE prior_tenant text := pg_catalog.current_setting('app.tenant_id', true); result jsonb;
BEGIN
  PERFORM pg_catalog.set_config('app.tenant_id', p_tenant::text, true);
  IF p_kind = 'payroll_payout' THEN
    SELECT jsonb_build_object('version', r.current_version) INTO result
      FROM bm.operation_records r WHERE r.tenant_id = p_tenant AND r.id = p_target;
  ELSIF p_kind = 'own_unscheduled_hours' THEN
    SELECT jsonb_build_object('version', w.current_version, 'state', w.current_state) INTO result
      FROM bm.unscheduled_work w WHERE w.tenant_id = p_tenant AND w.id = p_target;
  ELSIF p_kind = 'own_advance' THEN
    SELECT jsonb_build_object('state', a.state, 'version', a.version,
             'repaid', EXISTS (SELECT 1 FROM bm.payroll_advance_repayments p
                                WHERE p.tenant_id = a.tenant_id AND p.advance_id = a.id AND p.reversed_at IS NULL),
             'paid', EXISTS (SELECT 1 FROM bm.payroll_payment_allocations al
                              WHERE al.tenant_id = a.tenant_id AND al.advance_id = a.id)) INTO result
      FROM bm.payroll_advances a WHERE a.tenant_id = p_tenant AND a.id = p_target;
  END IF;
  PERFORM pg_catalog.set_config('app.tenant_id', COALESCE(prior_tenant, ''), true);
  RETURN result;
END
$function$;
REVOKE ALL ON FUNCTION bm.owner_reversal_facts(uuid, text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bm.owner_reversal_facts(uuid, text, uuid) TO bm_queue_executor;

CREATE FUNCTION bm.owner_reversal_cancel_advance(p_tenant uuid, p_advance uuid, p_expected_version integer, p_actor uuid, p_reason text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE prior_tenant text := pg_catalog.current_setting('app.tenant_id', true);
BEGIN
  PERFORM pg_catalog.set_config('app.tenant_id', p_tenant::text, true);
  UPDATE bm.payroll_advances SET state = 'cancelled', approved_amount_minor_units = NULL, version = version + 1,
         updated_at = transaction_timestamp()
   WHERE tenant_id = p_tenant AND id = p_advance AND state = 'approved' AND version = p_expected_version;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'advance state conflict' USING ERRCODE = 'BM409', CONSTRAINT = 'payroll_advance_state_conflict';
  END IF;
  INSERT INTO bm.payroll_advance_revisions (tenant_id, id, advance_id, version, actor_user_id, actor_kind, action, reason, saved_at)
  VALUES (p_tenant, gen_random_uuid(), p_advance, p_expected_version + 1, p_actor, 'user', 'cancelled', p_reason,
          transaction_timestamp());
  PERFORM pg_catalog.set_config('app.tenant_id', COALESCE(prior_tenant, ''), true);
END
$function$;
REVOKE ALL ON FUNCTION bm.owner_reversal_cancel_advance(uuid, uuid, integer, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bm.owner_reversal_cancel_advance(uuid, uuid, integer, uuid, text) TO bm_queue_executor;

-- The existing undo paths, callable by the executor-owned reversal below.
GRANT EXECUTE ON FUNCTION bm.cancel_payout(uuid, uuid, uuid, uuid, integer, uuid, text, text) TO bm_queue_executor;
GRANT EXECUTE ON FUNCTION bm.cancel_unscheduled_work(uuid, uuid, uuid, integer, text, text) TO bm_queue_executor;

-- Confirm only: the old function no longer accepts 'reversed' (that now needs a reason and the undo).
CREATE OR REPLACE FUNCTION bm.resolve_owner_confirmation(
  requested_session_id uuid, requested_id uuid, requested_decision text
) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE context record; updated bm.owner_confirmations%ROWTYPE;
BEGIN
  IF requested_decision <> 'confirmed' THEN
    RAISE EXCEPTION 'invalid decision' USING ERRCODE = 'BM422';
  END IF;
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id, NULL);
  IF NOT FOUND OR context.membership_role <> 'primary_owner' OR context.support_grant_id IS NOT NULL THEN
    RAISE EXCEPTION 'owner confirmations are not authorized' USING ERRCODE = '42501';
  END IF;
  UPDATE bm.owner_confirmations c
     SET status = 'confirmed', resolved_at = transaction_timestamp(),
         resolved_by_membership_id = context.membership_id
   WHERE c.tenant_id = context.tenant_id AND c.id = requested_id AND c.status = 'pending'
   RETURNING * INTO updated;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'confirmation not found or already resolved' USING ERRCODE = 'BM404';
  END IF;
  RETURN jsonb_build_object('id', updated.id, 'status', updated.status, 'kind', updated.kind,
    'target_type', updated.target_type, 'target_id', updated.target_id);
END $function$;

CREATE FUNCTION bm.reverse_owner_confirmation(
  requested_session_id uuid, requested_id uuid, requested_reason text
) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE
  context record; item bm.owner_confirmations%ROWTYPE; facts jsonb;
  reason text := btrim(COALESCE(requested_reason, ''));
  undo_key text; result jsonb;
BEGIN
  IF length(reason) < 1 OR length(reason) > 500 THEN
    RAISE EXCEPTION 'a reason is required' USING ERRCODE = 'BM422';
  END IF;
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id, NULL);
  IF NOT FOUND OR context.membership_role <> 'primary_owner' OR context.support_grant_id IS NOT NULL THEN
    RAISE EXCEPTION 'owner confirmations are not authorized' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO item FROM bm.owner_confirmations c
   WHERE c.tenant_id = context.tenant_id AND c.id = requested_id AND c.status = 'pending' FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'confirmation not found or already resolved' USING ERRCODE = 'BM404';
  END IF;
  undo_key := 'owner-confirmation-reverse-' || item.id::text;
  facts := bm.owner_reversal_facts(item.tenant_id, item.kind, item.target_id);

  IF item.kind IN ('payroll_allocation', 'own_pay_rate') THEN
    RAISE EXCEPTION 'this item has no undo path; confirm it or correct it with support' USING ERRCODE = 'BM409';
  END IF;
  IF facts IS NULL THEN
    RAISE EXCEPTION 'the item can no longer be reversed' USING ERRCODE = 'BM409';
  END IF;

  IF item.kind = 'payroll_payout' THEN
    PERFORM bm.cancel_payout(requested_session_id, NULL, item.location_id, item.target_id,
      (facts->>'version')::integer, NULL, reason, undo_key);
  ELSIF item.kind = 'own_unscheduled_hours' THEN
    PERFORM bm.cancel_unscheduled_work(requested_session_id, NULL, item.target_id,
      (facts->>'version')::integer, reason, undo_key);
  ELSIF item.kind = 'own_advance' THEN
    IF facts->>'state' <> 'approved' OR (facts->>'repaid')::boolean OR (facts->>'paid')::boolean THEN
      RAISE EXCEPTION 'advance state conflict' USING ERRCODE = 'BM409', CONSTRAINT = 'payroll_advance_state_conflict';
    END IF;
    PERFORM bm.owner_reversal_cancel_advance(item.tenant_id, item.target_id, (facts->>'version')::integer,
      context.actor_id, reason);
  END IF;

  UPDATE bm.owner_confirmations c
     SET status = 'reversed', resolved_at = transaction_timestamp(),
         resolved_by_membership_id = context.membership_id, resolution_reason = reason
   WHERE c.tenant_id = item.tenant_id AND c.id = item.id
   RETURNING jsonb_build_object('id', c.id, 'status', c.status, 'kind', c.kind,
     'target_type', c.target_type, 'target_id', c.target_id) INTO result;
  RETURN result;
END $function$;

DO $do$
DECLARE f record;
BEGIN
  FOR f IN SELECT p.oid::regprocedure::text AS signature FROM pg_proc p
            WHERE p.pronamespace = 'bm'::regnamespace AND p.proname = 'reverse_owner_confirmation' LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f.signature);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, bm_worker', f.signature);
  END LOOP;
END $do$;
GRANT EXECUTE ON FUNCTION bm.reverse_owner_confirmation(uuid, uuid, text) TO bm_app;

-- The list now shows the payroll_allocation kind unchanged; resolved items keep their reason.
REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
