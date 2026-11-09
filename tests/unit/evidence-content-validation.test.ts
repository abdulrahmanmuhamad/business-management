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
  EvidenceContentInspector,
  maximumEvidenceImageDimension,
  maximumEvidenceImagePixelCount
} from "../../packages/integrations/src/index.js";
import {
  mutateJpegFrameDimensions,
  mutatePngChunk,
  qaEmptyScanJpegBytes,
  qaFakeSosMetadataJpegBytes,
  qaMalformedJpegBytes,
  qaMalformedPdfBytes,
  qaMalformedPngBytes,
  qaMissingSosJpegBytes,
  qaTruncatedEntropyJpegBytes,
  removeJpegSegment,
  removePngChunk,
  replacePdfStartXref,
  validCsvBytes,
  validJpegBytes,
  validJpegWithMarkerFillBytes,
  validProgressiveJpegBytes,
  validRestartJpegBytes,
  validPdfBytes,
  validPngBytes
} from "../fixtures/evidence-formats.js";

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
    expect(chunk.byteLength).toBeGreaterThan(0);
  }
  return inspector.finalize();
}

function corruptPdfObjectOffset(bytes: Uint8Array): Uint8Array {
  const text = Buffer.from(bytes).toString("latin1");
  let replaced = false;
  return new Uint8Array(Buffer.from(text.replace(/[0-9]{10} 00000 n /gu, (entry) => {
    if (replaced) return entry;
    replaced = true;
    return "0000000001 00000 n ";
  }), "latin1"));
}

describe("BM-008 evidence intake declaration", () => {
  it("accepts exactly the frozen declaration shape", () => {
    expect(parseEvidenceIntake({
      filename: "synthetic.csv",
      media_type: "text/csv",
      byte_size: validCsvBytes.byteLength,
      sha256: createHash("sha256").update(validCsvBytes).digest("hex"),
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
      filename, media_type: "application/pdf", byte_size: 1,
      sha256: "a".repeat(64), purpose: "pnc_report"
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

describe("BM-008 structurally valid evidence fixtures", () => {
  it.each([
    [validPdfBytes, "application/pdf"],
    [validJpegBytes, "image/jpeg"],
    [validProgressiveJpegBytes, "image/jpeg"],
    [validRestartJpegBytes, "image/jpeg"],
    [validJpegWithMarkerFillBytes, "image/jpeg"],
    [validPngBytes, "image/png"],
    [validCsvBytes, "text/csv"]
  ] as const)("recognizes genuine parseable bytes as %s", async (bytes, mediaType) => {
    await expect(inspect(bytes, mediaType, 2)).resolves.toMatchObject({
      byteSize: BigInt(bytes.byteLength),
      sha256: createHash("sha256").update(bytes).digest("hex"),
      actualMediaType: mediaType,
      status: "clean",
      reasons: []
    });
  });

  it("uses valid actual bytes for declaration mismatch behavior", async () => {
    await expect(inspect(validPdfBytes, "image/png")).resolves.toMatchObject({
      actualMediaType: "application/pdf",
      status: "quarantined",
      reasons: ["DECLARED_MEDIA_TYPE_MISMATCH"]
    });
  });
});

describe("BM-008 PDF corruption matrix", () => {
  it.each([
    ["QA marker/object/EOF fake without xref and trailer", qaMalformedPdfBytes],
    ["invalid startxref outside the file", replacePdfStartXref(validPdfBytes, 999_999)],
    ["truncated final structure", validPdfBytes.subarray(0, validPdfBytes.byteLength - 8)],
    ["random binary wrapped in PDF markers", encoder.encode("%PDF-1.7\nrandom\u0000binary\n%%EOF\n")],
    ["xref entry pointing at the wrong object offset", corruptPdfObjectOffset(validPdfBytes)]
  ])("rejects %s", async (_label, bytes) => {
    await expect(inspect(bytes, "application/pdf")).rejects.toMatchObject({ code: "MALFORMED_CONTENT" });
  });
});

describe("BM-008 JPEG corruption matrix", () => {
  const invalidSegmentLength = new Uint8Array([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x01, 0xff, 0xd9
  ]);
  const truncatedMarkerSegment = new Uint8Array([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x42, 0x4d
  ]);
  const randomMarkerWrappedBytes = new Uint8Array([
    0xff, 0xd8, 0xff, 0xdb, 0x00, 0x04, 0x42, 0x4d, 0xff, 0xd9
  ]);
  const missingSof = removeJpegSegment(validJpegBytes, 0xc0);
  const oversizedAxis = mutateJpegFrameDimensions(
    validJpegBytes, maximumEvidenceImageDimension + 1, 1
  );
  const oversizedPixels = mutateJpegFrameDimensions(validJpegBytes, 4_001, 4_000);

  it.each([
    ["QA SOI/body/EOI marker fake", qaMalformedJpegBytes],
    ["SOF with no SOS", qaMissingSosJpegBytes],
    ["valid SOS header with zero entropy data", qaEmptyScanJpegBytes],
    ["fake SOS bytes inside APP0 metadata", qaFakeSosMetadataJpegBytes],
    ["missing SOF before a real SOS", missingSof],
    ["missing EOI", validJpegBytes.subarray(0, validJpegBytes.byteLength - 2)],
    ["invalid segment length", invalidSegmentLength],
    ["truncated marker segment", truncatedMarkerSegment],
    ["truncated entropy-coded scan", qaTruncatedEntropyJpegBytes],
    ["dimension above the per-axis ceiling", oversizedAxis],
    ["pixel count above the decoded-image ceiling", oversizedPixels],
    ["random marker-wrapped bytes", randomMarkerWrappedBytes]
  ])("rejects %s", async (_label, bytes) => {
    await expect(inspect(bytes, "image/jpeg")).rejects.toMatchObject({ code: "MALFORMED_CONTENT" });
  });

  it("rejects an SOS component absent from the active SOF", async () => {
    const unknownScanComponent = validJpegBytes.slice();
    unknownScanComponent[598] = 0x7f;
    await expect(inspect(unknownScanComponent, "image/jpeg")).rejects.toMatchObject({
      code: "MALFORMED_CONTENT"
    });
  });
});

describe("BM-008 PNG corruption matrix", () => {
  const invalidIhdrCrc = mutatePngChunk(validPngBytes, "IHDR", (data) => { data[0] ^= 1; }, false);
  const invalidIdatCrc = mutatePngChunk(validPngBytes, "IDAT", (data) => { data[4] ^= 1; }, false);
  const corruptZlib = mutatePngChunk(validPngBytes, "IDAT", (data) => {
    data[data.byteLength - 1] ^= 1;
  }, true);
  const zeroWidth = mutatePngChunk(validPngBytes, "IHDR", (data) => { data.fill(0, 0, 4); }, true);
  const oversizedWidth = mutatePngChunk(validPngBytes, "IHDR", (data) => {
    Buffer.from(data.buffer, data.byteOffset, 4).writeUInt32BE(maximumEvidenceImageDimension + 1, 0);
  }, true);
  const oversizedPixels = mutatePngChunk(validPngBytes, "IHDR", (data) => {
    const dimension = Math.floor(Math.sqrt(maximumEvidenceImagePixelCount)) + 1;
    const view = Buffer.from(data.buffer, data.byteOffset, 8);
    view.writeUInt32BE(dimension, 0);
    view.writeUInt32BE(dimension, 4);
  }, true);

  it.each([
    ["QA invalid IHDR CRC with no IDAT", qaMalformedPngBytes],
    ["invalid IHDR CRC", invalidIhdrCrc],
    ["invalid IDAT CRC", invalidIdatCrc],
    ["missing IDAT", removePngChunk(validPngBytes, "IDAT")],
    ["corrupt zlib payload with a matching chunk CRC", corruptZlib],
    ["truncated chunk", validPngBytes.subarray(0, validPngBytes.byteLength - 5)],
    ["zero IHDR width with matching CRC", zeroWidth],
    ["dimension above the per-axis ceiling", oversizedWidth],
    ["pixel count above the decoded-image ceiling", oversizedPixels]
  ])("rejects %s", async (_label, bytes) => {
    await expect(inspect(bytes, "image/png")).rejects.toMatchObject({ code: "MALFORMED_CONTENT" });
  });
});

describe("BM-008 CSV and bounded-input behavior", () => {
  it.each([
    ["invalid UTF-8", new Uint8Array([0x66, 0x6f, 0x80, 0x0a])],
    ["binary pretending to be CSV", new Uint8Array([0x41, 0x00, 0x42, 0x01])]
  ])("rejects %s", async (_label, bytes) => {
    await expect(inspect(bytes, "text/csv")).rejects.toMatchObject({ code: "UNSUPPORTED_CONTENT" });
  });

  it("uses actual bytes for size and SHA-256", async () => {
    const sizeMismatch = new EvidenceContentInspector({
      ...declaration(validCsvBytes, "text/csv"), byteSize: validCsvBytes.byteLength + 1
    });
    await expect(async () => {
      for await (const chunk of sizeMismatch.inspect((async function* () { yield validCsvBytes; })())) void chunk;
    }).rejects.toMatchObject({ code: "DECLARED_SIZE_MISMATCH" });

    const hashMismatch = new EvidenceContentInspector({
      ...declaration(validCsvBytes, "text/csv"), sha256: "0".repeat(64)
    });
    await expect(async () => {
      for await (const chunk of hashMismatch.inspect((async function* () { yield validCsvBytes; })())) void chunk;
    }).rejects.toMatchObject({ code: "DECLARED_HASH_MISMATCH" });
  });

  it("rejects zero bytes and more than the 20 MiB compressed-input ceiling", async () => {
    const empty = new EvidenceContentInspector({
      filename: "empty.csv", mediaType: "text/csv", byteSize: 1,
      sha256: "0".repeat(64), purpose: "entry_attachment"
    });
    await expect(empty.finalize()).rejects.toMatchObject({ code: "EMPTY_CONTENT" });

    const chunk = new Uint8Array(64 * 1024).fill(65);
    const oversized = new EvidenceContentInspector({
      filename: "large.csv", mediaType: "text/csv", byteSize: maximumEvidenceByteSize,
      sha256: "0".repeat(64), purpose: "entry_attachment"
    });
    expect(() => {
      for (let bytes = 0; bytes <= maximumEvidenceByteSize; bytes += chunk.byteLength) oversized.observe(chunk);
    }).toThrowError(expect.objectContaining({ code: "CONTENT_TOO_LARGE" }));
  });

  it("streams the full 20 MiB CSV boundary without a whole-body parser buffer", async () => {
    const chunk = new Uint8Array(64 * 1024).fill(65);
    const chunkCount = maximumEvidenceByteSize / chunk.byteLength;
    const digest = createHash("sha256");
    for (let index = 0; index < chunkCount; index += 1) digest.update(chunk);
    const inspector = new EvidenceContentInspector({
      filename: "large-synthetic.csv", mediaType: "text/csv", byteSize: maximumEvidenceByteSize,
      sha256: digest.digest("hex"), purpose: "entry_attachment"
    });
    let observed = 0;
    for await (const item of inspector.inspect((async function* () {
      for (let index = 0; index < chunkCount; index += 1) yield chunk;
    })())) observed += item.byteLength;
    expect(observed).toBe(maximumEvidenceByteSize);
    await expect(inspector.finalize()).resolves.toMatchObject({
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

  it("normalizes parser failures without leaking parser or path details", async () => {
    await expect(inspect(qaMalformedPdfBytes, "application/pdf")).rejects.toEqual(
      expect.objectContaining({
        name: "EvidenceContentError",
        code: "MALFORMED_CONTENT",
        message: "PDF content is structurally invalid."
      })
    );
    await inspect(qaMalformedPdfBytes, "application/pdf").catch((error: unknown) => {
      expect(error).toBeInstanceOf(EvidenceContentError);
      expect(String(error)).not.toMatch(/pdfjs|node_modules|private|\\|\//iu);
    });
  });
});

describe("Safe Drop and Payout photos: structural JPEG check without decoding every pixel", () => {
  async function quick(bytes: Uint8Array) {
    const inspector = new EvidenceContentInspector(declaration(bytes, "image/jpeg"), { decodePixels: false });
    for await (const chunk of inspector.inspect((async function* () { yield bytes; })())) expect(chunk.byteLength).toBeGreaterThan(0);
    return inspector.finalize();
  }
  it("accepts well-formed JPEGs", async () => {
    for (const bytes of [validJpegBytes, validProgressiveJpegBytes, validRestartJpegBytes, validJpegWithMarkerFillBytes]) {
      await expect(quick(bytes)).resolves.toMatchObject({ actualMediaType: "image/jpeg", status: "clean" });
    }
  });
  it("still refuses malformed JPEGs, data after the end and oversized frames", async () => {
    const trailing = new Uint8Array([...validJpegBytes, 0x53, 0x45, 0x46, 0x48, 1, 2, 3]);
    const oversized = mutateJpegFrameDimensions(validJpegBytes, maximumEvidenceImageDimension + 1, 1);
    for (const bytes of [qaMalformedJpegBytes, qaMissingSosJpegBytes, qaEmptyScanJpegBytes, qaFakeSosMetadataJpegBytes, trailing, oversized]) {
      await expect(quick(bytes)).rejects.toBeInstanceOf(EvidenceContentError);
    }
  });
});
