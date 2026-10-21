-- BM-024B R2: exact-report sales readback only. No economic/history writes.
-- Existing receipt submission/replay projections deliberately remain unchanged.
CREATE OR REPLACE FUNCTION bm.get_pos_report(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_location_id uuid,
  requested_report_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  context record;
  report_row bm.pos_reports%ROWTYPE;
  sale_row bm.evidenced_sales%ROWTYPE;
  sales_allowed boolean := false;
  saved_sales jsonb := jsonb_build_object('state', 'unavailable');
BEGIN
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id, requested_support_grant_id);
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF NOT bm.pos_report_context_authorized(
    context.tenant_id, context.actor_id, context.membership_id, context.membership_role,
    context.support_grant_id, requested_location_id, 'view'
  ) THEN RETURN NULL; END IF;
  SELECT * INTO report_row FROM bm.pos_reports AS report
   WHERE report.tenant_id = context.tenant_id AND report.location_id = requested_location_id
     AND report.id = requested_report_id;
  IF NOT FOUND THEN RETURN NULL; END IF;

  -- Sales visibility is a separate feature/action/field decision, not upload or
  -- report visibility. Current public support record types do not confer the
  -- sales_categories feature; do not manufacture that authority from FULL mode.
  IF context.support_grant_id IS NULL THEN
    WITH RECURSIVE candidate AS (
      SELECT permission.*, membership.role AS membership_role, membership.protected_primary
      FROM bm.permission_grants permission JOIN bm.tenant_memberships membership
        ON membership.tenant_id = permission.tenant_id AND membership.id = permission.membership_id
      WHERE permission.tenant_id = context.tenant_id AND membership.status = 'active'
        AND permission.revoked_at IS NULL AND permission.starts_at <= statement_timestamp()
        AND (permission.ends_at IS NULL OR statement_timestamp() < permission.ends_at)
    ), effective AS (
      SELECT * FROM candidate WHERE grant_source = 'role_template' AND membership_role = 'primary_owner'
        AND protected_primary AND location_id IS NULL AND feature = 'sales_categories'
      UNION ALL
      SELECT child.* FROM candidate child JOIN effective parent
        ON parent.membership_id = child.granted_by_membership_id
      WHERE child.grant_source = 'owner_delegation' AND parent.can_delegate AND parent.feature = child.feature
        AND (parent.location_id IS NOT DISTINCT FROM child.location_id OR
          (parent.location_id IS NULL AND child.location_id IS NOT NULL AND parent.feature = 'sales_categories'))
        AND child.actions <@ parent.actions AND ('*' = ANY(parent.fields) OR child.fields <@ parent.fields)
        AND (child.membership_role = 'partner' OR EXISTS (
          SELECT 1 FROM bm.employee_location_assignments assignment
          WHERE assignment.tenant_id = child.tenant_id AND assignment.employee_membership_id = child.membership_id
            AND assignment.status = 'active' AND assignment.active_from <= CURRENT_DATE
            AND (assignment.active_until IS NULL OR assignment.active_until >= CURRENT_DATE)
            AND (child.location_id IS NULL OR assignment.location_id = child.location_id)
        ))
    )
    SELECT EXISTS (SELECT 1 FROM effective permission
      WHERE permission.membership_id = context.membership_id AND 'view' = ANY(permission.actions)
        AND (permission.location_id IS NULL OR permission.location_id = requested_location_id)
        AND ('*' = ANY(permission.fields) OR 'operations.*' = ANY(permission.fields))) INTO sales_allowed;
  END IF;
  IF sales_allowed THEN
    SELECT * INTO sale_row FROM bm.evidenced_sales sale
     WHERE sale.tenant_id = context.tenant_id AND sale.location_id = requested_location_id
       AND sale.report_id = report_row.id AND sale.report_version = report_row.version
       AND sale.source_evidence_id = report_row.evidence_id
       AND sale.source_evidence_object_version = report_row.evidence_object_version;
    IF FOUND THEN
      saved_sales := jsonb_build_object('state', 'recorded', 'id', sale_row.id, 'version', sale_row.version,
        'void_total', CASE WHEN sale_row.void_minor_units IS NULL THEN NULL ELSE
          jsonb_build_object('currency', sale_row.void_currency, 'minor_units', sale_row.void_minor_units::text) END);
    ELSE
      saved_sales := jsonb_build_object('state', 'not_recorded');
    END IF;
  END IF;
  RETURN bm.project_pos_report(report_row) || jsonb_build_object('saved_sales', saved_sales);
END
$$;
ALTER FUNCTION bm.get_pos_report(uuid,uuid,uuid,uuid) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.get_pos_report(uuid,uuid,uuid,uuid) FROM PUBLIC, bm_worker;
GRANT EXECUTE ON FUNCTION bm.get_pos_report(uuid,uuid,uuid,uuid) TO bm_app;
