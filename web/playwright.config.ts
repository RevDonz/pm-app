import { defineConfig, devices } from "@playwright/test";

// Browser traffic goes through Caddy on :8780 (api on :8781, Next on :8782).
export default defineConfig({
  testDir: "./e2e",
  fullyParallel: false,
  workers: 1,
  reporter: "list",
  globalSetup: "./e2e/global-setup.ts",
  use: {
    baseURL: "http://localhost:8780",
    trace: "retain-on-failure",
  },
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    // Opt-in (E2E_WEBKIT=1, `make e2e-webkit`): needs WebKit's system libraries. WebKit and
    // Firefox serialise Origin as "null" for some non-GET requests under a no-referrer policy;
    // the public requester page must keep working there.
    ...(process.env.E2E_WEBKIT
      ? [{ name: "webkit", testMatch: "requester.spec.ts", grep: /confirms from email|rejects with comment/, use: { ...devices["Desktop Safari"] } }]
      : []),
  ],
  webServer: {
    command: "npm run dev",
    url: "http://localhost:8782",
    reuseExistingServer: true,
    timeout: 120_000,
  },
});
