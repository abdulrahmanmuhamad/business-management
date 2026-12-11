import { createHash } from "node:crypto";

export const recoveryUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
export const recoveryIdentifier = value => { if (!/^[a-z][a-z0-9_]*$/u.test(value)) throw new Error("UNSAFE_RECOVERY_IDENTIFIER"); return `"${value}"`; };
export const recoveryRelation = table => `${recoveryIdentifier(table.schema)}.${recoveryIdentifier(table.name)}`;
export const recoveryDigest = value => createHash("sha256").update(typeof value === "string" || Buffer.isBuffer(value) ? value : JSON.stringify(value)).digest("hex");

// Fixed restore-forward coverage, not an operator-supplied SQL/table console.
// Access, lifecycle, billing, sessions, provider credentials, drafts, queues,
// notification delivery and unknown future tables are deliberately preserved.
// Existing rows are never updated/deleted, including mutable financial heads.
export const missingRowRecoveryTables = Object.freeze([
  "audit_events", "business_days", "cash_movements", "cash_requests", "clock_stops",
  "closed_month_changes", "document_fuel_snapshots", "document_items", "document_objects",
  "ebt_contributions", "ebt_day_shifts", "ebt_days", "ebt_entries", "ebt_entry_photos", "ebt_entry_revisions", "ebt_revisions",
  "economic_events", "employee_location_paydays", "employee_location_rates", "evidence_intake_declarations",
  "evidence_object_reconciliation_markers", "evidence_object_versions", "evidence_objects", "evidenced_sales", "evidenced_sales_category_snapshots",
  "fuel_commission_rates", "fuel_configuration_revisions", "fuel_contributions", "fuel_coverage_revisions",
  "fuel_delivery_invoices", "fuel_ledger_days", "fuel_ledger_deliveries", "fuel_ledger_delivery_photos", "fuel_ledger_edits",
  "fuel_ledger_months", "fuel_ledger_starts", "fuel_revisions", "fuel_worksheets", "idempotency_records",
  "location_lifecycle_facts", "location_settings_revisions", "lottery_cells", "lottery_closings", "lottery_contributions",
  "lottery_day_photos", "lottery_day_revisions", "lottery_days", "lottery_packs", "lottery_revisions",
  "month_copies", "month_copy_start", "month_reopenings", "operation_record_revisions", "operation_records", "operation_revision_evidence",
  "outbox_events", "owner_confirmations", "pay_policy_history", "pay_rates", "pay_schedule_history", "pay_schedules",
  "payout_cancellations", "payout_read_snapshot_rows", "payout_read_snapshots", "payout_revisions",
  "payroll_advance_repayments", "payroll_advance_revisions", "payroll_advances", "payroll_payment_allocations", "payroll_payout_allocation_state",
  "permanent_vendor_lifecycle_facts", "permanent_vendor_location_lifecycle_facts", "permanent_vendor_locations", "permanent_vendors",
  "personal_entry_evidence_bindings", "pnc_auto_posts", "pnc_candidate_revisions", "pnc_candidates", "pnc_day_reasons",
  "pnc_image_extractions", "pnc_receipts", "pnc_report_heads", "pnc_reports", "pnc_source_revisions", "pnc_windows",
  "pos_doc_photos", "pos_docs", "pos_reports", "register_documents", "register_intake_exceptions", "register_transactions",
  "reporting_inputs", "reporting_revisions", "reporting_rows", "reporting_series", "safe_drop_cancellations", "safe_drop_revisions",
  "sales_category_availability_history", "sales_category_versions", "sales_history", "sales_history_uploads",
  "schedule_configuration_snapshots", "schedule_publication_review_receipts", "submission_intents",
  "time_log_breaks", "time_log_revisions", "time_logs", "unscheduled_work", "unscheduled_work_breaks", "unscheduled_work_revisions"
].sort());
const allowed = new Set(missingRowRecoveryTables);
const limits = { rows: 100_000, bytes: 268_435_456, tableBytes: 67_108_864 };
const checkSignal = signal => { if (signal?.aborted) throw new Error("RECOVERY_DEADLINE_EXCEEDED"); };

/** Metadata only: preserve exact schema, policies, trigger states and function
 * definitions across source/target. Ownership can legitimately change during
 * isolated pg_restore --no-owner, so catalog object OIDs/owners are not hashed.
 */
export async function recoveryCatalog(client) {
  const tables = (await client.query(`SELECT n.nspname AS schema,c.relname AS name,c.relkind AS kind,
    c.relrowsecurity AS rls,c.relforcerowsecurity AS force_rls,
    EXISTS(SELECT 1 FROM pg_attribute a WHERE a.attrelid=c.oid AND a.attname='tenant_id' AND NOT a.attisdropped) AS tenant_scoped,
    (SELECT jsonb_agg(jsonb_build_object('name',a.attname,'type',format_type(a.atttypid,a.atttypmod),
      'required',a.attnotnull,'generated',a.attgenerated,'identity',a.attidentity,
      'default',(SELECT pg_get_expr(d.adbin,d.adrelid) FROM pg_attrdef d WHERE d.adrelid=c.oid AND d.adnum=a.attnum)) ORDER BY a.attnum)
      FROM pg_attribute a WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped) AS columns,
    COALESCE((SELECT jsonb_agg(a.attname ORDER BY k.ordinality) FROM pg_index i
      CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY k(attnum,ordinality)
      JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum=k.attnum WHERE i.indrelid=c.oid AND i.indisprimary),'[]') AS primary_key,
    COALESCE((SELECT jsonb_agg(jsonb_build_object('name',co.conname,'type',co.contype,'definition',pg_get_constraintdef(co.oid,true),
      'parentSchema',pn.nspname,'parentTable',pc.relname,'deferred',co.condeferrable) ORDER BY co.conname)
      FROM pg_constraint co LEFT JOIN pg_class pc ON pc.oid=co.confrelid LEFT JOIN pg_namespace pn ON pn.oid=pc.relnamespace
      WHERE co.conrelid=c.oid),'[]') AS constraints,
    COALESCE((SELECT jsonb_agg(pg_get_indexdef(i.indexrelid) ORDER BY ci.relname) FROM pg_index i JOIN pg_class ci ON ci.oid=i.indexrelid WHERE i.indrelid=c.oid),'[]') AS indexes,
    COALESCE((SELECT jsonb_agg(jsonb_build_object('name',t.tgname,'definition',pg_get_triggerdef(t.oid,true),'state',t.tgenabled,'constraint',t.tgconstraint<>0) ORDER BY t.tgname)
      FROM pg_trigger t WHERE t.tgrelid=c.oid AND NOT t.tgisinternal),'[]') AS triggers,
    COALESCE((SELECT jsonb_agg(jsonb_build_object('name',p.polname,'command',p.polcmd,'permissive',p.polpermissive,
      'roles',ARRAY(SELECT CASE WHEN r=0 THEN 'public' ELSE (SELECT rolname FROM pg_roles WHERE oid=r) END FROM unnest(p.polroles) r ORDER BY 1),
      'using',pg_get_expr(p.polqual,p.polrelid),'check',pg_get_expr(p.polwithcheck,p.polrelid)) ORDER BY p.polname) FROM pg_policy p WHERE p.polrelid=c.oid),'[]') AS policies
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname IN ('bm','bm_auth','bm_migrations') AND c.relkind IN ('r','p') ORDER BY n.nspname,c.relname`)).rows;
  if (tables.length === 0 || tables.length > 2000) throw new Error("RECOVERY_SCHEMA_INVENTORY_INVALID");
  for (const table of tables) recoveryRelation(table);
  const functions = (await client.query(`SELECT n.nspname AS schema,p.proname AS name,pg_get_function_identity_arguments(p.oid) AS arguments,
    pg_get_functiondef(p.oid) AS definition FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname IN ('bm','bm_auth') AND p.prokind IN ('f','p') ORDER BY n.nspname,p.proname,pg_get_function_identity_arguments(p.oid)`)).rows;
  const migrations = (await client.query("SELECT name,checksum FROM bm_migrations.applied ORDER BY name")).rows;
  if (!migrations.length || migrations.some(row => !/^\d{3}_[a-z0-9_]+\.sql$/u.test(row.name) || !/^[a-f0-9]{64}$/u.test(row.checksum))) throw new Error("RECOVERY_MIGRATION_INVENTORY_INVALID");
  const encoded = JSON.stringify({ tables, functions, migrations });
  if (Buffer.byteLength(encoded) > limits.tableBytes) throw new Error("RECOVERY_SCHEMA_SIZE_LIMIT");
  return { tables, migrations, sha256: recoveryDigest(encoded) };
}

export function recoveryTableFilter(table) {
  // A pending command must be recovered through its original authorized command;
  // restore must never silently execute or resurrect an old pending submission.
  if (table.name === "idempotency_records") return " AND r.status='completed'";
  if (table.name === "submission_intents") return " AND r.state<>'prepared'";
  return "";
}

export async function recoveryRows(client, table, tenantId) {
  if (!table.tenant_scoped || !table.primary_key.includes("tenant_id") || table.kind !== "r") throw new Error("RECOVERY_TABLE_NOT_SUPPORTED");
  const result = await client.query(`SELECT jsonb_build_array(${table.primary_key.map(name => `r.${recoveryIdentifier(name)}`).join(",")})::text AS key,
    to_jsonb(r)::text AS value FROM ${recoveryRelation(table)} r WHERE r.tenant_id=$1::uuid${recoveryTableFilter(table)}
    ORDER BY ${table.primary_key.map(name => `r.${recoveryIdentifier(name)}`).join(",")} LIMIT ${limits.rows + 1}`, [tenantId]);
  if (result.rows.length > limits.rows || result.rows.reduce((sum, row) => sum + Buffer.byteLength(row.value), 0) > limits.tableBytes) throw new Error("RECOVERY_TABLE_SIZE_LIMIT");
  return result.rows;
}

export function validateRecoverySource(source) {
  if (source?.format !== "bm-authenticated-recovery-source-v1" || !/^[0-9]{8}T[0-9]{6}Z-[a-f0-9]{12}$/u.test(source.setId) ||
      !/^[a-f0-9]{40}$/u.test(source.sourceSha) || !/^[a-f0-9]{64}$/u.test(source.publicationSha256) || !/^[a-f0-9]{64}$/u.test(source.dumpSha256)) throw new Error("RECOVERY_AUTHENTICATED_SOURCE_REQUIRED");
}

/** Bounded, read-only tenant export from an already authenticated isolated
 * restored database. Row JSON stays PostgreSQL text: never parse/reserialize
 * financial values through JavaScript Number. No records are logged/written.
 */
export async function exportTenantRecovery({ client, tenantId, source, signal }) {
  if (!recoveryUuid.test(tenantId)) throw new Error("RECOVERY_TENANT_INVALID");
  validateRecoverySource(source); let started = false;
  try {
    checkSignal(signal); await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY"); started = true;
    await client.query("SET LOCAL row_security=off");
    if ((await client.query("SELECT 1 FROM bm.tenants WHERE id=$1::uuid", [tenantId])).rowCount !== 1) throw new Error("RECOVERY_TENANT_NOT_FOUND");
    const catalog = await recoveryCatalog(client), tables = []; let bytes = 0;
    for (const table of catalog.tables.filter(item => item.schema === "bm" && item.tenant_scoped && allowed.has(item.name))) {
      checkSignal(signal); const rows = await recoveryRows(client, table, tenantId);
      bytes += rows.reduce((sum, row) => sum + Buffer.byteLength(row.value), 0);
      if (bytes > limits.bytes) throw new Error("RECOVERY_EXPORT_SIZE_LIMIT");
      tables.push({ name: table.name, rows });
    }
    const coverage = catalog.tables.map(table => ({ table: `${table.schema}.${table.name}`,
      mode: tables.some(item => item.name === table.name && table.schema === "bm") ? "missing-history-rows" : "preserved-current-state" }));
    const result = { format: "bm-tenant-missing-row-export-v1", tenantId, source, schemaSha256: catalog.sha256, migrations: catalog.migrations, coverage, tables };
    await client.query("COMMIT"); started = false;
    return { ...result, sha256: recoveryDigest(result) };
  } finally { if (started) await client.query("ROLLBACK"); }
}

export function validateTenantRecoveryExport(data) {
  if (data?.format !== "bm-tenant-missing-row-export-v1" || !recoveryUuid.test(data.tenantId) || !Array.isArray(data.tables) ||
      data.tables.length === 0 || data.tables.some(table => !allowed.has(table.name)) || new Set(data.tables.map(table => table.name)).size !== data.tables.length) throw new Error("RECOVERY_EXPORT_INVALID");
  validateRecoverySource(data.source);
  const { sha256, ...content } = data;
  if (sha256 !== recoveryDigest(content) || Buffer.byteLength(JSON.stringify(data)) > limits.bytes + limits.tableBytes) throw new Error("RECOVERY_EXPORT_CHANGED");
}

export function missingRecoveryRows(sourceRows, targetRows) {
  const current = new Map(targetRows.map(row => [row.key, row.value]));
  if (current.size !== targetRows.length || new Set(sourceRows.map(row => row.key)).size !== sourceRows.length) throw new Error("RECOVERY_DUPLICATE_PRIMARY_KEY");
  const missing = [];
  for (const row of sourceRows) {
    if (current.has(row.key) && current.get(row.key) !== row.value) throw new Error("RECOVERY_EXISTING_ROW_CONFLICT");
    if (!current.has(row.key)) missing.push(row);
  }
  return missing;
}

/** Immediate cross-table FKs determine insertion order. Self FKs see the entire
 * table in one INSERT statement. Native deferrable FKs/constraint triggers stay
 * enabled, then SET CONSTRAINTS ALL IMMEDIATE proves the graph before commit.
 */
export function orderRecoveryTables(tables) {
  const pending = new Map(tables.map(table => [table.name, table])), ordered = [];
  while (pending.size) {
    const ready = [...pending.values()].filter(table => table.constraints.every(c => c.type !== "f" || c.deferred || c.parentSchema !== "bm" || c.parentTable === table.name || !pending.has(c.parentTable)));
    if (!ready.length) throw new Error("RECOVERY_IMMEDIATE_FOREIGN_KEY_CYCLE");
    for (const table of ready) { ordered.push(table); pending.delete(table.name); }
  }
  return ordered;
}

/** This is an offline, owner-approved maintenance operation. An active platform
 * administrator still needs the owner's current FULL all-location/history grant
 * and recent genuine session. No owner impersonation, automatic finance access,
 * missing-Origin exception or persisted resurrection of security state exists.
 */
export async function authorizeTenantRecovery(client, { tenantId, operatorSessionId, supportGrantId }, sourceLocations = []) {
  if (![tenantId, operatorSessionId, supportGrantId].every(id => recoveryUuid.test(id))) throw new Error("RECOVERY_AUTHORIZATION_REQUIRED");
  const result = await client.query(`SELECT s.user_id::text AS operator_id,g.approved_by_membership_id::text AS owner_membership_id,
    g.ends_at::text AS expires_at,to_jsonb(g)::text AS grant_snapshot
    FROM bm_auth.sessions s JOIN bm_auth.users u ON u.id=s.user_id AND u.status='active' AND u.email_verified
    JOIN bm_auth.platform_administrators a ON a.user_id=s.user_id AND a.status='active'
    JOIN bm.support_grants g ON g.tenant_id=$1::uuid AND g.id=$3::uuid AND g.administrator_user_id=s.user_id
    JOIN bm.tenant_memberships owner ON owner.tenant_id=g.tenant_id AND owner.id=g.approved_by_membership_id
      AND owner.status='active' AND owner.role IN ('primary_owner','partner')
    JOIN bm_auth.users owner_user ON owner_user.id=owner.user_id AND owner_user.status='active' AND owner_user.email_verified
    WHERE s.id=$2::uuid AND s.auth_method IN ('email_otp','passkey') AND s.authenticated_at<=clock_timestamp()
      AND s.authenticated_at>clock_timestamp()-interval '15 minutes' AND s.expires_at>clock_timestamp()
      AND g.status='approved' AND g.mode='FULL' AND g.scope_contract_version=1
      AND g.starts_at<=clock_timestamp() AND g.ends_at>clock_timestamp()
      AND ARRAY['operations','payroll','advances','scheduling','locations','business_roles','reports','evidence','retention']::text[]<@g.record_types
      AND ARRAY['view','export','create','edit']::text[]<@g.public_actions
      AND ARRAY['operations.*','payroll.*','advances.*','schedules.*','locations.settings','memberships.*','reports.*','evidence.*','retention.*']::text[]<@g.public_fields
      AND NOT EXISTS(SELECT 1 FROM bm.locations l WHERE l.tenant_id=g.tenant_id AND NOT l.id=ANY(g.locations))
      AND $4::uuid[]<@g.locations`, [tenantId, operatorSessionId, supportGrantId, sourceLocations]);
  if (result.rowCount !== 1) throw new Error("RECOVERY_AUTHORIZATION_REQUIRED");
  return result.rows[0];
}
