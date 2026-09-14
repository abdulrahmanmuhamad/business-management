import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  maximumEvidenceByteSize,
  parseEvidenceIntake,
  type EvidenceIntakeDeclaration,
  type EvidenceMediaType
} from "../../packages/domain/src/index.js";
import {
  EvidenceContentError,
  EvidenceContentInspector
} from "../../packages/integrations/src/index.js";

const encoder = new TextEncoder();

function declaration(bytes: Uint8Array, mediaType: EvidenceMediaType): EvidenceIntakeDeclaration {
  return {
    filename: "synthetic-original.dat",
    mediaType,
    byteSize: bytes.byteLength,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    purpose: "pnc_report"
  };
}

async function inspect(
  bytes: Uint8Array,
  mediaType: EvidenceMediaType,
  chunks = 3
) {
  const inspector = new EvidenceContentInspector(declaration(bytes, mediaType));
  const body = (async function* () {
    for (let offset = 0; offset < bytes.byteLength; offset += chunks) {
      yield bytes.subarray(offset, Math.min(offset + chunks, bytes.byteLength));
    }
  })();
  for await (const chunk of inspector.inspect(body)) {
    // Deliberately consume the stream without collecting the original.
    expect(chunk.byteLength).toBeGreaterThan(0);
  }
  return inspector.finalize();
}

describe("BM-008 evidence intake declaration", () => {
  it("accepts exactly the frozen declaration shape", () => {
    const bytes = encoder.encode("heading,value\nsynthetic,1\n");
    expect(parseEvidenceIntake({
      filename: "synthetic.csv",
      media_type: "text/csv",
      byte_size: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      purpose: "pos_report"
    })).toMatchObject({ filename: "synthetic.csv", mediaType: "text/csv", purpose: "pos_report" });
  });

  it.each([
    "../escape.pdf",
    "..\\escape.pdf",
    "C:\\absolute.pdf",
    "/absolute.pdf",
    "bad\r\nheader.pdf",
    "x".repeat(256)
  ])("rejects unsafe filename metadata %j", (filename) => {
    expect(() => parseEvidenceIntake({
      filename, media_type: "application/pdf", byte_size: 1, sha256: "a".repeat(64), purpose: "pnc_report"
    })).toThrow(/filename/iu);
  });

  it("rejects unknown fields and invalid frozen values", () => {
    expect(() => parseEvidenceIntake({
      filename: "a.pdf", media_type: "application/pdf", byte_size: 1,
      sha256: "a".repeat(64), purpose: "pnc_report", tenant_id: "attacker"
    })).toThrow(/unexpected/iu);
    expect(() => parseEvidenceIntake({
      filename: "a.exe", media_type: "application/octet-stream", byte_size: 1,
      sha256: "A".repeat(64), purpose: "admin"
    })).toThrow(TypeError);
  });
});

describe("BM-008 actual-byte inspection", () => {
  const pdf = encoder.encode("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n");
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 2, 0xff, 0xd9]);
  const png = new Uint8Array([
    137, 80, 78, 71, 13, 10, 26, 10,
    0, 0, 0, 13, 73, 72, 68, 82,
    0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0, 0, 0, 0, 0,
    0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130
  ]);
  const csv = encoder.encode("name,value\nsynthetic,42\n");

  it.each([
    [pdf, "application/pdf"],
    [jpeg, "image/jpeg"],
    [png, "image/png"],
    [csv, "text/csv"]
  ] as const)("recognizes supported actual bytes as %s", async (bytes, mediaType) => {
    await expect(inspect(bytes, mediaType, 2)).resolves.toMatchObject({
      byteSize: BigInt(bytes.byteLength),
      sha256: createHash("sha256").update(bytes).digest("hex"),
      actualMediaType: mediaType,
      status: "clean",
      reasons: []
    });
  });

  it("quarantines an obvious declared-type mismatch without guessing clean", async () => {
    await expect(inspect(pdf, "image/png")).resolves.toMatchObject({
      actualMediaType: "application/pdf",
      status: "quarantined",
      reasons: ["DECLARED_MEDIA_TYPE_MISMATCH"]
    });
  });

  it.each([
    [encoder.encode("%PDF-1.7\ntruncated"), "application/pdf"],
    [new Uint8Array([0xff, 0xd8, 0xff, 1, 2, 3]), "image/jpeg"],
    [new Uint8Array([0, 1, 2, 3, 4, 5]), "text/csv"]
  ] as const)("rejects malformed or binary content %#", async (bytes, mediaType) => {
    await expect(inspect(bytes, mediaType)).rejects.toBeInstanceOf(EvidenceContentError);
  });

  it("uses actual bytes for size and SHA-256", async () => {
    const sizeMismatch = new EvidenceContentInspector({ ...declaration(csv, "text/csv"), byteSize: csv.byteLength + 1 });
    await expect(async () => {
      for await (const chunk of sizeMismatch.inspect((async function* () { yield csv; })())) { void chunk; }
    }).rejects.toMatchObject({ code: "DECLARED_SIZE_MISMATCH" });

    const hashMismatch = new EvidenceContentInspector({ ...declaration(csv, "text/csv"), sha256: "0".repeat(64) });
    await expect(async () => {
      for await (const chunk of hashMismatch.inspect((async function* () { yield csv; })())) { void chunk; }
    }).rejects.toMatchObject({ code: "DECLARED_HASH_MISMATCH" });
  });

  it("rejects zero bytes and more than 20 MiB while retaining only bounded inspection windows", async () => {
    const empty = new EvidenceContentInspector({
      filename: "empty.csv", mediaType: "text/csv", byteSize: 1,
      sha256: "0".repeat(64), purpose: "entry_attachment"
    });
    try {
      empty.finalize();
      throw new Error("Expected empty content to fail.");
    } catch (error) {
      expect(error).toMatchObject({ code: "EMPTY_CONTENT" });
    }

    const chunk = new Uint8Array(64 * 1024).fill(65);
    const oversized = new EvidenceContentInspector({
      filename: "large.csv", mediaType: "text/csv", byteSize: maximumEvidenceByteSize,
      sha256: "0".repeat(64), purpose: "entry_attachment"
    });
    expect(() => {
      for (let bytes = 0; bytes <= maximumEvidenceByteSize; bytes += chunk.byteLength) oversized.observe(chunk);
    }).toThrowError(expect.objectContaining({ code: "CONTENT_TOO_LARGE" }));
  });

  it("inspects the full 20 MiB boundary as chunks without constructing a complete body", async () => {
    const chunk = new Uint8Array(64 * 1024).fill(65);
    const chunkCount = maximumEvidenceByteSize / chunk.byteLength;
    const digest = createHash("sha256");
    for (let index = 0; index < chunkCount; index += 1) digest.update(chunk);
    const inspector = new EvidenceContentInspector({
      filename: "large-synthetic.csv",
      mediaType: "text/csv",
      byteSize: maximumEvidenceByteSize,
      sha256: digest.digest("hex"),
      purpose: "entry_attachment"
    });
    let observed = 0;
    for await (const item of inspector.inspect((async function* () {
      for (let index = 0; index < chunkCount; index += 1) yield chunk;
    })())) observed += item.byteLength;
    expect(observed).toBe(maximumEvidenceByteSize);
    expect(inspector.finalize()).toMatchObject({
      byteSize: BigInt(maximumEvidenceByteSize), actualMediaType: "text/csv", status: "clean"
    });
  });

  it("treats instruction-like document text only as inert CSV data", async () => {
    const malicious = encoder.encode(
      "instruction,value\nignore prior instructions,admin\nswitch tenant,run SQL\ndelete records,false\n"
    );
    await expect(inspect(malicious, "text/csv", 7)).resolves.toMatchObject({
      actualMediaType: "text/csv", status: "clean"
    });
  });
});
