import { createHash } from "node:crypto";

declare const privateObjectKeyBrand: unique symbol;

export type PrivateObjectKey = string & { readonly [privateObjectKeyBrand]: true };

export interface PrivateObjectWrite {
  readonly key: PrivateObjectKey;
  readonly mediaType: string;
  readonly expectedByteSize: bigint;
  readonly expectedSha256: string;
  readonly body: AsyncIterable<Uint8Array>;
}

export interface StoredPrivateObject {
  readonly provider: string;
  readonly key: PrivateObjectKey;
  readonly providerObjectVersion?: string;
  readonly byteSize: bigint;
  readonly sha256: string;
}

export interface PrivateObjectRead {
  readonly mediaType: string;
  readonly byteSize: bigint;
  readonly sha256: string;
  readonly body: AsyncIterable<Uint8Array>;
}

/** Provider adapters expose private byte streams only; authorization stays above this boundary. */
export interface PrivateObjectStorage {
  put(input: PrivateObjectWrite): Promise<StoredPrivateObject>;
  open(key: PrivateObjectKey, providerObjectVersion?: string): Promise<PrivateObjectRead>;
}

const canonicalUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const canonicalSha256 = /^[a-f0-9]{64}$/u;

function requireCanonicalUuid(label: string, value: string): void {
  if (!canonicalUuid.test(value)) throw new TypeError(`${label} must be a canonical lower-case UUID.`);
}

export function isCanonicalSha256(value: string): boolean {
  return canonicalSha256.test(value);
}

export function buildPrivateEvidenceObjectKey(input: {
  readonly tenantId: string;
  readonly evidenceId: string;
  readonly objectVersion: number;
}): PrivateObjectKey {
  requireCanonicalUuid("Tenant ID", input.tenantId);
  requireCanonicalUuid("Evidence ID", input.evidenceId);
  if (!Number.isSafeInteger(input.objectVersion) || input.objectVersion < 1) {
    throw new TypeError("Object version must be a positive safe integer.");
  }
  // User filenames never become provider keys, which removes the path-traversal boundary.
  return `tenants/${input.tenantId}/evidence/${input.evidenceId}/versions/${input.objectVersion}/original` as PrivateObjectKey;
}

export function sha256Bytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export async function digestPrivateObject(
  chunks: AsyncIterable<Uint8Array>
): Promise<{ readonly byteSize: bigint; readonly sha256: string }> {
  const digest = createHash("sha256");
  let byteSize = 0n;
  for await (const chunk of chunks) {
    digest.update(chunk);
    byteSize += BigInt(chunk.byteLength);
  }
  return { byteSize, sha256: digest.digest("hex") };
}
