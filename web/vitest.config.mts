import { defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  resolve: { alias: { "@": path.resolve(import.meta.dirname, "src") } },
  // collabSession.server.test.ts starts the real collab server, the package next to this one.
  server: { fs: { allow: [".", process.env.COLLAB_DIR ?? "../collab"] } },
  test: {
    environment: "jsdom",
    include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
    // No `pool`/`isolate` override on purpose: wib.test.ts sets process.env.TZ before importing ./wib, which
    // relies on the default "forks" pool with isolate (each test file gets its own process, so the zone does not leak).
  },
});
