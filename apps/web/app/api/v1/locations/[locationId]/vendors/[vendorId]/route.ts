import { uuidString } from "../../../../../../../lib/api-security";
import { getPermanentVendorApplication, operationsSession } from "../../../../../../../lib/operations";
import { operationsError, operationsLocationAllowed, permanentVendorDatabaseError } from "../../../../../../../lib/operations-api";
import { authenticatedContext, policyPool } from "../../../../../../../lib/server-context";

const PRIVATE_HEADERS = { "cache-control": "no-store, private", pragma: "no-cache" } as const;

export async function GET(request: Request, context: { params: Promise<{ locationId: string; vendorId: string }> }) {
  const current = await authenticatedContext();
  if (current === null) return operationsError("UNAUTHENTICATED", 401, "Authentication is required.");
  const { locationId, vendorId } = await context.params;
  if (uuidString(locationId) === null || uuidString(vendorId) === null || current.policy.tenantId === undefined ||
      !operationsLocationAllowed(current.policy, locationId)) {
    return operationsError("NOT_FOUND", 404, "The requested vendor was not found.");
  }
  if ([...new URL(request.url).searchParams.keys()].length !== 0) return operationsError("INVALID_REQUEST", 400, "Vendor query is invalid.");
  try {
    const result = await getPermanentVendorApplication(policyPool(), { ...operationsSession(current),
      pathLocationId: locationId, vendorId });
    return result === null ? operationsError("NOT_FOUND", 404, "The requested vendor was not found.")
      : Response.json(result, { headers: PRIVATE_HEADERS });
  } catch (error) { return permanentVendorDatabaseError(error); }
}
