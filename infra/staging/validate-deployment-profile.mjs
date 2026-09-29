import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { isAbsolute, normalize } from "node:path";

const path = process.argv[2];
if (!path) throw new Error("Deployment profile path is required.");
const env = parseEnv(readFileSync(path, "utf8"));
const required = ["COMPOSE_PROJECT_NAME", "BM_CADDYFILE_SOURCE", "STAGING_HOST", "BM_HTTP_BIND", "BM_HTTP_PORT", "BM_HTTPS_BIND", "BM_HTTPS_PORT", "BETTER_AUTH_URL", "BM_EVIDENCE_HOST_PATH", "BM_BACKUP_HOST_PATH", "BM_RESTORE_HOST_PATH", "BACKUP_AGE_IDENTITY_HOST_PATH", "BM_MAIL_EGRESS_NETWORK"];
for (const name of required) if (!env[name]) throw new Error(`${name} is required in the deployment profile.`);
if (!/^[a-z0-9][a-z0-9_-]{2,63}$/u.test(env.COMPOSE_PROJECT_NAME)) throw new Error("COMPOSE_PROJECT_NAME is unsafe.");
if (!/^[a-z0-9][a-z0-9_.-]{2,127}$/u.test(env.BM_MAIL_EGRESS_NETWORK)) throw new Error("BM_MAIL_EGRESS_NETWORK is unsafe.");
for (const name of ["BM_CADDYFILE_SOURCE", "BM_EVIDENCE_HOST_PATH", "BM_BACKUP_HOST_PATH", "BM_RESTORE_HOST_PATH", "BACKUP_AGE_IDENTITY_HOST_PATH"]) {
  if (!isAbsolute(env[name]) || normalize(env[name]) !== env[name] || !env[name].startsWith("/opt/laila26/")) throw new Error(`${name} must be an absolute bounded path.`);
}
for (const name of ["BM_HTTP_PORT", "BM_HTTPS_PORT"]) if (!/^[1-9][0-9]{0,4}$/u.test(env[name]) || Number(env[name]) > 65535) throw new Error(`${name} is invalid.`);
const qa = env.STAGING_HOST.endsWith(".test");
if (env.BETTER_AUTH_URL !== `https://${env.STAGING_HOST}`) throw new Error("BETTER_AUTH_URL contradicts STAGING_HOST.");
if (qa) {
  if (env.STAGING_HOST !== "staging.laila26.test" || env.BM_HTTP_BIND !== "127.0.0.1" || env.BM_HTTPS_BIND !== "127.0.0.1" || env.BM_HTTP_PORT !== "18080" || env.BM_HTTPS_PORT !== "18443" || !env.BM_CADDYFILE_SOURCE.endsWith("/Caddyfile.qa")) throw new Error("QA profile must use the reviewed loopback ports and Caddyfile.qa.");
} else if (env.STAGING_HOST !== "staging.laila26.com" || env.BM_HTTP_BIND !== "0.0.0.0" || env.BM_HTTPS_BIND !== "0.0.0.0" || env.BM_HTTP_PORT !== "80" || env.BM_HTTPS_PORT !== "443" || env.BM_CADDYFILE_SOURCE.endsWith(".qa")) {
  throw new Error("Public staging profile is contradictory.");
}
if (new Set([env.BM_EVIDENCE_HOST_PATH, env.BM_BACKUP_HOST_PATH, env.BM_RESTORE_HOST_PATH]).size !== 3) throw new Error("Data, backup and restore paths must be distinct.");
console.log(`Deployment profile ${env.COMPOSE_PROJECT_NAME} is structurally valid.`);
