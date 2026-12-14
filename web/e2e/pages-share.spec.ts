import { expect, test as base, type APIRequestContext, type BrowserContext, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { ADMIN_STATE_FILE, collectCspViolations, createMember, createProject, expectNoPageOverflow, live, ORIGIN, type E2EUser, type StorageState, type TestProject } from "./helpers";

// "Bagikan ke publik": A (admin) shares a page, a stranger without an account reads it, B (member) sees that it is
// public but cannot switch it.
let adminState: StorageState;
let member: E2EUser;

const test = base.extend<{ a: Page; b: Page; stranger: BrowserContext; project: TestProject }>({
  project: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState });
    const project = await createProject(ctx.request, "S");
    await provide(project);
    await ctx.request.post(`/api/projects/${project.id}/unarchive`, { headers: { Origin: ORIGIN } });
    await ctx.close();
  },
  a: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState, viewport: { width: 1440, height: 900 }, permissions: ["clipboard-read", "clipboard-write"] });
    await provide(await ctx.newPage());
    await ctx.close();
  },
  b: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: member.state, viewport: { width: 1440, height: 900 } });
    await provide(await ctx.newPage());
    await ctx.close();
  },
  stranger: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, viewport: { width: 390, height: 844 } });
    await provide(ctx);
    await ctx.close();
  },
});

test.beforeAll(async ({ browser }) => {
  adminState = JSON.parse(readFileSync(ADMIN_STATE_FILE, "utf8"));
  member = await createMember(browser, adminState, "Sinta");
});

async function apiPage(request: APIRequestContext, projectId: string, title: string, parentId?: string): Promise<string> {
  const res = await request.post(`/api/projects/${projectId}/pages`, { headers: { Origin: ORIGIN }, data: { title, parent_id: parentId } });
  expect(res.status(), await res.text()).toBe(201);
  return (await res.json()).page.id;
}

async function write(page: Page, projectKey: string, id: string, text: string, mention?: string) {
  await page.goto(`/p/${projectKey}/pages/${id}`);
  const box = page.getByRole("textbox", { name: "Isi halaman" });
  await expect(box).toHaveAttribute("contenteditable", "true", { timeout: 30_000 });
  await box.click();
  await page.keyboard.type(text);
  if (mention) {
    await page.keyboard.type(` @${mention.slice(0, 5)}`);
    await page.getByRole("option", { name: new RegExp(mention) }).click();
  }
  await expect
    .poll(async () => JSON.stringify((await (await page.request.get(`/api/pages/${id}`)).json()).content), { timeout: 20_000 })
    .toContain(mention ? '"mention"' : text);
}

const shareDialog = (p: Page) => p.getByRole("dialog", { name: "Bagikan halaman" });
const toggle = (p: Page) => shareDialog(p).getByRole("switch", { name: "Bagikan ke publik" });
const publicLink = (p: Page) => shareDialog(p).getByRole("textbox", { name: "Tautan publik" });
/** The sub-pages asked about before a page with sub-pages is switched on. */
const asked = (p: Page) => shareDialog(p).getByRole("listitem");
const answer = (p: Page, name: "Batal" | "Bagikan") => shareDialog(p).getByRole("button", { name, exact: true }).click();

test("share a page, read it without an account, switch it off and get a new link", async ({ a, b, stranger, project }) => {
  const root = await apiPage(a.request, project.id, "Panduan klien");
  const sub = await apiPage(a.request, project.id, "Lampiran", root);
  await apiPage(a.request, project.id, "Catatan internal");
  await apiPage(b.request, project.id, "Dari anggota", root);
  await write(a, project.key, sub, "Isi lampiran");
  await write(a, project.key, root, `Halo klien https://example.com/${"x".repeat(200)} untuk`, member.name);

  await b.goto(`/p/${project.key}/pages/${root}`);
  await live(b);

  await a.getByRole("button", { name: "Bagikan", exact: true }).click();
  await expect(toggle(a)).not.toBeChecked();
  await expect(shareDialog(a)).toContainText("termasuk 2 sub-halaman");
  // The sub-pages are listed first, somebody else's marked; Batal shares nothing.
  await toggle(a).click();
  await expect(asked(a)).toHaveText(["Lampiran", `Dari anggota · dibuat oleh ${member.name}`]);
  await answer(a, "Batal");
  await expect(toggle(a)).not.toBeChecked();
  expect((await (await a.request.get(`/api/pages/${root}/share`)).json()).is_public).toBe(false);
  await toggle(a).click();
  await answer(a, "Bagikan");
  const first = await publicLink(a).inputValue();
  expect(first).toMatch(new RegExp(`^${ORIGIN}/s/[A-Za-z0-9_-]{43}$`));
  await shareDialog(a).getByRole("button", { name: "Salin tautan" }).click();
  expect(await a.evaluate(() => navigator.clipboard.readText())).toBe(first);
  await a.keyboard.press("Escape");

  // Members see it, in the header and the list, and may not switch it.
  await expect(b.locator("article [data-page-public]")).toBeVisible();
  await expect(b.locator(`[data-page-row="${root}"] [data-page-public]`)).toBeVisible();
  await expect(b.locator(`[data-page-row="${sub}"] [data-page-public]`)).toBeVisible();
  await b.getByRole("button", { name: "Bagikan", exact: true }).click();
  await expect(toggle(b)).toBeDisabled();
  await expect(publicLink(b)).toHaveValue(first);
  await b.keyboard.press("Escape");

  // Nor may they publish a page by putting it under this one.
  await b.getByRole("button", { name: "Aksi lain untuk Panduan klien", exact: true }).click();
  await expect(b.getByRole("menuitem", { name: /Sub-halaman baru/ })).toHaveAttribute("aria-disabled", "true");
  await b.keyboard.press("Escape");
  const refused = await b.request.post(`/api/projects/${project.id}/pages`, { headers: { Origin: ORIGIN }, data: { title: "Selundupan", parent_id: root } });
  expect(refused.status()).toBe(403);
  expect((await refused.json()).error.code).toBe("public_parent");

  // The stranger, on a phone.
  const res = await stranger.request.get(first);
  expect(res.status()).toBe(200);
  expect(res.headers()["referrer-policy"]).toBe("no-referrer");
  expect(res.headers()["cache-control"]).toContain("no-store");
  expect(res.headers()["x-robots-tag"]).toContain("noindex");
  expect(res.headers()["content-security-policy"]).toContain("frame-ancestors 'none'");

  const s = await stranger.newPage();
  const csp = await collectCspViolations(s);
  const calls: string[] = [];
  s.on("request", (r) => calls.push(new URL(r.url()).pathname));
  s.on("websocket", (w) => calls.push(`ws ${new URL(w.url()).pathname}`));
  await s.goto(first);
  await expect(s.getByRole("heading", { level: 1, name: "Panduan klien" })).toBeVisible();
  await expect(s.getByText("Halo klien")).toBeVisible();
  await expect(s.locator("main")).toContainText("Anggota");
  await expect(s.locator("main")).not.toContainText(member.name);
  await expect(s.locator("body")).not.toContainText(project.key);
  await expect(s.locator("body")).not.toContainText("Catatan internal");
  await expect(s.locator("[contenteditable=true], main button:not([aria-controls]), main input:not([disabled])")).toHaveCount(0);
  await expect(s.locator("main a[href^='https://example.com/']")).toHaveAttribute("rel", "noopener noreferrer nofollow");
  await expect(s.locator('meta[name="referrer"]')).toHaveAttribute("content", "no-referrer");
  await expect(s.locator('meta[name="robots"]')).toHaveAttribute("content", /noindex/);
  await expectNoPageOverflow(s);

  // On a phone the list is folded away until asked for, and folds again after the choice.
  const nav = s.getByRole("navigation", { name: "Halaman yang dibagikan" });
  await expect(nav.getByRole("link")).toHaveCount(0);
  await nav.getByRole("button", { name: /Daftar halaman/ }).click();
  await nav.getByRole("link", { name: "Lampiran" }).click();
  await expect(s.getByRole("heading", { level: 1, name: "Lampiran" })).toBeVisible();
  await expect(s.getByText("Isi lampiran")).toBeVisible();
  await expect(nav.getByRole("link")).toHaveCount(0);
  // Nothing but the share api: no session, no member data, no sockets (the dev server's own reload socket aside).
  expect(calls.filter((c) => (c.startsWith("/api/") && !c.startsWith("/api/share/")) || (c.startsWith("ws ") && !c.includes("/_next/")))).toEqual([]);
  expect(await csp()).toEqual([]);

  // Off: dead at once. On again: a new link, the old one stays dead.
  await a.getByRole("button", { name: "Bagikan", exact: true }).click();
  await toggle(a).click(); // it flips when the api has answered
  await expect(toggle(a)).not.toBeChecked();
  await expect(publicLink(a)).toHaveCount(0);
  await s.reload();
  await expect(s.getByRole("heading", { name: "Halaman tidak tersedia." })).toBeVisible();
  await expect(b.locator("article [data-page-public]")).toHaveCount(0);

  await toggle(a).click();
  // One more arrives while the list is on screen: asked again.
  await expect(asked(a)).toHaveCount(2);
  await apiPage(b.request, project.id, "Menyusul", root);
  await answer(a, "Bagikan");
  await expect(shareDialog(a)).toContainText("Daftar sub-halaman berubah. Periksa lagi.");
  await expect(asked(a)).toHaveCount(3);
  await answer(a, "Bagikan");
  const second = await publicLink(a).inputValue();
  expect(second).not.toBe(first);
  await s.goto(second);
  await expect(s.getByRole("heading", { level: 1, name: "Panduan klien" })).toBeVisible();

  // Archived: closed while it is archived.
  const token = second.split("/s/")[1];
  await a.request.post(`/api/projects/${project.id}/archive`, { headers: { Origin: ORIGIN } });
  expect((await stranger.request.get(`/api/share/${token}`)).status()).toBe(404);
  await a.request.post(`/api/projects/${project.id}/unarchive`, { headers: { Origin: ORIGIN } });
  expect((await stranger.request.get(`/api/share/${token}`)).status()).toBe(200);

  // Deleted: closed for good.
  expect((await a.request.delete(`/api/pages/${root}`, { headers: { Origin: ORIGIN } })).status()).toBe(204);
  await s.reload();
  await expect(s.getByRole("heading", { name: "Halaman tidak tersedia." })).toBeVisible();
});

test("the sub-pages about to be published can be scrolled through with the keyboard", async ({ a, project }) => {
  const root = await apiPage(a.request, project.id, "Banyak isi");
  for (let i = 1; i <= 14; i++) await apiPage(a.request, project.id, `Lampiran ${i}`, root);
  await a.goto(`/p/${project.key}/pages/${root}`);
  await a.getByRole("button", { name: "Bagikan", exact: true }).click();
  await toggle(a).click();
  await expect(asked(a)).toHaveCount(14);
  await expect(shareDialog(a).getByRole("button", { name: "Batal" })).toBeFocused();
  const list = shareDialog(a).getByRole("list", { name: "Sub-halaman yang ikut dibagikan" });
  await expect(asked(a).last()).not.toBeInViewport();
  await a.keyboard.press("Shift+Tab");
  await expect(list).toBeFocused();
  await a.keyboard.press("End");
  await expect(asked(a).last()).toBeInViewport();
});

test("a sub-page that was removed says so and leads back", async ({ a, stranger, project }) => {
  const root = await apiPage(a.request, project.id, "Induk publik");
  const sub = await apiPage(a.request, project.id, "Akan dihapus", root);
  const res = await a.request.post(`/api/pages/${root}/share`, { headers: { Origin: ORIGIN }, data: { confirmed_subpage_ids: [sub] } });
  expect(res.status(), await res.text()).toBe(200);
  const url: string = (await res.json()).url;
  expect((await a.request.delete(`/api/pages/${sub}`, { headers: { Origin: ORIGIN } })).status()).toBe(204);
  const s = await stranger.newPage();
  await s.goto(`${url}?p=${sub}`);
  await expect(s.getByRole("heading", { level: 1, name: "Sub-halaman tidak tersedia." })).toBeVisible();
  await s.getByRole("link", { name: "Kembali ke halaman utama" }).click();
  await expect(s.getByRole("heading", { level: 1, name: "Induk publik" })).toBeVisible();
});

test("a sub-page shared by itself shows neither its parent nor its siblings", async ({ a, stranger, project }) => {
  const parent = await apiPage(a.request, project.id, "Induk rahasia");
  const sub = await apiPage(a.request, project.id, "Hanya ini", parent);
  const sibling = await apiPage(a.request, project.id, "Saudara rahasia", parent);
  const res = await a.request.post(`/api/pages/${sub}/share`, { headers: { Origin: ORIGIN } });
  expect(res.status(), await res.text()).toBe(200);
  const url: string = (await res.json()).url;
  const s = await stranger.newPage();
  await s.goto(url);
  await expect(s.getByRole("heading", { level: 1, name: "Hanya ini" })).toBeVisible();
  await expect(s.locator("body")).not.toContainText("rahasia");
  await expect(s.getByRole("navigation")).toHaveCount(0);
  await expect(s.locator("main a")).toHaveCount(0);
  for (const id of [parent, sibling]) expect((await stranger.request.get(`/api/share/${url.split("/s/")[1]}/pages/${id}`)).status()).toBe(404);
});

test("the public page follows the dark theme of the device", async ({ a, stranger, project }) => {
  const id = await apiPage(a.request, project.id, "Gelap");
  const res = await a.request.post(`/api/pages/${id}/share`, { headers: { Origin: ORIGIN } });
  expect(res.status(), await res.text()).toBe(200);
  const s = await stranger.newPage();
  await s.emulateMedia({ colorScheme: "dark" });
  await s.goto((await res.json()).url);
  await expect(s.getByRole("heading", { level: 1, name: "Gelap" })).toBeVisible();
  await expect(s.locator("html")).toHaveAttribute("data-theme", "dark");
});
