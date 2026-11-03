import { startEvidenceIntake } from "@bm/database";
import { parseEvidenceIntake } from "@bm/domain";
import { requireSameOrigin, uuidString } from "../../../../../../lib/api-security";
import { authenticatedContext, policyPool } from "../../../../../../lib/server-context";
import {
  evidenceError,
  evidenceDatabaseError,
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
  if (uuidString(locationId) === null || current.policy.tenantId === undefined) {
    return evidenceError("NOT_FOUND", 404, "Location was not found.");
  }
  const generalAllowed = evidenceLocationActionAllowed(current.policy, locationId, "create");
  const employeeCandidate = current.policy.membership?.role === "employee" &&
    current.policy.support === undefined;
  if (!generalAllowed && !employeeCandidate) {
    return evidenceError("NOT_FOUND", 404, "Location was not found.");
  }
  const idempotencyKey = evidenceIdempotencyKey(request);
  if (idempotencyKey === null || !isEvidenceJsonRequest(request)) {
    return evidenceError("INVALID_REQUEST", 400, "A valid idempotency key and JSON content type are required.");
  }
  let intake;
  try {
    intake = parseEvidenceIntake(await readBoundedEvidenceJson(request));
  } catch {
    return evidenceError("INVALID_REQUEST", 400, "Evidence intake is invalid.");
  }
  // An employee may start only a report upload; the database also requires that their
  // shift is live and carries the matching duty.
  if (!generalAllowed && intake.purpose !== "pos_report" && intake.purpose !== "pnc_report") {
    return evidenceError("NOT_FOUND", 404, "Location was not found.");
  }
  try {
    const result = await startEvidenceIntake(policyPool(), {
      tenantId: current.policy.tenantId, actorId: current.session.user.id, locationId,
      originalFilename: intake.filename, declaredMediaType: intake.mediaType,
      declaredByteSize: intake.byteSize, declaredChecksumSha256: intake.sha256,
      purpose: intake.purpose, idempotencyKey,
      ...(current.policy.supportGrantId === undefined ? {} : {
        supportGrantId: current.policy.supportGrantId
      })
    });
    return Response.json(result, {
      status: 200,
      headers: { "cache-control": "no-store, private", pragma: "no-cache" }
    });
  } catch (error) {
    return evidenceDatabaseError(error, "Evidence intake is temporarily unavailable.");
  }
}
