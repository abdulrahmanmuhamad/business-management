import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "tests/demo-e2e",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: "list",
  outputDir: ".local/owner-demo/playwright",
  use: {
    baseURL: "http://localhost:3200",
    channel: "chrome",
    headless: true,
    trace: "retain-on-failure",
    screenshot: "only-on-failure"
  }
});
