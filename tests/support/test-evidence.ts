import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";

// Test-only override deliberately stays inside the repository's existing .local ignore.
export function evidenceRoot(repository: string, override?: string, paths = path): string {
  const local = paths.resolve(repository, ".local");
  if (override !== undefined && (override.trim() !== override || override.length === 0 ||
      /[\x00-\x1f]/u.test(override) || override.split(/[\\/]/u).includes(".."))) {
    throw new Error("Unsafe test evidence root.");
  }
  const root = override === undefined ? paths.join(local, "test-evidence") : paths.resolve(repository, override);
  const relative = paths.relative(local, root);
  if (!relative || relative === ".." || relative.startsWith(`..${paths.sep}`) || paths.isAbsolute(relative)) {
    throw new Error("Test evidence root must be beneath repository .local.");
  }
  return root;
}

function filenameOnly(filename: string): void {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u.test(filename) || filename.includes("..") ||
      /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(filename) || filename.endsWith(".")) {
    throw new Error("Unsafe evidence filename.");
  }
}

function beneath(root: string, destination: string): void {
  const relative = path.relative(root, destination);
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error("Evidence destination escaped its output directory.");
  }
}

function writeEvidence(filename: string, value: unknown, prefix: string, override: string | undefined,
  repository: string): string {
  filenameOnly(filename);
  const root = evidenceRoot(repository, override);
  // Check every existing/created ancestor before descending, including junctions.
  const realRepository = realpathSync(repository);
  let directory = repository;
  for (const component of path.relative(repository, root).split(path.sep)) {
    directory = path.join(directory, component);
    mkdirSync(directory, { recursive: true });
    beneath(realRepository, realpathSync(directory));
    if (realpathSync(directory) !== path.resolve(directory)) {
      throw new Error("Symlinked test evidence directories are unsafe.");
    }
  }
  const run = mkdtempSync(path.join(root, prefix));
  const destination = path.join(run, filename);
  beneath(root, destination);
  writeFileSync(destination, JSON.stringify(value, null, 2), { flag: "wx" });
  return destination;
}

export function writeQueryPlanEvidence(value: unknown, override = process.env.BM_TEST_EVIDENCE_ROOT,
  repository = process.cwd()): string {
  return writeEvidence("query-plans.json", value, "query-plans-", override, repository);
}

export function writeTestEvidence(filename: string, value: unknown, override = process.env.BM_TEST_EVIDENCE_ROOT,
  repository = process.cwd()): string {
  return writeEvidence(filename, value, "evidence-", override, repository);
}

export function screenshotEvidencePath(testInfo: { outputDir: string; outputPath: (...segments: string[]) => string },
  filename: string): string {
  filenameOnly(filename);
  const destination = testInfo.outputPath(filename);
  beneath(testInfo.outputDir, destination);
  return destination;
}
