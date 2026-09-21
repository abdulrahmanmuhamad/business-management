import { isIP } from "node:net";
import { existsSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";

function loopback(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1" || isIP(hostname) !== 0 && hostname === "::1";
}

export function demoBoundaryActive(env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    if (env.BM_DEMO_MODE !== "true" || env.BM_ENV !== "development" || env.CI || env.AUTH_MAIL_MODE !== "capture") return false;
    const database = new URL(env.DATABASE_URL ?? "");
    const web = new URL(env.BETTER_AUTH_URL ?? "");
    const evidence = resolve(/* turbopackIgnore: true */ env.PRIVATE_OBJECT_STORAGE_ROOT ?? "");
    const repositoryRoot = existsSync(resolve(process.cwd(), "apps", "web"))
      ? process.cwd() : resolve(process.cwd(), "..", "..");
    const demoRoot = resolve(repositoryRoot, ".local", "owner-demo");
    const child = relative(demoRoot, evidence);
    return ["postgres:", "postgresql:"].includes(database.protocol) && loopback(database.hostname) &&
      database.pathname.endsWith("_demo") && web.protocol === "http:" && loopback(web.hostname) &&
      env.WEB_PORT === "3200" && env.WORKER_PORT === "3201" && isAbsolute(evidence) &&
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
