// A simulated Veeder-Root tank gauge console for tests (owner, 12 Dec 2026). It answers the computer-format commands the
// app reads (i201 inventory, i202 deliveries, i205 tank alarms) over TCP, following the Serial Interface Manual
// (577013-950): SOH, function code, data, "&&", 16-bit two's complement checksum, ETX. Written independently of the
// app's parser so the two check each other. Any other command (including every setup command) answers 9999FF1B and is
// recorded, so tests can prove the app never sends one.
import net from "node:net";

const SOH = "\u0001", ETX = "\u0003";
const hex = (value) => { const b = Buffer.alloc(4); b.writeFloatBE(value); return b.toString("hex").toUpperCase(); };
const two = (n) => String(n).padStart(2, "0");
const yymmddhhmm = (d) => `${two(d.getFullYear() % 100)}${two(d.getMonth() + 1)}${two(d.getDate())}${two(d.getHours())}${two(d.getMinutes())}`;
export function checksum(text) {
  let sum = 0;
  for (const ch of text) sum = (sum + (ch.charCodeAt(0) & 0x7f)) & 0xffff;
  return ((0x10000 - sum) & 0xffff).toString(16).toUpperCase().padStart(4, "0");
}
export const frame = (body) => { const head = `${SOH}${body}&&`; return `${head}${checksum(head)}${ETX}`; };

/**
 * state: {
 *   clock: () => Date,                       console clock (local time fields are used)
 *   securityCode: string | null,             six characters, or null for none
 *   tanks: [{ tank, product, volume, tcVolume, ullage, height, water, temperature, waterVolume, status }],
 *   deliveries: [{ tank, product, start: Date, end: Date, startVolume, endVolume, startHeight, endHeight, ... }],
 *   alarms: [{ tank, code }],
 *   csld: [{ tank, code }] | undefined,      i251 result codes ("01" pass, "02" fail…); undefined = an older console without it
 *   leakTests: [{ tank, kind, type, start: Date, hours, volume, percent, method }] | undefined   i212 history; method "csld" or "standard"
 * }
 */
export function answer(state, command) {
  const now = yymmddhhmm(state.clock());
  if (command === "i20100") {
    return frame(`i20100${now}${state.tanks.map((t) => `${two(t.tank)}${t.product}${(t.status ?? 0).toString(16).toUpperCase().padStart(4, "0")}07${
      [t.volume, t.tcVolume, t.ullage, t.height, t.water, t.temperature, t.waterVolume].map(hex).join("")}`).join("")}`);
  }
  if (command === "i20200") {
    return frame(`i20200${now}${state.tanks.map((t) => {
      const list = state.deliveries.filter((d) => d.tank === t.tank);
      return `${two(t.tank)}${t.product}${two(list.length)}${list.map((d) => `${yymmddhhmm(d.start)}${yymmddhhmm(d.end)}0A${
        [d.startVolume, d.startTcVolume ?? d.startVolume, d.startWater ?? 0, d.startTemperature ?? 60, d.endVolume, d.endTcVolume ?? d.endVolume,
          d.endWater ?? 0, d.endTemperature ?? 60, d.startHeight ?? 0, d.endHeight ?? 0].map(hex).join("")}`).join("")}`;
    }).join("")}`);
  }
  if (command === "i20500") {
    return frame(`i20500${now}${state.tanks.map((t) => {
      const list = state.alarms.filter((a) => a.tank === t.tank);
      return `${two(t.tank)}${two(list.length.toString(16).toUpperCase())}${list.map((a) => two(a.code)).join("")}`;
    }).join("")}`);
  }
  if (command === "i25100" && state.csld !== undefined) {
    return frame(`i25100${now}${state.csld.map((r) => `${two(r.tank)}${r.code}`).join("")}`);
  }
  if (command === "i21200" && state.leakTests !== undefined) {
    return frame(`i21200${now}${state.tanks.map((t) => {
      const list = state.leakTests.filter((x) => x.tank === t.tank);
      return `${two(t.tank)}${two(list.length.toString(16).toUpperCase())}${list.map((x, i) => `${x.kind ?? "00"}${two(i + 1)}${x.type ?? "00"}${yymmddhhmm(x.start)}${
        [x.hours ?? 2, x.volume, x.percent].map(hex).join("")}01${x.method === "standard" ? "00000000" : "00000001"}`).join("")}`;
    }).join("")}`);
  }
  return `${SOH}9999FF1B${ETX}`;
}

/** Start the console on a free port. Returns { port, state, received, close }. */
export async function startVeederRootSimulator(initial = {}) {
  const state = {
    clock: () => new Date(), securityCode: null,
    tanks: [
      { tank: 1, product: "1", volume: 6234.5, tcVolume: 6210.2, ullage: 5765.5, height: 52.31, water: 0.42, temperature: 58.7, waterVolume: 3.1 },
      { tank: 2, product: "2", volume: 3120.25, tcVolume: 3109.9, ullage: 6879.75, height: 34.8, water: 0, temperature: 59.1, waterVolume: 0 }
    ],
    deliveries: [], alarms: [], ...initial
  };
  const received = [], sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket); socket.on("close", () => sockets.delete(socket));
    let buffer = "";
    socket.setEncoding("latin1");
    socket.on("data", (chunk) => {
      buffer += chunk;
      // A command is SOH + [security code] + six characters.
      for (;;) {
        const start = buffer.indexOf(SOH);
        if (start < 0) { buffer = ""; return; }
        const code = state.securityCode ?? "";
        const need = 1 + code.length + 6;
        if (buffer.length - start < need) return;
        const raw = buffer.slice(start, start + need);
        buffer = buffer.slice(start + need);
        const given = raw.slice(1, 1 + code.length), command = raw.slice(1 + code.length);
        received.push(command);
        socket.write(given === code ? answer(state, command) : `${SOH}9999FF1B${ETX}`);
      }
    });
    socket.on("error", () => {});
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: server.address().port, state, received,
    close: () => new Promise((resolve) => { for (const s of sockets) s.destroy(); server.close(() => resolve()); })
  };
}
