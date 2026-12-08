import { spawnSync } from "node:child_process";
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { copySourceMigrationFixture } from "../support/source-migration-fixture";

const root = process.cwd();
const bash = process.platform === "win32" ? "C:/Program Files/Git/bin/bash.exe" : "/bin/bash";
const posixPath = (path: string) => path.replace(/^([A-Za-z]):\\/u, (_match, drive: string) => `/${drive.toLowerCase()}/`).replaceAll("\\", "/");
const candidateSha = "b".repeat(40);
const historicalSha = "d037c71d97e959bf47c278d582495aaac2f94b06";
const candidateHead = readdirSync("packages/database/migrations").filter(name => /^\d{3}_[a-z0-9_]+\.sql$/u.test(name)).sort().at(-1) ?? "";
const historicalHead = "055_v1_daily_operations_qa_remediation.sql";
const backupSet = `20260930T172652Z-${historicalSha.slice(0, 12)}`;

function releaseRecord(sha: string, head: string, legacy052 = false) {
  const digest = (value: string) => `sha256:${value.repeat(64)}`;
  return [
    "BM_RELEASE_FORMAT=laila26-staging-release-v2",
    `BM_RELEASE_SHA=${sha}`,
    `BM_MIGRATION_HEAD=${head}`,
    `BM_WEB_IMAGE=registry.invalid/web@${digest("a")}`,
    `BM_WEB_DIGEST=${digest("a")}`,
    `BM_WORKER_IMAGE=registry.invalid/worker@${digest("b")}`,
    `BM_WORKER_DIGEST=${digest("b")}`,
    `BM_OPS_IMAGE=registry.invalid/ops@${digest("c")}`,
    `BM_OPS_DIGEST=${digest("c")}`,
    `BM_CADDY_IMAGE=caddy:synthetic@${digest("d")}`,
    `BM_CADDY_DIGEST=${digest("d")}`,
    "BM_CADDYFILE=/opt/laila26/releases/Caddyfile",
    `BM_CADDYFILE_SHA256=${"e".repeat(64)}`,
    "COMPOSE_PROJECT_NAME=bm_qa_release",
    "STAGING_HOST=staging.laila26.test",
    "BM_HTTP_BIND=127.0.0.1", "BM_HTTP_PORT=18080",
    "BM_HTTPS_BIND=127.0.0.1", "BM_HTTPS_PORT=18443",
    "BETTER_AUTH_URL=https://staging.laila26.test",
    "BM_EVIDENCE_HOST_PATH=/opt/laila26/data/evidence",
    "BM_BACKUP_HOST_PATH=/opt/laila26/backups",
    "BM_RESTORE_HOST_PATH=/opt/laila26/restore",
    "BACKUP_AGE_IDENTITY_HOST_PATH=/opt/laila26/secrets/age-identity",
    ...(legacy052 ? [] : ["BM_MAIL_EGRESS_NETWORK=laila26-staging-mail-egress"])
  ].join("\n") + "\n";
}

function fixture() {
  const temporaryRoot = process.platform === "win32" ? join(root, ".local") : tmpdir();
  mkdirSync(temporaryRoot, { recursive: true });
  const directory = mkdtempSync(join(temporaryRoot, "qa-historical-restore-"));
  const staging = join(directory, "infra/staging"), bin = join(staging, "bin"), ops = join(staging, "ops");
  const candidate = join(directory, "candidate.env"), historical = join(directory, "historical.env");
  const secrets = join(directory, "secrets.env"), deployment = join(directory, "deployment.env");
  const dockerLog = join(directory, "docker.log"), imageLog = join(directory, "image.log");
  for (const path of [bin, ops]) mkdirSync(path, { recursive: true });
  copySourceMigrationFixture(root, directory);
  writeFileSync(join(directory, "package.json"), "{}\n");
  writeFileSync(join(staging, "compose.yaml"), "services: {}\n");
  for (const name of ["common.sh", "restore-verify.sh"]) copyFileSync(join(root, "infra/staging/bin", name), join(bin, name));
  for (const name of ["read-env-value.mjs", "validate-release-record.mjs"]) copyFileSync(join(root, "infra/staging/ops", name), join(ops, name));
  writeFileSync(candidate, releaseRecord(candidateSha, candidateHead));
  writeFileSync(historical, releaseRecord(historicalSha, historicalHead));
  writeFileSync(secrets, "# synthetic secrets only\n");
  writeFileSync(deployment, "COMPOSE_PROJECT_NAME=bm_qa_release\n");
  writeFileSync(dockerLog, ""); writeFileSync(imageLog, "");
  // Exercise the actual wrapper/common/record validators. Image inspection and
  // Compose execution are controlled mocks; genuine restore is a separate QA gate.
  const commonPath = join(bin, "common.sh");
  const common = readFileSync(commonPath, "utf8").replace(
    'env_value() { node "$STAGING_DIR/ops/read-env-value.mjs" "$1" "$2"; }',
    'env_value() { local line; while IFS= read -r line; do [[ "$line" == "$2="* ]] && { printf "%s\\n" "${line#*=}"; return; }; done < "$1"; return 1; }'
  );
  writeFileSync(commonPath, `node() { "$MOCK_NODE" "$@"; }\n${common}`);
  appendFileSync(commonPath, `
validate_release_images() {
  node "$STAGING_DIR/ops/validate-release-record.mjs" "$1" >/dev/null
  printf '%s\\n' "$1" >> "$MOCK_IMAGE_LOG"
  return "$MOCK_IMAGE_EXIT"
}
docker() {
  printf '%s\\n' "$@" >> "$MOCK_DOCKER_LOG"
  return "$MOCK_RESTORE_EXIT"
}
`);
  const cleanEnvironment = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !["path", "compose_project_name", "bm_staging_secrets_file", "bm_staging_deployment_file", "bm_release_file", "bm_release_store"].includes(name.toLowerCase())));
  const run = (args = [backupSet, "--historical-release", posixPath(historical)], extra: Record<string, string> = {}) => {
    const result = spawnSync(bash, ["-c", 'exec /bin/bash "$@"', "restore-test", posixPath(join(bin, "restore-verify.sh")), ...args], {
      encoding: "utf8", cwd: directory,
      env: {
        ...cleanEnvironment, PATH: "/usr/bin:/bin",
        BM_STAGING_SECRETS_FILE: posixPath(secrets), BM_STAGING_DEPLOYMENT_FILE: posixPath(deployment),
        BM_RELEASE_FILE: posixPath(candidate), BM_RELEASE_STORE: posixPath(directory),
        MOCK_NODE: posixPath(process.execPath), MOCK_DOCKER_LOG: posixPath(dockerLog), MOCK_IMAGE_LOG: posixPath(imageLog),
        MOCK_IMAGE_EXIT: "0", MOCK_RESTORE_EXIT: "0", ...extra
      }
    });
    if (result.error) throw result.error;
    return { ...result, calls: readFileSync(dockerLog, "utf8"), images: readFileSync(imageLog, "utf8") };
  };
  return { candidate, historical, run, remove: () => rmSync(directory, { recursive: true, force: true }) };
}

describe("bounded historical restore wrapper", () => {
  it.each([
    { sha: "6b321e3477aadf89f2b7b7727898f296a5a66fbd", head: "052_v1_controlled_user_enrollment.sql", legacy: true },
    { sha: historicalSha, head: "053_v1_daily_operations_readiness.sql", legacy: false },
    { sha: historicalSha, head: "054_v1_transaction_lifecycle.sql", legacy: false },
    { sha: historicalSha, head: historicalHead, legacy: false },
    { sha: historicalSha, head: "057_v1_operations_admin_ux_qa_remediation.sql", legacy: false },
    { sha: historicalSha, head: "058_employee_operations_defaults_and_schedule_picker.sql", legacy: false },
    { sha: historicalSha, head: "059_personal_entries_capability_ux.sql", legacy: false },
    { sha: historicalSha, head: "064_weekly_workforce_privacy_remediation.sql", legacy: false },
    { sha: "753e7c843629816a082087f11e1ddaae14a10232", head: "067_bm021_ebt_shift_contributions.sql", legacy: false }
  ])("selects candidate code and preserves historical identity $head", ({ sha, head, legacy }) => {
    const f = fixture();
    try {
      const historicalRecord = releaseRecord(sha, head, legacy);
      writeFileSync(f.historical, historicalRecord);
      const result = f.run([`20260930T172652Z-${sha.slice(0, 12)}`, "--historical-release", posixPath(f.historical)]);
      expect(result.status).toBe(0);
      expect(result.calls).toContain(`--env-file\n${posixPath(f.candidate)}\n`);
      expect(result.calls).not.toContain(posixPath(f.historical));
      expect(result.calls).toContain(`EXPECTED_RELEASE_SHA=${sha}\n`);
      expect(result.calls).toContain(`EXPECTED_MIGRATION_HEAD=${head}\n`);
      expect(result.calls).toContain("run\n--rm\n-T\n");
      expect(result.calls).toContain("restore-verify\n");
      expect(result.images.trim()).toBe(posixPath(f.candidate));
      expect(readFileSync(f.historical, "utf8")).toBe(historicalRecord);
    } finally { f.remove(); }
  });

  it("preserves same-release restore without identity overrides", () => {
    const f = fixture();
    try {
      const result = f.run([`20260930T172652Z-${candidateSha.slice(0, 12)}`]);
      expect(result.status).toBe(0);
      expect(result.calls).toContain("restore-verify\n");
      expect(result.calls).not.toContain("EXPECTED_RELEASE_SHA=");
    } finally { f.remove(); }
  });

  it.each(["COMPOSE_PROJECT_NAME", "STAGING_HOST", "BM_EVIDENCE_HOST_PATH", "BM_BACKUP_HOST_PATH", "BM_RESTORE_HOST_PATH", "BACKUP_AGE_IDENTITY_HOST_PATH"])("rejects a different historical %s", (name) => {
    const f = fixture();
    try {
      const record = releaseRecord(historicalSha, historicalHead);
      const value = name === "COMPOSE_PROJECT_NAME" ? "another_project" : name === "STAGING_HOST" ? "another.laila26.test" : "/opt/laila26/other";
      writeFileSync(f.historical, record.replace(new RegExp(`^${name}=.*$`, "mu"), `${name}=${value}`));
      const result = f.run();
      expect(result.status).toBe(1); expect(result.calls).toBe("");
    } finally { f.remove(); }
  });

  it.each(["malformed", "unsupported-head", "unapproved-073", "previous-072", "candidate-as-history", "missing", "wrong-backup", "extra-argument", "missing-argument", "unknown-mode", "wrong-project", "wrong-image", "historical-as-candidate"])("rejects %s before Compose execution", (scenario) => {
    const f = fixture();
    try {
      let args = [backupSet, "--historical-release", posixPath(f.historical)];
      let extra: Record<string, string> = {};
      if (scenario === "malformed") writeFileSync(f.historical, releaseRecord("not-a-sha", historicalHead));
      if (scenario === "unsupported-head") writeFileSync(f.historical, releaseRecord(historicalSha, "056_v1_operations_admin_ux.sql"));
      if (scenario === "candidate-as-history") writeFileSync(f.historical, releaseRecord(candidateSha, candidateHead));
      if (scenario === "unapproved-073") writeFileSync(f.historical, releaseRecord(historicalSha, "073_pnc_genuine_image_adapter.sql"));
      if (scenario === "previous-072") writeFileSync(f.historical, releaseRecord(historicalSha, "072_mg05_capture_security_invalidation.sql"));
      if (scenario === "missing") args[2] += ".absent";
      if (scenario === "wrong-backup") args[0] = "20260930T172652Z-aaaaaaaaaaaa";
      if (scenario === "extra-argument") args.push("unexpected");
      if (scenario === "missing-argument") args = [backupSet, "--historical-release"];
      if (scenario === "unknown-mode") args[1] = "--allow-anything";
      if (scenario === "wrong-project") extra = { COMPOSE_PROJECT_NAME: "another_project" };
      if (scenario === "wrong-image") extra = { MOCK_IMAGE_EXIT: "9" };
      if (scenario === "historical-as-candidate") writeFileSync(f.candidate, releaseRecord(historicalSha, historicalHead));
      const result = f.run(args, extra);
      expect(result.status).toBe(scenario === "wrong-image" ? 9 : 1); expect(result.calls).toBe("");
      if (["candidate-as-history", "previous-072"].includes(scenario)) expect(result.stderr).toContain("Historical restore requires a reviewed historical migration record.");
      if (scenario === "unapproved-073") expect(result.stderr).toContain("Release migration head is invalid.");
    } finally { f.remove(); }
  });

  it("propagates restore failure without reporting success", () => {
    const f = fixture();
    try {
      const result = f.run(undefined, { MOCK_RESTORE_EXIT: "9" });
      expect(result.status).toBe(9);
      expect(result.calls).toContain("restore-verify\n");
      expect(result.stdout).toBe("");
    } finally { f.remove(); }
  });

  it.each(["release", "head"])("keeps actual manifest %s mismatch rejection enabled", (field) => {
    const directory = mkdtempSync(join(tmpdir(), "qa-restore-manifest-"));
    try {
      const manifest = join(directory, "manifest.json");
      writeFileSync(manifest, JSON.stringify({
        format: "laila26-staging-backup-v2", backup_set: backupSet, release_sha: historicalSha, migration_head: historicalHead,
        boundary: { started_at: "2026-09-30T17:26:52Z", completed_at: "2026-09-30T17:27:00Z", writers_quiesced: true },
        evidence_tree: { sha256: "e".repeat(64), file_count: 1 },
        artifacts: [{ name: "database.dump.age", sha256: "c".repeat(64), size_bytes: 1 }, { name: "private-evidence.tar.gz.age", sha256: "d".repeat(64), size_bytes: 1 }]
      }));
      const run = (releaseSha: string, head: string) => spawnSync(process.execPath, [join(root, "infra/staging/ops/validate-backup-manifest.mjs"), manifest], {
        encoding: "utf8", env: { ...process.env, BACKUP_SET: backupSet, EXPECTED_RELEASE_SHA: releaseSha, EXPECTED_MIGRATION_HEAD: head }
      });
      expect(run(historicalSha, historicalHead).status).toBe(0);
      const result = run(field === "release" ? candidateSha : historicalSha, field === "head" ? candidateHead : historicalHead);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(field === "release" ? "Backup release does not match the expected release." : "Backup migration head does not match the expected head.");
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
});
