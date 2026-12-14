import AxeBuilder from "@axe-core/playwright";
import { expect, test as base, type Locator, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { ADMIN_STATE_FILE, createItem, createMember, createProject, expectNoPageOverflow, live, moveViaApi, ORIGIN, snapshot, statusNamed, type E2EUser, type StorageState, type TestProject } from "./helpers";

// Analitik (spec §5.5, plan 3a T15): one project's numbers and the page of every project.
// The api allows 30 analytics requests a minute per user: keep the reloads here few.

const H = { Origin: ORIGIN };
const PHONE = { width: 390, height: 844 };

let adminState: StorageState;
let budi: E2EUser;

const test = base.extend<{ project: TestProject; a: Page }>({
  project: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState });
    await provide(await createProject(ctx.request, "A"));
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

const url = (p: TestProject, qs = "") => `/p/${p.key}/analytics${qs}`;
const stat = (p: Page, name: string) => p.locator("main dl > div").filter({ has: p.getByText(name, { exact: true }) }).locator("dd");
const card = (p: Page, title: string) => p.getByRole("region", { name: title, exact: true });
const chart = (c: Locator) => c.getByRole("group", { name: /^Grafik / });
const patch = async (p: Page, id: string, data: object) => expect((await p.request.patch(`/api/items/${id}`, { headers: H, data })).status()).toBe(200);

/**
 * Four tasks: two finished (one a bug), one cancelled, one open bug that is overdue, labelled "backend", worth 5
 * points and, like the finished bug, the admin's. Returns the admin's name.
 */
async function handBuilt(p: Page, project: TestProject): Promise<string> {
  const body = await (await p.request.get("/api/me")).json();
  const me: { id: string; name: string } = body.user ?? body;
  const label = await p.request.post(`/api/projects/${project.id}/labels`, { headers: H, data: { name: "backend", color: "#3b82f6" } });
  expect(label.status(), await label.text()).toBeLessThan(300);
  const snap = await snapshot(p.request, project.id);
  const items = [];
  for (const t of ["Satu", "Dua", "Tiga", "Empat"]) items.push(await createItem(p.request, project.id, t, statusNamed(snap, "To Do").id));
  await patch(p, items[0].id, { type: "bug", assignee_ids: [me.id] });
  await patch(p, items[3].id, { type: "bug", assignee_ids: [me.id], label_ids: [(await label.json()).id], estimate_points: 5, due_date: "2025-01-06" });
  for (const i of [0, 1]) await moveViaApi(p.request, items[i].id, statusNamed(snap, "Done").id);
  await moveViaApi(p.request, items[2].id, statusNamed(snap, "Dibatalkan").id);
  return me.name;
}

async function expectStats(p: Page, want: Record<string, string>) {
  for (const [name, value] of Object.entries(want)) await expect(stat(p, name), name).toHaveText(value);
}

test("numbers match a hand-built project", async ({ a, project }) => {
  const admin = await handBuilt(a, project);
  await a.goto(url(project));
  await expect(a.getByRole("navigation", { name: "Bagian proyek" }).getByRole("link", { name: "Analitik" })).toHaveAttribute("aria-current", "page");
  await expect(a.getByRole("heading", { name: "Analitik", level: 2 })).toBeVisible();
  await expectStats(a, { Terbuka: "1", "Lewat tenggat": "1", Dibuat: "4", Selesai: "2", Dibatalkan: "1" });
  await expect(a.locator("main").getByText("90 hari terakhir, termasuk arsip", { exact: true })).toBeVisible();
  await expect(a.getByText(/^Diperbarui \d\d\.\d\d$/)).toBeVisible();

  const categories = card(a, "Task per kategori");
  await expect(categories).toContainText("Saat ini: 4 task di papan. Terbanyak: Selesai (2).");
  await categories.getByRole("button", { name: /^Lihat sebagai tabel/ }).click();
  const table = categories.getByRole("table", { name: "Task per kategori saat ini" });
  await expect(table.getByRole("row").filter({ hasText: "Selesai" })).toHaveText("Selesai2");
  await expect(table.getByRole("row").filter({ hasText: "Review" })).toHaveText("Review0");
  await expect(card(a, "Velocity siklus")).toContainText("Velocity muncul setelah siklus pertama berakhir.");

  const people = card(a, "Task terbuka per penerima tugas");
  await expect(people).toContainText(`Saat ini: 1 task terbuka. Terbanyak: ${admin} (1).`);
  await people.getByRole("button", { name: /^Lihat sebagai tabel/ }).click();
  await expect(people.getByRole("columnheader")).toHaveText(["Penerima tugas", "Terbuka", "Poin terbuka", "Selesai"]);
  const cells = (name: string) => people.getByRole("row").filter({ has: a.getByRole("rowheader", { name, exact: true }) }).getByRole("cell");
  await expect(cells(admin)).toHaveText(["1", "5", "1"]);
  await expect(cells("Tanpa penerima")).toHaveText(["0", "0", "1"]);
  const labels = card(a, "Task terbuka per label");
  await labels.getByRole("button", { name: /^Lihat sebagai tabel/ }).click();
  await expect(labels.getByRole("row").last()).toHaveText("backend1");

  // The arrows walk the weeks; the current one is read first.
  const trend = card(a, "Dibuat vs selesai");
  await chart(trend).focus();
  await expect(trend.locator("[data-chart-live]")).toHaveText(/: 4 dibuat, 2 selesai, 1 dibatalkan$/);
  await a.keyboard.press("ArrowLeft");
  await expect(trend.locator("[data-chart-live]")).toHaveText(/: 0 dibuat, 0 selesai, 0 dibatalkan$/);
  await expect(trend.locator("[data-chart-tooltip]")).toBeVisible();

  for (const theme of ["light", "dark"] as const) {
    await a.evaluate((t) => (document.documentElement.dataset.theme = t), theme);
    const r = await new AxeBuilder({ page: a }).include("main").analyze();
    expect(r.violations.map((v) => ({ id: v.id, nodes: v.nodes.map((n) => n.target) })), theme).toEqual([]);
  }
});

test("progress: project, per module and /analytics; archiving a done task does not lower it; 390px", async ({ browser, a, project }) => {
  await handBuilt(a, project); // 2 done, 1 open, 1 cancelled
  const made = await a.request.post(`/api/projects/${project.id}/modules`, { headers: H, data: { name: "Pembayaran" } });
  expect(made.status(), await made.text()).toBe(201);
  const moduleId: string = (await made.json()).id;
  const items = (await snapshot(a.request, project.id)).items;
  const byTitle = (title: string) => items.find((i) => i.title === title)!.id;
  await patch(a, byTitle("Satu"), { module_ids: [moduleId] });
  await patch(a, byTitle("Empat"), { module_ids: [moduleId] });
  const archived = await a.request.post(`/api/items/${byTitle("Satu")}/archive`, { headers: H });
  expect(archived.status(), await archived.text()).toBe(200);

  await a.goto(url(project, "?range=30"));
  const progress = card(a, "Progres");
  await expect(progress.getByRole("progressbar", { name: "Progres proyek" })).toHaveAttribute("aria-valuetext", "67% · 2 dari 3 task");
  const rows = progress.getByRole("list", { name: "Progres per modul" }).getByRole("listitem");
  await expect(rows).toHaveText(["Pembayaran50% · 1 dari 2 task", "Tanpa modul100% · 1 dari 1 task"]);

  await a.goto(`/p/${project.key}/modules`);
  await expect(a.getByRole("link", { name: /Pembayaran/ })).toContainText("50% · 1 dari 2 task");
  await a.getByRole("link", { name: /Pembayaran/ }).click();
  await expect(a.locator('[data-module-progress="Task"]')).toHaveText("50% · 1 dari 2 task");

  const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState, viewport: PHONE, isMobile: true, hasTouch: true });
  const p = await ctx.newPage();
  try {
    await p.goto("/analytics");
    const row = p.locator(`[data-project="${project.key}"]`);
    await expect(row.getByRole("progressbar")).toHaveAttribute("aria-valuetext", "67% · 2 dari 3 task");
    // Beside the name, on screen without scrolling.
    const cell = (await row.getByRole("cell").first().boundingBox())!;
    expect(cell.x + cell.width).toBeLessThanOrEqual(PHONE.width);
    await expect(p.getByRole("progressbar", { name: "Progres semua proyek" })).toBeVisible();
    await expectNoPageOverflow(p);
    await p.goto(url(project));
    await expect(card(p, "Progres")).toContainText("67% · 2 dari 3 task");
    await expectNoPageOverflow(p);
    await p.evaluate(() => (document.documentElement.dataset.theme = "dark"));
    const r = await new AxeBuilder({ page: p }).include("main").analyze();
    expect(r.violations.map((v) => ({ id: v.id, nodes: v.nodes.map((n) => n.target) }))).toEqual([]);
  } finally {
    await ctx.close();
  }
});

test("the board filter narrows the charts and Tampilan applies a saved view without leaving Analitik", async ({ a, project }) => {
  await handBuilt(a, project);
  const view = await a.request.post(`/api/projects/${project.id}/views`, {
    headers: H,
    data: { name: "Bug saja", scope: "shared", layout: "list", filter: { v: 1, filters: { assignee_ids: [], label_ids: [], type: ["bug"], priority: [], q: "" } } },
  });
  expect(view.status(), await view.text()).toBe(201);
  await a.goto(url(project, "?range=30"));
  await expectStats(a, { Dibuat: "4", Terbuka: "1" });
  await expect(a.getByRole("button", { name: "30 hari terakhir" })).toHaveAttribute("aria-pressed", "true");

  await a.getByRole("button", { name: "Tampilan: Semua task" }).click();
  await expect(a.getByRole("menuitem", { name: /Simpan tampilan/ })).toHaveCount(0);
  await a.getByRole("menuitem", { name: "Bug saja" }).click();
  await expectStats(a, { Dibuat: "2", Selesai: "1", Dibatalkan: "0" });
  expect(new URL(a.url()).pathname).toBe(url(project));
  expect(new URL(a.url()).searchParams.get("range")).toBe("30"); // the view changes the filter, not the range

  // A filter nothing matches.
  await a.getByRole("searchbox", { name: "Cari task" }).fill("tidak ada yang begini");
  await expect(a.getByText("Tidak ada task yang cocok dengan filter.")).toBeVisible();
  await a.getByRole("button", { name: "Hapus semua filter" }).click();
  await expectStats(a, { Dibuat: "4" });
});

test("a non-member sees neither the private project's tab nor its row in /analytics", async ({ browser, a }) => {
  const key = `AP${Date.now().toString(36).toUpperCase().slice(-6)}`;
  const made = await a.request.post("/api/projects", { headers: H, data: { name: `Rahasia ${key}`, key, emoji: "🔒", is_private: true } });
  expect(made.status()).toBe(201);
  const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: budi.state });
  const b = await ctx.newPage();
  try {
    await b.goto(`/p/${key}/analytics`);
    await expect(b.getByText("Proyek tidak ditemukan")).toBeVisible();
    await expect(b.getByRole("navigation", { name: "Bagian proyek" })).toHaveCount(0);
    await b.goto("/analytics");
    await expect(b.getByRole("heading", { name: "Analitik semua proyek" })).toBeVisible();
    await expect(b.locator("main table")).toBeVisible();
    await expect(b.locator(`[data-project="${key}"]`)).toHaveCount(0);
  } finally {
    await ctx.close();
  }
  await a.goto("/analytics");
  await expect(a.locator(`[data-project="${key}"]`)).toHaveCount(1);
});

test("range 'Pilih tanggal…' over 366 days shows 'Rentang maksimal 366 hari.' inline", async ({ a, project }) => {
  await a.goto(url(project));
  await expect(a.getByText("Belum ada task untuk dianalisis.")).toBeVisible();
  const open = a.getByRole("button", { name: /pilih tanggal/i });
  await open.click();
  const dialog = a.getByRole("dialog", { name: "Pilih tanggal" });
  await dialog.getByLabel("Dari").fill("2025-01-01");
  await dialog.getByLabel("Sampai").fill("2026-01-02");
  await dialog.getByRole("button", { name: "Terapkan" }).click();
  await expect(dialog.getByRole("alert")).toHaveText("Rentang maksimal 366 hari.");
  expect(a.url()).not.toContain("from=");
  await dialog.getByLabel("Sampai").fill("2026-01-01");
  await dialog.getByRole("button", { name: "Terapkan" }).click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(() => new URL(a.url()).search).toBe("?from=2025-01-01&to=2026-01-01");
  await expect(open).toBeFocused();
  await expect(open).toHaveText("1 Jan 2025 – 1 Jan 2026");
});

test("/analytics rows are links to the project's Analitik; the headers sort", async ({ a, project }) => {
  await handBuilt(a, project);
  await a.goto("/analytics");
  await expect(a.getByRole("navigation", { name: "Navigasi utama" }).getByRole("link", { name: "Analitik" })).toHaveAttribute("aria-current", "page");
  const row = a.locator(`[data-project="${project.key}"]`);
  await expect(row).toHaveText(/1142$/); // terbuka, lewat tenggat, dibuat, selesai
  const header = (name: string) => a.getByRole("columnheader", { name });
  await expect(header("Terbuka")).toHaveAttribute("aria-sort", "descending");
  await header("Proyek").getByRole("button").click();
  await expect(header("Proyek")).toHaveAttribute("aria-sort", "ascending");
  await expect(header("Terbuka")).toHaveAttribute("aria-sort", "none");
  const names = await a.locator("tbody th a > span:nth-child(2)").allInnerTexts();
  expect(names).toEqual([...names].sort((x, y) => x.localeCompare(y, "id")));
  const r = await new AxeBuilder({ page: a }).include("main").analyze();
  expect(r.violations.map((v) => ({ id: v.id, nodes: v.nodes.map((n) => n.target) }))).toEqual([]);

  await expect(row.getByRole("link")).toHaveAttribute("href", url(project));
  // It carries a range other than the default one.
  await a.getByRole("button", { name: "30 hari terakhir" }).click();
  await expect(row.getByRole("link")).toHaveAttribute("href", url(project, "?range=30"));
  // The whole row is the link, its last number too.
  await row.getByRole("cell").last().click({ force: true });
  await a.waitForURL(`**${url(project, "?range=30")}`);
  await expect(a.getByRole("button", { name: "30 hari terakhir" })).toHaveAttribute("aria-pressed", "true");
  await expectStats(a, { Dibuat: "4" });
});

test("G lalu R opens Analitik in and outside a project", async ({ a, project }) => {
  await a.goto(`/p/${project.key}`);
  await live(a);
  // The commands of a project come with its snapshot.
  await expect(a.getByRole("navigation", { name: "Bagian proyek" }).getByRole("link", { name: "Analitik" })).toBeVisible();
  await a.keyboard.press("g");
  await a.keyboard.press("r");
  await a.waitForURL(`**${url(project)}`);
  await a.goto("/inbox");
  await expect(a.getByRole("heading", { name: "Inbox" })).toBeVisible();
  await live(a);
  await a.keyboard.press("g");
  await a.keyboard.press("r");
  await a.waitForURL("**/analytics");
  await expect(a.getByRole("heading", { name: "Analitik semua proyek" })).toBeVisible();
});

test("390px: one column, 200 px charts", async ({ browser, a, project }) => {
  await handBuilt(a, project);
  const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState, viewport: PHONE, isMobile: true, hasTouch: true });
  const p = await ctx.newPage();
  try {
    await p.goto(url(project));
    await expectStats(p, { Dibuat: "4" });
    const cards = await p.locator("main section:has(> div > h3)").evaluateAll((els) => els.map((e) => e.getBoundingClientRect()).map((r) => ({ x: r.x, w: r.width })));
    expect(cards).toHaveLength(6); // Progres and the five charts
    expect(new Set(cards.map((c) => c.x)).size).toBe(1);
    expect((await p.locator("[data-chart-height]").first().boundingBox())!.height).toBe(200);
    await expectNoPageOverflow(p);
    for (const c of [p.getByRole("combobox", { name: "Rentang" }), p.getByRole("button", { name: "Per hari" }), p.getByRole("button", { name: /^Lihat sebagai tabel/ }).first(), p.getByRole("button", { name: "Muat ulang" })]) {
      expect((await c.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    }
    await p.getByRole("button", { name: "Per hari" }).tap();
    await expect(card(p, "Dibuat vs selesai")).toContainText("Geser untuk melihat seluruh rentang.");
    await p.getByRole("combobox", { name: "Rentang" }).selectOption("pick");
    await expect(p.getByRole("dialog", { name: "Pilih tanggal" })).toBeVisible();
    await p.getByRole("button", { name: "Batal" }).tap();
    await expect(p.getByRole("combobox", { name: "Rentang" })).toHaveValue("90");

    // Every project: Proyek stays while the numbers move sideways.
    await p.goto("/analytics");
    const name = p.locator(`[data-project="${project.key}"] th`);
    const before = (await name.boundingBox())!.x;
    await p.locator("main div:has(> table)").evaluate((el) => (el.scrollLeft = 150));
    expect((await name.boundingBox())!.x).toBe(before);
    await expectNoPageOverflow(p);
  } finally {
    await ctx.close();
  }
});
