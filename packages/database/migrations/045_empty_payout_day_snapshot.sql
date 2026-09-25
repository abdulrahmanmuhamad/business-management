-- Persist the canonical business-day row before a frozen payout snapshot
-- references it. Migrations 001-044 remain immutable.

CREATE OR REPLACE FUNCTION bm.list_payouts_frozen(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_location_id uuid,
  requested_business_date date,
  requested_snapshot_id uuid,
  requested_as_of timestamptz,
  after_occurred_at timestamptz,
  after_record_id uuid,
  requested_limit integer
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  context record; authority jsonb; live_authority jsonb; snapshot_row record;
  day_row record; resolved_snapshot_id uuid; resolved_as_of timestamptz;
  authority_id uuid; authority_version integer; employee_id uuid; employee_version integer;
  payroll_allowed boolean; payroll_id uuid; payroll_version integer;
  page_items jsonb; page_has_more boolean; next_occurred_at timestamptz;
  next_record_id uuid;
BEGIN
  IF requested_limit IS NULL OR requested_limit < 1 OR requested_limit > 100 OR
     (after_occurred_at IS NULL) <> (after_record_id IS NULL) OR
     (requested_snapshot_id IS NULL) <> (requested_as_of IS NULL) OR
     (requested_snapshot_id IS NULL AND after_record_id IS NOT NULL) THEN
    RAISE EXCEPTION 'invalid payout page request' USING ERRCODE = 'BM422';
  END IF;
  SELECT * INTO context FROM bm.resolve_schedule_session(
    requested_session_id, requested_support_grant_id
  );
  IF NOT FOUND OR NOT bm.location_active_at(
       context.tenant_id, requested_location_id, statement_timestamp()
     ) THEN
    RAISE EXCEPTION 'operations read not authorized' USING ERRCODE = '42501';
  END IF;
  authority := bm.resolve_operations_authority(
    context.tenant_id, context.actor_id, context.membership_id,
    context.membership_role, context.support_grant_id, requested_location_id,
    'view', ARRAY['operations.*']::text[], false, statement_timestamp()
  );
  IF COALESCE((authority->>'allowed')::boolean, false) IS NOT TRUE THEN
    RAISE EXCEPTION 'operations read not authorized' USING ERRCODE = '42501';
  END IF;
  authority_id := NULLIF(authority->>'authorityId','')::uuid;
  authority_version := NULLIF(authority->>'authorityVersion','')::integer;
  IF context.support_grant_id IS NULL AND context.membership_role = 'employee' THEN
    live_authority := bm.evaluate_live_subject_fact_at(
      context.tenant_id, context.membership_id, requested_location_id,
      'view', ARRAY['operations.*']::text[], statement_timestamp()
    );
    IF COALESCE((live_authority->>'allowed')::boolean, false) IS NOT TRUE THEN
      RAISE EXCEPTION 'current live access required' USING ERRCODE = '42501';
    END IF;
    employee_id := NULLIF(live_authority->>'authorityId','')::uuid;
    employee_version := COALESCE(NULLIF(live_authority->>'authorityVersion','')::integer, 1);
  END IF;
  payroll_allowed := bm.payout_payroll_private_authorized(
    context.tenant_id, context.actor_id, context.membership_id,
    context.membership_role, context.support_grant_id, requested_location_id
  );
  IF payroll_allowed THEN
    IF context.support_grant_id IS NOT NULL THEN
      SELECT support.id, support.version INTO payroll_id, payroll_version
        FROM bm.support_grants AS support
       WHERE support.tenant_id = context.tenant_id
         AND support.id = context.support_grant_id;
    ELSE
      SELECT permission.id, permission.version INTO payroll_id, payroll_version
        FROM bm.permission_grants AS permission
       WHERE permission.tenant_id = context.tenant_id
         AND permission.membership_id = context.membership_id
         AND permission.feature = 'payroll'
         AND permission.revoked_at IS NULL
         AND permission.starts_at <= statement_timestamp()
         AND (permission.ends_at IS NULL OR statement_timestamp() < permission.ends_at)
         AND (permission.location_id IS NULL OR permission.location_id = requested_location_id)
         AND 'view' = ANY(permission.actions)
       ORDER BY permission.location_id NULLS FIRST, permission.id LIMIT 1;
    END IF;
    IF payroll_id IS NULL THEN
      RAISE EXCEPTION 'payroll projection authority unavailable' USING ERRCODE = '42501';
    END IF;
  END IF;

  IF requested_snapshot_id IS NULL THEN
    SELECT * INTO day_row FROM bm.operations_business_day_for_date(
      context.tenant_id, requested_location_id, requested_business_date, true
    );
    IF NOT FOUND THEN RAISE EXCEPTION 'business day unavailable' USING ERRCODE = 'BM503'; END IF;
    resolved_snapshot_id := gen_random_uuid();
    resolved_as_of := statement_timestamp();
    INSERT INTO bm.payout_read_snapshots
      (tenant_id,id,location_id,business_day_id,business_date,as_of,head_fence,
       actor_id,membership_id,support_grant_id,effective_limit,complete_filter,
       operations_authority_id,operations_authority_version,
       payroll_projection_authority_id,payroll_projection_authority_version,
       employee_authority_id,employee_authority_version)
    VALUES
      (context.tenant_id,resolved_snapshot_id,requested_location_id,day_row.id,
       requested_business_date,resolved_as_of,resolved_as_of,context.actor_id,
       context.membership_id,context.support_grant_id,requested_limit,'all',
       authority_id,authority_version,payroll_id,payroll_version,
       employee_id,employee_version);
    INSERT INTO bm.payout_read_snapshot_rows
      (tenant_id,snapshot_id,location_id,business_day_id,operation_record_id,
       operation_revision_id,occurred_at)
    SELECT context.tenant_id,resolved_snapshot_id,requested_location_id,day_row.id,
           candidate.operation_record_id,candidate.revision_id,candidate.occurred_at
      FROM (
        SELECT DISTINCT ON (revision.operation_record_id)
               revision.operation_record_id,revision.id AS revision_id,
               revision.occurred_at,revision.state,revision.business_day_id
          FROM bm.operation_record_revisions AS revision
          JOIN bm.operation_records AS stable
            ON stable.tenant_id=revision.tenant_id
           AND stable.id=revision.operation_record_id
           AND stable.kind='payout'
         WHERE revision.tenant_id=context.tenant_id
           AND revision.location_id=requested_location_id
           AND revision.saved_at <= resolved_as_of
         ORDER BY revision.operation_record_id, revision.version DESC
      ) AS candidate
     WHERE candidate.business_day_id=day_row.id AND candidate.state='active';
  ELSE
    SELECT * INTO snapshot_row
      FROM bm.payout_read_snapshots AS snapshot
     WHERE snapshot.tenant_id=context.tenant_id AND snapshot.id=requested_snapshot_id;
    IF NOT FOUND OR snapshot_row.location_id <> requested_location_id OR
       snapshot_row.business_date <> requested_business_date OR
       snapshot_row.as_of <> requested_as_of OR
       snapshot_row.actor_id <> context.actor_id OR
       snapshot_row.membership_id IS DISTINCT FROM context.membership_id OR
       snapshot_row.support_grant_id IS DISTINCT FROM context.support_grant_id OR
       snapshot_row.effective_limit <> requested_limit OR
       snapshot_row.complete_filter <> 'all' OR
       snapshot_row.operations_authority_id <> authority_id OR
       snapshot_row.operations_authority_version <> authority_version OR
       snapshot_row.payroll_projection_authority_id IS DISTINCT FROM payroll_id OR
       snapshot_row.payroll_projection_authority_version IS DISTINCT FROM payroll_version OR
       snapshot_row.employee_authority_id IS DISTINCT FROM employee_id OR
       snapshot_row.employee_authority_version IS DISTINCT FROM employee_version THEN
      RAISE EXCEPTION 'payout snapshot state conflict' USING ERRCODE = 'BM409';
    END IF;
    resolved_snapshot_id := requested_snapshot_id;
    resolved_as_of := requested_as_of;
  END IF;

  WITH page AS (
    SELECT row.operation_record_id,row.operation_revision_id,row.occurred_at,
           row_number() OVER (ORDER BY row.occurred_at,row.operation_record_id) AS ordinal
      FROM bm.payout_read_snapshot_rows AS row
     WHERE row.tenant_id=context.tenant_id AND row.snapshot_id=resolved_snapshot_id
       AND (after_occurred_at IS NULL OR
            (row.occurred_at,row.operation_record_id) > (after_occurred_at,after_record_id))
     ORDER BY row.occurred_at,row.operation_record_id
     LIMIT requested_limit + 1
  ), selected AS (
    SELECT * FROM page WHERE ordinal <= requested_limit
  )
  SELECT COALESCE(jsonb_agg(
           bm.project_payout_revision(
             context.tenant_id,selected.operation_record_id,
             selected.operation_revision_id,context.actor_id,context.membership_id,
             context.membership_role,context.support_grant_id
           ) ORDER BY selected.ordinal
         ), '[]'::jsonb),
         (SELECT count(*) > requested_limit FROM page),
         (SELECT occurred_at FROM selected ORDER BY ordinal DESC LIMIT 1),
         (SELECT operation_record_id FROM selected ORDER BY ordinal DESC LIMIT 1)
    INTO page_items,page_has_more,next_occurred_at,next_record_id FROM selected;
  RETURN jsonb_build_object(
    'snapshotId',resolved_snapshot_id,
    'asOf',bm.operations_utc_text(resolved_as_of),
    'items',page_items,'hasMore',page_has_more,
    'nextKey',CASE WHEN page_has_more THEN jsonb_build_object(
      'occurredAt',bm.operations_utc_text(next_occurred_at),'recordId',next_record_id
    ) ELSE NULL END
  );
END
$$;

ALTER FUNCTION bm.list_payouts_frozen(
  uuid,uuid,uuid,date,uuid,timestamptz,timestamptz,uuid,integer
) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.list_payouts_frozen(
  uuid,uuid,uuid,date,uuid,timestamptz,timestamptz,uuid,integer
) FROM PUBLIC, bm_worker;
GRANT EXECUTE ON FUNCTION bm.list_payouts_frozen(
  uuid,uuid,uuid,date,uuid,timestamptz,timestamptz,uuid,integer
) TO bm_app;
