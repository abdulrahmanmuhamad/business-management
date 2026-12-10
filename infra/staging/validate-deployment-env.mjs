import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { validateEnvironment } from "../../scripts/environment.mjs";

const path = process.argv[2];
if (!path) throw new Error("Secrets file path is required.");
const supplied = parseEnv(readFileSync(path, "utf8"));
const env = {
  ...supplied,
  APP_ORIGIN: supplied.BETTER_AUTH_URL,
  BM_ENV: "staging", WEB_PORT: "3000", WORKER_PORT: "3001",
  WORKER_POLL_INTERVAL_MS: "250", WORKER_ENABLED: "true",
  PRIVATE_OBJECT_STORAGE_ROOT: "/var/lib/laila26/private-evidence",
  AUTH_TEST_CAPTURE_TOKEN: "", TEST_MIGRATION_DATABASE_URL: "",
  TEST_DATABASE_URL: "", TEST_WORKER_DATABASE_URL: "", TEST_BOOTSTRAP_DATABASE_URL: ""
};
validateEnvironment(env);
const qa = supplied.BETTER_AUTH_URL === "https://staging.laila26.test";
const exact = qa ? {
  BETTER_AUTH_URL: "https://staging.laila26.test",
  AUTH_RP_ID: "staging.laila26.test",
  AUTH_RP_ORIGIN: "https://staging.laila26.test",
  AUTH_MAIL_MODE: "external",
  AUTH_MAIL_FROM: "Laila 26 QA <qa@staging.laila26.test>"
} : {
  BETTER_AUTH_URL: "https://staging.laila26.com",
  AUTH_RP_ID: "staging.laila26.com",
  AUTH_RP_ORIGIN: "https://staging.laila26.com",
  AUTH_MAIL_MODE: "external",
  AUTH_MAIL_FROM: "Laila 26 - Business Management <login@auth.laila26.com>"
};
for (const [name, value] of Object.entries(exact)) if (supplied[name] !== value) throw new Error(`${name} must equal the reviewed staging value.`);
for (const name of ["POSTGRES_PASSWORD", "MIGRATION_DATABASE_PASSWORD", "DATABASE_PASSWORD", "WORKER_DATABASE_PASSWORD", "OBSERVABILITY_DATABASE_PASSWORD"]) {
  const value = supplied[name] ?? "";
  if (value.length < 32 || /[<>]|placeholder|change.?me|development|localhost|capture/iu.test(value)) throw new Error(`${name} is missing or unsafe.`);
}
const databaseExpectations = [
  ["POSTGRES_ADMIN_DATABASE_URL", "postgres", "POSTGRES_PASSWORD"],
  ["MIGRATION_DATABASE_URL", "bm_migrator", "MIGRATION_DATABASE_PASSWORD"],
  ["DATABASE_URL", "bm_web_runtime", "DATABASE_PASSWORD"],
  ["WORKER_DATABASE_URL", "bm_worker_runtime", "WORKER_DATABASE_PASSWORD"],
  ["OBSERVABILITY_DATABASE_URL", "bm_observer", "OBSERVABILITY_DATABASE_PASSWORD"]
];
const databaseName = supplied.POSTGRES_DATABASE ?? "";
if (qa ? !/^laila26_qa_[a-z0-9_]+$/u.test(databaseName) : databaseName !== "laila26_staging") {
  throw new Error("POSTGRES_DATABASE is not valid for the selected staging origin.");
}
const databaseSecrets = new Set();
for (const [urlName, username, passwordName] of databaseExpectations) {
  const url = new URL(supplied[urlName] ?? "");
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || url.hostname !== "postgres" ||
      decodeURIComponent(url.username) !== username || url.pathname !== `/${databaseName}` ||
      decodeURIComponent(url.password) !== supplied[passwordName] || url.search || url.hash) {
    throw new Error(`${urlName} must use its reviewed role against postgres/${databaseName}.`);
  }
  databaseSecrets.add(decodeURIComponent(url.password));
}
if (databaseSecrets.size !== databaseExpectations.length) throw new Error("Every database credential must be distinct.");
const resendKey = supplied.RESEND_API_KEY ?? "";
if (!/^re_[A-Za-z0-9_-]{12,}$/u.test(resendKey) ||
    (qa ? !/^re_qa_[A-Za-z0-9_-]{12,}$/u.test(resendKey) : /qa|test|example|placeholder/iu.test(resendKey))) {
  throw new Error("RESEND_API_KEY is missing or resembles a non-deployed value.");
}
if (!/^age1[0-9a-z]{20,}$/u.test(supplied.BACKUP_AGE_RECIPIENT ?? "")) throw new Error("BACKUP_AGE_RECIPIENT must be an age public recipient.");
if (supplied.BM_BOOTSTRAP_DATABASE_URL) throw new Error("BM_BOOTSTRAP_DATABASE_URL must not be retained in the persistent runtime file.");
if (process.argv[3]) {
  const profile = parseEnv(readFileSync(process.argv[3], "utf8"));
  if (profile.STAGING_HOST !== supplied.AUTH_RP_ID || `https://${profile.STAGING_HOST}` !== supplied.BETTER_AUTH_URL || supplied.AUTH_RP_ORIGIN !== supplied.BETTER_AUTH_URL) throw new Error("Deployment hostname and authentication origins contradict each other.");
}
console.log("Staging deployment environment is structurally valid; values were not printed.");
