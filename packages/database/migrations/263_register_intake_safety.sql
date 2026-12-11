-- POS-07.SAFE: additive opt-in intake guard. Existing001-262 and legacy receive body remain unchanged.
-- Configuration is administrator-owned, empty/off by default. No scheduled jobs or financial backfill starts here.
SET LOCAL lock_timeout = '2s';
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;
-- Nullable metadata adds no backfill or row rewrite; legacy command receipts remain intact.
ALTER TABLE bm.register_documents ADD COLUMN strict_v1_facts_hash text CHECK(strict_v1_facts_hash IS NULL OR strict_v1_facts_hash ~ '^[a-f0-9]{64}$');

CREATE TABLE bm.register_intake_control (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  enabled boolean NOT NULL DEFAULT false
);
INSERT INTO bm.register_intake_control(singleton,enabled) VALUES(true,false);
CREATE TABLE bm.register_intake_allowlist (
  tenant_id uuid NOT NULL,
  connection_id uuid NOT NULL,
  enabled boolean NOT NULL DEFAULT false,
  approval_reference text NOT NULL CHECK (char_length(approval_reference) BETWEEN 1 AND 200),
  PRIMARY KEY(tenant_id,connection_id),
  FOREIGN KEY(tenant_id,connection_id) REFERENCES bm.register_connections(tenant_id,id) ON DELETE RESTRICT
);
CREATE TABLE bm.register_intake_exceptions (
  tenant_id uuid NOT NULL,
  connection_id uuid NOT NULL,
  doc_key_hash text NOT NULL CHECK(doc_key_hash ~ '^[a-f0-9]{64}$'),
  content_hash text NOT NULL CHECK(content_hash ~ '^[a-f0-9]{64}$'),
  reason text NOT NULL CHECK(reason IN('validation_profile_required','profile_disabled','unknown_profile','parser_problem',
    'invalid_document','invalid_transaction','source_correction_conflict','duplicate_source_in_document','document_interpretation_conflict')),
  first_device_id uuid NOT NULL,
  last_device_id uuid NOT NULL,
  source_key_hash text CHECK(source_key_hash IS NULL OR source_key_hash ~ '^[a-f0-9]{64}$'),
  first_seen_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  last_seen_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  attempts integer NOT NULL DEFAULT 1 CHECK(attempts BETWEEN 1 AND 2147483647),
  PRIMARY KEY(tenant_id,connection_id,doc_key_hash,content_hash,reason),
  FOREIGN KEY(tenant_id,connection_id) REFERENCES bm.register_connections(tenant_id,id) ON DELETE RESTRICT,
  FOREIGN KEY(tenant_id,first_device_id) REFERENCES bm.register_devices(tenant_id,id) ON DELETE RESTRICT,
  FOREIGN KEY(tenant_id,last_device_id) REFERENCES bm.register_devices(tenant_id,id) ON DELETE RESTRICT
);

DO $policies$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['register_intake_control','register_intake_allowlist','register_intake_exceptions'] LOOP
    EXECUTE format('ALTER TABLE bm.%I ENABLE ROW LEVEL SECURITY',t);
    EXECUTE format('ALTER TABLE bm.%I FORCE ROW LEVEL SECURITY',t);
    EXECUTE format('CREATE POLICY executor_read ON bm.%I FOR SELECT TO bm_queue_executor USING(true)',t);
    EXECUTE format('CREATE POLICY migration_administration ON bm.%I TO %I USING(true) WITH CHECK(true)',t,current_user);
    EXECUTE format('REVOKE ALL ON bm.%I FROM PUBLIC,bm_app,bm_worker,bm_queue_executor',t);
  END LOOP;
END $policies$;
CREATE POLICY executor_insert ON bm.register_intake_exceptions FOR INSERT TO bm_queue_executor WITH CHECK(true);
CREATE POLICY executor_update ON bm.register_intake_exceptions FOR UPDATE TO bm_queue_executor USING(true) WITH CHECK(true);
GRANT SELECT ON bm.register_intake_control,bm.register_intake_allowlist TO bm_queue_executor;
GRANT SELECT,INSERT,UPDATE ON bm.register_intake_exceptions TO bm_queue_executor;

-- Even insertion into an absent allowlist key serializes with in-flight off-mode calls.
-- Shared/exclusive transaction advisory locks fence ALL configuration changes without granting configuration UPDATE
-- to the executor. Statement triggers take the exclusive fence BEFORE any configuration row lock.
CREATE FUNCTION bm.register_intake_configuration_fence() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $function$
BEGIN
  PERFORM pg_advisory_xact_lock(263,1);
  RETURN NULL;
END $function$;
REVOKE ALL ON FUNCTION bm.register_intake_configuration_fence() FROM PUBLIC,bm_app,bm_worker,bm_queue_executor;
CREATE TRIGGER register_intake_configuration_fence BEFORE INSERT OR UPDATE OR DELETE ON bm.register_intake_allowlist
  FOR EACH STATEMENT EXECUTE FUNCTION bm.register_intake_configuration_fence();
CREATE TRIGGER register_intake_control_fence BEFORE INSERT OR UPDATE OR DELETE ON bm.register_intake_control
  FOR EACH STATEMENT EXECUTE FUNCTION bm.register_intake_configuration_fence();

-- A source that entered strict validation can never silently return to a legacy parser after a kill or disable.
-- Disabling holds captures; deleting/retargeting/truncating the designation is not a downgrade mechanism.
CREATE FUNCTION bm.register_intake_designation_immutable() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $function$
BEGIN
  IF TG_OP IN('DELETE','TRUNCATE') THEN
    RAISE EXCEPTION 'Strict source designation is retained' USING ERRCODE='BM409',CONSTRAINT='register_intake_designation';
  END IF;
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.connection_id IS DISTINCT FROM OLD.connection_id THEN
    RAISE EXCEPTION 'Strict source designation is retained' USING ERRCODE='BM409',CONSTRAINT='register_intake_designation';
  END IF;
  RETURN NEW;
END $function$;
REVOKE ALL ON FUNCTION bm.register_intake_designation_immutable() FROM PUBLIC,bm_app,bm_worker,bm_queue_executor;
CREATE TRIGGER register_intake_designation_immutable BEFORE UPDATE OR DELETE ON bm.register_intake_allowlist
  FOR EACH ROW EXECUTE FUNCTION bm.register_intake_designation_immutable();
CREATE TRIGGER register_intake_designation_no_truncate BEFORE TRUNCATE ON bm.register_intake_allowlist
  FOR EACH STATEMENT EXECUTE FUNCTION bm.register_intake_designation_immutable();

-- Lock order is shared configuration fence -> connection (NO KEY UPDATE) -> device.
-- NO KEY UPDATE permits FK KEY SHARE used by existing device-removal activity, avoiding a connection/device cycle.
CREATE FUNCTION bm.register_intake_context(token text)
RETURNS TABLE(tenant_id uuid,connection_id uuid,device_id uuid,location_id uuid,state text,strict_required boolean,strict_enabled boolean)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $function$
DECLARE initial bm.register_devices%ROWTYPE; v bm.register_devices%ROWTYPE; c bm.register_connections%ROWTYPE;
  global_enabled boolean; allowed boolean; designated boolean;
BEGIN
  SELECT * INTO initial FROM bm.register_devices d WHERE d.token_hash=token;
  IF NOT FOUND OR initial.revoked_at IS NOT NULL THEN
    RAISE EXCEPTION 'Device not recognized' USING ERRCODE='BM404',CONSTRAINT='register_device';
  END IF;
  PERFORM pg_advisory_xact_lock_shared(263,1);
  SELECT g.enabled INTO global_enabled FROM bm.register_intake_control g WHERE g.singleton;
  SELECT a.enabled INTO allowed FROM bm.register_intake_allowlist a
    WHERE a.tenant_id=initial.tenant_id AND a.connection_id=initial.connection_id;
  designated:=FOUND;
  SELECT * INTO c FROM bm.register_connections r
    WHERE r.tenant_id=initial.tenant_id AND r.id=initial.connection_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Device not recognized' USING ERRCODE='BM404',CONSTRAINT='register_device'; END IF;
  SELECT * INTO v FROM bm.register_devices d WHERE d.tenant_id=initial.tenant_id AND d.id=initial.id FOR UPDATE;
  IF NOT FOUND OR v.revoked_at IS NOT NULL OR v.token_hash IS DISTINCT FROM token OR v.connection_id<>c.id THEN
    RAISE EXCEPTION 'Device not recognized' USING ERRCODE='BM404',CONSTRAINT='register_device';
  END IF;
  PERFORM set_config('app.tenant_id',v.tenant_id::text,true);
  RETURN QUERY SELECT v.tenant_id,c.id,v.id,c.location_id,c.state,designated,COALESCE(global_enabled,false) AND COALESCE(allowed,false);
END $function$;

CREATE FUNCTION bm.register_intake_policy(token text) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $function$
DECLARE c record;
BEGIN
  SELECT * INTO c FROM bm.register_intake_context(token);
  RETURN c.strict_required;
END $function$;

CREATE FUNCTION bm.register_intake_exception(t uuid,conn uuid,device uuid,doc jsonb,why text,source_key text)
RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $function$
DECLARE key_hash text; body_hash text; source_hash text; inserted boolean;
BEGIN
  key_hash:=encode(sha256(convert_to(COALESCE(doc->>'key',''),'UTF8')),'hex');
  body_hash:=CASE WHEN COALESCE(doc->>'hash','') ~ '^[a-f0-9]{64}$' THEN doc->>'hash'
    ELSE encode(sha256(convert_to(COALESCE(doc::text,'null'),'UTF8')),'hex') END;
  source_hash:=CASE WHEN source_key IS NULL THEN NULL ELSE encode(sha256(convert_to(source_key,'UTF8')),'hex') END;
  INSERT INTO bm.register_intake_exceptions(tenant_id,connection_id,doc_key_hash,content_hash,reason,first_device_id,last_device_id,source_key_hash)
    VALUES(t,conn,key_hash,body_hash,why,device,device,source_hash)
    ON CONFLICT DO NOTHING;
  inserted:=FOUND;
  IF inserted THEN
    INSERT INTO bm.register_activity(tenant_id,connection_id,device_id,kind,detail)
      VALUES(t,conn,device,'unreadable',format('Register intake needs attention (%s).',why));
  ELSE
    UPDATE bm.register_intake_exceptions e SET last_seen_at=clock_timestamp(),last_device_id=device,
      attempts=CASE WHEN e.attempts<2147483647 THEN e.attempts+1 ELSE e.attempts END
      WHERE e.tenant_id=t AND e.connection_id=conn AND e.doc_key_hash=key_hash AND e.content_hash=body_hash AND e.reason=why;
  END IF;
END $function$;

-- Preserve original source body/ACL ownership for gated-off old callers, but forbid direct runtime bypass.
ALTER FUNCTION bm.register_receive(text,jsonb) RENAME TO register_receive_legacy_262;
REVOKE ALL ON FUNCTION bm.register_receive_legacy_262(text,jsonb) FROM PUBLIC,bm_app,bm_worker;

CREATE FUNCTION bm.register_receive(token text,docs jsonb)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $function$
DECLARE c record; l bm.locations%ROWTYPE; doc jsonb; tx jsonb; line jsonb; tender jsonb; previous bm.register_transactions%ROWTYPE;
  prior_document bm.register_documents%ROWTYPE; document_known boolean; facts_hash text;
  local_at timestamp; effective_at timestamptz; business_day date; reason text; conflict_source text;
  accepted jsonb:='[]'::jsonb; added integer:=0; duplicates integer:=0; doc_added integer; profile text;
BEGIN
  SELECT * INTO c FROM bm.register_intake_context(token);
  -- Do not strengthen or reinterpret legacy validation for an untagged off-mode request.
  IF NOT c.strict_required AND jsonb_typeof(docs) IS DISTINCT FROM 'array' THEN
    RETURN bm.register_receive_legacy_262(token,docs);
  END IF;
  IF NOT c.strict_required AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(docs) d WHERE d ? 'validation_profile') THEN
    RETURN bm.register_receive_legacy_262(token,docs);
  END IF;
  IF jsonb_typeof(docs) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'Too many files' USING ERRCODE='BM422',CONSTRAINT='register_documents';
  END IF;
  IF jsonb_array_length(docs)>50 OR octet_length(docs::text)>8000000 THEN
    RAISE EXCEPTION 'Too many files' USING ERRCODE='BM422',CONSTRAINT='register_documents';
  END IF;
  IF c.state<>'on' THEN RETURN jsonb_build_object('state',c.state,'accepted',accepted,'added',0,'duplicates',0); END IF;
  SELECT * INTO l FROM bm.locations loc WHERE loc.tenant_id=c.tenant_id AND loc.id=c.location_id;
  UPDATE bm.register_devices d SET last_seen_at=clock_timestamp() WHERE d.tenant_id=c.tenant_id AND d.id=c.device_id;
  FOR doc IN SELECT value FROM jsonb_array_elements(docs) LOOP
    reason:=NULL; conflict_source:=NULL; doc_added:=0; profile:=doc->>'validation_profile';
    IF NOT c.strict_required AND NOT(doc ? 'validation_profile') THEN
      -- Mixed old/new requests preserve old processing only for untagged documents while off.
      tx:=bm.register_receive_legacy_262(token,jsonb_build_array(doc));
      accepted:=accepted || (tx->'accepted'); added:=added+(tx->>'added')::integer; duplicates:=duplicates+(tx->>'duplicates')::integer;
      CONTINUE;
    END IF;
    IF profile IS NULL THEN reason:='validation_profile_required';
    ELSIF profile<>'strict-v1' THEN reason:='unknown_profile';
    ELSIF NOT c.strict_enabled THEN reason:='profile_disabled';
    ELSIF jsonb_typeof(doc) IS DISTINCT FROM 'object' OR
      (SELECT count(*) FROM jsonb_object_keys(doc))<>5 OR NOT(doc ?& ARRAY['key','hash','problem','transactions','validation_profile']) OR
      jsonb_typeof(doc->'key') IS DISTINCT FROM 'string' OR char_length(doc->>'key') NOT BETWEEN 1 AND 300 OR
      jsonb_typeof(doc->'hash') IS DISTINCT FROM 'string' OR (doc->>'hash') !~ '^[a-f0-9]{64}$' OR
      jsonb_typeof(doc->'transactions') IS DISTINCT FROM 'array' THEN reason:='invalid_document';
    ELSIF doc->'problem' IS DISTINCT FROM 'null'::jsonb THEN reason:='parser_problem';
    ELSIF jsonb_array_length(doc->'transactions')>5000 THEN reason:='invalid_document';
    END IF;
    IF reason IS NOT NULL THEN
      PERFORM bm.register_intake_exception(c.tenant_id,c.connection_id,c.device_id,doc,reason,NULL); CONTINUE;
    END IF;
    BEGIN
      -- All of this subtransaction rolls back if any transaction in the document is unreadable or conflicts.
      facts_hash:=encode(sha256(convert_to((doc->'transactions')::text,'UTF8')),'hex');
      SELECT * INTO prior_document FROM bm.register_documents d WHERE d.tenant_id=c.tenant_id AND d.connection_id=c.connection_id
        AND d.doc_key=doc->>'key' AND d.content_hash=doc->>'hash';
      document_known:=FOUND;
      IF document_known AND (prior_document.transactions<>jsonb_array_length(doc->'transactions') OR
        (prior_document.strict_v1_facts_hash IS NOT NULL AND prior_document.strict_v1_facts_hash<>facts_hash)) THEN
        RAISE EXCEPTION 'Document interpretation requires review' USING ERRCODE='BM422',CONSTRAINT='document_interpretation_conflict';
      END IF;
      IF (SELECT count(*)<>count(DISTINCT e->>'source_key') FROM jsonb_array_elements(doc->'transactions') e) THEN
        RAISE EXCEPTION 'Invalid register document' USING ERRCODE='BM422',CONSTRAINT='duplicate_source_in_document';
      END IF;
      FOR tx IN SELECT value FROM jsonb_array_elements(doc->'transactions') LOOP
        IF jsonb_typeof(tx) IS DISTINCT FROM 'object' OR
          (SELECT count(*) FROM jsonb_object_keys(tx))<>9 OR NOT(tx ?& ARRAY['source_key','occurred_local','kind','register_id','cashier_id','total_minor','tax_minor','lines','tenders']) OR
          jsonb_typeof(tx->'source_key') IS DISTINCT FROM 'string' OR char_length(tx->>'source_key') NOT BETWEEN 1 AND 200 OR
          jsonb_typeof(tx->'occurred_local') IS DISTINCT FROM 'string' OR (tx->>'occurred_local') !~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$' OR
          COALESCE(tx->>'kind','') NOT IN('sale','refund','void','no_sale','pay_in','pay_out','safe_drop') OR
          jsonb_typeof(tx->'register_id') NOT IN('string','null') OR jsonb_typeof(tx->'cashier_id') NOT IN('string','null') OR
          (tx->>'register_id' IS NOT NULL AND char_length(tx->>'register_id') NOT BETWEEN 1 AND 20) OR
          (tx->>'cashier_id' IS NOT NULL AND char_length(tx->>'cashier_id') NOT BETWEEN 1 AND 40) OR
          jsonb_typeof(tx->'total_minor') IS DISTINCT FROM 'number' OR (tx->>'total_minor') !~ '^-?(0|[1-9]\d{0,11})$' OR
          jsonb_typeof(tx->'tax_minor') IS DISTINCT FROM 'number' OR (tx->>'tax_minor') !~ '^-?(0|[1-9]\d{0,11})$' OR
          jsonb_typeof(tx->'lines') IS DISTINCT FROM 'array' OR jsonb_typeof(tx->'tenders') IS DISTINCT FROM 'array' THEN
          RAISE EXCEPTION 'Invalid register transaction' USING ERRCODE='BM422',CONSTRAINT='invalid_transaction';
        END IF;
        IF abs((tx->>'total_minor')::bigint)>100000000000 OR abs((tx->>'tax_minor')::bigint)>100000000000 OR
          jsonb_array_length(tx->'lines')>300 OR octet_length((tx->'lines')::text)>65536 OR
          jsonb_array_length(tx->'tenders')>30 OR octet_length((tx->'tenders')::text)>8192 THEN
          RAISE EXCEPTION 'Invalid register transaction' USING ERRCODE='BM422',CONSTRAINT='invalid_transaction';
        END IF;
        FOR line IN SELECT value FROM jsonb_array_elements(tx->'lines') LOOP
          IF jsonb_typeof(line) IS DISTINCT FROM 'object' OR NOT(line ?& ARRAY['type','qty','amount_minor']) OR
            EXISTS(SELECT 1 FROM jsonb_object_keys(line) k WHERE k<>ALL(ARRAY['type','qty','amount_minor','voided','description','code','department','grade','pump'])) OR
            COALESCE(line->>'type','') NOT IN('item','fuel','department') OR
            jsonb_typeof(line->'qty') IS DISTINCT FROM 'string' OR (line->>'qty') !~ '^-?\d{1,7}(\.\d{1,8})?$' OR
            jsonb_typeof(line->'amount_minor') IS DISTINCT FROM 'number' OR (line->>'amount_minor') !~ '^-?(0|[1-9]\d{0,11})$' OR
            (line ? 'voided' AND line->'voided' IS DISTINCT FROM 'true'::jsonb) OR
            EXISTS(SELECT 1 FROM jsonb_each(line) kv WHERE kv.key IN('description','code','department','grade','pump')
              AND (jsonb_typeof(kv.value)<>'string' OR char_length(kv.value#>>'{}') NOT BETWEEN 1 AND 200)) THEN
            RAISE EXCEPTION 'Invalid register transaction' USING ERRCODE='BM422',CONSTRAINT='invalid_transaction';
          END IF;
          IF abs((line->>'amount_minor')::bigint)>100000000000 THEN
            RAISE EXCEPTION 'Invalid register transaction' USING ERRCODE='BM422',CONSTRAINT='invalid_transaction';
          END IF;
        END LOOP;
        FOR tender IN SELECT value FROM jsonb_array_elements(tx->'tenders') LOOP
          IF jsonb_typeof(tender) IS DISTINCT FROM 'object' OR NOT(tender ?& ARRAY['type','amount_minor']) OR
            EXISTS(SELECT 1 FROM jsonb_object_keys(tender) k WHERE k<>ALL(ARRAY['type','amount_minor','change'])) OR
            COALESCE(tender->>'type','') NOT IN('cash','credit','debit','ebt','check','gift','fleet','mobile','coupon','other') OR
            jsonb_typeof(tender->'amount_minor') IS DISTINCT FROM 'number' OR (tender->>'amount_minor') !~ '^-?(0|[1-9]\d{0,11})$' OR
            (tender ? 'change' AND tender->'change' IS DISTINCT FROM 'true'::jsonb) THEN
            RAISE EXCEPTION 'Invalid register transaction' USING ERRCODE='BM422',CONSTRAINT='invalid_transaction';
          END IF;
          IF abs((tender->>'amount_minor')::bigint)>100000000000 THEN
            RAISE EXCEPTION 'Invalid register transaction' USING ERRCODE='BM422',CONSTRAINT='invalid_transaction';
          END IF;
        END LOOP;
        local_at:=(tx->>'occurred_local')::timestamp;
        IF to_char(local_at,'YYYY-MM-DD"T"HH24:MI:SS')<>tx->>'occurred_local' THEN
          RAISE EXCEPTION 'Invalid register transaction' USING ERRCODE='BM422',CONSTRAINT='invalid_transaction';
        END IF;
        effective_at:=local_at AT TIME ZONE l.timezone; business_day:=(local_at-(l.business_day_cutoff-time '00:00'))::date;
        SELECT * INTO previous FROM bm.register_transactions r
          WHERE r.tenant_id=c.tenant_id AND r.connection_id=c.connection_id AND r.source_key=tx->>'source_key';
        IF FOUND THEN
          IF ROW(previous.occurred_at,previous.business_date,previous.kind,previous.register_id,previous.cashier_id,previous.total_minor,previous.tax_minor,previous.lines,previous.tenders)
            IS DISTINCT FROM ROW(effective_at,business_day,tx->>'kind',tx->>'register_id',tx->>'cashier_id',(tx->>'total_minor')::bigint,(tx->>'tax_minor')::bigint,tx->'lines',tx->'tenders') THEN
            conflict_source:=tx->>'source_key';
            RAISE EXCEPTION 'Source correction requires review' USING ERRCODE='BM422',CONSTRAINT='source_correction_conflict';
          END IF;
        ELSE
          IF document_known THEN
            RAISE EXCEPTION 'Document interpretation requires review' USING ERRCODE='BM422',CONSTRAINT='document_interpretation_conflict';
          END IF;
          INSERT INTO bm.register_transactions(tenant_id,location_id,connection_id,source_key,occurred_at,business_date,kind,register_id,cashier_id,total_minor,tax_minor,lines,tenders)
            VALUES(c.tenant_id,c.location_id,c.connection_id,tx->>'source_key',effective_at,business_day,tx->>'kind',tx->>'register_id',tx->>'cashier_id',
              (tx->>'total_minor')::bigint,(tx->>'tax_minor')::bigint,tx->'lines',tx->'tenders');
          doc_added:=doc_added+1;
        END IF;
      END LOOP;
      IF document_known THEN duplicates:=duplicates+1;
      ELSE
        INSERT INTO bm.register_documents(tenant_id,connection_id,doc_key,content_hash,device_id,transactions,problem,strict_v1_facts_hash)
          VALUES(c.tenant_id,c.connection_id,doc->>'key',doc->>'hash',c.device_id,jsonb_array_length(doc->'transactions'),NULL,facts_hash);
      END IF;
      added:=added+doc_added; accepted:=accepted || to_jsonb(doc->>'key');
    EXCEPTION WHEN SQLSTATE 'BM422' THEN
      GET STACKED DIAGNOSTICS reason=CONSTRAINT_NAME;
      PERFORM bm.register_intake_exception(c.tenant_id,c.connection_id,c.device_id,doc,reason,conflict_source);
    WHEN invalid_text_representation OR invalid_parameter_value OR datetime_field_overflow OR check_violation OR not_null_violation OR numeric_value_out_of_range THEN
      PERFORM bm.register_intake_exception(c.tenant_id,c.connection_id,c.device_id,doc,'invalid_transaction',NULL);
    END;
  END LOOP;
  RETURN jsonb_build_object('state',c.state,'accepted',accepted,'added',added,'duplicates',duplicates);
END $function$;

DO $functions$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY['bm.register_intake_context(text)','bm.register_intake_policy(text)',
    'bm.register_intake_exception(uuid,uuid,uuid,jsonb,text,text)','bm.register_receive(text,jsonb)'] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor',f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC,bm_app,bm_worker',f);
  END LOOP;
END $functions$;
GRANT EXECUTE ON FUNCTION bm.register_intake_policy(text),bm.register_receive(text,jsonb) TO bm_app;
REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;

-- Customer archives retain their scoped policy/outcome metadata, never global controls or internal fingerprints.
UPDATE bm.customer_export_registry SET columns=array_append(columns,'strict_v1_facts_hash'),excluded_fields=array_append(excluded_fields,'strict_v1_facts_hash')
  WHERE schema_name='bm' AND table_name='register_documents';
INSERT INTO bm.customer_export_registry(schema_name,table_name,columns,row_scope,actor_column,excluded_fields,reason) VALUES
 ('bm','register_intake_control',ARRAY['singleton','enabled']::text[],'excluded',NULL,ARRAY[]::text[],
  'Global platform rollout kill switch; never customer rows or a portable activation command.'),
 ('bm','register_intake_allowlist',ARRAY['tenant_id','connection_id','enabled','approval_reference']::text[],'tenant',NULL,ARRAY['approval_reference']::text[],
  'Customer-scoped intake rollout metadata; internal operator approval reference excluded. Archive is not activation authority.'),
 ('bm','register_intake_exceptions',ARRAY['tenant_id','connection_id','doc_key_hash','content_hash','reason','first_device_id','last_device_id','source_key_hash','first_seen_at','last_seen_at','attempts']::text[],
  'tenant',NULL,ARRAY['doc_key_hash','content_hash','source_key_hash']::text[],
  'Retained customer-scoped intake exceptions and attempts; private source fingerprints excluded, no original document or credentials retained.');
DO $export$
DECLARE tab text;
BEGIN
  FOREACH tab IN ARRAY ARRAY['register_intake_allowlist','register_intake_exceptions'] LOOP
    EXECUTE format('GRANT SELECT ON bm.%I TO bm_bootstrap_owner',tab);
    EXECUTE format('CREATE POLICY customer_export_reader ON bm.%I FOR SELECT TO bm_bootstrap_owner USING(tenant_id=NULLIF(current_setting(''app.customer_export_tenant'',true),'''')::uuid)',tab);
  END LOOP;
END $export$;
