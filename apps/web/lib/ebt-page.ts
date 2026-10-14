import { databaseErrorCode } from "@bm/database";

// A failed authorization/read must never become a successful disabled setting.
export function ebtSettingsFailure(error: unknown): { readonly error: string } {
  const denied = ["BM404", "42501", "23503"].includes(databaseErrorCode(error));
  return { error: denied ? "The requested operation is unavailable." : "EBT is temporarily unavailable." };
}
