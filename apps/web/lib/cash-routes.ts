import {
  convertCashWeekend, readPartnerStores, setPartnerStores, createManagerInvite, databaseErrorCode, isPasskeyStepUp, PASSKEY_STEP_UP_MESSAGE, readManagerInvites, readSetupChanges, revokeManagerInvite, databaseErrorConstraint, readBankAccounts, readManagerAccess, setManagerAccess, accessAreas, accessChoices, readPersonAccess, setPersonAccess, type PersonAccessChange, readCash, readCashTransfers, readOwedMatrix, recordCashPickup, recordCashTransfer,
  saveBankAccount, saveCashManagerAccess, saveCashStart, saveCashWeekendSettings, undoCashMovement,
  type BankAccountType, type CashKind, type CashTarget, type TransferFrom, type TransferTo
} from "@bm/database";
import { randomUUID } from "node:crypto";
import { idempotencyKey, requireSameOrigin, uuidString } from "./api-security";
import { consumeBusinessMutationRateLimit } from "./business-rate-limit";
import { sendInvitationEmail } from "./invitation-mail";
import { posJsonRequest, readPosJson } from "./pos-api";
import { authenticatedContext, policyPool } from "./server-context";

/**
 * Cash reconciliation and Money transfers (owner, 16 Nov 2026, migration 149). Routes under /api/v1/cash.
 * Amounts are whole cents. Every rule is checked again in the database.
 */
const headers = { "cache-control": "no-store, private", pragma: "no-cache" };
const success = (value: unknown, status = 200) => Response.json(value, { status, headers });
const error = (code: string, status: number, message = "Cash reconciliation is unavailable right now.", fields?: Readonly<Record<string, string>>) => {
  const reply: { code: string; request_id: string; message: string; fields?: Readonly<Record<string, string>> } = { code, request_id: randomUUID(), message };
  if (fields !== undefined && Object.keys(fields).length > 0) reply.fields = fields;
  return success(reply, status);
};
/** FX-02: a refused body names the sender's own fields that caused it (the strict checks below still decide). */
const invalid = (fields?: Readonly<Record<string, string>>) => {
  const names = Object.keys(fields ?? {});
  return error("INVALID_REQUEST", 400, names.length === 1 ? (fields?.[names[0] ?? ""] ?? "Check the values and try again.") : names.length > 1 ? "Check the highlighted fields." : "Check the values and try again.", fields);
};
const moneyFields = (input: Record<string, unknown>, keys: { readonly cents?: string; readonly at?: string; readonly date?: string }) => Object.fromEntries([
  keys.cents !== undefined && cents(input[keys.cents]) === undefined ? [keys.cents, "Enter an amount greater than 0."] : null,
  keys.at !== undefined && input[keys.at] !== undefined && input[keys.at] !== null && !(typeof input[keys.at] === "string" && !Number.isNaN(Date.parse(String(input[keys.at])))) ? [keys.at, "Enter a valid date and time."] : null,
  keys.date !== undefined && day(input[keys.date]) === undefined ? [keys.date, "Enter a valid date."] : null,
  note(input.note) === undefined ? ["note", "Keep the note under 500 characters."] : null
].filter((entry): entry is [string, string] => entry !== null));
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const cents = (value: unknown, min = 1): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= 100_000_000_000 ? value : undefined;
const day = (value: unknown): string | undefined => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/u.test(value) ? value : undefined;
const note = (value: unknown): string | null | undefined =>
  value === undefined || value === null || value === "" ? null : typeof value === "string" && value.length <= 500 ? value : undefined;
const optionalId = (value: unknown): string | null | undefined =>
  value === undefined || value === null ? null : typeof value === "string" ? uuidString(value) ?? undefined : undefined;
const uid = (value: unknown): string | undefined => typeof value === "string" ? uuidString(value) ?? undefined : undefined;
const kind = (value: unknown): CashKind | undefined => value === "ones" || value === "weekend" ? value : undefined;
const target = (value: unknown): CashTarget | undefined => value === "pnc" ? "pnc" : kind(value);
const transferFrom = (value: unknown): TransferFrom | undefined => value === "owner" || value === "bank" ? value : kind(value);
const transferTo = (value: unknown): TransferTo | undefined => value === "owner" || value === "bank" ? value : target(value);

function refused(value: unknown): Response {
  if (isPasskeyStepUp(value)) return error("PASSKEY_REQUIRED", 403, PASSKEY_STEP_UP_MESSAGE);
  // [status, message, the request field it is about (FX-02), when it is about one field]
  const plain: Record<string, [number, string, string?]> = {
    cash_access: [404, "You don't have access to cash reconciliation here."],
    cash_owner: [403, "Only the owner can do this."],
    cash_amount: [422, "Check the amounts and try again.", "cents"],
    cash_over_balance: [422, "That is more than what is on hand.", "cents"],
    cash_full_changed: [409, "The amount on hand just changed. Check it and try again."],
    cash_time: [422, "Pick a time from the start date up to now.", "at"],
    cash_photo: [422, "The photo is still being checked. Wait a moment and try again."],
    cash_photo_used: [409, "That photo is already used. Take a new one."],
    cash_note: [422, "Keep the note under 500 characters.", "note"],
    cash_reason: [422, "Write a reason.", "reason"],
    cash_setup_missing: [422, "The starting balance for this location isn't set yet."],
    cash_version: [409, "Someone changed this just now. Reload and try again."],
    cash_request_reused: [409, "This was already saved with other details. Reload to see it, then enter the new one again."],
    cash_nothing: [422, "There is no weekend money on hand."],
    cash_same: [422, "Pick a different place or kind of money to move it to."],
    cash_undone: [409, "This was already undone."],
    cash_target_short: [422, "The money was already taken from where it went, so this can't be undone."],
    cash_missing: [404, "This entry is no longer here. Reload and try again."],
    cash_manager: [422, "Pick a manager."],
    bank_fields: [422, "Check the bank name, the type and the account number (digits only)."],
    bank_duplicate: [409, "This bank account is already added."],
    bank_missing: [404, "Pick a bank account that is still active."],
    month_closed: [409, "This month is closed. Only the owner can reopen it (Reports, Months)."],
    manager_access: [404, "This person is not an active manager at this location."],
    manager_access_area: [422, "Pick an area to switch."],
    person_access: [404, "This person's access is not available here. Check their role and store."],
    person_access_fixed: [403, "This person's access can't be changed here."],
    person_access_invalid: [422, "Check the choices and try again. See is needed for anything else."],
    person_access_ceiling: [403, "You can only give access you have yourself."],
    person_access_changed: [409, "This person's access just changed. Check it and make your change again."],
    limited_partner: [403, "Your access is limited, so you can't add partners or managers. Ask the owner."],
    store_partner_owner_only: [403, "Only the owner can change a partner."],
    partner_stores_none: [422, "Pick at least one store."],
    partner_stores_invalid: [422, "Check the stores and try again."],
    partner_store_missing: [404, "One of these stores is no longer here. Reload and try again."],
    setup_changes: [404, "Setup is not available here."],
    manager_invite: [404, "You can't invite people to this location. Ask the owner to turn on Invite people for you."],
    manager_invite_changed: [409, "This invitation changed. Reload and try again."],
    user_enrollment_existing_membership: [409, "This person is already in the business. Add them to the store from People instead."],
    user_enrollment_open_invitation: [409, "This email already has an open invitation. Revoke it first if you want to send a new link."],
    user_enrollment_idempotency_conflict: [409, "This invitation was already sent with different details. Reload and try again."]
  };
  const constraint = databaseErrorConstraint(value), hit = constraint === undefined ? undefined : plain[constraint];
  if (hit) return error(hit[0] === 409 ? "STATE_CONFLICT" : hit[0] === 404 ? "NOT_FOUND" : hit[0] === 403 ? "FORBIDDEN" : "INVALID_FIELDS", hit[0], hit[1],
    hit[0] === 422 && hit[2] !== undefined ? { [hit[2]]: hit[1] } : undefined);
  const code = databaseErrorCode(value);
  if (["BM404", "42501", "23503"].includes(code)) return error("NOT_FOUND", 404, "You don't have access to cash reconciliation here.");
  if (code === "BM403") return error("FORBIDDEN", 403, "Only the owner can do this.");
  if (["BM409", "40001", "23505"].includes(code)) return error("STATE_CONFLICT", 409, "Someone changed this just now. Reload and try again.");
  if (["BM422", "22003", "22007", "22008", "22P02", "23514"].includes(code)) return error("INVALID_FIELDS", 422, "Check the values and try again.");
  return error("UNAVAILABLE", 503);
}

async function session(request: Request, write: boolean) {
  if (write && !requireSameOrigin(request)) return error("FORBIDDEN", 403);
  const value = await authenticatedContext().catch(() => undefined);
  if (value === undefined) return error("UNAVAILABLE", 503);
  if (value === null) return error("UNAUTHENTICATED", 401);
  if (value.policy.supportGrantId !== undefined || value.policy.tenantId === undefined) return error("NOT_FOUND", 404);
  if (write) {
    const limited = consumeBusinessMutationRateLimit({ actorUserId: value.session.user.id, tenantId: value.policy.tenantId, operation: "cash.write" });
    if (!limited.allowed) return error("RATE_LIMITED", 429, "Too many changes at once. Wait a moment and try again.");
  }
  return { sessionId: value.session.session.id, inviterName: value.session.user.name || "" };
}
async function body(request: Request): Promise<Record<string, unknown> | null> {
  if (!posJsonRequest(request)) return null;
  const value = await readPosJson(request).catch(() => null);
  return record(value) ? value : null;
}
async function run(work: () => Promise<unknown>, status = 200): Promise<Response> {
  try { return success(await work(), status); } catch (caught) { return refused(caught); }
}

/** GET /api/v1/cash?location=<id> */
export async function cashGET(request: Request): Promise<Response> {
  const who = await session(request, false); if (who instanceof Response) return who;
  const locationId = uid(new URL(request.url).searchParams.get("location"));
  if (locationId === undefined) return invalid();
  return run(() => readCash(policyPool(), { ...who, locationId }));
}

/** POST /api/v1/cash/start {location_id, start_date, ones, weekend, expected_version, reason} */
export async function cashStartPOST(request: Request): Promise<Response> {
  const who = await session(request, true); if (who instanceof Response) return who;
  const input = await body(request); if (input === null) return invalid();
  const locationId = uid(input.location_id), startDate = day(input.start_date), ones = cents(input.ones, 0), weekend = cents(input.weekend, 0);
  const expected = typeof input.expected_version === "number" && Number.isSafeInteger(input.expected_version) && input.expected_version >= 0 ? input.expected_version : undefined;
  const reason = note(input.reason);
  if (locationId === undefined || startDate === undefined || ones === undefined || weekend === undefined || expected === undefined || reason === undefined) return invalid();
  return run(() => saveCashStart(policyPool(), { ...who, locationId, startDate, ones, weekend, expectedVersion: expected, reason }));
}

/** PUT /api/v1/cash/weekend-settings {location_id, mode, auto, expected_version} */
export async function cashWeekendSettingsPUT(request: Request): Promise<Response> {
  const who = await session(request, true); if (who instanceof Response) return who;
  const input = await body(request); if (input === null) return invalid();
  const locationId = uid(input.location_id);
  const mode = input.mode === "all" || input.mode === "sat_sun" ? input.mode : undefined;
  const expected = typeof input.expected_version === "number" && Number.isSafeInteger(input.expected_version) ? input.expected_version : undefined;
  if (locationId === undefined || mode === undefined || typeof input.auto !== "boolean" || expected === undefined) return invalid();
  const auto = input.auto;
  return run(() => saveCashWeekendSettings(policyPool(), { ...who, locationId, mode, auto, expectedVersion: expected }));
}

/** PUT /api/v1/cash/managers {location_id, membership_id, allowed} */
export async function cashManagersPUT(request: Request): Promise<Response> {
  const who = await session(request, true); if (who instanceof Response) return who;
  const input = await body(request); if (input === null) return invalid();
  const locationId = uid(input.location_id), membershipId = uid(input.membership_id);
  if (locationId === undefined || membershipId === undefined || typeof input.allowed !== "boolean") return invalid();
  const allowed = input.allowed;
  return run(() => saveCashManagerAccess(policyPool(), { ...who, locationId, membershipId, allowed }));
}

/** POST /api/v1/cash/pickups {request_id, location_id, kind, cents, full, at, note, photo} */
export async function cashPickupsPOST(request: Request): Promise<Response> {
  const who = await session(request, true); if (who instanceof Response) return who;
  const input = await body(request); if (input === null) return invalid();
  const requestId = uid(input.request_id), locationId = uid(input.location_id);
  const which = kind(input.kind), amount = cents(input.cents), text = note(input.note), photo = optionalId(input.photo);
  const at = input.at === undefined || input.at === null ? null : typeof input.at === "string" && !Number.isNaN(Date.parse(input.at)) ? input.at : undefined;
  if (requestId === undefined || locationId === undefined || which === undefined || amount === undefined || typeof input.full !== "boolean"
    || text === undefined || photo === undefined || at === undefined) return invalid(moneyFields(input, { cents: "cents", at: "at" }));
  const full = input.full;
  return run(() => recordCashPickup(policyPool(), { ...who, requestId, locationId, kind: which, cents: amount, full, at, note: text, photo }));
}

/** POST /api/v1/cash/conversions {request_id, location_id, note} */
export async function cashConversionsPOST(request: Request): Promise<Response> {
  const who = await session(request, true); if (who instanceof Response) return who;
  const input = await body(request); if (input === null) return invalid();
  const requestId = uid(input.request_id), locationId = uid(input.location_id), text = note(input.note);
  if (requestId === undefined || locationId === undefined || text === undefined) return invalid();
  return run(() => convertCashWeekend(policyPool(), { ...who, requestId, locationId, note: text }));
}

/** POST /api/v1/cash/movements/<id>/undo {reason} */
export async function cashUndoPOST(request: Request, context: { readonly params: Promise<{ readonly movementId: string }> }): Promise<Response> {
  const who = await session(request, true); if (who instanceof Response) return who;
  const movementId = uid((await context.params).movementId);
  const input = await body(request); if (input === null || movementId === undefined) return invalid();
  const reason = note(input.reason);
  if (reason === undefined || reason === null) return error("INVALID_FIELDS", 422, "Write a reason.");
  return run(() => undoCashMovement(policyPool(), { ...who, movementId, reason }));
}

/** GET /api/v1/cash/transfers?from=YYYY-MM-DD&to=YYYY-MM-DD&cancelled=1 */
export async function cashTransfersGET(request: Request): Promise<Response> {
  const who = await session(request, false); if (who instanceof Response) return who;
  const params = new URL(request.url).searchParams, from = day(params.get("from")), to = day(params.get("to"));
  if (from === undefined || to === undefined) return invalid();
  return run(() => readCashTransfers(policyPool(), { ...who, from, to, cancelled: params.get("cancelled") === "1" }));
}

/** POST /api/v1/cash/transfers {request_id, from_location_id|null, from_kind, from_account_id|null, to_location_id|null, to_kind, to_account_id|null, cents, date, note, photo} */
export async function cashTransfersPOST(request: Request): Promise<Response> {
  const who = await session(request, true); if (who instanceof Response) return who;
  const input = await body(request); if (input === null) return invalid();
  const requestId = uid(input.request_id), fromLocationId = optionalId(input.from_location_id), toLocationId = optionalId(input.to_location_id);
  const fromKind = transferFrom(input.from_kind), toKind = transferTo(input.to_kind), fromAccountId = optionalId(input.from_account_id), toAccountId = optionalId(input.to_account_id);
  const amount = cents(input.cents), date = day(input.date), text = note(input.note), photo = optionalId(input.photo);
  if (requestId === undefined || fromLocationId === undefined || toLocationId === undefined || fromKind === undefined || toKind === undefined
    || fromAccountId === undefined || toAccountId === undefined || amount === undefined || date === undefined || text === undefined || photo === undefined) return invalid(moneyFields(input, { cents: "cents", date: "date" }));
  return run(() => recordCashTransfer(policyPool(), { ...who, requestId, fromLocationId, fromKind, fromAccountId, toLocationId, toKind, toAccountId,
    cents: amount, date, note: text, photo }), 201);
}

/** GET /api/v1/cash/owed (owners and partners): who owes whom. */
export async function cashOwedGET(request: Request): Promise<Response> {
  const who = await session(request, false); if (who instanceof Response) return who;
  return run(() => readOwedMatrix(policyPool(), who));
}

/** GET /api/v1/cash/banks?location=<id> (owners and partners). */
export async function bankAccountsGET(request: Request): Promise<Response> {
  const who = await session(request, false); if (who instanceof Response) return who;
  const locationId = uid(new URL(request.url).searchParams.get("location"));
  if (locationId === undefined) return invalid();
  return run(() => readBankAccounts(policyPool(), { ...who, locationId }));
}

/** POST /api/v1/cash/banks {location_id, account_id|null, bank_name, account_type, account_number, active|null} */
export async function bankAccountsPOST(request: Request): Promise<Response> {
  const who = await session(request, true); if (who instanceof Response) return who;
  const input = await body(request); if (input === null) return invalid();
  const locationId = uid(input.location_id), accountId = optionalId(input.account_id);
  const type: BankAccountType | undefined = input.account_type === "checking" || input.account_type === "savings" || input.account_type === "other" ? input.account_type : undefined;
  const active = input.active === undefined || input.active === null ? null : typeof input.active === "boolean" ? input.active : undefined;
  if (locationId === undefined || accountId === undefined || type === undefined || active === undefined || typeof input.bank_name !== "string"
    || input.bank_name.length > 80 || typeof input.account_number !== "string" || input.account_number.length > 60) return invalid();
  return run(() => saveBankAccount(policyPool(), { ...who, locationId, accountId, name: input.bank_name as string, accountType: type,
    number: input.account_number as string, active }), 201);
}

const areas = ["operations", "schedules", "pay", "cash", "reports", "team", "settings", "invite"] as const;
/** GET /api/v1/manager-access?location=<id>&membership=<id> — owners and partners. */
export async function managerAccessGET(request: Request): Promise<Response> {
  const who = await session(request, false); if (who instanceof Response) return who;
  const params = new URL(request.url).searchParams;
  const locationId = uid(params.get("location")), membershipId = uid(params.get("membership"));
  if (locationId === undefined || membershipId === undefined) return invalid();
  return run(() => readManagerAccess(policyPool(), { ...who, locationId, membershipId }));
}
/** PUT /api/v1/manager-access {location_id, membership_id, area, on} — owners and partners. */
export async function managerAccessPUT(request: Request): Promise<Response> {
  const who = await session(request, true); if (who instanceof Response) return who;
  const input = await body(request); if (input === null) return invalid();
  const locationId = uid(input.location_id), membershipId = uid(input.membership_id);
  const area = areas.find((value) => value === input.area);
  if (locationId === undefined || membershipId === undefined || area === undefined || typeof input.on !== "boolean") return invalid();
  return run(() => setManagerAccess(policyPool(), { ...who, locationId, membershipId, area, on: input.on as boolean }));
}

/** GET /api/v1/person-access?membership=<id>&location=<id> — what one person can use. No location for a partner or the owner. */
export async function personAccessGET(request: Request): Promise<Response> {
  const who = await session(request, false); if (who instanceof Response) return who;
  const params = new URL(request.url).searchParams;
  const membershipId = uid(params.get("membership")), locationId = optionalId(params.get("location"));
  if (membershipId === undefined || locationId === undefined) return invalid();
  return run(() => readPersonAccess(policyPool(), { ...who, membershipId, locationId }));
}
/** PUT /api/v1/person-access {membership_id, location_id, version, changes: [{area, on, chosen}]} — all of them or none. */
export async function personAccessPUT(request: Request): Promise<Response> {
  const who = await session(request, true); if (who instanceof Response) return who;
  const input = await body(request); if (input === null) return invalid();
  const membershipId = uid(input.membership_id), locationId = optionalId(input.location_id), version = input.version;
  if (membershipId === undefined || locationId === undefined || typeof version !== "string" || version.length > 64 ||
      !Array.isArray(input.changes) || input.changes.length < 1 || input.changes.length > accessAreas.length) return invalid();
  const changes: PersonAccessChange[] = [];
  for (const item of input.changes as unknown[]) {
    if (!record(item) || !Array.isArray(item.chosen)) return invalid();
    const area = accessAreas.find((value) => value === item.area), picked = item.chosen as unknown[];
    const chosen = accessChoices.filter((value) => picked.includes(value));
    if (area === undefined || typeof item.on !== "boolean" || chosen.length !== picked.length) return invalid();
    changes.push({ area, on: item.on, chosen });
  }
  return run(() => setPersonAccess(policyPool(), { ...who, membershipId, locationId, version, changes }));
}

/** GET /api/v1/partner-stores?membership=<id> — which stores a partner has. Only the owner. */
export async function partnerStoresGET(request: Request): Promise<Response> {
  const who = await session(request, false); if (who instanceof Response) return who;
  const membershipId = uid(new URL(request.url).searchParams.get("membership")); if (membershipId === undefined) return invalid();
  return run(() => readPartnerStores(policyPool(), { ...who, membershipId }));
}
/** PUT /api/v1/partner-stores {membership_id, all_stores, location_ids, version} — every store, or only these. Only the owner. */
export async function partnerStoresPUT(request: Request): Promise<Response> {
  const who = await session(request, true); if (who instanceof Response) return who;
  const input = await body(request); if (input === null) return invalid();
  const membershipId = uid(input.membership_id), allStores = input.all_stores, version = input.version;
  if (membershipId === undefined || typeof allStores !== "boolean" || typeof version !== "string" || version.length > 64 || !Array.isArray(input.location_ids) || input.location_ids.length > 200) return invalid();
  const locationIds = (input.location_ids as unknown[]).map(uid).filter((value) => value !== undefined);
  if (locationIds.length !== input.location_ids.length) return invalid();
  return run(() => setPartnerStores(policyPool(), { ...who, membershipId, allStores, locationIds, version }));
}

/** GET /api/v1/locations/{id}/setup-changes — who changed each setup box last (owners, partners, the store's managers). */
export async function setupChangesGET(request: Request, context: { params: Promise<{ locationId: string }> }): Promise<Response> {
  const who = await session(request, false); if (who instanceof Response) return who;
  const locationId = uid((await context.params).locationId); if (locationId === undefined) return invalid();
  return run(() => readSetupChanges(policyPool(), { ...who, locationId }));
}

/** GET /api/v1/manager-invites — a manager's invite stores and the invitations they sent. */
export async function managerInvitesGET(request: Request): Promise<Response> {
  const who = await session(request, false); if (who instanceof Response) return who;
  return run(() => readManagerInvites(policyPool(), who.sessionId));
}
/** POST /api/v1/manager-invites {email, role, location_id, expires_in_hours} — the private link is returned once. */
export async function managerInvitesPOST(request: Request): Promise<Response> {
  const who = await session(request, true); if (who instanceof Response) return who;
  const key = idempotencyKey(request), input = await body(request); if (input === null || key === null) return invalid();
  const locationId = uid(input.location_id), hours = input.expires_in_hours;
  const role = input.role === "employee" || input.role === "manager" ? input.role : undefined;
  if (locationId === undefined || role === undefined || typeof input.email !== "string" || input.email.length > 254 ||
      typeof hours !== "number" || !Number.isInteger(hours) || hours < 1 || hours > 168) return invalid();
  const email = input.email;
  return run(async () => {
    const created = await createManagerInvite(policyPool(), { sessionId: who.sessionId, email, role, locationId, expiresInHours: hours, idempotencyKey: key });
    const redeemUrl = `/enroll#token=${encodeURIComponent(created.secret)}`;
    const emailSent = await sendInvitationEmail({ email, role, redeemPath: redeemUrl, expiresInHours: hours, inviterName: who.inviterName });
    return { id: created.id, version: created.version, expires_at: created.expires_at, redeem_url: redeemUrl, email_sent: emailSent };
  }, 201);
}
/** POST /api/v1/manager-invites/{id}/revoke {expected_version} */
export async function managerInviteRevokePOST(request: Request, context: { params: Promise<{ invitationId: string }> }): Promise<Response> {
  const who = await session(request, true); if (who instanceof Response) return who;
  const id = uid((await context.params).invitationId), input = await body(request);
  const version = input?.expected_version;
  if (id === undefined || typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) return invalid();
  return run(() => revokeManagerInvite(policyPool(), { sessionId: who.sessionId, id, version }));
}
