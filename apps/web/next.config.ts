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
  outputFileTracingIncludes: {
    '/api/v1/reports/*/download': ['./assets/report-font/*'],
    // pdf.js decoders, fonts and colour data served by app/pdfjs (documents showed empty pages without them).
    '/pdfjs/*': ['./node_modules/pdfjs-dist/package.json', './node_modules/pdfjs-dist/wasm/*', './node_modules/pdfjs-dist/standard_fonts/*',
      './node_modules/pdfjs-dist/cmaps/*', './node_modules/pdfjs-dist/iccs/*']
  },
  transpilePackages: ["@bm/database", "@bm/ui"],
  // Fonts never change under the same name: let the phone keep them instead of asking again on every page.
  async headers() {
    return [{ source: "/fonts/:file*", headers: [{ key: "Cache-Control", value: "public, max-age=31536000, immutable" }] }];
  }
};

export default nextConfig;
