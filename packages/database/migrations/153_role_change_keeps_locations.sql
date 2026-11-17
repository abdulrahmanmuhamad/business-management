-- Changing someone between Employee and Manager keeps them at their locations (owner, 17 Nov 2026).
--
-- Until now any business-role change revoked every grant and switched every location assignment to inactive
-- (migration 010 and changeMembership in access.ts). After promoting an employee to Manager the person was at
-- no location at all, so every page loaded empty ("failed to fetch"), until the owner also changed the location
-- role, reactivated it and ran Authorized Manager Setup. Now, when an active member moves between Employee and
-- Manager and stays active:
--   * their active location assignments stay active and take the new role;
--   * their old grants are still revoked (nothing carries over silently);
--   * at each of those locations they get the location role template a new assignment gets (store details; for a
--     manager also staff assignments) and the standard preset for the new role, exactly what Authorized Manager
--     Setup / Restore Employee Defaults give (manager: Operations with approve, cancel and Payroll, Schedules with
--     approve, Evidence, Reports, employee pay rates; employee: Operations and Schedules view/add/edit/cancel).
--     The owner can still narrow it afterwards;
--   * the change is recorded in the audit log.
-- Every other change (to or from Partner, suspension, revocation) works as before: all access ends.
-- People already switched off by such a role change before this release are repaired once, below.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE OR REPLACE FUNCTION bm.grant_location_role_preset(
  target_tenant_id uuid, target_membership_id uuid, target_location_id uuid, target_role text
) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, bm
AS $$
DECLARE
  owner_membership_id uuid;
  wanted record;
BEGIN
  IF target_role NOT IN ('employee', 'manager') THEN RETURN; END IF;
  SELECT owner.id INTO owner_membership_id
    FROM bm.tenant_memberships AS owner
   WHERE owner.tenant_id = target_tenant_id AND owner.role = 'primary_owner'
     AND owner.protected_primary AND owner.status = 'active'
   ORDER BY owner.id LIMIT 1;
  IF owner_membership_id IS NULL THEN RETURN; END IF;
  FOR wanted IN
    SELECT * FROM (VALUES
      ('operations'::text,
       CASE WHEN target_role = 'manager' THEN ARRAY['view','create','edit','cancel','approve'] ELSE ARRAY['view','create','edit','cancel'] END,
       CASE WHEN target_role = 'manager' THEN ARRAY['operations.*','payroll'] ELSE ARRAY['operations.*'] END,
       target_role = 'manager'),
      ('schedules'::text,
       CASE WHEN target_role = 'manager' THEN ARRAY['view','create','edit','cancel','approve'] ELSE ARRAY['view','create','edit','cancel'] END,
       CASE WHEN target_role = 'manager' THEN ARRAY['schedule','operations.*'] ELSE ARRAY['operations.*'] END,
       target_role = 'manager'),
      ('evidence'::text, ARRAY['view','create'], ARRAY['evidence'], false),
      ('financial_reports'::text, ARRAY['view','export'], ARRAY['reports.*'], false),
      ('employee_rates'::text, ARRAY['view','edit'], ARRAY['payroll.*'], false),
      -- The location role template a new assignment gets (access.ts roleTemplate).
      ('about'::text, ARRAY['view'],
       CASE WHEN target_role = 'manager' THEN ARRAY['*'] ELSE ARRAY['name','location_type','timezone','currency'] END, false),
      ('location_assignments'::text, ARRAY['view','manage_assignments'], ARRAY['*'], true)
    ) AS preset(feature, actions, fields, can_delegate)
    WHERE target_role = 'manager' OR preset.feature IN ('operations', 'schedules', 'about')
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM bm.permission_grants AS existing
       WHERE existing.tenant_id = target_tenant_id AND existing.membership_id = target_membership_id
         AND existing.location_id = target_location_id AND existing.feature = wanted.feature
         AND existing.revoked_at IS NULL
    ) THEN
      INSERT INTO bm.permission_grants
        (tenant_id, id, membership_id, location_id, feature, actions, fields, can_delegate,
         granted_by_membership_id, grant_source, operations_preset)
      VALUES
        (target_tenant_id, gen_random_uuid(), target_membership_id, target_location_id, wanted.feature,
         wanted.actions, wanted.fields, wanted.can_delegate, owner_membership_id,
         CASE WHEN wanted.feature IN ('about', 'location_assignments') THEN 'role_template' ELSE 'owner_delegation' END,
         wanted.feature NOT IN ('about', 'location_assignments'));
    END IF;
  END LOOP;
END
$$;
-- Not SECURITY DEFINER: it runs with the rights of whoever changes the membership (the app, or a definer function
-- owned by the queue executor), like the trigger that calls it. The worker may not run it.
REVOKE ALL ON FUNCTION bm.grant_location_role_preset(uuid, uuid, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bm.grant_location_role_preset(uuid, uuid, uuid, text) TO bm_app, bm_queue_executor;

CREATE OR REPLACE FUNCTION bm.reconcile_membership_authority()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, bm
AS $$
DECLARE
  carried record;
  carried_locations uuid[] := ARRAY[]::uuid[];
BEGIN
  UPDATE bm.permission_grants
  SET revoked_at = transaction_timestamp(), version = version + 1
  WHERE tenant_id = NEW.tenant_id AND membership_id = NEW.id AND revoked_at IS NULL;

  IF OLD.status = 'active' AND NEW.status = 'active' AND NEW.role IS DISTINCT FROM OLD.role
     AND OLD.role IN ('employee', 'manager') AND NEW.role IN ('employee', 'manager') THEN
    -- The whole UPDATE (and its own triggers, which revoke location grants) runs before the loop body.
    FOR carried IN
      UPDATE bm.employee_location_assignments
         SET location_role = NEW.role, version = version + 1, updated_at = transaction_timestamp()
       WHERE tenant_id = NEW.tenant_id AND employee_membership_id = NEW.id AND status = 'active'
      RETURNING location_id
    LOOP
      carried_locations := array_append(carried_locations, carried.location_id);
      PERFORM bm.grant_location_role_preset(NEW.tenant_id, NEW.id, carried.location_id, NEW.role);
    END LOOP;
    IF cardinality(carried_locations) > 0 THEN
      INSERT INTO bm.audit_events
        (tenant_id, id, location_id, actor_id, actor_kind, service_principal, action, record_type, record_id,
         record_version, details)
      VALUES
        (NEW.tenant_id, gen_random_uuid(), NULL, NULL, 'service', 'membership-role-carryover',
         'membership.role_carried_to_locations', 'access', NEW.id, NEW.version,
         jsonb_build_object('from_role', OLD.role, 'to_role', NEW.role, 'location_ids', to_jsonb(carried_locations)));
    END IF;
  ELSIF NEW.role IS DISTINCT FROM OLD.role OR NEW.status <> 'active' THEN
    UPDATE bm.employee_location_assignments
    SET status = 'inactive', version = version + 1, updated_at = transaction_timestamp()
    WHERE tenant_id = NEW.tenant_id AND employee_membership_id = NEW.id AND status = 'active';
  END IF;
  RETURN NEW;
END
$$;

-- One-time repair: an active Employee or Manager whose assignment was switched off in the same transaction as
-- their last membership change (same timestamp), who has no active record at that location now and whose
-- record has not ended, is put back at that location with the role they hold now and its standard access.
DO $repair$
DECLARE
  stranded record;
BEGIN
  FOR stranded IN
    SELECT DISTINCT ON (assignment.tenant_id, assignment.employee_membership_id, assignment.location_id)
           assignment.tenant_id, assignment.id, assignment.employee_membership_id, assignment.location_id,
           membership.role, membership.version AS membership_version
      FROM bm.employee_location_assignments AS assignment
      JOIN bm.tenant_memberships AS membership
        ON membership.tenant_id = assignment.tenant_id AND membership.id = assignment.employee_membership_id
     WHERE assignment.status = 'inactive'
       AND membership.status = 'active' AND membership.role IN ('employee', 'manager')
       AND assignment.updated_at = membership.updated_at
       AND (assignment.active_until IS NULL OR assignment.active_until >= current_date)
       AND NOT EXISTS (
         SELECT 1 FROM bm.employee_location_assignments AS other
          WHERE other.tenant_id = assignment.tenant_id
            AND other.employee_membership_id = assignment.employee_membership_id
            AND other.location_id = assignment.location_id AND other.status = 'active')
     ORDER BY assignment.tenant_id, assignment.employee_membership_id, assignment.location_id,
              assignment.active_from DESC, assignment.id DESC
  LOOP
    UPDATE bm.employee_location_assignments
       SET status = 'active', location_role = stranded.role, version = version + 1,
           updated_at = transaction_timestamp()
     WHERE tenant_id = stranded.tenant_id AND id = stranded.id;
    PERFORM bm.grant_location_role_preset(stranded.tenant_id, stranded.employee_membership_id,
      stranded.location_id, stranded.role);
    INSERT INTO bm.audit_events
      (tenant_id, id, location_id, actor_id, actor_kind, service_principal, action, record_type, record_id,
       record_version, details)
    VALUES
      (stranded.tenant_id, gen_random_uuid(), stranded.location_id, NULL, 'service', 'membership-role-carryover',
       'membership.role_carried_to_locations', 'access', stranded.employee_membership_id, stranded.membership_version,
       jsonb_build_object('repair', true, 'to_role', stranded.role, 'assignment_id', stranded.id));
  END LOOP;
END
$repair$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
