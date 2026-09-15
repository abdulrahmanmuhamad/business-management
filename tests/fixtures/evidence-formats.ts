const encoder = new TextEncoder();

function binary(base64: string): Uint8Array {
  return new Uint8Array(Buffer.from(base64, "base64"));
}

function buildPdf(): Uint8Array {
  const header = "%PDF-1.4\n%\u00e2\u00e3\u00cf\u00d3\n";
  const objects = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 1 1] /Contents 4 0 R >>\nendobj\n",
    "4 0 obj\n<< /Length 0 >>\nstream\n\nendstream\nendobj\n"
  ];
  const offsets: number[] = [];
  let body = header;
  for (const object of objects) {
    offsets.push(Buffer.byteLength(body, "latin1"));
    body += object;
  }
  const xrefOffset = Buffer.byteLength(body, "latin1");
  body += "xref\n0 5\n0000000000 65535 f \n";
  body += offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("");
  body += `trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return new Uint8Array(Buffer.from(body, "latin1"));
}

export const validPdfBytes = buildPdf();

// jpeg-js encoded once from a single opaque RGB pixel (0x12, 0x34, 0x56).
export const validJpegBytes = binary(
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wCEAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRQBAwQEBQQFCQUFCRQNCw0UFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFP/AABEIAAEAAQMBEQACEQEDEQH/xAGiAAABBQEBAQEBAQAAAAAAAAAAAQIDBAUGBwgJCgsQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+gEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoLEQACAQIEBAMEBwUEBAABAncAAQIDEQQFITEGEkFRB2FxEyIygQgUQpGhscEJIzNS8BVictEKFiQ04SXxFxgZGiYnKCkqNTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqCg4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2dri4+Tl5ufo6ery8/T19vf4+fr/2gAMAwEAAhEDEQA/APiSvvT4o//Z"
);

// pngjs encoded once from the same opaque RGB pixel. It contains a valid
// IHDR, CRC-checked IDAT zlib stream, and IEND.
export const validPngBytes = binary(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4AWMQMgn7DwAClAGc7yvFrQAAAABJRU5ErkJggg=="
);

export const validCsvBytes = encoder.encode("name,value\nsynthetic,42\n");

export const qaMalformedPdfBytes = encoder.encode(
  "%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\nrandom wrapped content\n%%EOF\n"
);

export const qaMalformedJpegBytes = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x42, 0x4d, 0xff, 0xd9
]);

// Correct signature plus an IHDR-shaped chunk whose CRC is deliberately zero;
// there is no IDAT image stream before the superficial IEND ending.
export const qaMalformedPngBytes = new Uint8Array([
  137, 80, 78, 71, 13, 10, 26, 10,
  0, 0, 0, 13, 73, 72, 68, 82,
  0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0,
  0, 0, 0, 0,
  0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130
]);

export function replacePdfStartXref(bytes: Uint8Array, value: number): Uint8Array {
  const text = Buffer.from(bytes).toString("latin1");
  return new Uint8Array(Buffer.from(
    text.replace(/startxref\n[0-9]+\n%%EOF/u, `startxref\n${value}\n%%EOF`),
    "latin1"
  ));
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

interface PngChunk {
  readonly offset: number;
  readonly length: number;
  readonly type: string;
}

function findPngChunk(bytes: Uint8Array, selectedType: string): PngChunk {
  let offset = 8;
  while (offset + 12 <= bytes.byteLength) {
    const length = Buffer.from(bytes.buffer, bytes.byteOffset + offset, 4).readUInt32BE(0);
    const type = Buffer.from(bytes.subarray(offset + 4, offset + 8)).toString("ascii");
    if (type === selectedType) return { offset, length, type };
    offset += length + 12;
  }
  throw new Error(`PNG fixture does not contain ${selectedType}.`);
}

export function mutatePngChunk(
  bytes: Uint8Array,
  type: "IHDR" | "IDAT",
  mutate: (data: Uint8Array) => void,
  updateCrc: boolean
): Uint8Array {
  const result = bytes.slice();
  const chunk = findPngChunk(result, type);
  const data = result.subarray(chunk.offset + 8, chunk.offset + 8 + chunk.length);
  mutate(data);
  if (updateCrc) {
    const crcInput = result.subarray(chunk.offset + 4, chunk.offset + 8 + chunk.length);
    Buffer.from(result.buffer, result.byteOffset + chunk.offset + 8 + chunk.length, 4)
      .writeUInt32BE(crc32(crcInput), 0);
  }
  return result;
}

export function removePngChunk(bytes: Uint8Array, type: "IDAT"): Uint8Array {
  const chunk = findPngChunk(bytes, type);
  return new Uint8Array(Buffer.concat([
    Buffer.from(bytes.subarray(0, chunk.offset)),
    Buffer.from(bytes.subarray(chunk.offset + chunk.length + 12))
  ]));
}
