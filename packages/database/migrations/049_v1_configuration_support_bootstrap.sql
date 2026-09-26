-- V1 configuration and support invitation bootstrap. Migrations 001-048 are immutable history.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

ALTER TABLE bm.permission_grants DROP CONSTRAINT permission_grants_feature_check;
ALTER TABLE bm.permission_grants ADD CONSTRAINT permission_grants_feature_check CHECK (feature IN (
  'about','profitability','margins','payroll','employee_rates','bank_card_data',
  'financial_reports','tax_review_flags','integration_settings','support_grants',
  'memberships','location_assignments','permissions','evidence','schedules','operations',
  'advances','retention','sales_categories'
));

INSERT INTO bm.permission_grants
  (tenant_id,id,membership_id,location_id,feature,actions,fields,can_delegate,granted_by_membership_id,grant_source)
SELECT membership.tenant_id,gen_random_uuid(),membership.id,NULL,'sales_categories',
       ARRAY['view','create','edit','manage_settings']::text[],ARRAY['*']::text[],true,membership.id,'role_template'
  FROM bm.tenant_memberships membership
 WHERE membership.role='primary_owner' AND membership.protected_primary AND membership.status='active'
   AND NOT EXISTS (SELECT 1 FROM bm.permission_grants permission
     WHERE permission.tenant_id=membership.tenant_id AND permission.membership_id=membership.id
       AND permission.feature='sales_categories' AND permission.revoked_at IS NULL);

CREATE FUNCTION bm.seed_primary_owner_configuration_grant()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF NEW.role='primary_owner' AND NEW.protected_primary AND NEW.status='active' THEN
    INSERT INTO bm.permission_grants
      (tenant_id,id,membership_id,location_id,feature,actions,fields,can_delegate,granted_by_membership_id,grant_source)
    VALUES (NEW.tenant_id,gen_random_uuid(),NEW.id,NULL,'sales_categories',
      ARRAY['view','create','edit','manage_settings']::text[],ARRAY['*']::text[],true,NEW.id,'role_template');
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER tenant_memberships_seed_configuration_grant AFTER INSERT ON bm.tenant_memberships
FOR EACH ROW EXECUTE FUNCTION bm.seed_primary_owner_configuration_grant();

CREATE TABLE bm.calculation_policies (
  id uuid PRIMARY KEY,
  code text NOT NULL,
  version integer NOT NULL CHECK (version>0),
  label text NOT NULL CHECK (length(btrim(label)) BETWEEN 1 AND 200),
  description text NOT NULL CHECK (length(btrim(description)) BETWEEN 1 AND 1000),
  rounding_policy_id text NOT NULL,
  approved_for_new_rates boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  UNIQUE(code,version)
);
INSERT INTO bm.calculation_policies
  (id,code,version,label,description,rounding_policy_id,approved_for_new_rates)
VALUES ('10000000-0000-4000-8000-000000000001','v1_hourly_earnings',1,
  'V1 hourly earnings','Approved worked seconds are multiplied by the effective hourly rate. No cross-location overtime or deduction policy is applied.',
  'half_away_from_zero_v1',true);
CREATE TRIGGER calculation_policies_immutable BEFORE UPDATE OR DELETE ON bm.calculation_policies
FOR EACH ROW EXECUTE FUNCTION bm.reject_immutable_change();
ALTER TABLE bm.calculation_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE bm.calculation_policies FORCE ROW LEVEL SECURITY;
CREATE POLICY calculation_policies_executor_access ON bm.calculation_policies TO bm_queue_executor USING(true) WITH CHECK(true);
REVOKE ALL ON bm.calculation_policies FROM PUBLIC,bm_app,bm_worker;
GRANT SELECT ON bm.calculation_policies TO bm_queue_executor;

CREATE FUNCTION bm.set_employee_location_rate_v1(
  requested_session_id uuid,requested_support_grant_id uuid,requested_location_id uuid,
  requested_employee_location_id uuid,requested_hourly_rate text,requested_currency text,
  requested_effective_from timestamptz,requested_effective_until timestamptz,command_key text
) RETURNS jsonb LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT bm.set_employee_location_rate($1,$2,$3,$4,$5,$6,$7,$8,
    '10000000-0000-4000-8000-000000000001'::uuid,$9)
$$;

CREATE TABLE bm.sales_categories (
  tenant_id uuid NOT NULL,id uuid NOT NULL,current_version integer NOT NULL DEFAULT 1 CHECK(current_version>0),
  label text NOT NULL CHECK(length(btrim(label)) BETWEEN 1 AND 200),active boolean NOT NULL DEFAULT true,
  created_by_actor_id uuid REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),updated_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id) REFERENCES bm.tenants(id) ON DELETE RESTRICT
);
CREATE TABLE bm.sales_category_versions (
  tenant_id uuid NOT NULL,category_id uuid NOT NULL,version integer NOT NULL,label text NOT NULL,
  active boolean NOT NULL,changed_by_actor_id uuid REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  changed_at timestamptz NOT NULL DEFAULT transaction_timestamp(),change_kind text NOT NULL,
  PRIMARY KEY(tenant_id,category_id,version),
  FOREIGN KEY(tenant_id,category_id) REFERENCES bm.sales_categories(tenant_id,id) ON DELETE RESTRICT
);
CREATE TABLE bm.sales_category_location_availability (
  tenant_id uuid NOT NULL,category_id uuid NOT NULL,location_id uuid NOT NULL,available boolean NOT NULL DEFAULT true,
  version integer NOT NULL DEFAULT 1 CHECK(version>0),updated_by_actor_id uuid REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  updated_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY(tenant_id,category_id,location_id),
  FOREIGN KEY(tenant_id,category_id) REFERENCES bm.sales_categories(tenant_id,id) ON DELETE RESTRICT,
  FOREIGN KEY(tenant_id,location_id) REFERENCES bm.locations(tenant_id,id) ON DELETE RESTRICT
);
CREATE TABLE bm.sales_category_availability_history (
  tenant_id uuid NOT NULL,category_id uuid NOT NULL,location_id uuid NOT NULL,version integer NOT NULL,
  available boolean NOT NULL,changed_by_actor_id uuid REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  changed_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY(tenant_id,category_id,location_id,version),
  FOREIGN KEY(tenant_id,category_id,location_id) REFERENCES bm.sales_category_location_availability(tenant_id,category_id,location_id) ON DELETE RESTRICT
);
CREATE TABLE bm.evidenced_sales_category_snapshots (
  tenant_id uuid NOT NULL,sales_id uuid NOT NULL,category_id uuid NOT NULL,category_version integer NOT NULL,
  category_label text NOT NULL,amount jsonb NOT NULL,
  PRIMARY KEY(tenant_id,sales_id,category_id),
  FOREIGN KEY(tenant_id,sales_id) REFERENCES bm.evidenced_sales(tenant_id,id) ON DELETE RESTRICT
);

DO $rls$ DECLARE name text; BEGIN
  FOREACH name IN ARRAY ARRAY['sales_categories','sales_category_versions','sales_category_location_availability',
    'sales_category_availability_history','evidenced_sales_category_snapshots'] LOOP
    EXECUTE format('ALTER TABLE bm.%I ENABLE ROW LEVEL SECURITY',name);
    EXECUTE format('ALTER TABLE bm.%I FORCE ROW LEVEL SECURITY',name);
    EXECUTE format('CREATE POLICY configuration_executor_access ON bm.%I TO bm_queue_executor USING(true) WITH CHECK(true)',name);
    EXECUTE format('REVOKE ALL ON bm.%I FROM PUBLIC,bm_app,bm_worker',name);
    EXECUTE format('GRANT SELECT,INSERT,UPDATE ON bm.%I TO bm_queue_executor',name);
  END LOOP;
END $rls$;

-- Existing tenant settings have demonstrated stable ids and labels. Their tenant-wide
-- visibility maps to availability at every existing tenant location.
INSERT INTO bm.sales_categories(tenant_id,id,label,active)
SELECT setting.tenant_id,(entry->>'id')::uuid,btrim(entry->>'label'),COALESCE((entry->>'active')::boolean,true)
  FROM bm.tenant_settings setting CROSS JOIN LATERAL jsonb_array_elements(setting.value) entry
 WHERE setting.key='sales_categories' AND jsonb_typeof(entry)='object'
   AND (entry->>'id') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
   AND length(btrim(entry->>'label')) BETWEEN 1 AND 200 ON CONFLICT DO NOTHING;
INSERT INTO bm.sales_category_versions(tenant_id,category_id,version,label,active,change_kind)
SELECT tenant_id,id,1,label,active,'migrated' FROM bm.sales_categories ON CONFLICT DO NOTHING;
INSERT INTO bm.sales_category_location_availability(tenant_id,category_id,location_id,available)
SELECT category.tenant_id,category.id,location.id,true FROM bm.sales_categories category
JOIN bm.locations location ON location.tenant_id=category.tenant_id ON CONFLICT DO NOTHING;
INSERT INTO bm.sales_category_availability_history(tenant_id,category_id,location_id,version,available)
SELECT tenant_id,category_id,location_id,1,available FROM bm.sales_category_location_availability ON CONFLICT DO NOTHING;

CREATE FUNCTION bm.sales_category_authorized(context_tenant_id uuid,context_membership_id uuid,
  requested_location_id uuid,required_action text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
WITH RECURSIVE candidate AS (
 SELECT permission.*,membership.role AS membership_role,membership.protected_primary
 FROM bm.permission_grants permission JOIN bm.tenant_memberships membership
 ON membership.tenant_id=permission.tenant_id AND membership.id=permission.membership_id
 WHERE permission.tenant_id=context_tenant_id AND membership.status='active' AND permission.revoked_at IS NULL
 AND permission.starts_at<=statement_timestamp() AND (permission.ends_at IS NULL OR statement_timestamp()<permission.ends_at)
), effective AS (
 SELECT * FROM candidate WHERE grant_source='role_template' AND membership_role='primary_owner'
 AND protected_primary AND location_id IS NULL
 UNION ALL
 SELECT child.* FROM candidate child JOIN effective parent ON parent.membership_id=child.granted_by_membership_id
 WHERE child.grant_source='owner_delegation' AND parent.can_delegate AND parent.feature=child.feature
 AND (parent.location_id IS NOT DISTINCT FROM child.location_id OR
   (parent.location_id IS NULL AND child.location_id IS NOT NULL AND parent.feature='sales_categories'))
 AND child.actions<@parent.actions AND (ARRAY['*']::text[]<@parent.fields OR child.fields<@parent.fields)
 AND (child.membership_role='partner' OR EXISTS(SELECT 1 FROM bm.employee_location_assignments assignment
   WHERE assignment.tenant_id=child.tenant_id AND assignment.employee_membership_id=child.membership_id
   AND assignment.status='active' AND assignment.active_from<=CURRENT_DATE
   AND (assignment.active_until IS NULL OR assignment.active_until>=CURRENT_DATE)
   AND (child.location_id IS NULL OR assignment.location_id=child.location_id)))
)
SELECT EXISTS(SELECT 1 FROM effective permission WHERE permission.membership_id=context_membership_id
 AND permission.feature='sales_categories' AND required_action=ANY(permission.actions)
 AND (permission.location_id IS NULL OR permission.location_id=requested_location_id))
$$;

CREATE FUNCTION bm.project_sales_category(category_row bm.sales_categories,requested_location_id uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
SELECT jsonb_build_object('id',category_row.id,'label',category_row.label,'version',category_row.current_version,
 'active',category_row.active,'available',availability.available,'location_version',availability.version,
 'created_at',category_row.created_at,'updated_at',category_row.updated_at)
FROM bm.sales_category_location_availability availability
WHERE availability.tenant_id=category_row.tenant_id AND availability.category_id=category_row.id
AND availability.location_id=requested_location_id
$$;

CREATE FUNCTION bm.list_sales_categories(requested_session_id uuid,requested_location_id uuid,include_inactive boolean DEFAULT true)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE context record; items jsonb; BEGIN
 SELECT * INTO context FROM bm.support_session(requested_session_id,false);
 IF NOT FOUND OR context.selected_tenant_id IS NULL OR context.membership_id IS NULL OR
   NOT bm.sales_category_authorized(context.selected_tenant_id,context.membership_id,requested_location_id,'view') THEN
   RAISE EXCEPTION 'category read not authorized' USING ERRCODE='BM403'; END IF;
 IF NOT EXISTS(SELECT 1 FROM bm.locations WHERE tenant_id=context.selected_tenant_id AND id=requested_location_id) THEN
   RAISE EXCEPTION 'location not found' USING ERRCODE='BM404'; END IF;
 SELECT COALESCE(jsonb_agg(bm.project_sales_category(category,requested_location_id) ORDER BY lower(category.label),category.id),'[]'::jsonb)
 INTO items FROM bm.sales_categories category WHERE category.tenant_id=context.selected_tenant_id
 AND (include_inactive OR category.active);
 RETURN jsonb_build_object('items',items);
END $$;

CREATE FUNCTION bm.mutate_sales_category(requested_session_id uuid,requested_location_id uuid,requested_category_id uuid,
 requested_action text,requested_label text,requested_available boolean,expected_version integer,command_key text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE context record; command record; category bm.sales_categories%ROWTYPE; availability bm.sales_category_location_availability%ROWTYPE;
 response jsonb; resolved_category_id uuid:=COALESCE(requested_category_id,gen_random_uuid()); needed_action text;
BEGIN
 SELECT * INTO context FROM bm.support_session(requested_session_id,false);
 IF FOUND AND context.selected_tenant_id IS NOT NULL THEN
   PERFORM 1 FROM bm.permission_grants permission WHERE permission.tenant_id=context.selected_tenant_id ORDER BY permission.id FOR SHARE;
 END IF;
 needed_action:=CASE WHEN requested_action='create' THEN 'create' ELSE 'edit' END;
 IF NOT FOUND OR context.selected_tenant_id IS NULL OR context.membership_id IS NULL OR
   NOT bm.sales_category_authorized(context.selected_tenant_id,context.membership_id,
     CASE WHEN requested_action='availability' THEN requested_location_id ELSE NULL END,needed_action) THEN
   RAISE EXCEPTION 'category mutation not authorized' USING ERRCODE='BM403'; END IF;
 IF requested_action NOT IN('create','rename','activate','deactivate','availability') OR
   (requested_action IN('create','rename') AND (requested_label IS NULL OR length(btrim(requested_label)) NOT BETWEEN 1 AND 200)) OR
   (requested_action='availability' AND requested_available IS NULL) THEN
   RAISE EXCEPTION 'invalid category mutation' USING ERRCODE='BM422'; END IF;
 SELECT * INTO command FROM bm.reserve_operations_command(context.selected_tenant_id,context.actor_id,
   'configuration.sales_category.'||requested_action,command_key,
   jsonb_build_object('location_id',requested_location_id,'category_id',requested_category_id,'action',requested_action,
     'label',requested_label,'available',requested_available,'expected_version',expected_version));
 IF command.replayed THEN RETURN command.stored_response; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(context.selected_tenant_id::text||':'||resolved_category_id::text,0));
 IF requested_action='create' THEN
   INSERT INTO bm.sales_categories(tenant_id,id,label,created_by_actor_id) VALUES(context.selected_tenant_id,resolved_category_id,btrim(requested_label),context.actor_id)
   RETURNING * INTO category;
   INSERT INTO bm.sales_category_versions VALUES(context.selected_tenant_id,category.id,1,category.label,true,context.actor_id,transaction_timestamp(),'created');
   INSERT INTO bm.sales_category_location_availability(tenant_id,category_id,location_id,available,updated_by_actor_id)
   SELECT context.selected_tenant_id,category.id,location.id,true,context.actor_id FROM bm.locations location
    WHERE location.tenant_id=context.selected_tenant_id;
   INSERT INTO bm.sales_category_availability_history(tenant_id,category_id,location_id,version,available,changed_by_actor_id)
   SELECT current_availability.tenant_id,current_availability.category_id,current_availability.location_id,
     current_availability.version,current_availability.available,context.actor_id
   FROM bm.sales_category_location_availability current_availability
    WHERE current_availability.tenant_id=context.selected_tenant_id AND current_availability.category_id=category.id;
 ELSIF requested_action='availability' THEN
   SELECT * INTO category FROM bm.sales_categories WHERE tenant_id=context.selected_tenant_id AND id=resolved_category_id;
   SELECT * INTO availability FROM bm.sales_category_location_availability
    WHERE tenant_id=context.selected_tenant_id AND category_id=resolved_category_id AND location_id=requested_location_id FOR UPDATE;
   IF NOT FOUND THEN RAISE EXCEPTION 'category not found' USING ERRCODE='BM404'; END IF;
   IF availability.version<>expected_version THEN RAISE EXCEPTION 'category version conflict' USING ERRCODE='BM409'; END IF;
   UPDATE bm.sales_category_location_availability SET available=requested_available,version=version+1,
     updated_by_actor_id=context.actor_id,updated_at=transaction_timestamp()
    WHERE tenant_id=context.selected_tenant_id AND category_id=resolved_category_id AND location_id=requested_location_id RETURNING * INTO availability;
   INSERT INTO bm.sales_category_availability_history VALUES(availability.tenant_id,availability.category_id,availability.location_id,
     availability.version,availability.available,context.actor_id,transaction_timestamp());
 ELSE
   SELECT * INTO category FROM bm.sales_categories WHERE tenant_id=context.selected_tenant_id AND id=resolved_category_id FOR UPDATE;
   IF NOT FOUND THEN RAISE EXCEPTION 'category not found' USING ERRCODE='BM404'; END IF;
   IF category.current_version<>expected_version THEN RAISE EXCEPTION 'category version conflict' USING ERRCODE='BM409'; END IF;
   UPDATE bm.sales_categories SET label=CASE WHEN requested_action='rename' THEN btrim(requested_label) ELSE label END,
     active=CASE WHEN requested_action='activate' THEN true WHEN requested_action='deactivate' THEN false ELSE active END,
     current_version=current_version+1,updated_at=transaction_timestamp()
    WHERE tenant_id=context.selected_tenant_id AND id=resolved_category_id RETURNING * INTO category;
   INSERT INTO bm.sales_category_versions VALUES(category.tenant_id,category.id,category.current_version,category.label,
     category.active,context.actor_id,transaction_timestamp(),requested_action);
 END IF;
 SELECT * INTO category FROM bm.sales_categories WHERE tenant_id=context.selected_tenant_id AND id=resolved_category_id;
 response:=bm.project_sales_category(category,requested_location_id);
 INSERT INTO bm.audit_events(tenant_id,id,location_id,actor_id,actor_kind,action,record_type,record_id,record_version,details)
 VALUES(context.selected_tenant_id,gen_random_uuid(),requested_location_id,context.actor_id,'user',
  'sales_category.'||requested_action,'sales_category',category.id,category.current_version,
  jsonb_build_object('action',requested_action,'location_id',requested_location_id));
 INSERT INTO bm.outbox_events(tenant_id,id,location_id,aggregate_type,aggregate_id,aggregate_version,event_type,schema_version,actor,causation_id,payload,occurred_at)
 VALUES(context.selected_tenant_id,gen_random_uuid(),requested_location_id,
  CASE WHEN requested_action='availability' THEN 'sales_category_availability' ELSE 'sales_category' END,
  category.id,CASE WHEN requested_action='availability' THEN availability.version ELSE category.current_version END,
  'configuration.sales-category.changed.v1',1,jsonb_build_object('id',context.actor_id,'kind','user'),gen_random_uuid(),
  jsonb_build_object('category_id',category.id,'action',requested_action,'location_id',requested_location_id),transaction_timestamp());
 PERFORM bm.complete_operations_command(context.selected_tenant_id,context.actor_id,
  'configuration.sales_category.'||requested_action,command_key,response);
 RETURN response;
END $$;

CREATE FUNCTION bm.sales_category_history(requested_session_id uuid,requested_location_id uuid,requested_category_id uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE context record; result jsonb; BEGIN
 SELECT * INTO context FROM bm.support_session(requested_session_id,false);
 IF NOT FOUND OR context.selected_tenant_id IS NULL OR context.membership_id IS NULL OR
 NOT bm.sales_category_authorized(context.selected_tenant_id,context.membership_id,requested_location_id,'view') THEN
 RAISE EXCEPTION 'category history not authorized' USING ERRCODE='BM403'; END IF;
 SELECT jsonb_build_object('definitions',COALESCE((SELECT jsonb_agg(to_jsonb(version) ORDER BY version.version DESC)
 FROM bm.sales_category_versions version WHERE version.tenant_id=context.selected_tenant_id AND version.category_id=requested_category_id),'[]'::jsonb),
 'availability',COALESCE((SELECT jsonb_agg(to_jsonb(history) ORDER BY history.changed_at DESC)
 FROM bm.sales_category_availability_history history WHERE history.tenant_id=context.selected_tenant_id
 AND history.category_id=requested_category_id),'[]'::jsonb)) INTO result;
 RETURN result;
END $$;

CREATE FUNCTION bm.capture_evidenced_sales_category_snapshots() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 IF EXISTS(SELECT 1 FROM jsonb_array_elements(NEW.categories) item
   LEFT JOIN bm.sales_categories category ON category.tenant_id=NEW.tenant_id AND category.id=(item->>'category_id')::uuid
   LEFT JOIN bm.sales_category_location_availability availability ON availability.tenant_id=NEW.tenant_id
    AND availability.category_id=category.id AND availability.location_id=NEW.location_id
   WHERE category.id IS NULL OR NOT category.active OR NOT COALESCE(availability.available,false)) THEN
   RAISE EXCEPTION 'sales category is inactive or unavailable' USING ERRCODE='BM422'; END IF;
 INSERT INTO bm.evidenced_sales_category_snapshots(tenant_id,sales_id,category_id,category_version,category_label,amount)
 SELECT NEW.tenant_id,NEW.id,category.id,category.current_version,category.label,item->'amount'
 FROM jsonb_array_elements(NEW.categories) item JOIN bm.sales_categories category
 ON category.tenant_id=NEW.tenant_id AND category.id=(item->>'category_id')::uuid;
 RETURN NEW;
END $$;
CREATE TRIGGER evidenced_sales_capture_category_snapshots AFTER INSERT ON bm.evidenced_sales
FOR EACH ROW EXECUTE FUNCTION bm.capture_evidenced_sales_category_snapshots();

CREATE FUNCTION bm.discover_sales_categories(requested_session_id uuid,requested_support_grant_id uuid,
 requested_location_id uuid,requested_query text,after_id uuid,requested_limit integer)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE context record; items jsonb; more boolean; q text:=NULLIF(lower(btrim(requested_query)),''); BEGIN
 IF requested_limit NOT BETWEEN 1 AND 50 OR length(requested_query)>100 THEN RAISE EXCEPTION 'invalid discovery request' USING ERRCODE='BM422'; END IF;
 SELECT * INTO context FROM bm.timekeeping_context(requested_session_id,requested_support_grant_id);
 IF NOT FOUND OR NOT bm.pos_report_context_authorized(context.tenant_id,context.actor_id,context.membership_id,
  context.membership_role,context.support_grant_id,requested_location_id,'view') THEN RETURN NULL; END IF;
 WITH page AS (SELECT category.id,category.label FROM bm.sales_categories category
 JOIN bm.sales_category_location_availability availability ON availability.tenant_id=category.tenant_id
 AND availability.category_id=category.id AND availability.location_id=requested_location_id
 WHERE category.tenant_id=context.tenant_id AND category.active AND availability.available
 AND (q IS NULL OR lower(category.label) LIKE '%'||q||'%') AND (after_id IS NULL OR category.id>after_id)
 ORDER BY category.id LIMIT requested_limit+1), numbered AS (SELECT *,row_number() OVER(ORDER BY id) ordinal FROM page)
 SELECT COALESCE(jsonb_agg(jsonb_build_object('id',id,'label',label) ORDER BY id) FILTER(WHERE ordinal<=requested_limit),'[]'::jsonb),count(*)>requested_limit
 INTO items,more FROM numbered;
 RETURN jsonb_build_object('items',items,'next_key',CASE WHEN more THEN items->(jsonb_array_length(items)-1)->>'id' ELSE NULL END);
END $$;

CREATE TABLE bm.support_invitations (
 tenant_id uuid NOT NULL,id uuid NOT NULL,administrator_user_id uuid NOT NULL REFERENCES bm_auth.platform_administrators(user_id) ON DELETE RESTRICT,
 location_ids uuid[] NOT NULL,mode text NOT NULL,record_types text[] NOT NULL,public_actions text[] NOT NULL,public_fields text[] NOT NULL,
 requested_starts_at timestamptz NOT NULL,requested_ends_at timestamptz NOT NULL,notes text,token_hash bytea NOT NULL,
 state text NOT NULL DEFAULT 'issued' CHECK(state IN('issued','revoked','redeemed')),version integer NOT NULL DEFAULT 1,
 issued_by_membership_id uuid NOT NULL,issued_at timestamptz NOT NULL DEFAULT transaction_timestamp(),expires_at timestamptz NOT NULL,
 revoked_at timestamptz,redeemed_at timestamptz,support_grant_id uuid,
 PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,issued_by_membership_id) REFERENCES bm.tenant_memberships(tenant_id,id) ON DELETE RESTRICT,
 CHECK(expires_at=issued_at+interval '24 hours'),CHECK(octet_length(token_hash)=32),
 CHECK(mode IN('READ_ONLY','FULL')),CHECK(cardinality(location_ids)>0),
 CHECK(record_types<@ARRAY['operations','payroll','advances','scheduling','locations','business_roles','reports','evidence','retention']::text[]),
 CHECK(public_actions<@ARRAY['view','create','edit','cancel','approve','export','settings']::text[]),
 CHECK(mode='FULL' OR public_actions<@ARRAY['view','export']::text[]),
 CHECK(requested_ends_at>requested_starts_at)
);
ALTER TABLE bm.support_invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE bm.support_invitations FORCE ROW LEVEL SECURITY;
CREATE POLICY support_invitations_executor_access ON bm.support_invitations TO bm_queue_executor USING(true) WITH CHECK(true);
REVOKE ALL ON bm.support_invitations FROM PUBLIC,bm_app,bm_worker;
GRANT SELECT,INSERT,UPDATE ON bm.support_invitations TO bm_queue_executor;
GRANT SELECT ON bm_auth.users,bm_auth.platform_administrators TO bm_queue_executor;
GRANT UPDATE (selected_tenant_id,selected_support_grant_id,updated_at) ON bm_auth.sessions TO bm_queue_executor;

CREATE FUNCTION bm.find_verified_administrator(requested_session_id uuid,requested_email text)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE context record; result jsonb; BEGIN
 SELECT * INTO context FROM bm.support_session(requested_session_id,false);
 IF NOT FOUND OR context.membership_role<>'primary_owner' OR NOT context.protected_primary OR context.selected_tenant_id IS NULL THEN
 RAISE EXCEPTION 'primary owner required' USING ERRCODE='BM403'; END IF;
 IF requested_email IS NULL OR lower(btrim(requested_email))<>btrim(requested_email) OR position('@' IN requested_email)=0 THEN
 RETURN NULL; END IF;
 SELECT jsonb_build_object('id',identity.id,'label',identity.name,'email',identity.email) INTO result
 FROM bm_auth.users identity JOIN bm_auth.platform_administrators administrator ON administrator.user_id=identity.id
 WHERE identity.email=requested_email AND identity.email_verified AND identity.status='active' AND administrator.status='active';
 RETURN result;
END $$;

CREATE FUNCTION bm.create_support_invitation(requested_session_id uuid,requested_administrator_id uuid,
 requested_location_ids uuid[],requested_mode text,requested_record_types text[],requested_actions text[],requested_fields text[],
 requested_starts_at timestamptz,requested_ends_at timestamptz,requested_notes text,requested_token_hash bytea,command_key text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE context record; command record; invitation bm.support_invitations%ROWTYPE; response jsonb; BEGIN
 SELECT * INTO context FROM bm.support_session(requested_session_id,false);
 IF NOT FOUND OR context.membership_role<>'primary_owner' OR NOT context.protected_primary OR context.selected_tenant_id IS NULL THEN
 RAISE EXCEPTION 'primary owner required' USING ERRCODE='BM403'; END IF;
 IF octet_length(requested_token_hash)<>32 OR requested_location_ids IS NULL OR cardinality(requested_location_ids)=0 OR
 cardinality(requested_location_ids)<>(SELECT count(DISTINCT value) FROM unnest(requested_location_ids) value) OR
 requested_record_types IS NULL OR cardinality(requested_record_types)=0 OR array_position(requested_record_types,NULL) IS NOT NULL OR
 cardinality(requested_record_types)<>(SELECT count(DISTINCT value) FROM unnest(requested_record_types) value) OR
 requested_actions IS NULL OR cardinality(requested_actions)=0 OR array_position(requested_actions,NULL) IS NOT NULL OR
 cardinality(requested_actions)<>(SELECT count(DISTINCT value) FROM unnest(requested_actions) value) OR
 requested_fields IS NULL OR array_position(requested_fields,NULL) IS NOT NULL OR
 cardinality(requested_fields)<>(SELECT count(DISTINCT value) FROM unnest(requested_fields) value) OR
 requested_record_types<@ARRAY['operations','payroll','advances','scheduling','locations','business_roles','reports','evidence','retention']::text[] IS NOT TRUE OR
 requested_actions<@ARRAY['view','create','edit','cancel','approve','export','settings']::text[] IS NOT TRUE OR
 (requested_mode='READ_ONLY' AND requested_actions<@ARRAY['view','export']::text[] IS NOT TRUE) OR
 (requested_notes IS NOT NULL AND length(requested_notes)>4000) OR
 requested_ends_at<=requested_starts_at OR requested_mode NOT IN('READ_ONLY','FULL') OR
 NOT EXISTS(SELECT 1 FROM bm_auth.users identity JOIN bm_auth.platform_administrators administrator ON administrator.user_id=identity.id
  WHERE identity.id=requested_administrator_id AND identity.email_verified AND identity.status='active' AND administrator.status='active') OR
 EXISTS(SELECT 1 FROM unnest(requested_location_ids) requested(location_id) LEFT JOIN bm.locations location
  ON location.tenant_id=context.selected_tenant_id AND location.id=requested.location_id WHERE location.id IS NULL) THEN
 RAISE EXCEPTION 'invalid support invitation' USING ERRCODE='BM422'; END IF;
 PERFORM bm.support_internal_features(requested_record_types);
 SELECT * INTO command FROM bm.reserve_operations_command(context.selected_tenant_id,context.actor_id,'support.invitation.create',command_key,
 jsonb_build_object('administrator_id',requested_administrator_id,'location_ids',requested_location_ids,'mode',requested_mode,
 'record_types',requested_record_types,'actions',requested_actions,'fields',requested_fields,'starts_at',requested_starts_at,
 'ends_at',requested_ends_at,'notes',requested_notes));
 IF command.replayed THEN RETURN command.stored_response; END IF;
 INSERT INTO bm.support_invitations(tenant_id,id,administrator_user_id,location_ids,mode,record_types,public_actions,public_fields,
 requested_starts_at,requested_ends_at,notes,token_hash,issued_by_membership_id,issued_at,expires_at)
 VALUES(context.selected_tenant_id,gen_random_uuid(),requested_administrator_id,requested_location_ids,requested_mode,requested_record_types,
 requested_actions,requested_fields,requested_starts_at,requested_ends_at,requested_notes,requested_token_hash,context.membership_id,
 transaction_timestamp(),transaction_timestamp()+interval '24 hours') RETURNING * INTO invitation;
 response:=jsonb_build_object('id',invitation.id,'version',invitation.version,'administrator_id',invitation.administrator_user_id,
 'location_ids',invitation.location_ids,'state',invitation.state,'expires_at',invitation.expires_at);
 INSERT INTO bm.audit_events(tenant_id,id,actor_id,actor_kind,action,record_type,record_id,record_version,details)
 VALUES(context.selected_tenant_id,gen_random_uuid(),context.actor_id,'user','support.invitation.issued','support_invitation',invitation.id,1,
 jsonb_build_object('administrator_id',requested_administrator_id,'location_ids',requested_location_ids,'expires_at',invitation.expires_at));
 PERFORM bm.complete_operations_command(context.selected_tenant_id,context.actor_id,'support.invitation.create',command_key,response);
 RETURN response;
END $$;

CREATE FUNCTION bm.revoke_support_invitation(requested_session_id uuid,requested_invitation_id uuid,expected_version integer,command_key text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE context record; invitation bm.support_invitations%ROWTYPE; command record; response jsonb; BEGIN
 SELECT * INTO context FROM bm.support_session(requested_session_id,false);
 IF NOT FOUND OR context.membership_role<>'primary_owner' OR NOT context.protected_primary OR context.selected_tenant_id IS NULL THEN
 RAISE EXCEPTION 'primary owner required' USING ERRCODE='BM403'; END IF;
 SELECT * INTO command FROM bm.reserve_operations_command(context.selected_tenant_id,context.actor_id,'support.invitation.revoke',command_key,
 jsonb_build_object('invitation_id',requested_invitation_id,'expected_version',expected_version));
 IF command.replayed THEN RETURN command.stored_response; END IF;
 SELECT * INTO invitation FROM bm.support_invitations WHERE tenant_id=context.selected_tenant_id AND id=requested_invitation_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'invitation not found' USING ERRCODE='BM404'; END IF;
 IF invitation.version<>expected_version OR invitation.state<>'issued' THEN RAISE EXCEPTION 'invitation state conflict' USING ERRCODE='BM409'; END IF;
 UPDATE bm.support_invitations SET state='revoked',version=version+1,revoked_at=transaction_timestamp()
 WHERE tenant_id=context.selected_tenant_id AND id=requested_invitation_id RETURNING * INTO invitation;
 response:=jsonb_build_object('id',invitation.id,'version',invitation.version,'state',invitation.state);
 PERFORM bm.complete_operations_command(context.selected_tenant_id,context.actor_id,'support.invitation.revoke',command_key,response);
 RETURN response;
END $$;

CREATE FUNCTION bm.redeem_support_invitation(requested_session_id uuid,requested_invitation_id uuid,requested_token_hash bytea,command_key text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE context record; invitation bm.support_invitations%ROWTYPE; command record; grant_result jsonb; BEGIN
 SELECT * INTO context FROM bm.support_session(requested_session_id,false);
 IF NOT FOUND OR NOT context.administrator_active OR context.selected_tenant_id IS NOT NULL OR context.selected_support_grant_id IS NOT NULL THEN
 RAISE EXCEPTION 'pending administrator required' USING ERRCODE='BM403'; END IF;
 SELECT * INTO invitation FROM bm.support_invitations WHERE id=requested_invitation_id FOR UPDATE;
 IF NOT FOUND OR invitation.administrator_user_id<>context.actor_id OR invitation.token_hash<>requested_token_hash THEN
 RAISE EXCEPTION 'invitation not found' USING ERRCODE='BM404'; END IF;
 SELECT * INTO command FROM bm.reserve_operations_command(invitation.tenant_id,context.actor_id,'support.invitation.redeem',command_key,
 jsonb_build_object('invitation_id',requested_invitation_id));
 IF command.replayed THEN RETURN command.stored_response; END IF;
 IF invitation.state<>'issued' OR transaction_timestamp()>=invitation.expires_at THEN
 RAISE EXCEPTION 'invitation unavailable' USING ERRCODE='BM409'; END IF;
 grant_result:=bm.request_support_grant(requested_session_id,context.actor_id,invitation.location_ids,invitation.public_actions,
 invitation.public_fields,invitation.requested_starts_at,invitation.requested_ends_at,invitation.notes,invitation.mode,
 invitation.record_types,invitation.id::text||':grant');
 UPDATE bm.support_invitations SET state='redeemed',version=version+1,redeemed_at=transaction_timestamp(),
 support_grant_id=(grant_result->>'id')::uuid WHERE tenant_id=invitation.tenant_id AND id=invitation.id;
 PERFORM bm.complete_operations_command(invitation.tenant_id,context.actor_id,'support.invitation.redeem',command_key,grant_result);
 RETURN grant_result;
END $$;

CREATE FUNCTION bm.list_support_invitations(requested_session_id uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE context record; items jsonb; BEGIN SELECT * INTO context FROM bm.support_session(requested_session_id,false);
 IF NOT FOUND OR context.membership_role<>'primary_owner' OR NOT context.protected_primary OR context.selected_tenant_id IS NULL THEN
 RAISE EXCEPTION 'primary owner required' USING ERRCODE='BM403'; END IF;
 SELECT COALESCE(jsonb_agg(jsonb_build_object('id',invitation.id,'version',invitation.version,'administrator_id',invitation.administrator_user_id,
 'administrator_label',identity.name,'administrator_email',identity.email,'location_ids',invitation.location_ids,
 'state',CASE WHEN invitation.state='issued' AND statement_timestamp()>=invitation.expires_at THEN 'expired' ELSE invitation.state END,
 'expires_at',invitation.expires_at,'support_grant_id',invitation.support_grant_id) ORDER BY invitation.issued_at DESC),'[]'::jsonb)
 INTO items FROM bm.support_invitations invitation JOIN bm_auth.users identity ON identity.id=invitation.administrator_user_id
 WHERE invitation.tenant_id=context.selected_tenant_id; RETURN jsonb_build_object('items',items); END $$;

CREATE FUNCTION bm.list_own_support_grants(requested_session_id uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE context record; items jsonb; BEGIN SELECT * INTO context FROM bm.support_session(requested_session_id,false);
 IF NOT FOUND OR NOT context.administrator_active OR context.selected_support_grant_id IS NOT NULL THEN
 RAISE EXCEPTION 'administrator required' USING ERRCODE='BM403'; END IF;
 SELECT COALESCE(jsonb_agg(bm.support_public_grant(support_row) ORDER BY support_row.created_at DESC),'[]'::jsonb) INTO items
 FROM bm.support_grants support_row WHERE support_row.administrator_user_id=context.actor_id AND support_row.scope_contract_version=1;
 RETURN jsonb_build_object('items',items); END $$;

CREATE FUNCTION bm.activate_support_grant_session(requested_session_id uuid,requested_grant_id uuid)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE context record; support_row bm.support_grants%ROWTYPE; BEGIN SELECT * INTO context FROM bm.support_session(requested_session_id,false);
 IF NOT FOUND OR NOT context.administrator_active OR context.selected_support_grant_id IS NOT NULL THEN
 RAISE EXCEPTION 'administrator required' USING ERRCODE='BM403'; END IF;
 SELECT * INTO support_row FROM bm.support_grants WHERE id=requested_grant_id AND administrator_user_id=context.actor_id
 AND status='approved' AND scope_contract_version=1 AND starts_at<=statement_timestamp() AND statement_timestamp()<ends_at;
 IF NOT FOUND THEN RAISE EXCEPTION 'active support grant not found' USING ERRCODE='BM404'; END IF;
 UPDATE bm_auth.sessions SET selected_tenant_id=support_row.tenant_id,selected_support_grant_id=support_row.id,
 updated_at=transaction_timestamp() WHERE id=requested_session_id AND user_id=context.actor_id;
 RETURN jsonb_build_object('selected',true,'tenant_id',support_row.tenant_id,'grant_id',support_row.id); END $$;

ALTER FUNCTION bm.set_employee_location_rate_v1(uuid,uuid,uuid,uuid,text,text,timestamptz,timestamptz,text) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.list_sales_categories(uuid,uuid,boolean) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.mutate_sales_category(uuid,uuid,uuid,text,text,boolean,integer,text) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.sales_category_history(uuid,uuid,uuid) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.discover_sales_categories(uuid,uuid,uuid,text,uuid,integer) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.find_verified_administrator(uuid,text) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.create_support_invitation(uuid,uuid,uuid[],text,text[],text[],text[],timestamptz,timestamptz,text,bytea,text) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.revoke_support_invitation(uuid,uuid,integer,text) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.redeem_support_invitation(uuid,uuid,bytea,text) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.list_support_invitations(uuid) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.list_own_support_grants(uuid) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.activate_support_grant_session(uuid,uuid) OWNER TO bm_queue_executor;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
DO $grants$ DECLARE signature text; BEGIN FOREACH signature IN ARRAY ARRAY[
 'bm.set_employee_location_rate_v1(uuid,uuid,uuid,uuid,text,text,timestamptz,timestamptz,text)',
 'bm.list_sales_categories(uuid,uuid,boolean)','bm.mutate_sales_category(uuid,uuid,uuid,text,text,boolean,integer,text)',
 'bm.sales_category_history(uuid,uuid,uuid)','bm.discover_sales_categories(uuid,uuid,uuid,text,uuid,integer)',
 'bm.find_verified_administrator(uuid,text)','bm.create_support_invitation(uuid,uuid,uuid[],text,text[],text[],text[],timestamptz,timestamptz,text,bytea,text)',
 'bm.revoke_support_invitation(uuid,uuid,integer,text)','bm.redeem_support_invitation(uuid,uuid,bytea,text)',
 'bm.list_support_invitations(uuid)','bm.list_own_support_grants(uuid)','bm.activate_support_grant_session(uuid,uuid)'
 ] LOOP EXECUTE 'REVOKE ALL ON FUNCTION '||signature||' FROM PUBLIC,bm_worker';
 EXECUTE 'GRANT EXECUTE ON FUNCTION '||signature||' TO bm_app'; END LOOP; END $grants$;
