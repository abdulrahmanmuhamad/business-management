import { describe, expect, it } from "vitest";
import {
  encodeWeeklyWorkforceCursor,
  parseWeeklyWorkforceCursor,
  type WeeklyWorkforceCursorScope,
  type WeeklyWorkforceCursorState
} from "../../apps/web/lib/workforce-api";

const secret = "p1-gap-03-unit-cursor-secret-000000000000000000000000";
const scope: WeeklyWorkforceCursorScope = {
  mode: "management",
  actorUserId: "00000000-0000-4000-8000-000000000001",
  sessionId: "00000000-0000-4000-8000-000000000002",
  tenantId: "00000000-0000-4000-8000-000000000003",
  supportGrantId: null,
  locationId: "00000000-0000-4000-8000-000000000004",
  weekStart: "2026-10-05",
  employeeLocationId: "00000000-0000-4000-8000-000000000005",
  statuses: ["recorded", "late_start"],
  limit: 25
};
const state: WeeklyWorkforceCursorState = {
  v: 1,
  asOf: "2026-10-12T12:00:00Z",
  headFence: "a".repeat(64),
  after: {
    sortAt: "2026-10-06T10:00:00Z",
    sortKind: 1,
    rowId: "00000000-0000-4000-8000-000000000006"
  }
};

describe("P1-GAP-03 weekly workforce continuation", () => {
  it("R1 accepts before expiry and rejects the exact boundary, later time and future issuance without sleeping", () => {
    const cursor = encodeWeeklyWorkforceCursor(secret, scope, state);
    const issued = Date.parse(state.asOf);
    expect(parseWeeklyWorkforceCursor(cursor, secret, scope, issued)).not.toBeNull();
    expect(parseWeeklyWorkforceCursor(cursor, secret, scope, issued + 899_999)).not.toBeNull();
    for (const now of [issued - 1, issued + 900_000, issued + 900_001]) {
      expect(parseWeeklyWorkforceCursor(cursor, secret, scope, now)).toBeNull();
    }
    for (const part of [1, 2, 3]) {
      const segments = cursor.split(".");
      const bytes = Buffer.from(segments[part] ?? "", "base64url");
      bytes[0] = (bytes[0] ?? 0) ^ 1;
      segments[part] = bytes.toString("base64url");
      expect(parseWeeklyWorkforceCursor(segments.join("."), secret, scope, issued)).toBeNull();
    }
  });
  it("round-trips an authenticated snapshot cursor without exposing scope or fence text", () => {
    const cursor = encodeWeeklyWorkforceCursor(secret, scope, state);
    expect(cursor).toMatch(/^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u);
    expect(cursor).not.toContain(scope.locationId);
    expect(cursor).not.toContain(state.headFence);
    expect(parseWeeklyWorkforceCursor(cursor, secret, { ...scope, limit: null }, Date.parse(state.asOf))).toEqual({ scope, state });
  });

  it("rejects tampering and every authorization or query rebinding dimension", () => {
    const cursor = encodeWeeklyWorkforceCursor(secret, scope, state);
    const now = Date.parse(state.asOf);
    expect(parseWeeklyWorkforceCursor(cursor, secret, scope, now)).not.toBeNull();
    const final = cursor.at(-1) ?? "a";
    expect(parseWeeklyWorkforceCursor(`${cursor.slice(0, -1)}${final === "a" ? "b" : "a"}`, secret, scope, Date.parse(state.asOf))).toBeNull();
    expect(parseWeeklyWorkforceCursor(cursor, `${secret}-wrong`, scope, now)).toBeNull();
    const changes: readonly WeeklyWorkforceCursorScope[] = [
      { ...scope, mode: "self" },
      { ...scope, actorUserId: "00000000-0000-4000-8000-000000000011" },
      { ...scope, sessionId: "00000000-0000-4000-8000-000000000012" },
      { ...scope, tenantId: "00000000-0000-4000-8000-000000000013" },
      { ...scope, supportGrantId: "00000000-0000-4000-8000-000000000014" },
      { ...scope, locationId: "00000000-0000-4000-8000-000000000015" },
      { ...scope, weekStart: "2026-10-12" },
      { ...scope, employeeLocationId: null },
      { ...scope, statuses: ["recorded"] },
      { ...scope, limit: 50 }
    ];
    for (const changed of changes) expect(parseWeeklyWorkforceCursor(cursor, secret, changed, now)).toBeNull();
  });

  it("rejects malformed state before it can reach the database", () => {
    expect(() => encodeWeeklyWorkforceCursor(secret, { ...scope, limit: null }, state)).toThrow(TypeError);
    expect(() => encodeWeeklyWorkforceCursor(secret, scope, { ...state, headFence: "not-a-fence" })).toThrow(TypeError);
    for (const malformed of ["", "v1", "v1.a.b.c", "v2.a.b.c", "not-a-cursor"]) {
      expect(parseWeeklyWorkforceCursor(malformed, secret, scope, Date.parse(state.asOf))).toBeNull();
    }
  });
});
