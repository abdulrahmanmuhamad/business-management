CREATE OR REPLACE FUNCTION bm.reconcile_membership_authority()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, bm
AS $$
BEGIN
  UPDATE bm.permission_grants
  SET revoked_at = transaction_timestamp(), version = version + 1
  WHERE tenant_id = NEW.tenant_id AND membership_id = NEW.id AND revoked_at IS NULL;

  IF NEW.role IS DISTINCT FROM OLD.role OR NEW.status <> 'active' THEN
    UPDATE bm.employee_location_assignments
    SET status = 'inactive', version = version + 1, updated_at = transaction_timestamp()
    WHERE tenant_id = NEW.tenant_id AND employee_membership_id = NEW.id AND status = 'active';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER tenant_memberships_reconcile_authority
AFTER UPDATE OF role, status ON bm.tenant_memberships
FOR EACH ROW
WHEN (OLD.role IS DISTINCT FROM NEW.role OR OLD.status IS DISTINCT FROM NEW.status)
EXECUTE FUNCTION bm.reconcile_membership_authority();

CREATE OR REPLACE FUNCTION bm.reconcile_assignment_authority()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, bm
AS $$
BEGIN
  UPDATE bm.permission_grants
  SET revoked_at = transaction_timestamp(), version = version + 1
  WHERE tenant_id = NEW.tenant_id AND revoked_at IS NULL AND (
    (membership_id = OLD.employee_membership_id AND location_id = OLD.location_id) OR
    (membership_id = NEW.employee_membership_id AND location_id = NEW.location_id)
  );
  RETURN NEW;
END
$$;

CREATE TRIGGER employee_location_assignments_reconcile_authority
AFTER UPDATE OF employee_membership_id, location_id, location_role, status, active_from, active_until
ON bm.employee_location_assignments
FOR EACH ROW
WHEN (
  OLD.employee_membership_id IS DISTINCT FROM NEW.employee_membership_id OR
  OLD.location_id IS DISTINCT FROM NEW.location_id OR
  OLD.location_role IS DISTINCT FROM NEW.location_role OR
  OLD.status IS DISTINCT FROM NEW.status OR
  OLD.active_from IS DISTINCT FROM NEW.active_from OR
  OLD.active_until IS DISTINCT FROM NEW.active_until
)
EXECUTE FUNCTION bm.reconcile_assignment_authority();
