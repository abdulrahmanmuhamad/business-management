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
  return {
    mode: mode as AuthRuntimeEnvironment["mode"], deployed, baseURL: base.origin,
    rpID, rpOrigin: rpOrigin.origin, secret, mailMode: env.AUTH_MAIL_MODE
  };
}
