import { access, readdir, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
const root = resolve(process.argv[2] ?? "");
if (!root.startsWith("/opt/laila26/backups") && process.env.BM_ALLOW_QA_RETENTION !== "true") throw new Error("Retention root is outside the bounded backup tree.");
const planned = spawnSync(process.execPath, [new URL("./retention-plan.mjs", import.meta.url).pathname, root], { encoding: "utf8" });
if (planned.status !== 0) throw new Error("Retention planning failed.");
const plan = JSON.parse(planned.stdout);
const approvals = "/opt/laila26/retention-approvals";
let removed = 0;
for (const name of plan.eligible_for_deletion_review) {
  if (!/^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{12}$/u.test(name)) throw new Error("Unsafe retention candidate.");
  const entries = (await readdir(resolve(root, name))).sort();
  if (entries.join("\n") !== ["database.dump.age", "manifest.json.age", "private-evidence.tar.gz.age"].sort().join("\n")) throw new Error("Incomplete backup set cannot be expired automatically.");
  try {
    await Promise.all(["offhost-verified", "restore-verified", "owner-approved"].map((suffix) => access(resolve(approvals, `${name}.${suffix}`))));
  } catch { continue; }
  await rm(resolve(root, name), { recursive: true });
  removed += 1;
}
console.log(`Retention removed ${removed} complete encrypted backup sets with all three external approval markers; ${plan.eligible_for_deletion_review.length - removed} remained.`);
