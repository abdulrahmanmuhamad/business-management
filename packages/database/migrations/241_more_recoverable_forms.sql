-- FX-06 / FX-07 (UX-02): the remaining consequential money forms keep their original command for safe recovery.
--
-- bm.form_draft_fields(kind) is the allowlist for both online drafts (which text fields a draft may hold) and prepared
-- submission intents (which forms may record an original command before sending it). Migration 237 listed only the
-- Safe Drop and Payout forms. This re-creates the function with the inventory's other money writers:
--   operations.correction / operations.cancellation   own-entry corrections and cancellations (Safe Drop, Payout)
--   cash.pickup, cash.conversion, cash.start, cash.undo, cash.transfer   canonical cash writers (body request_id kept)
--   lottery.day, fuel.ledger, ebt.entry, pnc.receipt, pos.report         daily money and report capture
--   pay.record, pay.advance, pay.advance-decision                       pay writers (payroll stays private: only the
--                                                                       author's own intents are ever listed)
--   hours.unscheduled                                                    own unscheduled work
-- A kind with an empty list accepts an intent but no draft content (its form has no draftable text, or it holds
-- private values that must not be kept as a draft). Draft text values are capped at 2000 characters by
-- bm.form_draft_save, as before; nothing is stored in the browser.
-- Nothing else changes: drafts stay author-only, 24 h, compare-and-set; intents stay author-only with one unresolved per
-- tenant + author + location + form (migration 240). Financial writers, receipts and keys are unchanged.
-- Grants: unchanged (IMMUTABLE helper owned by bm_queue_executor, no direct grant). Indexes/locking: none.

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
    ELSE NULL END
$function$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
