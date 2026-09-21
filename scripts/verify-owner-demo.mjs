import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import { applyDemoEnvironment, assertDemoBoundary, demoCredentialSheet, demoEvidenceRoot, demoManifest } from "./demo-boundary.mjs";

applyDemoEnvironment();
await assertDemoBoundary();
const require = createRequire(new URL("../packages/database/package.json", import.meta.url));
const { Client } = require("pg");
const demoAddress = new URL(process.env.MIGRATION_DATABASE_URL);
const client = new Client({ connectionString: `postgresql://bm_local_admin:bm_local_admin@127.0.0.1:${demoAddress.port}/bm_owner_demo` });
function invariant(value, message) { if (!value) throw new Error(`Owner Demo verification failed: ${message}`); }

await client.connect();
try {
  const identities = await client.query("SELECT email FROM bm_auth.users WHERE email LIKE '%-demo.invalid' ORDER BY email");
  invariant(identities.rowCount === 9, "nine canonical fictional identities are required");
  const tenants = await client.query("SELECT id,name FROM bm.tenants ORDER BY id");
  invariant(tenants.rowCount === 2 && tenants.rows[0]?.name === "Harbor Lantern Retail LLC" &&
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
    `SELECT (SELECT count(*)::integer FROM bm.permanent_vendors) AS vendors,
            (SELECT count(*)::integer FROM bm.payout_revisions) AS payouts,
            (SELECT count(*)::integer FROM bm.shift_assignments WHERE state='published') AS shifts,
            (SELECT count(*)::integer FROM bm.temporary_coverage_grants WHERE status='active') AS active_coverage,
            (SELECT count(*)::integer FROM bm.temporary_coverage_grants WHERE status='revoked') AS revoked_coverage,
            (SELECT count(*)::integer FROM bm.audit_events) AS audits,
            (SELECT count(*)::integer FROM bm.outbox_events) AS outbox`);
  const count = counts.rows[0];
  invariant(count.vendors >= 12 && count.payouts >= 13, "two cursor pages of vendors and payouts are required");
  invariant(count.shifts >= 1 && count.active_coverage >= 1 && count.revoked_coverage >= 1,
    "published schedule and active/revoked coverage are required");
  invariant(count.audits > 0 && count.outbox > 0, "canonical audit and outbox effects are required");
  const support = await client.query("SELECT mode,status,locations FROM bm.support_grants ORDER BY mode");
  invariant(support.rows.some((row) => row.mode === "READ_ONLY" && row.status === "approved") &&
    support.rows.some((row) => row.mode === "FULL" && row.status === "approved"), "bounded support modes are required");
  const evidence = await client.query("SELECT status,storage_provider,storage_key FROM bm.evidence_objects object JOIN bm.evidence_object_versions version ON version.tenant_id=object.tenant_id AND version.evidence_id=object.id AND version.object_version=object.current_object_version WHERE object.id='00000000-0000-4000-8000-000000005001'");
  invariant(evidence.rows[0]?.status === "clean" && evidence.rows[0]?.storage_provider === "local-private" &&
    String(evidence.rows[0]?.storage_key).startsWith("tenants/"), "verified private Evidence is required");
  const sheet = await readFile(demoCredentialSheet, "utf8");
  invariant(!/\b\d{6}\b/u.test(sheet) && !sheet.includes("bm-local-synthetic-secret"), "account sheet must contain no OTP or secret");
  const manifest = JSON.parse(await readFile(demoManifest, "utf8"));
  invariant(manifest.locations?.["00000000-0000-4000-8000-000000001101"]?.evidenceId ===
    "00000000-0000-4000-8000-000000005001", "demo manifest identity mismatch");
  invariant(demoEvidenceRoot.endsWith("private-evidence"), "Evidence root mismatch");
  console.log(JSON.stringify({ identities: identities.rowCount, tenants: tenants.rowCount, locations: locations.rowCount,
    safeDropMinorUnits: "235000", vendors: count.vendors, payouts: count.payouts, publishedShifts: count.shifts,
    activeCoverage: count.active_coverage, revokedCoverage: count.revoked_coverage, auditEvents: count.audits,
    outboxEvents: count.outbox, supportModes: support.rows.map((row) => row.mode), evidence: "clean/local-private" }, null, 2));
} finally { await client.end(); }
