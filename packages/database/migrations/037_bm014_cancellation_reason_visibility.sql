-- BM-014 cancellation reason projection alignment.
-- Forward-only: migrations 001-036 remain immutable.

DO $migration$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bm_queue_executor') THEN
    RAISE EXCEPTION '037 requires the reviewed executor role';
  END IF;
END
$migration$;

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE OR REPLACE FUNCTION bm.project_payout_revision(
  resolved_tenant_id uuid,
  resolved_record_id uuid,
  resolved_revision_id uuid,
  context_actor_id uuid,
  context_membership_id uuid,
  context_membership_role text,
  context_support_grant_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  row_data record;
  evidence_ids jsonb;
  private_allowed boolean;
  common jsonb;
  cancellation jsonb;
BEGIN
  SELECT record.*, revision.version AS revision_version,
         revision.saved_at, revision.occurred_at,
         revision.asserted_shift_assignment_id, revision.state,
         revision.notes, day.business_date, payout.method, payout.purpose,
         payout.amount_minor_units, payout.currency, payout.vendor_id,
         payout.other_vendor_name_snapshot, payout.invoice_number,
         payout.check_number, payout.pay_subject_id
    INTO row_data
    FROM bm.operation_records AS record
    JOIN bm.operation_record_revisions AS revision
      ON revision.tenant_id = record.tenant_id
     AND revision.operation_record_id = record.id
     AND revision.id = resolved_revision_id
    JOIN bm.payout_revisions AS payout
      ON payout.tenant_id = revision.tenant_id
     AND payout.operation_revision_id = revision.id
    JOIN bm.business_days AS day
      ON day.tenant_id = revision.tenant_id
     AND day.id = revision.business_day_id
   WHERE record.tenant_id = resolved_tenant_id
     AND record.id = resolved_record_id
     AND record.kind = 'payout';
  IF NOT FOUND THEN RETURN NULL; END IF;

  IF row_data.purpose = 'Payroll' THEN
    private_allowed := bm.payout_payroll_private_authorized(
      resolved_tenant_id, context_actor_id, context_membership_id,
      context_membership_role, context_support_grant_id, row_data.location_id
    );
    IF NOT private_allowed AND row_data.original_author_kind = 'tenant_membership' AND
       row_data.original_author_id = context_membership_id THEN
      RETURN jsonb_build_object(
        'id', row_data.id, 'tenantId', row_data.tenant_id,
        'locationId', row_data.location_id, 'version', row_data.revision_version,
        'revisionId', resolved_revision_id,
        'revisionNumber', row_data.revision_version,
        'originalAuthorId', row_data.original_author_id,
        'createdAt', bm.operations_utc_text(row_data.first_saved_at),
        'updatedAt', bm.operations_utc_text(row_data.saved_at),
        'occurredAt', bm.operations_utc_text(row_data.occurred_at),
        'businessDate', to_char(row_data.business_date, 'YYYY-MM-DD'),
        'shiftAssignmentId', row_data.asserted_shift_assignment_id,
        'editableUntil', bm.operations_utc_text(row_data.first_saved_at + interval '36 hours'),
        'correctionDeadlineAt', bm.operations_utc_text(row_data.first_saved_at + interval '36 hours'),
        'sourceKind', row_data.source_kind, 'status', row_data.state,
        'isActiveForOperationalTotals', row_data.state = 'active',
        'economicEventId', row_data.economic_event_id,
        'method', row_data.method,
        'amount', jsonb_build_object('currency', row_data.currency,
                                     'minorUnits', row_data.amount_minor_units::text),
        'purpose', 'Payroll', 'projection', 'creator_amount'
      );
    ELSIF NOT private_allowed THEN
      RETURN jsonb_build_object(
        'id', row_data.id, 'version', row_data.revision_version,
        'originalAuthorId', row_data.original_author_id,
        'businessDate', to_char(row_data.business_date, 'YYYY-MM-DD'),
        'status', row_data.state, 'purpose', 'Payroll',
        'projection', 'restricted'
      );
    END IF;
  END IF;

  SELECT COALESCE(jsonb_agg(link.evidence_id ORDER BY link.evidence_id), '[]'::jsonb)
    INTO evidence_ids
    FROM bm.operation_revision_evidence AS link
   WHERE link.tenant_id = resolved_tenant_id
     AND link.operation_revision_id = resolved_revision_id;
  SELECT jsonb_build_object(
           'cancelledAt', bm.operations_utc_text(cancelled.cancelled_at),
           'cancelledBy', cancelled.cancelled_by_actor_id,
           'reason', cancelled.reason
         )
    INTO cancellation
    FROM bm.payout_cancellations AS cancelled
   WHERE cancelled.tenant_id = resolved_tenant_id
     AND cancelled.operation_revision_id = resolved_revision_id;
  common := jsonb_build_object(
    'id', row_data.id, 'tenantId', row_data.tenant_id,
    'locationId', row_data.location_id, 'version', row_data.revision_version,
    'revisionId', resolved_revision_id,
    'revisionNumber', row_data.revision_version,
    'originalAuthorId', row_data.original_author_id,
    'createdAt', bm.operations_utc_text(row_data.first_saved_at),
    'updatedAt', bm.operations_utc_text(row_data.saved_at),
    'occurredAt', bm.operations_utc_text(row_data.occurred_at),
    'businessDate', to_char(row_data.business_date, 'YYYY-MM-DD'),
    'shiftAssignmentId', row_data.asserted_shift_assignment_id,
    'editableUntil', bm.operations_utc_text(row_data.first_saved_at + interval '36 hours'),
    'correctionDeadlineAt', bm.operations_utc_text(row_data.first_saved_at + interval '36 hours'),
    'sourceKind', row_data.source_kind, 'status', row_data.state,
    'isActiveForOperationalTotals', row_data.state = 'active',
    'economicEventId', row_data.economic_event_id,
    'notes', row_data.notes, 'evidenceIds', evidence_ids,
    'method', row_data.method, 'purpose', row_data.purpose,
    'amount', jsonb_build_object('currency', row_data.currency,
                                 'minorUnits', row_data.amount_minor_units::text),
    'projection', 'authorized'
  );
  RETURN common || jsonb_strip_nulls(jsonb_build_object(
    'vendor', CASE
      WHEN row_data.vendor_id IS NOT NULL THEN jsonb_build_object('vendorId', row_data.vendor_id)
      WHEN row_data.other_vendor_name_snapshot IS NOT NULL THEN
        jsonb_build_object('otherName', row_data.other_vendor_name_snapshot)
      ELSE NULL END,
    'invoiceNumber', row_data.invoice_number,
    'checkNumber', row_data.check_number,
    'paySubjectId', row_data.pay_subject_id,
    'cancellation', cancellation
  ));
END
$$;

ALTER FUNCTION bm.project_payout_revision(uuid,uuid,uuid,uuid,uuid,text,uuid) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.project_payout_revision(uuid,uuid,uuid,uuid,uuid,text,uuid) FROM PUBLIC, bm_app, bm_worker;
REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
