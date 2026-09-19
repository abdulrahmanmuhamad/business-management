import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  safeDropCategories,
  validateSafeDropCreateInput,
  type CreateSafeDropInput
} from "../../packages/database/src/operations.js";
import { canDelegateGrant } from "../../packages/domain/src/access.js";

const ids = {
  session: "10000000-0000-4000-8000-000000000001",
  location: "10000000-0000-4000-8000-000000000002",
  machine: "10000000-0000-4000-8000-000000000003",
  evidence: "10000000-0000-4000-8000-000000000004"
} as const;

function validInput(overrides: Partial<CreateSafeDropInput> = {}): CreateSafeDropInput {
  return {
    sessionId: ids.session,
    locationId: ids.location,
    occurredAt: "2026-03-08T01:30:00-05:00",
    category: "PNC Safe",
    amount: { currency: "USD", minorUnits: "1250" },
    pncMachineId: ids.machine,
    idempotencyKey: "safe-drop-1",
    ...overrides
  };
}

describe("MG-04 Safe Drop Foundation input boundary", () => {
  it("freezes the three exact category labels", () => {
    expect(safeDropCategories).toEqual(["PNC Safe", "Reg Safe", "Liquid Cash"]);
  });

  it("preserves integer money text and extracts the submitted UTC offset", () => {
    expect(validateSafeDropCreateInput(validInput())).toEqual({
      sourceUtcOffsetMinutes: -300,
      notes: "",
      evidenceIds: []
    });
    expect(validateSafeDropCreateInput(validInput({
      occurredAt: "2026-11-01T01:30:00-04:00",
      evidenceIds: [ids.evidence],
      notes: "sealed"
    }))).toEqual({ sourceUtcOffsetMinutes: -240, notes: "sealed", evidenceIds: [ids.evidence] });
  });

  it.each(["0", "-1", "1.2", "1e3", "+1", "01", "", "9223372036854775808"])(
    "rejects non-positive, non-integer, non-canonical, or overflowing money text %s",
    (minorUnits) => {
      expect(() => validateSafeDropCreateInput(validInput({
        amount: { currency: "USD", minorUnits }
      }))).toThrow();
    }
  );

  it("accepts the exact signed-bigint ceiling without JS number conversion", () => {
    expect(() => validateSafeDropCreateInput(validInput({
      amount: { currency: "USD", minorUnits: "9223372036854775807" }
    }))).not.toThrow();
  });

  it("requires configured machine attribution only for PNC Safe", () => {
    expect(() => validateSafeDropCreateInput(validInput({ pncMachineId: null }))).toThrow();
    expect(() => validateSafeDropCreateInput(validInput({
      category: "Reg Safe", pncMachineId: ids.machine
    }))).toThrow();
    expect(() => validateSafeDropCreateInput(validInput({
      category: "Liquid Cash", pncMachineId: null
    }))).not.toThrow();
  });

  it("requires an explicit, valid RFC 3339 source offset", () => {
    for (const occurredAt of [
      "2026-03-08T06:30:00", "not-a-date", "2026-03-08T01:30:00+14:01",
      "2026-03-08T01:30:00+15:00", "2026-03-08T01:30:00+05:60"
    ]) {
      expect(() => validateSafeDropCreateInput(validInput({ occurredAt }))).toThrow();
    }
  });

  it("rejects duplicate, malformed, and over-limit evidence identity", () => {
    expect(() => validateSafeDropCreateInput(validInput({
      evidenceIds: [ids.evidence, ids.evidence]
    }))).toThrow(/unique/u);
    expect(() => validateSafeDropCreateInput(validInput({ evidenceIds: ["nope"] }))).toThrow(/UUID/u);
    expect(() => validateSafeDropCreateInput(validInput({
      evidenceIds: Array.from({ length: 21 }, (_, index) =>
        `10000000-0000-4000-8000-${String(index).padStart(12, "0")}`)
    }))).toThrow(/20/u);
  });

  it("bounds notes and idempotency keys", () => {
    expect(() => validateSafeDropCreateInput(validInput({ notes: "n".repeat(4001) }))).toThrow();
    expect(() => validateSafeDropCreateInput(validInput({ idempotencyKey: "   " }))).toThrow();
    expect(() => validateSafeDropCreateInput(validInput({ idempotencyKey: "k".repeat(201) }))).toThrow();
  });

  it("does not normalize a caller-supplied shift identity", () => {
    expect(() => validateSafeDropCreateInput(validInput({ shiftAssignmentId: "not-a-uuid" })))
      .toThrow(/shiftAssignmentId/u);
  });

  it("allows a reviewed owner Operations root to delegate location scope", () => {
    expect(canDelegateGrant(ids.session, ids.location, [{
      locationId: null,
      feature: "operations",
      actions: ["view", "create"],
      fields: ["*"],
      canDelegate: true
    }], {
      locationId: ids.location,
      feature: "operations",
      actions: ["view", "create"],
      fields: ["operations.*"],
      canDelegate: false
    })).toBe(true);
  });

  it("keeps list evidence projection set-based in migration 032", () => {
    const migration = readFileSync(
      "packages/database/migrations/032_mg04_operations_safe_drops.sql",
      "utf8"
    );
    const listBody = migration.split("CREATE FUNCTION bm.list_safe_drops(")[1]
      ?.split("ALTER FUNCTION bm.reject_operations_immutable_change()")[0];
    expect(listBody).toBeDefined();
    expect(listBody).not.toContain("bm.project_safe_drop_revision(");
    expect(listBody).toContain("evidence_by_revision AS");
    expect(listBody).toContain("GROUP BY link.operation_revision_id");
  });

  it("defines containment and global-visible-head ordering below application orchestration", () => {
    const migration = readFileSync(
      "packages/database/migrations/032_mg04_operations_safe_drops.sql",
      "utf8"
    );
    const guardBody = migration.split("CREATE FUNCTION bm.guard_operation_revision_lineage()")[1]
      ?.split("CREATE TRIGGER business_days_immutable")[0];
    const visibleHeadsBody = migration.split("CREATE FUNCTION bm.operation_visible_heads_at(")[1]
      ?.split("CREATE FUNCTION bm.list_safe_drops(")[0];
    const listBody = migration.split("CREATE FUNCTION bm.list_safe_drops(")[1]
      ?.split("ALTER FUNCTION bm.reject_operations_immutable_change()")[0];
    expect(guardBody).toContain("NEW.occurred_at < referenced_day.starts_at");
    expect(guardBody).toContain("NEW.occurred_at >= referenced_day.ends_at");
    expect(visibleHeadsBody).toContain("record.current_revision_id");
    expect(visibleHeadsBody).toContain("revision.saved_at <= snapshot_as_of");
    expect(visibleHeadsBody).not.toContain("business_day_id =");
    expect(listBody?.match(/bm\.operation_visible_heads_at\(/gu)).toHaveLength(3);
    expect(listBody).toContain("SELECT * FROM global_heads WHERE business_day_id = day_row.id");
  });
});
