import { existsSync } from "node:fs";
import { lstat, readFile, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { demoBoundaryActive } from "./demo-boundary";

const manifestVersion = 1;
const migrationChecksum = "4b58582a5e44ee879549c9ee18c016a568bd36ba1e0be4158b346fe4e429b63b";
const canonicalIdentityVersion = 3;
const canonicalIdentityDigest = "9b026c9f9167c00f119ad2eae741abf52018e8e42702e209923eb9d6516afa00";

export const ownerDemoManifestErrorMessage =
  "Owner Demo fixture data is unavailable. Stop the demo, run the documented reset, and start it again.";

export class OwnerDemoManifestError extends Error {
  readonly code = "OWNER_DEMO_MANIFEST_UNAVAILABLE";
  readonly userMessage = ownerDemoManifestErrorMessage;
  constructor() { super(ownerDemoManifestErrorMessage); this.name = "OwnerDemoManifestError"; }
}

export function isOwnerDemoManifestError(error: unknown): error is OwnerDemoManifestError {
  return error instanceof OwnerDemoManifestError;
}

export interface OwnerDemoLocationFixture {
  readonly timezone: string;
  readonly pncMachineId: string | null;
  readonly evidenceId: string | null;
  readonly employeeMembershipId: string | null;
  readonly payrollSubjectId: string | null;
  readonly assignments?: readonly {
    readonly id: string; readonly local_date: string; readonly starts_at: string; readonly ends_at: string;
    readonly location_label: string; readonly responsibilities: readonly string[]; readonly state: string;
  }[];
  readonly coverage: readonly {
    readonly id: string; readonly version: number; readonly startsAt: string; readonly endsAt: string;
    readonly status: "current" | "future" | "expired" | "revoked"; readonly label: string;
  }[];
}

interface OwnerDemoManifest {
  readonly manifestVersion: number;
  readonly migrationChecksum: string;
  readonly canonicalIdentityVersion: number;
  readonly canonicalIdentityDigest: string;
  readonly resetAnchor: string;
  readonly businessDate: string;
  readonly administration?: OwnerDemoAdministrationFixture;
  readonly locations: Readonly<Record<string, OwnerDemoLocationFixture>>;
}

export interface OwnerDemoAdministrationFixture {
  readonly tenantId: string;
  readonly memberships: readonly { readonly id:string; readonly userId:string; readonly name:string; readonly email:string; readonly role:string; readonly status:string; readonly version:number; readonly protectedPrimary:boolean }[];
  readonly assignments: readonly { readonly id:string; readonly membershipId:string; readonly locationId:string; readonly locationName:string; readonly role:string; readonly status:string; readonly version:number; readonly activeFrom:string }[];
  readonly grants: readonly { readonly id:string; readonly membershipId:string; readonly name:string; readonly feature:string; readonly actions:string[]; readonly version:number; readonly revoked:boolean }[];
  readonly support: readonly { readonly id:string; readonly administrator:string; readonly mode:"READ_ONLY"|"FULL"; readonly status:string; readonly version:number; readonly startsAt:string; readonly endsAt:string; readonly actions:string[]; readonly fields:string[]; readonly recordTypes:string[] }[];
  readonly locations: readonly { readonly id:string; readonly name:string }[];
}

function inside(parent: string, child: string): boolean {
  const value = relative(parent, child);
  return value !== "" && !value.startsWith("..") && !isAbsolute(value);
}

function validManifest(value: unknown): value is OwnerDemoManifest {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const manifest = value as Partial<OwnerDemoManifest>;
  return manifest.manifestVersion === manifestVersion && manifest.migrationChecksum === migrationChecksum &&
    manifest.canonicalIdentityVersion === canonicalIdentityVersion &&
    manifest.canonicalIdentityDigest === canonicalIdentityDigest &&
    typeof manifest.resetAnchor === "string" && Number.isFinite(Date.parse(manifest.resetAnchor)) &&
    typeof manifest.businessDate === "string" && /^\d{4}-\d{2}-\d{2}$/u.test(manifest.businessDate) &&
    manifest.locations !== null && typeof manifest.locations === "object" && !Array.isArray(manifest.locations);
}

export async function readOwnerDemoManifestFile(input: {
  readonly ownedRoot: string;
  readonly manifestPath: string;
}): Promise<OwnerDemoManifest> {
  try {
    const ownedRoot = resolve(input.ownedRoot);
    const manifestPath = resolve(input.manifestPath);
    if (!isAbsolute(input.ownedRoot) || !isAbsolute(input.manifestPath) ||
        manifestPath !== resolve(ownedRoot, "state", "demo-manifest.json")) throw new Error();
    const [canonicalRoot, canonicalManifest, status] = await Promise.all([
      realpath(ownedRoot), realpath(manifestPath), lstat(manifestPath)
    ]);
    if (!status.isFile() || !inside(canonicalRoot, canonicalManifest)) throw new Error();
    const parsed: unknown = JSON.parse(await readFile(canonicalManifest, "utf8"));
    if (!validManifest(parsed)) throw new Error();
    return parsed;
  } catch { throw new OwnerDemoManifestError(); }
}

async function readManifest(): Promise<OwnerDemoManifest | null> {
  if (!demoBoundaryActive()) return null;
  const inRepositoryRoot = existsSync(resolve(process.cwd(), "apps", "web"))
    ? process.cwd() : resolve(process.cwd(), "..", "..");
  const governed = process.env.BM_GOVERNED_DEMO_TEST === "owner-demo-governed-test-v1";
  const workerIndex = governed ? process.env.BM_OWNER_DEMO_WORKER_INDEX : undefined;
  const ownedRoot = resolve(inRepositoryRoot, ".local", governed ? "owner-demo-test" : "owner-demo",
    ...(workerIndex === undefined ? [] : ["workers", workerIndex]));
  return readOwnerDemoManifestFile({ ownedRoot, manifestPath: process.env.BM_OWNER_DEMO_MANIFEST ?? "" });
}

export async function readOwnerDemoLocation(locationId: string): Promise<({ readonly businessDate: string } & OwnerDemoLocationFixture) | null> {
  const manifest = await readManifest();
  if (manifest === null) return null;
  const location = manifest.locations[locationId];
  return location === undefined ? null : { businessDate: manifest.businessDate, ...location };
}

export async function readOwnerDemoAdministration(tenantId: string): Promise<OwnerDemoAdministrationFixture | null> {
  const administration = (await readManifest())?.administration;
  return administration?.tenantId === tenantId ? administration : null;
}
