// Owner, 17 Nov 2026 (migration 154): see integration-global-setup.ts. Integration test databases only.
export const narrowManagersSql = `
      GRANT CREATE ON SCHEMA bm TO bm_queue_executor;
      CREATE OR REPLACE FUNCTION bm.test_only_narrow_new_manager() RETURNS trigger
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
      BEGIN
        IF NEW.location_role = 'manager' AND NEW.status = 'active' AND NOT EXISTS (
             SELECT 1 FROM bm.locations l WHERE l.tenant_id = NEW.tenant_id AND l.id = NEW.location_id AND l.name LIKE '%[full managers]%') THEN
          INSERT INTO bm.manager_access_off (tenant_id, location_id, membership_id, area, set_by)
          SELECT NEW.tenant_id, NEW.location_id, NEW.employee_membership_id, area, m.user_id
            FROM unnest(ARRAY['operations','schedules','pay','reports','settings']) AS area
            JOIN bm.tenant_memberships m ON m.tenant_id = NEW.tenant_id AND m.id = NEW.employee_membership_id
          ON CONFLICT DO NOTHING;
        END IF;
        RETURN NEW;
      END $$;
      DROP TRIGGER IF EXISTS employee_location_aaa_test_only_narrow_manager ON bm.employee_location_assignments;
      CREATE TRIGGER employee_location_aaa_test_only_narrow_manager
        AFTER INSERT OR UPDATE OF status, location_role ON bm.employee_location_assignments
        FOR EACH ROW EXECUTE FUNCTION bm.test_only_narrow_new_manager();
      ALTER FUNCTION bm.test_only_narrow_new_manager() OWNER TO bm_queue_executor;
      REVOKE ALL ON FUNCTION bm.test_only_narrow_new_manager() FROM PUBLIC;
      REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;`;
