import { createHash, randomUUID } from "node:crypto";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import {
  createDatabasePool,
  processOneEvidenceVerificationJobEnqueue
} from "../../packages/database/dist/index.js";
import { createLocalPrivateObjectStorage } from "../../packages/integrations/dist/index.js";
import { processOneEvidenceVerificationWork } from "../../apps/worker/dist/evidence-verification.js";

const locationId = "00000000-0000-4000-8000-000000000803";
const tenantId = "00000000-0000-4000-8000-000000000801";
const ownerId = "00000000-0000-4000-8000-000000000778";
const foreignOwnerId = "00000000-0000-4000-8000-000000000779";
const ownerEmail = "e2e-user-b@example.invalid";
const unauthorizedEmail = "e2e-user@example.invalid";
const foreignOwnerEmail = "e2e-cross-tenant@example.invalid";
const bytes = Buffer.from("%PDF-1.4\n% synthetic BM-008 browser journey\n%%EOF\n", "utf8");
const sha256 = createHash("sha256").update(bytes).digest("hex");

async function signInWithOtp(
  page: Page,
  request: APIRequestContext,
  email: string
): Promise<void> {
  await page.goto("/sign-in");
  await page.getByLabel("Email address").fill(email);
  await page.getByRole("button", { name: "Send one-time code" }).click();
  await expect(page.getByText("A one-time code was sent")).toBeVisible();
  const captured = await request.get(`/api/test/otp?email=${encodeURIComponent(email)}`, {
    headers: { authorization: `Bearer ${process.env.AUTH_TEST_CAPTURE_TOKEN}` }
  });
  expect(captured.status()).toBe(200);
  const payload = await captured.json() as { otp: string };
  await page.getByLabel("One-time code").fill(payload.otp);
  await page.getByRole("button", { name: "Verify and sign in" }).click();
  await expect(page).not.toHaveURL(/\/sign-in$/u);
}

test("owner ingests, verifies, reads, and downloads private evidence while another tenant context gets 404", async ({
  page,
  request
}) => {
  const workerUrl = process.env.TEST_WORKER_DATABASE_URL;
  const storageRoot = process.env.PRIVATE_OBJECT_STORAGE_ROOT;
  if (workerUrl === undefined || storageRoot === undefined) {
    throw new Error("The BM-008 browser journey requires isolated worker DB and private storage configuration.");
  }
  await signInWithOtp(page, request, ownerEmail);
  const intakeKey = `e2e-intake-${randomUUID()}`;
  const intakeRequest = {
    filename: "synthetic-browser.pdf",
    media_type: "application/pdf",
    byte_size: bytes.byteLength,
    sha256,
    purpose: "pnc_report"
  };
  const intake = await page.request.post(`/api/v1/locations/${locationId}/evidence`, {
    headers: {
      origin: "http://localhost:3100",
      "content-type": "application/json",
      "idempotency-key": intakeKey
    },
    data: intakeRequest
  });
  expect(intake.status()).toBe(200);
  const slot = await intake.json() as { id: string; version: number; state: string };
  expect(slot).toMatchObject({ version: 1, state: "awaiting_content" });
  const intakeReplay = await page.request.post(`/api/v1/locations/${locationId}/evidence`, {
    headers: {
      origin: "http://localhost:3100",
      "content-type": "application/json",
      "idempotency-key": intakeKey
    },
    data: intakeRequest
  });
  expect(await intakeReplay.json()).toEqual(slot);

  const contentKey = `e2e-content-${randomUUID()}`;
  const content = await page.request.put(`/api/v1/evidence/${slot.id}/content`, {
    headers: {
      origin: "http://localhost:3100",
      "content-type": "application/octet-stream",
      "idempotency-key": contentKey
    },
    data: bytes
  });
  expect(content.status()).toBe(202);
  const receipt = await content.json() as { operation_id: string; state: string; request_id: string };
  expect(receipt).toMatchObject({ state: "queued" });
  expect(receipt.operation_id).toMatch(/^[0-9a-f-]{36}$/u);
  const replay = await page.request.put(`/api/v1/evidence/${slot.id}/content`, {
    headers: {
      origin: "http://localhost:3100",
      "content-type": "application/octet-stream",
      "idempotency-key": contentKey
    },
    data: bytes
  });
  expect(replay.status()).toBe(202);
  expect((await replay.json() as { operation_id: string }).operation_id).toBe(receipt.operation_id);
  const changedReplay = await page.request.put(`/api/v1/evidence/${slot.id}/content`, {
    headers: {
      origin: "http://localhost:3100",
      "content-type": "application/octet-stream",
      "idempotency-key": contentKey
    },
    data: Buffer.from("%PDF-1.4\n% changed replay\n%%EOF\n", "utf8")
  });
  expect(changedReplay.status()).toBe(409);
  expect(await changedReplay.json()).toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });

  const workerPool = createDatabasePool(workerUrl);
  const storage = createLocalPrivateObjectStorage(storageRoot);
  try {
    for (let attempt = 0; attempt < 500; attempt += 1) {
      await processOneEvidenceVerificationJobEnqueue(workerPool);
      await processOneEvidenceVerificationWork(workerPool, storage);
      const metadata = await page.request.get(`/api/v1/evidence/${slot.id}`);
      if (metadata.status() === 200 && (await metadata.json() as { status: string }).status === "clean") break;
    }
  } finally {
    await workerPool.end();
  }

  const metadata = await page.request.get(`/api/v1/evidence/${slot.id}`);
  expect(metadata.status()).toBe(200);
  expect(await metadata.json()).toMatchObject({
    id: slot.id,
    version: 3,
    location_id: locationId,
    created_by: "00000000-0000-4000-8000-000000000778",
    sha256,
    media_type: "application/pdf",
    byte_size: bytes.byteLength,
    status: "clean",
    sensitivity: "operational",
    source_kind: "manual_upload"
  });
  const safeMetadata = JSON.stringify(await metadata.json());
  expect(safeMetadata).not.toMatch(/storage|path|provider|lease|capability/iu);

  const download = await page.request.get(`/api/v1/evidence/${slot.id}/download`);
  expect(download.status()).toBe(200);
  expect(Buffer.from(await download.body())).toEqual(bytes);
  expect(download.headers()["cache-control"]).toContain("no-store");
  expect(download.headers()["content-disposition"]).toMatch(/^attachment;/u);
  expect(download.headers()["x-content-type-options"]).toBe("nosniff");

  await page.goto("/account/security");
  await page.getByRole("button", { name: "Sign out and revoke this session" }).click();
  await expect(page).toHaveURL(/\/sign-in$/u);
  await signInWithOtp(page, request, unauthorizedEmail);
  const deniedMetadata = await page.request.get(`/api/v1/evidence/${slot.id}`);
  const deniedDownload = await page.request.get(`/api/v1/evidence/${slot.id}/download`);
  expect(deniedMetadata.status()).toBe(404);
  expect(deniedDownload.status()).toBe(404);
  expect(JSON.stringify(await deniedMetadata.json())).not.toContain(slot.id);
  expect(JSON.stringify(await deniedDownload.json())).not.toContain(slot.id);
});

test("unknown-sensitivity upload uses only authenticated server authority and verifies clean", async ({
  page,
  request
}) => {
  const inspectorUrl = process.env.TEST_MIGRATION_DATABASE_URL;
  const workerUrl = process.env.TEST_WORKER_DATABASE_URL;
  const storageRoot = process.env.PRIVATE_OBJECT_STORAGE_ROOT;
  if (inspectorUrl === undefined || workerUrl === undefined || storageRoot === undefined) {
    throw new Error("The BM-008 upload-context journey requires isolated database and storage configuration.");
  }

  await signInWithOtp(page, request, ownerEmail);
  const intake = await page.request.post(`/api/v1/locations/${locationId}/evidence`, {
    headers: {
      origin: "http://localhost:3100",
      "content-type": "application/json",
      "idempotency-key": `e2e-unknown-intake-${randomUUID()}`
    },
    data: {
      filename: "unknown-entry.pdf",
      media_type: "application/pdf",
      byte_size: bytes.byteLength,
      sha256,
      purpose: "entry_attachment"
    }
  });
  expect(intake.status()).toBe(200);
  const slot = await intake.json() as { id: string; version: number; state: string };

  const deniedBeforeContent = await page.request.get(`/api/v1/evidence/${slot.id}`);
  expect(deniedBeforeContent.status()).toBe(404);
  expect(JSON.stringify(await deniedBeforeContent.json())).not.toContain(slot.id);

  const ignoredClientAuthority = {
    actorId: foreignOwnerId,
    tenantId: "00000000-0000-4000-8000-000000000811",
    sessionId: randomUUID(),
    supportGrantId: randomUUID()
  };
  const query = new URLSearchParams(ignoredClientAuthority).toString();
  const contentKey = `e2e-unknown-content-${randomUUID()}`;
  const content = await page.request.put(`/api/v1/evidence/${slot.id}/content?${query}`, {
    headers: {
      origin: "http://localhost:3100",
      "content-type": "application/octet-stream",
      "idempotency-key": contentKey,
      "x-bm-actor-id": ignoredClientAuthority.actorId,
      "x-bm-tenant-id": ignoredClientAuthority.tenantId,
      "x-bm-session-id": ignoredClientAuthority.sessionId,
      "x-bm-support-grant-id": ignoredClientAuthority.supportGrantId
    },
    data: bytes
  });
  expect(content.status()).toBe(202);
  const receipt = await content.json() as { operation_id: string; state: string };
  expect(receipt).toMatchObject({ state: "queued" });

  const inspectorPool = createDatabasePool(inspectorUrl);
  const workerPool = createDatabasePool(workerUrl);
  const storage = createLocalPrivateObjectStorage(storageRoot);
  let ownerSessionId: string;
  try {
    const ownerSession = await inspectorPool.query<{ id: string }>(
      "SELECT id::text FROM bm_auth.sessions WHERE user_id=$1 ORDER BY created_at DESC LIMIT 1",
      [ownerId]
    );
    ownerSessionId = ownerSession.rows[0]?.id ?? "";
    expect(ownerSessionId).toMatch(/^[0-9a-f-]{36}$/u);

    for (let attempt = 0; attempt < 500; attempt += 1) {
      await processOneEvidenceVerificationJobEnqueue(workerPool);
      await processOneEvidenceVerificationWork(workerPool, storage);
      const lifecycle = await inspectorPool.query<{ status: string; sensitivity: string; version: number }>(
        "SELECT status, sensitivity, version FROM bm.evidence_objects WHERE tenant_id=$1 AND id=$2",
        [tenantId, slot.id]
      );
      if (lifecycle.rows[0]?.status === "clean") break;
    }
    await expect(inspectorPool.query(
      "SELECT status, sensitivity, version FROM bm.evidence_objects WHERE tenant_id=$1 AND id=$2",
      [tenantId, slot.id]
    )).resolves.toMatchObject({
      rows: [{ status: "clean", sensitivity: "unknown", version: 3 }]
    });
  } finally {
    await Promise.all([inspectorPool.end(), workerPool.end()]);
  }

  await page.goto("/account/security");
  await page.getByRole("button", { name: "Sign out and revoke this session" }).click();
  await expect(page).toHaveURL(/\/sign-in$/u);
  await signInWithOtp(page, request, foreignOwnerEmail);

  const forgedOwnerAuthority = new URLSearchParams({
    actorId: ownerId,
    tenantId,
    sessionId: ownerSessionId,
    supportGrantId: randomUUID()
  });
  const crossTenantReplay = await page.request.put(
    `/api/v1/evidence/${slot.id}/content?${forgedOwnerAuthority.toString()}`,
    {
      headers: {
        origin: "http://localhost:3100",
        "content-type": "application/octet-stream",
        "idempotency-key": contentKey,
        "x-bm-actor-id": ownerId,
        "x-bm-tenant-id": tenantId,
        "x-bm-session-id": ownerSessionId,
        "x-bm-support-grant-id": randomUUID()
      },
      data: bytes
    }
  );
  expect(crossTenantReplay.status()).toBe(404);
  expect(JSON.stringify(await crossTenantReplay.json())).not.toContain(slot.id);
});
