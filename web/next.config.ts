import path from "node:path";
import type { NextConfig } from "next";

// Tokens for invites and password resets live in the URL, so never leak them
// through the Referer header.
const noReferrer = [{ key: "Referrer-Policy", value: "no-referrer" }];

const nextConfig: NextConfig = {
  output: "standalone",
  outputFileTracingRoot: path.resolve(__dirname),
  turbopack: {
    root: path.resolve(__dirname),
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
  async headers() {
    return [
      { source: "/invite/:path*", headers: noReferrer },
      { source: "/reset-password/:path*", headers: noReferrer },
    ];
  },
};

export default nextConfig;
