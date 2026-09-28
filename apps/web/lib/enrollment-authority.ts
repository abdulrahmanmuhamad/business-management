import type { AuthenticatedPolicyContext } from "@bm/database";

export function canManageEnrollment(context: AuthenticatedPolicyContext): boolean {
  const membership = context.membership;
  if (membership?.role === "primary_owner" && membership.protectedPrimary) return true;
  if (membership?.role !== "partner" && membership?.role !== "manager") return false;
  return context.grants.some((grant) => grant.feature === "memberships" && grant.locationId === null &&
    grant.actions.includes("manage_assignments") &&
    (grant.fields.includes("*") || grant.fields.includes("enrollment_invitation")));
}
