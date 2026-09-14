import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildPrivateEvidenceObjectKey,
  createLocalPrivateObjectStorage,
  PrivateObjectConflictError,
  PrivateObjectIntegrityError
} from "../../packages/integrations/src/index.js";

const tenantId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
const evidenceId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2";
const roots: string[] = [];

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "bm008-private-storage-"));
  roots.push(value);
  return value;
}

function chunks(bytes: Uint8Array, size = 3): AsyncIterable<Uint8Array> {
  return (async function* () {
    for (let offset = 0; offset < bytes.byteLength; offset += size) {
      yield bytes.subarray(offset, Math.min(offset + size, bytes.byteLength));
    }
  })();
}

async function collect(body: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let length = 0;
  for await (const part of body) { parts.push(part); length += part.byteLength; }
  const result = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) { result.set(part, offset); offset += part.byteLength; }
  return result;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("BM-008 local private object adapter", () => {
  it("requires an explicit absolute isolated root", () => {
    expect(() => createLocalPrivateObjectStorage("relative/private-objects")).toThrow(/absolute/iu);
  });

  it("streams immutable bytes to the canonical key and streams them back", async () => {
    const storage = createLocalPrivateObjectStorage(await root());
    const key = buildPrivateEvidenceObjectKey({ tenantId, evidenceId, objectVersion: 1 });
    const bytes = new TextEncoder().encode("synthetic private evidence");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    await expect(storage.put({
      tenantId, evidenceId, objectVersion: 1, key, mediaType: "text/csv",
      expectedByteSize: BigInt(bytes.byteLength), expectedSha256: sha256, body: chunks(bytes)
    })).resolves.toEqual({
      provider: "local-private", key, providerObjectVersion: `sha256:${sha256}`,
      byteSize: BigInt(bytes.byteLength), sha256
    });
    const opened = await storage.open({ tenantId, evidenceId, objectVersion: 1, key });
    expect(opened).toMatchObject({ byteSize: BigInt(bytes.byteLength), sha256 });
    expect(await collect(opened.body)).toEqual(bytes);
  });

  it("makes an identical retry converge without replacing the authoritative object", async () => {
    const storage = createLocalPrivateObjectStorage(await root());
    const key = buildPrivateEvidenceObjectKey({ tenantId, evidenceId, objectVersion: 1 });
    const bytes = new TextEncoder().encode("same immutable bytes");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const write = () => storage.put({
      tenantId, evidenceId, objectVersion: 1, key, mediaType: "text/csv",
      expectedByteSize: BigInt(bytes.byteLength), expectedSha256: sha256, body: chunks(bytes, 1)
    });
    expect(await write()).toEqual(await write());
  });

  it("rejects changed bytes at an existing immutable key", async () => {
    const storage = createLocalPrivateObjectStorage(await root());
    const key = buildPrivateEvidenceObjectKey({ tenantId, evidenceId, objectVersion: 1 });
    const first = new TextEncoder().encode("first");
    const second = new TextEncoder().encode("other");
    await storage.put({
      tenantId, evidenceId, objectVersion: 1, key, mediaType: "text/csv",
      expectedByteSize: 5n, expectedSha256: createHash("sha256").update(first).digest("hex"), body: chunks(first)
    });
    await expect(storage.put({
      tenantId, evidenceId, objectVersion: 1, key, mediaType: "text/csv",
      expectedByteSize: 5n, expectedSha256: createHash("sha256").update(second).digest("hex"), body: chunks(second)
    })).rejects.toBeInstanceOf(PrivateObjectConflictError);
    expect(await collect((await storage.open({ tenantId, evidenceId, objectVersion: 1, key })).body)).toEqual(first);
  });

  it("does not publish a canonical object after a failed streaming integrity check", async () => {
    const privateRoot = await root();
    const storage = createLocalPrivateObjectStorage(privateRoot);
    const key = buildPrivateEvidenceObjectKey({ tenantId, evidenceId, objectVersion: 1 });
    const bytes = new TextEncoder().encode("actual");
    await expect(storage.put({
      tenantId, evidenceId, objectVersion: 1, key, mediaType: "text/csv",
      expectedByteSize: BigInt(bytes.byteLength), expectedSha256: "0".repeat(64), body: chunks(bytes)
    })).rejects.toBeInstanceOf(PrivateObjectIntegrityError);
    const files = await readdir(privateRoot, { recursive: true });
    expect(files.filter((entry) => entry.endsWith("original") || entry.includes(".upload-"))).toEqual([]);
  });
});
