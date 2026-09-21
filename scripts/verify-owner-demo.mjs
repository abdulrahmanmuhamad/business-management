import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { applyDemoEnvironment, assertDemoBoundary, assertGovernedDemoTestBoundary, demoCanonicalIdentities,
  demoCanonicalIdentityDigest, demoCanonicalIdentityVersion, demoCredentialSheet, demoEffectIdentityDigest, demoEvidenceRoot,
  demoInfrastructureRoot, demoManifest, demoManifestVersion, demoMigrationChecksum, governedDemoTestActive } from "./demo-boundary.mjs";

if (governedDemoTestActive()) await assertGovernedDemoTestBoundary();
else { applyDemoEnvironment(); await assertDemoBoundary(); }
const require = createRequire(new URL("../packages/database/package.json", import.meta.url));
const { Client } = require("pg");
function stableFixtureUuid(key) {
  const hex = createHash("sha256").update(`bm-owner-demo-stable:${key}`).digest("hex");
  const variant = ((Number.parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
const demoAddress = new URL(process.env.MIGRATION_DATABASE_URL);
const client = new Client({ connectionString: governedDemoTestActive() ? process.env.MIGRATION_DATABASE_URL :
  `postgresql://bm_local_admin:bm_local_admin@127.0.0.1:${demoAddress.port}${demoAddress.pathname}` });
function invariant(value, message) { if (!value) throw new Error(`Owner Demo verification failed: ${message}`); }

await client.connect();
try {
  const harborTenantId = "00000000-0000-4000-8000-000000001000";
  const juniperTenantId = "00000000-0000-4000-8000-000000002000";
  if (governedDemoTestActive()) await client.query("SELECT set_config('app.tenant_id',$1,false)", [harborTenantId]);
  const identities = await client.query("SELECT email FROM bm_auth.users WHERE email LIKE '%-demo.invalid' ORDER BY email");
  invariant(identities.rowCount === 9, "nine canonical fictional identities are required");
  const tenants = await client.query("SELECT id,name FROM bm.tenants ORDER BY id");
  if (governedDemoTestActive()) {
    invariant(tenants.rowCount === 1 && tenants.rows[0]?.name === "Harbor Lantern Retail LLC", "Harbor tenant identity mismatch");
    await client.query("SELECT set_config('app.tenant_id',$1,false)", [juniperTenantId]);
    const juniperTenant = await client.query("SELECT id,name FROM bm.tenants ORDER BY id");
    invariant(juniperTenant.rowCount === 1 && juniperTenant.rows[0]?.name === "Juniper Table Group LLC", "Juniper tenant identity mismatch");
    tenants.rows.push(...juniperTenant.rows);
    await client.query("SELECT set_config('app.tenant_id',$1,false)", [harborTenantId]);
  } else invariant(tenants.rowCount === 2 && tenants.rows[0]?.name === "Harbor Lantern Retail LLC" &&
    tenants.rows[1]?.name === "Juniper Table Group LLC", "tenant identity mismatch");
  const locations = await client.query("SELECT id,name FROM bm.locations ORDER BY id");
  invariant(locations.rowCount === 3, "three deterministic locations are required");
  const drops = await client.query(
    `SELECT category,count(*)::integer AS count,sum(amount_minor_units)::text AS amount
       FROM bm.safe_drop_revisions WHERE tenant_id='00000000-0000-4000-8000-000000001000'
      GROUP BY category ORDER BY category`);
  const dropAmounts = Object.fromEntries(drops.rows.map((row) => [row.category, row.amount]));
  invariant(dropAmounts["PNC Safe"] === "165000" && dropAmounts["Reg Safe"] === "50000" &&
    dropAmounts["Liquid Cash"] === "20000", "Safe Drop subtotals must be 1,650 / 500 / 200");
  const counts = await client.query(
    `SELECT (SELECT count(*)::integer FROM bm.safe_drop_revisions) AS safe_drops,
            (SELECT count(*)::integer FROM bm.permanent_vendors) AS vendors,
            (SELECT count(*)::integer FROM bm.payout_revisions) AS payouts,
            (SELECT count(*)::integer FROM bm.shift_assignments WHERE state='published') AS shifts,
            (SELECT count(*)::integer FROM bm.temporary_coverage_grants WHERE status='active') AS active_coverage,
            (SELECT count(*)::integer FROM bm.temporary_coverage_grants WHERE status='revoked') AS revoked_coverage,
            (SELECT count(*)::integer FROM bm.audit_events) AS audits,
            (SELECT count(*)::integer FROM bm.outbox_events) AS outbox`);
  const count = counts.rows[0];
  invariant(count.safe_drops === 4 && count.vendors === 12 && count.payouts === 13,
    "exactly four Safe Drops, twelve vendors and thirteen payouts are required");
  invariant(count.shifts === 1 && count.active_coverage === 1 && count.revoked_coverage === 1,
    "published schedule and active/revoked coverage are required");
  invariant(count.audits === 44 && count.outbox === 31, "exactly 44 audit and 31 outbox effects are required");
  const support = await client.query("SELECT mode,status,locations,record_types,public_actions,public_fields FROM bm.support_grants ORDER BY mode");
  invariant(support.rowCount === 2 && support.rows.some((row) => row.mode === "READ_ONLY" && row.status === "approved") &&
    support.rows.some((row) => row.mode === "FULL" && row.status === "approved"), "bounded support modes are required");
  invariant(support.rows.every((row) => row.record_types.includes("operations") && row.record_types.includes("evidence") &&
    row.public_fields.includes("evidence")), "support grants must authorize their bounded Evidence journey");
  const partner = await client.query(`SELECT permission.feature,permission.location_id,permission.actions FROM bm.permission_grants permission
    JOIN bm.tenant_memberships membership ON membership.tenant_id=permission.tenant_id AND membership.id=permission.membership_id
    WHERE membership.user_id='00000000-0000-4000-8000-000000003002' AND permission.grant_source='owner_delegation'
    ORDER BY location_id,feature`);
  invariant(partner.rowCount === 4 && partner.rows.filter((row) => row.feature === "operations").length === 2 &&
    partner.rows.filter((row) => row.feature === "schedules").length === 2,
  "partner must have explicit owner-delegated operations and schedules authority at both Harbor locations");
  const evidence = await client.query("SELECT status,storage_provider,storage_key FROM bm.evidence_objects object JOIN bm.evidence_object_versions version ON version.tenant_id=object.tenant_id AND version.evidence_id=object.id AND version.object_version=object.current_object_version WHERE object.id='00000000-0000-4000-8000-000000005001'");
  invariant(evidence.rows[0]?.status === "clean" && evidence.rows[0]?.storage_provider === "local-private" &&
    String(evidence.rows[0]?.storage_key).startsWith("tenants/"), "verified private Evidence is required");
  if (!governedDemoTestActive()) {
    const sheet = await readFile(demoCredentialSheet, "utf8");
    invariant(!/\b\d{6}\b/u.test(sheet) && !sheet.includes("bm-local-synthetic-secret"), "account sheet must contain no OTP or secret");
  }
  const manifest = JSON.parse(await readFile(demoManifest, "utf8"));
  invariant(manifest.manifestVersion === demoManifestVersion && manifest.migrationChecksum === demoMigrationChecksum &&
    manifest.canonicalIdentityVersion === demoCanonicalIdentityVersion &&
    manifest.canonicalIdentityDigest === demoCanonicalIdentityDigest, "demo manifest is stale or malformed");
  invariant(manifest.locations?.["00000000-0000-4000-8000-000000001101"]?.evidenceId ===
    "00000000-0000-4000-8000-000000005001", "demo manifest identity mismatch");
  invariant(demoEvidenceRoot.endsWith("private-evidence"), "Evidence root mismatch");
  const canonicalUsers = await client.query(
    "SELECT 'user' AS kind,id::text FROM bm_auth.users WHERE email LIKE '%-demo.invalid' ORDER BY id"
  );
  async function tenantCanonicalIdentities(tenantId) {
    if (governedDemoTestActive()) await client.query("SELECT set_config('app.tenant_id',$1,false)", [tenantId]);
    return client.query(`SELECT kind,id FROM (
      SELECT 'tenant' AS kind,id::text FROM bm.tenants WHERE id=$1 UNION ALL
      SELECT 'legal_entity',id::text FROM bm.legal_entities WHERE tenant_id=$1 UNION ALL
      SELECT 'location',id::text FROM bm.locations WHERE tenant_id=$1 UNION ALL
      SELECT 'membership',id::text FROM bm.tenant_memberships WHERE tenant_id=$1 UNION ALL
      SELECT 'assignment',id::text FROM bm.employee_location_assignments WHERE tenant_id=$1 UNION ALL
      SELECT 'permission',id::text FROM bm.permission_grants WHERE tenant_id=$1 UNION ALL
      SELECT 'schedule',id::text FROM bm.schedule_versions WHERE tenant_id=$1 UNION ALL
      SELECT 'shift_template',id::text FROM bm.shift_templates WHERE tenant_id=$1 UNION ALL
      SELECT 'shift',id::text FROM bm.shift_assignments WHERE tenant_id=$1 UNION ALL
      SELECT 'coverage',id::text FROM bm.temporary_coverage_grants WHERE tenant_id=$1 UNION ALL
      SELECT 'vendor',id::text FROM bm.permanent_vendors WHERE tenant_id=$1 UNION ALL
      SELECT 'vendor_binding',vendor_id::text||':'||location_id::text FROM bm.permanent_vendor_locations WHERE tenant_id=$1 UNION ALL
      SELECT 'operation',id::text FROM bm.operation_records WHERE tenant_id=$1 UNION ALL
      SELECT 'operation_revision',id::text FROM bm.operation_record_revisions WHERE tenant_id=$1 UNION ALL
      SELECT 'support',id::text FROM bm.support_grants WHERE tenant_id=$1 UNION ALL
      SELECT 'evidence',id::text FROM bm.evidence_objects WHERE tenant_id=$1 UNION ALL
      SELECT 'evidence_version',evidence_id::text||':'||object_version::text FROM bm.evidence_object_versions WHERE tenant_id=$1 UNION ALL
      SELECT 'idempotency',actor_id::text||':'||operation||':'||idempotency_key FROM bm.idempotency_records WHERE tenant_id=$1
    ) identity ORDER BY kind,id`, [tenantId]);
  }
  const harborCanonical = await tenantCanonicalIdentities(harborTenantId);
  const juniperCanonical = await tenantCanonicalIdentities(juniperTenantId);
  if (governedDemoTestActive()) await client.query("SELECT set_config('app.tenant_id',$1,false)", [harborTenantId]);
  const canonicalIdentities = [...canonicalUsers.rows, ...harborCanonical.rows, ...juniperCanonical.rows]
    .sort((left, right) => `${left.kind}:${left.id}`.localeCompare(`${right.kind}:${right.id}`));
  const canonical = { version: demoCanonicalIdentityVersion, identities: canonicalIdentities,
    digest: createHash("sha256").update(JSON.stringify(canonicalIdentities)).digest("hex") };
  invariant(canonical.digest === demoCanonicalIdentityDigest, "canonical identity digest does not match the reviewed fixture");
  const representative = await client.query(`SELECT
    (SELECT id::text FROM bm.tenant_memberships WHERE tenant_id=$1 AND user_id='00000000-0000-4000-8000-000000003001') AS owner_membership,
    (SELECT id::text FROM bm.schedule_versions WHERE tenant_id=$1) AS schedule_id,
    (SELECT id::text FROM bm.shift_assignments WHERE tenant_id=$1) AS shift_id,
    (SELECT id::text FROM bm.permanent_vendors WHERE tenant_id=$1 AND name='Atlantic Paper Co.') AS vendor_id,
    (SELECT id::text FROM bm.operation_records WHERE tenant_id=$1 AND id='a7abd168-5bb9-457a-93b4-83476a86b243') AS safe_drop_id`,
  [harborTenantId]);
  invariant(representative.rows[0]?.owner_membership === "f6fb7c04-b0bc-4af5-9925-dec834fc68c9" &&
    representative.rows[0]?.schedule_id === "559f563b-0a3f-418d-b506-93c35bb9e49a" &&
    representative.rows[0]?.shift_id === "2a546f84-1ccc-4dec-82e8-f3f578709de2" &&
    representative.rows[0]?.vendor_id === "0a446d2b-6d1c-4209-a90c-37cee5064a57" &&
    representative.rows[0]?.safe_drop_id === "a7abd168-5bb9-457a-93b4-83476a86b243",
  "representative canonical identifiers changed");
  const effectIdentities = await client.query(`SELECT kind,id FROM (
    SELECT 'audit' AS kind,id::text FROM bm.audit_events WHERE tenant_id IN ($1,$2)
    UNION ALL SELECT 'outbox',id::text FROM bm.outbox_events WHERE tenant_id IN ($1,$2)
  ) effect ORDER BY kind,id`, [harborTenantId, juniperTenantId]);
  const effectIdentityDigest = createHash("sha256").update(JSON.stringify(effectIdentities.rows)).digest("hex");
  invariant(effectIdentityDigest === demoEffectIdentityDigest, "audit/outbox identifiers changed across reset");
  const auditMappings = await client.query(`SELECT id::text FROM bm.audit_events ORDER BY tenant_id,action,record_type,
    record_id,record_version,COALESCE(location_id::text,''),COALESCE(actor_id::text,'')`);
  const outboxMappings = await client.query(`SELECT id::text FROM bm.outbox_events ORDER BY tenant_id,aggregate_type,
    aggregate_id,aggregate_version,event_type,COALESCE(location_id::text,'')`);
  invariant(auditMappings.rows.every((row, index) => row.id === stableFixtureUuid(`audit:${index + 1}`)) &&
    outboxMappings.rows.every((row, index) => row.id === stableFixtureUuid(`outbox:${index + 1}`)),
  "audit/outbox identifiers are not bound to their canonical events");
  if (existsSync(demoCanonicalIdentities)) {
    const expected = JSON.parse(await readFile(demoCanonicalIdentities, "utf8"));
    invariant(JSON.stringify(canonical) === JSON.stringify(expected), "canonical business identifiers changed across reset");
  } else {
    await mkdir(demoInfrastructureRoot, { recursive: true });
    await writeFile(demoCanonicalIdentities, `${JSON.stringify(canonical, null, 2)}\n`, { mode: 0o600 });
  }
  console.log(JSON.stringify({ identities: identities.rowCount, tenants: tenants.rows.length, locations: locations.rowCount,
    safeDrops: count.safe_drops, safeDropMinorUnits: "235000", vendors: count.vendors, payouts: count.payouts,
    publishedShifts: count.shifts, activeCoverage: count.active_coverage,
    revokedCoverage: count.revoked_coverage, auditEvents: count.audits,
    outboxEvents: count.outbox, supportModes: support.rows.map((row) => row.mode), evidence: "clean/local-private",
    canonicalIdentityDigest: canonical.digest, effectIdentityDigest }, null, 2));
} finally { await client.end(); }
