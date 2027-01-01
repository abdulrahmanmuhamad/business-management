export type ShellRole = "primary_owner" | "partner" | "manager" | "employee" | "support";

export interface ShellLocation {
  readonly locationId: string;
  readonly name: string;
  readonly role: ShellRole;
}

export interface ShellNavigationItem {
  readonly id: "home" | "operations" | "my_entries" | "schedule" | "pay" | "pos" | "pnc" | "vendors" | "categories" | "reports" | "documents" | "cash" | "transfers" | "workforce" | "administration" | "settings" | "notifications" | "locations" | "people" | "guests" | "messages";
  readonly label: string;
  readonly href?: string;
  readonly supportingText?: string;
  /** Sidebar group heading for owners and managers (Phase 4 navigation). */
  readonly group?: "Today" | "Team" | "Money" | "Reports" | "Settings" | "Me";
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

export function moduleHref(path: string, selection: string): string {
  if (selection === "") return path;
  const query = new URLSearchParams({ location: selection });
  return `${path}?${query.toString()}`;
}

export function shellNavigation(role: ShellRole, selection = "", storePartner = false): readonly ShellNavigationItem[] {
  const home: ShellNavigationItem = { id: "home", label: role === "employee" ? "Home" : role === "support" ? "Scoped overview" : "Overview", href: locationHref(selection) };
  const operations: ShellNavigationItem = { id: "operations", label: role === "employee" ? "Transactions" : "Operations", href: moduleHref("/operations", selection) };
  const schedule: ShellNavigationItem = { id: "schedule", label: role === "employee" ? "My schedule" : "Schedule", href: moduleHref("/schedule", selection) };
  const pay: ShellNavigationItem = { id: "pay", label: role === "employee" ? "My pay" : "Pay", href: moduleHref("/pay", selection) };
  const pos: ShellNavigationItem = { id: "pos", label: "POS reports", href: moduleHref("/pos", selection) };
  const notifications:ShellNavigationItem={id:'notifications',label:'Notifications',href:'/notifications'};
  // PNC reports sit directly after POS reports for every role that has them.
  const pnc: ShellNavigationItem = { id: "pnc", label: "PNC reports", href: `${moduleHref("/operations", selection)}${selection ? "&" : "?"}module=pnc` };
  const grouped = (group: NonNullable<ShellNavigationItem['group']>, item: ShellNavigationItem): ShellNavigationItem => ({ ...item, group });
  // Documents (owner, 16 Nov 2026): every location's files and the Company area, for everyone.
  const documents: ShellNavigationItem = { id: "documents", label: "Documents", href: moduleHref("/documents", selection) };
  // Messages (owner, 25 Dec 2026): announcements, team chat and private chats. Never for support sessions.
  const messages: ShellNavigationItem = { id: "messages", label: "Messages", href: moduleHref("/messages", selection) };
  if (role === "employee") {
    return [
      grouped('Today', home),
      grouped('Today', operations),
      grouped('Today', messages),
      grouped('Me', { id: "my_entries", label: "My entries", href: "/my-entries" }),
      grouped('Me', schedule),
      grouped('Me', { id: "workforce", label: "My hours", href: moduleHref("/workforce", selection) }),
      grouped('Me', pay),
      grouped('Me', documents),
      grouped('Reports', pos),
      grouped('Reports', pnc),
      notifications
    ];
  }
  if (role === "support") {
    return [
      home,
      { ...operations, label: "Scoped operations" },
      { ...schedule, label: "Scoped schedule" },
      { id: "workforce", label: "Scoped hours", href: moduleHref("/workforce", selection) },
      pos,
      { id: "settings", label: "Scoped settings", href: moduleHref("/settings", selection) },
      { id: "reports", label: "Scoped reports", href: moduleHref('/reports', selection) }
    ];
  }
  const hours: ShellNavigationItem = { id: 'workforce', label: 'Hours', href: moduleHref('/workforce', selection) };
  const settings: ShellNavigationItem = { id: 'settings', label: 'Location settings', href: moduleHref('/settings', selection) };
  const reports: ShellNavigationItem = { id: 'reports', label: 'Reports', href: moduleHref('/reports', selection) };
  const administration: ShellNavigationItem = { id: 'administration', label: 'Operational setup', href: moduleHref('/administration', selection) };
  const workspace: ShellNavigationItem = { id: 'my_entries', label: 'My workspace', href: moduleHref('/workspace', selection) };
  const categories: ShellNavigationItem = { id: 'categories', label: 'Categories', href: moduleHref('/categories', selection) };
  const vendors: ShellNavigationItem = { id: 'vendors', label: 'Vendors', href: moduleHref('/vendors', selection) };
  const guests: ShellNavigationItem = { id: 'guests', label: 'Guests', href: moduleHref('/guests', selection) };
  // Cash reconciliation and Money transfers (owner, 16 Nov 2026): owners and the managers the owner allows.
  const cash: ShellNavigationItem = { id: 'cash', label: 'Cash reconciliation', href: moduleHref('/cash', selection) };
  const transfers: ShellNavigationItem = { id: 'transfers', label: 'Money transfers', href: '/transfers' };
  const locations = grouped('Settings', { id: 'locations', label: 'Locations', href: `${moduleHref('/administration', selection)}${selection ? '&' : '?'}view=locations` });
  if (role === 'manager') return [
    grouped('Today', home), grouped('Today', operations), grouped('Today', categories), grouped('Today', pos), grouped('Today', pnc),
    grouped('Team', schedule), grouped('Team', hours), grouped('Team', pay), grouped('Team', messages), grouped('Team', guests),
    // Owner, 18 Nov 2026: managers reach People (roles, Manage access, Invitations) from the menu.
    grouped('Team', { id: 'people', label: storePartner ? 'People & access' : 'People & invites', href: `${moduleHref('/administration', selection)}${selection ? '&' : '?'}view=people` }),
    // FX-10: Today, Team, Money, Reports, Settings (owner/manager); every old address still works.
    grouped('Money', cash), grouped('Money', transfers), grouped('Money', vendors),
    grouped('Reports', reports), grouped('Reports', documents),
    // A partner with only some stores can open a store (owner, 24 Dec 2026).
    ...(storePartner ? [locations] : []),
    grouped('Settings', settings), grouped('Settings', administration),
    grouped('Me', workspace),
    notifications
  ];
  return [
    grouped('Today', home), grouped('Today', operations), grouped('Today', categories), grouped('Today', pos), grouped('Today', pnc),
    grouped('Team', schedule), grouped('Team', hours), grouped('Team', pay), grouped('Team', messages), grouped('Team', guests),
    grouped('Team', { id: 'people', label: 'People & access', href: `${moduleHref('/administration', selection)}${selection ? '&' : '?'}view=people` }),
    grouped('Money', cash), grouped('Money', transfers), grouped('Money', vendors),
    grouped('Reports', reports), grouped('Reports', documents),
    locations,
    grouped('Settings', settings), grouped('Settings', administration),
    grouped('Me', workspace),
    notifications
  ];
}

/** Items in sidebar order, split by their group heading (ungrouped items share one "" group). */
export function navigationGroups(items: readonly ShellNavigationItem[]): readonly (readonly [string, readonly ShellNavigationItem[]])[] {
  const groups: [string, ShellNavigationItem[]][] = [];
  for (const item of items) {
    const name = item.group ?? '';
    const last = groups.at(-1);
    if (last && last[0] === name) last[1].push(item); else groups.push([name, [item]]);
  }
  return groups;
}
