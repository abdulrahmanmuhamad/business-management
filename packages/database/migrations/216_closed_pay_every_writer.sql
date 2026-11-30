-- Closed-month pay is protected for every writer, follows the reopening's own rule, and names who made the change
-- (post-#240 audit CP01 and CP04; plan R01).
--
-- CP01: the normal time-log command (migration 040) inserts the log head with its current_revision_id before it
-- inserts that revision. Migration 208's trigger on time_logs looked the revision up at that moment, found nothing,
-- and queued no check: a new Sunday 1 Nov log at $20 changed closed October from $520 to $525.71 unnoticed. The
-- revision itself (and its breaks) now trigger the check, so a new log, a correction, a cancellation, a moved date or
-- a break change is seen whatever order the command writes in. The time_logs trigger stays for head-only changes.
--
-- CP01: a change in an open month that reaches a reopened month was logged whoever made it. It now follows the same
-- rule as a direct change to that month (month_guard): the owner or a partner, or a manager when the reopening lets
-- managers fix. Anyone else is refused as if the month were closed.
--
-- CP04: the logged effect read app.actor_id, which commands do not set, so it named nobody, and it did not tell the
-- month's accountants. The person is now taken from the change itself (the revision's actor, the rate's creator, the
-- settings save's signed-in person), and each logged effect queues the reopening's accountant email like month_guard.
--
-- Serialization: noting a closed month's pay takes the person's pay lock ('pay:' || person, the lock paying takes,
-- migration 195), so a payment and a change to the hours it pays wait for each other. The commit-time check locks the
-- reopening row it relies on, so closing a month again waits for a check in flight and the check sees the result.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

ALTER TABLE bm.pay_guard_pending ADD COLUMN actor_id uuid, ADD COLUMN by_worker boolean NOT NULL DEFAULT false;

-- Record, before a change, the pay of every closed month's part of the workweek holding day d, for this person, with
-- who is making the change.
CREATE FUNCTION bm.pay_guard_note(t uuid, rel uuid, d date, actor uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE loc uuid; wf date; wt date; m date; f date; u date; member uuid; worker boolean := current_setting('role', true) = 'bm_worker';
BEGIN
  IF t IS NULL OR rel IS NULL OR d IS NULL THEN RETURN; END IF;
  SELECT e.location_id INTO loc FROM bm.employee_location_assignments e WHERE e.tenant_id = t AND e.id = rel;
  IF loc IS NULL THEN RETURN; END IF;
  actor := COALESCE(actor, NULLIF(current_setting('bm.pay_actor', true), '')::uuid);
  wf := d - (EXTRACT(ISODOW FROM d)::integer - 1); wt := wf + 6;
  FOR m IN SELECT DISTINCT date_trunc('month', x)::date FROM (VALUES (wf), (wt)) v(x) LOOP
    CONTINUE WHEN NOT bm.month_is_closed(t, loc, m);
    f := GREATEST(m, wf); u := LEAST((m + interval '1 month' - interval '1 day')::date, wt);
    FOREACH member IN ARRAY (SELECT array_agg(x ORDER BY x) FROM unnest(bm.record_group(t, rel)) x) LOOP
      PERFORM pg_advisory_xact_lock(hashtextextended('pay:' || member::text, 0));
      INSERT INTO bm.pay_guard_pending (txid, tenant_id, location_id, rel, month, from_date, through_date, before_minor, actor_id, by_worker)
      SELECT pg_current_xact_id(), t, e.location_id, member, m, f, u, (bm.pay_compute(t, member, f, u)->>'earned_minor')::numeric, actor, worker
        FROM bm.employee_location_assignments e WHERE e.tenant_id = t AND e.id = member
      ON CONFLICT DO NOTHING;
    END LOOP;
  END LOOP;
END $function$;
ALTER FUNCTION bm.pay_guard_note(uuid, uuid, date, uuid) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.pay_guard_note(uuid, uuid, date, uuid) FROM PUBLIC;

-- The three-argument form (migration 208's callers) has no person of its own.
CREATE OR REPLACE FUNCTION bm.pay_guard_note(t uuid, rel uuid, d date) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $function$ SELECT bm.pay_guard_note(t, rel, d, NULL::uuid) $function$;

-- At commit: refuse a changed closed month unless it is reopened for this person, else log it and tell its accountants.
CREATE OR REPLACE FUNCTION bm.pay_guard_check() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE after_minor numeric; reopening bm.month_reopenings; actor_role text; acct record;
BEGIN
  DELETE FROM bm.pay_guard_pending p WHERE p.txid = NEW.txid AND p.tenant_id = NEW.tenant_id AND p.rel = NEW.rel
     AND p.from_date = NEW.from_date AND p.through_date = NEW.through_date;
  IF NOT FOUND THEN RETURN NULL; END IF;
  after_minor := (bm.pay_compute(NEW.tenant_id, NEW.rel, NEW.from_date, NEW.through_date)->>'earned_minor')::numeric;
  IF after_minor IS NOT DISTINCT FROM NEW.before_minor THEN RETURN NULL; END IF;
  reopening := bm.month_open_reopening(NEW.tenant_id, NEW.location_id, NEW.month);
  IF reopening.id IS NOT NULL THEN
    -- Closing again updates this row: it waits for this check, and this check sees whether it closed.
    PERFORM 1 FROM bm.month_reopenings r WHERE r.tenant_id = reopening.tenant_id AND r.id = reopening.id FOR SHARE;
    reopening := bm.month_open_reopening(NEW.tenant_id, NEW.location_id, NEW.month);
  END IF;
  SELECT m.role INTO actor_role FROM bm.tenant_memberships m
   WHERE m.tenant_id = NEW.tenant_id AND m.user_id = NEW.actor_id AND m.status = 'active';
  -- The same rule as a direct change to the month (month_guard); a job the worker runs acts for the reopening.
  IF reopening.id IS NULL OR NOT (NEW.by_worker OR actor_role IN ('primary_owner', 'partner')
     OR (reopening.managers_may_fix AND actor_role = 'manager')) THEN
    RAISE EXCEPTION 'closed month pay would change' USING ERRCODE = 'BM409', CONSTRAINT = 'pay_closed_month_effect',
      DETAIL = to_char(NEW.month, 'FMMonth YYYY');
  END IF;
  INSERT INTO bm.closed_month_changes (tenant_id, location_id, month, business_date, reopening_id, area, record_type, record_id, operation, actor_id, before, after)
  VALUES (NEW.tenant_id, NEW.location_id, NEW.month, NEW.through_date, reopening.id, 'pay', 'pay_effect', NEW.rel, 'UPDATE', NEW.actor_id,
          jsonb_build_object('employee_location_assignment_id', NEW.rel, 'from', NEW.from_date, 'through', NEW.through_date, 'earned_minor', NEW.before_minor),
          jsonb_build_object('employee_location_assignment_id', NEW.rel, 'from', NEW.from_date, 'through', NEW.through_date, 'earned_minor', after_minor));
  -- The month's accountants who see pay, as month_guard does (migration 167): one email after a quiet 5 minutes.
  FOR acct IN SELECT a.id, a.tenant_id FROM bm.accountant_access a
               WHERE a.tenant_id = NEW.tenant_id AND a.status = 'active' AND 'pay' = ANY(a.areas)
                 AND (a.ends_on IS NULL OR a.ends_on >= bm.accountant_today(a.tenant_id))
                 AND EXISTS (SELECT 1 FROM bm.accountant_locations(a.tenant_id, a.id) x WHERE x.location_id = NEW.location_id) LOOP
    INSERT INTO bm.accountant_mail_queue (tenant_id, access_id, reopening_id, available_at)
    VALUES (acct.tenant_id, acct.id, reopening.id, clock_timestamp() + interval '5 minutes')
    ON CONFLICT (tenant_id, access_id, reopening_id) WHERE settled_at IS NULL AND lease_token IS NULL
    DO UPDATE SET available_at = clock_timestamp() + interval '5 minutes';
  END LOOP;
  RETURN NULL;
END $function$;

-- Time log heads: the revisions they stop and start counting, and the person the log moves from (as before), with the
-- person whose revision it is.
CREATE OR REPLACE FUNCTION bm.pay_guard_time_log() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE r record;
BEGIN
  FOR r IN SELECT v.tenant_id, v.employee_location_assignment_id AS rel, (v.starts_at AT TIME ZONE l.timezone)::date AS day, v.actor_user_id
             FROM bm.time_log_revisions v JOIN bm.locations l ON l.tenant_id = v.tenant_id AND l.id = v.location_id
            WHERE v.tenant_id = COALESCE(NEW.tenant_id, OLD.tenant_id)
              AND v.id IN (CASE WHEN TG_OP <> 'INSERT' THEN OLD.current_revision_id END, CASE WHEN TG_OP <> 'DELETE' THEN NEW.current_revision_id END)
  LOOP
    PERFORM bm.pay_guard_note(r.tenant_id, r.rel, r.day, r.actor_user_id);
  END LOOP;
  IF TG_OP = 'UPDATE' AND NEW.employee_location_assignment_id IS DISTINCT FROM OLD.employee_location_assignment_id THEN
    FOR r IN SELECT (v.starts_at AT TIME ZONE l.timezone)::date AS day, v.actor_user_id FROM bm.time_log_revisions v JOIN bm.locations l ON l.tenant_id = v.tenant_id AND l.id = v.location_id
              WHERE v.tenant_id = NEW.tenant_id AND v.id = NEW.current_revision_id LOOP
      PERFORM bm.pay_guard_note(NEW.tenant_id, OLD.employee_location_assignment_id, r.day, r.actor_user_id);
    END LOOP;
  END IF;
  RETURN COALESCE(NEW, OLD);
END $function$;

-- Time log revisions: a revision is written before its head points at it (migration 040), so its own day is noted
-- here, while the pay without it is still what it was. A change to a revision's times or state is noted too.
CREATE FUNCTION bm.pay_guard_time_log_revision() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE tz text;
BEGIN
  SELECT l.timezone INTO tz FROM bm.locations l WHERE l.tenant_id = COALESCE(NEW.tenant_id, OLD.tenant_id) AND l.id = COALESCE(NEW.location_id, OLD.location_id);
  IF TG_OP <> 'INSERT' THEN
    PERFORM bm.pay_guard_note(OLD.tenant_id, OLD.employee_location_assignment_id, (OLD.starts_at AT TIME ZONE tz)::date, COALESCE(NEW.actor_user_id, OLD.actor_user_id));
  END IF;
  IF TG_OP <> 'DELETE' THEN
    PERFORM bm.pay_guard_note(NEW.tenant_id, NEW.employee_location_assignment_id, (NEW.starts_at AT TIME ZONE tz)::date, NEW.actor_user_id);
  END IF;
  RETURN COALESCE(NEW, OLD);
END $function$;
ALTER FUNCTION bm.pay_guard_time_log_revision() OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.pay_guard_time_log_revision() FROM PUBLIC;
CREATE TRIGGER pay_guard BEFORE INSERT OR UPDATE OF starts_at, ends_at, planned_start, planned_end, state, employee_location_assignment_id OR DELETE
  ON bm.time_log_revisions FOR EACH ROW EXECUTE FUNCTION bm.pay_guard_time_log_revision();

-- Breaks count against the paid time of their revision's day.
CREATE FUNCTION bm.pay_guard_time_log_break() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE r record;
BEGIN
  FOR r IN SELECT v.tenant_id, v.employee_location_assignment_id AS rel, (v.starts_at AT TIME ZONE l.timezone)::date AS day, v.actor_user_id
             FROM bm.time_log_revisions v JOIN bm.locations l ON l.tenant_id = v.tenant_id AND l.id = v.location_id
            WHERE v.tenant_id = COALESCE(NEW.tenant_id, OLD.tenant_id) AND v.id IN (OLD.time_log_revision_id, NEW.time_log_revision_id) LOOP
    PERFORM bm.pay_guard_note(r.tenant_id, r.rel, r.day, r.actor_user_id);
  END LOOP;
  RETURN COALESCE(NEW, OLD);
END $function$;
ALTER FUNCTION bm.pay_guard_time_log_break() OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.pay_guard_time_log_break() FROM PUBLIC;
CREATE TRIGGER pay_guard BEFORE INSERT OR UPDATE OR DELETE ON bm.time_log_breaks FOR EACH ROW EXECUTE FUNCTION bm.pay_guard_time_log_break();

-- Pay rates: the rate's creator is the person making the change.
CREATE OR REPLACE FUNCTION bm.pay_guard_rate_row(r bm.pay_rates) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE until date; wk date; last_day date := statement_timestamp()::date + 7;
BEGIN
  IF r.tenant_id IS NULL THEN RETURN; END IF;
  SELECT min(x.effective_from) - 1 INTO until FROM bm.pay_rates x
   WHERE x.tenant_id = r.tenant_id AND x.employee_location_assignment_id = r.employee_location_assignment_id AND x.effective_from > r.effective_from;
  FOR wk IN SELECT g::date FROM generate_series(r.effective_from - (EXTRACT(ISODOW FROM r.effective_from)::integer - 1),
                                              LEAST(COALESCE(until, last_day), last_day), interval '7 days') g LOOP
    PERFORM bm.pay_guard_note(r.tenant_id, r.employee_location_assignment_id, GREATEST(wk, r.effective_from), r.created_by);
  END LOOP;
END $function$;

-- Pay settings: the signed-in person saving them is the person making the policy change.
DO $patch$
DECLARE body text; anchor text := '  PERFORM bm.pay_policy_after(s.t_id, loc);'; n integer;
BEGIN
  body := pg_get_functiondef('bm.pay_settings_save(uuid,uuid,boolean,numeric,numeric,text,smallint,date,uuid[],integer)'::regprocedure);
  n := (length(body) - length(replace(body, anchor, ''))) / length(anchor);
  IF n <> 1 THEN RAISE EXCEPTION 'pay_settings_save anchor found % times', n; END IF;
  EXECUTE replace(body, anchor, E'  PERFORM set_config(''bm.pay_actor'', s.a_id::text, true);\n' || anchor);
END $patch$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
