-- A change in one month cannot silently change a closed month's pay (post-#227 audit F03, FIN-C; plan W02).
--
--   Pay is worked out over whole Monday-to-Sunday weeks (overtime, weekly weighted rate), so an input on one day can
--   change the pay of other days in its week, including days in the month before. The rate guard (migration 202) only
--   checked months from the rate's start date: a $20 rate from Sunday 1 Nov 2026 changed closed October's pay for
--   26-31 Oct ($520 -> $525.71) with no reopening and no log.
--
--   One mechanism for every writer (commands and jobs), on the three pay inputs: time logs (which revision is current,
--   with its breaks), pay rates and pay policy history.
--   * Before the change, bm.pay_guard_note records, for each closed month that shares a workweek with an affected
--     day, that person's pay for the closed month's part of that week (bm.pay_compute, the same calculation pay uses).
--     Once per transaction, person and span.
--   * At commit, a deferred check works it out again. Unchanged: nothing happens. Changed while the month is closed
--     and not reopened: the whole transaction is refused (pay_closed_month_effect, DETAIL = the month). Changed while
--     the month is reopened: the effect is logged in that month's changes (area pay, record type pay_effect), with
--     the dates and the before and after amounts, so the accountant sees it.
--   The days of the closed month itself stay protected by month_guard as before.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE UNLOGGED TABLE bm.pay_guard_pending (
  txid xid8 NOT NULL, tenant_id uuid NOT NULL, location_id uuid NOT NULL, rel uuid NOT NULL, month date NOT NULL,
  from_date date NOT NULL, through_date date NOT NULL, before_minor numeric,
  PRIMARY KEY (txid, tenant_id, rel, from_date, through_date)
);
ALTER TABLE bm.pay_guard_pending OWNER TO bm_queue_executor;
-- Only the guard functions (owned by bm_queue_executor) use it: row security is forced like every bm table, with the
-- executor-only policy other executor tables use, so the check always sees its own rows and no other role sees any.
ALTER TABLE bm.pay_guard_pending ENABLE ROW LEVEL SECURITY;
ALTER TABLE bm.pay_guard_pending FORCE ROW LEVEL SECURITY;
CREATE POLICY pay_guard_executor_access ON bm.pay_guard_pending TO bm_queue_executor USING (true) WITH CHECK (true);
REVOKE ALL ON bm.pay_guard_pending FROM PUBLIC;

-- Record, before a change, the pay of every closed month's part of the workweek holding day d, for this person.
CREATE FUNCTION bm.pay_guard_note(t uuid, rel uuid, d date) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE loc uuid; wf date; wt date; m date; f date; u date; member uuid;
BEGIN
  IF t IS NULL OR rel IS NULL OR d IS NULL THEN RETURN; END IF;
  SELECT e.location_id INTO loc FROM bm.employee_location_assignments e WHERE e.tenant_id = t AND e.id = rel;
  IF loc IS NULL THEN RETURN; END IF;
  wf := d - (EXTRACT(ISODOW FROM d)::integer - 1); wt := wf + 6;
  FOR m IN SELECT DISTINCT date_trunc('month', x)::date FROM (VALUES (wf), (wt)) v(x) LOOP
    CONTINUE WHEN NOT bm.month_is_closed(t, loc, m);
    f := GREATEST(m, wf); u := LEAST((m + interval '1 month' - interval '1 day')::date, wt);
    -- Everyone paid from the same hours (one person at several of the same business's places) is checked.
    FOREACH member IN ARRAY bm.record_group(t, rel) LOOP
      INSERT INTO bm.pay_guard_pending (txid, tenant_id, location_id, rel, month, from_date, through_date, before_minor)
      SELECT pg_current_xact_id(), t, e.location_id, member, m, f, u, (bm.pay_compute(t, member, f, u)->>'earned_minor')::numeric
        FROM bm.employee_location_assignments e WHERE e.tenant_id = t AND e.id = member
      ON CONFLICT DO NOTHING;
    END LOOP;
  END LOOP;
END $function$;
ALTER FUNCTION bm.pay_guard_note(uuid, uuid, date) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.pay_guard_note(uuid, uuid, date) FROM PUBLIC;

-- At commit: refuse a changed closed month, or log the change in a reopened one.
CREATE FUNCTION bm.pay_guard_check() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE after_minor numeric; reopening bm.month_reopenings;
BEGIN
  DELETE FROM bm.pay_guard_pending p WHERE p.txid = NEW.txid AND p.tenant_id = NEW.tenant_id AND p.rel = NEW.rel
     AND p.from_date = NEW.from_date AND p.through_date = NEW.through_date;
  IF NOT FOUND THEN RETURN NULL; END IF;
  after_minor := (bm.pay_compute(NEW.tenant_id, NEW.rel, NEW.from_date, NEW.through_date)->>'earned_minor')::numeric;
  IF after_minor IS NOT DISTINCT FROM NEW.before_minor THEN RETURN NULL; END IF;
  reopening := bm.month_open_reopening(NEW.tenant_id, NEW.location_id, NEW.month);
  IF reopening.id IS NULL THEN
    RAISE EXCEPTION 'closed month pay would change' USING ERRCODE = 'BM409', CONSTRAINT = 'pay_closed_month_effect',
      DETAIL = to_char(NEW.month, 'FMMonth YYYY');
  END IF;
  INSERT INTO bm.closed_month_changes (tenant_id, location_id, month, business_date, reopening_id, area, record_type, record_id, operation, actor_id, before, after)
  VALUES (NEW.tenant_id, NEW.location_id, NEW.month, NEW.through_date, reopening.id, 'pay', 'pay_effect', NEW.rel, 'UPDATE',
          NULLIF(current_setting('app.actor_id', true), '')::uuid,
          jsonb_build_object('employee_location_assignment_id', NEW.rel, 'from', NEW.from_date, 'through', NEW.through_date, 'earned_minor', NEW.before_minor),
          jsonb_build_object('employee_location_assignment_id', NEW.rel, 'from', NEW.from_date, 'through', NEW.through_date, 'earned_minor', after_minor));
  RETURN NULL;
END $function$;
ALTER FUNCTION bm.pay_guard_check() OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.pay_guard_check() FROM PUBLIC;
CREATE CONSTRAINT TRIGGER pay_guard_check AFTER INSERT ON bm.pay_guard_pending
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION bm.pay_guard_check();

-- Time logs: the day of the revision that stops counting and of the one that starts counting.
CREATE FUNCTION bm.pay_guard_time_log() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE r record;
BEGIN
  FOR r IN SELECT v.tenant_id, v.employee_location_assignment_id AS rel, (v.starts_at AT TIME ZONE l.timezone)::date AS day
             FROM bm.time_log_revisions v JOIN bm.locations l ON l.tenant_id = v.tenant_id AND l.id = v.location_id
            WHERE v.tenant_id = COALESCE(NEW.tenant_id, OLD.tenant_id)
              AND v.id IN (CASE WHEN TG_OP <> 'INSERT' THEN OLD.current_revision_id END, CASE WHEN TG_OP <> 'DELETE' THEN NEW.current_revision_id END)
  LOOP
    PERFORM bm.pay_guard_note(r.tenant_id, r.rel, r.day);
  END LOOP;
  IF TG_OP <> 'DELETE' AND TG_OP = 'UPDATE' AND NEW.employee_location_assignment_id IS DISTINCT FROM OLD.employee_location_assignment_id THEN
    FOR r IN SELECT (v.starts_at AT TIME ZONE l.timezone)::date AS day FROM bm.time_log_revisions v JOIN bm.locations l ON l.tenant_id = v.tenant_id AND l.id = v.location_id
              WHERE v.tenant_id = NEW.tenant_id AND v.id = NEW.current_revision_id LOOP
      PERFORM bm.pay_guard_note(NEW.tenant_id, OLD.employee_location_assignment_id, r.day);
    END LOOP;
  END IF;
  RETURN COALESCE(NEW, OLD);
END $function$;
ALTER FUNCTION bm.pay_guard_time_log() OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.pay_guard_time_log() FROM PUBLIC;
CREATE TRIGGER pay_guard BEFORE INSERT OR UPDATE OF current_revision_id, current_state, employee_location_assignment_id OR DELETE ON bm.time_logs
  FOR EACH ROW EXECUTE FUNCTION bm.pay_guard_time_log();

-- Pay rates: a rate counts from its start until the next rate; every week in that span is checked.
CREATE FUNCTION bm.pay_guard_rate_row(r bm.pay_rates) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE until date; wk date; last_day date := statement_timestamp()::date + 7;
BEGIN
  IF r.tenant_id IS NULL THEN RETURN; END IF;
  SELECT min(x.effective_from) - 1 INTO until FROM bm.pay_rates x
   WHERE x.tenant_id = r.tenant_id AND x.employee_location_assignment_id = r.employee_location_assignment_id AND x.effective_from > r.effective_from;
  -- Only weeks that touch a closed month matter; bm.pay_guard_note skips the rest cheaply.
  FOR wk IN SELECT g::date FROM generate_series(r.effective_from - (EXTRACT(ISODOW FROM r.effective_from)::integer - 1),
                                              LEAST(COALESCE(until, last_day), last_day), interval '7 days') g LOOP
    PERFORM bm.pay_guard_note(r.tenant_id, r.employee_location_assignment_id, GREATEST(wk, r.effective_from));
  END LOOP;
END $function$;
ALTER FUNCTION bm.pay_guard_rate_row(bm.pay_rates) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.pay_guard_rate_row(bm.pay_rates) FROM PUBLIC;
CREATE FUNCTION bm.pay_guard_rate() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
BEGIN
  IF TG_OP <> 'INSERT' THEN PERFORM bm.pay_guard_rate_row(OLD); END IF;
  IF TG_OP <> 'DELETE' THEN PERFORM bm.pay_guard_rate_row(NEW); END IF;
  RETURN COALESCE(NEW, OLD);
END $function$;
ALTER FUNCTION bm.pay_guard_rate() OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.pay_guard_rate() FROM PUBLIC;
CREATE TRIGGER pay_guard BEFORE INSERT OR UPDATE OR DELETE ON bm.pay_rates FOR EACH ROW EXECUTE FUNCTION bm.pay_guard_rate();

-- Pay policy (overtime switch, threshold, multiplier, on-time minutes): every person with time in the week of the
-- change, at that location.
CREATE FUNCTION bm.pay_guard_policy_row(p bm.pay_policy_history) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE r record; wf date;
BEGIN
  IF p.tenant_id IS NULL THEN RETURN; END IF;
  wf := p.effective_from - (EXTRACT(ISODOW FROM p.effective_from)::integer - 1);
  FOR r IN SELECT DISTINCT g.employee_location_assignment_id AS rel FROM bm.time_logs g
             JOIN bm.time_log_revisions v ON v.tenant_id = g.tenant_id AND v.id = g.current_revision_id
             JOIN bm.locations l ON l.tenant_id = g.tenant_id AND l.id = g.location_id
            WHERE g.tenant_id = p.tenant_id AND g.location_id = p.location_id AND g.current_state = 'active'
              AND (v.starts_at AT TIME ZONE l.timezone)::date BETWEEN wf AND wf + 6 LOOP
    PERFORM bm.pay_guard_note(p.tenant_id, r.rel, p.effective_from);
  END LOOP;
END $function$;
ALTER FUNCTION bm.pay_guard_policy_row(bm.pay_policy_history) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.pay_guard_policy_row(bm.pay_policy_history) FROM PUBLIC;
CREATE FUNCTION bm.pay_guard_policy() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
BEGIN
  IF TG_OP <> 'INSERT' THEN PERFORM bm.pay_guard_policy_row(OLD); END IF;
  IF TG_OP <> 'DELETE' THEN PERFORM bm.pay_guard_policy_row(NEW); END IF;
  RETURN COALESCE(NEW, OLD);
END $function$;
ALTER FUNCTION bm.pay_guard_policy() OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.pay_guard_policy() FROM PUBLIC;
CREATE TRIGGER pay_guard BEFORE INSERT OR UPDATE OR DELETE ON bm.pay_policy_history FOR EACH ROW EXECUTE FUNCTION bm.pay_guard_policy();

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
