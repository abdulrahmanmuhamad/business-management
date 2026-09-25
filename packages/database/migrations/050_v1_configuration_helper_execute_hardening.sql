-- Harden internal V1 configuration helper routines exposed by default function
-- privileges in 049. Forward-only: migrations 001-049 remain immutable.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

DO $$
DECLARE signature text;
BEGIN
  FOREACH signature IN ARRAY ARRAY[
    'bm.seed_primary_owner_configuration_grant()',
    'bm.sales_category_authorized(uuid,uuid,uuid,text)',
    'bm.project_sales_category(bm.sales_categories,uuid)',
    'bm.capture_evidenced_sales_category_snapshots()'
  ] LOOP
    EXECUTE 'ALTER FUNCTION ' || signature || ' OWNER TO bm_queue_executor';
    EXECUTE 'REVOKE ALL ON FUNCTION ' || signature || ' FROM PUBLIC,bm_app,bm_worker';
  END LOOP;
END $$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
