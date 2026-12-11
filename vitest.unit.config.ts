import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@bm/api-client": new URL("./packages/api-client/src/index.ts", import.meta.url).pathname,
      "@bm/contracts": new URL("./packages/contracts/src/index.ts", import.meta.url).pathname,
      "@bm/domain/fuel-ledger": new URL("./packages/domain/src/fuel-ledger.ts", import.meta.url).pathname,
      "@bm/domain": new URL("./packages/domain/src/index.ts", import.meta.url).pathname,
      "@bm/database": new URL("./packages/database/src/index.ts", import.meta.url).pathname,
      "@bm/integrations": new URL("./packages/integrations/src/index.ts", import.meta.url).pathname
    }
  },
  test: {
    include: ["tests/unit/**/*.test.ts"]
  }
});
