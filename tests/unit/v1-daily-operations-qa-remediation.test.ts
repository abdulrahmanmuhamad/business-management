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

function releaseRecord(releaseSha: string, migrationHead: string, label: string) {
  return [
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
    "BACKUP_AGE_IDENTITY_HOST_PATH=/opt/laila26/secrets/age-identity",
    "BM_MAIL_EGRESS_NETWORK=laila26-staging-mail-egress"
  ].join("\n") + "\n";
}

describe("V1 daily-operations focused QA remediation", () => {
  it("keeps candidate validation strict while bounding historical recovery identities", () => {
    const directory = mkdtempSync(join(tmpdir(), "bm-release-modes-"));
    const candidate = join(directory, "candidate.env");
    const historical = join(directory, "historical.env");
    const historical053 = join(directory, "historical-053.env");
    const unsupported = join(directory, "unsupported.env");
    try {
      writeFileSync(candidate, releaseRecord("b".repeat(40), "055_v1_daily_operations_qa_remediation.sql", "candidate"));
      writeFileSync(historical, releaseRecord("a".repeat(40), "052_v1_controlled_user_enrollment.sql", "old"));
      writeFileSync(historical053, releaseRecord("d".repeat(40), "053_v1_daily_operations_readiness.sql", "old-053"));
      writeFileSync(unsupported, releaseRecord("c".repeat(40), "056_unreviewed.sql", "unsupported"));
      const run = (path: string, ...args: string[]) => spawnSync(process.execPath, [validator, path, ...args], { encoding: "utf8" });
      expect(run(candidate).status).toBe(0);
      expect(run(historical).status).not.toBe(0);
      expect(run(historical, "--recovery").status).toBe(0);
      expect(run(historical053).status).not.toBe(0);
      expect(run(historical053, "--recovery").status).toBe(0);
      expect(run(unsupported, "--recovery").status).not.toBe(0);
      writeFileSync(historical, releaseRecord("wrong", "052_v1_controlled_user_enrollment.sql", "old"));
      expect(run(historical, "--recovery").status).not.toBe(0);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("runs the actual deploy to backup to common validation chain for a populated 052 release", () => {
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
    const candidateSha = "b".repeat(40), oldSha = "a".repeat(40);
    try {
      for (const path of [bin, ops, releaseStore]) mkdirSync(path, { recursive: true });
      writeFileSync(join(directory, "package.json"), "{}\n");
      writeFileSync(join(staging, "compose.yaml"), "services: {}\n");
      for (const name of ["deploy.sh", "backup.sh", "common.sh"]) {
        copyFileSync(join(root, "infra", "staging", "bin", name), join(bin, name));
        chmodSync(join(bin, name), 0o755);
      }
      const copiedCommon=join(bin,"common.sh");
      writeFileSync(copiedCommon,readFileSync(copiedCommon,"utf8").replace(
        'env_value() { node "$STAGING_DIR/ops/read-env-value.mjs" "$1" "$2"; }',
        'env_value() { sed -n "s/^$2=//p" "$1"; }'
      ));
      for (const name of ["read-env-value.mjs", "validate-release-record.mjs"]) {
        copyFileSync(join(root, "infra", "staging", "ops", name), join(ops, name));
      }
      writeFileSync(join(bin, "preflight.sh"), `#!/usr/bin/env bash\nset -Eeuo pipefail\nsource "$(cd -- "$(dirname -- "${"${BASH_SOURCE[0]}"}")" && pwd -P)/common.sh"\nrequire_files\n`);
      chmodSync(join(bin, "preflight.sh"), 0o755);
      writeFileSync(candidate, releaseRecord(candidateSha, "055_v1_daily_operations_qa_remediation.sql", "candidate"));
      writeFileSync(join(releaseStore, "current.env"), releaseRecord(oldSha, "052_v1_controlled_user_enrollment.sql", "old"));
      writeFileSync(secrets, "POSTGRES_DATABASE=synthetic\n");
      writeFileSync(deployment, "COMPOSE_PROJECT_NAME=bm_qa_release\n");
      const wrapper = join(directory, "run-deploy.sh");
      writeFileSync(wrapper, `#!/usr/bin/env bash
set -Eeuo pipefail
install() {
  if [[ " $* " == *" -d "* ]]; then mkdir -p -- "${"${@: -1}"}"; else cp -- "${"${@: -2:1}"}" "${"${@: -1}"}"; fi
}
sha256sum() { printf '%s  %s\\n' '${"e".repeat(64)}' "${"$1"}"; }
node() {
  if [[ "${"${1:-}"}" == *validate-release-record.mjs ]]; then printf '%s\\n' "$*" >> "$MOCK_VALIDATOR_LOG"; else command node "$@"; fi
}
docker() {
  printf '%s\\n' "$*" >> "$MOCK_DOCKER_LOG"
  if [[ "$*" == *"image inspect --format"* ]]; then
    if [[ "$*" == *"org.opencontainers.image.source"* ]]; then echo 'https://github.com/abdulrahmanmuhamad/business-management'
    elif [[ "${"${@: -1}"}" == *old-* ]]; then echo "$OLD_RELEASE_SHA"
    else echo "$CANDIDATE_RELEASE_SHA"; fi
  elif [[ "$*" == *"exec -T postgres psql"* ]]; then echo yes
  elif [[ "$*" == *"run --rm backup"* ]]; then echo "Encrypted coordinated backup set created: 20260929T120000Z-${oldSha.slice(0,12)}"; fi
}
export -f install sha256sum node docker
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
          MOCK_DOCKER_LOG: posixPath(dockerLog),
          MOCK_VALIDATOR_LOG: posixPath(validatorLog),
          CANDIDATE_RELEASE_SHA: candidateSha,
          OLD_RELEASE_SHA: oldSha
        }
      });
      if (result.error) throw new Error(`Failed to launch Bash at ${bash}: ${result.error.message}`, { cause: result.error });
      const output = `${result.stdout}${result.stderr}`;
      expect(result.status).toBe(1);
      expect(output).toContain("Coordinated backup and offline authentication verification passed");
      expect(output).toContain("Injected start failure.");
      expect(output).not.toContain("Release migration head is invalid");
      const calls = readFileSync(dockerLog, "utf8");
      expect(calls).toContain("run --rm backup");
      expect(calls).toContain("run --rm backup-verify");
      const validations=readFileSync(validatorLog,"utf8");
      expect(validations).toContain(`${posixPath(candidate)}`);
      expect(validations).toMatch(/current\.env --recovery/u);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
