import { afterEach, describe, expect, it } from "vitest";
import {
  parseInventory, readVeederRootReplies, readVeederRootTcp, tankAlarmName, veederRootChecksum, veederRootCommand, veederRootData, veederRootFrame,
  VEEDER_ROOT_READ_COMMANDS, VeederRootError
} from "@bm/integrations";
// @ts-expect-error plain JavaScript test helper
import { answer, startVeederRootSimulator } from "../support/veeder-root-simulator.mjs";

// Owner, 12 Dec 2026: Veeder-Root tank gauges (Serial Interface Manual 577013-950, computer format).
type Sim = { port: number; state: Record<string, unknown>; received: string[]; close: () => Promise<void> };
const open: Sim[] = [];
afterEach(async () => { await Promise.all(open.splice(0).map((s) => s.close())); });
const clock = () => new Date(2026, 11, 12, 21, 5);

describe("Veeder-Root computer format", () => {
  it("frames and checks replies with the manual's checksum", () => {
    // The manual's own example: an unknown command answers 9999FF1B.
    expect(veederRootChecksum("\u00019999")).not.toBe("");
    const frame = veederRootFrame("i20100261212210501");
    expect(veederRootData(frame, "i20100")).toBe("261212210501");
    const damaged = frame.replace("2105", "2106");
    expect(() => veederRootData(damaged, "i20100")).toThrow(/checksum/u);
    expect(() => veederRootData("\u00019999FF1B\u0003", "i20100")).toThrow(/did not understand/u);
    expect(() => veederRootData(veederRootFrame("i20200261212210500"), "i20100")).toThrow(/different report/u);
  });

  it("builds only read-only commands, with the security code after SOH", () => {
    expect(veederRootCommand("i20100")).toBe("\u0001i20100");
    expect(veederRootCommand("i20500", "AB12CD")).toBe("\u0001AB12CDi20500");
    expect(() => veederRootCommand("S50100" as never)).toThrow(VeederRootError);
    expect(() => veederRootCommand("i20100", "12")).toThrow(/six/u);
    expect(VEEDER_ROOT_READ_COMMANDS.every((c) => c.startsWith("i"))).toBe(true);
  });

  it("reads inventory, deliveries and alarms written by an independent simulator", () => {
    const state = {
      clock, tanks: [
        { tank: 1, product: "1", volume: 6234.5, tcVolume: 6210.25, ullage: 5765.5, height: 52.31, water: 0.42, temperature: 58.7, waterVolume: 3.1, status: 1 },
        { tank: 2, product: "3", volume: 3120.25, tcVolume: 3109.9, ullage: 6879.75, height: 34.8, water: 0, temperature: 59.1, waterVolume: 0 }],
      deliveries: [{ tank: 1, product: "1", start: new Date(2026, 11, 12, 6, 10), end: new Date(2026, 11, 12, 6, 42), startVolume: 1200, endVolume: 7190.5, startHeight: 14.2, endHeight: 58.9 }],
      alarms: [{ tank: 2, code: 5 }, { tank: 2, code: 11 }]
    };
    const reading = readVeederRootReplies({ i20100: answer(state, "i20100"), i20200: answer(state, "i20200"), i20500: answer(state, "i20500") });
    expect(reading.problems).toEqual([]);
    expect(reading.read_local).toBe("2026-12-12T21:05");
    expect(reading.tanks).toEqual([
      expect.objectContaining({ tank: 1, product_code: "1", delivery_in_progress: true, volume: 6234.5, tc_volume: 6210.25, ullage: 5765.5, water: 0.42, temperature: 58.7 }),
      expect.objectContaining({ tank: 2, product_code: "3", delivery_in_progress: false, volume: 3120.25, height: 34.8 })]);
    expect(reading.deliveries).toEqual([expect.objectContaining({ tank: 1, started_local: "2026-12-12T06:10", ended_local: "2026-12-12T06:42", start_volume: 1200, end_volume: 7190.5, end_height: 58.9 })]);
    expect(reading.alarms).toEqual([{ tank: 2, code: 5 }, { tank: 2, code: 11 }]);
    expect(tankAlarmName(5)).toBe("Low product alarm");
  });

  it("keeps what it could read and names what it could not", () => {
    const state = { clock, tanks: [{ tank: 1, product: "1", volume: 1, tcVolume: 1, ullage: 1, height: 1, water: 0, temperature: 60, waterVolume: 0 }], deliveries: [], alarms: [] };
    const reading = readVeederRootReplies({ i20100: answer(state, "i20100"), i20500: "\u0001i20500garbage&&0000\u0003" });
    expect(reading.tanks).toHaveLength(1);
    expect(reading.alarms).toBeNull();
    expect(reading.problems).toEqual(["No answer to the delivery report.", "Tank alarm report: The gauge's answer was damaged (checksum)."]);
    expect(() => parseInventory("2613")).toThrow(VeederRootError);
  });

  it("reads a console over TCP and sends nothing but the read commands, with its security code", async () => {
    const sim = await startVeederRootSimulator({ clock, securityCode: "QX12AB" }) as Sim; open.push(sim);
    const reading = await readVeederRootTcp({ host: "127.0.0.1", port: sim.port, securityCode: "QX12AB", timeoutMs: 3000 });
    expect(reading.problems).toEqual([]);
    expect(reading.tanks.map((t) => t.tank)).toEqual([1, 2]);
    expect(sim.received).toEqual(["i20100", "i20200", "i20500"]);
    await expect(readVeederRootTcp({ host: "127.0.0.1", port: sim.port, securityCode: null, timeoutMs: 3000 })).rejects.toThrow();
  });

  it("explains a console that cannot be reached", async () => {
    await expect(readVeederRootTcp({ host: "127.0.0.1", port: 1, timeoutMs: 2000 })).rejects.toThrow(/Could not reach the gauge/u);
  });
});
