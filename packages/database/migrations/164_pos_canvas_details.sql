-- POS page details from the approved canvas (owner, 19 Nov 2026).
--   * A manager or owner can add a note when fixing a report ("Reader swapped 7 and 3 in merch"); it is kept with
--     the report next to the numbers read and the numbers fixed.
--   * Each report says who saved or flagged it and when ("Saved by Sam · 11:58 PM", "Flagged by Sam").
--   * An employee who is not on a shift sees when their next shift starts.
--   * The Fuel page shows the exact gallons on the day report under each box ("From the day report: 2,416.730 gal").

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

ALTER TABLE bm.pos_docs ADD COLUMN fix_note text CHECK (fix_note IS NULL OR (length(fix_note) BETWEEN 1 AND 500 AND fix_note !~ '[[:cntrl:]]'));

DO $patch$
DECLARE original text; changed text; anchor text;
BEGIN
  -- The report as shown: the fix note and who saved or flagged it.
  original := pg_get_functiondef('bm.pos_doc_json(bm.pos_docs,uuid,boolean)'::regprocedure);
  anchor := '''flag_note'', d.flag_note,';
  IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN
    RAISE EXCEPTION 'Unexpected pos_doc_json definition';
  END IF;
  EXECUTE replace(original, anchor, anchor || ' ''fix_note'', d.fix_note,'
    || ' ''reviewed_by'', CASE WHEN d.reviewed_by IS NULL THEN NULL ELSE bm.pos_user_name(d.reviewed_by) END,'
    || ' ''reviewed_at'', CASE WHEN d.reviewed_at IS NULL THEN NULL ELSE bm.operations_utc_text(d.reviewed_at) END,');

  -- Fixing takes an optional note (a new argument; the old function is removed below).
  original := pg_get_functiondef('bm.pos_doc_fix(uuid,uuid,uuid,jsonb,integer)'::regprocedure);
  anchor := 'fixed jsonb, expected integer)';
  IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN
    RAISE EXCEPTION 'Unexpected pos_doc_fix definition';
  END IF;
  changed := replace(original, anchor, 'fixed jsonb, expected integer, note text)');
  anchor := 'fixed_at = clock_timestamp(),';
  IF (length(changed) - length(replace(changed, anchor, ''))) / length(anchor) <> 1 THEN
    RAISE EXCEPTION 'Unexpected pos_doc_fix definition';
  END IF;
  changed := replace(changed, anchor, anchor || ' fix_note = NULLIF(btrim(note), ''''),');
  anchor := 'IF NOT bm.pos_values_ok(r.kind, fixed) THEN';
  IF (length(changed) - length(replace(changed, anchor, ''))) / length(anchor) <> 1 THEN
    RAISE EXCEPTION 'Unexpected pos_doc_fix definition';
  END IF;
  changed := replace(changed, anchor, 'IF note IS NOT NULL AND (length(note) > 500 OR note ~ ''[[:cntrl:]]'') THEN
    RAISE EXCEPTION ''Check the note'' USING ERRCODE = ''BM422'', CONSTRAINT = ''pos_values'';
  END IF;
  ' || anchor);
  EXECUTE changed;

  -- The POS page: when the employee's next shift at this store starts.
  original := pg_get_functiondef('bm.pos_page(uuid,uuid,date)'::regprocedure);
  anchor := '''till_date'', till_date,';
  IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN
    RAISE EXCEPTION 'Unexpected pos_page definition';
  END IF;
  EXECUTE replace(original, anchor, anchor || '
    ''next_shift'', CASE WHEN ctx.manage OR live.assignment_id IS NOT NULL THEN NULL ELSE (SELECT bm.operations_utc_text(x.resolved_start_at)
      FROM bm.shift_assignments x
      JOIN bm.schedule_versions v ON v.tenant_id = x.tenant_id AND v.id = x.schedule_version_id AND v.status = ''published''
      JOIN bm.employee_location_assignments e ON e.tenant_id = x.tenant_id AND e.id = x.employee_location_assignment_id
     WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.state = ''published'' AND e.status = ''active''
       AND e.employee_membership_id = ctx.membership_id AND x.resolved_start_at > clock_timestamp()
     ORDER BY x.resolved_start_at, x.id LIMIT 1) END,');

  -- Fuel: the exact gallons per grade next to the whole gallons ("From the day report: 2,416.730 gal").
  original := pg_get_functiondef('bm.pos_day_gallons(uuid,uuid,date)'::regprocedure);
  FOREACH anchor IN ARRAY ARRAY['totals jsonb;', 'floor(g.total + 0.5)::bigint), ''{}''::jsonb) INTO totals', '''gallons'', totals);'] LOOP
    IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN
      RAISE EXCEPTION 'Unexpected pos_day_gallons definition';
    END IF;
  END LOOP;
  changed := replace(original, 'totals jsonb;', 'totals jsonb; exact jsonb;');
  changed := replace(changed, 'floor(g.total + 0.5)::bigint), ''{}''::jsonb) INTO totals',
    'floor(g.total + 0.5)::bigint), ''{}''::jsonb), COALESCE(jsonb_object_agg(g.grade, to_char(g.total, ''FM9999990.000'')), ''{}''::jsonb) INTO totals, exact');
  changed := replace(changed, '''gallons'', totals);', '''gallons'', totals, ''exact'', exact);');
  EXECUTE changed;
END $patch$;

DROP FUNCTION bm.pos_doc_fix(uuid, uuid, uuid, jsonb, integer);
ALTER FUNCTION bm.pos_doc_fix(uuid, uuid, uuid, jsonb, integer, text) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.pos_doc_fix(uuid, uuid, uuid, jsonb, integer, text) FROM PUBLIC, bm_worker;
GRANT EXECUTE ON FUNCTION bm.pos_doc_fix(uuid, uuid, uuid, jsonb, integer, text) TO bm_app;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
