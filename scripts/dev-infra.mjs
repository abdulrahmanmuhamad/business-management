import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { loadEnvironment, requireLocalInfrastructure, root } from "./environment.mjs";

loadEnvironment();
const port = requireLocalInfrastructure(process.env);
const action = process.argv[2] ?? "start";
if (!["start", "stop", "init"].includes(action) || process.argv.length > 3) throw new Error("Expected start, stop or init.");
function run(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: root, stdio: "inherit", windowsHide: true, ...options });
  if (result.error || result.status !== 0) throw new Error(`Local infrastructure command failed (${result.status ?? "spawn error"}).`);
  return result;
}
const mode = process.env.BM_INFRA_MODE ?? "auto";
if (!["auto", "docker", "native"].includes(mode)) throw new Error("BM_INFRA_MODE must be auto, docker or native.");
const dockerAvailable = spawnSync("docker", ["compose", "version"], { stdio: "ignore", windowsHide: true }).status === 0;
if (mode === "docker" || (mode === "auto" && dockerAvailable)) {
  // Explicit file/project directory scopes every operation to this worktree.
  const compose = ["compose", "--project-directory", root, "-f", resolve(root, "compose.yaml")];
  if (action === "stop") {
    run("docker", [...compose, "down"]); // Retains the data volume.
  } else {
    if (action === "start") run("docker", [...compose, "up", "--wait", "--wait-timeout", "60", "-d", "postgres"]);
    // Init mounts only run on an empty volume. Replay handles existing volumes.
    run("docker", [...compose, "exec", "-T", "postgres", "psql", "-X", "-v", "ON_ERROR_STOP=1",
      "-U", "bm_local_admin", "-d", "postgres", "-f", "/docker-entrypoint-initdb.d/001_local_roles.sql"]);
  }
} else {
  if (process.platform !== "win32") throw new Error("Docker Compose is required outside the documented Windows native fallback.");
  const bin = resolve(process.env.BM_POSTGRES_BIN ?? resolve(root, ".local/postgresql-18.6/pgsql/bin"));
  const pgCtl = resolve(bin, "pg_ctl.exe");
  if (!existsSync(pgCtl)) throw new Error("Install Docker or provide the documented PostgreSQL 18.6 binary directory via BM_POSTGRES_BIN.");
  const version = run(pgCtl, ["--version"], { encoding: "utf8", stdio: "pipe" }).stdout.trim();
  if (version !== "pg_ctl (PostgreSQL) 18.6") throw new Error("The native fallback requires PostgreSQL 18.6.");
  const data = resolve(root, ".local/postgres-data");
  const running = () => spawnSync(pgCtl, ["-D", data, "status"], { stdio: "ignore", windowsHide: true }).status === 0;
  if (action === "stop") {
    if (running()) run(pgCtl, ["-D", data, "-w", "-t", "30", "-m", "fast", "stop"]);
  } else {
    if (action === "start" && !running()) {
      mkdirSync(resolve(root, ".local"), { recursive: true });
      if (!existsSync(resolve(data, "PG_VERSION"))) {
        run(resolve(bin, "initdb.exe"), ["-D", data, "-U", "bm_local_admin", "-A", "trust", "--encoding=UTF8", "--locale=C"]);
      }
      // ShellExecute isolates the background server from inherited pnpm output
      // handles. WaitForExit waits for pg_ctl only, not its long-lived server.
      // All arguments arrive through child-only environment values, never code.
      run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", String.raw`
        $ErrorActionPreference = 'Stop'
        $bmArguments = @('-D', ('"{0}"' -f $env:BM_NATIVE_PG_DATA),
          '-l', ('"{0}"' -f $env:BM_NATIVE_PG_LOG), '-w', '-t', '30',
          '-o', ('"-p {0} -h 127.0.0.1"' -f $env:BM_NATIVE_PG_PORT), 'start')
        $bmProcess = Start-Process -FilePath $env:BM_NATIVE_PG_CTL -ArgumentList $bmArguments -WindowStyle Hidden -PassThru
        if (-not $bmProcess.WaitForExit(40000)) { throw 'Timed out starting local PostgreSQL; inspect .local/postgres.log' }
        if ($null -eq $bmProcess.ExitCode) { throw 'PostgreSQL startup exit code unavailable' }
        exit $bmProcess.ExitCode
      `], { env: { ...process.env, BM_NATIVE_PG_CTL: pgCtl, BM_NATIVE_PG_DATA: data,
        BM_NATIVE_PG_LOG: resolve(root, ".local/postgres.log"), BM_NATIVE_PG_PORT: String(port) } });
    }
    if (!running()) throw new Error("Start this worktree's PostgreSQL with pnpm dev:infra first.");
    run(resolve(bin, "psql.exe"), ["-X", "-v", "ON_ERROR_STOP=1", "-h", "127.0.0.1", "-p", String(port),
      "-U", "bm_local_admin", "-d", "postgres", "-f", resolve(root, "infra/postgres/init/001_local_roles.sql")]);
  }
}
console.log(`Local infrastructure ${action} completed; data retained.`);
