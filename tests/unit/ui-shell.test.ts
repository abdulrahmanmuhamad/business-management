import { describe, expect, it } from "vitest";
import {
  canSelectAllManagedLocations,
  locationHref,
  resolveLocationSelection,
  roleLabel,
  navigationGroups,
  shellNavigation,
  type ShellLocation
} from "../../apps/web/lib/ui-shell";

const ownerLocations: readonly ShellLocation[] = [
  { locationId: "00000000-0000-4000-8000-000000000101", name: "North Market", role: "primary_owner" },
  { locationId: "00000000-0000-4000-8000-000000000102", name: "River Street", role: "primary_owner" }
];

describe("BM-023 shell location selection", () => {
  it("selects the sole authorized location deterministically", () => {
    expect(resolveLocationSelection(ownerLocations.slice(0, 1), undefined)).toEqual({
      kind: "location",
      value: ownerLocations[0]?.locationId,
      location: ownerLocations[0],
      invalidRequest: false
    });
  });

  it("defaults managing roles with multiple locations to All Managed Locations", () => {
    expect(canSelectAllManagedLocations(ownerLocations)).toBe(true);
    expect(resolveLocationSelection(ownerLocations, undefined)).toEqual({
      kind: "all",
      value: "all",
      invalidRequest: false
    });
  });

  it("never accepts an unknown or stale location identifier", () => {
    const selection = resolveLocationSelection(
      ownerLocations,
      "00000000-0000-4000-8000-000000000999"
    );
    expect(selection).toEqual({ kind: "all", value: "all", invalidRequest: true });
    expect(JSON.stringify(selection)).not.toContain("00000000-0000-4000-8000-000000000999");
  });

  it("does not offer an all-location union to employees", () => {
    const employeeLocations: readonly ShellLocation[] = ownerLocations.map((location) => ({
      ...location,
      role: "employee"
    }));
    expect(canSelectAllManagedLocations(employeeLocations)).toBe(false);
    expect(resolveLocationSelection(employeeLocations, "all")).toMatchObject({
      kind: "location",
      value: employeeLocations[0]?.locationId,
      invalidRequest: true
    });
  });

  it("returns a safe empty state when revocation removes every location", () => {
    expect(resolveLocationSelection([], ownerLocations[0]?.locationId)).toEqual({
      kind: "none",
      value: "",
      invalidRequest: true
    });
  });

  it("encodes the selected location as inspectable navigation state", () => {
    expect(locationHref("all")).toBe("/?location=all");
    expect(locationHref(ownerLocations[0]?.locationId ?? "")).toBe(
      "/?location=00000000-0000-4000-8000-000000000101"
    );
  });
});

describe("BM-023 role labels and navigation", () => {
  it('groups the sidebar for owners and managers in order', () => {
    expect(navigationGroups(shellNavigation('manager', 'location-a').filter(item => item.id !== 'notifications')).map(([group]) => group)).toEqual(['Today', 'Team', 'Money', 'Reports', 'Settings', 'Me']);
    expect(navigationGroups(shellNavigation('employee')).map(([group]) => group)).toEqual(['Today', 'Me', 'Reports', '']);
  });
  it('keeps owner destinations unique and personal workspace after administration', () => {
    const navigation = shellNavigation('primary_owner', 'all');
    expect(new Set(navigation.map(item => item.id)).size).toBe(navigation.length);
    expect(navigation.filter(item => item.id !== 'notifications').map(item => `${item.group}: ${item.label}`)).toEqual([
      'Today: Overview', 'Today: Operations', 'Today: Categories', 'Today: POS reports', 'Today: PNC reports', 'Team: Schedule', 'Team: Hours', 'Team: Pay', 'Team: Messages', 'Team: Guests',
      // FX-10 (5 Dec 2026): Today, Team, Money, Reports, Settings; People joins Team and Locations joins Settings.
      'Team: People & access', 'Money: Cash reconciliation', 'Money: Money transfers', 'Money: Vendors', 'Reports: Reports', 'Reports: Documents',
      'Settings: Locations', 'Settings: Location settings', 'Settings: Operational setup', 'Me: My workspace']);
    // Documents (owner, 16 Nov 2026).
    expect(navigation.find(item => item.id === 'documents')?.href).toBe('/documents?location=all');
  });
  it("formats every approved shell role", () => {
    expect(roleLabel("primary_owner")).toBe("Primary Owner");
    expect(roleLabel("partner")).toBe("Partner");
    expect(roleLabel("manager")).toBe("Manager");
    expect(roleLabel("employee")).toBe("Employee");
    expect(roleLabel("support")).toBe("Platform Administrator");
  });

  it("keeps employee navigation reduced and excludes administration", () => {
    const labels = shellNavigation("employee").map((item) => item.label);
    expect(labels).toEqual([
      "Home", "Transactions", "Messages", "My entries", "My schedule", "My hours", "My pay", "Documents", "POS reports", "PNC reports", "Notifications"
    ]);
    expect(shellNavigation("employee").find((item) => item.id === "my_entries")?.href).toBe("/my-entries");
    expect(labels).not.toContain("Administration");
    expect(labels).not.toContain("Workforce");
  });

  it("links implemented management areas and keeps unfinished areas unavailable", () => {
    const navigation = shellNavigation("manager", ownerLocations[0]?.locationId);
    expect(navigation.find((item) => item.id === "home")?.href).toBe("/?location=00000000-0000-4000-8000-000000000101");
    expect(navigation.find((item) => item.id === "operations")?.href).toBe("/operations?location=00000000-0000-4000-8000-000000000101");
    expect(navigation.find((item) => item.id === "workforce")?.href).toBe("/workforce?location=00000000-0000-4000-8000-000000000101");
    expect(navigation.find((item) => item.id === "reports")?.href).toBe("/reports?location=00000000-0000-4000-8000-000000000101");
    expect(navigation.find((item) => item.id === "documents")?.href).toBe("/documents?location=00000000-0000-4000-8000-000000000101");
  });
  it('gives a partner with only some stores the manager menu plus Locations, where he can open a store', () => {
    const plain = shellNavigation('manager', 'location-a').map(item => item.id), partner = shellNavigation('manager', 'location-a', true);
    expect(plain).not.toContain('locations');
    expect(partner.map(item => item.id).filter(id => id !== 'locations')).toEqual(plain);
    expect(partner.find(item => item.id === 'people')?.label).toBe('People & access');
  });
  it('keeps the manager location hierarchy and personal workspace distinct', () => {
    const navigation = shellNavigation('manager', 'location-a');
    expect(navigation.slice(0, 8).map(item => item.label)).toEqual(['Overview', 'Operations', 'Categories', 'POS reports', 'PNC reports', 'Schedule', 'Hours', 'Pay']);
    expect(navigation.find(item => item.id === 'my_entries')?.href).toBe('/workspace?location=location-a');
    expect(navigation.find(item => item.id === 'documents')?.href).toBe('/documents?location=location-a');
    expect(shellNavigation('partner').find(item => item.id === 'administration')?.href).toBe('/administration');
  });
});
