import { expect, test as base, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { ADMIN_STATE_FILE, createMember, expectNoPageOverflow, live, ORIGIN, type E2EUser, type StorageState } from "./helpers";

// "Halaman umum": pages outside any project. A member writes one from the sidebar on any screen, another reads and
// edits it, and the hidden project behind it shows up nowhere as a project.
const GENERAL = "00000000-0000-7000-8000-000000000001";

let adminState: StorageState;
let writer: E2EUser;
let reader: E2EUser;

const test = base.extend<{ a: Page; b: Page; phone: Page }>({
  a: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: writer.state, viewport: { width: 1440, height: 900 }, permissions: ["clipboard-read", "clipboard-write"] });
    await provide(await ctx.newPage());
    await ctx.close();
  },
  b: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: reader.state, viewport: { width: 1440, height: 900 } });
    await provide(await ctx.newPage());
    await ctx.close();
  },
  phone: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: writer.state, viewport: { width: 390, height: 844 }, hasTouch: true });
    await provide(await ctx.newPage());
    await ctx.close();
  },
});

test.beforeAll(async ({ browser }) => {
  adminState = JSON.parse(readFileSync(ADMIN_STATE_FILE, "utf8"));
  writer = await createMember(browser, adminState, "Wulan");
  reader = await createMember(browser, adminState, "Rangga");
});

const sidebar = (p: Page) => p.getByRole("navigation", { name: "Navigasi utama" });
const body = (p: Page) => p.getByRole("textbox", { name: "Isi halaman" });

test("write from the sidebar, read it as another member, link and search lead to /pages", async ({ a, b }) => {
  test.slow(); // two people, two editors and the palette, each a first load on the dev server
  const title = `Notulen rapat ${Date.now()}`;
  await a.goto("/inbox");
  await sidebar(a).getByRole("button", { name: "Halaman baru" }).click();
  await expect(a).toHaveURL(/\/pages\/[0-9a-f-]{36}$/);
  const id = a.url().split("/").pop()!;
  await expect(a.getByRole("textbox", { name: "Judul halaman" })).toBeFocused();
  await a.keyboard.type(title);
  await a.keyboard.press("Enter");
  await expect(body(a)).toHaveAttribute("contenteditable", "true", { timeout: 30_000 });
  await body(a).click();
  await a.keyboard.type("Agenda hari ini");
  await expect.poll(async () => JSON.stringify((await (await a.request.get(`/api/pages/${id}`)).json()).content), { timeout: 20_000 }).toContain("Agenda hari ini");

  await a.getByRole("button", { name: "Aksi halaman" }).click();
  await a.getByRole("menuitem", { name: "Salin tautan" }).click();
  expect(await a.evaluate(() => navigator.clipboard.readText())).toBe(`${ORIGIN}/pages/${id}`);

  await b.goto("/inbox");
  await sidebar(b).getByRole("link", { name: "Halaman", exact: true }).click();
  await expect(b).toHaveURL(`${ORIGIN}/pages`);
  await b.getByRole("main").getByRole("link", { name: title }).click();
  await expect(body(b)).toContainText("Agenda hari ini", { timeout: 30_000 });
  await live(b);
  await body(b).click();
  await b.keyboard.press("End");
  await b.keyboard.type(" dan seterusnya");
  await expect(body(a)).toContainText("dan seterusnya", { timeout: 20_000 });

  // The palette finds it and leads to the clean address.
  await b.goto("/inbox");
  // Once the page listens: a press before hydration reaches the browser, not the app.
  await expect(async () => {
    if ((await b.getByRole("combobox").count()) === 0) await b.keyboard.press("Control+k");
    await expect(b.getByRole("combobox")).toBeFocused({ timeout: 1_000 });
  }).toPass({ timeout: 15_000 });
  await b.getByRole("combobox").fill(title);
  // The page's own row: "cari di arsip" names the typed text too.
  await b.locator('[role="option"][data-kind="page"]').filter({ hasText: title }).click();
  await expect(b).toHaveURL(`${ORIGIN}/pages/${id}`);

  // The hidden project is no project.
  const projects = await (await b.request.get("/api/projects")).json();
  expect(projects.map((p: { id: string }) => p.id)).not.toContain(GENERAL);
  await expect(sidebar(b).getByRole("region", { name: "Proyek", exact: true })).not.toContainText("Halaman umum");
  const task = await b.request.post(`/api/projects/${GENERAL}/items`, { headers: { Origin: ORIGIN }, data: { title: "x" } });
  expect(task.status()).toBe(403);
});

test("a phone: write from the menu, go back to the list, no sideways scroll", async ({ phone }) => {
  await phone.goto("/inbox");
  await phone.getByRole("button", { name: "Buka menu" }).tap();
  const menu = phone.getByRole("dialog", { name: "Menu" });
  await menu.getByRole("button", { name: "Halaman baru" }).tap();
  await expect(menu).toBeHidden();
  await expect(phone).toHaveURL(/\/pages\/[0-9a-f-]{36}$/);
  await expect(phone.getByRole("textbox", { name: "Judul halaman" })).toBeVisible();
  await expectNoPageOverflow(phone);
  await phone.getByRole("main").getByRole("link", { name: "Halaman", exact: true }).first().tap();
  await expect(phone).toHaveURL(`${ORIGIN}/pages`);
  await expect(phone.locator("[data-page-row]").first()).toBeVisible();
  await expectNoPageOverflow(phone);
});
