import path from "node:path";
import type { NextConfig } from "next";
import { REQUESTER_CSP } from "./src/lib/csp";

// Tokens for invites and password resets live in the URL, so never leak them
// through the Referer header.
const noReferrer = [{ key: "Referrer-Policy", value: "no-referrer" }];

// The requester page (/r) and a shared page (/s) carry their link token in the URL: never cache them, never index
// them.
const requesterHeaders = [
  ...noReferrer,
  { key: "Cache-Control", value: "no-store" },
  { key: "X-Robots-Tag", value: "noindex" },
  // Nobody has a reason to frame the page: a framed "Sudah sesuai" button invites clickjacking. On documents
  // src/proxy.ts sends this policy next to the app policy (R13); this header covers what the proxy skips.
  { key: "Content-Security-Policy", value: REQUESTER_CSP },
  { key: "X-Frame-Options", value: "DENY" },
];

const nextConfig: NextConfig = {
  output: "standalone",
  // The build type-checks the app only: specs and tests need devDependencies (tsconfig.build.json).
  typescript: { tsconfigPath: "tsconfig.build.json" },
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
  // The admin pages live in the tabs of /settings now; old links and bookmarks still work.
  async redirects() {
    return [
      { source: "/admin/members", destination: "/settings?tab=user", permanent: false },
      { source: "/admin/tokens", destination: "/settings?tab=semua-token", permanent: false },
      { source: "/admin", destination: "/settings?tab=user", permanent: false },
    ];
  },
  async headers() {
    return [
      { source: "/r/:path*", headers: requesterHeaders },
      { source: "/s/:path*", headers: requesterHeaders },
      { source: "/invite/:path*", headers: noReferrer },
      { source: "/reset-password/:path*", headers: noReferrer },
    ];
  },
};

export default nextConfig;
