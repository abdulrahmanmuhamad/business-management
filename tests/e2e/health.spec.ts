import { expect, test } from "@playwright/test";

test("foundation page renders in a browser", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Business Management foundation" })).toBeVisible();
  await expect(page.getByLabel("Web: ready")).toBeVisible();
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
    lastFailure: null
  });
});
