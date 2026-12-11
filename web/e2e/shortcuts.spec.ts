import AxeBuilder from "@axe-core/playwright";
import { expect, test as base, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { ADMIN_STATE_FILE, cardIn, createItem, createProject, live, ORIGIN, snapshot, statusNamed, WIDE, type StorageState, type TestProject } from "./helpers";

// Keyboard shortcuts and the "?" overlay (spec §5.11, Task 37).
let adminState: StorageState;

const PHONE = { width: 390, height: 844 };

const test = base.extend<{ a: Page; project: TestProject }>({
  project: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState });
    await provide(await createProject(ctx.request, "S"));
    await ctx.close();
  },
  a: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState, viewport: WIDE });
    await provide(await ctx.newPage());
    await ctx.close();
  },
});

test.beforeAll(() => {
  adminState = JSON.parse(readFileSync(ADMIN_STATE_FILE, "utf8"));
});

const palette = (p: Page) => p.locator("[data-palette]");
const help = (p: Page) => p.getByRole("dialog", { name: "Pintasan keyboard" });
const todoQuickAdd = (p: Page) => p.getByRole("combobox", { name: "Tambah task di To Do" });
const heading = (p: Page) => p.locator("[data-panel-heading]");

async function seed(p: Page, project: TestProject, title: string, status = "To Do") {
  const snap = await snapshot(p.request, project.id);
  return createItem(p.request, project.id, title, statusNamed(snap, status).id);
}

/** The board, live and hydrated (a key pressed before that reaches only the browser). */
async function board(p: Page, project: TestProject) {
  await p.goto(`/p/${project.key}`);
  await live(p);
  await expect(todoQuickAdd(p)).toBeEnabled();
}

async function openCard(p: Page, title: string, key: string) {
  await cardIn(p, "To Do", title).click();
  await expect(heading(p)).toHaveText(key);
}

test("shortcuts never fire while typing in an input or the editor", async ({ a, project }) => {
  const it = await seed(a, project, "Rapikan catatan rapat");
  await board(a, project);

  // The filter's search box: every key is text.
  const search = a.getByRole("searchbox", { name: "Cari task" });
  await search.click();
  await a.keyboard.type("n?gas/");
  await expect(search).toHaveValue("n?gas/");
  await expect(search).toBeFocused();
  await expect(help(a)).toHaveCount(0);
  await expect(palette(a)).toHaveCount(0);
  await search.fill("");

  // The description editor (TipTap, contenteditable) inside the open panel.
  await openCard(a, "Rapikan catatan rapat", it.key);
  await a.getByRole("dialog").getByRole("textbox", { name: "Deskripsi" }).click();
  const editor = a.locator('[role="dialog"] [contenteditable="true"]').first();
  await expect(editor).toBeFocused();
  await a.keyboard.type("s n ? g a i p l");
  await expect(editor).toContainText("s n ? g a i p l");
  await expect(editor).toBeFocused();
  await expect(palette(a)).toHaveCount(0);
  await expect(help(a)).toHaveCount(0);
  // Still the same task, still open: N did not close the panel, G A did not leave for the archive.
  await expect(heading(a)).toHaveText(it.key);
  await expect(a).toHaveURL(new RegExp(`/p/${project.key}\\?.*item=${it.key}`));
});

test("S with a panel open opens 'Ubah status ›'", async ({ a, project }) => {
  const first = await seed(a, project, "Perbarui harga paket");
  await seed(a, project, "Kartu yang disorot");
  await board(a, project);
  // (Measured before the panel opens: the modal hides the board from the accessibility tree.)
  const hovered = (await cardIn(a, "To Do", "Kartu yang disorot").boundingBox())!;
  await openCard(a, "Perbarui harga paket", first.key);

  // The panel's task, not the card under the mouse.
  await a.mouse.move(hovered.x + hovered.width / 2, hovered.y + hovered.height / 2);
  await a.keyboard.press("s");
  await expect(palette(a)).toContainText("Ubah status ›");
  const combobox = palette(a).getByRole("combobox");
  await expect(combobox).toBeFocused();
  await combobox.fill("In Progress");
  await combobox.press("Enter");
  await expect(palette(a)).toHaveCount(0);
  await expect(heading(a)).toBeFocused();
  await expect(a.getByRole("dialog").locator("header")).toContainText("In Progress");

  // I: "Tugaskan ke saya" runs at once; once assigned, I says so.
  await a.keyboard.press("i");
  await expect(async () => {
    await a.keyboard.press("i");
    await expect(a.locator("[data-palette-notice]")).toContainText(`${first.key} sudah ditugaskan ke Anda.`, { timeout: 1_000 });
  }).toPass({ timeout: 10_000 });
  // P: the priority level, Esc goes up a level and then closes.
  await a.keyboard.press("p");
  await expect(palette(a)).toContainText("Ubah prioritas ›");
  await a.keyboard.press("Escape");
  await expect(palette(a)).not.toContainText("Ubah prioritas ›");
  await a.keyboard.press("Escape");
  await expect(palette(a)).toHaveCount(0);

  // Without a panel S, A, I, P and L do nothing.
  await a.keyboard.press("Escape");
  await expect(heading(a)).toHaveCount(0);
  await expect(cardIn(a, "To Do", "Kartu yang disorot")).toBeVisible(); // the hovered card did not move
  await a.keyboard.press("s");
  await expect(palette(a)).toHaveCount(0);
});

test("N with a panel open closes it and focuses the quick add", async ({ a, project }) => {
  const it = await seed(a, project, "Siapkan materi pelatihan");
  await board(a, project);
  await openCard(a, "Siapkan materi pelatihan", it.key);

  await a.keyboard.press("n");
  await expect(heading(a)).toHaveCount(0);
  await expect(todoQuickAdd(a)).toBeFocused();
  await expect(todoQuickAdd(a)).toHaveValue("");

  // With an unsent comment the panel asks first; "Buang" closes it and the quick add still gets focus.
  await openCard(a, "Siapkan materi pelatihan", it.key);
  await a.getByRole("dialog").getByRole("textbox", { name: "Komentar baru" }).click();
  await a.keyboard.type("draf komentar");
  await heading(a).focus();
  await a.keyboard.press("n");
  const prompt = a.getByRole("dialog", { name: "Buang komentar yang belum dikirim?" });
  await expect(prompt).toBeVisible();
  await prompt.getByRole("button", { name: "Buang" }).click();
  await expect(heading(a)).toHaveCount(0);
  await expect(todoQuickAdd(a)).toBeFocused();
});

test("G then A goes to the archive and A is not also 'Tugaskan ke'; G then B comes back", async ({ a, project }) => {
  const it = await seed(a, project, "Tutup tiket lama");
  await board(a, project);
  await openCard(a, "Tutup tiket lama", it.key);
  await a.keyboard.press("g");
  await a.keyboard.press("a");
  await expect(a).toHaveURL(new RegExp(`/p/${project.key}/archive`));
  await expect(palette(a)).toHaveCount(0);

  await live(a);
  await a.keyboard.press("g");
  await a.keyboard.press("b");
  await expect(a).toHaveURL(new RegExp(`/p/${project.key}\\?view=board`));
  await expect(todoQuickAdd(a)).toBeVisible();
});

test("/ focuses the filter search, or opens the palette on a page without one", async ({ a, project }) => {
  await board(a, project);
  await a.keyboard.press("/");
  await expect(a.getByRole("searchbox", { name: "Cari task" })).toBeFocused();
  await expect(a.getByRole("searchbox", { name: "Cari task" })).toHaveValue("");

  await a.goto(`/p/${project.key}/cycles`);
  await live(a);
  await a.keyboard.press("/");
  await expect(palette(a).getByRole("combobox")).toBeFocused();
});

test("the ? overlay passes axe", async ({ a, project }) => {
  await board(a, project);
  await a.keyboard.press("?");
  await expect(help(a)).toBeVisible();
  await expect(help(a).getByRole("heading", { name: "Navigasi (G lalu …)" })).toBeVisible();
  await expect(help(a)).toContainText("Ctrl K selalu membuka palet, juga di dalam editor.");

  for (const scheme of ["light", "dark"] as const) {
    await a.evaluate((t) => (document.documentElement.dataset.theme = t), scheme);
    const result = await new AxeBuilder({ page: a }).include("[role=dialog]").analyze();
    expect(result.violations, `${scheme}: ${JSON.stringify(result.violations.map((v) => ({ id: v.id, nodes: v.nodes.map((n) => n.target) })))}`).toEqual([]);
  }

  // Esc closes it and focus goes back where it was; the palette offers it too.
  await a.keyboard.press("Escape");
  await expect(help(a)).toHaveCount(0);
  await a.keyboard.press("Control+k");
  await palette(a).getByRole("combobox").fill("pintasan");
  await palette(a).getByRole("combobox").press("Enter");
  await expect(help(a)).toBeVisible();

  // Its link leads to the setting.
  await help(a).getByRole("link", { name: "Atur pintasan satu tombol" }).click();
  await expect(a).toHaveURL(/\/settings#pintasan$/);
  await expect(help(a)).toHaveCount(0);
  await expect(a.getByRole("switch", { name: "Pintasan satu tombol" })).toBeChecked();
});

test("the ? overlay at 390 px passes axe", async ({ browser, project }) => {
  const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState, viewport: PHONE, hasTouch: true });
  const p = await ctx.newPage();
  await p.goto(`/p/${project.key}`);
  await live(p);
  await p.getByRole("button", { name: "Cari atau jalankan perintah" }).click();
  await palette(p).getByRole("combobox").fill("pintasan");
  await palette(p).getByRole("combobox").press("Enter");
  await expect(help(p)).toBeVisible();
  const result = await new AxeBuilder({ page: p }).include("[role=dialog]").analyze();
  expect(result.violations.map((v) => v.id)).toEqual([]);
  // Nothing runs off the screen.
  const box = (await help(p).boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(PHONE.width);
  await ctx.close();
});

test("single-key shortcuts can be switched off; Ctrl+K and Esc still work", async ({ a, project }) => {
  await a.goto("/settings");
  await live(a);
  const toggle = a.getByRole("switch", { name: "Pintasan satu tombol" });
  await expect(toggle).toBeChecked();
  await toggle.uncheck();
  expect(await a.evaluate(() => localStorage.getItem("pm-shortcuts"))).toBe("off");

  await board(a, project);
  await a.keyboard.press("n");
  await expect(todoQuickAdd(a)).not.toBeFocused();
  await a.keyboard.press("?");
  await expect(help(a)).toHaveCount(0);
  await a.keyboard.press("/");
  await expect(palette(a)).toHaveCount(0);
  await a.keyboard.press("g");
  await a.keyboard.press("c");
  await expect(a).toHaveURL(new RegExp(`/p/${project.key}$`));

  // Ctrl+K and Esc are not single keys: they keep working.
  await a.keyboard.press("Control+k");
  await expect(palette(a).getByRole("combobox")).toBeFocused();
  await a.keyboard.press("Escape");
  await expect(palette(a)).toHaveCount(0);

  // The palette still opens the overlay, and it says the switch is off.
  await a.keyboard.press("Control+k");
  await palette(a).getByRole("combobox").fill("pintasan");
  await palette(a).getByRole("combobox").press("Enter");
  await expect(help(a)).toContainText("Pintasan satu tombol sedang mati di perangkat ini.");
  await a.keyboard.press("Escape");

  // Back on: N works again (per device, so this page's storage is all there is to reset).
  await a.goto("/settings");
  await live(a);
  await toggle.check();
  await board(a, project);
  await a.keyboard.press("n");
  await expect(todoQuickAdd(a)).toBeFocused();
});
