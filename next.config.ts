import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // The demo (npm run demo) builds into its own folder so it can run beside the real app:
  // Next.js allows one dev server per build folder.
  distDir: process.env.NEXT_DIST_DIR ?? ".next",
  // Every page reads the local SQLite database per request; there is nothing worth
  // prerendering or caching, so use plain dynamic rendering.
  cacheComponents: false,
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
