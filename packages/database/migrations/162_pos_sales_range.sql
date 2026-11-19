-- POS numbers for the dashboard and the reports (owner, 18 Nov 2026).
--   * bm.pos_range gives the day reports and the tills of a period (at most 400 days): each with its state, whether it
--     was checked (saved, fixed or flagged) and the numbers in force (a manager's fix, else the numbers read).
--   * Managers (with Daily operations on) and owners get every day report and every till; an employee gets only the
--     tills they sent. Dashboards and reports count only checked numbers (saved or fixed); flagged reports are listed
--     so they can be fixed.
-- Append-only: earlier migrations are untouched.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE FUNCTION bm.pos_range(session_id uuid, loc uuid, from_date date, through_date date) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record;
BEGIN
  SELECT * INTO ctx FROM bm.pos_ctx(session_id, loc);
  IF from_date IS NULL OR through_date IS NULL OR from_date > through_date OR through_date - from_date > 400 THEN
    RAISE EXCEPTION 'Pick a period of at most 400 days' USING ERRCODE = 'BM422', CONSTRAINT = 'pos_range';
  END IF;
  RETURN jsonb_build_object('manage', ctx.manage, 'today', ctx.today,
    'alert_minor_units', (SELECT s.alert_minor_units FROM bm.pos_settings s WHERE s.tenant_id = ctx.tenant_id AND s.location_id = loc),
    'days', CASE WHEN NOT ctx.manage THEN '[]'::jsonb ELSE COALESCE((SELECT jsonb_agg(jsonb_build_object('id', d.id, 'date', d.business_date,
        'state', bm.pos_doc_state(d), 'review', d.review, 'values', COALESCE(d.fixed_values, d.read_values),
        'submitted_by', bm.pos_user_name(d.submitted_by), 'flag_note', d.flag_note) ORDER BY d.business_date)
      FROM bm.pos_docs d WHERE d.tenant_id = ctx.tenant_id AND d.location_id = loc AND d.kind = 'day' AND d.is_current
       AND d.business_date BETWEEN from_date AND through_date), '[]'::jsonb) END,
    'tills', COALESCE((SELECT jsonb_agg(jsonb_build_object('id', d.id, 'date', d.business_date, 'shift_position', d.shift_position,
        'shift_label', d.shift_label, 'register_no', d.register_no,
        'pos_number', (SELECT r.pos_number FROM bm.pos_registers r WHERE r.tenant_id = d.tenant_id AND r.location_id = d.location_id
          AND r.shift_position = d.shift_position AND r.register_no = d.register_no),
        'person', bm.pos_user_name(d.submitted_by), 'state', bm.pos_doc_state(d), 'review', d.review, 'not_used', d.not_used,
        'values', COALESCE(d.fixed_values, d.read_values)) ORDER BY d.business_date, d.shift_position, d.register_no)
      FROM bm.pos_docs d WHERE d.tenant_id = ctx.tenant_id AND d.location_id = loc AND d.kind = 'till' AND d.is_current
       AND d.business_date BETWEEN from_date AND through_date AND (ctx.manage OR d.submitted_by = ctx.actor_id)), '[]'::jsonb));
END $function$;

ALTER FUNCTION bm.pos_range(uuid, uuid, date, date) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.pos_range(uuid, uuid, date, date) FROM PUBLIC, bm_worker;
GRANT EXECUTE ON FUNCTION bm.pos_range(uuid, uuid, date, date) TO bm_app;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
