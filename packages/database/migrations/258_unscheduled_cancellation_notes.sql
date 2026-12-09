-- Cancellation already hashes the submitted note as original command intent.
-- Retain that note separately from the original work reason in the immutable
-- cancellation revision. Existing revisions stay NULL; no historical backfill.
ALTER TABLE bm.unscheduled_work_revisions ADD COLUMN cancellation_notes text
  CHECK(cancellation_notes IS NULL OR char_length(cancellation_notes)<=4000);
UPDATE bm.customer_export_registry SET columns=array_append(columns,'cancellation_notes')
 WHERE schema_name='bm' AND table_name='unscheduled_work_revisions';

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;
DO $patch$
DECLARE original text; anchor text; replacement text;
BEGIN
  original:=pg_get_functiondef('bm.cancel_unscheduled_work(uuid,uuid,uuid,integer,text,text)'::regprocedure);
  anchor:=E'BEGIN\n  IF expected_version IS NULL';
  replacement:=E'BEGIN\n  IF requested_notes IS NOT NULL AND char_length(requested_notes)>4000 THEN\n    RAISE EXCEPTION ''cancellation notes exceed 4000 characters'' USING ERRCODE=''BM422''; END IF;\n  IF expected_version IS NULL';
  IF (length(original)-length(replace(original,anchor,'')))/length(anchor)<>1 THEN
    RAISE EXCEPTION 'Unexpected cancellation validation definition'; END IF;
  original:=replace(original,anchor,replacement);
  -- Serialize the original receipt lookup before waiting on a mutable joined
  -- head. Equal-key concurrent retries must resolve the accepted intent first.
  anchor:='  SELECT command_record.request_hash AS prior_hash, command_record.response';
  replacement:=E'  PERFORM pg_advisory_xact_lock(hashtextextended(context.tenant_id::text||'':''||context.actor_id::text||'':timekeeping.unscheduled.cancel:''||command_key,25801));\n  SELECT command_record.request_hash AS prior_hash, command_record.response';
  IF (length(original)-length(replace(original,anchor,'')))/length(anchor)<>1 THEN
    RAISE EXCEPTION 'Unexpected cancellation receipt definition'; END IF;
  original:=replace(original,anchor,replacement);
  anchor:='monday_week,reason,state,change,command_id)';
  replacement:='monday_week,reason,state,change,command_id,cancellation_notes)';
  IF (length(original)-length(replace(original,anchor,'')))/length(anchor)<>1 THEN
    RAISE EXCEPTION 'Unexpected cancellation revision columns'; END IF;
  original:=replace(original,anchor,replacement);
  anchor:='current_row.reason,''cancelled'',''cancelled'',command_id);';
  replacement:='current_row.reason,''cancelled'',''cancelled'',command_id,NULLIF(requested_notes,''''));';
  IF (length(original)-length(replace(original,anchor,'')))/length(anchor)<>1 THEN
    RAISE EXCEPTION 'Unexpected cancellation revision values'; END IF;
  EXECUTE replace(original,anchor,replacement);

  original:=pg_get_functiondef('bm.project_unscheduled_work(uuid,uuid,uuid)'::regprocedure);
  anchor:='''reason'', row_data.reason,';
  replacement:=E'''reason'', row_data.reason,\n    ''cancellation_notes'', row_data.cancellation_notes,';
  IF (length(original)-length(replace(original,anchor,'')))/length(anchor)<>1 THEN
    RAISE EXCEPTION 'Unexpected unscheduled work projection'; END IF;
  EXECUTE replace(original,anchor,replacement);
END $patch$;
REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
