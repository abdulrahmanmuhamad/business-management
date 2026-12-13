import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkTankGaugeSettings, gaugeById, methodOf, TANK_GAUGES } from "../../apps/web/lib/tank-gauge-catalog";
import { parseReadingBody, tunnelServer } from "../../apps/web/lib/tank-gauge";
import { insideNetwork } from "../../apps/worker/src/tank-gauge-tunnel";
// @ts-expect-error The connector is a plain .mjs file served to store computers.
import { readGauge, readGaugeNetwork, TANK_COMMANDS, tankCommand, VERSION } from "../../apps/web/public/connector/bm-connector.mjs";
// @ts-expect-error plain JavaScript test helper
import { answer, startVeederRootSimulator } from "../support/veeder-root-simulator.mjs";

// Owner, 12 Dec 2026: tank gauge connection — the catalog, the store computer and the server's tunnel guard.
type Sim = { port: number; state: Record<string, unknown>; received: string[]; close: () => Promise<void> };
const open: Sim[] = [];
afterEach(async () => { await Promise.all(open.splice(0).map((s) => s.close())); });
const clock = () => new Date(2026, 11, 12, 21, 5);
const required = <T,>(v: T | undefined): T => { if (v === undefined) throw new Error("missing"); return v; };
const veeder = required(gaugeById("veeder_root"));

describe("tank gauge catalog", () => {
  it("offers the four ways for Veeder-Root, with the TLS4C, and the cloud is saved-not-reading", () => {
    expect(veeder.models.map((m) => m.id)).toContain("tls4c");
    expect(veeder.methods.map((m) => [m.id, m.reader, m.status])).toEqual([
      ["network", "store_computer", "ready"], ["serial", "store_computer", "ready"], ["tunnel", "server", "ready"], ["cloud", "server", "planned"]]);
    expect(TANK_GAUGES.find((g) => g.id === "vr_compatible")?.methods.map((m) => m.id)).toEqual(["network", "serial", "tunnel"]);
  });

  it("checks each way's fields: address, port, security code, serial port and the router key", () => {
    const network = required(methodOf(veeder, "network")), serial = required(methodOf(veeder, "serial")), tunnel = required(methodOf(veeder, "tunnel"));
    expect(checkTankGaugeSettings(network, { host: "192.168.1.50", port: "10001", security_code: "AB12CD", poll_seconds: "300" }))
      .toEqual({ ok: true, settings: { host: "192.168.1.50", port: 10001, poll_seconds: 300 }, secrets: { security_code: "AB12CD" }, secretNames: ["security_code"] });
    expect(checkTankGaugeSettings(network, { host: "192.168.1.50; rm -rf /", port: "10001", poll_seconds: "300" })).toEqual({ ok: false, fields: ["host"] });
    expect(checkTankGaugeSettings(network, { host: "192.168.1.50", port: "10001", security_code: "12", poll_seconds: "300" })).toEqual({ ok: false, fields: ["security_code"] });
    expect(checkTankGaugeSettings(network, { host: "192.168.1.50", port: "10001", poll_seconds: "10" })).toEqual({ ok: false, fields: ["poll_seconds"] });
    const serialOk = { serial_port: "/dev/ttyUSB0", baud: "9600", data_bits: "7", parity: "odd", stop_bits: "1", poll_seconds: "300" };
    expect(checkTankGaugeSettings(serial, serialOk).ok).toBe(true);
    expect(checkTankGaugeSettings(serial, { ...serialOk, serial_port: "COM3" }).ok).toBe(true);
    expect(checkTankGaugeSettings(serial, { ...serialOk, serial_port: "/dev/tty`id`" })).toEqual({ ok: false, fields: ["serial_port"] });
    expect(checkTankGaugeSettings(serial, { ...serialOk, baud: "115200" })).toEqual({ ok: false, fields: ["baud"] });
    const key = "kS8fJ2gXg6rD0yWQm0p6bZ3yW7d8m1n2o3p4q5r6s7A=";
    expect(checkTankGaugeSettings(tunnel, { router_public_key: key, port: "10001", poll_seconds: "300" }).ok).toBe(true);
    expect(checkTankGaugeSettings(tunnel, { router_public_key: "not-a-key", port: "10001", poll_seconds: "300" })).toEqual({ ok: false, fields: ["router_public_key"] });
    // A saved security code is kept when left empty.
    expect(checkTankGaugeSettings(network, { host: "10.0.0.2", port: "10001", security_code: "", poll_seconds: "300" }, ["security_code"]))
      .toMatchObject({ ok: true, secretNames: ["security_code"], secrets: {} });
  });

  it("shows the tunnel's server side only when it is configured", () => {
    expect(tunnelServer({})).toBeNull();
    expect(tunnelServer({ TANK_TUNNEL_SERVER_PUBLIC_KEY: "kS8fJ2gXg6rD0yWQm0p6bZ3yW7d8m1n2o3p4q5r6s7A=", TANK_TUNNEL_ENDPOINT: "vpn.example.com:51820" }))
      .toEqual({ publicKey: "kS8fJ2gXg6rD0yWQm0p6bZ3yW7d8m1n2o3p4q5r6s7A=", endpoint: "vpn.example.com:51820" });
  });
});

describe("store computer (bm-connector tank gauge mode)", () => {
  it("can only ever send the five read reports", () => {
    expect(VERSION).toBe("1.2.0");
    expect(TANK_COMMANDS).toEqual(["i20100", "i20200", "i20500", "i25100", "i21200"]);
    expect(() => tankCommand("S50100", null)).toThrow(/read-only/u);
    expect(() => tankCommand("i20100", "bad")).toThrow(/six/u);
    expect(tankCommand("i20500", "QX12AB")).toBe("\u0001QX12ABi20500");
    // Nothing else in the program builds a gauge command: every SOH it writes goes through tankCommand.
    const source = readFileSync(resolve(process.cwd(), "apps/web/public/connector/bm-connector.mjs"), "utf8");
    expect(source.match(/[^A-Za-z]S5\d{4}|"s\d{5}"|[^A-Za-z0-9]S\d{5}/gu) ?? []).toEqual([]);
  });

  it("reads a console over the network and forwards its answers unchanged", async () => {
    const sim = await startVeederRootSimulator({ clock, securityCode: "QX12AB" }) as Sim; open.push(sim);
    const replies = await readGaugeNetwork({ host: "127.0.0.1", port: sim.port, securityCode: "QX12AB" });
    expect(Object.keys(replies)).toEqual(["i20100", "i20200", "i20500", "i25100", "i21200"]);
    expect(replies.i20100).toBe(answer(sim.state, "i20100"));
    expect(sim.received).toEqual(["i20100", "i20200", "i20500", "i25100", "i21200"]);
    // What the app does with them.
    const body = parseReadingBody({ replies, problem: null });
    expect(body?.problem).toBeNull();
    expect(body?.reading.tanks).toHaveLength(2);
  });

  it("reports a gauge it cannot reach as a problem, not a crash", async () => {
    const got = await readGauge({ method: "network", settings: { host: "127.0.0.1", port: 1 } });
    expect(got.replies).toBeNull();
    expect(got.problem).toMatch(/Could not reach the gauge/u);
    expect(parseReadingBody({ replies: null, problem: got.problem })?.problem).toBe(got.problem);
  });

  it("the app refuses a body with anything but the read reports", () => {
    expect(parseReadingBody({ replies: { S50100: "x" }, problem: null })).toBeNull();
    expect(parseReadingBody({ replies: {}, problem: null, extra: 1 })).toBeNull();
    expect(parseReadingBody({ replies: {}, problem: "a\u0000b" })).toBeNull();
  });
});

describe("server tunnel guard", () => {
  it("connects only inside the tunnel network", () => {
    const inside = insideNetwork("10.88.0.0/16");
    expect(inside("10.88.1.1")).toBe(true);
    expect(inside("10.88.255.254")).toBe(true);
    expect(inside("10.89.0.1")).toBe(false);
    expect(inside("127.0.0.1")).toBe(false);
    expect(inside("169.254.169.254")).toBe(false);
    expect(inside("10.88.1.1.evil")).toBe(false);
    expect(insideNetwork("nonsense")("10.88.1.1")).toBe(false);
  });
});
