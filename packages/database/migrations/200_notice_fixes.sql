-- Notice fixes from the post-#209 audit (27 Nov 2026).
--
--   * UXN-02: Unread and Needs action read at most 500 notices per page and skipped finished ones, so 500 finished
--     notices ahead of a live older one showed an empty list with no way on. A page that stops at that limit before it
--     is full now still gives a way on (the cursor moves past every notice it looked at).
--   * UXN-05: the "report published" notice had no link. It now opens that report revision on Reports (the notice is
--     still shown only to people who may see the report).
--   * UXN-07: Undo after "mark all read" could mark unread a notice opened in another tab afterwards. Mark all now
--     stamps the batch with one time, and Undo changes only notices still carrying that stamp.
--   * UXN-08: the Void notice said "No POS report for the day" when the day's report was sent through the current POS
--     pages (they don't collect Voids). It now says the report has no Void total; "No POS report" only when there is none.
-- Append-only: earlier migrations are untouched; existing functions are patched with exact anchors.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

DO $patch$
DECLARE body text; spec text[]; n integer; fn text;
  specs text[] := ARRAY[
    -- UXN-02
    ['bm.notification_page(uuid,uuid,bigint,integer,text)', 'more boolean := false; unread integer; waiting integer; actions text[] := bm.notification_action_kinds(); done boolean;',
     'more boolean := false; unread integer; waiting integer; actions text[] := bm.notification_action_kinds(); done boolean; scanned integer := 0; scan_id uuid;'],
    ['bm.notification_page(uuid,uuid,bigint,integer,text)', '    done := bm.notification_done(n);',
     E'    scanned := scanned + 1; scan_id := n.id;\n    done := bm.notification_done(n);'],
    ['bm.notification_page(uuid,uuid,bigint,integer,text)', E'  END LOOP;\n  SELECT count(*) INTO unread',
     E'  END LOOP;\n  -- Stopped at the scan limit before the page was full: give a way on past everything looked at.\n  IF NOT more AND scanned = 500 THEN more := true; last_id := scan_id; END IF;\n  SELECT count(*) INTO unread'],
    -- UXN-05
    ['bm.notification_detail(uuid,uuid,boolean)', 'WHEN n.kind=''report_revision'' THEN NULL', 'WHEN n.kind=''report_revision'' THEN ''/reports'''],
    ['bm.notification_detail(uuid,uuid,boolean)', $a$ELSE '/operations' END||'?location='||n.location_id::text);$a$,
     $a$ELSE '/operations' END||'?location='||n.location_id::text);
 IF n.kind='report_revision' THEN result:=jsonb_set(result,'{href}',to_jsonb('/reports?location='||n.location_id::text||'&revision='||n.target_id::text)); END IF;$a$],
    -- UXN-08 in the notice's own summary: a day sent through the current POS pages is "not recorded", not "missing".
    ['bm.notification_detail(uuid,uuid,boolean)', $a$'state',CASE WHEN s.report_id IS NULL THEN 'missing_report'$a$,
     $a$'state',CASE WHEN s.report_id IS NULL AND NOT EXISTS (SELECT 1 FROM bm.pos_docs pd WHERE pd.tenant_id = n.tenant_id AND pd.location_id = n.location_id AND pd.kind = 'day' AND pd.business_date = day.business_date AND pd.is_current) THEN 'missing_report' WHEN s.report_id IS NULL THEN 'not_recorded'$a$],
    -- UXN-08
    ['bm.notification_facts(bm.notification_inbox)', 'CASE WHEN r.report_id IS NULL THEN ''No POS report for the day'' ELSE ''Not recorded'' END',
     'CASE WHEN r.report_id IS NOT NULL THEN ''Not recorded'' WHEN EXISTS (SELECT 1 FROM bm.pos_docs pd WHERE pd.tenant_id = n.tenant_id AND pd.location_id = n.location_id AND pd.kind = ''day'' AND pd.business_date = r.business_date AND pd.is_current) THEN ''Not on the POS report'' ELSE ''No POS report for the day'' END']];
BEGIN
  FOREACH spec SLICE 1 IN ARRAY specs LOOP
    fn := spec[1];
    body := pg_get_functiondef(fn::regprocedure);
    n := (length(body) - length(replace(body, spec[2], ''))) / length(spec[2]);
    IF n <> 1 THEN RAISE EXCEPTION 'Unexpected % definition (% matches): %', fn, n, spec[2]; END IF;
    EXECUTE replace(body, spec[2], spec[3]);
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', fn);
  END LOOP;
END $patch$;

-- UXN-07: mark all stamps its batch; Undo (with that stamp) changes only notices still carrying it.
CREATE FUNCTION bm.notification_mark(sid uuid, ids uuid[], up_to bigint, read_state boolean, batch_read_at timestamptz) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE ctx record; changed uuid[]; stamp timestamptz := clock_timestamp();
BEGIN
  IF read_state IS NULL OR (ids IS NULL) = (up_to IS NULL) OR cardinality(ids) > 500 OR (ids IS NULL AND NOT read_state)
     OR (batch_read_at IS NOT NULL AND (read_state OR ids IS NULL)) THEN
    RAISE EXCEPTION 'Invalid mark' USING ERRCODE = 'BM422';
  END IF;
  SELECT * INTO ctx FROM bm.notification_context(sid);
  PERFORM pg_advisory_xact_lock(hashtextextended('inbox:' || ctx.membership_id::text, 0));
  WITH target AS (
    SELECT i.tenant_id, i.id FROM bm.notification_inbox i
     WHERE i.tenant_id = ctx.tenant_id AND i.recipient_id = ctx.membership_id AND i.read <> read_state
       AND (ids IS NULL AND i.sequence <= up_to OR i.id = ANY (ids)) AND bm.notification_visible(i)
       AND (batch_read_at IS NULL OR i.read_at = batch_read_at)
     ORDER BY i.sequence DESC LIMIT 500 FOR UPDATE),
  marked AS (
    UPDATE bm.notification_inbox i SET read = read_state, read_at = CASE WHEN read_state THEN stamp END
      FROM target WHERE i.tenant_id = target.tenant_id AND i.id = target.id RETURNING i.id)
  SELECT COALESCE(array_agg(id), '{}') INTO changed FROM marked;
  RETURN jsonb_build_object('ids', to_jsonb(changed), 'read', read_state, 'read_at', CASE WHEN read_state THEN stamp END);
END $$;
ALTER FUNCTION bm.notification_mark(uuid, uuid[], bigint, boolean, timestamptz) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.notification_mark(uuid, uuid[], bigint, boolean, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bm.notification_mark(uuid, uuid[], bigint, boolean, timestamptz) TO bm_app;

CREATE OR REPLACE FUNCTION bm.notification_mark(sid uuid, ids uuid[], up_to bigint, read_state boolean) RETURNS jsonb
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT bm.notification_mark(sid, ids, up_to, read_state, NULL::timestamptz)
$$;
ALTER FUNCTION bm.notification_mark(uuid, uuid[], bigint, boolean) OWNER TO bm_queue_executor;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
