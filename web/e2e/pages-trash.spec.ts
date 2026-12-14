import { expect, test as base, type APIRequestContext, type Browser, type BrowserContextOptions, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { ADMIN_STATE_FILE, createProject, expectNoPageOverflow, live, ORIGIN, type StorageState, type TestProject } from "./helpers";

// Hapus, Urungkan and Sampah of pages (spec §5.6.9).
let adminState: StorageState;

async function withPage(browser: Browser, opts: BrowserContextOptions, run: (p: Page) => Promise<void>) {
  const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState, ...opts });
  try {
    await run(await ctx.newPage());
  } finally {
    await ctx.close();
  }
}
const test = base.extend<{ a: Page; project: TestProject }>({
  project: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState });
    const project = await createProject(ctx.request, "S");
    await provide(project);
    await ctx.request.post(`/api/projects/${project.id}/unarchive`, { headers: { Origin: ORIGIN } });
    await ctx.close();
  },
  a: async ({ browser }, provide) => {
    await withPage(browser, { viewport: { width: 1440, height: 900 } }, provide);
  },
});
test.beforeAll(() => {
  adminState = JSON.parse(readFileSync(ADMIN_STATE_FILE, "utf8"));
});

async function apiPage(request: APIRequestContext, projectId: string, title: string, parentId?: string): Promise<string> {
  const res = await request.post(`/api/projects/${projectId}/pages`, { headers: { Origin: ORIGIN }, data: { title, parent_id: parentId } });
  expect(res.status(), await res.text()).toBe(201);
  return (await res.json()).page.id;
}
const apiDelete = async (request: APIRequestContext, id: string) => expect((await request.delete(`/api/pages/${id}`, { headers: { Origin: ORIGIN } })).status()).toBe(204);
const tree = (p: Page) =>
  p.locator("[data-page-row]").evaluateAll((rows) => rows.map((r) => `${r.closest("ul")!.id.startsWith("sub-halaman") ? "  " : ""}${r.querySelector("a")!.textContent}`));
const menuOf = (p: Page, title: string) => p.getByRole("button", { name: `Aksi lain untuk ${title}`, exact: true });
const trashTitles = (p: Page) => p.locator("[data-trash-title]").allTextContents();
const snackbar = (p: Page) => p.locator("[data-snackbar]");
const today = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Jakarta", day: "numeric" });

test("delete with the dialog, Urungkan, then restore from Sampah: whole, and a sub-page without its parent", async ({ a, project }) => {
  const parent = await apiPage(a.request, project.id, "Spesifikasi");
  const sub = await apiPage(a.request, project.id, "Alur masuk", parent);
  await apiPage(a.request, project.id, "Notulen");
  await a.goto(`/p/${project.key}/pages`);
  await live(a);

  // Batal keeps it, from the keyboard, and goes back to the ⋯.
  await menuOf(a, "Spesifikasi").click();
  await a.getByRole("menuitem", { name: "Hapus" }).click();
  const dialog = a.getByRole("dialog", { name: 'Hapus halaman "Spesifikasi"?' });
  await expect(dialog).toContainText("Halaman ini dan 1 sub-halamannya dipindah ke Sampah dan bisa dipulihkan selama 30 hari.");
  await expect(dialog.getByRole("button", { name: "Batal" })).toBeFocused();
  await a.keyboard.press("Enter");
  await expect(dialog).toBeHidden();
  await expect(menuOf(a, "Spesifikasi")).toBeFocused();
  expect(await tree(a)).toEqual(["Spesifikasi", "  Alur masuk", "Notulen"]);

  // Hapus, then Urungkan.
  await menuOf(a, "Spesifikasi").click();
  await a.getByRole("menuitem", { name: "Hapus" }).click();
  await dialog.getByRole("button", { name: "Hapus" }).click();
  await expect(snackbar(a)).toContainText('"Spesifikasi" dipindah ke Sampah.');
  await expect.poll(() => tree(a)).toEqual(["Notulen"]);
  await expect(menuOf(a, "Notulen")).toBeFocused();
  await a.getByRole("button", { name: "Urungkan" }).click();
  await expect.poll(() => tree(a)).toEqual(["Spesifikasi", "  Alur masuk", "Notulen"]);

  // The sub-page goes alone, then its parent: two batches. The sub-page comes back on its own.
  await apiDelete(a.request, sub);
  await apiDelete(a.request, parent);
  await a.getByRole("link", { name: "Sampah (2)" }).click();
  await expect.poll(() => trashTitles(a)).toEqual(["Spesifikasi", "Alur masuk"]);
  await expect(a.locator("[data-trash-note]").first()).toHaveText(new RegExp(`^Dihapus ${today.format(Date.now())} [A-Z][a-z]{2} oleh Anda$`));
  await a.getByRole("button", { name: "Pulihkan Alur masuk" }).click();
  await expect(snackbar(a)).toContainText('"Alur masuk" dipulihkan ke tingkat atas karena induknya masih di Sampah.');
  await expect.poll(() => tree(a)).toEqual(["Notulen", "Alur masuk"]);
  await expect(a.getByRole("button", { name: "Pulihkan Spesifikasi" })).toBeFocused();
  await a.keyboard.press("Enter");
  await expect(snackbar(a)).toContainText('"Spesifikasi" dipulihkan.');
  await expect(a.getByText("Sampah kosong.")).toBeVisible();
  await expect(a.getByRole("heading", { name: "Sampah" })).toBeFocused();
  await a.reload();
  await expect.poll(() => tree(a)).toEqual(["Spesifikasi", "Notulen", "Alur masuk"]);
});

test("a page someone else restored first, and one that is gone; an archived project has no Pulihkan", async ({ a, project }) => {
  const one = await apiPage(a.request, project.id, "Satu");
  const two = await apiPage(a.request, project.id, "Dua");
  const three = await apiPage(a.request, project.id, "Tiga");
  for (const id of [one, two, three]) await apiDelete(a.request, id);
  await a.goto(`/p/${project.key}/pages/trash`);
  await expect.poll(() => trashTitles(a)).toEqual(["Tiga", "Dua", "Satu"]);

  // Restored elsewhere while this restore is on its way.
  await a.route(`**/api/pages/${one}/restore`, async (route) => {
    expect((await a.request.post(`/api/pages/${one}/restore`, { headers: { Origin: ORIGIN } })).status()).toBe(200);
    await route.continue();
  });
  await a.getByRole("button", { name: "Pulihkan Satu" }).click();
  await expect(snackbar(a)).toContainText('"Satu" dipulihkan.');
  await expect.poll(() => trashTitles(a)).toEqual(["Tiga", "Dua"]);
  expect(await tree(a)).toEqual(["Satu"]);

  await a.route(`**/api/pages/${two}/restore`, (route) => route.fulfill({ status: 404, json: { error: { code: "page_not_found", message: "Halaman tidak ditemukan." } } }));
  await a.getByRole("button", { name: "Pulihkan Dua" }).click();
  await expect(snackbar(a)).toContainText('"Dua" sudah tidak ada di Sampah.');

  await live(a);
  expect((await a.request.post(`/api/projects/${project.id}/archive`, { headers: { Origin: ORIGIN } })).status()).toBe(200);
  await expect(a.getByRole("button", { name: /^Pulihkan / })).toHaveCount(0);
  await expect(a.locator("[data-trash-title]").first()).toHaveText("Tiga");
});

test("390 px: the dialog and Sampah fit, with 44 px targets", async ({ browser, project }) => {
  await withPage(browser, { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true }, async (p) => {
    await apiPage(p.request, project.id, "x".repeat(200));
    await p.goto(`/p/${project.key}/pages`);
    await live(p);
    await p.getByRole("button", { name: /^Aksi lain untuk x/ }).tap();
    await p.getByRole("menuitem", { name: "Hapus" }).tap();
    const dialog = p.getByRole("dialog");
    const box = (await dialog.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(390);
    await expect(dialog.getByRole("button", { name: "Batal" })).toBeInViewport({ ratio: 1 });
    expect((await dialog.getByRole("button", { name: "Hapus" }).boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await dialog.getByRole("button", { name: "Hapus" }).tap();
    await p.getByRole("link", { name: "Sampah (1)" }).tap();
    await expect(p.getByRole("heading", { name: "Sampah" })).toBeFocused(); // its link is gone
    const restore = p.getByRole("button", { name: /^Pulihkan x/ });
    expect((await restore.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await expectNoPageOverflow(p);
    await restore.tap();
    await expect(p.getByText("Sampah kosong.")).toBeVisible();
  });
});
