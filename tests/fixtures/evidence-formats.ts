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

// Pillow/libjpeg encoded once from a 2x2 opaque RGB image with progressive
// scan output. The fixture contains SOF2 and ten SOS segments.
export const validProgressiveJpegBytes = binary(
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wgARCAACAAIDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAf/xAAUAQEAAAAAAAAAAAAAAAAAAAAF/9oADAMBAAIQAxAAAAGehI//xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oACAEBAAEFAn//xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oACAEDAQE/AX//xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oACAECAQE/AX//xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oACAEBAAY/An//xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oACAEBAAE/IX//2gAMAwEAAgADAAAAEPv/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oACAEDAQE/EH//xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oACAECAQE/EH//xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oACAEBAAE/EH//2Q=="
);

// Pillow/libjpeg encoded once with a one-block restart interval. Its entropy
// scan contains both a byte-stuffed FF 00 value and a restart marker.
export const validRestartJpegBytes = binary(
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAoHBwgHBgoICAgLCgoLDhgQDg0NDh0VFhEYIx8lJCIfIiEmKzcvJik0KSEiMEExNDk7Pj4+JS5ESUM8SDc9Pjv/2wBDAQoLCw4NDhwQEBw7KCIoOzs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozv/wAARCAAQACADASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/90ABAAB/9oADAMBAAIRAxEAPwDnND8Ofd+T9K7q20RbbTZpmzHtjOGHYngfqRWPB4ks7c7NNtDckKf30mUQHAwcYyR1z06fjVXxDrGs6vpTWzy+VbTOqmKEbB0556kHB4J71rNVMPGMp6N7J7v5eXnYMH9bnhp1Je6knv8Ahotfvsf/0HCXS9OJN1cIHTgQIQ0mcZA2jpn1OByOam1DxW6aXKumWCpkqFkuG5YdxtU/XueB+WLofhz7vyfpXR6npAgtLeER5eRiwPpgY/r+lKlQw9Oo8Tipczvdt/ovwS+RlTWFw2Bm5PmdrdlrpsvU/9k="
);

// Marker fill before the terminal EOI is valid and must not be mistaken for
// entropy payload or an extra marker.
export const validJpegWithMarkerFillBytes = new Uint8Array(Buffer.concat([
  Buffer.from(validJpegBytes.subarray(0, validJpegBytes.byteLength - 2)),
  Buffer.from([0xff, 0xff, 0xd9])
]));

const baselineJpegSosOffset = 593;
const baselineJpegSosHeaderEnd = 607;

// Independent QA's exact decoder-permissiveness class: complete tables and
// SOF dimensions followed directly by EOI, with no SOS marker at all.
export const qaMissingSosJpegBytes = new Uint8Array(Buffer.concat([
  Buffer.from(validJpegBytes.subarray(0, baselineJpegSosOffset)),
  Buffer.from([0xff, 0xd9])
]));

// A valid SOS header whose entropy-coded scan is empty before immediate EOI.
export const qaEmptyScanJpegBytes = new Uint8Array(Buffer.concat([
  Buffer.from(validJpegBytes.subarray(0, baselineJpegSosHeaderEnd)),
  Buffer.from([0xff, 0xd9])
]));

// The APP0 payload contains marker-looking FF DA bytes, but marker-boundary
// parsing still sees the same missing-SOS structure as the fixture above.
export const qaFakeSosMetadataJpegBytes = (() => {
  const bytes = qaMissingSosJpegBytes.slice();
  bytes[6] = 0xff;
  bytes[7] = 0xda;
  return bytes;
})();

// The scan begins with genuine entropy bytes and then ends without a marker.
export const qaTruncatedEntropyJpegBytes = validJpegBytes.slice(0, baselineJpegSosHeaderEnd + 3);

function findJpegSegment(bytes: Uint8Array, marker: number): { offset: number; length: number } {
  for (let offset = 2; offset + 3 < bytes.byteLength; offset += 1) {
    if (bytes[offset] !== 0xff || bytes[offset + 1] !== marker) continue;
    return {
      offset,
      length: (bytes[offset + 2] ?? 0) * 0x100 + (bytes[offset + 3] ?? 0)
    };
  }
  throw new Error(`JPEG fixture does not contain marker ${marker.toString(16)}.`);
}

export function removeJpegSegment(bytes: Uint8Array, marker: number): Uint8Array {
  const segment = findJpegSegment(bytes, marker);
  return new Uint8Array(Buffer.concat([
    Buffer.from(bytes.subarray(0, segment.offset)),
    Buffer.from(bytes.subarray(segment.offset + 2 + segment.length))
  ]));
}

export function mutateJpegFrameDimensions(
  bytes: Uint8Array,
  width: number,
  height: number
): Uint8Array {
  const result = bytes.slice();
  const frame = [0xc0, 0xc1, 0xc2]
    .map((marker) => {
      try { return findJpegSegment(result, marker); } catch { return undefined; }
    })
    .find((candidate) => candidate !== undefined);
  if (frame === undefined) throw new Error("JPEG fixture does not contain a supported SOF marker.");
  const view = Buffer.from(result.buffer, result.byteOffset + frame.offset + 5, 4);
  view.writeUInt16BE(height, 0);
  view.writeUInt16BE(width, 2);
  return result;
}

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
