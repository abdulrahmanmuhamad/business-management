-- Financial PNC setup already holds the location row before a synchronous
-- cash notice. Notification workers must take the location FK lock before
-- their inbox advisory locks as well. Otherwise an inbox INSERT can wait for
-- that location while its financial writer waits for the same inbox.
-- Keep every recipient decision, source key, sequence and delivery unchanged.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;
DO $patch$
DECLARE signature regprocedure; original text;
  anchor text := E'BEGIN\n FOR m IN SELECT id FROM bm.tenant_memberships';
  replacement text := E'BEGIN\n -- Match financial writers: referenced location before recipient inbox locks.\n PERFORM l.id FROM bm.locations l WHERE l.tenant_id=tenant AND l.id=loc FOR KEY SHARE;\n FOR m IN SELECT id FROM bm.tenant_memberships';
BEGIN
  FOREACH signature IN ARRAY ARRAY[
    'bm.notification_fanout(uuid,uuid,text,uuid,text,text,uuid,jsonb)'::regprocedure,
    'bm.notification_fanout_except(uuid,uuid,text,uuid,text,text,uuid,jsonb,uuid)'::regprocedure
  ] LOOP
    original := pg_get_functiondef(signature);
    IF (length(original)-length(replace(original,anchor,'')))/length(anchor)<>1 THEN
      RAISE EXCEPTION 'Unexpected notification fanout lock definition: %',signature;
    END IF;
    EXECUTE replace(original,anchor,replacement);
  END LOOP;
END $patch$;
REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
