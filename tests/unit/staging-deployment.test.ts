import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(path, "utf8");
const compose = read("infra/staging/compose.yaml");
const caddy = read("infra/staging/Caddyfile");

describe("V1 staging deployment package", () => {
  it("keeps the four-CPU application budget while reserving measured OCR capacity",()=>{
    const limit=(service:string)=>{
      const section=compose.split(`  ${service}:`)[1]?.split(/^  [a-z][a-z-]+:/mu)[0]??"";
      return Number(/cpus: "([\d.]+)"/u.exec(section)?.[1]);
    };
    expect(limit('postgres')+limit('web')+limit('worker')).toBe(4);
    expect(limit('worker')).toBeGreaterThanOrEqual(1.5);
    expect(limit('web')).toBeGreaterThanOrEqual(1);
  });
  it("publishes only Caddy HTTP/HTTPS ports and leaves PostgreSQL internal", () => {
    expect(compose).toContain('${BM_HTTP_BIND:?set BM_HTTP_BIND}:${BM_HTTP_PORT:?set BM_HTTP_PORT}:80');
    expect(compose.match(/\$\{BM_HTTPS_BIND:\?set BM_HTTPS_BIND\}:\$\{BM_HTTPS_PORT:\?set BM_HTTPS_PORT\}:443/gu)).toHaveLength(2);
    const postgres = compose.split("  postgres:")[1]?.split(/^  [a-z][a-z-]+:/mu)[0] ?? "";
    expect(postgres).toMatch(/networks:\s*\n\s*- data/u);
    expect(postgres).not.toContain("ports:");
    // Review M4: sized for the 2 GB limit, slow queries logged without parameter values, stats preloaded.
    for (const setting of ["shared_buffers=512MB", "effective_cache_size=1536MB", "shared_preload_libraries=pg_stat_statements",
      "log_min_duration_statement=500", "log_parameter_max_length=0", "log_parameter_max_length_on_error=0"]) expect(postgres).toContain(setting);
    expect(compose).toMatch(/data:\s*\n\s+internal: true/u);
  });

  it("reattaches web and the worker (Claude receipt reading, 17 Nov 2026) to the persistent external egress bridge",()=>{
    const web=compose.split("  web:")[1]?.split(/^  [a-z][a-z-]+:/mu)[0]??"";
    const worker=compose.split("  worker:")[1]?.split(/^  [a-z][a-z-]+:/mu)[0]??"";
    const postgres=compose.split("  postgres:")[1]?.split(/^  [a-z][a-z-]+:/mu)[0]??"";
    expect(web).toContain("- mail-egress");
    expect(worker).toContain("- mail-egress");
    expect(worker).toContain("ANTHROPIC_API_KEY: ${ANTHROPIC_API_KEY:-}");
    expect(web).not.toContain("ANTHROPIC_API_KEY");
    expect(postgres).not.toContain("mail-egress");
    expect(compose).toContain("name: ${BM_MAIL_EGRESS_NETWORK:-laila26-staging-mail-egress}");
    expect(compose).toMatch(/mail-egress:\s*\n\s+name:[^\n]+\n\s+external: true/u);
    const preflight=read("infra/staging/bin/preflight.sh");
    expect(preflight).toContain("docker network inspect \"$mail_egress_network\"");
    expect(preflight).toContain("Required manually managed mail-egress network is absent");
    expect(read("infra/staging/validate-deployment-profile.mjs")).toContain("BM_MAIL_EGRESS_NETWORK");
    expect(read("infra/staging/ops/validate-release-record.mjs")).toContain("BM_MAIL_EGRESS_NETWORK");
  });

  it("gates both runtimes on successful migrations and bounded health checks", () => {
    for (const service of ["web", "worker"]) {
      const section = compose.split(`  ${service}:`)[1]?.split(/^  [a-z][a-z-]+:/mu)[0] ?? "";
      expect(section).toContain("migrate:");
      expect(section).toContain("condition: service_completed_successfully");
      expect(section).toContain("healthcheck:");
    }
    expect(compose).toContain("condition: service_healthy");
  });

  it("uses hardened non-root application images with exact revision labels", () => {
    for (const path of ["infra/docker/web.Dockerfile", "infra/docker/worker.Dockerfile"]) {
      const dockerfile = read(path);
      expect(dockerfile).toMatch(/node:24\.21\.0-bookworm-slim@sha256:[0-9a-f]{64}/u);
      expect(dockerfile).toContain("pnpm@12.3.4");
      expect(dockerfile).toContain("org.opencontainers.image.revision");
      expect(dockerfile).toContain("USER 10001:10001");
      expect(dockerfile).toContain("HEALTHCHECK");
    }
    expect(compose.match(/read_only: true/gu)?.length).toBeGreaterThanOrEqual(7);
    expect(compose).toContain("no-new-privileges:true");
    expect(compose).toContain("cap_drop:");
    const dockerignore = read(".dockerignore");
    expect(dockerignore).toContain(".env.*");
    expect(dockerignore).toContain("node_modules");
    for (const path of ["infra/docker/web.Dockerfile", "infra/docker/worker.Dockerfile", "infra/docker/ops.Dockerfile"]) {
      expect(read(path)).not.toMatch(/ARG\s+(?:SECRET|PASSWORD|TOKEN|API_KEY)/iu);
      expect(read(path)).not.toMatch(/COPY\s+.*\.env/iu);
    }
    expect(read("infra/docker/worker.Dockerfile")).toContain("--config.allow-unused-patches=true");
    expect(read("infra/docker/ops.Dockerfile")).toContain("--config.allow-unused-patches=true");
  });

  it("persists private evidence and certificate/database state", () => {
    expect(compose.match(/target: \/var\/lib\/laila26\/private-evidence/gu)).toHaveLength(2);
    expect(compose).toContain("postgres-data:/var/lib/postgresql");
    expect(compose).toContain("caddy-data:/data");
    expect(compose).toContain("create_host_path: false");
  });

  it("configures the exact HTTPS origin, bounded uploads, headers and private Caddy admin", () => {
    expect(caddy).toContain("admin 127.0.0.1:2019");
    expect(caddy).toContain("max_size 21MB");
    expect(caddy).toContain("Strict-Transport-Security");
    expect(caddy).toContain("reverse_proxy web:3000");
    expect(compose).toContain("BETTER_AUTH_URL: ${BETTER_AUTH_URL:?set BETTER_AUTH_URL}");
    expect(compose).toContain("AUTH_MAIL_MODE: external");
    expect(compose).toContain("Laila 26 - Business Management <login@auth.laila26.com>");
  });

  it("defines log rotation, exact project scoping, encrypted backup and bounded rollback", () => {
    expect(compose).toContain("max-size: 10m");
    expect(compose).toContain('max-file: "5"');
    expect(read("infra/staging/bin/common.sh")).toContain("COMPOSE_PROJECT_NAME");
    expect(read("infra/staging/ops/backup.sh")).toMatch(/pg_dump[\s\S]*\| age/u);
    expect(read("infra/staging/ops/backup.sh")).toContain("manifest.json.age");
    expect(read("infra/staging/ops/backup.sh")).toMatch(/set -a; source \/tmp\/pg\.env; set \+a/u);
    expect(read("infra/staging/ops/restore-verify.sh")).toContain("reconcile-restored-evidence.mjs /restore/evidence");
    expect(read("infra/staging/ops/restore-verify.sh")).toMatch(/set -a; source \/tmp\/pg\.env; set \+a/u);
    expect(read("infra/staging/ops/configure-pg.mjs")).toContain('url.port || "5432", "*"');
    expect(compose).toContain("BM_RESTORE_HOST_PATH");
    expect(read("infra/staging/bin/common.sh")).toContain("org.opencontainers.image.revision");
    expect(read("infra/staging/bin/rollback.sh")).toContain("database migrations were not reversed");
  });

  it("retains the temporary bootstrap executor boundary", () => {
    const provision = read("infra/staging/ops/provision-bootstrap.mjs");
    const revoke = read("infra/staging/ops/revoke-bootstrap.mjs");
    expect(provision).toContain("GRANT bm_bootstrap_executor");
    expect(provision).toContain("unsafe membership");
    expect(provision).toContain("POSTGRES_DATABASE");
    expect(revoke).toContain("REVOKE bm_bootstrap_executor");
    expect(revoke).toContain("NOLOGIN");
    expect(revoke).toContain("pg_terminate_backend");
    const roles = read("infra/staging/ops/provision-roles.mjs");
    expect(roles).toContain("POSTGRES_DATABASE");
    expect(roles).toContain('"bm_runtime", "bm_test_runtime"');
    expect(roles).toContain('role === "bm_migrator" ? "INHERIT" : "NOINHERIT"');
    expect(roles).toContain("ALTER ROLE bm_migrator INHERIT");
    const finalize = read("infra/staging/ops/finalize-runtime-grants.mjs");
    expect(finalize).toContain("TO bm_web_runtime");
    expect(finalize).toContain("has_table_privilege");
    expect(read("infra/staging/ops/migrate.sh")).toContain("finalize-runtime-grants.mjs");
  });

  it("accepts the reviewed deployed shape and rejects unsafe values without disclosing them", () => {
    const directory = mkdtempSync(join(tmpdir(), "bm-staging-env-"));
    const path = join(directory, "staging.env");
    const passwords = {
      POSTGRES_PASSWORD: "AdminPassword_0123456789_ABCDEFGH",
      MIGRATION_DATABASE_PASSWORD: "MigratorPassword_0123456789_ABCDE",
      DATABASE_PASSWORD: "RuntimePassword_0123456789_ABCDEFG",
      WORKER_DATABASE_PASSWORD: "WorkerPassword_0123456789_ABCDEFGH",
      OBSERVABILITY_DATABASE_PASSWORD: "ObserverPassword_0123456789_ABCDE"
    };
    const valid = [
      ...Object.entries(passwords).map(([name, value]) => `${name}=${value}`),
      "POSTGRES_DATABASE=laila26_staging",
      "PNC_OCR_PYTHON=/usr/local/bin/python3.12",
      "PNC_OCR_PACKAGES=/opt/pnc-ocr/packages",
      `POSTGRES_ADMIN_DATABASE_URL=postgresql://postgres:${passwords.POSTGRES_PASSWORD}@postgres/laila26_staging`,
      `MIGRATION_DATABASE_URL=postgresql://bm_migrator:${passwords.MIGRATION_DATABASE_PASSWORD}@postgres/laila26_staging`,
      `DATABASE_URL=postgresql://bm_web_runtime:${passwords.DATABASE_PASSWORD}@postgres/laila26_staging`,
      `WORKER_DATABASE_URL=postgresql://bm_worker_runtime:${passwords.WORKER_DATABASE_PASSWORD}@postgres/laila26_staging`,
      `OBSERVABILITY_DATABASE_URL=postgresql://bm_observer:${passwords.OBSERVABILITY_DATABASE_PASSWORD}@postgres/laila26_staging`,
      // Security review L7: generated per run so no realistic auth secret is ever committed.
      `BETTER_AUTH_SECRET=${randomBytes(32).toString("base64url")}`,
      "BETTER_AUTH_URL=https://staging.laila26.com",
      "AUTH_RP_ID=staging.laila26.com",
      "AUTH_RP_ORIGIN=https://staging.laila26.com",
      "AUTH_MAIL_MODE=external",
      "AUTH_MAIL_FROM=Laila 26 - Business Management <login@auth.laila26.com>",
      "RESEND_API_KEY=re_live_AbCDefghijklmnopqrstuv",
      "BACKUP_AGE_RECIPIENT=age1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq",
      "ACME_CONTACT_EMAIL=ops@laila26.com"
    ].join("\n");
    try {
      writeFileSync(path, valid);
      const accepted = spawnSync(process.execPath, ["infra/staging/validate-deployment-env.mjs", path], { encoding: "utf8" });
      expect(accepted.status).toBe(0);
      expect(accepted.stdout).toContain("structurally valid");
      for(const name of ['PNC_OCR_PYTHON','PNC_OCR_PACKAGES']){
        writeFileSync(path,valid.split('\n').filter(line=>!line.startsWith(`${name}=`)).join('\n'));
        const missing=spawnSync(process.execPath,['infra/staging/validate-deployment-env.mjs',path],{encoding:'utf8'});
        expect(missing.status).not.toBe(0);
        writeFileSync(path,valid.replace(new RegExp(`${name}=.*`,'u'),`${name}=/private/ocr-do-not-disclose`));
        const invalid=spawnSync(process.execPath,['infra/staging/validate-deployment-env.mjs',path],{encoding:'utf8'});
        expect(invalid.status).not.toBe(0);
        expect(`${invalid.stdout}${invalid.stderr}`).not.toContain('ocr-do-not-disclose');
      }
      const marker = "do-not-disclose-this-placeholder";
      writeFileSync(path, valid.replace(passwords.DATABASE_PASSWORD, marker));
      const rejected = spawnSync(process.execPath, ["infra/staging/validate-deployment-env.mjs", path], { encoding: "utf8" });
      expect(rejected.status).not.toBe(0);
      expect(`${rejected.stdout}${rejected.stderr}`).not.toContain(marker);

      const qa = valid
        .replace("POSTGRES_DATABASE=laila26_staging", "POSTGRES_DATABASE=laila26_qa_95fa8042")
        .replaceAll("/laila26_staging", "/laila26_qa_95fa8042")
        .replaceAll("staging.laila26.com", "staging.laila26.test")
        .replace("Laila 26 - Business Management <login@auth.laila26.com>", "Laila 26 QA <qa@staging.laila26.test>")
        .replace("re_live_AbCDefghijklmnopqrstuv", "re_qa_nonfunctional_AbCDefghijklmnopqrstuv");
      writeFileSync(path, qa);
      const qaAccepted = spawnSync(process.execPath, ["infra/staging/validate-deployment-env.mjs", path], { encoding: "utf8" });
      expect(qaAccepted.status).toBe(0);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("preserves the historical inventory and appends scoped support schedule reads", () => {
    // Migrations 001-099 are the immutable staging inventory; later migrations are appended after it.
    const allMigrations = readdirSync("packages/database/migrations").filter((name) => /^\d{3}_.*\.sql$/u.test(name)).sort();
    const migrations = allMigrations.slice(0, 99);
    expect(allMigrations.length).toBeGreaterThanOrEqual(99);
    expect(migrations.map(name => name.slice(0, 3))).toEqual(Array.from({ length: 99 }, (_, index) => String(index + 1).padStart(3, "0")));
    expect(migrations[94]).toBe("095_bounded_dashboard_period.sql");
    expect(migrations[95]).toBe("096_bounded_permission_ancestry.sql");
    expect(migrations[96]).toBe("097_day_scoped_operation_heads.sql");
    expect(migrations[97]).toBe("098_bounded_report_notification_target.sql");
    expect(migrations[71]).toBe("072_mg05_capture_security_invalidation.sql");
    expect(migrations[72]).toBe("073_pnc_genuine_image_adapter.sql");
    expect(migrations.at(-1)).toBe("099_scoped_support_schedule_reads.sql");
    const original = spawnSync("git", ["cat-file", "--batch"], {
      input: migrations.slice(0, 76).map(name => `c961cd2441f3dd7966911ff70683917b616020b8:packages/database/migrations/${name}`).join("\n") + "\n",
      maxBuffer: 20_000_000
    });
    expect(original.status).toBe(0);
    let offset = 0;
    for (const name of migrations.slice(0, 76)) {
      const end = original.stdout.indexOf(10, offset);
      const header = /^[0-9a-f]+ blob (\d+)$/u.exec(original.stdout.subarray(offset, end).toString("ascii"));
      if (header?.[1] === undefined) throw new Error(`Missing original migration blob: ${name}`);
      offset = end + 1;
      const size = Number(header[1]);
      expect(createHash("sha256").update(readFileSync(`packages/database/migrations/${name}`)).digest("hex"))
        .toBe(createHash("sha256").update(original.stdout.subarray(offset, offset + size)).digest("hex"));
      offset += size + 1;
    }
    expect(createHash("sha256").update(readFileSync(`packages/database/migrations/${migrations[73]}`)).digest("hex"))
      .toBe("edf168c0ff28f7d494d3da61452eec8eafa564844f6475010e4b732c459407b1");
  });

  it.each([
    ['6eee7a84e65551233a5df3bb7248b9e8cacce02e', 95],
    ['5781efb9a33f63cb8065f3cea890897a45f51ec1', 94],
    ['c8a82c979473e1a245fcd36af561d9ef161e17a0', 92],
    ['0d07e5a9b8dc84ffbea782370cb026816eb6c31c', 74],
    ['b67f7e95537a2baeae6f327e7e44cad876c596f2', 72],
    ['b2404d88ec38cb69da481fff7ea31ae18e406fd3', 70],
    ['c40686664193c439f0894a650ad9f17948819075', 64],
    ['66d8621db128bf0fbd5f6434432698892605058c', 65],
    ['753e7c843629816a082087f11e1ddaae14a10232', 67],
    ['91b27672dc290e2141f63e24521ecc1dbf96b1e2', 68]
  ] as const)('preserves every historical migration through %s (%i files)', (base, count) => {
    const migrations = readdirSync('packages/database/migrations').filter(name => /^\d{3}_.*\.sql$/u.test(name)).sort();
    const preservation = spawnSync('git', ['diff', '--exit-code', base, '--', ...migrations.slice(0,count).map(name => 'packages/database/migrations/'+name)]);
    expect(preservation.status, preservation.stdout.toString('utf8')).toBe(0);
  });

  it("keeps current build and migration verification strict while preflight binds checkout and images", () => {
    expect(read("infra/staging/bin/build.sh")).toContain('test "$migration_head" = "$(node "$STAGING_DIR/ops/source-migration-head.mjs" head)"');
    expect(read("infra/staging/ops/verify-migrations.mjs")).toContain("process.env.BM_MIGRATION_HEAD ?? sourceMigrationInventory().head");
    expect(read("infra/staging/ops/backup.sh")).toContain('source-migration-head.mjs program-head "$');
    expect(read("infra/staging/bin/preflight.sh")).toContain('test "$actual_head" = "$migration_head"');
    expect(read("infra/staging/bin/preflight.sh")).toContain('test "$(git -C "$REPO_ROOT" rev-parse HEAD)" = "$release_sha"');
    expect(read("infra/staging/bin/preflight.sh")).toContain('validate_release_images "$RELEASE_FILE"');
    expect(read("infra/staging/bin/deploy.sh")).toContain('"$SCRIPT_DIR/preflight.sh"');
  });

  it("validates an old-release recovery manifest as its recorded head without relabelling it", () => {
    const directory = mkdtempSync(join(tmpdir(), "bm-backup-manifest-"));
    const backupSet = "20260929T120000Z-012345abcdef";
    const path = join(directory, "manifest.json");
    const manifest = {
      format: "laila26-staging-backup-v2",
      backup_set: backupSet,
      release_sha: "a".repeat(40),
      migration_head: "052_v1_controlled_user_enrollment.sql",
      boundary: {
        started_at: "2026-09-29T12:00:00Z",
        completed_at: "2026-09-29T12:01:00Z",
        writers_quiesced: true
      },
      evidence_tree: { sha256: "b".repeat(64), file_count: 0 },
      artifacts: [
        { name: "database.dump.age", sha256: "c".repeat(64), size_bytes: 1 },
        { name: "private-evidence.tar.gz.age", sha256: "d".repeat(64), size_bytes: 1 }
      ]
    };
    try {
      writeFileSync(path, JSON.stringify(manifest));
      const run = (expectedHead?: string) => spawnSync(process.execPath,
        ["infra/staging/ops/validate-backup-manifest.mjs", path], {
          encoding: "utf8",
          env: { ...process.env, BACKUP_SET: backupSet,
            ...(expectedHead === undefined ? {} : { EXPECTED_MIGRATION_HEAD: expectedHead }) }
        });
      expect(run().status).toBe(0);
      expect(run("052_v1_controlled_user_enrollment.sql").status).toBe(0);
      expect(run("057_v1_operations_admin_ux_qa_remediation.sql").status).not.toBe(0);
      writeFileSync(path, JSON.stringify({ ...manifest, migration_head: "093_pos_void_lock_compatibility.sql" }));
      expect(run("093_pos_void_lock_compatibility.sql").status).toBe(0);
      const currentHead = readdirSync("packages/database/migrations").filter(name => /^\d{3}_[a-z0-9_]+\.sql$/u.test(name)).sort().at(-1) ?? "";
      writeFileSync(path, JSON.stringify({ ...manifest, migration_head: currentHead }));
      expect(run(currentHead).status).toBe(0);
      const wrongHead = run("052_v1_controlled_user_enrollment.sql");
      expect(wrongHead.status).not.toBe(0);
      expect(wrongHead.stderr).toContain("Backup migration head does not match the expected head.");
      const wrongSha = spawnSync(process.execPath, ["infra/staging/ops/validate-backup-manifest.mjs", path], {
        encoding: "utf8", env: { ...process.env, BACKUP_SET: backupSet, EXPECTED_RELEASE_SHA: "f".repeat(40), EXPECTED_MIGRATION_HEAD: currentHead }
      });
      expect(wrongSha.status).not.toBe(0);
      expect(wrongSha.stderr).toContain("Backup release does not match the expected release.");
      // The unmerged license246 filename was never a historical release head.
      // Only the actual tracked onboarding246 and final license259 are valid.
      writeFileSync(path, JSON.stringify({ ...manifest, migration_head: "246_location_licenses.sql" }));
      const unappliedLicenseHead = run();
      expect(unappliedLicenseHead.status).not.toBe(0);
      expect(unappliedLicenseHead.stderr).toContain("Backup release identity is invalid.");
      writeFileSync(path, JSON.stringify({ ...manifest, migration_head: "246_customer_onboarding_and_lifecycle.sql" }));
      expect(run("246_customer_onboarding_and_lifecycle.sql").status).toBe(0);
      writeFileSync(path, JSON.stringify({ ...manifest, migration_head: "073_pnc_genuine_image_adapter.sql" }));
      const unsupported = run();
      expect(unsupported.status).not.toBe(0);
      expect(unsupported.stderr).toContain("Backup release identity is invalid.");
      writeFileSync(path, JSON.stringify({ ...manifest, migration_head: "055_unreviewed.sql" }));
      expect(run().status).not.toBe(0);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("plans retention against complete sets without deleting task-owned files", () => {
    const directory = mkdtempSync(join(tmpdir(), "bm-retention-"));
    try {
      const names: string[] = [];
      for (let offset = 0; offset < 45; offset += 1) {
        const date = new Date(Date.UTC(2026, 8, 27 - offset, 3, 0, 0));
        const stamp = date.toISOString().replace(/[-:]/gu, "").replace(".000", "");
        const name = `${stamp}-${offset.toString(16).padStart(12, "0")}`;
        names.push(name);
        const set = join(directory, name);
        mkdirSync(set);
        for (const artifact of ["manifest.json.age", "database.dump.age", "private-evidence.tar.gz.age"]) writeFileSync(join(set, artifact), "synthetic");
      }
      const planned = spawnSync(process.execPath, ["infra/staging/ops/retention-plan.mjs", directory], { encoding: "utf8" });
      expect(planned.status).toBe(0);
      const plan = JSON.parse(planned.stdout) as { keep: string[]; eligible_for_deletion_review: string[]; note: string };
      expect(plan.keep).toContain(names[0]);
      expect(plan.eligible_for_deletion_review.length).toBeGreaterThan(0);
      expect(plan.note).toContain("no files were changed");
      expect(readdirSync(directory)).toHaveLength(45);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("accepts the previous migration head as a recovery target, so a deploy can start from the running release", () => {
    const names = readdirSync("packages/database/migrations").filter((name) => /^\d{3}_.*\.sql$/u.test(name)).sort();
    const previous = names[names.length - 2];
    const record = readFileSync("infra/staging/ops/validate-release-record.mjs", "utf8");
    if (Number(previous?.slice(0, 3)) >= 246) {
      expect(spawnSync(process.execPath, ["infra/staging/ops/source-migration-head.mjs", "program-head", previous ?? ""], { encoding: "utf8" }).status).toBe(0);
    } else expect(record).toContain(`"${previous}"`);
  });
});
