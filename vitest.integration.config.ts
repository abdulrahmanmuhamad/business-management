import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@bm/domain/fuel-ledger": new URL("./packages/domain/src/fuel-ledger.ts", import.meta.url).pathname,
      "@bm/database": new URL("./packages/database/src/index.ts", import.meta.url).pathname,
      "@bm/domain": new URL("./packages/domain/src/index.ts", import.meta.url).pathname,
      "@bm/integrations": new URL("./packages/integrations/src/index.ts", import.meta.url).pathname,
      "@bm/testing": new URL("./packages/testing/src/index.ts", import.meta.url).pathname
    }
  },
  test: {
    include: ["tests/integration/**/*.test.ts"],
    testTimeout: 20_000,
    hookTimeout: 20_000
  }
});
