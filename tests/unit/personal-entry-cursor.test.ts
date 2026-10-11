import { describe, expect, it } from "vitest";
import {
  encodePersonalEntryCursor,
  parsePersonalEntryCursor,
  type PersonalEntryCursorScope,
  type PersonalEntryCursorState
} from "../../apps/web/lib/personal-entry-cursor.js";

const secret = "synthetic-personal-entry-cursor-secret-longer-than-thirty-two-bytes";
const scope: PersonalEntryCursorScope = {
  actorUserId: "00000000-0000-4000-8000-000000000101",
  sessionId: "00000000-0000-4000-8000-000000000102",
  tenantId: "00000000-0000-4000-8000-000000000103",
  collection: "own-entries",
  status: "all",
  type: "all",
  limit: 25,
  recordId: null
};
const state: PersonalEntryCursorState = {
  kind: "entries",
  asOf: "2026-10-11T12:00:00+00:00",
  authorityFence: "a".repeat(64),
  after: {
    firstSavedAt: "2026-10-10T12:00:00Z",
    kind: "safe_drop",
    recordId: "00000000-0000-4000-8000-000000000104"
  }
};

describe("P1-GAP-01 personal-entry cursors", () => {
  it("round-trips signed entry and revision positions", () => {
    const cursor = encodePersonalEntryCursor(secret, scope, state);
    expect(parsePersonalEntryCursor(cursor, secret, scope)).toEqual(state);
    const revisionScope = { ...scope, collection: "own-entry-revisions" as const,
      recordId: state.after.recordId };
    const revisionState = { kind: "revisions" as const, afterRevisionNumber: 7 };
    const revisionCursor = encodePersonalEntryCursor(secret, revisionScope, revisionState);
    expect(parsePersonalEntryCursor(revisionCursor, secret, revisionScope)).toEqual(revisionState);
  });

  it("rejects tampering and reuse across actor, session, tenant, filters, limit, or collection", () => {
    const cursor = encodePersonalEntryCursor(secret, scope, state);
    const tampered = `${cursor.slice(0, -1)}${cursor.endsWith("A") ? "B" : "A"}`;
    expect(parsePersonalEntryCursor(tampered, secret, scope)).toBeNull();
    expect(parsePersonalEntryCursor(cursor, `${secret}-rotated`, scope)).toBeNull();
    for (const changed of [
      { ...scope, actorUserId: "00000000-0000-4000-8000-000000000201" },
      { ...scope, sessionId: "00000000-0000-4000-8000-000000000202" },
      { ...scope, tenantId: "00000000-0000-4000-8000-000000000203" },
      { ...scope, status: "active" as const },
      { ...scope, type: "payout" as const },
      { ...scope, limit: 50 },
      { ...scope, collection: "own-entry-revisions" as const, recordId: state.after.recordId }
    ]) expect(parsePersonalEntryCursor(cursor, secret, changed)).toBeNull();
  });

  it("rejects malformed state and malformed cursors", () => {
    expect(() => encodePersonalEntryCursor(secret, scope, {
      ...state, authorityFence: "not-a-hash"
    })).toThrow("Personal entry cursor state is invalid");
    expect(() => encodePersonalEntryCursor(secret, { ...scope, limit: 101 }, state))
      .toThrow("Personal entry cursor state is invalid");
    for (const malformed of ["", "not-a-cursor", "x".repeat(2001), "v2.a.b", "v1.=.="]) {
      expect(parsePersonalEntryCursor(malformed, secret, scope)).toBeNull();
    }
  });
});
