import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { GET } from "../../apps/web/app/pdfjs/[version]/[kind]/[file]/route";

// Owner, 16 Dec 2026: scanned PDFs showed empty pages because pdf.js could not load its picture decoders.
const version = (JSON.parse(readFileSync("apps/web/node_modules/pdfjs-dist/package.json", "utf8")) as { version: string }).version;
const get = (asked: string, kind: string, file: string) => GET(new Request("http://localhost/"), { params: Promise.resolve({ version: asked, kind, file }) });

describe("pdf.js assets route", () => {
  it("serves the JPEG 2000 and JBIG2 decoders as WebAssembly, kept by the phone", async () => {
    for (const file of ["openjpeg.wasm", "jbig2.wasm"]) {
      const response = await get(version, "wasm", file);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("application/wasm");
      expect(response.headers.get("cache-control")).toContain("immutable");
      expect(new Uint8Array(await response.arrayBuffer()).slice(0, 4)).toEqual(new Uint8Array([0, 0x61, 0x73, 0x6d]));
    }
  });
  it("serves font, character-map and colour data", async () => {
    expect((await get(version, "fonts", "FoxitSerif.pfb")).status).toBe(200);
    expect((await get(version, "cmaps", "Adobe-Japan1-UCS2.bcmap")).status).toBe(200);
    expect((await get(version, "iccs", "CGATS001Compat-v2-micro.icc")).status).toBe(200);
  });
  it("refuses another version, other folders, licence files and path tricks", async () => {
    expect((await get("1.0.0", "wasm", "openjpeg.wasm")).status).toBe(404);
    expect((await get(version, "build", "pdf.mjs")).status).toBe(404);
    expect((await get(version, "wasm", "LICENSE_JBIG2")).status).toBe(404);
    expect((await get(version, "wasm", "../package.json")).status).toBe(404);
    expect((await get(version, "wasm", "missing.wasm")).status).toBe(404);
  });
});
