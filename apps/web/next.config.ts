import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  agentRules: false,
  transpilePackages: ["@bm/database", "@bm/ui"]
};

export default nextConfig;
