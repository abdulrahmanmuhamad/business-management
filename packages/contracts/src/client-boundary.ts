/** Small supported client surface. The contract check verifies every method and
 * path against the served OpenAPI document. This catalogue grants no access. */
export const clientOperations = {
  businesses: { method: "GET", success: 200, path: "/me/tenants" },
  selectBusiness: { method: "POST", success: 200, path: "/session/tenant" },
  locations: { method: "GET", success: 200, path: "/me/locations" },
  safeDrops: { method: "GET", success: 200, path: "/locations/{locationId}/safe-drops" },
  safeDrop: { method: "GET", success: 200, path: "/locations/{locationId}/safe-drops/{recordId}" },
  createSafeDrop: { method: "POST", success: 201, path: "/locations/{locationId}/safe-drops" },
  openIntents: { method: "GET", success: 200, path: "/me/submission-intents" },
  prepareIntent: { method: "POST", success: 201, path: "/me/submission-intents" },
  resolveIntent: { method: "PATCH", success: 200, path: "/me/submission-intents/{intentId}" }
} as const;
export type ClientOperation = keyof typeof clientOperations;
