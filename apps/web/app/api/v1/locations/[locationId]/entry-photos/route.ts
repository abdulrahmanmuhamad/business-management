import { startEntryPhotoIntake, type EntryPhotoMediaType } from "@bm/database";
import { parseEvidenceIntake } from "@bm/domain";
import { requireSameOrigin, uuidString } from "../../../../../../lib/api-security";
import { authenticatedContext, policyPool } from "../../../../../../lib/server-context";
import {
  evidenceDatabaseError,
  evidenceError,
  evidenceIdempotencyKey,
  isEvidenceJsonRequest,
  readBoundedEvidenceJson
} from "../../../evidence/_shared";

const photoTypes: readonly string[] = ["image/jpeg", "image/png", "application/pdf"];

/** Starts the upload of a photo for a Safe Drop or Payout that is about to be saved. */
export async function POST(request: Request, context: { params: Promise<{ locationId: string }> }) {
  if (!requireSameOrigin(request)) return evidenceError("FORBIDDEN", 403, "Request origin is not authorized.");
  const current = await authenticatedContext();
  if (current === null) return evidenceError("UNAUTHENTICATED", 401, "Authentication is required.");
  const { locationId } = await context.params;
  if (uuidString(locationId) === null || current.policy.tenantId === undefined ||
      current.policy.membership === undefined || current.policy.supportGrantId !== undefined) {
    return evidenceError("NOT_FOUND", 404, "Location was not found.");
  }
  const idempotencyKey = evidenceIdempotencyKey(request);
  if (idempotencyKey === null || !isEvidenceJsonRequest(request)) {
    return evidenceError("INVALID_REQUEST", 400, "A valid idempotency key and JSON content type are required.");
  }
  let intake;
  try { intake = parseEvidenceIntake(await readBoundedEvidenceJson(request)); }
  catch { return evidenceError("INVALID_REQUEST", 400, "Photo upload is invalid."); }
  if (intake.purpose !== "entry_attachment" || !photoTypes.includes(intake.mediaType)) {
    return evidenceError("INVALID_FIELDS", 422, "Choose a JPEG or PNG photo, or a PDF.");
  }
  try {
    const result = await startEntryPhotoIntake(policyPool(), {
      sessionId: current.session.session.id, locationId,
      originalFilename: intake.filename, declaredMediaType: intake.mediaType as EntryPhotoMediaType,
      declaredByteSize: intake.byteSize, declaredChecksumSha256: intake.sha256, idempotencyKey
    });
    return Response.json(result, { status: 200, headers: { "cache-control": "no-store, private", pragma: "no-cache" } });
  } catch (error) {
    return evidenceDatabaseError(error, "Photo upload is temporarily unavailable.");
  }
}
