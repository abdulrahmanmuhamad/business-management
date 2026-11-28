-- Two follow-ups from the post-#209 coverage check (claude/AUDIT-PR209-COVERAGE-CHECK-2026-11-27.md).
--
-- 1. Invitation lists showed an invitation as "pending" after it had stopped working: redeeming refuses it when the
--    person who sent it can no longer invite to that store (removed, made an employee, or no longer a manager there).
--    Both lists (owner's and manager's) now say "invalid" for those.
-- 2. Changes in a reopened month were logged twice for a save that updates an existing row (INSERT ... ON CONFLICT DO
--    UPDATE): the BEFORE INSERT trigger logged "added", then the BEFORE UPDATE trigger logged "changed". The insert
--    is now skipped by the guard when its row already exists under one of the table's unique keys; the update that
--    follows is checked and logged as before. (If it ends as DO NOTHING, nothing changed, so nothing is logged.)
-- Append-only: existing functions are patched with exact anchors.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

-- True when a row with the same values in every column of some unique key (without NULLs, not partial) already exists.
CREATE FUNCTION bm.month_guard_would_conflict(rel oid, new_row jsonb) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE idx record; cond text; found boolean;
BEGIN
  FOR idx IN SELECT i.indexrelid FROM pg_index i WHERE i.indrelid = rel AND i.indisunique AND i.indpred IS NULL AND i.indexprs IS NULL LOOP
    SELECT string_agg(format('t.%1$I = n.%1$I', a.attname), ' AND ') INTO cond
      FROM pg_index i CROSS JOIN LATERAL unnest(i.indkey::int2[]) k(attnum) JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
     WHERE i.indexrelid = idx.indexrelid;
    CONTINUE WHEN cond IS NULL;
    BEGIN
      EXECUTE format('SELECT EXISTS (SELECT 1 FROM %1$s t, jsonb_populate_record(NULL::%1$s, $1) n WHERE %2$s)', rel::regclass, cond)
        INTO found USING new_row;
    EXCEPTION WHEN insufficient_privilege THEN found := false;
    END;
    IF found THEN RETURN true; END IF;
  END LOOP;
  RETURN false;
END $function$;
ALTER FUNCTION bm.month_guard_would_conflict(oid, jsonb) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.month_guard_would_conflict(oid, jsonb) FROM PUBLIC;

DO $patch$
DECLARE spec text[]; specs text[][] := ARRAY[
  ARRAY['bm.month_guard()',
        '      IF current_setting(''role'', true) = ''bm_worker'' THEN CONTINUE; END IF;',
        '      IF current_setting(''role'', true) = ''bm_worker'' THEN CONTINUE; END IF;' || chr(10) ||
        '      -- Only in a closed month: an insert that lands on an existing row becomes the update that follows,' || chr(10) ||
        '      -- which is checked and logged.' || chr(10) ||
        '      IF TG_OP = ''INSERT'' AND bm.month_guard_would_conflict(TG_RELID, new_row) THEN RETURN NEW; END IF;'],
  ARRAY['bm.manager_invites_read(uuid)',
        'WHEN statement_timestamp() >= i.expires_at THEN ''expired'' ELSE ''pending'' END)',
        'WHEN statement_timestamp() >= i.expires_at THEN ''expired''' || chr(10) ||
        '                      WHEN NOT bm.enrollment_issuer_may_invite(i.tenant_id, i.issued_by_membership_id, i.location_id) THEN ''invalid'' ELSE ''pending'' END)']];
  fn text; body text;
BEGIN
  FOREACH spec SLICE 1 IN ARRAY specs LOOP
    fn := spec[1];
    body := pg_get_functiondef(fn::regprocedure);
    IF (length(body) - length(replace(body, spec[2], ''))) / length(spec[2]) <> 1 THEN RAISE EXCEPTION 'Unexpected % definition: %', fn, spec[2]; END IF;
    EXECUTE replace(body, spec[2], spec[3]);
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', fn);
  END LOOP;
  -- The owner's list belongs to bm_bootstrap_owner, which may call the issuer check.
  body := pg_get_functiondef('bm.list_user_enrollment_invitations(uuid,integer)'::regprocedure);
  IF (length(body) - length(replace(body, 'WHEN statement_timestamp()>=invitation.expires_at THEN ''expired'' ELSE ''pending'' END', ''))) /
     length('WHEN statement_timestamp()>=invitation.expires_at THEN ''expired'' ELSE ''pending'' END') <> 1 THEN
    RAISE EXCEPTION 'Unexpected list_user_enrollment_invitations definition';
  END IF;
  EXECUTE replace(body, 'WHEN statement_timestamp()>=invitation.expires_at THEN ''expired'' ELSE ''pending'' END',
    'WHEN statement_timestamp()>=invitation.expires_at THEN ''expired''' || chr(10) ||
    '      WHEN NOT bm.enrollment_issuer_may_invite(invitation.tenant_id, invitation.issued_by_membership_id, invitation.location_id) THEN ''invalid'' ELSE ''pending'' END');
  ALTER FUNCTION bm.list_user_enrollment_invitations(uuid, integer) OWNER TO bm_bootstrap_owner;
END $patch$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
