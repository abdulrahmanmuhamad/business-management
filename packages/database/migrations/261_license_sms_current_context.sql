-- LIC-08 independent review: preserve 260 and recheck the original authenticated
-- scope after blocking work. A waiting command must never adopt a new tenant.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;
CREATE FUNCTION bm.license_sms_assert_context(sid uuid,expected_tenant uuid,expected_actor uuid,expected_membership uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE fresh record;
BEGIN
 SELECT * INTO fresh FROM bm.license_sms_context(sid);
 IF fresh.tenant_id IS DISTINCT FROM expected_tenant OR fresh.actor_id IS DISTINCT FROM expected_actor
  OR fresh.membership_id IS DISTINCT FROM expected_membership THEN
  RAISE EXCEPTION 'SMS context changed' USING ERRCODE='BM404';
 END IF;
END $$;
ALTER FUNCTION bm.license_sms_assert_context(uuid,uuid,uuid,uuid) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.license_sms_assert_context(uuid,uuid,uuid,uuid) FROM PUBLIC,bm_app,bm_worker;

DO $patch$
DECLARE spec text[]; original text; anchor text; refresh text:='PERFORM bm.license_sms_assert_context(sid,c.tenant_id,c.actor_id,c.membership_id);'; returns integer;
BEGIN
 FOREACH spec SLICE 1 IN ARRAY ARRAY[
  ARRAY['bm.license_sms_request(uuid,text,uuid,text)','2'],
  ARRAY['bm.license_sms_confirm(uuid,uuid,text)','3'],
  ARRAY['bm.license_sms_disable(uuid)','1'],
  ARRAY['bm.license_sms_settings(uuid,uuid,uuid,integer,jsonb,integer)','1']
 ] LOOP
  original:=pg_get_functiondef(spec[1]::regprocedure);
  returns:=(length(original)-length(replace(original,'RETURN ','')))/length('RETURN ');
  IF returns<>spec[2]::integer THEN RAISE EXCEPTION 'Unexpected SMS command return definition'; END IF;
  IF spec[1] LIKE 'bm.license_sms_settings%' THEN
   anchor:=' SELECT * INTO c FROM bm.license_context(sid,loc);';
   IF (length(original)-length(replace(original,anchor,'')))/length(anchor)<>1 THEN RAISE EXCEPTION 'Unexpected SMS settings context'; END IF;
   original:=replace(original,anchor,' SELECT * INTO c FROM bm.license_sms_context(sid); PERFORM bm.license_context(sid,loc);');
   anchor:=' SELECT * INTO l FROM bm.location_licenses WHERE tenant_id=c.tenant_id AND id=lic FOR UPDATE;';
   IF (length(original)-length(replace(original,anchor,'')))/length(anchor)<>1 THEN RAISE EXCEPTION 'Unexpected SMS settings lock'; END IF;
   original:=replace(original,anchor,anchor||E'\n '||refresh||' PERFORM bm.license_get(sid,loc,lic);');
   -- Retained-source visibility is refreshed again after recipient/audit writes.
   original:=replace(original,'RETURN ',refresh||' PERFORM bm.license_get(sid,loc,lic); RETURN ');
  ELSE
   IF spec[1] LIKE 'bm.license_sms_disable%' THEN
    anchor:=' SELECT * INTO c FROM bm.license_sms_context(sid);';
    IF (length(original)-length(replace(original,anchor,'')))/length(anchor)<>1 THEN RAISE EXCEPTION 'Unexpected SMS contact context'; END IF;
    original:=replace(original,anchor,anchor||E'\n PERFORM membership_id FROM bm.license_sms_contacts WHERE tenant_id=c.tenant_id AND membership_id=c.membership_id FOR UPDATE; '||refresh);
   ELSE
    anchor:=' SELECT * INTO p FROM bm.license_sms_contacts WHERE tenant_id=c.tenant_id AND membership_id=c.membership_id FOR UPDATE;';
    IF (length(original)-length(replace(original,anchor,'')))/length(anchor)<>1 THEN RAISE EXCEPTION 'Unexpected SMS contact lock'; END IF;
    original:=replace(original,anchor,anchor||E'\n '||refresh);
    -- PERFORM refresh changes FOUND, so retain the contact lookup's absence explicitly.
    IF spec[1] LIKE 'bm.license_sms_confirm%' THEN
     anchor:='IF NOT FOUND OR p.challenge_id';
     IF (length(original)-length(replace(original,anchor,'')))/length(anchor)<>1 THEN RAISE EXCEPTION 'Unexpected SMS contact lookup'; END IF;
     original:=replace(original,anchor,'IF p.membership_id IS NULL OR p.challenge_id');
    END IF;
   END IF;
   original:=replace(original,'RETURN ',refresh||' RETURN ');
  END IF;
  EXECUTE original;
 END LOOP;
END $patch$;
REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
