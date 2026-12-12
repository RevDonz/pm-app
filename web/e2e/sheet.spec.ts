import AxeBuilder from "@axe-core/playwright";
import { expect, test as base, type Locator, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { ADMIN_STATE_FILE, createItem, createMember, createProject, expectNoPageOverflow, live, moveViaApi, ORIGIN, snapshot, statusNamed, type E2EUser, type StorageState, type TestProject } from "./helpers";

// Tabel (spec §5.2, plan 3a T9): the virtualised ARIA grid, its columns, header sort and quick add.

const H = { Origin: ORIGIN };
const PHONE = { width: 390, height: 844 };

let adminState: StorageState;
let budi: E2EUser;

const test = base.extend<{ project: TestProject; a: Page }>({
  project: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState });
    await provide(await createProject(ctx.request, "T"));
    await ctx.close();
  },
  a: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState, viewport: { width: 1440, height: 900 } });
    await provide(await ctx.newPage());
    await ctx.close();
  },
});

test.beforeAll(async ({ browser }) => {
  adminState = JSON.parse(readFileSync(ADMIN_STATE_FILE, "utf8"));
  budi = await createMember(browser, adminState, "Budi");
});

const grid = (p: Page) => p.getByRole("grid", { name: "Tabel task" });
const rows = (p: Page) => grid(p).locator("[data-item-id]");
const cell = (p: Page, title: string, col: string) => grid(p).getByRole("row").filter({ hasText: title }).locator(`[data-sheet-cell="${col}"]`);
const titles = (p: Page) => grid(p).locator('[role="gridcell"][data-sheet-cell="title"]').allInnerTexts();
const header = (p: Page, name: string) => grid(p).getByRole("columnheader", { name });
const param = (p: Page, name: string) => new URL(p.url()).searchParams.get(name);
const inGrid = (p: Page) => p.evaluate(() => !!document.activeElement?.closest('[role="grid"]'));

async function seed(p: Page, project: TestProject, list: { title: string; status?: string; patch?: Record<string, unknown> }[]) {
  const snap = await snapshot(p.request, project.id);
  const out = [];
  for (const { title, status = "To Do", patch } of list) {
    const it = await createItem(p.request, project.id, title, statusNamed(snap, status).id);
    if (patch) {
      const res = await p.request.patch(`/api/items/${it.id}`, { headers: H, data: patch });
      expect(res.status(), await res.text()).toBe(200);
    }
    out.push(it);
  }
  return out;
}

async function open(p: Page, project: TestProject, query = "") {
  await p.goto(`/p/${project.key}?view=spreadsheet${query}`);
  await live(p);
  await expect(grid(p)).toBeVisible();
}

test("Tabel shows exactly the board's tasks for the same filter (no intake, no archived)", async ({ a, project }) => {
  const [, , done] = await seed(a, project, [
    { title: "Bug login", patch: { type: "bug" } },
    { title: "Fitur laporan", status: "In Progress" },
    { title: "Bug lama", patch: { type: "bug" } },
    { title: "Bug ekspor", status: "Backlog", patch: { type: "bug" } },
  ]);
  const snap = await snapshot(a.request, project.id);
  await moveViaApi(a.request, done.id, statusNamed(snap, "Done").id);
  expect((await a.request.post(`/api/items/${done.id}/archive`, { headers: H })).status()).toBe(200);
  expect((await a.request.post(`/api/projects/${project.id}/items`, { headers: H, data: { title: "Permintaan intake", intake: true, type: "bug" } })).status()).toBe(201);

  for (const query of ["", "&type=bug"]) {
    await a.goto(`/p/${project.key}?view=board${query}`);
    await live(a);
    const cards = a.locator("main [data-item-id]");
    await expect(cards).toHaveCount(query ? 2 : 3);
    const board = await cards.evaluateAll((els) => els.map((e) => e.getAttribute("data-item-id")));
    await open(a, project, query);
    await expect(rows(a)).toHaveCount(board.length);
    // Also in the board's order, column by column.
    expect(await rows(a).evaluateAll((els) => els.map((e) => e.getAttribute("data-item-id")))).toEqual(board);
    await expect(grid(a)).toHaveAttribute("aria-rowcount", String(board.length + 1));
  }
});

test("header click sorts asc → desc → board order and writes sort=", async ({ a, project }) => {
  await seed(a, project, [
    { title: "Beta", patch: { due_date: "2026-12-20" } },
    { title: "Alfa", patch: { due_date: "2026-12-30" } },
    { title: "Gamma", patch: { due_date: "2026-12-10" } },
  ]);
  await open(a, project);
  const board = await titles(a);
  await header(a, "Tenggat").getByRole("button").click();
  await expect.poll(() => param(a, "sort")).toBe("due");
  await expect(header(a, "Tenggat")).toHaveAttribute("aria-sort", "ascending");
  await expect.poll(() => titles(a)).toEqual(["Gamma", "Beta", "Alfa"]);
  await header(a, "Tenggat").getByRole("button").click();
  await expect.poll(() => param(a, "sort")).toBe("-due");
  await expect(header(a, "Tenggat")).toHaveAttribute("aria-sort", "descending");
  await expect.poll(() => titles(a)).toEqual(["Alfa", "Beta", "Gamma"]);
  await header(a, "Tenggat").getByRole("button").click();
  await expect.poll(() => param(a, "sort")).toBeNull();
  await expect.poll(() => titles(a)).toEqual(board);
});

test("Kolom: hide Prioritas, reload, still hidden; Kembalikan bawaan", async ({ a, project }) => {
  await seed(a, project, [{ title: "Satu" }]);
  await open(a, project);
  await expect(header(a, "Prioritas")).toBeVisible();
  const trigger = a.getByRole("button", { name: "Kolom", exact: true });
  await trigger.click();
  const menu = a.getByRole("dialog", { name: "Tampilkan kolom" });
  await menu.getByRole("checkbox", { name: "Prioritas" }).uncheck();
  await menu.getByRole("checkbox", { name: "Siklus" }).check();
  await expect(menu.getByRole("checkbox", { name: "Kode" })).toBeDisabled();
  await expect(header(a, "Prioritas")).toHaveCount(0);
  await a.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(trigger).toBeFocused();

  await a.reload();
  await expect(header(a, "Siklus")).toBeVisible();
  await expect(header(a, "Prioritas")).toHaveCount(0);

  await trigger.click();
  await menu.getByRole("button", { name: "Kembalikan bawaan" }).click();
  await expect(header(a, "Prioritas")).toBeVisible();
  await expect(header(a, "Siklus")).toHaveCount(0);
  await expect(grid(a)).toHaveAttribute("aria-colcount", "7");
});

test("Tab leaves the grid in one press", async ({ a, project }) => {
  await seed(a, project, [{ title: "Satu" }, { title: "Dua" }, { title: "Tiga" }]);
  await open(a, project);
  const quickAdd = a.getByRole("combobox", { name: "Tambah task" });
  await quickAdd.focus();
  await a.keyboard.press("Tab");
  await expect(cell(a, "Satu", "key")).toBeFocused();
  await a.keyboard.press("ArrowDown");
  await a.keyboard.press("ArrowRight");
  await expect(cell(a, "Dua", "title")).toBeFocused();
  // Letters stay in the cell: no quick add, no "G lalu B", no overlay.
  for (const k of ["n", "g", "b", "?"]) await a.keyboard.press(k);
  await expect(cell(a, "Dua", "title")).toBeFocused();
  expect(param(a, "view")).toBe("spreadsheet");

  await a.keyboard.press("Tab");
  expect(await inGrid(a)).toBe(false);
  await a.keyboard.press("Shift+Tab");
  await expect(cell(a, "Dua", "title")).toBeFocused();
  await a.keyboard.press("Shift+Tab");
  await expect(quickAdd).toBeFocused();

  // Enter and Space on Kode open the task; closing it gives the cell the focus back.
  for (const key of ["Enter", " "]) {
    await cell(a, "Dua", "key").focus();
    await a.keyboard.press(key);
    await expect(a.locator("[data-panel-heading]")).toBeVisible();
    await a.keyboard.press("Escape");
    await expect(a.locator("[data-panel-heading]")).toHaveCount(0);
    await expect(cell(a, "Dua", "key")).toBeFocused();
  }
});

test("N opens the Tabel quick add", async ({ a, project }) => {
  await open(a, project);
  await expect(a.getByRole("heading", { name: "Belum ada task" })).toBeVisible();
  await a.keyboard.press("n");
  const quickAdd = a.getByRole("combobox", { name: "Tambah task" });
  await expect(quickAdd).toBeFocused();
  await a.keyboard.type("Task pertama !bug");
  await a.keyboard.press("Enter");
  await expect(cell(a, "Task pertama", "key")).toHaveAttribute("href", /item=/);
  await expect(quickAdd).toBeFocused();
  await expect(quickAdd).toHaveValue("");

  // From a cell, the palette's "Buat task baru" leads there too.
  await cell(a, "Task pertama", "status").click();
  await a.keyboard.press("Control+k");
  await a.locator("[data-palette]").getByRole("combobox").fill("buat task");
  await a.keyboard.press("Enter");
  await expect(quickAdd).toBeFocused();

  // A task the filter hides says so, and clearing the filter from there keeps the focus in the quick add.
  await a.goto(`/p/${project.key}?view=spreadsheet&type=feature`);
  await live(a);
  await expect(a.getByText("Tidak ada task yang cocok dengan filter.")).toBeVisible();
  await quickAdd.fill("Tersembunyi");
  await quickAdd.press("Enter");
  await a.getByTestId("hidden-created").getByRole("button", { name: "Hapus filter" }).click();
  await expect(rows(a)).toHaveCount(2);
  await expect(quickAdd).toBeFocused();
});

test("a view saved as Tabel reopens as Tabel", async ({ a, project }) => {
  await seed(a, project, [{ title: "Bug login", patch: { type: "bug" } }, { title: "Lain" }]);
  await open(a, project, "&type=bug&sort=-due");
  const toolbar = a.getByRole("search", { name: "Filter task" });
  await toolbar.getByRole("button", { name: /^Tampilan: / }).click();
  await a.getByRole("menuitem", { name: "Simpan tampilan…" }).click();
  const dialog = a.getByRole("dialog", { name: "Simpan tampilan" });
  await dialog.getByLabel("Nama").fill("Bug di tabel");
  const created = a.waitForResponse((r) => r.url().endsWith("/views") && r.request().method() === "POST");
  await dialog.getByRole("button", { name: "Simpan", exact: true }).click();
  const res = await created;
  expect(res.status()).toBe(201);
  expect((await res.json()).view.layout).toBe("spreadsheet");

  await a.goto(`/p/${project.key}`);
  await toolbar.getByRole("button", { name: /^Tampilan: / }).click();
  await a.getByRole("group", { name: "Tampilan saya" }).getByRole("menuitem", { name: "Bug di tabel", exact: true }).click();
  await expect.poll(() => param(a, "view")).toBe("spreadsheet");
  expect(param(a, "sort")).toBe("-due");
  await expect(rows(a)).toHaveCount(1);
  await expect(header(a, "Tenggat")).toHaveAttribute("aria-sort", "descending");
});

test("390px: Kode frozen, the rest scrolls sideways", async ({ browser, a, project }) => {
  await seed(a, project, [{ title: "Perbaiki tombol simpan yang tidak merespons saat koneksi lambat" }, { title: "Dua" }]);
  const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState, viewport: PHONE, isMobile: true, hasTouch: true });
  const p = await ctx.newPage();
  try {
    await open(p, project);
    const key = cell(p, "Dua", "key").locator("..");
    const title = cell(p, "Dua", "title");
    const status = cell(p, "Dua", "status");
    const before = { key: (await key.boundingBox())!, title: (await title.boundingBox())!, status: (await status.boundingBox())! };
    expect(before.key.width).toBe(72);
    expect(before.title.width).toBe(200);
    expect(before.key.height).toBe(44);
    await p.locator("[data-sheet-scroller]").evaluate((el) => (el.scrollLeft = 250));
    expect((await key.boundingBox())!.x).toBe(before.key.x);
    expect((await title.boundingBox())!.x).toBe(before.title.x - 250);
    expect((await status.boundingBox())!.x).toBe(before.status.x - 250);
    await expectNoPageOverflow(p);

    // "Kolom…" under the toolbar's ⋯; the search box keeps a usable width beside it, also at 360 px with a filter on.
    for (const width of [390, 360]) {
      await p.setViewportSize({ width, height: 844 });
      await p.goto(`/p/${project.key}?view=spreadsheet&type=task`);
      await expect(grid(p)).toBeVisible();
      expect((await p.getByRole("searchbox", { name: "Cari task" }).boundingBox())!.width, `${width}px search`).toBeGreaterThanOrEqual(130);
      await expectNoPageOverflow(p);
    }
    const more = p.getByRole("button", { name: "Lainnya" });
    await more.tap();
    await p.getByRole("menuitem", { name: "Kolom…" }).tap();
    const sheet = p.getByRole("dialog", { name: "Tampilkan kolom" });
    await sheet.getByRole("checkbox", { name: "Status" }).uncheck();
    await sheet.getByRole("button", { name: "Selesai" }).tap();
    await expect(sheet).toHaveCount(0);
    await expect(more).toBeFocused();
    await expect(header(p, "Status")).toHaveCount(0);

    // A tap on Kode opens the task.
    await cell(p, "Dua", "key").tap();
    await expect(p.locator("[data-panel-heading]")).toBeVisible();
  } finally {
    await ctx.close();
  }
});

test("another browser's change flashes the row", async ({ browser, a, project }) => {
  const [one, two] = await seed(a, project, [{ title: "Satu" }, { title: "Dua" }]);
  const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: budi.state });
  try {
    await open(a, project, "&sort=title");
    // Records the flash when it happens: it lasts 1.5 s.
    await a.evaluate(() => {
      const w = window as unknown as { __flashed: string[] };
      w.__flashed = [];
      new MutationObserver((list) => {
        for (const m of list) if ((m.target as Element).classList.contains("remote-flash")) w.__flashed.push((m.target as Element).getAttribute("data-item-id") ?? "");
      }).observe(document.querySelector('[role="grid"]')!, { attributes: true, subtree: true, attributeFilter: ["class"] });
    });
    const flashed = () => a.evaluate(() => (window as unknown as { __flashed: string[] }).__flashed);
    await cell(a, "Satu", "status").click();

    const res = await ctx.request.patch(`/api/items/${one.id}`, { headers: H, data: { title: "Aaa, diganti Budi", priority: "urgent" } });
    expect(res.status(), await res.text()).toBe(200);
    await expect(cell(a, "Aaa, diganti Budi", "priority")).toHaveText("Mendesak");
    await expect.poll(flashed).toContain(one.id);
    // The sort moved the row up; the focus went with it.
    expect(await titles(a)).toEqual(["Aaa, diganti Budi", "Dua"]);
    await expect(cell(a, "Aaa, diganti Budi", "status")).toBeFocused();

    // Deleted by someone else while focused: the task that takes its place has the focus, not the page.
    expect((await ctx.request.delete(`/api/items/${one.id}`, { headers: H })).status()).toBeLessThan(300);
    await expect(rows(a)).toHaveCount(1);
    await expect(cell(a, "Dua", "status")).toBeFocused();
    expect((await ctx.request.delete(`/api/items/${two.id}`, { headers: H })).status()).toBeLessThan(300);
    await expect(rows(a)).toHaveCount(0);
    await expect(header(a, "Status").getByRole("button")).toBeFocused();
  } finally {
    await ctx.close();
  }
});

test("a long table: at most 60 rows in the DOM, the keyboard reaches both ends and a focused row survives scrolling away", async ({ a, project }) => {
  test.setTimeout(90_000);
  const errors: string[] = [];
  a.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  const snap = await snapshot(a.request, project.id);
  const status = statusNamed(snap, "To Do").id;
  for (let i = 0; i < 150; i += 10) await Promise.all(Array.from({ length: 10 }, (_, j) => createItem(a.request, project.id, `Baris ${i + j + 1}`, status)));
  await open(a, project, "&sort=key");
  await expect(grid(a)).toHaveAttribute("aria-rowcount", "151");
  const mounted = () => grid(a).getByRole("row").count();
  const row = (n: number) => grid(a).locator(`[aria-rowindex="${n}"]`);
  expect(await mounted()).toBeLessThanOrEqual(60);

  await row(3).locator('[data-sheet-cell="status"]').click();
  await a.locator("[data-sheet-scroller]").evaluate((el) => (el.scrollTop = el.scrollHeight));
  await expect(row(151)).toBeVisible();
  expect(await mounted()).toBeLessThanOrEqual(60);
  await expect(row(3).locator('[data-sheet-cell="status"]')).toBeFocused();
  await expect(row(3)).not.toBeInViewport();
  // The next key brings the focused cell back into view, clear of the header and the quick add.
  await a.keyboard.press("ArrowDown");
  await expect(row(4).locator('[data-sheet-cell="status"]')).toBeFocused();
  const bar = (await a.getByRole("combobox", { name: "Tambah task" }).boundingBox())!;
  expect((await row(4).boundingBox())!.y).toBeGreaterThanOrEqual(bar.y + bar.height);

  await a.keyboard.press("Control+End");
  await expect(row(151).locator('[data-sheet-cell="estimate"]')).toBeFocused();
  await expect(row(151)).toBeInViewport({ ratio: 1 });
  await a.keyboard.press("Control+Home");
  await expect(header(a, "Kode").getByRole("button")).toBeFocused();
  await a.keyboard.press("ArrowDown");
  await expect(row(2).locator('[data-sheet-cell="key"]')).toBeFocused();
  expect(errors).toEqual([]);
});

test("1440 px: the default columns fit without scrolling sideways; 1024 px: Kode and Judul (280 px) stay, the rest scrolls", async ({ a, project }) => {
  await seed(a, project, [{ title: "Satu" }]);
  await open(a, project);
  const scroller = a.locator("[data-sheet-scroller]");
  // 17 px: a classic scrollbar takes that much where this browser's overlay one takes none.
  expect(await scroller.evaluate((el) => el.clientWidth - 17)).toBeGreaterThanOrEqual(
    await a.evaluate(() => [...document.querySelectorAll('[role="columnheader"]')].reduce((w, el, i) => w + (i === 1 ? 280 : el.getBoundingClientRect().width), 0)),
  );
  expect(await scroller.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);

  await a.setViewportSize({ width: 1024, height: 900 });
  const x = async (col: string) => (await cell(a, "Satu", col).boundingBox())!;
  const before = { title: await x("title"), status: await x("status") };
  expect(before.title.width).toBe(280);
  await scroller.evaluate((el) => (el.scrollLeft = 200));
  expect((await x("title")).x).toBe(before.title.x);
  expect((await x("status")).x).toBe(before.status.x - 200);
  await expectNoPageOverflow(a);
});

test("focusing a frozen cell or a header never scrolls the table; the edges say when columns are hidden", async ({ a, project }) => {
  const snap = await snapshot(a.request, project.id);
  const status = statusNamed(snap, "To Do").id;
  for (let i = 0; i < 40; i += 10) await Promise.all(Array.from({ length: 10 }, (_, j) => createItem(a.request, project.id, `Baris ${i + j + 1}`, status)));
  await a.setViewportSize({ width: 1024, height: 700 });
  await open(a, project);
  const scroller = a.locator("[data-sheet-scroller]");
  const at = () => scroller.evaluate((el) => [el.scrollLeft, el.scrollTop]);
  const fade = a.locator("[data-sheet-more]");
  const shadow = () => header(a, "Judul").evaluate((el) => getComputedStyle(el).boxShadow !== "none");
  await expect(fade).toBeVisible();
  expect(await shadow()).toBe(false);

  // A header click while scrolled down: the same rows stay on screen.
  await scroller.evaluate((el) => (el.scrollTop = 400));
  // The mouse itself: Playwright's click() first scrolls its target "into view", which is what must not happen here.
  const press = async (target: Locator) => {
    const b = (await target.boundingBox())!;
    await a.mouse.click(b.x + 20, b.y + b.height / 2);
  };
  await press(grid(a).locator('[aria-rowindex="18"] [data-sheet-cell="status"]'));
  expect(await at()).toEqual([0, 400]);
  await press(header(a, "Status").getByRole("button"));
  await expect(header(a, "Status").getByRole("button")).toBeFocused();
  await expect(header(a, "Status")).toHaveAttribute("aria-sort", "ascending");
  expect(await at(), "after the header click").toEqual([0, 400]);

  // Judul and Kode are frozen: a click there while scrolled sideways stays sideways, the arrows too.
  await scroller.evaluate((el) => (el.scrollLeft = 200));
  await expect.poll(shadow).toBe(true);
  const row = grid(a).locator('[aria-rowindex="20"]');
  await press(row.locator('[data-sheet-cell="title"]'));
  await expect(row.locator('[data-sheet-cell="title"]')).toBeFocused();
  await a.keyboard.press("ArrowDown");
  await expect(grid(a).locator('[aria-rowindex="21"] [data-sheet-cell="title"]')).toBeFocused();
  expect(await at()).toEqual([200, 400]);
  await a.keyboard.press("ArrowLeft");
  expect(await at()).toEqual([200, 400]);
  // Home still shows the start of the row; at the far end there is nothing more to the right.
  await a.keyboard.press("Home");
  expect(await at()).toEqual([0, 400]);
  await a.keyboard.press("End");
  await expect(fade).toBeHidden();
});

test("archiving a task from its panel leaves the focus on the neighbouring row", async ({ a, project }) => {
  const [, two] = await seed(a, project, [{ title: "Satu" }, { title: "Dua" }, { title: "Tiga" }]);
  await moveViaApi(a.request, two.id, statusNamed(await snapshot(a.request, project.id), "Done").id);
  await open(a, project, "&sort=key");
  await cell(a, "Dua", "key").focus();
  await a.keyboard.press("Enter");
  await expect(a.locator("[data-panel-heading]")).toBeVisible();
  await a.getByRole("button", { name: /^Aksi lain untuk/ }).click();
  await a.getByRole("menuitem", { name: "Arsipkan" }).click();
  await expect(rows(a)).toHaveCount(2);
  await expect(a.locator("[data-panel-heading]")).toHaveCount(0);
  await expect(cell(a, "Tiga", "key")).toBeFocused();
});

test("768 px: a cell reached with the arrows is never left under the frozen columns; axe", async ({ a, project }) => {
  await seed(a, project, [
    { title: "Perbaiki login", patch: { type: "bug", priority: "high", due_date: "2026-12-20", start_date: "2026-12-12", estimate_points: 3 } },
    { title: "Dua" },
  ]);
  await a.setViewportSize({ width: 768, height: 900 });
  await open(a, project);
  await cell(a, "Dua", "key").focus();
  await a.keyboard.press("End");
  await expect(cell(a, "Dua", "estimate")).toBeInViewport({ ratio: 1 });
  const frozen = (await cell(a, "Dua", "title").boundingBox())!;
  for (const col of ["due", "assignees", "priority", "status"]) {
    await a.keyboard.press("ArrowLeft");
    await expect(cell(a, "Dua", col)).toBeFocused();
    expect((await cell(a, "Dua", col).boundingBox())!.x, col).toBeGreaterThanOrEqual(frozen.x + frozen.width - 1);
  }
  for (const theme of ["light", "dark"] as const) {
    await a.evaluate((t) => (document.documentElement.dataset.theme = t), theme);
    const r = await new AxeBuilder({ page: a }).include("main").analyze();
    expect(r.violations.map((v) => ({ id: v.id, nodes: v.nodes.map((n) => n.target) })), theme).toEqual([]);
  }
});

// --- editing cells (plan 3a T10)

const editor = (p: Page) => p.locator("[data-sheet-editor]");

test("edit a title in Tabel; the other browser shows it within 1 s", async ({ browser, a, project }) => {
  await seed(a, project, [{ title: "Judul lama" }, { title: "Di bawahnya" }]);
  const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: budi.state, viewport: { width: 1440, height: 900 } });
  const b = await ctx.newPage();
  try {
    await open(a, project);
    await b.goto(`/p/${project.key}`);
    await live(b);
    await expect(b.getByRole("link", { name: /Judul lama/ })).toBeVisible();

    // The first click selects the cell, the second edits it.
    await cell(a, "Judul lama", "title").click();
    await expect(editor(a)).toHaveCount(0);
    await cell(a, "Judul lama", "title").click();
    const input = editor(a).getByRole("textbox", { name: "Judul" });
    await expect(input).toBeFocused();
    await input.fill("Judul baru dari Tabel");
    await input.press("Enter");
    await expect(b.getByRole("link", { name: /Judul baru dari Tabel/ })).toBeVisible({ timeout: 1000 });
    await expect(cell(a, "Di bawahnya", "title")).toBeFocused();
    await expect(a.locator("[data-sheet-live]")).toHaveText(/^Judul .* disimpan\.$/);

    // Someone else changes the cell being edited: what was typed stays, and the note is not cut off by the row below.
    await cell(a, "Di bawahnya", "title").press("F2");
    await input.fill("Draf saya");
    const snap = await snapshot(a.request, project.id);
    const id = snap.items.find((i) => i.title === "Di bawahnya")!.id;
    expect((await ctx.request.patch(`/api/items/${id}`, { headers: H, data: { title: "Versi Budi" } })).status()).toBe(200);
    const note = editor(a).getByText(/^Budi .* baru saja mengubah isian ini\. Simpan untuk menimpanya/);
    await expect(note).toBeVisible();
    const box = (await note.boundingBox())!;
    expect(await a.evaluate(([x, y]) => !!document.elementFromPoint(x, y)?.closest("[data-sheet-editor]"), [box.x + 20, box.y + box.height / 2])).toBe(true);
    await expect(input).toHaveValue("Draf saya");
    await a.keyboard.press("Escape");
    await expect(cell(a, "Versi Budi", "title")).toBeFocused();
  } finally {
    await ctx.close();
  }
});

test("status → Menunggu Konfirmasi from Tabel opens the confirmation dialog", async ({ a, project }) => {
  await seed(a, project, [{ title: "Kirim invoice" }]);
  const writes: string[] = [];
  a.on("request", (r) => {
    if (r.method() === "PATCH" || /\/move$/.test(r.url())) writes.push(`${r.method()} ${r.postData() ?? ""}`);
  });
  await open(a, project);
  const status = cell(a, "Kirim invoice", "status");
  await status.focus();
  await a.keyboard.press("Enter");
  await editor(a).getByRole("option", { name: "Menunggu Konfirmasi" }).click();
  const dialog = a.getByRole("dialog", { name: "Kirim konfirmasi ke pemohon" });
  await expect(dialog).toBeVisible();
  expect(writes).toEqual([]);
  await a.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(status).toHaveText("To Do");
  await expect(status).toBeFocused();

  // A status without a dialog goes through the same door: POST …/move, never a PATCH of status_id.
  await a.keyboard.press("Enter");
  await a.keyboard.press("i"); // In Progress: the list's own type-ahead, not the "I" shortcut
  await a.keyboard.press("Enter");
  await expect(status).toHaveText("In Progress");
  await expect.poll(() => writes.length).toBe(1);
  expect(writes[0]).toMatch(/^POST .*status_id/);
});

test("a due date edited in Tabel shows on the Papan card", async ({ a, project }) => {
  await seed(a, project, [{ title: "Siapkan demo", patch: { start_date: "2026-12-20" } }]);
  await open(a, project);
  await cell(a, "Siapkan demo", "due").focus();
  await a.keyboard.press("Enter");
  const input = editor(a).getByLabel("Tenggat", { exact: true });
  await input.fill("2026-12-19");
  await input.press("Enter");
  await expect(editor(a).getByRole("alert")).toHaveText("Tanggal mulai harus sebelum atau sama dengan tenggat.");
  await input.fill("2026-12-22");
  // Tab saves and opens the next cell.
  await input.press("Tab");
  await expect(editor(a).getByRole("textbox", { name: "Estimasi" })).toBeFocused();
  await a.keyboard.type("5");
  await a.keyboard.press("Enter");
  await expect(cell(a, "Siapkan demo", "estimate")).toHaveText("5");
  await a.getByRole("navigation", { name: "Tata letak" }).getByRole("link", { name: "Papan" }).click();
  const card = a.locator("main [data-item-id]").filter({ hasText: "Siapkan demo" });
  await expect(card.getByRole("img", { name: "Tenggat 22 Des 2026" })).toBeVisible();
  await expect(card.getByRole("img", { name: "Estimasi 5 poin" })).toBeVisible();
});

test("390px: tapping Tenggat opens the sheet 'Ubah Tenggat · KEY'", async ({ browser, a, project }) => {
  const [it] = await seed(a, project, [{ title: "Dari HP" }]);
  const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState, viewport: PHONE, isMobile: true, hasTouch: true });
  const p = await ctx.newPage();
  try {
    await open(p, project);
    const due = cell(p, "Dari HP", "due");
    await due.tap();
    const sheet = p.getByRole("dialog", { name: `Ubah Tenggat · ${it.key}` });
    await expect(sheet).toBeVisible();
    await sheet.getByLabel("Tenggat", { exact: true }).fill("2026-12-22");
    await sheet.getByRole("button", { name: "Simpan" }).tap();
    await expect(sheet).toHaveCount(0);
    await expect(due).toHaveText("22 Des");
    await expect(due).toBeFocused();

    // A single choice saves at the tap; several are saved with Simpan.
    await cell(p, "Dari HP", "priority").tap();
    await p.getByRole("dialog", { name: `Ubah Prioritas · ${it.key}` }).getByRole("option", { name: "Tinggi" }).tap();
    await expect(cell(p, "Dari HP", "priority")).toHaveText("Tinggi");
    await cell(p, "Dari HP", "assignees").tap();
    const people = p.getByRole("dialog", { name: `Ubah Penerima tugas · ${it.key}` });
    await people.getByRole("option", { name: /Admin E2E/ }).tap();
    const r = await new AxeBuilder({ page: p }).include("[role=dialog]").analyze();
    expect(r.violations.map((v) => ({ id: v.id, nodes: v.nodes.map((n) => n.target) }))).toEqual([]);
    await people.getByRole("button", { name: "Simpan" }).tap();
    await expect(cell(p, "Dari HP", "assignees").getByRole("img", { name: "Admin E2E" })).toBeVisible();

    // A status with a workflow dialog: the sheet makes room for it.
    await cell(p, "Dari HP", "status").tap();
    await p.getByRole("option", { name: "Menunggu Konfirmasi" }).tap();
    await expect(p.getByRole("dialog", { name: "Kirim konfirmasi ke pemohon" })).toBeVisible();
    await expect(p.getByRole("dialog")).toHaveCount(1);
  } finally {
    await ctx.close();
  }
});

test("archived project: cells are plain text", async ({ browser, a, project }) => {
  await seed(a, project, [{ title: "Arsip", patch: { due_date: "2026-12-22" } }]);
  expect((await a.request.post(`/api/projects/${project.id}/archive`, { headers: H })).status()).toBe(200);
  await open(a, project);
  await expect(a.getByRole("combobox", { name: "Tambah task" })).toHaveCount(0);
  await expect(grid(a)).toHaveAttribute("aria-readonly", "true");
  await cell(a, "Arsip", "title").dblclick();
  await a.keyboard.press("Enter");
  await a.keyboard.press("F2");
  await expect(editor(a)).toHaveCount(0);
  await expect(cell(a, "Arsip", "title")).toBeFocused();
  const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState, viewport: PHONE, isMobile: true, hasTouch: true });
  const p = await ctx.newPage();
  try {
    await open(p, project);
    await cell(p, "Arsip", "status").tap();
    await expect(p.getByRole("dialog")).toHaveCount(0);
    expect(await grid(p).locator('[role="gridcell"] button').count()).toBe(0);
  } finally {
    await ctx.close();
  }
});

test("an open editor stays on screen: the last row's list opens upwards, and a draft survives scrolling its row away", async ({ a, project }) => {
  const snap = await snapshot(a.request, project.id);
  const status = statusNamed(snap, "To Do").id;
  for (let i = 0; i < 80; i += 10) await Promise.all(Array.from({ length: 10 }, (_, j) => createItem(a.request, project.id, `Baris ${i + j + 1}`, status)));
  await a.setViewportSize({ width: 1280, height: 700 });
  await open(a, project, "&sort=key");
  const row = (n: number) => grid(a).locator(`[aria-rowindex="${n}"]`);
  await row(2).locator('[data-sheet-cell="assignees"]').focus();
  await a.keyboard.press("Control+End");
  await a.keyboard.press("ArrowLeft");
  await a.keyboard.press("ArrowLeft");
  await a.keyboard.press("Enter");
  await expect(editor(a).getByRole("combobox", { name: "Penerima tugas" })).toBeFocused();
  const list = (await editor(a).boundingBox())!;
  expect(list.y).toBeGreaterThanOrEqual(0);
  expect(list.y + list.height).toBeLessThanOrEqual(700);
  expect(list.y + list.height).toBeLessThanOrEqual((await row(81).boundingBox())!.y + 1);
  await a.keyboard.press("Escape");
  await expect(row(81).locator('[data-sheet-cell="assignees"]')).toBeFocused();

  const title = (await row(81).locator('[data-sheet-cell="title"]').textContent())!;
  await row(81).locator('[data-sheet-cell="title"]').focus();
  await a.keyboard.press("Enter");
  await a.keyboard.type(" diubah");
  await a.locator("[data-sheet-scroller]").evaluate((el) => (el.scrollTop = 0));
  await expect(row(2)).toBeInViewport();
  const key = (await row(81).locator('[data-sheet-cell="key"]').textContent())!;
  await expect(editor(a)).toContainText(`${key} · Judul`);
  await expect(editor(a)).toBeInViewport({ ratio: 1 });
  await a.keyboard.press("Enter");
  await expect(row(81).locator('[data-sheet-cell="title"]')).toHaveText(`${title} diubah`);
  await expect(row(81).locator('[data-sheet-cell="title"]')).toBeFocused();
});

test("axe: each kind of editor, light and dark", async ({ a, project }) => {
  await seed(a, project, [{ title: "Satu", patch: { start_date: "2026-12-20" } }]);
  await open(a, project);
  for (const theme of ["light", "dark"] as const) {
    await a.evaluate((t) => (document.documentElement.dataset.theme = t), theme);
    for (const col of ["title", "status", "assignees", "due", "estimate"]) {
      await cell(a, "Satu", col).focus();
      await a.keyboard.press("Enter");
      await expect(editor(a)).toBeVisible();
      if (col === "estimate") {
        await a.keyboard.type("500");
        await a.keyboard.press("Enter");
        await expect(editor(a).getByRole("alert")).toHaveText("Estimasi harus angka 0–100.");
      }
      const r = await new AxeBuilder({ page: a }).include("[data-sheet-editor]").analyze();
      expect(r.violations.map((v) => ({ id: v.id, nodes: v.nodes.map((n) => n.target) })), `${theme} ${col}`).toEqual([]);
      await a.keyboard.press("Escape");
    }
  }
});

test("the selected cell: dragging over its text selects it, a click or a double click edits; the pencil says so", async ({ a, project }) => {
  await seed(a, project, [{ title: "Teks yang bisa disalin" }, { title: "Dua" }]);
  await open(a, project);
  const title = cell(a, "Teks yang", "title");
  const pencil = title.locator("svg.lucide-pencil");
  await expect(pencil).toBeHidden();
  await title.hover();
  await expect(pencil).toBeVisible();
  await title.click();
  await cell(a, "Dua", "due").hover();
  await expect(pencil).toBeVisible(); // it has the focus
  const b = (await title.boundingBox())!;
  const y = b.y + b.height / 2;
  await a.mouse.move(b.x + 14, y);
  await a.mouse.down();
  await a.mouse.move(b.x + 90, y, { steps: 5 });
  await a.mouse.up();
  expect((await a.evaluate(() => getSelection()!.toString())).length).toBeGreaterThan(3);
  await expect(editor(a)).toHaveCount(0);
  // A plain click on the text just selected.
  await a.mouse.click(b.x + 40, y);
  await expect(editor(a).getByRole("textbox", { name: "Judul" })).toBeFocused();
  await a.keyboard.press("Escape");
  await cell(a, "Dua", "title").dblclick();
  await expect(editor(a).getByRole("textbox", { name: "Judul" })).toHaveValue("Dua");
});

test("768 px: Judul gets a wide editor, the fade at the edge steps aside; Estimasi's error does not move its box", async ({ a, project }) => {
  await seed(a, project, [{ title: "Satu" }]);
  await a.setViewportSize({ width: 768, height: 900 });
  await open(a, project);
  const fade = a.locator("[data-sheet-more]");
  await expect(fade).toBeVisible();
  await cell(a, "Satu", "title").focus();
  await a.keyboard.press("Enter");
  await expect(editor(a)).toBeVisible();
  expect((await editor(a).boundingBox())!.width).toBeGreaterThanOrEqual(360);
  await expect(editor(a)).toBeInViewport({ ratio: 1 });
  await expect(fade).toBeHidden();
  await a.keyboard.press("Escape");
  for (const width of [768, 1280]) {
    await a.setViewportSize({ width, height: 900 });
    await cell(a, "Satu", "estimate").focus();
    await a.keyboard.press("Enter");
    await expect(editor(a).getByRole("textbox", { name: "Estimasi" })).toBeFocused();
    const before = (await editor(a).boundingBox())!;
    expect(Math.abs(before.width - (await cell(a, "Satu", "estimate").boundingBox())!.width)).toBeLessThanOrEqual(1);
    await a.keyboard.type("500");
    await a.keyboard.press("Enter");
    await expect(editor(a).getByRole("alert")).toBeVisible();
    const after = (await editor(a).boundingBox())!;
    expect([after.x, after.y, after.width], String(width)).toEqual([before.x, before.y, before.width]);
    await a.keyboard.press("Escape");
  }
});

test("a half-typed date in an empty cell is not lost: Enter says so, a change by someone else does not replace it", async ({ a, project }) => {
  const [it] = await seed(a, project, [{ title: "Satu" }]);
  await open(a, project);
  await cell(a, "Satu", "due").focus();
  await a.keyboard.press("Enter");
  const input = editor(a).getByLabel("Tenggat", { exact: true });
  await expect(input).toBeFocused();
  const half = () => input.evaluate((el: HTMLInputElement) => el.validity.badInput);
  await a.keyboard.type("12");
  expect(await half()).toBe(true);
  expect((await a.request.patch(`/api/items/${it.id}`, { headers: H, data: { due_date: "2026-12-30" } })).status()).toBe(200);
  await expect(cell(a, "Satu", "due")).toHaveText("30 Des");
  await expect(editor(a).getByText(/baru saja mengubah isian ini/)).toBeVisible();
  expect(await half()).toBe(true);
  await a.keyboard.press("Enter");
  await expect(editor(a).getByRole("alert")).toHaveText("Tanggal belum lengkap.");
  await a.keyboard.press("Escape");
  await expect(cell(a, "Satu", "due")).toHaveText("30 Des");
});
