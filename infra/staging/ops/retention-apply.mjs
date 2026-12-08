import { rm } from "node:fs/promises";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { backupBinding, safeRetentionCandidates } from "./retention-safety.mjs";
const root = resolve(process.argv[2] ?? "");
if (root !== "/opt/laila26/backups" && !root.startsWith("/opt/laila26/backups/") && process.env.BM_ALLOW_QA_RETENTION !== "true") throw new Error("Retention root is outside the bounded backup tree.");
const planned = spawnSync(process.execPath, [new URL("./retention-plan.mjs", import.meta.url).pathname, root], { encoding: "utf8" });
if (planned.status !== 0) throw new Error("Retention planning failed.");
const plan = JSON.parse(planned.stdout);
const approvals = "/opt/laila26/retention-approvals";
let removed = 0;
for (const { name, binding, retainedSuccessor } of await safeRetentionCandidates({ root, approvals, keep: plan.keep, candidates: plan.eligible_for_deletion_review })) {
  // The host lifecycle lock excludes capture/deploy and operator-controlled changes.
  // Recheck bytes immediately before removal; never delete the retained successor.
  const reconfirmed = await safeRetentionCandidates({ root, approvals, keep: [retainedSuccessor], candidates: [name] });
  if (reconfirmed.length !== 1 || (await backupBinding(root, name))?.sha256 !== binding) continue;
  await rm(resolve(root, name), { recursive: true });
  removed += 1;
}
console.log(`Retention removed ${removed} explicitly approved complete sets with content-bound off-host/full-service recovery attestations and a newer verified set retained; ${plan.eligible_for_deletion_review.length - removed} remained.`);
