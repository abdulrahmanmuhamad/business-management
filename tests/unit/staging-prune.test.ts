import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

// Owner, 4 Dec 2026: the staging disk filled with old release images and build cache and blocked a deploy.
// prune.sh runs before every build; it must keep what deploy and rollback need and delete only the rest.
const sha = (c: string) => c.repeat(40);
const candidate = sha("a"), current = sha("b"), previous = sha("c"), running = sha("d"), old1 = sha("e"), old2 = sha("f");

function run() {
  const dir = mkdtempSync(join(tmpdir(), "bm-prune-"));
  const store = join(dir, "releases");
  execFileSync("mkdir", ["-p", store, join(dir, "bin")]);
  writeFileSync(join(store, "current.env"), `BM_RELEASE_SHA=${current}\n`);
  writeFileSync(join(store, "previous.env"), `BM_RELEASE_SHA=${previous}\n`);
  const log = join(dir, "docker.log");
  const images = [candidate, current, previous, running, old1, old2].flatMap((s) =>
    ["web", "worker", "ops"].map((kind) => `laila26-${kind}:${s} id-${kind}-${s.slice(0, 1)}`));
  // A fake docker: records every call and answers the few queries prune.sh makes.
  writeFileSync(join(dir, "bin", "docker"), `#!/usr/bin/env bash
echo "$*" >> ${JSON.stringify(log)}
case "$1 $2" in
  "ps -aq") echo container-1 ;;
  "inspect --format") echo ${running} ;;
  "image ls") printf '%s\\n' ${images.map((i) => JSON.stringify(i)).join(" ")} postgres:18 ;;
  "image inspect") id="\${@: -1}"; c="\${id: -1}"; printf '%s' "$(printf "%040d" 0 | tr 0 "$c")" ;;
esac
exit 0
`);
  chmodSync(join(dir, "bin", "docker"), 0o755);
  const out = execFileSync("bash", [resolve("infra/staging/bin/prune.sh")], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH}`, BM_RELEASE_STORE: store,
      BM_SOURCE_COMMIT: candidate, BM_LIFECYCLE_LOCK: join(dir, "lock"), BM_RELEASE_FILE: join(dir, "none.env") },
  });
  return { out, calls: readFileSync(log, "utf8").trim().split("\n") };
}

describe("staging prune (disk cleanup before every build)", () => {
  it("keeps the candidate, current, previous and in-use releases and removes only old app images", () => {
    const { out, calls } = run();
    const removed = calls.filter((c) => c.startsWith("image rm ")).map((c) => c.slice("image rm ".length)).sort();
    expect(removed).toEqual(["web", "worker", "ops"].flatMap((k) => [`laila26-${k}:${old1}`, `laila26-${k}:${old2}`]).sort());
    expect(calls).toContain("image prune -f");
    expect(calls.some((c) => c.startsWith("builder prune -af"))).toBe(true);
    expect(calls.some((c) => /postgres|caddy|volume|system prune/u.test(c) && !c.startsWith("image ls"))).toBe(false);
    expect(out).toContain("Removed 6 old application image tag(s).");
  });

  it("runs before every build and as its own workflow step", () => {
    const helper = readFileSync("infra/staging/bin/laila26-release", "utf8");
    expect(helper).toContain("bash infra/staging/bin/prune.sh && bash infra/staging/bin/build.sh");
    expect(helper).toMatch(/^ {2}prune\) /mu);
    expect(readFileSync(".github/workflows/staging-deploy.yml", "utf8")).toMatch(/options: \[[^\]]*\bprune, build\b/u);
  });
});
