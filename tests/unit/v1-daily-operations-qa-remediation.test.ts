import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

const root = process.cwd();
const validator = join(root, "infra/staging/ops/validate-release-record.mjs");
const bash = process.platform === "win32" ? "C:\\Program Files\\Git\\bin\\bash.exe" : "/bin/bash";
const digest = (value: string) => `sha256:${value.repeat(64)}`;
const posixPath = (path: string) => path.replace(/^([A-Za-z]):\\/u, (_match, drive: string) => `/${drive.toLowerCase()}/`).replaceAll("\\", "/");

function releaseRecord(releaseSha: string, migrationHead: string, label: string, legacy052 = false) {
  const fields = [
    "BM_RELEASE_FORMAT=laila26-staging-release-v2",
    `BM_RELEASE_SHA=${releaseSha}`,
    `BM_MIGRATION_HEAD=${migrationHead}`,
    `BM_WEB_IMAGE=registry.invalid/${label}-web@${digest("a")}`,
    `BM_WEB_DIGEST=${digest("a")}`,
    `BM_WORKER_IMAGE=registry.invalid/${label}-worker@${digest("b")}`,
    `BM_WORKER_DIGEST=${digest("b")}`,
    `BM_OPS_IMAGE=registry.invalid/${label}-ops@${digest("c")}`,
    `BM_OPS_DIGEST=${digest("c")}`,
    `BM_CADDY_IMAGE=caddy:synthetic@${digest("d")}`,
    `BM_CADDY_DIGEST=${digest("d")}`,
    "BM_CADDYFILE=/opt/laila26/releases/Caddyfile",
    `BM_CADDYFILE_SHA256=${"e".repeat(64)}`,
    "COMPOSE_PROJECT_NAME=bm_qa_release",
    "STAGING_HOST=staging.laila26.test",
    "BM_HTTP_BIND=127.0.0.1",
    "BM_HTTP_PORT=18080",
    "BM_HTTPS_BIND=127.0.0.1",
    "BM_HTTPS_PORT=18443",
    "BETTER_AUTH_URL=https://staging.laila26.test",
    "BM_EVIDENCE_HOST_PATH=/opt/laila26/data/evidence",
    "BM_BACKUP_HOST_PATH=/opt/laila26/backups",
    "BM_RESTORE_HOST_PATH=/opt/laila26/restore",
    "BACKUP_AGE_IDENTITY_HOST_PATH=/opt/laila26/secrets/age-identity"
  ];
  if (!legacy052) fields.push("BM_MAIL_EGRESS_NETWORK=laila26-staging-mail-egress");
  return fields.join("\n") + "\n";
}

describe("V1 daily-operations focused QA remediation", () => {
  it("keeps candidate validation strict while bounding historical recovery identities", () => {
    const directory = mkdtempSync(join(tmpdir(), "bm-release-modes-"));
    const candidate = join(directory, "candidate.env");
    const candidateWithoutMailEgress = join(directory, "candidate-without-mail-egress.env");
    const historical = join(directory, "historical.env");
    const fabricatedHistorical = join(directory, "fabricated-historical.env");
    const mismatchedHistorical = join(directory, "mismatched-historical.env");
    const historical053 = join(directory, "historical-053.env");
    const unsupported = join(directory, "unsupported.env");
    try {
      writeFileSync(candidate, releaseRecord("b".repeat(40), "246_location_licenses.sql", "candidate"));
      writeFileSync(candidateWithoutMailEgress, releaseRecord("b".repeat(40), "246_location_licenses.sql", "candidate", true));
      writeFileSync(historical, releaseRecord("6b321e3477aadf89f2b7b7727898f296a5a66fbd", "052_v1_controlled_user_enrollment.sql", "old", true));
      writeFileSync(fabricatedHistorical, releaseRecord("6b321e3477aadf89f2b7b7727898f296a5a66fbd", "052_v1_controlled_user_enrollment.sql", "old"));
      writeFileSync(mismatchedHistorical, releaseRecord("a".repeat(40), "052_v1_controlled_user_enrollment.sql", "old", true));
      writeFileSync(historical053, releaseRecord("d".repeat(40), "053_v1_daily_operations_readiness.sql", "old-053"));
      writeFileSync(unsupported, releaseRecord("c".repeat(40), "056_unreviewed.sql", "unsupported"));
      const run = (path: string, ...args: string[]) => spawnSync(process.execPath, [validator, path, ...args], { encoding: "utf8" });
      expect(run(candidate).status).toBe(0);
      const validCandidate = readFileSync(candidate, "utf8");
      for (const [from, to, reason] of [
        ["BM_RELEASE_SHA=" + "b".repeat(40), "BM_RELEASE_SHA=wrong", "Release identity is invalid."],
        [`BM_WEB_IMAGE=registry.invalid/candidate-web@${digest("a")}`, `BM_WEB_IMAGE=registry.invalid/candidate-web@${digest("f")}`, "WEB image is not bound to its digest."],
        ["246_location_licenses.sql", "245_intent_where_author_worked.sql", "Release migration head is invalid."],
        ["246_location_licenses.sql", "247_unreviewed.sql", "Release migration head is invalid."],
        ["246_location_licenses.sql", "073_pnc_genuine_image_adapter.sql", "Release migration head is invalid."],
        ["246_location_licenses.sql", "072_mg05_capture_security_invalidation.sql", "Release migration head is invalid."]
      ] as const) {
        writeFileSync(candidate, validCandidate.replace(from, to));
        const rejected = run(candidate);
        expect(rejected.status).not.toBe(0);
        expect(rejected.stderr).toContain(reason);
        expect(rejected.stderr).not.toContain("missing or unexpected fields");
      }
      writeFileSync(candidate, validCandidate);
      expect(run(candidate, "--recovery").status).toBe(0); // same-release restore
      writeFileSync(unsupported, releaseRecord("b".repeat(40), "245_intent_where_author_worked.sql", "previous"));
      expect(run(unsupported).status).not.toBe(0);
      expect(run(unsupported, "--recovery").status).toBe(0);
      writeFileSync(unsupported, releaseRecord("6eee7a84e65551233a5df3bb7248b9e8cacce02e", "095_bounded_dashboard_period.sql", "previous"));
      expect(run(unsupported).status).not.toBe(0);
      expect(run(unsupported, "--recovery").status).toBe(0);
      writeFileSync(unsupported, releaseRecord("e949914a4af12daf0bac0d656b3cbee2ee633f44", "097_day_scoped_operation_heads.sql", "previous"));
      expect(run(unsupported).status).not.toBe(0);
      expect(run(unsupported, "--recovery").status).toBe(0);
      writeFileSync(unsupported, releaseRecord("c".repeat(40), "072_mg05_capture_security_invalidation.sql", "previous"));
      expect(run(unsupported, "--recovery").status).toBe(0); // preserve previous support
      writeFileSync(unsupported, releaseRecord("c".repeat(40), "073_pnc_genuine_image_adapter.sql", "unapproved"));
      const unapproved = run(unsupported, "--recovery");
      expect(unapproved.status).not.toBe(0);
      expect(unapproved.stderr).toContain("Release migration head is invalid.");
      writeFileSync(unsupported, releaseRecord("c".repeat(40), "056_unreviewed.sql", "unsupported"));
      expect(run(candidateWithoutMailEgress).status).not.toBe(0);
      expect(run(historical).status).not.toBe(0);
      expect(run(historical, "--recovery").status).toBe(0);
      expect(run(fabricatedHistorical, "--recovery").status).not.toBe(0);
      expect(run(mismatchedHistorical, "--recovery").status).not.toBe(0);
      expect(run(historical053).status).not.toBe(0);
      expect(run(historical053, "--recovery").status).toBe(0);
      expect(run(unsupported, "--recovery").status).not.toBe(0);
      writeFileSync(historical, releaseRecord("wrong", "052_v1_controlled_user_enrollment.sql", "old", true));
      expect(run(historical, "--recovery").status).not.toBe(0);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("rejects a structurally valid current record when image revision differs from its SHA", () => {
    const directory = mkdtempSync(join(tmpdir(), "bm-current-provenance-"));
    try {
      const record = join(directory, "candidate.env");
      writeFileSync(record, releaseRecord("b".repeat(40), "246_location_licenses.sql", "candidate"));
      // Execute actual common.sh identity checks with synthetic local image
      // inspection and public Caddyfile hash. No Docker daemon is contacted.
      const script = `source "$1"
# Synthetic plain env fixture: use the same value extraction in-process so
# repeated Windows Node startups do not consume the fixed behavioral budget.
env_value() { local line; while IFS= read -r line; do [[ "$line" == "$2="* ]] && { printf '%s\\n' "${"${line#*=}"}"; return; }; done < "$1"; return 1; }
sha256sum() { printf '%s  file\\n' '${"e".repeat(64)}'; }
docker() {
  if [[ "$*" == *org.opencontainers.image.source* ]]; then
    echo https://github.com/abdulrahmanmuhamad/business-management
  elif [[ "$*" == *org.opencontainers.image.revision* ]]; then
    echo "$TEST_IMAGE_REVISION"
  fi
}
validate_release_images "$2"
`;
      for (const revision of ["b".repeat(40), "a".repeat(40)]) {
        const result = spawnSync(bash, ["-c", script, "provenance-test", posixPath(join(root, "infra/staging/bin/common.sh")), posixPath(record)], {
          encoding: "utf8", env: { ...process.env, TEST_IMAGE_REVISION: revision }
        });
        expect(result.status).toBe(revision === "b".repeat(40) ? 0 : 1);
        if (revision !== "b".repeat(40)) expect(result.stderr).toContain("Application image provenance mismatch.");
      }
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  it.each([0, 9])("runs the actual historical deploy/backup chain with verifier exit %i", (verificationExit) => {
    const temporaryRoot = process.platform === "win32" ? join(root, ".local") : tmpdir();
    mkdirSync(temporaryRoot, { recursive: true });
    const directory = mkdtempSync(join(temporaryRoot, "qa-deploy-old-release-"));
    const staging = join(directory, "infra", "staging");
    const bin = join(staging, "bin");
    const ops = join(staging, "ops");
    const releaseStore = join(directory, "releases");
    const candidate = join(directory, "candidate.env");
    const secrets = join(directory, "secrets.env");
    const deployment = join(directory, "deployment.env");
    const dockerLog = join(directory, "docker.log");
    const validatorLog = join(directory, "validator.log");
    const candidateSha = "b".repeat(40), oldSha = "6b321e3477aadf89f2b7b7727898f296a5a66fbd";
    try {
      for (const path of [bin, ops, releaseStore]) mkdirSync(path, { recursive: true });
      writeFileSync(join(directory, "package.json"), "{}\n");
      writeFileSync(join(staging, "compose.yaml"), "services: {}\n");
      for (const name of ["deploy.sh", "backup.sh", "common.sh"]) {
        copyFileSync(join(root, "infra", "staging", "bin", name), join(bin, name));
        chmodSync(join(bin, name), 0o755);
      }
      const copiedDeploy=join(bin,"deploy.sh");
      writeFileSync(copiedDeploy,readFileSync(copiedDeploy,"utf8").replace(
        '"$SCRIPT_DIR/preflight.sh"',
        // The copied preflight contains only common.sh plus require_files. Call
        // the same real helper in-process so Windows process startup cannot
        // consume this test's fixed five-second behavioral budget.
        'require_files'
      ));
      const copiedCommon=join(bin,"common.sh");
      writeFileSync(copiedCommon,readFileSync(copiedCommon,"utf8").replace(
        'env_value() { node "$STAGING_DIR/ops/read-env-value.mjs" "$1" "$2"; }',
        'env_value() { local line; while IFS= read -r line; do [[ "$line" == "$2="* ]] && { printf "%s\\n" "${line#*=}"; return; }; done < "$1"; return 1; }'
      ));
      for (const name of ["read-env-value.mjs", "validate-release-record.mjs", "verify-backup.sh"]) {
        copyFileSync(join(root, "infra", "staging", "ops", name), join(ops, name));
      }
      writeFileSync(join(bin, "preflight.sh"), `#!/usr/bin/env bash\nset -Eeuo pipefail\nsource "$(cd -- "$(dirname -- "${"${BASH_SOURCE[0]}"}")" && pwd -P)/common.sh"\nrequire_files\n`);
      chmodSync(join(bin, "preflight.sh"), 0o755);
      writeFileSync(candidate, releaseRecord(candidateSha, "246_location_licenses.sql", "candidate"));
      writeFileSync(join(releaseStore, "current.env"), releaseRecord(oldSha, "052_v1_controlled_user_enrollment.sql", "old", true));
      writeFileSync(secrets, "POSTGRES_DATABASE=synthetic\n");
      writeFileSync(deployment, "COMPOSE_PROJECT_NAME=bm_qa_release\nBM_MAIL_EGRESS_NETWORK=laila26-staging-mail-egress\n");
      const wrapper = join(directory, "run-deploy.sh");
      writeFileSync(wrapper, `#!/usr/bin/env bash
set -Eeuo pipefail
install() {
  if [[ " $* " == *" -d "* ]]; then return; fi
  local source="${"${@: -2:1}"}" target="${"${@: -1}"}" line
  : > "$target"
  while IFS= read -r line || [[ -n "$line" ]]; do printf '%s\\n' "$line" >> "$target"; done < "$source"
}
sha256sum() { printf '%s  %s\\n' '${"e".repeat(64)}' "${"$1"}"; }
cut() { local line; IFS= read -r line; printf '%s\\n' "${"${line%% *}"}"; }
grep() { return 1; }
date() { printf '%s\\n' '2026-09-29T12:00:00Z'; }
sed() {
  local line prefix='Encrypted coordinated backup set created: '
  while IFS= read -r line; do [[ "$line" == "$prefix"* ]] && printf '%s\\n' "${"${line#$prefix}"}"; done
}
node() {
  if [[ "${"${1:-}"}" == *validate-release-record.mjs ]]; then
    printf '%s\\n' "$*" >> "$MOCK_VALIDATOR_LOG"
    if [[ "$*" == *"current.env --recovery"* && ! -e "$MOCK_RECOVERY_VALIDATED" ]]; then command node "$@"; : > "$MOCK_RECOVERY_VALIDATED"; fi
  else command node "$@"; fi
}
docker() {
  printf '%s\\n' "$*" >> "$MOCK_DOCKER_LOG"
  if [[ "$*" == *"image inspect --format"* ]]; then
    if [[ "$*" == *"org.opencontainers.image.source"* ]]; then echo 'https://github.com/abdulrahmanmuhamad/business-management'
    elif [[ "${"${@: -1}"}" == *old-* ]]; then echo "$OLD_RELEASE_SHA"
    else echo "$CANDIDATE_RELEASE_SHA"; fi
  elif [[ "$*" == *"exec -T postgres psql"* ]]; then echo yes
  elif [[ "$*" == *"run --rm -T --entrypoint /bin/bash backup-verify -s --"* ]]; then
    [[ "$(< /dev/stdin)" == "$(< "$MOCK_VERIFIER_SCRIPT")" ]] || return 1
    return "$MOCK_VERIFY_EXIT"
  elif [[ "$*" == *"run --rm backup"* ]]; then echo "Encrypted coordinated backup set created: 20260929T120000Z-${oldSha.slice(0,12)}"; fi
}
export -f install sha256sum cut grep date sed node docker
source '${posixPath(join(bin, "deploy.sh"))}'
`);
      const inheritedEnvironment=Object.fromEntries(Object.entries(process.env)
        .filter(([name])=>name.toLowerCase()!=="path"));
      const commandPath=`${posixPath(dirname(process.execPath))}:/usr/bin:/bin`;
      const result = spawnSync(bash, [posixPath(wrapper)], {
        cwd: directory,
        encoding: "utf8",
        env: {
          ...inheritedEnvironment,
          PATH: commandPath,
          BM_RELEASE_FILE: posixPath(candidate),
          BM_RELEASE_STORE: posixPath(releaseStore),
          BM_STAGING_SECRETS_FILE: posixPath(secrets),
          BM_STAGING_DEPLOYMENT_FILE: posixPath(deployment),
          BM_DEPLOY_FAIL_STAGE: "start",
          // Keep the actual lifecycle lock inside this disposable fixture, including nested backup calls.
          BM_LIFECYCLE_LOCK: posixPath(join(directory, "lifecycle.lock")),
          BM_LIFECYCLE_LOCK_HELD: "",
          MOCK_DOCKER_LOG: posixPath(dockerLog),
          MOCK_VERIFIER_SCRIPT: posixPath(join(ops, "verify-backup.sh")),
          MOCK_VERIFY_EXIT: String(verificationExit),
          MOCK_VALIDATOR_LOG: posixPath(validatorLog),
          MOCK_RECOVERY_VALIDATED: posixPath(join(directory, "recovery-validated")),
          CANDIDATE_RELEASE_SHA: candidateSha,
          OLD_RELEASE_SHA: oldSha
        }
      });
      if (result.error) throw new Error(`Failed to launch Bash at ${bash}: ${result.error.message}`, { cause: result.error });
      const output = `${result.stdout}${result.stderr}`;
      expect(result.status).toBe(verificationExit === 0 ? 1 : verificationExit);
      if (verificationExit === 0) {
        expect(output).toContain("Coordinated backup and offline authentication verification passed");
        expect(output).toContain("Injected start failure.");
      } else {
        expect(output).not.toContain("Coordinated backup and offline authentication verification passed");
        expect(output).not.toContain("Injected start failure.");
      }
      expect(output).not.toContain("Release migration head is invalid");
      const calls = readFileSync(dockerLog, "utf8");
      expect(calls).toContain("run --rm backup");
      expect(calls).toContain("run --rm -T --entrypoint /bin/bash backup-verify -s --");
      expect(calls).not.toContain("postgres provision-roles migrate web worker caddy");
      const validations=readFileSync(validatorLog,"utf8");
      expect(validations).toContain(`${posixPath(candidate)}`);
      expect(validations).toMatch(/current\.env --recovery/u);
      expect(readFileSync(join(directory, "recovery-validated"), "utf8")).toBe("");
      expect(readFileSync(join(releaseStore, "current.env"), "utf8")).not.toContain("BM_MAIL_EGRESS_NETWORK");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
