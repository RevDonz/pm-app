import { expect, test as base, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import {
  ADMIN_STATE_FILE,
  createPage,
  createProject,
  editorLines,
  expectNoPageOverflow,
  expectSaved,
  live,
  openEditor,
  ORIGIN,
  pageBox,
  storedLines,
  type StorageState,
  type TestProject,
} from "./helpers";

// What pages-list.spec.ts (create, sub-page, drag, move, delete and Urungkan seen by the other browser; the
// phone's two screens), pages-trash.spec.ts and pages-editor.spec.ts do not cover.

const H = { Origin: ORIGIN };
const FAST = { timeout: 1000 };
const PHONE = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true };
let adminState: StorageState;

const test = base.extend<{ a: Page; b: Page; phone: Page; project: TestProject }>({
  project: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState });
    const project = await createProject(ctx.request, "H");
    await provide(project);
    await ctx.request.post(`/api/projects/${project.id}/unarchive`, { headers: H });
    await ctx.close();
  },
  a: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState, viewport: { width: 1440, height: 900 } });
    await provide(await ctx.newPage());
    await ctx.close();
  },
  b: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState, viewport: { width: 1440, height: 900 } });
    await provide(await ctx.newPage());
    await ctx.close();
  },
  phone: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState, ...PHONE });
    const page = await ctx.newPage();
    // Headless has no on-screen keyboard: a visual viewport of our own that a test can shrink, as one does.
    await page.addInitScript(() => {
      const fake = Object.assign(new EventTarget(), { keyboard: 0, offsetTop: 0, offsetLeft: 0, pageTop: 0, pageLeft: 0, scale: 1 });
      Object.defineProperty(fake, "height", { get: () => window.innerHeight - fake.keyboard });
      Object.defineProperty(fake, "width", { get: () => window.innerWidth });
      Object.defineProperty(window, "visualViewport", { get: () => fake });
    });
    await provide(page);
    await ctx.close();
  },
});

test.beforeAll(() => {
  adminState = JSON.parse(readFileSync(ADMIN_STATE_FILE, "utf8"));
});

const tree = (p: Page) =>
  p.locator("[data-page-row]").evaluateAll((rows) => rows.map((r) => `${r.closest("ul")!.id.startsWith("sub-halaman") ? "  " : ""}${r.querySelector("a")!.textContent}`));
const menuOf = (p: Page, title: string) => p.getByRole("button", { name: `Aksi lain untuk ${title}`, exact: true });
const answered = (p: Page, method: string, path: RegExp) => p.waitForResponse((r) => r.request().method() === method && path.test(new URL(r.url()).pathname) && r.ok());

test("rename in the title field, move a sub-page to the top level, restore from Sampah: the other browser follows each change < 1 s", async ({ a, b, project }) => {
  const parent = await createPage(a.request, project.id, "Induk");
  await createPage(a.request, project.id, "Anak", parent);
  await openEditor(a, project.key, parent);
  await b.goto(`/p/${project.key}/pages/${parent}`);
  await live(a);
  await live(b);
  await expect.poll(() => tree(b)).toEqual(["Induk", "  Anak"]);

  // Typing the title saves by itself; from the api's answer on, the other browser has a second.
  const title = a.getByRole("textbox", { name: "Judul halaman" });
  const renamed = answered(a, "PATCH", /\/api\/pages\//);
  await title.fill("Induk baru");
  await renamed;
  await expect(b.getByRole("heading", { name: "Induk baru" })).toBeAttached(FAST);
  await expect.poll(() => tree(b), FAST).toEqual(["Induk baru", "  Anak"]);

  await menuOf(a, "Anak").click();
  await a.getByRole("menuitem", { name: "Pindahkan ke…" }).click();
  const moved = answered(a, "PATCH", /\/api\/pages\//);
  await a.getByRole("dialog", { name: "Pindahkan ke…" }).getByRole("button", { name: "Tingkat atas" }).click();
  await moved;
  await expect.poll(() => tree(b), FAST).toEqual(["Induk baru", "Anak"]);

  await menuOf(a, "Anak").click();
  await a.getByRole("menuitem", { name: "Hapus" }).click();
  await a.getByRole("dialog", { name: 'Hapus halaman "Anak"?' }).getByRole("button", { name: "Hapus" }).click();
  await expect.poll(() => tree(b), FAST).toEqual(["Induk baru"]);
  await a.getByRole("link", { name: "Sampah (1)" }).click();
  const restored = answered(a, "POST", /\/restore$/);
  await a.getByRole("button", { name: "Pulihkan Anak" }).click();
  await restored;
  await expect.poll(() => tree(b), FAST).toEqual(["Induk baru", "Anak"]);
});

test("an archived project shows pages read-only: no 'Halaman baru', chip 'Hanya baca', no format bar", async ({ a, project }) => {
  const id = await createPage(a.request, project.id, "Lama");
  await openEditor(a, project.key, id);
  await pageBox(a).click();
  await a.keyboard.type("isi sebelum arsip");
  await expectSaved(a);
  await expect.poll(() => storedLines(a.request, id), { timeout: 20_000 }).toEqual(["isi sebelum arsip"]);
  expect((await a.request.post(`/api/projects/${project.id}/archive`, { headers: H })).status()).toBe(200);

  await a.reload();
  await expect(a.locator('[data-page-editor="read"]')).toBeVisible({ timeout: 30_000 });
  await expect(a.locator('[data-editor-status="read"]')).toHaveText("Hanya baca");
  // In the page, not in the sidebar: its "Halaman baru" writes a general page.
  await expect(a.getByRole("main").getByRole("button", { name: "Halaman baru" })).toHaveCount(0);
  await expect(a.getByRole("toolbar", { name: "Format teks" })).toHaveCount(0);
  await expect(a.getByRole("textbox", { name: "Judul halaman" })).toHaveCount(0);
  await expect(pageBox(a)).toHaveAttribute("aria-readonly", "true");
  await expect(pageBox(a)).toContainText("isi sebelum arsip");
  await pageBox(a).click();
  await a.keyboard.type("tambahan");
  await expect(pageBox(a)).not.toContainText("tambahan");
});

test("a title of 200 and a body word of 300 characters without a space do not scroll the page sideways at 390 px", async ({ phone, project }) => {
  // 200 is the longest title the api takes.
  const long = "x".repeat(200);
  const word = "y".repeat(300);
  const id = await createPage(phone.request, project.id, long);
  await openEditor(phone, project.key, id);
  await pageBox(phone).tap();
  await phone.keyboard.type(word);
  await phone.keyboard.press("Enter");
  await phone.keyboard.type(`https://contoh.example/${"z".repeat(280)}`);
  await expectSaved(phone);
  await expect(pageBox(phone)).toContainText(word);
  await expectNoPageOverflow(phone);
  // The editor itself neither: nothing in it is wider than the screen.
  const widest = await pageBox(phone).evaluate((root) => Math.max(...[root, ...root.querySelectorAll("*")].map((e) => e.getBoundingClientRect().right)));
  expect(widest).toBeLessThanOrEqual(390);
  await phone.goto(`/p/${project.key}/pages`);
  await expect(phone.getByRole("link", { name: long })).toBeVisible();
  await expectNoPageOverflow(phone);
});

test("phone 390 px: a long title is read whole on several lines; Enter goes to the text and no line break gets in", async ({ phone, project }) => {
  const long = "Notulen rapat koordinasi tim pengembangan dan tim operasional mengenai jadwal peluncuran layanan pelanggan triwulan pertama";
  const id = await createPage(phone.request, project.id, long);
  await openEditor(phone, project.key, id);
  const title = phone.getByRole("textbox", { name: "Judul halaman" });
  await expect(title).toHaveValue(long);
  const size = () => title.evaluate((e) => ({ height: e.clientHeight, hidden: e.scrollHeight - e.clientHeight, cut: e.scrollWidth - e.clientWidth }));
  const whole = await size();
  expect(whole.height).toBeGreaterThan(60); // at least three lines
  expect([whole.hidden, whole.cut]).toEqual([0, 0]);
  await expectNoPageOverflow(phone);

  // Shorter again: the field shrinks with it.
  await title.fill("Pendek");
  expect((await size()).height).toBeLessThan(40);
  // Line breaks, typed in or pasted, become spaces; the longest title stays 200.
  await title.fill("Satu\nDua\r\n\r\nTiga");
  await expect(title).toHaveValue("Satu Dua Tiga");
  await title.press("End");
  await title.press("Shift+Enter");
  await expect(pageBox(phone)).toBeFocused();
  await expect(title).toHaveValue("Satu Dua Tiga");
  await title.fill("");
  await title.focus();
  await phone.keyboard.insertText("z".repeat(250));
  await expect(title).toHaveValue("z".repeat(200));
});

test("phone 390 px: the name on somebody's caret at the right edge does not scroll the page sideways", async ({ a, phone, project }) => {
  const id = await createPage(phone.request, project.id, "Kursor");
  await openEditor(phone, project.key, id);
  await openEditor(a, project.key, id);
  // The other one writes until their caret stands near the right edge of the phone.
  await pageBox(a).click();
  const caret = pageBox(phone).locator("[data-caret]");
  const x = async () => ((await caret.count()) ? ((await caret.boundingBox())?.x ?? 0) : 0);
  let typed = "";
  for (let i = 0; i < 80 && (await x()) < 345; i++) {
    typed += "o";
    await a.keyboard.type("o");
    await expect.poll(() => editorLines(phone)).toEqual([typed]);
  }
  expect(await x()).toBeGreaterThanOrEqual(345);
  await expect(caret).toContainText("Admin E2E");
  // Against 390, not innerWidth: a mobile viewport widens itself to whatever overflows.
  expect(await phone.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});

test("phone 390 px: the format bar stays above the keyboard with targets of 44 px, and formats what is typed", async ({ phone, project }) => {
  const id = await createPage(phone.request, project.id, "Telepon");
  await openEditor(phone, project.key, id);
  await expect(phone.locator("[data-keyboard-bar]")).toHaveCount(0);
  await pageBox(phone).tap();
  const bar = phone.locator("[data-keyboard-bar]");
  await expect(bar).toBeVisible();
  const bottom = async () => {
    const box = (await bar.boundingBox())!;
    return Math.round(box.y + box.height);
  };
  await expect.poll(bottom).toBe(844);

  // The keyboard comes up: the bar sits on it.
  await phone.evaluate(() => {
    const vv = window.visualViewport as unknown as EventTarget & { keyboard: number };
    vv.keyboard = 320;
    vv.dispatchEvent(new Event("resize"));
  });
  await expect.poll(bottom).toBe(844 - 320);

  const buttons = bar.getByRole("button");
  await expect(buttons).toHaveCount(7);
  for (const button of await buttons.all()) {
    const box = (await button.boundingBox())!;
    const name = (await button.getAttribute("aria-label"))!;
    expect(box.height, name).toBeGreaterThanOrEqual(44);
    expect(box.width, name).toBeGreaterThanOrEqual(44);
    expect(box.x, name).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width, name).toBeLessThanOrEqual(390);
  }
  const menu = (await phone.getByRole("button", { name: "Aksi halaman" }).boundingBox())!;
  expect(menu.height, "Aksi halaman").toBeGreaterThanOrEqual(44);

  // A tap keeps the focus in the text.
  await bar.getByRole("button", { name: "Tebal" }).tap();
  await expect(pageBox(phone)).toBeFocused();
  await phone.keyboard.type("tebal");
  await expect(pageBox(phone).locator("strong")).toHaveText("tebal");
  await expectNoPageOverflow(phone);
});
