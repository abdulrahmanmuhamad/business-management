import { describe, expect, it } from "vitest";
import {
  authorize,
  deriveSupportActions,
  deriveSupportFeatures,
  deriveSupportFields,
  supportRecordTypeFeatures
} from "@bm/domain";
import {
  isSupportJsonRequest,
  parseSupportApprovalBody,
  parseSupportCancellationBody,
  parseSupportRequestBody,
  supportIdempotencyKey
} from "../../apps/web/lib/support-api.js";

const administratorId = "10000000-0000-4000-8000-000000000001";
const locationId = "20000000-0000-4000-8000-000000000001";
const request = {
  administrator_id: administratorId,
  location_ids: [locationId],
  actions: ["view", "export"],
  fields: ["*", "name"],
  starts_at: "2026-09-17T12:00:00Z",
  ends_at: "2026-09-17T13:00:00Z",
  notes: "Requested for a bounded investigation.",
  mode: "READ_ONLY",
  record_types: ["locations", "evidence"]
};

describe("BM-011 frozen support contracts", () => {
  it("accepts only the exact SupportRequest, SupportApproval, and Cancellation fields", () => {
    expect(parseSupportRequestBody(request)).toEqual(request);
    expect(parseSupportRequestBody({ ...request, tenant_id: administratorId })).toBeNull();
    expect(parseSupportRequestBody({ ...request, features: ["about"] })).toBeNull();
    expect(parseSupportApprovalBody({
      expected_version: 1,
      starts_at: request.starts_at,
      ends_at: request.ends_at,
      actions: ["view"],
      fields: ["name"],
      mode: "READ_ONLY",
      record_types: ["locations"]
    })).not.toBeNull();
    expect(parseSupportApprovalBody({
      expected_version: 1,
      administrator_id: administratorId,
      starts_at: request.starts_at,
      ends_at: request.ends_at,
      actions: ["view"],
      fields: [],
      mode: "READ_ONLY",
      record_types: ["locations"]
    })).toBeNull();
    expect(parseSupportCancellationBody({ expected_version: 2, notes: "Done" }))
      .toEqual({ expected_version: 2, notes: "Done" });
    expect(parseSupportCancellationBody({ expected_version: 2, state: "revoked" })).toBeNull();
  });

  it("enforces strict scopes, unique arrays, RFC3339 intervals, and READ_ONLY actions", () => {
    expect(parseSupportRequestBody({ ...request, actions: ["view", "view"] })).toBeNull();
    expect(parseSupportRequestBody({ ...request, location_ids: [] })).toBeNull();
    expect(parseSupportRequestBody({ ...request, record_types: ["support_grants"] })).toBeNull();
    expect(parseSupportRequestBody({ ...request, actions: ["edit"] })).not.toBeNull();
    expect(parseSupportRequestBody({ ...request, mode: "FULL", actions: ["edit"] })).not.toBeNull();
    expect(parseSupportRequestBody({ ...request, starts_at: request.ends_at })).not.toBeNull();
    expect(parseSupportRequestBody({ ...request, ends_at: "2026-02-30T13:00:00Z" })).toBeNull();
  });

  it("uses one reviewed record-type mapping and treats public star as a literal", () => {
    expect(supportRecordTypeFeatures.business_roles)
      .toEqual(["memberships", "location_assignments", "permissions"]);
    expect(deriveSupportFeatures(["payroll", "scheduling", "payroll"]))
      .toEqual(["payroll", "employee_rates", "schedules"]);
    expect(deriveSupportActions(["view", "settings"]))
      .toEqual(["view", "manage_settings"]);
    expect(deriveSupportFields(["*", "name"]))
      .toEqual(["public-literal:*", "name"]);
    expect(authorize({
      grants: [],
      support: {
        scopeContractVersion: 1,
        mode: "READ_ONLY",
        locations: [locationId],
        recordTypes: ["locations"],
        publicActions: ["view"],
        publicFields: ["*"]
      }
    }, {
      locationId,
      feature: "about",
      action: "view",
      fields: ["*"]
    }).allowed).toBe(true);
    expect(authorize({
      grants: [],
      support: {
        scopeContractVersion: 1,
        mode: "READ_ONLY",
        locations: [locationId],
        recordTypes: ["locations"],
        publicActions: ["view"],
        publicFields: ["*"]
      }
    }, {
      locationId,
      feature: "about",
      action: "view",
      fields: ["name"]
    }).allowed).toBe(false);
  });

  it("requires exact JSON content type and the one-to-128 idempotency envelope", () => {
    expect(isSupportJsonRequest(new Request("http://localhost", {
      method: "POST", headers: { "content-type": "application/json; charset=utf-8" }
    }))).toBe(true);
    expect(isSupportJsonRequest(new Request("http://localhost", {
      method: "POST", headers: { "content-type": "text/plain" }
    }))).toBe(false);
    expect(supportIdempotencyKey(new Request("http://localhost", {
      headers: { "idempotency-key": "x" }
    }))).toBe("x");
    expect(supportIdempotencyKey(new Request("http://localhost", {
      headers: { "idempotency-key": "x".repeat(129) }
    }))).toBeNull();
  });
});
