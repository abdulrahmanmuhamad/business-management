import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, realpathSync, existsSync } from "node:fs";
import { dirname, relative, resolve, sep, basename, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

// Deliberately no default environment, database, recovery key or remote access.
// The reviewed harness and retained evidence stay outside tracked source.
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2).filter(value => value !== "--");
const mode = args.shift();
const hash = path => createHash("sha256").update(readFileSync(path)).digest("hex");
const json = path => JSON.parse(readFileSync(path, "utf8"));
function option(name) {
  const index = args.indexOf(name);
  assert.ok(index >= 0 && args[index + 1], `Required ${name}`);
  const value = args[index + 1];
  args.splice(index, 2);
  return value;
}
function localArtifact(path) {
  const absolute = realpathSync(resolve(root, path));
  const child = relative(realpathSync(resolve(root, ".local")), absolute);
  assert.ok(child && !isAbsolute(child) && !child.startsWith(`..${sep}`) && child !== "..", "Artifact must be inside this worktree's .local directory");
  return absolute;
}
function acceptedLoad(directory) {
  const supervisor = json(resolve(directory, "canonical-supervisor-result.json"));
  assert.equal(supervisor.completed, true, "Canonical workload must finish");
  assert.equal(supervisor.apiPass, true, "Canonical API acceptance failed");
  assert.equal(supervisor.mobilePass, true, "Canonical mobile acceptance failed");
  assert.equal(json(resolve(directory, "verified-load-result.json")).pass, true, "Canonical export/OCR/financial acceptance failed");
  assert.equal(json(resolve(directory, "post-verification-receipt.json")).completed, true, "Post-load checks must pass");
}
try {
  if (mode === "load") {
    if (args.includes("--mode")) {
      assert.equal(option("--mode"), "verify-retained", "Unknown load mode");
      const directory = localArtifact(option("--run-directory"));
      const expected = option("--sha256");
      assert.equal(args.length, 0, "Unknown arguments");
      assert.match(expected, /^[a-f0-9]{64}$/);
      assert.equal(hash(resolve(directory, "verified-load-result.json")), expected, "Reviewed completed workload receipt SHA256");
      acceptedLoad(directory);
      console.log(JSON.stringify({ mode: "verify-retained", passed: true, newWorkloadExecuted: false }));
    } else {
    const harness = localArtifact(option("--harness"));
    const expected = option("--sha256");
    assert.equal(args.length, 0, "Unknown arguments");
    assert.match(expected, /^[a-f0-9]{64}$/);
    assert.equal(hash(harness), expected, "Reviewed supervisor SHA256");
    const directory = dirname(harness);
    // Each canonical attempt gets a fresh directory; never resume/overwrite one.
    assert.equal(existsSync(resolve(directory, "canonical-supervisor-result.json")), false, "Retain previous attempts; prepare a new namespace");
    const preparation = json(resolve(directory, "preparation.json"));
    const settings = json(resolve(directory, "linux-synthetic-settings.json"));
    const seed = json(resolve(directory, "load-seed-state.json"));
    const calendar = json(resolve(directory, "calendar-anchor-receipt.json"));
    assert.equal(preparation.completed, true);
    assert.equal(preparation.realProductionData, false);
    assert.equal(settings.AUTH_MAIL_MODE, "capture");
    assert.equal(settings.NOTIFICATION_EXTERNAL_ENABLED, "false");
    assert.equal(seed.actors.length, 100);
    assert.equal(seed.tenants.length, 2);
    assert.equal(seed.tenants.flatMap(tenant => tenant.locations).length, 7);
    assert.equal(calendar.canonicalApiDriverEquivalentAfterResourceNamespaceReplacement, true);
    assert.equal(hash(resolve(directory, "run-canonical-load.mjs")), calendar.executedSha256);
    console.log("Running pinned local synthetic canonical harness; no threshold overrides.");
    const result = spawnSync(process.execPath, [harness], { cwd: root, stdio: "inherit", windowsHide: true });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
    // A supervisor may report failed thresholds without setting its exit code.
    // Never promote process completion to acceptance or round a failed limit.
    if (process.exitCode === 0) acceptedLoad(directory);
    }
  } else if (mode === "restore") {
    assert.equal(option("--mode"), "verify-retained", "Only retained-evidence verification is supported; secured restoration uses the approved Foundation procedure");
    const indexPath = localArtifact(option("--evidence-index"));
    const expected = option("--sha256");
    assert.equal(args.length, 0, "Unknown arguments");
    assert.match(expected, /^[a-f0-9]{64}$/);
    assert.equal(hash(indexPath), expected, "Reviewed evidence index SHA256");
    const index = json(indexPath);
    assert.equal(index.originalEvidence, true);
    assert.equal(index.newRecoveryExecuted, false);
    assert.equal(index.bundleHashAndSizePass, true);
    assert.ok(index.items.length > 0);
    for (const item of index.items) assert.equal(hash(item.path), item.sha256, `Preservation: ${basename(item.path)}`);
    const receipt = name => json(index.items.find(item => basename(item.path) === name)?.path);
    const restore = receipt("live-data-restore-final.json");
    const upgrade = receipt("live-data-upgrade-resumed.json");
    const access = receipt("secured-application-final.json");
    assert.ok(restore.restored && restore.allRowsAndFinancialHistoryHashesEqual && restore.allFactsEqualWithEffectiveAclSemantics);
    assert.ok(upgrade.upgraded && upgrade.old58ChecksumsUnchanged && upgrade.normalCandidateMigrationPassed);
    assert.ok(access.passed && access.existingOwnerSignIn && access.ownerPeriodReadStatus === 200 && access.unauthenticatedReadDenied);
    console.log(JSON.stringify({ mode: "verify-retained", passed: true, preservedArtifacts: index.items.length, newRestoreExecuted: false, ongoingRpoOrFullServiceRtoProven: false }));
  } else {
    throw new Error("Use load --harness <local supervisor> --sha256 <reviewed hash>, or restore --mode verify-retained --evidence-index <local index> --sha256 <reviewed hash>");
  }
} catch (error) {
  console.error(`Release validation refused/failed: ${error.message}`);
  process.exitCode = 1;
}
