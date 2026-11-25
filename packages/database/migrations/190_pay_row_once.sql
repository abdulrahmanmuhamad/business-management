-- Station fixes PR 14 (owner, 25 Nov 2026): Pay works out each person once.
--
--   Measured after PR 8: Crown Belair's team Pay still took about 330 ms of server time for 4 people. bm.pay_row puts
--   the person's pay (bm.pay_compute), schedule, rate and amount paid in two steps of one query and then uses each
--   value several times. Postgres folded those steps into the final query, so every use ran the work again: per
--   person the pay was worked out 8 times, the schedule and rate 3 times, the amount paid 4 times. Marking the two
--   steps MATERIALIZED makes each run once. The result is exactly the same.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

DO $patch$
DECLARE body text; spec text[];
  specs text[] := ARRAY[
    ['WITH base AS (', 'WITH base AS MATERIALIZED ('],
    ['), money AS (', '), money AS MATERIALIZED (']];
BEGIN
  body := pg_get_functiondef('bm.pay_row(uuid,uuid,date,date,boolean,boolean,boolean)'::regprocedure);
  FOREACH spec SLICE 1 IN ARRAY specs LOOP
    IF (length(body) - length(replace(body, spec[1], ''))) / length(spec[1]) <> 1 THEN RAISE EXCEPTION 'Unexpected pay_row definition: %', spec[1]; END IF;
    body := replace(body, spec[1], spec[2]);
  END LOOP;
  EXECUTE body;
END $patch$;
ALTER FUNCTION bm.pay_row(uuid, uuid, date, date, boolean, boolean, boolean) OWNER TO bm_queue_executor;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
