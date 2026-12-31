import { databaseErrorConstraint } from "@bm/database";
import { uuidString } from "./api-security";

/** ?for=<employee_location_id>: the entry is for a virtual employee (owner, 31 Dec 2026). undefined: not sent; null: not valid. */
export function entryFor(request: Request): string | null | undefined {
  const value = new URL(request.url).searchParams.get("for");
  return value === null ? undefined : uuidString(value);
}
export const entryForRefused = (error: unknown): boolean => databaseErrorConstraint(error) === "virtual_shift_right";
