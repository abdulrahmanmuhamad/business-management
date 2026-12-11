import { describe, expect, it, vi } from "vitest";
import type { CustomerSetup, CustomerSetupRecovery } from "@bm/database";
import { CustomerSetupAttempt, OnboardingSessionScope, OnboardingScopeEndedError, decodeCustomerSetup, decodeCustomerSetupReview, decodeCustomerSetupRecovery, decodeCustomerSetupRecoveryPage, onboardingAuthorityDenied, operatorCanProvision, ownerCanAccept, validateCustomerSetupFields } from "../../apps/web/lib/customer-onboarding-model";

const fields = { owner_email: " Owner@Example.test ", business_name: " Synthetic customer ", legal_name: " Synthetic LLC ", location_name: " Synthetic store ", location_type: "gas_station", timezone: "America/New_York", business_day_cutoff: "06:00", pnc_window_cutoff: "22:00" };
const intent = () => {
  const result = validateCustomerSetupFields(fields).intent;
  if (!result) throw new Error("Synthetic intent invalid");
  return result;
};
const setup = (): CustomerSetup => ({
  id: "10000000-0000-4000-8000-000000000001", business_name: "Synthetic customer", legal_name: "Synthetic LLC", location_name: "Synthetic store", location_type: "gas_station", timezone: "America/New_York", currency: "USD",
  owner_user_id: "20000000-0000-4000-8000-000000000001", owner_verified: false, owner_accepted_at: null, expires_at: "2026-12-17T12:00:00Z", tenant_id: null, legal_entity_id: null, location_id: null, owner_membership_id: null,
  state: "awaiting_owner_verification", setup_status: "not_provisioned", created_at: "2026-12-10T12:00:00Z", provisioned_at: null
});
const recovery = (): CustomerSetupRecovery => ({ setup: setup(), intent: intent(), command_key: "canonical-original-key", intent_sha256: "a".repeat(64) });
const refusal = (status: number) => Object.assign(new Error("Synthetic refusal"), { status, outcome: "refused" });

describe("guided customer setup immutable command and review model", () => {
  it("requires explicit calendars/type and preserves exact entered values through canonical formatting", () => {
    const result = validateCustomerSetupFields(fields);
    expect(result.errors).toEqual({});
    expect(result.intent).toEqual({ ...fields, owner_email: "owner@example.test", business_name: "Synthetic customer", legal_name: "Synthetic LLC", location_name: "Synthetic store", business_day_cutoff: "06:00:00", pnc_window_cutoff: "22:00:00" });
    expect(validateCustomerSetupFields({ ...fields, business_day_cutoff: "", pnc_window_cutoff: "", location_type: "" })).toMatchObject({ intent: null, errors: { business_day_cutoff: expect.any(String), pnc_window_cutoff: expect.any(String), location_type: expect.any(String) } });
    expect(validateCustomerSetupFields({ ...fields, timezone: "UTC", location_type: "restaurant" }).intent?.timezone).toBe("UTC");
  });

  it("refuses invalid/control/overflow fields without silently truncating names or choosing defaults", () => {
    for (const wrong of [{ timezone: "not/a-zone" }, { owner_email: "no address" }, { business_name: "x".repeat(151) }, { legal_name: "a\nb" }, { business_day_cutoff: "24:00" }, { pnc_window_cutoff: "22:00:15" }])
      expect(validateCustomerSetupFields({ ...fields, ...wrong }).intent).toBeNull();
    const original = { ...fields, tenant_id: "forged", role: "primary_owner" };
    expect(validateCustomerSetupFields(original).intent).not.toHaveProperty("tenant_id");
    expect(validateCustomerSetupFields(original).intent).not.toHaveProperty("role");
  });

  it("freezes a copied intent and reuses the same original key/body after a lost reply", async () => {
    const mutable = { ...intent() }, attempt = new CustomerSetupAttempt(mutable, "original-command-key"), observed: unknown[] = [];
    mutable.business_name = "Later typing";
    const submit = vi.fn(async (body, key) => { observed.push([body, key]); if (observed.length === 1) throw new TypeError("Lost reply"); return recovery(); });
    await expect(attempt.send(submit)).rejects.toThrow("Lost reply");
    expect(attempt.canEdit).toBe(false); expect(attempt.confirmed).toBe(false);
    await expect(attempt.send(submit)).resolves.toMatchObject({ command_key: "canonical-original-key", setup: { business_name: "Synthetic customer" } });
    expect(observed[0]).toEqual(observed[1]); expect(observed[0]).toEqual([intent(), "original-command-key"]);
    expect(attempt.confirmed).toBe(true); expect(attempt.result?.setup.id).toBe(setup().id);
    expect(Object.isFrozen(attempt.intent)).toBe(true); expect(Object.isFrozen(attempt.result?.intent)).toBe(true);
  });

  it("does not convert a later refusal into proof that an earlier uncertain command never committed", async () => {
    const attempt = new CustomerSetupAttempt(intent(), "original-command-key");
    await expect(attempt.send(async () => { throw new TypeError("Lost reply"); })).rejects.toThrow();
    for (const status of [401, 403, 409, 422, 429]) {
      await expect(attempt.send(async () => { throw refusal(status); })).rejects.toThrow();
      expect(attempt.canEdit).toBe(false);
    }
    const firstRefused = new CustomerSetupAttempt(intent(), "refused-command-key");
    await expect(firstRefused.send(async () => { throw refusal(422); })).rejects.toThrow();
    expect(firstRefused.canEdit).toBe(true);
  });

  it("prevents overlapping sends and treats unreadable/mismatched success receipts as uncertain", async () => {
    const attempt = new CustomerSetupAttempt(intent(), "original-command-key");
    let release: ((value: CustomerSetupRecovery) => void) | undefined;
    const first = attempt.send(() => new Promise((resolve) => { release = resolve; }));
    expect(attempt.canEdit).toBe(false);
    await expect(attempt.send(async () => recovery())).rejects.toThrow("already in progress");
    release?.(recovery()); await first;
    for (const invalid of [{}, { ...recovery(), intent: { ...intent(), pnc_window_cutoff: "21:00:00" } }, { ...recovery(), setup: { ...setup(), business_name: "Different business" } }]) {
      const broken = new CustomerSetupAttempt(intent(), "invalid-receipt-key");
      await expect(broken.send(async () => invalid as CustomerSetupRecovery)).rejects.toThrow("readable original setup receipt");
      expect(broken.confirmed).toBe(false); expect(broken.canEdit).toBe(false);
    }
  });

  it("derives stage-specific UI actions without granting owner or operator authority", () => {
    expect(ownerCanAccept(setup())).toBe(false); expect(operatorCanProvision(setup())).toBe(false);
    const verified = { ...setup(), owner_verified: true, state: "awaiting_owner_acceptance" as const };
    expect(ownerCanAccept(verified)).toBe(true); expect(operatorCanProvision(verified)).toBe(false);
    const accepted = { ...verified, owner_accepted_at: "2026-12-10T13:00:00Z", state: "ready_to_provision" as const };
    expect(ownerCanAccept(accepted)).toBe(false); expect(operatorCanProvision(accepted)).toBe(true);
    for (const state of ["expired", "revoked", "provisioned"] as const) {
      expect(ownerCanAccept({ ...accepted, state })).toBe(false); expect(operatorCanProvision({ ...accepted, state })).toBe(false);
    }
    expect(operatorCanProvision({ ...accepted, tenant_id: "30000000-0000-4000-8000-000000000001" })).toBe(false);
  });
});


describe("onboarding runtime receipt and session publication boundaries", () => {
  const validReview = () => ({ setup: { ...setup(), owner_verified: true, state: "awaiting_owner_acceptance" as const }, intent: intent() });
  it("requires a complete addressed-owner review with both exact stored cutoffs before confirmation", () => {
    const valid = validReview(), expected = { setupId: valid.setup.id, ownerId: valid.setup.owner_user_id };
    expect(decodeCustomerSetupReview(valid, expected)).toEqual(valid);
    const malformed = [null, {}, { ...valid, intent: null }, { ...valid, intent: undefined },
      { ...valid, intent: { ...valid.intent, business_day_cutoff: "" } },
      { ...valid, intent: { ...valid.intent, pnc_window_cutoff: "24:00:00" } },
      { ...valid, intent: { ...valid.intent, pnc_window_cutoff: undefined } },
      { ...valid, intent: { ...valid.intent, business_day_cutoff: "06:30:15" } },
      { ...valid, intent: { ...valid.intent, location_name: "Different location" } },
      { ...valid, intent: { ...valid.intent, timezone: "UTC" } },
      { ...valid, setup: { ...valid.setup, id: "90000000-0000-4000-8000-000000000001" } },
      { ...valid, setup: { ...valid.setup, owner_user_id: "90000000-0000-4000-8000-000000000002" } }];
    for (const candidate of malformed) expect(decodeCustomerSetupReview(candidate, expected)).toBeNull();
    expect(decodeCustomerSetupRecovery({ ...recovery(), intent: null })).toBeNull();
    expect(decodeCustomerSetup({ ...valid.setup, state: "provisioned" })).toBeNull();
  });
  it("recognizes a structurally complete provision receipt and refuses unreadable replacements", () => {
    const provisioned: CustomerSetup = { ...setup(), owner_verified: true, owner_accepted_at: "2026-12-10T13:00:00Z", state: "provisioned", setup_status: "not_evaluated", provisioned_at: "2026-12-10T13:01:00Z", tenant_id: "30000000-0000-4000-8000-000000000001", legal_entity_id: "40000000-0000-4000-8000-000000000001", location_id: "50000000-0000-4000-8000-000000000001", owner_membership_id: "60000000-0000-4000-8000-000000000001" };
    expect(decodeCustomerSetup(provisioned, { setupId: setup().id, ownerId: setup().owner_user_id })).toEqual(provisioned);
    for (const candidate of [{}, { ...provisioned, location_id: null }, { ...provisioned, owner_accepted_at: null }, { ...provisioned, currency: "invalid" }]) expect(decodeCustomerSetup(candidate)).toBeNull();
  });
  it("requires a bounded readable recovery page and valid cursor before exposing command controls", () => {
    const valid = { items: [recovery()], next_cursor: { id: setup().id, created_at: setup().created_at } };
    expect(decodeCustomerSetupRecoveryPage(valid)).toEqual(valid);
    expect(decodeCustomerSetupRecoveryPage({ items: [], next_cursor: null })).toEqual({ items: [], next_cursor: null });
    for (const candidate of [{}, { ...valid, next_cursor: {} }, { ...valid, next_cursor: undefined }, { ...valid, items: [recovery(), recovery()] }, { ...valid, items: Array.from({ length: 51 }, recovery) }, { ...valid, items: [{ ...recovery(), intent: null }] }])
      expect(decodeCustomerSetupRecoveryPage(candidate)).toBeNull();
  });
  it("aborts owned requests and prevents delayed old-session responses or confirmation callbacks from publishing", async () => {
    const scope = new OnboardingSessionScope("operator", "captured-session"); scope.activate();
    const operation = scope.capture(), published = vi.fn();
    let complete: ((value: string) => void) | undefined;
    const pending = new Promise<string>((resolve) => { complete = resolve; }).then((value) => operation.publish(() => published(value)));
    expect(operation.expectedSessionId).toBe("captured-session");
    scope.retire();
    expect(operation.signal.aborted).toBe(true);
    scope.activate(); // A replacement render cannot revive the prior generation.
    complete?.("old actor private response");
    await expect(pending).rejects.toBeInstanceOf(OnboardingScopeEndedError);
    expect(published).not.toHaveBeenCalled(); expect(operation.isCurrent()).toBe(false);
    const current = scope.capture(); current.publish(() => published("current actor")); expect(published).toHaveBeenCalledExactlyOnceWith("current actor");
    current.release(); expect(() => current.publish(() => published("too late"))).toThrow(OnboardingScopeEndedError);
  });
  it("keeps an aborted command uncertain and reuses its original identity after authorized recovery", async () => {
    const scope = new OnboardingSessionScope("operator", "original-session"); scope.activate();
    const operation = scope.capture(), attempt = new CustomerSetupAttempt(intent(), "original-aborted-key");
    let finish: (() => void) | undefined;
    const pending = attempt.send(async () => { await new Promise<void>((resolve) => { finish = resolve; }); operation.assertCurrent(); return recovery(); });
    scope.retire(); finish?.();
    await expect(pending).rejects.toBeInstanceOf(OnboardingScopeEndedError);
    expect(attempt.confirmed).toBe(false); expect(attempt.canEdit).toBe(false);
    const sent = vi.fn(async () => recovery()); await attempt.send(sent);
    expect(sent).toHaveBeenCalledWith(intent(), "original-aborted-key");
  });
  it("immediately fences confirmed authority loss while keeping unknown request identity and known reference", async () => {
    for (const [status, code] of [[401, undefined], [403, undefined], [409, "SESSION_CHANGED"]] as const) {
      const clearProtectedProjection = vi.fn(), scope = new OnboardingSessionScope("operator", "original-session", clearProtectedProjection);
      scope.activate(); scope.rememberReference(setup().id);
      const command = scope.capture(), concurrentRead = scope.capture(), attempt = new CustomerSetupAttempt(intent(), "authority-original-key");
      await expect(attempt.send(async () => {
        expect(onboardingAuthorityDenied(status, code)).toBe(true);
        command.denyAuthority(); command.assertCurrent(); return recovery();
      })).rejects.toBeInstanceOf(OnboardingScopeEndedError);
      expect(clearProtectedProjection).toHaveBeenCalledExactlyOnceWith();
      expect(command.signal.aborted).toBe(true); expect(concurrentRead.signal.aborted).toBe(true);
      expect(() => concurrentRead.publish(() => "old private data")).toThrow(OnboardingScopeEndedError);
      scope.activate(); expect(() => scope.capture()).toThrow(OnboardingScopeEndedError);
      expect(scope.originalReference).toBe(setup().id);
      expect(attempt.key).toBe("authority-original-key"); expect(attempt.intent).toEqual(intent()); expect(attempt.canEdit).toBe(false);
    }
  });
  it("does not treat unavailable replies, missing references or ordinary state conflicts as an account switch", async () => {
    for (const [status, code] of [[503, "UNAVAILABLE"], [404, "NOT_FOUND"], [409, "STATE_CONFLICT"], [409, undefined], [422, "INVALID_REQUEST"]] as const)
      expect(onboardingAuthorityDenied(status, code)).toBe(false);
    const cleared = vi.fn(), scope = new OnboardingSessionScope("operator", "original-session", cleared); scope.activate();
    const operation = scope.capture(), attempt = new CustomerSetupAttempt(intent(), "unknown-original-key");
    await expect(attempt.send(async () => { throw new Error("503 outcome unknown"); })).rejects.toThrow("unknown");
    await expect(attempt.send(async () => { throw refusal(409); })).rejects.toThrow();
    expect(operation.publish(() => "review remains reachable")).toBe("review remains reachable");
    expect(cleared).not.toHaveBeenCalled(); expect(attempt.canEdit).toBe(false); expect(attempt.key).toBe("unknown-original-key");
  });
});
