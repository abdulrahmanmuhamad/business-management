-- BM-025A R1: D-20 mutable current configuration, immutable historical facts.
-- Migrations 001-077 are protected. No automatic transition day is invented.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;
GRANT UPDATE ON bm.location_pnc_reporting_policies TO bm_queue_executor;

CREATE FUNCTION bm.location_settings_restrictions(tenant uuid,loc uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE workforce boolean; roster boolean; pnc boolean; restricted jsonb:='["dependent_history_requires_review"]';
BEGIN
 -- These readers still derive periods/eligibility from current location settings.
 -- Existing business days, money, POS/Fuel/EBT/Lottery do not need this restriction.
 workforce:=EXISTS(SELECT 1 FROM bm.time_logs WHERE tenant_id=tenant AND location_id=loc)
  OR EXISTS(SELECT 1 FROM bm.unscheduled_work WHERE tenant_id=tenant AND location_id=loc)
  OR EXISTS(SELECT 1 FROM bm.employee_location_rates WHERE tenant_id=tenant AND location_id=loc)
  OR EXISTS(SELECT 1 FROM bm.employee_location_paydays WHERE tenant_id=tenant AND location_id=loc)
  OR EXISTS(SELECT 1 FROM bm.payroll_advances WHERE tenant_id=tenant AND location_id=loc)
  OR EXISTS(SELECT 1 FROM bm.payout_revisions WHERE tenant_id=tenant AND location_id=loc AND purpose='Payroll');
 roster:=EXISTS(SELECT 1 FROM bm.schedule_versions WHERE tenant_id=tenant AND location_id=loc)
  OR EXISTS(SELECT 1 FROM bm.temporary_coverage_grants WHERE tenant_id=tenant AND location_id=loc);
 -- Candidate includes pending durable capture; never invalidate accepted work.
 pnc:=EXISTS(SELECT 1 FROM bm.pnc_candidates WHERE tenant_id=tenant AND location_id=loc)
  OR EXISTS(SELECT 1 FROM bm.pnc_windows WHERE tenant_id=tenant AND location_id=loc);
 RETURN jsonb_build_object(
  'timezone',CASE WHEN workforce OR roster OR pnc THEN restricted ELSE '[]'::jsonb END,
  'currency',CASE WHEN workforce OR pnc THEN restricted ELSE '[]'::jsonb END,
  'currency_precision',CASE WHEN workforce OR pnc THEN restricted ELSE '[]'::jsonb END,
  'business_day_cutoff','[]'::jsonb,
  'pnc_cutoff',CASE WHEN pnc OR EXISTS(SELECT 1 FROM bm.location_pnc_reporting_policies
    WHERE tenant_id=tenant AND location_id=loc OFFSET 1) THEN restricted ELSE '[]'::jsonb END,
  'legal_entity_id','["entity_reassignment_not_supported"]'::jsonb,
  'operation_conflicts','["persisted_day_interval_authoritative"]'::jsonb);
END $$;

CREATE OR REPLACE FUNCTION bm.location_settings_read(sid uuid,gid uuid,loc uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE ctx record; result jsonb; can_manage boolean:=false;
BEGIN
 SELECT * INTO ctx FROM bm.location_settings_context(sid,gid,loc,false);
 BEGIN
  PERFORM bm.location_settings_context(sid,gid,loc,true); can_manage:=true;
 EXCEPTION WHEN SQLSTATE 'BM404' THEN can_manage:=false;
 END;
 SELECT jsonb_build_object('id',l.id,'version',l.version,'name',l.name,'legal_entity_id',l.legal_entity_id,
  'type',l.location_type,'timezone',l.timezone,'currency',l.currency,'currency_precision',l.currency_precision,
  'business_day_cutoff',to_char(l.business_day_cutoff,'HH24:MI'),'pnc_cutoff',to_char(l.pnc_window_cutoff,'HH24:MI'),'transitions',bm.location_settings_restrictions(ctx.tenant_id,loc)||jsonb_build_object('can_manage',can_manage)) INTO result
 FROM bm.locations l WHERE l.tenant_id=ctx.tenant_id AND l.id=loc;
 PERFORM bm.location_settings_context(sid,gid,loc,false);
 RETURN result;
END $$;

CREATE OR REPLACE FUNCTION bm.location_settings_update(sid uuid,gid uuid,loc uuid,command jsonb,command_key text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE ctx record; l bm.locations%ROWTYPE; replay record; result jsonb; restrictions jsonb; field text;
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended('location-settings:'||loc::text,0));
 -- Lock location first in both reads and mutations; dependent facts never change.
 SELECT * INTO ctx FROM bm.location_settings_context(sid,gid,loc,true);
 SELECT * INTO l FROM bm.locations x WHERE x.tenant_id=ctx.tenant_id AND x.id=loc FOR UPDATE;
 IF command IS NULL OR jsonb_typeof(command)<>'object' OR command-ARRAY['expected_version','name','timezone','currency','currency_precision','business_day_cutoff','pnc_cutoff','legal_entity_id']<>'{}'::jsonb
  OR NOT command ? 'expected_version' OR NOT COALESCE(command->>'expected_version' ~ '^[1-9][0-9]{0,8}$',false)
  OR jsonb_typeof(command->'expected_version')<>'number' OR (SELECT count(*) FROM jsonb_object_keys(command))<2
  OR EXISTS(SELECT 1 FROM jsonb_each(command) e WHERE e.key NOT IN('expected_version','currency_precision') AND jsonb_typeof(e.value)<>'string')
  OR command ? 'currency_precision' AND (jsonb_typeof(command->'currency_precision')<>'number' OR NOT COALESCE(command->>'currency_precision' ~ '^[0-9]$',false))
  OR command ? 'name' AND length(btrim(command->>'name')) NOT BETWEEN 1 AND 200
  OR command ? 'timezone' AND NOT EXISTS(SELECT 1 FROM pg_timezone_names WHERE name=command->>'timezone')
  OR command ? 'currency' AND NOT COALESCE(command->>'currency' ~ '^[A-Z]{3}$',false)
  OR command ? 'business_day_cutoff' AND NOT COALESCE(command->>'business_day_cutoff' ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$',false)
  OR command ? 'pnc_cutoff' AND NOT COALESCE(command->>'pnc_cutoff' ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$',false)
  OR command ? 'legal_entity_id' AND NOT COALESCE(command->>'legal_entity_id' ~ '^[a-f0-9-]{36}$',false)
 THEN RAISE EXCEPTION 'Invalid settings' USING ERRCODE='BM422'; END IF;
 SELECT * INTO replay FROM bm.reserve_operations_command(ctx.tenant_id,ctx.actor_id,'location.settings',command_key,jsonb_build_object('location',loc,'command',command));
 IF replay.replayed THEN PERFORM bm.location_settings_context(sid,gid,loc,true); RETURN replay.stored_response; END IF;
 IF l.version<>(command->>'expected_version')::integer THEN RAISE EXCEPTION 'Settings conflict' USING ERRCODE='BM409'; END IF;
 -- PNC admission takes its advisory fence before the location SHARE lock.
 -- Never wait for that fence while holding the location UPDATE lock: a busy
 -- PNC command wins and this entire settings command rolls back for retry.
 IF NOT pg_try_advisory_xact_lock(hashtextextended('pnc:'||loc::text,0)) THEN
  RAISE EXCEPTION 'Concurrent PNC work; retry settings' USING ERRCODE='BM409';
 END IF;
 restrictions:=bm.location_settings_restrictions(ctx.tenant_id,loc);
 FOR field IN SELECT value FROM jsonb_array_elements_text('["timezone","currency","currency_precision","business_day_cutoff","pnc_cutoff","legal_entity_id"]'::jsonb) LOOP
  IF command ? field AND command->field IS DISTINCT FROM bm.location_settings_read(sid,gid,loc)->field
    AND jsonb_array_length(restrictions->field)>0 THEN
   RAISE EXCEPTION 'Settings transition requires dependent history review' USING ERRCODE='BM409';
  END IF;
 END LOOP;
 INSERT INTO bm.location_settings_revisions(tenant_id,location_id,version,actor_id,support_grant_id,snapshot)
 VALUES(ctx.tenant_id,loc,l.version,ctx.actor_id,ctx.support_grant_id,bm.location_settings_read(sid,gid,loc)) ON CONFLICT DO NOTHING;
 -- No PNC facts may exist when editing a cutoff: keep the authoritative
 -- reporting policies aligned, without introducing transition-day semantics.
 IF command ? 'pnc_cutoff' AND (command->>'pnc_cutoff')::time<>l.pnc_window_cutoff THEN
  UPDATE bm.location_pnc_reporting_policies SET cutoff_local_time=(command->>'pnc_cutoff')::time,version=version+1
   WHERE tenant_id=ctx.tenant_id AND location_id=loc;
 END IF;
 UPDATE bm.locations SET name=COALESCE(btrim(command->>'name'),name),
  timezone=COALESCE(command->>'timezone',timezone),currency=COALESCE(command->>'currency',currency),
  currency_precision=COALESCE((command->>'currency_precision')::smallint,currency_precision),
  business_day_cutoff=COALESCE((command->>'business_day_cutoff')::time,business_day_cutoff),
  pnc_window_cutoff=COALESCE((command->>'pnc_cutoff')::time,pnc_window_cutoff),
  version=version+1,updated_at=clock_timestamp()
  WHERE tenant_id=ctx.tenant_id AND id=loc;
 result:=bm.location_settings_read(sid,gid,loc);
 INSERT INTO bm.location_settings_revisions(tenant_id,location_id,version,actor_id,support_grant_id,snapshot)
 VALUES(ctx.tenant_id,loc,(result->>'version')::integer,ctx.actor_id,ctx.support_grant_id,result);
 INSERT INTO bm.audit_events(tenant_id,id,location_id,actor_id,actor_kind,support_grant_id,action,record_type,record_id,record_version,details)
 VALUES(ctx.tenant_id,gen_random_uuid(),loc,ctx.actor_id,CASE WHEN gid IS NULL THEN 'user' ELSE 'support' END,gid,'location.settings','location',loc,(result->>'version')::integer,
  jsonb_build_object('support_grant_id',ctx.support_grant_id));
 -- Existing reference-only event. Never include setting contents.
 INSERT INTO bm.outbox_events(tenant_id,id,location_id,aggregate_type,aggregate_id,aggregate_version,event_type,schema_version,actor,causation_id,payload,occurred_at)
 VALUES(ctx.tenant_id,gen_random_uuid(),loc,'location',loc,(result->>'version')::integer,'location.config.changed.v1',1,
  jsonb_build_object('id',ctx.actor_id,'kind',CASE WHEN gid IS NULL THEN 'user' ELSE 'support' END,'support_grant_id',gid),gen_random_uuid(),
  jsonb_build_object('record_kind','location','record_id',loc,'previous_version',l.version,'new_version',(result->>'version')::integer,'change','corrected','affected_periods','[]'::jsonb),clock_timestamp());
 PERFORM bm.location_settings_context(sid,gid,loc,true);
 PERFORM bm.complete_operations_command(ctx.tenant_id,ctx.actor_id,'location.settings',command_key,result);
 RETURN result;
END $$;

CREATE OR REPLACE FUNCTION bm.operations_business_day_for_date(
  resolved_tenant_id uuid,
  requested_location_id uuid,
  requested_business_date date,
  persist_snapshot boolean
)
RETURNS TABLE (
  tenant_id uuid, id uuid, location_id uuid, business_date date,
  starts_at timestamptz, ends_at timestamptz, timezone_snapshot text,
  business_day_cutoff_snapshot time, currency_snapshot text,
  currency_precision_snapshot smallint, location_configuration_version integer,
  snapshot_version integer
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  location_row record;
  existing_day record;
  resolved_id uuid;
  resolved_start timestamptz;
  resolved_end timestamptz;
BEGIN
  -- Match dependent commands' existing location SHARE / settings UPDATE lock.
  BEGIN
    PERFORM 1 FROM bm.locations locked WHERE locked.tenant_id=resolved_tenant_id AND locked.id=requested_location_id FOR SHARE;
  EXCEPTION WHEN serialization_failure THEN
    RAISE EXCEPTION 'stale business calendar configuration' USING ERRCODE='BM422';
  END;
  RETURN QUERY
  SELECT day.tenant_id, day.id, day.location_id, day.business_date,
         day.starts_at, day.ends_at, day.timezone_snapshot,
         day.business_day_cutoff_snapshot, day.currency_snapshot,
         day.currency_precision_snapshot, day.location_configuration_version,
         day.snapshot_version
    FROM bm.business_days AS day
   WHERE day.tenant_id = resolved_tenant_id
     AND day.location_id = requested_location_id
     AND day.business_date = requested_business_date;
  IF FOUND THEN RETURN; END IF;

  SELECT location.timezone, location.business_day_cutoff, location.currency,
         location.currency_precision, location.version
    INTO location_row
    FROM bm.locations AS location
   WHERE location.tenant_id = resolved_tenant_id
     AND location.id = requested_location_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'location business calendar unavailable' USING ERRCODE = 'BM503';
  END IF;

  resolved_id := bm.operations_deterministic_uuid(
    'business-day', resolved_tenant_id::text || ':' || requested_location_id::text || ':' || requested_business_date::text
  );
  resolved_start := bm.operations_resolve_local(
    requested_business_date, location_row.business_day_cutoff, location_row.timezone
  );
  resolved_end := bm.operations_resolve_local(
    requested_business_date + 1, location_row.business_day_cutoff, location_row.timezone
  );

  IF persist_snapshot THEN
    IF EXISTS (
         SELECT 1 FROM bm.business_days AS adjacent
          WHERE adjacent.tenant_id = resolved_tenant_id
            AND adjacent.location_id = requested_location_id
            AND (
              (adjacent.business_date = requested_business_date - 1 AND
               adjacent.ends_at <> resolved_start) OR
              (adjacent.business_date = requested_business_date + 1 AND
               adjacent.starts_at <> resolved_end) OR
              (adjacent.business_date <> requested_business_date AND
               tstzrange(adjacent.starts_at, adjacent.ends_at, '[)') &&
               tstzrange(resolved_start, resolved_end, '[)'))
            )
       ) THEN
      RAISE EXCEPTION 'business calendar configuration conflicts with persisted history'
        USING ERRCODE = 'BM422';
    END IF;

    INSERT INTO bm.business_days
      (tenant_id, id, location_id, business_date, starts_at, ends_at,
       timezone_snapshot, business_day_cutoff_snapshot, currency_snapshot,
       currency_precision_snapshot, location_configuration_version)
    VALUES
      (resolved_tenant_id, resolved_id, requested_location_id, requested_business_date,
       resolved_start, resolved_end, location_row.timezone,
       location_row.business_day_cutoff, location_row.currency,
       location_row.currency_precision, location_row.version)
    ON CONFLICT DO NOTHING;

    SELECT day.* INTO existing_day
      FROM bm.business_days AS day
     WHERE day.tenant_id = resolved_tenant_id
       AND day.location_id = requested_location_id
       AND day.business_date = requested_business_date;
    IF NOT FOUND OR existing_day.id IS DISTINCT FROM resolved_id OR
       existing_day.starts_at IS DISTINCT FROM resolved_start OR
       existing_day.ends_at IS DISTINCT FROM resolved_end OR
       existing_day.timezone_snapshot IS DISTINCT FROM location_row.timezone OR
       existing_day.business_day_cutoff_snapshot IS DISTINCT FROM location_row.business_day_cutoff OR
       existing_day.currency_snapshot IS DISTINCT FROM location_row.currency OR
       existing_day.currency_precision_snapshot IS DISTINCT FROM location_row.currency_precision OR
       existing_day.location_configuration_version IS DISTINCT FROM location_row.version THEN
      RAISE EXCEPTION 'concurrent business calendar configuration conflict'
        USING ERRCODE = 'BM422';
    END IF;

    RETURN QUERY
    SELECT existing_day.tenant_id, existing_day.id, existing_day.location_id,
           existing_day.business_date, existing_day.starts_at, existing_day.ends_at,
           existing_day.timezone_snapshot, existing_day.business_day_cutoff_snapshot,
           existing_day.currency_snapshot, existing_day.currency_precision_snapshot,
           existing_day.location_configuration_version, existing_day.snapshot_version;
    RETURN;
  END IF;

  tenant_id := resolved_tenant_id;
  id := resolved_id;
  location_id := requested_location_id;
  business_date := requested_business_date;
  starts_at := resolved_start;
  ends_at := resolved_end;
  timezone_snapshot := location_row.timezone;
  business_day_cutoff_snapshot := location_row.business_day_cutoff;
  currency_snapshot := location_row.currency;
  currency_precision_snapshot := location_row.currency_precision;
  location_configuration_version := location_row.version;
  snapshot_version := 1;
  RETURN NEXT;
END
$$;

CREATE OR REPLACE FUNCTION bm.operations_business_day_for_instant(
  resolved_tenant_id uuid,
  requested_location_id uuid,
  requested_occurred_at timestamptz,
  persist_snapshot boolean
)
RETURNS TABLE (
  tenant_id uuid, id uuid, location_id uuid, business_date date,
  starts_at timestamptz, ends_at timestamptz, timezone_snapshot text,
  business_day_cutoff_snapshot time, currency_snapshot text,
  currency_precision_snapshot smallint, location_configuration_version integer,
  snapshot_version integer
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  location_row record;
  existing_day record;
  containing_count integer;
  local_date date;
  resolved_date date;
  resolved_id uuid;
  resolved_start timestamptz;
  resolved_end timestamptz;
BEGIN
  -- Match dependent commands' existing location SHARE / settings UPDATE lock.
  BEGIN
    PERFORM 1 FROM bm.locations locked WHERE locked.tenant_id=resolved_tenant_id AND locked.id=requested_location_id FOR SHARE;
  EXCEPTION WHEN serialization_failure THEN
    RAISE EXCEPTION 'stale business calendar configuration' USING ERRCODE='BM422';
  END;
  SELECT count(*)::integer
    INTO containing_count
    FROM bm.business_days AS day
   WHERE day.tenant_id = resolved_tenant_id
     AND day.location_id = requested_location_id
     AND day.starts_at <= requested_occurred_at
     AND requested_occurred_at < day.ends_at;
  IF containing_count > 1 THEN
    RAISE EXCEPTION 'persisted business calendar intervals overlap'
      USING ERRCODE = 'BM422';
  END IF;
  IF containing_count = 1 THEN
    RETURN QUERY
    SELECT day.tenant_id, day.id, day.location_id, day.business_date,
           day.starts_at, day.ends_at, day.timezone_snapshot,
           day.business_day_cutoff_snapshot, day.currency_snapshot,
           day.currency_precision_snapshot, day.location_configuration_version,
           day.snapshot_version
      FROM bm.business_days AS day
     WHERE day.tenant_id = resolved_tenant_id
       AND day.location_id = requested_location_id
       AND day.starts_at <= requested_occurred_at
       AND requested_occurred_at < day.ends_at;
    RETURN;
  END IF;

  SELECT location.timezone, location.business_day_cutoff, location.currency,
         location.currency_precision, location.version
    INTO location_row
    FROM bm.locations AS location
   WHERE location.tenant_id = resolved_tenant_id
     AND location.id = requested_location_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'location business calendar unavailable' USING ERRCODE = 'BM503';
  END IF;

  local_date := (requested_occurred_at AT TIME ZONE location_row.timezone)::date;
  resolved_date := local_date;
  resolved_start := bm.operations_resolve_local(
    resolved_date, location_row.business_day_cutoff, location_row.timezone
  );
  resolved_end := bm.operations_resolve_local(
    resolved_date + 1, location_row.business_day_cutoff, location_row.timezone
  );
  IF NOT (resolved_start <= requested_occurred_at AND requested_occurred_at < resolved_end) THEN
    resolved_date := local_date - 1;
    resolved_start := bm.operations_resolve_local(
      resolved_date, location_row.business_day_cutoff, location_row.timezone
    );
    resolved_end := bm.operations_resolve_local(
      resolved_date + 1, location_row.business_day_cutoff, location_row.timezone
    );
  END IF;
  IF NOT (resolved_start <= requested_occurred_at AND requested_occurred_at < resolved_end) THEN
    RAISE EXCEPTION 'occurrence is not contained by the current business calendar'
      USING ERRCODE = 'BM422';
  END IF;

  resolved_id := bm.operations_deterministic_uuid(
    'business-day', resolved_tenant_id::text || ':' || requested_location_id::text || ':' || resolved_date::text
  );

  SELECT day.* INTO existing_day
    FROM bm.business_days AS day
   WHERE day.tenant_id = resolved_tenant_id
     AND day.location_id = requested_location_id
     AND day.business_date = resolved_date;
  IF FOUND THEN
    IF existing_day.id IS NOT DISTINCT FROM resolved_id AND
       existing_day.starts_at IS NOT DISTINCT FROM resolved_start AND
       existing_day.ends_at IS NOT DISTINCT FROM resolved_end AND
       existing_day.timezone_snapshot IS NOT DISTINCT FROM location_row.timezone AND
       existing_day.business_day_cutoff_snapshot IS NOT DISTINCT FROM location_row.business_day_cutoff AND
       existing_day.currency_snapshot IS NOT DISTINCT FROM location_row.currency AND
       existing_day.currency_precision_snapshot IS NOT DISTINCT FROM location_row.currency_precision AND
       existing_day.location_configuration_version IS NOT DISTINCT FROM location_row.version AND
       existing_day.starts_at <= requested_occurred_at AND
       requested_occurred_at < existing_day.ends_at THEN
      RETURN QUERY
      SELECT existing_day.tenant_id, existing_day.id, existing_day.location_id,
             existing_day.business_date, existing_day.starts_at, existing_day.ends_at,
             existing_day.timezone_snapshot, existing_day.business_day_cutoff_snapshot,
             existing_day.currency_snapshot, existing_day.currency_precision_snapshot,
             existing_day.location_configuration_version, existing_day.snapshot_version;
      RETURN;
    END IF;
    RAISE EXCEPTION 'business calendar label conflicts with its persisted interval'
      USING ERRCODE = 'BM422';
  END IF;

  IF EXISTS (
       SELECT 1 FROM bm.business_days AS adjacent
        WHERE adjacent.tenant_id = resolved_tenant_id
          AND adjacent.location_id = requested_location_id
          AND (
            (adjacent.business_date = resolved_date - 1 AND
             adjacent.ends_at <> resolved_start) OR
            (adjacent.business_date = resolved_date + 1 AND
             adjacent.starts_at <> resolved_end) OR
            (adjacent.business_date <> resolved_date AND
             tstzrange(adjacent.starts_at, adjacent.ends_at, '[)') &&
             tstzrange(resolved_start, resolved_end, '[)'))
          )
     ) THEN
    RAISE EXCEPTION 'business calendar configuration conflicts with persisted history'
      USING ERRCODE = 'BM422';
  END IF;

  IF persist_snapshot THEN
    INSERT INTO bm.business_days
      (tenant_id, id, location_id, business_date, starts_at, ends_at,
       timezone_snapshot, business_day_cutoff_snapshot, currency_snapshot,
       currency_precision_snapshot, location_configuration_version)
    VALUES
      (resolved_tenant_id, resolved_id, requested_location_id, resolved_date,
       resolved_start, resolved_end, location_row.timezone,
       location_row.business_day_cutoff, location_row.currency,
       location_row.currency_precision, location_row.version)
    ON CONFLICT DO NOTHING;

    SELECT day.* INTO existing_day
      FROM bm.business_days AS day
     WHERE day.tenant_id = resolved_tenant_id
       AND day.location_id = requested_location_id
       AND day.business_date = resolved_date;
    IF NOT FOUND OR existing_day.id IS DISTINCT FROM resolved_id OR
       existing_day.starts_at IS DISTINCT FROM resolved_start OR
       existing_day.ends_at IS DISTINCT FROM resolved_end OR
       existing_day.timezone_snapshot IS DISTINCT FROM location_row.timezone OR
       existing_day.business_day_cutoff_snapshot IS DISTINCT FROM location_row.business_day_cutoff OR
       existing_day.currency_snapshot IS DISTINCT FROM location_row.currency OR
       existing_day.currency_precision_snapshot IS DISTINCT FROM location_row.currency_precision OR
       existing_day.location_configuration_version IS DISTINCT FROM location_row.version OR
       NOT (existing_day.starts_at <= requested_occurred_at AND
            requested_occurred_at < existing_day.ends_at) THEN
      RAISE EXCEPTION 'concurrent business calendar configuration conflict'
        USING ERRCODE = 'BM422';
    END IF;

    RETURN QUERY
    SELECT existing_day.tenant_id, existing_day.id, existing_day.location_id,
           existing_day.business_date, existing_day.starts_at, existing_day.ends_at,
           existing_day.timezone_snapshot, existing_day.business_day_cutoff_snapshot,
           existing_day.currency_snapshot, existing_day.currency_precision_snapshot,
           existing_day.location_configuration_version, existing_day.snapshot_version;
    RETURN;
  END IF;

  tenant_id := resolved_tenant_id;
  id := resolved_id;
  location_id := requested_location_id;
  business_date := resolved_date;
  starts_at := resolved_start;
  ends_at := resolved_end;
  timezone_snapshot := location_row.timezone;
  business_day_cutoff_snapshot := location_row.business_day_cutoff;
  currency_snapshot := location_row.currency;
  currency_precision_snapshot := location_row.currency_precision;
  location_configuration_version := location_row.version;
  snapshot_version := 1;
  RETURN NEXT;
END
$$;

CREATE OR REPLACE FUNCTION bm.create_schedule_version(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_location_id uuid,
  requested_label text,
  command_key text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  context record;
  command_state record;
  location_row bm.locations%ROWTYPE;
  settings_row bm.schedule_location_settings%ROWTYPE;
  based_on_published_schedule_version_id uuid;
  snapshot_id uuid := gen_random_uuid();
  schedule_id uuid := gen_random_uuid();
  result jsonb;
BEGIN
  SELECT * INTO context
    FROM bm.resolve_schedule_session(requested_session_id, requested_support_grant_id);
  IF NOT FOUND OR NOT bm.schedule_action_authorized(
    context.tenant_id, context.actor_id, context.membership_id,
    context.support_grant_id, requested_location_id, 'create', true
  ) THEN
    RAISE EXCEPTION 'schedule creation access denied' USING ERRCODE = '42501';
  END IF;
  IF requested_label IS NULL OR length(btrim(requested_label)) = 0 OR length(requested_label) > 200 THEN
    RAISE EXCEPTION 'invalid schedule label' USING ERRCODE = 'BM422';
  END IF;
  SELECT * INTO command_state FROM bm.reserve_schedule_command(
    context.tenant_id, context.actor_id, 'schedule.version.create', command_key,
    jsonb_build_object('locationId', requested_location_id, 'label', requested_label)
  );
  IF command_state.replayed THEN RETURN command_state.stored_response; END IF;

  SELECT * INTO location_row FROM bm.locations
   WHERE tenant_id = context.tenant_id AND id = requested_location_id FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'schedule location not found' USING ERRCODE = 'BM404'; END IF;

  SELECT * INTO settings_row FROM bm.schedule_location_settings
   WHERE tenant_id = context.tenant_id AND location_id = requested_location_id FOR UPDATE;
  IF NOT FOUND THEN
    INSERT INTO bm.schedule_location_settings
      (tenant_id, location_id, updated_by_actor_id)
    VALUES
      (context.tenant_id, requested_location_id, context.actor_id)
    RETURNING * INTO settings_row;
  END IF;

  SELECT id INTO based_on_published_schedule_version_id
    FROM bm.schedule_versions
   WHERE tenant_id = context.tenant_id
     AND location_id = requested_location_id
     AND status = 'published';

  INSERT INTO bm.schedule_configuration_snapshots (
    tenant_id, id, location_id, timezone, location_version, settings_version,
    grace_before_seconds, grace_after_seconds, created_by_actor_id
  ) VALUES (
    context.tenant_id, snapshot_id, requested_location_id, location_row.timezone,
    location_row.version, settings_row.version,
    settings_row.default_grace_before_seconds,
    settings_row.default_grace_after_seconds, context.actor_id
  );
  INSERT INTO bm.schedule_versions (
    tenant_id, id, location_id, configuration_snapshot_id,
    based_on_published_schedule_version_id, label, created_by_actor_id
  ) VALUES (
    context.tenant_id, schedule_id, requested_location_id, snapshot_id,
    based_on_published_schedule_version_id, btrim(requested_label), context.actor_id
  );
  INSERT INTO bm.audit_events
    (tenant_id, id, location_id, actor_id, action, record_type, record_id,
     record_version, details)
  VALUES
    (context.tenant_id, gen_random_uuid(), requested_location_id, context.actor_id,
     'schedule.version.created', 'schedule_version', schedule_id, 1,
     jsonb_build_object(
       'actor_kind', CASE WHEN context.support_grant_id IS NULL THEN 'user' ELSE 'support' END,
       'support_grant_id', context.support_grant_id,
       'configuration_snapshot_id', snapshot_id,
       'based_on_published_schedule_version_id', based_on_published_schedule_version_id
     ));

  result := jsonb_build_object(
    'scheduleVersionId', schedule_id, 'version', 1, 'status', 'draft',
    'configurationSnapshotId', snapshot_id, 'timezone', location_row.timezone,
    'graceBeforeSeconds', settings_row.default_grace_before_seconds,
    'graceAfterSeconds', settings_row.default_grace_after_seconds
  );
  PERFORM bm.complete_schedule_command(
    context.tenant_id, context.actor_id, 'schedule.version.create', command_key, result
  );
  RETURN result;
END
$$;


-- Inserts that establish a dependency hold the same location lock through commit.
-- Commands that derive calendars already lock before reading; the schedule
-- snapshot creator above now does so too. This also covers explicit coverage.
CREATE FUNCTION bm.lock_settings_dependency() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 PERFORM 1 FROM bm.locations WHERE tenant_id=NEW.tenant_id AND id=NEW.location_id FOR SHARE;
 IF TG_TABLE_NAME='schedule_configuration_snapshots' THEN
  IF NOT EXISTS(SELECT 1 FROM bm.locations l WHERE l.tenant_id=NEW.tenant_id AND l.id=NEW.location_id
      AND l.timezone=NEW.timezone AND l.version=NEW.location_version) THEN
   RAISE EXCEPTION 'Schedule configuration changed' USING ERRCODE='BM409';
  END IF;
 END IF;
 RETURN NEW;
END $$;
ALTER FUNCTION bm.lock_settings_dependency() OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.lock_settings_dependency() FROM PUBLIC,bm_app,bm_worker;
DO $dependencies$ DECLARE tab text; BEGIN
 FOREACH tab IN ARRAY ARRAY['schedule_configuration_snapshots','temporary_coverage_grants',
  'time_logs','unscheduled_work','employee_location_rates','employee_location_paydays',
  'payroll_advances','payout_revisions','pnc_candidates','pnc_windows'] LOOP
  EXECUTE format('CREATE TRIGGER settings_dependency_lock BEFORE INSERT ON bm.%I FOR EACH ROW EXECUTE FUNCTION bm.lock_settings_dependency()',tab);
 END LOOP;
END $dependencies$;

ALTER FUNCTION bm.location_settings_restrictions(uuid,uuid) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.location_settings_restrictions(uuid,uuid) FROM PUBLIC,bm_app,bm_worker;
-- Replaced capabilities retain their existing ownership and EXECUTE ACLs.
REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
