import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "tests/demo-e2e",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: "list",
  outputDir: ".local/owner-demo-test/state/playwright",
  use: {
    baseURL: process.env.BETTER_AUTH_URL ?? "http://127.0.0.1:3210",
    channel: "chrome",
    headless: true,
    trace: "retain-on-failure",
    screenshot: "only-on-failure"
  }
});
