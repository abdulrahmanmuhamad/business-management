import { readFileSync } from "node:fs";
import net from "node:net";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { moneyMinor, parseXml, quantity, readNaxmlJournal, XmlError } from "../../packages/integrations/src/register/index";
import { checkSettings, collectorOf, REGISTER_SYSTEMS, systemById } from "../../apps/web/lib/register-catalog";
import {
  bearerToken, newDeviceToken, newPairingCode, normalizePairingCode, openRegisterSecrets, parseDocumentBatch, sealRegisterSecrets
} from "../../apps/web/lib/register";
// @ts-expect-error The connector is a plain .mjs file served to store computers.
import { Ftp, matches, scrub, VERSION } from "../../apps/web/public/connector/bm-connector.mjs";

// Owner, 6 Dec 2026: live register connection.
const pjr = readFileSync(resolve(process.cwd(), "tests/fixtures/register/synthetic-pjr.xml"), "utf8");

describe("register file reader (NAXML POS Journal)", () => {
  it("reads money exactly and rounds half away from zero past cents", () => {
    expect(moneyMinor("24.86")).toBe(2486);
    expect(moneyMinor("-2.29")).toBe(-229);
    expect(moneyMinor("3.199")).toBe(320);
    expect(moneyMinor("3.194")).toBe(319);
    expect(moneyMinor("7")).toBe(700);
    expect(moneyMinor("1,000.00")).toBeNull();
    expect(quantity("6.25200")).toBe("6.252");
    expect(quantity("2")).toBe("2");
  });

  it("refuses DOCTYPE (no entity expansion), broken nesting and text outside the document", () => {
    expect(() => parseXml('<!DOCTYPE x [<!ENTITY a "b">]><x>&a;</x>')).toThrow(XmlError);
    expect(() => parseXml("<a><b></a></b>")).toThrow(XmlError);
    expect(() => parseXml("<a/>junk")).toThrow(XmlError);
    expect(parseXml('<p:a x="1&amp;2"><![CDATA[<raw>]]>&#65;</p:a>')).toMatchObject({ name: "a", attrs: { x: "1&2" }, text: "<raw>A" });
  });

  it("keeps the sale and never the card or customer details", () => {
    const read = readNaxmlJournal(pjr, "PJR_1001.xml");
    expect(read.problem).toBeNull();
    expect(read.transactions.map((t) => t.kind)).toEqual(["sale", "refund", "no_sale", "safe_drop"]);
    const sale = read.transactions[0];
    expect(sale).toMatchObject({ source_key: "r1:1001:2026-12-02:sale", occurred_local: "2026-12-02T21:09:14", register_id: "1", cashier_id: "6", total_minor: 2486, tax_minor: 28 });
    expect(sale?.lines).toEqual([
      { type: "item", qty: "2", amount_minor: 458, description: "COKE 20OZ", code: "01234567890", department: "SODA" },
      { type: "item", qty: "1", amount_minor: 199, description: "CHIPS", department: "SNACKS", voided: true },
      { type: "fuel", qty: "6.252", amount_minor: 2000, description: "Regular", grade: "REG", pump: "4" }
    ]);
    expect(sale?.tenders).toEqual([{ type: "credit", amount_minor: 2000 }, { type: "cash", amount_minor: 1000 }, { type: "cash", amount_minor: 514, change: true }]);
    expect(read.transactions[1]).toMatchObject({ kind: "refund", total_minor: -229 });
    expect(read.transactions[3]).toMatchObject({ kind: "safe_drop", total_minor: 20000 });
    expect(JSON.stringify(read)).not.toMatch(/XXXX|JANE/u);
  });

  it("names the problem for files that are not transaction files", () => {
    expect(readNaxmlJournal("<NAXML-MovementReport/>", "x.xml").problem).toMatch(/Not a transaction file/u);
    expect(readNaxmlJournal("not xml", "x.xml").problem).toBeTruthy();
  });
});

describe("register catalog", () => {
  it("every system has at least one collector and steps on the register", () => {
    for (const s of REGISTER_SYSTEMS) { expect(s.collectors.length).toBeGreaterThan(0); expect(s.registerSteps.length).toBeGreaterThan(0); }
    expect(systemById("gilbarco_passport")?.status).toBe("ready");
    expect(systemById("verifone_commander")?.status).toBe("planned");
  });

  it("checks typed values: required, numbers in range, choices, hosts, unknown keys; empty passwords keep the saved one", () => {
    const passport = systemById("gilbarco_passport");
    if (passport === undefined) throw new Error("missing");
    const ftp = collectorOf(passport, "ftp");
    if (ftp === undefined) throw new Error("missing");
    const good = { host: "192.168.31.11", port: "21", secure: "none", username: "BackOffice", password: "secret", folder: "", pattern: "*.xml", poll_seconds: "15" };
    const ok = checkSettings(ftp, good);
    expect(ok).toEqual({ ok: true, settings: { host: "192.168.31.11", port: 21, secure: "none", username: "BackOffice", pattern: "*.xml", poll_seconds: 15 }, secrets: { password: "secret" }, secretNames: ["password"] });
    expect(checkSettings(ftp, { ...good, password: "" })).toEqual({ ok: false, fields: ["password"] });
    expect(checkSettings(ftp, { ...good, password: "" }, ["password"])).toMatchObject({ ok: true, secrets: {}, secretNames: ["password"] });
    expect(checkSettings(ftp, { ...good, port: "70000", secure: "ssh", host: "bad host;rm", extra: "1" })).toEqual({ ok: false, fields: ["extra", "host", "port", "secure"] });
  });
});

describe("register server helpers", () => {
  it("passwords round-trip only with the same secret", () => {
    const sealed = sealRegisterSecrets("synthetic-secret-synthetic-secret", { password: "BackOffice" });
    expect(sealed.startsWith("v1.")).toBe(true);
    expect(sealed).not.toContain("BackOffice");
    expect(openRegisterSecrets("synthetic-secret-synthetic-secret", sealed)).toEqual({ password: "BackOffice" });
    expect(() => openRegisterSecrets("another-secret-another-secret!!", sealed)).toThrow();
  });

  it("pairing codes have no look-alike characters and are typed forgivingly; device keys are bearer tokens", () => {
    const code = newPairingCode();
    expect(code).toMatch(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/u);
    expect(normalizePairingCode(code.toLowerCase().replace("-", " "))).toBe(code);
    expect(normalizePairingCode("ABCD-1234")).toBeNull();
    const token = newDeviceToken();
    expect(bearerToken(new Request("https://x.test", { headers: { authorization: `Bearer ${token}` } }))).toBe(token);
    expect(bearerToken(new Request("https://x.test", { headers: { authorization: "Bearer nope" } }))).toBeNull();
  });

  it("file batches are checked strictly", () => {
    expect(parseDocumentBatch({ documents: [{ key: "a.xml", content: "<x/>" }] })).toEqual([{ key: "a.xml", content: "<x/>" }]);
    expect(parseDocumentBatch({ documents: [{ key: "a.xml", content: "<x/>" }, { key: "a.xml", content: "<y/>" }] })).toBeNull();
    expect(parseDocumentBatch({ documents: [{ key: "a\n.xml", content: "" }] })).toBeNull();
    expect(parseDocumentBatch({ documents: [], extra: 1 })).toBeNull();
  });
});

describe("store computer connector", () => {
  it("matches file patterns and empties card and customer elements before sending", () => {
    expect(VERSION).toMatch(/^\d+\.\d+\.\d+$/u);
    expect(matches("*.xml", "PJR_1.XML")).toBe(true);
    expect(matches("PJR*.xml", "MSM_1.xml")).toBe(false);
    const cleaned = scrub(pjr);
    expect(cleaned).not.toMatch(/XXXXXXXXXXXX1234|JANE DOE/u);
    expect(cleaned).toContain("<AccountNumber/>");
    expect(readNaxmlJournal(cleaned, "a.xml").transactions).toHaveLength(4);
  });

  it("reads files over FTP without ever deleting or writing", async () => {
    const files: Record<string, string> = { "PJR_1001.xml": pjr, "notes.txt": "x" };
    const commands: string[] = [];
    const server = net.createServer((control) => {
      let passive: net.Server | null = null, waiting: ((s: net.Socket) => void) | null = null, dataSocket: net.Socket | null = null;
      const send = (line: string) => control.write(`${line}\r\n`);
      const withData = (work: (s: net.Socket) => void) => { if (dataSocket) work(dataSocket); else waiting = work; };
      send("220 Synthetic FTP");
      let buffer = "";
      control.on("data", (chunk) => {
        buffer += chunk.toString();
        let i;
        while ((i = buffer.indexOf("\r\n")) >= 0) {
          const line = buffer.slice(0, i); buffer = buffer.slice(i + 2);
          const [cmd = "", ...rest] = line.split(" "); const arg = rest.join(" ");
          commands.push(cmd);
          if (cmd === "USER") send("331 Password please");
          else if (cmd === "PASS") send(arg === "secret" ? "230 Welcome" : "530 No");
          else if (cmd === "TYPE" || cmd === "CWD") send("200 OK");
          else if (cmd === "PASV") {
            dataSocket = null;
            passive = net.createServer((s) => { dataSocket = s; if (waiting) { const w = waiting; waiting = null; w(s); } }).listen(0, "127.0.0.1", () => {
              const port = ((passive as net.Server).address() as net.AddressInfo).port;
              send(`227 Entering Passive Mode (10,0,0,9,${Math.floor(port / 256)},${port % 256})`);
            });
          } else if (cmd === "MLSD") {
            send("150 Listing");
            withData((s) => { s.end(Object.entries(files).map(([n, c]) => `type=file;size=${c.length};modify=20261202211000; ${n}\r\n`).join("") + "type=dir; sub\r\n"); s.on("close", () => { passive?.close(); send("226 Done"); }); });
          } else if (cmd === "RETR") {
            const content = files[arg];
            if (content === undefined) { send("550 No such file"); continue; }
            send("150 Sending");
            withData((s) => { s.end(content); s.on("close", () => { passive?.close(); send("226 Done"); }); });
          } else if (cmd === "QUIT") { send("221 Bye"); control.end(); }
          else send("502 Not implemented");
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as net.AddressInfo).port;
    const ftp = new Ftp({ host: "127.0.0.1", port, secure: "none", username: "BackOffice", password: "secret", folder: "BOOutBox" });
    try {
      await ftp.connect();
      const listed = await ftp.list();
      expect(listed.map((f: { name: string }) => f.name)).toEqual(["PJR_1001.xml", "notes.txt"]);
      expect((await ftp.read("PJR_1001.xml")).toString("utf8")).toBe(pjr);
      await expect(ftp.read("missing.xml")).rejects.toThrow(/550/u);
      await ftp.close();
    } finally { server.close(); }
    expect(commands).toEqual(expect.arrayContaining(["USER", "PASS", "TYPE", "CWD", "MLSD", "RETR", "QUIT"]));
    expect(commands.some((c) => ["DELE", "STOR", "RNFR", "RNTO", "MKD", "RMD", "APPE"].includes(c))).toBe(false);
  });
});
