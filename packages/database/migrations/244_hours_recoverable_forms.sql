-- FX-07 (UX-02): time logs (own and manager-entered, create and correct) and force clock-out keep their original command
-- for safe recovery, like the other money and hours writers (migration 241). Re-creates bm.form_draft_fields with two
-- more intent-only kinds: 'hours.time-log' and 'hours.clock-out' (no draft text; times are typed again if a form is left).
-- Nothing else changes. Grants: unchanged. Indexes/locking: none.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE OR REPLACE FUNCTION bm.form_draft_fields(kind text) RETURNS text[]
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $function$
  SELECT CASE kind
    WHEN 'operations.safe-drop' THEN ARRAY['category','amount','occurred_at','notes']
    WHEN 'operations.payout' THEN ARRAY['purpose','method','amount','occurred_at','notes','vendor_id','other_name','invoice_number','check_number','pay_subject_id','pay_period_date']
    WHEN 'operations.correction' THEN ARRAY['category','amount','occurred_at','notes','purpose','method','vendor_id','other_name','invoice_number','check_number','reason']
    WHEN 'operations.cancellation' THEN ARRAY['reason']
    WHEN 'cash.pickup' THEN ARRAY['amount','at','note','full']
    WHEN 'cash.conversion' THEN ARRAY[]::text[]
    WHEN 'cash.start' THEN ARRAY['start_date','ones','weekend','reason']
    WHEN 'cash.undo' THEN ARRAY['reason']
    WHEN 'cash.transfer' THEN ARRAY['amount','date','note']
    WHEN 'lottery.day' THEN ARRAY[]::text[]
    WHEN 'fuel.ledger' THEN ARRAY[]::text[]
    WHEN 'ebt.entry' THEN ARRAY[]::text[]
    WHEN 'pnc.receipt' THEN ARRAY[]::text[]
    WHEN 'pos.report' THEN ARRAY[]::text[]
    WHEN 'pay.record' THEN ARRAY[]::text[]
    WHEN 'pay.advance' THEN ARRAY[]::text[]
    WHEN 'pay.advance-decision' THEN ARRAY[]::text[]
    WHEN 'hours.unscheduled' THEN ARRAY[]::text[]
    WHEN 'hours.time-log' THEN ARRAY[]::text[]
    WHEN 'hours.clock-out' THEN ARRAY[]::text[]
    ELSE NULL END
$function$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
