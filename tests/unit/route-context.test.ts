import { describe, expect, it } from "vitest";
import { locationSwitchQuery, retainedFields } from "../../apps/web/lib/route-context";

// FX-10 / UX-06: switching location keeps a valid date/module/view and drops record IDs, cursors and unknown fields.
const switched = (path: string, query: string) => locationSwitchQuery(path, new URLSearchParams(query), "B").toString();

describe("route context on location switch", () => {
  it("keeps a valid business date and module on Daily Operations", () => {
    expect(switched("/operations", "location=A&date=2026-12-03&module=fuel")).toBe("location=B&date=2026-12-03&module=fuel");
  });
  it("drops an invalid date, an unknown module and any record or document id", () => {
    expect(switched("/operations", "location=A&date=2026-02-30&module=hack&record=123")).toBe("location=B");
    expect(switched("/pos", "location=A&date=2026-12-03&tab=tills&doc=5f0c2a9e-1b2c-4d3e-8f40-1234567890ab")).toBe("location=B&date=2026-12-03&tab=tills");
  });
  it("preserves only an already-explicit legacy Schedule builder preference", () => {
    expect(switched("/schedule", "location=A&date=2026-12-03&builder=legacy&record=old&search=person&unknown=value")).toBe("location=B&date=2026-12-03&builder=legacy");
    expect(switched("/schedule", "location=A&date=2026-12-03&builder=anything-else")).toBe("location=B&date=2026-12-03");
    expect(switched("/schedule", "location=A&date=2026-12-03")).toBe("location=B&date=2026-12-03");
    expect(switched("/operations", "location=A&builder=legacy")).toBe("location=B");
  });
  it("keeps the administration view and the pattern screen, not a cursor", () => {
    expect(switched("/administration", "location=A&view=modules&screen=pattern&cursor=abc")).toBe("location=B&view=modules&screen=pattern");
  });
  it("keeps nothing but the location on pages without a policy, and never a PNC window", () => {
    expect(switched("/cash", "location=A&from=2026-11-01")).toBe("location=B");
    expect(switched("/unknown", "location=A&date=2026-12-03")).toBe("location=B");
    expect(["/operations", "/pos", "/schedule", "/workforce", "/workspace"].flatMap(retainedFields)).not.toContain("window");
  });
});
