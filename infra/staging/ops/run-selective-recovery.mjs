import { createRequire } from "node:module";
import { constants } from "node:fs";
import { lstat, open, readFile, rename, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { withAuthenticatedRecoverySource } from "./prepare-online-recovery-source.mjs";
import { authorizeTenantRecovery, exportTenantRecovery } from "./tenant-recovery-plan.mjs";
import { applyTenantRecovery, planTenantRecovery } from "./tenant-recovery.mjs";
import { privateRecoveryRoot, syncRecoveryDirectory } from "./tenant-recovery-files.mjs";
import { dirname } from "node:path";
const require = createRequire(new URL("../../../packages/database/package.json", import.meta.url));
const { Client } = require("pg");

async function privateJson(path) {
  const st = await lstat(path);
  if (!st.isFile() || st.isSymbolicLink() || st.size > 1_048_576 || (st.mode & 0o077) !== 0 || st.uid !== process.getuid()) throw new Error("PRIVATE_OPERATOR_FILE_REQUIRED");
  const h = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try { return JSON.parse(await h.readFile("utf8")); } finally { await h.close(); }
}
const mode = process.argv[2];
if (!["plan", "apply"].includes(mode) || process.argv.length !== 4) throw new Error("Expected plan|apply and one private profile path.");
if (process.env.BM_SELECTIVE_RECOVERY_ENABLED !== "true") {
  console.log("SELECTIVE_RECOVERY_HELD: explicit owner-approved maintenance configuration is required.");
} else {
  let target, timer; const controller = new AbortController();
  try {
    const profile = await privateJson(process.argv[3]);
    if (profile.format !== "bm-tenant-recovery-operator-v1" || profile.writersQuiesced !== true) throw new Error("OWNER_APPROVED_QUIESCED_MAINTENANCE_REQUIRED");
    const targetUrl = new URL(process.env.BM_RECOVERY_TARGET_DATABASE_URL ?? ""), sourceUrl = new URL(process.env.BM_RECOVERY_SOURCE_ADMIN_DATABASE_URL ?? "");
    if (!["postgres:", "postgresql:"].includes(targetUrl.protocol) || !targetUrl.username || targetUrl.search || targetUrl.hash ||
        sourceUrl.pathname !== "/postgres" || targetUrl.pathname === "/postgres" || targetUrl.toString() === sourceUrl.toString()) throw new Error("RECOVERY_DATABASE_BOUNDARIES_REQUIRED");
    target = new Client({ connectionString: targetUrl.toString(), connectionTimeoutMillis: 5000, statement_timeout: 120_000 }); await target.connect();
    const request = { ...profile.request, operatorSessionId: process.env.BM_RECOVERY_OPERATOR_SESSION_ID };
    await authorizeTenantRecovery(target, request);
    // Closing the dedicated target connection aborts an in-flight transaction;
    // the same signal kills decrypt/tar/restore subprocesses and file streams.
    timer = setTimeout(() => { controller.abort(); void target.end().catch(() => undefined); }, 240_000);
    const result = await withAuthenticatedRecoverySource({ receivedRoot: profile.receivedRoot, id: profile.setId, source: profile.sourceSha,
      publicKey: await readFile(profile.publicKeyPath, "utf8"), identityFile: profile.offlineIdentityPath, scratchRoot: profile.scratchRoot,
      adminConnectionString: sourceUrl.toString(), signal: controller.signal, useSource: async ({ client, evidenceRoot, provenance }) => {
        const data = await exportTenantRecovery({ client, tenantId: request.tenantId, source: provenance, signal: controller.signal });
        await authorizeTenantRecovery(target, request);
        const arguments_ = { client: target, data, request, sourceEvidenceRoot: evidenceRoot, targetEvidenceRoot: profile.targetEvidenceRoot, signal: controller.signal };
        if (mode === "plan") {
          await privateRecoveryRoot(dirname(profile.planPath));
          const plan = await planTenantRecovery(arguments_), temporary = `${profile.planPath}.${randomUUID()}.tmp`;
          try {
            const file = await open(temporary, "wx", 0o600); try { await file.writeFile(JSON.stringify(plan) + "\n"); await file.sync(); } finally { await file.close(); }
            await rename(temporary, profile.planPath); await syncRecoveryDirectory(dirname(profile.planPath));
          } finally { await rm(temporary, { force: true }); }
          return { phase: "plan", requestKey: request.requestKey, planSha256: plan.sha256, missingRows: plan.tables.reduce((sum, table) => sum + table.missingRows, 0), repairFiles: plan.files.filter(file => file.state !== "verified").length, ownerApprovalRequired: true };
        }
        const approval = await privateJson(profile.approvalPath), plan = await privateJson(profile.planPath);
        if (approval.format !== "bm-owner-recovery-approval-v1" || approval.requestKey !== request.requestKey || approval.tenantId !== request.tenantId ||
            approval.planSha256 !== plan.sha256 || approval.approvalReference !== request.approvalReference ||
            !Number.isFinite(Date.parse(approval.approvedAt)) || !Number.isFinite(Date.parse(approval.expiresAt)) ||
            Date.parse(approval.approvedAt) > Date.now() || Date.parse(approval.expiresAt) <= Date.now() ||
            Date.parse(approval.expiresAt) - Date.parse(approval.approvedAt) > 14_400_000) throw new Error("EXACT_OWNER_RECOVERY_APPROVAL_REQUIRED");
        const receipt = await applyTenantRecovery({ ...arguments_, approvedPlanSha256: approval.planSha256, receiptRoot: profile.receiptRoot, fileOwner: profile.fileOwner });
        return { phase: "completed", requestKey: receipt.requestKey, recoveredRows: receipt.recoveredRows, repairedFiles: receipt.repairedFiles, idempotentReplay: receipt.idempotentReplay };
      } });
    console.log(JSON.stringify(result));
  } catch {
    console.error("SELECTIVE_RECOVERY_FAILED: no successful recovery is claimed; review protected plan, audit receipt and quarantine before retry."); process.exitCode = 1;
  } finally { clearTimeout(timer); await target?.end().catch(() => undefined); }
}
