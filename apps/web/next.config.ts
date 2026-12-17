import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  // Browser tests run a second `next dev` beside the dev server; each needs its own folder.
  distDir: process.env.NEXT_DIST_DIR || ".next",
};

export default nextConfig;
