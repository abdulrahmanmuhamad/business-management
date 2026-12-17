import { describe, expect, it } from "vitest";
import { coveredMs, markExtraTime, missingSpans, type ShiftLike } from "../../apps/web/lib/extra-time-days";

const zone = "America/New_York";
// Mon 14 Dec 7 PM – Tue 15 Dec 7 AM and Tue 15 Dec 7 PM – Wed 16 Dec 7 AM, New York time.
const mon: ShiftLike = { kind: "shift", planned_start: "2026-12-15T00:00:00Z", planned_end: "2026-12-15T12:00:00Z", recorded_start: "2026-12-15T00:00:00Z", recorded_end: "2026-12-15T12:00:00Z" };
const tue: ShiftLike = { kind: "shift", planned_start: "2026-12-16T00:00:00Z", planned_end: "2026-12-16T12:00:00Z", recorded_start: "2026-12-16T00:00:00Z", recorded_end: "2026-12-16T12:00:00Z" };

describe("marking days with extra time", () => {
  it("puts time right after a night shift on the night it started", () => {
    const marks = markExtraTime([mon, tue], [{ id: "a", starts_at: "2026-12-15T12:00:00Z" }], zone);
    expect(marks.waiting.get(0)?.map((ask) => ask.id)).toEqual(["a"]);
    expect(marks.unmatched).toEqual([]);
  });
  it("matches time earlier on the same day as a shift", () => {
    const marks = markExtraTime([mon, tue], [{ id: "b", starts_at: "2026-12-15T20:00:00Z" }], zone); // Tue 3 PM
    expect(marks.waiting.get(1)?.map((ask) => ask.id)).toEqual(["b"]);
  });
  it("keeps a request on a day with no shift in the list", () => {
    const marks = markExtraTime([mon], [{ id: "c", starts_at: "2026-12-18T15:00:00Z" }], zone);
    expect(marks.waiting.size).toBe(0);
    expect(marks.unmatched.map((ask) => ask.id)).toEqual(["c"]);
  });
  it("folds approved extra time into its shift day", () => {
    const extra: ShiftLike = { kind: "extra", planned_start: null, planned_end: null, recorded_start: "2026-12-16T12:00:00Z", recorded_end: "2026-12-16T13:30:00Z" };
    const marks = markExtraTime([mon, tue, extra], [], zone);
    expect(marks.approved.get(1)).toEqual([2]);
    expect([...marks.folded]).toEqual([2]);
  });
  it("leaves extra time on a day with no shift as its own row", () => {
    const extra: ShiftLike = { kind: "extra", planned_start: null, planned_end: null, recorded_start: "2026-12-19T15:00:00Z", recorded_end: "2026-12-19T17:00:00Z" };
    const marks = markExtraTime([mon, extra], [], zone);
    expect(marks.folded.size).toBe(0);
  });
});

describe("fix my time: only the missing part", () => {
  const h = (n: number) => n * 3_600_000;
  it("asks for the start of a night shift clocked in late", () => {
    // Real 7 PM – 7 AM (0–12h), clock 12:35 AM – 7 AM (5h35m–12h).
    expect(missingSpans([0, h(12)], [[h(5) + 35 * 60_000, h(12)]])).toEqual([[0, h(5) + 35 * 60_000]]);
  });
  it("asks for both ends when the clock is in the middle", () => {
    expect(missingSpans([0, h(12)], [[h(2), h(10)]])).toEqual([[0, h(2)], [h(10), h(12)]]);
  });
  it("asks for nothing when all of it is recorded", () => {
    expect(missingSpans([h(1), h(5)], [[0, h(3)], [h(3), h(6)]])).toEqual([]);
  });
  it("asks for the whole time when nothing is recorded", () => {
    expect(missingSpans([0, h(2)], [])).toEqual([[0, h(2)]]);
  });
  it("counts covered time once", () => {
    expect(coveredMs([0, h(12)], [[0, h(12)], [h(5), h(12)]])).toBe(h(12));
  });
});
