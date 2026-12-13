#!/usr/bin/env node
// bm-connector: sends a store register's sales, or a gas station's tank gauge readings, to the Business Management app.
//
// Runs on a small computer at the store. For a register it only READS the register's files (over FTP or from a shared
// folder); it never deletes or changes anything on the register. Card numbers and customer details are removed from
// each file before it leaves the store; the app removes them again and keeps only the sale.
// For a tank gauge (owner, 12 Dec 2026) it only sends the gauge's read-only reports (inventory, deliveries, tank
// alarms, and the CSLD results and leak test history for compliance) over the network or the serial cable, and forwards the answers as they are. It never sends a setup command.
// Which one it does is decided by the pairing code (Settings -> Register connection, or Settings -> Tank gauge).
//
//   node bm-connector.mjs pair <app-address> <CODE>   connect this computer
//   node bm-connector.mjs check                        test the connection to the register or gauge without sending anything
//   node bm-connector.mjs run                          keep sending (the installer runs this as a service)
//   node bm-connector.mjs status                       show what this computer is connected to
//   node bm-connector.mjs unpair                       forget the connection on this computer
//   Option: --dir <folder>  where this computer keeps its key and progress (or BM_CONNECTOR_DIR).
//
// No dependencies: Node.js 18 or newer only. Source of truth: apps/web/public/connector/bm-connector.mjs.

import { execFile } from "node:child_process";
import { constants as FS, promises as fs } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import { pathToFileURL } from "node:url";

export const VERSION = "1.2.0";
const MAX_FILE_BYTES = 1_000_000, BATCH_FILES = 25, BATCH_BYTES = 2_000_000, HEARTBEAT_MS = 60_000, CONFIG_MS = 5 * 60_000;

// --- Small helpers ------------------------------------------------------------------------------------------------

const log = (...parts) => console.log(new Date().toISOString(), ...parts);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** "*.xml" style pattern, case-insensitive; * any run of characters, ? one character. */
export function matches(pattern, name) {
  const re = new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`, "i");
  return re.test(name);
}

const SENSITIVE = /<((?:[\w.-]+:)?(?:AccountNumber|CardNumber|PrimaryAccountNumber|PAN|Track1Data|Track2Data|TrackData|CardHolderName|CardholderName|ExpirationDate|ExpiryDate|CustomerName|CustomerID|LoyaltyID|LoyaltyAccountNumber|LoyaltyIdentifier|EmailAddress|Email|PhoneNumber|DriverLicenseNumber|AuthorizationCode|HostAuthorizationNumber|ApprovalCode))(\s[^>]*)?>[\s\S]*?<\/\1\s*>/gi;
/** Empty every card, customer and authorization element before the file leaves the store. */
export function scrub(content) { return content.replace(SENSITIVE, "<$1$2/>"); }

// --- Where this computer keeps its key and progress -----------------------------------------------------------------

async function writable(dir) { try { await fs.mkdir(dir, { recursive: true }); await fs.access(dir, FS.W_OK); return true; } catch { return false; } }
async function stateDir(argv) {
  const i = argv.indexOf("--dir");
  if (i >= 0 && argv[i + 1]) return argv[i + 1];
  if (process.env.BM_CONNECTOR_DIR) return process.env.BM_CONNECTOR_DIR;
  if (process.platform === "win32") return path.join(process.env.ProgramData || os.homedir(), "bm-connector");
  return (await writable("/var/lib/bm-connector")) ? "/var/lib/bm-connector" : path.join(os.homedir(), ".bm-connector");
}
async function readJson(file, fallback) { try { return JSON.parse(await fs.readFile(file, "utf8")); } catch { return fallback; } }
async function writeJson(file, value, mode = 0o600) {
  const tmp = `${file}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(value, null, 2), { mode });
  await fs.rename(tmp, file);
}

// --- Talking to the app -------------------------------------------------------------------------------------------

class AppError extends Error { constructor(status, code, message) { super(message); this.status = status; this.code = code; } }
async function call(device, method, route, body) {
  const res = await fetch(new URL(route, device.server), {
    method, signal: AbortSignal.timeout(30_000),
    headers: { authorization: `Bearer ${device.token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new AppError(res.status, data.code ?? "ERROR", data.message ?? `The app answered ${res.status}.`);
  return data;
}

// --- FTP (read-only: LIST/MLSD, NLST and RETR; never STOR, DELE or RNFR) -------------------------------------------

export class Ftp {
  constructor(options) { this.o = options; this.buffer = ""; this.waiters = []; this.lines = []; this.socket = null; }
  attach(socket) {
    this.socket = socket;
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => { this.buffer += chunk; this.drain(); });
    socket.on("error", (e) => { this.failure = e; this.drain(); });
    socket.on("close", () => { this.closed = true; this.drain(); });
  }
  drain() {
    let i;
    while ((i = this.buffer.indexOf("\n")) >= 0) { this.lines.push(this.buffer.slice(0, i).replace(/\r$/, "")); this.buffer = this.buffer.slice(i + 1); }
    while (this.waiters.length > 0) {
      const reply = this.takeReply();
      if (reply === null) {
        if (this.failure || this.closed) { const w = this.waiters.shift(); w.reject(this.failure ?? new Error("The register closed the connection.")); continue; }
        return;
      }
      this.waiters.shift().resolve(reply);
    }
  }
  takeReply() {
    if (this.lines.length === 0) return null;
    const first = this.lines[0], m = /^(\d{3})([ -])/.exec(first);
    if (m === null) { this.lines.shift(); return this.takeReply(); }
    if (m[2] === " ") { this.lines.shift(); return { code: Number(m[1]), text: first.slice(4) }; }
    const end = this.lines.findIndex((l, k) => k > 0 && l.startsWith(`${m[1]} `));
    if (end < 0) return null;
    const text = this.lines.splice(0, end + 1).map((l) => l.slice(4)).join("\n");
    return { code: Number(m[1]), text };
  }
  reply() {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("The register did not answer in time.")), 20_000);
      this.waiters.push({ resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); } });
      this.drain();
    });
  }
  async send(command, expect) {
    this.socket.write(`${command}\r\n`);
    const r = await this.reply();
    if (expect && !expect.includes(Math.floor(r.code / 100))) {
      const shown = command.startsWith("PASS") ? "PASS ****" : command;
      throw Object.assign(new Error(`The register refused "${shown}": ${r.code} ${r.text}`), { ftpCode: r.code });
    }
    return r;
  }
  async connect() {
    const { host, port, secure } = this.o;
    const socket = net.connect({ host, port, timeout: 20_000 });
    await new Promise((resolve, reject) => { socket.once("connect", resolve); socket.once("error", reject); socket.once("timeout", () => reject(new Error(`No answer from ${host}:${port}.`))); });
    socket.setTimeout(0);
    this.attach(socket);
    const hello = await this.reply();
    if (hello.code !== 220) throw new Error(`Unexpected greeting from the register: ${hello.code}`);
    if (secure === "explicit_tls") {
      await this.send("AUTH TLS", [2]);
      socket.removeAllListeners("data");
      // Registers on the store network use their own certificates; the connection is still encrypted.
      const secured = tls.connect({ socket, servername: net.isIP(host) ? undefined : host, rejectUnauthorized: false });
      await new Promise((resolve, reject) => { secured.once("secureConnect", resolve); secured.once("error", reject); });
      this.buffer = ""; this.attach(secured);
      await this.send("PBSZ 0", [2]); await this.send("PROT P", [2]);
    }
    const user = await this.send(`USER ${this.o.username}`, [2, 3]);
    if (user.code === 331) await this.send(`PASS ${this.o.password}`, [2]);
    await this.send("TYPE I", [2]);
    if (this.o.folder) await this.send(`CWD ${this.o.folder}`, [2]);
  }
  async data(command) {
    const r = await this.send("PASV", [2]);
    const m = /(\d+),(\d+),(\d+),(\d+),(\d+),(\d+)/.exec(r.text);
    if (m === null) throw new Error("The register gave no data port.");
    const port = Number(m[5]) * 256 + Number(m[6]);
    // Always use the register's own address (the one in the reply can be wrong behind NAT).
    let socket = net.connect({ host: this.o.host, port, timeout: 20_000 });
    await new Promise((resolve, reject) => { socket.once("connect", resolve); socket.once("error", reject); socket.once("timeout", () => reject(new Error("Data connection timed out."))); });
    if (this.o.secure === "explicit_tls") {
      socket = tls.connect({ socket, rejectUnauthorized: false, session: this.socket.getSession?.() });
      await new Promise((resolve, reject) => { socket.once("secureConnect", resolve); socket.once("error", reject); });
    }
    const chunks = []; let size = 0, tooBig = false;
    const done = new Promise((resolve, reject) => {
      socket.on("data", (c) => { size += c.length; if (size > MAX_FILE_BYTES * 20) { tooBig = true; socket.destroy(); } else chunks.push(c); });
      socket.on("end", resolve); socket.on("close", resolve); socket.on("error", reject);
    });
    const start = await this.send(command);
    if (![1, 2].includes(Math.floor(start.code / 100))) { socket.destroy(); throw Object.assign(new Error(`The register refused "${command}": ${start.code} ${start.text}`), { ftpCode: start.code }); }
    await done;
    if (Math.floor(start.code / 100) === 1) await this.reply();
    if (tooBig) throw new Error("A listing or file was too large.");
    return Buffer.concat(chunks);
  }
  /** [{name, size?, modified?}] of the files in the folder. */
  async list() {
    try {
      const text = (await this.data("MLSD")).toString("utf8");
      return text.split(/\r?\n/).filter(Boolean).map((line) => {
        const sp = line.indexOf(" "), facts = Object.fromEntries(line.slice(0, sp).split(";").filter(Boolean).map((f) => f.split("=").map((x, k) => k === 0 ? x.toLowerCase() : x)));
        return { name: line.slice(sp + 1), type: (facts.type ?? "file").toLowerCase(), size: facts.size ? Number(facts.size) : undefined, modified: facts.modify };
      }).filter((f) => f.type === "file");
    } catch (e) {
      if (!e.ftpCode || e.ftpCode < 500) throw e;
      const text = (await this.data("NLST")).toString("utf8");
      return text.split(/\r?\n/).filter(Boolean).map((n) => ({ name: path.posix.basename(n.trim()) }));
    }
  }
  async read(name) { return this.data(`RETR ${name}`); }
  async close() { try { await this.send("QUIT"); } catch { /* already closed */ } this.socket?.destroy(); }
}

// --- Collectors: how this computer reaches the register's files ----------------------------------------------------

/** Each collector lists {key, fingerprint} and reads one file. key is stable for a file; fingerprint changes if it does. */
async function openCollector(config) {
  const s = config.settings, pattern = String(s.pattern || "*.xml");
  if (config.collector === "folder") {
    const dir = String(s.path);
    return {
      describe: `folder ${dir}`,
      async list() {
        const out = [];
        for (const e of await fs.readdir(dir, { withFileTypes: true })) {
          if (!e.isFile() || !matches(pattern, e.name)) continue;
          const st = await fs.stat(path.join(dir, e.name));
          // Skip a file still being written (changed in the last 2 seconds).
          if (Date.now() - st.mtimeMs < 2000) continue;
          out.push({ key: e.name, fingerprint: `${st.size}:${Math.floor(st.mtimeMs)}`, size: st.size });
        }
        return out;
      },
      read: (key) => fs.readFile(path.join(dir, key)),
      close: async () => {}
    };
  }
  if (config.collector === "ftp") {
    const ftp = new Ftp({ host: String(s.host), port: Number(s.port || 21), secure: String(s.secure || "none"), username: String(s.username), password: String(s.password ?? ""), folder: String(s.folder || "") });
    await ftp.connect();
    return {
      describe: `ftp ${s.host}:${s.port || 21}${s.folder ? ` /${s.folder}` : ""}`,
      async list() {
        return (await ftp.list()).filter((f) => matches(pattern, f.name))
          .map((f) => ({ key: f.name, fingerprint: f.size === undefined && f.modified === undefined ? "listed" : `${f.size ?? ""}:${f.modified ?? ""}`, size: f.size }));
      },
      read: (key) => ftp.read(key),
      close: () => ftp.close()
    };
  }
  throw new Error(`This computer does not know how to collect "${config.collector}". Update the connector.`);
}

// --- Tank gauges (read-only: i201 inventory, i202 deliveries, i205 alarms, i251 CSLD, i212 leak tests; never setup) -----

/** The only commands this program ever sends to a tank gauge. */
export const TANK_COMMANDS = Object.freeze(["i20100", "i20200", "i20500", "i25100", "i21200"]);
const SOH = "\u0001", ETX = "\u0003", TANK_TIMEOUT_MS = 15_000;
/** The bytes for one read command, with the console's security code when it has one. */
export function tankCommand(command, securityCode) {
  if (!TANK_COMMANDS.includes(command)) throw new Error("Only the read-only reports may be sent to the gauge.");
  const code = String(securityCode ?? "").trim();
  if (code !== "" && !/^[0-9A-Za-z]{6}$/.test(code)) throw new Error("The gauge security code must be six letters or digits.");
  return `${SOH}${code}${command}`;
}
/** Write one command on an open stream and collect the answer up to ETX. */
function exchange(stream, write, command) {
  return new Promise((resolve, reject) => {
    let text = "";
    const done = (fn, v) => { clearTimeout(timer); stream.off("data", onData); fn(v); };
    const timer = setTimeout(() => done(reject, new Error("The gauge did not answer in time.")), TANK_TIMEOUT_MS);
    const onData = (chunk) => {
      text += typeof chunk === "string" ? chunk : chunk.toString("latin1");
      if (text.length > 256_000) return done(reject, new Error("The gauge's answer was too long."));
      const start = text.indexOf(SOH);
      if (start >= 0 && text.indexOf(ETX, start + 1) > 0) done(resolve, text.slice(start, text.indexOf(ETX, start + 1) + 1));
    };
    stream.on("data", onData);
    write(command);
  });
}
async function readAll(stream, write, securityCode) {
  const replies = {};
  for (const command of TANK_COMMANDS) {
    try { replies[command] = await exchange(stream, write, tankCommand(command, securityCode)); }
    catch (e) { if (command === "i20100") throw e; }
  }
  return replies;
}
/** Over the station network (TCP). */
export async function readGaugeNetwork({ host, port, securityCode }) {
  const socket = net.connect({ host, port: Number(port) });
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`No answer from the gauge at ${host}:${port}.`)), TANK_TIMEOUT_MS);
      socket.once("connect", () => { clearTimeout(timer); resolve(); });
      socket.once("error", (e) => { clearTimeout(timer); reject(new Error(`Could not reach the gauge at ${host}:${port} (${e.code ?? e.message}).`)); });
    });
    return await readAll(socket, (c) => socket.write(c, "latin1"), securityCode);
  } finally { socket.destroy(); }
}
const run1 = (file, args, env) => new Promise((resolve, reject) => {
  execFile(file, args, { env: { ...process.env, ...env }, timeout: 120_000, maxBuffer: 2_000_000, windowsHide: true },
    (e, stdout, stderr) => e ? reject(new Error(String(stderr || e.message).trim().slice(0, 200))) : resolve(stdout));
});
/** Over the console's serial port. Linux: stty + the device file. Windows: .NET SerialPort through PowerShell. */
export async function readGaugeSerial({ serialPort, baud, dataBits, parity, stopBits, securityCode }) {
  if (!/^(\/dev\/[A-Za-z0-9._/-]{1,50}|COM[1-9][0-9]{0,2})$/.test(serialPort)) throw new Error("The serial port name is not valid.");
  tankCommand("i20100", securityCode); // checks the security code before anything is sent
  if (process.platform === "win32") {
    const script = [
      "$ErrorActionPreference='Stop'",
      "$enc=[System.Text.Encoding]::GetEncoding(28591)",
      "$p=New-Object System.IO.Ports.SerialPort $env:BM_PORT,([int]$env:BM_BAUD),([System.IO.Ports.Parity]$env:BM_PARITY),([int]$env:BM_BITS),([System.IO.Ports.StopBits]$env:BM_STOP)",
      "$p.Encoding=$enc; $p.ReadTimeout=15000; $p.Open()",
      "$out=@{}",
      "foreach($c in $env:BM_COMMANDS.Split(',')){ $p.DiscardInBuffer(); $p.Write([string][char]1+$env:BM_CODE+$c); $sb=New-Object System.Text.StringBuilder; $end=(Get-Date).AddSeconds(15); $started=$false",
      "  while((Get-Date) -lt $end){ try{ $ch=[char]$p.ReadChar() }catch{ break }; if($ch -eq [char]1){ $started=$true }; if($started){ [void]$sb.Append($ch) }; if($started -and $ch -eq [char]3){ break } }",
      "  $out[$c]=[Convert]::ToBase64String($enc.GetBytes($sb.ToString())) }",
      "$p.Close(); $out | ConvertTo-Json -Compress"
    ].join("\n");
    const stdout = await run1("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
      BM_PORT: serialPort, BM_BAUD: String(baud), BM_BITS: String(dataBits), BM_PARITY: { odd: "Odd", even: "Even", none: "None" }[parity] ?? "Odd",
      BM_STOP: String(stopBits) === "2" ? "Two" : "One", BM_CODE: String(securityCode ?? ""), BM_COMMANDS: TANK_COMMANDS.join(",")
    });
    const raw = JSON.parse(stdout);
    const replies = {};
    for (const c of TANK_COMMANDS) if (typeof raw[c] === "string" && raw[c] !== "") replies[c] = Buffer.from(raw[c], "base64").toString("latin1");
    if (!replies.i20100) throw new Error("The gauge did not answer on the serial port.");
    return replies;
  }
  await run1("stty", ["-F", serialPort, String(baud), String(dataBits) === "8" ? "cs8" : "cs7", parity === "none" ? "-parenb" : "parenb",
    parity === "odd" ? "parodd" : "-parodd", String(stopBits) === "2" ? "cstopb" : "-cstopb", "raw", "-echo", "-ixon", "-ixoff", "clocal", "-crtscts"], {});
  const handle = await fs.open(serialPort, FS.O_RDWR | FS.O_NOCTTY | FS.O_NONBLOCK);
  const stream = handle.createReadStream({ autoClose: false });
  stream.on("error", () => {});
  try { return await readAll(stream, (c) => { void handle.write(Buffer.from(c, "latin1")); }, securityCode); }
  finally { stream.destroy(); await handle.close().catch(() => {}); }
}
/** Read the gauge the way the app's settings say. Answers {replies, problem}. */
export async function readGauge(config) {
  const s = config.settings ?? {};
  try {
    const replies = config.method === "serial"
      ? await readGaugeSerial({ serialPort: String(s.serial_port), baud: Number(s.baud || 9600), dataBits: Number(s.data_bits || 7), parity: String(s.parity || "odd"),
          stopBits: Number(s.stop_bits || 1), securityCode: s.security_code })
      : await readGaugeNetwork({ host: String(s.host), port: Number(s.port || 10001), securityCode: s.security_code });
    return { replies, problem: null };
  } catch (e) { return { replies: null, problem: String(e?.message ?? e).slice(0, 280) }; }
}

async function checkTank(device) {
  const config = await call(device, "GET", "/api/v1/connector/tank/config");
  log(`Connected to ${config.location_name}: tank gauge (${config.gauge} ${config.model}) via ${config.method}, connection is ${config.state}.`);
  if (!config.supported) { log("This way of connecting is not read by a store computer. Nothing to check."); return; }
  const got = await readGauge(config);
  if (got.problem) throw new Error(got.problem);
  log(`Reached the gauge. Answers: ${Object.keys(got.replies).join(", ")}. Nothing was sent to the app.`);
}

async function runTank(device) {
  let config = null, nextConfig = 0, nextBeat = 0, nextRead = 0, problem = null, lastReadAt = null, readsToday = 0, readDay = "", stopping = false;
  const stop = () => { stopping = true; log("Stopping."); };
  process.on("SIGTERM", stop); process.on("SIGINT", stop);
  log(`bm-connector ${VERSION} reading the tank gauge for ${device.location_name}.`);
  while (!stopping) {
    try {
      if (Date.now() >= nextConfig || config === null) { config = await call(device, "GET", "/api/v1/connector/tank/config"); nextConfig = Date.now() + CONFIG_MS; if (config.read_now) nextRead = 0; }
      if (config.state === "on" && config.supported && Date.now() >= nextRead) {
        const got = await readGauge(config);
        const res = await call(device, "POST", "/api/v1/connector/tank/readings", got);
        problem = got.problem;
        if (got.problem === null) {
          const day = new Date().toISOString().slice(0, 10);
          if (day !== readDay) { readDay = day; readsToday = 0; }
          readsToday += 1; lastReadAt = new Date().toISOString();
          if (res.deliveries_added > 0 || res.alarms_raised > 0) log(`Read ${res.tanks} tank(s): ${res.deliveries_added} new deliveries, ${res.alarms_raised} new alarms.`);
        } else log(`Problem: ${got.problem}`);
        nextRead = Date.now() + Math.min(Math.max(Number(config.settings?.poll_seconds) || 300, 60), 3600) * 1000;
      }
    } catch (e) {
      if (e instanceof AppError && e.status === 401) { log("This computer was removed from the app. Pair it again with a new code. Waiting 10 minutes."); config = null; await sleep(10 * 60_000); continue; }
      const message = String(e?.message ?? e).slice(0, 280);
      if (message !== problem) log(`Problem: ${message}`);
      problem = message; nextRead = Date.now() + 60_000;
    }
    if (Date.now() >= nextBeat) {
      try {
        const beat = await call(device, "POST", "/api/v1/connector/tank/heartbeat", { agent_version: VERSION, problem,
          status: { method: config?.method ?? null, state: config?.state ?? null, reads_today: readsToday, last_read_at: lastReadAt } });
        if (beat.read_now) { nextRead = 0; nextConfig = 0; }
        if (config && beat.state && beat.state !== config.state) nextConfig = 0;
        nextBeat = Date.now() + HEARTBEAT_MS;
      } catch (e) { if (!(e instanceof AppError)) log(`Cannot reach the app: ${String(e?.message ?? e).slice(0, 200)}`); nextBeat = Date.now() + 15_000; }
    }
    for (let waited = 0; waited < 5000 && !stopping && Date.now() < nextRead; waited += 1000) await sleep(1000);
  }
}

// --- Commands -----------------------------------------------------------------------------------------------------

async function pair(argv, dir) {
  const [server, code] = argv.filter((a, i) => !a.startsWith("--") && argv[i - 1] !== "--dir" && argv[i - 1] !== "--name");
  if (!server || !code) throw new Error("Usage: node bm-connector.mjs pair <app-address> <CODE>");
  const url = new URL(server);
  if (url.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(url.hostname)) throw new Error("The app address must start with https://");
  const n = argv.indexOf("--name");
  const name = (n >= 0 && argv[n + 1]) || os.hostname() || "Store computer";
  const res = await fetch(new URL("/api/v1/connector/pair", url), {
    method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(30_000),
    body: JSON.stringify({ code, device_name: name.slice(0, 80), agent_version: VERSION, platform: `${os.platform()} ${os.release()}`.slice(0, 60) })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message ?? `The app answered ${res.status}.`);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const kind = data.kind === "tank_gauge" ? "tank_gauge" : "register";
  await writeJson(path.join(dir, "device.json"), { server: url.origin, token: data.token, kind, device_id: data.device_id, connection_id: data.connection_id,
    location_name: data.location_name, system: data.system, paired_at: new Date().toISOString() });
  if (kind === "register") await writeJson(path.join(dir, "seen.json"), { files: {} });
  log(`Connected to ${data.location_name} (${kind === "tank_gauge" ? `tank gauge, ${data.system}` : data.system}). Start it with: node bm-connector.mjs run`);
}

async function loadDevice(dir) {
  const device = await readJson(path.join(dir, "device.json"), null);
  if (device === null || typeof device.token !== "string") throw new Error(`This computer is not connected yet (looked in ${dir}). Run: node bm-connector.mjs pair <app-address> <CODE>`);
  return device;
}

async function check(dir) {
  const device = await loadDevice(dir);
  if (device.kind === "tank_gauge") return checkTank(device);
  const config = await call(device, "GET", "/api/v1/connector/config");
  log(`Connected to ${config.location_name}: ${config.system} via ${config.collector}, connection is ${config.state}.`);
  if (!config.supported) { log("This register type cannot send sales yet. Nothing to check."); return; }
  const collector = await openCollector(config);
  try {
    const files = await collector.list();
    const seen = (await readJson(path.join(dir, "seen.json"), { files: {} })).files;
    const fresh = files.filter((f) => seen[f.key] !== f.fingerprint);
    log(`Reached the register (${collector.describe}). ${files.length} matching file(s), ${fresh.length} not sent yet.`);
    if (fresh[0]) { const b = await collector.read(fresh[0].key); log(`Read ${fresh[0].key} (${b.length} bytes) without problems.`); }
  } finally { await collector.close(); }
}

async function run(dir) {
  const device = await loadDevice(dir);
  if (device.kind === "tank_gauge") return runTank(device);
  const seenFile = path.join(dir, "seen.json");
  const seen = (await readJson(seenFile, { files: {} })).files ?? {};
  let config = null, nextConfig = 0, nextBeat = 0, problem = null, lastSentAt = null, sentToday = 0, sentDay = "", backoff = 0, stopping = false;
  const stop = () => { stopping = true; log("Stopping."); };
  process.on("SIGTERM", stop); process.on("SIGINT", stop);
  log(`bm-connector ${VERSION} for ${device.location_name}. Keeping progress in ${dir}.`);
  while (!stopping) {
    const now = Date.now();
    try {
      if (now >= nextConfig || config === null) {
        config = await call(device, "GET", "/api/v1/connector/config");
        nextConfig = now + CONFIG_MS;
      }
      if (config.state === "on" && config.supported) {
        const collector = await openCollector(config);
        try {
          const listed = await collector.list();
          const present = new Set(listed.map((f) => f.key));
          for (const key of Object.keys(seen)) if (!present.has(key)) Reflect.deleteProperty(seen, key);
          const fresh = listed.filter((f) => seen[f.key] !== f.fingerprint);
          let batch = [], bytes = 0;
          const flush = async () => {
            if (batch.length === 0) return true;
            const res = await call(device, "POST", "/api/v1/connector/documents", { documents: batch.map(({ key, content }) => ({ key, content })) });
            const accepted = new Set(res.accepted ?? []);
            for (const d of batch) if (accepted.has(d.key)) seen[d.key] = d.fingerprint;
            await writeJson(seenFile, { files: seen });
            const day = new Date().toISOString().slice(0, 10);
            if (day !== sentDay) { sentDay = day; sentToday = 0; }
            sentToday += accepted.size; lastSentAt = new Date().toISOString();
            if (res.added > 0) log(`Sent ${accepted.size} file(s), ${res.added} new sale(s).`);
            batch = []; bytes = 0;
            return res.state === "on";
          };
          for (const f of fresh) {
            if (stopping) break;
            if (f.size !== undefined && f.size > MAX_FILE_BYTES) { log(`Skipped ${f.key}: larger than 1 MB.`); seen[f.key] = f.fingerprint; continue; }
            const raw = await collector.read(f.key);
            if (raw.length > MAX_FILE_BYTES) { log(`Skipped ${f.key}: larger than 1 MB.`); seen[f.key] = f.fingerprint; continue; }
            const content = scrub(raw.toString("utf8"));
            if (batch.length >= BATCH_FILES || bytes + content.length > BATCH_BYTES) { if (!(await flush())) break; }
            batch.push({ key: f.key, fingerprint: f.fingerprint, content }); bytes += content.length;
          }
          await flush();
          await writeJson(seenFile, { files: seen });
        } finally { await collector.close(); }
      }
      if (problem !== null) log("Working again.");
      problem = null; backoff = 0;
    } catch (e) {
      if (e instanceof AppError && e.status === 401) {
        problem = null;
        log("This computer was removed from the app. Pair it again with a new code. Waiting 10 minutes.");
        config = null; await sleep(10 * 60_000); continue;
      }
      const message = String(e?.message ?? e).slice(0, 280);
      if (message !== problem) log(`Problem: ${message}`);
      problem = message; backoff = Math.min(backoff === 0 ? 15_000 : backoff * 2, 5 * 60_000);
    }
    if (Date.now() >= nextBeat) {
      try {
        const beat = await call(device, "POST", "/api/v1/connector/heartbeat", {
          agent_version: VERSION, problem,
          status: { collector: config?.collector ?? null, state: config?.state ?? null, files_seen: Object.keys(seen).length, sent_today: sentToday, last_sent_at: lastSentAt }
        });
        if (config && beat.state && beat.state !== config.state) nextConfig = 0;
        nextBeat = Date.now() + HEARTBEAT_MS;
      } catch (e) { if (!(e instanceof AppError)) log(`Cannot reach the app: ${String(e?.message ?? e).slice(0, 200)}`); nextBeat = Date.now() + 15_000; }
    }
    const wait = backoff > 0 ? backoff : Math.min(Math.max(Number(config?.settings?.poll_seconds) || 15, 5), 300) * 1000;
    for (let waited = 0; waited < wait && !stopping; waited += 1000) await sleep(1000);
  }
}

async function main(argv) {
  const command = argv[0];
  const dir = await stateDir(argv);
  if (command === "pair") return pair(argv.slice(1), dir);
  if (command === "check") return check(dir);
  if (command === "run") return run(dir);
  if (command === "status") {
    const d = await loadDevice(dir);
    if (d.kind === "tank_gauge") { log(`Connected to ${d.location_name} (tank gauge, ${d.system}) at ${d.server} since ${d.paired_at}. Version ${VERSION}.`); return; }
    const seen = (await readJson(path.join(dir, "seen.json"), { files: {} })).files ?? {};
    log(`Connected to ${d.location_name} (${d.system}) at ${d.server} since ${d.paired_at}. ${Object.keys(seen).length} file(s) sent and still on the register. Version ${VERSION}.`);
    return;
  }
  if (command === "unpair") { await fs.rm(path.join(dir, "device.json"), { force: true }); log("This computer no longer sends sales. Remove it in the app too."); return; }
  console.log(`bm-connector ${VERSION}\n  pair <app-address> <CODE>   connect this computer\n  check                        test the connection to the register\n  run                          keep sending new sales\n  status                       show the connection\n  unpair                       forget the connection\n  --dir <folder>               where to keep the key and progress`);
}

const direct = process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (direct) main(process.argv.slice(2)).catch((e) => { console.error(`Error: ${e?.message ?? e}`); process.exit(1); });

