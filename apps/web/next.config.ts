import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Runs as a Node server (`next start`), so routes like /room/abc-defg-hij work without host rewrite rules.
  // The shared package ships TypeScript source.
  transpilePackages: ["@together/shared"],
};

export default nextConfig;
