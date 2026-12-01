/**
 * What a kept copy of a closed month is, in words, for its "Read me" and its download link.
 * Post-#252 audit CP30: a copy made for an accountant view from the owner's copy says what that owner's copy was. A
 * projection never claims more than its source: from a copy captured after the month closed, it says so and when; with
 * no known source, it does not claim the month "as it closed".
 */
export interface CopyProvenance {
  readonly version: number; readonly provenance: "as_closed" | "captured_later" | "derived"; readonly frozen_at: string;
  readonly source_provenance?: "as_closed" | "captured_later" | null; readonly source_frozen_at?: string | null; readonly source_sha256?: string | null;
}

export function provenanceLine(copy: CopyProvenance, stamp: (at: string) => string): string {
  if (copy.provenance === "derived") {
    const fingerprint = `(SHA-256 of that copy: ${copy.source_sha256 ?? "unknown"})`;
    if (copy.source_provenance === "as_closed")
      return `Your view was added after this version was reopened, so it was made from the owner's copy of version ${copy.version} as it closed, showing only what your access covers ${fingerprint}.`;
    if (copy.source_provenance === "captured_later" && copy.source_frozen_at)
      return `Your view was added after this version was reopened, so it was made from the owner's copy of version ${copy.version}. That copy was captured on ${stamp(copy.source_frozen_at)}, after the month closed (it closed before copies were kept), so these are its numbers as they were then, not proven to be the month exactly as it closed. It shows only what your access covers ${fingerprint}.`;
    return `Your view was added after this version was reopened, so it was made from the owner's copy of version ${copy.version}, showing only what your access covers ${fingerprint}. When that copy was kept is not known, so it is not proven to be the month exactly as it closed.`;
  }
  if (copy.provenance === "captured_later")
    return `This month closed before copies were kept. These are its numbers as they were when this copy was captured (${stamp(copy.frozen_at)}), not proven to be the month exactly as it closed.`;
  return copy.version === 1 ? "This is the month as it first closed." : `This is the month after reopening ${copy.version - 1} closed.`;
}

/** When the copy's numbers are from a capture after the month closed (its own, or its source's): that time; otherwise null. */
export function capturedAfterClose(copy: Pick<CopyProvenance, "provenance" | "frozen_at" | "source_provenance" | "source_frozen_at">): string | null {
  if (copy.provenance === "captured_later") return copy.frozen_at;
  if (copy.provenance === "derived") return copy.source_provenance === "as_closed" ? null : copy.source_frozen_at ?? copy.frozen_at;
  return null;
}
