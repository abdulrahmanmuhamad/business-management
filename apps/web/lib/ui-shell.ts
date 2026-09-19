export type ShellRole = "primary_owner" | "partner" | "manager" | "employee" | "support";

export interface ShellLocation {
  readonly locationId: string;
  readonly name: string;
  readonly role: ShellRole;
}

export interface ShellNavigationItem {
  readonly id: "home" | "operations" | "schedule" | "reports" | "documents" | "workforce" | "administration";
  readonly label: string;
  readonly href?: string;
  readonly supportingText?: string;
}

export type LocationSelection =
  | { readonly kind: "none"; readonly value: ""; readonly invalidRequest: boolean }
  | { readonly kind: "all"; readonly value: "all"; readonly invalidRequest: boolean }
  | {
      readonly kind: "location";
      readonly value: string;
      readonly location: ShellLocation;
      readonly invalidRequest: boolean;
    };

const managementRoles = new Set<ShellRole>(["primary_owner", "partner", "manager"]);

export function roleLabel(role: ShellRole): string {
  switch (role) {
    case "primary_owner": return "Primary Owner";
    case "partner": return "Partner";
    case "manager": return "Manager";
    case "employee": return "Employee";
    case "support": return "Platform Administrator";
  }
}

export function canSelectAllManagedLocations(locations: readonly ShellLocation[]): boolean {
  return locations.length > 1 && locations.every((location) => managementRoles.has(location.role));
}

export function resolveLocationSelection(
  locations: readonly ShellLocation[],
  requested: string | undefined
): LocationSelection {
  const allowAll = canSelectAllManagedLocations(locations);
  const fallback = (): LocationSelection => {
    if (locations.length === 0) return { kind: "none", value: "", invalidRequest: requested !== undefined };
    if (allowAll) return { kind: "all", value: "all", invalidRequest: requested !== undefined };
    const location = locations[0];
    if (location === undefined) return { kind: "none", value: "", invalidRequest: requested !== undefined };
    return { kind: "location", value: location.locationId, location, invalidRequest: requested !== undefined };
  };

  if (requested === undefined) return fallback();
  if (requested === "all") {
    return allowAll
      ? { kind: "all", value: "all", invalidRequest: false }
      : fallback();
  }
  const location = locations.find((candidate) => candidate.locationId === requested);
  return location === undefined
    ? fallback()
    : { kind: "location", value: location.locationId, location, invalidRequest: false };
}

export function locationHref(selection: string): string {
  if (selection === "") return "/";
  const query = new URLSearchParams({ location: selection });
  return `/?${query.toString()}`;
}

export function shellNavigation(role: ShellRole): readonly ShellNavigationItem[] {
  const home: ShellNavigationItem = { id: "home", label: "Home", href: "/" };
  if (role === "employee") {
    return [
      home,
      { id: "operations", label: "My work", supportingText: "Available in a later milestone" },
      { id: "schedule", label: "My schedule", supportingText: "Available in a later milestone" },
      { id: "documents", label: "Documents", supportingText: "Available in a later milestone" }
    ];
  }
  if (role === "support") {
    return [
      home,
      { id: "operations", label: "Scoped operations", supportingText: "No shell actions in this milestone" },
      { id: "reports", label: "Scoped reports", supportingText: "Available in a later milestone" }
    ];
  }
  return [
    home,
    { id: "operations", label: "Operations", supportingText: "Available in a later milestone" },
    { id: "schedule", label: "Schedule", supportingText: "Available in a later milestone" },
    { id: "reports", label: "Reports", supportingText: "Available in a later milestone" },
    { id: "documents", label: "Documents", supportingText: "Available in a later milestone" },
    { id: "workforce", label: "Workforce", supportingText: "Available in a later milestone" },
    { id: "administration", label: "Administration", supportingText: "Available in a later milestone" }
  ];
}
