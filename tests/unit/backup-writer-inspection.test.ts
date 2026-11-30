import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// Post-#240 audit CP17: infra/staging/bin/backup.sh runs here against a stub common.sh whose `compose` logs each
// call and answers `ps` from a script, so the writer handling is exercised as written.
function run(psAnswers: ("fail" | string)[]) {
  const dir = mkdtempSync(join(tmpdir(), "bm-backup-"));
  copyFileSync("infra/staging/bin/backup.sh", join(dir, "backup.sh"));
  writeFileSync(join(dir, "answers"), psAnswers.join("\n---\n"));
  writeFileSync(join(dir, "common.sh"), `
STAGING_DIR="${dir}"; LOG="${dir}/calls"; : > "$LOG"; echo 0 > "${dir}/count"
lifecycle_lock() { :; }
require_files() { :; }
record_backup_verified() { echo "verified $1" >> "$LOG"; }
compose() {
  echo "$*" >> "$LOG"
  case "$*" in
    "ps --status running --services")
      n=$(( $(cat "${dir}/count") + 1 )); echo "$n" > "${dir}/count"; answer="$(awk -v RS='\\n---\\n' -v k="$n" 'NR == k' "${dir}/answers")"
      if test "$answer" = fail; then return 1; fi; printf '%s\\n' "$answer" ;;
    "--profile operations run --rm backup") echo "Encrypted coordinated backup set created: 20261130T120000Z-0123456789ab" ;;
    *) : ;;
  esac
}
`);
  mkdirSync(join(dir, "ops")); writeFileSync(join(dir, "ops", "verify-backup.sh"), "");
  let status = 0;
  try { execFileSync("bash", [join(dir, "backup.sh")], { stdio: "pipe", env: { ...process.env, PATH: process.env.PATH } }); }
  catch (error) { status = (error as { status: number }).status; }
  return { status, calls: readFileSync(join(dir, "calls"), "utf8").trim().split("\n").filter(Boolean) };
}

describe("backup stops when it cannot tell which writers are running", () => {
  it("refuses before stopping or capturing when the first inspection fails", () => {
    const { status, calls } = run(["fail"]);
    expect(status).not.toBe(0);
    expect(calls.some((c) => c.startsWith("stop"))).toBe(false);
    expect(calls.some((c) => c.includes("run --rm backup"))).toBe(false);
    expect(calls.some((c) => c.startsWith("verified"))).toBe(false);
  });
  it("refuses to capture when the check after stopping fails, and starts again only what it stopped", () => {
    const { status, calls } = run(["web\nworker\npostgres", "fail"]);
    expect(status).not.toBe(0);
    expect(calls).toContain("stop --timeout 30 web worker");
    expect(calls.some((c) => c.includes("run --rm backup"))).toBe(false);
    expect(calls.at(-1)).toBe("start web worker");
  });
  it("captures, verifies and starts the writers again when both inspections succeed", () => {
    const { status, calls } = run(["web\nworker\npostgres", "postgres"]);
    expect(status).toBe(0);
    expect(calls).toContain("--profile operations run --rm backup");
    expect(calls).toContain("verified 20261130T120000Z-0123456789ab");
    expect(calls.at(-1)).toBe("start web worker");
  });
  it("with no writers running, captures without stopping or starting anything", () => {
    const { status, calls } = run(["postgres", "postgres"]);
    expect(status).toBe(0);
    expect(calls.some((c) => c.startsWith("stop") || c.startsWith("start"))).toBe(false);
  });
});
