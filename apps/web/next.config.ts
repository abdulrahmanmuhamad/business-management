import type { NextConfig } from "next";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

const rootEnvironment = resolve(import.meta.dirname, "../..", ".env");
if (!process.env.CI && existsSync(rootEnvironment)) process.loadEnvFile(rootEnvironment);

const nextConfig: NextConfig = {
  agentRules: false,
  output: "standalone",
  outputFileTracingRoot: resolve(import.meta.dirname, "../.."),
  serverExternalPackages: ["pdfjs-dist", "pdfkit", "exceljs", "sharp"],
  outputFileTracingIncludes: { '/api/v1/reports/*/download': ['./assets/report-font/*'] },
  transpilePackages: ["@bm/database", "@bm/ui"],
  // Fonts never change under the same name: let the phone keep them instead of asking again on every page.
  async headers() {
    return [{ source: "/fonts/:file*", headers: [{ key: "Cache-Control", value: "public, max-age=31536000, immutable" }] }];
  }
};

export default nextConfig;
