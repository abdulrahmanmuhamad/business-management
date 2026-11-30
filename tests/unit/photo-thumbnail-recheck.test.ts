import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import type Sharp from "../../apps/web/node_modules/sharp";
import { photoThumbnail } from "../../apps/web/lib/photo-thumbnail";

const sharp = createRequire(new URL("../../apps/web/package.json", import.meta.url))("sharp") as typeof Sharp;

// Post-#240 audit CP06: access lost while the picture is being shrunk withholds the small copy.
async function* chunksOf(bytes: Buffer, size = 64) { for (let i = 0; i < bytes.length; i += size) yield bytes.subarray(i, i + size); }
const picture = () => sharp({ create: { width: 900, height: 600, channels: 3, background: "#3366cc" } }).png().toBuffer();

describe("thumbnail access is checked after the conversion too", () => {
  it("withholds the small copy when access ends during the conversion", async () => {
    const bytes = await picture();
    let calls = 0, revoked = false;
    const chunks = Math.ceil(bytes.length / 64);
    const recheck = async () => { calls += 1; if (calls === chunks) revoked = true; else if (revoked) throw new Error("access revoked"); };
    await expect(photoThumbnail(chunksOf(bytes), recheck)).rejects.toThrow("access revoked");
    expect(calls).toBe(chunks + 1);
  });
  it("returns the small copy when access holds", async () => {
    const small = await photoThumbnail(chunksOf(await picture()), async () => undefined);
    expect(small).not.toBeNull();
    expect((await sharp(small ?? Buffer.alloc(0)).metadata()).width).toBe(480);
  });
});
