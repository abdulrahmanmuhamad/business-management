import { parseEvidenceIntake } from "@bm/domain";
import { requireSameOrigin, uuidString } from "../../../../../../lib/api-security";
import { authenticatedContext } from "../../../../../../lib/server-context";
import {
  evidenceError,
  evidenceIdempotencyKey,
  evidenceLocationActionAllowed,
  isEvidenceJsonRequest,
  readBoundedEvidenceJson
} from "../../../evidence/_shared";

export async function POST(request: Request, context: { params: Promise<{ locationId: string }> }) {
  if (!requireSameOrigin(request)) return evidenceError("FORBIDDEN", 403, "Request origin is not authorized.");
  const current = await authenticatedContext();
  if (current === null) return evidenceError("UNAUTHENTICATED", 401, "Authentication is required.");
  const { locationId } = await context.params;
  if (uuidString(locationId) === null || current.policy.tenantId === undefined ||
      !evidenceLocationActionAllowed(current.policy, locationId, "create")) {
    return evidenceError("NOT_FOUND", 404, "Location was not found.");
  }
  if (evidenceIdempotencyKey(request) === null || !isEvidenceJsonRequest(request)) {
    return evidenceError("INVALID_REQUEST", 400, "A valid idempotency key and JSON content type are required.");
  }
  try {
    parseEvidenceIntake(await readBoundedEvidenceJson(request));
  } catch {
    return evidenceError("INVALID_REQUEST", 400, "Evidence intake is invalid.");
  }
  // The frozen declaration cannot be durably retained by schema 001-018, and
  // creating a partial row would make the later upload unverifiable.
  return evidenceError("UNAVAILABLE", 503, "Evidence intake is unavailable until the Foundation intake command is merged.");
}
