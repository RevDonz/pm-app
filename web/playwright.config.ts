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
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command: "npm run dev",
    url: "http://localhost:8782",
    reuseExistingServer: true,
    timeout: 120_000,
  },
});
