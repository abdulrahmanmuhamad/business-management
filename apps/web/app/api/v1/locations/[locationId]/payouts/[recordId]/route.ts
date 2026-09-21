import { uuidString } from "../../../../../../../lib/api-security";
import { getPayoutApplication, operationsSession } from "../../../../../../../lib/operations";
import { operationsError, operationsLocationAllowed, payoutDatabaseError } from "../../../../../../../lib/operations-api";
import { authenticatedContext, policyPool } from "../../../../../../../lib/server-context";

const PRIVATE_HEADERS = { "cache-control": "no-store, private", pragma: "no-cache" } as const;

export async function GET(request: Request, context: { params: Promise<{ locationId: string; recordId: string }> }) {
  const current = await authenticatedContext();
  if (current === null) return operationsError("UNAUTHENTICATED", 401, "Authentication is required.");
  const { locationId, recordId } = await context.params;
  if (uuidString(locationId) === null || uuidString(recordId) === null || current.policy.tenantId === undefined ||
      !operationsLocationAllowed(current.policy, locationId)) {
    return operationsError("NOT_FOUND", 404, "The requested payout was not found.");
  }
  if ([...new URL(request.url).searchParams.keys()].length !== 0) return operationsError("INVALID_REQUEST", 400, "Payout query is invalid.");
  try {
    const result = await getPayoutApplication(policyPool(), { ...operationsSession(current), locationId, recordId });
    return result === null ? operationsError("NOT_FOUND", 404, "The requested payout was not found.")
      : Response.json(result, { headers: PRIVATE_HEADERS });
  } catch (error) { return payoutDatabaseError(error, "get"); }
}
