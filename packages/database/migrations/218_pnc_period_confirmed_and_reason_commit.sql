-- PNC receipts are filed only on a printed (or person-confirmed) period, and a reason is checked against the day's
-- inputs when it commits (post-#240 audit CP03 and CP19; plan R03).
--
-- CP03: when the reader read the total and the Site Name but not the printed period, bm.pnc_receipt_file filed the
-- receipt on the day the uploader picked and compared it with that day's PNC Safe drops. The period is what says
-- which day a receipt covers (D-43); the picked day is only the uploader's guess. Such a receipt now waits for a
-- person: state unreadable, problem period_unread, with the read total and the picked day kept to fill in the form.
-- A manager confirms the day and total through the existing typed path (bm.pnc_receipt_type), which records who
-- confirmed it and audits it. The reader's extraction is kept as it was. Earlier receipts filed this way are not
-- changed; every receipt now says where its day came from (period_source: printed, typed, or picked_day for those
-- earlier ones), so they can be found and checked.
--
-- CP19: the reason save checked the comparison under the 'pnc-day' lock, but receipts are filed and replaced under
-- 'pnc-receipts' (migrations 139, 155): a receipt could be replaced between the check and the save, and the save
-- answered success for a reason that was already out of date. The save now takes the receipts lock first (the order
-- receipt writers use), and the saved comparison is checked again when the transaction commits, so a counted Safe
-- drop that changed the day meanwhile refuses the save too (pnc_difference_changed) instead of keeping a stale reason.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

ALTER TABLE bm.pnc_receipts DROP CONSTRAINT pnc_receipts_problem_values;
ALTER TABLE bm.pnc_receipts ADD CONSTRAINT pnc_receipts_problem_values CHECK (problem IS NULL OR problem = ANY (ARRAY[
  'unreadable', 'other_site', 'other_safe', 'not_cutoff', 'future', 'setup', 'other_day', 'slow', 'period_unread']));

DO $patch$
DECLARE spec text[]; body text; n integer;
  specs text[][] := ARRAY[
    ARRAY['bm.pnc_receipt_file(uuid,uuid)',
$a$    -- Total read, period not: use the day the uploader picked, but only when the Site Name was read and matches.
    SELECT * INTO settings FROM bm.pnc_site_settings x WHERE x.tenant_id = t AND x.location_id = r.location_id;
    IF r.chosen_date IS NOT NULL AND upper(btrim(f->>'machine_identifier') COLLATE "C") = settings.site_name THEN
      d := r.chosen_date;
    ELSE
      v_problem := 'unreadable';
    END IF;$a$,
$a$    -- Total read, period not (post-#240 audit CP03): the picked day is a guess, not the receipt's period. A person
    -- confirms the day; the read total is kept to fill in the form when the Site Name matches.
    SELECT * INTO settings FROM bm.pnc_site_settings x WHERE x.tenant_id = t AND x.location_id = r.location_id;
    IF upper(btrim(f->>'machine_identifier') COLLATE "C") = settings.site_name THEN
      v_problem := 'period_unread';
    ELSE
      v_problem := 'unreadable';
    END IF;$a$],
    ARRAY['bm.pnc_receipt_file(uuid,uuid)',
$a$      total_cents = CASE WHEN v_problem IN ('other_day', 'not_cutoff', 'future', 'other_site', 'other_safe')$a$,
$a$      total_cents = CASE WHEN v_problem IN ('other_day', 'not_cutoff', 'future', 'other_site', 'other_safe', 'period_unread')$a$],
    ARRAY['bm.pnc_receipt_json(bm.pnc_receipts)',
$a$    'typed_by', CASE WHEN r.typed_by IS NULL THEN NULL ELSE bm.pnc_user_name(r.typed_by) END,$a$,
$a$    'typed_by', CASE WHEN r.typed_by IS NULL THEN NULL ELSE bm.pnc_user_name(r.typed_by) END,
    -- Where the receipt's day came from: the printed period, a person who typed or confirmed it, or (before
    -- migration 218) the day the uploader picked when the period could not be read.
    'period_source', CASE WHEN r.receipt_date IS NULL THEN NULL WHEN r.typed_by IS NOT NULL THEN 'typed'
      WHEN (SELECT v.fields->>'ends_at' FROM bm.pnc_candidate_revisions v WHERE v.tenant_id = r.tenant_id AND v.candidate_id = r.candidate_id
              AND v.processor_kind = 'service' ORDER BY v.version LIMIT 1) IS NOT NULL THEN 'printed'
      WHEN r.state IN ('saved', 'replaced', 'duplicate') THEN 'picked_day' END,$a$],
    ARRAY['bm.pnc_reason_save(uuid,uuid,date,text,integer,bigint,text)',
$a$  -- The same lock receipts and the six-argument save take: nothing changes the day between the check and the save.
  PERFORM pg_advisory_xact_lock(hashtextextended('pnc-day:' || loc::text || ':' || d::text, 0));$a$,
$a$  -- Receipts are filed and replaced under the location's receipts lock, then the day lock (CP19): hold both, in that
  -- order, from the check to the commit. A counted Safe drop is checked again at commit (pnc_reason_commit_check).
  PERFORM pg_advisory_xact_lock(hashtextextended('pnc-receipts:' || loc::text, 0));
  PERFORM pg_advisory_xact_lock(hashtextextended('pnc-day:' || loc::text || ':' || d::text, 0));$a$]];
BEGIN
  FOREACH spec SLICE 1 IN ARRAY specs LOOP
    body := pg_get_functiondef(spec[1]::regprocedure);
    n := (length(body) - length(replace(body, spec[2], ''))) / length(spec[2]);
    IF n <> 1 THEN RAISE EXCEPTION '% anchor found % times', spec[1], n; END IF;
    EXECUTE replace(body, spec[2], spec[3]);
  END LOOP;
END $patch$;

-- At commit, a reason saved with a comparison must still match the day's inputs.
CREATE FUNCTION bm.pnc_reason_commit_check() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
BEGIN
  IF NEW.comparison IS NOT NULL AND NEW.comparison IS DISTINCT FROM bm.pnc_comparison(NEW.tenant_id, NEW.location_id, NEW.receipt_date) THEN
    RAISE EXCEPTION 'PNC inputs changed' USING ERRCODE = 'BM409', CONSTRAINT = 'pnc_difference_changed';
  END IF;
  RETURN NULL;
END $function$;
ALTER FUNCTION bm.pnc_reason_commit_check() OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.pnc_reason_commit_check() FROM PUBLIC;
CREATE CONSTRAINT TRIGGER pnc_reason_commit_check AFTER INSERT OR UPDATE OF comparison ON bm.pnc_day_reasons
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION bm.pnc_reason_commit_check();

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
