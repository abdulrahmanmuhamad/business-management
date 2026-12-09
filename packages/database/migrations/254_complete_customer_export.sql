-- SV-03: asynchronous protected-owner customer portability. Financial records,
-- immutable evidence versions and private documents remain authoritative.
-- Derived export snapshots are separately scoped, never a new finance grant.
GRANT CREATE ON SCHEMA bm TO bm_bootstrap_owner;
GRANT EXECUTE ON FUNCTION bm.queue_worker_principal() TO bm_bootstrap_owner;
-- Existing row policies invoke this predicate even for a non-support reader.
-- Grant only predicate execution to the NOLOGIN owner; its policy is unchanged.
GRANT EXECUTE ON FUNCTION bm.support_scope_allows(uuid,uuid,text,text) TO bm_bootstrap_owner;
GRANT UPDATE(id) ON bm_auth.users,bm_auth.sessions,bm.tenant_memberships TO bm_bootstrap_owner;
GRANT EXECUTE ON FUNCTION bm.customer_budget_reserve(uuid,text,numeric,text,uuid,integer,boolean),
  bm.customer_budget_finish(uuid,uuid,uuid,text,boolean),
  bm.customer_export_lease_acquire(uuid,text,integer,boolean),
  bm.customer_export_lease_renew(uuid,uuid,uuid,integer,boolean) TO bm_bootstrap_owner;

CREATE TABLE bm.customer_export_registry (
  schema_name text NOT NULL CHECK(schema_name IN ('bm','bm_auth')),
  table_name text NOT NULL CHECK(table_name~'^[a-z][a-z0-9_]*$'),
  columns text[] NOT NULL,
  row_scope text NOT NULL CHECK(row_scope IN ('tenant','tenant_header','member_profiles','global_reference','own_user','own_membership','excluded')),
  actor_column text,
  excluded_fields text[] NOT NULL DEFAULT '{}',
  reason text NOT NULL,
  PRIMARY KEY(schema_name,table_name)
);
CREATE TABLE bm.customer_export_requests (
  tenant_id uuid NOT NULL REFERENCES bm.tenants(id) ON DELETE RESTRICT,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  actor_user_id uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  membership_id uuid NOT NULL,
  originating_session_id uuid NOT NULL,
  command_key text NOT NULL CHECK(char_length(command_key) BETWEEN 8 AND 200 AND command_key!~'[[:cntrl:]]'),
  format_version integer NOT NULL DEFAULT 1 CHECK(format_version=1),
  state text NOT NULL CHECK(state IN ('queued','preparing','ready','failed','authorization_lost')),
  attempts integer NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 5),
  lease_token uuid,
  lease_expires_at timestamptz,
  worker_principal text,
  shared_lease_id uuid,
  shared_lease_token uuid,
  available_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  error_code text,
  artifact_bytes bigint CHECK(artifact_bytes>0),
  artifact_sha256 text CHECK(artifact_sha256~'^[a-f0-9]{64}$'),
  manifest jsonb,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(tenant_id,id),UNIQUE(id),UNIQUE(tenant_id,actor_user_id,command_key),
  FOREIGN KEY(tenant_id,membership_id) REFERENCES bm.tenant_memberships(tenant_id,id) ON DELETE RESTRICT,
  CHECK(state<>'ready' OR (artifact_bytes IS NOT NULL AND artifact_sha256 IS NOT NULL AND manifest IS NOT NULL AND completed_at IS NOT NULL))
);
CREATE INDEX customer_export_pending ON bm.customer_export_requests(available_at,created_at) WHERE state IN ('queued','preparing');
CREATE TABLE bm.customer_export_attempts (
  tenant_id uuid NOT NULL,
  export_id uuid NOT NULL,
  token uuid NOT NULL,
  attempt integer NOT NULL,
  worker_principal text NOT NULL,
  claimed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  snapshot_at timestamptz,
  snapshot_id text,
  schema_head text,
  coverage jsonb,
  rows_count bigint,
  bytes_count bigint,
  ended_at timestamptz,
  outcome text,
  PRIMARY KEY(tenant_id,export_id,token),
  FOREIGN KEY(tenant_id,export_id) REFERENCES bm.customer_export_requests(tenant_id,id) ON DELETE RESTRICT
);
CREATE TABLE bm.customer_export_snapshot_rows (
  tenant_id uuid NOT NULL,
  export_id uuid NOT NULL,
  token uuid NOT NULL,
  table_name text NOT NULL,
  ordinal bigint NOT NULL,
  data_text text NOT NULL,
  PRIMARY KEY(tenant_id,export_id,token,table_name,ordinal),
  FOREIGN KEY(tenant_id,export_id,token) REFERENCES bm.customer_export_attempts(tenant_id,export_id,token) ON DELETE RESTRICT
);
CREATE TABLE bm.customer_export_snapshot_files (
  tenant_id uuid NOT NULL,
  export_id uuid NOT NULL,
  token uuid NOT NULL,
  kind text NOT NULL CHECK(kind IN ('evidence','document')),
  object_id uuid NOT NULL,
  object_version integer NOT NULL,
  storage_provider text NOT NULL,
  storage_key text NOT NULL,
  provider_object_version text,
  byte_size bigint NOT NULL,
  checksum_sha256 text NOT NULL,
  PRIMARY KEY(tenant_id,export_id,token,kind,object_id,object_version),
  FOREIGN KEY(tenant_id,export_id,token) REFERENCES bm.customer_export_attempts(tenant_id,export_id,token) ON DELETE RESTRICT
);

INSERT INTO bm.customer_export_registry(schema_name,table_name,columns,row_scope,actor_column,excluded_fields,reason) VALUES
  ('bm','accountant_access',ARRAY['tenant_id','id','user_id','invitation_id','status','areas','show_pay_rates','ends_on','invited_by','created_at','activated_at','removed_at','updated_by','updated_at','version']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','accountant_activity',ARRAY['tenant_id','id','access_id','action','subject','recorded_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','accountant_change_seen',ARRAY['tenant_id','access_id','change_id','seen_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','accountant_downloads',ARRAY['tenant_id','id','access_id','file','location_ids','from_date','through_date','downloaded_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','accountant_mail_queue',ARRAY['tenant_id','id','access_id','reopening_id','created_at','available_at','attempts','lease_token','lease_until','settled_at','outcome','sent_through']::text[],'tenant',NULL,ARRAY['lease_token']::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','accountant_scope',ARRAY['tenant_id','access_id','legal_entity_id','location_id']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','audit_events',ARRAY['tenant_id','id','location_id','actor_id','action','record_type','record_id','record_version','details','recorded_at','actor_kind','support_grant_id','service_principal']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','bank_accounts',ARRAY['tenant_id','id','location_id','bank_name','account_type','account_number','active','created_by','created_at','updated_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','business_days',ARRAY['tenant_id','id','location_id','business_date','starts_at','ends_at','timezone_snapshot','business_day_cutoff_snapshot','currency_snapshot','currency_precision_snapshot','location_configuration_version','snapshot_version','created_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','calculation_policies',ARRAY['id','code','version','label','description','rounding_policy_id','approved_for_new_rates','created_at']::text[],'global_reference',NULL,ARRAY[]::text[],'Non-secret canonical calculation policy reference versions needed to interpret rates.'),
  ('bm','calendar_autocopy_runs',ARRAY['tenant_id','location_id','week_start','outcome','copied','skipped','schedule_version_id','ran_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','calendar_autocopy_settings',ARRAY['tenant_id','location_id','enabled','updated_by_actor_id','updated_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','calendar_day_needs',ARRAY['tenant_id','location_id','local_date','position','staff_needed','reason','updated_by_actor_id','updated_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','calendar_drafts',ARRAY['tenant_id','location_id','local_date','position','spot','action','employee_location_assignment_id','updated_by_actor_id','updated_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','calendar_pattern_shifts',ARRAY['tenant_id','location_id','pattern_id','position','label','start_time','end_time','end_day_offset','staff_needed','duties']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','calendar_patterns',ARRAY['tenant_id','location_id','id','effective_from','version','created_by_actor_id','created_at','updated_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','calendar_slot_assignments',ARRAY['tenant_id','location_id','assignment_id','local_date','position','spot','created_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','cash_movements',ARRAY['tenant_id','id','kind','from_location','from_type','to_location','to_type','cents','occurred_at','occurred_on','pnc_date','full_amount','auto','note','evidence_id','from_before','to_before','created_by','created_at','state','undone_by','undone_at','undo_reason','from_bank','to_bank']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','cash_recon_manager_off',ARRAY['tenant_id','location_id','membership_id','set_by','set_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','cash_recon_settings',ARRAY['tenant_id','location_id','start_date','ones_opening','weekend_opening','weekend_mode','auto_convert','version','created_by','created_at','updated_by','updated_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','cash_requests',ARRAY['tenant_id','request_id','actor_id','sent','saved_at','response','response_format','completed_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','cash_weekend_runs',ARRAY['tenant_id','location_id','monday','movement_id','ran_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','clock_stops',ARRAY['tenant_id','id','clock_id','location_id','membership_id','employee_location_assignment_id','source_id','kind','stopped_at','stopped_by','reason','time_log_id','created_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','closed_month_changes',ARRAY['tenant_id','id','location_id','month','business_date','reopening_id','area','record_type','record_id','operation','actor_id','before','after','changed_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','consumer_effects',ARRAY['tenant_id','consumer','event_id','effect','processed_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','customer_accounts',ARRAY['tenant_id','setup_id','version','retention_policy','created_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','customer_budget_policies',ARRAY['tenant_id','resource','limit_units','window_seconds','version','changed_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','customer_budget_policy_history',ARRAY['tenant_id','resource','version','limit_units','window_seconds','actor_user_id','command_key','intent_sha256','reason','created_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','customer_budget_reservations',ARRAY['tenant_id','id','resource','bucket_start','actor_user_id','session_id','location_id','command_key','units','state','lease_token','expires_at','created_at','updated_at']::text[],'tenant',NULL,ARRAY['lease_token','session_id']::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','customer_budget_usage',ARRAY['tenant_id','resource','bucket_start','bucket_end','used_units','reserved_units','measurement_started_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','customer_export_attempts',ARRAY['tenant_id','export_id','token','attempt','worker_principal','claimed_at','snapshot_at','snapshot_id','schema_head','coverage','rows_count','bytes_count','ended_at','outcome']::text[],'tenant',NULL,ARRAY['coverage','token']::text[],'Export attempt history and source snapshot identity; derived coverage is in this archive manifest.'),
  ('bm','customer_export_leases',ARRAY['id','tenant_id','actor_user_id','session_id','command_key','lease_token','expires_at','released_at','created_at']::text[],'tenant',NULL,ARRAY['lease_token','session_id']::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','customer_export_registry',ARRAY['schema_name','table_name','columns','row_scope','actor_column','excluded_fields','reason']::text[],'excluded',NULL,ARRAY[]::text[],'Coverage is included in the manifest, not recursively as business rows.'),
  ('bm','customer_export_requests',ARRAY['tenant_id','id','actor_user_id','membership_id','originating_session_id','command_key','format_version','state','attempts','lease_token','lease_expires_at','worker_principal','shared_lease_id','shared_lease_token','available_at','error_code','artifact_bytes','artifact_sha256','manifest','completed_at','created_at','updated_at']::text[],'tenant',NULL,ARRAY['lease_token','manifest','originating_session_id','shared_lease_token']::text[],'Customer export receipts and history; derived manifests and active credentials are omitted.'),
  ('bm','customer_export_snapshot_files',ARRAY['tenant_id','export_id','token','kind','object_id','object_version','storage_provider','storage_key','provider_object_version','byte_size','checksum_sha256']::text[],'excluded',NULL,ARRAY[]::text[],'Derived export catalog; original immutable catalogs and manifest cover these files.'),
  ('bm','customer_export_snapshot_rows',ARRAY['tenant_id','export_id','token','table_name','ordinal','data_text']::text[],'excluded',NULL,ARRAY[]::text[],'Derived export snapshot bytes, not original customer history.'),
  ('bm','customer_lifecycle_events',ARRAY['tenant_id','version','state','effective_at','grace_ends_at','actor_user_id','reason','command_key','intent_sha256','created_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','customer_setups',ARRAY['id','operator_user_id','command_key','intent','intent_sha256','owner_user_id','owner_accepted_at','expires_at','revoked_at','tenant_id','legal_entity_id','location_id','owner_membership_id','provisioned_at','created_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','delivery_channels',ARRAY['channel','available','reported_at']::text[],'excluded',NULL,ARRAY[]::text[],'Global provider availability, not customer business history.'),
  ('bm','document_fuel_snapshots',ARRAY['tenant_id','location_id','month','version','content_hash','pdf_item','xlsx_item','saved_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','document_items',ARRAY['tenant_id','id','location_id','parent_id','kind','name','object_id','visibility','locked','system','system_key','created_by','created_at','updated_by','updated_at','archived_by','archived_at','deleted_by','deleted_at','version']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','document_objects',ARRAY['tenant_id','id','storage_key','provider_object_version','byte_size','checksum_sha256','media_type','created_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','document_objects_pending',ARRAY['tenant_id','object_id','storage_key','upload_id','reserved_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','document_upload_chunks',ARRAY['tenant_id','upload_id','part','bytes']::text[],'excluded',NULL,ARRAY[]::text[],'Incomplete transient upload parts; committed originals are covered through document_objects.'),
  ('bm','document_uploads',ARRAY['tenant_id','id','location_id','parent_id','name','media_type','byte_size','visibility','chunk_size','chunks','status','item_id','created_by','created_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','durable_jobs',ARRAY['tenant_id','id','location_id','source_outbox_event_id','consumer','dedup_key','job_type','handler_version','payload','evidence_id','evidence_object_version','status','attempt_count','max_attempts','available_at','claimed_at','lease_expires_at','lease_token','claimed_by_service','succeeded_at','failed_at','quarantined_at','last_error_code','last_error_message','version','created_at','updated_at','operation_id','evidence_metadata_version']::text[],'tenant',NULL,ARRAY['lease_token']::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','ebt_contributions',ARRAY['tenant_id','location_id','id','business_day_id','shift_assignment_id','original_author_id','original_membership_id','original_author_kind','first_saved_at','version','status']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','ebt_day_shifts',ARRAY['tenant_id','location_id','business_day_id','shift_assignment_id','starts_at','ends_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','ebt_days',ARRAY['tenant_id','location_id','business_day_id','frozen_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','ebt_entries',ARRAY['tenant_id','id','location_id','business_date','position','shift_label','amount_cents','note','status','version','created_by','created_at','updated_by','updated_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','ebt_entry_photos',ARRAY['tenant_id','id','location_id','entry_id','evidence_id','status','added_by','added_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','ebt_entry_revisions',ARRAY['tenant_id','entry_id','version','action','amount_cents','note','actor_id','at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','ebt_revisions',ARRAY['tenant_id','location_id','contribution_id','version','minor_units','actor_id','status','reason','recorded_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','ebt_settings',ARRAY['tenant_id','location_id','enabled','version']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','economic_events',ARRAY['tenant_id','id','location_id','occurred_at','currency','created_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','employee_location_assignments',ARRAY['tenant_id','id','employee_membership_id','location_id','status','payroll_state','employer_workweek_group_id','active_from','active_until','version','created_at','updated_at','location_role']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','employee_location_paydays',ARRAY['tenant_id','id','location_id','employee_location_assignment_id','period_start','period_end','pay_date','workweek_policy_id','schedule_label','version','created_by_actor_id','created_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','employee_location_rates',ARRAY['tenant_id','id','location_id','employee_location_assignment_id','hourly_rate','currency','effective_from','effective_until','calculation_policy_id','version','created_by_actor_id','created_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','entry_photo_drafts',ARRAY['tenant_id','evidence_id','location_id','actor_membership_id','created_by_actor_id','created_at']::text[],'own_user','created_by_actor_id',ARRAY[]::text[],'Requesting owner only; other people retain privacy of unsubmitted forms and original pending commands.'),
  ('bm','evidence_async_operations',ARRAY['tenant_id','id','location_id','evidence_id','evidence_object_version','evidence_metadata_version','requested_by_actor_id','requested_support_grant_id','command_operation','command_idempotency_key','state','job_id','result_resource_type','result_resource_id','error_code','version','created_at','updated_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','evidence_intake_declarations',ARRAY['tenant_id','evidence_id','original_filename','declared_media_type','declared_byte_size','declared_checksum_sha256','created_by_actor_id','created_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','evidence_object_reconciliation_markers',ARRAY['tenant_id','id','evidence_id','object_version','storage_provider','storage_key','observed_byte_size','observed_checksum_sha256','provider_object_version','recorded_by_actor_id','recorded_support_grant_id','created_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','evidence_object_versions',ARRAY['tenant_id','evidence_id','object_version','original_filename','media_type','byte_size','checksum_algorithm','checksum_sha256','storage_provider','storage_key','provider_object_version','created_by_actor_id','created_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','evidence_objects',ARRAY['tenant_id','id','location_id','purpose','source_kind','sensitivity','status','current_object_version','created_by_actor_id','version','retention_record_type','retention_policy_version','archive_after','archived_at','legal_hold','created_at','updated_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','evidenced_sales',ARRAY['tenant_id','id','location_id','business_day_id','business_date','report_id','report_version','source_evidence_id','source_evidence_object_version','gross_currency','gross_minor_units','void_currency','void_minor_units','categories','submitted_by_actor_id','submitted_at','version','status','command_id']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','evidenced_sales_category_snapshots',ARRAY['tenant_id','sales_id','category_id','category_version','category_label','amount']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','first_business_bootstrap_records',ARRAY['id','tenant_id','legal_entity_id','location_id','owner_user_id','owner_membership_id','input_hash','requested_owner_email','requested_legal_name','requested_display_name','requested_location_name','requested_address_text','requested_location_type','requested_timezone','requested_currency','requested_currency_precision','requested_business_day_cutoff','requested_pnc_window_cutoff','completed_at','response']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','first_owner_enrollment_records',ARRAY['id','user_id','normalized_email','completed_at']::text[],'excluded',NULL,ARRAY[]::text[],'One-use platform enrollment records and global identity details.'),
  ('bm','form_drafts',ARRAY['tenant_id','id','user_id','location_id','form_kind','scope_key','data','revision','created_at','updated_at','expires_at']::text[],'own_user','user_id',ARRAY[]::text[],'Requesting owner only; other people retain privacy of unsubmitted forms and original pending commands.'),
  ('bm','foundation_counters',ARRAY['tenant_id','id','location_id','name','value','version','created_at','updated_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','fuel_commission_rates',ARRAY['tenant_id','location_id','product','starts_on','rate_e4','set_by','set_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','fuel_configuration_revisions',ARRAY['tenant_id','location_id','record_id','kind','version','label','active','effective_at','actor_id']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','fuel_contributions',ARRAY['tenant_id','location_id','id','worksheet_id','kind','original_author_id','first_saved_at','version','status']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','fuel_coverage_revisions',ARRAY['tenant_id','location_id','worksheet_id','id','version','delivery_version','mode','confirmed_delivery_ids','original_author_id','actor_id','first_saved_at','recorded_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','fuel_delivery_invoices',ARRAY['tenant_id','location_id','record_id','business_date','cost_state','supplier','invoice_number','due_date','lines','total_cents','note','read_state','read','read_attempts','read_requested_at','lease_token','lease_until','version','created_by','created_at','updated_by','updated_at','saved_by','saved_at']::text[],'tenant',NULL,ARRAY['lease_token']::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','fuel_earning_models',ARRAY['tenant_id','location_id','starts_on','model','set_by','set_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','fuel_grades',ARRAY['tenant_id','location_id','id','default_kind']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','fuel_ledger_days',ARRAY['tenant_id','location_id','business_date','product','sold','closing','water','opening_override','delivered_override','sold_override','version','updated_by','updated_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','fuel_ledger_deliveries',ARRAY['tenant_id','id','location_id','business_date','product','gross','net','status','version','created_by','created_at','updated_by','updated_at','record_id']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','fuel_ledger_delivery_photos',ARRAY['tenant_id','id','location_id','record_id','evidence_id','status','added_by','added_at','removed_by','removed_at','kind','needs_review']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','fuel_ledger_edits',ARRAY['tenant_id','id','location_id','business_date','product','field','original','value','edited_by','edited_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','fuel_ledger_months',ARRAY['tenant_id','id','location_id','month','product','explanation','version','updated_by','updated_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','fuel_ledger_settings',ARRAY['tenant_id','location_id','version','diesel_enabled','mid_mode','regular_capacity','premium_capacity','diesel_capacity','mid_capacity','updated_by','updated_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','fuel_ledger_starts',ARRAY['tenant_id','location_id','product','start_date','opening','set_by','set_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','fuel_revisions',ARRAY['tenant_id','location_id','contribution_id','version','gallons','occurred_at','shift_assignment_id','notes','reason','actor_id','source','status','recorded_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','fuel_tank_capacity',ARRAY['tenant_id','location_id','tank_id','capacity_gallons','version','updated_by_actor_id','updated_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','fuel_tanks',ARRAY['tenant_id','location_id','id','grade_id']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','fuel_worksheets',ARRAY['tenant_id','location_id','id','business_day_id','business_date','grade_id','tank_id','version','delivery_version','created_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','guest_passes',ARRAY['tenant_id','id','location_id','first_name','last_name','email','user_id','invitation_id','period_from','period_to','days','starts_at','ends_at','hourly_rate','status','membership_id','assignment_id','grant_ids','ended_at','end_reason','clock_closed','created_by','created_by_membership','version','created_at','updated_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','idempotency_records',ARRAY['tenant_id','actor_id','operation','idempotency_key','request_hash','status','response','created_at','completed_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','job_attempts',ARRAY['tenant_id','job_id','attempt_number','lease_token','worker_service','claimed_at','lease_expires_at','completed_at','outcome','error_code','error_message']::text[],'tenant',NULL,ARRAY['lease_token']::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','job_enqueue_receipts',ARRAY['tenant_id','outbox_event_id','consumer','job_id','enqueued_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','legal_entities',ARRAY['tenant_id','id','name','version','created_at','updated_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','location_amount_limits',ARRAY['tenant_id','location_id','large_amount_minor_units','version','updated_by_actor_id','updated_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','location_cash_settings',ARRAY['tenant_id','location_id','alert_over_minor_units','pnc_safe_label','reg_safe_label','liquid_cash_label','version','updated_by_actor_id','updated_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','location_entry_photo_rule',ARRAY['tenant_id','location_id','required','version','updated_by_actor_id','updated_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','location_hours_settings',ARRAY['tenant_id','location_id','on_time_minutes','clock_in_reminder_minutes','clock_out_reminder_minutes','version','updated_by','updated_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','location_lifecycle_facts',ARRAY['tenant_id','location_id','effective_at','state','recorded_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','location_pay_settings',ARRAY['tenant_id','location_id','overtime_enabled','overtime_after_hours','overtime_multiplier','default_frequency','default_pay_weekday','default_anchor','version','updated_by','updated_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','location_payout_policies',ARRAY['tenant_id','location_id','check_number_required','version','created_at','updated_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','location_pnc_reporting_policies',ARRAY['tenant_id','location_id','effective_from','cutoff_local_time','tolerance_minor_units','version','created_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','location_rate_managers',ARRAY['tenant_id','location_id','membership_id','granted_by','granted_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','location_settings_revisions',ARRAY['tenant_id','location_id','version','actor_id','support_grant_id','snapshot','recorded_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','location_shift_access',ARRAY['tenant_id','location_id','shift_only','grace_minutes','switched_on_at','version','updated_by_actor_id','updated_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','location_shift_templates',ARRAY['tenant_id','id','location_id','name','local_start_time','local_end_time','end_day_offset','grace_before_seconds','grace_after_seconds','version','created_by_actor_id','created_at','updated_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','locations',ARRAY['tenant_id','id','legal_entity_id','name','location_type','timezone','currency','currency_precision','pnc_window_cutoff','business_day_cutoff','version','created_at','updated_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','lottery_cells',ARRAY['tenant_id','id','location_id','cell_number','added_on','removed_on','created_by','created_at','removed_by']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','lottery_closings',ARRAY['tenant_id','location_id','pack_id','business_date','closing_number','entered_by','entered_at','updated_by','updated_at','version']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','lottery_contributions',ARRAY['tenant_id','location_id','id','business_day_id','shift_assignment_id','component','field','original_author_id','original_membership_id','original_author_kind','first_saved_at','version','status']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','lottery_day_photos',ARRAY['tenant_id','id','location_id','day_id','kind','evidence_id','status','added_by','added_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','lottery_day_revisions',ARRAY['tenant_id','day_id','version','lines','actor_id','at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','lottery_days',ARRAY['tenant_id','id','location_id','business_date','lotto_register','lotto_actual','scratch_register','payout_register','payout_actual','version','created_by','created_at','updated_by','updated_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','lottery_packs',ARRAY['tenant_id','id','location_id','cell_id','game_name','book_number','ticket_cents','opening_number','direction','started_on','ended_on','end_number','end_reason','version','created_by','created_at','updated_by','updated_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','lottery_revisions',ARRAY['tenant_id','location_id','contribution_id','version','minor_units','actor_id','status','reason','recorded_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','lottery_settings',ARRAY['tenant_id','location_id','enabled','version','carry_over']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','manager_access_off',ARRAY['tenant_id','location_id','membership_id','area','set_by','set_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','manager_invite_on',ARRAY['tenant_id','location_id','membership_id','set_by','set_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','month_close_settings',ARRAY['tenant_id','starts_with','started_by','started_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','month_copies',ARRAY['tenant_id','id','location_id','month','version','reopening_id','profile','areas','show_pay_rates','closed_at','status','attempts','lease_token','lease_until','frozen_at','files','sha256','provisional','missing','provenance','source_copy_id','projection']::text[],'tenant',NULL,ARRAY['lease_token']::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','month_copy_start',ARRAY['only_row','starts_at']::text[],'excluded',NULL,ARRAY[]::text[],'Global worker activation configuration.'),
  ('bm','month_reopenings',ARRAY['tenant_id','id','location_id','month','reason','managers_may_fix','opened_by','opened_at','ends_at','closed_at','closed_by']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','notification_attempts',ARRAY['tenant_id','dispatch_id','attempt','lease_token','worker_principal','started_at','outcome']::text[],'tenant',NULL,ARRAY['lease_token']::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','notification_calendars',ARRAY['tenant_id','location_id','next_date']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','notification_dispatches',ARRAY['tenant_id','id','notification_id','channel','subscription_id','status','attempts','available_at','lease_token','lease_expires_at','worker_principal','outcome_code']::text[],'tenant',NULL,ARRAY['lease_token']::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','notification_inbox',ARRAY['tenant_id','id','sequence','recipient_id','location_id','source_key','event_id','kind','target_type','target_id','actor','created_at','read','read_at']::text[],'own_membership','recipient_id',ARRAY[]::text[],'Requesting owner only; other peoples private notification preferences and inbox are excluded.'),
  ('bm','notification_preferences',ARRAY['tenant_id','recipient_id','version','push_opt_in','email_fallback']::text[],'own_membership','recipient_id',ARRAY[]::text[],'Requesting owner only; other peoples private notification preferences and inbox are excluded.'),
  ('bm','notification_subscriptions',ARRAY['tenant_id','recipient_id','id','endpoint','p256dh','auth','session_id','active']::text[],'excluded',NULL,ARRAY['session_id']::text[],'Private device endpoints and push credentials; no business history.'),
  ('bm','notification_void_dirty',ARRAY['tenant_id','business_day_id','available_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','notification_void_summaries',ARRAY['tenant_id','id','location_id','business_day_id','version','report_id','sales_id','created_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','operation_record_revisions',ARRAY['tenant_id','id','location_id','operation_record_id','version','predecessor_revision_id','actor_user_id','actor_kind','support_grant_id','saved_at','state','change','business_day_id','occurred_at','source_utc_offset_minutes','employee_location_assignment_id','permission_grant_id','permission_grant_version','work_authority_kind','work_authority_id','work_authority_version','asserted_shift_assignment_id','command_id','notes']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','operation_records',ARRAY['tenant_id','id','location_id','kind','economic_event_id','original_author_kind','original_author_id','first_saved_at','source_kind','current_revision_id','current_version','current_state','retention_record_type','retention_policy_version','created_at','updated_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','operation_revision_evidence',ARRAY['tenant_id','location_id','operation_revision_id','evidence_id','evidence_object_version','linked_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','outbox_deliveries',ARRAY['tenant_id','event_id','consumer','status','attempt_count','available_at','locked_at','processed_at','last_error','max_attempts','failed_at','quarantined_at','lease_token','lease_expires_at','claimed_by_service']::text[],'tenant',NULL,ARRAY['lease_token']::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','outbox_events',ARRAY['tenant_id','id','location_id','aggregate_type','aggregate_id','aggregate_version','event_type','schema_version','payload','occurred_at','recovery_operation_id','recovery_source_event_id','actor','causation_id']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','owner_confirmations',ARRAY['tenant_id','id','location_id','kind','target_type','target_id','actor_membership_id','status','created_at','resolved_at','resolved_by_membership_id','resolution_reason']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','pay_guard_pending',ARRAY['txid','tenant_id','location_id','rel','month','from_date','through_date','before_minor','actor_id','by_worker']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','pay_policy_history',ARRAY['tenant_id','location_id','effective_from','overtime_enabled','overtime_after_hours','overtime_multiplier','on_time_minutes','recorded_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','pay_rates',ARRAY['tenant_id','id','location_id','employee_location_assignment_id','hourly_rate','effective_from','created_by','created_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','pay_schedule_history',ARRAY['tenant_id','employee_location_assignment_id','effective_from','frequency','pay_weekday','anchor_date','recorded_by','recorded_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','pay_schedules',ARRAY['tenant_id','employee_location_assignment_id','location_id','frequency','pay_weekday','anchor_date','version','updated_by','updated_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','payout_cancellations',ARRAY['tenant_id','operation_revision_id','operation_record_id','location_id','cancelled_at','cancelled_by_actor_id','actor_kind','support_grant_id','reason']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','payout_read_snapshot_rows',ARRAY['tenant_id','snapshot_id','location_id','business_day_id','operation_record_id','operation_revision_id','occurred_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','payout_read_snapshots',ARRAY['tenant_id','id','location_id','business_day_id','business_date','as_of','head_fence','actor_id','membership_id','support_grant_id','effective_limit','complete_filter','operations_authority_id','operations_authority_version','payroll_projection_authority_id','payroll_projection_authority_version','employee_authority_id','employee_authority_version','created_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','payout_revisions',ARRAY['tenant_id','operation_revision_id','operation_record_id','location_id','business_day_id','occurred_at','method','purpose','amount_minor_units','currency','vendor_id','other_vendor_name_snapshot','invoice_number','check_number','pay_subject_id']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','payroll_advance_repayments',ARRAY['tenant_id','id','location_id','advance_id','amount_minor_units','currency','actual_repayment_at','recorded_at','recorded_by_actor_id','reversed_at','reversed_by_actor_id','reversal_reason','how','pay_period_id','note']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','payroll_advance_revisions',ARRAY['tenant_id','id','advance_id','version','actor_user_id','actor_kind','action','reason','saved_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','payroll_advances',ARRAY['tenant_id','id','location_id','employee_location_assignment_id','subject_membership_id','source','state','requested_amount_minor_units','approved_amount_minor_units','currency','requested_date','requested_by_actor_id','decided_by_actor_id','decided_at','version','created_at','updated_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','payroll_payment_allocations',ARRAY['tenant_id','id','location_id','employee_location_assignment_id','currency','amount_minor_units','payment_event_id','payout_record_id','payout_version','pay_period_id','advance_id','status','recorded_by_actor_id','recorded_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','payroll_payout_allocation_state',ARRAY['tenant_id','payout_record_id','allocated_minor_units']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','permanent_vendor_lifecycle_facts',ARRAY['tenant_id','vendor_id','effective_at','state','recorded_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','permanent_vendor_location_lifecycle_facts',ARRAY['tenant_id','vendor_id','location_id','effective_at','state','recorded_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','permanent_vendor_locations',ARRAY['tenant_id','vendor_id','location_id','linked_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','permanent_vendors',ARRAY['tenant_id','id','name','created_by_actor_id','created_by_support_grant_id','version','created_at','normalized_name']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','permission_grants',ARRAY['tenant_id','id','membership_id','location_id','feature','actions','fields','can_delegate','granted_by_membership_id','grant_source','starts_at','ends_at','revoked_at','version','created_at','assignment_default','operations_preset']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','personal_entry_evidence_bindings',ARRAY['tenant_id','evidence_id','operation_record_id','actor_membership_id','created_by_actor_id','created_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','personal_schedule_projection_versions',ARRAY['tenant_id','membership_id','version','updated_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','pnc_auto_post_settings',ARRAY['tenant_id','location_id','enabled','version','updated_by_actor_id','updated_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','pnc_auto_posts',ARRAY['tenant_id','report_id','location_id','window_id','candidate_id','local_date','currency','report_total','safe_drop_total','safe_drop_revisions','posted_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','pnc_candidate_revisions',ARRAY['tenant_id','candidate_id','version','status','fields','field_evidence','validation_reasons','processor_id','processor_kind','support_grant_id','parser_version','schema_version','run_id','matched_report_id','recorded_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','pnc_candidates',ARRAY['tenant_id','id','location_id','source_version','evidence_id','evidence_version','checksum_sha256','submitted_by','submitted_at','shift_assignment_id','replaces_report_id','expected_replaced_version','override_note']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','pnc_capture_authorities',ARRAY['tenant_id','job_id','location_id','candidate_id','actor_id','actor_kind','membership_id','support_grant_id','originating_session_id','evidence_id','evidence_version','checksum_sha256','source_version','shift_assignment_id','required_action','source_event_id','accepted_payload','captured_at']::text[],'tenant',NULL,ARRAY['originating_session_id']::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','pnc_cashier_links',ARRAY['tenant_id','location_id','printed_name','membership_id']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','pnc_comparison_epochs',ARRAY['tenant_id','location_id','version']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','pnc_comparison_heads',ARRAY['tenant_id','window_id','run_id']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','pnc_comparison_requests',ARRAY['tenant_id','id','location_id','window_id','actor_id','membership_id','support_grant_id','originating_session_id','input_epoch','command','inputs','accepted_at']::text[],'tenant',NULL,ARRAY['originating_session_id']::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','pnc_comparison_runs',ARRAY['tenant_id','id','location_id','window_id','request_id','version','supersedes_id','result','completed_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','pnc_day_reasons',ARRAY['tenant_id','location_id','receipt_date','reason','written_by','written_at','version','receipt_id','receipt_cents','dropped_cents','comparison']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','pnc_image_extractions',ARRAY['tenant_id','candidate_id','job_id','extraction','recorded_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','pnc_machines',ARRAY['tenant_id','id','location_id','label','external_reference','active_from','active_until','version','created_at','updated_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','pnc_receipts',ARRAY['tenant_id','id','location_id','candidate_id','evidence_id','evidence_version','submitted_by','submitted_manager','submitted_at','state','problem','receipt_date','report_number','total_cents','cashiers','typed_by','typed_at','sent_at','saved_at','version','chosen_date']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','pnc_report_heads',ARRAY['tenant_id','window_id','report_id']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','pnc_reports',ARRAY['tenant_id','id','location_id','window_id','version','candidate_id','candidate_version','supersedes_id','recorded_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','pnc_site_settings',ARRAY['tenant_id','location_id','site_name','safe_serial','source_version']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','pnc_source_revisions',ARRAY['tenant_id','location_id','version','machine_id','machine_version','printed_identifier','allow_missing_identifier','mapping_evidence_id','mapping_evidence_version','approved_by','approval_note','recorded_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','pnc_windows',ARRAY['tenant_id','id','location_id','machine_id','source_version','timezone','local_start_date','cutoff_local_time','starts_at','ends_at','currency','policy_effective_from','policy_version']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','pos_doc_photos',ARRAY['tenant_id','doc_id','position','evidence_id']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','pos_docs',ARRAY['tenant_id','id','location_id','kind','business_date','shift_position','shift_label','register_no','shift_assignment_id','submitted_by','submitted_membership','submitted_at','not_used','read_state','read_problem','read_attempts','lease_token','lease_until','read_at','reading','read_values','fixed_values','fixed_by','fixed_at','review','reviewed_by','reviewed_at','flag_note','is_current','replaced_at','version','fix_note','candidate','candidate_for','decided_by','decided_at','decide_note']::text[],'tenant',NULL,ARRAY['lease_token']::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','pos_fuel_names',ARRAY['tenant_id','location_id','printed','grade','set_by_person','updated_by','updated_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','pos_registers',ARRAY['tenant_id','location_id','shift_position','register_no','pos_number','required']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','pos_report_reminders',ARRAY['tenant_id','id','location_id','kind','business_date','shift_assignment_id','created_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','pos_reports',ARRAY['tenant_id','id','location_id','business_day_id','business_date','version','evidence_id','evidence_object_version','submitted_by_actor_id','submitted_at','shift_assignment_id','supersedes_id','receipt','review','is_current','override_note','command_id','created_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','pos_settings',ARRAY['tenant_id','location_id','till_on','alert_minor_units','version','updated_by','updated_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','problem_reports',ARRAY['id','created_at','reporter_user_id','tenant_id','location_id','request_ids','idempotency_key_sha256','route','observed_status','app_version','description']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','qb_apps',ARRAY['tenant_id','environment','client_id','client_secret_enc','updated_by','updated_at']::text[],'tenant',NULL,ARRAY['client_secret_enc']::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','qb_connections',ARRAY['tenant_id','id','location_id','access_id','environment','realm_id','company_name','access_enc','refresh_enc','access_expires_at','refresh_expires_at','status','connected_by','connected_at','ended_at','ended_by','ended_reason','last_error']::text[],'tenant',NULL,ARRAY['access_enc','refresh_enc']::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','qb_entries',ARRAY['tenant_id','connection_id','doc_key','month','qb_id','sync_token','hash','saved_at','doc_number']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','qb_exports',ARRAY['tenant_id','id','access_id','location_id','month','kind','entries','downloaded_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','qb_locations',ARRAY['tenant_id','location_id','entry_per','auto_send','send_from','accounts','updated_by','updated_at','approved_realm_id','approved_environment','approved_company','approved_by','approved_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','qb_oauth_states',ARRAY['state_hash','tenant_id','access_id','location_id','user_id','created_at','used_at']::text[],'excluded',NULL,ARRAY[]::text[],'Ephemeral authentication and OAuth state.'),
  ('bm','qb_sends',ARRAY['tenant_id','id','connection_id','location_id','month','kind','status','by_user','started_at','finished_at','counts','error','source_hash','plan_hash','needs_approval','approved_by']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','qb_switches',ARRAY['only_row','sending_paused','reason','changed_at','change_files_paused']::text[],'excluded',NULL,ARRAY[]::text[],'Global operator integration switches.'),
  ('bm','register_activity',ARRAY['tenant_id','id','connection_id','device_id','at','kind','detail','by_user']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','register_connections',ARRAY['tenant_id','id','location_id','system','collector','label','state','settings','secrets_enc','secret_names','version','created_by','created_at','updated_by','updated_at']::text[],'tenant',NULL,ARRAY['secrets_enc']::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','register_devices',ARRAY['tenant_id','id','connection_id','token_hash','name','agent_version','platform','paired_at','paired_by','last_seen_at','last_status','last_error','revoked_at','revoked_by']::text[],'tenant',NULL,ARRAY['token_hash']::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','register_documents',ARRAY['tenant_id','connection_id','doc_key','content_hash','device_id','received_at','transactions','problem']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','register_pairing_codes',ARRAY['code_hash','tenant_id','connection_id','created_by','created_at','expires_at','used_at','withdrawn_at']::text[],'tenant',NULL,ARRAY['code_hash']::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','register_transactions',ARRAY['tenant_id','id','location_id','connection_id','source_key','occurred_at','business_date','kind','register_id','cashier_id','total_minor','tax_minor','lines','tenders','received_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','reporting_dirty',ARRAY['tenant_id','series_id','event_id']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','reporting_inputs',ARRAY['tenant_id','report_id','ordinal','data']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','reporting_requests',ARRAY['tenant_id','id','series_id','accepted_at','originating_session_id','result_id']::text[],'tenant',NULL,ARRAY['originating_session_id']::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','reporting_revisions',ARRAY['tenant_id','id','series_id','version','supersedes_id','snapshot_at','generated_at','summary','metadata_policy_version']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','reporting_rows',ARRAY['tenant_id','report_id','ordinal','data']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','reporting_series',ARRAY['tenant_id','id','actor_id','session_id','support_grant_id','command','scope','latest_revision_id','revision_pending']::text[],'tenant',NULL,ARRAY['session_id']::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','request_traces',ARRAY['request_id','recorded_at','method','route','status','duration_ms','outcome','release','idempotency_key_sha256']::text[],'excluded',NULL,ARRAY[]::text[],'Global technical traces with no reliable customer scope.'),
  ('bm','retention_policies',ARRAY['tenant_id','record_type','active_years','archive_after_active_period','automatic_deletion','version','created_at','updated_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','safe_drop_cancellations',ARRAY['tenant_id','operation_revision_id','operation_record_id','location_id','cancelled_at','cancelled_by_actor_id','actor_kind','support_grant_id','reason']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','safe_drop_revisions',ARRAY['tenant_id','operation_revision_id','operation_record_id','location_id','business_day_id','category','amount_minor_units','currency','occurred_at','pnc_machine_id','pnc_machine_version','pnc_machine_label_snapshot','pnc_machine_external_reference_snapshot','pnc_machine_active_from_snapshot','pnc_machine_active_until_snapshot']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','sales_categories',ARRAY['tenant_id','id','current_version','label','active','created_by_actor_id','created_at','updated_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','sales_category_availability_history',ARRAY['tenant_id','category_id','location_id','version','available','changed_by_actor_id','changed_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','sales_category_location_availability',ARRAY['tenant_id','category_id','location_id','available','version','updated_by_actor_id','updated_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','sales_category_versions',ARRAY['tenant_id','category_id','version','label','active','changed_by_actor_id','changed_at','change_kind']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','sales_history',ARRAY['tenant_id','upload_id','location_id','period','period_start','inside_cents','gas_cents','gal_regular','gal_mid','gal_premium','gal_diesel']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','sales_history_uploads',ARRAY['tenant_id','id','filename','row_count','status','created_by','created_at','undone_by','undone_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','schedule_configuration_snapshots',ARRAY['tenant_id','id','location_id','timezone','location_version','settings_version','grace_before_seconds','grace_after_seconds','created_by_actor_id','created_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','schedule_draft_assignment_intents',ARRAY['tenant_id','id','location_id','schedule_version_id','subject_membership_id','location_shift_template_id','weekdays','ordinal','created_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','schedule_draft_intents',ARRAY['tenant_id','schedule_version_id','location_id','from_date','through_date','timezone_snapshot','created_by_actor_id','created_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','schedule_location_settings',ARRAY['tenant_id','location_id','default_grace_before_seconds','default_grace_after_seconds','version','updated_by_actor_id','created_at','updated_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','schedule_overrides',ARRAY['tenant_id','id','location_id','schedule_version_id','target_assignment_id','target_local_date','resulting_assignment_id','reason','status','version','approved_by_actor_id','revoked_by_actor_id','revoked_at','created_at','updated_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','schedule_publication_review_receipts',ARRAY['tenant_id','id','actor_id','membership_id','support_grant_id','location_id','draft_schedule_version_id','draft_schedule_version','published_schedule_version_id','published_schedule_version','proposal_hash','impact_hash','issued_at','expires_at','consumed_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','schedule_versions',ARRAY['tenant_id','id','location_id','configuration_snapshot_id','based_on_published_schedule_version_id','label','status','version','superseded_by_schedule_version_id','created_by_actor_id','published_by_actor_id','published_at','created_at','updated_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','shift_assignment_responsibilities',ARRAY['tenant_id','location_id','shift_assignment_id','responsibility']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','shift_assignments',ARRAY['tenant_id','id','location_id','employee_location_assignment_id','schedule_version_id','configuration_snapshot_id','source_shift_template_id','local_assignment_date','local_start_at','local_end_at','resolved_start_at','resolved_end_at','timezone_snapshot','start_utc_offset_seconds','end_utc_offset_seconds','grace_before_seconds','grace_after_seconds','state','version','supersedes_assignment_id','superseded_by_assignment_id','overlap_approved_by_actor_id','overlap_approved_at','created_by_actor_id','published_by_actor_id','published_at','revoked_by_actor_id','revoked_at','created_at','updated_at','source_location_shift_template_id']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','shift_removals',ARRAY['tenant_id','assignment_id','location_id','removed_by_actor_id','removed_at','reason']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','shift_template_responsibilities',ARRAY['tenant_id','location_id','shift_template_id','responsibility']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','shift_templates',ARRAY['tenant_id','id','location_id','schedule_version_id','label','role_label','local_start_time','local_end_time','end_day_offset','recurrence_days','recurrence_start_date','recurrence_end_date','version','created_by_actor_id','created_at','updated_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','submission_intents',ARRAY['tenant_id','id','user_id','location_id','form_kind','method','path','body','body_sha256','idempotency_key','confirm_large','state','last_status','created_at','resolved_at','scope_legacy']::text[],'own_user','user_id',ARRAY[]::text[],'Requesting owner only; other people retain privacy of unsubmitted forms and original pending commands.'),
  ('bm','support_grant_history',ARRAY['tenant_id','id','support_grant_id','actor_user_id','action','snapshot','recorded_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','support_grants',ARRAY['tenant_id','id','administrator_user_id','mode','locations','features','actions','fields','starts_at','ends_at','status','requested_by_user_id','requested_at','approved_by_membership_id','approved_at','revoked_by_membership_id','revoked_at','supersedes_grant_id','version','created_at','updated_at','record_types','public_actions','public_fields','notes','scope_contract_version','revoked_by_user_id','revoked_actor_kind']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','support_invitations',ARRAY['tenant_id','id','administrator_user_id','location_ids','mode','record_types','public_actions','public_fields','requested_starts_at','requested_ends_at','notes','token_hash','state','version','issued_by_membership_id','issued_at','expires_at','revoked_at','redeemed_at','support_grant_id']::text[],'tenant',NULL,ARRAY['token_hash']::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','temporary_coverage_grants',ARRAY['tenant_id','id','location_id','employee_location_assignment_id','starts_at','ends_at','allowed_actions','allowed_responsibilities','reason','status','version','supersedes_grant_id','superseded_by_grant_id','overlap_approved_by_actor_id','overlap_approved_at','approved_by_actor_id','revoked_by_actor_id','revoked_at','created_at','updated_at','allowed_fields','subject_membership_id']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','tenant_memberships',ARRAY['tenant_id','id','user_id','role','status','protected_primary','version','activated_at','revoked_at','created_at','updated_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','tenant_settings',ARRAY['tenant_id','key','value','version','created_at','updated_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','tenants',ARRAY['id','name','version','created_at','updated_at']::text[],'tenant_header',NULL,ARRAY[]::text[],'Only the selected customer header.'),
  ('bm','time_log_breaks',ARRAY['tenant_id','time_log_revision_id','ordinal','starts_at','ends_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','time_log_revisions',ARRAY['tenant_id','id','time_log_id','location_id','employee_location_assignment_id','subject_membership_id','version','predecessor_revision_id','actor_user_id','actor_kind','support_grant_id','saved_at','starts_at','ends_at','source_utc_offset_minutes','business_day_id','monday_week','shift_assignment_id','planned_start','planned_end','worked_seconds','worked_whole_minutes','worked_remaining_seconds','flags','notes','change','state','command_id']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','time_logs',ARRAY['tenant_id','id','location_id','employee_location_assignment_id','subject_membership_id','original_author_id','original_author_kind','first_saved_at','editable_until','current_revision_id','current_version','current_state','authorization_basis','schedule_authority_id','unscheduled_work_id','created_at','updated_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','timekeeping_cursor_secret',ARRAY['singleton','secret']::text[],'excluded',NULL,ARRAY[]::text[],'Cursor-signing secret.'),
  ('bm','timekeeping_list_fences',ARRAY['tenant_id','scope_kind','scope_id','family','nonce']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','unscheduled_work',ARRAY['tenant_id','id','location_id','employee_location_assignment_id','subject_membership_id','original_author_id','original_author_kind','first_saved_at','editable_until','current_revision_id','current_version','current_state','approved_time_log_id','created_at','updated_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','unscheduled_work_breaks',ARRAY['tenant_id','unscheduled_work_revision_id','ordinal','starts_at','ends_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','unscheduled_work_revisions',ARRAY['tenant_id','id','unscheduled_work_id','location_id','employee_location_assignment_id','subject_membership_id','version','predecessor_revision_id','actor_user_id','actor_kind','support_grant_id','saved_at','starts_at','ends_at','source_utc_offset_minutes','business_day_id','monday_week','reason','state','reviewed_by','reviewed_at','review_notes','approved_time_log_id','change','command_id']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','user_enrollment_commands',ARRAY['tenant_id','actor_id','operation','idempotency_key','request_hash','response','created_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','user_enrollment_invitations',ARRAY['tenant_id','id','recipient_email','intended_role','token_hash','issued_by_membership_id','expires_at','revoked_at','redeemed_at','redeemed_by_user_id','membership_id','version','created_at','updated_at','location_id','accountant_access_id']::text[],'tenant',NULL,ARRAY['token_hash']::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','work_clocks',ARRAY['tenant_id','id','location_id','membership_id','employee_location_assignment_id','kind','source_id','source_starts_at','source_ends_at','started_at','break_started_at','breaks','stopped_at','status','version','created_at','updated_at','clocked_out_at']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm','worker_failure_resolutions',ARRAY['tenant_id','kind','record_key','resolved_at','resolved_by','reason']::text[],'tenant',NULL,ARRAY[]::text[],'Complete customer-scoped business records, including all retained revisions and states.'),
  ('bm_auth','accounts',ARRAY['id','user_id','account_id','provider_id','access_token','refresh_token','id_token','access_token_expires_at','refresh_token_expires_at','scope','password','created_at','updated_at']::text[],'excluded',NULL,ARRAY[]::text[],'Global authentication, credentials, device/session security or platform identity data.'),
  ('bm_auth','passkeys',ARRAY['id','user_id','name','public_key','credential_id','counter','device_type','backed_up','transports','aaguid','created_at']::text[],'excluded',NULL,ARRAY[]::text[],'Global authentication, credentials, device/session security or platform identity data.'),
  ('bm_auth','platform_administrators',ARRAY['user_id','status','created_at','updated_at']::text[],'excluded',NULL,ARRAY[]::text[],'Global authentication, credentials, device/session security or platform identity data.'),
  ('bm_auth','pnc_capture_invalidations',ARRAY['originating_session_id','actor_id','security_event_id','invalidated_at']::text[],'excluded',NULL,ARRAY['originating_session_id']::text[],'Global authentication, credentials, device/session security or platform identity data.'),
  ('bm_auth','rate_limits',ARRAY['id','key','count','last_request']::text[],'excluded',NULL,ARRAY[]::text[],'Global authentication, credentials, device/session security or platform identity data.'),
  ('bm_auth','security_events',ARRAY['id','actor_user_id','subject_user_id','action','details','recorded_at']::text[],'excluded',NULL,ARRAY[]::text[],'Global authentication, credentials, device/session security or platform identity data.'),
  ('bm_auth','sessions',ARRAY['id','user_id','token','expires_at','ip_address','user_agent','auth_method','authenticated_at','selected_tenant_id','selected_support_grant_id','created_at','updated_at']::text[],'excluded',NULL,ARRAY[]::text[],'Global authentication, credentials, device/session security or platform identity data.'),
  ('bm_auth','users',ARRAY['id','name','email','email_verified','image','status','created_at','updated_at']::text[],'member_profiles',NULL,ARRAY['created_at','email_verified','image','status','updated_at']::text[],'Only id, name and email for identities with this customer membership; no other-customer memberships or global account state.'),
  ('bm_auth','verifications',ARRAY['id','identifier','value','expires_at','created_at','updated_at']::text[],'excluded',NULL,ARRAY[]::text[],'Global authentication, credentials, device/session security or platform identity data.');

-- Every relation and column is explicitly classified. New schema must update
-- coverage in its migration; otherwise capture refuses rather than omit data
-- or accidentally export a newly added credential column.
CREATE FUNCTION bm.customer_export_assert_coverage() RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF EXISTS(
    SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    LEFT JOIN bm.customer_export_registry r ON r.schema_name=n.nspname AND r.table_name=c.relname
    WHERE n.nspname IN ('bm','bm_auth') AND c.relkind IN ('r','p')
      AND (r.table_name IS NULL OR r.columns IS DISTINCT FROM
        ARRAY(SELECT a.attname::text FROM pg_attribute a WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped ORDER BY a.attnum))
  ) THEN RAISE EXCEPTION 'Customer export coverage requires schema classification' USING ERRCODE='BM503'; END IF;
END $$;

-- Encode every PostgreSQL numeric value as an exact decimal string, including
-- nested financial JSON. Do not pass business rows through JavaScript JSON.parse.
CREATE FUNCTION bm.customer_export_exact(value jsonb) RETURNS jsonb
LANGUAGE plpgsql IMMUTABLE SET search_path=pg_catalog AS $$
DECLARE result jsonb;
BEGIN
  CASE jsonb_typeof(value)
    WHEN 'number' THEN RETURN to_jsonb(value#>>'{}');
    WHEN 'array' THEN
      SELECT COALESCE(jsonb_agg(bm.customer_export_exact(x.v) ORDER BY x.n),'[]'::jsonb) INTO result
        FROM jsonb_array_elements(value) WITH ORDINALITY x(v,n);
      RETURN result;
    WHEN 'object' THEN
      SELECT COALESCE(jsonb_object_agg(x.k,bm.customer_export_exact(x.v)),'{}'::jsonb) INTO result
        FROM jsonb_each(value) x(k,v) WHERE x.k NOT IN ('secret','password','access_token','refresh_token','id_token','lease_token');
      RETURN result;
    ELSE RETURN value;
  END CASE;
END $$;

DO $rls$ DECLARE item record; tab text; BEGIN
  FOR item IN SELECT * FROM bm.customer_export_registry WHERE row_scope<>'excluded' LOOP
    EXECUTE format('GRANT SELECT ON %I.%I TO bm_bootstrap_owner',item.schema_name,item.table_name);
    IF item.schema_name='bm' AND 'tenant_id'=ANY(item.columns) THEN
      EXECUTE format('CREATE POLICY customer_export_reader ON %I.%I FOR SELECT TO bm_bootstrap_owner USING(tenant_id=NULLIF(current_setting(''app.customer_export_tenant'',true),'''')::uuid)',item.schema_name,item.table_name);
    ELSIF item.row_scope='tenant_header' THEN
      EXECUTE format('CREATE POLICY customer_export_reader ON %I.%I FOR SELECT TO bm_bootstrap_owner USING(id=NULLIF(current_setting(''app.customer_export_tenant'',true),'''')::uuid)',item.schema_name,item.table_name);
    ELSIF item.row_scope='global_reference' THEN
      EXECUTE format('CREATE POLICY customer_export_reader ON %I.%I FOR SELECT TO bm_bootstrap_owner USING(true)',item.schema_name,item.table_name);
    END IF;
  END LOOP;
  FOREACH tab IN ARRAY ARRAY['customer_export_registry','customer_export_requests','customer_export_attempts','customer_export_snapshot_rows','customer_export_snapshot_files'] LOOP
    EXECUTE format('ALTER TABLE bm.%I ENABLE ROW LEVEL SECURITY',tab);
    EXECUTE format('ALTER TABLE bm.%I FORCE ROW LEVEL SECURITY',tab);
    EXECUTE format('REVOKE ALL ON bm.%I FROM PUBLIC,bm_app,bm_worker,bm_bootstrap_executor',tab);
    EXECUTE format('CREATE POLICY customer_export_executor ON bm.%I TO bm_bootstrap_owner USING(true) WITH CHECK(true)',tab);
    EXECUTE format('GRANT SELECT,INSERT,UPDATE ON bm.%I TO bm_bootstrap_owner',tab);
  END LOOP;
END $rls$;
GRANT INSERT ON bm.audit_events TO bm_bootstrap_owner;
GRANT SELECT,UPDATE(released_at) ON bm.customer_export_leases TO bm_bootstrap_owner;
GRANT USAGE ON SCHEMA bm_migrations TO bm_bootstrap_owner;
GRANT SELECT ON bm_migrations.applied TO bm_bootstrap_owner;

-- EXPORT_COMMANDS
CREATE FUNCTION bm.customer_export_context(sid uuid,expected_tenant uuid DEFAULT NULL)
RETURNS TABLE(tenant_id uuid,actor_id uuid,membership_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE s record; member uuid;
BEGIN
  SELECT x.selected_tenant_id,x.user_id INTO s FROM bm_auth.sessions x
    WHERE x.id=sid AND x.selected_tenant_id IS NOT NULL AND x.selected_support_grant_id IS NULL
      AND x.auth_method IN ('email_otp','passkey') AND x.authenticated_at<=clock_timestamp() AND x.expires_at>clock_timestamp()
      AND (expected_tenant IS NULL OR x.selected_tenant_id=expected_tenant) FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Customer export unavailable' USING ERRCODE='BM404'; END IF;
  PERFORM u.id FROM bm_auth.users u WHERE u.id=s.user_id AND u.status='active' AND u.email_verified FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Customer export unavailable' USING ERRCODE='BM404'; END IF;
  PERFORM set_config('app.customer_export_tenant',s.selected_tenant_id::text,true);
  SELECT m.id INTO member FROM bm.tenant_memberships m WHERE m.tenant_id=s.selected_tenant_id
    AND m.user_id=s.user_id AND m.status='active' AND m.role='primary_owner' AND m.protected_primary FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Customer export unavailable' USING ERRCODE='BM404'; END IF;
  PERFORM 1 FROM bm_auth.sessions x WHERE x.id=sid AND x.expires_at>clock_timestamp();
  IF NOT FOUND THEN RAISE EXCEPTION 'Customer export unavailable' USING ERRCODE='BM404'; END IF;
  RETURN QUERY SELECT s.selected_tenant_id,s.user_id,member;
END $$;

CREATE FUNCTION bm.customer_export_projection(r bm.customer_export_requests) RETURNS jsonb
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
  SELECT jsonb_build_object('id',r.id,'request_key',r.command_key,'state',r.state,'format_version',r.format_version,'attempts',r.attempts,
    'created_at',r.created_at,'updated_at',r.updated_at,'completed_at',r.completed_at,'error_code',r.error_code,
    'byte_size',r.artifact_bytes::text,'sha256',r.artifact_sha256,
    'download_path',CASE WHEN r.state='ready' THEN '/api/v1/customer/exports/'||r.id::text||'/download?tenant_id='||r.tenant_id::text END)
$$;

CREATE FUNCTION bm.customer_export_request(sid uuid,expected_tenant uuid,request_key text,requested_format integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE a record; prior bm.customer_export_requests; created uuid:=gen_random_uuid(); budget jsonb;
BEGIN
  IF current_setting('role',true) IS DISTINCT FROM 'bm_app' OR NOT pg_has_role(session_user,'bm_app','MEMBER')
    OR pg_has_role(session_user,'bm_worker','MEMBER') THEN RAISE EXCEPTION 'Application session required' USING ERRCODE='42501'; END IF;
  IF expected_tenant IS NULL THEN RAISE EXCEPTION 'Customer selection required' USING ERRCODE='BM422'; END IF;
  SELECT * INTO a FROM bm.customer_export_context(sid,expected_tenant);
  IF requested_format IS DISTINCT FROM 1 OR request_key IS NULL OR char_length(request_key) NOT BETWEEN 8 AND 200
    OR request_key~'[[:cntrl:]]' THEN RAISE EXCEPTION 'Invalid customer export request' USING ERRCODE='BM422'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(a.tenant_id::text||':'||a.actor_id::text||':'||request_key,25401));
  PERFORM bm.customer_export_context(sid,a.tenant_id);
  SELECT * INTO prior FROM bm.customer_export_requests r WHERE r.tenant_id=a.tenant_id AND r.actor_user_id=a.actor_id AND r.command_key=request_key FOR UPDATE;
  IF FOUND THEN
    IF prior.format_version<>requested_format THEN RAISE EXCEPTION 'Export request intent changed' USING ERRCODE='BM409'; END IF;
    IF prior.state IN ('failed','authorization_lost') AND prior.attempts<5 THEN
      UPDATE bm.customer_export_requests SET state='queued',originating_session_id=sid,available_at=clock_timestamp(),
        error_code=NULL,updated_at=clock_timestamp() WHERE tenant_id=a.tenant_id AND id=prior.id RETURNING * INTO prior;
      INSERT INTO bm.audit_events(tenant_id,id,actor_id,actor_kind,action,record_type,record_id,record_version,details)
        VALUES(a.tenant_id,gen_random_uuid(),a.actor_id,'user','customer.export.resumed','customer_export',prior.id,prior.attempts+1,'{}');
    END IF;
    RETURN bm.customer_export_projection(prior);
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(a.tenant_id::text,25402));
  PERFORM bm.customer_export_context(sid,a.tenant_id);
  IF (SELECT count(*) FROM bm.customer_export_requests r WHERE r.tenant_id=a.tenant_id AND r.state IN ('queued','preparing'))>=3 THEN
    RAISE EXCEPTION 'Customer export request capacity reached' USING ERRCODE='BM429'; END IF;
  budget:=bm.customer_budget_reserve(sid,'exports',1,'customer-full-export:'||created::text,NULL,120,false);
  IF COALESCE((budget->>'allowed')::boolean,false) IS NOT TRUE THEN
    RAISE EXCEPTION 'Customer export budget unavailable' USING ERRCODE='BM429'; END IF;
  PERFORM bm.customer_budget_finish(sid,(budget->>'reservation_id')::uuid,(budget->>'lease_token')::uuid,'commit',false);
  INSERT INTO bm.customer_export_requests(tenant_id,id,actor_user_id,membership_id,originating_session_id,command_key,state)
    VALUES(a.tenant_id,created,a.actor_id,a.membership_id,sid,request_key,'queued') RETURNING * INTO prior;
  INSERT INTO bm.audit_events(tenant_id,id,actor_id,actor_kind,action,record_type,record_id,record_version,details)
    VALUES(a.tenant_id,gen_random_uuid(),a.actor_id,'user','customer.export.requested','customer_export',created,1,jsonb_build_object('format_version',1));
  RETURN bm.customer_export_projection(prior);
END $$;

CREATE FUNCTION bm.customer_export_read(sid uuid,expected_tenant uuid,requested_export uuid DEFAULT NULL,operation text DEFAULT 'status') RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE a record; r bm.customer_export_requests; result jsonb;
BEGIN
  IF current_setting('role',true) IS DISTINCT FROM 'bm_app' OR NOT pg_has_role(session_user,'bm_app','MEMBER')
    OR pg_has_role(session_user,'bm_worker','MEMBER') THEN RAISE EXCEPTION 'Application session required' USING ERRCODE='42501'; END IF;
  IF expected_tenant IS NULL THEN RAISE EXCEPTION 'Customer selection required' USING ERRCODE='BM422'; END IF;
  SELECT * INTO a FROM bm.customer_export_context(sid,expected_tenant);
  IF operation IS NULL OR operation NOT IN ('status','artifact_check','download') THEN
    RAISE EXCEPTION 'Invalid export read operation' USING ERRCODE='BM422'; END IF;
  IF requested_export IS NULL THEN
    IF operation<>'status' THEN RAISE EXCEPTION 'Customer export unavailable' USING ERRCODE='BM404'; END IF;
    SELECT COALESCE(jsonb_agg(bm.customer_export_projection(items) ORDER BY items.created_at DESC),'[]') INTO result
      FROM (SELECT * FROM bm.customer_export_requests x WHERE x.tenant_id=a.tenant_id AND x.actor_user_id=a.actor_id ORDER BY x.created_at DESC LIMIT 20) items;
    RETURN jsonb_build_object('items',result);
  END IF;
  SELECT * INTO r FROM bm.customer_export_requests x WHERE x.tenant_id=a.tenant_id AND x.id=requested_export AND x.actor_user_id=a.actor_id;
  IF NOT FOUND OR (operation<>'status' AND r.state<>'ready') THEN RAISE EXCEPTION 'Customer export unavailable' USING ERRCODE='BM404'; END IF;
  IF operation<>'status' THEN
    IF operation='download' THEN
      INSERT INTO bm.audit_events(tenant_id,id,actor_id,actor_kind,action,record_type,record_id,record_version,details)
        VALUES(a.tenant_id,gen_random_uuid(),a.actor_id,'user','customer.export.download_requested','customer_export',r.id,r.attempts,'{}');
    END IF;
    RETURN bm.customer_export_projection(r)||jsonb_build_object('tenant_id',r.tenant_id,'artifact_token',r.lease_token);
  END IF;
  RETURN bm.customer_export_projection(r);
END $$;

-- A worker can release only the lease referenced by its fenced export row.
-- Revocation may prevent normal session-bound release; this path grants no new
-- business read and cannot choose a different customer, actor or resource.
CREATE FUNCTION bm.customer_export_release_shared(r bm.customer_export_requests) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  PERFORM set_config('app.customer_export_tenant',r.tenant_id::text,true);
  UPDATE bm.customer_export_leases x SET released_at=clock_timestamp() WHERE x.id=r.shared_lease_id
    AND x.tenant_id=r.tenant_id AND x.actor_user_id=r.actor_user_id AND x.lease_token=r.shared_lease_token AND x.released_at IS NULL;
END $$;

CREATE FUNCTION bm.customer_export_claim() RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE principal text:=bm.queue_worker_principal(); r bm.customer_export_requests; lease jsonb; token uuid;
BEGIN
  FOR r IN SELECT x.* FROM bm.customer_export_requests x WHERE x.state='preparing' AND x.attempts>=5
    AND x.lease_expires_at<=clock_timestamp() ORDER BY x.lease_expires_at LIMIT 20 FOR UPDATE SKIP LOCKED LOOP
    UPDATE bm.customer_export_requests SET state='failed',error_code='EXPORT_FAILED',updated_at=clock_timestamp() WHERE id=r.id;
    UPDATE bm.customer_export_attempts SET ended_at=clock_timestamp(),outcome='lease_expired' WHERE export_id=r.id AND token=r.lease_token AND ended_at IS NULL;
    PERFORM bm.customer_export_release_shared(r);
  END LOOP;
  FOR r IN SELECT x.* FROM bm.customer_export_requests x JOIN (
    SELECT DISTINCT ON (q.tenant_id) q.id,q.tenant_id,q.available_at,q.created_at
      FROM bm.customer_export_requests q WHERE q.attempts<5 AND q.available_at<=clock_timestamp()
        AND (q.state='queued' OR (q.state='preparing' AND q.lease_expires_at<=clock_timestamp()))
      ORDER BY q.tenant_id,q.available_at,q.created_at,q.id
    ) candidates ON candidates.id=x.id ORDER BY candidates.available_at,candidates.created_at,x.id LIMIT 20 FOR UPDATE OF x SKIP LOCKED
  LOOP
    BEGIN
      PERFORM bm.customer_export_context(r.originating_session_id,r.tenant_id);
    EXCEPTION WHEN SQLSTATE 'BM404' THEN
      UPDATE bm.customer_export_requests SET state='authorization_lost',error_code='AUTHORIZATION_LOST',updated_at=clock_timestamp() WHERE id=r.id;
      PERFORM bm.customer_export_release_shared(r);
      CONTINUE;
    END;
    IF r.state='preparing' THEN
      UPDATE bm.customer_export_attempts SET ended_at=clock_timestamp(),outcome='lease_expired' WHERE export_id=r.id AND token=r.lease_token AND ended_at IS NULL;
      PERFORM bm.customer_export_release_shared(r);
    END IF;
    lease:=bm.customer_export_lease_acquire(r.originating_session_id,'customer-full-export:'||r.id::text,300,false);
    IF COALESCE((lease->>'allowed')::boolean,false) IS NOT TRUE THEN CONTINUE; END IF;
    token:=gen_random_uuid();
    UPDATE bm.customer_export_requests SET state='preparing',attempts=attempts+1,lease_token=token,lease_expires_at=clock_timestamp()+interval '300 seconds',
      worker_principal=principal,shared_lease_id=(lease->>'lease_id')::uuid,shared_lease_token=(lease->>'lease_token')::uuid,
      error_code=NULL,updated_at=clock_timestamp() WHERE id=r.id RETURNING * INTO r;
    INSERT INTO bm.customer_export_attempts(tenant_id,export_id,token,attempt,worker_principal) VALUES(r.tenant_id,r.id,token,r.attempts,principal);
    RETURN jsonb_build_object('status','claimed','tenant_id',r.tenant_id,'id',r.id,'token',token,'attempt',r.attempts);
  END LOOP;
  RETURN jsonb_build_object('status','idle');
END $$;

CREATE FUNCTION bm.customer_export_worker_context(requested_export uuid,capability uuid,renew boolean DEFAULT false)
RETURNS bm.customer_export_requests LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE principal text:=bm.queue_worker_principal(); r bm.customer_export_requests;
BEGIN
  SELECT * INTO r FROM bm.customer_export_requests x WHERE x.id=requested_export AND x.state='preparing'
    AND x.lease_token=capability AND x.worker_principal=principal AND x.lease_expires_at>clock_timestamp() FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Customer export capability expired' USING ERRCODE='BM409'; END IF;
  PERFORM bm.customer_export_context(r.originating_session_id,r.tenant_id);
  IF renew AND r.lease_expires_at<=clock_timestamp()+interval '60 seconds' THEN
    IF NOT bm.customer_export_lease_renew(r.originating_session_id,r.shared_lease_id,r.shared_lease_token,300,false) THEN
      RAISE EXCEPTION 'Customer export lease expired' USING ERRCODE='BM409'; END IF;
    UPDATE bm.customer_export_requests SET lease_expires_at=clock_timestamp()+interval '300 seconds',updated_at=clock_timestamp() WHERE id=r.id RETURNING * INTO r;
  END IF;
  RETURN r;
END $$;

CREATE FUNCTION bm.customer_export_heartbeat(requested_export uuid,capability uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  PERFORM bm.customer_export_worker_context(requested_export,capability,true);
  RETURN true;
END $$;

CREATE FUNCTION bm.customer_export_snapshot(requested_export uuid,capability uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE r bm.customer_export_requests; spec record; qualified text; predicate text; key_columns text; query text;
  count_rows bigint; total_rows bigint:=0; total_bytes bigint; snapshot_coverage jsonb:='[]'; source_snapshot text;
BEGIN
  IF current_setting('transaction_isolation')<>'repeatable read' THEN
    RAISE EXCEPTION 'Customer export requires a consistent snapshot' USING ERRCODE='BM409'; END IF;
  r:=bm.customer_export_worker_context(requested_export,capability,false);
  PERFORM bm.customer_export_assert_coverage();
  IF EXISTS(SELECT 1 FROM bm.customer_export_attempts a WHERE a.export_id=r.id AND a.token=capability AND a.snapshot_at IS NOT NULL) THEN
    RAISE EXCEPTION 'Customer export snapshot already captured' USING ERRCODE='BM409'; END IF;
  source_snapshot:=pg_current_snapshot()::text;
  FOR spec IN SELECT * FROM bm.customer_export_registry ORDER BY schema_name,table_name LOOP
    count_rows:=0;
    IF spec.row_scope<>'excluded' THEN
      qualified:=format('%I.%I',spec.schema_name,spec.table_name);
      predicate:=CASE spec.row_scope
        WHEN 'tenant_header' THEN 'source.id=$1'
        WHEN 'member_profiles' THEN 'EXISTS(SELECT 1 FROM bm.tenant_memberships membership WHERE membership.tenant_id=$1 AND membership.user_id=source.id)'
        WHEN 'global_reference' THEN 'true'
        WHEN 'own_user' THEN format('source.tenant_id=$1 AND source.%I=$4',spec.actor_column)
        WHEN 'own_membership' THEN format('source.tenant_id=$1 AND source.%I=$5',spec.actor_column)
        ELSE 'source.tenant_id=$1' END;
      SELECT string_agg(format('source.%I',attribute.attname),',' ORDER BY positions.ordinality) INTO key_columns
        FROM pg_index i CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY positions(attnum,ordinality)
        JOIN pg_attribute attribute ON attribute.attrelid=i.indrelid AND attribute.attnum=positions.attnum
        WHERE i.indrelid=qualified::regclass AND i.indisprimary;
      -- accountant_scope uses a unique expression index instead of a primary
      -- key. Physical row identity is stable within this one repeatable-read
      -- materialization; it is only an export ordinal, never a business ID.
      key_columns:=COALESCE(key_columns,'source.tableoid,source.ctid');
      query:=format('INSERT INTO bm.customer_export_snapshot_rows(tenant_id,export_id,token,table_name,ordinal,data_text)
        SELECT $1,$2,$3,%L,row_number() OVER(ORDER BY %s),bm.customer_export_exact(to_jsonb(source.*)-$6)::text FROM %s source WHERE %s',
        spec.schema_name||'.'||spec.table_name,key_columns,qualified,predicate);
      EXECUTE query USING r.tenant_id,r.id,capability,r.actor_user_id,r.membership_id,spec.excluded_fields;
      GET DIAGNOSTICS count_rows=ROW_COUNT;
      total_rows:=total_rows+count_rows;
    END IF;
    snapshot_coverage:=snapshot_coverage||jsonb_build_array(jsonb_build_object('relation',spec.schema_name||'.'||spec.table_name,
      'scope',spec.row_scope,'reason',spec.reason,'excluded_fields',spec.excluded_fields,'row_count',count_rows::text,
      'columns',(SELECT jsonb_agg(jsonb_build_object('name',a.attname,'type',format_type(a.atttypid,a.atttypmod)) ORDER BY a.attnum)
        FROM pg_attribute a WHERE a.attrelid=format('%I.%I',spec.schema_name,spec.table_name)::regclass AND a.attnum>0 AND NOT a.attisdropped)));
  END LOOP;
  INSERT INTO bm.customer_export_snapshot_files(tenant_id,export_id,token,kind,object_id,object_version,storage_provider,storage_key,provider_object_version,byte_size,checksum_sha256)
    SELECT r.tenant_id,r.id,capability,'evidence',v.evidence_id,v.object_version,v.storage_provider,v.storage_key,v.provider_object_version,v.byte_size,v.checksum_sha256
      FROM bm.evidence_object_versions v WHERE v.tenant_id=r.tenant_id
    UNION ALL
    SELECT r.tenant_id,r.id,capability,'document',v.id,1,'local-private',v.storage_key,v.provider_object_version,v.byte_size,v.checksum_sha256
      FROM bm.document_objects v WHERE v.tenant_id=r.tenant_id;
  SELECT COALESCE(sum(octet_length(data_text)+1),0) INTO total_bytes FROM bm.customer_export_snapshot_rows x WHERE x.export_id=r.id AND x.token=capability;
  PERFORM bm.customer_export_context(r.originating_session_id,r.tenant_id);
  UPDATE bm.customer_export_attempts SET snapshot_at=transaction_timestamp(),snapshot_id=source_snapshot,
    schema_head=(SELECT max(name) FROM bm_migrations.applied),coverage=snapshot_coverage,rows_count=total_rows,bytes_count=total_bytes
    WHERE export_id=r.id AND token=capability;
  RETURN jsonb_build_object('tenant_id',r.tenant_id,'export_id',r.id,'snapshot_at',transaction_timestamp(),'snapshot_id',source_snapshot,'schema_head',(SELECT max(name) FROM bm_migrations.applied),
    'coverage',snapshot_coverage,'rows_count',total_rows::text,'bytes_count',total_bytes::text,
    'files_count',(SELECT count(*)::text FROM bm.customer_export_snapshot_files f WHERE f.export_id=r.id AND f.token=capability),
    'files_bytes',(SELECT COALESCE(sum(f.byte_size),0)::text FROM bm.customer_export_snapshot_files f WHERE f.export_id=r.id AND f.token=capability),
    'migrations',(SELECT jsonb_agg(jsonb_build_object('name',name,'sha256',checksum) ORDER BY name) FROM bm_migrations.applied));
END $$;

-- EXPORT_READERS_AND_SETTLEMENT
CREATE FUNCTION bm.customer_export_chunk(requested_export uuid,capability uuid,relation text,after_ordinal bigint,byte_offset bigint)
RETURNS TABLE(bytes bytea,next_ordinal text,next_offset text,done boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE r bm.customer_export_requests; item record; encoded bytea; fragment bytea;
BEGIN
  r:=bm.customer_export_worker_context(requested_export,capability,true);
  IF after_ordinal IS NULL OR after_ordinal<1 OR byte_offset IS NULL OR byte_offset<0 THEN
    RAISE EXCEPTION 'Invalid export cursor' USING ERRCODE='BM422'; END IF;
  IF NOT EXISTS(SELECT 1 FROM bm.customer_export_registry x WHERE x.schema_name||'.'||x.table_name=relation AND x.row_scope<>'excluded') THEN
    RAISE EXCEPTION 'Export relation unavailable' USING ERRCODE='BM404'; END IF;
  SELECT x.ordinal,x.data_text INTO item FROM bm.customer_export_snapshot_rows x
    WHERE x.tenant_id=r.tenant_id AND x.export_id=r.id AND x.token=capability AND x.table_name=relation AND x.ordinal>=after_ordinal
    ORDER BY x.ordinal LIMIT 1;
  IF NOT FOUND THEN RETURN QUERY SELECT NULL::bytea,after_ordinal::text,'0'::text,true; RETURN; END IF;
  IF item.ordinal<>after_ordinal AND byte_offset<>0 THEN RAISE EXCEPTION 'Invalid export cursor' USING ERRCODE='BM422'; END IF;
  encoded:=convert_to(item.data_text||E'\n','UTF8');
  IF byte_offset>=octet_length(encoded) THEN RAISE EXCEPTION 'Invalid export cursor' USING ERRCODE='BM422'; END IF;
  fragment:=substring(encoded FROM (byte_offset+1)::integer FOR 262144);
  RETURN QUERY SELECT fragment,
    CASE WHEN byte_offset+octet_length(fragment)>=octet_length(encoded) THEN (item.ordinal+1)::text ELSE item.ordinal::text END,
    CASE WHEN byte_offset+octet_length(fragment)>=octet_length(encoded) THEN '0' ELSE (byte_offset+octet_length(fragment))::text END,false;
END $$;

CREATE FUNCTION bm.customer_export_file_page(requested_export uuid,capability uuid,after_kind text DEFAULT NULL,after_object uuid DEFAULT NULL,after_version integer DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE r bm.customer_export_requests; result jsonb;
BEGIN
  r:=bm.customer_export_worker_context(requested_export,capability,true);
  IF (after_kind IS NULL)<>(after_object IS NULL) OR (after_object IS NULL)<>(after_version IS NULL) OR
    (after_kind IS NOT NULL AND (after_kind NOT IN ('document','evidence') OR after_version<1)) THEN
    RAISE EXCEPTION 'Invalid export file cursor' USING ERRCODE='BM422'; END IF;
  SELECT COALESCE(jsonb_agg(jsonb_build_object('kind',x.kind,'object_id',x.object_id,'object_version',x.object_version,
    'storage_provider',x.storage_provider,'storage_key',x.storage_key,'provider_object_version',x.provider_object_version,
    'byte_size',x.byte_size::text,'sha256',x.checksum_sha256) ORDER BY x.kind,x.object_id,x.object_version),'[]') INTO result
    FROM (SELECT f.* FROM bm.customer_export_snapshot_files f WHERE f.tenant_id=r.tenant_id AND f.export_id=r.id AND f.token=capability
      AND (after_kind IS NULL OR (f.kind,f.object_id,f.object_version)>(after_kind,after_object,after_version))
      ORDER BY f.kind,f.object_id,f.object_version LIMIT 20) x;
  RETURN jsonb_build_object('items',result);
END $$;

CREATE FUNCTION bm.customer_export_finish(requested_export uuid,capability uuid,byte_size bigint,sha256 text,completed_manifest jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE principal text:=bm.queue_worker_principal(); r bm.customer_export_requests; a bm.customer_export_attempts;
BEGIN
  IF byte_size IS NULL OR byte_size<1 OR sha256 IS NULL OR sha256!~'^[a-f0-9]{64}$' OR jsonb_typeof(completed_manifest) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'Invalid export completion' USING ERRCODE='BM422'; END IF;
  SELECT * INTO r FROM bm.customer_export_requests x WHERE x.id=requested_export AND x.lease_token=capability AND x.worker_principal=principal FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Customer export capability expired' USING ERRCODE='BM409'; END IF;
  PERFORM bm.customer_export_context(r.originating_session_id,r.tenant_id);
  IF r.state='ready' THEN
    IF r.artifact_bytes<>byte_size OR r.artifact_sha256<>sha256 OR r.manifest IS DISTINCT FROM completed_manifest THEN
      RAISE EXCEPTION 'Export completion intent changed' USING ERRCODE='BM409'; END IF;
    RETURN bm.customer_export_projection(r);
  END IF;
  r:=bm.customer_export_worker_context(requested_export,capability,true);
  SELECT * INTO a FROM bm.customer_export_attempts x WHERE x.tenant_id=r.tenant_id AND x.export_id=r.id AND x.token=capability;
  IF a.snapshot_at IS NULL OR completed_manifest->>'format' IS DISTINCT FROM 'bm-customer-export-v1'
    OR completed_manifest->>'tenant_id' IS DISTINCT FROM r.tenant_id::text OR completed_manifest->>'export_id' IS DISTINCT FROM r.id::text
    OR completed_manifest->'coverage' IS DISTINCT FROM a.coverage OR completed_manifest->>'snapshot_id' IS DISTINCT FROM a.snapshot_id
    OR completed_manifest->>'files_count' IS DISTINCT FROM (SELECT count(*)::text FROM bm.customer_export_snapshot_files f WHERE f.export_id=r.id AND f.token=capability)
    OR completed_manifest->>'rows_count' IS DISTINCT FROM a.rows_count::text THEN
    RAISE EXCEPTION 'Incomplete export manifest' USING ERRCODE='BM422'; END IF;
  IF jsonb_typeof(completed_manifest->'tables') IS DISTINCT FROM 'array' OR
    (SELECT count(*) FROM jsonb_array_elements(completed_manifest->'tables'))<>
      (SELECT count(*) FROM jsonb_array_elements(a.coverage) c WHERE c->>'scope'<>'excluded') OR
    EXISTS(SELECT 1 FROM jsonb_array_elements(a.coverage) c WHERE c->>'scope'<>'excluded' AND NOT EXISTS(
      SELECT 1 FROM jsonb_array_elements(completed_manifest->'tables') part WHERE part->>'relation'=c->>'relation'
        AND part->>'row_count'=c->>'row_count' AND part->>'path'='data/'||(c->>'relation')||'.ndjson'
        AND part->>'sha256'~'^[a-f0-9]{64}$')) OR
    (SELECT sum((part->>'byte_size')::numeric) FROM jsonb_array_elements(completed_manifest->'tables') part) IS DISTINCT FROM a.bytes_count::numeric THEN
    RAISE EXCEPTION 'Incomplete export table checksums' USING ERRCODE='BM422'; END IF;
  UPDATE bm.customer_export_requests SET state='ready',artifact_bytes=byte_size,artifact_sha256=sha256,manifest=completed_manifest,
    completed_at=clock_timestamp(),updated_at=clock_timestamp() WHERE id=r.id RETURNING * INTO r;
  UPDATE bm.customer_export_attempts SET ended_at=clock_timestamp(),outcome='ready' WHERE export_id=r.id AND token=capability;
  PERFORM bm.customer_export_context(r.originating_session_id,r.tenant_id);
  PERFORM bm.customer_export_release_shared(r);
  INSERT INTO bm.audit_events(tenant_id,id,actor_kind,service_principal,action,record_type,record_id,record_version,details)
    VALUES(r.tenant_id,gen_random_uuid(),'service',principal,'customer.export.completed','customer_export',r.id,r.attempts,
      jsonb_build_object('requested_by_user_id',r.actor_user_id,'byte_size',byte_size::text,'sha256',sha256));
  RETURN bm.customer_export_projection(r);
END $$;

CREATE FUNCTION bm.customer_export_fail(requested_export uuid,capability uuid,failure_code text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE principal text:=bm.queue_worker_principal(); r bm.customer_export_requests; retry boolean;
BEGIN
  IF failure_code IS NULL OR failure_code NOT IN ('AUTHORIZATION_LOST','INTEGRITY_FAILURE','PROVIDER_UNAVAILABLE','SCHEMA_COVERAGE','EXPORT_FAILED','SNAPSHOT_FAILED','CAPACITY_UNAVAILABLE') THEN
    RAISE EXCEPTION 'Invalid customer export failure' USING ERRCODE='BM422'; END IF;
  SELECT * INTO r FROM bm.customer_export_requests x WHERE x.id=requested_export AND x.lease_token=capability AND x.worker_principal=principal FOR UPDATE;
  IF NOT FOUND OR r.state<>'preparing' THEN RAISE EXCEPTION 'Customer export capability expired' USING ERRCODE='BM409'; END IF;
  retry:=failure_code IN ('PROVIDER_UNAVAILABLE','EXPORT_FAILED','SNAPSHOT_FAILED','CAPACITY_UNAVAILABLE') AND r.attempts<5;
  UPDATE bm.customer_export_requests SET state=CASE WHEN failure_code='AUTHORIZATION_LOST' THEN 'authorization_lost' WHEN retry THEN 'queued' ELSE 'failed' END,
    error_code=failure_code,available_at=clock_timestamp()+make_interval(secs=>least(900,30*(2^r.attempts)::integer)),updated_at=clock_timestamp()
    WHERE id=r.id;
  UPDATE bm.customer_export_attempts SET ended_at=clock_timestamp(),outcome=failure_code WHERE export_id=r.id AND token=capability;
  PERFORM bm.customer_export_release_shared(r);
  INSERT INTO bm.audit_events(tenant_id,id,actor_kind,service_principal,action,record_type,record_id,record_version,details)
    VALUES(r.tenant_id,gen_random_uuid(),'service',principal,'customer.export.failed','customer_export',r.id,r.attempts,
      jsonb_build_object('requested_by_user_id',r.actor_user_id,'error_code',failure_code,'retry_scheduled',retry));
  RETURN CASE WHEN retry THEN 'queued' WHEN failure_code='AUTHORIZATION_LOST' THEN 'authorization_lost' ELSE 'failed' END;
END $$;

DO $acl$ DECLARE signature regprocedure; BEGIN
  FOR signature IN SELECT p.oid::regprocedure FROM pg_proc p WHERE p.pronamespace='bm'::regnamespace AND p.proname LIKE 'customer_export_%'
    AND p.proname NOT IN ('customer_export_lease_acquire','customer_export_lease_release','customer_export_lease_renew') LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_bootstrap_owner',signature);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC,bm_app,bm_worker,bm_bootstrap_executor',signature);
  END LOOP;
END $acl$;
GRANT EXECUTE ON FUNCTION bm.customer_export_request(uuid,uuid,text,integer),bm.customer_export_read(uuid,uuid,uuid,text) TO bm_app;
GRANT EXECUTE ON FUNCTION bm.customer_export_claim(),bm.customer_export_heartbeat(uuid,uuid),bm.customer_export_snapshot(uuid,uuid),
  bm.customer_export_chunk(uuid,uuid,text,bigint,bigint),bm.customer_export_file_page(uuid,uuid,text,uuid,integer),
  bm.customer_export_finish(uuid,uuid,bigint,text,jsonb),bm.customer_export_fail(uuid,uuid,text) TO bm_worker;
REVOKE CREATE ON SCHEMA bm FROM bm_bootstrap_owner;

-- Provider/integrity failures remain visible across worker restarts through the
-- existing readiness/technical-operations path. Contents are never exposed.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;
GRANT SELECT ON bm.customer_export_requests TO bm_queue_executor;
CREATE POLICY customer_export_health_reader ON bm.customer_export_requests FOR SELECT TO bm_queue_executor USING(true);
ALTER TABLE bm.worker_failure_resolutions DROP CONSTRAINT worker_failure_resolutions_kind_check;
ALTER TABLE bm.worker_failure_resolutions ADD CONSTRAINT worker_failure_resolutions_kind_check
  CHECK(kind IN ('durable_job','outbox_delivery','customer_export'));
DO $health$
DECLARE source text; body text; anchor text:='  IF requested_kind = ''durable_job''';
BEGIN
  SELECT p.prosrc INTO source FROM pg_proc p WHERE p.oid='bm.worker_unresolved_jobs()'::regprocedure;
  IF position('customer_export' IN source)>0 THEN RAISE EXCEPTION 'Unexpected export readiness source'; END IF;
  source:=regexp_replace(source,';[[:space:]]*$','')||$append$
  UNION ALL SELECT e.tenant_id,'customer_export',e.id::text,'customer-export-worker',e.state
    FROM bm.customer_export_requests e WHERE e.state='failed' AND NOT EXISTS(
      SELECT 1 FROM bm.worker_failure_resolutions r WHERE r.tenant_id=e.tenant_id AND r.kind='customer_export'
        AND r.record_key=e.id::text AND r.resolved_at>=e.updated_at)
  $append$;
  EXECUTE format('CREATE OR REPLACE FUNCTION bm.worker_unresolved_jobs() RETURNS TABLE(tenant_id uuid,kind text,record_key text,consumer text,status text)
    LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS %L',source);
  body:=pg_get_functiondef('bm.worker_failure_resolve(uuid,text,text,text,text)'::regprocedure);
  IF (length(body)-length(replace(body,anchor,'')))/length(anchor)<>1 THEN RAISE EXCEPTION 'Unexpected export failure resolution source'; END IF;
  EXECUTE replace(body,anchor,$replacement$  IF requested_kind='customer_export' AND NOT EXISTS(SELECT 1 FROM bm.customer_export_requests e
      WHERE e.tenant_id=requested_tenant AND e.id::text=requested_key AND e.state='failed') OR requested_kind = 'durable_job'$replacement$);
END $health$;
REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
