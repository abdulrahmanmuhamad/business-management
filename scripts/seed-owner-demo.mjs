import crypto, { createHash, randomUUID } from "node:crypto";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { applyDemoEnvironment, assertDemoBoundary, assertGovernedDemoTestBoundary,
  demoCanonicalIdentityDigest, demoCanonicalIdentityVersion, demoEvidenceRoot, demoManifest,
  demoManifestVersion, demoMigrationChecksum, governedDemoTestActive } from "./demo-boundary.mjs";

if (governedDemoTestActive()) await assertGovernedDemoTestBoundary();
else { applyDemoEnvironment(); await assertDemoBoundary(); }
let deterministicUuidIndex = 0;
crypto.randomUUID = () => {
  const hex = createHash("sha256").update(`bm-owner-demo:${deterministicUuidIndex++}`).digest("hex");
  const variant = ((Number.parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};
syncBuiltinESMExports();
const require = createRequire(new URL("../packages/database/package.json", import.meta.url));
const pg = require("pg");
const database = await import("../packages/database/dist/index.js");

const ids = {
  harborTenant: "00000000-0000-4000-8000-000000001000",
  harborEntity: "00000000-0000-4000-8000-000000001001",
  maple: "00000000-0000-4000-8000-000000001101",
  lantern: "00000000-0000-4000-8000-000000001102",
  juniperTenant: "00000000-0000-4000-8000-000000002000",
  juniperEntity: "00000000-0000-4000-8000-000000002001",
  juniper: "00000000-0000-4000-8000-000000002101",
  owner: "00000000-0000-4000-8000-000000003001",
  partner: "00000000-0000-4000-8000-000000003002",
  manager: "00000000-0000-4000-8000-000000003003",
  employee: "00000000-0000-4000-8000-000000003004",
  welcome: "00000000-0000-4000-8000-000000003005",
  adminNone: "00000000-0000-4000-8000-000000003006",
  adminRead: "00000000-0000-4000-8000-000000003007",
  adminFull: "00000000-0000-4000-8000-000000003008",
  juniperOwner: "00000000-0000-4000-8000-000000003009",
  pncMachine: "00000000-0000-4000-8000-000000004001",
  evidence: "00000000-0000-4000-8000-000000005001",
  readGrant: "00000000-0000-4000-8000-000000006001",
  fullGrant: "00000000-0000-4000-8000-000000006002",
  managerPayrollGrant: "00000000-0000-4000-8000-000000007001",
  partnerMapleOperationsGrant: "00000000-0000-4000-8000-000000007101",
  partnerMapleSchedulesGrant: "00000000-0000-4000-8000-000000007102",
  partnerLanternOperationsGrant: "00000000-0000-4000-8000-000000007103",
  partnerLanternSchedulesGrant: "00000000-0000-4000-8000-000000007104"
};

const canonicalIds = {
  schedule: "559f563b-0a3f-418d-b506-93c35bb9e49a",
  shift: "2a546f84-1ccc-4dec-82e8-f3f578709de2",
  coverage: {
    "Owner Demo current coverage": "f2b3b4e8-f10d-438d-879b-a6680646f513",
    "Owner Demo revocation example": "f0ef82d8-e5b2-4945-8c7d-1b2b9ccc3211"
  },
  permissions: {
    "00000000-0000-4000-8000-000000003001:*:advances:role_template": "91fb4ec3-7422-401a-930a-7e8ca9d1daf8",
    "00000000-0000-4000-8000-000000003001:*:operations:role_template": "ab192fa4-5508-496a-8051-a54a4a0a42b0",
    "00000000-0000-4000-8000-000000003001:*:retention:role_template": "191beb49-c443-4614-9934-5f6aa926e702",
    "00000000-0000-4000-8000-000000003001:*:schedules:role_template": "5787ab01-09ef-4f41-bb0f-115a266457e0",
    "00000000-0000-4000-8000-000000003009:*:advances:role_template": "0dbceb94-f62c-4bf7-9387-25cc667e9127",
    "00000000-0000-4000-8000-000000003009:*:operations:role_template": "e684df1f-f799-4843-8782-344933de69d0",
    "00000000-0000-4000-8000-000000003009:*:retention:role_template": "4895928c-2d54-4ec0-b492-e2d9102aee1f",
    "00000000-0000-4000-8000-000000003009:*:schedules:role_template": "d731ab24-575b-47b7-ba76-18a5aeca7ee9"
  },
  vendors: {
    "Atlantic Paper Co.": "0a446d2b-6d1c-4209-a90c-37cee5064a57",
    "Beacon Ice Supply": "0d9b0649-6fea-434b-9607-6ab6fe5975fe",
    "Cedar Coffee Roasters": "d0fe3b69-f173-404c-a31a-958727bca549",
    "Dockside Cleaning": "c35436c4-c91f-424a-8880-c8a1cb342115",
    "Evergreen Uniforms": "dd65e960-90b0-4e86-91a1-2586bbca489f",
    "First Light Foods": "ef09d166-580f-4733-9be5-9c51f42a5448",
    "Granite Maintenance": "932d360c-6f83-4e79-8740-1adbe5ba55b5",
    "Harbor Office Supply": "3b14fc78-3a22-430f-822a-5f63776a8ad7",
    "Island Beverage Co.": "547cca73-1a03-43c4-a305-4b80d8fa9e55",
    "Juniper Produce": "c5c7b292-0e60-46c0-9f79-cbfd79917d98",
    "Keystone Waste Service": "1eef62af-c8a7-4dea-8d7d-62149572de26",
    "Lighthouse Bakery": "29587ab2-c787-4d5b-8d52-27166d65d179"
  },
  operations: {
    "demo-safe-drop-1": ["a7abd168-5bb9-457a-93b4-83476a86b243", "4f050d9d-7eb5-44d4-8d5b-7f7229aa5916"],
    "demo-safe-drop-2": ["4ff5e5cb-249d-4636-9f44-5e58672715c1", "3fbfb455-c4f5-4ebb-ba98-2f0575157b1f"],
    "demo-safe-drop-3": ["a93d1826-fb2b-46f0-b78d-eb5fd0ac7899", "423ac44b-c635-4440-812f-9a60fa78f810"],
    "demo-safe-drop-4": ["ccb2544d-e9f7-43bb-aa32-6e5079960d49", "aace3ada-2918-4e82-83f9-1527db445921"],
    "demo-payout-vendor-1": ["06ecefb1-a665-412a-a966-b85cc59f2470", "b7039245-e258-4664-85e6-ab978b5a5b5c"],
    "demo-payout-vendor-2": ["d3bf9cba-c230-4dfa-a019-74a842bcf223", "c8f62347-e526-4910-96ec-6bd8c92b6977"],
    "demo-payout-vendor-3": ["5acb82a0-41bf-42ef-a262-c3da892a5295", "2af9ab9f-98f0-4fa1-a6c5-a0c8be344c9c"],
    "demo-payout-vendor-4": ["b04d1af5-c9d0-4c0a-ab2c-a6666c558c2f", "a8c7a3aa-f202-4f3f-a88b-02b0374f3b35"],
    "demo-payout-vendor-5": ["2a166135-eb3d-454e-a167-ee9958d43a0f", "f4e6cd6c-17b6-4666-93b2-f1129433e99b"],
    "demo-payout-vendor-6": ["a9ea5ed6-06e0-4e25-a916-bd0c4be86fa5", "b40d5b07-fdd0-43d9-b7ef-cd7943c04ab3"],
    "demo-payout-vendor-7": ["19ca3406-2d8e-42ed-b396-50719a6375fa", "f188b8bf-56f8-4aa6-8cd9-e81f9d372a15"],
    "demo-payout-vendor-8": ["a9c15b56-6df3-4789-8e28-e7b74d7647b4", "da1cce0a-acdb-42b2-b266-b1a1e1e47524"],
    "demo-payout-vendor-9": ["a2ed88c0-8706-4234-9214-bfd958498952", "6cf4bd51-2225-42cd-b4f5-bff0b6a10567"],
    "demo-payout-vendor-10": ["9803a5a3-e0e1-487c-a6f6-f9e41cd02642", "524fbddf-db50-4674-b286-bd27f22777ea"],
    "demo-payout-owner-expense": ["d66b3b0e-3740-4cd4-ba38-b37d6334d269", "d7bb6719-c818-4d16-b80c-244e35b12080"],
    "demo-payout-payroll-owner": ["4857c326-c8c1-4829-a00d-28f675b58701", "f5178bfc-1291-4c87-92aa-7d47280a8bfc"],
    "demo-payout-payroll-employee": ["57be2e67-b66c-469b-9975-69c36dcb83ef", "d67dbe06-6f92-45e0-b2be-f269558f2ec9"]
  }
};

function stableUuid(key) {
  const hex = createHash("sha256").update(`bm-owner-demo-stable:${key}`).digest("hex");
  const variant = ((Number.parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

const quoted = (value) => `"${String(value).replaceAll('"', '""')}"`;

async function canonicalizeFixtureIdentities() {
  const client = await migrator.connect();
  try {
    await client.query("BEGIN");
    const constraints = await client.query(`SELECT ns.nspname AS schema_name,rel.relname AS table_name,con.conname
      FROM pg_constraint con JOIN pg_class rel ON rel.oid=con.conrelid JOIN pg_namespace ns ON ns.oid=rel.relnamespace
      WHERE con.contype='f' AND NOT con.condeferrable AND ns.nspname IN ('bm','bm_auth') ORDER BY 1,2,3`);
    const tables = await client.query(`SELECT schemaname AS schema_name,tablename AS table_name FROM pg_tables
      WHERE schemaname IN ('bm','bm_auth') ORDER BY 1,2`);
    const forcedRls = await client.query(`SELECT ns.nspname AS schema_name,rel.relname AS table_name FROM pg_class rel
      JOIN pg_namespace ns ON ns.oid=rel.relnamespace WHERE rel.relforcerowsecurity AND ns.nspname IN ('bm','bm_auth')`);
    for (const row of constraints.rows) await client.query(`ALTER TABLE ${quoted(row.schema_name)}.${quoted(row.table_name)} ALTER CONSTRAINT ${quoted(row.conname)} DEFERRABLE INITIALLY DEFERRED`);
    for (const row of forcedRls.rows) await client.query(`ALTER TABLE ${quoted(row.schema_name)}.${quoted(row.table_name)} NO FORCE ROW LEVEL SECURITY`);
    for (const row of tables.rows) await client.query(`ALTER TABLE ${quoted(row.schema_name)}.${quoted(row.table_name)} DISABLE TRIGGER USER`);
    await client.query("SET CONSTRAINTS ALL DEFERRED");

    const mappings = [];
    const add = (from, to, label) => {
      if (typeof from !== "string" || from.length === 0) throw new Error(`Missing generated Owner Demo identity for ${label}.`);
      if (from !== to) mappings.push({ from, to, label });
    };
    const permissionRows = await client.query(`SELECT permission.id::text,membership.user_id::text,
      COALESCE(permission.location_id::text,'*') AS location_id,permission.feature,permission.grant_source
      FROM bm.permission_grants permission JOIN bm.tenant_memberships membership
        ON membership.tenant_id=permission.tenant_id AND membership.id=permission.membership_id`);
    const permissionByKey = new Map(permissionRows.rows.map((row) =>
      [`${row.user_id}:${row.location_id}:${row.feature}:${row.grant_source}`, row.id]));
    for (const [key, target] of Object.entries(canonicalIds.permissions)) add(permissionByKey.get(key), target, `permission ${key}`);
    const schedule = await client.query("SELECT id::text,configuration_snapshot_id::text FROM bm.schedule_versions WHERE label LIKE 'Owner Demo week of %'");
    if (schedule.rowCount !== 1) throw new Error("Expected one canonical Owner Demo schedule.");
    add(schedule.rows[0].id, canonicalIds.schedule, "schedule");
    add(schedule.rows[0].configuration_snapshot_id, stableUuid("schedule-configuration"), "schedule configuration");
    const shift = await client.query("SELECT id::text FROM bm.shift_assignments");
    if (shift.rowCount !== 1) throw new Error("Expected one canonical Owner Demo shift.");
    add(shift.rows[0].id, canonicalIds.shift, "shift");
    const coverage = await client.query("SELECT id::text,reason FROM bm.temporary_coverage_grants");
    for (const [reason, target] of Object.entries(canonicalIds.coverage)) {
      add(coverage.rows.find((row) => row.reason === reason)?.id, target, `coverage ${reason}`);
    }
    const vendors = await client.query("SELECT id::text,name FROM bm.permanent_vendors");
    for (const [name, target] of Object.entries(canonicalIds.vendors)) {
      add(vendors.rows.find((row) => row.name === name)?.id, target, `vendor ${name}`);
    }
    const operations = await client.query(`SELECT command.idempotency_key,
      COALESCE(command.response->>'recordId',command.response->>'id') AS record_id,
      record.current_revision_id::text AS revision_id,record.economic_event_id::text AS economic_event_id,
      revision.command_id::text AS command_id
      FROM bm.idempotency_records command JOIN bm.operation_records record
        ON record.tenant_id=command.tenant_id AND record.id=COALESCE(command.response->>'recordId',command.response->>'id')::uuid
      JOIN bm.operation_record_revisions revision ON revision.tenant_id=record.tenant_id AND revision.id=record.current_revision_id
      WHERE command.operation IN ('operations.safe_drop.create','operations.payout.create')`);
    for (const [key, [recordTarget, revisionTarget]] of Object.entries(canonicalIds.operations)) {
      const row = operations.rows.find((item) => item.idempotency_key === key);
      add(row?.record_id, recordTarget, `operation ${key}`);
      add(row?.revision_id, revisionTarget, `operation revision ${key}`);
      add(row?.economic_event_id, stableUuid(`economic-event:${recordTarget}`), `economic event ${key}`);
      add(row?.command_id, stableUuid(`operation-command:${recordTarget}:1`), `operation command ${key}`);
    }

    const columns = await client.query(`SELECT table_schema,table_name,column_name,data_type,udt_name
      FROM information_schema.columns WHERE table_schema IN ('bm','bm_auth')
        AND (udt_name='uuid' OR udt_name='_uuid' OR data_type IN ('json','jsonb')) ORDER BY 1,2,ordinal_position`);
    const applyMappings = async (items) => {
      for (const mapping of items) {
        for (const column of columns.rows) {
          const table = `${quoted(column.table_schema)}.${quoted(column.table_name)}`;
          const name = quoted(column.column_name);
          if (column.udt_name === "uuid") await client.query(`UPDATE ${table} SET ${name}=$2::uuid WHERE ${name}=$1::uuid`, [mapping.from, mapping.to]);
          else if (column.udt_name === "_uuid") await client.query(`UPDATE ${table} SET ${name}=array_replace(${name},$1::uuid,$2::uuid) WHERE ${name} @> ARRAY[$1::uuid]`, [mapping.from, mapping.to]);
          else await client.query(`UPDATE ${table} SET ${name}=replace(${name}::text,$1,$2)::${column.data_type} WHERE ${name}::text LIKE '%'||$1||'%'`, [mapping.from, mapping.to]);
        }
      }
    };
    await applyMappings(mappings);

    const secondaryMappings = [];
    const audits = await client.query(`SELECT id::text,row_number() OVER (ORDER BY tenant_id,action,record_type,record_id,record_version,
      COALESCE(location_id::text,''),COALESCE(actor_id::text,''))::text AS ordinal FROM bm.audit_events`);
    for (const row of audits.rows) secondaryMappings.push({ from: row.id, to: stableUuid(`audit:${row.ordinal}`), label: "audit" });
    const outboxRows = (await client.query(`SELECT id::text FROM bm.outbox_events ORDER BY tenant_id,aggregate_type,
      aggregate_id,aggregate_version,event_type,COALESCE(location_id::text,'')`)).rows;
    if (audits.rowCount !== 44 || outboxRows.length !== 31) throw new Error("Canonical audit/outbox identity surface is incomplete.");
    for (let index = 0; index < outboxRows.length; index += 1) {
      secondaryMappings.push({ from: outboxRows[index].id, to: stableUuid(`outbox:${index + 1}`), label: "outbox" });
    }
    await applyMappings(secondaryMappings.filter((item) => item.from !== item.to));

    await client.query("SET CONSTRAINTS ALL IMMEDIATE");
    for (const row of tables.rows) await client.query(`ALTER TABLE ${quoted(row.schema_name)}.${quoted(row.table_name)} ENABLE TRIGGER USER`);
    for (const row of forcedRls.rows) await client.query(`ALTER TABLE ${quoted(row.schema_name)}.${quoted(row.table_name)} FORCE ROW LEVEL SECURITY`);
    for (const row of constraints.rows) await client.query(`ALTER TABLE ${quoted(row.schema_name)}.${quoted(row.table_name)} ALTER CONSTRAINT ${quoted(row.conname)} NOT DEFERRABLE`);
    await client.query("COMMIT");
  } catch (error) { await client.query("ROLLBACK"); throw error; }
  finally { client.release(); }
}

const migrator = new pg.Pool({ connectionString: process.env.MIGRATION_DATABASE_URL, max: 1 });
const pool = database.createDatabasePool(process.env.DATABASE_URL);
const anchor = new Date("2026-09-21T17:00:00.000Z");
const iso = (value) => value.toISOString();
const demoTimezone = "America/New_York";
function zoned(value) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
    timeZone: demoTimezone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit"
  }).formatToParts(value).filter((part) => part.type !== "literal").map((part) => [part.type, part.value]));
  const localDate = `${parts.year}-${parts.month}-${parts.day}`;
  const localDateTime = `${localDate}T${parts.hour}:${parts.minute}:${parts.second}`;
  const offsetSeconds = Math.round((Date.parse(`${localDateTime}Z`) - value.getTime()) / 1000);
  return { localDate, localDateTime, offsetSeconds };
}
const date = zoned(anchor).localDate;
const monday = new Date(`${date}T00:00:00Z`);
const day = monday.getUTCDay() || 7;
monday.setUTCDate(monday.getUTCDate() - day + 1);
const weekStart = monday.toISOString().slice(0, 10);
const sunday = new Date(monday); sunday.setUTCDate(sunday.getUTCDate() + 6);
const weekEnd = sunday.toISOString().slice(0, 10);

async function session(userId, tenantId) {
  const sessionId = randomUUID();
  const token = randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", "");
  await migrator.query(
    `INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
     VALUES ($1,$2,$3,statement_timestamp()+interval '2 hours','email_otp',statement_timestamp(),$4)`,
    [sessionId, userId, token, tenantId]
  );
  return sessionId;
}

try {
  const runtimeRole = governedDemoTestActive() ? "bm_test_runtime" : "bm_demo_runtime";
  await migrator.query(`GRANT USAGE ON SCHEMA bm_auth TO ${runtimeRole}`);
  await migrator.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA bm_auth TO ${runtimeRole}`);

  await database.createTenantFoundation(pool, {
    tenantId: ids.harborTenant, tenantName: "Harbor Lantern Retail LLC",
    legalEntityId: ids.harborEntity, legalEntityName: "Harbor Lantern Retail LLC",
    locationId: ids.maple, locationName: "Maple Harbor Fuel", locationType: "gas_station",
    timezone: demoTimezone, currency: "USD", currencyPrecision: 2,
    pncWindowCutoff: "22:00:00", businessDayCutoff: "00:00:00"
  });
  await database.withTenantTransaction(pool, ids.harborTenant, async (client) => {
    await client.query(
      `INSERT INTO bm.locations (tenant_id,id,legal_entity_id,name,location_type,timezone,currency,currency_precision,pnc_window_cutoff,business_day_cutoff)
       VALUES ($1,$2,$3,'Lantern Market','gas_station','America/New_York','USD',2,'22:00','00:00')`,
      [ids.harborTenant, ids.lantern, ids.harborEntity]
    );
    await client.query("INSERT INTO bm.tenant_settings (tenant_id,key,value) VALUES ($1,'demo.reset_anchor',$2::jsonb)",
      [ids.harborTenant, JSON.stringify({ instant: iso(anchor) })]);
    await client.query(
      `INSERT INTO bm.pnc_machines (tenant_id,id,location_id,label,external_reference,active_from)
       VALUES ($1,$2,$3,'Front Safe PNC','DEMO-PNC-01',$4::timestamptz)`,
      [ids.harborTenant, ids.pncMachine, ids.maple, iso(new Date(anchor.getTime() - 365 * 86400000))]
    );
  });
  await database.createTenantFoundation(pool, {
    tenantId: ids.juniperTenant, tenantName: "Juniper Table Group LLC",
    legalEntityId: ids.juniperEntity, legalEntityName: "Juniper Table Group LLC",
    locationId: ids.juniper, locationName: "Juniper Kitchen", locationType: "restaurant",
    timezone: demoTimezone, currency: "USD", currencyPrecision: 2,
    pncWindowCutoff: "22:00:00", businessDayCutoff: "00:00:00"
  });

  const identities = [
    [ids.owner, "owner@harbor-demo.invalid", "Olivia Harbor"],
    [ids.partner, "partner@harbor-demo.invalid", "Priya Lantern"],
    [ids.manager, "manager@harbor-demo.invalid", "Marcus Reed"],
    [ids.employee, "employee@harbor-demo.invalid", "Elena Park"],
    [ids.welcome, "welcome@harbor-demo.invalid", "Wendy Welcome"],
    [ids.adminNone, "admin-none@platform-demo.invalid", "Avery Admin"],
    [ids.adminRead, "admin-read@platform-demo.invalid", "Riley Read"],
    [ids.adminFull, "admin-full@platform-demo.invalid", "Finley Full"],
    [ids.juniperOwner, "owner@juniper-demo.invalid", "June Juniper"]
  ];
  for (const [id, email, name] of identities) {
    await database.provisionIdentity(migrator, { id, email, name, emailVerified: true });
  }
  await migrator.query("INSERT INTO bm_auth.platform_administrators (user_id) VALUES ($1),($2),($3)",
    [ids.adminNone, ids.adminRead, ids.adminFull]);

  const ownerMembership = await database.provisionTenantPrimaryOwner(pool, ids.harborTenant, ids.owner);
  const juniperMembership = await database.provisionTenantPrimaryOwner(pool, ids.juniperTenant, ids.juniperOwner);
  const partnerMembership = await database.addTenantMembership(pool, { tenantId: ids.harborTenant,
    actorUserId: ids.owner, subjectUserId: ids.partner, role: "partner", idempotencyKey: "demo-membership-partner" });
  const managerMembership = await database.addTenantMembership(pool, { tenantId: ids.harborTenant,
    actorUserId: ids.owner, subjectUserId: ids.manager, role: "manager", idempotencyKey: "demo-membership-manager" });
  const employeeMembership = await database.addTenantMembership(pool, { tenantId: ids.harborTenant,
    actorUserId: ids.owner, subjectUserId: ids.employee, role: "employee", idempotencyKey: "demo-membership-employee" });
  const managerAssignment = await database.assignLocation(pool, { tenantId: ids.harborTenant, actorUserId: ids.owner,
    membershipId: managerMembership, locationId: ids.maple, role: "manager", activeFrom: "2020-01-01",
    idempotencyKey: "demo-assignment-manager-maple" });
  const employeeAssignment = await database.assignLocation(pool, { tenantId: ids.harborTenant, actorUserId: ids.owner,
    membershipId: employeeMembership, locationId: ids.maple, role: "employee", activeFrom: "2020-01-01",
    idempotencyKey: "demo-assignment-employee-maple" });

  for (const [membershipId, locationId, feature, actions, fields, key] of [
    [managerMembership, ids.maple, "operations", ["view","create","manage_settings"], ["operations.*","operations.vendors"], "manager-operations"],
    [managerMembership, ids.maple, "schedules", ["view","create","edit","approve","manage_assignments"], ["*"], "manager-schedules"],
    [employeeMembership, ids.maple, "operations", ["view","create"], ["operations.*"], "employee-operations"]
  ]) {
    await database.delegatePermission(pool, { tenantId: ids.harborTenant, actorUserId: ids.owner,
      subjectMembershipId: membershipId, grant: { locationId, feature, actions, fields, canDelegate: false },
      idempotencyKey: `demo-grant-${key}` });
  }
  // Payroll is intentionally location-private. The canonical generic
  // delegation helper does not widen a tenant-wide payroll template into a
  // location grant, so this deterministic fixture records that bounded grant
  // explicitly with the same owner-delegation provenance.
  await migrator.query(
    `INSERT INTO bm.permission_grants
       (tenant_id,id,membership_id,location_id,feature,actions,fields,
        can_delegate,granted_by_membership_id,grant_source)
     VALUES ($1,$2,$3,$4,'payroll',ARRAY['view','create'],ARRAY['payroll.*'],false,$5,'owner_delegation')`,
    [ids.harborTenant, ids.managerPayrollGrant, managerMembership, ids.maple, ownerMembership]
  );
  await migrator.query(
    `INSERT INTO bm.permission_grants
       (tenant_id,id,membership_id,location_id,feature,actions,fields,
        can_delegate,granted_by_membership_id,grant_source)
     VALUES
       ($1,$2,$3,$4,'operations',ARRAY['view','create','manage_settings'],ARRAY['operations.*','operations.vendors'],false,$8,'owner_delegation'),
       ($1,$5,$3,$4,'schedules',ARRAY['view','create','edit','approve','manage_assignments'],ARRAY['*'],false,$8,'owner_delegation'),
       ($1,$6,$3,$9,'operations',ARRAY['view','create','manage_settings'],ARRAY['operations.*','operations.vendors'],false,$8,'owner_delegation'),
       ($1,$7,$3,$9,'schedules',ARRAY['view','create','edit','approve','manage_assignments'],ARRAY['*'],false,$8,'owner_delegation')`,
    [ids.harborTenant, ids.partnerMapleOperationsGrant, partnerMembership, ids.maple,
      ids.partnerMapleSchedulesGrant, ids.partnerLanternOperationsGrant, ids.partnerLanternSchedulesGrant,
      ownerMembership, ids.lantern]
  );

  const ownerSession = await session(ids.owner, ids.harborTenant);
  const employeeSession = await session(ids.employee, ids.harborTenant);
  const schedule = await database.createScheduleVersion(pool, { sessionId: ownerSession, locationId: ids.maple,
    label: `Owner Demo week of ${weekStart}`, idempotencyKey: "demo-schedule-version" });
  const shiftStart = new Date(anchor.getTime() - 60 * 60 * 1000);
  const shiftEnd = new Date(anchor.getTime() + 5 * 60 * 60 * 1000);
  const localShiftStart = zoned(shiftStart);
  const localShiftEnd = zoned(shiftEnd);
  await database.publishScheduleVersion(pool, { sessionId: ownerSession,
    scheduleVersionId: schedule.scheduleVersionId, expectedScheduleVersion: schedule.version,
    assignments: [{ employeeLocationId: employeeAssignment, localDate: localShiftStart.localDate,
      localStartAt: localShiftStart.localDateTime, localEndAt: localShiftEnd.localDateTime,
      resolvedStartAt: iso(shiftStart), resolvedEndAt: iso(shiftEnd),
      startUtcOffsetSeconds: localShiftStart.offsetSeconds,
      endUtcOffsetSeconds: localShiftEnd.offsetSeconds, responsibilities: ["Safe Drops", "Payouts"], overlapApproved: false }],
    idempotencyKey: "demo-schedule-publish" });
  const currentCoverageStart = new Date(anchor.getTime() - 24 * 3600000);
  const currentCoverageEnd = new Date(anchor.getTime() + 24 * 3600000);
  const currentCoverage = await database.createTemporaryCoverageGrantForSubject(pool, { sessionId: ownerSession, locationId: ids.maple,
    subjectMembershipId: employeeMembership, startsAt: iso(currentCoverageStart),
    endsAt: iso(currentCoverageEnd), actions: ["view","create"], fields: ["operations.*"],
    overlapApproved: true, reason: "Owner Demo current coverage", idempotencyKey: "demo-coverage-current" });
  const revokedCoverage = await database.createTemporaryCoverageGrantForSubject(pool, { sessionId: ownerSession,
    locationId: ids.maple, subjectMembershipId: employeeMembership,
    startsAt: iso(new Date(anchor.getTime() + 3 * 3600000)), endsAt: iso(new Date(anchor.getTime() + 4 * 3600000)),
    actions: ["view"], fields: ["operations.*"], overlapApproved: true, reason: "Owner Demo revocation example",
    idempotencyKey: "demo-coverage-revoked-create" });
  const revokedResult = await database.revokeTemporaryCoverageGrantForSubject(pool, { sessionId: ownerSession, locationId: ids.maple,
    temporaryCoverageGrantId: revokedCoverage.temporaryCoverageGrantId, expectedVersion: revokedCoverage.version,
    reason: "Owner Demo revoked example", idempotencyKey: "demo-coverage-revoked" });

  const evidenceBytes = Buffer.from("Fictional Owner Demo invoice evidence. No customer or production data.\n", "utf8");
  const evidenceKey = `tenants/${ids.harborTenant}/evidence/${ids.evidence}/versions/1/original`;
  const evidencePath = resolve(demoEvidenceRoot, ...evidenceKey.split("/"));
  await mkdir(resolve(evidencePath, ".."), { recursive: true });
  await writeFile(evidencePath, evidenceBytes, { mode: 0o600 });
  const checksum = createHash("sha256").update(evidenceBytes).digest("hex");
  const evidenceClient = await migrator.connect();
  try {
    await evidenceClient.query("BEGIN");
    await evidenceClient.query("SET LOCAL ROLE bm_queue_executor");
    await evidenceClient.query("SET CONSTRAINTS ALL DEFERRED");
    await evidenceClient.query(
      `INSERT INTO bm.evidence_objects (tenant_id,id,location_id,purpose,source_kind,sensitivity,status,current_object_version,created_by_actor_id)
       VALUES ($1,$2,$3,'entry_attachment','manual_upload','operational','clean',1,$4)`,
      [ids.harborTenant, ids.evidence, ids.maple, ids.owner]);
    await evidenceClient.query(
      `INSERT INTO bm.evidence_object_versions (tenant_id,evidence_id,object_version,original_filename,media_type,byte_size,
       checksum_sha256,storage_provider,storage_key,provider_object_version,created_by_actor_id)
       VALUES ($1,$2,1,'harbor-demo-invoice.txt','text/csv',$3,$4,'local-private',$5,$6,$7)`,
      [ids.harborTenant, ids.evidence, evidenceBytes.byteLength, checksum, evidenceKey, `sha256:${checksum}`, ids.owner]);
    await evidenceClient.query("COMMIT");
  } catch (error) { await evidenceClient.query("ROLLBACK"); throw error; }
  finally { evidenceClient.release(); }

  const dropInputs = [
    ["PNC Safe", "90000", ids.pncMachine], ["Reg Safe", "50000", null],
    ["PNC Safe", "75000", ids.pncMachine], ["Liquid Cash", "20000", null]
  ];
  for (let index = 0; index < dropInputs.length; index += 1) {
    const [category, minorUnits, pncMachineId] = dropInputs[index];
    await database.createSafeDrop(pool, { sessionId: ownerSession, locationId: ids.maple,
      occurredAt: iso(new Date(anchor.getTime() - (index + 1) * 5 * 60000)),
      notes: "Owner Demo canonical Safe Drop", category, amount: { currency: "USD", minorUnits },
      pncMachineId, idempotencyKey: `demo-safe-drop-${index + 1}` });
  }

  const vendorNames = ["Atlantic Paper Co.","Beacon Ice Supply","Cedar Coffee Roasters","Dockside Cleaning",
    "Evergreen Uniforms","First Light Foods","Granite Maintenance","Harbor Office Supply","Island Beverage Co.",
    "Juniper Produce","Keystone Waste Service","Lighthouse Bakery"];
  const vendorIds = [];
  for (let index = 0; index < vendorNames.length; index += 1) {
    const vendor = await database.createPermanentVendor(pool, { sessionId: ownerSession, pathLocationId: ids.maple,
      name: vendorNames[index], locationIds: index === 0 ? [ids.maple, ids.lantern] : [ids.maple],
      idempotencyKey: `demo-vendor-${index + 1}` });
    vendorIds.push(vendor.id);
  }
  for (let index = 0; index < 10; index += 1) {
    await database.createPayout(pool, { sessionId: ownerSession, locationId: ids.maple,
      occurredAt: iso(new Date(anchor.getTime() - (index + 1) * 7 * 60000)),
      notes: "Fictional vendor payout", evidenceIds: index === 0 ? [ids.evidence] : [], method: index % 2 ? "Cash" : "Check",
      purpose: "Vendor", amount: { currency: "USD", minorUnits: String(12500 + index * 1375) },
      vendor: { kind: "permanent", vendorId: vendorIds[index] }, invoiceNumber: `HARBOR-${String(index + 1).padStart(3,"0")}`,
      ...(index % 2 ? {} : { checkNumber: `CHK-${2400 + index}` }), idempotencyKey: `demo-payout-vendor-${index + 1}` });
  }
  await database.createPayout(pool, { sessionId: ownerSession, locationId: ids.maple, occurredAt: iso(new Date()),
    notes: "Fictional owner expense", method: "Cash",
    purpose: "Owner Expense", amount: { currency: "USD", minorUnits: "8450" }, idempotencyKey: "demo-payout-owner-expense" });
  await database.createPayout(pool, { sessionId: ownerSession, locationId: ids.maple, occurredAt: iso(new Date()),
    notes: "Payroll visible to authorized managers", method: "Check",
    purpose: "Payroll", amount: { currency: "USD", minorUnits: "64275" }, paySubjectId: employeeAssignment,
    checkNumber: "PAY-4101", idempotencyKey: "demo-payout-payroll-owner" });
  await database.createPayout(pool, { sessionId: employeeSession, locationId: ids.maple, occurredAt: iso(new Date()),
    notes: "Creator amount projection example", method: "Cash",
    purpose: "Payroll", amount: { currency: "USD", minorUnits: "21500" }, paySubjectId: employeeAssignment,
    idempotencyKey: "demo-payout-payroll-employee" });

  for (const grant of [
    { id: ids.readGrant, user: ids.adminRead, mode: "READ_ONLY", actions: ["view"],
      internalActions: ["view"], fields: ["evidence","operations.*"] },
    { id: ids.fullGrant, user: ids.adminFull, mode: "FULL", actions: ["view","create","settings"],
      internalActions: ["create","manage_settings","view"], fields: ["evidence","operations.*","operations.vendors"] }
  ]) {
    await migrator.query(
      `INSERT INTO bm.support_grants (tenant_id,id,administrator_user_id,mode,locations,features,actions,fields,
       starts_at,ends_at,status,requested_by_user_id,approved_by_membership_id,approved_at,record_types,
       public_actions,public_fields,scope_contract_version,notes)
       VALUES ($1,$2,$3,$4,$5::uuid[],ARRAY['evidence','operations']::text[],$6::text[],$7::text[],
       $10::timestamptz-interval '1 hour',$10::timestamptz+interval '8 hours',
       'approved',$3,$8,$10::timestamptz-interval '30 minutes',ARRAY['operations','evidence']::text[],
       $9::text[],$7::text[],1,'Owner Demo approved support')`,
      [ids.harborTenant, grant.id, grant.user, grant.mode, [ids.maple], grant.internalActions,
        grant.fields, ownerMembership, grant.actions, iso(anchor)]
    );
  }

  await canonicalizeFixtureIdentities();

  const membershipRows = await migrator.query(
    `SELECT membership.id,membership.user_id,identity.name,identity.email,membership.role,membership.status,
            membership.version,membership.protected_primary
       FROM bm.tenant_memberships membership JOIN bm_auth.users identity ON identity.id=membership.user_id
      WHERE membership.tenant_id=$1 ORDER BY membership.created_at,membership.id`, [ids.harborTenant]);
  const assignmentRows = await migrator.query(
    `SELECT assignment.id,assignment.employee_membership_id,assignment.location_id,location.name,
            assignment.location_role,assignment.status,assignment.version,assignment.active_from::text
       FROM bm.employee_location_assignments assignment JOIN bm.locations location
         ON location.tenant_id=assignment.tenant_id AND location.id=assignment.location_id
      WHERE assignment.tenant_id=$1 ORDER BY location.name,assignment.id`, [ids.harborTenant]);
  const grantRows = await migrator.query(
    `SELECT permission.id,permission.membership_id,identity.name,permission.feature,permission.actions,
            permission.version,permission.revoked_at
       FROM bm.permission_grants permission JOIN bm.tenant_memberships membership
         ON membership.tenant_id=permission.tenant_id AND membership.id=permission.membership_id
       JOIN bm_auth.users identity ON identity.id=membership.user_id
      WHERE permission.tenant_id=$1 AND permission.grant_source='owner_delegation'
      ORDER BY identity.name,permission.id`, [ids.harborTenant]);
  const supportRows = await migrator.query(
    `SELECT support.id,identity.name,support.mode,support.status,support.version,support.starts_at,support.ends_at,
            support.public_actions,support.public_fields,support.record_types
       FROM bm.support_grants support JOIN bm_auth.users identity ON identity.id=support.administrator_user_id
      WHERE support.tenant_id=$1 ORDER BY support.created_at,support.id`, [ids.harborTenant]);
  const locationRows = await migrator.query("SELECT id,name FROM bm.locations WHERE tenant_id=$1 ORDER BY name,id", [ids.harborTenant]);
  const administration = {
    tenantId: ids.harborTenant,
    memberships: membershipRows.rows.map((item) => ({ id:item.id,userId:item.user_id,name:item.name,email:item.email,role:item.role,
      status:item.status,version:item.version,protectedPrimary:item.protected_primary })),
    assignments: assignmentRows.rows.map((item) => ({ id:item.id,membershipId:item.employee_membership_id,locationId:item.location_id,
      locationName:item.name,role:item.location_role,status:item.status,version:item.version,activeFrom:item.active_from })),
    grants: grantRows.rows.map((item) => ({ id:item.id,membershipId:item.membership_id,name:item.name,feature:item.feature,
      actions:item.actions,version:item.version,revoked:item.revoked_at!==null })),
    support: supportRows.rows.map((item) => ({ id:item.id,administrator:item.name,mode:item.mode,status:item.status,version:item.version,
      startsAt:item.starts_at.toISOString(),endsAt:item.ends_at.toISOString(),actions:item.public_actions,fields:item.public_fields,
      recordTypes:item.record_types })), locations: locationRows.rows
  };
  await migrator.query("DELETE FROM bm_auth.sessions");
  await writeFile(demoManifest, JSON.stringify({ manifestVersion: demoManifestVersion,
    migrationChecksum: demoMigrationChecksum, canonicalIdentityVersion: demoCanonicalIdentityVersion,
    canonicalIdentityDigest: demoCanonicalIdentityDigest, resetAnchor: iso(anchor), businessDate: date,
    administration,
    locations: { [ids.maple]: { timezone: demoTimezone, pncMachineId: ids.pncMachine,
      evidenceId: ids.evidence, employeeMembershipId: employeeMembership, payrollSubjectId: employeeAssignment,
      assignments: [{ id: canonicalIds.shift, local_date: localShiftStart.localDate,
        starts_at: iso(shiftStart), ends_at: iso(shiftEnd), location_label: "Maple Harbor Fuel",
        responsibilities: ["Safe Drops", "Payouts"], state: "published" }],
      coverage: [
        { id: canonicalIds.coverage["Owner Demo current coverage"], version: currentCoverage.version,
          startsAt: iso(currentCoverageStart), endsAt: iso(currentCoverageEnd), status: "current", label: "Current Operations coverage" },
        { id: canonicalIds.coverage["Owner Demo revocation example"], version: revokedResult.version,
          startsAt: iso(new Date(anchor.getTime() + 3 * 3600000)), endsAt: iso(new Date(anchor.getTime() + 4 * 3600000)), status: "revoked", label: "Revoked coverage example" }
      ] }, [ids.lantern]: { timezone: demoTimezone, pncMachineId: null, evidenceId: null,
      employeeMembershipId: null, payrollSubjectId: null, coverage: [] }, [ids.juniper]: { timezone: demoTimezone,
        pncMachineId: null, evidenceId: null, employeeMembershipId: null, payrollSubjectId: null, assignments: [], coverage: [] } } }, null, 2),
    { encoding: "utf8", mode: 0o600 });
  console.log(JSON.stringify({ anchor: iso(anchor), week: [weekStart, weekEnd], tenantIds: [ids.harborTenant, ids.juniperTenant],
    locations: [ids.maple, ids.lantern, ids.juniper], memberships: { ownerMembership, partnerMembership, managerMembership,
      employeeMembership, juniperMembership }, assignments: { managerAssignment, employeeAssignment }, evidenceId: ids.evidence }, null, 2));
} finally {
  await pool.end();
  await migrator.end();
}
