-- A coverage clock can overlap a published assignment. Manager creation normally
-- chooses published coverage first; closing that clock must retain its original
-- source instead. Both sources still pass the canonical subject/interval/current
-- authority checks. No application role can supply these internal source hints.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

DO $patch$
DECLARE body text; spec text[];
  specs text[][] := ARRAY[
    ARRAY['command_domain text)',
      'command_domain text, requested_coverage_basis text, requested_coverage_id uuid)'],
    ARRAY[E'BEGIN\n  IF requested_starts_at', $replacement$BEGIN
  IF (requested_coverage_basis IS NULL) <> (requested_coverage_id IS NULL) OR
     (requested_coverage_basis IS NOT NULL AND
       (requested_coverage_basis NOT IN ('published_assignment','temporary_assignment') OR
        requested_unscheduled_work_id IS NOT NULL)) THEN
    RAISE EXCEPTION 'invalid clock coverage source' USING ERRCODE='BM422';
  END IF;
  authorization_basis := requested_coverage_basis;
  schedule_authority_id := requested_coverage_id;
  IF requested_starts_at$replacement$],
    ARRAY[$anchor$    -- Preserve self-route policy, including replay.$anchor$, $replacement$    IF requested_coverage_basis IS NOT NULL AND context_original_author_kind='tenant_membership' AND
       context_original_author_id=employee_row.subject_membership_id THEN
      RAISE EXCEPTION 'clock closure requires a different author' USING ERRCODE='BM403';
    END IF;
    -- Preserve self-route policy, including replay.$replacement$],
    ARRAY[$anchor$      authorization_basis:=prior_log.authorization_basis;$anchor$, $replacement$      IF requested_coverage_basis IS NOT NULL AND
         (prior_log.authorization_basis IS DISTINCT FROM requested_coverage_basis OR
          prior_log.schedule_authority_id IS DISTINCT FROM requested_coverage_id) THEN
        RAISE EXCEPTION 'clock coverage source changed' USING ERRCODE='BM409';
      END IF;
      authorization_basis:=prior_log.authorization_basis;$replacement$]
  ];
BEGIN
  body := pg_get_functiondef('bm.create_time_log_common(uuid,uuid,uuid,text,text,uuid,uuid,uuid,uuid,uuid,timestamptz,timestamptz,smallint,jsonb,text,uuid,text,text)'::regprocedure);
  FOREACH spec SLICE 1 IN ARRAY specs LOOP
    IF (length(body)-length(replace(body,spec[1],'')))/length(spec[1]) <> 1 THEN
      RAISE EXCEPTION 'Unexpected create_time_log_common coverage anchor: %',spec[1];
    END IF;
    body := replace(body,spec[1],spec[2]);
  END LOOP;
  EXECUTE body;
END $patch$;

ALTER FUNCTION bm.create_time_log_common(uuid,uuid,uuid,text,text,uuid,uuid,uuid,uuid,uuid,timestamptz,timestamptz,smallint,jsonb,text,uuid,text,text,text,uuid)
  OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.create_time_log_common(uuid,uuid,uuid,text,text,uuid,uuid,uuid,uuid,uuid,timestamptz,timestamptz,smallint,jsonb,text,uuid,text,text,text,uuid)
  FROM PUBLIC,bm_app,bm_worker;

-- Retain every existing route's signature and source-selection behavior while
-- keeping one canonical implementation for financial history and recovery.
CREATE OR REPLACE FUNCTION bm.create_time_log_common(
  requested_session_id uuid, context_tenant_id uuid, context_actor_id uuid,
  context_actor_kind text, context_original_author_kind text, context_original_author_id uuid,
  context_support_grant_id uuid, requested_location_id uuid,
  requested_employee_location_id uuid, requested_shift_assignment_id uuid,
  requested_starts_at timestamptz, requested_ends_at timestamptz,
  requested_source_utc_offset_minutes smallint, requested_breaks jsonb,
  requested_notes text, requested_unscheduled_work_id uuid,
  command_key text, command_domain text
) RETURNS jsonb LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog
AS $$
  SELECT bm.create_time_log_common(requested_session_id,context_tenant_id,context_actor_id,
    context_actor_kind,context_original_author_kind,context_original_author_id,
    context_support_grant_id,requested_location_id,requested_employee_location_id,
    requested_shift_assignment_id,requested_starts_at,requested_ends_at,
    requested_source_utc_offset_minutes,requested_breaks,requested_notes,
    requested_unscheduled_work_id,command_key,command_domain,NULL::text,NULL::uuid)
$$;

DO $patch$
DECLARE body text;
  anchor text := $anchor$NULL, 'clockstop:' || c.id::text, 'timekeeping.time_log.create');$anchor$;
BEGIN
  body := pg_get_functiondef('bm.clock_close(bm.work_clocks,timestamptz,text,uuid,text)'::regprocedure);
  IF (length(body)-length(replace(body,anchor,'')))/length(anchor) <> 1 THEN
    RAISE EXCEPTION 'Unexpected clock_close original coverage anchor';
  END IF;
  EXECUTE replace(body,anchor,$replacement$NULL, 'clockstop:' || c.id::text, 'timekeeping.time_log.create',
    CASE WHEN c.kind='shift' THEN 'published_assignment' ELSE 'temporary_assignment' END, c.source_id);$replacement$);
END $patch$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
