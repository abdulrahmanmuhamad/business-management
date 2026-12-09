-- FX-06 actual save-loss regression: /me/advances accepted the notes field but
-- dropped it before the canonical writer. Preserve it in the immutable initial
-- revision and in the original command hash; never rewrite existing history.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE FUNCTION bm.request_own_advance(
  requested_session_id uuid,
  requested_employee_location_id uuid,
  requested_amount_minor_units text,
  requested_currency text,
  requested_date date,
  command_key text,
  requested_notes text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  context record; assignment_row record; replay record; advance_id uuid := gen_random_uuid();
  revision_id uuid := gen_random_uuid(); amount_value bigint := requested_amount_minor_units::bigint;
  command_payload jsonb; request_notes text := NULLIF(requested_notes,'');
BEGIN
  IF (requested_notes IS NOT NULL AND char_length(requested_notes)>4000) OR amount_value <= 0 OR requested_currency !~ '^[A-Z]{3}$' THEN RAISE EXCEPTION 'invalid advance request' USING ERRCODE='BM422'; END IF;
  SELECT * INTO context FROM bm.payroll_context(requested_session_id, NULL);
  PERFORM set_config('app.tenant_id', context.tenant_id::text, true);
  SELECT assignment.*, location.currency
    INTO assignment_row
    FROM bm.employee_location_assignments AS assignment
    JOIN bm.locations AS location ON location.tenant_id=assignment.tenant_id AND location.id=assignment.location_id
   WHERE assignment.tenant_id=context.tenant_id
     AND assignment.id=requested_employee_location_id
     AND assignment.employee_membership_id=context.membership_id
     AND assignment.status='active'
   FOR SHARE;
  IF NOT FOUND OR assignment_row.currency <> requested_currency THEN
    RAISE EXCEPTION 'advance request not authorized' USING ERRCODE='BM403';
  END IF;
  command_payload := jsonb_build_object('employee_location_id',requested_employee_location_id,
    'amount_minor_units',requested_amount_minor_units,'currency',requested_currency,'requested_date',requested_date);
  -- Keep the legacy no-note payload byte-for-byte equivalent for old receipts.
  IF request_notes IS NOT NULL THEN command_payload := command_payload || jsonb_build_object('notes',request_notes); END IF;
  SELECT * INTO replay FROM bm.reserve_operations_command(context.tenant_id, context.actor_id,
    'payroll.advance.request', command_key, command_payload);
  IF replay.replayed THEN
    RETURN bm.payroll_project_advance(context.tenant_id, (replay.stored_response->>'advanceId')::uuid);
  END IF;
  INSERT INTO bm.payroll_advances
    (tenant_id,id,location_id,employee_location_assignment_id,subject_membership_id,source,state,
     requested_amount_minor_units,currency,requested_date,requested_by_actor_id,version,created_at,updated_at)
  VALUES
    (context.tenant_id,advance_id,assignment_row.location_id,assignment_row.id,assignment_row.employee_membership_id,
     'employee_request','requested',amount_value,requested_currency,requested_date,context.actor_id,1,
     transaction_timestamp(),transaction_timestamp());
  INSERT INTO bm.payroll_advance_revisions
    (tenant_id,id,advance_id,version,actor_user_id,actor_kind,action,reason,saved_at)
  VALUES (context.tenant_id,revision_id,advance_id,1,context.actor_id,'user','requested',request_notes,transaction_timestamp());
  INSERT INTO bm.audit_events (tenant_id,id,location_id,actor_id,actor_kind,action,record_type,record_id,record_version,details)
  VALUES (context.tenant_id,gen_random_uuid(),assignment_row.location_id,context.actor_id,'user',
    'payroll.advance.requested','payroll_advance',advance_id,1,
    jsonb_build_object('advance_id',advance_id,'employee_location_id',assignment_row.id));
  INSERT INTO bm.outbox_events
    (tenant_id,id,location_id,aggregate_type,aggregate_id,aggregate_version,event_type,schema_version,actor,causation_id,payload,occurred_at)
  VALUES (context.tenant_id,gen_random_uuid(),assignment_row.location_id,'payroll_advance',advance_id,1,
    'advance.changed.v1',1,jsonb_build_object('id',context.actor_id,'kind','user'),revision_id,
    jsonb_build_object('advance_id',advance_id,'change','requested'),transaction_timestamp());
  PERFORM bm.complete_operations_command(context.tenant_id, context.actor_id, 'payroll.advance.request', command_key,
    jsonb_build_object('advanceId', advance_id));
  RETURN bm.payroll_project_advance(context.tenant_id, advance_id);
END
$$;

ALTER FUNCTION bm.request_own_advance(uuid,uuid,text,text,date,text,text) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.request_own_advance(uuid,uuid,text,text,date,text,text) FROM PUBLIC,bm_worker,bm_bootstrap_executor;
GRANT EXECUTE ON FUNCTION bm.request_own_advance(uuid,uuid,text,text,date,text,text) TO bm_app;

-- Old applications/no-note commands keep their exact original receipt path.
CREATE OR REPLACE FUNCTION bm.request_own_advance(requested_session_id uuid,requested_employee_location_id uuid,
  requested_amount_minor_units text,requested_currency text,requested_date date,command_key text) RETURNS jsonb
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $function$
  SELECT bm.request_own_advance(requested_session_id,requested_employee_location_id,requested_amount_minor_units,
    requested_currency,requested_date,command_key,NULL::text)
$function$;

DO $projection$ DECLARE original text; BEGIN
  original:=pg_get_functiondef('bm.payroll_project_advance(uuid,uuid)'::regprocedure);
  IF position('''notes'', NULL' IN original)=0 THEN
    RAISE EXCEPTION 'Unexpected payroll advance projection'; END IF;
  EXECUTE replace(original,'''notes'', NULL',
    '''notes'', (SELECT v.reason FROM bm.payroll_advance_revisions v WHERE v.tenant_id=context_tenant_id AND v.advance_id=requested_advance_id AND v.version=1)');
END $projection$;
REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
