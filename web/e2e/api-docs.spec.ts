import AxeBuilder from "@axe-core/playwright";
import { expect, test as base, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { ADMIN_STATE_FILE, collectCspViolations, expectNoPageOverflow, ORIGIN, type StorageState } from "./helpers";

// The API documentation page (spec §5.11): /docs/api, rendered from GET /api/openapi.json.

interface Doc {
  paths: Record<string, Record<string, { summary: string }>>;
}

const test = base.extend<{ page: Page }>({
  page: async ({ browser }, provide) => {
    const storageState = JSON.parse(readFileSync(ADMIN_STATE_FILE, "utf8")) as StorageState;
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState, viewport: { width: 1440, height: 900 } });
    await provide(await ctx.newPage());
    await ctx.close();
  },
});

const list = (page: Page) => page.getByRole("navigation", { name: "Daftar endpoint" });
const title = (page: Page) => page.getByRole("heading", { level: 1, name: "Dokumentasi API" });

async function endpoints(page: Page) {
  const res = await page.request.get("/api/openapi.json");
  expect(res.status()).toBe(200);
  const doc = (await res.json()) as Doc;
  return Object.entries(doc.paths).flatMap(([path, item]) => Object.entries(item).map(([method, op]) => ({ method: method.toUpperCase(), path, summary: op.summary })));
}

const anchor = (method: string, path: string) => `${method}-${path}`.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/-+$/, "");

test("every endpoint of /api/openapi.json is listed and opens its detail", async ({ page }) => {
  const violations = await collectCspViolations(page);
  const all = await endpoints(page);
  await page.goto("/docs/api");
  await expect(title(page)).toBeVisible();
  await expect(list(page).locator('a:not([href="#webhook"])')).toHaveCount(all.length);
  for (const e of all) {
    await list(page).locator(`a[href="#${anchor(e.method, e.path)}"]`).click();
    await expect(page.getByRole("heading", { level: 2, name: e.summary, exact: true })).toBeVisible();
    await expect(page.locator("main code", { hasText: e.path }).first()).toBeVisible();
    await expect(page.getByRole("region", { name: "Contoh curl" })).toContainText("Authorization: Bearer pm_…");
  }
  // Back returns to the endpoint before.
  await page.goBack();
  await expect(page.getByRole("heading", { level: 2, name: all[all.length - 2].summary, exact: true })).toBeVisible();
  await expectNoPageOverflow(page);
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
  expect(await violations()).toEqual([]);
});

test("the Webhook section shows the Go, Node and Python verification examples", async ({ page }) => {
  await page.goto("/docs/api#webhook");
  const guide = page.locator("#webhook");
  await expect(guide).toBeInViewport();
  await expect(guide).toContainText("func verify(");
  await expect(guide).toContainText("function verify(");
  await expect(guide).toContainText("def verify(");
  await expect(guide.getByRole("table").first()).toContainText("X-PM-Signature");
  await guide.getByRole("button", { name: "WebhookEnvelope" }).click();
  await expect(guide).toContainText("occurred_at");
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
});

test("palette 'Dokumentasi API' opens the page", async ({ page }) => {
  await page.goto("/inbox");
  const combobox = page.locator("[data-palette]").getByRole("combobox");
  // A press before hydration reaches the browser, not the app.
  await expect(async () => {
    if ((await page.locator("[data-palette]").count()) === 0) await page.keyboard.press("Control+k");
    await expect(combobox).toBeFocused({ timeout: 1_000 });
  }).toPass({ timeout: 15_000 });
  await combobox.fill(">dokumentasi api");
  await page.getByRole("option", { name: "Dokumentasi API" }).click();
  await expect(page).toHaveURL(/\/docs\/api$/);
  await expect(title(page)).toBeVisible();
});

test("1024px drawer and 390px accordion", async ({ page }) => {
  const all = await endpoints(page);
  const first = all.find((e) => e.path === "/api/projects" && e.method === "GET")!;

  await page.setViewportSize({ width: 1024, height: 800 });
  await page.goto("/docs/api");
  await expect(title(page)).toBeVisible();
  await expect(list(page)).toHaveCount(0);
  await page.getByRole("button", { name: "Daftar endpoint" }).click();
  const drawer = page.getByRole("dialog", { name: "Daftar endpoint" });
  await drawer.getByRole("link", { name: first.summary }).click();
  await expect(drawer).toHaveCount(0);
  await expect(page.getByRole("heading", { level: 2, name: first.summary, exact: true })).toBeFocused();
  await expectNoPageOverflow(page);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/docs/api");
  const header = page.getByRole("button", { name: new RegExp(`${first.summary}$`) });
  await expect(header).toHaveAttribute("aria-expanded", "false");
  expect((await header.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await header.click();
  await expect(header).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByRole("region", { name: "Contoh curl" })).toContainText("Authorization: Bearer pm_…");
  await expectNoPageOverflow(page);
  await page.goto("/docs/api#webhook");
  // The long verification code scrolls inside its box, not the page.
  const code = page.getByRole("region", { name: "Verifikasi, Go" });
  await expect(code).toBeVisible();
  expect(await code.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
  await expectNoPageOverflow(page);
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
});

test("a failed fetch shows LoadFailed", async ({ page }) => {
  await page.route("**/api/openapi.json", (route) => route.fulfill({ status: 403, json: { error: { code: "forbidden", message: "Ditolak." } } }));
  await page.goto("/docs/api");
  await expect(page.getByRole("alert").filter({ hasText: "Dokumentasi API tidak bisa dimuat." })).toBeVisible();
  await page.unroute("**/api/openapi.json");
  await page.getByRole("button", { name: "Coba lagi" }).click();
  await expect(list(page)).toBeVisible();
});
