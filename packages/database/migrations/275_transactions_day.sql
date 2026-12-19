-- Daily transactions page (owner, 19 Dec 2026; claude/DAILY-TRANSACTIONS-REDESIGN-2026-12-19.md): one business day, whole.
--
--   * transactions_day_read(session, support, location, business date, part) reads one part of the day: 'safe_drops',
--     'payouts' or 'pnc'. The page asks for the parts separately, so when one can't be read the others still show and
--     its total stays blank instead of $0.00. The EBT part is the existing bm.ebt_day_read.
--   * Entries come whole, newest first, with the names of the people, the vendor and the pay period, so the totals, the
--     filters and the search cover the day and not one page of it. What a person may see is decided by the projections
--     the lists already use: an employee payment is only "Employee payment, Private" for people who may not see pay.
--   * can_correct and can_cancel are the same authority checks the correction and cancellation make.
--   * The PNC part is for managers and owners (and a support session): the PNC day with the same date, its receipt,
--     its drops, the difference and its state, the same way bm.pnc_month_read works them out.
-- Read only. Append-only migration: nothing existing is changed.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE FUNCTION bm.transactions_day_entries(ctx_tenant uuid, ctx_actor uuid, ctx_membership uuid, ctx_role text, ctx_support uuid, loc uuid, d date, wanted text)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  WITH heads AS (
    SELECT h.id, h.current_revision_id AS revision_id, h.original_author_kind AS author_kind, h.original_author_id AS author_id, h.first_saved_at, h.current_state, r.occurred_at,
      CASE WHEN wanted = 'payout' THEN bm.project_payout_revision(ctx_tenant, h.id, h.current_revision_id, ctx_actor, ctx_membership, ctx_role, ctx_support)
           ELSE bm.project_safe_drop_revision(ctx_tenant, h.id, h.current_revision_id) || '{"projection":"authorized"}'::jsonb END AS p
      FROM bm.business_days b
      JOIN bm.operation_record_revisions r ON r.tenant_id = b.tenant_id AND r.location_id = b.location_id AND r.business_day_id = b.id
      JOIN bm.operation_records h ON h.tenant_id = r.tenant_id AND h.id = r.operation_record_id AND h.current_revision_id = r.id AND h.kind = wanted
     WHERE b.tenant_id = ctx_tenant AND b.location_id = loc AND b.business_date = d),
  shown AS (
    SELECT x.*, p->>'projection' = 'restricted' AS hidden,
      CASE WHEN wanted = 'payout' THEN bm.payout_mutation_authority(ctx_tenant, ctx_actor, ctx_membership, ctx_role, ctx_support, loc, x.author_kind, x.author_id, x.first_saved_at, 'edit', statement_timestamp())
           ELSE bm.safe_drop_mutation_authority(ctx_tenant, ctx_actor, ctx_membership, ctx_role, ctx_support, loc, x.author_kind, x.author_id, x.first_saved_at, 'edit', statement_timestamp()) END AS may_edit,
      CASE WHEN wanted = 'payout' THEN bm.payout_mutation_authority(ctx_tenant, ctx_actor, ctx_membership, ctx_role, ctx_support, loc, x.author_kind, x.author_id, x.first_saved_at, 'cancel', statement_timestamp())
           ELSE bm.safe_drop_mutation_authority(ctx_tenant, ctx_actor, ctx_membership, ctx_role, ctx_support, loc, x.author_kind, x.author_id, x.first_saved_at, 'cancel', statement_timestamp()) END AS may_cancel
      FROM heads x)
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'id', s.id, 'kind', wanted, 'version', s.p->'version', 'status', s.p->>'status', 'projection', s.p->>'projection',
      'occurred_at', s.p->>'occurredAt', 'created_at', s.p->>'createdAt', 'category', s.p->>'category', 'purpose', s.p->>'purpose', 'method', s.p->>'method',
      'amount', CASE WHEN s.p ? 'amount' THEN jsonb_build_object('currency', s.p->'amount'->>'currency', 'minor_units', s.p->'amount'->>'minorUnits') END,
      'notes', s.p->>'notes', 'invoice_number', s.p->>'invoiceNumber', 'check_number', s.p->>'checkNumber',
      'payee', CASE WHEN s.p->'vendor' ? 'vendorId' THEN (SELECT v.name FROM bm.permanent_vendors v WHERE v.tenant_id = ctx_tenant AND v.id = (s.p->'vendor'->>'vendorId')::uuid)
        WHEN s.p->'vendor' ? 'otherName' THEN s.p->'vendor'->>'otherName'
        WHEN s.p ? 'paySubjectId' THEN bm.record_person_name(ctx_tenant, (s.p->>'paySubjectId')::uuid) END,
      'pay_period', CASE WHEN s.p ? 'paySubjectId' THEN (SELECT jsonb_build_object('from', pd.period_start, 'through', pd.period_end)
          FROM bm.payroll_payment_allocations a JOIN bm.employee_location_paydays pd ON pd.tenant_id = a.tenant_id AND pd.id = a.pay_period_id
         WHERE a.tenant_id = ctx_tenant AND a.payout_record_id = s.id AND a.status = 'active' ORDER BY pd.period_end DESC LIMIT 1) END,
      'author_id', CASE WHEN NOT s.hidden THEN s.author_id END,
      'author', CASE WHEN NOT s.hidden THEN COALESCE(CASE WHEN s.author_kind = 'tenant_membership'
          THEN (SELECT bm.pnc_user_name(m.user_id) FROM bm.tenant_memberships m WHERE m.tenant_id = ctx_tenant AND m.id = s.author_id) ELSE bm.pnc_user_name(s.author_id) END, 'Someone') END,
      'mine', s.author_kind = 'tenant_membership' AND ctx_membership IS NOT NULL AND s.author_id = ctx_membership,
      'evidence_ids', s.p->'evidenceIds', 'pnc_day', s.p->>'pncDay',
      'cancelled', CASE WHEN s.p ? 'cancellation' AND s.p->'cancellation'->>'reason' IS NOT NULL THEN jsonb_build_object('at', s.p->'cancellation'->>'cancelledAt',
        'by', COALESCE(bm.pnc_user_name((s.p->'cancellation'->>'cancelledBy')::uuid), 'Someone'), 'reason', s.p->'cancellation'->>'reason') END,
      'can_correct', s.current_state = 'active' AND NOT s.hidden AND COALESCE((s.may_edit->>'allowed')::boolean, false),
      'can_cancel', s.current_state = 'active' AND NOT s.hidden AND COALESCE((s.may_cancel->>'allowed')::boolean, false))
      ORDER BY s.hidden, CASE WHEN NOT s.hidden THEN s.occurred_at END DESC, s.id), '[]'::jsonb)
    FROM shown s
$$;

CREATE FUNCTION bm.transactions_day_read(session_id uuid, support_id uuid, loc uuid, d date, part text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE ctx record; pctx record; authority jsonb; v_entries jsonb := '[]'::jsonb; v_people jsonb := '[]'::jsonb; v_pnc jsonb; dropped bigint; r bm.pnc_receipts%ROWTYPE; why bm.pnc_day_reasons%ROWTYPE; off_by bigint; explained boolean;
BEGIN
  IF d IS NULL OR part IS NULL OR part NOT IN ('safe_drops', 'payouts', 'pnc') THEN RAISE EXCEPTION 'invalid day read' USING ERRCODE = 'BM422'; END IF;
  SELECT * INTO ctx FROM bm.resolve_schedule_session(session_id, support_id);
  IF NOT FOUND OR NOT bm.location_active_at(ctx.tenant_id, loc, statement_timestamp()) THEN RAISE EXCEPTION 'operations read not authorized' USING ERRCODE = '42501'; END IF;
  authority := bm.resolve_operations_authority(ctx.tenant_id, ctx.actor_id, ctx.membership_id, ctx.membership_role, ctx.support_grant_id, loc, 'view', ARRAY['operations.*']::text[], false, statement_timestamp());
  IF COALESCE((authority->>'allowed')::boolean, false) IS NOT TRUE THEN RAISE EXCEPTION 'operations read not authorized' USING ERRCODE = '42501'; END IF;
  IF part = 'pnc' THEN
    SELECT * INTO pctx FROM bm.pnc_days_ctx(session_id, support_id, loc, false);
    IF pctx.manage AND d <= pctx.today THEN
      SELECT * INTO r FROM bm.pnc_receipts x WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.receipt_date = d AND x.state = 'saved';
      SELECT * INTO why FROM bm.pnc_day_reasons x WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.receipt_date = d;
      SELECT COALESCE(sum(q.cents), 0) INTO dropped FROM bm.pnc_day_drops(ctx.tenant_id, loc, d, d, pctx.tz, pctx.cutoff) q WHERE q.receipt_date = d;
      off_by := CASE WHEN r.id IS NOT NULL THEN r.total_cents - dropped END;
      explained := why.reason IS NOT NULL AND bm.pnc_reason_fits(ctx.tenant_id, loc, d);
      v_pnc := jsonb_build_object('date', d, 'cutoff', to_char(pctx.cutoff, 'HH24:MI'),
        'setup', EXISTS (SELECT 1 FROM bm.pnc_site_settings x WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.site_name IS NOT NULL), 'owner', pctx.owner,
        'receipt_cents', r.total_cents, 'drops_cents', dropped, 'difference_cents', off_by,
        'reading', r.id IS NULL AND EXISTS (SELECT 1 FROM bm.pnc_receipts x WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND COALESCE(x.receipt_date, x.chosen_date) = d AND bm.pnc_receipt_state(x) = 'reading'),
        'waiting_receipt_id', CASE WHEN r.id IS NULL THEN (SELECT x.id FROM bm.pnc_receipts x WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.state = 'sent' AND COALESCE(x.receipt_date, x.chosen_date) = d ORDER BY x.sent_at LIMIT 1) END,
        'can_write', support_id IS NULL,
        'status', CASE WHEN d = pctx.today AND r.id IS NULL THEN 'open' WHEN r.id IS NULL THEN 'no_receipt' WHEN off_by = 0 THEN 'matched' WHEN explained THEN 'explained' ELSE 'difference' END);
    END IF;
  ELSE
    v_entries := bm.transactions_day_entries(ctx.tenant_id, ctx.actor_id, ctx.membership_id, ctx.membership_role, ctx.support_grant_id, loc, d, CASE part WHEN 'payouts' THEN 'payout' ELSE 'safe_drop' END);
    -- Who made each change, for the history of an opened entry. A private payment names nobody.
    SELECT COALESCE(jsonb_agg(jsonb_build_object('id', q.id, 'name', COALESCE(bm.pnc_user_name(q.id), 'Someone')) ORDER BY q.id), '[]'::jsonb) INTO v_people
      FROM (SELECT DISTINCT v.actor_user_id AS id FROM jsonb_array_elements(v_entries) e
              JOIN bm.operation_record_revisions v ON v.tenant_id = ctx.tenant_id AND v.operation_record_id = (e->>'id')::uuid
             WHERE e->>'projection' <> 'restricted' AND v.actor_user_id IS NOT NULL) q;
  END IF;
  RETURN jsonb_build_object('business_date', d, 'part', part, 'entries', v_entries, 'people', v_people, 'pnc_cutoff', to_char(bm.pnc_cutoff(ctx.tenant_id, loc), 'HH24:MI'), 'pnc', v_pnc);
END $$;

ALTER FUNCTION bm.transactions_day_entries(uuid, uuid, uuid, text, uuid, uuid, date, text) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.transactions_day_read(uuid, uuid, uuid, date, text) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.transactions_day_entries(uuid, uuid, uuid, text, uuid, uuid, date, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION bm.transactions_day_read(uuid, uuid, uuid, date, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bm.transactions_day_read(uuid, uuid, uuid, date, text) TO bm_app;
REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
