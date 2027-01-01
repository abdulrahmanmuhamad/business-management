import { authorize, type AuthorizationSubject, type PermissionFeature, type PermissionAction } from "@bm/domain";
import type { ShellNavigationItem, ShellRole } from "./ui-shell";

/** Presentation only: every destination and command still rechecks server authority. */
export function authorizedNavigation(items: readonly ShellNavigationItem[], role: ShellRole,
  subject: AuthorizationSubject, locationIds: readonly string[],
  /** Employees only: the report duties their published shifts carry. Reports without a duty leave the menu. */
  duties?: { readonly pos: boolean; readonly pnc: boolean },
  /**
   * FX-05 / UX-08: the locations where Cash reconciliation and Money transfers are actually usable, from the canonical
   * cash rule (bm.navigation_capabilities: bm.cash_level and the owner's manager-off switch). Missing or unavailable
   * (null/undefined) never means allowed: those links are left out.
   */
  cashLocations?: ReadonlySet<string> | null): readonly ShellNavigationItem[] {
  const allowed = (id: string, feature: PermissionFeature, action: PermissionAction, fields: readonly string[] = []) =>
    authorize(subject, { locationId: id, feature, action, fields }).allowed;
  return items.filter(item => {
    if (["home", "documents"].includes(item.id)) return true;
    // These pages expose existing self-service endpoints, even outside a live shift.
    if (["my_entries", "notifications", "pay", "workforce", "schedule"].includes(item.id) && role !== "support") return true;
    // Messages: anyone who belongs to a location; the server decides the audience. Support never has it.
    if (item.id === "messages") return role !== "support" && locationIds.length > 0;
    if (role === "employee" && duties !== undefined && (item.id === "pos" && !duties.pos || item.id === "pnc" && !duties.pnc)) return false;
    return locationIds.some(id => {
      switch (item.id) {
        case "pnc": case "vendors": case "categories": return allowed(id, "operations", "view", ["operations.*"]) && (item.id === "pnc" || role !== "employee");
        case "locations": return allowed(id, "about", "view", ["locations.settings"]);
        case "people": return allowed(id, "memberships", "manage_assignments") || allowed(id, "location_assignments", "manage_assignments");
        // Guests: whoever may give someone a place at the location (owner, partner, its managers).
        case "guests": return role !== "employee" && (allowed(id, "memberships", "manage_assignments") || allowed(id, "location_assignments", "manage_assignments"));
        // FX-05: the same rule as the cash workflows, never generic Operations view; a manager the owner turned off gets
        // no dead-end link, and grants at one location never open another.
        case "cash": case "transfers": return role !== "employee" && role !== "support" && cashLocations?.has(id) === true;
        case "operations": return allowed(id, "operations", "view", ["operations.*"]);
        case "pos": return allowed(id, "operations", "view", ["operations.*"]) ||
          (role !== "employee" && allowed(id, "evidence", "create", ["evidence"]));
        case "reports": return allowed(id, "financial_reports", "view", ["reports.*"]) &&
          allowed(id, "operations", "view", ["operations.*"]);
        case "settings": return allowed(id, "about", "view", ["locations.settings"]);
        case "administration": return allowed(id, "memberships", "manage_assignments") ||
          (allowed(id, "location_assignments", "manage_assignments") &&
            // resolve_location_access_setup adds this delegation ceiling only for managers.
            (role !== "manager" || (subject.grants.some(grant => grant.locationId === id && grant.feature === 'operations' && grant.canDelegate &&
              ['view', 'create', 'edit'].every(action => grant.actions.includes(action as PermissionAction)) &&
              (grant.fields.includes('*') || grant.fields.includes('operations.*'))) &&
            subject.grants.some(grant => grant.locationId === id && grant.feature === 'schedules' && grant.canDelegate &&
              ['view', 'create', 'edit', 'cancel', 'approve'].every(action => grant.actions.includes(action as PermissionAction)) &&
              (grant.fields.includes('*') || ['schedule', 'operations.*'].every(field => grant.fields.includes(field))))))) ||
          allowed(id, "sales_categories", "edit") || allowed(id, "sales_categories", "create");
        default: return false;
      }
    });
  });
}
