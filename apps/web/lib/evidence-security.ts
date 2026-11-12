import type { AuthenticatedPolicyContext } from "@bm/database";
import { authorize } from "@bm/domain";

export type EvidenceAction = "view" | "create";
export type EvidenceSensitivity = "operational" | "payroll" | "mixed" | "unknown";

export function evidenceIdempotencyKey(request: Request): string | null {
  const key = request.headers.get("idempotency-key");
  return key !== null && key.length >= 1 && key.length <= 128 &&
    !/[\u0000-\u001f\u007f]/u.test(key) ? key : null;
}

export function isEvidenceJsonRequest(request: Request): boolean {
  const value = request.headers.get("content-type");
  if (value === null) return false;
  const [mediaType, ...parameters] = value.toLowerCase().split(";").map((part) => part.trim());
  return mediaType === "application/json" &&
    parameters.every((parameter) => parameter === "charset=utf-8");
}

export async function readBoundedEvidenceJson(request: Request, maximumBytes = 8192): Promise<unknown> {
  if (request.body === null || !Number.isSafeInteger(maximumBytes) || maximumBytes < 1) {
    throw new TypeError("Evidence JSON body is invalid.");
  }
  const reader = request.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let byteSize = 0;
  let text = "";
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      byteSize += next.value.byteLength;
      if (byteSize > maximumBytes) throw new TypeError("Evidence JSON body is too large.");
      text += decoder.decode(next.value, { stream: true });
    }
    text += decoder.decode();
    return JSON.parse(text) as unknown;
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
}

export function evidenceLocationActionAllowed(
  policy: AuthenticatedPolicyContext,
  locationId: string,
  action: EvidenceAction
): boolean {
  if (policy.support !== undefined) {
    return authorize({ grants: [], support: policy.support }, {
      locationId, feature: "evidence", action, fields: ["evidence"], mutation: action === "create"
    }).allowed;
  }
  // BM-009 has not supplied schedule/responsibility authority, so even an
  // accidentally delegated evidence grant cannot activate an employee path.
  if (policy.membership?.role === "employee") return false;
  return authorize({ grants: policy.grants }, {
    locationId, feature: "evidence", action, fields: ["evidence"], mutation: action === "create"
  }).allowed;
}

export function evidenceSensitivityAllowed(
  policy: AuthenticatedPolicyContext,
  locationId: string,
  sensitivity: EvidenceSensitivity
): boolean {
  if (sensitivity === "unknown") return false;
  if (sensitivity === "operational") return true;
  if (policy.support !== undefined) {
    return authorize({ grants: [], support: policy.support }, {
      locationId, feature: "payroll", action: "view", fields: ["evidence"]
    }).allowed;
  }
  if (policy.membership?.role === "primary_owner" || policy.membership?.role === "partner") return true;
  // Managers (and anyone else) who hold an exact-location Payroll grant may open payroll attachments.
  return authorize({ grants: policy.grants }, {
    locationId, feature: "payroll", action: "view", fields: ["evidence"]
  }).allowed;
}

/** Photos a browser may show in place (owner, 12 Nov 2026: open a photo, not only download it). PDFs still download. */
const viewableInline = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);
export function inlineViewable(mediaType: string): boolean { return viewableInline.has(mediaType.toLowerCase()); }

export function contentDisposition(filename: string, inline = false): string {
  const safeFilename = filename.toWellFormed();
  const fallback = safeFilename.normalize("NFKD").replace(/[^A-Za-z0-9._ -]/gu, "_")
    .replaceAll(/\s+/gu, " ").trim().slice(0, 120) || "evidence-original";
  const encoded = encodeURIComponent(safeFilename).replace(/[!'()*]/gu, (character) =>
    `%${character.charCodeAt(0).toString(16).toUpperCase()}`
  );
  return `${inline ? "inline" : "attachment"}; filename="${fallback.replaceAll('"', "_")}"; filename*=UTF-8''${encoded}`;
}
