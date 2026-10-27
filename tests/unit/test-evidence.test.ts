import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, expect, it } from "vitest";
import { evidenceRoot, screenshotEvidencePath, writeQueryPlanEvidence, writeTestEvidence } from "../support/test-evidence";

const owned: string[] = [];
function fixture(): string {
  mkdirSync(".local", { recursive: true });
  const directory = mkdtempSync(path.resolve(".local", "evidence-harness-"));
  owned.push(directory);
  return directory;
}
afterEach(() => { for (const directory of owned.splice(0)) rmSync(directory, { recursive: true }); });

it("retains repeated named artifacts in separate ignored directories", () => {
  const repository = fixture();
  const first = writeTestEvidence("history.json", { revision: 1 }, undefined, repository);
  const original = readFileSync(first);
  const second = writeTestEvidence("history.json", { revision: 2 }, undefined, repository);
  expect(first).not.toBe(second);
  expect(readFileSync(first)).toEqual(original);
  expect(JSON.parse(readFileSync(second, "utf8"))).toEqual({ revision: 2 });
  expect(() => writeTestEvidence("../history.json", {}, undefined, repository)).toThrow();
});

it("creates missing default directories and writes beneath the ignored root", () => {
  const repository = fixture();
  const destination = writeQueryPlanEvidence({ plan: 1 }, undefined, repository);
  expect(path.relative(path.join(repository, ".local", "test-evidence"), destination)).toMatch(/^query-plans-[^\\/]+[\\/]query-plans.json$/u);
  expect(JSON.parse(readFileSync(destination, "utf8"))).toEqual({ plan: 1 });
});

it("writes beneath a custom root containing spaces without changing reviewed fixtures", () => {
  const repository = fixture();
  const protectedFiles = ["query-plans.json", "owner-1280.png", "owner-390.png", "assignment-only-1280.png", "assignment-only-390.png"];
  const documentation = path.join(repository, "docs", "acceptance", "bm021-r1-evidence");
  mkdirSync(documentation, { recursive: true });
  for (const filename of protectedFiles) writeFileSync(path.join(documentation, filename), `reviewed ${filename}`);
  const hashes = () => protectedFiles.map(filename => createHash("sha256").update(readFileSync(path.join(documentation, filename))).digest("hex"));
  const before = hashes();
  const root = path.join(repository, ".local", "custom evidence", "new directory");
  const destination = writeQueryPlanEvidence({ fresh: true }, root, repository);
  expect(path.relative(root, destination)).toMatch(/^query-plans-/u);
  const outputDir = path.join(repository, ".local", "browser", "worker-1-retry-0");
  mkdirSync(outputDir, { recursive: true });
  for (const filename of protectedFiles.slice(1)) {
    const selected = screenshotEvidencePath({ outputDir, outputPath: name => path.join(outputDir, name) }, filename);
    writeFileSync(selected, "runtime image");
    expect(path.dirname(selected)).toBe(outputDir);
  }
  expect(hashes()).toEqual(before);
  expect(readdirSync(documentation).sort()).toEqual(protectedFiles.sort());
});

it("gives two parallel Node processes distinct run directories", async () => {
  const repository = fixture();
  const root = path.join(repository, ".local", "parallel evidence");
  const helper = pathToFileURL(path.resolve("tests/support/test-evidence.ts")).href;
  const script = `import { writeQueryPlanEvidence } from ${JSON.stringify(helper)}; console.log(writeQueryPlanEvidence({parallel:true}, process.argv[1], process.argv[2]));`;
  const outputs = await Promise.all([0, 1].map(() => promisify(execFile)(process.execPath, ["--input-type=module", "-e", script, root, repository])));
  const destinations = outputs.map(result => result.stdout.trim());
  expect(new Set(destinations).size).toBe(2);
  for (const destination of destinations) expect(JSON.parse(readFileSync(destination, "utf8"))).toEqual({ parallel: true });
});

it.each([path.win32, path.posix])("selects custom/default roots using platform path rules", paths => {
  const repository = paths === path.win32 ? "C:\\repo with spaces" : "/repo with spaces";
  const root = paths.join(repository, ".local", "custom evidence");
  expect(evidenceRoot(repository, root, paths)).toBe(root);
  expect(evidenceRoot(repository, paths.join(".local", "custom evidence"), paths)).toBe(root);
  expect(evidenceRoot(repository, undefined, paths)).toBe(paths.join(repository, ".local", "test-evidence"));
  for (const invalid of [repository, paths.parse(repository).root, paths.join(repository, "docs"), "", " ", ".local/../docs", ".local\\..\\docs", ".local", "bad\0root"]) {
    expect(() => evidenceRoot(repository, invalid, paths)).toThrow();
  }
});

it.each(["../owner.png", "..\\owner.png", "/owner.png", "C:\\owner.png", "nested/owner.png", "", "CON.png", "owner.png."])("rejects unsafe screenshot input %s", filename => {
  const outputDir = path.resolve(".local", "browser");
  expect(() => screenshotEvidencePath({ outputDir, outputPath: name => path.resolve(outputDir, name) }, filename)).toThrow();
});

it("rejects a substituted output path and separates workers/retries", () => {
  const repository = fixture();
  const directories = ["worker-1", "worker-2", "worker-1-retry-1"].map(name => path.join(repository, name));
  const destinations = directories.map(outputDir => screenshotEvidencePath({ outputDir, outputPath: name => path.join(outputDir, name) }, "owner.png"));
  expect(new Set(destinations).size).toBe(3);
  expect(() => screenshotEvidencePath({ outputDir: repository, outputPath: () => path.resolve("docs", "owner.png") }, "owner.png")).toThrow();
});

it("rejects roots outside .local before creating directories", () => {
  const repository = fixture();
  expect(() => writeQueryPlanEvidence({}, path.join(repository, "docs", "new"), repository)).toThrow();
  expect(existsSync(path.join(repository, "docs"))).toBe(false);
});

it("rejects linked evidence ancestors without writing into their target", () => {
  const repository = fixture(), target = fixture();
  symlinkSync(target, path.join(repository, ".local"), process.platform === "win32" ? "junction" : "dir");
  expect(() => writeQueryPlanEvidence({}, undefined, repository)).toThrow();
  expect(readdirSync(target)).toEqual([]);
});
