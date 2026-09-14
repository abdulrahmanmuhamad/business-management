import type { AuthenticatedPolicyContext } from "@bm/database";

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

function ordinaryLocationAllowed(policy: AuthenticatedPolicyContext, locationId: string): boolean {
  return policy.locations.some((location) => location.locationId === locationId);
}

export function evidenceLocationActionAllowed(
  policy: AuthenticatedPolicyContext,
  locationId: string,
  action: EvidenceAction
): boolean {
  if (policy.support !== undefined) {
    return policy.support.locations.includes(locationId) && policy.support.features.includes("evidence") &&
      policy.support.actions.includes(action) &&
      (policy.support.fields.includes("*") || policy.support.fields.includes("evidence")) &&
      !(policy.support.mode === "READ_ONLY" && action === "create");
  }
  if (!ordinaryLocationAllowed(policy, locationId)) return false;
  if (policy.membership?.role === "primary_owner" || policy.membership?.role === "partner") return true;
  // Manager evidence grants are not representable by the BM-007 feature enum,
  // and employee live/responsible context belongs to BM-009. Both deny until
  // those authoritative inputs exist; integration_settings is not a surrogate.
  return false;
}

export function evidenceSensitivityAllowed(
  policy: AuthenticatedPolicyContext,
  locationId: string,
  sensitivity: EvidenceSensitivity
): boolean {
  if (sensitivity === "unknown") return false;
  if (sensitivity === "operational") return true;
  if (policy.support !== undefined) {
    return policy.support.locations.includes(locationId) && policy.support.features.includes("payroll") &&
      (policy.support.fields.includes("*") || policy.support.fields.includes("evidence"));
  }
  return policy.membership?.role === "primary_owner" || policy.membership?.role === "partner";
}

export function contentDisposition(filename: string): string {
  const safeFilename = filename.toWellFormed();
  const fallback = safeFilename.normalize("NFKD").replace(/[^A-Za-z0-9._ -]/gu, "_")
    .replaceAll(/\s+/gu, " ").trim().slice(0, 120) || "evidence-original";
  const encoded = encodeURIComponent(safeFilename).replace(/[!'()*]/gu, (character) =>
    `%${character.charCodeAt(0).toString(16).toUpperCase()}`
  );
  return `attachment; filename="${fallback.replaceAll('"', "_")}"; filename*=UTF-8''${encoded}`;
}
