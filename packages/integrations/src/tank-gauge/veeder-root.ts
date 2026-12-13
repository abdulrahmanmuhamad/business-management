import net from "node:net";

/**
 * Veeder-Root automatic tank gauges (TLS-350, TLS-450, TLS-450PLUS, TLS4 family, and gauges that answer the same
 * "computer format" serial commands). Owner, 12 Dec 2026.
 *
 * Built from the Veeder-Root Serial Interface Manual (577013-950): a command is SOH, an optional six-character
 * security code, and a six-character function code ("i20100" = function i201 for all tanks). The reply is SOH, the same
 * function code, the data, "&&", a four-character hex checksum and ETX. The checksum is the 16-bit two's complement of
 * the sum of every character from SOH through "&&". Numbers are 8 hex characters holding an IEEE 754 float. Dates are
 * YYMMDDHHmm in the console's own clock (the station's local time). An unknown command answers "9999FF1B".
 *
 * Only these read-only reports are ever sent. Nothing here can change a console's setup.
 */

export const SOH = "\u0001", ETX = "\u0003";
/**
 * The only commands the app, the worker and the store computer may send: in-tank inventory, deliveries, tank alarms,
 * and for compliance (owner, 13 Dec 2026) the CSLD results and the in-tank leak test history.
 */
export const VEEDER_ROOT_READ_COMMANDS = ["i20100", "i20200", "i20500", "i25100", "i21200"] as const;
export type VeederRootCommand = typeof VEEDER_ROOT_READ_COMMANDS[number];

/** Tank alarm types of the i205 report (Serial Interface Manual, "In-Tank Status Report"). */
export const VEEDER_ROOT_TANK_ALARMS: Readonly<Record<number, { readonly name: string; readonly serious: boolean }>> = {
  1: { name: "Setup data warning", serious: false },
  2: { name: "Leak alarm", serious: true },
  3: { name: "High water alarm", serious: true },
  4: { name: "Overfill alarm", serious: true },
  5: { name: "Low product alarm", serious: true },
  6: { name: "Sudden loss alarm", serious: true },
  7: { name: "High product alarm", serious: true },
  8: { name: "Invalid fuel level alarm", serious: true },
  9: { name: "Probe out alarm", serious: true },
  10: { name: "High water warning", serious: false },
  11: { name: "Delivery needed warning", serious: false },
  12: { name: "Maximum product alarm", serious: true },
  13: { name: "Gross leak test fail alarm", serious: true },
  14: { name: "Periodic leak test fail alarm", serious: true },
  15: { name: "Annual leak test fail alarm", serious: true },
  16: { name: "Periodic test needed warning", serious: false },
  17: { name: "Annual test needed warning", serious: false },
  18: { name: "Periodic test needed alarm", serious: true },
  19: { name: "Annual test needed alarm", serious: true },
  20: { name: "Leak test active", serious: false },
  21: { name: "No CSLD idle time warning", serious: false },
  22: { name: "Siphon break active warning", serious: false },
  23: { name: "CSLD rate increase warning", serious: false },
  24: { name: "AccuChart calibration warning", serious: false },
  25: { name: "HRM reconciliation warning", serious: false },
  26: { name: "HRM reconciliation alarm", serious: true },
  27: { name: "Cold temperature warning", serious: false },
  28: { name: "Missing delivery ticket warning", serious: false },
  29: { name: "Tank/line gross leak alarm", serious: true },
  30: { name: "Delivery density warning", serious: false },
  31: { name: "Density warning", serious: false },
  32: { name: "Fuel quality alarm", serious: true }
};
export const tankAlarmName = (code: number): string => VEEDER_ROOT_TANK_ALARMS[code]?.name ?? `Tank alarm ${code}`;
export const tankAlarmSerious = (code: number): boolean => VEEDER_ROOT_TANK_ALARMS[code]?.serious ?? true;

export interface TankInventory {
  readonly tank: number; readonly product_code: string;
  readonly delivery_in_progress: boolean; readonly leak_test_in_progress: boolean; readonly invalid_height: boolean;
  /** Gallons (or the console's volume unit). */
  readonly volume: number | null; readonly tc_volume: number | null; readonly ullage: number | null;
  /** Inches (or the console's length unit). */
  readonly height: number | null; readonly water: number | null;
  /** Degrees F (or the console's temperature unit). */
  readonly temperature: number | null; readonly water_volume: number | null;
}
export interface TankDelivery {
  readonly tank: number; readonly product_code: string;
  /** Console local time, "YYYY-MM-DDTHH:mm". */
  readonly started_local: string; readonly ended_local: string;
  readonly start_volume: number | null; readonly start_tc_volume: number | null; readonly start_water: number | null; readonly start_temperature: number | null;
  readonly end_volume: number | null; readonly end_tc_volume: number | null; readonly end_water: number | null; readonly end_temperature: number | null;
  readonly start_height: number | null; readonly end_height: number | null;
}
export interface TankAlarm { readonly tank: number; readonly code: number }
export interface TankGaugeReading {
  /** The console's clock when it answered the inventory report, "YYYY-MM-DDTHH:mm". */
  readonly read_local: string | null;
  readonly tanks: readonly TankInventory[];
  readonly deliveries: readonly TankDelivery[];
  /** Active tank alarms; null when the alarm report could not be read (then open alarms are left as they are). */
  readonly alarms: readonly TankAlarm[] | null;
  /** Leak tests: passed tests from the history, and each tank's current CSLD result. Null when not available. */
  readonly tests: { readonly history: readonly LeakTest[] | null; readonly csld: readonly CsldResult[] | null };
  /** Reports that could not be read, in plain words. */
  readonly problems: readonly string[];
}
export interface LeakTest {
  readonly tank: number; readonly kind: "last" | "fullest" | "periodic" | "other";
  /** Console local time, "YYYY-MM-DDTHH:mm". */
  readonly started_local: string; readonly test_type: "0.20" | "0.10" | "gross" | "unknown"; readonly method: "csld" | "standard" | "unknown";
  readonly hours: number | null; readonly volume: number | null; readonly percent: number | null;
}
export interface CsldResult { readonly tank: number; readonly result: "pass" | "fail" | "none" | "invalid" | "increase" | "warning" | "unknown" }

export class VeederRootError extends Error {}

/** The bytes to send for a command, with the console's security code when it has one. */
export function veederRootCommand(command: VeederRootCommand, securityCode?: string | null): string {
  if (!VEEDER_ROOT_READ_COMMANDS.includes(command)) throw new VeederRootError("Only the read-only reports may be sent.");
  const code = securityCode?.trim() ?? "";
  if (code !== "" && !/^[0-9A-Za-z]{6}$/u.test(code)) throw new VeederRootError("The security code must be six letters or digits.");
  return `${SOH}${code}${command}`;
}

/** 16-bit two's complement of the character sum. */
export function veederRootChecksum(text: string): string {
  let sum = 0;
  for (let i = 0; i < text.length; i++) sum = (sum + (text.charCodeAt(i) & 0x7f)) & 0xffff;
  return ((0x10000 - sum) & 0xffff).toString(16).toUpperCase().padStart(4, "0");
}
/** A complete reply frame for a body (used by the simulated console in tests). */
export function veederRootFrame(body: string): string {
  const head = `${SOH}${body}&&`;
  return `${head}${veederRootChecksum(head)}${ETX}`;
}

/** The data of a reply after its function code, checksum checked. Throws a plain-words error. */
export function veederRootData(reply: string, command: VeederRootCommand): string {
  const start = reply.indexOf(SOH), end = reply.indexOf(ETX, start + 1);
  if (start < 0 || end < 0) throw new VeederRootError("The gauge's answer was incomplete.");
  const frame = reply.slice(start, end);
  if (frame.slice(1).startsWith("9999")) throw new VeederRootError(`The gauge did not understand ${command}. Check the security code and that this is a Veeder-Root compatible gauge.`);
  const tag = frame.lastIndexOf("&&");
  if (tag < 0 || frame.length !== tag + 6) throw new VeederRootError("The gauge's answer had no checksum.");
  const sum = frame.slice(tag + 2);
  if (!/^[0-9A-Fa-f]{4}$/u.test(sum) || veederRootChecksum(frame.slice(0, tag + 2)) !== sum.toUpperCase()) throw new VeederRootError("The gauge's answer was damaged (checksum).");
  const body = frame.slice(1, tag);
  if (!body.startsWith(command)) throw new VeederRootError(`The gauge answered a different report than ${command}.`);
  return body.slice(command.length);
}

const hexFloat = (hex: string): number | null => {
  if (!/^[0-9A-Fa-f]{8}$/u.test(hex)) throw new VeederRootError("A number in the gauge's answer was not readable.");
  const value = Buffer.from(hex, "hex").readFloatBE(0);
  return Number.isFinite(value) ? Math.round(value * 1000) / 1000 : null;
};
/** "YYMMDDHHmm" → "YYYY-MM-DDTHH:mm" (20YY). */
export function veederRootTime(text: string): string {
  const m = /^(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/u.exec(text);
  if (m === null) throw new VeederRootError("A date in the gauge's answer was not readable.");
  const [, yy, mo, dd, hh, mi] = m as unknown as [string, string, string, string, string, string];
  if (Number(mo) < 1 || Number(mo) > 12 || Number(dd) < 1 || Number(dd) > 31 || Number(hh) > 23 || Number(mi) > 59) {
    throw new VeederRootError("A date in the gauge's answer was not valid.");
  }
  return `20${yy}-${mo}-${dd}T${hh}:${mi}`;
}

class Cursor {
  constructor(private readonly text: string, private at = 0) {}
  take(n: number): string {
    if (this.at + n > this.text.length) throw new VeederRootError("The gauge's answer was shorter than expected.");
    const s = this.text.slice(this.at, this.at + n); this.at += n; return s;
  }
  hex(n: number): number { const s = this.take(n); if (!/^[0-9A-Fa-f]+$/u.test(s)) throw new VeederRootError("A count in the gauge's answer was not readable."); return parseInt(s, 16); }
  dec(n: number): number { const s = this.take(n); if (!/^\d+$/u.test(s)) throw new VeederRootError("A count in the gauge's answer was not readable."); return Number(s); }
  get done(): boolean { return this.at >= this.text.length; }
}
const floats = (c: Cursor, n: number): (number | null)[] => Array.from({ length: n }, () => hexFloat(c.take(8)));

/** i201: in-tank inventory. Returns the console time and each tank. */
export function parseInventory(data: string): { readonly read_local: string; readonly tanks: TankInventory[] } {
  const c = new Cursor(data);
  const read_local = veederRootTime(c.take(10));
  const tanks: TankInventory[] = [];
  while (!c.done) {
    const tank = c.dec(2), product_code = c.take(1), status = c.hex(4), n = c.hex(2);
    const f = floats(c, n);
    tanks.push({ tank, product_code, delivery_in_progress: (status & 1) !== 0, leak_test_in_progress: (status & 2) !== 0, invalid_height: (status & 4) !== 0,
      volume: f[0] ?? null, tc_volume: f[1] ?? null, ullage: f[2] ?? null, height: f[3] ?? null, water: f[4] ?? null, temperature: f[5] ?? null, water_volume: f[6] ?? null });
    if (tanks.length > 99) throw new VeederRootError("The gauge reported too many tanks.");
  }
  return { read_local, tanks };
}

/** i202: the last deliveries the console detected, per tank. */
export function parseDeliveries(data: string): TankDelivery[] {
  const c = new Cursor(data);
  veederRootTime(c.take(10));
  const out: TankDelivery[] = [];
  while (!c.done) {
    const tank = c.dec(2), product_code = c.take(1), count = c.dec(2);
    for (let i = 0; i < count; i++) {
      const started_local = veederRootTime(c.take(10)), ended_local = veederRootTime(c.take(10)), n = c.hex(2);
      const f = floats(c, n);
      out.push({ tank, product_code, started_local, ended_local,
        start_volume: f[0] ?? null, start_tc_volume: f[1] ?? null, start_water: f[2] ?? null, start_temperature: f[3] ?? null,
        end_volume: f[4] ?? null, end_tc_volume: f[5] ?? null, end_water: f[6] ?? null, end_temperature: f[7] ?? null,
        start_height: f[8] ?? null, end_height: f[9] ?? null });
    }
    if (out.length > 2000) throw new VeederRootError("The gauge reported too many deliveries.");
  }
  return out;
}

/** i205: the active alarms of each tank. */
export function parseTankAlarms(data: string): TankAlarm[] {
  const c = new Cursor(data);
  veederRootTime(c.take(10));
  const out: TankAlarm[] = [];
  while (!c.done) {
    const tank = c.dec(2), n = c.hex(2);
    for (let i = 0; i < n; i++) out.push({ tank, code: c.dec(2) });
    if (out.length > 500) throw new VeederRootError("The gauge reported too many alarms.");
  }
  return out;
}

/** i251: each tank's CSLD result (01 pass, 02 fail, 03 no results, 04 invalid, 08 increase, 09 warning). */
export function parseCsldResults(data: string): CsldResult[] {
  const c = new Cursor(data);
  veederRootTime(c.take(10));
  const codes: Readonly<Record<string, CsldResult["result"]>> = { "01": "pass", "02": "fail", "03": "none", "04": "invalid", "08": "increase", "09": "warning" };
  const out: CsldResult[] = [];
  while (!c.done) {
    const tank = c.dec(2), rr = c.take(2);
    out.push({ tank, result: codes[rr] ?? "unknown" });
    if (out.length > 99) throw new VeederRootError("The gauge reported too many tanks.");
  }
  return out;
}

/**
 * i212: the in-tank leak test history (passed tests). Per tank: TT, NN (hex count), then for each test RR (00 last,
 * 01 fullest, 02 fullest periodic), nn, tt (00 0.20 gal/h, 01 0.10 gal/h, 02 gross), start time, hours, volume,
 * percent full (hex floats), zz (hex count of 8-character fields) and those fields (the first is the method:
 * 00000000 standard, 00000001 CSLD).
 */
export function parseLeakTestHistory(data: string): LeakTest[] {
  const c = new Cursor(data);
  veederRootTime(c.take(10));
  const out: LeakTest[] = [];
  while (!c.done) {
    const tank = c.dec(2), n = c.hex(2);
    for (let i = 0; i < n; i++) {
      const rr = c.take(2); c.take(2); const tt = c.take(2);
      const started_local = veederRootTime(c.take(10));
      const hours = hexFloat(c.take(8)), volume = hexFloat(c.take(8)), percent = hexFloat(c.take(8));
      const extra = c.hex(2), fields = Array.from({ length: extra }, () => c.take(8));
      const method = fields[0] === undefined ? "unknown" : fields[0] === "00000001" ? "csld" : fields[0] === "00000000" ? "standard" : "unknown";
      out.push({ tank, kind: rr === "00" ? "last" : rr === "01" ? "fullest" : rr === "02" ? "periodic" : "other", started_local,
        test_type: tt === "00" ? "0.20" : tt === "01" ? "0.10" : tt === "02" ? "gross" : "unknown", method, hours, volume, percent });
    }
    if (out.length > 2000) throw new VeederRootError("The gauge reported too many leak tests.");
  }
  return out;
}

/**
 * Turn the raw replies to the read commands into one reading. A reply that is missing or unreadable becomes a problem
 * in plain words; the others still count.
 */
export function readVeederRootReplies(replies: Readonly<Partial<Record<VeederRootCommand, string>>>): TankGaugeReading {
  const problems: string[] = [];
  let read_local: string | null = null, tanks: TankInventory[] = [], deliveries: TankDelivery[] = [], alarms: TankAlarm[] | null = null;
  const each = <T>(command: VeederRootCommand, label: string, parse: (data: string) => T): T | null => {
    const reply = replies[command];
    if (typeof reply !== "string" || reply.length === 0) { problems.push(`No answer to the ${label} report.`); return null; }
    try { return parse(veederRootData(reply, command)); }
    catch (e) { problems.push(`${label[0]?.toUpperCase()}${label.slice(1)} report: ${e instanceof Error ? e.message : "not readable."}`); return null; }
  };
  const inventory = each("i20100", "tank inventory", parseInventory);
  if (inventory !== null) { read_local = inventory.read_local; tanks = inventory.tanks; }
  deliveries = each("i20200", "delivery", parseDeliveries) ?? [];
  alarms = each("i20500", "tank alarm", parseTankAlarms);
  // Compliance reports are optional: an older console that does not know them is not a problem.
  const optional = <T>(command: VeederRootCommand, label: string, parse: (data: string) => T): T | null => {
    const reply = replies[command];
    if (typeof reply !== "string" || reply.length === 0 || reply.includes("9999FF1B")) return null;
    try { return parse(veederRootData(reply, command)); }
    catch (e) { problems.push(`${label} report: ${e instanceof Error ? e.message : "not readable."}`); return null; }
  };
  const csld = optional("i25100", "CSLD results", parseCsldResults), history = optional("i21200", "Leak test history", parseLeakTestHistory);
  return { read_local, tanks, deliveries, alarms, tests: { history, csld }, problems };
}

/** Exchange one command over an open byte stream (TCP or serial): write it, collect until ETX. */
export function exchangeOver(stream: { write(data: string): unknown; on(event: "data", fn: (chunk: Buffer | string) => void): unknown; off(event: "data", fn: (chunk: Buffer | string) => void): unknown },
  command: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let text = "";
    const timer = setTimeout(() => { stream.off("data", onData); reject(new VeederRootError("The gauge did not answer in time.")); }, timeoutMs);
    const onData = (chunk: Buffer | string) => {
      text += typeof chunk === "string" ? chunk : chunk.toString("latin1");
      if (text.length > 512_000) { clearTimeout(timer); stream.off("data", onData); reject(new VeederRootError("The gauge's answer was too long.")); return; }
      const start = text.indexOf(SOH);
      if (start >= 0 && text.indexOf(ETX, start + 1) > 0) { clearTimeout(timer); stream.off("data", onData); resolve(text.slice(start)); }
    };
    stream.on("data", onData);
    stream.write(command);
  });
}

/** Read every report from a gauge over TCP (network or a secure tunnel). Never sends anything but the read commands. */
export async function readVeederRootTcp(options: { readonly host: string; readonly port: number; readonly securityCode?: string | null; readonly timeoutMs?: number }): Promise<TankGaugeReading> {
  const timeout = options.timeoutMs ?? 15_000;
  const socket = net.connect({ host: options.host, port: options.port });
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new VeederRootError(`No answer from the gauge at ${options.host}:${options.port}.`)), timeout);
      socket.once("connect", () => { clearTimeout(timer); resolve(); });
      socket.once("error", (e) => { clearTimeout(timer); reject(new VeederRootError(`Could not reach the gauge at ${options.host}:${options.port} (${(e as NodeJS.ErrnoException).code ?? e.message}).`)); });
    });
    const replies: Partial<Record<VeederRootCommand, string>> = {};
    for (const command of VEEDER_ROOT_READ_COMMANDS) {
      try { replies[command] = await exchangeOver(socket, veederRootCommand(command, options.securityCode), timeout); }
      catch (e) { if (command === "i20100") throw e; }
    }
    return readVeederRootReplies(replies);
  } finally { socket.destroy(); }
}
