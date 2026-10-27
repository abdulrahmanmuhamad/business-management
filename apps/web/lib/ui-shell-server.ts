import { readAuthorizedLocationAbout, getOperationalReportLocation } from "@bm/database";
import type { AuthenticatedPolicyContext } from "@bm/database";
import { policyPool } from "./server-context";
import type { ShellLocation } from "./ui-shell";

interface CurrentShellContext {
  readonly session: { readonly user: { readonly id: string };readonly session:{readonly id:string} };
  readonly policy: AuthenticatedPolicyContext;
}

export async function authorizedShellLocations(current: CurrentShellContext,reporting=false): Promise<readonly ShellLocation[]> {
  if (current.policy.support !== undefined && current.policy.supportGrantId !== undefined &&
      current.policy.tenantId !== undefined) {
    const tenantId = current.policy.tenantId;
    const supportGrantId = current.policy.supportGrantId;
    const locations = await Promise.all(current.policy.support.locations.map(async (locationId): Promise<ShellLocation | undefined> => {
      try {
        const location = reporting ? await getOperationalReportLocation(policyPool(),{sessionId:current.session.session.id,supportGrantId,locationId}) : await readAuthorizedLocationAbout(policyPool(), {
          tenantId,
          actorUserId: current.session.user.id,
          locationId,
          supportGrantId
        });
        return location === undefined ? undefined : {
          locationId: location.id,
          name: location.name,
          role: "support" as const
        };
      } catch {
        return undefined;
      }
    }));
    return locations.filter((location): location is ShellLocation => location !== undefined);
  }
  return current.policy.locations.map((location) => ({
    locationId: location.locationId,
    name: location.name,
    role: location.role
  }));
}
