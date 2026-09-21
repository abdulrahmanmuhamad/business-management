import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  canonicalFixtureDisposition, collisionSafeMappings, commandFailure, commitDemoState,
  parsePostmasterIdentity, processProbeIdentity, restoreDemoState, runtimeIdentityOwned,
  safeCommandDiagnostic, stableDemoUuid, stageDemoState
} from "../../scripts/demo-lifecycle.mjs";

const temporaryRoots: string[] = [];
afterEach(async () => Promise.all(temporaryRoots.splice(0).map((path) => rm(path, { recursive: true, force: true }))));

describe("Owner Demo canonical reset lifecycle", () => {
  it("binds canonical audit/outbox IDs without in-place mapping collisions", () => {
    const audit = stableDemoUuid("audit:1");
    const outbox = stableDemoUuid("outbox:1");
    const phases = collisionSafeMappings([
      { from: audit, to: outbox, label: "swapped audit" },
      { from: outbox, to: audit, label: "swapped outbox" }
    ]);
    const values = new Map([["audit event", audit], ["outbox event", outbox]]);
    for (const phase of [phases.first, phases.second]) for (const mapping of phase) {
      for (const [key, value] of values) if (value === mapping.from) values.set(key, mapping.to);
    }
    expect(values.get("audit event")).toBe(outbox);
    expect(values.get("outbox event")).toBe(audit);
    expect(new Set([...phases.first.map((item) => item.to), audit, outbox]).size).toBe(4);
    expect(() => collisionSafeMappings([
      { from: audit, to: audit, label: "already canonical" },
      { from: outbox, to: audit, label: "colliding target" }
    ])).toThrow("one-to-one");
  });

  it("selects fresh, retained, and legacy cached fixture behavior explicitly", () => {
    const expected = { fixtureVersion: 4, identityVersion: 3, migrationChecksum: "reviewed" };
    expect(canonicalFixtureDisposition({ databaseExists: false, stateExists: false, metadataExists: false,
      metadata: undefined, ...expected })).toBe("fresh");
    expect(canonicalFixtureDisposition({ databaseExists: true, stateExists: true, metadataExists: true,
      metadata: { version: 4, canonicalIdentityVersion: 3, migrationChecksum: "reviewed" }, ...expected })).toBe("reuse");
    for (const version of [1, 2, 3]) expect(canonicalFixtureDisposition({ databaseExists: true,
      stateExists: true, metadataExists: true,
      metadata: { version, canonicalIdentityVersion: 3, migrationChecksum: "reviewed" }, ...expected })).toBe("rebuild");
    expect(() => canonicalFixtureDisposition({ databaseExists: false, stateExists: true, metadataExists: false,
      metadata: undefined, ...expected })).toThrow("incomplete");
  });

  it("restores retained state after a failed reset and remains repeatable", async () => {
    const root = await mkdtemp(resolve(tmpdir(), "bm-demo-reset-"));
    temporaryRoots.push(root);
    const state = resolve(root, "state");
    await mkdir(state);
    await writeFile(resolve(state, "retained.txt"), "retained");
    const first = await stageDemoState(state);
    await mkdir(state);
    await writeFile(resolve(state, "partial.txt"), "failed reset");
    await restoreDemoState(first);
    expect(await readFile(resolve(state, "retained.txt"), "utf8")).toBe("retained");
    expect(existsSync(resolve(state, "partial.txt"))).toBe(false);
    const second = await stageDemoState(state);
    await mkdir(state);
    await writeFile(resolve(state, "complete.txt"), "complete");
    await commitDemoState(second);
    expect(await readFile(resolve(state, "complete.txt"), "utf8")).toBe("complete");
    expect(existsSync(`${state}.previous`)).toBe(false);
  });
});

describe("Owner Demo Windows process safety", () => {
  it("treats PowerShell exit code 7 as a missing process, not an infrastructure failure", () => {
    expect(processProbeIdentity({ status: 7, error: undefined }, 4242)).toBeUndefined();
  });

  it("distinguishes owned runtime identity from stale, reused, and foreign PIDs", () => {
    const marker = { childCreationDate: "20260921123046.000000-240" };
    const owned = { ProcessId: 42, CreationDate: marker.childCreationDate,
      ExecutablePath: "C:\\Program Files\\nodejs\\node.exe",
      CommandLine: "node D:\\bm-owner-demo\\scripts\\dev.mjs" };
    const expected = { repoRoot: "D:\\bm-owner-demo", executablePath: owned.ExecutablePath };
    expect(runtimeIdentityOwned(marker, owned, expected)).toBe(true);
    expect(runtimeIdentityOwned(marker, { ...owned, CreationDate: "reused" }, expected)).toBe(false);
    expect(runtimeIdentityOwned(marker, { ...owned, CommandLine: "node D:\\other\\server.mjs" }, expected)).toBe(false);
    expect(runtimeIdentityOwned(marker, { ...owned, ExecutablePath: "C:\\other\\node.exe" }, expected)).toBe(false);
  });

  it("reports purpose and exit code while redacting credentials and bounding stderr", () => {
    const failure = commandFailure("PostgreSQL shutdown", { status: 7,
      stderr: `postgresql://owner:secret@localhost/demo token=private ${"x".repeat(3_000)}` });
    expect(failure.message).toContain("PostgreSQL shutdown failed (exit 7)");
    expect(failure.message).not.toContain("owner:secret");
    expect(failure.message).not.toContain("private");
    expect(safeCommandDiagnostic("secret=hunter2")).toBe("secret=[redacted]");
    expect(failure.message.length).toBeLessThan(2_100);
  });

  it("validates Windows postmaster PID/start identity", () => {
    expect(parsePostmasterIdentity("43200\r\nD:/data\r\n1789993846\r\n55324\r\n")).toEqual({
      pid: 43200, startedAtEpoch: 1789993846
    });
    expect(() => parsePostmasterIdentity("not-a-pid\r\nD:/data\r\n0\r\n")).toThrow("malformed");
  });
});
