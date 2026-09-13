import { createDatabasePool, resolvePolicyContext, type AuthenticatedPolicyContext } from "@bm/database";
import { headers } from "next/headers";
import { auth } from "./auth";
import { isSessionValidAt } from "./session-validity";

const globalPolicy = globalThis as typeof globalThis & {
  bmPolicyPool?: ReturnType<typeof createDatabasePool>;
};

export function policyPool() {
  const databaseUrl = process.env.DATABASE_URL;
  if (databaseUrl === undefined) throw new Error("DATABASE_URL is required.");
  globalPolicy.bmPolicyPool ??= createDatabasePool(databaseUrl);
  return globalPolicy.bmPolicyPool;
}

export async function authenticatedContext(): Promise<{
  readonly session: NonNullable<Awaited<ReturnType<typeof auth.api.getSession>>>;
  readonly policy: AuthenticatedPolicyContext;
} | null> {
  const session = await auth.api.getSession({ headers: await headers() });
  if (session === null || !isSessionValidAt(new Date(session.session.expiresAt), new Date())) return null;
  try {
    const selectedTenantId = typeof session.session.selectedTenantId === "string"
      ? session.session.selectedTenantId : undefined;
    const supportGrantId = typeof session.session.selectedSupportGrantId === "string"
      ? session.session.selectedSupportGrantId : undefined;
    return {
      session,
      policy: await resolvePolicyContext(policyPool(), session.user.id, {
        ...(selectedTenantId === undefined ? {} : { selectedTenantId }),
        ...(supportGrantId === undefined ? {} : { supportGrantId })
      })
    };
  } catch {
    return null;
  }
}
