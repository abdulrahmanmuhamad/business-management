-- My Pay's "How it adds up" adds up (post-#227 audit F16, FIN-G display; plan W04).
--
--   Pay is the day amounts (hours x rate) plus the overtime premium worked out over whole weeks. The headline included
--   the premium, but each day showed only its base amount, so 56 hours at $15 showed $960 over days that add up to $840.
--   bm.pay_compute now also returns overtime_premium_minor, the range's premium on its own (the same full-week inputs
--   as earned_minor), and bm.pay_row passes it on. My Pay shows the days as base pay, then the overtime extra, then any
--   rounding cent, so the lines equal the headline exactly.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

DO $patch$
DECLARE body text; spec text[]; specs text[] := ARRAY[
  ['bm.pay_compute(uuid,uuid,date,date)', E'    ''currency'', (SELECT currency FROM place),',
   E'    ''overtime_premium_minor'', bm.payroll_round_fractional_minor_units(\n'
   || E'      COALESCE((SELECT sum(ot_secs * week_rate * (ot_mult - 1)) FROM days), 0) * power(10::numeric, (SELECT currency_precision FROM place)) / 3600)::text,\n'
   || E'    ''currency'', (SELECT currency FROM place),'],
  ['bm.pay_row(uuid,uuid,date,date,boolean,boolean,boolean)', E'''overtime_seconds'', calc->''overtime_seconds'',',
   E'''overtime_seconds'', calc->''overtime_seconds'', ''overtime_premium_minor'', calc->''overtime_premium_minor'',']];
BEGIN
  FOREACH spec SLICE 1 IN ARRAY specs LOOP
    body := pg_get_functiondef(spec[1]::regprocedure);
    IF (length(body) - length(replace(body, spec[2], ''))) / length(spec[2]) <> 1 THEN RAISE EXCEPTION 'Unexpected % definition', spec[1]; END IF;
    EXECUTE replace(body, spec[2], spec[3]);
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', spec[1]);
  END LOOP;
END $patch$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
