-- V1 bounded selector discovery. Existing commands remain authoritative.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;
GRANT SELECT ON bm.tenant_settings TO bm_queue_executor;
CREATE POLICY tenant_settings_executor_read ON bm.tenant_settings
  FOR SELECT TO bm_queue_executor USING (true);

CREATE FUNCTION bm.discover_location_options(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_location_id uuid,
  requested_kind text,
  requested_query text,
  after_id uuid,
  requested_limit integer
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  context record;
  authority jsonb;
  items jsonb := '[]'::jsonb;
  has_more boolean := false;
  normalized_query text := NULLIF(lower(btrim(requested_query)), '');
  settings jsonb;
BEGIN
  IF requested_kind NOT IN (
       'pnc_machine','pos_report','sales_category','person',
       'calculation_policy','workweek_policy','pay_period','payment_event'
     ) OR requested_limit IS NULL OR requested_limit < 1 OR requested_limit > 50 OR
     requested_query IS NULL OR length(requested_query) > 100 THEN
    RAISE EXCEPTION 'invalid discovery request' USING ERRCODE = 'BM422';
  END IF;

  SELECT * INTO context
    FROM bm.timekeeping_context(requested_session_id, requested_support_grant_id);

  PERFORM 1 FROM bm.locations AS location
   WHERE location.tenant_id = context.tenant_id AND location.id = requested_location_id;
  IF NOT FOUND THEN RETURN NULL; END IF;

  IF requested_kind IN ('pay_period','payment_event') THEN
    IF NOT bm.payroll_has_authority(
      context.tenant_id, context.actor_id, context.membership_id, context.membership_role,
      context.support_grant_id, requested_location_id, 'view'
    ) THEN RETURN NULL; END IF;
  ELSE
    authority := bm.resolve_operations_authority(
      context.tenant_id, context.actor_id, context.membership_id, context.membership_role,
      context.support_grant_id, requested_location_id, 'view',
      CASE WHEN requested_kind = 'person' THEN ARRAY['operations.*','payroll']::text[]
           ELSE ARRAY['operations.*']::text[] END,
      false, statement_timestamp()
    );
    IF COALESCE((authority->>'allowed')::boolean, false) IS NOT TRUE THEN RETURN NULL; END IF;
  END IF;

  IF requested_kind = 'pnc_machine' THEN
    WITH page AS (
      SELECT machine.id, machine.label, machine.version
        FROM bm.pnc_machines AS machine
       WHERE machine.tenant_id = context.tenant_id
         AND machine.location_id = requested_location_id
         AND machine.active_from <= statement_timestamp()
         AND (machine.active_until IS NULL OR statement_timestamp() < machine.active_until)
         AND (normalized_query IS NULL OR lower(machine.label) LIKE '%' || normalized_query || '%')
         AND (after_id IS NULL OR machine.id > after_id)
       ORDER BY machine.id LIMIT requested_limit + 1
    ), numbered AS (SELECT *, row_number() OVER (ORDER BY id) AS ordinal FROM page)
    SELECT COALESCE(jsonb_agg(jsonb_build_object('id',id,'label',label,'version',version)
             ORDER BY id) FILTER (WHERE ordinal <= requested_limit),'[]'::jsonb),
           count(*) > requested_limit INTO items, has_more FROM numbered;

  ELSIF requested_kind = 'pos_report' THEN
    WITH page AS (
      SELECT report.id, report.version, report.business_date, report.submitted_at,
             report.receipt, report.review, report.is_current, report.supersedes_id
        FROM bm.pos_reports AS report
       WHERE report.tenant_id = context.tenant_id AND report.location_id = requested_location_id
         AND (normalized_query IS NULL OR to_char(report.business_date,'YYYY-MM-DD') LIKE normalized_query || '%')
         AND (after_id IS NULL OR report.id > after_id)
       ORDER BY report.id LIMIT requested_limit + 1
    ), numbered AS (SELECT *, row_number() OVER (ORDER BY id) AS ordinal FROM page)
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
             'id',id,'version',version,'business_date',to_char(business_date,'YYYY-MM-DD'),
             'submitted_at',bm.operations_utc_text(submitted_at),'receipt',receipt,'review',review,
             'is_current',is_current,'supersedes_id',supersedes_id,
             'label',to_char(business_date,'YYYY-MM-DD') || ' · version ' || version::text ||
               CASE WHEN is_current THEN ' · current' ELSE ' · replaced' END
           ) ORDER BY id) FILTER (WHERE ordinal <= requested_limit),'[]'::jsonb),
           count(*) > requested_limit INTO items, has_more FROM numbered;

  ELSIF requested_kind = 'person' THEN
    WITH page AS (
      SELECT assignment.id, assignment.version, assignment.employee_membership_id AS membership_id,
             identity.name AS label, membership.role, assignment.location_role,
             assignment.status, COALESCE(assignment.payroll_state,'configuration_required') AS payroll_state
        FROM bm.employee_location_assignments AS assignment
        JOIN bm.tenant_memberships AS membership
          ON membership.tenant_id=assignment.tenant_id AND membership.id=assignment.employee_membership_id
        JOIN bm_auth.users AS identity ON identity.id=membership.user_id
       WHERE assignment.tenant_id=context.tenant_id AND assignment.location_id=requested_location_id
         AND membership.status='active' AND identity.status='active'
         AND (normalized_query IS NULL OR lower(identity.name) LIKE '%' || normalized_query || '%')
         AND (after_id IS NULL OR assignment.id > after_id)
       ORDER BY assignment.id LIMIT requested_limit + 1
    ), numbered AS (SELECT *, row_number() OVER (ORDER BY id) AS ordinal FROM page)
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
             'id',id,'employee_location_id',id,'membership_id',membership_id,'version',version,
             'label',label,'role',role,'location_role',location_role,'status',status,'payroll_state',payroll_state
           ) ORDER BY id) FILTER (WHERE ordinal <= requested_limit),'[]'::jsonb),
           count(*) > requested_limit INTO items, has_more FROM numbered;

  ELSIF requested_kind = 'pay_period' THEN
    WITH page AS (
      SELECT payday.id, payday.version, payday.employee_location_assignment_id,
             identity.name AS employee_label, payday.period_start, payday.period_end,
             payday.pay_date, payday.schedule_label
        FROM bm.employee_location_paydays AS payday
        JOIN bm.employee_location_assignments AS assignment
          ON assignment.tenant_id=payday.tenant_id AND assignment.id=payday.employee_location_assignment_id
        JOIN bm.tenant_memberships AS membership
          ON membership.tenant_id=assignment.tenant_id AND membership.id=assignment.employee_membership_id
        JOIN bm_auth.users AS identity ON identity.id=membership.user_id
       WHERE payday.tenant_id=context.tenant_id AND payday.location_id=requested_location_id
         AND assignment.status='active' AND membership.status='active' AND identity.status='active'
         AND (normalized_query IS NULL OR lower(identity.name) LIKE '%' || normalized_query || '%'
              OR lower(payday.schedule_label) LIKE '%' || normalized_query || '%')
         AND (after_id IS NULL OR payday.id > after_id)
       ORDER BY payday.id LIMIT requested_limit + 1
    ), numbered AS (SELECT *, row_number() OVER (ORDER BY id) AS ordinal FROM page)
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
             'id',id,'version',version,'employee_location_id',employee_location_assignment_id,
             'employee_label',employee_label,'period_start',to_char(period_start,'YYYY-MM-DD'),
             'period_end',to_char(period_end,'YYYY-MM-DD'),'pay_date',to_char(pay_date,'YYYY-MM-DD'),
             'schedule_label',schedule_label,
             'label',employee_label || ' · ' || schedule_label || ' · ' ||
               to_char(period_start,'YYYY-MM-DD') || ' to ' || to_char(period_end,'YYYY-MM-DD')
           ) ORDER BY id) FILTER (WHERE ordinal <= requested_limit),'[]'::jsonb),
           count(*) > requested_limit INTO items, has_more FROM numbered;

  ELSIF requested_kind = 'payment_event' THEN
    WITH page AS (
      SELECT record.economic_event_id AS id, record.current_version AS version,
             payout.pay_subject_id AS employee_location_id, identity.name AS employee_label,
             payout.currency, payout.amount_minor_units,
             COALESCE(allocation.allocated_minor_units,0) AS allocated_minor_units,
             payout.occurred_at
        FROM bm.operation_records AS record
        JOIN bm.payout_revisions AS payout
          ON payout.tenant_id=record.tenant_id AND payout.operation_revision_id=record.current_revision_id
        JOIN bm.employee_location_assignments AS assignment
          ON assignment.tenant_id=record.tenant_id AND assignment.id=payout.pay_subject_id
        JOIN bm.tenant_memberships AS membership
          ON membership.tenant_id=assignment.tenant_id AND membership.id=assignment.employee_membership_id
        JOIN bm_auth.users AS identity ON identity.id=membership.user_id
        LEFT JOIN bm.payroll_payout_allocation_state AS allocation
          ON allocation.tenant_id=record.tenant_id AND allocation.payout_record_id=record.id
       WHERE record.tenant_id=context.tenant_id AND record.location_id=requested_location_id
         AND record.kind='payout' AND record.current_state='active' AND payout.purpose='Payroll'
         AND payout.amount_minor_units > COALESCE(allocation.allocated_minor_units,0)
         AND (normalized_query IS NULL OR lower(identity.name) LIKE '%' || normalized_query || '%')
         AND (after_id IS NULL OR record.economic_event_id > after_id)
       ORDER BY record.economic_event_id LIMIT requested_limit + 1
    ), numbered AS (SELECT *, row_number() OVER (ORDER BY id) AS ordinal FROM page)
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
             'id',id,'payment_event_id',id,'version',version,'employee_location_id',employee_location_id,
             'employee_label',employee_label,'amount',jsonb_build_object('currency',currency,'minor_units',amount_minor_units::text),
             'remaining_amount',jsonb_build_object('currency',currency,'minor_units',(amount_minor_units-allocated_minor_units)::text),
             'occurred_at',bm.operations_utc_text(occurred_at),
             'label',employee_label || ' · ' || currency || ' ' || amount_minor_units::text || ' minor units'
           ) ORDER BY id) FILTER (WHERE ordinal <= requested_limit),'[]'::jsonb),
           count(*) > requested_limit INTO items, has_more FROM numbered;

  ELSE
    SELECT setting.value INTO settings FROM bm.tenant_settings AS setting
     WHERE setting.tenant_id=context.tenant_id
       AND setting.key=CASE requested_kind WHEN 'sales_category' THEN 'sales_categories'
         WHEN 'calculation_policy' THEN 'calculation_policies' ELSE 'workweek_policies' END;
    WITH configured AS (
      SELECT (entry->>'id')::uuid AS id, btrim(entry->>'label') AS label
        FROM jsonb_array_elements(COALESCE(settings,'[]'::jsonb)) AS source(entry)
       WHERE jsonb_typeof(entry)='object' AND COALESCE((entry->>'active')::boolean,true)
         AND (entry->>'id') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
         AND length(btrim(entry->>'label')) BETWEEN 1 AND 200
    ), page AS (
      SELECT * FROM configured
       WHERE (normalized_query IS NULL OR lower(label) LIKE '%' || normalized_query || '%')
         AND (after_id IS NULL OR id > after_id)
       ORDER BY id LIMIT requested_limit + 1
    ), numbered AS (SELECT *, row_number() OVER (ORDER BY id) AS ordinal FROM page)
    SELECT COALESCE(jsonb_agg(jsonb_build_object('id',id,'label',label) ORDER BY id)
             FILTER (WHERE ordinal <= requested_limit),'[]'::jsonb),
           count(*) > requested_limit INTO items, has_more FROM numbered;
  END IF;

  RETURN jsonb_build_object(
    'items',items,
    'next_key',CASE WHEN has_more THEN items->(jsonb_array_length(items)-1)->>'id' ELSE NULL END
  );
END
$$;

CREATE FUNCTION bm.discover_administration_options(
  requested_session_id uuid,
  requested_kind text,
  requested_query text,
  after_id uuid,
  requested_limit integer
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  context record;
  items jsonb := '[]'::jsonb;
  has_more boolean := false;
  normalized_query text := NULLIF(lower(btrim(requested_query)), '');
BEGIN
  IF requested_kind NOT IN ('membership','invitable_user','assignment','permission_grant','support_grant','administrator') OR
     requested_limit IS NULL OR requested_limit < 1 OR requested_limit > 50 OR
     requested_query IS NULL OR length(requested_query) > 100 THEN
    RAISE EXCEPTION 'invalid administration discovery request' USING ERRCODE='BM422';
  END IF;
  SELECT * INTO context FROM bm.support_session(requested_session_id, false);
  IF NOT FOUND THEN RETURN NULL; END IF;

  IF requested_kind='administrator' AND context.administrator_active AND context.selected_tenant_id IS NULL THEN
    SELECT jsonb_agg(jsonb_build_object('id',identity.id,'label',identity.name)) INTO items
      FROM bm_auth.users AS identity WHERE identity.id=context.actor_id AND identity.status='active';
    RETURN jsonb_build_object('items',COALESCE(items,'[]'::jsonb),'next_key',NULL);
  END IF;
  IF context.selected_tenant_id IS NULL OR context.membership_id IS NULL OR
     context.membership_role NOT IN ('primary_owner','partner') THEN RETURN NULL; END IF;

  IF requested_kind='membership' THEN
    WITH page AS (
      SELECT membership.id, identity.name AS label, membership.role, membership.status,
             membership.version, membership.protected_primary
        FROM bm.tenant_memberships AS membership
        JOIN bm_auth.users AS identity ON identity.id=membership.user_id
       WHERE membership.tenant_id=context.selected_tenant_id
         AND (normalized_query IS NULL OR lower(identity.name) LIKE '%' || normalized_query || '%')
         AND (after_id IS NULL OR membership.id>after_id)
       ORDER BY membership.id LIMIT requested_limit+1
    ), numbered AS (SELECT *,row_number() OVER(ORDER BY id) ordinal FROM page)
    SELECT COALESCE(jsonb_agg(to_jsonb(numbered)-'ordinal' ORDER BY id) FILTER(WHERE ordinal<=requested_limit),'[]'::jsonb),
           count(*)>requested_limit INTO items,has_more FROM numbered;
  ELSIF requested_kind='invitable_user' THEN
    IF normalized_query IS NULL OR position('@' IN normalized_query)=0 THEN
      RETURN jsonb_build_object('items','[]'::jsonb,'next_key',NULL);
    END IF;
    SELECT COALESCE(jsonb_agg(jsonb_build_object('id',identity.id,'label',identity.name,'email',identity.email)),'[]'::jsonb)
      INTO items FROM bm_auth.users AS identity
     WHERE identity.status='active' AND identity.email=normalized_query
       AND NOT EXISTS (SELECT 1 FROM bm.tenant_memberships AS membership
         WHERE membership.tenant_id=context.selected_tenant_id AND membership.user_id=identity.id);
    RETURN jsonb_build_object('items',items,'next_key',NULL);
  ELSIF requested_kind='assignment' THEN
    WITH page AS (
      SELECT assignment.id,assignment.version,assignment.employee_membership_id AS membership_id,
             assignment.location_id,location.name AS location_label,identity.name AS member_label,
             assignment.location_role AS role,assignment.status
        FROM bm.employee_location_assignments assignment
        JOIN bm.locations location ON location.tenant_id=assignment.tenant_id AND location.id=assignment.location_id
        JOIN bm.tenant_memberships membership ON membership.tenant_id=assignment.tenant_id AND membership.id=assignment.employee_membership_id
        JOIN bm_auth.users identity ON identity.id=membership.user_id
       WHERE assignment.tenant_id=context.selected_tenant_id
         AND (normalized_query IS NULL OR lower(identity.name) LIKE '%'||normalized_query||'%' OR lower(location.name) LIKE '%'||normalized_query||'%')
         AND (after_id IS NULL OR assignment.id>after_id) ORDER BY assignment.id LIMIT requested_limit+1
    ), numbered AS (SELECT *,row_number() OVER(ORDER BY id) ordinal FROM page)
    SELECT COALESCE(jsonb_agg(to_jsonb(numbered)-'ordinal' ORDER BY id) FILTER(WHERE ordinal<=requested_limit),'[]'::jsonb),count(*)>requested_limit
      INTO items,has_more FROM numbered;
  ELSIF requested_kind='permission_grant' THEN
    WITH page AS (
      SELECT grant_row.id,grant_row.version,grant_row.membership_id,identity.name AS member_label,
             grant_row.location_id,grant_row.feature,grant_row.actions,grant_row.fields,
             grant_row.can_delegate,grant_row.ends_at,grant_row.revoked_at
        FROM bm.permission_grants grant_row
        JOIN bm.tenant_memberships membership ON membership.tenant_id=grant_row.tenant_id AND membership.id=grant_row.membership_id
        JOIN bm_auth.users identity ON identity.id=membership.user_id
       WHERE grant_row.tenant_id=context.selected_tenant_id
         AND (normalized_query IS NULL OR lower(identity.name) LIKE '%'||normalized_query||'%' OR lower(grant_row.feature) LIKE '%'||normalized_query||'%')
         AND (after_id IS NULL OR grant_row.id>after_id) ORDER BY grant_row.id LIMIT requested_limit+1
    ), numbered AS (SELECT *,row_number() OVER(ORDER BY id) ordinal FROM page)
    SELECT COALESCE(jsonb_agg(to_jsonb(numbered)-'ordinal' ORDER BY id) FILTER(WHERE ordinal<=requested_limit),'[]'::jsonb),count(*)>requested_limit
      INTO items,has_more FROM numbered;
  ELSIF requested_kind='support_grant' THEN
    IF NOT bm.support_management_authorized(context.selected_tenant_id,context.actor_id,context.membership_id,'view') THEN RETURN NULL; END IF;
    WITH page AS (
      SELECT support.id,support.version,administrator.name AS administrator_label,support.mode,
             support.locations AS location_ids,support.public_actions AS actions,support.public_fields AS fields,
             support.record_types,support.starts_at,support.ends_at,
             CASE WHEN support.status='approved' AND statement_timestamp()>=support.ends_at THEN 'expired' ELSE support.status END AS state
        FROM bm.support_grants support JOIN bm_auth.users administrator ON administrator.id=support.administrator_user_id
       WHERE support.tenant_id=context.selected_tenant_id
         AND (normalized_query IS NULL OR lower(administrator.name) LIKE '%'||normalized_query||'%')
         AND (after_id IS NULL OR support.id>after_id) ORDER BY support.id LIMIT requested_limit+1
    ), numbered AS (SELECT *,row_number() OVER(ORDER BY id) ordinal FROM page)
    SELECT COALESCE(jsonb_agg(to_jsonb(numbered)-'ordinal' ORDER BY id) FILTER(WHERE ordinal<=requested_limit),'[]'::jsonb),count(*)>requested_limit
      INTO items,has_more FROM numbered;
  ELSE
    WITH page AS (
      SELECT DISTINCT administrator.id,administrator.name AS label
        FROM bm.support_grants support JOIN bm_auth.users administrator ON administrator.id=support.administrator_user_id
       WHERE support.tenant_id=context.selected_tenant_id AND administrator.status='active'
         AND (normalized_query IS NULL OR lower(administrator.name) LIKE '%'||normalized_query||'%')
         AND (after_id IS NULL OR administrator.id>after_id) ORDER BY administrator.id LIMIT requested_limit+1
    ), numbered AS (SELECT *,row_number() OVER(ORDER BY id) ordinal FROM page)
    SELECT COALESCE(jsonb_agg(to_jsonb(numbered)-'ordinal' ORDER BY id) FILTER(WHERE ordinal<=requested_limit),'[]'::jsonb),count(*)>requested_limit
      INTO items,has_more FROM numbered;
  END IF;
  RETURN jsonb_build_object('items',items,'next_key',CASE WHEN has_more THEN items->(jsonb_array_length(items)-1)->>'id' ELSE NULL END);
END
$$;

ALTER FUNCTION bm.discover_location_options(uuid,uuid,uuid,text,text,uuid,integer) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.discover_administration_options(uuid,text,text,uuid,integer) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.discover_location_options(uuid,uuid,uuid,text,text,uuid,integer) FROM PUBLIC,bm_worker;
REVOKE ALL ON FUNCTION bm.discover_administration_options(uuid,text,text,uuid,integer) FROM PUBLIC,bm_worker;
GRANT EXECUTE ON FUNCTION bm.discover_location_options(uuid,uuid,uuid,text,text,uuid,integer) TO bm_app;
GRANT EXECUTE ON FUNCTION bm.discover_administration_options(uuid,text,text,uuid,integer) TO bm_app;
