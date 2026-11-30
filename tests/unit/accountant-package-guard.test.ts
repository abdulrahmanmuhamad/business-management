import { describe, expect, it } from "vitest";
import { guardedChunks, skippedLabel } from "../../apps/web/lib/accountant-package";

// Post-#240 audit CP05: package photos stream only while the accountant may still see them, and a photo that is no
// longer theirs is named in the Read me without its descriptive name.
async function* chunks(n: number) { for (let i = 0; i < n; i++) yield new Uint8Array([i]); }
async function drain(source: AsyncIterable<Uint8Array>) { const out: number[] = []; for await (const c of source) out.push(c[0] ?? -1); return out; }

describe("package photo bytes follow current access", () => {
  it("passes every chunk while access holds, checking at the start, between chunks and at the end", async () => {
    let clock = 0, checks = 0;
    const got = await drain(guardedChunks((async function* () { for await (const c of chunks(5)) { clock += 250; yield c; } })(), async () => { checks += 1; return true; }, 200, () => clock));
    expect(got).toEqual([0, 1, 2, 3, 4]);
    expect(checks).toBeGreaterThanOrEqual(5);
  });
  it("stops in the middle of a photo when access ends", async () => {
    let clock = 0, checks = 0;
    const source = (async function* () { for await (const c of chunks(6)) { clock += 250; yield c; } })();
    const got: number[] = [];
    await expect((async () => { for await (const c of guardedChunks(source, async () => { checks += 1; return checks < 3; }, 200, () => clock)) got.push(c[0] ?? -1); })())
      .rejects.toThrow("Accountant access to this photo ended.");
    expect(got.length).toBeLessThan(6);
  });
  it("names a photo that is no longer the accountant's without its descriptive name", () => {
    const photo = { location: "Liberty", date: "2026-11-02", stem: "Employee pay payout - Wendy W. - $410.00" };
    expect(skippedLabel(photo, false)).toBe("Liberty, 2026-11-02, a photo");
    expect(skippedLabel(photo, true)).toContain("Wendy");
  });
});
