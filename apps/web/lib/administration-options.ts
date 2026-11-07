/** Choices for setup forms, so people pick from a list instead of typing codes (Phase 4 step 5b). */

export const commonTimezones = [
  ["America/New_York", "Eastern time (New York)"],
  ["America/Chicago", "Central time (Chicago)"],
  ["America/Denver", "Mountain time (Denver)"],
  ["America/Phoenix", "Mountain time, no daylight saving (Phoenix)"],
  ["America/Los_Angeles", "Pacific time (Los Angeles)"],
  ["America/Anchorage", "Alaska time (Anchorage)"],
  ["Pacific/Honolulu", "Hawaii time (Honolulu)"]
] as const;

/** Every other time zone this browser knows, for locations outside the common list. */
export function otherTimezones(): readonly string[] {
  const known = new Set<string>(commonTimezones.map(([value]) => value));
  try {
    return (Intl as unknown as { supportedValuesOf(key: "timeZone"): string[] }).supportedValuesOf("timeZone").filter((zone) => !known.has(zone));
  } catch {
    return [];
  }
}

export const supportRecordTypes = [
  ["operations", "Daily operations"],
  ["payroll", "Pay"],
  ["advances", "Advances"],
  ["scheduling", "Schedules"],
  ["locations", "Location settings"],
  ["business_roles", "Roles and access"],
  ["reports", "Reports"],
  ["evidence", "Report files and photos"],
  ["retention", "Record retention"]
] as const;

export const supportActions = [
  ["view", "View"],
  ["create", "Add"],
  ["edit", "Change"],
  ["cancel", "Cancel"],
  ["approve", "Approve"],
  ["export", "Export"],
  ["settings", "Change settings"]
] as const;

/** Splits "a, b,, c" into clean field names. */
export function parseFieldList(text: string): string[] {
  return text.split(",").map((value) => value.trim()).filter(Boolean);
}
