-- Phase 1.6 (D-46): owner confirmation queue.
-- Self-actions (own unscheduled-hours approval, own pay rate, own advance) and Payroll payouts
-- made by anyone other than the primary owner are saved immediately and also queued here so the
-- primary owner sees them in the app and can Confirm them or mark them Reversed after using the
-- existing cancel/undo path. Nothing earlier is rewritten; the queue is written by triggers only.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE TABLE bm.owner_confirmations (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  location_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('own_unscheduled_hours','own_pay_rate','own_advance','payroll_payout')),
  target_type text NOT NULL CHECK (target_type IN ('unscheduled_work','employee_rate','payroll_advance','payout')),
  target_id uuid NOT NULL,
  actor_membership_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','confirmed','reversed')),
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  resolved_at timestamptz,
  resolved_by_membership_id uuid,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, kind, target_id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, actor_membership_id) REFERENCES bm.tenant_memberships(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, resolved_by_membership_id) REFERENCES bm.tenant_memberships(tenant_id, id) ON DELETE RESTRICT,
  CHECK ((status = 'pending') = (resolved_at IS NULL))
);
CREATE INDEX owner_confirmations_pending_idx
  ON bm.owner_confirmations (tenant_id, created_at DESC, id) WHERE status = 'pending';
ALTER TABLE bm.owner_confirmations ENABLE ROW LEVEL SECURITY;
ALTER TABLE bm.owner_confirmations FORCE ROW LEVEL SECURITY;
CREATE POLICY executor ON bm.owner_confirmations TO bm_queue_executor USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE ON bm.owner_confirmations TO bm_queue_executor;

-- Queue helper: acting membership comes from the server-maintained app.actor_id.
-- The primary owner never queues work for themselves.
CREATE FUNCTION bm.queue_owner_confirmation(
  p_tenant uuid, p_location uuid, p_kind text, p_target_type text, p_target uuid,
  p_subject_membership uuid, p_require_self boolean
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE
  actor record;
  actor_user uuid := NULLIF(pg_catalog.current_setting('app.actor_id', true), '')::uuid;
BEGIN
  IF actor_user IS NULL THEN RETURN; END IF;
  SELECT m.id, m.role INTO actor FROM bm.tenant_memberships m
   WHERE m.tenant_id = p_tenant AND m.user_id = actor_user AND m.status = 'active' LIMIT 1;
  IF NOT FOUND OR actor.role = 'primary_owner' THEN RETURN; END IF;
  IF p_require_self AND actor.id IS DISTINCT FROM p_subject_membership THEN RETURN; END IF;
  INSERT INTO bm.owner_confirmations
    (tenant_id, location_id, kind, target_type, target_id, actor_membership_id)
  VALUES (p_tenant, p_location, p_kind, p_target_type, p_target, actor.id)
  ON CONFLICT (tenant_id, kind, target_id) DO NOTHING;
END
$function$;

CREATE FUNCTION bm.owner_confirmation_unscheduled_trigger() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
BEGIN
  IF NEW.current_state = 'approved' AND OLD.current_state IS DISTINCT FROM 'approved' THEN
    PERFORM bm.queue_owner_confirmation(NEW.tenant_id, NEW.location_id, 'own_unscheduled_hours',
      'unscheduled_work', NEW.id, NEW.subject_membership_id, true);
  END IF;
  RETURN NEW;
END $function$;

CREATE FUNCTION bm.owner_confirmation_rate_trigger() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE subject uuid;
BEGIN
  SELECT a.employee_membership_id INTO subject FROM bm.employee_location_assignments a
   WHERE a.tenant_id = NEW.tenant_id AND a.location_id = NEW.location_id
     AND a.id = NEW.employee_location_assignment_id;
  PERFORM bm.queue_owner_confirmation(NEW.tenant_id, NEW.location_id, 'own_pay_rate',
    'employee_rate', NEW.id, subject, true);
  RETURN NEW;
END $function$;

CREATE FUNCTION bm.owner_confirmation_advance_trigger() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
BEGIN
  IF NEW.state = 'approved' AND (TG_OP = 'INSERT' OR OLD.state IS DISTINCT FROM 'approved') THEN
    PERFORM bm.queue_owner_confirmation(NEW.tenant_id, NEW.location_id, 'own_advance',
      'payroll_advance', NEW.id, NEW.subject_membership_id, true);
  END IF;
  RETURN NEW;
END $function$;

CREATE FUNCTION bm.owner_confirmation_payout_trigger() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
BEGIN
  IF NEW.purpose = 'Payroll' THEN
    PERFORM bm.queue_owner_confirmation(NEW.tenant_id, NEW.location_id, 'payroll_payout',
      'payout', NEW.operation_record_id, NULL, false);
  END IF;
  RETURN NEW;
END $function$;

CREATE TRIGGER owner_confirmation_unscheduled AFTER UPDATE ON bm.unscheduled_work
  FOR EACH ROW EXECUTE FUNCTION bm.owner_confirmation_unscheduled_trigger();
CREATE TRIGGER owner_confirmation_rate AFTER INSERT ON bm.employee_location_rates
  FOR EACH ROW EXECUTE FUNCTION bm.owner_confirmation_rate_trigger();
CREATE TRIGGER owner_confirmation_advance AFTER INSERT OR UPDATE ON bm.payroll_advances
  FOR EACH ROW EXECUTE FUNCTION bm.owner_confirmation_advance_trigger();
CREATE TRIGGER owner_confirmation_payout AFTER INSERT ON bm.payout_revisions
  FOR EACH ROW EXECUTE FUNCTION bm.owner_confirmation_payout_trigger();

-- Primary owner reads the pending queue.
CREATE FUNCTION bm.list_owner_confirmations(requested_session_id uuid, requested_limit integer)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE context record;
BEGIN
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id, NULL);
  IF NOT FOUND OR context.membership_role <> 'primary_owner' OR context.support_grant_id IS NOT NULL THEN
    RAISE EXCEPTION 'owner confirmations are not authorized' USING ERRCODE = '42501';
  END IF;
  RETURN COALESCE((
    SELECT jsonb_agg(row ORDER BY (row->>'created_at') DESC) FROM (
      SELECT jsonb_build_object(
        'id', c.id, 'location_id', c.location_id, 'kind', c.kind, 'target_type', c.target_type,
        'target_id', c.target_id, 'actor_membership_id', c.actor_membership_id,
        'created_at', c.created_at) AS row
      FROM bm.owner_confirmations c
      WHERE c.tenant_id = context.tenant_id AND c.status = 'pending'
      ORDER BY c.created_at DESC, c.id DESC
      LIMIT LEAST(GREATEST(COALESCE(requested_limit, 50), 1), 200)
    ) page
  ), '[]'::jsonb);
END $function$;

-- Primary owner confirms, or records that the item was reversed through the existing undo path.
CREATE FUNCTION bm.resolve_owner_confirmation(
  requested_session_id uuid, requested_id uuid, requested_decision text
) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE context record; updated bm.owner_confirmations%ROWTYPE;
BEGIN
  IF requested_decision NOT IN ('confirmed','reversed') THEN
    RAISE EXCEPTION 'invalid decision' USING ERRCODE = 'BM422';
  END IF;
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id, NULL);
  IF NOT FOUND OR context.membership_role <> 'primary_owner' OR context.support_grant_id IS NOT NULL THEN
    RAISE EXCEPTION 'owner confirmations are not authorized' USING ERRCODE = '42501';
  END IF;
  UPDATE bm.owner_confirmations c
     SET status = requested_decision, resolved_at = transaction_timestamp(),
         resolved_by_membership_id = context.membership_id
   WHERE c.tenant_id = context.tenant_id AND c.id = requested_id AND c.status = 'pending'
   RETURNING * INTO updated;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'confirmation not found or already resolved' USING ERRCODE = 'BM404';
  END IF;
  RETURN jsonb_build_object('id', updated.id, 'status', updated.status, 'kind', updated.kind,
    'target_type', updated.target_type, 'target_id', updated.target_id);
END $function$;

-- Employees (and managers) see "awaiting owner approval" for their own queued items.
CREATE FUNCTION bm.my_pending_owner_confirmations(requested_session_id uuid)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE context record;
BEGIN
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id, NULL);
  IF NOT FOUND OR context.membership_id IS NULL THEN
    RAISE EXCEPTION 'owner confirmations are not authorized' USING ERRCODE = '42501';
  END IF;
  RETURN COALESCE((SELECT jsonb_agg(jsonb_build_object('id', c.id, 'kind', c.kind,
      'target_type', c.target_type, 'target_id', c.target_id, 'created_at', c.created_at)
      ORDER BY c.created_at DESC)
    FROM bm.owner_confirmations c
    WHERE c.tenant_id = context.tenant_id AND c.actor_membership_id = context.membership_id
      AND c.status = 'pending'), '[]'::jsonb);
END $function$;

DO $own$
DECLARE f record;
BEGIN
  FOR f IN SELECT p.oid::regprocedure AS signature FROM pg_proc p
           JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'bm' AND (p.proname LIKE 'owner_confirmation\_%' OR p.proname IN
            ('queue_owner_confirmation','list_owner_confirmations','resolve_owner_confirmation','my_pending_owner_confirmations'))
  LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f.signature);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, bm_worker', f.signature);
  END LOOP;
END
$own$;
GRANT EXECUTE ON FUNCTION bm.list_owner_confirmations(uuid, integer) TO bm_app;
GRANT EXECUTE ON FUNCTION bm.resolve_owner_confirmation(uuid, uuid, text) TO bm_app;
GRANT EXECUTE ON FUNCTION bm.my_pending_owner_confirmations(uuid) TO bm_app;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
