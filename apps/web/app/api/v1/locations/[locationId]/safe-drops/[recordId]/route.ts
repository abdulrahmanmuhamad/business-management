import { uuidString } from "../../../../../../../lib/api-security";
import { getSafeDropApplication, operationsSession } from "../../../../../../../lib/operations";
import { operationsDatabaseError, operationsError, operationsLocationAllowed } from "../../../../../../../lib/operations-api";
import { authenticatedContext, policyPool } from "../../../../../../../lib/server-context";

const PRIVATE_HEADERS = { "cache-control": "no-store, private", pragma: "no-cache" } as const;

export async function GET(
  request: Request,
  context: { params: Promise<{ locationId: string; recordId: string }> }
) {
  const current = await authenticatedContext();
  if (current === null) return operationsError("UNAUTHENTICATED", 401, "Authentication is required.");
  const { locationId, recordId } = await context.params;
  if (uuidString(locationId) === null || uuidString(recordId) === null ||
      current.policy.tenantId === undefined || !operationsLocationAllowed(current.policy, locationId)) {
    return operationsError("NOT_FOUND", 404, "The requested Safe Drop was not found.");
  }
  const url = new URL(request.url);
  if ([...url.searchParams.keys()].length !== 0) {
    return operationsError("INVALID_REQUEST", 400, "Safe Drop query is invalid.");
  }
  try {
    const result = await getSafeDropApplication(policyPool(), {
      ...operationsSession(current), locationId, recordId
    });
    if (result === null) return operationsError("NOT_FOUND", 404, "The requested Safe Drop was not found.");
    return Response.json(result, { headers: PRIVATE_HEADERS });
  } catch (error) {
    return operationsDatabaseError(error, "get");
  }
}
