import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const contract = JSON.parse(readFileSync("docs/m0/contracts/openapi.json", "utf8")) as {
  paths: Record<string, Record<string, Record<string, unknown>>>;
};

describe("controlled enrollment OpenAPI contract", () => {
  const operations = [
    ["/enrollment-invitations", "get", false], ["/enrollment-invitations", "post", true],
    ["/enrollment-invitations/{invitationId}/rotate", "post", true],
    ["/enrollment-invitations/{invitationId}/revoke", "post", true],
    ["/enrollment/status", "post", false], ["/enrollment/otp", "post", false],
    ["/enrollment/redeem", "post", true]
  ] as const;

  it.each(operations)("fully specifies %s %s", (path, method, idempotent) => {
    const operation = contract.paths[path]?.[method];
    expect(operation).toBeDefined();
    expect(operation?.responses).toBeDefined();
    if (method === "post") expect(operation?.requestBody).toBeDefined();
    const parameters = (operation?.parameters ?? []) as { name?: string }[];
    expect(parameters.some((parameter) => parameter.name === "Idempotency-Key")).toBe(idempotent);
    expect(Object.keys(operation?.responses as object)).toContain("429");
  });

  it("declares public status/OTP and authenticated redeem with explicit 401", () => {
    expect(contract.paths["/enrollment/status"]?.post?.security).toEqual([]);
    expect(contract.paths["/enrollment/otp"]?.post?.security).toEqual([]);
    expect(contract.paths["/enrollment/redeem"]?.post?.security).toBeUndefined();
    expect(contract.paths["/enrollment/redeem"]?.post?.responses).toHaveProperty("401");
  });
});
