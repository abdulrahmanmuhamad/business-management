-- Review H1 (21 Dec 2026): money and access changes need a passkey, not only an email code.
--
-- Anyone who got into the owner's or a manager's email inbox could sign in with a one-time code and then change bank
-- accounts, pay rates, payroll payments, manager access, amount limits and invitations. Reopening a closed month
-- already needed a passkey sign-in within 10 minutes (migration 166); the same check now guards these changes:
--
--   bank_account_save, manager_access_set, cash_manager_access, manager_invite_create, accountant_invite,
--   create_user_enrollment_invitation, rotate_user_enrollment_invitation, set_location_amount_limit, pay_set_rate,
--   set_employee_location_rate, set_employee_location_rate_v1, pay_record, pay_record_range, pay_record_operations:
--   always;
--   cash_transfer: when the amount is above the large-amount limit of either station (default $2,000).
--
-- Each function keeps its name, arguments, result, owner and grants. The original body is renamed to
-- <name>_unchecked, callable only by its owner, and a wrapper with the original name checks the passkey sign-in first.
-- A refusal is SQLSTATE BM403 with constraint passkey_step_up; the app answers 403 PASSKEY_REQUIRED and the page asks
-- for the passkey, then sends the same request again. Reads, cash counts, pick-ups and other daily entries are
-- unchanged.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;
GRANT CREATE ON SCHEMA bm TO bm_bootstrap_owner;

-- A session that signed in with a passkey in the last 10 minutes (the month_reopen rule) and has not expired.
CREATE FUNCTION bm.session_passkey_recent(requested_session_id uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT EXISTS (SELECT 1 FROM bm_auth.sessions s
                  WHERE s.id = requested_session_id AND s.auth_method = 'passkey'
                    AND s.authenticated_at > statement_timestamp() - interval '10 minutes'
                    AND s.authenticated_at <= statement_timestamp()
                    AND s.expires_at > statement_timestamp())
$$;
ALTER FUNCTION bm.session_passkey_recent(uuid) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.session_passkey_recent(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bm.session_passkey_recent(uuid) TO bm_bootstrap_owner;

DO $wrap$
DECLARE
  target text; fn oid; owner_name name; arity integer; call_args text; grantee_name name; unchecked regprocedure;
BEGIN
  FOREACH target IN ARRAY ARRAY['bank_account_save', 'manager_access_set', 'cash_manager_access', 'manager_invite_create',
    'accountant_invite', 'create_user_enrollment_invitation', 'rotate_user_enrollment_invitation', 'set_location_amount_limit',
    'pay_set_rate', 'set_employee_location_rate', 'set_employee_location_rate_v1', 'pay_record', 'pay_record_range', 'pay_record_operations', 'cash_transfer'] LOOP
    SELECT p.oid INTO STRICT fn FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'bm' AND p.proname = target;
    SELECT pg_get_userbyid(p.proowner), p.pronargs INTO owner_name, arity FROM pg_proc p WHERE p.oid = fn;
    IF NOT (SELECT p.prosecdef FROM pg_proc p WHERE p.oid = fn)
       OR (SELECT format_type(p.proargtypes[0], NULL) FROM pg_proc p WHERE p.oid = fn) <> 'uuid' THEN
      RAISE EXCEPTION 'bm.% is not a session-first SECURITY DEFINER function', target;
    END IF;
    SELECT string_agg('$' || i, ', ' ORDER BY i) INTO call_args FROM generate_series(1, arity) i;

    EXECUTE format('ALTER FUNCTION %s RENAME TO %I', fn::regprocedure, target || '_unchecked');
    unchecked := fn::regprocedure;
    -- A body that names its own arguments as <function>.<argument> (pay_set_rate does) follows the new name.
    IF (SELECT p.prosrc ~ ('\m' || target || '\.') FROM pg_proc p WHERE p.oid = fn) THEN
      EXECUTE regexp_replace(pg_get_functiondef(fn), '\m' || target || '\.', target || '_unchecked.', 'g');
    END IF;
    IF target = 'cash_transfer' THEN
      -- $1 session, $3 from station, $6 to station, $9 amount in cents.
      EXECUTE format($sql$
        CREATE FUNCTION bm.%1$I(%2$s) RETURNS %3$s
        LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $body$
        BEGIN
          IF $9 IS NOT NULL AND $9 > COALESCE(LEAST(
                 (SELECT COALESCE(max(a.large_amount_minor_units), 200000) FROM bm.locations l
                    LEFT JOIN bm.location_amount_limits a ON a.tenant_id = l.tenant_id AND a.location_id = l.id WHERE l.id = $3),
                 (SELECT COALESCE(max(a.large_amount_minor_units), 200000) FROM bm.locations l
                    LEFT JOIN bm.location_amount_limits a ON a.tenant_id = l.tenant_id AND a.location_id = l.id WHERE l.id = $6)), 200000)
             AND NOT bm.session_passkey_recent($1) THEN
            RAISE EXCEPTION 'passkey needed' USING ERRCODE = 'BM403', CONSTRAINT = 'passkey_step_up';
          END IF;
          RETURN %4$s(%5$s);
        END $body$
      $sql$, target, pg_get_function_arguments(fn), pg_get_function_result(fn), format('bm.%I', target || '_unchecked'), call_args);
    ELSE
      EXECUTE format($sql$
        CREATE FUNCTION bm.%1$I(%2$s) RETURNS %3$s
        LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $body$
        BEGIN
          IF NOT bm.session_passkey_recent($1) THEN
            RAISE EXCEPTION 'passkey needed' USING ERRCODE = 'BM403', CONSTRAINT = 'passkey_step_up';
          END IF;
          RETURN %4$s(%5$s);
        END $body$
      $sql$, target, pg_get_function_arguments(fn), pg_get_function_result(fn), format('bm.%I', target || '_unchecked'), call_args);
    END IF;

    -- The wrapper gets the original's owner and callers; the original is left to its owner alone.
    EXECUTE format('ALTER FUNCTION bm.%I(%s) OWNER TO %I', target, pg_get_function_identity_arguments(fn), owner_name);
    EXECUTE format('REVOKE ALL ON FUNCTION bm.%I(%s) FROM PUBLIC', target, pg_get_function_identity_arguments(fn));
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', unchecked);
    FOR grantee_name IN
      SELECT DISTINCT pg_get_userbyid(a.grantee) FROM pg_proc p, aclexplode(p.proacl) a
       WHERE p.oid = fn AND a.privilege_type = 'EXECUTE' AND a.grantee <> 0 AND a.grantee <> p.proowner
    LOOP
      EXECUTE format('GRANT EXECUTE ON FUNCTION bm.%I(%s) TO %I', target, pg_get_function_identity_arguments(fn), grantee_name);
      EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM %I', unchecked, grantee_name);
    END LOOP;
  END LOOP;
END $wrap$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
REVOKE CREATE ON SCHEMA bm FROM bm_bootstrap_owner;
