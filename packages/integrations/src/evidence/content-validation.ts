import { createHash, type Hash } from "node:crypto";
import {
  maximumEvidenceByteSize,
  type EvidenceIntakeDeclaration,
  type EvidenceMediaType
} from "@bm/domain";

export type EvidenceValidationStatus = "clean" | "quarantined";

export interface EvidenceContentInspectionResult {
  readonly byteSize: bigint;
  readonly sha256: string;
  readonly actualMediaType: EvidenceMediaType;
  readonly status: EvidenceValidationStatus;
  readonly reasons: readonly string[];
}

export type EvidenceContentErrorCode =
  | "EMPTY_CONTENT"
  | "CONTENT_TOO_LARGE"
  | "DECLARED_SIZE_MISMATCH"
  | "DECLARED_HASH_MISMATCH"
  | "MALFORMED_CONTENT"
  | "UNSUPPORTED_CONTENT";

export class EvidenceContentError extends Error {
  public constructor(public readonly code: EvidenceContentErrorCode, message: string) {
    super(message);
    this.name = "EvidenceContentError";
  }
}

const pdfMagic = new TextEncoder().encode("%PDF-");
const pngMagic = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const pngIend = new Uint8Array([0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130]);

function startsWith(bytes: Uint8Array, expected: Uint8Array): boolean {
  return bytes.byteLength >= expected.byteLength &&
    expected.every((value, index) => bytes[index] === value);
}

function endsWith(bytes: Uint8Array, expected: Uint8Array): boolean {
  const offset = bytes.byteLength - expected.byteLength;
  return offset >= 0 && expected.every((value, index) => bytes[offset + index] === value);
}

function appendBounded(left: Uint8Array, right: Uint8Array, maximum: number): Uint8Array {
  if (left.byteLength >= maximum) return left;
  const retained = right.subarray(0, maximum - left.byteLength);
  const result = new Uint8Array(left.byteLength + retained.byteLength);
  result.set(left);
  result.set(retained, left.byteLength);
  return result;
}

function appendTail(left: Uint8Array, right: Uint8Array, maximum: number): Uint8Array {
  if (right.byteLength >= maximum) return right.slice(right.byteLength - maximum);
  const retainedLeft = left.subarray(Math.max(0, left.byteLength - (maximum - right.byteLength)));
  const result = new Uint8Array(retainedLeft.byteLength + right.byteLength);
  result.set(retainedLeft);
  result.set(right, retainedLeft.byteLength);
  return result;
}

function indexOfAscii(bytes: Uint8Array, value: string): number {
  const needle = new TextEncoder().encode(value);
  for (let index = 0; index <= bytes.byteLength - needle.byteLength; index += 1) {
    if (needle.every((item, offset) => bytes[index + offset] === item)) return index;
  }
  return -1;
}

function detectMediaType(
  prefix: Uint8Array,
  tail: Uint8Array,
  csvValid: boolean
): EvidenceMediaType {
  if (startsWith(prefix, pdfMagic)) {
    if (indexOfAscii(tail, "%%EOF") < 0) {
      throw new EvidenceContentError("MALFORMED_CONTENT", "PDF content is truncated or malformed.");
    }
    return "application/pdf";
  }
  if (prefix[0] === 0xff && prefix[1] === 0xd8 && prefix[2] === 0xff) {
    if (tail.byteLength < 2 || tail[tail.byteLength - 2] !== 0xff || tail[tail.byteLength - 1] !== 0xd9) {
      throw new EvidenceContentError("MALFORMED_CONTENT", "JPEG content is truncated or malformed.");
    }
    return "image/jpeg";
  }
  if (startsWith(prefix, pngMagic)) {
    const hasIhdr = prefix.byteLength >= 24 &&
      prefix[12] === 73 && prefix[13] === 72 && prefix[14] === 68 && prefix[15] === 82;
    if (!hasIhdr || !endsWith(tail, pngIend)) {
      throw new EvidenceContentError("MALFORMED_CONTENT", "PNG content is truncated or malformed.");
    }
    return "image/png";
  }
  if (csvValid) return "text/csv";
  throw new EvidenceContentError("UNSUPPORTED_CONTENT", "Content is not a supported file format.");
}

/**
 * Single-pass, bounded-memory inspection. The wrapped iterable calls finalize
 * before reporting end-of-stream, allowing a storage adapter to discard its
 * temporary file before publishing invalid content.
 */
export class EvidenceContentInspector {
  readonly #declaration: EvidenceIntakeDeclaration;
  readonly #digest: Hash = createHash("sha256");
  readonly #decoder = new TextDecoder("utf-8", { fatal: true });
  #byteSize = 0n;
  #prefix: Uint8Array<ArrayBufferLike> = new Uint8Array();
  #tail: Uint8Array<ArrayBufferLike> = new Uint8Array();
  #csvValid = true;
  #finished = false;
  #result: EvidenceContentInspectionResult | undefined;

  public constructor(declaration: EvidenceIntakeDeclaration) {
    this.#declaration = declaration;
  }

  public observe(chunk: Uint8Array): void {
    if (this.#finished) throw new TypeError("Evidence inspection is already complete.");
    if (!(chunk instanceof Uint8Array)) throw new TypeError("Evidence chunks must be byte arrays.");
    this.#byteSize += BigInt(chunk.byteLength);
    if (this.#byteSize > BigInt(maximumEvidenceByteSize)) {
      throw new EvidenceContentError("CONTENT_TOO_LARGE", "Evidence exceeds the 20 MiB maximum.");
    }
    this.#digest.update(chunk);
    this.#prefix = appendBounded(this.#prefix, chunk, 32);
    this.#tail = appendTail(this.#tail, chunk, 2048);
    if (this.#csvValid) {
      try {
        const text = this.#decoder.decode(chunk, { stream: true });
        if (/\u0000|[\u0001-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(text)) this.#csvValid = false;
      } catch {
        this.#csvValid = false;
      }
    }
  }

  public finalize(): EvidenceContentInspectionResult {
    if (this.#result !== undefined) return this.#result;
    if (this.#finished) throw new TypeError("Evidence inspection did not complete successfully.");
    this.#finished = true;
    if (this.#byteSize === 0n) {
      throw new EvidenceContentError("EMPTY_CONTENT", "Evidence content must not be empty.");
    }
    if (this.#csvValid) {
      try {
        this.#decoder.decode();
      } catch {
        this.#csvValid = false;
      }
    }
    const sha256 = this.#digest.digest("hex");
    if (this.#byteSize !== BigInt(this.#declaration.byteSize)) {
      throw new EvidenceContentError("DECLARED_SIZE_MISMATCH", "Actual evidence size differs from the intake declaration.");
    }
    if (sha256 !== this.#declaration.sha256) {
      throw new EvidenceContentError("DECLARED_HASH_MISMATCH", "Actual evidence digest differs from the intake declaration.");
    }
    const actualMediaType = detectMediaType(this.#prefix, this.#tail, this.#csvValid);
    const reasons = actualMediaType === this.#declaration.mediaType
      ? [] : ["DECLARED_MEDIA_TYPE_MISMATCH"];
    this.#result = {
      byteSize: this.#byteSize,
      sha256,
      actualMediaType,
      status: reasons.length === 0 ? "clean" : "quarantined",
      reasons
    };
    return this.#result;
  }

  public async *inspect(
    body: AsyncIterable<Uint8Array>
  ): AsyncIterable<Uint8Array> {
    for await (const chunk of body) {
      this.observe(chunk);
      yield chunk;
    }
    this.finalize();
  }
}
