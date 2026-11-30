-- The moment a person clocked out is kept, so extra time asked for later always ends there (post-#240 audit CP22).
--
-- Clocking out stores stopped_at clamped to the shift's end (paid time stops there), and the page offered "extra time
-- after your shift" up to the moment the save ran. When the save failed and was retried later (stopped at 22:10 for a
-- 22:00 shift end, retried at 22:40), the suggested extra time grew with every retry. The real clock-out instant is
-- now stored once, when the person stops (clocked_out_at), returned with the clock, and the suggestion ends there.
-- Clocks stopped automatically or by a manager have no such moment of their own and suggest no extra time after the
-- shift, as before for a clamped stop.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

ALTER TABLE bm.work_clocks ADD COLUMN clocked_out_at timestamptz;

DO $patch$
DECLARE spec text[]; body text; n integer;
  specs text[][] := ARRAY[
    ARRAY['bm.work_clock_update(uuid,uuid,integer,text,timestamptz)', '      c.stopped_at := v_end;',
          E'      c.stopped_at := v_end;\n      c.clocked_out_at := v_now;'],
    ARRAY['bm.work_clock_update(uuid,uuid,integer,text,timestamptz)', '         stopped_at = c.stopped_at, status = c.status,',
          '         stopped_at = c.stopped_at, clocked_out_at = c.clocked_out_at, status = c.status,'],
    ARRAY['bm.work_clock_json(bm.work_clocks)', '''stopped_at'', c.stopped_at,', '''stopped_at'', c.stopped_at, ''clocked_out_at'', c.clocked_out_at,']];
BEGIN
  FOREACH spec SLICE 1 IN ARRAY specs LOOP
    body := pg_get_functiondef(spec[1]::regprocedure);
    n := (length(body) - length(replace(body, spec[2], ''))) / length(spec[2]);
    IF n <> 1 THEN RAISE EXCEPTION '% anchor found % times', spec[1], n; END IF;
    EXECUTE replace(body, spec[2], spec[3]);
  END LOOP;
END $patch$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
