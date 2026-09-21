import { readAuthorizedLocationAbout } from "@bm/database";
import type { AuthenticatedPolicyContext } from "@bm/database";
import { policyPool } from "./server-context";
import { demoBoundaryActive } from "./demo-boundary";
import type { ShellLocation } from "./ui-shell";

interface CurrentShellContext {
  readonly session: { readonly user: { readonly id: string } };
  readonly policy: AuthenticatedPolicyContext;
}

export async function authorizedShellLocations(current: CurrentShellContext): Promise<readonly ShellLocation[]> {
  if (current.policy.support !== undefined && current.policy.supportGrantId !== undefined &&
      current.policy.tenantId !== undefined) {
    const tenantId = current.policy.tenantId;
    const supportGrantId = current.policy.supportGrantId;
    const demoLocationNames: Readonly<Record<string, string>> = {
      "00000000-0000-4000-8000-000000001101": "Maple Harbor Fuel",
      "00000000-0000-4000-8000-000000001102": "Lantern Market",
      "00000000-0000-4000-8000-000000002101": "Juniper Kitchen"
    };
    const locations = await Promise.all(current.policy.support.locations.map(async (locationId): Promise<ShellLocation | undefined> => {
      try {
        const location = await readAuthorizedLocationAbout(policyPool(), {
          tenantId,
          actorUserId: current.session.user.id,
          locationId,
          supportGrantId
        });
        if (location !== undefined) return { locationId: location.id, name: location.name, role: "support" as const };
        const demoName = demoBoundaryActive() ? demoLocationNames[locationId] : undefined;
        return demoName === undefined ? undefined : { locationId, name: demoName, role: "support" as const };
      } catch {
        const demoName = demoBoundaryActive() ? demoLocationNames[locationId] : undefined;
        return demoName === undefined ? undefined : { locationId, name: demoName, role: "support" as const };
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
