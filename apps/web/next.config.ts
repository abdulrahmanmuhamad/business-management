import type { NextConfig } from "next";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

const rootEnvironment = resolve(import.meta.dirname, "../..", ".env");
if (!process.env.CI && existsSync(rootEnvironment)) process.loadEnvFile(rootEnvironment);

const nextConfig: NextConfig = {
  agentRules: false,
  output: "standalone",
  outputFileTracingRoot: resolve(import.meta.dirname, "../.."),
  serverExternalPackages: ["pdfjs-dist", "pdfkit", "exceljs"],
  outputFileTracingIncludes: { '/api/v1/reports/*/download': ['./assets/report-font/*'] },
  transpilePackages: ["@bm/database", "@bm/ui"]
};

export default nextConfig;
