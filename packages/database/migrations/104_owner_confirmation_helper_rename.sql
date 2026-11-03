-- Phase 1b: the queue helper was named queue_*, which an existing worker-capability test reserves for
-- the queue executor's fixed-purpose routines. Rename it to record_owner_confirmation and repoint the triggers.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE FUNCTION bm.record_owner_confirmation(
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

CREATE OR REPLACE FUNCTION bm.owner_confirmation_unscheduled_trigger() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
BEGIN
  IF NEW.current_state = 'approved' AND OLD.current_state IS DISTINCT FROM 'approved' THEN
    PERFORM bm.record_owner_confirmation(NEW.tenant_id, NEW.location_id, 'own_unscheduled_hours',
      'unscheduled_work', NEW.id, NEW.subject_membership_id, true);
  END IF;
  RETURN NEW;
END $function$;

CREATE OR REPLACE FUNCTION bm.owner_confirmation_rate_trigger() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE subject uuid;
BEGIN
  SELECT a.employee_membership_id INTO subject FROM bm.employee_location_assignments a
   WHERE a.tenant_id = NEW.tenant_id AND a.location_id = NEW.location_id
     AND a.id = NEW.employee_location_assignment_id;
  PERFORM bm.record_owner_confirmation(NEW.tenant_id, NEW.location_id, 'own_pay_rate',
    'employee_rate', NEW.id, subject, true);
  RETURN NEW;
END $function$;

CREATE OR REPLACE FUNCTION bm.owner_confirmation_advance_trigger() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
BEGIN
  IF NEW.state = 'approved' AND (TG_OP = 'INSERT' OR OLD.state IS DISTINCT FROM 'approved') THEN
    PERFORM bm.record_owner_confirmation(NEW.tenant_id, NEW.location_id, 'own_advance',
      'payroll_advance', NEW.id, NEW.subject_membership_id, true);
  END IF;
  RETURN NEW;
END $function$;

CREATE OR REPLACE FUNCTION bm.owner_confirmation_payout_trigger() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
BEGIN
  IF NEW.purpose = 'Payroll' THEN
    PERFORM bm.record_owner_confirmation(NEW.tenant_id, NEW.location_id, 'payroll_payout',
      'payout', NEW.operation_record_id, NULL, false);
  END IF;
  RETURN NEW;
END $function$;

DROP FUNCTION bm.queue_owner_confirmation(uuid,uuid,text,text,uuid,uuid,boolean);
ALTER FUNCTION bm.record_owner_confirmation(uuid,uuid,text,text,uuid,uuid,boolean) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.record_owner_confirmation(uuid,uuid,text,text,uuid,uuid,boolean) FROM PUBLIC, bm_worker;
REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
