-- A normal approved membership addition can change the accountant portal's
-- canonical customer without modifying its already locked session/access rows.
-- A resource command stays bound to its original customer and actor after a
-- wait; it must refuse rather than apply that intent under a newly selected
-- context. Recheck before every return as well, including after row locks.
-- No signatures, permissions, counters, receipt intent or lock order change.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor,bm_bootstrap_owner;
DO $patch$
DECLARE spec text[]; original text; anchor text; refresh text; declaration text:='DECLARE a record;'; returns integer;
BEGIN
  FOREACH spec SLICE 1 IN ARRAY ARRAY[
    ARRAY['bm.customer_budget_reserve(uuid,text,numeric,text,uuid,integer,boolean)','loc','4','1'],
    ARRAY['bm.customer_api_budget_consume(uuid,uuid,boolean)','loc','2','1'],
    ARRAY['bm.customer_budget_finish(uuid,uuid,uuid,text,boolean)','NULL::uuid','3','1'],
    ARRAY['bm.customer_export_lease_acquire(uuid,text,integer,boolean)','NULL::uuid','5','1'],
    ARRAY['bm.customer_export_lease_release(uuid,uuid,uuid,boolean)','NULL::uuid','1','0'],
    ARRAY['bm.customer_export_lease_renew(uuid,uuid,uuid,integer,boolean)','NULL::uuid','1','1']
  ] LOOP
    original:=pg_get_functiondef(spec[1]::regprocedure);
    anchor:='PERFORM bm.customer_budget_context(sid,'||spec[2]||',as_accountant);';
    returns:=(length(original)-length(replace(original,'RETURN ','')))/length('RETURN ');
    IF (length(original)-length(replace(original,declaration,'')))/length(declaration)<>1
      OR (length(original)-length(replace(original,anchor,'')))/length(anchor)<>spec[4]::integer
      OR returns<>spec[3]::integer THEN
      RAISE EXCEPTION 'Unexpected resource command context definition: %',spec[1];
    END IF;
    refresh:='SELECT * INTO current_scope FROM bm.customer_budget_context(sid,'||spec[2]||',as_accountant);
  IF current_scope.tenant_id IS DISTINCT FROM a.tenant_id OR current_scope.actor_id IS DISTINCT FROM a.actor_id THEN
    RAISE EXCEPTION ''Customer resource context changed'' USING ERRCODE=''BM404'';
  END IF;
  ';
    original:=replace(original,declaration,declaration||' current_scope record;');
    original:=replace(original,anchor,refresh);
    EXECUTE replace(original,'RETURN ',refresh||'RETURN ');
  END LOOP;
END $patch$;
REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor,bm_bootstrap_owner;
