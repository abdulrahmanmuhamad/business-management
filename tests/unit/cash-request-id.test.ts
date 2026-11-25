import { describe, expect, it } from "vitest";
import { requestIdFor } from "../../apps/web/app/cash/cash-format";

// Post-#190 audit FIN-02: pressing Save again sends the same id; changing a detail makes a new one.
describe("cash request ids", () => {
  it("keeps one id per set of details", () => {
    const memory = { current: null as { key: string; id: string } | null };
    const first = requestIdFor(memory, { cents: 1_000, note: null });
    expect(requestIdFor(memory, { cents: 1_000, note: null })).toBe(first);
    const changed = requestIdFor(memory, { cents: 1_500, note: null });
    expect(changed).not.toBe(first);
    expect(requestIdFor(memory, { cents: 1_500, note: null })).toBe(changed);
  });
});
