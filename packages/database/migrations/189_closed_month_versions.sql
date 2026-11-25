-- Station fixes PR 13 (owner, 25 Nov 2026; post-#190 audit FIN-07): earlier versions of a closed month stay retrievable.
--
--   A closed month can be reopened and fixed. Each change is kept (bm.closed_month_changes, with the row before and
--   after), but Reports → Months only listed "changed by … why", so what the month looked like when it was closed,
--   or after an earlier reopening, could no longer be told. Now:
--     * Each station's month has numbered versions: version 1 is the month as it closed; every reopening that changed
--       something makes the next version (when it closed again, why it was reopened, by whom, how many changes).
--     * Every change says which version it made and what changed in it: each field with its value before and after
--       (record ids, version counters and "last changed" stamps are left out). Undoing a version's changes gives the
--       version before it, so every closed version can be told apart and rebuilt.
--   The owner downloads all versions as a CSV from Reports → Months. Nothing that is saved changes.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

-- The fields that differ between a row before and after a change (both sides for an added or removed row).
CREATE FUNCTION bm.month_change_fields(before_row jsonb, after_row jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $function$
  SELECT COALESCE(jsonb_agg(jsonb_build_object('field', k, 'before', before_row -> k, 'after', after_row -> k) ORDER BY k), '[]'::jsonb)
    FROM (SELECT DISTINCT k FROM (SELECT jsonb_object_keys(COALESCE(before_row, '{}'::jsonb)) AS k
                                  UNION SELECT jsonb_object_keys(COALESCE(after_row, '{}'::jsonb))) keys) f
   WHERE k NOT IN ('tenant_id', 'id', 'version', 'created_at', 'updated_at', 'lease_token', 'lease_until', 'recorded_at')
     AND k !~ '(_id|_by|_by_actor_id)$'
     AND COALESCE(before_row -> k, 'null'::jsonb) IS DISTINCT FROM COALESCE(after_row -> k, 'null'::jsonb)
$function$;
ALTER FUNCTION bm.month_change_fields(jsonb, jsonb) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.month_change_fields(jsonb, jsonb) FROM PUBLIC, bm_worker;
GRANT EXECUTE ON FUNCTION bm.month_change_fields(jsonb, jsonb) TO bm_app, bm_queue_executor;

-- The versions of one station's closed month (owner).
CREATE OR REPLACE FUNCTION bm.month_changes_read(requested_session_id uuid, requested_location_id uuid, requested_month date) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; m date := date_trunc('month', requested_month)::date;
BEGIN
  SELECT * INTO c FROM bm.month_owner_context(requested_session_id, false);
  IF NOT FOUND THEN RAISE EXCEPTION 'months are unavailable' USING ERRCODE = 'BM403'; END IF;
  RETURN (WITH reopenings AS (
      SELECT r.*, row_number() OVER (ORDER BY r.opened_at, r.id) + 1 AS version
        FROM bm.month_reopenings r WHERE r.tenant_id = c.tenant_id AND r.location_id = requested_location_id AND r.month = m)
    SELECT jsonb_build_object(
      'closes_at', bm.month_closes_at(c.tenant_id, requested_location_id, m),
      'versions', jsonb_build_array(jsonb_build_object('version', 1, 'closed_at', bm.month_closes_at(c.tenant_id, requested_location_id, m),
                    'reason', NULL, 'opened_by', NULL, 'open', false, 'changes', 0))
        || COALESCE((SELECT jsonb_agg(jsonb_build_object('version', r.version,
             'opened_at', r.opened_at, 'closed_at', COALESCE(r.closed_at, CASE WHEN statement_timestamp() >= r.ends_at THEN r.ends_at END),
             'open', r.closed_at IS NULL AND statement_timestamp() < r.ends_at, 'reason', r.reason,
             'opened_by', (SELECT u.name FROM bm_auth.users u WHERE u.id = r.opened_by),
             'changes', (SELECT count(*) FROM bm.closed_month_changes x WHERE x.tenant_id = r.tenant_id AND x.reopening_id = r.id)) ORDER BY r.version)
             FROM reopenings r), '[]'::jsonb),
      'items', (SELECT COALESCE(jsonb_agg(jsonb_build_object(
          'id', x.id, 'record_type', x.record_type, 'operation', x.operation, 'business_date', x.business_date, 'changed_at', x.changed_at,
          'who', (SELECT u.name FROM bm_auth.users u WHERE u.id = x.actor_id), 'why', r.reason, 'version', COALESCE(r.version, 2),
          'fields', bm.month_change_fields(x.before, x.after)) ORDER BY x.changed_at DESC), '[]')
        FROM bm.closed_month_changes x LEFT JOIN reopenings r ON r.id = x.reopening_id
       WHERE x.tenant_id = c.tenant_id AND x.location_id = requested_location_id AND x.month = m)));
END $$;
ALTER FUNCTION bm.month_changes_read(uuid, uuid, date) OWNER TO bm_queue_executor;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
