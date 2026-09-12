import { passkey } from "@better-auth/passkey";
import { createAuthDatabasePool, type DatabasePool } from "@bm/database";
import { betterAuth } from "better-auth";
import { emailOTP } from "better-auth/plugins";
import { sendAuthenticationOtp } from "./otp-transport";
import { resolveAuthEnvironment } from "./auth-environment";

const globalAuth = globalThis as typeof globalThis & {
  bmAuthPool?: ReturnType<typeof createAuthDatabasePool>;
};

export function authPool() {
  const databaseUrl = process.env.DATABASE_URL;
  if (databaseUrl === undefined) throw new Error("DATABASE_URL is required for authentication.");
  globalAuth.bmAuthPool ??= createAuthDatabasePool(databaseUrl);
  return globalAuth.bmAuthPool;
}

const environment = resolveAuthEnvironment(process.env);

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
    database: { generateId: "uuid" }
  },
  rateLimit: {
    enabled: true,
    window: 60,
    max: 100,
    storage: "database",
    modelName: "rate_limits",
    fields: { key: "key", count: "count", lastRequest: "last_request" }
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

export const auth = createBusinessAuth();
