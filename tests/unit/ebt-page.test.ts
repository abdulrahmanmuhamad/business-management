import { describe, expect, it } from "vitest";
import { ebtSettingsFailure } from "../../apps/web/lib/ebt-page";

describe("BM-021 R1 EBT page read failures", () => {
  it.each(["BM404", "42501", "23503"])("denies %s without revealing object or private error details", code => {
    expect(ebtSettingsFailure({ code, message: "private location, payroll and support data" }))
      .toEqual({ error: "The requested operation is unavailable." });
  });
  it.each(["08006", "XX000", undefined])("keeps unexpected %s failures distinct from disabled EBT", code => {
    expect(ebtSettingsFailure({ code, message: "private database credentials" }))
      .toEqual({ error: "EBT is temporarily unavailable." });
  });
});
