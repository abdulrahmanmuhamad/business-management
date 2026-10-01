import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const source = readFileSync(join(process.cwd(), "infra/staging/ops/verify-backup.sh"), "utf8");
const helper = source.match(/consume_verified_stream\(\) \{[\s\S]*?\n\}/u)?.[0];
if (!helper) throw new Error("The production stream-consumption helper is missing.");
const bash = process.platform === "win32" ? "C:/Program Files/Git/bin/bash.exe" : "/bin/bash";
const inheritedEnvironment = Object.fromEntries(Object.entries(process.env)
  .filter(([name]) => name.toLowerCase() !== "path"));

function run(parserStatus: number, producerStatus: number, bytes: number, drainFailure = false, consume = true) {
  const script = `set -Eeuo pipefail
${helper}
produce_stream() {
  head -c ${bytes} /dev/zero
  printf 'producer-complete\\n' >&2
  return ${producerStatus}
}
parse_stream() {
  head -c 1 >/dev/null
  return ${parserStatus}
}
${drainFailure ? "cat() { return 13; }" : ""}
produce_stream | ${consume ? "consume_verified_stream parse_stream" : "parse_stream"}
`;
  const result = spawnSync(bash, ["-c", script], {
    cwd: process.cwd(),
    encoding: "utf8",
    env: { ...inheritedEnvironment, PATH: "/usr/bin:/bin" }
  });
  if (result.error) throw new Error(`Failed to execute stream regression: ${result.error.message}`, { cause: result.error });
  return result;
}

describe("backup verification stream consumption", () => {
  it("reproduces an early-reader failure with the former pipeline", () => {
    const result = run(0, 0, 8 * 1024 * 1024, false, false);
    expect(result.status).not.toBeNull();
    expect(result.status).not.toBe(0);
    expect(result.stderr).not.toContain("producer-complete");
  });

  it.each([
    { name: "early parser completion", parser: 0, producer: 0, bytes: 8 * 1024 * 1024, drainFailure: false, accepted: true, consumed: true },
    { name: "empty stream", parser: 0, producer: 0, bytes: 0, drainFailure: false, accepted: true, consumed: true },
    { name: "late producer failure", parser: 0, producer: 7, bytes: 8 * 1024 * 1024, drainFailure: false, accepted: false, consumed: true },
    { name: "parser failure", parser: 9, producer: 0, bytes: 8 * 1024 * 1024, drainFailure: false, accepted: false, consumed: true },
    { name: "producer and parser failures", parser: 9, producer: 7, bytes: 8 * 1024 * 1024, drainFailure: false, accepted: false, consumed: true },
    { name: "drain failure", parser: 0, producer: 0, bytes: 8 * 1024 * 1024, drainFailure: true, accepted: false, consumed: false }
  ])("handles $name without masking failures", ({ parser, producer, bytes, drainFailure, accepted, consumed }) => {
    const result = run(parser, producer, bytes, drainFailure);
    expect(result.status).not.toBeNull();
    if (accepted) expect(result.status).toBe(0);
    else expect(result.status).not.toBe(0);
    if (consumed) expect(result.stderr).toContain("producer-complete");
    else expect(result.stderr).not.toContain("producer-complete");
    expect(result.stdout).toBe("");
  });

  it("uses complete-stream verification for both encrypted payloads", () => {
    expect(source).toContain("consume_verified_stream pg_restore --list");
    expect(source).toContain("consume_verified_stream tar --list --gzip");
  });
});
