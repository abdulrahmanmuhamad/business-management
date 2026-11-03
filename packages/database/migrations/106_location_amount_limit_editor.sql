-- Phase 1b: owner-editable per-location large-amount limit.
-- Read: any active member of the tenant (the limit is not secret and drives the confirm prompt).
-- Write: primary owner or partner only, with optimistic version and an audit event.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE FUNCTION bm.get_location_amount_limit(requested_session_id uuid, requested_location_id uuid)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE context record; row_value record;
BEGIN
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id, NULL);
  IF NOT FOUND OR context.membership_id IS NULL THEN
    RAISE EXCEPTION 'amount limit is not authorized' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM bm.locations l WHERE l.tenant_id = context.tenant_id AND l.id = requested_location_id) THEN
    RAISE EXCEPTION 'location not found' USING ERRCODE = 'BM404';
  END IF;
  SELECT a.large_amount_minor_units, a.version INTO row_value FROM bm.location_amount_limits a
   WHERE a.tenant_id = context.tenant_id AND a.location_id = requested_location_id;
  RETURN jsonb_build_object('location_id', requested_location_id,
    'large_amount_minor_units', COALESCE(row_value.large_amount_minor_units, 200000)::text,
    'version', COALESCE(row_value.version, 0),
    'can_edit', context.membership_role IN ('primary_owner','partner') AND context.support_grant_id IS NULL);
END $function$;

CREATE FUNCTION bm.set_location_amount_limit(
  requested_session_id uuid, requested_location_id uuid, requested_minor_units bigint, expected_version integer
) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE context record; current_row record; new_version integer;
BEGIN
  IF requested_minor_units IS NULL OR requested_minor_units < 100 OR requested_minor_units > 100000000000
     OR expected_version IS NULL OR expected_version < 0 THEN
    RAISE EXCEPTION 'invalid amount limit' USING ERRCODE = 'BM422';
  END IF;
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id, NULL);
  IF NOT FOUND OR context.membership_role NOT IN ('primary_owner','partner') OR context.support_grant_id IS NOT NULL THEN
    RAISE EXCEPTION 'amount limit is not authorized' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM bm.locations l WHERE l.tenant_id = context.tenant_id AND l.id = requested_location_id) THEN
    RAISE EXCEPTION 'location not found' USING ERRCODE = 'BM404';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(context.tenant_id::text || ':' || requested_location_id::text, 106106));
  SELECT a.version INTO current_row FROM bm.location_amount_limits a
   WHERE a.tenant_id = context.tenant_id AND a.location_id = requested_location_id FOR UPDATE;
  IF COALESCE(current_row.version, 0) <> expected_version THEN
    RAISE EXCEPTION 'stale amount limit' USING ERRCODE = 'BM409', CONSTRAINT = 'amount_limit_state_conflict';
  END IF;
  new_version := expected_version + 1;
  IF expected_version = 0 THEN
    INSERT INTO bm.location_amount_limits (tenant_id, location_id, large_amount_minor_units, version, updated_by_actor_id)
    VALUES (context.tenant_id, requested_location_id, requested_minor_units, new_version, context.actor_id);
  ELSE
    UPDATE bm.location_amount_limits
       SET large_amount_minor_units = requested_minor_units, version = new_version,
           updated_by_actor_id = context.actor_id, updated_at = transaction_timestamp()
     WHERE tenant_id = context.tenant_id AND location_id = requested_location_id;
  END IF;
  INSERT INTO bm.audit_events (tenant_id, id, location_id, actor_id, action, record_type, record_id, record_version, details)
  VALUES (context.tenant_id, gen_random_uuid(), requested_location_id, context.actor_id,
          'settings.amount_limit.changed', 'location', requested_location_id, new_version,
          jsonb_build_object('actor_kind','user','large_amount_minor_units', requested_minor_units::text));
  RETURN jsonb_build_object('location_id', requested_location_id,
    'large_amount_minor_units', requested_minor_units::text, 'version', new_version, 'can_edit', true);
END $function$;

ALTER FUNCTION bm.get_location_amount_limit(uuid,uuid) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.set_location_amount_limit(uuid,uuid,bigint,integer) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.get_location_amount_limit(uuid,uuid) FROM PUBLIC, bm_worker;
REVOKE ALL ON FUNCTION bm.set_location_amount_limit(uuid,uuid,bigint,integer) FROM PUBLIC, bm_worker;
GRANT EXECUTE ON FUNCTION bm.get_location_amount_limit(uuid,uuid) TO bm_app;
GRANT EXECUTE ON FUNCTION bm.set_location_amount_limit(uuid,uuid,bigint,integer) TO bm_app;
GRANT INSERT ON bm.audit_events TO bm_queue_executor;
REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
