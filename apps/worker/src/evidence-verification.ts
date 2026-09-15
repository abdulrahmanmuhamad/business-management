import {
  claimNextEvidenceVerificationJob,
  settleEvidenceVerificationFailure,
  settleEvidenceVerificationSuccess,
  type DatabasePool,
  type EvidenceVerificationClaim
} from "@bm/database";
import {
  EvidenceContentError,
  EvidenceContentInspector,
  type PrivateObjectStorage
} from "@bm/integrations";
import type { EvidenceMediaType } from "@bm/domain";

export type EvidenceVerificationWorkResult =
  | { readonly status: "idle" }
  | { readonly status: "succeeded"; readonly jobId: string; readonly lifecycle: "clean" | "quarantined" | "rejected" }
  | { readonly status: "retryable" | "quarantined"; readonly jobId: string; readonly error: string };

function errorCode(error: unknown): string | undefined {
  return error !== null && typeof error === "object" && "code" in error && typeof error.code === "string"
    ? error.code : undefined;
}

async function settleHandlerFailure(
  pool: DatabasePool,
  claim: EvidenceVerificationClaim,
  message: string
): Promise<EvidenceVerificationWorkResult> {
  const status = await settleEvidenceVerificationFailure(pool, claim, message);
  return { status, jobId: claim.jobId, error: message };
}

/** Fixed evidence handler: private bytes can influence only the observation. */
export async function processOneEvidenceVerificationWork(
  pool: DatabasePool,
  storage: PrivateObjectStorage
): Promise<EvidenceVerificationWorkResult> {
  const claimed = await claimNextEvidenceVerificationJob(pool);
  if (claimed.status === "idle") return claimed;
  if (claimed.status === "quarantined") {
    return { status: "quarantined", jobId: claimed.jobId, error: claimed.error };
  }
  const { claim } = claimed;
  if (claim.storageProvider !== "local-private") {
    return settleHandlerFailure(pool, claim, "Configured private evidence provider is unavailable.");
  }

  let opened;
  try {
    opened = await storage.open({
      tenantId: claim.tenantId,
      evidenceId: claim.evidenceId,
      objectVersion: claim.evidenceObjectVersion,
      key: claim.storageKey as Parameters<PrivateObjectStorage["open"]>[0]["key"],
      ...(claim.providerObjectVersion === null ? {} : {
        providerObjectVersion: claim.providerObjectVersion
      })
    });
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      const settlement = await settleEvidenceVerificationSuccess(pool, claim, { objectState: "missing" });
      return { status: "succeeded", jobId: claim.jobId, lifecycle: settlement.status };
    }
    return settleHandlerFailure(pool, claim, "Private evidence could not be opened for verification.");
  }

  const safeStoredMediaType = ["application/pdf", "image/jpeg", "image/png", "text/csv"]
    .includes(claim.storedMediaType) ? claim.storedMediaType as EvidenceMediaType : "text/csv";
  const inspector = new EvidenceContentInspector({
    filename: claim.originalFilename,
    mediaType: safeStoredMediaType,
    byteSize: Number(opened.byteSize),
    sha256: opened.sha256,
    purpose: "entry_attachment"
  });
  try {
    for await (const chunk of inspector.inspect(opened.body)) void chunk;
    const observation = await inspector.finalize();
    const settlement = await settleEvidenceVerificationSuccess(pool, claim, {
      objectState: "present",
      checksumSha256: observation.sha256,
      byteSize: Number(observation.byteSize),
      detectedMediaType: observation.actualMediaType
    });
    return { status: "succeeded", jobId: claim.jobId, lifecycle: settlement.status };
  } catch (error) {
    if (error instanceof EvidenceContentError &&
        (error.code === "MALFORMED_CONTENT" || error.code === "UNSUPPORTED_CONTENT")) {
      const settlement = await settleEvidenceVerificationSuccess(pool, claim, {
        objectState: "present",
        checksumSha256: opened.sha256,
        byteSize: Number(opened.byteSize),
        detectedMediaType: "application/octet-stream"
      });
      return { status: "succeeded", jobId: claim.jobId, lifecycle: settlement.status };
    }
    return settleHandlerFailure(pool, claim, "Private evidence streaming verification failed.");
  }
}
