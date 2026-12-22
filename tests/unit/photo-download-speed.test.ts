import { createHash } from "node:crypto";
import { mkdtemp, rm, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildPrivateEvidenceObjectKey, createLocalPrivateObjectStorage, forgetVerifiedPrivateObjects, PrivateObjectIntegrityError
} from "../../packages/integrations/src/index.js";
import {
  cachedThumbnail, forgetThumbnails, rememberThumbnail, thumbnailEtag, thumbnailNotModified, thumbnailResponse
} from "../../apps/web/lib/photo-thumbnail";

// Review H4 (21 Dec 2026): photo downloads read each file twice in 64 KB pieces and rebuilt every small copy.
const tenantId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
const evidenceId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2";
const roots: string[] = [];
afterEach(async () => {
  forgetVerifiedPrivateObjects(); forgetThumbnails();
  await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function stored(bytes: Uint8Array) {
  const root = await mkdtemp(join(tmpdir(), "bm-h4-")); roots.push(root);
  const storage = createLocalPrivateObjectStorage(root);
  const key = buildPrivateEvidenceObjectKey({ tenantId, evidenceId, objectVersion: 1 });
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const put = await storage.put({ tenantId, evidenceId, objectVersion: 1, key, mediaType: "image/jpeg",
    expectedByteSize: BigInt(bytes.byteLength), expectedSha256: sha256, body: (async function* () { yield bytes; })() });
  return { storage, key, sha256, put, path: join(root, key) };
}
async function collect(body: AsyncIterable<Uint8Array>) {
  const parts: Buffer[] = []; let pieces = 0;
  for await (const part of body) { parts.push(Buffer.from(part)); pieces += 1; }
  return { bytes: Buffer.concat(parts), pieces };
}

describe("H4 local storage reads", () => {
  it("sends a 3 MB file in 1 MB pieces instead of 64 KB ones", async () => {
    const bytes = new Uint8Array(3 * 1024 * 1024).map((_, i) => i % 251);
    const { storage, key } = await stored(bytes);
    const opened = await storage.open({ tenantId, evidenceId, objectVersion: 1, key });
    const read = await collect(opened.body);
    expect(read.bytes.equals(Buffer.from(bytes))).toBe(true);
    expect(read.pieces).toBe(3);
  });

  it("checks the digest again when the file changed under the same name", async () => {
    const bytes = new TextEncoder().encode("first photo bytes");
    const { storage, key, path } = await stored(bytes);
    await collect((await storage.open({ tenantId, evidenceId, objectVersion: 1, key })).body);
    const before = await stat(path);
    // Same size, different bytes, same modification time put back: the status-change time still moves.
    await writeFile(path, "FIRST photo bytes");
    await utimes(path, before.atime, before.mtime);
    const reopened = await storage.open({ tenantId, evidenceId, objectVersion: 1, key });
    expect(reopened.sha256).not.toBe(createHash("sha256").update(bytes).digest("hex"));
  });

  it("reads a part of a file from its first byte and still reports the whole file", async () => {
    const bytes = new TextEncoder().encode("0123456789abcdef");
    const { storage, key, sha256 } = await stored(bytes);
    const opened = await storage.open({ tenantId, evidenceId, objectVersion: 1, key, start: 10n });
    expect(opened.byteSize).toBe(16n);
    expect(opened.sha256).toBe(sha256);
    expect((await collect(opened.body)).bytes.toString()).toBe("abcdef");
    await expect(storage.open({ tenantId, evidenceId, objectVersion: 1, key, start: 16n })).rejects.toBeInstanceOf(PrivateObjectIntegrityError);
    await expect(storage.open({ tenantId, evidenceId, objectVersion: 1, key, start: -1n })).rejects.toThrow(/negative/u);
  });
});

describe("H4 small copies", () => {
  const item = { tenantId, objectId: evidenceId, objectVersion: 2, sha256: "c".repeat(64) };

  it("keeps a made copy for the same photo version only", () => {
    rememberThumbnail(item, Buffer.from("small"));
    expect(cachedThumbnail(item)?.toString()).toBe("small");
    expect(cachedThumbnail({ ...item, objectVersion: 3 })).toBeUndefined();
    expect(cachedThumbnail({ ...item, tenantId: "dddddddd-dddd-4ddd-8ddd-ddddddddddd4" })).toBeUndefined();
  });

  it("stays within its memory limit by dropping the oldest copies", () => {
    const big = Buffer.alloc(3 * 1024 * 1024);
    for (let version = 1; version <= 20; version += 1) rememberThumbnail({ ...item, objectVersion: version }, big);
    expect(cachedThumbnail({ ...item, objectVersion: 1 })).toBeUndefined();
    expect(cachedThumbnail({ ...item, objectVersion: 20 })).toBeDefined();
  });

  it("lets the phone keep the copy but ask again every time", () => {
    const response = thumbnailResponse(Buffer.from("small"), {}, item);
    expect(response.headers.get("cache-control")).toBe("private, no-cache");
    expect(response.headers.get("etag")).toBe(thumbnailEtag(item));
    expect(response.headers.get("content-security-policy")).toContain("sandbox");
  });

  it("answers 304 only for the same photo version", () => {
    const ask = (tag: string) => new Request("http://x/p?thumb=1", { headers: { "if-none-match": tag } });
    expect(thumbnailNotModified(ask(thumbnailEtag(item)), item)?.status).toBe(304);
    expect(thumbnailNotModified(ask(`W/${thumbnailEtag(item)}, "other"`), item)?.status).toBe(304);
    expect(thumbnailNotModified(ask(thumbnailEtag({ ...item, objectVersion: 3 })), item)).toBeNull();
    expect(thumbnailNotModified(new Request("http://x/p?thumb=1"), item)).toBeNull();
  });
});
