import { describe, expect, it } from "vitest";
import {
  buildPrivateEvidenceObjectKey,
  digestPrivateObject,
  isCanonicalSha256,
  sha256Bytes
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
});
