import { describe, expect, it } from "vitest";
import {
  buildPrivateEvidenceObjectKey,
  createPrivateObjectStorage,
  digestPrivateObject,
  isCanonicalSha256,
  parsePrivateEvidenceObjectKey,
  validatePrivateEvidenceObjectKey,
  sha256Bytes
} from "../../packages/integrations/src/private-object-storage.js";
import type {
  PrivateObjectKey
} from "../../packages/integrations/src/private-object-storage.js";

const tenantId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
const evidenceId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2";

describe("MG-02 private object boundary", () => {
  it("hashes actual bytes as canonical SHA-256 without binary-float size conversion", async () => {
    const first = new TextEncoder().encode("hel");
    const second = new TextEncoder().encode("lo");
    const chunks = (async function* () { yield first; yield second; })();
    await expect(digestPrivateObject(chunks)).resolves.toEqual({
      byteSize: 5n,
      sha256: "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"
    });
    expect(sha256Bytes(new TextEncoder().encode("hello")))
      .toBe("2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824");
  });

  it("recognizes only the canonical lower-case digest representation", () => {
    const digest = "a".repeat(64);
    expect(isCanonicalSha256(digest)).toBe(true);
    expect(isCanonicalSha256(digest.toUpperCase())).toBe(false);
    expect(isCanonicalSha256("sha256:" + digest)).toBe(false);
    expect(isCanonicalSha256("a".repeat(63))).toBe(false);
  });

  it("builds a tenant/evidence/version key without using an original filename", () => {
    expect(buildPrivateEvidenceObjectKey({ tenantId, evidenceId, objectVersion: 3 })).toBe(
      `tenants/${tenantId}/evidence/${evidenceId}/versions/3/original`
    );
  });

  it.each([
    { tenantId: "../tenant", evidenceId, objectVersion: 1 },
    { tenantId, evidenceId: "..\\evidence", objectVersion: 1 },
    { tenantId: tenantId.toUpperCase(), evidenceId, objectVersion: 1 },
    { tenantId, evidenceId, objectVersion: 0 },
    { tenantId, evidenceId, objectVersion: 1.5 }
  ])("rejects non-canonical or traversal-shaped key input %#", (input) => {
    expect(() => buildPrivateEvidenceObjectKey(input)).toThrow(TypeError);
  });

  it.each([
    "../escape",
    "tenants/%2e%2e/evidence/file",
    "/tenants/absolute/evidence/file",
    "C:\\tenants\\drive\\evidence\\file",
    `tenants/${tenantId}/evidence/${evidenceId}/versions/1/original\u0000`,
    `tenants/${tenantId}/evidence/${evidenceId}/versions/01/original`
  ])("rejects non-canonical stored key %s", (key) => {
    expect(() => parsePrivateEvidenceObjectKey(key)).toThrow(TypeError);
  });

  it("binds a stored key to tenant, evidence and version independently", () => {
    const key = buildPrivateEvidenceObjectKey({ tenantId, evidenceId, objectVersion: 3 });
    expect(validatePrivateEvidenceObjectKey(key, { tenantId, evidenceId, objectVersion: 3 })).toBe(key);
    expect(() => validatePrivateEvidenceObjectKey(key, {
      tenantId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2", evidenceId, objectVersion: 3
    })).toThrow(/authoritative identity/u);
    expect(() => validatePrivateEvidenceObjectKey(key, {
      tenantId, evidenceId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb3", objectVersion: 3
    })).toThrow(/authoritative identity/u);
    expect(() => validatePrivateEvidenceObjectKey(key, { tenantId, evidenceId, objectVersion: 2 }))
      .toThrow(/authoritative identity/u);
  });

  it("revalidates canonical identity immediately before put and open", async () => {
    let puts = 0;
    let opens = 0;
    const adapter: Parameters<typeof createPrivateObjectStorage>[0] = {
      async put(input) {
        puts += 1;
        return {
          provider: "test", key: input.key, byteSize: input.expectedByteSize,
          sha256: input.expectedSha256
        };
      },
      async open() {
        opens += 1;
        return {
          mediaType: "application/pdf", byteSize: 1n, sha256: "a".repeat(64),
          body: (async function* () { yield new Uint8Array([1]); })()
        };
      }
    };
    const storage = createPrivateObjectStorage(adapter);
    const key = buildPrivateEvidenceObjectKey({ tenantId, evidenceId, objectVersion: 1 });
    const body = (async function* () { yield new Uint8Array([1]); })();
    await expect(storage.put({
      tenantId, evidenceId, objectVersion: 1, key, mediaType: "application/pdf",
      expectedByteSize: 1n, expectedSha256: "a".repeat(64), body
    })).resolves.toMatchObject({ key });
    await expect(storage.open({ tenantId, evidenceId, objectVersion: 1, key })).resolves.toMatchObject({ byteSize: 1n });
    expect({ puts, opens }).toEqual({ puts: 1, opens: 1 });

    const forged = `tenants/${tenantId}/evidence/${evidenceId}/versions/2/original` as PrivateObjectKey;
    await expect(storage.put({
      tenantId, evidenceId, objectVersion: 1, key: forged, mediaType: "application/pdf",
      expectedByteSize: 1n, expectedSha256: "a".repeat(64),
      body: (async function* () { yield new Uint8Array([1]); })()
    })).rejects.toThrow(/authoritative identity/u);
    await expect(storage.open({ tenantId, evidenceId, objectVersion: 1, key: forged }))
      .rejects.toThrow(/authoritative identity/u);
    expect({ puts, opens }).toEqual({ puts: 1, opens: 1 });
  });
});
