import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { link, mkdir, open, stat, unlink } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { maximumEvidenceByteSize } from "@bm/domain";
import {
  createPrivateObjectStorage,
  isCanonicalSha256,
  type PrivateObjectRead,
  type PrivateObjectStorage,
  type PrivateObjectWrite,
  type StoredPrivateObject
} from "../private-object-storage.js";

const defaultMaximumByteSize = BigInt(maximumEvidenceByteSize);
export const localPrivateObjectStorageProvider = "local-private";

export class PrivateObjectIntegrityError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "PrivateObjectIntegrityError";
  }
}

export class PrivateObjectConflictError extends Error {
  public constructor() {
    super("Immutable private object already exists with different bytes.");
    this.name = "PrivateObjectConflictError";
  }
}

function privatePath(root: string, key: string): string {
  const candidate = resolve(root, ...key.split("/"));
  const child = relative(root, candidate);
  if (child.length === 0 || child === ".." || child.startsWith(`..${sep}`) || isAbsolute(child)) {
    throw new TypeError("Private object path escapes its configured root.");
  }
  return candidate;
}

async function digestFile(path: string, maximumByteSize: bigint = defaultMaximumByteSize): Promise<{ readonly byteSize: bigint; readonly sha256: string }> {
  const digest = createHash("sha256");
  let byteSize = 0n;
  for await (const chunk of createReadStream(path)) {
    const bytes = chunk as Buffer;
    digest.update(bytes);
    byteSize += BigInt(bytes.byteLength);
    if (byteSize > maximumByteSize) {
      throw new PrivateObjectIntegrityError("Stored private object exceeds the supported size.");
    }
  }
  return { byteSize, sha256: digest.digest("hex") };
}

async function writeChunkFully(
  handle: Awaited<ReturnType<typeof open>>,
  chunk: Uint8Array,
  position: number
): Promise<number> {
  let offset = 0;
  while (offset < chunk.byteLength) {
    const result = await handle.write(chunk, offset, chunk.byteLength - offset, position + offset);
    if (result.bytesWritten < 1) throw new PrivateObjectIntegrityError("Private object write made no progress.");
    offset += result.bytesWritten;
  }
  return position + offset;
}

async function putLocal(root: string, input: PrivateObjectWrite, maximumByteSize: bigint): Promise<StoredPrivateObject> {
  if (input.expectedByteSize < 1n || input.expectedByteSize > maximumByteSize ||
      !isCanonicalSha256(input.expectedSha256)) {
    throw new TypeError("Expected private object integrity metadata is invalid.");
  }
  const destination = privatePath(root, input.key);
  const directory = resolve(destination, "..");
  await mkdir(directory, { recursive: true });
  const temporary = resolve(directory, `.upload-${randomUUID()}.tmp`);
  const handle = await open(temporary, "wx", 0o600);
  let closed = false;
  try {
    const digest = createHash("sha256");
    let byteSize = 0n;
    let position = 0;
    for await (const chunk of input.body) {
      if (!(chunk instanceof Uint8Array)) throw new TypeError("Private object chunks must be byte arrays.");
      byteSize += BigInt(chunk.byteLength);
      if (byteSize > maximumByteSize || byteSize > input.expectedByteSize) {
        throw new PrivateObjectIntegrityError("Private object exceeds its declared or supported size.");
      }
      digest.update(chunk);
      position = await writeChunkFully(handle, chunk, position);
    }
    const sha256 = digest.digest("hex");
    if (byteSize !== input.expectedByteSize || sha256 !== input.expectedSha256) {
      throw new PrivateObjectIntegrityError("Actual private object bytes do not match the expected digest and size.");
    }
    await handle.sync();
    await handle.close();
    closed = true;

    try {
      // An atomic hard-link publication keeps incomplete temporary files away
      // from the canonical immutable path and never replaces an existing file.
      await link(temporary, destination);
    } catch (error) {
      if (error === null || typeof error !== "object" || !("code" in error) || error.code !== "EEXIST") throw error;
      const existing = await digestFile(destination, maximumByteSize);
      if (existing.byteSize !== byteSize || existing.sha256 !== sha256) throw new PrivateObjectConflictError();
    }
    return {
      provider: localPrivateObjectStorageProvider,
      key: input.key,
      providerObjectVersion: `sha256:${sha256}`,
      byteSize,
      sha256
    };
  } finally {
    if (!closed) await handle.close().catch(() => undefined);
    await unlink(temporary).catch((error: unknown) => {
      if (error !== null && typeof error === "object" && "code" in error && error.code === "ENOENT") return;
      throw error;
    });
  }
}

async function openLocal(root: string, key: string, maximumByteSize: bigint): Promise<PrivateObjectRead> {
  const path = privatePath(root, key);
  const file = await stat(path);
  if (!file.isFile()) throw new PrivateObjectIntegrityError("Private object reference is not a regular file.");
  const integrity = await digestFile(path, maximumByteSize);
  if (integrity.byteSize < 1n) throw new PrivateObjectIntegrityError("Private object is empty.");
  return {
    mediaType: "application/octet-stream",
    ...integrity,
    body: createReadStream(path)
  };
}

/** Local development/test storage only. No durability, backup, or production claim is made. */
export function createLocalPrivateObjectStorage(rootDirectory: string, options: { readonly maximumByteSize?: number } = {}): PrivateObjectStorage {
  if (!isAbsolute(rootDirectory)) throw new TypeError("Local private object root must be absolute.");
  const root = resolve(rootDirectory);
  // Documents (migration 148) allow files up to 50 MB; evidence keeps its own limit.
  const maximumByteSize = options.maximumByteSize === undefined ? defaultMaximumByteSize : BigInt(options.maximumByteSize);
  return createPrivateObjectStorage({
    put: (input) => putLocal(root, input, maximumByteSize),
    open: (key) => openLocal(root, key, maximumByteSize)
  });
}
