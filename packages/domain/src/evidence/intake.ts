export const evidenceMediaTypes = [
  "application/pdf",
  "image/jpeg",
  "image/png",
  "text/csv"
] as const;

export type EvidenceMediaType = typeof evidenceMediaTypes[number];

export const evidencePurposes = ["entry_attachment", "pos_report", "pnc_report"] as const;

export type EvidencePurpose = typeof evidencePurposes[number];

export const maximumEvidenceByteSize = 20 * 1024 * 1024;

export interface EvidenceIntakeDeclaration {
  readonly filename: string;
  readonly mediaType: EvidenceMediaType;
  readonly byteSize: number;
  readonly sha256: string;
  readonly purpose: EvidencePurpose;
}

const canonicalSha256 = /^[a-f0-9]{64}$/u;
const unsafeFilename = /[\\/\u0000-\u001f\u007f]/u;

function isStrictRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function validateOriginalFilename(value: unknown): string {
  if (typeof value !== "string" || value.length < 1 || value.length > 255 ||
      value.trim().length === 0 || value === "." || value === ".." || unsafeFilename.test(value)) {
    throw new TypeError("Original filename is invalid.");
  }
  return value;
}

export function parseEvidenceIntake(value: unknown): EvidenceIntakeDeclaration {
  if (!isStrictRecord(value)) throw new TypeError("Evidence intake must be an object.");
  const keys = Object.keys(value).sort();
  const expectedKeys = ["byte_size", "filename", "media_type", "purpose", "sha256"];
  if (keys.length !== expectedKeys.length || keys.some((key, index) => key !== expectedKeys[index])) {
    throw new TypeError("Evidence intake contains unexpected or missing fields.");
  }

  const filename = validateOriginalFilename(value.filename);
  if (typeof value.media_type !== "string" ||
      !evidenceMediaTypes.includes(value.media_type as EvidenceMediaType)) {
    throw new TypeError("Evidence media type is not supported.");
  }
  if (!Number.isSafeInteger(value.byte_size) || Number(value.byte_size) < 1 ||
      Number(value.byte_size) > maximumEvidenceByteSize) {
    throw new TypeError("Evidence byte size is outside the supported range.");
  }
  if (typeof value.sha256 !== "string" || !canonicalSha256.test(value.sha256)) {
    throw new TypeError("Evidence SHA-256 is not canonical.");
  }
  if (typeof value.purpose !== "string" ||
      !evidencePurposes.includes(value.purpose as EvidencePurpose)) {
    throw new TypeError("Evidence purpose is not supported.");
  }
  // The PNC reader works on JPEG photographs only.
  if (value.purpose === "pnc_report" && value.media_type !== "image/jpeg") {
    throw new TypeError("A PNC original must be a JPEG image.");
  }

  return {
    filename,
    mediaType: value.media_type as EvidenceMediaType,
    byteSize: Number(value.byte_size),
    sha256: value.sha256,
    purpose: value.purpose as EvidencePurpose
  };
}

export function evidenceSensitivityForPurpose(
  purpose: EvidencePurpose
): "operational" | "unknown" {
  return purpose === "entry_attachment" ? "unknown" : "operational";
}
