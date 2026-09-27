import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";

const [path, name] = process.argv.slice(2);
if (!path || !/^[A-Z][A-Z0-9_]*$/u.test(name ?? "")) throw new Error("Usage: read-env-value.mjs FILE NAME");
const value = parseEnv(readFileSync(path, "utf8"))[name];
if (typeof value !== "string" || value.includes("\n") || value.includes("\r")) process.exit(2);
process.stdout.write(value);
