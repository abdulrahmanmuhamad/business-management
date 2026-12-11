import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import { afterEach, describe, expect, it } from "vitest";
// The downloadable connector intentionally remains a standalone JavaScript file.
import { preparePairDirectory, acquireRunLock, captureAvailable, drainSpool, DurableSpool, Ftp, scrub, sourceTlsOptions } from "../../apps/web/public/connector/bm-connector.mjs";

const directories: string[] = [];
const device = { server: "https://synthetic.example.invalid", device_id: "device-a", connection_id: "connection-a" };
async function directory() { const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bm-connector-owned-")); directories.push(dir); return dir; }
const document = (key = "one.xml", fingerprint = "v1", captured_at = "2026-12-10T00:00:00.000Z") => ({ key, fingerprint, content: "<NAXML-POSJournal><JournalReport/></NAXML-POSJournal>", captured_at });
afterEach(async () => { await Promise.all(directories.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true }))); });

describe("connector durable encrypted capture", () => {
  it("flushes private device-bound records and reopens identical bytes after a restart", async () => {
    const dir = await directory(), source = document();
    const spool = await DurableSpool.open(dir, device);
    const id = await spool.put(source);
    const raw = await fs.readFile(path.join(dir, `${id}.sealed`));
    expect(raw.includes(Buffer.from(source.content))).toBe(false);
    expect(raw.includes(Buffer.from(source.key))).toBe(false);
    expect(await (await DurableSpool.open(dir, device)).entries()).toEqual([{ id, ...source, sequence: 1 }]);
    await expect(DurableSpool.open(dir, { ...device, device_id: "another-device" })).rejects.toThrow(/corrupt or belongs/u);
    expect(await spool.entries()).toHaveLength(1);
  });

  it("retains original replay identity when the cloud committed but its acknowledgement was lost", async () => {
    const dir = await directory(), spool = await DurableSpool.open(path.join(dir, "spool"), device);
    await spool.put(document());
    const seen: Record<string, string> = {}, requests: unknown[] = [], effects = new Set<string>();
    await expect(drainSpool(spool, path.join(dir, "seen.json"), seen, async (body: { documents: { key: string; content: string }[] }) => {
      requests.push(body); effects.add(body.documents[0]?.key ?? ""); throw new Error("Synthetic acknowledgement loss");
    })).rejects.toThrow(/acknowledgement loss/u);
    expect(seen).toEqual({}); expect(await spool.entries()).toHaveLength(1);
    const restarted = await DurableSpool.open(path.join(dir, "spool"), device);
    expect(await drainSpool(restarted, path.join(dir, "seen.json"), seen, async (body: { documents: { key: string }[] }) => {
      requests.push(body); for (const entry of body.documents) effects.add(entry.key); return { state: "on", accepted: body.documents.map((entry) => entry.key) };
    })).toBe(1);
    expect(requests[0]).toEqual(requests[1]); expect(effects.size).toBe(1);
    expect(seen).toEqual({ "one.xml": "v1" }); expect(await restarted.entries()).toEqual([]);
    expect(JSON.parse(await fs.readFile(path.join(dir, "seen.json"), "utf8"))).toEqual({ files: seen });
  });

  it("captures independently from delivery and source disappearance cannot remove unacknowledged data", async () => {
    const dir = await directory(), spool = await DurableSpool.open(path.join(dir, "spool"), device);
    const input = Buffer.from(document().content);
    const collector = { list: async () => [{ key: "one.xml", fingerprint: "stable", size: input.length }], read: async () => input };
    const seen = {};
    await captureAvailable(spool, collector, seen);
    await captureAvailable(spool, { list: async () => [], read: async () => { throw new Error("Source deleted file"); } }, seen);
    expect(await spool.entries()).toHaveLength(1); expect(seen).toEqual({});
    expect(await drainSpool(spool, path.join(dir, "seen.json"), seen, async () => ({ state: "on", accepted: ["one.xml"] }))).toBe(1);
  });

  it("never advances progress for partial or oversized source files or a full spool", async () => {
    const dir = await directory(), spool = await DurableSpool.open(dir, device, { maxFiles: 1, reserveBytes: 0 });
    const first = document(); await spool.put(first);
    await expect(spool.put(document("two.xml"))).rejects.toThrow(/capacity reached/u);
    expect(await spool.entries()).toHaveLength(1);
    const seen = {}, oversized = { list: async () => [{ key: "large.xml", fingerprint: "v1", size: 1000001 }], read: async () => { throw new Error("Should never read"); } };
    await expect(captureAvailable(spool, oversized, seen)).rejects.toThrow(/exceeds/u);
    const partial = Buffer.from("<NAXML-POSJournal>"), collector = { list: async () => [{ key: "bad.xml", fingerprint: "v1", size: partial.length }], read: async () => partial };
    await expect(captureAvailable(spool, collector, seen)).rejects.toThrow(/intact/u);
    expect(seen).toEqual({}); expect(await spool.entries()).toHaveLength(1);
  });

  it("detects files modified between listing and reading without storing a partial capture", async () => {
    const dir = await directory(), spool = await DurableSpool.open(dir, device);
    let reads = 0;
    const input = Buffer.from(document().content), collector = { list: async () => [{ key: "changing.xml", fingerprint: ++reads === 1 ? "v1" : "v2", size: input.length }], read: async () => input };
    await expect(captureAvailable(spool, collector, {})).rejects.toThrow(/changed during capture/u);
    expect(await spool.entries()).toEqual([]);
  });

  it("retains tampered, missing-key and incomplete-write evidence and refuses to start silently empty", async () => {
    const dir = await directory(), spool = await DurableSpool.open(dir, device), id = await spool.put(document());
    const file = path.join(dir, `${id}.sealed`), raw = await fs.readFile(file); raw[raw.length - 1] = (raw.at(-1) ?? 0) ^ 1; await fs.writeFile(file, raw);
    await expect(DurableSpool.open(dir, device)).rejects.toThrow(/corrupt/u);
    expect((await fs.stat(file)).size).toBe(raw.length);
    await fs.rm(path.join(dir, "key"));
    await expect(DurableSpool.open(dir, device)).rejects.toThrow(/key is missing/u);
    const interrupted = await directory(); await fs.writeFile(path.join(interrupted, "uncommitted.tmp"), "retained synthetic bytes");
    await expect(DurableSpool.open(interrupted, device)).rejects.toThrow(/key is missing/u);
  });

  it("encrypts cached configuration, binds it to the original device and fences it on revocation", async () => {
    const dir = await directory(), spool = await DurableSpool.open(dir, device);
    await spool.saveConfig({ state: "on", settings: { password: "synthetic-secret" } });
    expect((await fs.readFile(path.join(dir, "config.sealed"))).includes(Buffer.from("synthetic-secret"))).toBe(false);
    expect(await (await DurableSpool.open(dir, device)).loadConfig()).toMatchObject({ state: "on" });
    await spool.saveConfig(null); expect(await spool.loadConfig()).toBeNull();
  });

  it("ignores no unrecognized acknowledgements and sends same-key revisions in capture order", async () => {
    const dir = await directory(), spool = await DurableSpool.open(path.join(dir, "spool"), device);
    await spool.put(document("one.xml", "v1"));
    await spool.put(document("one.xml", "v2", "2026-12-10T00:00:01.000Z"));
    const seen: Record<string, string> = {};
    await expect(drainSpool(spool, path.join(dir, "seen.json"), seen, async () => ({ state: "on", accepted: ["forged.xml"] }))).rejects.toThrow(/invalid document acknowledgement/u);
    expect(await spool.entries()).toHaveLength(2); expect(seen).toEqual({});
    const versions: string[] = [];
    await drainSpool(spool, path.join(dir, "seen.json"), seen, async () => {
      const current = (await spool.entries())[0] as { fingerprint: string }; versions.push(current.fingerprint); return { state: "on", accepted: ["one.xml"] };
    });
    expect(versions).toEqual(["v1", "v2"]); expect(seen).toEqual({ "one.xml": "v2" });
  });
});

describe("connector source-safe structural journal export", () => {
  it("removes private text, attributes, comments, namespace attributes and CDATA in private fields", () => {
    const cleaned = scrub('<NAXML-POSJournal private="raw-card"><JournalReport><!-- private note --><SaleEvent><RegisterID private="raw-id">1</RegisterID><Authorization><AccountNumber><![CDATA[4111111111111111]]></AccountNumber></Authorization></SaleEvent></JournalReport></NAXML-POSJournal>');
    expect(cleaned).not.toMatch(/raw-card|raw-id|4111111111111111|private note/u);
    expect(cleaned).toContain("<RegisterID>1</RegisterID>");
  });
  it("rejects unknown extensions, entities, malformed XML and mixed text without copying private payloads", () => {
    for (const input of [
      '<NAXML-POSJournal><UnknownSensitive value="secret">private</UnknownSensitive></NAXML-POSJournal>',
      '<NAXML-POSJournal><Description>&unknown;</Description></NAXML-POSJournal>',
      '<!DOCTYPE x [<!ENTITY a "secret">]><NAXML-POSJournal/>',
      '<NAXML-POSJournal><JournalReport>unexpected private text</JournalReport></NAXML-POSJournal>',
      '<NAXML-POSJournal><JournalReport></NAXML-POSJournal>',
      '<NAXML-POSJournal><TransactionLine status="normal" status="cancel"/></NAXML-POSJournal>'
    ]) expect(() => scrub(input)).toThrow();
  });
});

async function certificate(dir: string) {
  const key = path.join(dir, "key.pem"), cert = path.join(dir, "cert.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1", "-keyout", key, "-out", cert], { stdio: "ignore" });
  return { key: await fs.readFile(key), cert: await fs.readFile(cert) };
}

describe("FTPS certificate and expected-name trust", () => {
  it("uses identical strict trust/hostname policy for control and data channel options", () => {
    const control = sourceTlsOptions({ host: "127.0.0.1", tlsServername: "register.example.invalid", ca: "explicit CA" }, undefined);
    expect(control).toMatchObject({ rejectUnauthorized: true, minVersion: "TLSv1.2", servername: "register.example.invalid", ca: "explicit CA" });
    expect(control.checkServerIdentity("ignored", { subjectaltname: "DNS:another.example.invalid" })).toBeInstanceOf(Error);
  });

  it("accepts explicitly trusted loopback TLS and refuses unknown trust or a mismatched source name", async () => {
    const keys = await certificate(await directory());
    const sockets = new Set<net.Socket>();
    const server = tls.createServer(keys, (socket) => { sockets.add(socket); socket.on("error", () => {}); socket.on("close", () => sockets.delete(socket)); });
    server.on("tlsClientError", () => {});
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as net.AddressInfo).port;
    const connect = async (ca?: Buffer, tlsServername?: string) => {
      const raw = net.connect({ host: "127.0.0.1", port });
      await new Promise<void>((resolve, reject) => { raw.once("connect", resolve); raw.once("error", reject); });
      const options = sourceTlsOptions({ host: "127.0.0.1", ca, tlsServername }, raw);
      expect(options.minVersion).toBe("TLSv1.2");
      // The standalone JavaScript helper widens its literal string; preserve its exact options at the TS boundary.
      const socket = tls.connect(options as tls.ConnectionOptions);
      try { await new Promise<void>((resolve, reject) => { socket.once("secureConnect", resolve); socket.once("error", reject); }); }
      finally { socket.destroy(); }
    };
    try {
      await expect(connect(keys.cert)).resolves.toBeUndefined();
      await expect(connect()).rejects.toThrow();
      await expect(connect(keys.cert, "wrong.example.invalid")).rejects.toThrow(/altname|hostname|certificate/i);
    } finally { for (const socket of sockets) socket.destroy(); await new Promise<void>((resolve) => server.close(() => resolve())); }
  });
});

it("real FTPS control rejects an unknown CA before transmitting credentials", async () => {
  const keys = await certificate(await directory()), commands: string[] = [], sockets = new Set<net.Socket>();
  const server = net.createServer((raw) => {
    sockets.add(raw); raw.on("close", () => sockets.delete(raw)); raw.on("error", () => {});
    let control: net.Socket = raw, buffer = "";
    const send = (value: string) => control.write(`${value}\r\n`);
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString();
      let end;
      while ((end = buffer.indexOf("\r\n")) >= 0) {
        const command = buffer.slice(0, end).split(" ")[0] ?? ""; buffer = buffer.slice(end + 2); commands.push(command);
        if (command === "AUTH") {
          send("234 Start TLS"); raw.removeListener("data", onData);
          control = new tls.TLSSocket(raw, { isServer: true, secureContext: tls.createSecureContext(keys) });
          control.on("error", () => {}); control.on("data", onData);
        } else if (command === "USER") send("230 User accepted");
        else if (command === "QUIT") { send("221 Done"); control.end(); }
        else send("200 OK");
      }
    };
    raw.on("data", onData); send("220 Owned synthetic FTPS");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as net.AddressInfo).port;
  const unknown = new Ftp({ host: "127.0.0.1", port, secure: "explicit_tls", username: "synthetic-user", password: "synthetic-secret" });
  const trusted = new Ftp({ host: "127.0.0.1", port, secure: "explicit_tls", username: "synthetic-user", password: "synthetic-secret", ca: keys.cert });
  try {
    await expect(unknown.connect()).rejects.toThrow();
    expect(commands).toEqual(["AUTH"]);
    unknown.socket?.destroy();
    await trusted.connect(); expect(commands).toContain("USER"); await trusted.close();
  } finally { unknown.socket?.destroy(); trusted.socket?.destroy(); for (const socket of sockets) socket.destroy(); await new Promise<void>((resolve) => server.close(() => resolve())); }
});


it("holds an exclusive kernel service lock and releases it for restart", async () => {
  const dir = await directory(), release = await acquireRunLock(dir);
  try { await expect(acquireRunLock(dir)).rejects.toThrow(); } finally { await release(); }
  const restarted = await acquireRunLock(dir); await restarted();
});


it("refuses replacement pairing before consuming a code when pending capture or a device exists", async () => {
  const dir = await directory(), spool = await DurableSpool.open(path.join(dir, "spool"), device);
  await spool.put(document());
  await expect(preparePairDirectory(dir)).rejects.toThrow(/Pending encrypted capture/u);
  expect(await spool.entries()).toHaveLength(1);
  await spool.acknowledge((await spool.entries()).map((entry: { id: string }) => entry.id));
  await preparePairDirectory(dir);
  expect((await fs.readdir(dir)).some((name) => name.startsWith("spool-retained-"))).toBe(true);
  await fs.writeFile(path.join(dir, "device.json"), JSON.stringify(device));
  await expect(preparePairDirectory(dir)).rejects.toThrow(/already paired/u);
});

it("orders same-key revisions by durable sequence despite equal or backward capture clocks", async () => {
  const spool = await DurableSpool.open(await directory(), device);
  await spool.put(document("one.xml", "first"));
  await spool.put(document("one.xml", "second"));
  await spool.put(document("one.xml", "third", "2026-01-01T00:00:00.000Z"));
  expect((await spool.entries()).map((entry: { fingerprint: string }) => entry.fingerprint)).toEqual(["first", "second", "third"]);
});

it("rereads unversioned listings so later same-name source corrections are not skipped", async () => {
  const dir = await directory(), spool = await DurableSpool.open(path.join(dir, "spool"), device);
  let value = '<NAXML-POSJournal><JournalReport><NoSaleEvent><EventSequenceID>1</EventSequenceID></NoSaleEvent></JournalReport></NAXML-POSJournal>';
  const source = { list: async () => [{ key: "unversioned.xml", fingerprint: null }], read: async () => Buffer.from(value) };
  const seen: Record<string, string> = {};
  await captureAvailable(spool, source, seen);
  await drainSpool(spool, path.join(dir, "seen.json"), seen, async () => ({ state: "on", accepted: ["unversioned.xml"] }));
  await captureAvailable(spool, source, seen); expect(await spool.entries()).toHaveLength(0);
  value = value.replace(">1<", ">2<");
  await captureAvailable(spool, source, seen); expect(await spool.entries()).toHaveLength(1);
});

it("FTPS data starts its command before server TLS, validates trust, and requires a successful final reply", async () => {
  const keys = await certificate(await directory());
  async function transfer(trusted: boolean, completed: number) {
    let raw: net.Socket | null = null, secured: tls.TLSSocket | null = null;
    const dataServer = net.createServer((socket) => { raw = socket; socket.on("error", () => {}); });
    await new Promise<void>((resolve) => dataServer.listen(0, "127.0.0.1", resolve));
    const port = (dataServer.address() as net.AddressInfo).port, commands: string[] = [];
    const ftp = new Ftp({ host: "127.0.0.1", secure: "explicit_tls", ...(trusted ? { ca: keys.cert } : {}) });
    ftp.socket = { getSession: () => undefined };
    ftp.reply = async () => ({ code: completed, text: "Synthetic completion" });
    ftp.send = async (command: string) => {
      commands.push(command);
      if (command === "PASV") return { code: 227, text: `(${[127, 0, 0, 1, Math.floor(port / 256), port % 256].join(",")})` };
      if (raw === null) throw new Error("Expected an established passive connection");
      secured = new tls.TLSSocket(raw, { isServer: true, secureContext: tls.createSecureContext(keys) });
      secured.on("error", () => {}); secured.once("secure", () => secured?.end("synthetic journal"));
      return { code: 150, text: "Synthetic transfer started" };
    };
    try {
      const result: Buffer = await ftp.data("RETR journal.xml");
      expect(commands).toEqual(["PASV", "RETR journal.xml"]);
      return result.toString();
    } finally {
      (secured as tls.TLSSocket | null)?.destroy(); (raw as net.Socket | null)?.destroy();
      await new Promise<void>((resolve) => dataServer.close(() => resolve()));
    }
  }
  await expect(transfer(true, 226)).resolves.toBe("synthetic journal");
  await expect(transfer(false, 226)).rejects.toThrow();
  await expect(transfer(true, 426)).rejects.toThrow(/did not complete/u);
});


it("detects same-size same-metadata corrections by content rather than treating mtime as a version", async () => {
  const dir = await directory(), spool = await DurableSpool.open(path.join(dir, "spool"), device);
  let value = '<NAXML-POSJournal><JournalReport><NoSaleEvent><EventSequenceID>1</EventSequenceID></NoSaleEvent></JournalReport></NAXML-POSJournal>';
  const source = { list: async () => [{ key: "journal.xml", fingerprint: "same-size:same-mtime", size: Buffer.byteLength(value) }], read: async () => Buffer.from(value) };
  const seen: Record<string, string> = {};
  await captureAvailable(spool, source, seen);
  await drainSpool(spool, path.join(dir, "seen.json"), seen, async () => ({ state: "on", accepted: ["journal.xml"] }));
  const original = seen["journal.xml"];
  value = value.replace(">1<", ">2<");
  await captureAvailable(spool, source, seen);
  const pending = await spool.entries();
  expect(pending).toHaveLength(1); expect(pending[0].fingerprint).not.toBe(original); expect(pending[0].content).toContain(">2<");
});
