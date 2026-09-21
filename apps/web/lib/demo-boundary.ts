import { isIP } from "node:net";
import { existsSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { createHash } from "node:crypto";

function loopback(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1" || isIP(hostname) !== 0 && hostname === "::1";
}

export function demoBoundaryActive(env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    const governedTest = env.BM_GOVERNED_DEMO_TEST === "owner-demo-governed-test-v1" &&
      env.BM_DEMO_MODE === undefined && (env.BM_ENV === "test" || env.BM_ENV === "ci");
    const interactive = env.BM_DEMO_MODE === "true" && env.BM_ENV === "development" &&
      ["CI", "GITHUB_ACTIONS", "VERCEL"].every((name) => env[name] === undefined || env[name] === "false");
    if ((!governedTest && !interactive) || env.AUTH_MAIL_MODE !== "capture") return false;
    const database = new URL(env.DATABASE_URL ?? "");
    const web = new URL(env.BETTER_AUTH_URL ?? "");
    const evidence = resolve(/* turbopackIgnore: true */ env.PRIVATE_OBJECT_STORAGE_ROOT ?? "");
    const repositoryRoot = existsSync(resolve(process.cwd(), "apps", "web"))
      ? process.cwd() : resolve(process.cwd(), "..", "..");
    const demoRoot = resolve(repositoryRoot, ".local", governedTest ? "owner-demo-test" : "owner-demo");
    const child = relative(demoRoot, evidence);
    const digest = createHash("sha256").update(resolve(repositoryRoot).toLowerCase()).digest();
    const webPort = governedTest ? "3210" : String(33000 + digest.readUInt16BE(0) % 800);
    const workerPort = governedTest ? "3211" : String(34000 + digest.readUInt16BE(0) % 800);
    return ["postgres:", "postgresql:"].includes(database.protocol) && loopback(database.hostname) &&
      database.pathname.endsWith(governedTest ? "_test" : "_demo") && web.protocol === "http:" && loopback(web.hostname) &&
      env.WEB_PORT === webPort && env.WORKER_PORT === workerPort && isAbsolute(evidence) &&
      child !== "" && !child.startsWith("..") && !isAbsolute(child);
  } catch { return false; }
}

export function loopbackDemoRequest(headers: Headers, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!demoBoundaryActive(env)) return false;
  const host = (headers.get("host") ?? "").split(":")[0]?.replace(/^\[|\]$/gu, "") ?? "";
  const forwardedFor = headers.get("x-forwarded-for")?.split(",")[0]?.trim().replace(/^\[|\]$/gu, "");
  const forwarded = headers.get("forwarded")?.match(/(?:^|;)\s*for=(?:"?\[?)([^\]";,]+)(?:\]?"?)/iu)?.[1];
  return loopback(host) && (forwardedFor === undefined || loopback(forwardedFor)) &&
    (forwarded === undefined || loopback(forwarded));
}
