import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readdir, readFile, writeFile, copyFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sourceMigrationInventory, verifyGitMigrationInventory } from "../../infra/staging/ops/source-migration-head.mjs";

test("current head equals actual source inventory; missing/gapped/linked inventories refuse fallback", async t => {
  const actual = sourceMigrationInventory(); assert.equal(actual.head, actual.files.at(-1)); assert.equal(actual.count, actual.files.length);
  const root = await mkdtemp(join(tmpdir(), "bm-source-inventory-")); t.after(() => rm(root, { recursive: true, force: true }));
  assert.throws(() => sourceMigrationInventory(root), /SOURCE_MIGRATION_INVENTORY_INVALID/u);
  await writeFile(join(root, "001_first.sql"), "-- isolated inventory fixture");
  await writeFile(join(root, "003_gap.sql"), "-- isolated inventory fixture");
  assert.throws(() => sourceMigrationInventory(root), /SOURCE_MIGRATION_INVENTORY_INVALID/u);
  await rm(join(root, "003_gap.sql")); await symlink(join(root, "001_first.sql"), join(root, "002_link.sql"));
  assert.throws(() => sourceMigrationInventory(root), /SOURCE_MIGRATION_INVENTORY_INVALID/u);
});

test("ignored matching SQL cannot enter a Git build's approved migration inventory", async t => {
  const root = await mkdtemp(join(tmpdir(), "bm-head-ignored-migration-")); t.after(() => rm(root, { recursive: true, force: true }));
  const migrations = join(root, "packages/database/migrations"); await mkdir(migrations, { recursive: true });
  await writeFile(join(migrations, "001_first.sql"), "-- synthetic tracked migration");
  await writeFile(join(root, ".gitignore"), "packages/database/migrations/002_ignored.sql\n");
  const git = (...args) => { const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" }); assert.equal(result.status, 0, result.stderr); return result.stdout; };
  git("init"); git("add", "."); git("-c", "user.name=Synthetic QA", "-c", "user.email=qa@example.invalid", "commit", "-m", "synthetic source fixture");
  assert.equal(verifyGitMigrationInventory(root).head, "001_first.sql");
  await writeFile(join(migrations, "002_ignored.sql"), "-- synthetic ignored migration");
  assert.equal(git("status", "--porcelain", "--untracked-files=normal", "--", "packages/database/migrations"), "");
  assert.equal(sourceMigrationInventory(migrations).head, "002_ignored.sql");
  assert.throws(() => verifyGitMigrationInventory(root), /MIGRATION_INVENTORY_NOT_IN_APPROVED_HEAD/u);
});

test("new reviewed source heads flow through release gates without broadening historical approval", async t => {
  const root = await mkdtemp(join(tmpdir(), "bm-source-head-release-")); t.after(() => rm(root, { recursive: true, force: true }));
  const ops = join(root, "infra/staging/ops"), migrations = join(root, "packages/database/migrations");
  await mkdir(ops, { recursive: true }); await mkdir(migrations, { recursive: true });
  for (const name of ["source-migration-head.mjs", "validate-release-record.mjs"]) await copyFile("infra/staging/ops/" + name, join(ops, name));
  const names = (await readdir("packages/database/migrations")).filter(name => /^\d{3}_[a-z0-9_]+\.sql$/u.test(name)).sort();
  // This fixture exercises inventory/name binding; actual SQL is tested by the
  // real PostgreSQL migration/checksum gate, never by these synthetic comments.
  for (const name of names) await writeFile(join(migrations, name), "-- synthetic inventory fixture");
  const next = String(names.length + 1).padStart(3, "0") + "_synthetic_additive.sql";
  await writeFile(join(migrations, next), "-- synthetic next approved source inventory");
  const record = {
    BM_RELEASE_FORMAT: "laila26-staging-release-v2", BM_RELEASE_SHA: "a".repeat(40), BM_MIGRATION_HEAD: next,
    BM_CADDYFILE: "/opt/laila26/releases/Caddyfile", BM_CADDYFILE_SHA256: "b".repeat(64),
    COMPOSE_PROJECT_NAME: "bm_qa_release", STAGING_HOST: "staging.laila26.test", BM_HTTP_BIND: "127.0.0.1", BM_HTTP_PORT: "18080",
    BM_HTTPS_BIND: "127.0.0.1", BM_HTTPS_PORT: "18443", BETTER_AUTH_URL: "https://staging.laila26.test",
    BM_EVIDENCE_HOST_PATH: "/opt/laila26/evidence", BM_BACKUP_HOST_PATH: "/opt/laila26/backups", BM_RESTORE_HOST_PATH: "/opt/laila26/restore",
    BACKUP_AGE_IDENTITY_HOST_PATH: "/opt/laila26/secrets/identity", BM_MAIL_EGRESS_NETWORK: "laila26-staging-mail-egress"
  };
  for (const name of ["WEB", "WORKER", "OPS", "CADDY"]) {
    record["BM_" + name + "_DIGEST"] = "sha256:" + "c".repeat(64);
    record["BM_" + name + "_IMAGE"] = "synthetic/" + name.toLowerCase() + "@" + record["BM_" + name + "_DIGEST"];
  }
  const path = join(root, "candidate.env");
  const save = head => writeFile(path, Object.entries({ ...record, BM_MIGRATION_HEAD: head }).map(([key, value]) => key + "=" + value).join("\n") + "\n");
  const run = (...args) => spawnSync(process.execPath, [join(ops, "validate-release-record.mjs"), path, ...args], { encoding: "utf8" });
  await save(next); assert.equal(run().status, 0);
  await save(names.at(-1)); assert.notEqual(run().status, 0); assert.equal(run("--recovery").status, 0);
  for (const unapproved of ["056_unreviewed.sql", next.replace("synthetic", "forged")]) {
    await save(unapproved); assert.notEqual(run().status, 0); assert.notEqual(run("--recovery").status, 0);
  }
  assert.equal(spawnSync(process.execPath, [join(ops, "source-migration-head.mjs"), "historical-program-head", next]).status, 1);
  const after = String(names.length + 2).padStart(3, "0") + "_synthetic_later.sql"; await writeFile(join(migrations, after), "-- synthetic later source");
  assert.equal(spawnSync(process.execPath, [join(ops, "source-migration-head.mjs"), "historical-program-head", next]).status, 0);
  assert.equal((await readFile(join(ops, "source-migration-head.mjs"), "utf8")).includes(">= 246"), true);
});
