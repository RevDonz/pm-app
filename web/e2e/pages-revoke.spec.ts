import { expect, test as base, type BrowserContext, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import {
  ADMIN_STATE_FILE,
  createMember,
  createPage,
  createProject,
  editorLines,
  expectSaved,
  openEditor,
  ORIGIN,
  pageBox,
  storedLines,
  type E2EUser,
  type StorageState,
} from "./helpers";
import { openYClient } from "./yclient";

// Access that ends while the editor is open (spec §5.6.7). A is the admin, B a member.

const H = { Origin: ORIGIN };
let adminState: StorageState;
let member: E2EUser;

interface Person {
  ctx: BrowserContext;
  page: Page;
}

const test = base.extend<{ a: Person; b: Person }>({
  a: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState, viewport: { width: 1440, height: 900 } });
    await provide({ ctx, page: await ctx.newPage() });
    await ctx.close();
  },
  b: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: member.state, viewport: { width: 1440, height: 900 } });
    await ctx.grantPermissions(["clipboard-read", "clipboard-write"]);
    await provide({ ctx, page: await ctx.newPage() });
    await ctx.close();
  },
});

test.beforeAll(async ({ browser }) => {
  adminState = JSON.parse(readFileSync(ADMIN_STATE_FILE, "utf8"));
  member = await createMember(browser, adminState, "Cabut");
});

test("a member removed from a private project while the editor is open is disconnected within 5 s and sees 'Anda tidak lagi punya akses ke halaman ini.'", async ({ a, b }) => {
  const project = await createProject(a.ctx.request, "V", { isPrivate: true });
  const memberId: string = (await (await b.ctx.request.get("/api/me")).json()).user.id;
  const added = await a.ctx.request.post(`/api/projects/${project.id}/members`, { headers: H, data: { user_id: memberId } });
  expect(added.status(), await added.text()).toBeLessThan(300);
  const pageId = await createPage(a.ctx.request, project.id, "Rahasia");
  await openEditor(a.page, project.key, pageId);
  await openEditor(b.page, project.key, pageId);
  await pageBox(b.page).click();
  await b.page.keyboard.type("dari anggota");
  await expect.poll(() => editorLines(a.page)).toEqual(["dari anggota"]);
  await expectSaved(b.page);
  // The web could also end B's screen on the project's own events; this witness hears collab only.
  const witness = await openYClient(b.ctx.request, pageId);
  try {
    await witness.synced();
    const removedAt = Date.now();
    const removed = await a.ctx.request.delete(`/api/projects/${project.id}/members/${memberId}`, { headers: H });
    expect(removed.status(), await removed.text()).toBeLessThan(300);
    await expect.poll(() => witness.closes[0]?.code, { message: "collab closes the member's connection", timeout: 5_000, intervals: [50] }).toBe(4403);
    const dialog = b.page.getByRole("alertdialog", { name: "Anda tidak lagi punya akses ke halaman ini." });
    await expect(dialog).toBeVisible({ timeout: Math.max(1, 5_000 - (Date.now() - removedAt)) });
    await expect(dialog.getByRole("button", { name: "Kembali ke proyek" })).toBeVisible();

    // What is written from now on does not reach them.
    await pageBox(a.page).click();
    await a.page.keyboard.press("Control+End");
    await a.page.keyboard.type(" sesudah dicabut");
    await expect.poll(() => storedLines(a.ctx.request, pageId), { timeout: 20_000 }).toEqual(["dari anggota sesudah dicabut"]);
    await expect(b.page.locator("body")).not.toContainText("sesudah dicabut");
    expect((await b.ctx.request.get(`/api/pages/${pageId}`)).status()).toBe(404);
  } finally {
    witness.close();
  }
});

// pages-editor.spec.ts covers a colleague who only watches; here they are in the middle of typing.
test("deleting the page while B types shows B the 'Halaman ini dipindah ke Sampah' dialog naming the deleter, and B can copy the text", async ({ a, b }) => {
  const project = await createProject(a.ctx.request, "V");
  const pageId = await createPage(a.ctx.request, project.id, "Draf");
  await openEditor(b.page, project.key, pageId);
  await pageBox(b.page).click();
  await b.page.keyboard.type("Kalimat yang sudah ada. ");
  await expectSaved(b.page);
  const typing = b.page.keyboard.type("masih mengetik ".repeat(20), { delay: 25 });
  await expect(pageBox(b.page)).toContainText("masih mengetik masih");
  const res = await a.ctx.request.delete(`/api/pages/${pageId}`, { headers: H });
  expect(res.status()).toBe(204);
  const dialog = b.page.getByRole("alertdialog", { name: "Halaman ini dipindah ke Sampah" });
  await expect(dialog).toBeVisible({ timeout: 5_000 });
  await expect(dialog).toContainText("Admin E2E menghapus halaman ini.");
  await typing;
  // Only its buttons close it.
  await b.page.keyboard.press("Escape");
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Salin isi sebagai teks" }).click();
  await expect.poll(() => b.page.evaluate(() => navigator.clipboard.readText())).toContain("Kalimat yang sudah ada. masih mengetik");
  await dialog.getByRole("button", { name: "Kembali ke daftar" }).click();
  await expect(b.page).toHaveURL(new RegExp(`/p/${project.key}/pages$`));
});
