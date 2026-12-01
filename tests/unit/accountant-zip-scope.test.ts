import { describe, expect, it } from "vitest";
import { accountantScopeKey, guardedZipBody } from "../../apps/web/lib/accountant-package";
import { zipChunks, type ZipEntry } from "../../apps/web/lib/zip-stream";

// Post-#252 audit CP05: a download is made for the whole accountant access and every outgoing ZIP chunk (entry header,
// workbook bytes, photo bytes, Read me, central directory) is sent only while that access is unchanged.
const me = { accountant: true, access_id: "a1", areas: ["payouts", "pay", "receipts"] as string[], show_pay_rates: true, ends_on: null as string | null,
  legal_entities: [{ id: "e1", locations: [{ id: "l1" }, { id: "l2" }] }] };

describe("the access a download is made for", () => {
  const key = accountantScopeKey(me);
  it.each([
    ["access ended", { ...me, accountant: false }],
    ["a location removed", { ...me, legal_entities: [{ id: "e1", locations: [{ id: "l1" }] }] }],
    ["Pay switched off while Payouts stays on", { ...me, areas: ["payouts", "receipts"] }],
    ["pay rates hidden", { ...me, show_pay_rates: false }],
    ["Receipts switched off", { ...me, areas: ["payouts", "pay"] }],
    ["an end date set", { ...me, ends_on: "2026-12-01" }],
    ["another access", { ...me, access_id: "a2" }]
  ])("changes when %s", (_name, changed) => {
    expect(accountantScopeKey(changed)).not.toBe(key);
  });
  it("does not change with the order areas or locations are listed in", () => {
    expect(accountantScopeKey({ ...me, areas: ["receipts", "pay", "payouts"], legal_entities: [{ id: "e1", locations: [{ id: "l2" }, { id: "l1" }] }] })).toBe(key);
  });
});

// A package like the real one: a workbook, a photo streamed in parts, and the Read me.
function packageEntries(photoClosed: { value: boolean }): AsyncGenerator<ZipEntry> {
  return (async function* () {
    yield { name: "Payouts.xlsx", data: new Uint8Array(4096).fill(1) };
    yield { name: "Receipts and invoices/Station/2026-11-02/photo.jpg", data: (async function* () {
      try { for (let i = 0; i < 4; i += 1) yield new Uint8Array(1024).fill(i); } finally { photoClosed.value = true; }
    })() };
    yield { name: "Read me.txt", data: new TextEncoder().encode("read me") };
  })();
}
async function read(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader(), got: Uint8Array[] = [];
  try { for (;;) { const r = await reader.read(); if (r.done) return { got, error: null }; got.push(r.value); } }
  catch (error) { return { got, error }; }
}
const text = (parts: Uint8Array[]) => Buffer.concat(parts.map((p) => Buffer.from(p))).toString("latin1");

describe("every outgoing ZIP chunk follows the access", () => {
  it("sends the whole package while access holds, checking every chunk", async () => {
    let checks = 0;
    const { got, error } = await read(guardedZipBody(zipChunks(packageEntries({ value: false })), async () => { checks += 1; return true; }));
    expect(error).toBeNull();
    expect(checks).toBe(got.length);
    expect(text(got)).toContain("PK\u0005\u0006"); // end of central directory
  });
  // allowedUntil: how many chunks are sent before access changes (the change is committed before the next check).
  async function revokedAfter(allowedUntil: number) {
    const photoClosed = { value: false };
    let checks = 0;
    const result = await read(guardedZipBody(zipChunks(packageEntries(photoClosed)), async () => { checks += 1; return checks <= allowedUntil; }));
    return { ...result, photoClosed: photoClosed.value };
  }
  it("stops right after an entry header: the workbook bytes are not sent", async () => {
    const { got, error } = await revokedAfter(1);
    expect(error).toBeInstanceOf(Error);
    expect(got).toHaveLength(1);
    expect(text(got)).toContain("Payouts.xlsx");
    expect(got.some((c) => c.length === 4096)).toBe(false);
  });
  it("stops in the middle of a photo, and the photo is no longer read", async () => {
    const all = (await read(guardedZipBody(zipChunks(packageEntries({ value: false })), async () => true))).got;
    const photoStart = all.findIndex((c) => text([c]).includes("photo.jpg"));
    const { got, error, photoClosed } = await revokedAfter(photoStart + 2);
    expect(error).toBeInstanceOf(Error);
    expect(got).toHaveLength(photoStart + 2);
    expect(photoClosed).toBe(true);
    expect(text(got)).not.toContain("Read me.txt");
  });
  it("stops before the central directory: the file is incomplete", async () => {
    const all = (await read(guardedZipBody(zipChunks(packageEntries({ value: false })), async () => true))).got;
    const { got, error } = await revokedAfter(all.length - 1);
    expect(error).toBeInstanceOf(Error);
    expect(text(got)).not.toContain("PK\u0005\u0006");
  });
  it("treats a failed check as a change", async () => {
    const { got, error } = await read(guardedZipBody(zipChunks(packageEntries({ value: false })), async () => { throw new Error("database down"); }));
    expect(got).toHaveLength(0);
    expect(error).toBeInstanceOf(Error);
  });
});
