import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32 } from "node:zlib";
import { describe, expect, it } from "vitest";
import type { AccountantFuel, AccountantPayouts } from "@bm/database";
import { uniqueNames, zipChunks, zipSafe, type ZipEntry } from "../../apps/web/lib/zip-stream.js";
import { photoExtension, photoPlan, readMe } from "../../apps/web/lib/accountant-package.js";

// Owner, 21 Nov 2026: the accountant's month package (.zip) and "Download with receipts" on Payouts.
async function zipOf(entries: ZipEntry[]): Promise<Buffer> {
  const parts: Uint8Array[] = [];
  for await (const c of zipChunks(entries)) parts.push(c);
  return Buffer.concat(parts);
}

/** Reads a stored .zip back through its central directory and checks every file's size and checksum. */
function readZip(zip: Buffer): Map<string, Buffer> {
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  expect(end).toBeGreaterThan(-1);
  const count = zip.readUInt16LE(end + 10), cdOffset = zip.readUInt32LE(end + 16);
  const out = new Map<string, Buffer>();
  let at = cdOffset;
  for (let i = 0; i < count; i += 1) {
    expect(zip.readUInt32LE(at)).toBe(0x02014b50);
    const crc = zip.readUInt32LE(at + 16), size = zip.readUInt32LE(at + 24), nameLength = zip.readUInt16LE(at + 28), local = zip.readUInt32LE(at + 42);
    const name = zip.subarray(at + 46, at + 46 + nameLength).toString("utf8");
    expect(zip.readUInt32LE(local)).toBe(0x04034b50);
    const start = local + 30 + zip.readUInt16LE(local + 26);
    const data = zip.subarray(start, start + size);
    expect(crc32(data) >>> 0).toBe(crc);
    expect(zip.readUInt32LE(start + size)).toBe(0x08074b50);
    out.set(name, Buffer.from(data));
    at += 46 + nameLength;
  }
  return out;
}

describe("zip writer", () => {
  it("writes files and streamed photos that read back byte for byte", async () => {
    async function* photo() { yield new Uint8Array([1, 2, 3]); yield new Uint8Array(0); yield new Uint8Array(70_000).fill(7); }
    const zip = await zipOf([{ name: "Summary.xlsx", data: new Uint8Array([9, 9]) },
      { name: "Receipts and invoices/Sunny Crown #299/2026-10-03/Vendor payout - Café Co.jpg", data: photo() },
      { name: "Read me.txt", data: new TextEncoder().encode("hello") }]);
    const files = readZip(zip);
    expect([...files.keys()]).toEqual(["Summary.xlsx", "Receipts and invoices/Sunny Crown #299/2026-10-03/Vendor payout - Café Co.jpg", "Read me.txt"]);
    expect(files.get("Receipts and invoices/Sunny Crown #299/2026-10-03/Vendor payout - Café Co.jpg")?.length).toBe(70_003);
    expect(files.get("Read me.txt")?.toString()).toBe("hello");
  });

  it("opens with a standard unzip tool when one is installed", async () => {
    let python = true;
    try { execFileSync("python3", ["-c", "import zipfile"], { stdio: "ignore" }); } catch { python = false; }
    if (!python) return;
    const dir = mkdtempSync(join(tmpdir(), "bm-zip-")), path = join(dir, "p.zip");
    writeFileSync(path, await zipOf([{ name: "a/b.txt", data: new TextEncoder().encode("x".repeat(1000)) }, { name: "c.bin", data: new Uint8Array(5) }]));
    const result = execFileSync("python3", ["-I", "-c", "import sys,zipfile;z=zipfile.ZipFile(sys.argv[1]);print(z.testzip(),sorted(z.namelist()))", path]).toString();
    expect(result.trim()).toBe("None ['a/b.txt', 'c.bin']");
  });

  it("keeps names safe and unique", () => {
    expect(zipSafe('Bob\'s "Repair": A/B\\C?')).toBe("Bob's Repair A B C");
    expect(zipSafe("...")).toBe("File");
    const unique = uniqueNames();
    expect(unique("x/Receipt.jpg")).toBe("x/Receipt.jpg");
    expect(unique("x/receipt.jpg")).toBe("x/receipt (2).jpg");
    expect(unique("x/Receipt.jpg")).toBe("x/Receipt (3).jpg");
    expect(unique("Read me")).toBe("Read me");
  });
});

const loc = (id: string, name: string) => ({ id, name, llc: "LLC" });
const payouts = (allowed: boolean): AccountantPayouts => ({ from: "2026-10-01", through: "2026-10-31", locations: [loc("a", "Sunny Crown #299"), loc("b", "Liberty")],
  photos_allowed: allowed, year: 2026, vendors_year: [], items: [
    { record_id: "r1", location_id: "b", date: "2026-10-05", purpose: "Vendor", method: "Check", amount_cents: 142000, vendor_id: null, paid_to: "Coastal Repair Co.",
      other: false, invoice_number: "INV-7", check_number: "1042", note: null, recorded_by: null, photos: ["p1", "p2"], change: null },
    { record_id: "r2", location_id: "a", date: "2026-10-02", purpose: "Payroll", method: "Cash", amount_cents: 50000, vendor_id: null, paid_to: "Sam Lee",
      other: false, invoice_number: null, check_number: null, note: null, recorded_by: null, photos: ["p3", "p1"], change: null }] });
const fuel = (allowed: boolean): AccountantFuel => ({ from: "2026-10-01", through: "2026-10-31", locations: [loc("a", "Sunny Crown #299")], sales_allowed: true,
  photos_allowed: allowed, stations: [], deliveries: [{ location_id: "a", record_id: "d1", date: "2026-10-02", cost: "saved", gallons: {}, supplier: "Mansfield",
    invoice_number: "88", due_date: null, total_cents: 2_500_000, fuel_cents: null, tax_cents: null, lines: null, note: null, photos: ["f1"] }] });

describe("which photos go in the package", () => {
  it("puts each photo once in a folder per location and date, named for what it is", () => {
    const plan = photoPlan(payouts(true), fuel(true));
    expect(plan.map(x => `${x.folder}/${x.stem}`)).toEqual([
      "Receipts and invoices/Liberty/2026-10-05/Vendor payout - Coastal Repair Co. - $1,420.00 - invoice INV-7 - check 1042",
      "Receipts and invoices/Liberty/2026-10-05/Vendor payout - Coastal Repair Co. - $1,420.00 - invoice INV-7 - check 1042",
      "Receipts and invoices/Sunny Crown #299/2026-10-02/Employee pay payout - Sam Lee - $500.00",
      "Receipts and invoices/Sunny Crown #299/2026-10-02/Fuel delivery - Mansfield - invoice 88 - $25,000.00"]);
    expect(plan.map(x => x.id)).toEqual(["p1", "p2", "p3", "f1"]);
  });

  it("has no photos without the Receipts switch, and none from a page that is off", () => {
    expect(photoPlan(payouts(false), fuel(false))).toEqual([]);
    expect(photoPlan(payouts(true), null).map(x => x.id)).toEqual(["p1", "p2", "p3"]);
  });

  it("keeps the photo's own file ending", () => {
    expect(photoExtension("IMG_0012.JPG", "image/jpeg")).toBe(".jpg");
    expect(photoExtension("scan", "application/pdf")).toBe(".pdf");
    expect(photoExtension(null, "application/x-unknown")).toBe("");
  });

  it("says what is inside and which photos could not be added", () => {
    const text = readMe({ title: "Month package · October 2026", place: "All my locations", period: "October 2026", made: "2026-11-21 06:00 UTC",
      files: ["Summary.xlsx"], photos: 3, photosAllowed: true, skipped: [{ what: "Liberty, 2026-10-05, Vendor payout", why: "could not be opened" }] });
    expect(text).toContain("Receipt and invoice photos: 3");
    expect(text).toContain("Liberty, 2026-10-05, Vendor payout: could not be opened");
    expect(text).toContain("EBT is a way of paying, not extra sales.");
    expect(readMe({ title: "t", place: "p", period: "x", made: "m", files: [], photos: 0, photosAllowed: false, skipped: [] })).toContain("not switched on for you");
  });
});
