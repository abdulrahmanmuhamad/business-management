import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { OwnerDemoManifestError, readOwnerDemoManifestFile } from "../../apps/web/lib/owner-demo-manifest";

const roots: string[] = [];
const valid = {
  manifestVersion: 1,
  migrationChecksum: "4b58582a5e44ee879549c9ee18c016a568bd36ba1e0be4158b346fe4e429b63b",
  canonicalIdentityVersion: 3,
  canonicalIdentityDigest: "9b026c9f9167c00f119ad2eae741abf52018e8e42702e209923eb9d6516afa00",
  resetAnchor: "2026-09-21T12:00:00.000Z",
  businessDate: "2026-09-21",
  locations: { "00000000-0000-4000-8000-000000001101": {
    timezone: "America/New_York", pncMachineId: null, evidenceId: null,
    employeeMembershipId: null, payrollSubjectId: null, coverage: []
  } }
};

async function fixture(contents?: string) {
  const root = await mkdtemp(resolve(".local", "manifest-unit-"));
  roots.push(root);
  const state = resolve(root, "state");
  const manifestPath = resolve(state, "demo-manifest.json");
  await mkdir(state);
  if (contents !== undefined) await writeFile(manifestPath, contents);
  return { root, manifestPath };
}

afterEach(async () => Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))));

describe("Owner Demo canonical manifest", () => {
  it("loads only the valid canonical state path", async () => {
    const item = await fixture(JSON.stringify(valid));
    await expect(readOwnerDemoManifestFile({ ownedRoot: item.root, manifestPath: item.manifestPath }))
      .resolves.toMatchObject({ businessDate: "2026-09-21", canonicalIdentityDigest: valid.canonicalIdentityDigest });
  });

  it.each([
    ["missing", undefined],
    ["malformed", "{not-json"],
    ["stale", JSON.stringify({ ...valid, canonicalIdentityDigest: "0".repeat(64) })]
  ])("rejects %s manifest state with one bounded error", async (_label, contents) => {
    const item = await fixture(contents);
    await expect(readOwnerDemoManifestFile({ ownedRoot: item.root, manifestPath: item.manifestPath }))
      .rejects.toEqual(expect.objectContaining<Partial<OwnerDemoManifestError>>({
        code: "OWNER_DEMO_MANIFEST_UNAVAILABLE",
        userMessage: expect.stringContaining("run the documented reset") as unknown as string
      }));
  });

  it("rejects a path outside the owned canonical state location", async () => {
    const item = await fixture(JSON.stringify(valid));
    const outside = resolve(item.root, "..", "demo-manifest.json");
    await writeFile(outside, JSON.stringify(valid));
    try {
      await expect(readOwnerDemoManifestFile({ ownedRoot: item.root, manifestPath: outside }))
        .rejects.toBeInstanceOf(OwnerDemoManifestError);
    } finally { await rm(outside, { force: true }); }
  });
});
