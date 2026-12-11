import { describe, expect, it } from "vitest";
import {
  CAPABILITY_LABELS, PLANNED_SOURCE_PROFILES, REGISTER_CAPABILITIES, REGISTER_SYSTEMS,
  checkSettings, collectorOf, compatibilityFor, defaultValues, systemById
} from "../../apps/web/lib/register-catalog";

describe("register compatibility evidence and configuration boundaries", () => {
  it("does not promote a synthetic reader or a connected device into field support", () => {
    for (const id of ["gilbarco_passport", "naxml_generic"]) {
      const system = systemById(id);
      expect(system).toBeDefined();
      // Existing connections remain editable and use their existing collectors.
      expect(system?.status).toBe("ready");
      expect(compatibilityFor(id)).toMatchObject({
        maturity: "implemented", validation: "synthetic_fixtures", verified_versions: [], field_installations: 0
      });
      expect(compatibilityFor(id)?.limitations.join(" ")).toMatch(/synthetic.*No vendor\/software version.*field acceptance/u);
      expect(compatibilityFor(id)?.limitations.join(" ")).toMatch(/Totals remain provisional/u);
    }
    for (const system of REGISTER_SYSTEMS) expect(system).not.toHaveProperty("compatibility");
    expect(REGISTER_SYSTEMS.some((s) => ["field_verified", "supported"].includes(compatibilityFor(s.id)?.maturity ?? "planned"))).toBe(false);
  });

  it("keeps unsupported and unknown capability values explicit, including physical measurements and prepay semantics", () => {
    const capabilityIds = REGISTER_CAPABILITIES.map((c) => c.id).sort();
    expect(new Set(capabilityIds).size).toBe(capabilityIds.length);
    for (const profile of [...REGISTER_SYSTEMS.map((s) => ({ compatibility: compatibilityFor(s.id) })), ...PLANNED_SOURCE_PROFILES]) {
      if (!profile.compatibility) throw new Error("Missing display profile");
      expect(Object.keys(profile.compatibility.capabilities).sort()).toEqual(capabilityIds);
      for (const value of Object.values(profile.compatibility.capabilities)) {
        expect(typeof CAPABILITY_LABELS[value]).toBe("string");
        expect(typeof value).toBe("string");
      }
    }
    expect(compatibilityFor("gilbarco_passport")?.capabilities).toMatchObject({
      completed_sales: "implemented_unverified", historical_recovery: "unknown", fuel_prepay_completion: "not_implemented",
      source_corrections: "not_implemented", shift_day_close: "not_implemented", tank_readings: "not_implemented", pump_status: "not_implemented"
    });
  });

  it("does not turn research-only cloud or vendor rows into selectable collection adapters", () => {
    for (const profile of PLANNED_SOURCE_PROFILES) {
      expect(systemById(profile.id)).toBeUndefined();
      expect(profile.compatibility.maturity).toBe("planned");
      expect(profile.compatibility.validation).toBe("none");
      expect(profile.compatibility.verified_versions).toEqual([]);
      expect(profile.compatibility.field_installations).toBe(0);
      expect(new Set(Object.values(profile.compatibility.capabilities))).toEqual(new Set(["unknown"]));
    }
    expect(PLANNED_SOURCE_PROFILES.find((p) => p.id === "invenco_hub")?.compatibility.limitations.join(" "))
      .toMatch(/Dispenser or tank data cannot be treated as complete merchandise sales/u);
    expect(systemById("verifone_commander")?.status).toBe("planned");
    for (const id of ["unknown", "constructor", "__proto__"]) expect(compatibilityFor(id)).toBeUndefined();
  });

  it("preserves legacy folder and FTP settings without inventing a required vendor version", () => {
    const passport = systemById("gilbarco_passport");
    if (!passport) throw new Error("Passport configuration missing");
    const folder = collectorOf(passport, "folder"), ftp = collectorOf(passport, "ftp");
    if (!folder || !ftp) throw new Error("Legacy collectors missing");
    expect(checkSettings(folder, { ...defaultValues(folder), path: "/synthetic/export" })).toMatchObject({
      ok: true, settings: { path: "/synthetic/export", pattern: "*.xml", poll_seconds: 15 }, secretNames: []
    });
    expect(checkSettings(ftp, { ...defaultValues(ftp), host: "127.0.0.1", username: "fixture", password: "" }, ["password"]))
      .toMatchObject({ ok: true, secrets: {}, secretNames: ["password"] });
    expect(passport.registerSteps.join(" ")).not.toContain("3.4 or newer");
  });
});
