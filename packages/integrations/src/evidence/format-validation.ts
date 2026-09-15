import * as jpeg from "jpeg-js";
import { inflateSync } from "node:zlib";
import { getDocument, VerbosityLevel } from "pdfjs-dist/legacy/build/pdf.mjs";
import { PNG } from "pngjs";
import type { EvidenceMediaType } from "@bm/domain";

export const maximumEvidenceImageDimension = 8_192;
export const maximumEvidenceImagePixelCount = 16_000_000;
export const maximumEvidenceDecodedImageByteCount = 128 * 1024 * 1024;

const jpegDecoderMemoryLimitMegabytes = 128;
const pdfTailInspectionByteCount = 4_096;

export class StructuralEvidenceError extends Error {
  public constructor(public readonly format: "PDF" | "JPEG" | "PNG") {
    super(`${format}_STRUCTURE_INVALID`);
    this.name = "StructuralEvidenceError";
  }
}

function ascii(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("latin1");
}

function startsWithAscii(bytes: Uint8Array, offset: number, expected: string): boolean {
  if (offset < 0 || offset + expected.length > bytes.byteLength) return false;
  for (let index = 0; index < expected.length; index += 1) {
    if (bytes[offset + index] !== expected.charCodeAt(index)) return false;
  }
  return true;
}

function readPdfLine(bytes: Uint8Array, initialOffset: number): {
  readonly line: string;
  readonly nextOffset: number;
} {
  let end = initialOffset;
  while (end < bytes.byteLength && bytes[end] !== 0x0a && bytes[end] !== 0x0d) end += 1;
  let nextOffset = end;
  if (bytes[nextOffset] === 0x0d) nextOffset += 1;
  if (bytes[nextOffset] === 0x0a) nextOffset += 1;
  return { line: ascii(bytes.subarray(initialOffset, end)).trim(), nextOffset };
}

function skipPdfWhitespace(bytes: Uint8Array, initialOffset: number): number {
  let offset = initialOffset;
  while (offset < bytes.byteLength && [0x00, 0x09, 0x0a, 0x0c, 0x0d, 0x20]
    .includes(bytes[offset] ?? -1)) offset += 1;
  return offset;
}

function validateClassicPdfCrossReference(bytes: Uint8Array, crossReferenceOffset: number): void {
  let offset = crossReferenceOffset + 4;
  let subsectionCount = 0;
  while (offset < bytes.byteLength) {
    offset = skipPdfWhitespace(bytes, offset);
    if (startsWithAscii(bytes, offset, "trailer")) {
      if (subsectionCount === 0) throw new StructuralEvidenceError("PDF");
      return;
    }
    const subsection = readPdfLine(bytes, offset);
    const header = /^([0-9]+)[\x00\x09\x0c\x20]+([0-9]+)$/u.exec(subsection.line);
    if (header === null || header[1] === undefined || header[2] === undefined) {
      throw new StructuralEvidenceError("PDF");
    }
    const firstObject = Number(header[1]);
    const entryCount = Number(header[2]);
    if (!Number.isSafeInteger(firstObject) || !Number.isSafeInteger(entryCount) ||
        firstObject < 0 || entryCount < 1 || firstObject + entryCount > 10_000_000) {
      throw new StructuralEvidenceError("PDF");
    }
    offset = subsection.nextOffset;
    for (let entryIndex = 0; entryIndex < entryCount; entryIndex += 1) {
      const entryLine = readPdfLine(bytes, offset);
      const entry = /^([0-9]{10})[\x00\x09\x0c\x20]+([0-9]{5})[\x00\x09\x0c\x20]+([fn])(?:[\x00\x09\x0c\x20].*)?$/u.exec(entryLine.line);
      if (entry === null || entry[1] === undefined || entry[2] === undefined ||
          entry[3] === undefined) {
        throw new StructuralEvidenceError("PDF");
      }
      if (entry[3] === "n") {
        const objectOffset = Number(entry[1]);
        const generation = Number(entry[2]);
        const objectNumber = firstObject + entryIndex;
        if (!Number.isSafeInteger(objectOffset) || objectOffset < 1 || objectOffset >= bytes.byteLength ||
            !Number.isSafeInteger(generation)) {
          throw new StructuralEvidenceError("PDF");
        }
        const objectHeader = ascii(bytes.subarray(objectOffset, Math.min(bytes.byteLength, objectOffset + 80)));
        const expectedHeader = new RegExp(
          `^${objectNumber}[\\x00\\x09\\x0a\\x0c\\x0d\\x20]+${generation}` +
          "[\\x00\\x09\\x0a\\x0c\\x0d\\x20]+obj\\b",
          "u"
        );
        if (!expectedHeader.test(objectHeader)) throw new StructuralEvidenceError("PDF");
      }
      offset = entryLine.nextOffset;
    }
    subsectionCount += 1;
  }
  throw new StructuralEvidenceError("PDF");
}

function validatePdfFinalCrossReference(bytes: Uint8Array): void {
  const tailOffset = Math.max(0, bytes.byteLength - pdfTailInspectionByteCount);
  const tail = ascii(bytes.subarray(tailOffset));
  const finalStructure = /startxref[\x00\x09\x0a\x0c\x0d\x20]+([0-9]+)[\x00\x09\x0a\x0c\x0d\x20]+%%EOF[\x00\x09\x0a\x0c\x0d\x20]*$/u.exec(tail);
  if (finalStructure === null || finalStructure[1] === undefined) {
    throw new StructuralEvidenceError("PDF");
  }

  const crossReferenceOffset = Number(finalStructure[1]);
  if (!Number.isSafeInteger(crossReferenceOffset) || crossReferenceOffset < 1 ||
      crossReferenceOffset >= bytes.byteLength) {
    throw new StructuralEvidenceError("PDF");
  }
  if (startsWithAscii(bytes, crossReferenceOffset, "xref")) {
    validateClassicPdfCrossReference(bytes, crossReferenceOffset);
    return;
  }

  // PDF 1.5+ may point at an indirect cross-reference stream instead of a
  // classic xref table. PDF.js performs the actual stream and object parsing;
  // this bounded check only prevents its repair mode from rescuing a bogus
  // startxref pointer.
  const candidate = ascii(bytes.subarray(
    crossReferenceOffset,
    Math.min(bytes.byteLength, crossReferenceOffset + 65_536)
  ));
  const objectHeader = /^[0-9]+[\x00\x09\x0a\x0c\x0d\x20]+[0-9]+[\x00\x09\x0a\x0c\x0d\x20]+obj\b/u.exec(candidate);
  const streamIndex = candidate.indexOf("stream");
  const xrefTypeIndex = candidate.search(/\/Type[\x00\x09\x0a\x0c\x0d\x20]*\/XRef\b/u);
  if (objectHeader === null || streamIndex < 0 || xrefTypeIndex < objectHeader[0].length ||
      xrefTypeIndex > streamIndex) {
    throw new StructuralEvidenceError("PDF");
  }
}

async function validatePdf(bytes: Uint8Array): Promise<void> {
  validatePdfFinalCrossReference(bytes);
  const loadingTask = getDocument({
    data: bytes,
    disableFontFace: true,
    maxImageSize: maximumEvidenceImagePixelCount,
    stopAtErrors: true,
    useWorkerFetch: false,
    verbosity: VerbosityLevel.ERRORS
  });
  try {
    const document = await loadingTask.promise;
    if (!Number.isSafeInteger(document.numPages) || document.numPages < 1) {
      throw new StructuralEvidenceError("PDF");
    }
    // Resolving the first and last pages forces the catalog and page tree to
    // resolve without requiring text extraction, content decoding, or render.
    await document.getPage(1);
    if (document.numPages > 1) await document.getPage(document.numPages);
  } catch {
    throw new StructuralEvidenceError("PDF");
  } finally {
    await loadingTask.destroy().catch(() => undefined);
  }
}

function validateJpeg(bytes: Uint8Array): void {
  if (bytes.byteLength < 4 || bytes[bytes.byteLength - 2] !== 0xff ||
      bytes[bytes.byteLength - 1] !== 0xd9) {
    throw new StructuralEvidenceError("JPEG");
  }
  try {
    const decoded = jpeg.decode(bytes, {
      formatAsRGBA: false,
      maxMemoryUsageInMB: jpegDecoderMemoryLimitMegabytes,
      maxResolutionInMP: maximumEvidenceImagePixelCount / 1_000_000,
      tolerantDecoding: false,
      useTArray: true
    });
    if (!Number.isSafeInteger(decoded.width) || !Number.isSafeInteger(decoded.height) ||
        decoded.width < 1 || decoded.height < 1 ||
        decoded.width > maximumEvidenceImageDimension ||
        decoded.height > maximumEvidenceImageDimension ||
        decoded.width > Math.floor(maximumEvidenceImagePixelCount / decoded.height) ||
        decoded.data.byteLength !== decoded.width * decoded.height * 3) {
      throw new StructuralEvidenceError("JPEG");
    }
  } catch {
    throw new StructuralEvidenceError("JPEG");
  }
}

interface PngHeader {
  readonly width: number;
  readonly height: number;
  readonly bitDepth: number;
  readonly colorType: number;
  readonly interlace: number;
}

function readPngHeader(bytes: Uint8Array): PngHeader {
  if (bytes.byteLength < 33 || !startsWithAscii(bytes, 12, "IHDR") ||
      Buffer.from(bytes.buffer, bytes.byteOffset + 8, 4).readUInt32BE(0) !== 13) {
    throw new StructuralEvidenceError("PNG");
  }
  const header = Buffer.from(bytes.buffer, bytes.byteOffset + 16, 13);
  const width = header.readUInt32BE(0);
  const height = header.readUInt32BE(4);
  const bitDepth = header[8];
  const colorType = header[9];
  const validDepth = colorType === 0 ? [1, 2, 4, 8, 16].includes(bitDepth ?? -1) :
    colorType === 2 ? bitDepth === 8 || bitDepth === 16 :
    colorType === 3 ? [1, 2, 4, 8].includes(bitDepth ?? -1) :
    colorType === 4 || colorType === 6 ? bitDepth === 8 || bitDepth === 16 : false;
  if (width < 1 || height < 1 || width > maximumEvidenceImageDimension ||
      height > maximumEvidenceImageDimension ||
      width > Math.floor(maximumEvidenceImagePixelCount / height) || !validDepth ||
      header[10] !== 0 || header[11] !== 0 || (header[12] !== 0 && header[12] !== 1)) {
    throw new StructuralEvidenceError("PNG");
  }
  return {
    width,
    height,
    bitDepth: bitDepth ?? -1,
    colorType: colorType ?? -1,
    interlace: header[12] ?? -1
  };
}

function validatePngChunkEnvelope(bytes: Uint8Array): readonly Uint8Array[] {
  let offset = 8;
  let chunkIndex = 0;
  let idatCount = 0;
  let idatSequenceEnded = false;
  let seenPalette = false;
  const imageData: Uint8Array[] = [];
  while (offset < bytes.byteLength) {
    if (offset + 12 > bytes.byteLength) throw new StructuralEvidenceError("PNG");
    const chunkLength = Buffer.from(bytes.buffer, bytes.byteOffset + offset, 4).readUInt32BE(0);
    const end = offset + 12 + chunkLength;
    if (!Number.isSafeInteger(end) || end > bytes.byteLength) {
      throw new StructuralEvidenceError("PNG");
    }
    const type = ascii(bytes.subarray(offset + 4, offset + 8));
    if (!/^[A-Za-z]{4}$/u.test(type)) throw new StructuralEvidenceError("PNG");
    if (chunkIndex === 0 && (type !== "IHDR" || chunkLength !== 13)) {
      throw new StructuralEvidenceError("PNG");
    }
    if (chunkIndex > 0 && type === "IHDR") throw new StructuralEvidenceError("PNG");
    if (type === "PLTE") {
      if (idatCount > 0 || seenPalette) throw new StructuralEvidenceError("PNG");
      seenPalette = true;
    } else if (type === "IDAT") {
      if (idatSequenceEnded) throw new StructuralEvidenceError("PNG");
      idatCount += 1;
      imageData.push(bytes.subarray(offset + 8, offset + 8 + chunkLength));
    } else if (idatCount > 0 && type !== "IEND") {
      idatSequenceEnded = true;
    }
    if (type === "IEND") {
      if (chunkLength !== 0 || idatCount === 0 || end !== bytes.byteLength) {
        throw new StructuralEvidenceError("PNG");
      }
      return imageData;
    }
    // Unknown critical chunks are not safely interpretable. Ancillary chunks
    // (lowercase first byte) remain available to the mature decoder.
    if (!["IHDR", "PLTE", "IDAT"].includes(type) && type.charCodeAt(0) >= 65 &&
        type.charCodeAt(0) <= 90) {
      throw new StructuralEvidenceError("PNG");
    }
    offset = end;
    chunkIndex += 1;
  }
  throw new StructuralEvidenceError("PNG");
}

function pngPassSize(
  width: number,
  height: number,
  bitsPerPixel: number,
  xStart: number,
  yStart: number,
  xStep: number,
  yStep: number
): number {
  if (width <= xStart || height <= yStart) return 0;
  const passWidth = Math.ceil((width - xStart) / xStep);
  const passHeight = Math.ceil((height - yStart) / yStep);
  return passHeight * (1 + Math.ceil(passWidth * bitsPerPixel / 8));
}

function expectedPngInflatedByteSize(header: PngHeader): number {
  const channels = new Map<number, number>([[0, 1], [2, 3], [3, 1], [4, 2], [6, 4]])
    .get(header.colorType);
  if (channels === undefined) throw new StructuralEvidenceError("PNG");
  const bitsPerPixel = channels * header.bitDepth;
  if (header.interlace === 0) {
    return header.height * (1 + Math.ceil(header.width * bitsPerPixel / 8));
  }
  const passes = [
    [0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4],
    [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]
  ] as const;
  return passes.reduce((total, [xStart, yStart, xStep, yStep]) => total + pngPassSize(
    header.width, header.height, bitsPerPixel, xStart, yStart, xStep, yStep
  ), 0);
}

function validatePng(bytes: Uint8Array): void {
  const expected = readPngHeader(bytes);
  const imageDataChunks = validatePngChunkEnvelope(bytes);
  try {
    const expectedInflatedByteSize = expectedPngInflatedByteSize(expected);
    if (expectedInflatedByteSize < 1 ||
        expectedInflatedByteSize > maximumEvidenceDecodedImageByteCount) {
      throw new StructuralEvidenceError("PNG");
    }
    const inflated = inflateSync(Buffer.concat(imageDataChunks.map((chunk) => Buffer.from(chunk))), {
      maxOutputLength: maximumEvidenceDecodedImageByteCount
    });
    if (inflated.byteLength !== expectedInflatedByteSize) throw new StructuralEvidenceError("PNG");
    const decoded = PNG.sync.read(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), {
      checkCRC: true,
      skipRescale: false
    });
    if (decoded.width !== expected.width || decoded.height !== expected.height ||
        decoded.data.byteLength !== expected.width * expected.height * 4) {
      throw new StructuralEvidenceError("PNG");
    }
  } catch {
    throw new StructuralEvidenceError("PNG");
  }
}

export async function validateEvidenceBinaryFormat(
  mediaType: Exclude<EvidenceMediaType, "text/csv">,
  bytes: Uint8Array
): Promise<void> {
  switch (mediaType) {
    case "application/pdf":
      await validatePdf(bytes);
      return;
    case "image/jpeg":
      validateJpeg(bytes);
      return;
    case "image/png":
      validatePng(bytes);
  }
}
