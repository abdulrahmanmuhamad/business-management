import { describe, expect, it } from "vitest";
import {
  assignmentSnapshotFingerprint,
  canonicalAssignmentProjection,
  encodeAssignmentCursor,
  AssignmentSnapshotConflictError,
  paginateAssignmentProjection,
  parseAssignmentCursor,
  type AssignmentCursorScope
} from "../../apps/web/lib/assignment-cursor.js";

const secret = "synthetic-cursor-secret-with-at-least-thirty-two-bytes";
const scope: AssignmentCursorScope = {
  actorUserId: "10000000-0000-4000-8000-000000000001",
  tenantId: "10000000-0000-4000-8000-000000000002",
  locationId: "10000000-0000-4000-8000-000000000003",
  supportGrantId: null
};
const items = [
  { id: "c", version: 1, starts_at: "2026-01-03T00:00:00Z" },
  { id: "a", version: 1, starts_at: "2026-01-01T00:00:00Z" },
  { id: "b", version: 1, starts_at: "2026-01-02T00:00:00Z" }
];

describe("BM-009 assignment snapshot cursors", () => {
  it("signs a compact actor, tenant, location, support, projection, snapshot, and keyset binding", () => {
    const state = { snapshotFingerprint: assignmentSnapshotFingerprint(items), lastAssignmentId: "a" };
    const cursor = encodeAssignmentCursor(secret, scope, state);
    expect(cursor.length).toBeLessThan(2000);
    expect(parseAssignmentCursor(cursor, secret, scope)).toEqual(state);
    for (const changed of [
      { ...scope, actorUserId: `${scope.actorUserId}-other` },
      { ...scope, tenantId: `${scope.tenantId}-other` },
      { ...scope, locationId: `${scope.locationId}-other` },
      { ...scope, supportGrantId: "10000000-0000-4000-8000-000000000004" }
    ]) expect(parseAssignmentCursor(cursor, secret, changed)).toBeNull();
  });

  it("rejects payload/signature tampering, random input, old unsigned JSON, and overlong input", () => {
    const state = { snapshotFingerprint: assignmentSnapshotFingerprint(items), lastAssignmentId: "a" };
    const cursor = encodeAssignmentCursor(secret, scope, state);
    const parts = cursor.split(".");
    const payload = parts[1] ?? "";
    const signature = parts[2] ?? "";
    const flippedPayload = `${payload.slice(0, -1)}${payload.endsWith("A") ? "B" : "A"}`;
    const flippedSignature = `${signature.slice(0, -1)}${signature.endsWith("A") ? "B" : "A"}`;
    expect(parseAssignmentCursor(`v1.${flippedPayload}.${signature}`, secret, scope)).toBeNull();
    expect(parseAssignmentCursor(`v1.${payload}.${flippedSignature}`, secret, scope)).toBeNull();
    expect(parseAssignmentCursor("random-token", secret, scope)).toBeNull();
    expect(parseAssignmentCursor(Buffer.from(JSON.stringify({ v: 1, o: 1 })).toString("base64url"), secret, scope))
      .toBeNull();
    expect(parseAssignmentCursor("x".repeat(2001), secret, scope)).toBeNull();
  });

  it("uses stable ID keysets without duplicates or skips across page-size changes", () => {
    expect(canonicalAssignmentProjection(items).map((item) => item.id)).toEqual(["a", "b", "c"]);
    const first = paginateAssignmentProjection({ items, limit: 1, cursor: null, secret, scope });
    expect(first.items.map((item) => item.id)).toEqual(["a"]);
    const cursor = parseAssignmentCursor(first.nextCursor ?? "", secret, scope);
    expect(cursor).not.toBeNull();
    const second = paginateAssignmentProjection({ items, limit: 2, cursor, secret, scope });
    expect(second.items.map((item) => item.id)).toEqual(["b", "c"]);
    expect(second.nextCursor).toBeNull();
  });

  it("detects projected-fact changes instead of traversing a moving list", () => {
    const snapshotIdentity = { scheduleVersionId: "schedule-a", scheduleVersion: 2 };
    const first = paginateAssignmentProjection({
      items, snapshotIdentity, limit: 1, cursor: null, secret, scope
    });
    const cursor = parseAssignmentCursor(first.nextCursor ?? "", secret, scope);
    expect(() => paginateAssignmentProjection({
      items: items.map((item) => item.id === "b" ? { ...item, version: 2 } : item),
      snapshotIdentity,
      limit: 1,
      cursor,
      secret,
      scope
    })).toThrow(AssignmentSnapshotConflictError);
    expect(() => paginateAssignmentProjection({
      items,
      snapshotIdentity: { scheduleVersionId: "schedule-b", scheduleVersion: 2 },
      limit: 1,
      cursor,
      secret,
      scope
    })).toThrow(AssignmentSnapshotConflictError);
  });
});
