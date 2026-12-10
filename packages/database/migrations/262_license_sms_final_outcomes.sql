-- Preserve documented provider-final uncertainty without claiming non-delivery
-- or retrying a text that may have reached its recipient.
ALTER TABLE bm.license_sms_deliveries DROP CONSTRAINT license_sms_deliveries_status_check;
ALTER TABLE bm.license_sms_deliveries ADD CONSTRAINT license_sms_deliveries_status_check
 CHECK(status IN('queued','attempted','accepted','unknown','suppressed','failed','sent','delivered','delivery_failed','delivery_unconfirmed'));
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;
DO $patch$
DECLARE original text; spec text[]; anchor text;
BEGIN
 FOREACH spec SLICE 1 IN ARRAY ARRAY[
  ARRAY['bm.license_sms_callback(uuid,text,uuid,timestamptz,text,text,uuid,text,text)',
   'IF delivery_status NOT IN(''sent'',''delivered'',''delivery_failed'')',
   'IF delivery_status NOT IN(''sent'',''delivered'',''delivery_failed'',''delivery_unconfirmed'')'],
  ARRAY['bm.license_sms_callback(uuid,text,uuid,timestamptz,text,text,uuid,text,text)',
   'status IN(''attempted'',''accepted'',''unknown'',''sent'',''delivered'',''delivery_failed'')',
   'status IN(''attempted'',''accepted'',''unknown'',''sent'',''delivered'',''delivery_failed'',''delivery_unconfirmed'')'],
  ARRAY['bm.license_sms_callback(uuid,text,uuid,timestamptz,text,text,uuid,text,text)',
   'IF d.status IN(''delivered'',''delivery_failed'')',
   'IF d.status IN(''delivered'',''delivery_failed'',''delivery_unconfirmed'')'],
  ARRAY['bm.license_sms_settle(uuid,uuid,text,uuid)',
   'WHEN status IN(''sent'',''delivered'',''delivery_failed'')',
   'WHEN status IN(''sent'',''delivered'',''delivery_failed'',''delivery_unconfirmed'')'],
  ARRAY['bm.license_sms_settle(uuid,uuid,text,uuid)',
   'status IN(''attempted'',''sent'',''delivered'',''delivery_failed'')',
   'status IN(''attempted'',''sent'',''delivered'',''delivery_failed'',''delivery_unconfirmed'')'],
  ARRAY['bm.license_sms_healthy()',
   'd.status IN(''failed'',''unknown'',''delivery_failed'')',
   'd.status IN(''failed'',''unknown'',''delivery_failed'',''delivery_unconfirmed'')']
 ] LOOP
  original:=pg_get_functiondef(spec[1]::regprocedure);anchor:=spec[2];
  IF (length(original)-length(replace(original,anchor,'')))/length(anchor)<>1 THEN RAISE EXCEPTION 'Unexpected SMS final-outcome definition'; END IF;
  EXECUTE replace(original,anchor,spec[3]);
 END LOOP;
END $patch$;
REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
