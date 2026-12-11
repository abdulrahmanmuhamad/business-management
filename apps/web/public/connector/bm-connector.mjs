#!/usr/bin/env node
// bm-connector: sends a store register's sales to the Business Management app.
//
// Runs on a small computer at the store, on the same network as the register. It only READS the register's files
// (over FTP or from a shared folder); it never deletes or changes anything on the register. Card numbers and customer
// details are removed from each file before it leaves the store; the app removes them again and keeps only the sale.
//
//   node bm-connector.mjs pair <app-address> <CODE>   connect this computer (code from Settings -> Register connection)
//   node bm-connector.mjs check                        test the connection to the register without sending anything
//   node bm-connector.mjs run                          keep sending new sales (the installer runs this as a service)
//   node bm-connector.mjs status                       show what this computer is connected to
//   node bm-connector.mjs unpair                       forget the connection on this computer
//   Option: --dir <folder>  where this computer keeps its key and progress (or BM_CONNECTOR_DIR).
//
// No dependencies: Node.js 18 or newer only. Source of truth: apps/web/public/connector/bm-connector.mjs.

import { constants as FS, promises as fs } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import { pathToFileURL } from "node:url";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

export const VERSION = "1.1.0";
const MAX_FILE_BYTES = 1_000_000, BATCH_FILES = 25, BATCH_BYTES = 2_000_000, HEARTBEAT_MS = 60_000, CONFIG_MS = 5 * 60_000;

// --- Small helpers ------------------------------------------------------------------------------------------------

const log = (...parts) => console.log(new Date().toISOString(), ...parts);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** "*.xml" style pattern, case-insensitive; * any run of characters, ? one character. */
export function matches(pattern, name) {
  const re = new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`, "i");
  return re.test(name);
}

// Only the implemented journal vocabulary can leave the store. Unknown fields fail closed instead of being
// silently copied (or silently discarded as if the file were complete). Attribute values and mixed text are never copied.
const XML_NAMES = new Set(`NAXML-POSJournal TransmissionHeader StoreLocationID VendorName VendorModelVersion JournalReport JournalHeader ReportSequenceNumber BeginDate EndDate BusinessDate SaleEvent RefundEvent VoidEvent NoSaleEvent FinancialEvent EventSequenceID TransactionID CashierID RegisterID ReceiptDate ReceiptTime EventStartDate EventStartTime EventEndDate EventEndTime TransactionDetailGroup TransactionLine ItemLine FuelLine FuelPrepayLine MerchandiseCodeLine ItemCode POSCodeFormat POSCode Description MerchandiseCode FuelGradeID FuelPositionID ActualSalesPrice SalesQuantity SalesAmount TransactionTax TaxLevelID TaxCollectedAmount TenderInfo Tender TenderCode TenderSubCode TenderAmount ChangeFlag TransactionSummary TransactionTotalGrossAmount TransactionTotalNetAmount TransactionTotalTaxNetAmount TransactionTotalGrandAmount FinancialEventDetail PayInDetail PayOutDetail SafeDropDetail Amount FinancialEventAmount Authorization`.toLowerCase().split(" "));
const XML_LEAVES = new Set(`StoreLocationID VendorName VendorModelVersion ReportSequenceNumber BeginDate EndDate BusinessDate EventSequenceID TransactionID CashierID RegisterID ReceiptDate ReceiptTime EventStartDate EventStartTime EventEndDate EventEndTime POSCode Description MerchandiseCode FuelGradeID FuelPositionID ActualSalesPrice SalesQuantity SalesAmount TaxLevelID TaxCollectedAmount TenderCode TenderSubCode TenderAmount ChangeFlag TransactionTotalGrossAmount TransactionTotalNetAmount TransactionTotalTaxNetAmount TransactionTotalGrandAmount Amount FinancialEventAmount`.toLowerCase().split(" "));
const PRIVATE_XML_NAMES = new Set(`AccountNumber CardNumber PrimaryAccountNumber PAN Track1Data Track2Data TrackData CardHolderName ExpirationDate ExpiryDate CustomerName CustomerID LoyaltyID LoyaltyAccountNumber LoyaltyIdentifier EmailAddress Email PhoneNumber DriverLicenseNumber AuthorizationCode HostAuthorizationNumber ApprovalCode`.toLowerCase().split(" "));
const xmlEscape = (value) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
function xmlDecode(value) {
  if (/&(?!(?:amp|lt|gt|quot|apos|#\d{1,7}|#x[0-9a-fA-F]{1,6});)/u.test(value)) throw new Error("Unsupported XML entity.");
  return value.replace(/&(#x[0-9a-fA-F]{1,6}|#\d{1,7}|amp|lt|gt|quot|apos);/g, (_, entity) => {
    const named = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
    if (Object.hasOwn(named, entity)) return named[entity];
    const code = Number.parseInt(entity.slice(entity.startsWith("#x") ? 2 : 1), entity.startsWith("#x") ? 16 : 10);
    if (code < 0x20 && ![9, 10, 13].includes(code) || code > 0x10ffff || code >= 0xd800 && code <= 0xdfff) throw new Error("Invalid XML character.");
    return String.fromCodePoint(code);
  });
}
/** Structural allowlist, no source comments, unknown extensions, private fields or source attributes in output. */
export function scrub(content) {
  if (typeof content !== "string" || Buffer.byteLength(content) > MAX_FILE_BYTES) throw new Error("Journal exceeds the supported file bound.");
  let index = content.charCodeAt(0) === 0xfeff ? 1 : 0, root = null, count = 0;
  const stack = [];
  while (index < content.length) {
    if (content.startsWith("<!--", index)) { const end = content.indexOf("-->", index + 4); if (end < 0) throw new Error("Incomplete XML comment."); index = end + 3; continue; }
    if (content.startsWith("<?", index)) { const end = content.indexOf("?>", index + 2); if (end < 0) throw new Error("Incomplete XML declaration."); index = end + 2; continue; }
    if (content.startsWith("<![CDATA[", index)) { const end = content.indexOf("]]>", index + 9); if (end < 0 || !stack.length) throw new Error("Invalid XML CDATA."); stack.at(-1).text += content.slice(index + 9, end); index = end + 3; continue; }
    if (content[index] !== "<") {
      const end = content.indexOf("<", index), next = end < 0 ? content.length : end;
      const text = xmlDecode(content.slice(index, next));
      if (stack.length) stack.at(-1).text += text; else if (text.trim()) throw new Error("Text outside XML root.");
      index = next; continue;
    }
    if (content.startsWith("<!", index)) throw new Error("XML declarations are not supported.");
    // The complete token must match, so '>' inside quoted attributes cannot escape validation.
    const match = /^<(\/?)([A-Za-z_][\w.:-]*)(\s+(?:[^<>"']|"[^"]*"|'[^']*')*?)?(\/?)>/u.exec(content.slice(index));
    if (!match) throw new Error("Malformed XML tag.");
    const [, closing, qualified, rawAttrs = "", selfClosing] = match;
    const name = qualified.slice(qualified.lastIndexOf(":") + 1), lower = name.toLowerCase();
    if (closing) {
      if (rawAttrs.trim() || selfClosing || stack.pop()?.qualified !== qualified) throw new Error("XML tags do not match.");
    } else {
      if (++count > 100000 || stack.length >= 64) throw new Error("Journal structure exceeds its bound.");
      if (!XML_NAMES.has(lower) && !PRIVATE_XML_NAMES.has(lower)) throw new Error("Unsupported journal field; source review required.");
      const attrs = {}, pattern = /\s+([A-Za-z_][\w.:-]*)\s*=\s*("[^"]*"|'[^']*')/gy;
      let position = 0;
      while (position < rawAttrs.length) {
        if (!rawAttrs.slice(position).trim()) break;
        pattern.lastIndex = position; const attr = pattern.exec(rawAttrs);
        if (!attr || Object.hasOwn(attrs, attr[1])) throw new Error("Malformed or duplicate XML attribute.");
        attrs[attr[1]] = xmlDecode(attr[2].slice(1, -1)); position = pattern.lastIndex;
      }
      const node = { name, lower, qualified, attrs, text: "", children: [] };
      if (stack.length) stack.at(-1).children.push(node); else { if (root) throw new Error("Multiple XML roots."); root = node; }
      if (!selfClosing) stack.push(node);
    }
    index += match[0].length;
  }
  if (stack.length || root?.lower !== "naxml-posjournal") throw new Error("An intact POS journal is required.");
  function emit(node, privateParent = false) {
    const privateField = privateParent || node.lower === "authorization" || PRIVATE_XML_NAMES.has(node.lower);
    if (privateField) return node.children.length ? `<${node.name}>${node.children.map((child) => `<${child.name}/>`).join("")}</${node.name}>` : `<${node.name}/>`;
    const values = [];
    if (node.lower === "transactionline" && node.attrs.status !== undefined) {
      if (!/^(normal|cancel)$/i.test(node.attrs.status)) throw new Error("Unsupported journal line status.");
      values.push(` status="${node.attrs.status.toLowerCase()}"`);
    }
    if (node.lower.startsWith("transactiontotal") && node.attrs.direction !== undefined) {
      if (!/^(collected|refunded|issued)$/i.test(node.attrs.direction)) throw new Error("Unsupported amount direction.");
      values.push(` direction="${node.attrs.direction.toLowerCase()}"`);
    }
    const children = node.children.map((child) => emit(child)).join("");
    if (node.text.trim() && !XML_LEAVES.has(node.lower)) throw new Error("Unexpected journal text.");
    if (XML_LEAVES.has(node.lower) && node.children.length) throw new Error("Unexpected nested journal field.");
    const text = XML_LEAVES.has(node.lower) ? xmlEscape(node.text.trim()) : "";
    return children || text ? `<${node.name}${values.join("")}>${text}${children}</${node.name}>` : `<${node.name}${values.join("")}/>`;
  }
  return emit(root);
}

// --- Where this computer keeps its key and progress -----------------------------------------------------------------

async function writable(dir) { try { await fs.mkdir(dir, { recursive: true }); await fs.access(dir, FS.W_OK); return true; } catch { return false; } }
async function stateDir(argv) {
  const i = argv.indexOf("--dir");
  if (i >= 0 && argv[i + 1]) return argv[i + 1];
  if (process.env.BM_CONNECTOR_DIR) return process.env.BM_CONNECTOR_DIR;
  if (process.platform === "win32") return path.join(process.env.ProgramData || os.homedir(), "bm-connector");
  return (await writable("/var/lib/bm-connector")) ? "/var/lib/bm-connector" : path.join(os.homedir(), ".bm-connector");
}
async function readJson(file, fallback) {
  try { return JSON.parse(await fs.readFile(file, "utf8")); }
  catch (error) { if (error.code === "ENOENT") return fallback; throw new Error("Local connector state is unreadable; preserve it for recovery."); }
}
async function syncDirectory(dir) {
  // Windows cannot open directories for fsync. Atomic replace and flushed files still apply there;
  // host/power-loss durability needs the platform commissioning test and is never inferred from Unix tests.
  if (process.platform === "win32") return;
  const handle = await fs.open(dir, "r");
  try { await handle.sync(); } finally { await handle.close(); }
}
export async function durableWrite(file, value, mode = 0o600) {
  const tmp = `${file}.${randomBytes(12).toString("hex")}.tmp`;
  const handle = await fs.open(tmp, "wx", mode);
  try { await handle.writeFile(value); await handle.sync(); } finally { await handle.close(); }
  try { await fs.rename(tmp, file); await syncDirectory(path.dirname(file)); }
  finally { await fs.rm(tmp, { force: true }); }
}
async function writeJson(file, value, mode = 0o600) { await durableWrite(file, JSON.stringify(value, null, 2), mode); }

const spoolError = (message, code = "SPOOL_RECOVERY_REQUIRED") => Object.assign(new Error(`Connector spool: ${message}; retained files require review.`), { code });
/** Device-scoped authenticated encrypted spool. One connector service owns one directory. */
export class DurableSpool {
  static async open(dir, device, limits = {}) {
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const directoryStat = await fs.lstat(dir);
    if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) throw spoolError("directory must not be a symbolic link");
    const names = await fs.readdir(dir);
    let key;
    try { const st = await fs.lstat(path.join(dir, "key")); if (!st.isFile() || st.isSymbolicLink() || st.size !== 32) throw spoolError("key must be a regular 32-byte file"); key = await fs.readFile(path.join(dir, "key")); }
    catch (error) {
      if (error.code !== "ENOENT") throw error;
      if (names.length) throw spoolError("encryption key is missing");
      key = randomBytes(32);
      const handle = await fs.open(path.join(dir, "key"), "wx", 0o600);
      try { await handle.writeFile(key); await handle.sync(); } finally { await handle.close(); }
      await syncDirectory(dir);
    }
    if (key.length !== 32) throw spoolError("encryption key is invalid");
    const binding = createHash("sha256").update(JSON.stringify([device.server, device.device_id, device.connection_id])).digest("hex");
    const spool = new DurableSpool(dir, key, binding, limits);
    await spool.entries(); // Detect tampering, interrupted writes and unrelated device state before accepting new work.
    return spool;
  }
  constructor(dir, key, binding, limits) {
    this.dir = dir; this.key = key; this.binding = binding;
    this.maxFiles = limits.maxFiles ?? 10000; this.maxBytes = limits.maxBytes ?? 64 * 1024 * 1024;
    this.reserveBytes = limits.reserveBytes ?? 16 * 1024 * 1024;
    if (![this.maxFiles, this.maxBytes, this.reserveBytes].every(Number.isSafeInteger) || this.maxFiles < 1 || this.maxBytes < 1 || this.reserveBytes < 0) throw spoolError("limits are invalid");
  }
  seal(value) {
    const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", this.key, iv);
    cipher.setAAD(Buffer.from(this.binding));
    const body = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
    return Buffer.concat([Buffer.from("BMS1"), iv, cipher.getAuthTag(), body]);
  }
  unseal(raw) {
    try {
      if (raw.length < 33 || raw.subarray(0, 4).toString() !== "BMS1") throw new Error();
      const decipher = createDecipheriv("aes-256-gcm", this.key, raw.subarray(4, 16));
      decipher.setAAD(Buffer.from(this.binding)); decipher.setAuthTag(raw.subarray(16, 32));
      return JSON.parse(Buffer.concat([decipher.update(raw.subarray(32)), decipher.final()]).toString("utf8"));
    } catch { throw spoolError("encrypted record is corrupt or belongs to another device"); }
  }
  id(document) { return createHash("sha256").update(JSON.stringify([document.key, document.fingerprint, document.content])).digest("hex"); }
  async entries() {
    const entries = []; let bytes = 0;
    for (const name of (await fs.readdir(this.dir)).sort()) {
      if (name === "key" || name === "config.sealed") continue;
      if (!/^[a-f0-9]{64}\.sealed$/u.test(name)) throw spoolError("unexpected or incomplete record");
      const file = path.join(this.dir, name), st = await fs.lstat(file);
      if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_FILE_BYTES + 4096) throw spoolError("record is not a bounded regular file");
      const document = this.unseal(await fs.readFile(file));
      if (!document || typeof document.key !== "string" || !document.key || document.key.length > 300 || /[\u0000-\u001f\u007f]/u.test(document.key) || typeof document.fingerprint !== "string" || !Number.isSafeInteger(document.sequence) || document.sequence < 1 || typeof document.captured_at !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(document.captured_at) || typeof document.content !== "string" || Buffer.byteLength(document.content) > MAX_FILE_BYTES || this.id(document) !== name.slice(0, -7)) throw spoolError("record identity is invalid");
      entries.push({ id: name.slice(0, -7), ...document }); bytes += st.size;
    }
    if (entries.length > this.maxFiles || bytes > this.maxBytes) throw spoolError("stored records exceed the configured bound");
    this.bytes = bytes;
    if (new Set(entries.map((entry) => entry.sequence)).size !== entries.length) throw spoolError("capture order is ambiguous");
    return entries.sort((a, b) => a.sequence - b.sequence);
  }
  async put(document) {
    if (!document || typeof document.key !== "string" || !document.key || document.key.length > 300 || /[\u0000-\u001f\u007f]/u.test(document.key) || typeof document.fingerprint !== "string" || document.fingerprint.length > 300 || typeof document.content !== "string" || typeof document.captured_at !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(document.captured_at)) throw spoolError("capture identity is invalid");
    const entries = await this.entries(), id = this.id(document);
    if (entries.some((entry) => entry.id === id)) return id;
    const sequence = entries.reduce((max, entry) => Math.max(max, entry.sequence), 0) + 1;
    if (!Number.isSafeInteger(sequence)) throw spoolError("capture sequence exhausted");
    const sealed = this.seal({ key: document.key, fingerprint: document.fingerprint, content: document.content, captured_at: document.captured_at, sequence });
    if (Buffer.byteLength(document.content) > MAX_FILE_BYTES || sealed.length > MAX_FILE_BYTES + 4096) throw spoolError("file exceeds the supported bound");
    let bytes = 0;
    for (const entry of entries) bytes += (await fs.stat(path.join(this.dir, `${entry.id}.sealed`))).size;
    const disk = await fs.statfs(this.dir);
    if (entries.length >= this.maxFiles || bytes + sealed.length > this.maxBytes || disk.bavail * disk.bsize < this.reserveBytes + sealed.length) throw spoolError("capacity reached; capture paused without advancing source progress", "SPOOL_CAPACITY");
    await durableWrite(path.join(this.dir, `${id}.sealed`), sealed);
    return id;
  }
  async acknowledge(ids) {
    for (const id of ids) {
      if (!/^[a-f0-9]{64}$/u.test(id)) throw spoolError("acknowledgement identity is invalid");
      await fs.rm(path.join(this.dir, `${id}.sealed`), { force: true });
    }
    await syncDirectory(this.dir);
  }
  async saveConfig(config) { await durableWrite(path.join(this.dir, "config.sealed"), this.seal(config)); }
  async loadConfig() {
    try { const file = path.join(this.dir, "config.sealed"), st = await fs.lstat(file); if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_FILE_BYTES) throw spoolError("cached configuration is not bounded regular data"); return this.unseal(await fs.readFile(file)); }
    catch (error) { if (error.code === "ENOENT") return null; throw error; }
  }
}

/** Enforce trust and expected source name on both FTPS channels. No trust-disable option exists. */
export function sourceTlsOptions(options, socket) {
  const expected = options.tlsServername || options.host;
  return { socket, rejectUnauthorized: true, minVersion: "TLSv1.2", ...(net.isIP(expected) ? {} : { servername: expected }),
    ...(options.ca ? { ca: options.ca } : {}), checkServerIdentity: (_name, certificate) => tls.checkServerIdentity(expected, certificate) };
}

// --- Talking to the app -------------------------------------------------------------------------------------------

class AppError extends Error { constructor(status, code, message) { super(message); this.status = status; this.code = code; } }
async function call(device, method, route, body) {
  const res = await fetch(new URL(route, device.server), {
    method, redirect: "error", signal: AbortSignal.timeout(30_000),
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
      const shown = command.split(" ")[0];
      throw Object.assign(new Error(`The register refused ${shown}: ${r.code}`), { ftpCode: r.code });
    }
    return r;
  }
  async connect() {
    const { host, port, secure } = this.o;
    const socket = net.connect({ host, port, timeout: 20_000 });
    this.socket = socket;
    try {
    await new Promise((resolve, reject) => { socket.once("connect", resolve); socket.once("error", reject); socket.once("timeout", () => reject(new Error(`No answer from ${host}:${port}.`))); });
    socket.setTimeout(0);
    this.attach(socket);
    const hello = await this.reply();
    if (hello.code !== 220) throw new Error(`Unexpected greeting from the register: ${hello.code}`);
    if (secure === "explicit_tls") {
      await this.send("AUTH TLS", [2]);
      socket.removeAllListeners("data");
      // A private register CA must be explicitly installed; encryption alone does not authenticate the source.
      const secured = tls.connect(sourceTlsOptions(this.o, socket));
      this.socket = secured;
      secured.setTimeout(20000, () => secured.destroy(new Error("Source TLS handshake timed out.")));
      await new Promise((resolve, reject) => { secured.once("secureConnect", resolve); secured.once("error", reject); });
      secured.setTimeout(0);
      this.buffer = ""; this.attach(secured);
      await this.send("PBSZ 0", [2]); await this.send("PROT P", [2]);
    }
    const user = await this.send(`USER ${this.o.username}`, [2, 3]);
    if (user.code === 331) await this.send(`PASS ${this.o.password}`, [2]);
    await this.send("TYPE I", [2]);
    if (this.o.folder) await this.send(`CWD ${this.o.folder}`, [2]);
    } catch (error) { this.socket?.destroy(); socket.destroy(); throw error; }
  }
  async data(command) {
    const r = await this.send("PASV", [2]);
    const m = /(\d+),(\d+),(\d+),(\d+),(\d+),(\d+)/.exec(r.text);
    if (m === null) throw new Error("The register gave no data port.");
    const port = Number(m[5]) * 256 + Number(m[6]);
    // Always use the register's own address (the one in the reply can be wrong behind NAT).
    let socket = net.connect({ host: this.o.host, port, timeout: 20_000 });
    try { await new Promise((resolve, reject) => { socket.once("connect", resolve); socket.once("error", reject); socket.once("timeout", () => reject(new Error("Data connection timed out."))); }); }
    catch (error) { socket.destroy(); throw error; }
    let secureReady = Promise.resolve();
    if (this.o.secure === "explicit_tls") {
      socket = tls.connect({ ...sourceTlsOptions(this.o, socket), session: this.socket.getSession?.() });
      secureReady = new Promise((resolve, reject) => { socket.once("secureConnect", resolve); socket.once("error", reject); });
      secureReady.catch(() => {}); // Transfer command can precede the server's TLS handshake; retain failure until awaited.
    }
    socket.setTimeout(20000, () => socket.destroy(new Error("Source data transfer timed out.")));
    const chunks = []; let size = 0, tooBig = false;
    const done = new Promise((resolve, reject) => {
      socket.on("data", (c) => { size += c.length; if (size > MAX_FILE_BYTES * 20) { tooBig = true; socket.destroy(); } else chunks.push(c); });
      socket.on("end", resolve); socket.on("close", resolve); socket.on("error", reject);
    });
    done.catch(() => {});
    try {
    const start = await this.send(command);
    if (![1, 2].includes(Math.floor(start.code / 100))) { socket.destroy(); throw Object.assign(new Error(`The register refused ${command.split(" ")[0]}: ${start.code}`), { ftpCode: start.code }); }
    await secureReady;
    await done;
    if (Math.floor(start.code / 100) === 1) { const completed = await this.reply(); if (Math.floor(completed.code / 100) !== 2) throw new Error("Source transfer did not complete successfully."); }
    if (tooBig) throw new Error("A listing or file was too large.");
    return Buffer.concat(chunks);
    } catch (error) { socket.destroy(); throw error; }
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
  async read(name) { if (typeof name !== "string" || !name || name.length > 300 || /[\u0000-\u001f\u007f/\\]/u.test(name) || name === "." || name === "..") throw new Error("Invalid source filename."); return this.data(`RETR ${name}`); }
  async close() { try { await this.send("QUIT"); } catch { /* already closed */ } this.socket?.destroy(); }
}

// --- Collectors: how this computer reaches the register's files ----------------------------------------------------

/** Each collector lists a key and optional metadata fingerprint used only to detect changes during capture. Metadata is never an authoritative content version. */
async function openCollector(config, localTrust = {}) {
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
      async read(key) {
        if (typeof key !== "string" || !key || path.basename(key) !== key || /[\u0000-\u001f\u007f]/u.test(key)) throw new Error("Invalid source filename.");
        const handle = await fs.open(path.join(dir, key), FS.O_RDONLY | (FS.O_NOFOLLOW ?? 0));
        try { const st = await handle.stat(); if (!st.isFile() || st.size > MAX_FILE_BYTES) throw new Error("Source file is not a bounded regular file."); return await handle.readFile(); }
        finally { await handle.close(); }
      },
      close: async () => {}
    };
  }
  if (config.collector === "ftp") {
    const ftp = new Ftp({ ...localTrust, host: String(s.host), port: Number(s.port || 21), secure: String(s.secure || "none"), username: String(s.username), password: String(s.password ?? ""), folder: String(s.folder || "") });
    await ftp.connect();
    return {
      describe: `ftp ${s.host}:${s.port || 21}${s.folder ? ` /${s.folder}` : ""}`,
      async list() {
        return (await ftp.list()).filter((f) => matches(pattern, f.name))
          .map((f) => ({ key: f.name, fingerprint: f.modified === undefined ? null : `${f.size ?? ""}:${f.modified}`, size: f.size }));
      },
      read: (key) => ftp.read(key),
      close: () => ftp.close()
    };
  }
  throw new Error(`This computer does not know how to collect "${config.collector}". Update the connector.`);
}

// --- Commands -----------------------------------------------------------------------------------------------------

/** Refuse to consume another pairing code while an old device or unacknowledged capture needs recovery. */
export async function preparePairDirectory(dir) {
  const existing = await readJson(path.join(dir, "device.json"), null);
  if (existing !== null) throw new Error("This directory is already paired; stop and unpair it before replacing its identity.");
  try {
    const spoolDir = path.join(dir, "spool"), names = await fs.readdir(spoolDir);
    if (names.some((name) => !["key", "config.sealed"].includes(name))) throw new Error("Pending encrypted capture must be recovered under its original device before pairing.");
    // Preserve the obsolete key/configuration rather than deleting or reinterpreting it under a new identity.
    await fs.rename(spoolDir, path.join(dir, `spool-retained-${randomBytes(12).toString("hex")}`));
    await syncDirectory(dir);
  } catch (error) { if (error.code !== "ENOENT") throw error; }
}

async function pair(argv, dir) {
  await preparePairDirectory(dir);
  const [server, code] = argv.filter((a, i) => !a.startsWith("--") && argv[i - 1] !== "--dir" && argv[i - 1] !== "--name");
  if (!server || !code) throw new Error("Usage: node bm-connector.mjs pair <app-address> <CODE>");
  const url = new URL(server);
  if (url.username || url.password || url.search || url.hash || !(url.protocol === "https:" || url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname))) throw new Error("The app address must start with https://");
  const n = argv.indexOf("--name");
  const name = (n >= 0 && argv[n + 1]) || os.hostname() || "Store computer";
  const res = await fetch(new URL("/api/v1/connector/pair", url), {
    method: "POST", redirect: "error", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(30_000),
    body: JSON.stringify({ code, device_name: name.slice(0, 80), agent_version: VERSION, platform: `${os.platform()} ${os.release()}`.slice(0, 60) })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message ?? `The app answered ${res.status}.`);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await writeJson(path.join(dir, "device.json"), { server: url.origin, token: data.token, device_id: data.device_id, connection_id: data.connection_id,
    location_name: data.location_name, system: data.system, paired_at: new Date().toISOString() });
  await writeJson(path.join(dir, "seen.json"), { files: {} });
  log(`Connected to ${data.location_name} (${data.system}). Start it with: node bm-connector.mjs run`);
}

async function loadDevice(dir) {
  const device = await readJson(path.join(dir, "device.json"), null);
  if (device === null || typeof device.token !== "string") throw new Error(`This computer is not connected yet (looked in ${dir}). Run: node bm-connector.mjs pair <app-address> <CODE>`);
  return device;
}

async function check(dir) {
  const device = await loadDevice(dir);
  const config = await call(device, "GET", "/api/v1/connector/config");
  log(`Connected to ${config.location_name}: ${config.system} via ${config.collector}, connection is ${config.state}.`);
  if (!config.supported) { log("This register type cannot send sales yet. Nothing to check."); return; }
  const collector = await openCollector(config, await localTrust(dir));
  try {
    const files = await collector.list();
    const seen = (await readJson(path.join(dir, "seen.json"), { files: {} })).files;
    log(`Reached the register (${collector.describe}). ${files.length} matching file(s); metadata alone does not establish delivery or completeness.`);
    if (files[0]) {
      const content = scrub((await collector.read(files[0].key)).toString("utf8"));
      const fingerprint = `content:${createHash("sha256").update(content).digest("hex")}`;
      log(seen[files[0].key] === fingerprint ? "The checked sample matches its last acknowledged content." : "The checked sample has no matching acknowledged content.");
    }
  } finally { await collector.close(); }
}

/** Capture before attempting a cloud request. No accepted checkpoint advances here. */
export async function captureAvailable(spool, collector, seen, shouldStop = () => false) {
  const pending = await spool.entries();
  const known = new Set(pending.map((entry) => JSON.stringify([entry.key, entry.fingerprint])));
  for (const file of await collector.list()) {
    if (shouldStop()) break;
    // A filename/size/mtime is not a source version. Reread even acknowledged names to detect same-metadata corrections.
    if (file.size !== undefined && file.size > MAX_FILE_BYTES) throw Object.assign(new Error("Source file exceeds 1 MB; source progress was not advanced."), { code: "SOURCE_FILE_TOO_LARGE" });
    const raw = await collector.read(file.key);
    if (raw.length > MAX_FILE_BYTES) throw Object.assign(new Error("Source file exceeds 1 MB; source progress was not advanced."), { code: "SOURCE_FILE_TOO_LARGE" });
    const current = (await collector.list()).find((entry) => entry.key === file.key);
    if (!current || current.fingerprint !== file.fingerprint || file.size !== undefined && file.size !== raw.length) throw Object.assign(new Error("Source file changed during capture; retry required."), { code: "SOURCE_CHANGED_DURING_CAPTURE" });
    const content = scrub(raw.toString("utf8"));
    const fingerprint = `content:${createHash("sha256").update(content).digest("hex")}`;
    if (seen[file.key] === fingerprint || known.has(JSON.stringify([file.key, fingerprint]))) continue;
    await spool.put({ key: file.key, fingerprint, content, captured_at: new Date().toISOString() });
  }
}

/** Replay original stored bytes and identities; acknowledgement is persisted BEFORE deleting encrypted records. */
export async function drainSpool(spool, seenFile, seen, send, shouldStop = () => false) {
  let sent = 0;
  while (!shouldStop()) {
    const pending = await spool.entries();
    if (!pending.length) break;
    const batch = [], keys = new Set(); let bytes = 0;
    // One version per source key per request; a correction follows its earlier durable version.
    for (const entry of pending) {
      if (keys.has(entry.key)) continue;
      const size = Buffer.byteLength(entry.content);
      if (batch.length >= BATCH_FILES || bytes + size > BATCH_BYTES) break;
      batch.push(entry); keys.add(entry.key); bytes += size;
    }
    const result = await send({ documents: batch.map(({ key, content }) => ({ key, content })) });
    if (!result || !Array.isArray(result.accepted) || result.accepted.some((key) => typeof key !== "string" || !keys.has(key))) throw new Error("The app returned an invalid document acknowledgement.");
    const accepted = new Set(result.accepted), acknowledged = batch.filter((entry) => accepted.has(entry.key));
    for (const entry of acknowledged) seen[entry.key] = entry.fingerprint;
    await writeJson(seenFile, { files: seen });
    await spool.acknowledge(acknowledged.map((entry) => entry.id));
    sent += acknowledged.length;
    if (result.state !== "on" || !acknowledged.length) break;
  }
  return sent;
}

async function localTrust(dir) {
  let ca;
  const file = path.join(dir, "source-ca.pem");
  try { const st = await fs.lstat(file); if (!st.isFile() || st.isSymbolicLink() || st.size > 100000) throw new Error("Source CA must be a bounded regular PEM file."); ca = await fs.readFile(file, "utf8"); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  // Optional local expected DNS name when connecting by an approved register IP. This is not an insecure trust bypass.
  const trust = await readJson(path.join(dir, "source-trust.json"), {});
  if (trust.servername !== undefined && (typeof trust.servername !== "string" || !/^[A-Za-z0-9.-]{1,253}$/u.test(trust.servername))) throw new Error("Source TLS server name is invalid.");
  return { ...(ca ? { ca } : {}), ...(trust.servername ? { tlsServername: trust.servername } : {}) };
}

/** Kernel-held local service lock; crash release does not require stealing an age-based file lease. */
export async function acquireRunLock(dir) {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const name = createHash("sha256").update(await fs.realpath(dir)).digest("hex");
  // A deterministic exclusive loopback bind is released by the kernel after a crash, on Windows and Linux.
  // Hash collisions or an unrelated listener fail safely; no existing listener/process is displaced.
  const port = 20000 + Number.parseInt(name.slice(0, 8), 16) % 40000;
  const server = net.createServer((socket) => socket.destroy());
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen({ host: "127.0.0.1", port, exclusive: true }, resolve); });
  return () => new Promise((resolve) => server.close(resolve));
}

export async function run(dir) {
  const release = await acquireRunLock(dir);
  try { return await runOwned(dir); } finally { await release(); }
}

async function runOwned(dir) {
  const device = await loadDevice(dir);
  const seenFile = path.join(dir, "seen.json");
  const seen = (await readJson(seenFile, { files: {} })).files ?? {};
  const spool = await DurableSpool.open(path.join(dir, "spool"), device);
  const trust = await localTrust(dir);
  let config = await spool.loadConfig(), nextConfig = 0, nextBeat = 0, problem = null, lastSentAt = null, sentToday = 0, sentDay = "", backoff = 0, stopping = false;
  const stop = () => { stopping = true; log("Stopping."); };
  process.on("SIGTERM", stop); process.on("SIGINT", stop);
  log(`bm-connector ${VERSION} for ${device.location_name}. Keeping encrypted progress in ${dir}.`);
  try {
    while (!stopping) {
      const now = Date.now();
      let configFailure = null;
      try {
        if (now >= nextConfig || config === null) {
          try {
            config = await call(device, "GET", "/api/v1/connector/config");
            await spool.saveConfig(config);
            nextConfig = now + CONFIG_MS;
          } catch (error) {
            if (error instanceof AppError && error.status === 401) throw error;
            configFailure = error;
          }
        }
        // The last explicitly authorized config permits bounded encrypted capture during network loss.
        // It does not authorize cloud posting: the server still verifies the revocable device on EVERY request.
        if (config?.state === "on" && config.supported) {
          let captureFailure = null;
          try {
            const collector = await openCollector(config, trust);
            try { await captureAvailable(spool, collector, seen, () => stopping); }
            finally { await collector.close(); }
          } catch (error) { captureFailure = error; }
          // Source loss does not block replay of already captured files.
          const sent = await drainSpool(spool, seenFile, seen,
            (body) => call(device, "POST", "/api/v1/connector/documents", body), () => stopping);
          if (sent > 0) {
            const day = new Date().toISOString().slice(0, 10);
            if (day !== sentDay) { sentDay = day; sentToday = 0; }
            sentToday += sent; lastSentAt = new Date().toISOString(); log(`Acknowledged ${sent} captured file(s).`);
          }
          if (captureFailure) throw captureFailure;
        }
        if (configFailure) throw configFailure;
        if (problem !== null) log("Working again.");
        problem = null; backoff = 0;
      } catch (error) {
        if (error instanceof AppError && error.status === 401) {
          config = null;
          await spool.saveConfig(null);
          problem = "Device authorization revoked; retained capture is fenced until authorized recovery.";
          nextConfig = Date.now() + CONFIG_MS;
        } else {
          const known = { SPOOL_CAPACITY: "Encrypted spool capacity limit reached; capture paused without advancing progress.", SPOOL_RECOVERY_REQUIRED: "Encrypted capture is damaged or mismatched; retained records require recovery.", SOURCE_FILE_TOO_LARGE: "A source file exceeds the supported size; capture progress did not advance.", SOURCE_CHANGED_DURING_CAPTURE: "A source file changed during reading; retry is required." };
          problem = known[error.code] ?? "Capture or delivery failed; retained spool and source progress need review.";
        }
        // Never log raw provider errors: FTP server messages may contain private source data or credentials.
        log(problem);
        backoff = Math.min(backoff === 0 ? 15000 : backoff * 2, 5 * 60000);
      }
      if (Date.now() >= nextBeat) {
        try {
          const pending = await spool.entries();
          const beat = await call(device, "POST", "/api/v1/connector/heartbeat", {
            agent_version: VERSION, problem,
            status: { collector: config?.collector ?? null, state: config?.state ?? null, files_seen: Object.keys(seen).length, sent_today: sentToday, last_sent_at: lastSentAt,
              captured_pending: pending.length, oldest_capture_at: pending[0]?.captured_at ?? null, spool_bytes: spool.bytes, spool_max_bytes: spool.maxBytes, spool_capacity_warning: pending.length >= spool.maxFiles * 0.8 || spool.bytes >= spool.maxBytes * 0.8 }
          });
          if (config && beat.state && beat.state !== config.state) { config = { ...config, state: beat.state }; await spool.saveConfig(config); nextConfig = 0; }
          nextBeat = Date.now() + HEARTBEAT_MS;
        } catch (error) {
          if (error instanceof AppError && error.status === 401) {
            config = null; await spool.saveConfig(null); nextConfig = 0;
            problem = "Device authorization revoked; retained capture is fenced until authorized recovery.";
          }
          nextBeat = Date.now() + 15000;
        }
      }
      const wait = backoff > 0 ? backoff : Math.min(Math.max(Number(config?.settings?.poll_seconds) || 15, 5), 300) * 1000;
      for (let waited = 0; waited < wait && !stopping; waited += 1000) await sleep(1000);
    }
  } finally { process.off("SIGTERM", stop); process.off("SIGINT", stop); }
}

async function main(argv) {
  const command = argv[0];
  const dir = await stateDir(argv);
  if (command === "pair") { const release = await acquireRunLock(dir); try { return await pair(argv.slice(1), dir); } finally { await release(); } }
  if (command === "check") return check(dir);
  if (command === "run") return run(dir);
  if (command === "status") {
    const d = await loadDevice(dir);
    const seen = (await readJson(path.join(dir, "seen.json"), { files: {} })).files ?? {};
    log(`Connected to ${d.location_name} (${d.system}) at ${d.server} since ${d.paired_at}. ${Object.keys(seen).length} acknowledged source fingerprint(s); current source presence and completeness are not established. Version ${VERSION}.`);
    return;
  }
  if (command === "unpair") { const release = await acquireRunLock(dir); try { await fs.rm(path.join(dir, "device.json"), { force: true }); log("This computer no longer sends sales. Remove it in the app too. Encrypted pending capture remains retained."); return; } finally { await release(); } }
  console.log(`bm-connector ${VERSION}\n  pair <app-address> <CODE>   connect this computer\n  check                        test the connection to the register\n  run                          keep sending new sales\n  status                       show the connection\n  unpair                       forget the connection\n  --dir <folder>               where to keep the key and progress`);
}

const direct = process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (direct) main(process.argv.slice(2)).catch((e) => { console.error(`Error: ${e?.message ?? e}`); process.exit(1); });

