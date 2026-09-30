import { describe, expect, it } from "vitest";
import { encodeBoundedCursor, parseBoundedCursor, type BoundedCursorScope } from "../../apps/web/lib/bounded-cursor";

const secret = "synthetic-cursor-secret-with-at-least-thirty-two-bytes";
const scope: BoundedCursorScope = {
  actorUserId: "00000000-0000-4000-8000-000000000001",
  tenantId: "00000000-0000-4000-8000-000000000002",
  locationId: "00000000-0000-4000-8000-000000000003",
  supportGrantId: null,
  collection: "access-setup:members",
  filter: "active"
};
const state = { lastId: "00000000-0000-4000-8000-000000000004", snapshot: "head:7" };

describe("bounded collection cursors", () => {
  it("round-trips an opaque integrity-protected cursor", () => {
    const token = encodeBoundedCursor(secret, scope, state);
    expect(token).not.toContain(state.lastId);
    expect(parseBoundedCursor(token, secret, scope)).toEqual(state);
  });

  it("rejects tampering and scope reuse", () => {
    const token = encodeBoundedCursor(secret, scope, state);
    const tampered = `${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`;
    expect(parseBoundedCursor(tampered, secret, scope)).toBeNull();
    expect(parseBoundedCursor(token, secret, { ...scope, tenantId: "00000000-0000-4000-8000-000000000012" })).toBeNull();
    expect(parseBoundedCursor(token, secret, { ...scope, locationId: "00000000-0000-4000-8000-000000000013" })).toBeNull();
    expect(parseBoundedCursor(token, secret, { ...scope, collection: "access-setup:grants" })).toBeNull();
    expect(parseBoundedCursor(token, secret, { ...scope, filter: "revoked" })).toBeNull();
    expect(parseBoundedCursor(token, secret, { ...scope, actorUserId: "00000000-0000-4000-8000-000000000011" })).toBeNull();
  });
});
