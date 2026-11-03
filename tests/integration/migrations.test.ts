import { dropDisposableDatabase } from "../support/disposable-database.mjs";
import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  existsSync, readFileSync, readdirSync, mkdirSync, mkdtempSync, writeFileSync, rmSync, symlinkSync
} from "node:fs";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it, onTestFinished } from "vitest";
import {
  addTenantMembership,
  assignLocation,
  cancelPayout,
  cancelSafeDrop,
  changeLocationAssignment,
  claimNextEvidenceVerificationJob,
  claimNextDurableJob,
  commitEvidenceContent,
  createDatabasePool,
  createLocationShiftTemplate,
  createScheduleDraftIntent,
  createPayout,
  createSafeDrop,
  createTenantFoundation,
  createScheduleVersion,
  createTimeLog,
  correctPayout,
  correctSafeDrop,
  correctTimeLog,
  delegatePermission,
  executeClaimedDurableJob,
  getEvidenceUploadContext,
  getOwnEntry,
  listOwnEntries,
  listPayouts,
  processOneEvidenceVerificationJobEnqueue,
  provisionIdentity,
  provisionTenantPrimaryOwner,
  publishScheduleVersion,
  resolvePolicyContext,
  settleEvidenceVerificationFailure,
  settleEvidenceVerificationSuccess,
  startEvidenceIntake,
  setEffectiveRate,
  setPayday,
  submitUnscheduledWork,
  getOwnPay,
  getWeeklyWorkforceComparison,
  withWorkerTransaction,
  type DatabasePool,
  type EvidenceVerificationClaim
} from "@bm/database";
import {
  applyPersistedScheduleOverride,
  commitSchedulePublication,
  prepareSchedulePublication
} from "../../apps/web/lib/scheduling.js";
import { withPolicyTransaction } from "../../packages/database/src/pool.js";
import { canonicalMigrationBytes, migrationChecksums } from "../../packages/database/scripts/migration-checksum.mjs";

if (existsSync(".env")) process.loadEnvFile(".env");
const migrationUrl = process.env.TEST_MIGRATION_DATABASE_URL;
if (!migrationUrl) throw new Error("TEST_MIGRATION_DATABASE_URL is required");
const baseUrl = new URL(migrationUrl);
if (!["127.0.0.1", "localhost", "[::1]"].includes(baseUrl.hostname) || !baseUrl.pathname.endsWith("_test")) {
  throw new Error("Migration regression tests require a loopback *_test database");
}
const root = process.cwd();
const directory = resolve(root, "packages/database/migrations");
const originals = ["001_foundation_identity.sql", "002_mutation_primitives.sql"];
const approvedBaseline = [...originals, "003_location_contract.sql", "004_delivery_lifecycle.sql"];
const protectedBm007Baseline = [
  ...approvedBaseline, "005_identity_sessions.sql", "006_access_policy.sql", "007_support_grants.sql"
];
const r2DatabaseRemediation = [
  "008_auth_security_remediation.sql", "009_support_scope_policy.sql", "010_authority_reconciliation.sql"
];
const mg02BaseMigrations = [
  ...protectedBm007Baseline, ...r2DatabaseRemediation, "011_canonical_support_location_scope.sql"
];
const mg02Migrations = [
  "012_evidence_metadata.sql", "013_durable_jobs.sql", "014_evidence_storage_key_constraint.sql",
  "015_mg02_security_remediation.sql", "016_worker_queue_command_boundary.sql",
  "017_worker_capability_authority.sql", "018_app_delivery_capability_confidentiality.sql"
];
const foundationEvidenceMigrations = [
  "019_evidence_intake_authority.sql", "020_evidence_content_commands.sql",
  "021_evidence_verification_queue.sql",
  "022_evidence_verification_queue_poisoning_remediation.sql",
  "023_evidence_verify_canonical_payload.sql",
  "024_evidence_verify_operation_recovery.sql",
  "025_evidence_upload_context.sql",
  "026_evidence_upload_context_authenticated_authority.sql"
];
const scheduleFoundationMigrations = ["027_schedule_foundation.sql"];
const bm009BridgeMigrations = ["028_bm009_schedule_contract_bridge.sql"];
const bm009BridgeChecksum = "bebb43e86e4461e1c48591cfd2d87d84ad4372d60022d89ca8b9e6e61e75c73b";
const bm009ReadReplayMigrations = ["029_bm009_schedule_read_replay_hardening.sql"];
const bm009ReadReplayChecksum = "af078938873c854f516f8efd2b23df92d2fdbf2db9be2f2616230eaf1a75106d";
const bm010LiveAccessMigrations = ["030_bm010_live_access_foundation.sql"];
const bm010LiveAccessChecksum = "07626fdde5b4e6b229ae86651772786280f3abf23e7892867c1b8eb36bd1f274";
const bm011SupportMigrations = ["031_bm011_support_grants.sql"];
const bm011SupportChecksum = "9c982a7575b766d41f8fa655434cfd25fa7e3f7a2e0826757d7f4d125cad2c73";
const mg04OperationsMigrations = ["032_mg04_operations_safe_drops.sql"];
const mg04OperationsChecksum = "7dfb7207aaf627cd7c43989d3dd463405a7c829b3879d60cf348b573981a4731";
const mg04ConcurrencyMigrations = ["033_mg04_business_day_concurrency.sql"];
const mg04ConcurrencyChecksum = "26a36da3b4d79999481460872759cfa3a34904475c4b43da3231189003e1ae10";
const mg04PayoutMigrations = ["034_mg04_operations_payouts.sql"];
const mg04PayoutChecksum = "66cb651474fc700fa329de0b73a30b7e02faffb23d497a6747d6c60140849976";
const bm013FoundationMigrations = ["035_bm013_foundation_followup.sql"];
const bm013FoundationChecksum = "4b58582a5e44ee879549c9ee18c016a568bd36ba1e0be4158b346fe4e429b63b";
const bm014FoundationMigrations = ["036_bm014_payout_revisions.sql"];
const bm014FoundationChecksum = "ff85d0fc5afab5fb92177eabac449f944d8d2d5e917d8e62d133d3ba682f7c84";
const bm014ReasonVisibilityMigrations = ["037_bm014_cancellation_reason_visibility.sql"];
const bm014ReasonVisibilityChecksum = "5fca122a344afe83cf5996b6aa6f959b932ec739da5d65a4a1d01cce463859dd";
const bm015TimekeepingMigrations = ["038_bm015_timekeeping_foundation.sql"];
const bm015TimekeepingChecksum = "e806fb37adbf204f821a453c7699640728080d327857fbeecd6790c9a4552865";
const bm015BridgeMigrations = ["039_bm015_application_foundation_bridge.sql"];
const bm015BridgeChecksum = "f15f0ac6caddb55b3d8b417c7ad2bf49e45f93e9d0c9d2a7cd51d6decaeda0d6";
const bm015ManagerMigrations = ["040_bm015_manager_time_log_creation.sql"];
const bm015ManagerChecksum = "cab4062e60cac3bd04d3bc0e69df10c99b3cd5e15db7c9bb419adcee29a8cd68";
const bm015EmployeeLocationMigrations = ["041_bm015_employee_location_creation.sql"];
const bm015EmployeeLocationChecksum = "00b1dae4b25b4ac23d45665c6dfed81736daee6d9b1e396b610a77b460385f45";
const bm016PayrollMigrations = ["042_bm016_payroll_advances_allocations.sql"];
const bm016PayrollChecksum = "5a1ef6f1d9c2ef4189ff4fce810f3e221a0f94a6a65fb055e5b3d50192f13aca";
const bm016ApplicationAlignmentMigrations = ["043_bm016_application_contract_alignment.sql"];
const bm016ApplicationAlignmentChecksum = "e1e401b9891d734c2c622cd01d63e723db128ecb0e738a1157ca824627c7f029";
const bm017PosReportsSalesMigrations = ["044_bm017_pos_reports_sales.sql"];
const bm017PosReportsSalesChecksum = "3f319070263a54ee5dc4cca8dab570302c3089c0ec21384f38ba11d5ee15f78f";
const emptyPayoutDayMigrations = ["045_empty_payout_day_snapshot.sql"];
const emptyPayoutDayChecksum = "b57f4d16e8e4b0288547420d42f3daea271062ae8ea20ee2a7b63760e88d193d";
const v1DiscoveryMigrations = ["046_v1_discovery.sql"];
const v1DiscoveryChecksum = "8128d9a8713a98e4a445afe3383df08df8b9b71ea1d67113d47b2f09a9c08aea";
const schedulePeopleDiscoveryMigrations = ["047_schedule_people_discovery.sql"];
const schedulePeopleDiscoveryChecksum = "7bd948d0da15cb8a198c029eafa85e2b3a62f86665a4ab5d66ec0696b3f93a69";
const payoutSnapshotGuardMigrations = ["048_payout_snapshot_business_day_guard.sql"];
const v1ConfigurationMigrations = ["049_v1_configuration_support_bootstrap.sql"];
const v1ConfigurationHardeningMigrations = ["050_v1_configuration_helper_execute_hardening.sql"];
const v1FirstBusinessBootstrapMigrations = ["051_v1_first_business_bootstrap.sql"];
const v1FirstBusinessBootstrapChecksum = "e929257adfe608bbcae6e97eccd3fce4334c06cb00c99bd1fd4c35a0532710ea";
const v1ControlledEnrollmentMigrations = ["052_v1_controlled_user_enrollment.sql"];
const v1ControlledEnrollmentChecksum = "32e53d44fc0b4dd36faf4c65b51930d4c783fdc19e00a60eece6bb0daf68f69f";
const v1DailyOperationsReadinessMigrations = ["053_v1_daily_operations_readiness.sql"];
const v1DailyOperationsReadinessChecksum = "9bc9e7a8723af186a1b98891e8c1f21c509e8735605b1e150d81d81f18148bb0";
const v1TransactionLifecycleMigrations = ["054_v1_transaction_lifecycle.sql"];
const v1TransactionLifecycleChecksum = "c634f85d1d2eab1f34339370a44d6a9ddd24cdc1073cecd1cee6a1536c6e4b8d";
const v1DailyOperationsQaRemediationMigrations = ["055_v1_daily_operations_qa_remediation.sql"];
const v1DailyOperationsQaRemediationChecksum = "a6ffb4d5e77ffaf5ff39a7e5936ebc85431e04eac6dd5a40d4c2a9f2d38fded7";
const v1OperationsAdminUxMigrations = ["056_v1_operations_admin_ux.sql"];
const v1OperationsAdminUxChecksum = "4bffcee3760b81671e9bf20b925f24d9544ad48909b7ee1ac9ba60f8368bd72e";
const v1OperationsAdminUxQaRemediationMigrations = ["057_v1_operations_admin_ux_qa_remediation.sql"];
const v1OperationsAdminUxQaRemediationChecksum = "849b0eb01cdc9783c81929d46055d145547db51995b72ad6dcb551ec6b82df45";
const employeeOperationsDefaultsMigrations = ["058_employee_operations_defaults_and_schedule_picker.sql"];
const employeeOperationsDefaultsChecksum = "80952f6b95daf7018992c98820c043018bd5c704c8a16608b3e88aae814906a0";
const personalEntriesCapabilityMigrations = ["059_personal_entries_capability_ux.sql"];
const personalEntriesCapabilityChecksum = "29a52d1d73963a920996df36ea5633031156753762a5d7748a774163670f659c";
const scheduleCoverageUxMigrations = ["060_schedule_override_coverage_ux.sql"];
const scheduleCoverageQaRemediationMigrations = ["061_schedule_coverage_qa_remediation.sql"];
const schedulePublicationReviewMigrations = ["062_schedule_publication_review_receipts.sql"];
const weeklyWorkforceComparisonMigrations = ["063_weekly_workforce_comparison.sql"];
const weeklyWorkforceComparisonChecksum = "023924387530a7b9c5578c2634cecdf78df212bb109b5c6a7f051e525f978ef8";
const existingMigrations = [...mg02BaseMigrations, ...mg02Migrations];
const migrationsThrough059 = [
  ...existingMigrations, ...foundationEvidenceMigrations,
  ...scheduleFoundationMigrations, ...bm009BridgeMigrations, ...bm009ReadReplayMigrations,
  ...bm010LiveAccessMigrations, ...bm011SupportMigrations, ...mg04OperationsMigrations,
  ...mg04ConcurrencyMigrations, ...mg04PayoutMigrations, ...bm013FoundationMigrations,
  ...bm014FoundationMigrations, ...bm014ReasonVisibilityMigrations,
  ...bm015TimekeepingMigrations, ...bm015BridgeMigrations, ...bm015ManagerMigrations,
  ...bm015EmployeeLocationMigrations, ...bm016PayrollMigrations,
  ...bm016ApplicationAlignmentMigrations, ...bm017PosReportsSalesMigrations,
  ...emptyPayoutDayMigrations, ...v1DiscoveryMigrations, ...schedulePeopleDiscoveryMigrations,
  ...payoutSnapshotGuardMigrations, ...v1ConfigurationMigrations, ...v1ConfigurationHardeningMigrations,
  ...v1FirstBusinessBootstrapMigrations, ...v1ControlledEnrollmentMigrations,
  ...v1DailyOperationsReadinessMigrations, ...v1TransactionLifecycleMigrations,
  ...v1DailyOperationsQaRemediationMigrations, ...v1OperationsAdminUxMigrations,
  ...v1OperationsAdminUxQaRemediationMigrations, ...employeeOperationsDefaultsMigrations,
  ...personalEntriesCapabilityMigrations
];
const allMigrations = [
  ...migrationsThrough059, ...scheduleCoverageUxMigrations, ...scheduleCoverageQaRemediationMigrations,
  ...schedulePublicationReviewMigrations, ...weeklyWorkforceComparisonMigrations, "064_weekly_workforce_privacy_remediation.sql"
];
const approvedThrough014 = [...mg02BaseMigrations, ...mg02Migrations.slice(0, 3)];
const approvedThrough016 = [...mg02BaseMigrations, ...mg02Migrations.slice(0, 5)];
const approvedThrough017 = [...mg02BaseMigrations, ...mg02Migrations.slice(0, 6)];
const protectedMg02Baseline = mg02Migrations.slice(0, -2);
function run(script: string, url: string, checkout = root) {
  // These historical regressions assert exact 001-064 catalogues, ACLs and
  // checkpoint output. Exercise the real runner against that exact inventory;
  // BM-020's separate migration suite covers 065 and its preservation boundary.
  let historical: string | undefined;
  if (checkout === root) {
    mkdirSync(resolve(root,".local"),{recursive:true});
    historical=mkdtempSync(resolve(root,".local/historical-064-"));
    for(const file of [...allMigrations.map(name=>`packages/database/migrations/${name}`),
      ...["migrate.mjs","migration-checksum.mjs","reset-test.mjs"].map(name=>`packages/database/scripts/${name}`)]){
      const target=resolve(historical,file);mkdirSync(resolve(target,".."),{recursive:true});
      writeFileSync(target,readFileSync(resolve(root,file)));
    }
    // pg is a database workspace dependency, not a root dependency.
    symlinkSync(resolve(root,"packages/database/node_modules"),resolve(historical,"packages/database/node_modules"),"junction");
    checkout=historical;
  }
  try {return spawnSync(process.execPath, [resolve(checkout, "packages/database/scripts", script)], {
      cwd: checkout, encoding: "utf8", timeout: 15_000,
      env: { ...process.env, MIGRATION_DATABASE_URL: url, TEST_MIGRATION_DATABASE_URL: url }
    });
  } finally {if(historical!==undefined){
    if(!historical.startsWith(resolve(root,".local/historical-064-")))throw new Error("Unsafe historical migration fixture path");
    rmSync(historical,{recursive:true,force:true});
  }}
}
async function disposable(check: (url: string) => Promise<void>) {
  const name = "bm005_" + randomUUID().replaceAll("-", "") + "_test";
  if (!/^bm005_[a-f0-9]{32}_test$/u.test(name)) throw new Error("Unsafe disposable name");
  const admin = createDatabasePool(baseUrl.toString());
  const url = new URL(baseUrl);
  url.pathname = "/" + name;
  let checkError: unknown;
  let owned = false;
  try {
    await admin.query(`CREATE DATABASE "${name}"`);
    owned = true;
    await check(url.toString());
  } catch (error) {
    checkError = error;
    throw error;
  } finally {
    onTestFinished(async () => {
      try {
        if (!owned) return;
        let activeConnections = 0;
        for (let attempt = 0; attempt < 20; attempt += 1) {
          activeConnections = Number((await admin.query<{ count: string }>(
            "SELECT count(*) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()",
            [name]
          )).rows[0]?.count ?? "0");
          if (activeConnections === 0) break;
          await delay(50);
        }
        if (activeConnections !== 0) {
          const leak = new Error(`Disposable migration database retained ${activeConnections} connection(s).`);
          if (checkError !== undefined) {
            throw new AggregateError([checkError, leak], "Migration regression failed and retained a connection.");
          }
          throw leak;
        }
        await dropDisposableDatabase(admin, name);
      } catch (error) {
        if (checkError !== undefined && !(error instanceof AggregateError && error.errors.includes(checkError))) {
          throw new AggregateError([checkError, error], "Migration regression and cleanup failed.");
        }
        throw error;
      } finally {
        await admin.end();
      }
    }, 60_000);
  }
}
async function historical(url: string) {
  const pool = createDatabasePool(url);
  try {
    await pool.query("CREATE SCHEMA bm_migrations");
    await pool.query("CREATE TABLE bm_migrations.applied (name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz DEFAULT now())");
    for (const name of originals) {
      const sql = readFileSync(resolve(directory, name), "utf8");
      await pool.query(sql);
      await pool.query("INSERT INTO bm_migrations.applied (name, checksum) VALUES ($1, $2)",
        [name, createHash("sha256").update(sql).digest("hex")]);
    }
  } finally { await pool.end(); }
}
async function applyExactMigrations(url: string, names: readonly string[]) {
  const pool = createDatabasePool(url);
  const client = await pool.connect();
  try {
    await client.query("CREATE SCHEMA IF NOT EXISTS bm_migrations");
    await client.query(`CREATE TABLE IF NOT EXISTS bm_migrations.applied
      (name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT transaction_timestamp())`);
    for (const name of names) {
      const source = readFileSync(resolve(directory, name));
      await client.query("BEGIN");
      try {
        await client.query(source.toString("utf8"));
        await client.query("INSERT INTO bm_migrations.applied (name, checksum) VALUES ($1, $2)",
          [name, migrationChecksums(source).checksum]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }
  } finally { client.release(); await pool.end(); }
}
async function checkApplied(url: string) {
  const pool = createDatabasePool(url);
  try {
    const rows = (await pool.query("SELECT name, checksum FROM bm_migrations.applied ORDER BY name")).rows;
    expect(rows.map((row) => row.name)).toEqual(allMigrations);
    for (const row of rows) expect(row.checksum).toBe(migrationChecksums(readFileSync(resolve(directory, row.name))).checksum);
    expect((await pool.query(
      "SELECT has_schema_privilege('bm_queue_executor','bm','CREATE') AS allowed"
    )).rows).toEqual([{ allowed: false }]);
    expect((await pool.query("SELECT relforcerowsecurity FROM pg_class WHERE oid = 'bm.outbox_deliveries'::regclass")).rows[0]?.relforcerowsecurity).toBe(true);
    const currentScheduleIndex = (await pool.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes
       WHERE schemaname = 'bm' AND indexname = 'schedule_versions_one_current_published_idx'`
    )).rows[0]?.indexdef;
    expect(currentScheduleIndex).toContain("UNIQUE INDEX");
    expect(currentScheduleIndex).toContain("(tenant_id, location_id)");
    expect(currentScheduleIndex).toMatch(/WHERE \(status = 'published'::text\)/u);
    const safeDropTriggers = await pool.query<{
      trigger_name: string;
      table_bound: boolean;
      constraint_bound: boolean;
      function_bound: boolean;
      trigger_type: number;
      enabled: string;
      deferrable: boolean;
      initially_deferred: boolean;
    }>(
      `SELECT trigger.tgname AS trigger_name,
              trigger.tgrelid=CASE trigger.tgname
                WHEN 'operation_records_safe_drop_head_complete'
                  THEN 'bm.operation_records'::regclass
                WHEN 'safe_drop_revisions_identity_consistent'
                  THEN 'bm.safe_drop_revisions'::regclass
              END AS table_bound,
              trigger.tgconstraint <> 0 AND constraint_record.oid=trigger.tgconstraint AND
                constraint_record.conrelid=trigger.tgrelid AND
                constraint_record.conname=trigger.tgname AS constraint_bound,
              trigger.tgfoid=CASE trigger.tgname
                WHEN 'operation_records_safe_drop_head_complete'
                  THEN 'bm.enforce_safe_drop_current_head()'::regprocedure
                WHEN 'safe_drop_revisions_identity_consistent'
                  THEN 'bm.enforce_safe_drop_revision_consistency()'::regprocedure
              END AS function_bound,
              trigger.tgtype::integer AS trigger_type,
              trigger.tgenabled AS enabled,
              trigger.tgdeferrable AND constraint_record.condeferrable AS deferrable,
              trigger.tginitdeferred AND constraint_record.condeferred AS initially_deferred
         FROM pg_trigger AS trigger
         JOIN pg_constraint AS constraint_record
           ON constraint_record.oid=trigger.tgconstraint
        WHERE trigger.tgname=ANY($1::text[])
        ORDER BY trigger.tgname`,
      [["operation_records_safe_drop_head_complete",
        "safe_drop_revisions_identity_consistent"]]
    );
    expect(safeDropTriggers.rows).toEqual([
      {
        trigger_name: "operation_records_safe_drop_head_complete",
        table_bound: true,
        constraint_bound: true,
        function_bound: true,
        trigger_type: 21,
        enabled: "O",
        deferrable: true,
        initially_deferred: true
      },
      {
        trigger_name: "safe_drop_revisions_identity_consistent",
        table_bound: true,
        constraint_bound: true,
        function_bound: true,
        trigger_type: 5,
        enabled: "O",
        deferrable: true,
        initially_deferred: true
      }
    ]);
  } finally { await pool.end(); }
}
async function queryAsTenant<T extends Record<string, unknown>>(
  database: DatabasePool,
  tenantId: string,
  text: string,
  values: readonly unknown[] = [],
  actorId?: string
) {
  const client = await database.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    if (actorId !== undefined) await client.query("SELECT set_config('app.actor_id', $1, true)", [actorId]);
    const result = await client.query<T>(text, values);
    await client.query("ROLLBACK");
    return result.rows;
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
    client.release();
  }
}

async function seedMg02UpgradeData(url: string, invalidStorageKey = false) {
  const ids = {
    tenant: randomUUID(), legal: randomUUID(), location: randomUUID(), actor: randomUUID(),
    membership: randomUUID(), evidence: randomUUID(), event: randomUUID(), job: randomUUID()
  };
  const database = createDatabasePool(url);
  const client = await database.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [ids.tenant]);
    await client.query("SELECT set_config('app.actor_id', $1, true)", [ids.actor]);
    await client.query(
      `INSERT INTO bm_auth.users (id, name, email, email_verified, status)
       VALUES ($1, 'Synthetic MG-02 upgrade owner', $2, true, 'active')`,
      [ids.actor, `mg02-upgrade-${ids.actor}@example.invalid`]
    );
    await client.query("INSERT INTO bm.tenants (id, name) VALUES ($1, 'Synthetic MG-02 migration-014 tenant')", [ids.tenant]);
    await client.query(
      "INSERT INTO bm.legal_entities (tenant_id, id, name) VALUES ($1, $2, 'Synthetic MG-02 migration-014 entity')",
      [ids.tenant, ids.legal]
    );
    await client.query(
      `INSERT INTO bm.locations
        (tenant_id, id, legal_entity_id, name, location_type, timezone, currency,
         currency_precision, pnc_window_cutoff, business_day_cutoff)
       VALUES ($1, $2, $3, 'Synthetic MG-02 migration-014 location', 'gas_station',
         'America/New_York', 'USD', 2, '22:00', '04:00')`,
      [ids.tenant, ids.location, ids.legal]
    );
    await client.query(
      `INSERT INTO bm.tenant_memberships
        (tenant_id, id, user_id, role, status, protected_primary, activated_at)
       VALUES ($1, $2, $3, 'primary_owner', 'active', true, transaction_timestamp())`,
      [ids.tenant, ids.membership, ids.actor]
    );
    await client.query(
      `INSERT INTO bm.evidence_objects
        (tenant_id, id, location_id, purpose, source_kind, sensitivity, status,
         current_object_version, created_by_actor_id)
       VALUES ($1, $2, $3, 'pnc_report', 'manual_upload', 'operational', 'quarantined', 1, $4)`,
      [ids.tenant, ids.evidence, ids.location, ids.actor]
    );
    const canonicalKey = `tenants/${ids.tenant}/evidence/${ids.evidence}/versions/1/original`;
    await client.query(
      `INSERT INTO bm.evidence_object_versions
        (tenant_id, evidence_id, object_version, original_filename, media_type, byte_size,
         checksum_sha256, storage_provider, storage_key, created_by_actor_id)
       VALUES ($1, $2, 1, 'upgrade.pdf', 'application/pdf', 5, $3, 'local-test', $4, $5)`,
      [ids.tenant, ids.evidence, "e".repeat(64), invalidStorageKey ? `legacy/${ids.evidence}` : canonicalKey, ids.actor]
    );
    await client.query(
      `INSERT INTO bm.outbox_events
        (tenant_id, id, location_id, aggregate_type, aggregate_id, aggregate_version,
         event_type, schema_version, payload)
       VALUES ($1, $2, $3, 'evidence', $4, 1, 'internal.evidence.received.v1', 1, $5::jsonb)`,
      [ids.tenant, ids.event, ids.location, ids.evidence,
        JSON.stringify({ evidence_id: ids.evidence, evidence_object_version: 1 })]
    );
    await client.query(
      `INSERT INTO bm.durable_jobs
        (tenant_id, id, location_id, source_outbox_event_id, consumer, dedup_key,
         job_type, handler_version, payload, evidence_id, evidence_object_version)
       VALUES ($1, $2, $3, $4, 'evidence-noop-worker', $5,
         'internal.evidence.noop.v1', 1, $6::jsonb, $7, 1)`,
      [ids.tenant, ids.job, ids.location, ids.event, `upgrade:${ids.evidence}:v1`,
        JSON.stringify({ evidence_id: ids.evidence, evidence_object_version: 1 }), ids.evidence]
    );
    await client.query("COMMIT");
    return ids;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
    await database.end();
  }
}

async function seedMg02R2QueueHistory(url: string, seed: Awaited<ReturnType<typeof seedMg02UpgradeData>>) {
  const ids = {
    pending: seed.job,
    succeeded: randomUUID(), retryable: randomUUID(), running: randomUUID(),
    succeededEvent: randomUUID(), retryableEvent: randomUUID(), runningEvent: randomUUID(),
    runningToken: randomUUID()
  };
  const database = createDatabasePool(url);
  const client = await database.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [seed.tenant]);
    await client.query(
      `INSERT INTO bm.outbox_deliveries (tenant_id, event_id, consumer, status, attempt_count,
        processed_at, available_at)
       VALUES ($1, $2, 'evidence-job-enqueuer', 'processed', 1,
        transaction_timestamp(), transaction_timestamp())`,
      [seed.tenant, seed.event]
    );
    await client.query(
      `INSERT INTO bm.job_enqueue_receipts (tenant_id, outbox_event_id, consumer, job_id)
       VALUES ($1, $2, 'evidence-job-enqueuer', $3)`,
      [seed.tenant, seed.event, seed.job]
    );
    for (const [index, eventId] of [ids.succeededEvent, ids.retryableEvent, ids.runningEvent].entries()) {
      await client.query(
        `INSERT INTO bm.outbox_events
          (tenant_id, id, location_id, aggregate_type, aggregate_id, aggregate_version,
           event_type, schema_version, payload)
         VALUES ($1, $2, $3, 'evidence', $4, $6, 'internal.evidence.received.v1', 1, $5::jsonb)`,
        [seed.tenant, eventId, seed.location, seed.evidence,
          JSON.stringify({ evidence_id: seed.evidence, evidence_object_version: 1 }), index + 2]
      );
    }
    const payload = JSON.stringify({ evidence_id: seed.evidence, evidence_object_version: 1 });
    await client.query(
      `INSERT INTO bm.durable_jobs
        (tenant_id, id, location_id, source_outbox_event_id, consumer, dedup_key,
         job_type, handler_version, payload, evidence_id, evidence_object_version,
         status, attempt_count, succeeded_at, version)
       VALUES ($1, $2, $3, $4, 'evidence-noop-worker', $5,
        'internal.evidence.noop.v1', 1, $6::jsonb, $7, 1,
        'succeeded', 1, transaction_timestamp(), 2)`,
      [seed.tenant, ids.succeeded, seed.location, ids.succeededEvent,
        `upgrade:succeeded:${ids.succeeded}:v1`, payload, seed.evidence]
    );
    await client.query(
      `INSERT INTO bm.job_attempts
        (tenant_id, job_id, attempt_number, lease_token, worker_service,
         claimed_at, lease_expires_at, completed_at, outcome)
       VALUES ($1, $2, 1, $3, 'upgrade-worker',
        transaction_timestamp() - interval '2 minutes', transaction_timestamp() - interval '1 minute',
        transaction_timestamp() - interval '90 seconds', 'succeeded')`,
      [seed.tenant, ids.succeeded, randomUUID()]
    );
    await client.query(
      `INSERT INTO bm.durable_jobs
        (tenant_id, id, location_id, source_outbox_event_id, consumer, dedup_key,
         job_type, handler_version, payload, evidence_id, evidence_object_version,
         status, attempt_count, available_at, failed_at, last_error_code,
         last_error_message, version)
       VALUES ($1, $2, $3, $4, 'evidence-noop-worker', $5,
        'internal.evidence.noop.v1', 1, $6::jsonb, $7, 1,
        'retryable', 1, transaction_timestamp() + interval '1 hour', transaction_timestamp(),
        'UPGRADE_RETRY', 'Synthetic retryable history.', 2)`,
      [seed.tenant, ids.retryable, seed.location, ids.retryableEvent,
        `upgrade:retryable:${ids.retryable}:v1`, payload, seed.evidence]
    );
    await client.query(
      `INSERT INTO bm.job_attempts
        (tenant_id, job_id, attempt_number, lease_token, worker_service,
         claimed_at, lease_expires_at, completed_at, outcome, error_code, error_message)
       VALUES ($1, $2, 1, $3, 'upgrade-worker',
        transaction_timestamp() - interval '2 minutes', transaction_timestamp() - interval '1 minute',
        transaction_timestamp() - interval '90 seconds', 'retryable',
        'UPGRADE_RETRY', 'Synthetic retryable history.')`,
      [seed.tenant, ids.retryable, randomUUID()]
    );
    await client.query(
      `INSERT INTO bm.durable_jobs
        (tenant_id, id, location_id, source_outbox_event_id, consumer, dedup_key,
         job_type, handler_version, payload, evidence_id, evidence_object_version,
         status, attempt_count, claimed_at, lease_expires_at, lease_token,
         claimed_by_service, version)
       VALUES ($1, $2, $3, $4, 'evidence-noop-worker', $5,
        'internal.evidence.noop.v1', 1, $6::jsonb, $7, 1,
        'running', 1, transaction_timestamp(), transaction_timestamp() + interval '1 hour', $8,
        'upgrade-worker', 2)`,
      [seed.tenant, ids.running, seed.location, ids.runningEvent,
        `upgrade:running:${ids.running}:v1`, payload, seed.evidence, ids.runningToken]
    );
    await client.query(
      `INSERT INTO bm.job_attempts
        (tenant_id, job_id, attempt_number, lease_token, worker_service,
         claimed_at, lease_expires_at, outcome)
       SELECT tenant_id, id, attempt_count, lease_token, claimed_by_service,
              claimed_at, lease_expires_at, 'running'
         FROM bm.durable_jobs WHERE tenant_id = $1 AND id = $2`,
      [seed.tenant, ids.running]
    );
    await client.query("COMMIT");
    return ids;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
    await database.end();
  }
}

async function mg02UpgradeSnapshot(url: string, tenantId: string) {
  const database = createDatabasePool(url);
  try {
    const client = await database.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
      await client.query(
        `ALTER TABLE bm.evidence_objects NO FORCE ROW LEVEL SECURITY;
         ALTER TABLE bm.evidence_object_versions NO FORCE ROW LEVEL SECURITY;
         ALTER TABLE bm.outbox_events NO FORCE ROW LEVEL SECURITY;
         ALTER TABLE bm.outbox_deliveries NO FORCE ROW LEVEL SECURITY;
         ALTER TABLE bm.durable_jobs NO FORCE ROW LEVEL SECURITY;
         ALTER TABLE bm.job_enqueue_receipts NO FORCE ROW LEVEL SECURITY;
         ALTER TABLE bm.job_attempts NO FORCE ROW LEVEL SECURITY`
      );
      const snapshot = await client.query<{
        evidence: unknown; versions: unknown; outbox: unknown;
        deliveries: unknown; jobs: unknown; receipts: unknown; attempts: unknown;
      }>(
        `SELECT
          (SELECT jsonb_agg(to_jsonb(evidence) ORDER BY evidence.id) FROM bm.evidence_objects evidence
            WHERE evidence.tenant_id = bm.current_tenant_id()) AS evidence,
          (SELECT jsonb_agg(to_jsonb(version) ORDER BY version.evidence_id, version.object_version)
             FROM bm.evidence_object_versions version
            WHERE version.tenant_id = bm.current_tenant_id()) AS versions,
          (SELECT jsonb_agg(to_jsonb(event) - 'recovery_operation_id' - 'recovery_source_event_id'
              - 'actor' - 'causation_id'
              ORDER BY event.id) FROM bm.outbox_events event
            WHERE event.tenant_id = bm.current_tenant_id()) AS outbox,
          (SELECT jsonb_agg(to_jsonb(delivery) - 'lease_token' - 'lease_expires_at' - 'claimed_by_service'
              ORDER BY delivery.event_id, delivery.consumer)
             FROM bm.outbox_deliveries delivery
            WHERE delivery.tenant_id = bm.current_tenant_id()) AS deliveries,
          (SELECT jsonb_agg(to_jsonb(job) - 'operation_id' - 'evidence_metadata_version' ORDER BY job.id)
             FROM bm.durable_jobs job
            WHERE job.tenant_id = bm.current_tenant_id()) AS jobs,
          (SELECT jsonb_agg(to_jsonb(receipt) ORDER BY receipt.outbox_event_id, receipt.consumer)
             FROM bm.job_enqueue_receipts receipt
            WHERE receipt.tenant_id = bm.current_tenant_id()) AS receipts,
          (SELECT jsonb_agg(to_jsonb(attempt) ORDER BY attempt.job_id, attempt.attempt_number)
             FROM bm.job_attempts attempt
            WHERE attempt.tenant_id = bm.current_tenant_id()) AS attempts`
      );
      await client.query("ROLLBACK");
      return snapshot.rows[0];
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
  } finally {
    await database.end();
  }
}

async function seedR4DeliveryHistory(url: string, tenantId: string, locationId: string) {
  const ids = {
    active: randomUUID(), pending: randomUUID(), processed: randomUUID(), retryable: randomUUID()
  };
  const database = createDatabasePool(url);
  const client = await database.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `ALTER TABLE bm.outbox_events NO FORCE ROW LEVEL SECURITY;
       ALTER TABLE bm.outbox_deliveries NO FORCE ROW LEVEL SECURITY;
       ALTER TABLE bm.consumer_effects NO FORCE ROW LEVEL SECURITY`
    );
    for (const [index, eventId] of Object.values(ids).entries()) {
      await client.query(
        `INSERT INTO bm.outbox_events
          (tenant_id, id, location_id, aggregate_type, aggregate_id, aggregate_version,
           event_type, schema_version, payload)
         VALUES ($1, $2, $3, 'foundation_counter', $4, 1,
           'internal.foundation.test.v1', 1, $5::jsonb)`,
        [tenantId, eventId, locationId, randomUUID(), JSON.stringify({ fixture: index + 1 })]
      );
    }
    await client.query(
      `INSERT INTO bm.outbox_deliveries
        (tenant_id, event_id, consumer, status, available_at)
       VALUES
        ($1, $2, 'foundation-worker', 'pending', transaction_timestamp() - interval '1 minute'),
        ($1, $3, 'foundation-worker', 'pending', transaction_timestamp() + interval '1 hour')`,
      [tenantId, ids.active, ids.pending]
    );
    await client.query(
      `INSERT INTO bm.outbox_deliveries
        (tenant_id, event_id, consumer, status, attempt_count, available_at, processed_at)
       VALUES ($1, $2, 'foundation-worker', 'processed', 1,
         transaction_timestamp(), transaction_timestamp())`,
      [tenantId, ids.processed]
    );
    await client.query(
      `INSERT INTO bm.outbox_deliveries
        (tenant_id, event_id, consumer, status, attempt_count, available_at, failed_at, last_error)
       VALUES ($1, $2, 'foundation-worker', 'retryable', 1,
         transaction_timestamp() + interval '1 hour', transaction_timestamp(),
         'Synthetic preserved retryable delivery.')`,
      [tenantId, ids.retryable]
    );
    await client.query(
      `INSERT INTO bm.consumer_effects (tenant_id, consumer, event_id, effect)
       VALUES ($1, 'foundation-worker', $2, '{"preserved":true}'::jsonb)`,
      [tenantId, ids.processed]
    );
    await client.query(
      `ALTER TABLE bm.outbox_events FORCE ROW LEVEL SECURITY;
       ALTER TABLE bm.outbox_deliveries FORCE ROW LEVEL SECURITY;
       ALTER TABLE bm.consumer_effects FORCE ROW LEVEL SECURITY`
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
    await database.end();
  }

  const workerUrl = new URL(process.env.TEST_WORKER_DATABASE_URL ?? "");
  workerUrl.pathname = new URL(url).pathname;
  const worker = createDatabasePool(workerUrl.toString());
  try {
    const claimed = await withWorkerTransaction(worker, (workerClient) => workerClient.query<{ result: {
      status: "claimed" | "idle" | "quarantined";
      tenant_id?: string;
      event_id?: string;
      lease_token?: string;
    } }>("SELECT bm.queue_claim_next_foundation_delivery() AS result"));
    const claim = claimed.rows[0]?.result;
    if (claim?.status !== "claimed" || claim.tenant_id !== tenantId || claim.event_id !== ids.active ||
        claim.lease_token === undefined) {
      throw new Error("Expected the active R4 upgrade delivery to be claimed.");
    }
    return { ...ids, activeToken: claim.lease_token };
  } finally {
    await worker.end();
  }
}

async function r4UpgradeSnapshot(url: string, tenantId: string) {
  const database = createDatabasePool(url);
  const client = await database.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `ALTER TABLE bm.outbox_events NO FORCE ROW LEVEL SECURITY;
       ALTER TABLE bm.outbox_deliveries NO FORCE ROW LEVEL SECURITY;
       ALTER TABLE bm.consumer_effects NO FORCE ROW LEVEL SECURITY;
       ALTER TABLE bm.durable_jobs NO FORCE ROW LEVEL SECURITY;
       ALTER TABLE bm.job_enqueue_receipts NO FORCE ROW LEVEL SECURITY;
       ALTER TABLE bm.job_attempts NO FORCE ROW LEVEL SECURITY`
    );
    const snapshot = await client.query(
      `SELECT
        (SELECT jsonb_agg(to_jsonb(event) - 'recovery_operation_id' - 'recovery_source_event_id'
            - 'actor' - 'causation_id'
            ORDER BY event.id)
           FROM bm.outbox_events event WHERE event.tenant_id = $1) AS events,
        (SELECT jsonb_agg(to_jsonb(delivery) ORDER BY delivery.event_id, delivery.consumer)
           FROM bm.outbox_deliveries delivery WHERE delivery.tenant_id = $1) AS deliveries,
        (SELECT jsonb_agg(to_jsonb(effect) ORDER BY effect.event_id, effect.consumer)
           FROM bm.consumer_effects effect WHERE effect.tenant_id = $1) AS effects,
        (SELECT jsonb_agg(to_jsonb(job) - 'operation_id' - 'evidence_metadata_version' ORDER BY job.id)
           FROM bm.durable_jobs job WHERE job.tenant_id = $1) AS jobs,
        (SELECT jsonb_agg(to_jsonb(receipt) ORDER BY receipt.outbox_event_id, receipt.consumer)
           FROM bm.job_enqueue_receipts receipt WHERE receipt.tenant_id = $1) AS receipts,
        (SELECT jsonb_agg(to_jsonb(attempt) ORDER BY attempt.job_id, attempt.attempt_number)
           FROM bm.job_attempts attempt WHERE attempt.tenant_id = $1) AS attempts`,
      [tenantId]
    );
    await client.query("ROLLBACK");
    return snapshot.rows[0];
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
    client.release();
    await database.end();
  }
}

describe("P1-GAP-03 R1 migration 064 preservation", () => {
  it("R1-09 keeps every frozen 001-063 byte identical to the exact starting candidate", () => {
    for (const name of allMigrations.slice(0, 63)) {
      const original = spawnSync("git", ["show", `e90c9ff2ba6c7c79862ec4724c626b8fb354eeb6:packages/database/migrations/${name}`], { cwd: root });
      expect(original.status, original.stderr.toString()).toBe(0);
      expect(readFileSync(resolve(directory, name))).toEqual(original.stdout);
    }
  });

  it("R1-09 upgrades populated exact 063, preserves every business table and security boundary, and replays unchanged", () => disposable(async url => {
    await applyExactMigrations(url, allMigrations.slice(0, 63));
    const database = createDatabasePool(url);
    const runtimeUrl = new URL(process.env.TEST_DATABASE_URL ?? "");
    runtimeUrl.pathname = new URL(url).pathname;
    const runtime = createDatabasePool(runtimeUrl.toString());
    try {
      const tenantId = randomUUID(), legalEntityId = randomUUID(), locationId = randomUUID();
      await createTenantFoundation(runtime, { tenantId, legalEntityId, locationId, tenantName: "R1 063 upgrade", legalEntityName: "R1 entity", locationName: "R1 location", locationType: "gas_station", timezone: "UTC", currency: "USD", currencyPrecision: 2, pncWindowCutoff: "22:00:00", businessDayCutoff: "04:00:00" });
      const ownerId = await provisionIdentity(runtime, { email: `r1-upgrade-${randomUUID()}@example.invalid`, name: "R1 owner", emailVerified: true });
      await provisionTenantPrimaryOwner(runtime, tenantId, ownerId);
      const employeeId = await provisionIdentity(runtime, { email: `r1-upgrade-employee-${randomUUID()}@example.invalid`, name: "R1 employee", emailVerified: true });
      const membershipId = await addTenantMembership(runtime, { tenantId, actorUserId: ownerId, subjectUserId: employeeId, role: "employee", idempotencyKey: randomUUID() });
      const employeeLocationId = await assignLocation(runtime, { tenantId, actorUserId: ownerId, membershipId, locationId, role: "employee", activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
      const sessionId = randomUUID();
      await runtime.query(`INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id) VALUES($1,$2,$3,statement_timestamp()+interval '1 hour','passkey',statement_timestamp(),$4)`, [sessionId, ownerId, randomUUID(), tenantId]);
      const draft = await createScheduleVersion(runtime, { sessionId, locationId, label: "R1 preserved plan", idempotencyKey: randomUUID() });
      const published = await publishScheduleVersion(runtime, { sessionId, scheduleVersionId: draft.scheduleVersionId, expectedScheduleVersion: draft.version, assignments: [{ employeeLocationId, localDate: "2026-10-06", localStartAt: "2026-10-06T06:00:00", localEndAt: "2026-10-06T18:00:00", resolvedStartAt: "2026-10-06T06:00:00Z", resolvedEndAt: "2026-10-06T18:00:00Z", startUtcOffsetSeconds: 0, endUtcOffsetSeconds: 0, responsibilities: ["operations"], overlapApproved: false }], idempotencyKey: randomUUID() });
      await createTimeLog(runtime, { sessionId, locationId, employeeLocationId, shiftAssignmentId: published.assignmentIds[0] ?? "", startsAt: "2026-10-06T06:00:00Z", endsAt: "2026-10-06T18:00:00Z", breaks: [], notes: "private-preserved-note", idempotencyKey: randomUUID() });
      await submitUnscheduledWork(runtime, { sessionId, locationId, employeeLocationId, startsAt: "2026-10-07T06:00:00Z", endsAt: "2026-10-07T08:00:00Z", breaks: [], reason: "private-preserved-reason", idempotencyKey: randomUUID() });
      const tables = (await database.query<{ name: string }>("SELECT quote_ident(schemaname)||'.'||quote_ident(tablename) name FROM pg_tables WHERE schemaname IN ('bm','bm_auth') ORDER BY 1")).rows;
      const snapshot = async () => Promise.all(tables.map(async table => [table.name, (await database.query(`SELECT coalesce(jsonb_agg(to_jsonb(r) ORDER BY to_jsonb(r)::text),'[]'::jsonb) facts FROM ${table.name} r`)).rows[0]?.facts]));
      const catalogue = async () => (await database.query(`SELECT p.proname,pg_get_userbyid(p.proowner) owner,p.proacl,p.prosecdef,p.proconfig,p.provolatile FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='bm' ORDER BY p.oid`)).rows;
      const before = await snapshot(), security = await catalogue();
      const upgrade = run("migrate.mjs", url);
      expect(upgrade.status, upgrade.stderr).toBe(0);
      expect(upgrade.stdout.trim().split(/\r?\n/u).at(-1)).toBe("applied 064_weekly_workforce_privacy_remediation.sql");
      expect(await snapshot()).toEqual(before);
      expect(await catalogue()).toEqual(security);
      const page = await getWeeklyWorkforceComparison(runtime, { sessionId, locationId, weekStart: "2026-10-05", subjectSelf: false });
      expect(page?.summary.row_count).toBe(2);
      expect(JSON.stringify(page?.items)).not.toMatch(/private-preserved|"notes":|"reason":/u);
      expect(await snapshot()).toEqual(before);
      expect((await database.query("SELECT has_schema_privilege('bm_queue_executor','bm','CREATE') allowed")).rows).toEqual([{ allowed: false }]);
      const replay = run("migrate.mjs", url);
      expect(replay.status, replay.stderr).toBe(0);
      expect(replay.stdout.trim().split(/\r?\n/u)).toHaveLength(64);
      expect(replay.stdout).not.toMatch(/^applied /mu);
      expect(await snapshot()).toEqual(before);
    } finally { await runtime.end(); await database.end(); }
  }));

  it("R1-09 faulted 064 leaves exact head 063 with no partial function, ACL, schema, or ledger changes", () => disposable(async url => {
    await applyExactMigrations(url, allMigrations.slice(0, 63));
    const database = createDatabasePool(url);
    mkdirSync(resolve(root, ".local"), { recursive: true });
    const temporary = mkdtempSync(resolve(root, ".local/r1-064-fault-")), checkout = resolve(temporary, "checkout");
    const catalogue = async () => (await database.query(`SELECT p.oid,pg_get_functiondef(p.oid) definition,p.proacl,pg_get_userbyid(p.proowner) owner FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='bm' ORDER BY p.oid`)).rows;
    try {
      const before = await catalogue();
      for (const file of ["packages/database/scripts/migrate.mjs", "packages/database/scripts/migration-checksum.mjs", ...allMigrations.map(name => `packages/database/migrations/${name}`)]) {
        const destination = resolve(checkout, file);
        mkdirSync(resolve(destination, ".."), { recursive: true });
        writeFileSync(destination, readFileSync(resolve(root, file)));
      }
      symlinkSync(resolve(root, "packages/database/node_modules"), resolve(checkout, "packages/database/node_modules"), "junction");
      const faulted = resolve(checkout, "packages/database/migrations/064_weekly_workforce_privacy_remediation.sql");
      writeFileSync(faulted, Buffer.concat([readFileSync(faulted), Buffer.from("\nSELECT 1/0;\n")]));
      const failed = run("migrate.mjs", url, checkout);
      expect(failed.status).not.toBe(0);
      expect(failed.stderr).toContain("division by zero");
      expect((await database.query("SELECT count(*)::int count,max(name) head FROM bm_migrations.applied")).rows).toEqual([{ count: 63, head: "063_weekly_workforce_comparison.sql" }]);
      expect(await catalogue()).toEqual(before);
      expect((await database.query(`SELECT
        to_regclass('bm.shift_assignments_weekly_end_idx')::text assignments,
        to_regclass('bm.time_log_revisions_weekly_end_idx')::text logs,
        to_regclass('bm.unscheduled_work_revisions_weekly_end_idx')::text requests`)).rows)
        .toEqual([{ assignments: null, logs: null, requests: null }]);
      expect((await database.query("SELECT has_schema_privilege('bm_queue_executor','bm','CREATE') allowed")).rows).toEqual([{ allowed: false }]);
    } finally {
      if (!temporary.startsWith(resolve(root, ".local/r1-064-fault-"))) throw new Error("Unsafe R1 fault fixture path");
      rmSync(temporary, { recursive: true, force: true });
      await database.end();
    }
  }));
});

describe("forward migration discipline", () => {
  it("applies all migrations to a clean database and replays checksums unchanged", () => disposable(async (url) => {
    const first = run("migrate.mjs", url);
    expect(first.status, first.stderr).toBe(0);
    expect(first.stdout.trim().split(/\r?\n/u)).toEqual(allMigrations.map((name) => `applied ${name}`));
    const replay = run("migrate.mjs", url);
    expect(replay.status, replay.stderr).toBe(0);
    expect(replay.stdout.trim().split(/\r?\n/u)).toEqual(allMigrations.map((name) => `unchanged ${name}`));
    await checkApplied(url);
  }));
  it("rolls back migration 051 without residue before successful apply", () => disposable(async (url) => {
    const migration051 = v1FirstBusinessBootstrapMigrations[0] ?? "";
    await applyExactMigrations(url, allMigrations.slice(0, allMigrations.indexOf(migration051)));
    const database = createDatabasePool(url);
    const client = await database.connect();
    try {
      await client.query("BEGIN");
      await client.query(readFileSync(resolve(directory, migration051), "utf8"));
      await client.query("ROLLBACK");
      const residue = await database.query<{
        table_name: string | null;
        function_name: string | null;
        applied_count: number;
      }>(
        `SELECT
          to_regclass('bm.first_business_bootstrap_records')::text AS table_name,
          to_regprocedure('bm.bootstrap_first_business(text,text,text,text,text,text,text,text,time,time)')::text AS function_name,
          (SELECT count(*)::int FROM bm_migrations.applied WHERE name = $1) AS applied_count`,
        [migration051]
      );
      expect(residue.rows).toEqual([{ table_name: null, function_name: null, applied_count: 0 }]);
      const migrated = run("migrate.mjs", url);
      expect(migrated.status, migrated.stderr).toBe(0);
      expect(migrated.stdout.trim().split(/\r?\n/u).slice(-14)).toEqual([
        `applied ${migration051}`, "applied 052_v1_controlled_user_enrollment.sql",
        "applied 053_v1_daily_operations_readiness.sql", "applied 054_v1_transaction_lifecycle.sql",
        "applied 055_v1_daily_operations_qa_remediation.sql", "applied 056_v1_operations_admin_ux.sql",
        "applied 057_v1_operations_admin_ux_qa_remediation.sql",
        "applied 058_employee_operations_defaults_and_schedule_picker.sql",
        "applied 059_personal_entries_capability_ux.sql",
        "applied 060_schedule_override_coverage_ux.sql",
        "applied 061_schedule_coverage_qa_remediation.sql",
        "applied 062_schedule_publication_review_receipts.sql",
        "applied 063_weekly_workforce_comparison.sql",
          "applied 064_weekly_workforce_privacy_remediation.sql"
      ]);
      const replay = run("migrate.mjs", url);
      expect(replay.status, replay.stderr).toBe(0);
      expect(replay.stdout.trim().split(/\r?\n/u).slice(-14)).toEqual([
        `unchanged ${migration051}`, "unchanged 052_v1_controlled_user_enrollment.sql",
        "unchanged 053_v1_daily_operations_readiness.sql", "unchanged 054_v1_transaction_lifecycle.sql",
        "unchanged 055_v1_daily_operations_qa_remediation.sql", "unchanged 056_v1_operations_admin_ux.sql",
        "unchanged 057_v1_operations_admin_ux_qa_remediation.sql",
        "unchanged 058_employee_operations_defaults_and_schedule_picker.sql",
        "unchanged 059_personal_entries_capability_ux.sql",
        "unchanged 060_schedule_override_coverage_ux.sql",
        "unchanged 061_schedule_coverage_qa_remediation.sql",
        "unchanged 062_schedule_publication_review_receipts.sql",
        "unchanged 063_weekly_workforce_comparison.sql",
        "unchanged 064_weekly_workforce_privacy_remediation.sql"
      ]);
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
      await database.end();
    }
  }));
  it("atomically rejects migration 035 when migration-034 vendor state is nonempty", () =>
    disposable(async (url) => {
      await applyExactMigrations(url, allMigrations.slice(0, allMigrations.indexOf(bm013FoundationMigrations[0] ?? "")));
      const runtimeConnection = new URL(process.env.TEST_DATABASE_URL ?? "");
      runtimeConnection.pathname = new URL(url).pathname;
      const runtime = createDatabasePool(runtimeConnection.toString());
      const database = createDatabasePool(url);
      const tenantId = randomUUID(), legalEntityId = randomUUID(), locationId = randomUUID();
      const actorId = await provisionIdentity(runtime, {
        email: `migration-035-${randomUUID()}@example.test`,
        name: "Synthetic migration 035 actor", emailVerified: true
      });
      try {
        await createTenantFoundation(runtime, {
          tenantId, legalEntityId, locationId,
          tenantName: "Synthetic 035 guard tenant",
          legalEntityName: "Synthetic 035 guard entity",
          locationName: "Synthetic 035 guard location",
          locationType: "gas_station", timezone: "America/New_York",
          currency: "USD", currencyPrecision: 2,
          pncWindowCutoff: "22:00:00", businessDayCutoff: "04:00:00"
        });
        const client = await database.connect();
        try {
          await client.query("BEGIN");
          await client.query("SET LOCAL ROLE bm_queue_executor");
          await client.query(
            `INSERT INTO bm.permanent_vendors
               (tenant_id,id,name,created_by_actor_id)
             VALUES ($1,$2,'Legacy vendor must not be disclosed',$3)`,
            [tenantId, randomUUID(), actorId]
          );
          await client.query("COMMIT");
        } finally { client.release(); }
        const rejected = run("migrate.mjs", url);
        expect(rejected.status).not.toBe(0);
        expect(rejected.stderr).toContain("035 requires empty permanent-vendor state");
        expect(rejected.stderr).not.toContain("Legacy vendor");
        const verifyClient = await database.connect();
        try {
          await verifyClient.query("BEGIN");
          await verifyClient.query("SET LOCAL ROLE bm_queue_executor");
          expect((await verifyClient.query(
            "SELECT count(*)::int AS count FROM bm.permanent_vendors"
          )).rows[0]).toEqual({ count: 1 });
          await verifyClient.query("ROLLBACK");
        } finally { verifyClient.release(); }
        expect((await database.query(
          `SELECT count(*)::int AS count FROM information_schema.columns
            WHERE table_schema='bm' AND table_name='permanent_vendors'
              AND column_name='normalized_name'`
        )).rows[0]).toEqual({ count: 0 });
        expect((await database.query(
          "SELECT count(*)::int AS count FROM bm_migrations.applied WHERE name=$1",
          [bm013FoundationMigrations[0]]
        )).rows[0]).toEqual({ count: 0 });
      } finally { await runtime.end(); await database.end(); }
    }));
  it("upgrades 030 support rows conservatively and installs the BM-011 command boundary", () =>
    disposable(async (url) => {
      await applyExactMigrations(url, allMigrations.slice(0, allMigrations.indexOf(bm011SupportMigrations[0] ?? "")));
      const runtimeConnection = new URL(process.env.TEST_DATABASE_URL ?? "");
      runtimeConnection.pathname = new URL(url).pathname;
      const runtime = createDatabasePool(runtimeConnection.toString());
      const database = createDatabasePool(url);
      const tenantId = randomUUID(), legalEntityId = randomUUID(), locationId = randomUUID();
      try {
        await createTenantFoundation(runtime, {
          tenantId,
          tenantName: "Synthetic BM-011 upgrade tenant",
          legalEntityId,
          legalEntityName: "Synthetic BM-011 upgrade entity",
          locationId,
          locationName: "Synthetic BM-011 upgrade location",
          locationType: "gas_station",
          timezone: "America/New_York",
          currency: "USD",
          currencyPrecision: 2,
          pncWindowCutoff: "22:00:00",
          businessDayCutoff: "04:00:00"
        });
        const ownerId = await provisionIdentity(runtime, {
          email: `bm011-upgrade-owner-${randomUUID()}@example.test`,
          name: "Synthetic BM-011 upgrade owner",
          emailVerified: true
        });
        const ownerMembershipId = await provisionTenantPrimaryOwner(runtime, tenantId, ownerId);
        const administratorId = await provisionIdentity(runtime, {
          email: `bm011-upgrade-admin-${randomUUID()}@example.test`,
          name: "Synthetic BM-011 upgrade administrator",
          emailVerified: true
        });
        await runtime.query(
          "INSERT INTO bm_auth.platform_administrators (user_id) VALUES ($1)",
          [administratorId]
        );
        const approvedId = randomUUID(), safeId = randomUUID(), multiId = randomUUID();
        const wildcardId = randomUUID(), evidenceId = randomUUID(), scheduleId = randomUUID();
        const rejectedId = randomUUID();
        const legacyFixtures = [
          { id: approvedId, features: ["some_unknown_feature"], fields: ["secret"], status: "approved" },
          { id: safeId, features: ["about"], fields: ["name"], status: "approved" },
          { id: multiId, features: ["about", "some_unknown_feature"], fields: ["name"], status: "approved" },
          { id: wildcardId, features: ["about"], fields: ["*"], status: "approved" },
          { id: evidenceId, features: ["evidence"], fields: ["*"], status: "approved" },
          { id: scheduleId, features: ["schedules"], fields: ["*"], status: "approved" },
          { id: rejectedId, features: ["support_grants"], fields: ["secret"], status: "rejected" }
        ] as const;
        for (const legacy of legacyFixtures) {
          await database.query(
            `INSERT INTO bm.support_grants
             (tenant_id,id,administrator_user_id,mode,locations,features,actions,fields,
              starts_at,ends_at,status,requested_by_user_id,approved_by_membership_id,approved_at)
             VALUES ($1,$2,$3,'READ_ONLY',ARRAY[$4]::uuid[],$5::text[],ARRAY['view'],$6::text[],
              statement_timestamp()-interval '1 minute',statement_timestamp()+interval '1 hour',
              $7,$3,$8,$9)`,
            [tenantId, legacy.id, administratorId, locationId, [...legacy.features], [...legacy.fields],
              legacy.status, legacy.status === "approved" ? ownerMembershipId : null,
              legacy.status === "approved" ? new Date() : null]
          );
        }
        const migrated = run("migrate.mjs", url);
        expect(migrated.status, migrated.stderr).toBe(0);
        expect(migrated.stdout.trim().split(/\r?\n/u).slice(-34)).toEqual([
          "applied 031_bm011_support_grants.sql",
          "applied 032_mg04_operations_safe_drops.sql",
          "applied 033_mg04_business_day_concurrency.sql",
          "applied 034_mg04_operations_payouts.sql",
          "applied 035_bm013_foundation_followup.sql",
          "applied 036_bm014_payout_revisions.sql",
          "applied 037_bm014_cancellation_reason_visibility.sql",
          "applied 038_bm015_timekeeping_foundation.sql",
          "applied 039_bm015_application_foundation_bridge.sql",
          "applied 040_bm015_manager_time_log_creation.sql",
          "applied 041_bm015_employee_location_creation.sql",
          "applied 042_bm016_payroll_advances_allocations.sql",
          "applied 043_bm016_application_contract_alignment.sql",
          "applied 044_bm017_pos_reports_sales.sql",
          "applied 045_empty_payout_day_snapshot.sql",
          "applied 046_v1_discovery.sql",
          "applied 047_schedule_people_discovery.sql",
          "applied 048_payout_snapshot_business_day_guard.sql",
          "applied 049_v1_configuration_support_bootstrap.sql",
          "applied 050_v1_configuration_helper_execute_hardening.sql",
          "applied 051_v1_first_business_bootstrap.sql",
          "applied 052_v1_controlled_user_enrollment.sql",
          "applied 053_v1_daily_operations_readiness.sql",
          "applied 054_v1_transaction_lifecycle.sql",
          "applied 055_v1_daily_operations_qa_remediation.sql",
          "applied 056_v1_operations_admin_ux.sql",
          "applied 057_v1_operations_admin_ux_qa_remediation.sql",
          "applied 058_employee_operations_defaults_and_schedule_picker.sql",
          "applied 059_personal_entries_capability_ux.sql",
          "applied 060_schedule_override_coverage_ux.sql",
          "applied 061_schedule_coverage_qa_remediation.sql",
          "applied 062_schedule_publication_review_receipts.sql",
          "applied 063_weekly_workforce_comparison.sql",
          "applied 064_weekly_workforce_privacy_remediation.sql"
        ]);
        const rows = await database.query<{
          id: string;
          status: string;
          record_types: string[];
          public_actions: string[];
          public_fields: string[];
          scope_contract_version: number;
        }>(
          `SELECT id,status,record_types,public_actions,public_fields,scope_contract_version
             FROM bm.support_grants WHERE tenant_id=$1 ORDER BY id`,
          [tenantId]
        );
        const sqlProbe = await database.connect();
        const legacyResults: Record<string, boolean> = {};
        try {
          await sqlProbe.query("BEGIN");
          await sqlProbe.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
          await sqlProbe.query("SELECT set_config('app.actor_id', $1, true)", [administratorId]);
          const genericProbe = async (name: string, grantId: string, feature: string) => {
            await sqlProbe.query("SELECT set_config('app.support_grant_id', $1, true)", [grantId]);
            legacyResults[name] = (await sqlProbe.query<{ allowed: boolean }>(
              "SELECT bm.support_scope_allows($1, $2, $3, 'view') AS allowed",
              [tenantId, locationId, feature]
            )).rows[0]?.allowed ?? false;
          };
          await genericProbe("unknown_feature", approvedId, "some_unknown_feature");
          await genericProbe("safe_legacy", safeId, "about");
          await genericProbe("known_plus_unknown", multiId, "about");
          await genericProbe("legacy_wildcard_generic", wildcardId, "about");
          await sqlProbe.query("SELECT set_config('app.support_grant_id', $1, true)", [evidenceId]);
          legacyResults.evidence_wildcard = (await sqlProbe.query<{ allowed: boolean }>(
            "SELECT bm.evidence_action_authorized($1,$2,'view','arbitrary_private_field','operational') AS allowed",
            [tenantId, locationId]
          )).rows[0]?.allowed ?? false;
          legacyResults.scheduling = (await sqlProbe.query<{ allowed: boolean }>(
            "SELECT bm.schedule_action_authorized($1,$2,NULL,$3,$4,'view',false,false) AS allowed",
            [tenantId, administratorId, scheduleId, locationId]
          )).rows[0]?.allowed ?? false;
          legacyResults.live_access = (await sqlProbe.query<{ allowed: boolean }>(
            `SELECT bm.schedule_scope_authorized(
               $1,$2,NULL,$3,$4,ARRAY['view'],ARRAY['schedule'],statement_timestamp(),false,false
             ) AS allowed`,
            [tenantId, administratorId, scheduleId, locationId]
          )).rows[0]?.allowed ?? false;
        } finally {
          await sqlProbe.query("ROLLBACK").catch(() => undefined);
          sqlProbe.release();
        }
        expect(
          legacyResults,
          "BM-011 R1 legacy grants cannot bypass canonical support scope"
        ).toEqual({
          unknown_feature: false,
          safe_legacy: false,
          known_plus_unknown: false,
          legacy_wildcard_generic: false,
          evidence_wildcard: false,
          scheduling: false,
          live_access: false
        });
        await expect(resolvePolicyContext(runtime, administratorId, {
          selectedTenantId: tenantId,
          supportGrantId: approvedId
        })).rejects.toThrow("Support grant is not active");
        for (const legacy of legacyFixtures) {
          expect(rows.rows.find((row) => row.id === legacy.id)).toMatchObject({
            status: "rejected",
            record_types: [],
            public_actions: [],
            public_fields: [],
            scope_contract_version: 0
          });
        }
        await expect(database.query(
          `INSERT INTO bm.support_grants
           (tenant_id,id,administrator_user_id,mode,locations,features,actions,fields,
            starts_at,ends_at,status,requested_by_user_id,scope_contract_version)
           VALUES ($1,$2,$3,'READ_ONLY',ARRAY[$4]::uuid[],ARRAY['about'],ARRAY['view'],ARRAY['name'],
            statement_timestamp(),statement_timestamp()+interval '1 hour','requested',$3,2)`,
          [tenantId, randomUUID(), administratorId, locationId]
        )).rejects.toThrow("support_grants_contract_version_check");
        await expect(database.query(
          `INSERT INTO bm.support_grants
           (tenant_id,id,administrator_user_id,mode,locations,features,actions,fields,
            starts_at,ends_at,status,requested_by_user_id,approved_by_membership_id,approved_at,
            scope_contract_version)
           VALUES ($1,$2,$3,'READ_ONLY',ARRAY[$4]::uuid[],ARRAY['about'],ARRAY['view'],ARRAY['name'],
            statement_timestamp(),statement_timestamp()+interval '1 hour','approved',$3,$5,
            statement_timestamp(),0)`,
          [tenantId, randomUUID(), administratorId, locationId, ownerMembershipId]
        )).rejects.toThrow("support_grants_approved_contract_check");
        await expect(database.query(
          `INSERT INTO bm.support_grants
           (tenant_id,id,administrator_user_id,mode,locations,features,actions,fields,
            starts_at,ends_at,status,requested_by_user_id,record_types,public_actions,public_fields,
            scope_contract_version)
           VALUES ($1,$2,$3,'READ_ONLY',ARRAY[$4]::uuid[],ARRAY['integration_settings'],ARRAY['view'],
            ARRAY['name'],statement_timestamp(),statement_timestamp()+interval '1 hour','requested',$3,
            ARRAY['locations'],ARRAY['view'],ARRAY['name'],1)`,
          [tenantId, randomUUID(), administratorId, locationId]
        )).rejects.toThrow("support_grants_canonical_projection_check");
        expect((await database.query(
          `SELECT has_table_privilege('bm_app','bm.support_grants','INSERT,UPDATE,DELETE') AS mutates`
        )).rows[0]?.mutates).toBe(false);
      } finally {
        await Promise.all([runtime.end(), database.end()]);
      }
    }));
  it("upgrades seeded identity, access, schedule, support, and PNC data from exact 031 to current", () =>
    disposable(async (url) => {
      await applyExactMigrations(url, allMigrations.slice(0, allMigrations.indexOf(mg04OperationsMigrations[0] ?? "")));
      const runtimeConnection = new URL(process.env.TEST_DATABASE_URL ?? "");
      runtimeConnection.pathname = new URL(url).pathname;
      const runtime = createDatabasePool(runtimeConnection.toString());
      const database = createDatabasePool(url);
      const tenantId = randomUUID();
      const legalEntityId = randomUUID();
      const locationId = randomUUID();
      const machineId = randomUUID();
      const supportGrantId = randomUUID();
      try {
        await createTenantFoundation(runtime, {
          tenantId,
          legalEntityId,
          locationId,
          tenantName: "Synthetic MG-04 upgrade tenant",
          legalEntityName: "Synthetic MG-04 upgrade entity",
          locationName: "Synthetic MG-04 upgrade location",
          locationType: "gas_station",
          timezone: "America/New_York",
          currency: "USD",
          currencyPrecision: 2,
          pncWindowCutoff: "22:00:00",
          businessDayCutoff: "04:00:00"
        });
        const ownerId = await provisionIdentity(runtime, {
          email: `mg04-upgrade-owner-${randomUUID()}@example.test`,
          name: "Synthetic MG-04 upgrade owner",
          emailVerified: true
        });
        const ownerMembershipId = await provisionTenantPrimaryOwner(runtime, tenantId, ownerId);
        const administratorId = await provisionIdentity(runtime, {
          email: `mg04-upgrade-administrator-${randomUUID()}@example.test`,
          name: "Synthetic MG-04 upgrade administrator",
          emailVerified: true
        });
        await runtime.query(
          "INSERT INTO bm_auth.platform_administrators (user_id) VALUES ($1)",
          [administratorId]
        );
        await withPolicyTransaction(runtime, { tenantId, actorId: ownerId }, (client) => client.query(
          `INSERT INTO bm.pnc_machines
             (tenant_id,id,location_id,label,active_from)
           VALUES ($1,$2,$3,'Synthetic retained PNC','2020-01-01T00:00:00Z')`,
          [tenantId, machineId, locationId]
        ));
        const client = await database.connect();
        try {
          await client.query("BEGIN");
          await client.query("SET LOCAL ROLE bm_queue_executor");
          await client.query(
            `INSERT INTO bm.schedule_location_settings
               (tenant_id,location_id,updated_by_actor_id)
             VALUES ($1,$2,$3)`,
            [tenantId, locationId, ownerId]
          );
          await client.query(
            `INSERT INTO bm.support_grants
               (tenant_id,id,administrator_user_id,mode,locations,features,actions,fields,
                starts_at,ends_at,status,requested_by_user_id,record_types,public_actions,
                public_fields,scope_contract_version)
             VALUES ($1,$2,$3,'FULL',ARRAY[$4]::uuid[],ARRAY['operations'],
                ARRAY['create','view'],ARRAY['operations.*'],
                statement_timestamp(),statement_timestamp()+interval '1 hour','requested',$3,
                ARRAY['operations'],ARRAY['create','view'],ARRAY['operations.*'],1)`,
            [tenantId, supportGrantId, administratorId, locationId]
          );
          await client.query("COMMIT");
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        } finally {
          client.release();
        }

        const migrated = run("migrate.mjs", url);
        expect(migrated.status, migrated.stderr).toBe(0);
        expect(migrated.stdout.trim().split(/\r?\n/u)).toEqual([
          ...allMigrations.slice(0, allMigrations.indexOf(mg04OperationsMigrations[0] ?? "")).map((name) => `unchanged ${name}`),
          ...allMigrations.slice(allMigrations.indexOf(mg04OperationsMigrations[0] ?? "")).map((name) => `applied ${name}`)
        ]);
        const retainedClient = await database.connect();
        await retainedClient.query("BEGIN");
        await retainedClient.query("SET LOCAL ROLE bm_queue_executor");
        const retained = await retainedClient.query<{
          operations_grants: number;
          schedule_settings: number;
          support_grants: number;
          pnc_machines: number;
          operations_tables: number;
        }>(
          `SELECT
             (SELECT count(*)::int FROM bm.permission_grants
               WHERE tenant_id=$1 AND membership_id=$2 AND feature='operations') AS operations_grants,
             (SELECT count(*)::int FROM bm.schedule_location_settings
               WHERE tenant_id=$1 AND location_id=$3) AS schedule_settings,
             (SELECT count(*)::int FROM bm.support_grants
               WHERE tenant_id=$1 AND id=$4) AS support_grants,
             (SELECT count(*)::int FROM bm.pnc_machines
               WHERE tenant_id=$1 AND id=$5) AS pnc_machines,
             (SELECT count(*)::int FROM pg_class
               WHERE relnamespace='bm'::regnamespace AND relname=ANY(ARRAY[
                 'business_days','economic_events','operation_records',
                 'operation_record_revisions','safe_drop_revisions','operation_revision_evidence'
               ])) AS operations_tables`,
          [tenantId, ownerMembershipId, locationId, supportGrantId, machineId]
        );
        await retainedClient.query("ROLLBACK");
        retainedClient.release();
        expect(retained.rows[0]).toEqual({
          operations_grants: 1,
          schedule_settings: 1,
          support_grants: 1,
          pnc_machines: 1,
          operations_tables: 6
        });
        await checkApplied(url);
      } finally {
        await Promise.all([runtime.end(), database.end()]);
      }
    }));
  it("upgrades populated exact 032 state through 033/034 without data or function-security drift", () =>
    disposable(async (url) => {
      await applyExactMigrations(url, allMigrations.slice(0, allMigrations.indexOf(mg04ConcurrencyMigrations[0] ?? "")));
      const runtimeConnection = new URL(process.env.TEST_DATABASE_URL ?? "");
      runtimeConnection.pathname = new URL(url).pathname;
      const runtime = createDatabasePool(runtimeConnection.toString());
      const database = createDatabasePool(url);
      const tenantId = randomUUID();
      const legalEntityId = randomUUID();
      const locationId = randomUUID();
      const machineId = randomUUID();
      const supportGrantId = randomUUID();
      try {
        await createTenantFoundation(runtime, {
          tenantId,
          legalEntityId,
          locationId,
          tenantName: "Synthetic MG-04 concurrency upgrade tenant",
          legalEntityName: "Synthetic MG-04 concurrency upgrade entity",
          locationName: "Synthetic MG-04 concurrency upgrade location",
          locationType: "gas_station",
          timezone: "America/New_York",
          currency: "USD",
          currencyPrecision: 2,
          pncWindowCutoff: "22:00:00",
          businessDayCutoff: "04:00:00"
        });
        const ownerId = await provisionIdentity(runtime, {
          email: `mg04-concurrency-owner-${randomUUID()}@example.test`,
          name: "Synthetic MG-04 concurrency owner",
          emailVerified: true
        });
        const ownerMembershipId = await provisionTenantPrimaryOwner(runtime, tenantId, ownerId);
        const administratorId = await provisionIdentity(runtime, {
          email: `mg04-concurrency-admin-${randomUUID()}@example.test`,
          name: "Synthetic MG-04 concurrency administrator",
          emailVerified: true
        });
        const sessionId = randomUUID();
        await database.query(
          `INSERT INTO bm_auth.sessions
             (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
           VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',
                   statement_timestamp(),$4)`,
          [sessionId, ownerId, randomUUID().replaceAll("-", ""), tenantId]
        );
        await runtime.query(
          "INSERT INTO bm_auth.platform_administrators (user_id) VALUES ($1)",
          [administratorId]
        );
        await withPolicyTransaction(runtime, { tenantId, actorId: ownerId }, (client) => client.query(
          `INSERT INTO bm.pnc_machines
             (tenant_id,id,location_id,label,external_reference,active_from)
           VALUES ($1,$2,$3,'Synthetic retained PNC','MG04-033','2020-01-01T00:00:00Z')`,
          [tenantId, machineId, locationId]
        ));
        const evidence = await startEvidenceIntake(runtime, {
          tenantId,
          actorId: ownerId,
          locationId,
          originalFilename: "mg04-033-upgrade.pdf",
          declaredMediaType: "application/pdf",
          declaredByteSize: 5,
          declaredChecksumSha256: "3".repeat(64),
          purpose: "pnc_report",
          idempotencyKey: randomUUID()
        });
        const seedClient = await database.connect();
        try {
          await seedClient.query("BEGIN");
          await seedClient.query("SET LOCAL ROLE bm_queue_executor");
          await seedClient.query(
            `INSERT INTO bm.schedule_location_settings
               (tenant_id,location_id,updated_by_actor_id)
             VALUES ($1,$2,$3)`,
            [tenantId, locationId, ownerId]
          );
          await seedClient.query(
            `INSERT INTO bm.support_grants
               (tenant_id,id,administrator_user_id,mode,locations,features,actions,fields,
                starts_at,ends_at,status,requested_by_user_id,record_types,public_actions,
                public_fields,scope_contract_version)
             VALUES ($1,$2,$3,'FULL',ARRAY[$4]::uuid[],ARRAY['operations'],
                     ARRAY['create','view'],ARRAY['operations.*'],
                     statement_timestamp(),statement_timestamp()+interval '1 hour','requested',$3,
                     ARRAY['operations'],ARRAY['create','view'],ARRAY['operations.*'],1)`,
            [tenantId, supportGrantId, administratorId, locationId]
          );
          await seedClient.query("COMMIT");
        } catch (error) {
          await seedClient.query("ROLLBACK");
          throw error;
        } finally {
          seedClient.release();
        }
        const safeDrop = await createSafeDrop(runtime, {
          sessionId,
          locationId,
          occurredAt: "2026-09-17T12:00:00-04:00",
          shiftAssignmentId: null,
          category: "PNC Safe",
          amount: { currency: "USD", minorUnits: "325" },
          pncMachineId: machineId,
          evidenceIds: [],
          notes: "retained across 033",
          idempotencyKey: randomUUID()
        });
        const functionIdentity = async () => (await database.query(
          `SELECT procedure.oid::regprocedure::text AS identity,
                  pg_get_userbyid(procedure.proowner) AS owner,
                  procedure.prosecdef AS security_definer,
                  procedure.proconfig AS configuration,
                  has_function_privilege('public',procedure.oid,'EXECUTE') AS public_execute,
                  has_function_privilege('bm_app',procedure.oid,'EXECUTE') AS app_execute,
                  has_function_privilege('bm_worker',procedure.oid,'EXECUTE') AS worker_execute
             FROM pg_proc AS procedure
            WHERE procedure.pronamespace='bm'::regnamespace
              AND procedure.proname=ANY($1::text[])
            ORDER BY procedure.proname`,
          [["operations_business_day_for_date", "operations_business_day_for_instant"]]
        )).rows;
        const dataSnapshot = async () => (await database.query(
          `SELECT jsonb_build_object(
             'membership',(SELECT to_jsonb(row) FROM bm.tenant_memberships AS row
                            WHERE row.tenant_id=$1 AND row.id=$2),
              'permissions',(SELECT jsonb_agg(to_jsonb(row)-'assignment_default'-'operations_preset' ORDER BY row.id)
                              FROM bm.permission_grants AS row
                             WHERE row.tenant_id=$1 AND row.membership_id=$2
                               AND row.feature<>'sales_categories'),
             'schedule',(SELECT to_jsonb(row) FROM bm.schedule_location_settings AS row
                         WHERE row.tenant_id=$1 AND row.location_id=$3),
             'support',(SELECT to_jsonb(row) FROM bm.support_grants AS row
                        WHERE row.tenant_id=$1 AND row.id=$4),
             'evidence',(SELECT to_jsonb(row) FROM bm.evidence_objects AS row
                         WHERE row.tenant_id=$1 AND row.id=$5),
             'machine',(SELECT to_jsonb(row) FROM bm.pnc_machines AS row
                        WHERE row.tenant_id=$1 AND row.id=$6),
             'business_day',(SELECT to_jsonb(row) FROM bm.business_days AS row
                             WHERE row.tenant_id=$1 AND row.location_id=$3),
             'record',(SELECT to_jsonb(row) FROM bm.operation_records AS row
                       WHERE row.tenant_id=$1 AND row.id=$7),
             'revisions',(SELECT jsonb_agg(to_jsonb(row) ORDER BY row.version)
                            FROM bm.operation_record_revisions AS row
                           WHERE row.tenant_id=$1 AND row.operation_record_id=$7),
             'safe_drops',(SELECT jsonb_agg(to_jsonb(row) ORDER BY row.operation_revision_id)
                             FROM bm.safe_drop_revisions AS row
                            WHERE row.tenant_id=$1 AND row.operation_record_id=$7),
             'audits',(SELECT jsonb_agg(to_jsonb(row) ORDER BY row.id)
                         FROM bm.audit_events AS row
                        WHERE row.tenant_id=$1 AND row.record_id=$7),
             'outbox',(SELECT jsonb_agg(to_jsonb(row) ORDER BY row.id)
                         FROM bm.outbox_events AS row
                        WHERE row.tenant_id=$1 AND row.aggregate_id=$7)
           ) AS state`,
          [tenantId, ownerMembershipId, locationId, supportGrantId, evidence.id, machineId, safeDrop.id]
        )).rows[0]?.state;

        const securityBefore = await functionIdentity();
        const dataBefore = await dataSnapshot();
        const migrated = run("migrate.mjs", url);
        expect(migrated.status, migrated.stderr).toBe(0);
        expect(migrated.stdout.trim().split(/\r?\n/u)).toEqual([
          ...allMigrations.slice(0, allMigrations.indexOf(mg04ConcurrencyMigrations[0] ?? "")).map((name) => `unchanged ${name}`),
          ...allMigrations.slice(allMigrations.indexOf(mg04ConcurrencyMigrations[0] ?? "")).map((name) => `applied ${name}`)
        ]);
        expect(await functionIdentity()).toEqual(securityBefore);
        expect(securityBefore).toEqual([
          {
            identity: "bm.operations_business_day_for_date(uuid,uuid,date,boolean)",
            owner: "bm_queue_executor",
            security_definer: true,
            configuration: ["search_path=pg_catalog"],
            public_execute: false,
            app_execute: false,
            worker_execute: false
          },
          {
            identity: "bm.operations_business_day_for_instant(uuid,uuid,timestamp with time zone,boolean)",
            owner: "bm_queue_executor",
            security_definer: true,
            configuration: ["search_path=pg_catalog"],
            public_execute: false,
            app_execute: false,
            worker_execute: false
          }
        ]);
        expect(await dataSnapshot()).toEqual(dataBefore);
        expect((await database.query<{ all_legacy: boolean }>(`SELECT bool_and(NOT operations_preset) AS all_legacy
          FROM bm.permission_grants WHERE tenant_id=$1 AND membership_id=$2`,
          [tenantId, ownerMembershipId])).rows[0]?.all_legacy).toBe(true);
        expect((await database.query<{count:string}>(`SELECT count(*) FROM bm.permission_grants
          WHERE tenant_id=$1 AND membership_id=$2 AND feature='sales_categories' AND grant_source='role_template'`,
          [tenantId,ownerMembershipId])).rows[0]?.count).toBe("1");
        await checkApplied(url);
      } finally {
        await Promise.all([runtime.end(), database.end()]);
      }
    }));
  it("upgrades populated exact 033 state through current payout foundations and replays unchanged", () =>
    disposable(async (url) => {
      await applyExactMigrations(url, allMigrations.slice(0, allMigrations.indexOf(mg04PayoutMigrations[0] ?? "")));
      const runtimeConnection = new URL(process.env.TEST_DATABASE_URL ?? "");
      runtimeConnection.pathname = new URL(url).pathname;
      const runtime = createDatabasePool(runtimeConnection.toString());
      const database = createDatabasePool(url);
      const tenantId = randomUUID();
      const legalEntityId = randomUUID();
      const locationId = randomUUID();
      try {
        await createTenantFoundation(runtime, {
          tenantId,
          legalEntityId,
          locationId,
          tenantName: "Synthetic payout upgrade tenant",
          legalEntityName: "Synthetic payout upgrade entity",
          locationName: "Synthetic payout upgrade location",
          locationType: "gas_station",
          timezone: "America/New_York",
          currency: "USD",
          currencyPrecision: 2,
          pncWindowCutoff: "22:00:00",
          businessDayCutoff: "04:00:00"
        });
        const ownerId = await provisionIdentity(runtime, {
          email: `payout-upgrade-${randomUUID()}@example.test`,
          name: "Synthetic payout upgrade owner",
          emailVerified: true
        });
        await provisionTenantPrimaryOwner(runtime, tenantId, ownerId);
        const sessionId = randomUUID();
        await database.query(
          `INSERT INTO bm_auth.sessions
             (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
           VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',
                   statement_timestamp(),$4)`,
          [sessionId, ownerId, randomUUID().replaceAll("-", ""), tenantId]
        );
        const safeDrop = await createSafeDrop(runtime, {
          sessionId,
          locationId,
          occurredAt: "2026-09-17T12:00:00-04:00",
          shiftAssignmentId: null,
          category: "Reg Safe",
          amount: { currency: "USD", minorUnits: "425" },
          pncMachineId: null,
          evidenceIds: [],
          notes: "retained across 034",
          idempotencyKey: randomUUID()
        });
        const snapshot = async () => (await database.query(
          `SELECT jsonb_build_object(
             'record',(SELECT to_jsonb(row) FROM bm.operation_records AS row
                        WHERE row.tenant_id=$1 AND row.id=$2),
             'revisions',(SELECT jsonb_agg(to_jsonb(row) ORDER BY row.version)
                            FROM bm.operation_record_revisions AS row
                           WHERE row.tenant_id=$1 AND row.operation_record_id=$2),
             'safe_drops',(SELECT jsonb_agg(to_jsonb(row) ORDER BY row.operation_revision_id)
                             FROM bm.safe_drop_revisions AS row
                            WHERE row.tenant_id=$1 AND row.operation_record_id=$2),
             'audits',(SELECT jsonb_agg(to_jsonb(row) ORDER BY row.id)
                         FROM bm.audit_events AS row
                        WHERE row.tenant_id=$1 AND row.record_id=$2),
             'outbox',(SELECT jsonb_agg(to_jsonb(row) ORDER BY row.id)
                         FROM bm.outbox_events AS row
                        WHERE row.tenant_id=$1 AND row.aggregate_id=$2)
           ) AS state`,
          [tenantId, safeDrop.id]
        )).rows[0]?.state;
        const before = await snapshot();
        const migrated = run("migrate.mjs", url);
        expect(migrated.status, migrated.stderr).toBe(0);
        expect(migrated.stdout.trim().split(/\r?\n/u)).toEqual([
          ...allMigrations.slice(0, allMigrations.indexOf(mg04PayoutMigrations[0] ?? "")).map((name) => `unchanged ${name}`),
          ...allMigrations.slice(allMigrations.indexOf(mg04PayoutMigrations[0] ?? "")).map((name) => `applied ${name}`)
        ]);
        expect(await snapshot()).toEqual(before);
        const payoutFoundation = await database.query<{
          payout_tables: number; executor_functions: number;
        }>(
          `SELECT
             (SELECT count(*)::int FROM pg_class AS relation
               WHERE relation.relnamespace='bm'::regnamespace
                 AND relation.relname=ANY(ARRAY[
                   'location_payout_policies','permanent_vendors',
                   'permanent_vendor_locations','payout_revisions','payout_cancellations'
                 ])) AS payout_tables,
             (SELECT count(*)::int FROM pg_proc AS procedure
               WHERE procedure.pronamespace='bm'::regnamespace
                 AND procedure.proname=ANY(ARRAY[
                   'create_payout','get_payout','list_payouts','create_permanent_vendor',
                   'correct_payout','cancel_payout','list_payout_revisions'
                 ])
                 AND procedure.proowner='bm_queue_executor'::regrole
                 AND procedure.prosecdef) AS executor_functions`
        );
        expect(payoutFoundation.rows[0]).toEqual({ payout_tables: 5, executor_functions: 7 });
        await checkApplied(url);
        const replay = run("migrate.mjs", url);
        expect(replay.status, replay.stderr).toBe(0);
        expect(replay.stdout.trim().split(/\r?\n/u))
          .toEqual(allMigrations.map((name) => `unchanged ${name}`));
      } finally {
        await Promise.all([runtime.end(), database.end()]);
      }
    }));
  it("upgrades exact 001-025 without rewriting evidence or broadening table ACL", () =>
    disposable(async (url) => {
      const through025 = [...existingMigrations, ...foundationEvidenceMigrations.slice(0, -1)];
      await applyExactMigrations(url, through025);
      const runtimeConnection = new URL(process.env.TEST_DATABASE_URL ?? "");
      runtimeConnection.pathname = new URL(url).pathname;
      const runtime = createDatabasePool(runtimeConnection.toString());
      const database = createDatabasePool(url);
      const fixture = {
        tenantId: randomUUID(), ownerId: randomUUID(), legalEntityId: randomUUID(),
        locationId: randomUUID()
      };
      try {
        await createTenantFoundation(runtime, {
          ...fixture,
          actorId: fixture.ownerId,
          tenantName: "Synthetic migration 025 tenant",
          legalEntityName: "Synthetic migration 025 entity",
          locationName: "Synthetic migration 025 location",
          locationType: "gas_station",
          timezone: "America/New_York",
          currency: "USD",
          currencyPrecision: 2,
          pncWindowCutoff: "22:00:00",
          businessDayCutoff: "04:00:00"
        });
        await runtime.query(
          `INSERT INTO bm_auth.users (id,name,email,email_verified,status)
           VALUES ($1,'Synthetic migration 025 owner',$2,true,'active')`,
          [fixture.ownerId, `migration-025-${fixture.ownerId}@example.invalid`]
        );
        await provisionTenantPrimaryOwner(runtime, fixture.tenantId, fixture.ownerId);
        const intake = await startEvidenceIntake(runtime, {
          tenantId: fixture.tenantId,
          actorId: fixture.ownerId,
          locationId: fixture.locationId,
          originalFilename: "migration-025-unknown.pdf",
          declaredMediaType: "application/pdf",
          declaredByteSize: 5,
          declaredChecksumSha256: "c".repeat(64),
          purpose: "entry_attachment",
          idempotencyKey: randomUUID()
        });
        const sessionId = randomUUID();
        await runtime.query(
          `INSERT INTO bm_auth.sessions
            (id,user_id,token,expires_at,auth_method,selected_tenant_id)
           VALUES ($1,$2,$3,transaction_timestamp()+interval '1 hour','passkey',$4)`,
          [sessionId, fixture.ownerId, `synthetic-migration-026-${randomUUID()}`, fixture.tenantId]
        );
        const snapshot = async () => (await database.query(
          `SELECT jsonb_build_object(
            'evidence', (SELECT to_jsonb(object) FROM bm.evidence_objects object
              WHERE tenant_id=$1 AND id=$2),
            'declaration', (SELECT to_jsonb(declaration)
              FROM bm.evidence_intake_declarations declaration
              WHERE tenant_id=$1 AND evidence_id=$2),
            'audits', (SELECT jsonb_agg(to_jsonb(audit) ORDER BY audit.id)
              FROM bm.audit_events audit WHERE tenant_id=$1 AND record_id=$2),
            'idempotency', (SELECT jsonb_agg(to_jsonb(command) ORDER BY command.operation)
              FROM bm.idempotency_records command
              WHERE tenant_id=$1 AND response->>'id'=$2::text)
          ) AS state,
          jsonb_build_object(
            'object_select',has_table_privilege('bm_app','bm.evidence_objects','SELECT'),
            'object_mutate',has_table_privilege('bm_app','bm.evidence_objects','INSERT,UPDATE,DELETE'),
            'version_select',has_table_privilege('bm_app','bm.evidence_object_versions','SELECT'),
            'version_mutate',has_table_privilege('bm_app','bm.evidence_object_versions','INSERT,UPDATE,DELETE'),
            'declaration_select',has_table_privilege('bm_app','bm.evidence_intake_declarations','SELECT'),
            'declaration_mutate',has_table_privilege('bm_app','bm.evidence_intake_declarations','INSERT,UPDATE,DELETE')
          ) AS acl`,
          [fixture.tenantId, intake.id]
        )).rows[0];
        const before = await snapshot();
        const migrated = run("migrate.mjs", url);
        expect(migrated.status, migrated.stderr).toBe(0);
        expect(migrated.stdout.trim().split(/\r?\n/u)).toEqual([
          ...through025.map((name) => `unchanged ${name}`),
          "applied 026_evidence_upload_context_authenticated_authority.sql",
          "applied 027_schedule_foundation.sql",
          "applied 028_bm009_schedule_contract_bridge.sql",
          "applied 029_bm009_schedule_read_replay_hardening.sql",
          "applied 030_bm010_live_access_foundation.sql",
          "applied 031_bm011_support_grants.sql",
          "applied 032_mg04_operations_safe_drops.sql",
          "applied 033_mg04_business_day_concurrency.sql",
          "applied 034_mg04_operations_payouts.sql",
          "applied 035_bm013_foundation_followup.sql",
          "applied 036_bm014_payout_revisions.sql",
          "applied 037_bm014_cancellation_reason_visibility.sql",
          "applied 038_bm015_timekeeping_foundation.sql",
          "applied 039_bm015_application_foundation_bridge.sql",
          "applied 040_bm015_manager_time_log_creation.sql",
          "applied 041_bm015_employee_location_creation.sql",
          "applied 042_bm016_payroll_advances_allocations.sql",
          "applied 043_bm016_application_contract_alignment.sql",
          "applied 044_bm017_pos_reports_sales.sql",
          "applied 045_empty_payout_day_snapshot.sql",
          "applied 046_v1_discovery.sql",
          "applied 047_schedule_people_discovery.sql",
          "applied 048_payout_snapshot_business_day_guard.sql",
          "applied 049_v1_configuration_support_bootstrap.sql",
          "applied 050_v1_configuration_helper_execute_hardening.sql",
          "applied 051_v1_first_business_bootstrap.sql",
          "applied 052_v1_controlled_user_enrollment.sql",
          "applied 053_v1_daily_operations_readiness.sql",
          "applied 054_v1_transaction_lifecycle.sql",
          "applied 055_v1_daily_operations_qa_remediation.sql",
          "applied 056_v1_operations_admin_ux.sql",
          "applied 057_v1_operations_admin_ux_qa_remediation.sql",
          "applied 058_employee_operations_defaults_and_schedule_picker.sql",
          "applied 059_personal_entries_capability_ux.sql",
           "applied 060_schedule_override_coverage_ux.sql",
           "applied 061_schedule_coverage_qa_remediation.sql",
           "applied 062_schedule_publication_review_receipts.sql",
           "applied 063_weekly_workforce_comparison.sql",
          "applied 064_weekly_workforce_privacy_remediation.sql"
        ]);
        expect(await snapshot()).toEqual(before);
        await expect(getEvidenceUploadContext(runtime, {
          sessionId,
          evidenceId: intake.id
        })).resolves.toMatchObject({
          metadataVersion: 1,
          nextObjectVersion: 1
        });
        await checkApplied(url);
      } finally {
        await runtime.end();
        await database.end();
      }
    }));
  it("upgrades a valid seeded 001-018 database without reset or ambiguous backfill", () => disposable(async (url) => {
    await applyExactMigrations(url, approvedThrough014);
    const ids = await seedMg02UpgradeData(url);
    await applyExactMigrations(url, mg02Migrations.slice(3));
    const migrated = run("migrate.mjs", url);
    expect(migrated.status, migrated.stderr).toBe(0);
    expect(migrated.stdout.trim().split(/\r?\n/u)).toEqual([
      ...existingMigrations.map((name) => `unchanged ${name}`),
      ...allMigrations.slice(existingMigrations.length).map((name) => `applied ${name}`)
    ]);
    const database = createDatabasePool(url);
    try {
      const preserved = await queryAsTenant<{ evidence: number; versions: number; jobs: number; declarations: number }>(
        database,
        ids.tenant,
        `SELECT
          (SELECT count(*)::int FROM bm.evidence_objects WHERE id = $1) AS evidence,
          (SELECT count(*)::int FROM bm.evidence_object_versions WHERE evidence_id = $1) AS versions,
          (SELECT count(*)::int FROM bm.durable_jobs WHERE id = $2) AS jobs,
          (SELECT count(*)::int FROM bm.evidence_intake_declarations WHERE evidence_id = $1) AS declarations`,
        [ids.evidence, ids.job]
      );
      expect(preserved[0]).toEqual({ evidence: 1, versions: 1, jobs: 1, declarations: 0 });
    } finally {
      await database.end();
    }
    await checkApplied(url);
  }));
  it("upgrades poisoned 001-021 verification history and drains it without reset or rewrite", () =>
    disposable(async (url) => {
      const through021 = [...existingMigrations, ...foundationEvidenceMigrations.slice(0, 3)];
      await applyExactMigrations(url, through021);
      const runtimeUrl = new URL(process.env.TEST_DATABASE_URL ?? "");
      runtimeUrl.pathname = new URL(url).pathname;
      const workerUrl = new URL(process.env.TEST_WORKER_DATABASE_URL ?? "");
      workerUrl.pathname = new URL(url).pathname;
      const runtime = createDatabasePool(runtimeUrl.toString());
      const worker = createDatabasePool(workerUrl.toString());
      const database = createDatabasePool(url);
      const digest = "a".repeat(64);
      const createFixture = async (label: string) => {
        const fixture = {
          tenantId: randomUUID(), ownerId: randomUUID(), legalEntityId: randomUUID(),
          locationId: randomUUID()
        };
        await createTenantFoundation(runtime, {
          tenantId: fixture.tenantId,
          actorId: fixture.ownerId,
          legalEntityId: fixture.legalEntityId,
          locationId: fixture.locationId,
          tenantName: `Synthetic 022 upgrade ${label} tenant`,
          legalEntityName: `Synthetic 022 upgrade ${label} entity`,
          locationName: `Synthetic 022 upgrade ${label} location`,
          locationType: "gas_station",
          timezone: "America/New_York",
          currency: "USD",
          currencyPrecision: 2,
          pncWindowCutoff: "22:00:00",
          businessDayCutoff: "04:00:00"
        });
        await runtime.query(
          `INSERT INTO bm_auth.users (id,name,email,email_verified,status)
           VALUES ($1,$2,$3,true,'active')`,
          [fixture.ownerId, `Synthetic 022 ${label} owner`,
            `migration-022-${label}-${fixture.ownerId}@example.invalid`]
        );
        await provisionTenantPrimaryOwner(runtime, fixture.tenantId, fixture.ownerId);
        return fixture;
      };
      const [tenantA, tenantB] = await Promise.all([
        createFixture("a"), createFixture("b")
      ]);
      const start = (fixture: typeof tenantA) => startEvidenceIntake(runtime, {
        tenantId: fixture.tenantId,
        actorId: fixture.ownerId,
        locationId: fixture.locationId,
        originalFilename: "upgrade.pdf",
        declaredMediaType: "application/pdf",
        declaredByteSize: 5,
        declaredChecksumSha256: digest,
        purpose: "pnc_report",
        idempotencyKey: randomUUID()
      });
      const objectKey = (fixture: typeof tenantA, evidenceId: string, version: number) =>
        `tenants/${fixture.tenantId}/evidence/${evidenceId}/versions/${version}/original`;
      const commit = (
        fixture: typeof tenantA,
        evidenceId: string,
        expectedEvidenceVersion: number,
        objectVersion: number
      ) => commitEvidenceContent(runtime, {
        tenantId: fixture.tenantId,
        actorId: fixture.ownerId,
        evidenceId,
        expectedEvidenceVersion,
        objectVersion,
        actualMediaType: "application/pdf",
        actualByteSize: 5,
        actualChecksumSha256: digest,
        storageProvider: "local-test",
        storageKey: objectKey(fixture, evidenceId, objectVersion),
        idempotencyKey: randomUUID()
      });
      const enqueueExpected = async (eventId: string) => {
        for (let index = 0; index < 50; index += 1) {
          const result = await processOneEvidenceVerificationJobEnqueue(worker);
          if (result.status === "enqueued" && result.eventId === eventId) return result.jobId;
          if (result.status === "idle") break;
        }
        throw new Error("Expected upgrade verification event was not enqueued.");
      };
      const claimExpected = async (jobId: string, leaseSeconds = 30): Promise<EvidenceVerificationClaim> => {
        for (let index = 0; index < 50; index += 1) {
          const result = await claimNextEvidenceVerificationJob(worker, leaseSeconds);
          if (result.status === "claimed" && result.claim.jobId === jobId) return result.claim;
          if (result.status === "idle") break;
          if (result.status === "claimed") {
            await settleEvidenceVerificationSuccess(worker, result.claim, {
              objectState: "present",
              checksumSha256: result.claim.storedChecksumSha256,
              byteSize: result.claim.storedByteSize,
              detectedMediaType: result.claim.storedMediaType
            });
          }
        }
        throw new Error("Expected upgrade verification job was not claimed.");
      };
      const postponeDelivery = async (tenantId: string, eventId: string) => {
        await database.query(
          `UPDATE bm.outbox_deliveries
              SET available_at=transaction_timestamp()+interval '1 day'
            WHERE tenant_id=$1 AND event_id=$2
              AND consumer='evidence-verify-job-enqueuer'`,
          [tenantId, eventId]
        );
      };
      const commitSupersedingHead = async (fixture: typeof tenantA, evidenceId: string) => {
        const superseding = await commit(fixture, evidenceId, 2, 2);
        await postponeDelivery(fixture.tenantId, superseding.outbox_event_id);
        return superseding;
      };

      try {
        const retryableEvidence = await start(tenantA);
        const retryableV1 = await commit(tenantA, retryableEvidence.id, 1, 1);
        const retryableJob = await enqueueExpected(retryableV1.outbox_event_id);
        const retryableClaim = await claimExpected(retryableJob);
        await expect(settleEvidenceVerificationFailure(
          worker, retryableClaim, "Synthetic pre-022 retryable attempt"
        )).resolves.toBe("retryable");
        await commitSupersedingHead(tenantA, retryableEvidence.id);

        const runningEvidence = await start(tenantA);
        const runningV1 = await commit(tenantA, runningEvidence.id, 1, 1);
        const runningJob = await enqueueExpected(runningV1.outbox_event_id);
        const expiredClaim = await claimExpected(runningJob, 1);
        await commitSupersedingHead(tenantA, runningEvidence.id);

        const pendingEvidence = await start(tenantA);
        const pendingV1 = await commit(tenantA, pendingEvidence.id, 1, 1);
        const pendingJob = await enqueueExpected(pendingV1.outbox_event_id);
        await commitSupersedingHead(tenantA, pendingEvidence.id);

        const activeEvidence = await start(tenantA);
        const activeV1 = await commit(tenantA, activeEvidence.id, 1, 1);
        await postponeDelivery(tenantA.tenantId, activeV1.outbox_event_id);

        await delay(1_100);
        const validJobEvidence = await start(tenantB);
        const validJobCommit = await commit(tenantB, validJobEvidence.id, 1, 1);
        const validJob = await enqueueExpected(validJobCommit.outbox_event_id);

        const malformedEvent = randomUUID();
        const malformedAggregate = randomUUID();
        const malformedClient = await database.connect();
        try {
          await malformedClient.query("BEGIN");
          await malformedClient.query("SET LOCAL ROLE bm_queue_executor");
          await malformedClient.query(
            `INSERT INTO bm.outbox_events
              (tenant_id,id,location_id,aggregate_type,aggregate_id,aggregate_version,
               event_type,schema_version,payload)
             VALUES ($1,$2,$3,'evidence',$4,1,'internal.evidence.verify.v1',1,$5::jsonb)`,
            [tenantA.tenantId, malformedEvent, tenantA.locationId, malformedAggregate,
              `{"evidence_id":"${malformedAggregate}","evidence_object_version":${"9".repeat(5_000)}}`]
          );
          await malformedClient.query(
            `INSERT INTO bm.outbox_deliveries (tenant_id,event_id,consumer)
             VALUES ($1,$2,'evidence-verify-job-enqueuer')`,
            [tenantA.tenantId, malformedEvent]
          );
          await malformedClient.query("COMMIT");
        } catch (error) {
          await malformedClient.query("ROLLBACK");
          throw error;
        } finally {
          malformedClient.release();
        }

        await delay(5);
        const validDeliveryEvidence = await start(tenantB);
        const validDeliveryCommit = await commit(tenantB, validDeliveryEvidence.id, 1, 1);

        const historicalIds = [retryableJob, runningJob, pendingJob, validJob];
        const before = (await database.query(
          `SELECT
            (SELECT count(*)::int FROM bm.durable_jobs WHERE id=ANY($1::uuid[])) AS jobs,
            (SELECT count(*)::int FROM bm.job_enqueue_receipts WHERE job_id=ANY($1::uuid[])) AS receipts,
            (SELECT count(*)::int FROM bm.consumer_effects
              WHERE consumer='evidence-verify-job-enqueuer' AND effect->>'job_id'=ANY($2::text[])) AS effects,
            (SELECT count(*)::int FROM bm.job_attempts WHERE job_id=ANY($1::uuid[])) AS attempts`,
          [historicalIds, historicalIds]
        )).rows[0];
        expect(before).toEqual({ jobs: 4, receipts: 4, effects: 4, attempts: 2 });

        const migrated = run("migrate.mjs", url);
        expect(migrated.status, migrated.stderr).toBe(0);
        expect(migrated.stdout.trim().split(/\r?\n/u)).toEqual([
          ...through021.map((name) => `unchanged ${name}`),
          "applied 022_evidence_verification_queue_poisoning_remediation.sql",
          "applied 023_evidence_verify_canonical_payload.sql",
          "applied 024_evidence_verify_operation_recovery.sql",
          "applied 025_evidence_upload_context.sql",
          "applied 026_evidence_upload_context_authenticated_authority.sql",
          "applied 027_schedule_foundation.sql",
          "applied 028_bm009_schedule_contract_bridge.sql",
          "applied 029_bm009_schedule_read_replay_hardening.sql",
          "applied 030_bm010_live_access_foundation.sql",
          "applied 031_bm011_support_grants.sql",
          "applied 032_mg04_operations_safe_drops.sql",
          "applied 033_mg04_business_day_concurrency.sql",
          "applied 034_mg04_operations_payouts.sql",
          "applied 035_bm013_foundation_followup.sql",
          "applied 036_bm014_payout_revisions.sql",
          "applied 037_bm014_cancellation_reason_visibility.sql",
          "applied 038_bm015_timekeeping_foundation.sql",
          "applied 039_bm015_application_foundation_bridge.sql",
          "applied 040_bm015_manager_time_log_creation.sql",
          "applied 041_bm015_employee_location_creation.sql",
          "applied 042_bm016_payroll_advances_allocations.sql",
          "applied 043_bm016_application_contract_alignment.sql",
          "applied 044_bm017_pos_reports_sales.sql",
          "applied 045_empty_payout_day_snapshot.sql",
          "applied 046_v1_discovery.sql",
          "applied 047_schedule_people_discovery.sql",
          "applied 048_payout_snapshot_business_day_guard.sql",
          "applied 049_v1_configuration_support_bootstrap.sql",
          "applied 050_v1_configuration_helper_execute_hardening.sql",
          "applied 051_v1_first_business_bootstrap.sql",
          "applied 052_v1_controlled_user_enrollment.sql",
          "applied 053_v1_daily_operations_readiness.sql",
          "applied 054_v1_transaction_lifecycle.sql",
          "applied 055_v1_daily_operations_qa_remediation.sql",
          "applied 056_v1_operations_admin_ux.sql",
          "applied 057_v1_operations_admin_ux_qa_remediation.sql",
          "applied 058_employee_operations_defaults_and_schedule_picker.sql",
          "applied 059_personal_entries_capability_ux.sql",
           "applied 060_schedule_override_coverage_ux.sql",
           "applied 061_schedule_coverage_qa_remediation.sql",
           "applied 062_schedule_publication_review_receipts.sql",
           "applied 063_weekly_workforce_comparison.sql",
          "applied 064_weekly_workforce_privacy_remediation.sql"
        ]);
        expect((await database.query(
          `SELECT
            (SELECT count(*)::int FROM bm.durable_jobs WHERE id=ANY($1::uuid[])) AS jobs,
            (SELECT count(*)::int FROM bm.job_enqueue_receipts WHERE job_id=ANY($1::uuid[])) AS receipts,
            (SELECT count(*)::int FROM bm.consumer_effects
              WHERE consumer='evidence-verify-job-enqueuer' AND effect->>'job_id'=ANY($2::text[])) AS effects,
            (SELECT count(*)::int FROM bm.job_attempts WHERE job_id=ANY($1::uuid[])) AS attempts`,
          [historicalIds, historicalIds]
        )).rows[0]).toEqual(before);

        await expect(commit(tenantA, activeEvidence.id, 2, 2))
          .rejects.toThrow(/verification is still active/u);
        expect((await database.query<{ count: number }>(
          `SELECT count(*)::int AS count FROM bm.evidence_object_versions
            WHERE tenant_id=$1 AND evidence_id=$2 AND object_version=2`,
          [tenantA.tenantId, activeEvidence.id]
        )).rows[0]?.count).toBe(0);

        const progressed = await claimNextEvidenceVerificationJob(worker);
        expect(progressed).toMatchObject({ status: "claimed", claim: { jobId: validJob } });
        if (progressed.status !== "claimed") throw new Error("Expected valid Tenant B job after stale Tenant A work.");
        await settleEvidenceVerificationSuccess(worker, progressed.claim, {
          objectState: "present", checksumSha256: digest, byteSize: 5,
          detectedMediaType: "application/pdf"
        });
        await expect(settleEvidenceVerificationSuccess(worker, expiredClaim, {
          objectState: "present", checksumSha256: digest, byteSize: 5,
          detectedMediaType: "application/pdf"
        })).rejects.toThrow();
        const staleRows = (await database.query(
          `SELECT job.id,job.status,job.last_error_code,job.lease_token,
                  operation.state AS operation_state,operation.error_code AS operation_error,
                  array_agg(attempt.outcome ORDER BY attempt.attempt_number)
                    FILTER (WHERE attempt.attempt_number IS NOT NULL) AS outcomes
             FROM bm.durable_jobs job
             JOIN bm.evidence_async_operations operation
               ON operation.tenant_id=job.tenant_id AND operation.id=job.operation_id
             LEFT JOIN bm.job_attempts attempt
               ON attempt.tenant_id=job.tenant_id AND attempt.job_id=job.id
            WHERE job.id=ANY($1::uuid[])
            GROUP BY job.id,job.status,job.last_error_code,job.lease_token,
                     operation.state,operation.error_code
            ORDER BY job.id`,
          [[retryableJob, runningJob, pendingJob]]
        )).rows;
        expect(staleRows).toHaveLength(3);
        expect(staleRows.every((row) =>
          row.status === "quarantined" && row.last_error_code === "VERIFICATION_SUPERSEDED" &&
          row.lease_token === null && row.operation_state === "failed" &&
          row.operation_error === "VERIFICATION_SUPERSEDED"
        )).toBe(true);
        expect(staleRows.find((row) => row.id === retryableJob)?.outcomes).toEqual(["retryable"]);
        expect(staleRows.find((row) => row.id === runningJob)?.outcomes).toEqual(["quarantined"]);
        expect(staleRows.find((row) => row.id === pendingJob)?.outcomes).toEqual(["quarantined"]);

        await expect(processOneEvidenceVerificationJobEnqueue(worker)).resolves.toMatchObject({
          status: "quarantined", eventId: malformedEvent
        });
        await expect(processOneEvidenceVerificationJobEnqueue(worker)).resolves.toMatchObject({
          status: "enqueued", eventId: validDeliveryCommit.outbox_event_id
        });
        expect((await database.query(
          `SELECT delivery.status,delivery.attempt_count,
                  (SELECT count(*)::int FROM bm.durable_jobs job
                    WHERE job.tenant_id=delivery.tenant_id
                      AND job.source_outbox_event_id=delivery.event_id) AS jobs
             FROM bm.outbox_deliveries delivery
            WHERE delivery.tenant_id=$1 AND delivery.event_id=$2
              AND delivery.consumer='evidence-verify-job-enqueuer'`,
          [tenantA.tenantId, malformedEvent]
        )).rows[0]).toEqual({ status: "quarantined", attempt_count: 1, jobs: 0 });

        const replay = run("migrate.mjs", url);
        expect(replay.status, replay.stderr).toBe(0);
        expect(replay.stdout.trim().split(/\r?\n/u)).toEqual(
          allMigrations.map((name) => `unchanged ${name}`)
        );
        await checkApplied(url);
      } finally {
        await Promise.all([runtime.end(), worker.end(), database.end()]);
      }
    }), 60_000);
  it("upgrades 001-022 legacy v1 work through latest without rewrite and drains it safely", () =>
    disposable(async (url) => {
      const through022 = [...existingMigrations, ...foundationEvidenceMigrations.slice(0, 4)];
      await applyExactMigrations(url, through022);
      const runtimeUrl = new URL(process.env.TEST_DATABASE_URL ?? "");
      runtimeUrl.pathname = new URL(url).pathname;
      const workerUrl = new URL(process.env.TEST_WORKER_DATABASE_URL ?? "");
      workerUrl.pathname = new URL(url).pathname;
      const runtime = createDatabasePool(runtimeUrl.toString());
      const worker = createDatabasePool(workerUrl.toString());
      const database = createDatabasePool(url);
      const fixture = {
        tenantId: randomUUID(), ownerId: randomUUID(), legalEntityId: randomUUID(),
        locationId: randomUUID()
      };
      const digest = "c".repeat(64);
      const start = () => startEvidenceIntake(runtime, {
        tenantId: fixture.tenantId, actorId: fixture.ownerId, locationId: fixture.locationId,
        originalFilename: "legacy-v1.pdf", declaredMediaType: "application/pdf",
        declaredByteSize: 5, declaredChecksumSha256: digest, purpose: "pnc_report",
        idempotencyKey: randomUUID()
      });
      const commit = (evidenceId: string) => commitEvidenceContent(runtime, {
        tenantId: fixture.tenantId, actorId: fixture.ownerId, evidenceId,
        expectedEvidenceVersion: 1, objectVersion: 1, actualMediaType: "application/pdf",
        actualByteSize: 5, actualChecksumSha256: digest, storageProvider: "local-test",
        storageKey: `tenants/${fixture.tenantId}/evidence/${evidenceId}/versions/1/original`,
        idempotencyKey: randomUUID()
      });
      try {
        await createTenantFoundation(runtime, {
          tenantId: fixture.tenantId, actorId: fixture.ownerId,
          legalEntityId: fixture.legalEntityId, locationId: fixture.locationId,
          tenantName: "Synthetic 023 upgrade tenant",
          legalEntityName: "Synthetic 023 upgrade entity",
          locationName: "Synthetic 023 upgrade location", locationType: "gas_station",
          timezone: "America/New_York", currency: "USD", currencyPrecision: 2,
          pncWindowCutoff: "22:00:00", businessDayCutoff: "04:00:00"
        });
        await runtime.query(
          `INSERT INTO bm_auth.users (id,name,email,email_verified,status)
           VALUES ($1,'Synthetic 023 owner',$2,true,'active')`,
          [fixture.ownerId, `migration-023-${fixture.ownerId}@example.invalid`]
        );
        await provisionTenantPrimaryOwner(runtime, fixture.tenantId, fixture.ownerId);

        const retryEvidence = await start();
        const retryCommit = await commit(retryEvidence.id);
        expect((await database.query(
          "SELECT event_type,payload FROM bm.outbox_events WHERE id=$1",
          [retryCommit.outbox_event_id]
        )).rows[0]).toEqual({
          event_type: "internal.evidence.verify.v1",
          payload: { evidence_id: retryEvidence.id, evidence_object_version: 1 }
        });
        const enqueued = await processOneEvidenceVerificationJobEnqueue(worker);
        expect(enqueued).toMatchObject({ status: "enqueued", eventId: retryCommit.outbox_event_id });
        if (enqueued.status !== "enqueued") throw new Error("Expected legacy v1 enqueue fixture.");
        const claimed = await claimNextEvidenceVerificationJob(worker);
        expect(claimed).toMatchObject({ status: "claimed", claim: { jobId: enqueued.jobId } });
        if (claimed.status !== "claimed") throw new Error("Expected legacy v1 claim fixture.");
        await expect(settleEvidenceVerificationFailure(worker, claimed.claim, "Synthetic legacy retry"))
          .resolves.toBe("retryable");

        const pendingEvidence = await start();
        const pendingCommit = await commit(pendingEvidence.id);
        const evidenceIds = [retryEvidence.id, pendingEvidence.id];
        const snapshot = async () => (await database.query(
          `SELECT
            (SELECT jsonb_agg(to_jsonb(event) - 'recovery_operation_id' - 'recovery_source_event_id'
                - 'actor' - 'causation_id'
                ORDER BY event.id) FROM bm.outbox_events event
              WHERE event.aggregate_id=ANY($1::uuid[])) AS events,
            (SELECT jsonb_agg(to_jsonb(delivery) ORDER BY delivery.event_id) FROM bm.outbox_deliveries delivery
              JOIN bm.outbox_events event ON event.tenant_id=delivery.tenant_id AND event.id=delivery.event_id
              WHERE event.aggregate_id=ANY($1::uuid[])) AS deliveries,
            (SELECT jsonb_agg(to_jsonb(job) ORDER BY job.id) FROM bm.durable_jobs job
              WHERE job.evidence_id=ANY($1::uuid[])) AS jobs,
            (SELECT jsonb_agg(to_jsonb(receipt) ORDER BY receipt.job_id) FROM bm.job_enqueue_receipts receipt
              JOIN bm.durable_jobs job ON job.tenant_id=receipt.tenant_id AND job.id=receipt.job_id
              WHERE job.evidence_id=ANY($1::uuid[])) AS receipts,
            (SELECT jsonb_agg(to_jsonb(attempt) ORDER BY attempt.job_id,attempt.attempt_number)
               FROM bm.job_attempts attempt
               JOIN bm.durable_jobs job ON job.tenant_id=attempt.tenant_id AND job.id=attempt.job_id
              WHERE job.evidence_id=ANY($1::uuid[])) AS attempts`,
          [evidenceIds]
        )).rows[0];
        const before = await snapshot();

        const migrated = run("migrate.mjs", url);
        expect(migrated.status, migrated.stderr).toBe(0);
        expect(migrated.stdout.trim().split(/\r?\n/u)).toEqual([
          ...through022.map((name) => `unchanged ${name}`),
          "applied 023_evidence_verify_canonical_payload.sql",
          "applied 024_evidence_verify_operation_recovery.sql",
          "applied 025_evidence_upload_context.sql",
          "applied 026_evidence_upload_context_authenticated_authority.sql",
          "applied 027_schedule_foundation.sql",
          "applied 028_bm009_schedule_contract_bridge.sql",
          "applied 029_bm009_schedule_read_replay_hardening.sql",
          "applied 030_bm010_live_access_foundation.sql",
          "applied 031_bm011_support_grants.sql",
          "applied 032_mg04_operations_safe_drops.sql",
          "applied 033_mg04_business_day_concurrency.sql",
          "applied 034_mg04_operations_payouts.sql",
          "applied 035_bm013_foundation_followup.sql",
          "applied 036_bm014_payout_revisions.sql",
          "applied 037_bm014_cancellation_reason_visibility.sql",
          "applied 038_bm015_timekeeping_foundation.sql",
          "applied 039_bm015_application_foundation_bridge.sql",
          "applied 040_bm015_manager_time_log_creation.sql",
          "applied 041_bm015_employee_location_creation.sql",
          "applied 042_bm016_payroll_advances_allocations.sql",
          "applied 043_bm016_application_contract_alignment.sql",
          "applied 044_bm017_pos_reports_sales.sql",
          "applied 045_empty_payout_day_snapshot.sql",
          "applied 046_v1_discovery.sql",
          "applied 047_schedule_people_discovery.sql",
          "applied 048_payout_snapshot_business_day_guard.sql",
          "applied 049_v1_configuration_support_bootstrap.sql",
          "applied 050_v1_configuration_helper_execute_hardening.sql",
          "applied 051_v1_first_business_bootstrap.sql",
          "applied 052_v1_controlled_user_enrollment.sql",
          "applied 053_v1_daily_operations_readiness.sql",
          "applied 054_v1_transaction_lifecycle.sql",
          "applied 055_v1_daily_operations_qa_remediation.sql",
          "applied 056_v1_operations_admin_ux.sql",
          "applied 057_v1_operations_admin_ux_qa_remediation.sql",
          "applied 058_employee_operations_defaults_and_schedule_picker.sql",
          "applied 059_personal_entries_capability_ux.sql",
           "applied 060_schedule_override_coverage_ux.sql",
           "applied 061_schedule_coverage_qa_remediation.sql",
           "applied 062_schedule_publication_review_receipts.sql",
           "applied 063_weekly_workforce_comparison.sql",
          "applied 064_weekly_workforce_privacy_remediation.sql"
        ]);
        expect(await snapshot()).toEqual(before);

        await delay(1_100);
        const reclaimed = await claimNextEvidenceVerificationJob(worker);
        expect(reclaimed).toMatchObject({ status: "claimed", claim: { evidenceId: retryEvidence.id } });
        if (reclaimed.status !== "claimed") throw new Error("Expected preserved retryable v1 work.");
        await settleEvidenceVerificationSuccess(worker, reclaimed.claim, {
          objectState: "present", checksumSha256: digest, byteSize: 5,
          detectedMediaType: "application/pdf"
        });

        const legacyPendingJob = await processOneEvidenceVerificationJobEnqueue(worker);
        expect(legacyPendingJob).toMatchObject({ status: "enqueued", eventId: pendingCommit.outbox_event_id });
        if (legacyPendingJob.status !== "enqueued") throw new Error("Expected pending legacy v1 work.");
        const pendingClaim = await claimNextEvidenceVerificationJob(worker);
        expect(pendingClaim).toMatchObject({ status: "claimed", claim: { jobId: legacyPendingJob.jobId } });
        if (pendingClaim.status !== "claimed") throw new Error("Expected preserved pending v1 claim.");
        await settleEvidenceVerificationSuccess(worker, pendingClaim.claim, {
          objectState: "present", checksumSha256: digest, byteSize: 5,
          detectedMediaType: "application/pdf"
        });

        const newEvidence = await start();
        const newCommit = await commit(newEvidence.id);
        expect((await database.query(
          "SELECT event_type,schema_version,payload FROM bm.outbox_events WHERE id=$1",
          [newCommit.outbox_event_id]
        )).rows[0]).toEqual({
          event_type: "internal.evidence.verify.v2", schema_version: 2,
          payload: { evidence_id: newEvidence.id, evidence_object_version: "1" }
        });
        await checkApplied(url);
      } finally {
        await Promise.all([runtime.end(), worker.end(), database.end()]);
      }
    }), 60_000);
  it("upgrades an exact 001-023 stranded version-1000 operation and recovers it normally", () =>
    disposable(async (url) => {
      const through023 = [...existingMigrations, ...foundationEvidenceMigrations.slice(0, 5)];
      await applyExactMigrations(url, through023);
      const runtimeUrl = new URL(process.env.TEST_DATABASE_URL ?? "");
      runtimeUrl.pathname = new URL(url).pathname;
      const workerUrl = new URL(process.env.TEST_WORKER_DATABASE_URL ?? "");
      workerUrl.pathname = new URL(url).pathname;
      const runtime = createDatabasePool(runtimeUrl.toString());
      const worker = createDatabasePool(workerUrl.toString());
      const database = createDatabasePool(url);
      const fixture = {
        tenantId: randomUUID(), ownerId: randomUUID(), legalEntityId: randomUUID(),
        locationId: randomUUID()
      };
      const digest = "d".repeat(64);
      const start = (name: string) => startEvidenceIntake(runtime, {
        tenantId: fixture.tenantId, actorId: fixture.ownerId,
        locationId: fixture.locationId, originalFilename: name,
        declaredMediaType: "application/pdf", declaredByteSize: 5,
        declaredChecksumSha256: digest, purpose: "pnc_report",
        idempotencyKey: randomUUID()
      });
      const seedAuthority = async (
        name: string,
        objectVersion: number,
        eventType: "internal.evidence.verify.v1" | "internal.evidence.verify.v2",
        schemaVersion: 1 | 2,
        versionPayload: number | string,
        deliveryStatus: "pending" | "quarantined"
      ) => {
        const intake = await start(name);
        const operationId = randomUUID();
        const eventId = randomUUID();
        const commandKey = randomUUID();
        const storageKey = `tenants/${fixture.tenantId}/evidence/${intake.id}/versions/${objectVersion}/original`;
        const client = await database.connect();
        try {
          await client.query("BEGIN");
          await client.query("SET LOCAL ROLE bm_queue_executor");
          await client.query(
            `INSERT INTO bm.evidence_object_versions
              (tenant_id,evidence_id,object_version,original_filename,media_type,
               byte_size,checksum_sha256,storage_provider,storage_key,created_by_actor_id)
             VALUES ($1,$2,$3,$4,'application/pdf',5,$5,'local-test',$6,$7)`,
            [fixture.tenantId, intake.id, objectVersion, name, digest, storageKey, fixture.ownerId]
          );
          await client.query(
            `UPDATE bm.evidence_objects
                SET current_object_version=$3,status='quarantined',version=2
              WHERE tenant_id=$1 AND id=$2 AND version=1`,
            [fixture.tenantId, intake.id, objectVersion]
          );
          await client.query(
            `INSERT INTO bm.idempotency_records
              (tenant_id,actor_id,operation,idempotency_key,request_hash,status,response,completed_at)
             VALUES ($1,$2,'evidence.commit_content',$3,$4,'completed','{}',transaction_timestamp())`,
            [fixture.tenantId, fixture.ownerId, commandKey, "f".repeat(64)]
          );
          await client.query(
            `INSERT INTO bm.evidence_async_operations
              (tenant_id,id,location_id,evidence_id,evidence_object_version,
               evidence_metadata_version,requested_by_actor_id,command_operation,
               command_idempotency_key)
             VALUES ($1,$2,$3,$4,$5,2,$6,'evidence.commit_content',$7)`,
            [fixture.tenantId, operationId, fixture.locationId, intake.id,
              objectVersion, fixture.ownerId, commandKey]
          );
          await client.query(
            `INSERT INTO bm.outbox_events
              (tenant_id,id,location_id,aggregate_type,aggregate_id,aggregate_version,
               event_type,schema_version,payload)
             VALUES ($1,$2,$3,'evidence',$4,2,$5,$6,$7::jsonb)`,
            [fixture.tenantId, eventId, fixture.locationId, intake.id,
              eventType, schemaVersion, JSON.stringify({
                evidence_id: intake.id, evidence_object_version: versionPayload
              })]
          );
          if (deliveryStatus === "pending") {
            await client.query(
              `INSERT INTO bm.outbox_deliveries (tenant_id,event_id,consumer)
               VALUES ($1,$2,'evidence-verify-job-enqueuer')`,
              [fixture.tenantId, eventId]
            );
          } else {
            await client.query(
              `INSERT INTO bm.outbox_deliveries
                (tenant_id,event_id,consumer,status,attempt_count,failed_at,
                 quarantined_at,last_error)
               VALUES ($1,$2,'evidence-verify-job-enqueuer','quarantined',1,
                 transaction_timestamp(),transaction_timestamp(),
                 'Unsupported or malformed evidence verification event.')`,
              [fixture.tenantId, eventId]
            );
          }
          await client.query("COMMIT");
          return { evidenceId: intake.id, operationId, eventId };
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        } finally {
          client.release();
        }
      };
      try {
        await createTenantFoundation(runtime, {
          tenantId: fixture.tenantId, actorId: fixture.ownerId,
          legalEntityId: fixture.legalEntityId, locationId: fixture.locationId,
          tenantName: "Synthetic 024 upgrade tenant",
          legalEntityName: "Synthetic 024 upgrade entity",
          locationName: "Synthetic 024 upgrade location", locationType: "gas_station",
          timezone: "America/New_York", currency: "USD", currencyPrecision: 2,
          pncWindowCutoff: "22:00:00", businessDayCutoff: "04:00:00"
        });
        await runtime.query(
          `INSERT INTO bm_auth.users (id,name,email,email_verified,status)
           VALUES ($1,'Synthetic 024 owner',$2,true,'active')`,
          [fixture.ownerId, `migration-024-${fixture.ownerId}@example.invalid`]
        );
        await provisionTenantPrimaryOwner(runtime, fixture.tenantId, fixture.ownerId);

        const legacy = await seedAuthority(
          "legacy-v1.pdf", 1, "internal.evidence.verify.v1", 1, 1, "pending"
        );
        const legacyEnqueue = await processOneEvidenceVerificationJobEnqueue(worker);
        expect(legacyEnqueue).toMatchObject({ status: "enqueued", eventId: legacy.eventId });
        if (legacyEnqueue.status !== "enqueued") throw new Error("Expected legacy v1 upgrade job.");
        const legacyClaim = await claimNextEvidenceVerificationJob(worker);
        if (legacyClaim.status !== "claimed") throw new Error("Expected legacy v1 upgrade claim.");
        await settleEvidenceVerificationSuccess(worker, legacyClaim.claim, {
          objectState: "present", checksumSha256: digest, byteSize: 5,
          detectedMediaType: "application/pdf"
        });

        const normalIntake = await start("normal-v2.pdf");
        const normalCommit = await commitEvidenceContent(runtime, {
          tenantId: fixture.tenantId, actorId: fixture.ownerId,
          evidenceId: normalIntake.id, expectedEvidenceVersion: 1, objectVersion: 1,
          actualMediaType: "application/pdf", actualByteSize: 5,
          actualChecksumSha256: digest, storageProvider: "local-test",
          storageKey: `tenants/${fixture.tenantId}/evidence/${normalIntake.id}/versions/1/original`,
          idempotencyKey: randomUUID()
        });
        const normalEnqueue = await processOneEvidenceVerificationJobEnqueue(worker);
        expect(normalEnqueue).toMatchObject({ status: "enqueued", eventId: normalCommit.outbox_event_id });
        if (normalEnqueue.status !== "enqueued") throw new Error("Expected normal v2 upgrade job.");
        const normalClaim = await claimNextEvidenceVerificationJob(worker);
        if (normalClaim.status !== "claimed") throw new Error("Expected normal v2 upgrade claim.");
        await settleEvidenceVerificationSuccess(worker, normalClaim.claim, {
          objectState: "present", checksumSha256: digest, byteSize: 5,
          detectedMediaType: "application/pdf"
        });

        const stranded = await seedAuthority(
          "stranded-v1000.pdf", 1_000, "internal.evidence.verify.v2", 2,
          "1e3", "quarantined"
        );
        const ids = [legacy.evidenceId, normalIntake.id, stranded.evidenceId];
        const snapshot = async () => (await database.query(
          `SELECT
            (SELECT jsonb_agg(to_jsonb(event) - 'recovery_operation_id' - 'recovery_source_event_id'
              - 'actor' - 'causation_id'
              ORDER BY event.id) FROM bm.outbox_events event
              WHERE event.aggregate_id=ANY($1::uuid[])) AS events,
            (SELECT jsonb_agg(to_jsonb(delivery) ORDER BY delivery.event_id)
              FROM bm.outbox_deliveries delivery JOIN bm.outbox_events event
                ON event.tenant_id=delivery.tenant_id AND event.id=delivery.event_id
              WHERE event.aggregate_id=ANY($1::uuid[])) AS deliveries,
            (SELECT jsonb_agg(to_jsonb(job) ORDER BY job.id) FROM bm.durable_jobs job
              WHERE job.evidence_id=ANY($1::uuid[])) AS jobs,
            (SELECT jsonb_agg(to_jsonb(receipt) ORDER BY receipt.job_id)
              FROM bm.job_enqueue_receipts receipt JOIN bm.durable_jobs job
                ON job.tenant_id=receipt.tenant_id AND job.id=receipt.job_id
              WHERE job.evidence_id=ANY($1::uuid[])) AS receipts,
            (SELECT jsonb_agg(to_jsonb(attempt) ORDER BY attempt.job_id,attempt.attempt_number)
              FROM bm.job_attempts attempt JOIN bm.durable_jobs job
                ON job.tenant_id=attempt.tenant_id AND job.id=attempt.job_id
              WHERE job.evidence_id=ANY($1::uuid[])) AS attempts,
            (SELECT jsonb_agg(to_jsonb(operation) ORDER BY operation.id)
              FROM bm.evidence_async_operations operation
              WHERE operation.evidence_id=ANY($1::uuid[])) AS operations,
            (SELECT jsonb_agg(to_jsonb(effect) ORDER BY effect.event_id,effect.consumer)
              FROM bm.consumer_effects effect JOIN bm.outbox_events event
                ON event.tenant_id=effect.tenant_id AND event.id=effect.event_id
              WHERE event.aggregate_id=ANY($1::uuid[])) AS effects`,
          [ids]
        )).rows[0];
        const before = await snapshot();

        const migrated = run("migrate.mjs", url);
        expect(migrated.status, migrated.stderr).toBe(0);
        expect(migrated.stdout.trim().split(/\r?\n/u)).toEqual([
          ...through023.map((name) => `unchanged ${name}`),
          "applied 024_evidence_verify_operation_recovery.sql",
          "applied 025_evidence_upload_context.sql",
          "applied 026_evidence_upload_context_authenticated_authority.sql",
          "applied 027_schedule_foundation.sql",
          "applied 028_bm009_schedule_contract_bridge.sql",
          "applied 029_bm009_schedule_read_replay_hardening.sql",
          "applied 030_bm010_live_access_foundation.sql",
          "applied 031_bm011_support_grants.sql",
          "applied 032_mg04_operations_safe_drops.sql",
          "applied 033_mg04_business_day_concurrency.sql",
          "applied 034_mg04_operations_payouts.sql",
          "applied 035_bm013_foundation_followup.sql",
          "applied 036_bm014_payout_revisions.sql",
          "applied 037_bm014_cancellation_reason_visibility.sql",
          "applied 038_bm015_timekeeping_foundation.sql",
          "applied 039_bm015_application_foundation_bridge.sql",
          "applied 040_bm015_manager_time_log_creation.sql",
          "applied 041_bm015_employee_location_creation.sql",
          "applied 042_bm016_payroll_advances_allocations.sql",
          "applied 043_bm016_application_contract_alignment.sql",
          "applied 044_bm017_pos_reports_sales.sql",
          "applied 045_empty_payout_day_snapshot.sql",
          "applied 046_v1_discovery.sql",
          "applied 047_schedule_people_discovery.sql",
          "applied 048_payout_snapshot_business_day_guard.sql",
          "applied 049_v1_configuration_support_bootstrap.sql",
          "applied 050_v1_configuration_helper_execute_hardening.sql",
          "applied 051_v1_first_business_bootstrap.sql",
          "applied 052_v1_controlled_user_enrollment.sql",
          "applied 053_v1_daily_operations_readiness.sql",
          "applied 054_v1_transaction_lifecycle.sql",
          "applied 055_v1_daily_operations_qa_remediation.sql",
          "applied 056_v1_operations_admin_ux.sql",
          "applied 057_v1_operations_admin_ux_qa_remediation.sql",
          "applied 058_employee_operations_defaults_and_schedule_picker.sql",
          "applied 059_personal_entries_capability_ux.sql",
           "applied 060_schedule_override_coverage_ux.sql",
           "applied 061_schedule_coverage_qa_remediation.sql",
           "applied 062_schedule_publication_review_receipts.sql",
           "applied 063_weekly_workforce_comparison.sql",
          "applied 064_weekly_workforce_privacy_remediation.sql"
        ]);
        expect(await snapshot()).toEqual(before);

        const recovered = await processOneEvidenceVerificationJobEnqueue(worker);
        expect(recovered).toMatchObject({ status: "enqueued" });
        if (recovered.status !== "enqueued") throw new Error("Expected stranded operation recovery job.");
        const recoveryEvent = await database.query(
          `SELECT event.id,event.payload,event.recovery_operation_id,event.recovery_source_event_id,
                  delivery.status
             FROM bm.outbox_events event JOIN bm.outbox_deliveries delivery
               ON delivery.tenant_id=event.tenant_id AND delivery.event_id=event.id
            WHERE event.tenant_id=$1 AND event.id=$2`,
          [fixture.tenantId, recovered.eventId]
        );
        expect(recoveryEvent.rows[0]).toEqual({
          id: recovered.eventId,
          payload: { evidence_id: stranded.evidenceId, evidence_object_version: "1000" },
          recovery_operation_id: stranded.operationId,
          recovery_source_event_id: stranded.eventId,
          status: "processed"
        });
        const recoveryClaim = await claimNextEvidenceVerificationJob(worker);
        expect(recoveryClaim).toMatchObject({
          status: "claimed",
          claim: {
            jobId: recovered.jobId, evidenceId: stranded.evidenceId,
            evidenceObjectVersion: 1_000, operationId: stranded.operationId
          }
        });
        if (recoveryClaim.status !== "claimed") throw new Error("Expected recovery claim.");
        await settleEvidenceVerificationSuccess(worker, recoveryClaim.claim, {
          objectState: "present", checksumSha256: digest, byteSize: 5,
          detectedMediaType: "application/pdf"
        });
        const final = await database.query(
          `SELECT operation.state,
                  (SELECT count(*)::int FROM bm.evidence_async_operations candidate
                    WHERE candidate.tenant_id=operation.tenant_id
                      AND candidate.evidence_id=operation.evidence_id) AS operations,
                  (SELECT count(*)::int FROM bm.outbox_events event
                    WHERE event.tenant_id=operation.tenant_id
                      AND event.recovery_operation_id=operation.id) AS recoveries,
                  (SELECT payload FROM bm.outbox_events event
                    WHERE event.tenant_id=operation.tenant_id
                      AND event.id=$3) AS malformed_payload,
                  (SELECT status FROM bm.outbox_deliveries delivery
                    WHERE delivery.tenant_id=operation.tenant_id
                      AND delivery.event_id=$3
                      AND delivery.consumer='evidence-verify-job-enqueuer') AS malformed_status
             FROM bm.evidence_async_operations operation
            WHERE operation.tenant_id=$1 AND operation.id=$2`,
          [fixture.tenantId, stranded.operationId, stranded.eventId]
        );
        expect(final.rows[0]).toEqual({
          state: "succeeded", operations: 1, recoveries: 1,
          malformed_payload: {
            evidence_id: stranded.evidenceId, evidence_object_version: "1e3"
          },
          malformed_status: "quarantined"
        });
        const replay = run("migrate.mjs", url);
        expect(replay.status, replay.stderr).toBe(0);
        expect(replay.stdout.trim().split(/\r?\n/u)).toEqual(
          allMigrations.map((name) => `unchanged ${name}`)
        );
        await checkApplied(url);
      } finally {
        await Promise.all([runtime.end(), worker.end(), database.end()]);
      }
    }), 60_000);
  it("upgrades approved seeded 001-014 data through latest without rewrite", () => disposable(async (url) => {
    await applyExactMigrations(url, approvedThrough014);
    const ids = await seedMg02UpgradeData(url);
    const migrated = run("migrate.mjs", url);
    expect(migrated.status, migrated.stderr).toBe(0);
    expect(migrated.stdout.trim().split(/\r?\n/u)).toEqual([
      ...approvedThrough014.map((name) => `unchanged ${name}`),
      "applied 015_mg02_security_remediation.sql",
      "applied 016_worker_queue_command_boundary.sql",
      "applied 017_worker_capability_authority.sql",
      "applied 018_app_delivery_capability_confidentiality.sql",
      ...allMigrations.slice(existingMigrations.length).map((name) => `applied ${name}`)
    ]);
    const database = createDatabasePool(url);
    const runtimeUrl = new URL(process.env.TEST_DATABASE_URL ?? "");
    runtimeUrl.pathname = new URL(url).pathname;
    const runtime = createDatabasePool(runtimeUrl.toString());
    try {
      const authorization = await queryAsTenant<{ authorized: boolean }>(
        database, ids.tenant,
        "SELECT bm.evidence_actor_authorized($1, $2) AS authorized",
        [ids.tenant, ids.location], ids.actor
      );
      expect(authorization[0]?.authorized).toBe(true);
      const evidence = await withPolicyTransaction(
        runtime, { actorId: ids.actor, tenantId: ids.tenant },
        (client) => client.query<{ evidence: number; versions: number }>(
          `SELECT
            (SELECT count(*)::int FROM bm.evidence_objects WHERE id = $1) AS evidence,
            (SELECT count(*)::int FROM bm.evidence_object_versions WHERE evidence_id = $1) AS versions`,
          [ids.evidence]
        )
      );
      expect(evidence.rows[0]).toEqual({ evidence: 1, versions: 1 });
      const jobs = await queryAsTenant<{ jobs: number }>(
        database, ids.tenant, "SELECT count(*)::int AS jobs FROM bm.durable_jobs WHERE id = $1", [ids.job]
      );
      expect(jobs[0]).toEqual({ jobs: 1 });
    } finally {
      await Promise.all([runtime.end(), database.end()]);
    }
    await checkApplied(url);
  }));

  it("upgrades representative 001-016 queue history through latest without rewrite", () => disposable(async (url) => {
    await applyExactMigrations(url, approvedThrough014);
    const seed = await seedMg02UpgradeData(url);
    await applyExactMigrations(url, ["015_mg02_security_remediation.sql"]);
    const history = await seedMg02R2QueueHistory(url, seed);
    await applyExactMigrations(url, ["016_worker_queue_command_boundary.sql"]);
    const before = await mg02UpgradeSnapshot(url, seed.tenant);

    const migrated = run("migrate.mjs", url);
    expect(migrated.status, migrated.stderr).toBe(0);
    expect(migrated.stdout.trim().split(/\r?\n/u)).toEqual([
      ...approvedThrough016.map((name) => `unchanged ${name}`),
      "applied 017_worker_capability_authority.sql",
      "applied 018_app_delivery_capability_confidentiality.sql",
      ...allMigrations.slice(existingMigrations.length).map((name) => `applied ${name}`)
    ]);
    expect(await mg02UpgradeSnapshot(url, seed.tenant)).toEqual(before);

    const workerUrl = new URL(process.env.TEST_WORKER_DATABASE_URL ?? "");
    workerUrl.pathname = new URL(url).pathname;
    const worker = createDatabasePool(workerUrl.toString());
    try {
      const claim = await claimNextDurableJob(worker);
      expect(claim).toMatchObject({ status: "claimed", claim: { jobId: history.pending, tenantId: seed.tenant } });
      if (claim.status !== "claimed") throw new Error("Expected preserved pending work to claim after 017.");
      await expect(executeClaimedDurableJob(worker, claim.claim)).resolves.toEqual({
        status: "succeeded", jobId: history.pending
      });
    } finally {
      await worker.end();
    }

    const database = createDatabasePool(url);
    try {
      const states = await queryAsTenant<{ id: string; status: string }>(
        database, seed.tenant,
        `SELECT id, status FROM bm.durable_jobs
          WHERE id = ANY($1::uuid[]) ORDER BY id`,
        [[history.succeeded, history.retryable, history.running]]
      );
      expect(states).toEqual([
        { id: history.running, status: "running" },
        { id: history.retryable, status: "retryable" },
        { id: history.succeeded, status: "succeeded" }
      ].sort((left, right) => left.id.localeCompare(right.id)));
    } finally {
      await database.end();
    }
    await checkApplied(url);
  }));

  it("upgrades representative 001-017 delivery and job history through 018 without row changes", () =>
    disposable(async (url) => {
      await applyExactMigrations(url, approvedThrough014);
      const seed = await seedMg02UpgradeData(url);
      await applyExactMigrations(url, ["015_mg02_security_remediation.sql"]);
      const jobHistory = await seedMg02R2QueueHistory(url, seed);
      await applyExactMigrations(url, [
        "016_worker_queue_command_boundary.sql", "017_worker_capability_authority.sql"
      ]);
      const deliveryHistory = await seedR4DeliveryHistory(url, seed.tenant, seed.location);
      const before = await r4UpgradeSnapshot(url, seed.tenant) as {
        deliveries: Record<string, unknown>[];
        effects: Record<string, unknown>[];
        jobs: Record<string, unknown>[];
        receipts: Record<string, unknown>[];
        attempts: Record<string, unknown>[];
      };
      expect(before.deliveries.length).toBeGreaterThanOrEqual(5);
      expect(before.effects.length).toBeGreaterThanOrEqual(1);
      expect(before.jobs.length).toBeGreaterThanOrEqual(4);
      expect(before.receipts.length).toBeGreaterThanOrEqual(1);
      expect(before.attempts.length).toBeGreaterThanOrEqual(3);

      const migrated = run("migrate.mjs", url);
      expect(migrated.status, migrated.stderr).toBe(0);
      expect(migrated.stdout.trim().split(/\r?\n/u)).toEqual([
        ...approvedThrough017.map((name) => `unchanged ${name}`),
        "applied 018_app_delivery_capability_confidentiality.sql",
        ...allMigrations.slice(existingMigrations.length).map((name) => `applied ${name}`)
      ]);
      expect(await r4UpgradeSnapshot(url, seed.tenant)).toEqual(before);

      const runtimeUrl = new URL(process.env.TEST_DATABASE_URL ?? "");
      runtimeUrl.pathname = new URL(url).pathname;
      const runtime = createDatabasePool(runtimeUrl.toString());
      try {
        await expect(withPolicyTransaction(
          runtime,
          { actorId: seed.actor, tenantId: seed.tenant },
          (client) => client.query(
            "SELECT lease_token FROM bm.outbox_deliveries WHERE event_id = $1",
            [deliveryHistory.active]
          )
        )).rejects.toThrow(/permission denied for table outbox_deliveries/u);
      } finally {
        await runtime.end();
      }

      const workerUrl = new URL(process.env.TEST_WORKER_DATABASE_URL ?? "");
      workerUrl.pathname = new URL(url).pathname;
      const worker = createDatabasePool(workerUrl.toString());
      try {
        const preservedSettlement = await withWorkerTransaction(worker, (client) => client.query<{ settled: boolean }>(
          "SELECT bm.queue_settle_foundation_delivery_success($1, $2) AS settled",
          [deliveryHistory.active, deliveryHistory.activeToken]
        ));
        expect(preservedSettlement.rows[0]?.settled).toBe(true);

        const database = createDatabasePool(url);
        const client = await database.connect();
        try {
          await client.query("BEGIN");
          await client.query("ALTER TABLE bm.outbox_deliveries NO FORCE ROW LEVEL SECURITY");
          await client.query(
            "UPDATE bm.outbox_deliveries SET available_at = transaction_timestamp() WHERE event_id = $1",
            [deliveryHistory.pending]
          );
          await client.query("ALTER TABLE bm.outbox_deliveries FORCE ROW LEVEL SECURITY");
          await client.query("COMMIT");
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        } finally {
          client.release();
          await database.end();
        }

        const claimed = await withWorkerTransaction(worker, (client) => client.query<{ result: {
          status: string; event_id?: string; lease_token?: string;
        } }>("SELECT bm.queue_claim_next_foundation_delivery() AS result"));
        expect(claimed.rows[0]?.result).toMatchObject({
          status: "claimed", event_id: deliveryHistory.pending
        });
        const newToken = claimed.rows[0]?.result.lease_token;
        if (newToken === undefined) throw new Error("Expected a post-018 delivery capability.");
        expect(newToken).not.toBe(deliveryHistory.activeToken);
        const newSettlement = await withWorkerTransaction(worker, (client) => client.query<{ settled: boolean }>(
          "SELECT bm.queue_settle_foundation_delivery_success($1, $2) AS settled",
          [deliveryHistory.pending, newToken]
        ));
        expect(newSettlement.rows[0]?.settled).toBe(true);

        const durableClaim = await claimNextDurableJob(worker);
        expect(durableClaim).toMatchObject({
          status: "claimed", claim: { jobId: jobHistory.pending, tenantId: seed.tenant }
        });
        if (durableClaim.status !== "claimed") throw new Error("Expected preserved durable work after 018.");
        await expect(executeClaimedDurableJob(worker, durableClaim.claim)).resolves.toEqual({
          status: "succeeded", jobId: jobHistory.pending
        });
      } finally {
        await worker.end();
      }

      const afterWorker = await r4UpgradeSnapshot(url, seed.tenant) as {
        deliveries: Array<{ event_id: string; status: string; last_error: string | null }>;
      };
      expect(afterWorker.deliveries).toEqual(expect.arrayContaining([
        expect.objectContaining({ event_id: deliveryHistory.active, status: "processed" }),
        expect.objectContaining({ event_id: deliveryHistory.pending, status: "processed" }),
        expect.objectContaining({ event_id: deliveryHistory.processed, status: "processed" }),
        expect.objectContaining({
          event_id: deliveryHistory.retryable,
          status: "retryable",
          last_error: "Synthetic preserved retryable delivery."
        })
      ]));

      const replay = run("migrate.mjs", url);
      expect(replay.status, replay.stderr).toBe(0);
      expect(replay.stdout.trim().split(/\r?\n/u)).toEqual(
        allMigrations.map((name) => `unchanged ${name}`)
      );
      await checkApplied(url);
    }), 45_000);

  it("atomically rejects ambiguous pre-015 physical ownership without rewriting it", () => disposable(async (url) => {
    await applyExactMigrations(url, approvedThrough014);
    const ids = await seedMg02UpgradeData(url, true);
    const rejected = run("migrate.mjs", url);
    expect(rejected.status).not.toBe(0);
    expect(rejected.stderr).toContain("existing evidence storage key is not canonical");
    const database = createDatabasePool(url);
    expect((await database.query<{ names: string[] }>(
      "SELECT array_agg(name ORDER BY name) AS names FROM bm_migrations.applied"
    )).rows[0]?.names).toEqual(approvedThrough014);
    const key = await queryAsTenant<{ storage_key: string }>(
      database, ids.tenant,
      "SELECT storage_key FROM bm.evidence_object_versions WHERE evidence_id = $1", [ids.evidence]
    );
    expect(key[0]?.storage_key).toBe(`legacy/${ids.evidence}`);
    await database.end();
  }));
  it("upgrades an exact migration-011 database through MG-02 without reset and preserves existing rows", () => disposable(async (url) => {
    await applyExactMigrations(url, mg02BaseMigrations);
    const ids = { tenant: randomUUID(), legal: randomUUID(), location: randomUUID(), event: randomUUID() };
    const database = createDatabasePool(url);
    const client = await database.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [ids.tenant]);
      await client.query("INSERT INTO bm.tenants (id, name) VALUES ($1, 'Synthetic MG-02 upgrade tenant')", [ids.tenant]);
      await client.query(
        "INSERT INTO bm.legal_entities (tenant_id, id, name) VALUES ($1, $2, 'Synthetic MG-02 upgrade entity')",
        [ids.tenant, ids.legal]
      );
      await client.query(
        `INSERT INTO bm.locations
          (tenant_id, id, legal_entity_id, name, location_type, timezone, currency,
           currency_precision, pnc_window_cutoff, business_day_cutoff)
         VALUES ($1, $2, $3, 'Synthetic MG-02 upgrade location', 'gas_station',
           'America/New_York', 'USD', 2, '22:00', '04:00')`,
        [ids.tenant, ids.location, ids.legal]
      );
      await client.query(
        `INSERT INTO bm.outbox_events
          (tenant_id, id, location_id, aggregate_type, aggregate_id, aggregate_version,
           event_type, schema_version, payload)
         VALUES ($1, $2, $3, 'foundation_counter', $4, 1,
           'internal.foundation.test.v1', 1, '{}'::jsonb)`,
        [ids.tenant, ids.event, ids.location, randomUUID()]
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }

    const migrated = run("migrate.mjs", url);
    expect(migrated.status, migrated.stderr).toBe(0);
    expect(migrated.stdout.trim().split(/\r?\n/u)).toEqual([
      ...mg02BaseMigrations.map((name) => `unchanged ${name}`),
      ...mg02Migrations.map((name) => `applied ${name}`),
      ...allMigrations.slice(existingMigrations.length).map((name) => `applied ${name}`)
    ]);
    const preserved = await queryAsTenant<{ tenants: number; locations: number; outbox: number }>(
      database,
      ids.tenant,
      `SELECT
        (SELECT count(*)::int FROM bm.tenants WHERE id = $1) AS tenants,
        (SELECT count(*)::int FROM bm.locations WHERE id = $2) AS locations,
        (SELECT count(*)::int FROM bm.outbox_events WHERE id = $3) AS outbox`,
      [ids.tenant, ids.location, ids.event]
    );
    expect(preserved[0]).toEqual({ tenants: 1, locations: 1, outbox: 1 });
    expect((await database.query(
      `SELECT to_regclass('bm.evidence_objects') AS evidence,
              to_regclass('bm.durable_jobs') AS jobs`
    )).rows[0]).toEqual({ evidence: "bm.evidence_objects", jobs: "bm.durable_jobs" });
    const replay = run("migrate.mjs", url);
    expect(replay.status, replay.stderr).toBe(0);
    expect(replay.stdout.trim().split(/\r?\n/u)).toEqual(allMigrations.map((name) => `unchanged ${name}`));
    await database.end();
    await checkApplied(url);
  }));
  it("upgrades an exact seeded BM-007 migration-007 database through 008-010 without reset", () => disposable(async (url) => {
    await applyExactMigrations(url, protectedBm007Baseline);
    const ids = {
      tenant: randomUUID(), legal: randomUUID(), locationA: randomUUID(), locationB: randomUUID(),
      owner: randomUUID(), manager: randomUUID(), admin: randomUUID(), ownerMembership: randomUUID(),
      managerMembership: randomUUID(), assignment: randomUUID(), ownerGrant: randomUUID(),
      managerGrant: randomUUID(), supportGrant: randomUUID(), session: randomUUID()
    };
    const database = createDatabasePool(url);
    const client = await database.connect();
    let before: Record<string, unknown> | undefined;
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [ids.tenant]);
      await client.query("SELECT set_config('app.actor_id', $1, true)", [ids.owner]);
      await client.query(
        `INSERT INTO bm_auth.users (id, name, email, email_verified) VALUES
         ($1, 'Synthetic upgrade owner', 'upgrade-owner@example.invalid', true),
         ($2, 'Synthetic upgrade manager', 'upgrade-manager@example.invalid', true),
         ($3, 'Synthetic upgrade administrator', 'upgrade-admin@example.invalid', true)`,
        [ids.owner, ids.manager, ids.admin]
      );
      await client.query("INSERT INTO bm_auth.platform_administrators (user_id) VALUES ($1)", [ids.admin]);
      await client.query("INSERT INTO bm.tenants (id, name) VALUES ($1, 'Synthetic migration-007 tenant')", [ids.tenant]);
      await client.query(
        "INSERT INTO bm.legal_entities (tenant_id, id, name) VALUES ($1, $2, 'Synthetic migration-007 entity')",
        [ids.tenant, ids.legal]
      );
      await client.query(
        `INSERT INTO bm.locations
         (tenant_id, id, legal_entity_id, name, location_type, timezone, currency,
          currency_precision, pnc_window_cutoff, business_day_cutoff) VALUES
         ($1, $2, $4, 'Synthetic upgrade A', 'gas_station', 'America/New_York', 'USD', 2, '22:00', '04:00'),
         ($1, $3, $4, 'Synthetic upgrade B', 'restaurant', 'America/New_York', 'USD', 2, '22:00', '04:00')`,
        [ids.tenant, ids.locationA, ids.locationB, ids.legal]
      );
      await client.query(
        `INSERT INTO bm.tenant_memberships
         (tenant_id, id, user_id, role, status, protected_primary, activated_at) VALUES
         ($1, $2, $3, 'primary_owner', 'active', true, transaction_timestamp()),
         ($1, $4, $5, 'manager', 'active', false, transaction_timestamp())`,
        [ids.tenant, ids.ownerMembership, ids.owner, ids.managerMembership, ids.manager]
      );
      await client.query(
        `INSERT INTO bm.employee_location_assignments
         (tenant_id, id, employee_membership_id, location_id, location_role, status, active_from)
         VALUES ($1, $2, $3, $4, 'manager', 'active', '2020-01-01')`,
        [ids.tenant, ids.assignment, ids.managerMembership, ids.locationA]
      );
      await client.query(
        `INSERT INTO bm.permission_grants
         (tenant_id, id, membership_id, location_id, feature, actions, fields, can_delegate,
          granted_by_membership_id, grant_source) VALUES
         ($1, $2, $3, NULL, 'about', ARRAY['view','edit'], ARRAY['*'], true, $3, 'role_template'),
         ($1, $4, $5, $6, 'about', ARRAY['view'], ARRAY['name'], false, $3, 'role_template')`,
        [ids.tenant, ids.ownerGrant, ids.ownerMembership, ids.managerGrant,
          ids.managerMembership, ids.locationA]
      );
      await client.query(
        `INSERT INTO bm.support_grants
         (tenant_id, id, administrator_user_id, mode, locations, features, actions, fields,
          starts_at, ends_at, status, requested_by_user_id, approved_by_membership_id, approved_at)
         VALUES ($1, $2, $3, 'READ_ONLY', ARRAY[$4]::uuid[], ARRAY['about'], ARRAY['view'],
          ARRAY['name'], transaction_timestamp() - interval '1 minute',
          transaction_timestamp() + interval '1 hour', 'approved', $3, $5, transaction_timestamp())`,
        [ids.tenant, ids.supportGrant, ids.admin, ids.locationA, ids.ownerMembership]
      );
      await client.query(
        `INSERT INTO bm_auth.sessions
         (id, user_id, token, expires_at, auth_method, authenticated_at, selected_tenant_id)
         VALUES ($1, $2, $3, '2026-09-13T00:00:00Z', 'passkey', '2026-09-12T00:00:00Z', $4)`,
        [ids.session, ids.owner, `upgrade-session-${"x".repeat(32)}`, ids.tenant]
      );
      before = (await client.query(
        `SELECT
          (SELECT count(*)::int FROM bm_auth.users) AS users,
          (SELECT count(*)::int FROM bm.tenant_memberships) AS memberships,
          (SELECT count(*)::int FROM bm.employee_location_assignments) AS assignments,
          (SELECT count(*)::int FROM bm.permission_grants) AS grants,
          (SELECT count(*)::int FROM bm.support_grants) AS support_grants,
          (SELECT extract(epoch FROM (expires_at - authenticated_at))::int FROM bm_auth.sessions WHERE id = $1)
            AS session_seconds`,
        [ids.session]
      )).rows[0];
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }
    expect(before).toEqual({ users: 3, memberships: 2, assignments: 1, grants: 2, support_grants: 1, session_seconds: 86400 });

    await applyExactMigrations(url, r2DatabaseRemediation);
    const appliedThrough010 = await database.query<{ name: string }>(
      "SELECT name FROM bm_migrations.applied ORDER BY name"
    );
    expect(appliedThrough010.rows.map((row) => row.name)).toEqual([...protectedBm007Baseline, ...r2DatabaseRemediation]);
    const preserved = (await queryAsTenant(database, ids.tenant,
      `SELECT
        (SELECT count(*)::int FROM bm_auth.users) AS users,
        (SELECT count(*)::int FROM bm.tenant_memberships) AS memberships,
        (SELECT count(*)::int FROM bm.employee_location_assignments) AS assignments,
        (SELECT count(*)::int FROM bm.permission_grants) AS grants,
        (SELECT count(*)::int FROM bm.support_grants) AS support_grants,
        (SELECT extract(epoch FROM (expires_at - authenticated_at))::int FROM bm_auth.sessions WHERE id = $1)
          AS session_seconds`,
      [ids.session]
    ))[0];
    expect(preserved).toEqual({ ...before, session_seconds: 43200 });

    const protection = await database.connect();
    try {
      await protection.query("BEGIN");
      await protection.query("SELECT set_config('app.tenant_id', $1, true)", [ids.tenant]);
      await expect(protection.query(
        "UPDATE bm.permission_grants SET revoked_at = transaction_timestamp() WHERE id = $1", [ids.ownerGrant]
      )).rejects.toThrow("protected primary owner");
    } finally { await protection.query("ROLLBACK").catch(() => undefined); protection.release(); }

    const reconcile = await database.connect();
    try {
      await reconcile.query("BEGIN");
      await reconcile.query("SELECT set_config('app.tenant_id', $1, true)", [ids.tenant]);
      await reconcile.query("UPDATE bm.tenant_memberships SET status = 'suspended' WHERE id = $1", [ids.managerMembership]);
      await reconcile.query("UPDATE bm.tenant_memberships SET status = 'active' WHERE id = $1", [ids.managerMembership]);
      await reconcile.query("COMMIT");
    } catch (error) { await reconcile.query("ROLLBACK"); throw error; } finally { reconcile.release(); }
    expect((await queryAsTenant<{ revoked: boolean }>(database, ids.tenant,
      "SELECT revoked_at IS NOT NULL AS revoked FROM bm.permission_grants WHERE id = $1", [ids.managerGrant]
    ))[0]?.revoked).toBe(true);
    expect((await queryAsTenant<{ status: string }>(database, ids.tenant,
      "SELECT status FROM bm.employee_location_assignments WHERE id = $1", [ids.assignment]
    ))[0]?.status).toBe("inactive");
    expect((await queryAsTenant<{ revoked: boolean }>(database, ids.tenant,
      "SELECT revoked_at IS NOT NULL AS revoked FROM bm.permission_grants WHERE id = $1", [ids.ownerGrant]
    ))[0]?.revoked).toBe(false);

    await database.query(
      "INSERT INTO bm_auth.rate_limits (key, count, last_request) VALUES ('upgrade-probe', 1, $1)", [Date.now()]
    );
    await database.query("UPDATE bm_auth.rate_limits SET count = count + 1 WHERE key = 'upgrade-probe'");
    expect((await database.query<{ count: number }>(
      "SELECT count FROM bm_auth.rate_limits WHERE key = 'upgrade-probe'"
    )).rows[0]?.count).toBe(2);

    const runtimeUrl = new URL(process.env.TEST_DATABASE_URL ?? "");
    runtimeUrl.pathname = new URL(url).pathname;
    const runtime = createDatabasePool(runtimeUrl.toString());
    try {
      const legacyRuntime = await runtime.connect();
      try {
        await legacyRuntime.query("BEGIN");
        await legacyRuntime.query("SET LOCAL ROLE bm_app");
        await legacyRuntime.query("SELECT set_config('app.actor_id',$1,true)", [ids.admin]);
        await legacyRuntime.query("SELECT set_config('app.tenant_id',$1,true)", [ids.tenant]);
        await legacyRuntime.query("SELECT set_config('app.support_grant_id',$1,true)", [ids.supportGrant]);
        const scoped = await legacyRuntime.query<{ id: string }>("SELECT id FROM bm.locations ORDER BY id");
        expect(scoped.rows.map((row) => row.id)).toEqual([ids.locationA]);
      } finally {
        await legacyRuntime.query("ROLLBACK").catch(() => undefined);
        legacyRuntime.release();
      }
    } finally { await runtime.end(); }
    expect((await queryAsTenant<{ status: string }>(database, ids.tenant,
      "SELECT status FROM bm.support_grants WHERE id = $1", [ids.supportGrant]
    ))[0]?.status).toBe("approved");

    const current = run("migrate.mjs", url);
    expect(current.status, current.stderr).toBe(0);
    expect(current.stdout.trim().split(/\r?\n/u)).toEqual([
      ...[...protectedBm007Baseline, ...r2DatabaseRemediation].map((name) => `unchanged ${name}`),
      "applied 011_canonical_support_location_scope.sql",
      ...mg02Migrations.map((name) => `applied ${name}`),
      ...allMigrations.slice(existingMigrations.length).map((name) => `applied ${name}`)
    ]);
    expect((await queryAsTenant<{ status: string }>(database, ids.tenant,
      "SELECT status FROM bm.support_grants WHERE id = $1", [ids.supportGrant]
    ))[0]?.status).toBe("rejected");
    const canonicalScope = await database.connect();
    try {
      await canonicalScope.query("BEGIN");
      await canonicalScope.query("SELECT set_config('app.tenant_id', $1, true)", [ids.tenant]);
      await canonicalScope.query("SELECT set_config('app.actor_id', $1, true)", [ids.admin]);
      await canonicalScope.query("SELECT set_config('app.support_grant_id', $1, true)", [ids.supportGrant]);
      expect((await canonicalScope.query<{ allowed: boolean }>(
        "SELECT bm.support_scope_allows($1, NULL, 'about', 'view') AS allowed", [ids.tenant]
      )).rows[0]?.allowed).toBe(false);
      await canonicalScope.query("ROLLBACK");
    } finally { await canonicalScope.query("ROLLBACK").catch(() => undefined); canonicalScope.release(); }

    const emptyGrant = await database.connect();
    try {
      await emptyGrant.query("BEGIN");
      await emptyGrant.query("SELECT set_config('app.tenant_id', $1, true)", [ids.tenant]);
      const emptyId = randomUUID();
      await expect(emptyGrant.query(
        `INSERT INTO bm.support_grants
         (tenant_id, id, administrator_user_id, mode, locations, features, actions, fields,
          starts_at, ends_at, status, requested_by_user_id,record_types,public_actions,
          public_fields,scope_contract_version)
         VALUES ($1, $2, $3, 'READ_ONLY', ARRAY[]::uuid[], ARRAY['about'], ARRAY['view'], ARRAY['name'],
          transaction_timestamp(), transaction_timestamp() + interval '1 hour', 'requested', $3,
          ARRAY['locations'],ARRAY['view'],ARRAY['name'],1)`,
        [ids.tenant, emptyId, ids.admin]
      )).rejects.toThrow("support_grants_public_scope_check");
    } finally { await emptyGrant.query("ROLLBACK").catch(() => undefined); emptyGrant.release(); }
    const replay = run("migrate.mjs", url);
    expect(replay.status, replay.stderr).toBe(0);
    expect(replay.stdout.trim().split(/\r?\n/u)).toEqual(allMigrations.map((name) => `unchanged ${name}`));
    await checkApplied(url);
    await database.end();
  }), 45_000);
  it("rejects ambiguous legacy fixtures atomically and executes the documented local test reset", () => disposable(async (url) => {
    await historical(url);
    const pool = createDatabasePool(url);
    const tenantId = randomUUID(), legalId = randomUUID();
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
      await client.query("INSERT INTO bm.tenants (id, name) VALUES ($1, 'Synthetic legacy tenant')", [tenantId]);
      await client.query("INSERT INTO bm.legal_entities (tenant_id, id, name) VALUES ($1, $2, 'Synthetic legacy entity')", [tenantId, legalId]);
      for (const type of ["store", "office", "warehouse", "other"]) {
        await client.query(`INSERT INTO bm.locations
          (tenant_id, id, legal_entity_id, name, location_type, timezone, currency, currency_precision, pnc_window_cutoff, business_day_cutoff)
          VALUES ($1, $2, $3, 'Synthetic legacy fixture', $4, 'America/New_York', 'USD', 2, '22:00', '04:00')`,
        [tenantId, randomUUID(), legalId, type]);
      }
      await client.query("COMMIT");
      const rejected = run("migrate.mjs", url);
      expect(rejected.status).not.toBe(0);
      expect(rejected.stderr).toContain("legacy location types require an explicit pre-release local fixture reset");
      expect((await client.query("SELECT name FROM bm_migrations.applied ORDER BY name")).rows.map((row) => row.name)).toEqual(originals);
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
      expect((await client.query("SELECT location_type FROM bm.locations ORDER BY location_type")).rows.map((row) => row.location_type))
        .toEqual(["office", "other", "store", "warehouse"]);
      await client.query("COMMIT");
    } finally { client.release(); await pool.end(); }
    const reset = run("reset-test.mjs", url);
    expect(reset.status, reset.stderr).toBe(0);
    await checkApplied(url);
  }));
  it("quarantines existing failed deliveries across tenants while preserving evidence and FORCE RLS", () => disposable(async (url) => {
    await historical(url);
    const pool = createDatabasePool(url);
    const tenants = [randomUUID(), randomUUID()];
    const client = await pool.connect();
    try {
      for (const tenantId of tenants) {
        const eventId = randomUUID();
        await client.query("BEGIN");
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
        await client.query("INSERT INTO bm.tenants (id, name) VALUES ($1, 'Synthetic legacy queue tenant')", [tenantId]);
        await client.query(`INSERT INTO bm.outbox_events
          (tenant_id, id, aggregate_type, aggregate_id, aggregate_version, event_type, payload)
          VALUES ($1, $2, 'foundation_counter', $3, 1, 'internal.unsupported.v1', '{}')`, [tenantId, eventId, randomUUID()]);
        await client.query(`INSERT INTO bm.outbox_deliveries (tenant_id, event_id, consumer, status, attempt_count, last_error)
          VALUES ($1, $2, 'foundation-worker', 'failed', 2, 'Synthetic old unsupported error')`, [tenantId, eventId]);
        await client.query("COMMIT");
      }
      const migrated = run("migrate.mjs", url);
      expect(migrated.status, migrated.stderr).toBe(0);
      for (const tenantId of tenants) {
        await client.query("BEGIN");
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
        const result = await client.query(
          "SELECT status, attempt_count, last_error FROM bm.outbox_deliveries WHERE tenant_id = $1",
          [tenantId]
        );
        expect(result.rows).toEqual([{ status: "quarantined", attempt_count: 2, last_error: "Synthetic old unsupported error" }]);
        await client.query("COMMIT");
      }
    } finally { client.release(); await pool.end(); }
    await checkApplied(url);
  }));
});

describe("R2-01 clean checkout migration integrity", () => {
  it("pins the remediated BM-009 bridge migration checksum", () => {
    const source = readFileSync(resolve(directory, bm009BridgeMigrations[0] ?? ""));
    expect(migrationChecksums(source).checksum).toBe(bm009BridgeChecksum);
  });
  it("pins the BM-009 read/replay hardening migration checksum", () => {
    const source = readFileSync(resolve(directory, bm009ReadReplayMigrations[0] ?? ""));
    expect(migrationChecksums(source).checksum).toBe(bm009ReadReplayChecksum);
  });
  it("pins the BM-010 live-access Foundation migration checksum", () => {
    const source = readFileSync(resolve(directory, bm010LiveAccessMigrations[0] ?? ""));
    expect(migrationChecksums(source).checksum).toBe(bm010LiveAccessChecksum);
  });
  it("pins the BM-011 support-grant migration checksum", () => {
    const source = readFileSync(resolve(directory, bm011SupportMigrations[0] ?? ""));
    expect(migrationChecksums(source).checksum).toBe(bm011SupportChecksum);
  });
  it("pins the MG-04 Operations Foundation migration checksum", () => {
    const source = readFileSync(resolve(directory, mg04OperationsMigrations[0] ?? ""));
    expect(migrationChecksums(source).checksum).toBe(mg04OperationsChecksum);
  });
  it("pins the MG-04 business-day concurrency migration checksum", () => {
    const source = readFileSync(resolve(directory, mg04ConcurrencyMigrations[0] ?? ""));
    expect(migrationChecksums(source).checksum).toBe(mg04ConcurrencyChecksum);
  });
  it("pins the MG-04 payout Foundation migration checksum", () => {
    const source = readFileSync(resolve(directory, mg04PayoutMigrations[0] ?? ""));
    expect(migrationChecksums(source).checksum).toBe(mg04PayoutChecksum);
  });
  it("pins the BM-013 Foundation follow-up migration checksum", () => {
    const source = readFileSync(resolve(directory, bm013FoundationMigrations[0] ?? ""));
    expect(migrationChecksums(source).checksum).toBe(bm013FoundationChecksum);
  });
  it("pins the BM-014 Foundation migration checksum", () => {
    const source = readFileSync(resolve(directory, bm014FoundationMigrations[0] ?? ""));
    expect(migrationChecksums(source).checksum).toBe(bm014FoundationChecksum);
  });
  it("pins the BM-014 cancellation reason visibility migration checksum", () => {
    const source = readFileSync(resolve(directory, bm014ReasonVisibilityMigrations[0] ?? ""));
    expect(migrationChecksums(source).checksum).toBe(bm014ReasonVisibilityChecksum);
  });
  it("pins the BM-015 timekeeping foundation migration checksum", () => {
    const source = readFileSync(resolve(directory, bm015TimekeepingMigrations[0] ?? ""));
    expect(migrationChecksums(source).checksum).toBe(bm015TimekeepingChecksum);
  });
  it("adds only migration 039 after the byte-identical approved 001-038 history", () => {
    expect(allMigrations.at(38)).toBe("039_bm015_application_foundation_bridge.sql");
    expect(readdirSync(directory).filter((name) => /^039_.*\.sql$/u.test(name)))
      .toEqual(bm015BridgeMigrations);
    for (const name of allMigrations.slice(0,38)) {
      const blob=spawnSync("git",[
        "show",`811078e29bbb1ceb8f5a68ff270bcc7f8a1a0027:packages/database/migrations/${name}`
      ],{cwd:root});
      expect(blob.status,blob.stderr.toString()).toBe(0);
      expect(readFileSync(resolve(directory,name))).toEqual(blob.stdout);
    }
  });
  it("adds only 040 after byte-identical approved 001-039 history and pins its checksum",()=>{
    expect(allMigrations.at(39)).toBe(bm015ManagerMigrations[0]);
    expect(readdirSync(directory).filter(name=>/^040_.*\.sql$/u.test(name))).toEqual(bm015ManagerMigrations);
    expect(migrationChecksums(readFileSync(resolve(directory,bm015ManagerMigrations[0] ?? ""))).checksum).toBe(bm015ManagerChecksum);
    for (const name of allMigrations.slice(0,39)) {
      const blob=spawnSync("git",["show","2c3b375bf71da5fbc647f86e2ca7bd68b82b6d40:packages/database/migrations/"+name],{cwd:root});
      expect(blob.status,blob.stderr.toString()).toBe(0);
      expect(readFileSync(resolve(directory,name))).toEqual(blob.stdout);
    }
  });
  it("pins the BM-015 application/Foundation bridge migration checksum", () => {
    const source=readFileSync(resolve(directory,bm015BridgeMigrations[0] ?? ""));
    expect(migrationChecksums(source).checksum).toBe(bm015BridgeChecksum);
  });
  it("adds only 041 after byte-identical 001-040 history and pins its checksum", () => {
    expect(allMigrations.at(40)).toBe(bm015EmployeeLocationMigrations[0]);
    expect(readdirSync(directory).filter((name) => /^041_.*\.sql$/u.test(name)))
      .toEqual(bm015EmployeeLocationMigrations);
    expect(migrationChecksums(readFileSync(resolve(directory,bm015EmployeeLocationMigrations[0] ?? ""))).checksum)
      .toBe(bm015EmployeeLocationChecksum);
    for (const name of allMigrations.slice(0,40)) {
      const blob=spawnSync("git",["show",`443b4e8c2eb8f5c0108d8a6ebb5caaff7e1ac6eb:packages/database/migrations/${name}`],{cwd:root});
      expect(blob.status,blob.stderr.toString()).toBe(0);
      expect(readFileSync(resolve(directory,name))).toEqual(blob.stdout);
    }
  });
  it("adds only 042 after byte-identical 001-041 history and pins its checksum", () => {
    expect(readdirSync(directory).filter((name) => /^042_.*\.sql$/u.test(name)))
      .toEqual(bm016PayrollMigrations);
    expect(migrationChecksums(readFileSync(resolve(directory,bm016PayrollMigrations[0] ?? ""))).checksum)
      .toBe(bm016PayrollChecksum);
    for (const name of allMigrations.slice(0,41)) {
      const blob=spawnSync("git",["show",`3f9234a1efb5580128de63bd56429cf7db38cce1:packages/database/migrations/${name}`],{cwd:root});
      expect(blob.status,blob.stderr.toString()).toBe(0);
      expect(readFileSync(resolve(directory,name))).toEqual(blob.stdout);
    }
  });
  it("adds only 043 after byte-identical 001-042 history and pins its checksum", () => {
    expect(allMigrations.at(42)).toBe(bm016ApplicationAlignmentMigrations[0]);
    expect(readdirSync(directory).filter((name) => /^043_.*\.sql$/u.test(name)))
      .toEqual(bm016ApplicationAlignmentMigrations);
    expect(migrationChecksums(readFileSync(resolve(directory,bm016ApplicationAlignmentMigrations[0] ?? ""))).checksum)
      .toBe(bm016ApplicationAlignmentChecksum);
    for (const name of allMigrations.slice(0,42)) {
      const blob=spawnSync("git",["show",`20ee56f4debc0e067689a0a73a12ffcaa1ca46c8:packages/database/migrations/${name}`],{cwd:root});
      expect(blob.status,blob.stderr.toString()).toBe(0);
      expect(readFileSync(resolve(directory,name))).toEqual(blob.stdout);
    }
  });
  it("adds only 044 after byte-identical 001-043 history and pins its checksum", () => {
    expect(allMigrations.at(43)).toBe(bm017PosReportsSalesMigrations[0]);
    expect(readdirSync(directory).filter((name) => /^044_.*\.sql$/u.test(name)))
      .toEqual(bm017PosReportsSalesMigrations);
    expect(migrationChecksums(readFileSync(resolve(directory,bm017PosReportsSalesMigrations[0] ?? ""))).checksum)
      .toBe(bm017PosReportsSalesChecksum);
    for (const name of allMigrations.slice(0,43)) {
      const blob=spawnSync("git",["show",`5d4dcbdeb3b3b826dffe99ad9b60fb58934b82c8:packages/database/migrations/${name}`],{cwd:root});
      expect(blob.status,blob.stderr.toString()).toBe(0);
      expect(readFileSync(resolve(directory,name))).toEqual(blob.stdout);
    }
  });
  it("adds only 045 after byte-identical 001-044 history and pins its checksum", () => {
    expect(allMigrations.at(44)).toBe(emptyPayoutDayMigrations[0]);
    expect(readdirSync(directory).filter((name) => /^045_.*\.sql$/u.test(name)))
      .toEqual(emptyPayoutDayMigrations);
    expect(migrationChecksums(readFileSync(resolve(directory,emptyPayoutDayMigrations[0] ?? ""))).checksum)
      .toBe(emptyPayoutDayChecksum);
    for (const name of allMigrations.slice(0,44)) {
      const blob=spawnSync("git",["show",`7ae8bb44436efff31b0ac1f03790a9332ef79b9c:packages/database/migrations/${name}`],{cwd:root});
      expect(blob.status,blob.stderr.toString()).toBe(0);
      expect(readFileSync(resolve(directory,name))).toEqual(blob.stdout);
    }
  });
  it("adds only 046 after byte-identical 001-045 history and pins its checksum", () => {
    expect(allMigrations.at(45)).toBe(v1DiscoveryMigrations[0]);
    expect(readdirSync(directory).filter((name) => /^046_.*\.sql$/u.test(name))).toEqual(v1DiscoveryMigrations);
    expect(migrationChecksums(readFileSync(resolve(directory,v1DiscoveryMigrations[0] ?? ""))).checksum)
      .toBe(v1DiscoveryChecksum);
    for (const name of allMigrations.slice(0,45)) {
      const blob=spawnSync("git",["show",`3e72625:packages/database/migrations/${name}`],{cwd:root});
      expect(blob.status,blob.stderr.toString()).toBe(0);
      expect(readFileSync(resolve(directory,name))).toEqual(blob.stdout);
    }
  });
  it("adds only 047 after byte-identical 001-046 history and pins its checksum", () => {
    expect(allMigrations.at(46)).toBe(schedulePeopleDiscoveryMigrations[0]);
    expect(readdirSync(directory).filter((name) => /^047_.*\.sql$/u.test(name))).toEqual(schedulePeopleDiscoveryMigrations);
    expect(migrationChecksums(readFileSync(resolve(directory,schedulePeopleDiscoveryMigrations[0] ?? ""))).checksum)
      .toBe(schedulePeopleDiscoveryChecksum);
    for (const name of allMigrations.slice(0,46)) {
      const blob=spawnSync("git",["show",`e4c01e6:packages/database/migrations/${name}`],{cwd:root});
      expect(blob.status,blob.stderr.toString()).toBe(0);
      expect(readFileSync(resolve(directory,name))).toEqual(blob.stdout);
    }
  });
  it("pins the V1 first-business bootstrap migration checksum", () => {
    expect(migrationChecksums(readFileSync(resolve(directory,v1FirstBusinessBootstrapMigrations[0] ?? ""))).checksum)
      .toBe(v1FirstBusinessBootstrapChecksum);
  });
  it("adds only 052 after byte-identical 001-051 history and pins its checksum", () => {
    expect(allMigrations.at(51)).toBe(v1ControlledEnrollmentMigrations[0]);
    expect(readdirSync(directory).filter((name) => /^052_.*\.sql$/u.test(name)))
      .toEqual(v1ControlledEnrollmentMigrations);
    expect(migrationChecksums(readFileSync(resolve(directory,v1ControlledEnrollmentMigrations[0] ?? ""))).checksum)
      .toBe(v1ControlledEnrollmentChecksum);
    for (const name of allMigrations.slice(0,51)) {
      const blob=spawnSync("git",["show",`45aba004951bae433d568399244e2359ed94d972:packages/database/migrations/${name}`],{cwd:root});
      expect(blob.status,blob.stderr.toString()).toBe(0);
      expect(readFileSync(resolve(directory,name))).toEqual(blob.stdout);
    }
  });
  it("adds only 053 after byte-identical 001-052 history and pins its checksum", () => {
    expect(allMigrations.at(52)).toBe(v1DailyOperationsReadinessMigrations[0]);
    expect(readdirSync(directory).filter((name) => /^053_.*\.sql$/u.test(name)))
      .toEqual(v1DailyOperationsReadinessMigrations);
    expect(migrationChecksums(readFileSync(resolve(directory,v1DailyOperationsReadinessMigrations[0] ?? ""))).checksum)
      .toBe(v1DailyOperationsReadinessChecksum);
    for (const name of allMigrations.slice(0,52)) {
      const blob=spawnSync("git",["show",`6b321e3477aadf89f2b7b7727898f296a5a66fbd:packages/database/migrations/${name}`],{cwd:root});
      expect(blob.status,blob.stderr.toString()).toBe(0);
      expect(readFileSync(resolve(directory,name))).toEqual(blob.stdout);
    }
  });
  it("adds only 054 after byte-identical 001-053 history and pins its checksum", () => {
    expect(allMigrations.at(53)).toBe(v1TransactionLifecycleMigrations[0]);
    expect(readdirSync(directory).filter((name) => /^054_.*\.sql$/u.test(name)))
      .toEqual(v1TransactionLifecycleMigrations);
    expect(migrationChecksums(readFileSync(resolve(directory,v1TransactionLifecycleMigrations[0] ?? ""))).checksum)
      .toBe(v1TransactionLifecycleChecksum);
    for (const name of allMigrations.slice(0,53)) {
      const blob=spawnSync("git",["show",`de55eec575b8f50a2a9127f2900e4945cfe1b2c6:packages/database/migrations/${name}`],{cwd:root});
      expect(blob.status,blob.stderr.toString()).toBe(0);
      expect(readFileSync(resolve(directory,name))).toEqual(blob.stdout);
    }
  });
  it("adds only 055 after byte-identical 001-054 history and pins its checksum", () => {
    expect(allMigrations.at(54)).toBe(v1DailyOperationsQaRemediationMigrations[0]);
    expect(readdirSync(directory).filter((name) => /^055_.*\.sql$/u.test(name)))
      .toEqual(v1DailyOperationsQaRemediationMigrations);
    expect(migrationChecksums(readFileSync(resolve(directory,v1DailyOperationsQaRemediationMigrations[0] ?? ""))).checksum)
      .toBe(v1DailyOperationsQaRemediationChecksum);
    for (const name of allMigrations.slice(0,54)) {
      const blob=spawnSync("git",["show",`f5b1fd6f632025f136fc6ffc8269b9d2653949bc:packages/database/migrations/${name}`],{cwd:root});
      expect(blob.status,blob.stderr.toString()).toBe(0);
      expect(readFileSync(resolve(directory,name))).toEqual(blob.stdout);
    }
  });
  it("adds only 056 after byte-identical 001-055 history and pins its checksum", () => {
    expect(allMigrations.slice(0,56)).toHaveLength(56);
    expect(allMigrations.at(55)).toBe(v1OperationsAdminUxMigrations[0]);
    expect(readdirSync(directory).filter((name) => /^056_.*\.sql$/u.test(name)))
      .toEqual(v1OperationsAdminUxMigrations);
    expect(migrationChecksums(readFileSync(resolve(directory,v1OperationsAdminUxMigrations[0] ?? ""))).checksum)
      .toBe(v1OperationsAdminUxChecksum);
    for (const name of allMigrations.slice(0,55)) {
      const blob=spawnSync("git",["show",`d037c71d97e959bf47c278d582495aaac2f94b06:packages/database/migrations/${name}`],{cwd:root});
      expect(blob.status,blob.stderr.toString()).toBe(0);
      expect(readFileSync(resolve(directory,name))).toEqual(blob.stdout);
    }
  });
  it("adds only 057 after byte-identical 001-056 history and pins its checksum", () => {
    expect(allMigrations.slice(0,57)).toHaveLength(57);
    expect(allMigrations.at(56)).toBe(v1OperationsAdminUxQaRemediationMigrations[0]);
    expect(readdirSync(directory).filter((name) => /^057_.*\.sql$/u.test(name)))
      .toEqual(v1OperationsAdminUxQaRemediationMigrations);
    expect(migrationChecksums(readFileSync(resolve(directory,v1OperationsAdminUxQaRemediationMigrations[0] ?? ""))).checksum)
      .toBe(v1OperationsAdminUxQaRemediationChecksum);
    for (const name of allMigrations.slice(0,56)) {
      const blob=spawnSync("git",["show",`eea9c6709b72f68063242d5b467a426437699fb1:packages/database/migrations/${name}`],{cwd:root});
      expect(blob.status,blob.stderr.toString()).toBe(0);
      expect(readFileSync(resolve(directory,name))).toEqual(blob.stdout);
    }
  });
  it("adds only 058 after byte-identical 001-057 history and pins its checksum", () => {
    expect(allMigrations.slice(0,58)).toHaveLength(58);
    expect(allMigrations.at(57)).toBe(employeeOperationsDefaultsMigrations[0]);
    expect(readdirSync(directory).filter((name) => /^058_.*\.sql$/u.test(name)))
      .toEqual(employeeOperationsDefaultsMigrations);
    expect(migrationChecksums(readFileSync(resolve(directory,employeeOperationsDefaultsMigrations[0] ?? ""))).checksum)
      .toBe(employeeOperationsDefaultsChecksum);
    for (const name of allMigrations.slice(0,57)) {
      const blob=spawnSync("git",["show",`232562a05652176bad748137ab29eb47592567db:packages/database/migrations/${name}`],{cwd:root});
      expect(blob.status,blob.stderr.toString()).toBe(0);
      expect(readFileSync(resolve(directory,name))).toEqual(blob.stdout);
    }
  });
  it("adds only 059 after byte-identical approved 001-058 history and pins its checksum", () => {
    expect(migrationsThrough059).toHaveLength(59);
    expect(migrationsThrough059.at(58)).toBe(personalEntriesCapabilityMigrations[0]);
    expect(readdirSync(directory).filter((name) => /^059_.*\.sql$/u.test(name)))
      .toEqual(personalEntriesCapabilityMigrations);
    expect(migrationChecksums(readFileSync(resolve(directory,personalEntriesCapabilityMigrations[0] ?? ""))).checksum)
      .toBe(personalEntriesCapabilityChecksum);
    for (const name of migrationsThrough059.slice(0,58)) {
      const blob=spawnSync("git",["show",`90166d26b77a97f690fb127a16ed783bc26eff5c:packages/database/migrations/${name}`],{cwd:root});
      expect(blob.status,blob.stderr.toString()).toBe(0);
      expect(readFileSync(resolve(directory,name))).toEqual(blob.stdout);
    }
  });
  it("preserves approved 001-062 and frozen 063 bytes with forward-only 064", () => {
    expect(allMigrations).toHaveLength(64);
    expect(allMigrations.at(62)).toBe(weeklyWorkforceComparisonMigrations[0]);
    expect(readdirSync(directory).filter((name) => /^063_.*\.sql$/u.test(name)))
      .toEqual(weeklyWorkforceComparisonMigrations);
    expect(migrationChecksums(readFileSync(resolve(directory,weeklyWorkforceComparisonMigrations[0] ?? ""))).checksum)
      .toBe(weeklyWorkforceComparisonChecksum);
    for (const name of allMigrations.slice(0, 62)) {
      const blob=spawnSync("git",["show",`f2a21017b3bb6f3e05ee10334b9616f3d498b09c:packages/database/migrations/${name}`],{cwd:root});
      expect(blob.status,blob.stderr.toString()).toBe(0);
      expect(readFileSync(resolve(directory,name))).toEqual(blob.stdout);
    }
  });
  it("rolls back a faulted 063 through the real runner without ledger, function, index, ACL, or data residue", () =>
    disposable(async (url) => {
      await applyExactMigrations(url, allMigrations.slice(0, 62));
      const database = createDatabasePool(url);
      mkdirSync(resolve(root, ".local"), { recursive: true });
      const temporary = mkdtempSync(resolve(root, ".local/p1-gap-03-fault-runner-"));
      const checkout = resolve(temporary, "checkout");
      const tenantId = randomUUID();
      try {
        await database.query("INSERT INTO bm.tenants(id,name) VALUES($1,'063 fault tenant')", [tenantId]);
        const before = (await database.query(
          "SELECT to_jsonb(x) AS value FROM bm.tenants x WHERE id=$1", [tenantId]
        )).rows;
        for (const file of [
          "packages/database/scripts/migrate.mjs", "packages/database/scripts/migration-checksum.mjs",
          ...allMigrations.map((name) => `packages/database/migrations/${name}`)
        ]) {
          const target = resolve(checkout, file);
          mkdirSync(resolve(target, ".."), { recursive: true });
          writeFileSync(target, readFileSync(resolve(root, file)));
        }
        symlinkSync(resolve(root, "packages/database/node_modules"),
          resolve(checkout, "packages/database/node_modules"), "junction");
        const faulted = resolve(checkout, "packages/database/migrations/063_weekly_workforce_comparison.sql");
        writeFileSync(faulted, Buffer.concat([readFileSync(faulted), Buffer.from("\nSELECT 1/0;\n")]));
        const failed = run("migrate.mjs", url, checkout);
        expect(failed.status).not.toBe(0);
        expect(failed.stderr).toContain("division by zero");
        expect((await database.query("SELECT count(*)::int AS count FROM bm_migrations.applied")).rows[0])
          .toEqual({ count: 62 });
        expect((await database.query(`SELECT
          to_regprocedure('bm.weekly_workforce_rows(uuid,uuid,uuid,boolean,uuid,timestamptz,timestamptz,timestamptz,boolean,boolean,boolean,boolean,boolean)')::text AS rows_function,
          to_regprocedure('bm.get_weekly_workforce_comparison(uuid,uuid,uuid,date,boolean,uuid,text[],timestamptz,text,timestamptz,smallint,uuid,integer)')::text AS public_function,
          to_regclass('bm.shift_assignments_weekly_current_idx')::text AS shift_index,
          has_schema_privilege('bm_queue_executor','bm','CREATE') AS executor_create`)).rows[0])
          .toEqual({ rows_function: null, public_function: null, shift_index: null, executor_create: false });
        expect((await database.query(
          "SELECT to_jsonb(x) AS value FROM bm.tenants x WHERE id=$1", [tenantId]
        )).rows).toEqual(before);
      } finally {
        if (!temporary.startsWith(resolve(root, ".local/p1-gap-03-fault-runner-"))) {
          throw new Error("Unsafe GAP03 fault-fixture cleanup target");
        }
        rmSync(temporary, { recursive: true, force: true });
        await database.end();
      }
    }), 60_000);
  it("upgrades populated exact 059 coverage through 060-063 without rewriting protected facts", () =>
    disposable(async (url) => {
      await applyExactMigrations(url, migrationsThrough059);
      const runtimeUrl = new URL(process.env.TEST_DATABASE_URL ?? "");
      runtimeUrl.pathname = new URL(url).pathname;
      const runtime = createDatabasePool(runtimeUrl.toString());
      const inspector = createDatabasePool(url);
      const tenantId = randomUUID(), legalEntityId = randomUUID(), locationId = randomUUID();
      const ownerId = randomUUID(), employeeId = randomUUID(), grantId = randomUUID();
      try {
        await createTenantFoundation(runtime, {
          tenantId, legalEntityId, locationId,
          tenantName: "Synthetic 060 upgrade tenant", legalEntityName: "Synthetic 060 entity",
          locationName: "Synthetic 060 location", locationType: "restaurant", timezone: "America/New_York",
          currency: "USD", currencyPrecision: 2, pncWindowCutoff: "22:00:00", businessDayCutoff: "04:00:00"
        });
        await provisionIdentity(runtime, {
          id: ownerId, email: `owner-060-${ownerId}@example.invalid`, name: "060 owner", emailVerified: true
        });
        await provisionIdentity(runtime, {
          id: employeeId, email: `employee-060-${employeeId}@example.invalid`, name: "060 employee", emailVerified: true
        });
        await provisionTenantPrimaryOwner(runtime, tenantId, ownerId);
        const membershipId = await addTenantMembership(runtime, {
          tenantId, actorUserId: ownerId, subjectUserId: employeeId, role: "employee",
          idempotencyKey: randomUUID()
        });
        const assignmentId = await assignLocation(runtime, {
          tenantId, actorUserId: ownerId, membershipId, locationId, role: "employee",
          activeFrom: "2026-01-01", idempotencyKey: randomUUID()
        });
        await inspector.query(`INSERT INTO bm.temporary_coverage_grants
          (tenant_id,id,location_id,employee_location_assignment_id,starts_at,ends_at,
           allowed_actions,allowed_responsibilities,reason,approved_by_actor_id)
          VALUES($1,$2,$3,$4,'2026-10-12T12:00:00Z','2026-10-12T16:00:00Z',
            ARRAY['view','create']::text[],ARRAY['operations.*']::text[],
            'Authoritative populated 059 grant',$5)`,
        [tenantId, grantId, locationId, assignmentId, ownerId]);
        const snapshot = async () => (await inspector.query(
          `SELECT jsonb_build_object(
            'coverage',(SELECT to_jsonb(row_data) FROM (
              SELECT tenant_id,id,location_id,employee_location_assignment_id,starts_at,ends_at,
                     allowed_actions,allowed_responsibilities,reason,status,version,
                     supersedes_grant_id,superseded_by_grant_id,overlap_approved_by_actor_id,
                     overlap_approved_at,approved_by_actor_id,revoked_by_actor_id,revoked_at,
                     created_at,updated_at
                FROM bm.temporary_coverage_grants WHERE tenant_id=$1 AND id=$2
            ) row_data),
            'assignment',(SELECT to_jsonb(row_data) FROM (
              SELECT * FROM bm.employee_location_assignments WHERE tenant_id=$1 AND id=$3
            ) row_data),
            'permissions',(SELECT jsonb_agg(to_jsonb(row_data) ORDER BY id) FROM (
              SELECT * FROM bm.permission_grants WHERE tenant_id=$1
            ) row_data)) AS value`, [tenantId, grantId, assignmentId])).rows[0]?.value;
        const before = await snapshot();
        const upgrade = run("migrate.mjs", url);
        expect(upgrade.status, upgrade.stderr).toBe(0);
        expect(upgrade.stdout.trim().split(/\r?\n/u).at(-1))
          .toBe("applied 064_weekly_workforce_privacy_remediation.sql");
        expect(await snapshot()).toEqual(before);
        expect((await inspector.query(
          "SELECT subject_membership_id FROM bm.temporary_coverage_grants WHERE tenant_id=$1 AND id=$2",
          [tenantId, grantId])).rows[0]).toEqual({ subject_membership_id: membershipId });
        expect((await inspector.query(
          `SELECT to_regclass('bm.temporary_coverage_location_list_idx')::text AS location_index,
                  to_regclass('bm.temporary_coverage_employee_list_idx')::text AS employee_index,
                  to_regprocedure('bm.list_temporary_coverage_grants(uuid,uuid,uuid,text,uuid,integer)')::text AS management_list,
                  to_regprocedure('bm.list_own_temporary_coverage_grants(uuid,uuid,integer)')::text AS personal_list`
        )).rows[0]).toEqual({
          location_index: "bm.temporary_coverage_location_list_idx",
          employee_index: "bm.temporary_coverage_employee_list_idx",
          management_list: "bm.list_temporary_coverage_grants(uuid,uuid,uuid,text,uuid,integer)",
          personal_list: "bm.list_own_temporary_coverage_grants(uuid,uuid,integer)"
        });
        expect((await inspector.query(
          `SELECT procedure.proname,
                  pg_get_userbyid(procedure.proowner) AS owner,
                  procedure.prosecdef AS security_definer,
                  procedure.proconfig AS configuration,
                  has_function_privilege('public',procedure.oid,'EXECUTE') AS public_execute,
                  has_function_privilege('bm_app',procedure.oid,'EXECUTE') AS app_execute,
                  has_function_privilege('bm_worker',procedure.oid,'EXECUTE') AS worker_execute
             FROM pg_proc AS procedure
            WHERE procedure.pronamespace='bm'::regnamespace
              AND procedure.proname=ANY($1::text[])
            ORDER BY procedure.proname`,
          [["bump_personal_schedule_from_coverage", "list_own_temporary_coverage_grants",
            "list_temporary_coverage_grants"]]
        )).rows).toEqual([
          { proname: "bump_personal_schedule_from_coverage", owner: "bm_queue_executor",
            security_definer: true, configuration: ["search_path=pg_catalog"],
            public_execute: false, app_execute: false, worker_execute: false },
          { proname: "list_own_temporary_coverage_grants", owner: "bm_queue_executor",
            security_definer: true, configuration: ["search_path=pg_catalog"],
            public_execute: false, app_execute: true, worker_execute: false },
          { proname: "list_temporary_coverage_grants", owner: "bm_queue_executor",
            security_definer: true, configuration: ["search_path=pg_catalog"],
            public_execute: false, app_execute: true, worker_execute: false }
        ]);
        expect((await inspector.query(
          `SELECT relrowsecurity,relforcerowsecurity,
                  has_schema_privilege('bm_queue_executor','bm','CREATE') AS executor_create,
                  pg_has_role('bm_app','bm_queue_executor','MEMBER') AS app_can_assume,
                  pg_has_role('bm_worker','bm_queue_executor','MEMBER') AS worker_can_assume
             FROM pg_class WHERE oid='bm.temporary_coverage_grants'::regclass`
        )).rows[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: true,
          executor_create: false, app_can_assume: false, worker_can_assume: false });
        const replay = run("migrate.mjs", url);
        expect(replay.status, replay.stderr).toBe(0);
        expect(replay.stdout).toContain("unchanged 060_schedule_override_coverage_ux.sql");
        expect(await snapshot()).toEqual(before);
      } finally {
        await Promise.all([runtime.end(), inspector.end()]);
      }
    }), 60_000);
  it("rolls back a faulted 060 through the real migration runner without ledger or data residue", () =>
    disposable(async (url) => {
      await applyExactMigrations(url, migrationsThrough059);
      const pool = createDatabasePool(url);
      mkdirSync(resolve(root, ".local"), { recursive: true });
      const temporary = mkdtempSync(resolve(root, ".local/p1-gap-02-fault-runner-"));
      const checkout = resolve(temporary, "checkout");
      const tenantId = randomUUID(), entityId = randomUUID(), locationId = randomUUID();
      try {
        await pool.query("INSERT INTO bm.tenants(id,name) VALUES($1,'060 fault tenant')", [tenantId]);
        await pool.query("INSERT INTO bm.legal_entities(tenant_id,id,name) VALUES($1,$2,'060 fault entity')",
          [tenantId, entityId]);
        await pool.query(`INSERT INTO bm.locations
          (tenant_id,id,legal_entity_id,name,location_type,timezone,currency,currency_precision,
           pnc_window_cutoff,business_day_cutoff)
          VALUES($1,$2,$3,'060 fault location','restaurant','UTC','USD',2,'22:00','00:00')`,
        [tenantId, locationId, entityId]);
        const before = (await pool.query(
          "SELECT to_jsonb(x) AS value FROM bm.locations x WHERE tenant_id=$1 AND id=$2",
          [tenantId, locationId])).rows;
        for (const file of [
          "packages/database/scripts/migrate.mjs", "packages/database/scripts/migration-checksum.mjs",
          ...allMigrations.map((name) => `packages/database/migrations/${name}`)
        ]) {
          const target = resolve(checkout, file);
          mkdirSync(resolve(target, ".."), { recursive: true });
          writeFileSync(target, readFileSync(resolve(root, file)));
        }
        symlinkSync(resolve(root, "packages/database/node_modules"),
          resolve(checkout, "packages/database/node_modules"), "junction");
        const faulted = resolve(checkout, "packages/database/migrations/060_schedule_override_coverage_ux.sql");
        writeFileSync(faulted, Buffer.concat([readFileSync(faulted), Buffer.from("\nSELECT 1/0;\n")]));
        const failed = run("migrate.mjs", url, checkout);
        expect(failed.status).not.toBe(0);
        expect(failed.stderr).toContain("division by zero");
        expect((await pool.query("SELECT count(*)::int AS count FROM bm_migrations.applied")).rows[0])
          .toEqual({ count: 59 });
        expect((await pool.query(
          `SELECT to_regclass('bm.temporary_coverage_location_list_idx')::text AS location_index,
                  to_regclass('bm.temporary_coverage_employee_list_idx')::text AS employee_index,
                  to_regprocedure('bm.list_temporary_coverage_grants(uuid,uuid,uuid,text,uuid,integer)')::text AS management_list,
                  to_regprocedure('bm.list_own_temporary_coverage_grants(uuid,uuid,integer)')::text AS personal_list`
        )).rows[0]).toEqual({ location_index: null, employee_index: null, management_list: null, personal_list: null });
        expect((await pool.query("SELECT has_schema_privilege('bm_queue_executor','bm','CREATE') AS allowed"))
          .rows[0]).toEqual({ allowed: false });
        expect((await pool.query(
          "SELECT to_jsonb(x) AS value FROM bm.locations x WHERE tenant_id=$1 AND id=$2",
          [tenantId, locationId])).rows).toEqual(before);
      } finally {
        rmSync(temporary, { recursive: true, force: true });
        await pool.end();
      }
    }), 60_000);
  it("upgrades populated exact 060 state through 061 and 062 and authoritatively backfills coverage subjects", () =>
    disposable(async (url) => {
      await applyExactMigrations(url, allMigrations.slice(0, 60));
      const runtimeUrl = new URL(process.env.TEST_DATABASE_URL ?? "");
      runtimeUrl.pathname = new URL(url).pathname;
      const runtime = createDatabasePool(runtimeUrl.toString());
      const inspector = createDatabasePool(url);
      const tenantId = randomUUID(), legalEntityId = randomUUID(), locationId = randomUUID();
      const ownerId = randomUUID(), employeeId = randomUUID(), grantId = randomUUID();
      try {
        await createTenantFoundation(runtime, {
          tenantId, legalEntityId, locationId,
          tenantName: "Synthetic 061 upgrade tenant", legalEntityName: "Synthetic 061 entity",
          locationName: "Synthetic 061 location", locationType: "restaurant", timezone: "UTC",
          currency: "USD", currencyPrecision: 2, pncWindowCutoff: "22:00:00", businessDayCutoff: "04:00:00"
        });
        await provisionIdentity(runtime, {
          id: ownerId, email: `owner-061-${ownerId}@example.invalid`, name: "061 owner", emailVerified: true
        });
        await provisionIdentity(runtime, {
          id: employeeId, email: `employee-061-${employeeId}@example.invalid`, name: "061 employee", emailVerified: true
        });
        await provisionTenantPrimaryOwner(runtime, tenantId, ownerId);
        const membershipId = await addTenantMembership(runtime, {
          tenantId, actorUserId: ownerId, subjectUserId: employeeId, role: "employee",
          idempotencyKey: randomUUID()
        });
        const assignmentId = await assignLocation(runtime, {
          tenantId, actorUserId: ownerId, membershipId, locationId, role: "employee",
          activeFrom: "2020-01-01", idempotencyKey: randomUUID()
        });
        await inspector.query(`INSERT INTO bm.temporary_coverage_grants
          (tenant_id,id,location_id,employee_location_assignment_id,starts_at,ends_at,
           allowed_actions,allowed_responsibilities,reason,approved_by_actor_id)
          VALUES($1,$2,$3,$4,'2026-10-12T12:00:00Z','2026-10-12T16:00:00Z',
            ARRAY['view']::text[],ARRAY['operations.*']::text[],'Populated 060 correction path',$5)`,
        [tenantId, grantId, locationId, assignmentId, ownerId]);
        const before = (await inspector.query(
          `SELECT tenant_id,id,location_id,employee_location_assignment_id,starts_at,ends_at,
                  allowed_actions,allowed_responsibilities,reason,status,version,approved_by_actor_id,
                  created_at,updated_at
             FROM bm.temporary_coverage_grants WHERE tenant_id=$1 AND id=$2`,
          [tenantId, grantId])).rows;
        const upgrade = run("migrate.mjs", url);
        expect(upgrade.status, upgrade.stderr).toBe(0);
        expect(upgrade.stdout.trim().split(/\r?\n/u).at(-1))
          .toBe("applied 064_weekly_workforce_privacy_remediation.sql");
        const after = (await inspector.query(
          `SELECT tenant_id,id,location_id,employee_location_assignment_id,starts_at,ends_at,
                  allowed_actions,allowed_responsibilities,reason,status,version,approved_by_actor_id,
                  created_at,updated_at
             FROM bm.temporary_coverage_grants WHERE tenant_id=$1 AND id=$2`,
          [tenantId, grantId])).rows;
        expect(after).toEqual(before);
        expect((await inspector.query(
          `SELECT subject_membership_id,
                  to_regclass('bm.temporary_coverage_subject_list_idx')::text AS subject_index,
                  to_regprocedure('bm.review_schedule_replacement_overrides(uuid,uuid,uuid,jsonb)')::text AS review_function,
                  to_regprocedure('bm.publish_schedule_draft_intent_reviewed(uuid,uuid,uuid,integer,jsonb,integer,uuid[],text)')::text AS publish_function
             FROM bm.temporary_coverage_grants WHERE tenant_id=$1 AND id=$2`,
          [tenantId, grantId])).rows[0]).toEqual({
          subject_membership_id: membershipId,
          subject_index: "bm.temporary_coverage_subject_list_idx",
          review_function: "bm.review_schedule_replacement_overrides(uuid,uuid,uuid,jsonb)",
          publish_function: "bm.publish_schedule_draft_intent_reviewed(uuid,uuid,uuid,integer,jsonb,integer,uuid[],text)"
        });
        const replay = run("migrate.mjs", url);
        expect(replay.status, replay.stderr).toBe(0);
        expect(replay.stdout).toContain("unchanged 061_schedule_coverage_qa_remediation.sql");
      } finally {
        await Promise.all([runtime.end(), inspector.end()]);
      }
    }), 60_000);
  it("rolls back a faulted 061 through the real runner without ledger, schema, or data residue", () =>
    disposable(async (url) => {
      await applyExactMigrations(url, allMigrations.slice(0, 60));
      const pool = createDatabasePool(url);
      mkdirSync(resolve(root, ".local"), { recursive: true });
      const temporary = mkdtempSync(resolve(root, ".local/p1-gap-02-r1-fault-runner-"));
      const checkout = resolve(temporary, "checkout");
      const tenantId = randomUUID();
      try {
        await pool.query("INSERT INTO bm.tenants(id,name) VALUES($1,'061 fault tenant')", [tenantId]);
        const before = (await pool.query("SELECT to_jsonb(x) AS value FROM bm.tenants x WHERE id=$1", [tenantId])).rows;
        for (const file of [
          "packages/database/scripts/migrate.mjs", "packages/database/scripts/migration-checksum.mjs",
          ...allMigrations.map((name) => `packages/database/migrations/${name}`)
        ]) {
          const target = resolve(checkout, file);
          mkdirSync(resolve(target, ".."), { recursive: true });
          writeFileSync(target, readFileSync(resolve(root, file)));
        }
        symlinkSync(resolve(root, "packages/database/node_modules"),
          resolve(checkout, "packages/database/node_modules"), "junction");
        const faulted = resolve(checkout, "packages/database/migrations/061_schedule_coverage_qa_remediation.sql");
        writeFileSync(faulted, Buffer.concat([readFileSync(faulted), Buffer.from("\nSELECT 1/0;\n")]));
        const failed = run("migrate.mjs", url, checkout);
        expect(failed.status).not.toBe(0);
        expect(failed.stderr).toContain("division by zero");
        expect((await pool.query("SELECT count(*)::int AS count FROM bm_migrations.applied")).rows[0])
          .toEqual({ count: 60 });
        expect((await pool.query(
          `SELECT EXISTS(SELECT 1 FROM information_schema.columns
                    WHERE table_schema='bm' AND table_name='temporary_coverage_grants'
                      AND column_name='subject_membership_id') AS subject_column,
                  to_regclass('bm.temporary_coverage_subject_list_idx')::text AS subject_index,
                  to_regprocedure('bm.review_schedule_replacement_overrides(uuid,uuid,uuid,jsonb)')::text AS review_function`
        )).rows[0]).toEqual({ subject_column: false, subject_index: null, review_function: null });
        expect((await pool.query("SELECT to_jsonb(x) AS value FROM bm.tenants x WHERE id=$1", [tenantId])).rows)
          .toEqual(before);
        expect((await pool.query("SELECT has_schema_privilege('bm_queue_executor','bm','CREATE') AS allowed"))
          .rows[0]).toEqual({ allowed: false });
      } finally {
        rmSync(temporary, { recursive: true, force: true });
        await pool.end();
      }
    }), 60_000);
  it("reproduces the 061 cross-draft publication-review defect with executable evidence", () =>
    disposable(async (url) => {
      await applyExactMigrations(url, allMigrations.slice(0, 61));
      const runtimeUrl = new URL(process.env.TEST_DATABASE_URL ?? "");
      runtimeUrl.pathname = new URL(url).pathname;
      const runtime = createDatabasePool(runtimeUrl.toString());
      const tenantId = randomUUID(), legalEntityId = randomUUID(), locationId = randomUUID();
      const ownerId = randomUUID(), employeeAId = randomUUID(), employeeBId = randomUUID();
      const sessionId = randomUUID();
      try {
        await createTenantFoundation(runtime, {
          tenantId, legalEntityId, locationId,
          tenantName: "Synthetic 061 defect tenant", legalEntityName: "Synthetic 061 defect entity",
          locationName: "Synthetic 061 defect location", locationType: "restaurant", timezone: "UTC",
          currency: "USD", currencyPrecision: 2, pncWindowCutoff: "22:00:00", businessDayCutoff: "04:00:00"
        });
        for (const [id, label] of [[ownerId, "owner"], [employeeAId, "employee-a"],
          [employeeBId, "employee-b"]] as const) {
          await provisionIdentity(runtime, {
            id, email: `${label}-061-defect-${id}@example.invalid`, name: `061 ${label}`, emailVerified: true
          });
        }
        await provisionTenantPrimaryOwner(runtime, tenantId, ownerId);
        const employeeA = await addTenantMembership(runtime, {
          tenantId, actorUserId: ownerId, subjectUserId: employeeAId, role: "employee",
          idempotencyKey: randomUUID()
        });
        const employeeB = await addTenantMembership(runtime, {
          tenantId, actorUserId: ownerId, subjectUserId: employeeBId, role: "employee",
          idempotencyKey: randomUUID()
        });
        await assignLocation(runtime, {
          tenantId, actorUserId: ownerId, membershipId: employeeA, locationId, role: "employee",
          activeFrom: "2026-01-01", idempotencyKey: randomUUID()
        });
        await assignLocation(runtime, {
          tenantId, actorUserId: ownerId, membershipId: employeeB, locationId, role: "employee",
          activeFrom: "2026-01-01", idempotencyKey: randomUUID()
        });
        await runtime.query(`INSERT INTO bm_auth.sessions
          (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
          VALUES($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`,
        [sessionId, ownerId, randomUUID().replaceAll("-", ""), tenantId]);
        const template = await createLocationShiftTemplate(runtime, {
          sessionId, locationId, name: "061 defect shift", localStartTime: "06:00", localEndTime: "14:00",
          endDayOffset: 0, graceBeforeMinutes: 0, graceAfterMinutes: 0, idempotencyKey: randomUUID()
        });
        const createDraft = (subjectMembershipId: string, weekdays: readonly number[]) =>
          createScheduleDraftIntent(runtime, {
            sessionId, locationId, fromDate: "2026-09-14", throughDate: "2026-09-20", timezone: "UTC",
            assignments: [{ subjectMembershipId,
              locationShiftTemplateId: template.locationShiftTemplateId, weekdays }],
            idempotencyKey: randomUUID()
          });
        const publishWith061 = async (prepared: Awaited<ReturnType<typeof prepareSchedulePublication>>,
          version: number, reviewedVersion: number | null, acknowledgedIds: readonly string[]) =>
          withPolicyTransaction(runtime, { actorId: ownerId, tenantId }, async (client) =>
            (await client.query<{ result: {
              scheduleVersionId: string; version: number; assignmentIds: string[];
            } }>(`SELECT bm.publish_schedule_draft_intent_reviewed(
              $1,NULL,$2,$3,$4::jsonb,$5,$6::uuid[],$7) AS result`,
            [sessionId, prepared.draft.scheduleVersionId, version, JSON.stringify(prepared.assignments),
              reviewedVersion, acknowledgedIds, randomUUID()])).rows[0]?.result);

        const initial = await createDraft(employeeA, [1, 3]);
        const initialPrepared = await prepareSchedulePublication(runtime, {
          sessionId, locationId, scheduleVersionId: initial.scheduleVersionId
        });
        const initialPublished = await publishWith061(initialPrepared, initial.version, null, []);
        if (initialPublished === undefined) throw new Error("061 reproduction initial publication missing.");
        const overridden = await applyPersistedScheduleOverride(runtime, {
          sessionId, locationId, scheduleVersionId: initial.scheduleVersionId,
          assignmentId: initialPublished.assignmentIds[0] ?? "",
          expectedScheduleVersion: initialPublished.version,
          startsAt: "2026-09-14T12:00:00Z", endsAt: "2026-09-14T20:00:00Z",
          subjectMembershipId: employeeB, idempotencyKey: randomUUID()
        });
        const draftA = await createDraft(employeeA, [1, 3]);
        const draftB = await createDraft(employeeB, [1]);
        const preparedA = await prepareSchedulePublication(runtime, {
          sessionId, locationId, scheduleVersionId: draftA.scheduleVersionId
        });
        const preparedB = await prepareSchedulePublication(runtime, {
          sessionId, locationId, scheduleVersionId: draftB.scheduleVersionId
        });
        const reviewA = await withPolicyTransaction(runtime, { actorId: ownerId, tenantId }, async (client) =>
          (await client.query<{ result: {
            publishedScheduleVersion: number; impacts: { overrideId: string }[];
          } }>(`SELECT bm.review_schedule_replacement_overrides($1,NULL,$2,$3::jsonb) AS result`,
          [sessionId, draftA.scheduleVersionId, JSON.stringify(preparedA.assignments)])).rows[0]?.result);
        expect(reviewA?.impacts).toEqual([expect.objectContaining({ overrideId: overridden.result.overrideId })]);
        const acceptedCrossDraft = await publishWith061(preparedB, draftB.version,
          reviewA?.publishedScheduleVersion ?? null, reviewA?.impacts.map((impact) => impact.overrideId) ?? []);
        expect(acceptedCrossDraft).toMatchObject({ scheduleVersionId: draftB.scheduleVersionId });
        expect(preparedA.assignments).not.toEqual(preparedB.assignments);
      } finally {
        await runtime.end();
      }
    }), 60_000);
  it("upgrades populated exact 061 state through 062 without rewriting business or permission facts", () =>
    disposable(async (url) => {
      await applyExactMigrations(url, allMigrations.slice(0, 61));
      const runtimeUrl = new URL(process.env.TEST_DATABASE_URL ?? "");
      runtimeUrl.pathname = new URL(url).pathname;
      const runtime = createDatabasePool(runtimeUrl.toString());
      const inspector = createDatabasePool(url);
      const tenantId = randomUUID(), legalEntityId = randomUUID(), locationId = randomUUID();
      const ownerId = randomUUID(), employeeId = randomUUID();
      try {
        await createTenantFoundation(runtime, {
          tenantId, legalEntityId, locationId,
          tenantName: "Synthetic 062 upgrade tenant", legalEntityName: "Synthetic 062 entity",
          locationName: "Synthetic 062 location", locationType: "restaurant", timezone: "UTC",
          currency: "USD", currencyPrecision: 2, pncWindowCutoff: "22:00:00", businessDayCutoff: "04:00:00"
        });
        await provisionIdentity(runtime, {
          id: ownerId, email: `owner-062-${ownerId}@example.invalid`, name: "062 owner", emailVerified: true
        });
        await provisionIdentity(runtime, {
          id: employeeId, email: `employee-062-${employeeId}@example.invalid`, name: "062 employee", emailVerified: true
        });
        await provisionTenantPrimaryOwner(runtime, tenantId, ownerId);
        const membershipId = await addTenantMembership(runtime, {
          tenantId, actorUserId: ownerId, subjectUserId: employeeId, role: "employee",
          idempotencyKey: randomUUID()
        });
        const employeeLocationId = await assignLocation(runtime, {
          tenantId, actorUserId: ownerId, membershipId, locationId, role: "employee",
          activeFrom: "2026-01-01", idempotencyKey: randomUUID()
        });
        await delegatePermission(runtime, {
          tenantId, actorUserId: ownerId, subjectMembershipId: membershipId,
          grant: { locationId, feature: "schedules", actions: ["view"], fields: ["*"], canDelegate: false },
          idempotencyKey: randomUUID()
        });
        const snapshot = async () => (await inspector.query(`SELECT jsonb_build_object(
          'tenant',(SELECT to_jsonb(x) FROM bm.tenants x WHERE id=$1),
          'locations',(SELECT jsonb_agg(to_jsonb(x) ORDER BY id) FROM bm.locations x WHERE tenant_id=$1),
          'memberships',(SELECT jsonb_agg(to_jsonb(x) ORDER BY id) FROM bm.tenant_memberships x WHERE tenant_id=$1),
          'employee_locations',(SELECT jsonb_agg(to_jsonb(x) ORDER BY id) FROM bm.employee_location_assignments x WHERE tenant_id=$1),
          'permissions',(SELECT jsonb_agg(to_jsonb(x) ORDER BY id) FROM bm.permission_grants x WHERE tenant_id=$1)
        ) AS value`, [tenantId])).rows[0]?.value;
        const before = await snapshot();
        const upgrade = run("migrate.mjs", url);
        expect(upgrade.status, upgrade.stderr).toBe(0);
        expect(upgrade.stdout.trim().split(/\r?\n/u).at(-1))
          .toBe("applied 064_weekly_workforce_privacy_remediation.sql");
        expect(await snapshot()).toEqual(before);
        expect((await inspector.query(
          "SELECT count(*)::int AS count FROM bm.schedule_publication_review_receipts"
        )).rows[0]).toEqual({ count: 0 });
        expect((await inspector.query(`SELECT pg_get_userbyid(c.relowner) AS owner,
            c.relrowsecurity AS rls, c.relforcerowsecurity AS force_rls,
            has_table_privilege('public',c.oid,'SELECT') AS public_select,
            has_table_privilege('bm_app',c.oid,'SELECT,INSERT,UPDATE,DELETE') AS app_dml,
            has_table_privilege('bm_worker',c.oid,'SELECT,INSERT,UPDATE,DELETE') AS worker_dml,
            has_schema_privilege('bm_queue_executor','bm','CREATE') AS executor_create
          FROM pg_class c WHERE c.oid='bm.schedule_publication_review_receipts'::regclass`)).rows[0])
          .toEqual({ owner: "bm_queue_executor", rls: true, force_rls: true,
            public_select: false, app_dml: false, worker_dml: false, executor_create: false });
        expect((await inspector.query(`SELECT
          has_function_privilege('bm_app',
            'bm.review_schedule_replacement_overrides(uuid,uuid,uuid,jsonb)','EXECUTE') AS app_review,
          has_function_privilege('bm_app',
            'bm.publish_schedule_draft_intent_reviewed(uuid,uuid,uuid,integer,jsonb,uuid,text)','EXECUTE') AS app_reviewed_publish,
          has_function_privilege('bm_app',
            'bm.publish_schedule_draft_intent_reviewed(uuid,uuid,uuid,integer,jsonb,integer,uuid[],text)','EXECUTE') AS app_legacy_publish,
          has_function_privilege('bm_app',
            'bm.publish_schedule_draft_intent(uuid,uuid,uuid,integer,jsonb,text)','EXECUTE') AS app_unreviewed_publish,
          has_function_privilege('bm_app',
            'bm.canonical_schedule_publication_proposal(jsonb)','EXECUTE') AS app_helper,
          has_function_privilege('bm_worker',
            'bm.publish_schedule_draft_intent_reviewed(uuid,uuid,uuid,integer,jsonb,uuid,text)','EXECUTE') AS worker_publish`)).rows[0])
          .toEqual({ app_review: true, app_reviewed_publish: true, app_legacy_publish: false,
            app_unreviewed_publish: false, app_helper: false, worker_publish: false });
        expect((await inspector.query(
          `SELECT pg_get_userbyid(proowner) AS owner, prosecdef AS security_definer, proconfig AS configuration
             FROM pg_proc
            WHERE oid='bm.publish_schedule_draft_intent_reviewed(uuid,uuid,uuid,integer,jsonb,uuid,text)'::regprocedure`
        )).rows[0]).toEqual({ owner: "bm_queue_executor", security_definer: true,
          configuration: ["search_path=pg_catalog"] });
        expect(employeeLocationId).toMatch(/^[0-9a-f-]{36}$/u);
        const replay = run("migrate.mjs", url);
        expect(replay.status, replay.stderr).toBe(0);
        expect(replay.stdout).toContain("unchanged 062_schedule_publication_review_receipts.sql");
        expect(await snapshot()).toEqual(before);
      } finally {
        await Promise.all([runtime.end(), inspector.end()]);
      }
    }), 60_000);
  it("preserves only exact committed pre-062 publication retries after the 061 to 062 upgrade", () =>
    disposable(async (url) => {
      await applyExactMigrations(url, allMigrations.slice(0, 61));
      const runtimeUrl = new URL(process.env.TEST_DATABASE_URL ?? "");
      runtimeUrl.pathname = new URL(url).pathname;
      const runtime = createDatabasePool(runtimeUrl.toString());
      const inspector = createDatabasePool(url);
      const tenantId = randomUUID(), legalEntityId = randomUUID(), locationId = randomUUID();
      const ownerId = randomUUID(), employeeId = randomUUID(), sessionId = randomUUID();
      try {
        await createTenantFoundation(runtime, {
          tenantId, legalEntityId, locationId,
          tenantName: "Synthetic pre-062 retry tenant", legalEntityName: "Synthetic pre-062 retry entity",
          locationName: "Synthetic pre-062 retry location", locationType: "restaurant", timezone: "UTC",
          currency: "USD", currencyPrecision: 2, pncWindowCutoff: "22:00:00", businessDayCutoff: "04:00:00"
        });
        await provisionIdentity(runtime, {
          id: ownerId, email: `owner-pre-062-${ownerId}@example.invalid`, name: "Pre-062 owner", emailVerified: true
        });
        await provisionIdentity(runtime, {
          id: employeeId, email: `employee-pre-062-${employeeId}@example.invalid`,
          name: "Pre-062 employee", emailVerified: true
        });
        await provisionTenantPrimaryOwner(runtime, tenantId, ownerId);
        const membershipId = await addTenantMembership(runtime, {
          tenantId, actorUserId: ownerId, subjectUserId: employeeId, role: "employee",
          idempotencyKey: randomUUID()
        });
        await assignLocation(runtime, {
          tenantId, actorUserId: ownerId, membershipId, locationId, role: "employee",
          activeFrom: "2026-01-01", idempotencyKey: randomUUID()
        });
        await runtime.query(`INSERT INTO bm_auth.sessions
          (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
          VALUES($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`,
        [sessionId, ownerId, randomUUID().replaceAll("-", ""), tenantId]);
        const template = await createLocationShiftTemplate(runtime, {
          sessionId, locationId, name: "Pre-062 shift", localStartTime: "06:00", localEndTime: "14:00",
          endDayOffset: 0, graceBeforeMinutes: 0, graceAfterMinutes: 0, idempotencyKey: randomUUID()
        });
        const draft = await createScheduleDraftIntent(runtime, {
          sessionId, locationId, fromDate: "2026-09-14", throughDate: "2026-09-20", timezone: "UTC",
          assignments: [{ subjectMembershipId: membershipId,
            locationShiftTemplateId: template.locationShiftTemplateId, weekdays: [1] }],
          idempotencyKey: randomUUID()
        });
        const prepared = await prepareSchedulePublication(runtime, {
          sessionId, locationId, scheduleVersionId: draft.scheduleVersionId
        });
        const commandKey = randomUUID();
        const original = await withPolicyTransaction(runtime, { actorId: ownerId, tenantId }, async (client) =>
          (await client.query<{ result: unknown }>(
            `SELECT bm.publish_schedule_draft_intent_reviewed(
              $1,NULL,$2,$3,$4::jsonb,NULL,ARRAY[]::uuid[],$5) AS result`,
            [sessionId, draft.scheduleVersionId, draft.version, JSON.stringify(prepared.assignments), commandKey]
          )).rows[0]?.result);
        const before = (await inspector.query(`SELECT jsonb_build_object(
          'schedules',(SELECT count(*)::int FROM bm.schedule_versions WHERE tenant_id=$1),
          'assignments',(SELECT count(*)::int FROM bm.shift_assignments WHERE tenant_id=$1),
          'audits',(SELECT count(*)::int FROM bm.audit_events WHERE tenant_id=$1),
          'outbox',(SELECT count(*)::int FROM bm.outbox_events WHERE tenant_id=$1),
          'commands',(SELECT count(*)::int FROM bm.idempotency_records WHERE tenant_id=$1)
        ) AS value`, [tenantId])).rows[0]?.value;
        const upgrade = run("migrate.mjs", url);
        expect(upgrade.status, upgrade.stderr).toBe(0);
        const replay = await commitSchedulePublication(runtime, {
          sessionId, prepared, expectedScheduleVersion: draft.version,
          reviewReceiptId: null, idempotencyKey: commandKey
        });
        expect(replay).toEqual(original);
        expect((await inspector.query(`SELECT jsonb_build_object(
          'schedules',(SELECT count(*)::int FROM bm.schedule_versions WHERE tenant_id=$1),
          'assignments',(SELECT count(*)::int FROM bm.shift_assignments WHERE tenant_id=$1),
          'audits',(SELECT count(*)::int FROM bm.audit_events WHERE tenant_id=$1),
          'outbox',(SELECT count(*)::int FROM bm.outbox_events WHERE tenant_id=$1),
          'commands',(SELECT count(*)::int FROM bm.idempotency_records WHERE tenant_id=$1)
        ) AS value`, [tenantId])).rows[0]?.value).toEqual(before);
        await expect(commitSchedulePublication(runtime, {
          sessionId,
          prepared: { ...prepared, assignments: prepared.assignments.map((assignment) =>
            ({ ...assignment, overlapApproved: !assignment.overlapApproved })) },
          expectedScheduleVersion: draft.version,
          reviewReceiptId: null,
          idempotencyKey: commandKey
        })).rejects.toMatchObject({ code: "BM409" });
      } finally {
        await Promise.all([runtime.end(), inspector.end()]);
      }
    }), 60_000);
  it("rolls back a faulted 062 through the real runner without ledger, function, table, ACL, or data residue", () =>
    disposable(async (url) => {
      await applyExactMigrations(url, allMigrations.slice(0, 61));
      const database = createDatabasePool(url);
      mkdirSync(resolve(root, ".local"), { recursive: true });
      const temporary = mkdtempSync(resolve(root, ".local/p1-gap-02-r2-fault-runner-"));
      const checkout = resolve(temporary, "checkout");
      const tenantId = randomUUID();
      try {
        await database.query("INSERT INTO bm.tenants(id,name) VALUES($1,'062 fault tenant')", [tenantId]);
        const before = (await database.query(
          "SELECT to_jsonb(x) AS value FROM bm.tenants x WHERE id=$1", [tenantId]
        )).rows;
        for (const file of [
          "packages/database/scripts/migrate.mjs", "packages/database/scripts/migration-checksum.mjs",
          ...allMigrations.map((name) => `packages/database/migrations/${name}`)
        ]) {
          const target = resolve(checkout, file);
          mkdirSync(resolve(target, ".."), { recursive: true });
          writeFileSync(target, readFileSync(resolve(root, file)));
        }
        symlinkSync(resolve(root, "packages/database/node_modules"),
          resolve(checkout, "packages/database/node_modules"), "junction");
        const faulted = resolve(checkout, "packages/database/migrations/062_schedule_publication_review_receipts.sql");
        writeFileSync(faulted, Buffer.concat([readFileSync(faulted), Buffer.from("\nSELECT 1/0;\n")]));
        const failed = run("migrate.mjs", url, checkout);
        expect(failed.status).not.toBe(0);
        expect(failed.stderr).toContain("division by zero");
        expect((await database.query("SELECT count(*)::int AS count FROM bm_migrations.applied")).rows[0])
          .toEqual({ count: 61 });
        expect((await database.query(`SELECT
          to_regclass('bm.schedule_publication_review_receipts')::text AS receipt_table,
          to_regprocedure('bm.canonical_schedule_publication_proposal(jsonb)')::text AS canonical_helper,
          to_regprocedure('bm.publish_schedule_draft_intent_reviewed(uuid,uuid,uuid,integer,jsonb,uuid,text)')::text AS reviewed_publish,
          has_function_privilege('bm_app',
            'bm.publish_schedule_draft_intent_reviewed(uuid,uuid,uuid,integer,jsonb,integer,uuid[],text)','EXECUTE') AS legacy_app_execute,
          has_schema_privilege('bm_queue_executor','bm','CREATE') AS executor_create`)).rows[0])
          .toEqual({ receipt_table: null, canonical_helper: null, reviewed_publish: null,
            legacy_app_execute: true, executor_create: false });
        expect((await database.query(
          "SELECT to_jsonb(x) AS value FROM bm.tenants x WHERE id=$1", [tenantId]
        )).rows).toEqual(before);
      } finally {
        rmSync(temporary, { recursive: true, force: true });
        await database.end();
      }
    }), 60_000);
  it("upgrades populated exact 055 state through 056-062 without rewriting protected records", () =>
    disposable(async(url)=>{
      await applyExactMigrations(url,allMigrations.slice(0,55));
      const runtimeUrl=new URL(process.env.TEST_DATABASE_URL??"");runtimeUrl.pathname=new URL(url).pathname;
      const runtime=createDatabasePool(runtimeUrl.toString()),database=createDatabasePool(url);
      const tenantId=randomUUID(),legalEntityId=randomUUID(),locationId=randomUUID(),userId=randomUUID();
      try{
        await createTenantFoundation(runtime,{tenantId,legalEntityId,locationId,
          tenantName:"Synthetic 055 to 058 tenant",legalEntityName:"Synthetic 055 to 058 entity",
          locationName:"Synthetic 055 to 058 location",locationType:"gas_station",timezone:"UTC",
          currency:"USD",currencyPrecision:2,pncWindowCutoff:"22:00:00",businessDayCutoff:"00:00:00"});
        await provisionIdentity(runtime,{id:userId,email:`owner-057-${userId}@example.invalid`,name:"057 owner",emailVerified:true});
        await provisionTenantPrimaryOwner(runtime,tenantId,userId);
        const before=(await database.query(
          `SELECT jsonb_build_object(
            'tenant',(SELECT to_jsonb(row_data) FROM (SELECT id,name,version FROM bm.tenants WHERE id=$1) row_data),
            'location',(SELECT to_jsonb(row_data) FROM (SELECT id,name,version,timezone,business_day_cutoff FROM bm.locations WHERE tenant_id=$1 AND id=$2) row_data),
            'permissions',(SELECT jsonb_agg(to_jsonb(row_data) ORDER BY id) FROM (
              SELECT id,membership_id,location_id,feature,actions,fields,can_delegate,grant_source,
                     starts_at,ends_at,revoked_at,version FROM bm.permission_grants WHERE tenant_id=$1
            ) row_data)) AS snapshot`,[tenantId,locationId])).rows[0]?.snapshot;
        const migrated=run("migrate.mjs",url);
        expect(migrated.status,migrated.stderr).toBe(0);
        expect(migrated.stdout.trim().split(/\r?\n/u).slice(-9)).toEqual([
          "applied 056_v1_operations_admin_ux.sql","applied 057_v1_operations_admin_ux_qa_remediation.sql",
          "applied 058_employee_operations_defaults_and_schedule_picker.sql",
          "applied 059_personal_entries_capability_ux.sql",
          "applied 060_schedule_override_coverage_ux.sql",
          "applied 061_schedule_coverage_qa_remediation.sql",
          "applied 062_schedule_publication_review_receipts.sql",
          "applied 063_weekly_workforce_comparison.sql",
          "applied 064_weekly_workforce_privacy_remediation.sql"
        ]);
        const after=(await database.query(
          `SELECT jsonb_build_object(
            'tenant',(SELECT to_jsonb(row_data) FROM (SELECT id,name,version FROM bm.tenants WHERE id=$1) row_data),
            'location',(SELECT to_jsonb(row_data) FROM (SELECT id,name,version,timezone,business_day_cutoff FROM bm.locations WHERE tenant_id=$1 AND id=$2) row_data),
            'permissions',(SELECT jsonb_agg(to_jsonb(row_data) ORDER BY id) FROM (
              SELECT id,membership_id,location_id,feature,actions,fields,can_delegate,grant_source,
                     starts_at,ends_at,revoked_at,version FROM bm.permission_grants WHERE tenant_id=$1
            ) row_data)) AS snapshot`,[tenantId,locationId])).rows[0]?.snapshot;
        expect(after).toEqual(before);
        const replay=run("migrate.mjs",url);
        expect(replay.status,replay.stderr).toBe(0);
        expect(replay.stdout.trim().split(/\r?\n/u)).toEqual(allMigrations.map((name)=>`unchanged ${name}`));
      }finally{await runtime.end();await database.end();}
    }));
  it("rejects a missing reviewed-056 precondition atomically before installing 057 artifacts", () =>
    disposable(async(url)=>{
      await applyExactMigrations(url,allMigrations.slice(0,56));
      const database=createDatabasePool(url);
      try{
        await database.query("DROP FUNCTION bm.project_location_access_setup(uuid,uuid)");
        const migrated=run("migrate.mjs",url);
        expect(migrated.status).not.toBe(0);
        const residue=await database.query<{applied:number;column_name:string|null}>(
          `SELECT (SELECT count(*)::int FROM bm_migrations.applied WHERE name=$1) AS applied,
                  (SELECT column_name FROM information_schema.columns
                    WHERE table_schema='bm' AND table_name='permission_grants' AND column_name='operations_preset') AS column_name`,
          [v1OperationsAdminUxQaRemediationMigrations[0]]
        );
        expect(residue.rows[0]).toEqual({applied:0,column_name:null});
      }finally{await database.end();}
    }));
  it("upgrades populated 053 Safe Drops without changing baseline identity or economic facts", () =>
    disposable(async(url)=>{
      await applyExactMigrations(url,allMigrations.slice(0,53));
      const runtimeUrl=new URL(process.env.TEST_DATABASE_URL??"");runtimeUrl.pathname=new URL(url).pathname;
      const runtime=createDatabasePool(runtimeUrl.toString()),database=createDatabasePool(url);
      const tenantId=randomUUID(),legalEntityId=randomUUID(),locationId=randomUUID(),userId=randomUUID();
      try{
        await createTenantFoundation(runtime,{tenantId,legalEntityId,locationId,
          tenantName:"Synthetic 054 upgrade tenant",legalEntityName:"Synthetic 054 upgrade entity",
          locationName:"Synthetic 054 upgrade location",locationType:"gas_station",timezone:"UTC",
          currency:"USD",currencyPrecision:2,pncWindowCutoff:"22:00:00",businessDayCutoff:"00:00:00"});
        await provisionIdentity(runtime,{id:userId,email:`owner-054-${userId}@example.invalid`,
          name:"054 owner",emailVerified:true});
        const membershipId=await provisionTenantPrimaryOwner(runtime,tenantId,userId),sessionId=randomUUID();
        await runtime.query(`INSERT INTO bm_auth.sessions
          (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
          VALUES($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`,
        [sessionId,userId,randomUUID().replaceAll("-",""),tenantId]);
        const created=await createSafeDrop(runtime,{sessionId,locationId,
          occurredAt:"2026-09-17T12:00:00Z",shiftAssignmentId:null,category:"Reg Safe",
          amount:{currency:"USD",minorUnits:"9007199254740993"},pncMachineId:null,
          notes:"Legacy populated Safe Drop",idempotencyKey:randomUUID()});
        const before=await database.query(`SELECT record.id,record.original_author_id,
          record.first_saved_at,record.current_revision_id,record.current_version,record.current_state,
          revision.business_day_id,revision.occurred_at,revision.saved_at,revision.notes,
          safe_drop.amount_minor_units::text AS amount_minor_units,safe_drop.currency,safe_drop.category
          FROM bm.operation_records record JOIN bm.operation_record_revisions revision
            ON revision.tenant_id=record.tenant_id AND revision.id=record.current_revision_id
          JOIN bm.safe_drop_revisions safe_drop
            ON safe_drop.tenant_id=revision.tenant_id AND safe_drop.operation_revision_id=revision.id
          WHERE record.tenant_id=$1 AND record.id=$2`,[tenantId,created.id]);
        expect(before.rows).toHaveLength(1);
        expect(before.rows[0]).toMatchObject({original_author_id:membershipId,current_version:1,
          current_state:"active",amount_minor_units:"9007199254740993",currency:"USD",category:"Reg Safe"});
        const upgrade=run("migrate.mjs",url);expect(upgrade.status,upgrade.stderr).toBe(0);
        expect(upgrade.stdout).toContain("applied 054_v1_transaction_lifecycle.sql");
        expect(upgrade.stdout).toContain("applied 055_v1_daily_operations_qa_remediation.sql");
        const after=await database.query(`SELECT record.id,record.original_author_id,
          record.first_saved_at,record.current_revision_id,record.current_version,record.current_state,
          revision.business_day_id,revision.occurred_at,revision.saved_at,revision.notes,
          safe_drop.amount_minor_units::text AS amount_minor_units,safe_drop.currency,safe_drop.category
          FROM bm.operation_records record JOIN bm.operation_record_revisions revision
            ON revision.tenant_id=record.tenant_id AND revision.id=record.current_revision_id
          JOIN bm.safe_drop_revisions safe_drop
            ON safe_drop.tenant_id=revision.tenant_id AND safe_drop.operation_revision_id=revision.id
          WHERE record.tenant_id=$1 AND record.id=$2`,[tenantId,created.id]);
        expect(after.rows).toEqual(before.rows);
        expect((await database.query("SELECT count(*)::int AS count FROM bm.safe_drop_cancellations WHERE tenant_id=$1",[tenantId])).rows[0]).toEqual({count:0});
        const replay=run("migrate.mjs",url);expect(replay.status,replay.stderr).toBe(0);
        expect(replay.stdout).toContain("unchanged 054_v1_transaction_lifecycle.sql");
        expect(replay.stdout).toContain("unchanged 055_v1_daily_operations_qa_remediation.sql");
      }finally{await Promise.all([runtime.end(),database.end()]);}
    }),60_000);
  it("repairs populated 052 defaults per feature without reviving restrictions and replays through 058", () =>
    disposable(async (url) => {
      await applyExactMigrations(url, allMigrations.slice(0,52));
      const runtimeUrl=new URL(process.env.TEST_DATABASE_URL ?? "");
      runtimeUrl.pathname=new URL(url).pathname;
      const runtime=createDatabasePool(runtimeUrl.toString()),inspector=createDatabasePool(url);
      const tenantId=randomUUID(),legalEntityId=randomUUID(),locationId=randomUUID(),ownerId=randomUUID();
      try {
        await createTenantFoundation(runtime,{tenantId,legalEntityId,locationId,
          tenantName:"Synthetic 053 upgrade tenant",legalEntityName:"Synthetic 053 entity",
          locationName:"Synthetic 053 location",locationType:"gas_station",timezone:"America/New_York",
          currency:"USD",currencyPrecision:2,pncWindowCutoff:"22:00:00",businessDayCutoff:"00:00:00"});
        await provisionIdentity(runtime,{id:ownerId,email:`owner-053-${ownerId}@example.invalid`,name:"053 owner",emailVerified:true});
        const ownerMembershipId=await provisionTenantPrimaryOwner(runtime,tenantId,ownerId);
        const employeeIds=[randomUUID(),randomUUID(),randomUUID(),randomUUID()];
        const memberships:string[]=[];
        for(const employeeId of employeeIds){
          await provisionIdentity(runtime,{id:employeeId,email:`employee-053-${employeeId}@example.invalid`,name:"053 employee",emailVerified:true});
          const membershipId=await addTenantMembership(runtime,{tenantId,actorUserId:ownerId,subjectUserId:employeeId,role:"employee",idempotencyKey:randomUUID()});
          memberships.push(membershipId);
          await assignLocation(runtime,{tenantId,actorUserId:ownerId,membershipId,locationId,role:"employee",activeFrom:"2026-01-01",idempotencyKey:randomUUID()});
        }
        const [revokedSchedules,restrictedSchedules,restrictedOperations,unconfigured]=memberships;
        if(!revokedSchedules||!restrictedSchedules||!restrictedOperations||!unconfigured)throw new Error("Expected four employee memberships");
        await inspector.query(`INSERT INTO bm.permission_grants
          (tenant_id,id,membership_id,location_id,feature,actions,fields,can_delegate,granted_by_membership_id,grant_source)
          VALUES
            ($1,$2,$3,$4,'schedules',ARRAY['view']::text[],ARRAY['operations.*']::text[],false,$5,'owner_delegation'),
            ($1,$6,$7,$4,'schedules',ARRAY['view']::text[],ARRAY['operations.*']::text[],false,$5,'owner_delegation'),
            ($1,$8,$9,$4,'operations',ARRAY['view']::text[],ARRAY['operations.*']::text[],false,$5,'owner_delegation')`,
          [tenantId,randomUUID(),revokedSchedules,locationId,ownerMembershipId,
            randomUUID(),restrictedSchedules,randomUUID(),restrictedOperations]);
        await inspector.query(`UPDATE bm.permission_grants SET starts_at=statement_timestamp()-interval '2 days',
          revoked_at=statement_timestamp()-interval '1 day',version=2
          WHERE tenant_id=$1 AND membership_id=$2 AND feature='schedules'`,[tenantId,revokedSchedules]);
        const migrated=run("migrate.mjs",url);expect(migrated.status,migrated.stderr).toBe(0);
        expect(migrated.stdout).toContain("applied 053_v1_daily_operations_readiness.sql");
        expect(migrated.stdout).toContain("applied 054_v1_transaction_lifecycle.sql");
        expect(migrated.stdout).toContain("applied 055_v1_daily_operations_qa_remediation.sql");
        const grants=await inspector.query<{membership_id:string;feature:string;actions:string[];assignment_default:boolean;revoked_at:Date|null}>(
          `SELECT membership_id,feature,actions,assignment_default,revoked_at
             FROM bm.permission_grants WHERE tenant_id=$1 AND location_id=$2
               AND membership_id=ANY($3::uuid[]) AND feature=ANY(ARRAY['operations','schedules']::text[])
             ORDER BY membership_id,feature,created_at,id`,
          [tenantId,locationId,memberships]);
        const current=(membershipId:string)=>grants.rows.filter(row=>row.membership_id===membershipId&&row.revoked_at===null)
          .map(row=>({feature:row.feature,actions:row.actions,assignment_default:row.assignment_default}));
        expect(current(revokedSchedules)).toEqual([
          {feature:"operations",actions:["view","create","edit","cancel"],assignment_default:true}
        ]);
        expect(current(restrictedSchedules)).toEqual([
          {feature:"operations",actions:["view","create","edit","cancel"],assignment_default:true},
          {feature:"schedules",actions:["view"],assignment_default:false}
        ]);
        expect(current(restrictedOperations)).toEqual([
          {feature:"operations",actions:["view"],assignment_default:false},
          {feature:"schedules",actions:["view","create","edit","cancel"],assignment_default:true}
        ]);
        expect(current(unconfigured)).toEqual([
          {feature:"operations",actions:["view","create","edit","cancel"],assignment_default:true},
          {feature:"schedules",actions:["view","create","edit","cancel"],assignment_default:true}
        ]);
        expect(grants.rows.filter(row=>[revokedSchedules,restrictedSchedules].includes(row.membership_id)&&
          row.feature==="schedules"&&row.assignment_default&&row.revoked_at!==null)).toHaveLength(2);
        const beforeReplay=grants.rows;
        const replay=run("migrate.mjs",url);expect(replay.status,replay.stderr).toBe(0);
        expect(replay.stdout).toContain("unchanged 058_employee_operations_defaults_and_schedule_picker.sql");
        expect((await inspector.query<{membership_id:string;feature:string;actions:string[];assignment_default:boolean;revoked_at:Date|null}>(
          `SELECT membership_id,feature,actions,assignment_default,revoked_at
             FROM bm.permission_grants WHERE tenant_id=$1 AND location_id=$2
               AND membership_id=ANY($3::uuid[]) AND feature=ANY(ARRAY['operations','schedules']::text[])
             ORDER BY membership_id,feature,created_at,id`,
          [tenantId,locationId,memberships])).rows).toEqual(beforeReplay);
      } finally {await Promise.all([runtime.end(),inspector.end()]);}
    }),60_000);
  it("preserves exact populated 058 Operations history when 059-062 are applied and replayed", () =>
    disposable(async (url) => {
      await applyExactMigrations(url, allMigrations.slice(0, 58));
      const runtimeUrl = new URL(process.env.TEST_DATABASE_URL ?? "");
      runtimeUrl.pathname = new URL(url).pathname;
      const runtime = createDatabasePool(runtimeUrl.toString());
      const inspector = createDatabasePool(url);
      const tenantId = randomUUID(), legalEntityId = randomUUID(), locationId = randomUUID();
      const secondLocationId = randomUUID(), ownerId = randomUUID(), employeeId = randomUUID();
      const coworkerId = randomUUID(), foreignTenantId = randomUUID(), foreignOwnerId = randomUUID();
      const foreignLocationId = randomUUID(), foreignEntityId = randomUUID();
      const sessions = async (userId: string, selectedTenantId: string) => {
        const id = randomUUID();
        await inspector.query(`INSERT INTO bm_auth.sessions
          (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
          VALUES($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`,
        [id,userId,randomUUID().replaceAll("-",""),selectedTenantId]);
        return id;
      };
      try {
        await createTenantFoundation(runtime,{tenantId,legalEntityId,locationId,
          tenantName:"Synthetic 059 preservation tenant",legalEntityName:"Synthetic 059 entity",
          locationName:"Synthetic former location",locationType:"gas_station",timezone:"America/New_York",
          currency:"USD",currencyPrecision:2,pncWindowCutoff:"22:00:00",businessDayCutoff:"04:00:00"});
        await inspector.query(`INSERT INTO bm.locations
          (tenant_id,id,legal_entity_id,name,location_type,timezone,currency,currency_precision,
           pnc_window_cutoff,business_day_cutoff)
          VALUES($1,$2,$3,'Synthetic current location','restaurant','America/New_York','USD',2,'22:00','04:00')`,
        [tenantId,secondLocationId,legalEntityId]);
        await createTenantFoundation(runtime,{tenantId:foreignTenantId,legalEntityId:foreignEntityId,
          locationId:foreignLocationId,tenantName:"Synthetic foreign 059 tenant",
          legalEntityName:"Synthetic foreign 059 entity",locationName:"Synthetic foreign location",
          locationType:"restaurant",timezone:"UTC",currency:"USD",currencyPrecision:2,
          pncWindowCutoff:"22:00:00",businessDayCutoff:"00:00:00"});
        for (const [id,label] of [[ownerId,"owner"],[employeeId,"employee"],
          [coworkerId,"coworker"],[foreignOwnerId,"foreign-owner"]] as const) {
          await provisionIdentity(runtime,{id,email:`preserve-059-${label}-${id}@example.invalid`,
            name:`Synthetic ${label}`,emailVerified:true});
        }
        await provisionTenantPrimaryOwner(runtime,tenantId,ownerId);
        await provisionTenantPrimaryOwner(runtime,foreignTenantId,foreignOwnerId);
        const employeeMembershipId=await addTenantMembership(runtime,{tenantId,actorUserId:ownerId,
          subjectUserId:employeeId,role:"employee",idempotencyKey:randomUUID()});
        const coworkerMembershipId=await addTenantMembership(runtime,{tenantId,actorUserId:ownerId,
          subjectUserId:coworkerId,role:"employee",idempotencyKey:randomUUID()});
        const formerAssignmentId=await assignLocation(runtime,{tenantId,actorUserId:ownerId,
          membershipId:employeeMembershipId,locationId,role:"employee",activeFrom:"2020-01-01",
          idempotencyKey:randomUUID()});
        const currentAssignmentId=await assignLocation(runtime,{tenantId,actorUserId:ownerId,
          membershipId:employeeMembershipId,locationId:secondLocationId,role:"employee",
          activeFrom:"2020-01-01",idempotencyKey:randomUUID()});
        await assignLocation(runtime,{tenantId,actorUserId:ownerId,membershipId:coworkerMembershipId,
          locationId,role:"employee",activeFrom:"2020-01-01",idempotencyKey:randomUUID()});
        const ownerSession=await sessions(ownerId,tenantId),employeeSession=await sessions(employeeId,tenantId);
        const coworkerSession=await sessions(coworkerId,tenantId);
        const foreignSession=await sessions(foreignOwnerId,foreignTenantId);
        const occurredAt=new Date().toISOString(),digest="9".repeat(64),evidenceId=randomUUID();
        const evidenceFixture=await inspector.connect();
        try {await evidenceFixture.query("BEGIN");await evidenceFixture.query("SET LOCAL ROLE bm_queue_executor");
          await evidenceFixture.query("SET CONSTRAINTS ALL DEFERRED");
          await evidenceFixture.query(`INSERT INTO bm.evidence_objects
            (tenant_id,id,location_id,purpose,source_kind,sensitivity,status,current_object_version,created_by_actor_id)
            VALUES($1,$2,$3,'entry_attachment','manual_upload','operational','clean',1,$4)`,
          [tenantId,evidenceId,locationId,ownerId]);
          await evidenceFixture.query(`INSERT INTO bm.evidence_object_versions
            (tenant_id,evidence_id,object_version,original_filename,media_type,byte_size,checksum_sha256,
             storage_provider,storage_key,created_by_actor_id)
            VALUES($1,$2,1,'authoritative-058.pdf','application/pdf',11,$3,'local-test',$4,$5)`,
          [tenantId,evidenceId,digest,`tenants/${tenantId}/evidence/${evidenceId}/versions/1/original`,ownerId]);
          await evidenceFixture.query("COMMIT");
        }catch(error){await evidenceFixture.query("ROLLBACK");throw error;}finally{evidenceFixture.release();}
        const ownerEvidenceRecord=await createSafeDrop(runtime,{sessionId:ownerSession,locationId,occurredAt,
          shiftAssignmentId:null,category:"Reg Safe",amount:{currency:"USD",minorUnits:"555"},
          pncMachineId:null,evidenceIds:[evidenceId],notes:"Authoritative evidence link",idempotencyKey:randomUUID()});
        const safeCorrect=await createSafeDrop(runtime,{sessionId:employeeSession,locationId,occurredAt,
          shiftAssignmentId:null,category:"Reg Safe",amount:{currency:"USD",minorUnits:"9007199254740993"},
          pncMachineId:null,evidenceIds:[],notes:"058 exact money",idempotencyKey:randomUUID()});
        await correctSafeDrop(runtime,{sessionId:employeeSession,locationId,recordId:safeCorrect.id,
          expectedVersion:1,occurredAt,category:"Reg Safe",amount:{currency:"USD",minorUnits:"9007199254740995"},
          pncMachineId:null,evidenceIds:[],notes:"058 corrected",idempotencyKey:randomUUID()});
        const safeCancel=await createSafeDrop(runtime,{sessionId:employeeSession,locationId,occurredAt,
          shiftAssignmentId:null,category:"Liquid Cash",amount:{currency:"USD",minorUnits:"111"},
          pncMachineId:null,evidenceIds:[],notes:"058 cancelled safe drop",idempotencyKey:randomUUID()});
        await cancelSafeDrop(runtime,{sessionId:employeeSession,locationId,recordId:safeCancel.id,
          expectedVersion:1,cancellationReason:"Synthetic 058 cancellation",idempotencyKey:randomUUID()});
        const payoutCorrect=await createPayout(runtime,{sessionId:employeeSession,locationId,occurredAt,
          shiftAssignmentId:null,method:"Cash",purpose:"Owner Expense",amount:{currency:"USD",minorUnits:"4250"},
          evidenceIds:[],notes:"058 payout",idempotencyKey:randomUUID()});
        await correctPayout(runtime,{sessionId:employeeSession,locationId,recordId:payoutCorrect.id,
          expectedVersion:1,occurredAt,method:"Cash",purpose:"Owner Expense",
          amount:{currency:"USD",minorUnits:"4251"},evidenceIds:[],notes:"058 corrected payout",
          idempotencyKey:randomUUID()});
        const payoutCancel=await createPayout(runtime,{sessionId:employeeSession,locationId,occurredAt,
          shiftAssignmentId:null,method:"Cash",purpose:"Owner Expense",amount:{currency:"USD",minorUnits:"1300"},
          evidenceIds:[],notes:"058 cancelled payout",idempotencyKey:randomUUID()});
        await cancelPayout(runtime,{sessionId:employeeSession,locationId,recordId:payoutCancel.id,
          expectedVersion:1,cancellationReason:"Synthetic payout cancellation",idempotencyKey:randomUUID()});
        const payroll=await createPayout(runtime,{sessionId:employeeSession,locationId,occurredAt,
          shiftAssignmentId:null,method:"Cash",purpose:"Payroll",amount:{currency:"USD",minorUnits:"7777"},
          paySubjectId:formerAssignmentId,evidenceIds:[],notes:"Creator-private payroll",
          idempotencyKey:randomUUID()});
        const currentLocationRecord=await createSafeDrop(runtime,{sessionId:employeeSession,
          locationId:secondLocationId,occurredAt,shiftAssignmentId:null,category:"Reg Safe",
          amount:{currency:"USD",minorUnits:"222"},pncMachineId:null,evidenceIds:[],notes:"Current location",
          idempotencyKey:randomUUID()});
        await createSafeDrop(runtime,{sessionId:coworkerSession,locationId,occurredAt,shiftAssignmentId:null,
          category:"Reg Safe",amount:{currency:"USD",minorUnits:"333"},pncMachineId:null,evidenceIds:[],
          notes:"Coworker row",idempotencyKey:randomUUID()});
        await createSafeDrop(runtime,{sessionId:foreignSession,locationId:foreignLocationId,occurredAt,
          shiftAssignmentId:null,category:"Reg Safe",amount:{currency:"USD",minorUnits:"444"},
          pncMachineId:null,evidenceIds:[],notes:"Foreign tenant row",idempotencyKey:randomUUID()});
        await changeLocationAssignment(runtime,{tenantId,actorUserId:ownerId,assignmentId:formerAssignmentId,
          role:"employee",status:"inactive",activeFrom:"2020-01-01",expectedVersion:1,
          idempotencyKey:randomUUID()});
        const protectedRecordIds=[ownerEvidenceRecord.id,safeCorrect.id,safeCancel.id,payoutCorrect.id,
          payoutCancel.id,payroll.id,currentLocationRecord.id];
        const snapshot=async()=> (await inspector.query<{value:unknown}>(`SELECT jsonb_build_object(
          'records',(SELECT jsonb_agg(to_jsonb(x) ORDER BY x.id) FROM bm.operation_records x WHERE x.tenant_id=ANY($1::uuid[])),
          'revisions',(SELECT jsonb_agg(to_jsonb(x) ORDER BY x.operation_record_id,x.version) FROM bm.operation_record_revisions x WHERE x.tenant_id=ANY($1::uuid[])),
          'safe',(SELECT jsonb_agg(to_jsonb(x) ORDER BY x.operation_record_id,x.operation_revision_id) FROM bm.safe_drop_revisions x WHERE x.tenant_id=ANY($1::uuid[])),
          'payout',(SELECT jsonb_agg(to_jsonb(x) ORDER BY x.operation_record_id,x.operation_revision_id) FROM bm.payout_revisions x WHERE x.tenant_id=ANY($1::uuid[])),
          'links',(SELECT jsonb_agg(to_jsonb(x) ORDER BY x.operation_revision_id,x.evidence_id) FROM bm.operation_revision_evidence x WHERE x.tenant_id=ANY($1::uuid[])),
          'evidence',(SELECT jsonb_agg(to_jsonb(x) ORDER BY x.id) FROM bm.evidence_objects x WHERE x.tenant_id=ANY($1::uuid[])),
          'evidence_versions',(SELECT jsonb_agg(to_jsonb(x) ORDER BY x.evidence_id,x.object_version) FROM bm.evidence_object_versions x WHERE x.tenant_id=ANY($1::uuid[])),
          'audit',(SELECT jsonb_agg(to_jsonb(x) ORDER BY x.id) FROM bm.audit_events x WHERE x.tenant_id=ANY($1::uuid[])),
          'outbox',(SELECT jsonb_agg(to_jsonb(x) ORDER BY x.id) FROM bm.outbox_events x WHERE x.tenant_id=ANY($1::uuid[])),
          'commands',(SELECT jsonb_agg(to_jsonb(x) ORDER BY x.actor_id,x.operation,x.idempotency_key) FROM bm.idempotency_records x WHERE x.tenant_id=ANY($1::uuid[])),
          'deadlines',(SELECT jsonb_agg(jsonb_build_object('id',x.id,'first_saved_at',x.first_saved_at,
            'deadline',x.first_saved_at+interval '36 hours') ORDER BY x.id) FROM bm.operation_records x WHERE x.id=ANY($2::uuid[]))
        ) AS value`,[[tenantId,foreignTenantId],protectedRecordIds])).rows[0]?.value;
        const before=await snapshot();
        const upgrade=run("migrate.mjs",url);
        expect(upgrade.status,upgrade.stderr).toBe(0);
        expect(upgrade.stdout.trim().split(/\r?\n/u).slice(-6)).toEqual([
          "applied 059_personal_entries_capability_ux.sql",
          "applied 060_schedule_override_coverage_ux.sql",
          "applied 061_schedule_coverage_qa_remediation.sql",
          "applied 062_schedule_publication_review_receipts.sql",
          "applied 063_weekly_workforce_comparison.sql",
          "applied 064_weekly_workforce_privacy_remediation.sql"
        ]);
        expect(await snapshot()).toEqual(before);
        const own=await listOwnEntries(runtime,{sessionId:employeeSession,status:"all",type:"all",limit:100});
        expect(own.items.map(item=>item.id)).toEqual(expect.arrayContaining(protectedRecordIds.slice(1)));
        expect(own.items.map(item=>item.id)).not.toContain(ownerEvidenceRecord.id);
        expect(own.items.map(item=>item.id)).not.toContain(currentAssignmentId);
        expect((await getOwnEntry(runtime,{sessionId:employeeSession,recordId:payroll.id}))?.record)
          .toMatchObject({projection:"creator_amount",amount:{currency:"USD",minorUnits:"7777"}});
        expect((await resolvePolicyContext(runtime,employeeId,{selectedTenantId:tenantId})).locations)
          .toEqual([expect.objectContaining({locationId:secondLocationId})]);
        const replay=run("migrate.mjs",url);
        expect(replay.status,replay.stderr).toBe(0);
        expect(replay.stdout).toContain("unchanged 059_personal_entries_capability_ux.sql");
        expect(replay.stdout).toContain("unchanged 060_schedule_override_coverage_ux.sql");
        expect(replay.stdout).toContain("unchanged 061_schedule_coverage_qa_remediation.sql");
        expect((await inspector.query("SELECT count(*)::int AS count FROM bm_migrations.applied")).rows[0])
          .toEqual({count:64});
        expect(await snapshot()).toEqual(before);
      } finally {await Promise.all([runtime.end(),inspector.end()]);}
    }),60_000);
  it("rolls back a faulted 059 through the real migration runner without ledger or data residue", () =>
    disposable(async(url)=>{
      await applyExactMigrations(url,allMigrations.slice(0,58));
      const pool=createDatabasePool(url);
      mkdirSync(resolve(root,".local"),{recursive:true});
      const temporary=mkdtempSync(resolve(root,".local/p1-gap-01-fault-runner-"));
      const checkout=resolve(temporary,"checkout");
      try{
        const tenantId=randomUUID(),entityId=randomUUID(),locationId=randomUUID();
        await pool.query("INSERT INTO bm.tenants(id,name) VALUES($1,'Fault preservation tenant')",[tenantId]);
        await pool.query("INSERT INTO bm.legal_entities(tenant_id,id,name) VALUES($1,$2,'Fault preservation entity')",
          [tenantId,entityId]);
        await pool.query(`INSERT INTO bm.locations(tenant_id,id,legal_entity_id,name,location_type,timezone,currency,
          currency_precision,pnc_window_cutoff,business_day_cutoff)
          VALUES($1,$2,$3,'Fault preservation location','restaurant','UTC','USD',2,'22:00','00:00')`,
        [tenantId,locationId,entityId]);
        const before=(await pool.query("SELECT to_jsonb(x) AS value FROM bm.locations x WHERE tenant_id=$1 AND id=$2",
          [tenantId,locationId])).rows;
        for(const file of ["packages/database/scripts/migrate.mjs","packages/database/scripts/migration-checksum.mjs",
          ...allMigrations.map(name=>`packages/database/migrations/${name}`)]){
          const target=resolve(checkout,file);mkdirSync(resolve(target,".."),{recursive:true});
          writeFileSync(target,readFileSync(resolve(root,file)));
        }
        symlinkSync(resolve(root,"packages/database/node_modules"),
          resolve(checkout,"packages/database/node_modules"),"junction");
        const faulted=resolve(checkout,"packages/database/migrations/059_personal_entries_capability_ux.sql");
        writeFileSync(faulted,Buffer.concat([readFileSync(faulted),Buffer.from("\nSELECT 1/0;\n")]));
        const failed=run("migrate.mjs",url,checkout);
        expect(failed.status).not.toBe(0);
        expect(failed.stderr).toContain("division by zero");
        expect((await pool.query("SELECT count(*)::int AS count FROM bm_migrations.applied")).rows[0])
          .toEqual({count:58});
        expect((await pool.query(`SELECT to_regclass('bm.personal_entry_evidence_bindings')::text AS table_name,
          to_regprocedure('bm.list_own_entries(uuid,text,text,timestamptz,text,timestamptz,text,uuid,integer)')::text AS function_name`)).rows[0])
          .toEqual({table_name:null,function_name:null});
        expect((await pool.query("SELECT to_jsonb(x) AS value FROM bm.locations x WHERE tenant_id=$1 AND id=$2",
          [tenantId,locationId])).rows).toEqual(before);
      }finally{
        await pool.end();
        if(!temporary.startsWith(resolve(root,".local/p1-gap-01-fault-runner-")))throw new Error("Unsafe fault-fixture cleanup target");
        rmSync(temporary,{recursive:true,force:true});
      }
    }),60_000);
  it("upgrades a populated 051 database without changing existing business or identity rows", () =>
    disposable(async (url) => {
      await applyExactMigrations(url, allMigrations.slice(0,51));
      const runtimeUrl = new URL(process.env.TEST_DATABASE_URL ?? "");
      runtimeUrl.pathname = new URL(url).pathname;
      const runtime = createDatabasePool(runtimeUrl.toString());
      const inspector = createDatabasePool(url);
      const tenantId=randomUUID(),userId=randomUUID(),legalEntityId=randomUUID(),locationId=randomUUID();
      try {
        await createTenantFoundation(runtime,{tenantId,legalEntityId,locationId,
          tenantName:"Synthetic 052 upgrade tenant",legalEntityName:"Synthetic 052 upgrade entity",
          locationName:"Synthetic 052 upgrade location",locationType:"gas_station",timezone:"America/New_York",
          currency:"USD",currencyPrecision:2,pncWindowCutoff:"22:00:00",businessDayCutoff:"00:00:00"});
        await provisionIdentity(runtime,{id:userId,email:`upgrade-052-${userId}@example.invalid`,
          name:"Synthetic 052 owner",emailVerified:true});
        await provisionTenantPrimaryOwner(runtime,tenantId,userId);
        const migrated=run("migrate.mjs",url);
        expect(migrated.status,migrated.stderr).toBe(0);
        expect(migrated.stdout).toContain("applied 052_v1_controlled_user_enrollment.sql");
        expect((await inspector.query("SELECT count(*)::int AS count FROM bm.tenants WHERE id=$1",[tenantId])).rows[0])
          .toEqual({count:1});
        expect((await inspector.query("SELECT count(*)::int AS count FROM bm_auth.users WHERE id=$1",[userId])).rows[0])
          .toEqual({count:1});
        expect((await inspector.query("SELECT count(*)::int AS count FROM bm.tenant_memberships WHERE tenant_id=$1 AND user_id=$2",[tenantId,userId])).rows[0])
          .toEqual({count:1});
        expect((await inspector.query("SELECT count(*)::int AS count FROM bm.user_enrollment_invitations")).rows[0])
          .toEqual({count:0});
      } finally { await Promise.all([runtime.end(),inspector.end()]); }
    }),60_000);
  it("upgrades populated 044 payout history and replays 045 unchanged", () => disposable(async (url) => {
    await applyExactMigrations(url, allMigrations.slice(0,44));
    const runtimeUrl=new URL(process.env.TEST_DATABASE_URL ?? "");
    runtimeUrl.pathname=new URL(url).pathname;
    const database=createDatabasePool(url);
    const runtime=createDatabasePool(runtimeUrl.toString());
    try {
      const tenantId=randomUUID(),legalEntityId=randomUUID(),locationId=randomUUID();
      await createTenantFoundation(runtime,{
        tenantId,legalEntityId,locationId,tenantName:"Synthetic 045 upgrade tenant",
        legalEntityName:"Synthetic 045 upgrade entity",locationName:"Synthetic 045 upgrade location",
        locationType:"gas_station",timezone:"America/New_York",currency:"USD",currencyPrecision:2,
        pncWindowCutoff:"22:00:00",businessDayCutoff:"04:00:00"
      });
      const userId=await provisionIdentity(runtime,{
        email:`migration-045-${randomUUID()}@example.test`,
        name:"Synthetic 045 owner",emailVerified:true
      });
      await provisionTenantPrimaryOwner(runtime,tenantId,userId);
      const sessionId=randomUUID();
      await runtime.query(`INSERT INTO bm_auth.sessions
        (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
        VALUES($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',
               statement_timestamp(),$4)`,
      [sessionId,userId,randomUUID().replaceAll("-",""),tenantId]);
      const payout=await createPayout(runtime,{
        sessionId,locationId,occurredAt:"2026-09-17T12:00:00-04:00",
        shiftAssignmentId:null,method:"Cash",purpose:"Owner Expense",
        amount:{currency:"USD",minorUnits:"1234"},idempotencyKey:randomUUID()
      });
      const before=await database.query(`SELECT
        (SELECT count(*)::int FROM bm.operation_records WHERE tenant_id=$1) AS records,
        (SELECT count(*)::int FROM bm.audit_events WHERE tenant_id=$1) AS audits,
        (SELECT count(*)::int FROM bm.outbox_events WHERE tenant_id=$1) AS outbox,
        (SELECT count(*)::int FROM bm.economic_events WHERE tenant_id=$1) AS economic`,[tenantId]);
      expect((await listPayouts(runtime,{
        sessionId,locationId,businessDate:"2026-09-17",limit:25
      })).items).toContainEqual(expect.objectContaining({id:payout.id}));

      const upgrade=run("migrate.mjs",url);
      expect(upgrade.status,upgrade.stderr).toBe(0);
      expect(upgrade.stdout).toContain("applied 045_empty_payout_day_snapshot.sql");
      expect((await database.query(`SELECT
        (SELECT count(*)::int FROM bm.operation_records WHERE tenant_id=$1) AS records,
        (SELECT count(*)::int FROM bm.audit_events WHERE tenant_id=$1) AS audits,
        (SELECT count(*)::int FROM bm.outbox_events WHERE tenant_id=$1) AS outbox,
        (SELECT count(*)::int FROM bm.economic_events WHERE tenant_id=$1) AS economic`,[tenantId])).rows)
        .toEqual(before.rows);
      expect((await listPayouts(runtime,{
        sessionId,locationId,businessDate:"2026-09-17",limit:25
      })).items).toContainEqual(expect.objectContaining({id:payout.id}));
      const replay=run("migrate.mjs",url);
      expect(replay.status,replay.stderr).toBe(0);
      expect(replay.stdout).toContain("unchanged 045_empty_payout_day_snapshot.sql");
    } finally {
      await runtime.end();
      await database.end();
    }
  }));
  it("upgrades populated 040 transactionally and replays 041 unchanged", () => disposable(async (url) => {
    await applyExactMigrations(url, allMigrations.slice(0,40));
    const database=createDatabasePool(url);
    try {
      const tenantId=randomUUID(),legalEntityId=randomUUID(),locationId=randomUUID();
      const runtimeConnection=new URL(process.env.TEST_DATABASE_URL ?? "");
      runtimeConnection.pathname=new URL(url).pathname;
      const runtime=createDatabasePool(runtimeConnection.toString());
      try {
        await createTenantFoundation(runtime,{
          tenantId,legalEntityId,locationId,tenantName:"Synthetic 041 upgrade tenant",
          legalEntityName:"Synthetic 041 upgrade entity",locationName:"Synthetic 041 upgrade location",
          locationType:"gas_station",timezone:"America/New_York",currency:"USD",currencyPrecision:2,
          pncWindowCutoff:"22:00:00",businessDayCutoff:"04:00:00"
        });
      } finally { await runtime.end(); }
      const before=await database.query("SELECT to_jsonb(item) AS item FROM bm.locations item WHERE tenant_id=$1",[tenantId]);
      expect((await database.query("SELECT has_table_privilege('bm_queue_executor','bm.employee_location_assignments','INSERT') allowed")).rows)
        .toEqual([{allowed:false}]);
      await database.query("BEGIN");
      try {
        await expect(database.query(`${readFileSync(resolve(directory,bm015EmployeeLocationMigrations[0] ?? ""),"utf8")}\nSELECT 1/0;`))
          .rejects.toMatchObject({code:"22012"});
      } finally { await database.query("ROLLBACK"); }
      expect((await database.query("SELECT has_table_privilege('bm_queue_executor','bm.employee_location_assignments','INSERT') allowed")).rows)
        .toEqual([{allowed:false}]);
      expect((await database.query("SELECT to_jsonb(item) AS item FROM bm.locations item WHERE tenant_id=$1",[tenantId])).rows)
        .toEqual(before.rows);
      const upgrade=run("migrate.mjs",url);
      expect(upgrade.status,upgrade.stderr).toBe(0);
      expect(upgrade.stdout).toContain("applied 041_bm015_employee_location_creation.sql");
      expect((await database.query("SELECT has_table_privilege('bm_queue_executor','bm.employee_location_assignments','INSERT') allowed")).rows)
        .toEqual([{allowed:true}]);
      const replay=run("migrate.mjs",url);
      expect(replay.status,replay.stderr).toBe(0);
      expect(replay.stdout).toContain("unchanged 041_bm015_employee_location_creation.sql");
      expect(replay.stdout).toContain("unchanged 042_bm016_payroll_advances_allocations.sql");
    } finally { await database.end(); }
  }));
  it.each([38,39])("upgrades populated %s history without changing responses or business effects", async (priorCount) => {
    await disposable(async (url) => {
      const runtimeBase=process.env.TEST_DATABASE_URL;
      if (!runtimeBase) throw new Error("Upgrade proof requires TEST_DATABASE_URL.");
      const runtimeUrl=new URL(runtimeBase);
      runtimeUrl.pathname=new URL(url).pathname;
      const migrator=createDatabasePool(url);
      const runtime=createDatabasePool(runtimeUrl.toString());
      let bodyError: unknown;
      try {
        await migrator.query("CREATE SCHEMA bm_migrations");
        await migrator.query(`CREATE TABLE bm_migrations.applied
          (name text PRIMARY KEY,checksum text NOT NULL,
           applied_at timestamptz NOT NULL DEFAULT transaction_timestamp())`);
        for (const name of allMigrations.slice(0,priorCount)) {
          const source=readFileSync(resolve(directory,name));
          await migrator.query("BEGIN");
          try {
            await migrator.query(source.toString("utf8"));
            await migrator.query("INSERT INTO bm_migrations.applied(name,checksum) VALUES($1,$2)",
              [name,migrationChecksums(source).checksum]);
            await migrator.query("COMMIT");
          } catch (error) {
            await migrator.query("ROLLBACK");
            throw error;
          }
        }
        const tenantId=randomUUID(),legalEntityId=randomUUID(),locationId=randomUUID();
        await createTenantFoundation(runtime,{
          tenantId,legalEntityId,locationId,tenantName:"Synthetic 039 upgrade tenant",
          legalEntityName:"Synthetic 039 upgrade entity",locationName:"Synthetic 039 upgrade site",
          locationType:"gas_station",timezone:"America/New_York",currency:"USD",
          currencyPrecision:2,pncWindowCutoff:"22:00:00",businessDayCutoff:"04:00:00"
        });
        const ownerUserId=await provisionIdentity(runtime,{
          email:`bm015-upgrade-owner-${randomUUID()}@example.test`,name:"Synthetic upgrade owner",emailVerified:true
        });
        const employeeUserId=await provisionIdentity(runtime,{
          email:`bm015-upgrade-worker-${randomUUID()}@example.test`,name:"Synthetic upgrade worker",emailVerified:true
        });
        const ownerMembershipId=await provisionTenantPrimaryOwner(runtime,tenantId,ownerUserId);
        const employeeMembershipId=await addTenantMembership(runtime,{
          tenantId,actorUserId:ownerUserId,subjectUserId:employeeUserId,
          role:"employee",idempotencyKey:randomUUID()
        });
        const employeeLocationId=await assignLocation(runtime,{
          tenantId,actorUserId:ownerUserId,membershipId:employeeMembershipId,
          locationId,role:"employee",activeFrom:"2020-01-01",idempotencyKey:randomUUID()
        });
        const ownerSession=randomUUID(),employeeSession=randomUUID();
        for (const [sessionId,userId] of [[ownerSession,ownerUserId],[employeeSession,employeeUserId]]) {
          await runtime.query(`INSERT INTO bm_auth.sessions
            (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
            VALUES($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`,
            [sessionId,userId,randomUUID().replaceAll("-",""),tenantId]);
        }
        await delegatePermission(runtime,{
          tenantId,actorUserId:ownerUserId,subjectMembershipId:employeeMembershipId,
          grant:{locationId,feature:"operations",actions:["view","create","edit"],
            fields:["operations.*","payroll"],canDelegate:false},idempotencyKey:randomUUID()
        });
        await delegatePermission(runtime,{
          tenantId,actorUserId:ownerUserId,subjectMembershipId:employeeMembershipId,
          grant:{locationId,feature:"schedules",actions:["create"],
            fields:["operations.*"],canDelegate:false},idempotencyKey:randomUUID()
        });
        const week=(await migrator.query<{
          local_date:string; period_end:string; pay_date:string;
          shift_start:string; shift_end:string; log_start:string; log_end:string;
          break_start:string; break_end:string; rate_start:string; start_offset:number; end_offset:number;
        }>(`WITH basis AS (SELECT ((statement_timestamp() AT TIME ZONE 'America/New_York')::date -
                (EXTRACT(ISODOW FROM (statement_timestamp() AT TIME ZONE 'America/New_York')::date)::integer-1))::date AS monday)
            SELECT to_char(monday,'YYYY-MM-DD') AS local_date,
                   to_char(monday+6,'YYYY-MM-DD') AS period_end,
                   to_char(monday+10,'YYYY-MM-DD') AS pay_date,
                   bm.operations_utc_text((monday::timestamp+time '06:00') AT TIME ZONE 'America/New_York') AS shift_start,
                   bm.operations_utc_text((monday::timestamp+time '18:00') AT TIME ZONE 'America/New_York') AS shift_end,
                   bm.operations_utc_text((monday::timestamp+time '09:00') AT TIME ZONE 'America/New_York') AS log_start,
                   bm.operations_utc_text((monday::timestamp+time '13:00') AT TIME ZONE 'America/New_York') AS log_end,
                   bm.operations_utc_text((monday::timestamp+time '10:00') AT TIME ZONE 'America/New_York') AS break_start,
                   bm.operations_utc_text((monday::timestamp+time '10:15') AT TIME ZONE 'America/New_York') AS break_end,
                   bm.operations_utc_text(monday::timestamp AT TIME ZONE 'America/New_York') AS rate_start,
                   -- Real UTC offsets (they change with daylight saving), not a fixed -4h.
                   EXTRACT(EPOCH FROM ((monday::timestamp+time '06:00') - ((monday::timestamp+time '06:00') AT TIME ZONE 'America/New_York' AT TIME ZONE 'UTC')))::integer AS start_offset,
                   EXTRACT(EPOCH FROM ((monday::timestamp+time '18:00') - ((monday::timestamp+time '18:00') AT TIME ZONE 'America/New_York' AT TIME ZONE 'UTC')))::integer AS end_offset
              FROM basis`)).rows[0];
        if (!week) throw new Error("Upgrade week unavailable.");
        const draft=await createScheduleVersion(runtime,{
          sessionId:ownerSession,locationId,label:"Synthetic upgrade schedule",idempotencyKey:randomUUID()
        });
        const published=await publishScheduleVersion(runtime,{
          sessionId:ownerSession,scheduleVersionId:draft.scheduleVersionId,
          expectedScheduleVersion:draft.version,idempotencyKey:randomUUID(),
          assignments:[{employeeLocationId,localDate:week.local_date,
            localStartAt:`${week.local_date}T06:00:00`,localEndAt:`${week.local_date}T18:00:00`,
            resolvedStartAt:week.shift_start,resolvedEndAt:week.shift_end,
            startUtcOffsetSeconds:Number(week.start_offset),endUtcOffsetSeconds:Number(week.end_offset),
            responsibilities:["operations"],overlapApproved:false}]
        });
        const shiftAssignmentId=published.assignmentIds[0];
        if (!shiftAssignmentId) throw new Error("Upgrade assignment unavailable.");
        const creation={
          sessionId:employeeSession,locationId,employeeLocationId,shiftAssignmentId,
          startsAt:week.log_start,endsAt:week.log_end,
          breaks:[{startsAt:week.break_start,endsAt:week.break_end}],
          notes:"Original logged work",idempotencyKey:randomUUID()
        };
        const log=await createTimeLog(runtime,creation);
        const correction={sessionId:employeeSession,locationId,timeLogId:log.id,
          expectedVersion:1,startsAt:week.log_start,endsAt:week.log_end,
          breaks:[{startsAt:week.break_start,endsAt:week.break_end}],
          notes:"Original correction",idempotencyKey:randomUUID()};
        const stored=await correctTimeLog(runtime,correction);
        const exception=await submitUnscheduledWork(runtime,{
          sessionId:employeeSession,locationId,employeeLocationId,
          startsAt:week.log_end,endsAt:week.shift_end,breaks:[],
          reason:"Synthetic extra work",idempotencyKey:randomUUID()
        });
        await setEffectiveRate(runtime,{
          sessionId:ownerSession,locationId,employeeLocationId,hourlyRate:"18.00",
          currency:"USD",effectiveFrom:week.rate_start,effectiveUntil:null,
          calculationPolicyId:randomUUID(),idempotencyKey:randomUUID()
        });
        await setPayday(runtime,{
          sessionId:ownerSession,locationId,employeeLocationId,
          periodStart:week.local_date,periodEnd:week.period_end,payDate:week.pay_date,
          workweekPolicyId:null,scheduleLabel:"Weekly",idempotencyKey:randomUUID()
        });
        const snapshot=()=>migrator.query<{snapshot:unknown}>(
          `SELECT jsonb_build_object(
            'log',(SELECT to_jsonb(item) FROM bm.time_logs AS item WHERE item.tenant_id=$1 AND item.id=$2),
            'log_revisions',(SELECT jsonb_agg(to_jsonb(item) ORDER BY item.version) FROM bm.time_log_revisions AS item WHERE item.tenant_id=$1 AND item.time_log_id=$2),
            'breaks',(SELECT jsonb_agg(to_jsonb(item) ORDER BY item.time_log_revision_id,item.ordinal) FROM bm.time_log_breaks AS item WHERE item.tenant_id=$1),
            'exception',(SELECT to_jsonb(item) FROM bm.unscheduled_work AS item WHERE item.tenant_id=$1 AND item.id=$3),
            'rates',(SELECT jsonb_agg(to_jsonb(item)) FROM bm.employee_location_rates AS item WHERE item.tenant_id=$1),
            'paydays',(SELECT jsonb_agg(to_jsonb(item)) FROM bm.employee_location_paydays AS item WHERE item.tenant_id=$1),
            'commands',(SELECT jsonb_agg(to_jsonb(item) ORDER BY item.idempotency_key) FROM bm.idempotency_records AS item WHERE item.tenant_id=$1),
            'audit',(SELECT count(*) FROM bm.audit_events WHERE tenant_id=$1),
            'outbox',(SELECT count(*) FROM bm.outbox_events WHERE tenant_id=$1)) AS snapshot`,
          [tenantId,log.id,exception.id]
        );
        const bridgeSnapshot=async()=> priorCount===39 ? (await migrator.query(`SELECT
          (SELECT jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text) FROM bm.timekeeping_list_fences t) AS fences,
          (SELECT jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text) FROM bm.timekeeping_cursor_secret t) AS secret`)).rows : null;
        const beforeBridge=await bridgeSnapshot();
        const before=await snapshot();
        const beforePay=await getOwnPay(runtime,{sessionId:employeeSession,limit:10});
        const expectedPayAfter042={
          ...beforePay,
          items: beforePay.items.map((item) => ({
            ...(item as Record<string, unknown>),
            monetary_rounding_policy_id: "half_away_from_zero_v1"
          }))
        };
        await migrator.query("BEGIN");
        try {
          await expect(migrator.query(
            `${readFileSync(resolve(directory,allMigrations[priorCount] ?? ""),"utf8")}\nSELECT 1/0;`
          )).rejects.toMatchObject({code:"22012"});
        } finally { await migrator.query("ROLLBACK"); }
        const failedApply=await migrator.query<{
          fence_table: string | null; applied_count: string;
        }>(`SELECT to_regclass('bm.timekeeping_list_fences')::text AS fence_table,
                  (SELECT count(*)::text FROM bm_migrations.applied) AS applied_count`);
        expect(failedApply.rows[0]).toEqual({fence_table:priorCount===38 ? null : "bm.timekeeping_list_fences",applied_count:String(priorCount)});
        expect((await migrator.query("SELECT to_regprocedure('bm.lock_time_log_subject_coverage(uuid,uuid,uuid,timestamptz,timestamptz,text,uuid)')::text AS helper")).rows[0]?.helper).toBeNull();
        expect(await bridgeSnapshot()).toEqual(beforeBridge);
        expect((await snapshot()).rows).toEqual(before.rows);
        const upgrade=run("migrate.mjs",url);
        expect(upgrade.status,upgrade.stderr).toBe(0);
        expect(upgrade.stdout).toContain("applied "+allMigrations[priorCount]);
        const after=await snapshot();
        expect(after.rows).toEqual(before.rows);
        expect(await bridgeSnapshot()).toEqual(beforeBridge);
        expect(await getOwnPay(runtime,{sessionId:employeeSession,limit:10})).toEqual(expectedPayAfter042);
        expect(await createTimeLog(runtime,creation)).toEqual(log);
        expect(await correctTimeLog(runtime,correction)).toEqual(stored);
        const security=await migrator.query(`SELECT pg_get_userbyid(p.proowner) AS owner,
          p.prosecdef,p.proconfig,has_function_privilege('bm_app',p.oid,'EXECUTE') AS app,
          has_function_privilege('bm_worker',p.oid,'EXECUTE') AS worker,
          EXISTS(SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE') AS public
          FROM pg_proc p WHERE p.oid='bm.lock_time_log_subject_coverage(uuid,uuid,uuid,timestamptz,timestamptz,text,uuid)'::regprocedure`);
        expect(security.rows).toEqual([{owner:"bm_queue_executor",prosecdef:true,
          proconfig:["search_path=pg_catalog"],app:false,worker:false,public:false}]);
        const replay=run("migrate.mjs",url);
        expect(replay.status,replay.stderr).toBe(0);
        expect(replay.stdout).toContain("unchanged 039_bm015_application_foundation_bridge.sql");
        expect(replay.stdout).toContain("unchanged 040_bm015_manager_time_log_creation.sql");
        expect(replay.stdout).toContain("unchanged 041_bm015_employee_location_creation.sql");
        const initialized=await migrator.query<{count:string}>(
          "SELECT count(*)::text AS count FROM bm.timekeeping_list_fences WHERE tenant_id=$1",
          [tenantId]
        );
        expect(Number(initialized.rows[0]?.count)).toBeGreaterThanOrEqual(6);
        expect(ownerMembershipId).toBeTruthy();
      } catch (error) { bodyError=error; }
      const cleanup=await Promise.allSettled([runtime.end(),migrator.end()]);
      const cleanupErrors=cleanup.flatMap((result)=>result.status==="rejected" ? [result.reason] : []);
      if (bodyError!==undefined || cleanupErrors.length>0) {
        throw new AggregateError([...(bodyError===undefined ? [] : [bodyError]),...cleanupErrors],
          "Populated 038 upgrade proof failed.");
      }
    });
  });
  it("preserves migrations 001-037 byte-for-byte from the approved BM-015 base", () => {
    for (const name of allMigrations.slice(0, allMigrations.indexOf(bm015TimekeepingMigrations[0] ?? ""))) {
      const blob = spawnSync("git", [
        "show",
        `493fff8720849bf3245ca4b00bde78d89f07ff8e:packages/database/migrations/${name}`
      ], { cwd: root });
      expect(blob.status, blob.stderr.toString()).toBe(0);
      expect(readFileSync(resolve(directory, name))).toEqual(blob.stdout);
    }
  });
  it("recognizes the authorized Operations payout slice through migration 038", () => {
    expect(readdirSync(directory).filter((name) => /^03[2-8]_.*\.sql$/u.test(name)))
      .toEqual([
        "032_mg04_operations_safe_drops.sql",
        "033_mg04_business_day_concurrency.sql",
        "034_mg04_operations_payouts.sql",
        "035_bm013_foundation_followup.sql",
        "036_bm014_payout_revisions.sql",
        "037_bm014_cancellation_reason_visibility.sql",
        "038_bm015_timekeeping_foundation.sql"
      ]);
  });
  it("preserves migrations 001-032 byte-for-byte from the approved MG-04 base SHA", () => {
    for (const name of allMigrations.slice(0, allMigrations.indexOf(mg04ConcurrencyMigrations[0] ?? ""))) {
      const blob = spawnSync("git", ["show", `4f3ef8aa581c350755782929d55e2cdf2fa85288:packages/database/migrations/${name}`], { cwd: root });
      expect(blob.status, blob.stderr.toString()).toBe(0);
      expect(readFileSync(resolve(directory, name))).toEqual(blob.stdout);
    }
  });
  it("preserves migrations 001-033 byte-for-byte from the approved payout base SHA", () => {
    for (const name of allMigrations.slice(0, allMigrations.indexOf(mg04PayoutMigrations[0] ?? ""))) {
      const blob = spawnSync("git", ["show", `d5b024b7538fa144db244087f3a51dfc07cd6aa2:packages/database/migrations/${name}`], { cwd: root });
      expect(blob.status, blob.stderr.toString()).toBe(0);
      expect(readFileSync(resolve(directory, name))).toEqual(blob.stdout);
    }
  });
  it("preserves migrations 001-031 byte-for-byte from the pre-Operations base SHA", () => {
    for (const name of allMigrations.slice(0, allMigrations.indexOf(mg04OperationsMigrations[0] ?? ""))) {
      const blob = spawnSync("git", ["show", `a3bbd4680fe9e4d8cbaeecfebb4d569bffd45c07:packages/database/migrations/${name}`], { cwd: root });
      expect(blob.status, blob.stderr.toString()).toBe(0);
      expect(readFileSync(resolve(directory, name))).toEqual(blob.stdout);
    }
  });
  it("preserves migrations 001-030 byte-for-byte from the approved BM-011 base SHA", () => {
    for (const name of [
      ...existingMigrations, ...foundationEvidenceMigrations,
      ...scheduleFoundationMigrations, ...bm009BridgeMigrations, ...bm009ReadReplayMigrations,
      ...bm010LiveAccessMigrations
    ]) {
      const blob = spawnSync("git", ["show", `172cbd5a565472d584bd3e49129f923fbb190567:packages/database/migrations/${name}`], { cwd: root });
      expect(blob.status, blob.stderr.toString()).toBe(0);
      expect(readFileSync(resolve(directory, name))).toEqual(blob.stdout);
    }
  });
  it("preserves migrations 001-029 byte-for-byte from the approved BM-010 base SHA", () => {
    for (const name of [
      ...existingMigrations, ...foundationEvidenceMigrations,
      ...scheduleFoundationMigrations, ...bm009BridgeMigrations, ...bm009ReadReplayMigrations
    ]) {
      const blob = spawnSync("git", ["show", `17ab13580a06eb0c79b42ca0d946fbbeb6346dcb:packages/database/migrations/${name}`], { cwd: root });
      expect(blob.status, blob.stderr.toString()).toBe(0);
      expect(readFileSync(resolve(directory, name))).toEqual(blob.stdout);
    }
  });
  it("preserves migrations 001-028 byte-for-byte from the approved starting SHA", () => {
    for (const name of [
      ...existingMigrations, ...foundationEvidenceMigrations,
      ...scheduleFoundationMigrations, ...bm009BridgeMigrations
    ]) {
      const blob = spawnSync("git", ["show", `97d04fd7beeaa8b3e51e61ed19fdadd34b29254b:packages/database/migrations/${name}`], { cwd: root });
      expect(blob.status, blob.stderr.toString()).toBe(0);
      expect(readFileSync(resolve(directory, name))).toEqual(blob.stdout);
    }
  });
  it("preserves every migration's canonical content from the approved starting SHA", () => {
    for (const name of approvedBaseline) {
      const blob = spawnSync("git", ["show", `25e6f2964a9aeec633fe522783d90e67734bc662:packages/database/migrations/${name}`], { cwd: root });
      expect(blob.status, blob.stderr.toString()).toBe(0);
      expect(canonicalMigrationBytes(readFileSync(resolve(directory, name)))).toEqual(canonicalMigrationBytes(blob.stdout));
    }
  });
  it("preserves migrations 001-007 byte-for-byte from the authorized BM-007 starting SHA", () => {
    for (const name of protectedBm007Baseline) {
      const blob = spawnSync("git", ["show", `9938624dd086fb06c6a151957802004554d211a2:packages/database/migrations/${name}`], { cwd: root });
      expect(blob.status, blob.stderr.toString()).toBe(0);
      expect(readFileSync(resolve(directory, name))).toEqual(blob.stdout);
    }
  });
  it("preserves migrations 008-010 byte-for-byte from the R2 remediation starting SHA", () => {
    for (const name of r2DatabaseRemediation) {
      const blob = spawnSync("git", ["show", `37d5f354e1f6ed3e0e29e34a8ba6833cde61fcd9:packages/database/migrations/${name}`], { cwd: root });
      expect(blob.status, blob.stderr.toString()).toBe(0);
      expect(readFileSync(resolve(directory, name))).toEqual(blob.stdout);
    }
  });
  it("preserves migrations 001-011 byte-for-byte from the authorized MG-02 base SHA", () => {
    for (const name of mg02BaseMigrations) {
      const blob = spawnSync("git", ["show", `2844c5fae981d935c8c69f03ece670a8938325fc:packages/database/migrations/${name}`], { cwd: root });
      expect(blob.status, blob.stderr.toString()).toBe(0);
      expect(readFileSync(resolve(directory, name))).toEqual(blob.stdout);
    }
  });
  it("preserves migrations 012-016 byte-for-byte from the authorized R3 starting SHA", () => {
    for (const name of protectedMg02Baseline) {
      const blob = spawnSync("git", ["show", `f0aebd7f58f9eef6d78b939aa6a64e99bfa03b54:packages/database/migrations/${name}`], { cwd: root });
      expect(blob.status, blob.stderr.toString()).toBe(0);
      expect(readFileSync(resolve(directory, name))).toEqual(blob.stdout);
    }
  });
  it("preserves migrations 001-017 byte-for-byte from the authorized R4 starting SHA", () => {
    for (const name of approvedThrough017) {
      const blob = spawnSync("git", ["show", `c27c00522107adf96a4f41dce00f2ad332a3c99a:packages/database/migrations/${name}`], { cwd: root });
      expect(blob.status, blob.stderr.toString()).toBe(0);
      expect(readFileSync(resolve(directory, name))).toEqual(blob.stdout);
    }
  });
  it("preserves migrations 001-018 byte-for-byte from the BM-008 Foundation base SHA", () => {
    for (const name of existingMigrations) {
      const blob = spawnSync("git", ["show", `99f0c8fb866821faca339244e337680436684932:packages/database/migrations/${name}`], { cwd: root });
      expect(blob.status, blob.stderr.toString()).toBe(0);
      expect(readFileSync(resolve(directory, name))).toEqual(blob.stdout);
    }
  });
  it("preserves migrations 001-021 byte-for-byte from the Foundation QA remediation starting SHA", () => {
    for (const name of [...existingMigrations, ...foundationEvidenceMigrations.slice(0, 3)]) {
      const blob = spawnSync("git", ["show", `f1d0f63e7a54df29cd6d891cafac8520f2740237:packages/database/migrations/${name}`], { cwd: root });
      expect(blob.status, blob.stderr.toString()).toBe(0);
      expect(readFileSync(resolve(directory, name))).toEqual(blob.stdout);
    }
  });
  it("preserves migrations 001-022 byte-for-byte from the BMF-QA-003 starting SHA", () => {
    for (const name of [...existingMigrations, ...foundationEvidenceMigrations.slice(0, 4)]) {
      const blob = spawnSync("git", ["show", `2d8ce260d9a415271a9ca9620f151175b40bed1c:packages/database/migrations/${name}`], { cwd: root });
      expect(blob.status, blob.stderr.toString()).toBe(0);
      expect(readFileSync(resolve(directory, name))).toEqual(blob.stdout);
    }
  });
  it("preserves migrations 001-023 byte-for-byte from the R3 final-blocker starting SHA", () => {
    for (const name of [...existingMigrations, ...foundationEvidenceMigrations.slice(0, 5)]) {
      const blob = spawnSync("git", ["show", `9589abb86bd675c8b3833fd5596a11fa457554b3:packages/database/migrations/${name}`], { cwd: root });
      expect(blob.status, blob.stderr.toString()).toBe(0);
      expect(readFileSync(resolve(directory, name))).toEqual(blob.stdout);
    }
  });
  it("preserves migrations 001-024 byte-for-byte from the upload-context base SHA", () => {
    for (const name of [...existingMigrations, ...foundationEvidenceMigrations.slice(0, 6)]) {
      const blob = spawnSync("git", ["show", `433f4fc462a7dd9c0ce8ddcdde6f36d0606492da:packages/database/migrations/${name}`], { cwd: root });
      expect(blob.status, blob.stderr.toString()).toBe(0);
      expect(readFileSync(resolve(directory, name))).toEqual(blob.stdout);
    }
  });
  it("preserves migrations 001-025 byte-for-byte from the remediation starting SHA", () => {
    for (const name of [...existingMigrations, ...foundationEvidenceMigrations.slice(0, 7)]) {
      const blob = spawnSync("git", ["show", `2d28bb2d38bdd49d7beb3728373d130a245a86b5:packages/database/migrations/${name}`], { cwd: root });
      expect(blob.status, blob.stderr.toString()).toBe(0);
      expect(readFileSync(resolve(directory, name))).toEqual(blob.stdout);
    }
  });
  it("preserves migrations 001-026 byte-for-byte from the MG-03 starting SHA", () => {
    for (const name of [...existingMigrations, ...foundationEvidenceMigrations]) {
      const blob = spawnSync("git", ["show", `abf216ee1b5918c3554ae291922f7bf649e20ebc:packages/database/migrations/${name}`], { cwd: root });
      expect(blob.status, blob.stderr.toString()).toBe(0);
      expect(readFileSync(resolve(directory, name))).toEqual(blob.stdout);
    }
  });
  it("preserves migrations 001-027 byte-for-byte from the BM-009 bridge starting SHA", () => {
    for (const name of [...existingMigrations, ...foundationEvidenceMigrations, ...scheduleFoundationMigrations]) {
      const blob = spawnSync("git", ["show", `191fea20fd83814b56d9e6d312d66653c3aafe2f:packages/database/migrations/${name}`], { cwd: root });
      expect(blob.status, blob.stderr.toString()).toBe(0);
      expect(readFileSync(resolve(directory, name))).toEqual(blob.stdout);
    }
  });
  it("preserves migrations 001-059 byte-for-byte from the P1-GAP-01 R1 starting SHA", () => {
    for (const name of migrationsThrough059) {
      const blob = spawnSync("git", ["show", `d392300201a4d684bcc2d5169df5834fb52b2cbf:packages/database/migrations/${name}`], { cwd: root });
      expect(blob.status, blob.stderr.toString()).toBe(0);
      expect(readFileSync(resolve(directory, name))).toEqual(blob.stdout);
    }
  });
  it.each(["LF", "CRLF"])("replays legitimate %s history from an autocrlf clean checkout and rejects real drift", (ending) => disposable(async (url) => {
    mkdirSync(resolve(root, ".local"), { recursive: true });
    const temporary = mkdtempSync(resolve(root, ".local/bm005-r2-checkout-"));
    const seed = resolve(temporary, "seed"), checkout = resolve(temporary, "checkout");
    const git = (cwd: string, args: string[]) => {
      const result = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 15_000 });
      expect(result.status, result.stderr).toBe(0);
      return result.stdout;
    };
    const pool = createDatabasePool(url);
    try {
      // A real, freshly cloned Git checkout; only migration tooling is copied.
      // Reuse the installed dependency directory; this is not an install test.
      for (const file of [".gitattributes", "packages/database/scripts/migrate.mjs",
        "packages/database/scripts/migration-checksum.mjs", ...allMigrations.map((name) => `packages/database/migrations/${name}`)]) {
        const target = resolve(seed, file);
        mkdirSync(resolve(target, ".."), { recursive: true });
        writeFileSync(target, readFileSync(resolve(root, file)));
      }
      const future = "packages/database/migrations/future/999_policy_probe.sql";
      mkdirSync(resolve(seed, "packages/database/migrations/future"));
      writeFileSync(resolve(seed, future), "-- synthetic future migration policy probe\nSELECT 1;\n");
      git(seed, ["init", "--quiet"]);
      git(seed, ["-c", "core.autocrlf=false", "add", "."]);
      git(seed, ["-c", "user.name=BM local test", "-c", "user.email=bm-test@example.invalid", "commit", "--quiet", "-m", "Synthetic checkout fixture"]);
      git(temporary, ["clone", "--quiet", "--no-local", "-c", "core.autocrlf=true", seed, checkout]);
      symlinkSync(resolve(root, "packages/database/node_modules"), resolve(checkout, "packages/database/node_modules"), "junction");
      expect(git(checkout, ["config", "--get", "core.autocrlf"]).trim()).toBe("true");
      for (const file of [...allMigrations.map((name) => `packages/database/migrations/${name}`), future,
        "packages/database/migrations/005_future.sql"]) {
        expect(git(checkout, ["check-attr", "text", "eol", "--", file])).toContain(`${file}: text: set`);
        expect(git(checkout, ["check-attr", "eol", "--", file])).toContain(`${file}: eol: lf`);
        if (existsSync(resolve(checkout, file))) expect(readFileSync(resolve(checkout, file)).includes(Buffer.from("\r\n"))).toBe(false);
      }
      // Create genuine pre-R2 history, using the previous raw hashing rule.
      await pool.query("CREATE SCHEMA bm_migrations");
      await pool.query("CREATE TABLE bm_migrations.applied (name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz DEFAULT now())");
      for (const name of allMigrations) {
        const lf = readFileSync(resolve(checkout, "packages/database/migrations", name), "utf8");
        const sql = ending === "CRLF" ? lf.replaceAll("\n", "\r\n") : lf;
        await pool.query(sql);
        await pool.query("INSERT INTO bm_migrations.applied (name, checksum) VALUES ($1, $2)",
          [name, createHash("sha256").update(sql).digest("hex")]);
      }
      const history = async () => (await pool.query("SELECT * FROM bm_migrations.applied ORDER BY name")).rows;
      const before = await history();
      const replay = run("migrate.mjs", url, checkout);
      expect(replay.status, replay.stderr).toBe(0);
      for (const name of allMigrations) expect(replay.stdout).toContain(`unchanged ${name}`);
      if (ending === "CRLF") expect(replay.stdout).toContain("legacy CRLF checksum; history preserved");
      expect(await history()).toEqual(before);
      // Tooling must also work on CRLF files outside Git's checkout policy.
      for (const name of allMigrations) {
        const path = resolve(checkout, "packages/database/migrations", name);
        writeFileSync(path, readFileSync(path, "utf8").replaceAll("\n", "\r\n"));
      }
      const converted = run("migrate.mjs", url, checkout);
      expect(converted.status, converted.stderr).toBe(0);
      expect(await history()).toEqual(before);
      const changed = resolve(checkout, "packages/database/migrations", originals[0]);
      writeFileSync(changed, readFileSync(changed, "utf8").replace("NOLOGIN", "LOGIN"));
      const rejected = run("migrate.mjs", url, checkout);
      expect(rejected.status).not.toBe(0);
      expect(rejected.stderr).toContain("Applied migration 001_foundation_identity.sql has changed.");
      expect(await history()).toEqual(before);
    } finally {
      await pool.end();
      // mkdtemp under this workspace is the only filesystem cleanup target.
      if (!temporary.startsWith(resolve(root, ".local/bm005-r2-checkout-"))) throw new Error("Unsafe checkout cleanup target");
      rmSync(temporary, { recursive: true, force: true });
    }
  }), 45_000);
});
