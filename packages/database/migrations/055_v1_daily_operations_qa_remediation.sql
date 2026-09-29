-- Focused V1 daily-operations QA remediation. Migrations 001-054 remain
-- immutable history. assignment_default is the durable provenance marker that
-- distinguishes generated assignment grants from intentional owner grants.

CREATE OR REPLACE FUNCTION bm.replace_employee_operations_default()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
BEGIN
  IF NEW.feature IN ('operations', 'schedules') AND NEW.location_id IS NOT NULL
     AND NOT NEW.assignment_default THEN
    UPDATE bm.permission_grants AS existing
       SET revoked_at = transaction_timestamp(), version = existing.version + 1
     WHERE existing.tenant_id = NEW.tenant_id
       AND existing.membership_id = NEW.membership_id
       AND existing.location_id = NEW.location_id
       AND existing.feature = NEW.feature
       AND existing.assignment_default
       AND existing.revoked_at IS NULL;
  END IF;
  RETURN NEW;
END
$$;

CREATE OR REPLACE FUNCTION bm.ensure_employee_operations_default()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  owner_membership_id uuid;
BEGIN
  IF NEW.status <> 'active' OR NEW.location_role <> 'employee' OR NOT EXISTS (
    SELECT 1
      FROM bm.tenant_memberships AS subject
     WHERE subject.tenant_id = NEW.tenant_id
       AND subject.id = NEW.employee_membership_id
       AND subject.role = 'employee'
       AND subject.status = 'active'
  ) THEN
    RETURN NEW;
  END IF;

  SELECT owner.id
    INTO owner_membership_id
    FROM bm.tenant_memberships AS owner
   WHERE owner.tenant_id = NEW.tenant_id
     AND owner.role = 'primary_owner'
     AND owner.protected_primary
     AND owner.status = 'active'
   ORDER BY owner.id
   LIMIT 1;

  IF owner_membership_id IS NULL THEN
    RETURN NEW;
  END IF;

  INSERT INTO bm.permission_grants
    (tenant_id, id, membership_id, location_id, feature, actions, fields,
     can_delegate, granted_by_membership_id, grant_source, assignment_default)
  SELECT NEW.tenant_id, gen_random_uuid(), NEW.employee_membership_id,
         NEW.location_id, default_grant.feature, default_grant.actions,
         ARRAY['operations.*']::text[], false, owner_membership_id,
         'owner_delegation', true
    FROM (VALUES
      ('operations'::text, ARRAY['view','create','edit']::text[]),
      ('schedules'::text, ARRAY['view','create','edit','cancel']::text[])
    ) AS default_grant(feature, actions)
   WHERE NOT EXISTS (
     SELECT 1
       FROM bm.permission_grants AS existing
      WHERE existing.tenant_id = NEW.tenant_id
        AND existing.membership_id = NEW.employee_membership_id
        AND existing.location_id = NEW.location_id
        AND existing.feature = default_grant.feature
   );
  RETURN NEW;
END
$$;

-- Migration 053 could create an active schedules default beside an older
-- revoked or restricted schedules grant when no operations grant existed.
-- Revoke only the provenance-marked generated row; never delete or rewrite the
-- intentional grant that proves the owner's prior decision.
UPDATE bm.permission_grants AS generated
   SET revoked_at = transaction_timestamp(), version = generated.version + 1
 WHERE generated.assignment_default
   AND generated.feature IN ('operations', 'schedules')
   AND generated.revoked_at IS NULL
   AND EXISTS (
     SELECT 1
       FROM bm.permission_grants AS intentional
      WHERE intentional.tenant_id = generated.tenant_id
        AND intentional.membership_id = generated.membership_id
        AND intentional.location_id = generated.location_id
        AND intentional.feature = generated.feature
        AND NOT intentional.assignment_default
   );

-- Complete the populated upgrade independently per feature. Any historical
-- row, including a revoked or restricted row, blocks that feature's default.
INSERT INTO bm.permission_grants
  (tenant_id, id, membership_id, location_id, feature, actions, fields,
   can_delegate, granted_by_membership_id, grant_source, assignment_default)
SELECT assignment.tenant_id, gen_random_uuid(), assignment.employee_membership_id,
       assignment.location_id, default_grant.feature, default_grant.actions,
       ARRAY['operations.*']::text[], false, owner.id, 'owner_delegation', true
  FROM bm.employee_location_assignments AS assignment
  JOIN bm.tenant_memberships AS subject
    ON subject.tenant_id = assignment.tenant_id
   AND subject.id = assignment.employee_membership_id
   AND subject.role = 'employee'
   AND subject.status = 'active'
  JOIN bm.tenant_memberships AS owner
    ON owner.tenant_id = assignment.tenant_id
   AND owner.role = 'primary_owner'
   AND owner.protected_primary
   AND owner.status = 'active'
 CROSS JOIN (VALUES
   ('operations'::text, ARRAY['view','create','edit']::text[]),
   ('schedules'::text, ARRAY['view','create','edit','cancel']::text[])
 ) AS default_grant(feature, actions)
 WHERE assignment.status = 'active'
   AND assignment.location_role = 'employee'
   AND NOT EXISTS (
     SELECT 1
       FROM bm.permission_grants AS existing
      WHERE existing.tenant_id = assignment.tenant_id
        AND existing.membership_id = assignment.employee_membership_id
        AND existing.location_id = assignment.location_id
        AND existing.feature = default_grant.feature
   );

ALTER FUNCTION bm.replace_employee_operations_default() OWNER TO bm_queue_executor;
ALTER FUNCTION bm.ensure_employee_operations_default() OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.replace_employee_operations_default() FROM PUBLIC,bm_app,bm_worker;
REVOKE ALL ON FUNCTION bm.ensure_employee_operations_default() FROM PUBLIC,bm_app,bm_worker;
