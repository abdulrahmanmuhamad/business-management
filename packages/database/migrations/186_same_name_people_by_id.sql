-- Station fixes PR 10 (owner, 25 Nov 2026; post-#190 audit FIN-06): people with the same name are told apart by id.
--
--   Team pay and Team hours chose "Employee" by name: two different people called the same were one choice, and
--   picking it showed and added up both. Each row now carries the person's id (their membership in the business),
--   so the pages filter, total and label by person. A person who works at two stores is still one choice.
--   Nothing about pay or hours is calculated differently.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

DO $patch$
DECLARE body text; spec text[]; item record;
BEGIN
  FOR item IN SELECT * FROM (VALUES
    ('bm.pay_row(uuid,uuid,date,date,boolean,boolean,boolean)', ARRAY[
      ['l.name AS location_name, l.timezone, u.name AS person,', 'l.name AS location_name, l.timezone, u.name AS person, m.id AS person_id,'],
      ['''name'', person, ''schedule''', '''name'', person, ''person_id'', person_id, ''schedule''']]),
    ('bm.hours_week_people(uuid,uuid[],date)', ARRAY[
      ['u.name AS person, e.status,', 'u.name AS person, m.id AS person_id, e.status,'],
      ['''name'', p.person, ''on_time_minutes''', '''name'', p.person, ''person_id'', p.person_id, ''on_time_minutes''']])
  ) AS v(sig, specs) LOOP
    body := pg_get_functiondef(item.sig::regprocedure);
    FOREACH spec SLICE 1 IN ARRAY item.specs LOOP
      IF (length(body) - length(replace(body, spec[1], ''))) / length(spec[1]) <> 1 THEN
        RAISE EXCEPTION 'Unexpected % definition: %', item.sig, spec[1];
      END IF;
      body := replace(body, spec[1], spec[2]);
    END LOOP;
    EXECUTE body;
  END LOOP;
END $patch$;

ALTER FUNCTION bm.pay_row(uuid, uuid, date, date, boolean, boolean, boolean) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.hours_week_people(uuid, uuid[], date) OWNER TO bm_queue_executor;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
