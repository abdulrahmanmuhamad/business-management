import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
const env = parseEnv(readFileSync(process.argv[2], "utf8"));
if (Object.keys(env).join("\n") !== "BM_BOOTSTRAP_DATABASE_URL") throw new Error("Bootstrap file must contain exactly the temporary database URL.");
const url = new URL(env.BM_BOOTSTRAP_DATABASE_URL ?? "");
if (!['postgres:', 'postgresql:'].includes(url.protocol) || url.hostname !== "postgres" || !/^\/laila26_(?:staging|qa_[a-z0-9_]+)$/u.test(url.pathname) || !/^bm_bootstrap_runtime_[0-9]{8}_[a-z0-9]{4,16}$/u.test(decodeURIComponent(url.username)) || decodeURIComponent(url.password).length < 32 || url.search || url.hash) throw new Error("Bootstrap URL does not meet the bounded role/database contract.");
console.log("Bootstrap environment file is structurally valid.");
