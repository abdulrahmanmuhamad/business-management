import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { backupLine, configurationLines, jobLines, recoveryAdvice, releaseLine } from "../../apps/web/lib/platform-health";

// OP-04: unresolved work is degraded, unconfigured and unknown are never healthy, backup age comes from accepted
// receipts (the set's own UTC name), and the operator's advice follows the recorded attempts.
const health = (unresolved: Record<string, number>, oldest = 0, stale = 0) => ({ database: "available" as const, evaluated_at: "", jobs: { unresolved, waiting: 0, oldest_waiting_seconds: oldest, running: 0, stale_leases: stale }, outbox: { waiting: 0, oldest_waiting_seconds: 0 } });

describe("platform health", () => {
  it("is degraded while any quarantined job is unresolved", () => {
    expect(jobLines(health({}))[0]?.state).toBe("healthy");
    expect(jobLines(health({ reports: 1, foundation: 0 }))[0]).toMatchObject({ state: "degraded", detail: expect.stringContaining("reports 1") });
    expect(jobLines(health({}, 1200))[1]?.state).toBe("degraded");
    expect(jobLines(health({}, 0, 1))[1]?.state).toBe("degraded");
  });
  it("never calls an unconfigured provider healthy", () => {
    const lines = configurationLines({ AUTH_MAIL_MODE: "capture", NOTIFICATION_EXTERNAL_ENABLED: "false" });
    expect(lines.map((line) => line.state)).toEqual(["unconfigured", "unconfigured", "unconfigured"]);
    expect(configurationLines({})[0]?.state).toBe("unknown");
    expect(releaseLine(undefined).state).toBe("unknown");
    expect(configurationLines({ AUTH_MAIL_MODE: "external", NOTIFICATION_EXTERNAL_ENABLED: "true", PNC_OCR_PYTHON: "/reader" }).map(line => line.state)).toEqual(["unknown", "unknown", "unknown"]);
  });
  it("ages the latest backup from its verification receipt, never a folder time", async () => {
    expect((await backupLine(undefined)).state).toBe("unknown");
    const dir = mkdtempSync(join(tmpdir(), "bm-receipts-"));
    expect((await backupLine(dir)).state).toBe("degraded");
    const receipt = { format: "bm-backup-verified-v2", backup_set: "20261204T055111Z-3f8047655398", verified_at: "2026-12-04T05:52:00Z",
      artifacts: ["database.dump.age", "manifest.json.age", "private-evidence.tar.gz.age"].map(name => ({ name, bytes: 10, sha256: "a".repeat(64) })) };
    writeFileSync(join(dir, "20261204T055111Z-3f8047655398.verified"), JSON.stringify(receipt));
    writeFileSync(join(dir, "20261204T060000Z-3f8047655398.tmp"), "x");
    const at = Date.parse("2026-12-04T05:51:11Z");
    expect(await backupLine(dir, at + 5 * 60_000)).toMatchObject({ state: "unknown", detail: expect.stringContaining("5 min old") });
    expect((await backupLine(dir, at + 24 * 3600_000)).state).toBe("degraded");
    expect((await backupLine(dir, at - 1)).state).toBe("degraded");
    writeFileSync(join(dir, "20261204T055111Z-3f8047655398.verified"), JSON.stringify({ ...receipt, backup_set: "wrong" }));
    expect((await backupLine(dir, at + 5 * 60_000)).state).toBe("degraded");
  });
  it("advises Check and finish for an accepted or unconfirmed save, and a fresh entry only for a definite refusal", () => {
    expect(recoveryAdvice([{ method: "POST", status: 0, outcome: "aborted" }, { method: "POST", status: 201, outcome: "completed" }])).toMatch(/accepted this save.*stored receipt/u);
    expect(recoveryAdvice([{ method: "POST", status: 0, outcome: "aborted" }])).toMatch(/not confirmed.*same key/u);
    expect(recoveryAdvice([{ method: "POST", status: 422, outcome: "completed" }])).toMatch(/refused/u);
    expect(recoveryAdvice([])).toMatch(/No attempt/u);
  });
});
