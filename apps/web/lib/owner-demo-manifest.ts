import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { demoBoundaryActive } from "./demo-boundary";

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

async function readManifest(): Promise<OwnerDemoManifest | null> {
  if (!demoBoundaryActive()) return null;
  const repositoryRoot = existsSync(resolve(process.cwd(), "apps", "web"))
    ? process.cwd() : resolve(process.cwd(), "..", "..");
  try { return JSON.parse(await readFile(resolve(repositoryRoot, ".local", "owner-demo", "demo-manifest.json"), "utf8")) as OwnerDemoManifest; }
  catch { return null; }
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
