import { createHash, type Hash } from "node:crypto";
import {
  maximumEvidenceByteSize,
  type EvidenceIntakeDeclaration,
  type EvidenceMediaType
} from "@bm/domain";
import {
  maximumEvidenceDecodedImageByteCount,
  maximumEvidenceImageDimension,
  maximumEvidenceImagePixelCount,
  StructuralEvidenceError,
  validateEvidenceBinaryFormat,
  type EvidenceFormatValidationOptions
} from "./format-validation.js";

export {
  maximumEvidenceDecodedImageByteCount,
  maximumEvidenceImageDimension,
  maximumEvidenceImagePixelCount
};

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

function startsWith(bytes: Uint8Array, expected: Uint8Array): boolean {
  return bytes.byteLength >= expected.byteLength &&
    expected.every((value, index) => bytes[index] === value);
}

function appendBounded(left: Uint8Array, right: Uint8Array, maximum: number): Uint8Array {
  if (left.byteLength >= maximum) return left;
  const retained = right.subarray(0, maximum - left.byteLength);
  const result = new Uint8Array(left.byteLength + retained.byteLength);
  result.set(left);
  result.set(retained, left.byteLength);
  return result;
}

type BinaryEvidenceMediaType = Exclude<EvidenceMediaType, "text/csv">;

function detectedBinaryMediaType(prefix: Uint8Array): BinaryEvidenceMediaType | undefined {
  if (startsWith(prefix, pdfMagic)) return "application/pdf";
  if (prefix[0] === 0xff && prefix[1] === 0xd8 && prefix[2] === 0xff) return "image/jpeg";
  if (startsWith(prefix, pngMagic)) return "image/png";
  return undefined;
}

function canStillBeBinaryFormat(prefix: Uint8Array): boolean {
  const signatures = [pdfMagic, new Uint8Array([0xff, 0xd8, 0xff]), pngMagic];
  return signatures.some((signature) => {
    const compared = Math.min(prefix.byteLength, signature.byteLength);
    for (let index = 0; index < compared; index += 1) {
      if (prefix[index] !== signature[index]) return false;
    }
    return true;
  });
}

/**
 * Single-pass, bounded inspection. CSV remains streaming-only. Parser-backed
 * binary formats retain at most the already-enforced 20 MiB input ceiling so
 * they can be decoded before the storage iterator reports end-of-stream. This
 * lets the adapter discard its private temporary file before publishing
 * structurally invalid content.
 */
export class EvidenceContentInspector {
  readonly #declaration: EvidenceIntakeDeclaration;
  readonly #options: EvidenceFormatValidationOptions;
  readonly #digest: Hash = createHash("sha256");
  readonly #decoder = new TextDecoder("utf-8", { fatal: true });
  #byteSize = 0n;
  #prefix: Uint8Array<ArrayBufferLike> = new Uint8Array();
  #binaryChunks: Uint8Array[] = [];
  #csvValid = true;
  #finished = false;
  #result: Promise<EvidenceContentInspectionResult> | undefined;

  public constructor(declaration: EvidenceIntakeDeclaration, options: EvidenceFormatValidationOptions = {}) {
    this.#declaration = declaration;
    this.#options = options;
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
    if (this.#binaryChunks.length > 0 || canStillBeBinaryFormat(this.#prefix)) {
      this.#binaryChunks.push(chunk);
      if (detectedBinaryMediaType(this.#prefix) === undefined && !canStillBeBinaryFormat(this.#prefix)) {
        this.#binaryChunks = [];
      }
    }
    if (this.#csvValid) {
      try {
        const text = this.#decoder.decode(chunk, { stream: true });
        if (/\u0000|[\u0001-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(text)) this.#csvValid = false;
      } catch {
        this.#csvValid = false;
      }
    }
  }

  public finalize(): Promise<EvidenceContentInspectionResult> {
    if (this.#result !== undefined) return this.#result;
    if (this.#finished) return Promise.reject(new TypeError("Evidence inspection did not complete successfully."));
    this.#finished = true;
    this.#result = this.#finalize();
    return this.#result;
  }

  async #finalize(): Promise<EvidenceContentInspectionResult> {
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

    const binaryMediaType = detectedBinaryMediaType(this.#prefix);
    let actualMediaType: EvidenceMediaType;
    if (binaryMediaType !== undefined) {
      const bytes = new Uint8Array(Number(this.#byteSize));
      let offset = 0;
      for (const chunk of this.#binaryChunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      this.#binaryChunks = [];
      try {
        await validateEvidenceBinaryFormat(binaryMediaType, bytes, this.#options);
      } catch (error) {
        if (error instanceof StructuralEvidenceError) {
          throw new EvidenceContentError("MALFORMED_CONTENT", `${error.format} content is structurally invalid.`);
        }
        throw error;
      }
      actualMediaType = binaryMediaType;
    } else if (this.#csvValid) {
      actualMediaType = "text/csv";
    } else {
      throw new EvidenceContentError("UNSUPPORTED_CONTENT", "Content is not a supported file format.");
    }

    const reasons = actualMediaType === this.#declaration.mediaType
      ? [] : ["DECLARED_MEDIA_TYPE_MISMATCH"];
    return {
      byteSize: this.#byteSize,
      sha256,
      actualMediaType,
      status: reasons.length === 0 ? "clean" : "quarantined",
      reasons
    };
  }

  public async *inspect(
    body: AsyncIterable<Uint8Array>
  ): AsyncIterable<Uint8Array> {
    for await (const chunk of body) {
      this.observe(chunk);
      yield chunk;
    }
    await this.finalize();
  }
}
