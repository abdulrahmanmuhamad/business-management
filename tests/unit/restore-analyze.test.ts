import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const source = readFileSync("infra/staging/ops/restore-verify.sh", "utf8");
const bash = process.platform === "win32" ? "C:/Program Files/Git/bin/bash.exe" : "/bin/bash";
const posix = (path: string) => path.replaceAll("\\", "/");

describe("restored database optimizer preparation", () => {
  it("runs ANALYZE after pg_restore against only the disposable database and preserves the parent target", () => {
    const first = source.indexOf("pg_restore --exit-on-error"), last = source.indexOf("restored_migration_identity=", first);
    expect(first).toBeGreaterThan(0); expect(last).toBeGreaterThan(first);
    const result = spawnSync(bash, ["-c", `set -Eeuo pipefail
restore_db=synthetic_disposable_restore
dump_file=synthetic_dump
export PGDATABASE=live_database_canary
pg_restore() { printf 'restored:%s\\n' "$*"; }
psql() { printf 'analyzed:%s:%s\\n' "$PGDATABASE" "$*" >&2; }
${source.slice(first, last)}
printf 'parent:%s\\n' "$PGDATABASE"
`], { encoding: "utf8" });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("--dbname=synthetic_disposable_restore");
    expect(result.stderr).toContain("analyzed:synthetic_disposable_restore:--no-password --set=ON_ERROR_STOP=1 --command=ANALYZE");
    expect(result.stdout).toContain("parent:live_database_canary");
  });

  it("an ANALYZE failure aborts the actual verifier before reconciliation and cleans its disposable target", () => {
    const root = mkdtempSync(join(tmpdir(), "bm-restore-analyze-")), ops = join(root, "ops"), restore = join(root, "restore"), log = join(root, "calls");
    try {
      mkdirSync(ops); mkdirSync(restore); writeFileSync(log, "");
      writeFileSync(join(root, "pg.env"), "PGDATABASE=live_database_canary\n");
      writeFileSync(join(ops, "configure-pg.mjs"), "// fixed synthetic environment already prepared\n");
      writeFileSync(join(ops, "validate-backup-manifest.mjs"), "// the manifest fixture has already been checked in its dedicated suite\n");
      const verifier = join(ops, "verify-backup.sh"); writeFileSync(verifier, "#!/usr/bin/env bash\nexit 0\n"); chmodSync(verifier, 0o755);
      const actual = source.replaceAll("/opt/bm/infra/staging/ops", posix(ops)).replaceAll("/tmp/pg.env", posix(join(root, "pg.env")))
        .replaceAll("/restore", posix(restore)).replaceAll("/backups", posix(join(root, "backups")));
      const script = join(root, "run.sh");
      writeFileSync(script, `#!/usr/bin/env bash
set -Eeuo pipefail
date() { echo 20261208123456; }
createdb() { printf 'create:%s\\n' "$*" >> "$CALLS"; }
pg_restore() { printf 'restore:%s\\n' "$*" >> "$CALLS"; }
dropdb() { printf 'drop:%s\\n' "$*" >> "$CALLS"; }
psql() {
  printf 'psql:%s:%s\\n' "$PGDATABASE" "$*" >> "$CALLS"
  if [[ "$*" == *ANALYZE* ]]; then return 23; fi
  if [[ "$*" == *"SELECT count(*) FROM pg_database"* ]]; then echo 0; return; fi
  echo UNEXPECTED_AFTER_ANALYZE >&2; return 91
}
age() {
  if [[ "$*" == *manifest.json.age* ]]; then printf '%s\\n' '{"migration_head":"245_synthetic.sql"}'; else printf synthetic-dump; fi
}
node() { "$REAL_NODE" "$@"; }
${actual}
`);
      const result = spawnSync(bash, [posix(script)], { encoding: "utf8", env: { ...process.env, CALLS: log, REAL_NODE: posix(process.execPath), BACKUP_SET: "20261208T120000Z-aaaaaaaaaaaa" } });
      expect(result.status).toBe(23);
      const calls = readFileSync(log, "utf8");
      expect(calls).toContain("--dbname=laila26_restore_verify_20261208123456");
      expect(calls).toContain("psql:laila26_restore_verify_20261208123456:--no-password --set=ON_ERROR_STOP=1 --command=ANALYZE");
      expect(calls).toContain("drop:--force -- laila26_restore_verify_20261208123456");
      expect(result.stderr).not.toContain("UNEXPECTED_AFTER_ANALYZE");
      expect(result.stdout).not.toContain("reconciliation passed");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
