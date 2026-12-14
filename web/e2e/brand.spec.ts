import { expect, test } from "@playwright/test";
import { readFileSync } from "node:fs";
import { ADMIN_STATE_FILE, expectNoPageOverflow, ORIGIN } from "./helpers";

// The product is called Flow: logo, tab titles, icons.

test("sign-in shows the Flow logo and title, and the icons load", async ({ page }) => {
  await page.goto("/login");
  await expect(page.getByRole("img", { name: "Flow" })).toBeVisible();
  await expect(page).toHaveTitle(/Flow$/);
  for (const selector of ['link[rel="icon"][type="image/svg+xml"]', 'link[rel="apple-touch-icon"]']) {
    const href = await page.locator(selector).getAttribute("href");
    expect((await page.request.get(href!)).status(), selector).toBe(200);
  }
});

test("the sidebar and the phone's top bar show the logo, in the dark too", async ({ browser }) => {
  const storageState = JSON.parse(readFileSync(ADMIN_STATE_FILE, "utf8"));
  for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState, viewport, colorScheme: "dark" });
    try {
      const page = await ctx.newPage();
      await page.goto("/settings");
      await expect(page.getByRole("img", { name: "Flow" }).filter({ visible: true })).toBeVisible();
      await expect(page).toHaveTitle(/Flow$/);
      await expectNoPageOverflow(page);
    } finally {
      await ctx.close();
    }
  }
});
