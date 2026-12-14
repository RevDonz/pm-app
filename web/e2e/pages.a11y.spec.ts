import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { ADMIN_STATE_FILE, collectCspViolations, createPage, createProject, expectSaved, live, openEditor, ORIGIN, pageBox, type StorageState } from "./helpers";

// axe (WCAG 2.1 AA) and the CSP on the screens of Halaman.

const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"];
let adminState: StorageState;

test.beforeAll(() => {
  adminState = JSON.parse(readFileSync(ADMIN_STATE_FILE, "utf8"));
});

async function violations(page: Page, include: string): Promise<string[]> {
  const found = await new AxeBuilder({ page }).withTags(TAGS).include(include).analyze();
  return found.violations.flatMap((v) => v.nodes.map((n) => `${v.id}: ${n.html.slice(0, 200)}`));
}
/** Dialogs fade in: colours are only final when nothing moves any more. */
const settled = (page: Page) => expect.poll(() => page.evaluate(() => document.getAnimations().filter((a) => a.playState === "running" && a.effect?.getTiming().iterations !== Infinity).length)).toBe(0);

for (const [width, height] of [
  [1440, 900],
  [390, 844],
] as const) {
  const phone = width < 768;

  test(`axe at ${width} px: the page list, the editor, the delete dialog and the deleted alertdialog`, async ({ browser }) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState, viewport: { width, height }, isMobile: phone, hasTouch: phone });
    try {
      const page = await ctx.newPage();
      const project = await createProject(ctx.request, "Y");
      const id = await createPage(ctx.request, project.id, "Panduan");
      await createPage(ctx.request, project.id, "Sub panduan", id);

      await page.goto(`/p/${project.key}/pages`);
      await live(page);
      await expect(page.getByRole("link", { name: "Panduan", exact: true })).toBeVisible();
      expect.soft(await violations(page, "main"), "list").toEqual([]);

      await openEditor(page, project.key, id);
      await pageBox(page).click();
      await page.keyboard.type("Judul kecil");
      await page.keyboard.press("Enter");
      await page.keyboard.type("Teks biasa. ");
      await expectSaved(page);
      if (phone) await expect(page.locator("[data-keyboard-bar]")).toBeVisible();
      expect.soft(await violations(page, "main"), "editor").toEqual([]);
      if (phone) expect.soft(await violations(page, "[data-keyboard-bar]"), "format bar").toEqual([]);

      await page.getByRole("button", { name: "Aksi halaman" }).click();
      await page.getByRole("menuitem", { name: "Hapus halaman" }).click();
      const dialog = page.getByRole("dialog", { name: 'Hapus halaman "Panduan"?' });
      await expect(dialog).toBeVisible();
      await settled(page);
      expect.soft(await violations(page, '[role="dialog"]'), "delete dialog").toEqual([]);
      await dialog.getByRole("button", { name: "Batal" }).click();
      await expect(dialog).toBeHidden();

      expect((await ctx.request.delete(`/api/pages/${id}`, { headers: { Origin: ORIGIN } })).status()).toBe(204);
      await expect(page.getByRole("alertdialog", { name: "Halaman ini dipindah ke Sampah" })).toBeVisible();
      await settled(page);
      expect.soft(await violations(page, '[role="alertdialog"]'), "deleted alertdialog").toEqual([]);
    } finally {
      await ctx.close();
    }
  });
}

test("no CSP violation while opening the list, an editor, history and the trash", async ({ browser }) => {
  const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState, viewport: { width: 1440, height: 900 } });
  try {
    const page = await ctx.newPage();
    const csp = await collectCspViolations(page);
    const project = await createProject(ctx.request, "Y");
    const id = await createPage(ctx.request, project.id, "Kebijakan");
    const gone = await createPage(ctx.request, project.id, "Lama");
    expect((await ctx.request.delete(`/api/pages/${gone}`, { headers: { Origin: ORIGIN } })).status()).toBe(204);

    const res = await page.goto(`/p/${project.key}/pages`);
    expect(res!.headers()["content-security-policy"]).toContain("script-src 'self' 'nonce-");
    await expect(page.getByRole("link", { name: "Kebijakan", exact: true })).toBeVisible();
    await page.getByRole("link", { name: "Kebijakan", exact: true }).click();
    await expect(pageBox(page)).toHaveAttribute("contenteditable", "true", { timeout: 30_000 });
    await pageBox(page).click();
    await page.keyboard.type("Isi kebijakan yang lama.");
    await expectSaved(page);
    // Once more as a new document: the editor under the policy of its own route.
    await openEditor(page, project.key, id);
    // A large deletion keeps a revision, so that the history draws one.
    await pageBox(page).click();
    await page.keyboard.press("Control+a");
    await page.keyboard.press("Backspace");
    await expect
      .poll(async () => (await (await ctx.request.get(`/api/pages/${id}/revisions`)).json()).revisions.length, { timeout: 30_000 })
      .toBeGreaterThan(0);
    await page.getByRole("button", { name: "Aksi halaman" }).click();
    await page.getByRole("menuitem", { name: "Riwayat" }).click();
    const sheet = page.getByRole("dialog", { name: "Riwayat" });
    await sheet.locator("[data-revision]").first().click();
    await expect(sheet.getByText("Isi kebijakan yang lama.")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(sheet).toBeHidden();
    await page.getByRole("link", { name: "Sampah (1)" }).click();
    await expect(page.locator("[data-trash-title]")).toHaveText("Lama");
    expect(await csp()).toEqual([]);
  } finally {
    await ctx.close();
  }
});
