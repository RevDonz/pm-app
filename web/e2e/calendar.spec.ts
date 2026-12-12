import AxeBuilder from "@axe-core/playwright";
import { expect, test as base, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { addDays, formatWeekdayDayMonth, todayWIB } from "../src/lib/wib";
import { monthGrid, monthTitle, shiftMonth } from "../src/lib/calendar";
import { ADMIN_STATE_FILE, createItem, createMember, createProject, expectNoPageOverflow, live, moveViaApi, ORIGIN, snapshot, statusNamed, type E2EUser, type StorageState, type TestProject } from "./helpers";

// Kalender (spec §5.3, plan 3a T11): the month grid, the phone agenda and the quick add per day.

const H = { Origin: ORIGIN };
const PHONE = { width: 390, height: 844 };
const MONTH = todayWIB().slice(0, 7);
/** Days of this month that are the same distance from its edges whatever today is. */
const d = (n: number) => `${MONTH}-${String(n).padStart(2, "0")}`;

let adminState: StorageState;
let budi: E2EUser;

const test = base.extend<{ project: TestProject; a: Page }>({
  project: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState });
    await provide(await createProject(ctx.request, "K"));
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

const grid = (p: Page) => p.getByRole("grid", { name: /^Kalender / });
const day = (p: Page, date: string) => grid(p).locator(`[data-cal-day="${date}"]`);
const title = (p: Page) => p.locator("[data-month-nav]").getByRole("heading", { level: 2 });
const param = (p: Page, name: string) => new URL(p.url()).searchParams.get(name);
/** The violations in `scope`. A day is a grid cell, not a control: its name ("Sel, 22 Des, 3 task") does not repeat the chips in it. */
async function axe(p: Page, scope: string): Promise<string[]> {
  const found = await new AxeBuilder({ page: p }).include(scope).analyze();
  return found.violations.flatMap((v) =>
    v.nodes.filter((n) => !(v.id === "label-content-name-mismatch" && /^<div[^>]* data-cal-day=/.test(n.html))).map((n) => `${v.id}: ${n.html.slice(0, 200)}`),
  );
}
const focusedDay = (p: Page) => p.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset.calDay ?? null);

async function seed(p: Page, project: TestProject, list: { title: string; due?: string; status?: string; patch?: Record<string, unknown> }[]) {
  const snap = await snapshot(p.request, project.id);
  const out = [];
  for (const { title, due, status, patch } of list) {
    const it = await createItem(p.request, project.id, title, statusNamed(snap, "To Do").id);
    if (due || patch) {
      const res = await p.request.patch(`/api/items/${it.id}`, { headers: H, data: { ...(due ? { due_date: due } : {}), ...patch } });
      expect(res.status(), await res.text()).toBe(200);
    }
    if (status) await moveViaApi(p.request, it.id, statusNamed(snap, status).id);
    out.push(it);
  }
  return out;
}

async function open(p: Page, project: TestProject, query = "") {
  await p.goto(`/p/${project.key}?view=calendar${query}`);
  await live(p);
  await expect(grid(p)).toBeVisible();
}

test("tasks sit on their due date; the other browser sees a new due date within 1 s", async ({ a, browser, project }) => {
  const [it] = await seed(a, project, [
    { title: "Rilis kasir", due: d(10), patch: { start_date: d(2) } },
    { title: "Tanpa tenggat" },
  ]);
  const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: budi.state, viewport: { width: 1280, height: 900 } });
  const b = await ctx.newPage();
  await open(a, project);
  await open(b, project);
  const chip = (p: Page, date: string) => day(p, date).getByRole("link", { name: /Rilis kasir/ });
  await expect(chip(a, d(10))).toBeVisible();
  // Once, on the due date: not on the start date or between.
  await expect(grid(a).getByRole("link")).toHaveCount(1);
  await expect(day(a, d(10))).toHaveAccessibleName(`${formatWeekdayDayMonth(d(10))}, 1 task`);

  // The task panel opens from the chip and gives the focus back to it, on its new day.
  await chip(a, d(10)).click();
  const panel = a.getByRole("dialog", { name: /Rilis kasir/ });
  await expect(panel).toBeVisible();
  const res = await a.request.patch(`/api/items/${it.id}`, { headers: H, data: { due_date: d(17) } });
  expect(res.status(), await res.text()).toBe(200);
  await expect(chip(b, d(17))).toBeVisible({ timeout: 1000 });
  await expect(grid(b).getByRole("link")).toHaveCount(1);
  await a.keyboard.press("Escape");
  await expect(panel).toBeHidden();
  await expect(chip(a, d(17))).toBeFocused();
  await ctx.close();
});

test("+ on a day creates a task due that day", async ({ a, project }) => {
  await seed(a, project, [{ title: "Sudah ada", due: d(15) }]);
  await open(a, project);
  const name = `Tambah task bertenggat ${formatWeekdayDayMonth(d(15))}`;
  const plus = day(a, d(15)).getByRole("button", { name });
  await day(a, d(15)).hover();
  await plus.click();
  const input = a.getByRole("combobox", { name });
  await expect(input).toBeFocused();
  await input.fill("Kirim faktur !bug");
  // Someone else adds a task to the same day: the text stays.
  await seed(a, project, [{ title: "Dari Budi", due: d(15) }]);
  await expect(day(a, d(15)).getByRole("link", { name: /Dari Budi/ })).toBeVisible();
  await expect(input).toHaveValue("Kirim faktur !bug");
  const posted = a.waitForRequest((r) => r.url().endsWith(`/projects/${project.id}/items`) && r.method() === "POST");
  await input.press("Enter");
  expect((await posted).postDataJSON()).toMatchObject({ title: "Kirim faktur", type: "bug", due_date: d(15) });
  await expect(day(a, d(15)).getByRole("link", { name: /Kirim faktur/ })).toBeVisible();
  // Ready for the next one; Esc closes it and the focus is back on "+".
  await expect(input).toHaveValue("");
  await expect(input).toBeFocused();
  await input.press("Escape");
  await expect(input).toHaveCount(0);
  await expect(plus).toBeFocused();
});

test("N opens the Kalender quick add", async ({ a, project }) => {
  await seed(a, project, [{ title: "Satu", due: d(10) }]);
  await open(a, project);
  // Also with the focus on a day: the calendar has no typing of its own.
  await day(a, d(10)).focus();
  await a.keyboard.press("n");
  const input = a.getByRole("main").getByRole("combobox", { name: "Tambah task", exact: true });
  await expect(input).toBeFocused();
  await input.fill("Tanpa tanggal");
  const posted = a.waitForRequest((r) => r.url().endsWith(`/projects/${project.id}/items`) && r.method() === "POST");
  await input.press("Enter");
  expect("due_date" in (await posted).postDataJSON()).toBe(false);
  await expect(input).toHaveValue("");
  await expect(grid(a).getByRole("link")).toHaveCount(1);
});

test("‹ › write cal= and Hari ini returns", async ({ a, project }) => {
  const next = shiftMonth(MONTH, 1);
  await seed(a, project, [{ title: "Bulan depan", due: `${next}-15` }]);
  await open(a, project, "&sort=-due&type=task");
  await expect(title(a)).toHaveText(monthTitle(MONTH));
  const bar = a.getByText("Tidak ada task bertenggat di bulan ini.");
  await expect(bar).toHaveCount(0); // not with a filter
  await a.getByRole("button", { name: "Bulan berikutnya" }).click();
  await expect.poll(() => param(a, "cal")).toBe(next);
  await expect(title(a)).toHaveText(monthTitle(next));
  await expect(day(a, `${next}-15`).getByRole("link", { name: /Bulan depan/ })).toBeVisible();
  // Two clicks in one go are two months.
  await a.getByRole("button", { name: "Bulan berikutnya" }).dblclick();
  await expect.poll(() => param(a, "cal")).toBe(shiftMonth(MONTH, 3));
  await a.getByRole("button", { name: "Bulan sebelumnya" }).click();
  await expect.poll(() => param(a, "cal")).toBe(shiftMonth(MONTH, 2));
  await a.reload();
  await expect(title(a)).toHaveText(monthTitle(shiftMonth(MONTH, 2)));
  await a.getByRole("button", { name: "Hari ini" }).click();
  await expect(title(a)).toHaveText(monthTitle(MONTH));
  expect(param(a, "cal")).toBeNull();
  // Filter and sort stay, though Kalender has no use for the sort.
  expect(param(a, "sort")).toBe("-due");
  expect(param(a, "type")).toBe("task");
  await expect(grid(a).locator('[aria-current="date"]')).toHaveAttribute("data-cal-day", todayWIB());

  await a.goto(`/p/${project.key}?view=calendar`);
  await expect(bar).toBeVisible();
  await a.goto(`/p/${project.key}?view=calendar&type=bug`);
  await expect(a.getByText("Tidak ada task yang cocok dengan filter.")).toBeVisible();
  await expect(bar).toHaveCount(0);
});

test("keyboard: the arrows walk the days into the next month, Enter lists a day, Tab reaches its controls", async ({ a, project }) => {
  const next = shiftMonth(MONTH, 1);
  const last = monthGrid(MONTH)[41];
  await seed(a, project, [1, 2, 3, 4].map((n) => ({ title: `Tugas ${n}`, due: d(10) })));
  await open(a, project);
  await day(a, d(10)).focus();
  await a.keyboard.press("Tab");
  await expect(day(a, d(10)).getByRole("button", { name: /^Tambah task bertenggat/ })).toBeFocused();
  await day(a, d(10)).focus();
  await a.keyboard.press("Enter");
  const list = a.getByRole("dialog", { name: `Task bertenggat ${formatWeekdayDayMonth(d(10))}` });
  await expect(list.getByRole("link")).toHaveCount(4);
  await expect(list.getByRole("link").first()).toBeFocused();
  await a.keyboard.press("Escape");
  expect(await focusedDay(a)).toBe(d(10));
  // Out of the grid's six weeks, with the keys pressed as fast as they go.
  await day(a, last).focus();
  await expect(title(a)).toHaveText(monthTitle(MONTH));
  for (let i = 0; i < 3; i++) await a.keyboard.press("ArrowRight");
  await expect.poll(() => focusedDay(a)).toBe(addDays(last, 3));
  await expect(title(a)).toHaveText(monthTitle(next));
  expect(param(a, "cal")).toBe(next);
  for (let i = 0; i < 3; i++) await a.keyboard.press("PageDown");
  await expect(title(a)).toHaveText(monthTitle(shiftMonth(next, 3)));
  await expect.poll(() => focusedDay(a)).toBe(`${shiftMonth(next, 3)}-${addDays(last, 3).slice(8)}`);
  // "+1 lainnya" opens the same list; a task in it opens, and the focus comes back to the day's button.
  await a.getByRole("button", { name: "Hari ini" }).click();
  const more = a.getByRole("button", { name: `+1 lainnya pada ${formatWeekdayDayMonth(d(10))}` });
  await expect(more).toHaveText("+1 lainnya");
  await more.click();
  await list.getByRole("link", { name: /Tugas 4/ }).click();
  const panel = a.getByRole("dialog", { name: /Tugas 4/ });
  await expect(panel).toBeVisible();
  await expect(list).toHaveCount(0);
  await a.keyboard.press("Escape");
  await expect(panel).toBeHidden();
  await expect(more).toBeFocused();
});

test.describe("in New York", () => {
  test.use({ timezoneId: "America/New_York" });
  test("today is the WIB date in an America/New_York browser", async ({ browser, project }) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState, viewport: { width: 1440, height: 900 }, timezoneId: "America/New_York" });
    const p = await ctx.newPage();
    await p.clock.setFixedTime("2026-12-31T18:30:00Z");
    await p.goto(`/p/${project.key}?view=calendar`);
    await expect(title(p)).toHaveText("Januari 2027");
    expect(await p.evaluate(() => new Date().getDate())).toBe(31); // the browser's own day
    const today = grid(p).locator('[aria-current="date"]');
    await expect(today).toHaveAttribute("data-cal-day", "2027-01-01");
    await expect(today.getByText("1", { exact: true })).toHaveCSS("border-radius", "999px");
    await expect(grid(p).locator("[data-cal-day]").first()).toHaveAttribute("data-cal-day", "2026-12-28");
    await ctx.close();
  });
});

test("a view saved as Kalender reopens as Kalender", async ({ a, project }) => {
  await seed(a, project, [{ title: "Bug kasir", due: d(10), patch: { type: "bug" } }]);
  await open(a, project, `&type=bug&cal=${shiftMonth(MONTH, 1)}`);
  const toolbar = a.getByRole("search", { name: "Filter task" });
  await toolbar.getByRole("button", { name: /^Tampilan: / }).click();
  await a.getByRole("menuitem", { name: "Simpan tampilan…" }).click();
  const dialog = a.getByRole("dialog", { name: "Simpan tampilan" });
  await dialog.getByLabel("Nama").fill("Bug per tanggal");
  const created = a.waitForResponse((r) => r.url().endsWith("/views") && r.request().method() === "POST");
  await dialog.getByRole("button", { name: "Simpan", exact: true }).click();
  expect((await (await created).json()).view.layout).toBe("calendar");
  await expect(dialog).toBeHidden();
  // The month is not part of the view: moving on is no change to it.
  await a.getByRole("button", { name: "Bulan berikutnya" }).click();
  await expect(title(a)).toHaveText(monthTitle(shiftMonth(MONTH, 2)));
  await expect(toolbar.getByRole("button", { name: /diubah$/ })).toHaveCount(0);

  await a.goto(`/p/${project.key}?view=board`);
  await toolbar.getByRole("button", { name: /^Tampilan: / }).click();
  await a.getByRole("group", { name: "Tampilan saya" }).getByRole("menuitem", { name: "Bug per tanggal", exact: true }).click();
  await expect.poll(() => param(a, "view")).toBe("calendar");
  expect(param(a, "cal")).toBeNull();
  await expect(title(a)).toHaveText(monthTitle(MONTH));
  await expect(day(a, d(10)).getByRole("link", { name: /Bug kasir/ })).toBeVisible();
});

test("768, 1024 and 1280 px: the month header is one line and the grid fits; axe in light and dark", async ({ a }) => {
  // A key as long as real ones ("BIL-12"), not the E2E projects' nine characters.
  const key = "B" + Math.random().toString(36).slice(2, 4).toUpperCase();
  const made = await a.request.post("/api/projects", { headers: H, data: { name: `Papan ${key}`, key, emoji: "🧪", is_private: false } });
  expect(made.status(), await made.text()).toBe(201);
  const body = await made.json();
  const project: TestProject = { id: body.id ?? body.project?.id, key, name: `Papan ${key}` };
  await seed(a, project, [
    { title: "Judul task yang panjang sekali sampai tidak muat di satu sel", due: d(10), patch: { type: "bug", priority: "urgent" } },
    ...[1, 2, 3].map((n) => ({ title: `Tugas ${n}`, due: d(10) })),
    { title: "Lewat", due: addDays(todayWIB(), -1), patch: { type: "feature" } },
    { title: "Selesai", due: d(12), status: "Done" },
    { title: "Batal", due: d(12), status: "Dibatalkan" },
  ]);
  for (const width of [768, 1024, 1280]) {
    await a.setViewportSize({ width, height: 900 });
    await open(a, project);
    const nav = (await a.locator("[data-month-nav]").boundingBox())!;
    expect(nav.height, `${width}px: month header`).toBeLessThanOrEqual(40);
    // The hint beside it never squeezes the quick add.
    expect((await a.getByRole("main").getByRole("combobox", { name: "Tambah task", exact: true }).boundingBox())!.width, `${width}px: quick add`).toBeGreaterThan(220);
    await expectNoPageOverflow(a);
    // Every week has the same height, with or without tasks.
    const heights = await grid(a).locator('[role="row"]').evaluateAll((rows) => rows.slice(1).map((r) => Math.round(r.getBoundingClientRect().height)));
    expect(Math.max(...heights) - Math.min(...heights), `${width}px: ${heights}`).toBeLessThanOrEqual(1);
    if (width === 768) {
      // Two lines there: the whole key, without an ellipsis.
      const keys = await grid(a).locator("[data-item-id] a > :first-child").evaluateAll((els) => els.map((e) => [e.textContent, e.scrollWidth - e.clientWidth]));
      expect(keys.length).toBeGreaterThan(4);
      expect(keys.filter(([, over]) => Number(over) > 0)).toEqual([]);
    }
    for (const theme of ["light", "dark"]) {
      await a.evaluate((t) => (document.documentElement.dataset.theme = t), theme);
      expect(await axe(a, 'section[aria-label="Kalender"]'), `${width}px ${theme}`).toEqual([]);
    }
  }
});

test("archived project: no +, no quick add, tasks still open", async ({ a, project }) => {
  await seed(a, project, [{ title: "Arsip kasir", due: d(10) }]);
  expect((await a.request.post(`/api/projects/${project.id}/archive`, { headers: H })).status()).toBeLessThan(300);
  await open(a, project);
  await expect(a.getByRole("button", { name: /^Tambah task/ })).toHaveCount(0);
  await expect(a.locator("[data-quick-add]")).toHaveCount(0);
  await day(a, d(10)).getByRole("link", { name: /Arsip kasir/ }).click();
  await expect(a.getByRole("dialog", { name: /Arsip kasir/ })).toBeVisible();
});

test("390px agenda with sticky day headers", async ({ browser, project }) => {
  const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState, viewport: PHONE, isMobile: true, hasTouch: true });
  const p = await ctx.newPage();
  await seed(p, project, [
    ...Array.from({ length: 8 }, (_, i) => ({ title: `Pagi ${i + 1}`, due: d(5) })),
    ...Array.from({ length: 24 }, (_, i) => ({ title: `Sore ${i + 1}`, due: d(20) })),
    { title: "Ide lama" },
  ]);
  await p.goto(`/p/${project.key}?view=calendar`);
  await live(p);
  const header = (date: string) => p.getByRole("heading", { level: 3, name: formatWeekdayDayMonth(date) });
  await expect(header(d(5))).toBeVisible();
  await expect(grid(p)).toHaveCount(0);
  await expect(p.getByRole("button", { name: /^Tambah task bertenggat/ })).toHaveCount(0);
  await expectNoPageOverflow(p);
  for (const el of [p.getByRole("link", { name: /Pagi 1\b/ }), p.getByRole("button", { name: "Bulan berikutnya" }), p.getByRole("button", { name: "Hari ini" }), p.getByRole("button", { name: "Tanpa tenggat (1)" })])
    expect(Math.round((await el.boundingBox())!.height)).toBeGreaterThanOrEqual(44);

  // The strip shows the week of today; another week is a swipe away. A day with tasks jumps to its header.
  const strip = p.getByRole("group", { name: "Pilih hari" });
  const box = (await strip.boundingBox())!;
  const today = (await strip.getByText(String(Number(todayWIB().slice(8))), { exact: true }).boundingBox())!;
  expect(today.x).toBeGreaterThanOrEqual(box.x);
  expect(today.x + today.width).toBeLessThanOrEqual(box.x + box.width);
  const pick = strip.getByRole("button", { name: `${formatWeekdayDayMonth(d(20))}, 24 task` });
  await pick.scrollIntoViewIfNeeded();
  expect((await pick.boundingBox())!.width).toBeGreaterThanOrEqual(44);
  await pick.tap();
  await expect.poll(async () => Math.round((await header(d(20)).boundingBox())!.y)).toBeLessThanOrEqual(1);
  // It sticks while its tasks scroll under it.
  await p.evaluate(() => window.scrollBy(0, 150));
  await expect.poll(async () => Math.round((await header(d(20)).boundingBox())!.y)).toBe(0);
  expect((await p.getByRole("link", { name: /Sore 1\b/ }).boundingBox())!.y).toBeLessThan(0);

  const trigger = p.getByRole("button", { name: "Tanpa tenggat (1)" });
  await trigger.click();
  const sheet = p.getByRole("dialog", { name: "Tanpa tenggat (1)" });
  await sheet.getByRole("link", { name: /Ide lama/ }).tap();
  const panel = p.getByRole("dialog", { name: /Ide lama/ });
  await expect(panel).toBeVisible();
  await expect(sheet).toHaveCount(0);
  await panel.getByRole("button", { name: "Tutup", exact: true }).first().tap();
  await expect(panel).toBeHidden();
  await expect(trigger).toBeFocused();

  await p.getByRole("button", { name: "Bulan berikutnya" }).tap();
  await expect(p.getByText("Tidak ada task bertenggat bulan ini.")).toBeVisible();
  for (const theme of ["light", "dark"]) {
    await p.evaluate((t) => (document.documentElement.dataset.theme = t), theme);
    expect(await axe(p, "main"), theme).toEqual([]);
  }
  await ctx.close();
});
