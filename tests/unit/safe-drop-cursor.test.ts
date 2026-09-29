import { describe, expect, it } from "vitest";
import {
  encodeSafeDropCursor,
  parseSafeDropCursor,
  safeDropCursorMatchesPage,
  type SafeDropCursorScope
} from "../../apps/web/lib/safe-drop-cursor.js";

const secret = "synthetic-safe-drop-cursor-secret-at-least-thirty-two-bytes";
const scope: SafeDropCursorScope = {
  actorUserId: "10000000-0000-4000-8000-000000000001",
  sessionId: "10000000-0000-4000-8000-000000000002",
  tenantId: "10000000-0000-4000-8000-000000000003",
  locationId: "10000000-0000-4000-8000-000000000004",
  supportGrantId: null,
  businessDate: "2026-09-17"
};
const state = {
  snapshotId: "10000000-0000-4000-8000-000000000005",
  asOf: "2026-09-19T02:00:00.123456Z",
  limit: 2,
  after: {
    occurredAt: "2026-09-18T03:00:00Z",
    recordId: "10000000-0000-4000-8000-000000000006"
  }
} as const;

describe("BM-012 opaque Safe Drop snapshot cursor", () => {
  it("round-trips every actor/session/scope/snapshot/keyset binding", () => {
    const cursor = encodeSafeDropCursor(secret, scope, state);
    expect(cursor.length).toBeLessThan(2000);
    expect(parseSafeDropCursor(cursor, secret, scope)).toEqual(state);
    expect(safeDropCursorMatchesPage(state, state)).toBe(true);
    expect(safeDropCursorMatchesPage(state, { ...state, asOf: "2026-09-19T02:00:01Z" })).toBe(false);
  });

  it("rejects a cursor across actor, session, tenant, location, support, or business-date scope", () => {
    const filteredScope = { ...scope, status: "cancelled" as const };
    const cursor = encodeSafeDropCursor(secret, filteredScope, state);
    const other = "20000000-0000-4000-8000-000000000001";
    for (const changed of [
      { ...filteredScope, actorUserId: other },
      { ...filteredScope, sessionId: other },
      { ...filteredScope, tenantId: other },
      { ...filteredScope, locationId: other },
      { ...filteredScope, supportGrantId: other },
      { ...filteredScope, businessDate: "2026-09-18" },
      { ...filteredScope, status: "active" as const },
      { ...filteredScope, status: "all" as const }
    ]) expect(parseSafeDropCursor(cursor, secret, changed)).toBeNull();
  });

  it("rejects payload, signature, version, base64, and length tampering", () => {
    const cursor = encodeSafeDropCursor(secret, scope, state);
    const parts = cursor.split(".");
    const payload = parts[1] ?? "";
    const signature = parts[2] ?? "";
    const changedPayload = `${payload.slice(0, -1)}${payload.endsWith("A") ? "B" : "A"}`;
    for (const value of [
      `v1.${changedPayload}.${signature}`,
      `v1.${payload}.${signature.slice(0, -1)}A`,
      `v2.${payload}.${signature}`,
      `v1.+.${signature}`,
      "x".repeat(2001),
      "random"
    ]) expect(parseSafeDropCursor(value, secret, scope)).toBeNull();
  });

  it("rejects invalid encode state and a short signing secret", () => {
    expect(() => encodeSafeDropCursor("short", scope, state)).toThrow();
    expect(() => encodeSafeDropCursor(secret, scope, { ...state, limit: 0 })).toThrow();
    expect(() => encodeSafeDropCursor(secret, scope, {
      ...state, after: { ...state.after, recordId: "not-a-uuid" }
    })).toThrow();
  });
});
