import { isIP } from "node:net";

const deployedModes = new Set(["staging", "production"]);
const localModes = new Set(["development", "test", "ci"]);

function authenticationOrigin(value: string | undefined, label: string): URL {
  try {
    const url = new URL(value ?? "");
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
        url.pathname !== "/" || url.search || url.hash) throw new Error();
    return url;
  } catch {
    throw new Error(`${label} must be an HTTP(S) origin without credentials, path, query or fragment.`);
  }
}

function assertStrongDeployedSecret(secret: string): void {
  const bytes = new TextEncoder().encode(secret).length;
  const uniqueCharacters = new Set(secret).size;
  const blocked = /(change[-_ ]?me|placeholder|example|default|development|local|test[-_ ]?only)/iu;
  const repeatedRun = /(.)\1{7,}/u;
  const repeatedUnit = /^(.{1,8})\1{3,}$/u;
  if (bytes < 32 || secret.length < 43 || uniqueCharacters < 16 || blocked.test(secret) ||
      repeatedRun.test(secret) || repeatedUnit.test(secret)) {
    throw new Error("BETTER_AUTH_SECRET must be a non-placeholder high-entropy value of at least 32 bytes (43 base64url characters).");
  }
}

export interface AuthRuntimeEnvironment {
  readonly mode: "development" | "test" | "ci" | "staging" | "production";
  readonly deployed: boolean;
  readonly baseURL: string;
  readonly rpID: string;
  readonly rpOrigin: string;
  readonly secret: string;
  readonly mailMode: "capture" | "external";
  readonly mailFrom?: string;
  readonly resendApiKey?: string;
  readonly trustedProxyCidrs: readonly string[];
}

function authenticationMailFrom(value: string | undefined): string {
  const trimmed = value?.trim() ?? "";
  const match = /^([^<>\r\n]+)\s<([^<>\s@]+@[^<>\s@]+\.[^<>\s@]+)>$/u.exec(trimmed);
  if (match === null || trimmed.length > 320) {
    throw new Error("AUTH_MAIL_FROM must be a display name and email address such as Name <login@example.com>.");
  }
  return trimmed;
}

function resendApiKey(value: string | undefined): string {
  const trimmed = value?.trim() ?? "";
  if (trimmed.length < 12 || /[\s\r\n]/u.test(trimmed)) {
    throw new Error("RESEND_API_KEY is required when AUTH_MAIL_MODE=external.");
  }
  return trimmed;
}

// Security review L6 (20 Dec 2026): Better Auth uses this list only to skip proxy entries inside X-Forwarded-For; it
// never checks which address actually connected. The real boundary is that Caddy overwrites X-Forwarded-For with the
// connecting address (infra/staging/Caddyfile) and only project containers share a network with web:3000. So the
// default 172.16.0.0/12 does not widen trust; do not attach web to a network shared with outside containers.
function trustedProxyCidrs(value: string | undefined): readonly string[] {
  if (value === undefined || value.trim() === "") return [];
  const entries = value.split(",").map((entry) => entry.trim());
  for (const entry of entries) {
    const slash = entry.lastIndexOf("/");
    const address = slash === -1 ? entry : entry.slice(0, slash);
    const family = isIP(address);
    const prefix = slash === -1 ? (family === 4 ? 32 : 128) : Number(entry.slice(slash + 1));
    if (family === 0 || !Number.isInteger(prefix) || prefix < 0 ||
        prefix > (family === 4 ? 32 : 128) ||
        (slash !== -1 && !/^\d+$/u.test(entry.slice(slash + 1)))) {
      throw new Error("AUTH_TRUSTED_PROXY_CIDRS must contain only valid IP addresses or CIDR ranges.");
    }
  }
  return [...new Set(entries)];
}

export function authenticationIpOptions(environment: AuthRuntimeEnvironment): {
  readonly disableIpTracking: false;
  readonly ipAddressHeaders: string[];
  readonly trustedProxies?: string[];
} {
  if (environment.trustedProxyCidrs.length === 0) {
    // Do not let a client nominate its own address through a forwarding
    // header. Better Auth consequently uses a shared path-level fallback.
    return { disableIpTracking: false, ipAddressHeaders: [] };
  }
  return {
    disableIpTracking: false,
    ipAddressHeaders: ["x-forwarded-for"],
    trustedProxies: [...environment.trustedProxyCidrs]
  };
}

export function enrollmentNetworkKey(
  request: Request,
  environment: AuthRuntimeEnvironment = resolveAuthEnvironment(process.env)
): string {
  if (environment.trustedProxyCidrs.length === 0) return "shared-untrusted-network";
  const forwarded = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "";
  return isIP(forwarded) === 0 ? "shared-trusted-proxy" : forwarded;
}

export function resolveAuthEnvironment(env: NodeJS.ProcessEnv): AuthRuntimeEnvironment {
  const mode = env.BM_ENV;
  if (mode === undefined || (!localModes.has(mode) && !deployedModes.has(mode))) {
    throw new Error("BM_ENV must explicitly select development, test, ci, staging or production before authentication starts.");
  }
  const deployed = deployedModes.has(mode);
  const secret = env.BETTER_AUTH_SECRET;
  if (typeof secret !== "string" || new TextEncoder().encode(secret).length < 32) {
    throw new Error("BETTER_AUTH_SECRET must contain at least 32 bytes.");
  }
  if (deployed) assertStrongDeployedSecret(secret);

  const defaultOrigin = deployed ? undefined : "http://localhost:3000";
  const base = authenticationOrigin(env.BETTER_AUTH_URL ?? defaultOrigin, "BETTER_AUTH_URL");
  const rpOrigin = authenticationOrigin(env.AUTH_RP_ORIGIN ?? defaultOrigin, "AUTH_RP_ORIGIN");
  const rpID = env.AUTH_RP_ID ?? (deployed ? undefined : "localhost");
  if (base.origin !== rpOrigin.origin) throw new Error("AUTH_RP_ORIGIN must match BETTER_AUTH_URL.");
  if (rpID !== base.hostname) throw new Error("AUTH_RP_ID must match the authentication origin hostname.");
  if (deployed && base.protocol !== "https:") throw new Error("Deployed authentication requires HTTPS.");
  if (env.AUTH_MAIL_MODE !== "capture" && env.AUTH_MAIL_MODE !== "external") {
    throw new Error("AUTH_MAIL_MODE must be capture or external.");
  }
  if (deployed && env.AUTH_MAIL_MODE !== "external") throw new Error("Deployed authentication cannot use OTP capture.");
  if (deployed && env.AUTH_TEST_CAPTURE_TOKEN) {
    throw new Error("Deployed configuration must not contain AUTH_TEST_CAPTURE_TOKEN.");
  }
  const externalMail = env.AUTH_MAIL_MODE === "external";
  const mailFrom = externalMail ? authenticationMailFrom(env.AUTH_MAIL_FROM) : undefined;
  const apiKey = externalMail ? resendApiKey(env.RESEND_API_KEY) : undefined;
  return {
    mode: mode as AuthRuntimeEnvironment["mode"], deployed, baseURL: base.origin,
    rpID, rpOrigin: rpOrigin.origin, secret, mailMode: env.AUTH_MAIL_MODE,
    ...(mailFrom === undefined ? {} : { mailFrom }),
    ...(apiKey === undefined ? {} : { resendApiKey: apiKey }),
    trustedProxyCidrs: trustedProxyCidrs(env.AUTH_TRUSTED_PROXY_CIDRS)
  };
}
