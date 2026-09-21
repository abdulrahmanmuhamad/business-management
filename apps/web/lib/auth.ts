import { passkey } from "@better-auth/passkey";
import {
  consumeOtpPrincipalRateLimit,
  createAuthDatabasePool,
  type DatabasePool,
  type OtpPrincipalOperation
} from "@bm/database";
import { betterAuth } from "better-auth";
import { emailOTP } from "better-auth/plugins";
import { markCapturedOtpUsed, sendAuthenticationOtp } from "./otp-transport";
import { authenticationIpOptions, resolveAuthEnvironment } from "./auth-environment";

const globalAuth = globalThis as typeof globalThis & {
  bmAuthPool?: ReturnType<typeof createAuthDatabasePool>;
  bmAuth?: ReturnType<typeof createBusinessAuth>;
  bmAuthHandler?: (request: Request) => Promise<Response>;
};

export function authPool() {
  const databaseUrl = process.env.DATABASE_URL;
  if (databaseUrl === undefined) throw new Error("DATABASE_URL is required for authentication.");
  globalAuth.bmAuthPool ??= createAuthDatabasePool(databaseUrl);
  return globalAuth.bmAuthPool;
}

const environment = resolveAuthEnvironment(process.env);

const otpPrincipalRules = new Map<string, {
  readonly operation: OtpPrincipalOperation;
  readonly windowSeconds: number;
  readonly max: number;
}>([
  ["/email-otp/send-verification-otp", { operation: "send", windowSeconds: 60, max: 3 }],
  ["/sign-in/email-otp", { operation: "verify", windowSeconds: 300, max: 3 }],
  ["/email-otp/check-verification-otp", { operation: "verify", windowSeconds: 300, max: 3 }],
  ["/email-otp/verify-email", { operation: "verify", windowSeconds: 300, max: 3 }],
  ["/forget-password/email-otp", { operation: "verify", windowSeconds: 300, max: 3 }],
  ["/email-otp/reset-password", { operation: "verify", windowSeconds: 300, max: 3 }]
]);

function authenticationPath(url: string): string | undefined {
  const pathname = new URL(url).pathname;
  for (const path of otpPrincipalRules.keys()) {
    if (pathname === path || pathname.endsWith(`/api/auth${path}`)) return path;
  }
  return undefined;
}

export function createBusinessAuth(database: DatabasePool = authPool()) {
  return betterAuth({
  appName: "Business Management",
  baseURL: environment.baseURL,
  secret: environment.secret,
  trustedOrigins: [environment.rpOrigin],
  database,
  emailAndPassword: { enabled: false },
  user: {
    modelName: "users",
    fields: {
      emailVerified: "email_verified",
      createdAt: "created_at",
      updatedAt: "updated_at"
    },
    additionalFields: {
      status: { type: "string", required: true, defaultValue: "active", input: false }
    }
  },
  session: {
    modelName: "sessions",
    expiresIn: 60 * 60 * 12,
    updateAge: 60 * 60,
    disableSessionRefresh: true,
    cookieCache: { enabled: false },
    fields: {
      userId: "user_id",
      expiresAt: "expires_at",
      ipAddress: "ip_address",
      userAgent: "user_agent",
      createdAt: "created_at",
      updatedAt: "updated_at"
    },
    additionalFields: {
      authMethod: { type: "string", required: true, defaultValue: "unknown", input: false, fieldName: "auth_method" },
      authenticatedAt: { type: "date", required: true, defaultValue: () => new Date(), input: false, fieldName: "authenticated_at" },
      selectedTenantId: { type: "string", required: false, input: false, fieldName: "selected_tenant_id" },
      selectedSupportGrantId: { type: "string", required: false, input: false, fieldName: "selected_support_grant_id" }
    }
  },
  account: {
    modelName: "accounts",
    fields: {
      userId: "user_id",
      accountId: "account_id",
      providerId: "provider_id",
      accessToken: "access_token",
      refreshToken: "refresh_token",
      idToken: "id_token",
      accessTokenExpiresAt: "access_token_expires_at",
      refreshTokenExpiresAt: "refresh_token_expires_at",
      createdAt: "created_at",
      updatedAt: "updated_at"
    }
  },
  verification: {
    modelName: "verifications",
    fields: { expiresAt: "expires_at", createdAt: "created_at", updatedAt: "updated_at" }
  },
  databaseHooks: {
    session: {
      create: {
        before: async (session, context) => {
          const result = await database.query<{ status: string }>(
            "SELECT status FROM bm_auth.users WHERE id = $1", [session.userId]
          );
          if (result.rows[0]?.status !== "active") return false;
          const path = context?.path ?? "";
          return { data: { ...session, authMethod: path.includes("passkey") ? "passkey" : path.includes("email-otp") ? "email_otp" : "unknown", authenticatedAt: new Date() } };
        }
      },
      delete: {
        after: async (session) => {
          await database.query(
            `INSERT INTO bm_auth.security_events (id, actor_user_id, subject_user_id, action)
             VALUES (gen_random_uuid(), $1, $1, 'session.revoked')`,
            [session.userId]
          );
        }
      }
    }
  },
  advanced: {
    cookiePrefix: "bm",
    useSecureCookies: environment.deployed,
    database: { generateId: "uuid" },
    ipAddress: authenticationIpOptions(environment)
  },
  rateLimit: {
    enabled: true,
    window: 60,
    max: 100,
    storage: "database",
    modelName: "rate_limits",
    fields: { key: "key", count: "count", lastRequest: "last_request" },
    ...(environment.trustedProxyCidrs.length === 0 ? {
      // The application principal limiter below owns these paths when no
      // trusted proxy chain is configured. Retain a generous shared path-level
      // abuse ceiling without turning the three-attempt principal quota into
      // one global bucket for every user.
      customRules: Object.fromEntries([...otpPrincipalRules.keys()].map((path) => [path, { window: 60, max: 100 }]))
    } : {})
  },
  plugins: [
    emailOTP({
      sendVerificationOTP: sendAuthenticationOtp,
      disableSignUp: true,
      expiresIn: 300,
      allowedAttempts: 3,
      storeOTP: "hashed",
      resendStrategy: "rotate",
      rateLimit: { window: 60, max: 3 }
    }),
    passkey({
      rpID: environment.rpID,
      rpName: "Business Management",
      origin: environment.rpOrigin,
      authenticatorSelection: {
        residentKey: "preferred",
        userVerification: "required"
      },
      registration: {
        requireSession: true,
        afterVerification: async ({ user }) => {
          await database.query(
            `INSERT INTO bm_auth.security_events (id, actor_user_id, subject_user_id, action)
             VALUES (gen_random_uuid(), $1, $1, 'passkey.registered')`,
            [user.id]
          );
        }
      },
      schema: {
        passkey: {
          modelName: "passkeys",
          fields: {
            userId: "user_id",
            publicKey: "public_key",
            credentialID: "credential_id",
            deviceType: "device_type",
            backedUp: "backed_up",
            createdAt: "created_at"
          }
        }
      }
    })
  ]
  });
}

export function businessAuth() {
  globalAuth.bmAuth ??= createBusinessAuth();
  return globalAuth.bmAuth;
}

export function createBusinessAuthRequestHandler(
  businessAuth: ReturnType<typeof createBusinessAuth>,
  database: DatabasePool,
  secret = environment.secret
): (request: Request) => Promise<Response> {
  return async (request) => {
    let verifiedEmail: string | undefined;
    let authPath: string | undefined;
    if (request.method === "POST") {
      const path = authenticationPath(request.url);
      authPath = path;
      const rule = path === undefined ? undefined : otpPrincipalRules.get(path);
      if (rule !== undefined) {
        const body: unknown = await request.clone().json().catch(() => null);
        const email = body !== null && typeof body === "object" && "email" in body &&
          typeof body.email === "string" ? body.email : undefined;
        if (email !== undefined) {
          verifiedEmail = email;
          try {
            const result = await consumeOtpPrincipalRateLimit(database, { email, secret, ...rule });
            if (!result.allowed) {
              return Response.json({ message: "Too many requests. Please try again later." }, {
                status: 429,
                headers: {
                  "Retry-After": String(result.retryAfterSeconds),
                  "X-Retry-After": String(result.retryAfterSeconds)
                }
              });
            }
          } catch {
            return Response.json({ message: "Authentication is temporarily unavailable." }, { status: 503 });
          }
        }
      }
    }
    const response = await businessAuth.handler(request);
    if (response.ok && authPath === "/sign-in/email-otp" && verifiedEmail !== undefined) {
      markCapturedOtpUsed(verifiedEmail);
    }
    return response;
  };
}

export async function businessAuthHandler(request: Request): Promise<Response> {
  globalAuth.bmAuthHandler ??= createBusinessAuthRequestHandler(businessAuth(), authPool());
  return globalAuth.bmAuthHandler(request);
}
