import { startPersonalEntryEvidenceIntake } from "@bm/database";
import { parseEvidenceIntake } from "@bm/domain";
import { requireSameOrigin, uuidString } from "../../../../../../../lib/api-security";
import { authenticatedContext, policyPool } from "../../../../../../../lib/server-context";
import {
  evidenceDatabaseError,
  evidenceError,
  evidenceIdempotencyKey,
  isEvidenceJsonRequest,
  readBoundedEvidenceJson
} from "../../../../evidence/_shared";

export async function POST(
  request: Request,
  context: { params: Promise<{ entryId: string }> }
) {
  if (!requireSameOrigin(request)) return evidenceError("FORBIDDEN", 403, "Request origin is not authorized.");
  const current = await authenticatedContext();
  if (current === null) return evidenceError("UNAUTHENTICATED", 401, "Authentication is required.");
  const { entryId } = await context.params;
  if (uuidString(entryId) === null || current.policy.tenantId === undefined ||
      current.policy.membership === undefined || current.policy.supportGrantId !== undefined) {
    return evidenceError("NOT_FOUND", 404, "Personal entry was not found.");
  }
  const idempotencyKey = evidenceIdempotencyKey(request);
  if (idempotencyKey === null || !isEvidenceJsonRequest(request)) {
    return evidenceError("INVALID_REQUEST", 400, "A valid idempotency key and JSON content type are required.");
  }
  let intake;
  try { intake = parseEvidenceIntake(await readBoundedEvidenceJson(request)); }
  catch { return evidenceError("INVALID_REQUEST", 400, "Evidence intake is invalid."); }
  if (intake.purpose !== "entry_attachment") {
    return evidenceError("INVALID_FIELDS", 422, "Personal entry evidence must be an entry attachment.");
  }
  try {
    const result = await startPersonalEntryEvidenceIntake(policyPool(), {
      sessionId: current.session.session.id, recordId: entryId,
      originalFilename: intake.filename, declaredMediaType: intake.mediaType,
      declaredByteSize: intake.byteSize, declaredChecksumSha256: intake.sha256,
      purpose: "entry_attachment", idempotencyKey
    });
    return Response.json(result, {
      status: 200, headers: { "cache-control": "no-store, private", pragma: "no-cache" }
    });
  } catch (error) {
    return evidenceDatabaseError(error, "Personal entry evidence intake is temporarily unavailable.");
  }
}
