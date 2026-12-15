import { describe, expect, it } from "vitest";
import { localInputIn, shiftChoices } from "../../apps/web/lib/shift-choices";

// Owner, 15 Dec 2026: the shift list on Hours shows one person's started shifts, newest first, with today's chosen.
const zone = "America/New_York";
const now = Date.parse("2026-12-15T15:00:00Z"); // Tue Dec 15, 10:00 in New York
const shift = (id: string, who: string, date: string, startUtc: string, endUtc: string, location = "loc-a") =>
  ({ id, subject_membership_id: who, location_id: location, local_date: date, starts_at: startUtc, ends_at: endUtc, timezone: zone, state: "published" });
const records = [
  shift("c", "ahmed", "2026-12-09", "2026-12-09T11:00:00Z", "2026-12-09T23:00:00Z"),
  shift("x", "bishwa", "2026-12-15", "2026-12-15T11:00:00Z", "2026-12-15T23:00:00Z"),
  shift("a", "ahmed", "2026-12-15", "2026-12-15T11:00:00Z", "2026-12-15T23:00:00Z"),
  shift("f", "ahmed", "2026-12-16", "2026-12-16T11:00:00Z", "2026-12-16T23:00:00Z"),
  shift("b", "ahmed", "2026-12-13", "2026-12-13T23:00:00Z", "2026-12-14T11:00:00Z"),
  shift("o", "ahmed", "2026-09-01", "2026-09-01T10:00:00Z", "2026-09-01T22:00:00Z"),
  shift("l", "ahmed", "2026-12-14", "2026-12-14T11:00:00Z", "2026-12-14T23:00:00Z", "loc-b")
];

describe("shift choices on Hours", () => {
  it("shows only the chosen person's started shifts at the location, newest first, today chosen", () => {
    const result = shiftChoices(records, { membershipId: "ahmed", locationId: "loc-a" }, { timezone: zone, now });
    const ids = result.groups.flatMap((group) => group.items.map((item) => item.id));
    expect(ids).toEqual(["a", "b", "c"]); // no Bishwa, no future shift "f", no other location, the old one hidden
    expect(result.defaultId).toBe("a");
    expect(result.hiddenEarlier).toBe(1);
    expect(result.groups.map((group) => group.label)).toEqual(["This week", "Last week"]);
    expect(result.groups[0]?.items[0]?.label).toBe("Today · Tue, Dec 15 · 6:00 AM – 6:00 PM");
  });
  it("chooses the most recent shift when there is none today, and shows earlier ones on request", () => {
    const later = Date.parse("2026-12-18T15:00:00Z");
    const result = shiftChoices(records.filter((item) => item.id !== "a"), { membershipId: "ahmed", locationId: "loc-a" }, { timezone: zone, now: later, showEarlier: true });
    expect(result.defaultId).toBe("f");
    expect(result.hiddenEarlier).toBe(0);
    expect(result.groups.flatMap((group) => group.items.map((item) => item.id))).toEqual(["f", "b", "c", "o"]);
  });
  it("keeps the latest shift even when it is older than the recent window", () => {
    const result = shiftChoices(records.filter((item) => item.id === "o"), { membershipId: "ahmed", locationId: "loc-a" }, { timezone: zone, now });
    expect(result.defaultId).toBe("o");
  });
  it("shows nothing without a person, and accepts records that are already one person's", () => {
    expect(shiftChoices(records, { membershipId: null, locationId: "loc-a" }, { timezone: zone, now }).total).toBe(0);
    expect(shiftChoices(records.filter((item) => item.subject_membership_id === "bishwa"), { membershipId: "*", locationId: null }, { timezone: zone, now }).defaultId).toBe("x");
  });
  it("fills Start and End in the location's wall time", () => {
    expect(localInputIn("2026-12-15T11:00:00Z", zone)).toBe("2026-12-15T06:00");
  });
});
