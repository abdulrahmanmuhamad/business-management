import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { canonicalMigrationBytes, migrationChecksums } from "../../packages/database/scripts/migration-checksum.mjs";

const original = readFileSync("packages/database/migrations/001_foundation_identity.sql");
const lf = Buffer.from(original.toString("utf8").replaceAll("\r\n", "\n"));
const crlf = Buffer.from(lf.toString("utf8").replaceAll("\n", "\r\n"));
const hash = (source: Buffer) => createHash("sha256").update(source).digest("hex");

describe("R2-01 migration identity", () => {
  it("gives migration 001 LF and CRLF identical identity and preserves old raw history", () => {
    expect(migrationChecksums(lf)).toEqual(migrationChecksums(crlf));
    expect(migrationChecksums(lf)).toEqual({ checksum: hash(lf), legacyCrlfChecksum: hash(crlf) });
    expect(hash(lf)).toBe("b69a3329bd675d4dc2724ee189aef700074fc4a719e8faff0a45cac971b9ba7b");
  });
  it.each([
    ["SQL tokens", lf.toString("utf8").replace("NOLOGIN", "LOGIN")],
    ["whitespace", lf.toString("utf8") + " "],
    ["comments", lf.toString("utf8") + "-- substantive drift\n"],
    ["BOM", "\uFEFF" + lf.toString("utf8")]
  ])("rejects changes to %s under both history representations", (_label, changed) => {
    const checksums = Object.values(migrationChecksums(Buffer.from(changed)));
    expect(checksums).not.toContain(hash(lf));
    expect(checksums).not.toContain(hash(crlf));
  });
  it("preserves all other bytes, including encoding bytes, tabs, spaces and lone CR", () => {
    const input = Buffer.from([0xef, 0xbb, 0xbf, 0xff, 32, 9, 13, 65, 13, 10, 10]);
    expect(canonicalMigrationBytes(input)).toEqual(Buffer.from([0xef, 0xbb, 0xbf, 0xff, 32, 9, 13, 65, 10, 10]));
  });
});
