import { chromium } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ADMIN, ADMIN_STATE_FILE, loginState } from "./helpers";

// Logs the admin in once for the whole run (the server allows 10 logins/min per
// IP+email); specs reuse the saved cookies. auth.spec.ts keeps its own logins.
export default async function globalSetup(): Promise<void> {
  const browser = await chromium.launch();
  try {
    const state = await loginState(browser, ADMIN);
    mkdirSync(path.dirname(ADMIN_STATE_FILE), { recursive: true });
    writeFileSync(ADMIN_STATE_FILE, JSON.stringify(state));
  } finally {
    await browser.close();
  }
}
