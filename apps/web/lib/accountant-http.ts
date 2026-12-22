import { isPasskeyStepUp, PASSKEY_STEP_UP_MESSAGE, accountantAreas, databaseErrorCode, databaseErrorConstraint, type AccountantArea, type AccountantScope } from "@bm/database";
import { enrollmentHeaders } from "./enrollment-http";

/** Owner, 19 Nov 2026: accountant access (migration 165). Only the protected primary owner manages accountants. */
export const accountantHeaders = enrollmentHeaders;

export function canManageAccountants(policy: { readonly membership?: { readonly role: string; readonly protectedPrimary: boolean } | undefined; readonly supportGrantId?: string | undefined }): boolean {
  return policy.membership?.role === "primary_owner" && policy.membership.protectedPrimary && policy.supportGrantId === undefined;
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const isUuidList = (value: unknown): value is string[] => Array.isArray(value) && value.length <= 200 && value.every(item => typeof item === "string" && uuid.test(item));

/** Reads the scope part of a request body; null when anything is malformed. The database checks it again. */
export function parseAccountantScope(body: Record<string, unknown>): AccountantScope | null {
  const { legalEntities, locations, areas, showPayRates, endsOn } = body;
  if (!isUuidList(legalEntities) || !isUuidList(locations) || !Array.isArray(areas) || areas.length > accountantAreas.length ||
      !areas.every(area => typeof area === "string" && (accountantAreas as readonly string[]).includes(area)) ||
      typeof showPayRates !== "boolean" || !(endsOn === null || (typeof endsOn === "string" && /^\d{4}-\d{2}-\d{2}$/u.test(endsOn)))) return null;
  return { legal_entities: legalEntities, locations, areas: areas as AccountantArea[], show_pay_rates: showPayRates, ends_on: endsOn };
}

export const accountantScopeKeys = ["legalEntities", "locations", "areas", "showPayRates", "endsOn"] as const;

export function accountantMutationError(error: unknown): Response {
  const code = databaseErrorCode(error), constraint = databaseErrorConstraint(error);
  const reply = (status: number, body: Record<string, string>) => Response.json(body, { status, headers: accountantHeaders });
  if (isPasskeyStepUp(error)) return reply(403, { error: "passkey_required", code: "PASSKEY_REQUIRED", message: PASSKEY_STEP_UP_MESSAGE });
  if (code === "BM422") return reply(400, { error: "invalid_request", message: "Pick at least one LLC or location and at least one area." });
  if (code === "BM404") return reply(404, { error: "not_found", message: "This accountant is no longer on the list. Refresh the page." });
  if (code === "BM409") {
    if (constraint === "user_enrollment_open_invitation") return reply(409, { error: "open_invitation_exists", message: "This email already has an open invitation. Withdraw it first to send a new link." });
    if (constraint === "user_enrollment_existing_membership") return reply(409, { error: "member", message: "This person already works in your business, so they can't be added as an accountant." });
    if (constraint === "accountant_already_active") return reply(409, { error: "already_accountant", message: "This person is already one of your accountants." });
    if (constraint === "accountant_version_conflict") return reply(409, { error: "changed", message: "Someone changed this accountant's access. Refresh the page and try again." });
    return reply(409, { error: "state_conflict", message: "This could not be saved. Refresh the page and try again." });
  }
  return reply(403, { error: "forbidden", message: "Only the owner can manage accountants." });
}
