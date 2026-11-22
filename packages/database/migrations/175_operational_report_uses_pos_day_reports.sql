-- Operational report and dashboard read the new POS day reports (owner, 22 Nov 2026; audit findings FIN-04, FIN-05).
--
-- The operational report (reporting_day / reporting_calendar_context) and the dashboard (dashboard_location /
-- dashboard_period_day) still looked only at the old POS tables (pos_reports, evidenced_sales), which the new POS
-- (migration 160) no longer fills. So POS sales were always "missing" in them, and a change to a day report never
-- marked an operational report out of date.
--
--   * One rule for "accepted POS totals", the same the POS reports, the accountant pages and QuickBooks already use:
--     a day report counts when it was read and the person said "Looks right" (saved) or a manager fixed it (fixed).
--     A report still being read, one the person flagged and one nobody has checked yet are shown as not accepted,
--     with no figure.
--   * reporting_day: POS gross = accepted total sales of the current day report. If the day has no new-style report,
--     the old tables are used as before, so anything recorded earlier keeps showing.
--   * dashboard: the POS card is complete when accepted, incomplete when a report exists but is not accepted, missing
--     otherwise; same fallback to the old tables.
--   * A change to a day report (new, read, checked, flagged, fixed, replaced) marks the operational reports that cover
--     that day and may see sales as out of date, like any other source change.
-- The report has no void figure for the new POS (it is not read from the paper); void stays empty.
-- Append-only: earlier migrations are untouched; existing functions are patched at exact anchors.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

-- The current day report of a station and business day, and whether its totals are accepted.
CREATE FUNCTION bm.pos_day_state(t uuid, loc uuid, day_date date) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT COALESCE((
    SELECT jsonb_build_object('doc_id', x.id, 'version', x.version, 'receipt', 'received', 'review', x.review,
             'submitted_at', x.submitted_at,
             'accepted', x.read_state = 'read' AND x.review IN ('saved', 'fixed'),
             'values', CASE WHEN x.read_state = 'read' AND x.review IN ('saved', 'fixed') THEN COALESCE(x.fixed_values, x.read_values) END)
      FROM bm.pos_docs x
     WHERE x.tenant_id = t AND x.location_id = loc AND x.kind = 'day' AND x.is_current AND x.business_date = day_date),
    jsonb_build_object('receipt', 'missing'))
$$;

-- The dashboard's POS card for a new-style day report; null when the day has none (the old tables are tried then).
CREATE FUNCTION bm.pos_dashboard_state(t uuid, loc uuid, day_date date) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT CASE WHEN s ? 'doc_id' THEN jsonb_build_object(
           'state', CASE WHEN (s->>'accepted')::boolean THEN 'complete' ELSE 'incomplete' END,
           'receipt', s->>'receipt', 'review', s->>'review', 'version', s->'version',
           'updated_at', bm.operations_utc_text((s->>'submitted_at')::timestamptz)) END
    FROM (SELECT bm.pos_day_state(t, loc, day_date) s) z
$$;

DO $patch$
DECLARE original text; patched text; fn text;
BEGIN
  -- Operational report, one day.
  original := pg_get_functiondef('bm.reporting_day(uuid,uuid,uuid,date,jsonb)'::regprocedure);
  patched := replace(original, 'DECLARE c jsonb;', 'DECLARE pst jsonb; c jsonb;');
  IF patched = original THEN RAISE EXCEPTION 'Unexpected reporting_day definition (declare)'; END IF;
  original := patched;
  patched := regexp_replace(original,
    E'\n( SELECT \\* INTO r FROM bm\\.pos_reports p WHERE .*? END IF;\n END IF;)\n -- Full module calculations',
    E'\n pst:=bm.pos_day_state(tenant,loc,day_date);\n IF pst ? ''doc_id'' THEN\n'
    '  pos:=pos||jsonb_build_object(''receipt'',pst->>''receipt'',''review'',pst->''review'');\n'
    '  refs:=refs||jsonb_build_array(jsonb_build_object(''kind'',''pos_doc'',''id'',pst->''doc_id'',''version'',pst->''version''));\n'
    '  IF sales_ok AND (pst->>''accepted'')::boolean THEN\n'
    '   pos:=pos||jsonb_build_object(''sales_state'',''recorded'',''gross'',bm.reporting_money(d.currency_snapshot,(pst->''values''->>''total_sales'')::numeric));\n'
    '  ELSIF sales_ok THEN pos:=pos||jsonb_build_object(''sales_state'',''not_accepted'');\n  END IF;\n'
    ' ELSE\n\\1\n END IF;\n -- Full module calculations');
  IF patched = original THEN RAISE EXCEPTION 'Unexpected reporting_day definition (POS block)'; END IF;
  EXECUTE patched;

  -- A day counts as having source data when a new-style day report exists.
  original := pg_get_functiondef('bm.reporting_calendar_context(uuid,uuid,date,boolean)'::regprocedure);
  patched := regexp_replace(original,
    E'(OR EXISTS\\(SELECT 1 FROM bm\\.pos_reports x\n\\s+WHERE x\\.tenant_id=tenant AND x\\.location_id=loc AND x\\.business_day_id=d\\.id AND x\\.is_current\\))',
    E'OR EXISTS(SELECT 1 FROM bm.pos_docs z WHERE z.tenant_id=tenant AND z.location_id=loc AND z.kind=''day'' AND z.business_date=day_date AND z.is_current)\n   \\1');
  IF patched = original THEN RAISE EXCEPTION 'Unexpected reporting_calendar_context definition'; END IF;
  EXECUTE patched;

  -- Dashboard POS card.
  FOREACH fn IN ARRAY ARRAY['bm.dashboard_period_day(uuid,uuid,uuid,date,jsonb)', 'bm.dashboard_location(uuid,uuid,uuid,date)'] LOOP
    original := pg_get_functiondef(fn::regprocedure);
    patched := regexp_replace(original,
      E'(SELECT jsonb_build_object\\(''state'',CASE WHEN r\\.receipt=''rejected''.*?FROM bm\\.pos_reports r WHERE [^;]*;)',
      E'pos:=bm.pos_dashboard_state(ctx.tenant_id,loc,requested_date);\n  IF pos IS NULL THEN \\1 END IF;');
    IF patched = original THEN RAISE EXCEPTION 'Unexpected % definition', fn; END IF;
    EXECUTE patched;
  END LOOP;
END $patch$;

-- A change to a day report marks the operational reports for that day out of date (no outbox event exists for the new POS).
CREATE FUNCTION bm.pos_docs_dirty() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  INSERT INTO bm.reporting_dirty (tenant_id, series_id, event_id)
  SELECT NEW.tenant_id, s.id, gen_random_uuid()
    FROM bm.reporting_series s
   WHERE s.tenant_id = NEW.tenant_id AND s.command->'location_ids' @> to_jsonb(ARRAY[NEW.location_id::text])
     AND COALESCE((s.scope->NEW.location_id::text->>'sales')::boolean, false)
     AND to_char(NEW.business_date, 'YYYY-MM-DD') BETWEEN s.command->>'from_date' AND s.command->>'through_date'
  ON CONFLICT DO NOTHING;
  RETURN NEW;
END $$;
CREATE TRIGGER pos_docs_dirty AFTER INSERT OR UPDATE ON bm.pos_docs
  FOR EACH ROW WHEN (NEW.kind = 'day') EXECUTE FUNCTION bm.pos_docs_dirty();

DO $own$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY['bm.pos_day_state(uuid,uuid,date)', 'bm.pos_dashboard_state(uuid,uuid,date)', 'bm.pos_docs_dirty()'] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, bm_app, bm_worker', f);
  END LOOP;
END $own$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
