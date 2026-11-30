import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";

const node = process.execPath;
const dirs: string[] = [];
const temp = () => { const dir = mkdtempSync(join(tmpdir(), "bm-host-")); dirs.push(dir); return dir; };
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("exact container health (audit OPS-01)", () => {
  const health = (input: string) => spawnSync(node, ["infra/staging/ops/container-health.mjs", "web", "worker", "postgres"], { input, encoding: "utf8" }).status;
  const row = (Service: string, State = "running", Health = "healthy") => JSON.stringify({ Service, State, Health });
  const all = (web: string) => [web, row("worker"), row("postgres")].join("\n");
  it("passes only when every service is running and healthy", () => {
    expect(health(all(row("web")))).toBe(0);
    expect(health(`[${[row("web"), row("worker"), row("postgres")].join(",")}]`)).toBe(0);
  });
  it.each([
    ["unhealthy", all(row("web", "running", "unhealthy"))],
    ["starting", all(row("web", "running", "starting"))],
    ["exited", all(row("web", "exited", "healthy"))],
    ["missing", [row("worker"), row("postgres")].join("\n")],
    ["empty", ""],
    ["malformed", "web healthy worker healthy postgres healthy"],
    ["one healthy and one unhealthy replica", [row("web"), row("web", "running", "unhealthy"), row("worker"), row("postgres")].join("\n")]
  ])("fails when web is %s", (_name, input) => { expect(health(input)).toBe(1); });
});

describe("verified backup freshness (audit OPS-03)", () => {
  const name = (msAgo: number) => `${new Date(Date.now() - msAgo).toISOString().replace(/[-:]/gu, "").replace(/\.\d{3}/u, "")}-0123456789ab`;
  const makeSet = (root: string, set: string, files = ["database.dump.age", "manifest.json.age", "private-evidence.tar.gz.age"]) => {
    mkdirSync(join(root, set), { recursive: true });
    for (const file of files) writeFileSync(join(root, set, file), `${set}:${file}`);
  };
  const run = (...args: string[]) => spawnSync(node, ["infra/staging/ops/backup-receipt.mjs", ...args], { encoding: "utf8" });
  it("counts a fresh, complete, verified set", () => {
    const root = temp(); const receipts = join(temp(), "r"); const set = name(3_600_000);
    makeSet(root, set);
    expect(run("write", root, receipts, set).status).toBe(0);
    expect(run("fresh", root, receipts, "129600").status).toBe(0);
  });
  it("ignores a newer folder that was never verified, even if just touched", () => {
    const root = temp(); const receipts = join(temp(), "r");
    const old = name(40 * 3_600_000); makeSet(root, old); expect(run("write", root, receipts, old).status).toBe(0);
    const unverified = name(60_000); makeSet(root, unverified);
    const now = new Date(); utimesSync(join(root, old), now, now);
    const result = run("fresh", root, receipts, "129600");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(old);
  });
  // Post-#240 audit follow-up: a set dated after now (a clock moved back) does not count, even two minutes ahead.
  it("does not count a set dated two minutes in the future", () => {
    const root = temp(); const receipts = join(temp(), "r"); const set = name(-120_000);
    makeSet(root, set); expect(run("write", root, receipts, set).status).toBe(0);
    const result = run("fresh", root, receipts, "129600");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("No complete, verified backup set");
  });
  it("ignores a partial set and a receipt whose manifest no longer matches", () => {
    const root = temp(); const receipts = join(temp(), "r");
    const partial = name(60_000); makeSet(root, partial, ["manifest.json.age"]);
    expect(run("write", root, receipts, partial).status).toBe(1);
    const changed = name(120_000); makeSet(root, changed); expect(run("write", root, receipts, changed).status).toBe(0);
    writeFileSync(join(root, changed, "manifest.json.age"), "replaced");
    expect(run("fresh", root, receipts, "129600").status).toBe(1);
  });
  // Post-#227 audit F12: the receipt binds each file's length and SHA-256, and freshness checks them again.
  it("stops counting a set whose files changed after verification, in any way", () => {
    const files = ["database.dump.age", "manifest.json.age", "private-evidence.tar.gz.age"];
    const cases: [string, (dir: string) => void][] = [
      ["emptied", (dir) => writeFileSync(join(dir, "database.dump.age"), "")],
      ["cut short", (dir) => writeFileSync(join(dir, "private-evidence.tar.gz.age"), "x")],
      ["changed at the same size", (dir) => { const set = dir.split("/").at(-1) ?? ""; writeFileSync(join(dir, "database.dump.age"), `${set}:database.dump.agX`); }],
      ["replaced by a link", (dir) => { rmSync(join(dir, "manifest.json.age")); symlinkSync("/etc/hostname", join(dir, "manifest.json.age")); }],
      ["joined by another file", (dir) => writeFileSync(join(dir, "extra.age"), "x")]];
    for (const [label, change] of cases) {
      const root = temp(); const receipts = join(temp(), "r"); const set = name(60_000);
      makeSet(root, set, files);
      expect(run("write", root, receipts, set).status, label).toBe(0);
      expect(run("fresh", root, receipts, "129600").status, label).toBe(0);
      change(join(root, set));
      const result = run("fresh", root, receipts, "129600");
      expect(result.status, label).toBe(1);
    }
  });
  it("does not count an old manifest-only (v1) receipt", () => {
    const root = temp(); const receipts = join(temp(), "r"); const set = name(60_000);
    makeSet(root, set);
    mkdirSync(receipts, { recursive: true });
    writeFileSync(join(receipts, `${set}.verified`), JSON.stringify({ format: "bm-backup-verified-v1", backup_set: set, manifest_sha256: "0".repeat(64), verified_at: new Date().toISOString() }));
    expect(run("fresh", root, receipts, "129600").status).toBe(1);
  });
  it("fails when there are no backups at all", () => {
    expect(run("fresh", join(temp(), "none"), join(temp(), "r"), "129600").status).toBe(1);
  });
});

describe("one host lock for deploy and backups (audit OPS-02)", () => {
  const script = (lock: string, body: string) => `set -Eeuo pipefail
STAGING_DIR=x; export BM_LIFECYCLE_LOCK=${JSON.stringify(lock)}
eval "$(sed -n '/^LIFECYCLE_LOCK=/,/^}/p' infra/staging/bin/common.sh)"
${body}`;
  it("makes a second lifecycle script wait, and lets a nested one reuse the lock", async () => {
    const lock = join(temp(), "lifecycle.lock");
    const holder = spawn("bash", ["-c", script(lock, "lifecycle_lock; bash -c \"$(declare -f lifecycle_lock); LIFECYCLE_LOCK=$BM_LIFECYCLE_LOCK; lifecycle_lock; echo nested-ok\"; sleep 2")]);
    let out = ""; holder.stdout.on("data", (chunk) => { out += String(chunk); });
    await new Promise((done) => setTimeout(done, 700));
    const blocked = spawnSync("bash", ["-c", script(lock, "BM_LIFECYCLE_LOCK_WAIT=0 lifecycle_lock")], { encoding: "utf8" });
    expect(blocked.status).toBe(1);
    expect(blocked.stderr).toContain("Another deploy or backup is still running");
    await new Promise((done) => holder.on("exit", done));
    expect(out).toContain("nested-ok");
    expect(spawnSync("bash", ["-c", script(lock, "BM_LIFECYCLE_LOCK_WAIT=0 lifecycle_lock")]).status).toBe(0);
  });
  it("is taken by every script that stops or changes the app", async () => {
    const { readFileSync } = await import("node:fs");
    for (const file of ["deploy.sh", "backup.sh", "scheduled-backup.sh", "rollback.sh", "migrate.sh"])
      expect(readFileSync(`infra/staging/bin/${file}`, "utf8").split("\n")[3]).toBe("lifecycle_lock");
    expect(readFileSync("infra/staging/bin/health-check.sh", "utf8")).not.toContain("grep -q 'healthy'");
    expect(readFileSync("infra/staging/bin/alert-check.sh", "utf8")).not.toContain("%T@");
  });
});
