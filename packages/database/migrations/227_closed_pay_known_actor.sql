-- A closed month's pay changes only for someone the reopening allows; an unknown person never qualifies
-- (post-#252 audit CP01, CP04).
--
-- Hours settings (on-time tolerance) feed pay through the pay policy, like Pay settings. Only Pay settings named the
-- person making the change (migration 216), so a manager's Hours change reached the closed-pay check with no person.
-- The check's rule was then "not (false or null or (false and null))", which is null: PL/pgSQL does not enter the
-- refusal, so the change went through and was logged with no name.
--
--   The closing check refuses unless the allow rule is true: a change with no person is refused (unless the worker
--   made it, which it records itself).
--   Hours settings and Pay settings both name the signed-in person before the policy is read and changed.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

DO $patch$
DECLARE body text; anchor text;
BEGIN
  anchor := 'IF reopening.id IS NULL OR NOT (NEW.by_worker OR actor_role IN (''primary_owner'', ''partner'')
     OR (reopening.managers_may_fix AND actor_role = ''manager'')) THEN';
  body := pg_get_functiondef('bm.pay_guard_check()'::regprocedure);
  IF (length(body) - length(replace(body, anchor, ''))) / length(anchor) <> 1 THEN RAISE EXCEPTION 'Unexpected pay_guard_check definition'; END IF;
  EXECUTE replace(body, anchor, '-- Post-#252 audit CP01: only a rule that is true allows it; an unknown person (null role) is refused.
  IF reopening.id IS NULL OR NOT COALESCE(NEW.by_worker OR actor_role IN (''primary_owner'', ''partner'')
     OR (reopening.managers_may_fix AND actor_role = ''manager''), false) THEN');
  ALTER FUNCTION bm.pay_guard_check() OWNER TO bm_queue_executor;

  anchor := '  PERFORM bm.pay_policy_before(c.tenant_id, loc);';
  body := pg_get_functiondef('bm.hours_settings_save(uuid,uuid,integer,integer,integer,integer)'::regprocedure);
  IF (length(body) - length(replace(body, anchor, ''))) / length(anchor) <> 1 THEN RAISE EXCEPTION 'Unexpected hours_settings_save definition'; END IF;
  EXECUTE replace(body, anchor, '  -- Post-#252 audit CP04: the pay this changes is checked and logged as this person''s change.
  PERFORM set_config(''bm.pay_actor'', c.actor_id::text, true);
' || anchor);

  anchor := '  PERFORM bm.pay_policy_before(s.t_id, loc);';
  body := pg_get_functiondef('bm.pay_settings_save(uuid,uuid,boolean,numeric,numeric,text,smallint,date,uuid[],integer)'::regprocedure);
  IF (length(body) - length(replace(body, anchor, ''))) / length(anchor) <> 1 THEN RAISE EXCEPTION 'Unexpected pay_settings_save definition'; END IF;
  EXECUTE replace(body, anchor, '  PERFORM set_config(''bm.pay_actor'', s.a_id::text, true);
' || anchor);
END $patch$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
