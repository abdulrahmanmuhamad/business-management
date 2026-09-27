import { writeFile } from "node:fs/promises";

const variable = process.argv[2];
const value = variable && process.env[variable];
if (!value) throw new Error("A database URL environment variable is required.");
const url = new URL(value);
if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.username || !url.password || !/^\/[a-z][a-z0-9_]*$/u.test(url.pathname)) {
  throw new Error("Database URL is malformed.");
}
const escapePgpass = (text) => decodeURIComponent(text).replaceAll("\\", "\\\\").replaceAll(":", "\\:");
// Restore verification creates an exact-name disposable database. Scope this
// temporary entry to the configured host/port/user, but allow that database name.
await writeFile("/tmp/pgpass", [url.hostname, url.port || "5432", "*", escapePgpass(url.username), escapePgpass(url.password)].join(":") + "\n", { mode: 0o600 });
await writeFile("/tmp/pg.env", [
  `PGHOST=${JSON.stringify(url.hostname)}`,
  `PGPORT=${JSON.stringify(url.port || "5432")}`,
  `PGDATABASE=${JSON.stringify(url.pathname.slice(1))}`,
  `PGUSER=${JSON.stringify(decodeURIComponent(url.username))}`,
  "PGPASSFILE=/tmp/pgpass"
].join("\n") + "\n", { mode: 0o600 });
