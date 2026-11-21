import { crc32 } from "node:zlib";

/**
 * A small streaming .zip writer (owner, 21 Nov 2026: the accountant's month package). Files are stored, not compressed:
 * Excel files are already zipped inside and photos and PDFs do not shrink. Sizes and checksums follow each file (a data
 * descriptor), so a photo streams straight from storage without being held in memory. No ZIP64: a package must stay under
 * 4 GB and 65,535 files, which the caller checks before it starts.
 */
export interface ZipEntry {
  readonly name: string;
  readonly modified?: Date;
  readonly data: Uint8Array | AsyncIterable<Uint8Array>;
}

export const zipLimits = { bytes: 0xffff_fff0 - 64 * 1024 * 1024, files: 65_000 } as const;

const enc = new TextEncoder();

function dosTime(d: Date): { time: number; date: number } {
  const year = Math.min(Math.max(d.getFullYear(), 1980), 2107);
  return { time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate() };
}

function header(size: number, fill: (v: DataView) => void, name?: Uint8Array): Uint8Array {
  const out = new Uint8Array(size + (name?.length ?? 0));
  fill(new DataView(out.buffer));
  if (name) out.set(name, size);
  return out;
}

/** The bytes of a .zip holding the entries, in order. Names use "/" for folders and are written as UTF-8. */
export async function* zipChunks(entries: AsyncIterable<ZipEntry> | Iterable<ZipEntry>): AsyncGenerator<Uint8Array> {
  const central: Uint8Array[] = [];
  let offset = 0, count = 0;
  const FLAGS = 0x0808; // data descriptor follows + UTF-8 names
  for await (const entry of entries) {
    if (++count > zipLimits.files) throw new Error("Too many files for one package.");
    const name = enc.encode(entry.name), { time, date } = dosTime(entry.modified ?? new Date());
    const start = offset;
    const local = header(30, v => {
      v.setUint32(0, 0x04034b50, true); v.setUint16(4, 20, true); v.setUint16(6, FLAGS, true); v.setUint16(8, 0, true);
      v.setUint16(10, time, true); v.setUint16(12, date, true); v.setUint16(26, name.length, true);
    }, name);
    yield local; offset += local.length;
    let crc = 0, size = 0;
    const chunks = entry.data instanceof Uint8Array ? [entry.data] : entry.data;
    for await (const chunk of chunks) {
      if (chunk.length === 0) continue;
      crc = crc32(chunk, crc); size += chunk.length; offset += chunk.length;
      if (offset > zipLimits.bytes) throw new Error("The package is too large.");
      yield chunk;
    }
    const descriptor = header(16, v => {
      v.setUint32(0, 0x08074b50, true); v.setUint32(4, crc >>> 0, true); v.setUint32(8, size, true); v.setUint32(12, size, true);
    });
    yield descriptor; offset += descriptor.length;
    central.push(header(46, v => {
      v.setUint32(0, 0x02014b50, true); v.setUint16(4, 20, true); v.setUint16(6, 20, true); v.setUint16(8, FLAGS, true);
      v.setUint16(10, 0, true); v.setUint16(12, time, true); v.setUint16(14, date, true); v.setUint32(16, crc >>> 0, true);
      v.setUint32(20, size, true); v.setUint32(24, size, true); v.setUint16(28, name.length, true); v.setUint32(42, start, true);
    }, name));
  }
  const cdStart = offset;
  let cdSize = 0;
  for (const c of central) { yield c; cdSize += c.length; }
  yield header(22, v => {
    v.setUint32(0, 0x06054b50, true); v.setUint16(8, count, true); v.setUint16(10, count, true);
    v.setUint32(12, cdSize, true); v.setUint32(16, cdStart, true);
  });
}

/** A file or folder name that is safe in a .zip on Windows, macOS and Linux. */
export function zipSafe(name: string, max = 80): string {
  const clean = name.normalize("NFC").replace(/[\u0000-\u001f<>:"/\\|?*]+/gu, " ").replace(/\s+/gu, " ").trim().replace(/^\.+|\.+$/gu, "");
  return clean.slice(0, max).trim() || "File";
}

/** Keeps names unique inside the package: "Receipt.jpg", "Receipt (2).jpg", … */
export function uniqueNames(): (path: string) => string {
  const used = new Set<string>();
  return path => {
    const dot = path.lastIndexOf("."), slash = path.lastIndexOf("/");
    const [stem, ext] = dot > slash + 1 ? [path.slice(0, dot), path.slice(dot)] : [path, ""];
    let out = path, n = 2;
    while (used.has(out.toLowerCase())) out = `${stem} (${n++})${ext}`;
    used.add(out.toLowerCase());
    return out;
  };
}
