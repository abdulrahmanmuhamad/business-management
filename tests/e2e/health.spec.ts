import { expect, test } from "@playwright/test";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

test("unauthenticated browser is directed to the passwordless sign-in", async ({ page }) => {
  await page.goto("/");
  await expect(page).toHaveURL(/\/sign-in$/u);
  await expect(page.getByRole("heading", { name: "Sign in securely" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Continue with a passkey" })).toBeVisible();
});

test("web liveness and readiness are observable", async ({ request }) => {
  const health = await request.get("/api/health");
  expect(health.status()).toBe(200);
  await expect(health.json()).resolves.toEqual({ service: "web", status: "alive" });

  const ready = await request.get("/api/ready");
  expect(ready.status()).toBe(200);
  await expect(ready.json()).resolves.toMatchObject({
    service: "web",
    status: "ready",
    database: "ready"
  });
});

test("worker liveness and readiness are observable", async ({ request }) => {
  const health = await request.get("http://127.0.0.1:3101/health");
  expect(health.status()).toBe(200);
  await expect(health.json()).resolves.toEqual({ service: "worker", status: "alive" });

  const ready = await request.get("http://127.0.0.1:3101/ready");
  expect(ready.status()).toBe(200);
  await expect(ready.json()).resolves.toMatchObject({
    service: "worker",
    status: "ready",
    database: "ready",
    processing: "ready",
    lastFailure: null
  });
});

test("disabled worker is alive but explicitly not processing-ready", async ({ request }) => {
  expect((await request.get("http://127.0.0.1:3102/health")).status()).toBe(200);
  const ready = await request.get("http://127.0.0.1:3102/ready");
  expect(ready.status()).toBe(503);
  expect(await ready.json()).toMatchObject({ status: "disabled", processing: "disabled", database: "not_checked" });
});

test("enabled worker without a dedicated database credential fails before starting HTTP", () => {
  const child = spawnSync(process.execPath, [resolve("apps/worker/dist/server.js")], {
    env: { ...process.env, WORKER_ENABLED: "true", WORKER_DATABASE_URL: "", WORKER_PORT: "3103" },
    encoding: "utf8", timeout: 5000
  });
  expect(child.status).toBe(1);
  expect(child.stderr).toContain("WORKER_DATABASE_URL must be a PostgreSQL URL");
});
