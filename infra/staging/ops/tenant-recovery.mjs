import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile, open, readFile, lstat, chown } from "node:fs/promises";
import { join, dirname } from "node:path";
import { copySnapshotObject } from "./online-backup-boundary.mjs";
import { captureTenantRecoveryFingerprints, verifySelectiveRecovery } from "./recovery-measurements.mjs";
import { authorizeTenantRecovery, recoveryCatalog, recoveryDigest, recoveryIdentifier, recoveryRelation, recoveryRows,
  recoveryUuid, missingRecoveryRows, orderRecoveryTables, validateTenantRecoveryExport } from "./tenant-recovery-plan.mjs";
import { privateRecoveryRoot, recoveryFileState, recoveryObjectPath, syncRecoveryDirectory, tenantRecoveryFiles } from "./tenant-recovery-files.mjs";

const checkDeadline = signal => { if (signal?.aborted) throw new Error("RECOVERY_DEADLINE_EXCEEDED"); };
const stable = value => JSON.stringify(value);
function validateRequest({ requestKey, tenantId, approvalReference }) {
  if (![requestKey, tenantId].every(id => recoveryUuid.test(id)) || typeof approvalReference !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9 ._:/#-]{0,499}$/u.test(approvalReference)) throw new Error("RECOVERY_OWNER_APPROVAL_REQUIRED");
}
const requestIntent = (data, request, authorization) => recoveryDigest({ exportSha256: data.sha256, tenantId: request.tenantId,
  requestKey: request.requestKey, approvalReference: request.approvalReference, operatorId: authorization.operator_id,
  ownerMembershipId: authorization.owner_membership_id, supportGrantId: request.supportGrantId });

async function inspectTarget(client, data, request, roots, signal) {
  validateTenantRecoveryExport(data); validateRequest(request);
  if (request.tenantId !== data.tenantId) throw new Error("RECOVERY_TENANT_SCOPE_MISMATCH");
  const authorization = await authorizeTenantRecovery(client, request);
  const catalog = await recoveryCatalog(client);
  if (catalog.sha256 !== data.schemaSha256 || stable(catalog.migrations) !== stable(data.migrations)) throw new Error("RECOVERY_EXACT_SCHEMA_REQUIRED");
  const missing = [];
  for (const source of data.tables) {
    checkDeadline(signal); const table = catalog.tables.find(item => item.schema === "bm" && item.name === source.name);
    if (!table) throw new Error("RECOVERY_EXACT_SCHEMA_REQUIRED");
    const rows = missingRecoveryRows(source.rows, await recoveryRows(client, table, data.tenantId));
    missing.push({ table, rows });
  }
  const files = tenantRecoveryFiles(data), fileStates = [];
  for (const file of files) {
    checkDeadline(signal);
    if ((await recoveryFileState(roots.sourceEvidenceRoot, file, signal)).state !== "verified") throw new Error("RECOVERY_SOURCE_FILE_INTEGRITY");
    fileStates.push(await recoveryFileState(roots.targetEvidenceRoot, file, signal));
  }
  const before = await captureTenantRecoveryFingerprints(client, { transactionAlreadyOpen: true });
  const intentSha256 = requestIntent(data, request, authorization);
  const plan = { format: "bm-tenant-recovery-plan-v1", requestKey: request.requestKey, tenantId: data.tenantId,
    source: data.source, exportSha256: data.sha256, intentSha256, schemaSha256: catalog.sha256,
    operatorId: authorization.operator_id, ownerMembershipId: authorization.owner_membership_id,
    supportGrantId: request.supportGrantId, approvalReference: request.approvalReference,
    grantSha256: recoveryDigest(authorization.grant_snapshot), coverage: data.coverage,
    tables: missing.map(item => ({ table: `bm.${item.table.name}`, sourceRows: data.tables.find(t => t.name === item.table.name).rows.length, missingRows: item.rows.length })),
    files: fileStates, beforeSha256: recoveryDigest(before),
    qualification: "Missing historical rows and authenticated original files only. Existing rows/security/control/delivery state are preserved. Quiesced maintenance and explicit owner approval required." };
  return { plan: { ...plan, sha256: recoveryDigest(plan) }, missing, files, before, authorization, catalog };
}

async function rootsFor(input) {
  const sourceEvidenceRoot = await privateRecoveryRoot(input.sourceEvidenceRoot), targetEvidenceRoot = await privateRecoveryRoot(input.targetEvidenceRoot);
  if (sourceEvidenceRoot === targetEvidenceRoot) throw new Error("RECOVERY_SOURCE_TARGET_MUST_DIFFER");
  return { sourceEvidenceRoot, targetEvidenceRoot };
}

export async function planTenantRecovery({ client, data, request, sourceEvidenceRoot, targetEvidenceRoot, signal }) {
  const roots = await rootsFor({ sourceEvidenceRoot, targetEvidenceRoot }); let started = false;
  try {
    // Planning is optimistic. Current authorization must not remain pinned to a
    // snapshot taken before a committed logout/revocation; apply recomputes this
    // exact plan while holding the complete application-table write locks.
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY"); started = true;
    await client.query("SET LOCAL row_security=off");
    const result = await inspectTarget(client, data, request, roots, signal);
    await authorizeTenantRecovery(client, request);
    await client.query("COMMIT"); started = false; return result.plan;
  } finally { if (started) await client.query("ROLLBACK"); }
}

async function receiptFile(root, receipt) {
  const path = join(root, `${receipt.requestKey}.json`), temporary = join(root, `.receipt-${randomUUID()}`);
  try {
    try {
      const st = await lstat(path);
      if (!st.isFile() || st.isSymbolicLink() || st.size > 1_048_576 || (st.mode & 0o077) !== 0) throw new Error("RECOVERY_RECEIPT_UNSAFE");
      const existing = JSON.parse(await readFile(path, "utf8"));
      if (existing.intentSha256 !== receipt.intentSha256 || existing.tenantId !== receipt.tenantId) throw new Error("RECOVERY_KEY_CHANGED_INTENT");
    } catch (error) { if (error.code !== "ENOENT") throw error; }
    await writeFile(temporary, JSON.stringify(receipt) + "\n", { flag: "wx", mode: 0o600 });
    const handle = await open(temporary, "r+"); try { await handle.sync(); } finally { await handle.close(); }
    await rename(temporary, path); await syncRecoveryDirectory(root);
  } finally { await rm(temporary, { force: true }); }
}

/** Real restore-forward engine. INSERT missing rows only; no financial UPDATE,
 * DELETE, impersonation, arbitrary SQL callback or replay of provider/jobs/mail.
 * Native FK/check/unique/deferred constraint triggers stay active. Ordinary user
 * insert side effects are temporarily disabled on fixed supported tables and
 * restored to their exact original states in the same transaction.
 */
export async function applyTenantRecovery({ client, data, request, approvedPlanSha256, sourceEvidenceRoot,
  targetEvidenceRoot, receiptRoot, fileOwner, signal }) {
  validateTenantRecoveryExport(data); validateRequest(request);
  if (!/^[a-f0-9]{64}$/u.test(approvedPlanSha256) || !fileOwner || ![fileOwner.uid, fileOwner.gid].every(n => Number.isSafeInteger(n) && n >= 0)) throw new Error("RECOVERY_OWNER_APPROVAL_REQUIRED");
  const roots = await rootsFor({ sourceEvidenceRoot, targetEvidenceRoot }); receiptRoot = await privateRecoveryRoot(receiptRoot);
  let started = false, committed = false, commitAttempted = false, staging; const replacements = [];
  try {
    checkDeadline(signal);
    // Each authorization statement sees the latest committed state. Acquiring
    // the table locks before inspection keeps data stable without preserving an
    // earlier snapshot that could hide a just-committed logout/revocation.
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED"); started = true;
    await client.query("SET LOCAL row_security=off; SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='120s'");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`bm:tenant-recovery:${data.tenantId}`]);
    const preliminary = await recoveryCatalog(client);
    // Quiesce data mutations across the shared database for bounded before/after
    // evidence. Readers may continue until specific ALTER TRIGGER locks apply.
    await client.query(`LOCK TABLE ${preliminary.tables.map(recoveryRelation).join(",")} IN SHARE ROW EXCLUSIVE MODE`);
    const inspected = await inspectTarget(client, data, request, roots, signal), { plan, missing, files, before, authorization } = inspected;
    const existing = await client.query("SELECT action,details,actor_id::text FROM bm.audit_events WHERE tenant_id=$1::uuid AND id=$2::uuid", [data.tenantId, request.requestKey]);
    if (existing.rowCount) {
      const row = existing.rows[0];
      if (row.action !== "tenant.selective_recovery.completed" || row.details.intentSha256 !== plan.intentSha256 || row.actor_id !== authorization.operator_id) throw new Error("RECOVERY_KEY_CHANGED_INTENT");
      if (missing.some(item => item.rows.length) || plan.files.some(file => file.state !== "verified")) throw new Error("RECOVERY_COMPLETED_STATE_CHANGED");
      await authorizeTenantRecovery(client, request); commitAttempted = true;
      await client.query("COMMIT"); started = false; committed = true;
      const receipt = { ...row.details, idempotentReplay: true }; await receiptFile(receiptRoot, receipt); return receipt;
    }
    if (plan.sha256 !== approvedPlanSha256) throw new Error("RECOVERY_PLAN_CHANGED_REAPPROVAL_REQUIRED");
    const ordered = orderRecoveryTables(missing.filter(item => item.rows.length).map(item => item.table)), altered = [];
    await client.query("SET CONSTRAINTS ALL DEFERRED");
    // Native SECURITY DEFINER consistency triggers use the existing forced-RLS
    // tenant policies. Keep those policies ON in their execution context; the
    // maintenance connection itself is privileged, scoped and owner-approved.
    // This selects no owner/session identity and grants no application access.
    await client.query("SELECT set_config('app.tenant_id',$1,true)", [data.tenantId]);
    await client.query("SET LOCAL row_security=on");
    for (const table of ordered) {
      checkDeadline(signal); await authorizeTenantRecovery(client, request);
      for (const trigger of table.triggers.filter(item => !item.constraint && item.state !== "D")) {
        await client.query(`ALTER TABLE ${recoveryRelation(table)} DISABLE TRIGGER ${recoveryIdentifier(trigger.name)}`);
        altered.push({ table, trigger });
      }
    }
    for (const table of ordered) {
      checkDeadline(signal); await authorizeTenantRecovery(client, request);
      const rows = missing.find(item => item.table.name === table.name).rows;
      const columns = table.columns.filter(column => column.generated === "").map(column => recoveryIdentifier(column.name));
      const body = `[${rows.map(row => row.value).join(",")}]`;
      const result = await client.query(`INSERT INTO ${recoveryRelation(table)} (${columns.join(",")}) OVERRIDING SYSTEM VALUE
        SELECT ${columns.map(column => `r.${column}`).join(",")} FROM jsonb_populate_recordset(NULL::${recoveryRelation(table)},$1::jsonb) r
        WHERE r.tenant_id=$2::uuid`, [body, data.tenantId]);
      if (result.rowCount !== rows.length) throw new Error("RECOVERY_INSERT_SCOPE_MISMATCH");
    }
    // Drain deferred native FK/business constraint events before ALTER TABLE:
    // PostgreSQL correctly refuses changing triggers while those events wait.
    await client.query("SET CONSTRAINTS ALL IMMEDIATE");
    await client.query("SET LOCAL row_security=off");
    for (const { table, trigger } of altered) {
      const mode = { O: "ENABLE", A: "ENABLE ALWAYS", R: "ENABLE REPLICA" }[trigger.state];
      if (!mode) throw new Error("RECOVERY_TRIGGER_STATE_INVALID");
      await client.query(`ALTER TABLE ${recoveryRelation(table)} ${mode} TRIGGER ${recoveryIdentifier(trigger.name)}`);
    }
    // Verify every covered source row survived exact, including large integers.
    for (const table of data.tables) {
      const descriptor = inspected.catalog.tables.find(item => item.schema === "bm" && item.name === table.name);
      if (missingRecoveryRows(table.rows, await recoveryRows(client, descriptor, data.tenantId)).length) throw new Error("RECOVERY_ROW_RECONCILIATION_FAILED");
    }
    staging = join(roots.targetEvidenceRoot, `.recovery-${request.requestKey}-${randomUUID()}`);
    await mkdir(staging, { mode: 0o700 });
    const prepared = join(staging, "prepared"), quarantine = join(staging, "quarantine");
    await mkdir(prepared, { mode: 0o700 }); await mkdir(quarantine, { mode: 0o700 });
    // Retained after a committed repair with corrupt originals, or process loss.
    // Contains hashes/relative references only, never business row values.
    const journal = await open(join(staging, "journal.json"), "wx", 0o600);
    try { await journal.writeFile(JSON.stringify({ format: "bm-tenant-recovery-file-journal-v1", requestKey: request.requestKey,
      tenantId: data.tenantId, intentSha256: plan.intentSha256, approvedPlanSha256, priorFiles: plan.files,
      replacementOrder: files.filter(file => plan.files.find(state => state.key === file.key).state !== "verified").map(file => file.key) }) + "\n"); await journal.sync(); }
    finally { await journal.close(); }
    await syncRecoveryDirectory(staging);
    await syncRecoveryDirectory(roots.targetEvidenceRoot);
    for (const file of files.filter(item => plan.files.find(state => state.key === item.key).state !== "verified")) {
      checkDeadline(signal); await authorizeTenantRecovery(client, request);
      await copySnapshotObject(roots.sourceEvidenceRoot, prepared, file, { signal });
      const output = await recoveryObjectPath(roots.targetEvidenceRoot, file.key, { create: true, owner: fileOwner });
      const current = await recoveryFileState(roots.targetEvidenceRoot, file, signal), expected = plan.files.find(state => state.key === file.key);
      if (stable(current) !== stable(expected)) throw new Error("RECOVERY_FILE_CHANGED");
      const entry = { output, prior: null, installed: false }; replacements.push(entry);
      if (current.state !== "missing") {
        const prior = join(quarantine, `${replacements.length}.original`);
        await rename(output, prior); entry.prior = prior;
        await syncRecoveryDirectory(quarantine); await syncRecoveryDirectory(dirname(output));
      }
      const preparedFile = join(prepared, file.key);
      await chown(preparedFile, fileOwner.uid, fileOwner.gid);
      const sealed = await open(preparedFile, "r"); try { await sealed.sync(); } finally { await sealed.close(); }
      await rename(preparedFile, output); entry.installed = true;
      await syncRecoveryDirectory(dirname(preparedFile)); await syncRecoveryDirectory(dirname(output));
    }
    for (const file of files) if ((await recoveryFileState(roots.targetEvidenceRoot, file, signal)).state !== "verified") throw new Error("RECOVERY_FILE_RECONCILIATION_FAILED");
    const recoveredRows = missing.reduce((sum, item) => sum + item.rows.length, 0);
    const receipt = { format: "bm-tenant-recovery-receipt-v1", requestKey: request.requestKey, tenantId: data.tenantId,
      intentSha256: plan.intentSha256, approvedPlanSha256, source: data.source, exportSha256: data.sha256,
      operatorId: authorization.operator_id, ownerMembershipId: authorization.owner_membership_id,
      supportGrantId: request.supportGrantId, approvalReference: request.approvalReference,
      completedAt: new Date().toISOString(), recoveredRows, repairedFiles: replacements.length,
      coverage: data.coverage, quarantineRetained: replacements.some(entry => entry.prior !== null),
      qualification: "Restore-forward of missing covered history only. No original command, worker, mail or provider action was executed by recovery." };
    await client.query(`INSERT INTO bm.audit_events(tenant_id,id,actor_id,action,record_type,record_id,record_version,details)
      VALUES($1::uuid,$2::uuid,$3::uuid,'tenant.selective_recovery.completed','tenant_recovery',$2::uuid,1,$4::jsonb)`, [data.tenantId, request.requestKey, authorization.operator_id, JSON.stringify(receipt)]);
    const after = await captureTenantRecoveryFingerprints(client, { transactionAlreadyOpen: true });
    const proof = verifySelectiveRecovery({ before, after, tenantId: data.tenantId });
    if ((await recoveryCatalog(client)).sha256 !== data.schemaSha256) throw new Error("RECOVERY_SCHEMA_CHANGED");
    checkDeadline(signal); await authorizeTenantRecovery(client, request);
    // Persist the uncertainty boundary BEFORE sending COMMIT. An acknowledgement
    // loss cannot justify restoring corrupt old files over committed row state.
    const commitJournal = await open(join(staging, "commit-attempted.json"), "wx", 0o600);
    try { await commitJournal.writeFile(JSON.stringify({ format: "bm-recovery-commit-attempt-v1", requestKey: request.requestKey,
      tenantId: data.tenantId, intentSha256: plan.intentSha256, approvedPlanSha256,
      qualification: "COMMIT may have completed; reconcile the durable authorized audit receipt before any rollback or new repair." }) + "\n"); await commitJournal.sync(); }
    finally { await commitJournal.close(); }
    await syncRecoveryDirectory(staging); commitAttempted = true;
    await client.query("COMMIT"); started = false; committed = true;
    await receiptFile(receiptRoot, receipt);
    return { ...receipt, isolationProof: proof, idempotentReplay: false };
  } finally {
    if (started) await client.query("ROLLBACK").catch(() => undefined);
    if (!committed && !commitAttempted) {
      // On ordinary failure restore the exact previous files. Process/host loss
      // may leave valid restored bytes and a private quarantine; journal+fresh
      // planning is required before retry, never delete a completed backup.
      for (const entry of replacements.toReversed()) {
        if (entry.installed) await rm(entry.output, { force: true });
        if (entry.prior) { await rename(entry.prior, entry.output); await syncRecoveryDirectory(dirname(entry.prior)); }
        await syncRecoveryDirectory(dirname(entry.output));
      }
      if (staging) { await rm(staging, { recursive: true, force: true }); await syncRecoveryDirectory(roots.targetEvidenceRoot); }
    } else if (committed && staging && !replacements.some(entry => entry.prior !== null)) {
      await rm(staging, { recursive: true, force: true }); await syncRecoveryDirectory(roots.targetEvidenceRoot);
    }
  }
}
