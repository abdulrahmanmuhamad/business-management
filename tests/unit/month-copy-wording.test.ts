import { describe, expect, it } from "vitest";
import { capturedAfterClose, provenanceLine } from "../../apps/web/lib/month-copy-wording";

// Post-#252 audit CP30: a copy made from the owner's copy never claims more than that copy.
const stamp = (at: string) => at.slice(0, 10);
const base = { version: 1, frozen_at: "2026-12-01T00:00:00Z", source_sha256: "abc" };

describe("what a kept copy says it is", () => {
  it("a derived copy from a copy kept as the month closed says so", () => {
    expect(provenanceLine({ ...base, provenance: "derived", source_provenance: "as_closed", source_frozen_at: "2026-11-02T17:00:00Z" }, stamp)).toContain("as it closed");
    expect(capturedAfterClose({ ...base, provenance: "derived", source_provenance: "as_closed", source_frozen_at: "2026-11-02T17:00:00Z" })).toBeNull();
  });
  it("a derived copy from a copy captured later keeps that warning and its capture time", () => {
    const line = provenanceLine({ ...base, provenance: "derived", source_provenance: "captured_later", source_frozen_at: "2026-11-10T09:00:00Z" }, stamp);
    expect(line).toContain("captured on 2026-11-10, after the month closed");
    expect(line).toContain("not proven to be the month exactly as it closed");
    expect(line).not.toContain("version 1 as it closed");
    expect(capturedAfterClose({ ...base, provenance: "derived", source_provenance: "captured_later", source_frozen_at: "2026-11-10T09:00:00Z" })).toBe("2026-11-10T09:00:00Z");
  });
  it("a derived copy whose source is unknown does not claim the month as it closed", () => {
    const line = provenanceLine({ ...base, provenance: "derived", source_provenance: null, source_frozen_at: null }, stamp);
    expect(line).toContain("not proven to be the month exactly as it closed");
    expect(capturedAfterClose({ ...base, provenance: "derived", source_provenance: null, source_frozen_at: null })).toBe(base.frozen_at);
  });
  it("own copies say what they are", () => {
    expect(provenanceLine({ ...base, provenance: "as_closed" }, stamp)).toBe("This is the month as it first closed.");
    expect(provenanceLine({ ...base, version: 2, provenance: "as_closed" }, stamp)).toBe("This is the month after reopening 1 closed.");
    expect(provenanceLine({ ...base, provenance: "captured_later" }, stamp)).toContain("captured (2026-12-01)");
  });
});
