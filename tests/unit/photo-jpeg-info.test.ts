import { describe, expect, it } from "vitest";
import { jpegInfo } from "../../apps/web/app/photo-upload";

/** A minimal JPEG start: SOI, an optional EXIF APP1 with an orientation tag, then a baseline frame header. */
function jpeg(width: number, height: number, orientation?: number, littleEndian = false): Uint8Array {
  const bytes: number[] = [0xff, 0xd8];
  if (orientation !== undefined) {
    const u16 = (value: number) => littleEndian ? [value & 0xff, value >> 8] : [value >> 8, value & 0xff];
    const u32 = (value: number) => littleEndian ? [value & 0xff, (value >> 8) & 0xff, (value >> 16) & 0xff, value >>> 24] : [value >>> 24, (value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff];
    const tiff = [...(littleEndian ? [0x49, 0x49] : [0x4d, 0x4d]), ...u16(42), ...u32(8), ...u16(1),
      ...u16(0x0112), ...u16(3), ...u32(1), ...u16(orientation), 0, 0, ...u32(0)];
    const body = [0x45, 0x78, 0x69, 0x66, 0, 0, ...tiff];
    bytes.push(0xff, 0xe1, (body.length + 2) >> 8, (body.length + 2) & 0xff, ...body);
  }
  bytes.push(0xff, 0xdb, 0, 4, 0, 0); // a tiny quantisation-table segment before the frame
  bytes.push(0xff, 0xc0, 0, 11, 8, height >> 8, height & 0xff, width >> 8, width & 0xff, 1, 1, 0x11, 0);
  return new Uint8Array(bytes);
}

describe("jpegInfo (photo size read before decoding, Owner 15 Dec 2026)", () => {
  it("reads the size of a plain JPEG", () => {
    expect(jpegInfo(jpeg(8160, 6120))).toEqual({ width: 8160, height: 6120, orientation: 1 });
  });
  it("reads the EXIF orientation, big- and little-endian", () => {
    expect(jpegInfo(jpeg(4032, 3024, 6))).toEqual({ width: 4032, height: 3024, orientation: 6 });
    expect(jpegInfo(jpeg(4032, 3024, 8, true))).toEqual({ width: 4032, height: 3024, orientation: 8 });
  });
  it("returns null for files that are not JPEG or are cut short", () => {
    expect(jpegInfo(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))).toBeNull();
    expect(jpegInfo(jpeg(100, 100).slice(0, 12))).toBeNull();
    expect(jpegInfo(new Uint8Array([]))).toBeNull();
  });
});
