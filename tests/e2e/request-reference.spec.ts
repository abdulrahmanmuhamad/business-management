import { createHash, randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { inspectionPool } from "./bm013-http-helpers";

// FX-02 / UX-07: the running web server gives every API attempt a reference, echoes the client's, and records a
// redacted trace that resolves to the attempt and (by key hash) to the command.
test("an API attempt's reference is echoed and resolves to a redacted trace", async ({ request }) => {
  const reference = randomUUID(), key = `fx02-${randomUUID()}`;
  const response = await request.post("/api/v1/me/advances?note=secret-query", {
    headers: { "x-bm-request-id": reference, "idempotency-key": key, "content-type": "application/json" },
    data: { amount_minor: "424242", reason: "private words" }
  });
  // Refused (no browser origin / no sign-in); the reference and trace exist either way.
  expect([401, 403]).toContain(response.status());
  expect(response.headers()["x-bm-request-id"]).toBe(reference);
  const minted = await request.get("/api/v1/me/pay-periods", { headers: { "x-bm-request-id": "not-a-reference" } });
  expect(minted.headers()["x-bm-request-id"]).toMatch(/^[0-9a-f-]{36}$/u);
  expect(minted.headers()["x-bm-request-id"]).not.toBe("not-a-reference");
  const inspect = inspectionPool();
  try {
    await expect.poll(async () => (await inspect.query("SELECT count(*)::int AS n FROM bm.request_traces WHERE request_id = $1", [reference])).rows[0]?.n, { timeout: 10_000 }).toBe(1);
    const row = (await inspect.query<Record<string, unknown>>("SELECT * FROM bm.request_traces WHERE request_id = $1", [reference])).rows[0];
    expect(row).toMatchObject({ method: "POST", route: "/api/v1/me/advances", status: response.status(), outcome: "completed", idempotency_key_sha256: createHash("sha256").update(key).digest("hex") });
    expect(JSON.stringify(row)).not.toMatch(/secret-query|424242|private words|fx02-/u);
  } finally { await inspect.end(); }
});
