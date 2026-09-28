import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(path, "utf8");
const compose = read("infra/staging/compose.yaml");

describe("V1 staging deployment R1 remediation", () => {
  it("pins every external base and records canonical OCI provenance", () => {
    for (const file of ["web", "worker", "ops"]) {
      const dockerfile = read(`infra/docker/${file}.Dockerfile`);
      expect(dockerfile).toMatch(/ARG NODE_IMAGE=node:[^\s]+@sha256:[0-9a-f]{64}/u);
      expect(dockerfile).toContain('org.opencontainers.image.source="https://github.com/abdulrahmanmuhamad/business-management"');
    }
    expect(compose).toContain("BM_CADDY_IMAGE:?set BM_CADDY_IMAGE");
    expect(read("infra/staging/ops/build-digest.mjs")).toContain("containerimage.digest");
    expect(read("infra/staging/ops/validate-release-record.mjs")).toContain("endsWith");
    expect(read("infra/staging/bin/build.sh")).toContain("BM_SOURCE_ARCHIVE_SHA256");
    expect(read("infra/staging/bin/build.sh")).toContain("Working tree does not match the authenticated source archive");
    expect(read("infra/staging/bin/preflight.sh")).toContain("Archive-mode preflight requires the exact release identity");
  });

  it("makes the immutable public Caddy configuration readable through its bind mount", () => {
    const build = read("infra/staging/bin/build.sh");
    expect(build).toContain('install -d -m 0755 -- "$record_dir"');
    expect(build).toContain('install -m 0444 -- "$caddy_source" "$record_dir/Caddyfile"');
    expect(build).toContain('chmod 0600 "$release_tmp"');
  });

  it("uses a pending release and promotes bookkeeping only after health and smoke", () => {
    const deploy = read("infra/staging/bin/deploy.sh");
    expect(deploy.indexOf('pending="$RELEASE_STORE/pending.env"')).toBeLessThan(deploy.indexOf('mv -- "$pending" "$current"'));
    expect(deploy.indexOf('"$SCRIPT_DIR/health-check.sh"')).toBeLessThan(deploy.indexOf('mv -- "$pending" "$current"'));
    expect(deploy.indexOf('"$SCRIPT_DIR/smoke-test.sh"')).toBeLessThan(deploy.indexOf('mv -- "$pending" "$current"'));
    for (const stage of ["start", "health", "smoke"]) expect(deploy).toContain(`BM_DEPLOY_FAIL_STAGE:-}" != ${stage}`);
    expect(deploy).toContain("restore_former");
    expect(read("infra/staging/bin/rollback.sh")).toContain("up --no-deps");
  });

  it("backs up populated state even after PostgreSQL was stopped and blocks migration on failure", () => {
    const deploy = read("infra/staging/bin/deploy.sh");
    expect(deploy).toContain('up --detach --wait --wait-timeout 180 postgres');
    expect(deploy).toContain("EXISTS (SELECT 1 FROM pg_class");
    expect(deploy.indexOf('"$SCRIPT_DIR/backup.sh"')).toBeLessThan(deploy.indexOf("provision-roles migrate web worker caddy"));
    expect(deploy).toContain("state is empty");
  });

  it("quiesces all writers across the database/evidence backup boundary", () => {
    const backup = read("infra/staging/bin/backup.sh");
    expect(backup).toContain("web|worker|caddy|migrate|provision-roles|bootstrap-tool");
    expect(backup).toContain("BACKUP_WRITERS_QUIESCED=true");
    expect(backup).toContain("backup-verify");
    expect(backup).toContain("restore_state");
  });

  it("makes health and status observational through a read-only role", () => {
    expect(read("infra/staging/bin/health-check.sh")).toContain("migration-status");
    expect(read("infra/staging/bin/status.sh")).toContain("migration-status");
    expect(read("infra/staging/bin/health-check.sh")).not.toContain("run --rm migrate");
    expect(read("infra/staging/bin/status.sh")).not.toContain("writeFileSync");
    expect(read("infra/staging/ops/finalize-runtime-grants.mjs")).toContain("bm_observer");
  });

  it("hardens PostgreSQL storage and disconnects backup verification from networks", () => {
    const postgres = compose.split("  postgres:")[1]?.split("  provision-roles:")[0] ?? "";
    const verify = compose.split("  backup-verify:")[1]?.split("  restore-verify:")[0] ?? "";
    expect(postgres).toContain("read_only: true");
    expect(postgres).toContain("/var/run/postgresql");
    expect(verify).toContain("network_mode: none");
  });

  it("uses an age-authenticated exact backup manifest and strict disposable cleanup", () => {
    expect(read("infra/staging/ops/backup.sh")).toContain("manifest.json.age");
    expect(read("infra/staging/ops/verify-backup.sh")).toContain("exactly three encrypted artifacts");
    const restore = read("infra/staging/ops/restore-verify.sh");
    expect(restore).toContain("trap on_exit EXIT");
    expect(restore).toContain("dropdb --force");
    expect(restore).not.toMatch(/dropdb[^\n]+\|\| true/u);
    expect(restore).toContain("reconcile-restored-evidence.mjs");
  });

  it("makes the private recovery identity readable only by the operations principal", () => {
    const preflight = read("infra/staging/bin/preflight.sh");
    expect(preflight).toContain(`stat -c '%a' "$identity")" = 640`);
    expect(preflight).toContain(`stat -c '%U' "$identity")" = "$expected_owner"`);
    expect(preflight).toContain(`stat -c '%g' "$identity")" = 10001`);
    for (const service of ["backup-verify", "restore-verify"]) {
      const definition = compose.split(`  ${service}:`)[1]?.split(/^  [a-z]/mu)[0] ?? "";
      expect(definition).toContain("BACKUP_AGE_IDENTITY_HOST_PATH");
      expect(definition).toContain("read_only: true");
    }
  });

  it("rejects renamed, duplicate, omitted and unexpected manifest identities", () => {
    const directory = mkdtempSync(join(tmpdir(), "bm-manifest-"));
    const path = join(directory, "manifest.json");
    const valid = { format: "laila26-staging-backup-v2", backup_set: "20260927T120000Z-123456789abc", release_sha: "a".repeat(40), migration_head: "052_v1_controlled_user_enrollment.sql", boundary: { started_at: "2026-09-27T12:00:00Z", completed_at: "2026-09-27T12:00:01Z", writers_quiesced: true }, evidence_tree: { sha256: "b".repeat(64), file_count: 0 }, artifacts: [{ name: "database.dump.age", sha256: "c".repeat(64), size_bytes: 1 }, { name: "private-evidence.tar.gz.age", sha256: "d".repeat(64), size_bytes: 1 }] };
    try {
      for (const mutation of [
        { ...valid, backup_set: "20260927T120000Z-deadbeefdead" },
        { ...valid, artifacts: [valid.artifacts[0]] },
        { ...valid, artifacts: [valid.artifacts[0], valid.artifacts[0]] },
        { ...valid, artifacts: [...valid.artifacts, { name: "extra.age", sha256: "e".repeat(64), size_bytes: 1 }] }
      ]) {
        writeFileSync(path, JSON.stringify(mutation));
        const result = spawnSync(process.execPath, ["infra/staging/ops/validate-backup-manifest.mjs", path], { encoding: "utf8", env: { ...process.env, BACKUP_SET: valid.backup_set } });
        expect(result.status).not.toBe(0);
      }
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  it("enforces the same bounded bootstrap-file checks in every wrapper", () => {
    for (const action of ["provision", "run", "revoke"]) expect(read(`infra/staging/bin/bootstrap-${action}.sh`)).toContain('validate_bootstrap_file "$bootstrap_file"');
    const common = read("infra/staging/bin/common.sh");
    expect(common).toContain("test ! -L");
    expect(common).toContain("stat -c '%a'");
    expect(common).toContain("realpath");
  });

  it("provides executable scheduled backup, retention, status and local alert paths", () => {
    for (const file of ["install-schedules.sh", "remove-schedules.sh", "schedule-status.sh", "scheduled-backup.sh", "alert-check.sh"]) expect(read(`infra/staging/bin/${file}`).length).toBeGreaterThan(100);
    expect(read("infra/staging/bin/alert-check.sh")).toContain("systemd-cat");
  });
});
