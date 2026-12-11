import { expect, test as base, type APIRequestContext, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import {
  ADMIN_STATE_FILE,
  createMember,
  createProject,
  live,
  moveViaApi,
  ORIGIN,
  snapshot,
  statusNamed,
  type ApiItem,
  type E2EUser,
  type StorageState,
  type TestProject,
} from "./helpers";

// Cycles and the burndown (spec §5.7, §8 "Sprint 2 minggu … burndown = hitungan manual").
let adminState: StorageState;
let member: E2EUser;

const DESKTOP = { width: 1280, height: 900 };
const PHONE = { width: 390, height: 844 };
const H = { Origin: ORIGIN };

const test = base.extend<{ project: TestProject; a: Page }>({
  project: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState });
    await provide(await createProject(ctx.request, "C"));
    await ctx.close();
  },
  a: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState, viewport: DESKTOP });
    await provide(await ctx.newPage());
    await ctx.close();
  },
});

test.beforeAll(async ({ browser }) => {
  adminState = JSON.parse(readFileSync(ADMIN_STATE_FILE, "utf8"));
  member = await createMember(browser, adminState, "Sari");
});

/** Today in WIB, "YYYY-MM-DD" (the api's and the page's "today"). */
function todayWIB(offsetDays = 0): string {
  const t = new Date(Date.now() + offsetDays * 86_400_000);
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jakarta", year: "numeric", month: "2-digit", day: "2-digit" }).format(t);
}

const WEEKDAYS = ["Min", "Sen", "Sel", "Rab", "Kam", "Jum", "Sab"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "Mei", "Jun", "Jul", "Agu", "Sep", "Okt", "Nov", "Des"];
/** The table's date label, "Sel 15 Des". */
function dayLabel(date: string): string {
  const [y, m, d] = date.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return `${WEEKDAYS[dt.getUTCDay()]} ${d} ${MONTHS[m - 1]}`;
}

async function seed(request: APIRequestContext, project: TestProject, title: string, extra: Record<string, unknown> = {}): Promise<ApiItem> {
  const snap = await snapshot(request, project.id);
  const res = await request.post(`/api/projects/${project.id}/items`, { headers: H, data: { title, status_id: statusNamed(snap, "To Do").id, ...extra } });
  expect(res.status(), await res.text()).toBe(201);
  return res.json();
}

async function newCycle(request: APIRequestContext, project: TestProject, name: string, start: string, end: string): Promise<{ id: string }> {
  const res = await request.post(`/api/projects/${project.id}/cycles`, { headers: H, data: { name, start_date: start, end_date: end } });
  expect(res.status(), await res.text()).toBe(201);
  return res.json();
}

const summary = (p: Page) => p.locator("[data-burndown-summary]");

test("a 14-day cycle: today's numbers in the chart summary and table equal the board", async ({ a, project }) => {
  const points = [3, 5, 2, 8];
  const tasks = [];
  for (const [i, pts] of points.entries()) tasks.push(await seed(a.request, project, `Sprint task ${i + 1}`, { estimate_points: pts }));
  await seed(a.request, project, "Di luar siklus", { estimate_points: 13 });

  // Buat siklus with the dialog's defaults: "Sprint 1", today, today + 13.
  await a.goto(`/p/${project.key}/cycles`);
  await live(a);
  await expect(a.getByText("Belum ada siklus. Siklus (sprint) membantu tim fokus pada pekerjaan 1–2 minggu ke depan.")).toBeVisible();
  await a.getByRole("button", { name: "Buat siklus" }).click();
  const dialog = a.getByRole("dialog", { name: "Buat siklus" });
  await expect(dialog.getByLabel("Nama")).toHaveValue("Sprint 1");
  await expect(dialog.getByLabel("Mulai")).toHaveValue(todayWIB());
  await expect(dialog.getByLabel("Selesai")).toHaveValue(todayWIB(13));
  await expect(dialog.getByText("14 hari, tanggal mulai dan selesai ikut dihitung.")).toBeVisible();
  await dialog.getByLabel(/Tujuan/).fill("Kasir bisa menerima QRIS");
  await dialog.getByRole("button", { name: "Simpan" }).click();
  await expect(dialog).toBeHidden();
  await a.getByRole("link", { name: /Sprint 1/ }).click();
  await expect(a.getByRole("heading", { level: 2, name: /Sprint 1/ })).toBeVisible();
  await expect(a.getByText("Kasir bisa menerima QRIS")).toBeVisible();
  await expect(a.getByText("Belum ada task di siklus ini.").first()).toBeVisible();

  // Tambah task: pick the four from the board.
  await a.getByRole("button", { name: "Tambah task" }).click();
  const add = a.getByRole("dialog", { name: "Tambah task ke Sprint 1" });
  for (const t of tasks) await add.getByRole("checkbox", { name: new RegExp(t.title) }).check();
  await add.getByRole("button", { name: "Tambahkan 4 task" }).click();
  await expect(add).toBeHidden();
  await expect(a.getByText("4 task ditambahkan ke Sprint 1.")).toBeVisible();

  // Finish one from the list (Done).
  const rows = a.getByRole("table", { name: "Daftar task" }).locator("tbody tr");
  await expect(rows).toHaveCount(4);
  await a.getByRole("button", { name: `Pindahkan ${tasks[1].key} ke…` }).click();
  await a.getByRole("menuitem", { name: /Done/ }).click();

  // The board's own numbers: the cycle filter in Daftar, open rows' points summed.
  const board = await a.context().newPage();
  const snap = await snapshot(a.request, project.id);
  const cycleId = new URL(a.url()).pathname.split("/").pop()!;
  await board.goto(`/p/${project.key}?view=list&cycle=${cycleId}`);
  const boardRows = board.getByRole("table", { name: "Daftar task" }).locator("tbody tr");
  await expect(boardRows).toHaveCount(4);
  await expect(boardRows.filter({ hasText: tasks[1].title })).toContainText(statusNamed(snap, "Done").name);
  let scope = 0;
  let remaining = 0;
  for (const row of await boardRows.all()) {
    const pts = Number(await row.locator('[data-meta="points"]').innerText());
    const status = (await row.locator("td").nth(2).innerText()).trim();
    scope += pts;
    if (status !== "Done") remaining += pts;
  }
  expect([scope, remaining]).toEqual([18, 13]);
  await board.close();

  // Day 1 of 14: the ideal line is still at the full scope.
  await expect(summary(a)).toHaveText(`Sisa ${remaining} dari ${scope} poin · ideal hari ini ${scope}`, { timeout: 10_000 });
  await expect(a.getByRole("button", { name: "Poin" })).toHaveAttribute("aria-pressed", "true");
  await expect(a.getByRole("group", { name: /^Grafik burndown/ })).toBeVisible();
  await expect(a.getByText("Task di Menunggu Konfirmasi dihitung belum selesai.")).toBeVisible();

  // Keyboard: focus starts on today.
  await a.getByRole("group", { name: /^Grafik burndown/ }).focus();
  await expect(a.locator("[data-chart-tooltip]")).toHaveText(`${dayLabel(todayWIB())} · sisa ${remaining} dari ${scope} poin`);
  await a.keyboard.press("ArrowRight");
  await expect(a.locator("[data-chart-tooltip]")).toHaveText(new RegExp(`^${dayLabel(todayWIB(1))} · ideal `));

  await a.getByRole("button", { name: "Lihat sebagai tabel" }).click();
  const table = a.getByRole("table", { name: "Burndown Sprint 1, dalam poin" });
  const today = table.getByRole("row", { name: new RegExp(`^${dayLabel(todayWIB())}`) });
  await expect(today.getByRole("cell")).toHaveText([String(scope), String(remaining), String(scope)]);
  await expect(table.locator("tbody tr")).toHaveCount(14);

  // Jumlah task: 3 of 4 left.
  await a.getByRole("button", { name: "Jumlah task" }).click();
  await expect(summary(a)).toHaveText("Sisa 3 dari 4 task · ideal hari ini 4");
});

test("the other browser sees a new cycle within 1 s", async ({ browser, a, project }) => {
  const bctx = await browser.newContext({ baseURL: ORIGIN, storageState: member.state, viewport: DESKTOP });
  const b = await bctx.newPage();
  try {
    await b.goto(`/p/${project.key}/cycles`);
    await live(b);
    await expect(b.getByText(/^Belum ada siklus\./)).toBeVisible();

    await a.goto(`/p/${project.key}/cycles`);
    await live(a);
    await a.getByRole("button", { name: "Buat siklus" }).click();
    const dialog = a.getByRole("dialog", { name: "Buat siklus" });
    await dialog.getByLabel("Nama").fill("Sprint Kasir");
    await dialog.getByRole("button", { name: "Simpan" }).click();
    await expect(dialog).toBeHidden();
    await expect(b.getByRole("link", { name: /Sprint Kasir/ })).toBeVisible({ timeout: 1000 });
    await expect(b.getByRole("heading", { name: "Berjalan" })).toBeVisible();
  } finally {
    await bctx.close();
  }
});

test("carry over the open tasks of an ended cycle", async ({ a, project }) => {
  const done = statusNamed(await snapshot(a.request, project.id), "Done").id;
  // Items can only join a cycle that has not ended (F31): fill it while it runs, then move its dates into the past.
  const old = await newCycle(a.request, project, "Sprint Lama", todayWIB(), todayWIB(1));
  const t1 = await seed(a.request, project, "Belum selesai satu", { cycle_id: old.id });
  await seed(a.request, project, "Belum selesai dua", { cycle_id: old.id });
  const t3 = await seed(a.request, project, "Sudah selesai", { cycle_id: old.id });
  await moveViaApi(a.request, t3.id, done);
  const res = await a.request.patch(`/api/cycles/${old.id}`, { headers: H, data: { start_date: todayWIB(-14), end_date: todayWIB(-1) } });
  expect(res.status(), await res.text()).toBe(200);
  await newCycle(a.request, project, "Sprint Baru", todayWIB(), todayWIB(13));

  await a.goto(`/p/${project.key}/cycles`);
  await live(a);
  // Berakhir is folded.
  await expect(a.getByRole("link", { name: /Sprint Baru/ })).toBeVisible();
  await expect(a.getByRole("link", { name: /Sprint Lama/ })).toBeHidden();
  await a.getByRole("button", { name: "Berakhir · 1" }).click();
  await a.getByRole("link", { name: /Sprint Lama/ }).click();

  await expect(a.getByText("Siklus ini sudah berakhir. 2 task belum selesai.")).toBeVisible();
  await expect(a.getByRole("button", { name: "Tambah task" })).toBeHidden();
  await a.getByRole("button", { name: "Pindahkan ke…" }).click();
  const dialog = a.getByRole("dialog", { name: "Pindahkan task yang belum selesai" });
  await expect(dialog.getByLabel("Siklus tujuan")).toHaveValue(/.+/);
  await expect(dialog.getByLabel("Siklus tujuan").locator("option")).toHaveText(["Sprint Baru"]);
  await dialog.getByRole("button", { name: "Pindahkan 2 task" }).click();
  await expect(dialog).toBeHidden();
  await expect(a.getByText("2 task dipindahkan ke Sprint Baru.")).toBeVisible();
  await expect(a.getByText(/Siklus ini sudah berakhir\./)).toBeHidden();
  // The finished task stays.
  await expect(a.getByRole("table", { name: "Daftar task" }).locator("tbody tr")).toHaveCount(1);

  // The panel: the moved task's select offers the open cycles; the finished one keeps its ended cycle, disabled.
  await a.goto(`/p/${project.key}?item=${t1.key}`);
  const select = a.getByRole("dialog").getByLabel("Siklus (sprint)");
  await expect(select.locator("option:checked")).toHaveText("Sprint Baru");
  await expect(select.locator("option")).toHaveText(["Tanpa siklus", "Sprint Baru"]);
  await a.goto(`/p/${project.key}?item=${t3.key}`);
  const own = a.getByRole("dialog").getByLabel("Siklus (sprint)");
  await expect(own.locator("option:checked")).toHaveText("Sprint Lama (berakhir)");
  await expect(own.locator("option", { hasText: "Sprint Lama (berakhir)" })).toBeDisabled();
});

test("390px: chart is full width and 200 px high", async ({ browser, project }) => {
  const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState, viewport: PHONE, isMobile: true, hasTouch: true });
  const p = await ctx.newPage();
  try {
    const c = await newCycle(p.request, project, "Sprint HP", todayWIB(-3), todayWIB(10));
    await seed(p.request, project, "Task di HP", { cycle_id: c.id, estimate_points: 5 });
    await p.goto(`/p/${project.key}/cycles/${c.id}`);
    await live(p);
    const chart = p.getByRole("group", { name: /^Grafik burndown/ });
    await expect(chart).toBeVisible();
    const box = (await chart.boundingBox())!;
    expect(box.height).toBe(200);
    const section = (await p.getByRole("region", { name: "Burndown" }).boundingBox())!;
    // Full width: the chart fills its card, which spans the screen less the page margins.
    expect(box.width).toBeGreaterThan(PHONE.width * 0.85);
    expect(box.width).toBeGreaterThan(section.width - 32);
    const svg = (await chart.locator("svg").boundingBox())!;
    expect(Math.round(svg.width)).toBe(Math.round(box.width));
    // Nothing scrolls sideways; a tap shows a day.
    expect(await p.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(PHONE.width);
    // A tap on the last day (the plot's right end; 68 px are kept for the line names) shows that day, not today.
    await chart.locator("svg").tap({ position: { x: box.width - 70, y: 100 } });
    await expect(p.locator("[data-chart-tooltip]")).toHaveText(new RegExp(`^${dayLabel(todayWIB(10))} · ideal 0 poin$`));
    // The tap's pointerup/pointerleave were dispatched before tap() returned: two frames later React has rendered
    // whatever they did, and the day must still be shown.
    await p.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    await expect(p.locator("[data-chart-tooltip]")).toHaveText(new RegExp(`^${dayLabel(todayWIB(10))} `));
    // The sparse x labels: 14 days on a phone never print 14 labels.
    const labels = await chart.locator("svg text").allInnerTexts();
    expect(labels.filter((t) => /^\d{1,2}( \w+)?$/.test(t)).length).toBeLessThan(14);
  } finally {
    await ctx.close();
  }
});
