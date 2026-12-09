import { createHash } from "node:crypto";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const timestamp = value => typeof value === "string" && Number.isFinite(Date.parse(value)) ? Date.parse(value) : Number.NaN;
/** RTO ends after observed working-service checks, never pg_restore alone.
 * Synthetic/local rehearsal stays labelled as such and cannot satisfy live gates.
 */
export function assessRecoveryDrill(input) {
  const started = timestamp(input.startedAt), completed = timestamp(input.completedAt), boundary = timestamp(input.boundary), incident = timestamp(input.incidentAt);
  if (![started, completed, boundary, incident].every(Number.isFinite) || completed < started || boundary > incident || started < incident ||
      !Number.isFinite(input.clockUncertaintyMs) || input.clockUncertaintyMs < 0 || input.clockUncertaintyMs > 5000) throw new Error("INVALID_RECOVERY_CLOCK");
  const required = ["sign_in", "authorized_read", "idempotent_write", "worker_effect", "evidence_reconciliation", "runtime_roles", "optimizer_statistics"];
  const missing = required.filter(name => {
    const item = input.checks?.[name], at = timestamp(item?.observedAt);
    return item?.passed !== true || !Number.isFinite(at) || at < started || at > completed || typeof item.reference !== "string" || item.reference.length < 1;
  });
  const rpoMs = incident - boundary + input.clockUncertaintyMs, rtoMs = completed - incident;
  const liveEligible = input.synthetic === false && input.separateServer === true && input.offhostIntegrityVerified === true;
  return { format: "bm-recovery-drill-assessment-v1", rpoMs, rtoMs, rpoTargetMs: 900_000, rtoTargetMs: 14_400_000, missingChecks: missing,
    liveEligible, measuredTargetsMet: liveEligible && missing.length === 0 && rpoMs <= 900_000 && rtoMs <= 14_400_000,
    qualification: liveEligible ? "Operator-supplied observations require review against their evidence references." : "Rehearsal or incomplete off-host/separate-server evidence; does not establish live RPO/RTO." };
}

const identifier = text => { if (!/^[a-z][a-z0-9_]*$/u.test(text)) throw new Error("UNSAFE_RECOVERY_IDENTIFIER"); return `"${text}"`; };
/** Read-only before/after proof for an isolated, quiesced selective repair.
 * Includes tenant row, every tenant_id table, shared identity/control tables and
 * migration history; outputs hashes/counts only, never customer record values.
 * No repair/deletion or privileged business-data API is exposed by this module.
 */
export async function captureTenantRecoveryFingerprints(client, { maximumRowsPerScope = 100_000, maximumBytes = 268_435_456, transactionAlreadyOpen = false } = {}) {
  if (!Number.isSafeInteger(maximumRowsPerScope) || maximumRowsPerScope < 1 || maximumRowsPerScope > 100_000 ||
      !Number.isSafeInteger(maximumBytes) || maximumBytes < 1 || maximumBytes > 268_435_456) throw new Error("RECOVERY_PROOF_LIMIT_INVALID");
  let started = false, bytes = 0;
  try {
    if (!transactionAlreadyOpen) { await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY"); started = true; }
    await client.query("SET LOCAL row_security=off");
    const tenants = (await client.query("SELECT id::text FROM bm.tenants ORDER BY id")).rows.map(row => row.id);
    if (tenants.some(id => !uuid.test(id)) || tenants.length > 10_000) throw new Error("RECOVERY_TENANT_INVENTORY_INVALID");
    const tables = (await client.query(`SELECT n.nspname AS schema, c.relname AS name,
      EXISTS(SELECT 1 FROM pg_attribute a WHERE a.attrelid=c.oid AND a.attname='tenant_id' AND NOT a.attisdropped) AS tenant_scoped
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname IN ('bm','bm_auth','bm_migrations') AND c.relkind IN ('r','p') ORDER BY n.nspname,c.relname`)).rows;
    const fingerprints = Object.fromEntries(tenants.map(id => [id, []])), shared = [];
    for (const table of tables) {
      const relation = `${identifier(table.schema)}.${identifier(table.name)}`;
      const scopes = table.tenant_scoped || table.schema === "bm" && table.name === "tenants" ? tenants : [null];
      for (const tenant of scopes) {
        const key = table.tenant_scoped ? "tenant_id" : "id";
        const rows = (await client.query(`SELECT to_jsonb(r)::text AS value FROM ${relation} r ${tenant === null ? "" : `WHERE ${identifier(key)}=$1::uuid`} ORDER BY to_jsonb(r)::text LIMIT ${maximumRowsPerScope + 1}`, tenant === null ? [] : [tenant])).rows;
        if (rows.length > maximumRowsPerScope) throw new Error("RECOVERY_PROOF_ROW_LIMIT");
        const hash = createHash("sha256");
        for (const row of rows) {
          const size = Buffer.byteLength(row.value); bytes += size;
          if (bytes > maximumBytes) throw new Error("RECOVERY_PROOF_BYTE_LIMIT");
          hash.update(`${size}:`); hash.update(row.value);
        }
        const item = { table: `${table.schema}.${table.name}`, rows: rows.length, sha256: hash.digest("hex") };
        if (tenant === null) shared.push(item); else fingerprints[tenant].push(item);
      }
    }
    if (started) { await client.query("COMMIT"); started = false; }
    return { format: "bm-selective-recovery-fingerprint-v1", tables: tables.map(table => `${table.schema}.${table.name}`), tenants: fingerprints, shared };
  } finally { if (started) await client.query("ROLLBACK"); }
}

export function verifySelectiveRecovery({ before, after, tenantId }) {
  if (!uuid.test(tenantId) || before?.format !== "bm-selective-recovery-fingerprint-v1" || after?.format !== before.format ||
      !before.tenants?.[tenantId] || !after.tenants?.[tenantId]) throw new Error("INVALID_SELECTIVE_RECOVERY_PROOF");
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  if (!same(before.tables, after.tables) || !same(before.shared, after.shared) ||
      !same(Object.keys(before.tenants).sort(), Object.keys(after.tenants).sort())) throw new Error("SELECTIVE_RECOVERY_CHANGED_SHARED_SCOPE");
  for (const id of Object.keys(before.tenants)) {
    if (id !== tenantId && !same(before.tenants[id], after.tenants[id])) throw new Error("SELECTIVE_RECOVERY_CHANGED_OTHER_CUSTOMER");
  }
  return { format: "bm-selective-recovery-proof-v1", tenantId, unaffectedTenants: Object.keys(before.tenants).length - 1,
    sharedUnchanged: true, targetChanged: !same(before.tenants[tenantId], after.tenants[tenantId]),
    qualification: "Before/after invariant only; target financial/evidence correctness needs separate reconciliation." };
}
