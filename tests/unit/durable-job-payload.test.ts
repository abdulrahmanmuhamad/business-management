import { describe, expect, it } from "vitest";
import {
  evidenceVerifyEventType,
  evidenceVerifyJobType,
  parseEvidenceVerifyJobPayload
} from "../../packages/database/src/evidence-verification.js";
import { parseEvidenceNoopJobPayload } from "../../packages/database/src/jobs.js";

const evidenceId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2";
const valid = { evidence_id: evidenceId, evidence_object_version: 1 };

describe("MG-02 closed durable-job payload", () => {
  it("accepts the exact registered v1 payload", () => {
    expect(parseEvidenceNoopJobPayload(valid, evidenceId, 1)).toEqual(valid);
  });

  it.each([
    { ...valid, handler: "arbitrary" },
    { ...valid, file_bytes_base64: "YQ==" },
    { ...valid, bytes: [0, 1, 2] },
    { ...valid, tenant_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1" },
    { ...valid, location_id: "cccccccc-cccc-4ccc-8ccc-ccccccccccc3" },
    { ...valid, service_authority: true }
  ])("rejects unexpected or authority-bearing property %#", (payload) => {
    expect(() => parseEvidenceNoopJobPayload(payload, evidenceId, 1)).toThrow(/only the evidence reference/u);
  });

  it.each([null, [], "payload", 1])("rejects non-object payload %#", (payload) => {
    expect(() => parseEvidenceNoopJobPayload(payload, evidenceId, 1)).toThrow(/must be an object/u);
  });

  it("rejects an oversized object before enqueue", () => {
    expect(() => parseEvidenceNoopJobPayload({ ...valid, arbitrary: "x".repeat(20_000) }, evidenceId, 1))
      .toThrow(/16 KiB maximum/u);
  });

  it("rejects malformed or mismatched authoritative references", () => {
    expect(() => parseEvidenceNoopJobPayload({ ...valid, evidence_id: "not-a-uuid" }, evidenceId, 1))
      .toThrow(/authoritative job evidence reference/u);
    expect(() => parseEvidenceNoopJobPayload(valid, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1", 1))
      .toThrow(/authoritative job evidence reference/u);
    expect(() => parseEvidenceNoopJobPayload(valid, evidenceId, 2))
      .toThrow(/authoritative job evidence reference/u);
  });
});

describe("BM-008 Foundation closed verification payload", () => {
  it("maps canonical v2 ingress to the existing trusted v1 durable job", () => {
    expect({ event: evidenceVerifyEventType, job: evidenceVerifyJobType }).toEqual({
      event: "internal.evidence.verify.v2",
      job: "internal.evidence.verify.v1"
    });
  });

  it("accepts only the fixed evidence identity and version", () => {
    expect(parseEvidenceVerifyJobPayload(valid, evidenceId, 1)).toEqual(valid);
  });

  it.each([
    { ...valid, handler: "arbitrary" },
    { ...valid, raw_bytes: "secret" },
    { ...valid, filesystem_path: "C:/private/object" },
    { ...valid, tenant_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1" },
    { ...valid, lease_token: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1" },
    { ...valid, worker_principal: "attacker" }
  ])("rejects authority, handler, path, or raw-byte field %#", (payload) => {
    expect(() => parseEvidenceVerifyJobPayload(payload, evidenceId, 1))
      .toThrow(/only the evidence reference/u);
  });

  it("rejects references that disagree with locked job columns", () => {
    expect(() => parseEvidenceVerifyJobPayload(valid, evidenceId, 2))
      .toThrow(/authoritative job evidence reference/u);
  });
});
