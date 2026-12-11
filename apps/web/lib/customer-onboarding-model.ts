import type { CustomerSetup, CustomerSetupIntent, CustomerSetupRecovery, CustomerSetupRecoveryPage, CustomerSetupReview } from "@bm/database";

export interface CustomerSetupFields {
  readonly owner_email: string; readonly business_name: string; readonly legal_name: string; readonly location_name: string;
  readonly location_type: string; readonly timezone: string; readonly business_day_cutoff: string; readonly pnc_window_cutoff: string;
}
export type SetupField = keyof CustomerSetupFields;
const limits: Readonly<Record<"business_name" | "legal_name" | "location_name", number>> = { business_name: 150, legal_name: 200, location_name: 150 };
const control = /[\u0000-\u001f\u007f]/u;
export function validateCustomerSetupFields(fields: CustomerSetupFields): { readonly intent: Required<CustomerSetupIntent> | null; readonly errors: Readonly<Partial<Record<SetupField, string>>> } {
  const errors: Partial<Record<SetupField, string>> = {};
  const keys: readonly SetupField[] = ["owner_email", "business_name", "legal_name", "location_name", "location_type", "timezone", "business_day_cutoff", "pnc_window_cutoff"];
  const text = Object.fromEntries(keys.map((key) => [key, typeof fields[key] === "string" ? fields[key].trim() : ""])) as unknown as CustomerSetupFields;
  for (const key of keys) if (typeof fields[key] !== "string" || control.test(fields[key])) errors[key] = "Use plain text without control characters.";
  if (new TextEncoder().encode(text.owner_email).length > 254 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/u.test(text.owner_email)) errors.owner_email = "Enter the intended owner’s email address.";
  for (const key of Object.keys(limits) as (keyof typeof limits)[]) if (!text[key] || text[key].length > limits[key]) errors[key] = `Enter 1–${limits[key]} characters.`;
  if (text.location_type !== "gas_station" && text.location_type !== "restaurant") errors.location_type = "Choose a location type.";
  try { if (!text.timezone) throw new Error(); new Intl.DateTimeFormat("en-US", { timeZone: text.timezone }); }
  catch { errors.timezone = "Enter the location’s IANA time zone, such as America/New_York."; }
  for (const key of ["business_day_cutoff", "pnc_window_cutoff"] as const) if (!/^([01][0-9]|2[0-3]):[0-5][0-9]$/u.test(text[key])) errors[key] = "Enter an explicit local time in HH:MM format.";
  if (Object.keys(errors).length) return { intent: null, errors };
  return { intent: Object.freeze({ ...text, owner_email: text.owner_email.toLowerCase(), location_type: text.location_type as "gas_station" | "restaurant", business_day_cutoff: `${text.business_day_cutoff}:00`, pnc_window_cutoff: `${text.pnc_window_cutoff}:00` }), errors };
}

/** One immutable request identity through a lost reply. It is held only in memory. */
export class CustomerSetupAttempt {
  readonly key: string;
  readonly intent: Required<CustomerSetupIntent>;
  private inFlight = false;
  private acknowledged: CustomerSetupRecovery | null = null;
  private uncertain = false;
  constructor(intent: Required<CustomerSetupIntent>, key: string) {
    if (key.length < 8 || key.length > 200 || control.test(key)) throw new Error("A stable request key is required.");
    this.key = key; this.intent = Object.freeze({ ...intent });
  }
  async send(submit: (intent: Required<CustomerSetupIntent>, key: string) => Promise<CustomerSetupRecovery>): Promise<CustomerSetupRecovery> {
    if (this.inFlight) throw new Error("This setup request is already in progress.");
    this.inFlight = true;
    try {
      const recovery = decodeCustomerSetupRecovery(await submit(this.intent, this.key));
      if (!recovery || Object.keys(this.intent).some((key) => this.intent[key as keyof typeof this.intent] !== recovery.intent[key as keyof typeof this.intent]))
        throw new Error("The server did not return a readable original setup receipt. Retry this same request.");
      this.acknowledged = recovery; return recovery;
    } catch (error) {
      const refusal = error !== null && typeof error === "object" && "status" in error && "outcome" in error
        && error.outcome === "refused" && [400, 401, 403, 404, 409, 415, 422, 429].includes(Number(error.status));
      if (!refusal) this.uncertain = true;
      throw error;
    }
    finally { this.inFlight = false; }
  }
  get confirmed(): boolean { return this.acknowledged !== null; }
  get result(): CustomerSetupRecovery | null { return this.acknowledged; }
  get canEdit(): boolean { return !this.inFlight && !this.uncertain && !this.confirmed; }
}

export const setupStateText: Readonly<Record<CustomerSetup["state"], string>> = {
  awaiting_owner_verification: "Waiting for owner sign-in", awaiting_owner_acceptance: "Waiting for owner confirmation",
  ready_to_provision: "Ready to create the business", provisioned: "Business created — location setup still needs review", expired: "Request expired", revoked: "Request revoked"
};
export function ownerCanAccept(setup: CustomerSetup): boolean {
  return setup.state === "awaiting_owner_acceptance" && setup.owner_verified && setup.owner_accepted_at === null && setup.tenant_id === null;
}
export function operatorCanProvision(setup: CustomerSetup): boolean {
  return setup.state === "ready_to_provision" && setup.owner_verified && setup.owner_accepted_at !== null && setup.tenant_id === null;
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const storedCutoff = /^([01][0-9]|2[0-3]):[0-5][0-9]:00$/u;
const stamp = (value: unknown): value is string => typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.[0-9]{1,6})?(?:Z|[+-]\d{2}:\d{2})$/u.test(value) && Number.isFinite(Date.parse(value));
const recordOf = (value: unknown): Record<string, unknown> | null => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;

/** Runtime receipt validation is separate from HTTP200 and from server authority. */
export function decodeCustomerSetup(value: unknown, expected?: { readonly setupId?: string; readonly ownerId?: string }): CustomerSetup | null {
  const setup = recordOf(value);
  if (!setup || typeof setup.id !== "string" || !uuid.test(setup.id) || typeof setup.owner_user_id !== "string" || !uuid.test(setup.owner_user_id)
    || (expected?.setupId !== undefined && setup.id !== expected.setupId) || (expected?.ownerId !== undefined && setup.owner_user_id !== expected.ownerId)
    || typeof setup.owner_verified !== "boolean" || setup.currency !== "USD" || typeof setup.state !== "string" || !Object.hasOwn(setupStateText, setup.state)
    || !stamp(setup.created_at) || !stamp(setup.expires_at) || !(setup.owner_accepted_at === null || stamp(setup.owner_accepted_at))
    || !(setup.provisioned_at === null || stamp(setup.provisioned_at))) return null;
  for (const key of ["tenant_id", "legal_entity_id", "location_id", "owner_membership_id"]) if (setup[key] !== null && (typeof setup[key] !== "string" || !uuid.test(setup[key] as string))) return null;
  for (const key of Object.keys(limits) as (keyof typeof limits)[]) if (typeof setup[key] !== "string" || !(setup[key] as string).trim() || (setup[key] as string).length > limits[key] || control.test(setup[key] as string)) return null;
  if (setup.location_type !== "gas_station" && setup.location_type !== "restaurant") return null;
  if (typeof setup.timezone !== "string" || !setup.timezone || control.test(setup.timezone)) return null;
  try { new Intl.DateTimeFormat("en-US", { timeZone: setup.timezone }); } catch { return null; }
  if (setup.state === "provisioned") {
    if (setup.setup_status !== "not_evaluated" || setup.tenant_id === null || setup.legal_entity_id === null || setup.location_id === null || setup.owner_membership_id === null || setup.provisioned_at === null || setup.owner_accepted_at === null) return null;
  } else if (setup.setup_status !== "not_provisioned" || setup.tenant_id !== null || setup.legal_entity_id !== null || setup.location_id !== null || setup.owner_membership_id !== null || setup.provisioned_at !== null) return null;
  if (setup.state === "awaiting_owner_acceptance" && (!setup.owner_verified || setup.owner_accepted_at !== null)) return null;
  if (setup.state === "ready_to_provision" && (!setup.owner_verified || setup.owner_accepted_at === null)) return null;
  return Object.freeze({ ...setup }) as unknown as CustomerSetup;
}

export function decodeCustomerSetupReview(value: unknown, expected?: { readonly setupId?: string; readonly ownerId?: string }): CustomerSetupReview | null {
  const review = recordOf(value), setup = decodeCustomerSetup(review?.setup, expected), source = recordOf(review?.intent);
  const keys: readonly SetupField[] = ["owner_email", "business_name", "legal_name", "location_name", "location_type", "timezone", "business_day_cutoff", "pnc_window_cutoff"];
  if (!setup || !source || Object.keys(source).length !== keys.length || keys.some((key) => typeof source[key] !== "string" || control.test(source[key] as string))) return null;
  if (typeof source.owner_email !== "string" || new TextEncoder().encode(source.owner_email).length > 254 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/u.test(source.owner_email)
    || typeof source.business_day_cutoff !== "string" || !storedCutoff.test(source.business_day_cutoff)
    || typeof source.pnc_window_cutoff !== "string" || !storedCutoff.test(source.pnc_window_cutoff)) return null;
  for (const key of ["business_name", "legal_name", "location_name", "location_type", "timezone"] as const) if (source[key] !== setup[key]) return null;
  const intent = Object.fromEntries(keys.map((key) => [key, source[key]])) as Required<CustomerSetupIntent>;
  return Object.freeze({ setup, intent: Object.freeze(intent) });
}

export function decodeCustomerSetupRecovery(value: unknown): CustomerSetupRecovery | null {
  const source = recordOf(value), review = decodeCustomerSetupReview(value);
  if (!source || !review || typeof source.command_key !== "string" || source.command_key.length < 8 || source.command_key.length > 200 || control.test(source.command_key)
    || typeof source.intent_sha256 !== "string" || !/^[0-9a-f]{64}$/u.test(source.intent_sha256)) return null;
  return Object.freeze({ ...review, command_key: source.command_key, intent_sha256: source.intent_sha256 });
}

export function decodeCustomerSetupRecoveryPage(value: unknown): CustomerSetupRecoveryPage | null {
  const source = recordOf(value);
  if (!source || !Array.isArray(source.items) || source.items.length > 50) return null;
  const items = source.items.map((item: unknown) => decodeCustomerSetupRecovery(item));
  if (items.some((item) => item === null) || new Set(items.map((item) => item?.setup.id)).size !== items.length) return null;
  const cursor = source.next_cursor === null ? null : recordOf(source.next_cursor);
  if (source.next_cursor !== null && (!cursor || typeof cursor.id !== "string" || !uuid.test(cursor.id) || !stamp(cursor.created_at))) return null;
  return { items: items as CustomerSetupRecovery[], next_cursor: cursor === null ? null : { id: cursor.id as string, created_at: cursor.created_at as string } };
}

export class OnboardingScopeEndedError extends Error {
  constructor() { super("Your account or page changed. An interrupted request may already have been saved; check the original setup from your current authorized account."); }
}
export function onboardingAuthorityDenied(status: number, code?: unknown): boolean {
  return status === 401 || status === 403 || (status === 409 && code === "SESSION_CHANGED");
}
export interface OnboardingOperation {
  readonly signal: AbortSignal;
  readonly expectedSessionId: string;
  assertCurrent(): void;
  isCurrent(): boolean;
  publish<T>(apply: () => T): T;
  denyAuthority(): void;
  cancel(): void;
  release(): void;
}

/** A generation fence and owned abort handles; neither abort nor retirement undoes a server commit. */
export class OnboardingSessionScope {
  private generation = 0;
  private active = false;
  private authorityDenied = false;
  private reference: string | null = null;
  private readonly requests = new Set<AbortController>();
  constructor(readonly actorId: string, readonly sessionId: string, private readonly onAuthorityDenied: () => void = () => undefined) {}
  activate(): void { this.retire(); this.active = !this.authorityDenied; }
  retire(): void { this.active = false; this.generation++; for (const request of this.requests) request.abort(); this.requests.clear(); }
  rememberReference(reference: string): void { if (uuid.test(reference)) this.reference = reference; }
  get originalReference(): string | null { return this.reference; }
  capture(): OnboardingOperation {
    if (!this.active) throw new OnboardingScopeEndedError();
    const generation = this.generation, controller = new AbortController();
    let closed = false;
    this.requests.add(controller);
    const current = () => !closed && this.active && generation === this.generation && !controller.signal.aborted;
    const assert = () => { if (!current()) throw new OnboardingScopeEndedError(); };
    const release = () => { closed = true; this.requests.delete(controller); };
    return { signal: controller.signal, expectedSessionId: this.sessionId, assertCurrent: assert, isCurrent: current,
      publish: (apply) => { assert(); return apply(); },
      denyAuthority: () => { assert(); this.authorityDenied = true; this.retire(); this.onAuthorityDenied(); },
      cancel: () => { controller.abort(); release(); }, release };
  }
}

export function sameCustomerSetupIdentity(left: CustomerSetup, right: CustomerSetup): boolean {
  return (["id", "owner_user_id", "business_name", "legal_name", "location_name", "location_type", "timezone", "currency"] as const).every((key) => left[key] === right[key]);
}
