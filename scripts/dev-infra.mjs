import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const docker = spawnSync("docker", ["compose", "version"], { stdio: "ignore" });
if (docker.status === 0) {
  const result = spawnSync("docker", ["compose", "up", "-d", "postgres"], {
    cwd: root,
    stdio: "inherit"
  });
  process.exitCode = result.status ?? 1;
} else {
  const postgresBin = resolve(root, ".local/postgresql-18.6/pgsql/bin");
  const pgCtl = resolve(postgresBin, "pg_ctl.exe");
  const initDb = resolve(postgresBin, "initdb.exe");
  const pgIsReady = resolve(postgresBin, "pg_isready.exe");
  const psql = resolve(postgresBin, "psql.exe");
  const data = resolve(root, ".local/postgres-data");
  if (!existsSync(pgCtl)) {
    console.error(
      "PostgreSQL is unavailable. Install Docker, or extract the documented PostgreSQL 18.6 binary archive under .local."
    );
    process.exitCode = 1;
  } else {
    if (!existsSync(resolve(data, "PG_VERSION"))) {
      const initialized = spawnSync(
        initDb,
        ["-D", data, "-U", "bm_local_admin", "-A", "trust", "--encoding=UTF8", "--locale=C"],
        { stdio: "inherit" }
      );
      if (initialized.status !== 0) process.exit(initialized.status ?? 1);
    }
    const result = spawnSync(
      pgCtl,
      [
        "-D",
        data,
        "-l",
        resolve(root, ".local/postgres.log"),
        "-o",
        "-p 55432 -h 127.0.0.1",
        "start"
      ],
      { stdio: "inherit" }
    );
    if (result.status !== 0) {
      const status = spawnSync(pgCtl, ["-D", data, "status"], { stdio: "ignore" });
      process.exitCode = status.status === 0 ? 0 : result.status ?? 1;
    }
    if (process.exitCode === undefined || process.exitCode === 0) {
      for (let attempt = 0; attempt < 20; attempt += 1) {
        const ready = spawnSync(pgIsReady, ["-h", "127.0.0.1", "-p", "55432"], {
          stdio: "ignore"
        });
        if (ready.status === 0) break;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
      }
      const provisioned = spawnSync(
        psql,
        [
          "-v",
          "ON_ERROR_STOP=1",
          "-h",
          "127.0.0.1",
          "-p",
          "55432",
          "-U",
          "bm_local_admin",
          "-d",
          "postgres",
          "-f",
          resolve(root, "infra/postgres/init/001_local_roles.sql")
        ],
        { stdio: "inherit" }
      );
      process.exitCode = provisioned.status ?? 1;
    }
  }
}
