import { createHash } from "node:crypto";

declare const privateObjectKeyBrand: unique symbol;

export type PrivateObjectKey = string & { readonly [privateObjectKeyBrand]: true };

export interface PrivateObjectWrite {
  readonly tenantId: string;
  readonly evidenceId: string;
  readonly objectVersion: number;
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
  open(input: PrivateObjectOpen): Promise<PrivateObjectRead>;
}

export interface PrivateObjectOpen {
  readonly tenantId: string;
  readonly evidenceId: string;
  readonly objectVersion: number;
  readonly key: PrivateObjectKey;
  readonly providerObjectVersion?: string;
  /**
   * Review H4 (21 Dec 2026): first byte to read, for a part of a file (video range requests). The whole file's size
   * and digest are still verified; only the returned body starts later. Default 0.
   */
  readonly start?: bigint;
}

/** Low-level provider implementation. Only the validating factory exposes it. */
interface PrivateObjectStorageAdapter {
  put(input: PrivateObjectWrite): Promise<StoredPrivateObject>;
  open(key: string, providerObjectVersion?: string, start?: bigint): Promise<PrivateObjectRead>;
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

export interface PrivateEvidenceObjectIdentity {
  readonly tenantId: string;
  readonly evidenceId: string;
  readonly objectVersion: number;
}

export function parsePrivateEvidenceObjectKey(key: string): PrivateEvidenceObjectIdentity {
  if (key.length > 512 || /[\u0000-\u001f\u007f]/u.test(key)) {
    throw new TypeError("Private evidence object key is not canonical.");
  }
  const match = /^tenants\/([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\/evidence\/([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\/versions\/([1-9][0-9]*)\/original$/u.exec(key);
  if (match === null) throw new TypeError("Private evidence object key is not canonical.");
  const [, tenantId, evidenceId, versionText] = match;
  if (tenantId === undefined || evidenceId === undefined || versionText === undefined) {
    throw new TypeError("Private evidence object key is not canonical.");
  }
  const objectVersion = Number(versionText);
  if (!Number.isSafeInteger(objectVersion)) throw new TypeError("Private evidence object version is not safe.");
  return { tenantId, evidenceId, objectVersion };
}

export function validatePrivateEvidenceObjectKey(
  key: string,
  expected: PrivateEvidenceObjectIdentity
): PrivateObjectKey {
  const parsed = parsePrivateEvidenceObjectKey(key);
  if (parsed.tenantId !== expected.tenantId || parsed.evidenceId !== expected.evidenceId ||
      parsed.objectVersion !== expected.objectVersion) {
    throw new TypeError("Private evidence object key does not match its authoritative identity.");
  }
  return key as PrivateObjectKey;
}

/**
 * Runtime validation is repeated immediately before every provider operation;
 * a previously validated database string is never trusted on its own.
 */
export function createPrivateObjectStorage(adapter: PrivateObjectStorageAdapter): PrivateObjectStorage {
  return {
    async put(input) {
      validatePrivateEvidenceObjectKey(input.key, input);
      const stored = await adapter.put(input);
      validatePrivateEvidenceObjectKey(stored.key, input);
      return stored;
    },
    async open(input) {
      const key = validatePrivateEvidenceObjectKey(input.key, input);
      if (input.start !== undefined && input.start < 0n) throw new TypeError("Private object start must not be negative.");
      return adapter.open(key, input.providerObjectVersion, input.start);
    }
  };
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
