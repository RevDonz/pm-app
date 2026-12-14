import AxeBuilder from "@axe-core/playwright";
import { expect, test as base, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { addDays, formatWeekdayDayMonth, todayWIB } from "../src/lib/wib";
import { monthGrid, monthTitle, shiftMonth } from "../src/lib/calendar";
import { ADMIN_STATE_FILE, createItem, createMember, createProject, expectNoPageOverflow, lift, live, moveViaApi, ORIGIN, snapshot, statusNamed, type E2EUser, type StorageState, type TestProject } from "./helpers";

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
      // At most two chips a day: 5 keys, or 4 when yesterday ("Lewat") falls on d(10) or d(12).
      expect(keys.length).toBeGreaterThan(3);
      expect(keys.filter(([, over]) => Number(over) > 0)).toEqual([]);
    }
    for (const theme of ["light", "dark"]) {
      await a.evaluate((t) => (document.documentElement.dataset.theme = t), theme);
      expect(await axe(a, 'section[aria-label="Kalender"]'), `${width}px ${theme}`).toEqual([]);
    }
  }
});

test("archived project: no drag, no tray, no +, no quick add; tasks still open", async ({ a, project }) => {
  await seed(a, project, [{ title: "Arsip kasir", due: d(10) }]);
  expect((await a.request.post(`/api/projects/${project.id}/archive`, { headers: H })).status()).toBeLessThan(300);
  try {
    await open(a, project);
    await expect(a.getByRole("button", { name: /^Tambah task/ })).toHaveCount(0);
    // Nothing to move it with either.
    await expect(a.getByRole("button", { name: /^Menu / })).toHaveCount(0);
    await expect(a.locator("[data-tray], [data-tray-button]")).toHaveCount(0);
    await expect(a.getByRole("link", { name: /Arsip kasir/ })).not.toHaveAttribute("aria-roledescription");
    await expect(a.locator("[data-quick-add]")).toHaveCount(0);
    await day(a, d(10)).getByRole("link", { name: /Arsip kasir/ }).click();
    await expect(a.getByRole("dialog", { name: /Arsip kasir/ })).toBeVisible();
  } finally {
    // header.spec.ts runs later and counts the archived projects in the sidebar.
    expect((await a.request.post(`/api/projects/${project.id}/unarchive`, { headers: H })).status()).toBeLessThan(300);
  }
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

// --- T12: moving due dates

const TALL = { width: 1440, height: 1300 };
const chipOn = (p: Page, date: string, title: string) => day(p, date).getByRole("link", { name: new RegExp(title) });
const tray = (p: Page) => p.locator("[data-tray]");
const snack = (p: Page) => p.locator("[data-snackbar]");
const dates = async (p: Page, id: string) => {
  const body = await (await p.request.get(`/api/items/${id}`)).json();
  const it = body.item ?? body;
  return [it.start_date ?? null, it.due_date ?? null];
};
/** The bodies of the PATCHes the page sends from now on. */
function patches(p: Page): unknown[] {
  const out: unknown[] = [];
  p.on("request", (r) => {
    if (r.method() === "PATCH" && /\/api\/items\//.test(r.url())) out.push(r.postDataJSON());
  });
  return out;
}

test("drag a chip to another day; the other browser shows it within 1 s", async ({ a, browser, project }) => {
  await a.setViewportSize(TALL);
  const [it] = await seed(a, project, [{ title: "Rilis kasir", due: d(10) }]);
  const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: budi.state, viewport: TALL });
  const b = await ctx.newPage();
  await open(a, project);
  await open(b, project);
  const sent = patches(a);
  // The same day, outside the grid, and Esc: nothing is sent.
  await (await lift(a, chipOn(a, d(10), "Rilis"), day(a, d(10)))).drop();
  await (await lift(a, chipOn(a, d(10), "Rilis"), a.getByRole("heading", { name: monthTitle(MONTH) }))).drop();
  await lift(a, chipOn(a, d(10), "Rilis"), day(a, d(17)));
  await a.keyboard.press("Escape");
  await a.mouse.up();
  await expect(chipOn(a, d(10), "Rilis")).toBeVisible();
  expect(sent).toEqual([]);

  const { drop } = await lift(a, chipOn(a, d(10), "Rilis"), day(a, d(17)));
  await expect(a.getByRole("status").filter({ hasText: `${it.key} di ${formatWeekdayDayMonth(d(17))}.` })).toHaveCount(1);
  await drop();
  await expect(chipOn(b, d(17), "Rilis")).toBeVisible({ timeout: 1000 });
  await expect(chipOn(a, d(17), "Rilis")).toBeFocused();
  await expect(a.getByRole("status").filter({ hasText: `Tenggat ${it.key} dipindah ke ${formatWeekdayDayMonth(d(17))}.` })).toHaveCount(1);
  expect(sent).toEqual([{ due_date: d(17) }]);
  // A drag is not a click: the task panel stayed closed.
  expect(param(a, "item")).toBeNull();
  await ctx.close();
});

test("drag before the start date shifts it; snackbar Urungkan restores both", async ({ a, project }) => {
  await a.setViewportSize(TALL);
  const [it] = await seed(a, project, [{ title: "Migrasi", due: d(22), patch: { start_date: d(20) } }]);
  await open(a, project);
  const sent = patches(a);
  await (await lift(a, chipOn(a, d(22), "Migrasi"), day(a, d(18)))).drop();
  await expect(snack(a)).toContainText(`Tanggal mulai ${it.key} ikut dipindah ke ${formatWeekdayDayMonth(d(16)).split(", ")[1]} supaya durasinya tetap.`);
  expect(await dates(a, it.id)).toEqual([d(16), d(18)]);
  await snack(a).getByRole("button", { name: "Urungkan" }).click();
  await expect(chipOn(a, d(22), "Migrasi")).toBeVisible();
  await expect.poll(() => dates(a, it.id)).toEqual([d(20), d(22)]);
  expect(sent).toEqual([{ due_date: d(18), start_date: d(16) }, { due_date: d(22), start_date: d(20) }]);
});

test("drag a chip to the tray clears its due date; drag from the tray sets one", async ({ a, project }) => {
  await a.setViewportSize(TALL);
  const [one, two] = await seed(a, project, [{ title: "Satu", due: d(10), patch: { start_date: d(8) } }, { title: "Dua" }]);
  await open(a, project);
  await expect(tray(a).getByRole("heading")).toHaveText("Tanpa tenggat (1)");
  await (await lift(a, chipOn(a, d(10), "Satu"), tray(a))).drop();
  await expect(tray(a).getByRole("link", { name: /Satu/ })).toBeVisible();
  await expect(tray(a).getByRole("heading")).toHaveText("Tanpa tenggat (2)");
  await expect.poll(() => dates(a, one.id)).toEqual([d(8), null]); // the start stays
  await (await lift(a, tray(a).getByRole("link", { name: /Dua/ }), day(a, d(12)))).drop();
  await expect(chipOn(a, d(12), "Dua")).toBeFocused();
  await expect(tray(a).getByRole("heading")).toHaveText("Tanpa tenggat (1)");
  await expect.poll(() => dates(a, two.id)).toEqual([null, d(12)]);
});

test("keyboard: ⋯ Pindah ke tanggal… moves the task; Space and the arrows drag it, also to the tray", async ({ a, project }) => {
  await a.setViewportSize(TALL);
  const [it] = await seed(a, project, [{ title: "Papan ketik", due: d(10) }]);
  await open(a, project);
  await day(a, d(10)).focus();
  for (let i = 0; i < 3; i++) await a.keyboard.press("Tab"); // +, the chip, its ⋯
  await expect(a.getByRole("button", { name: `Menu ${it.key}` })).toBeFocused();
  await a.keyboard.press("Enter");
  await expect(a.getByRole("menuitem", { name: "Hapus tenggat" })).toBeVisible();
  await a.keyboard.press("ArrowDown");
  await expect(a.getByRole("menuitem", { name: "Pindah ke tanggal…" })).toBeFocused();
  await a.keyboard.press("Enter");
  const dialog = a.getByRole("dialog", { name: `Pindah ${it.key} ke tanggal` });
  await dialog.getByLabel("Tenggat").fill(d(16));
  await a.keyboard.press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect(chipOn(a, d(16), "Papan")).toBeFocused();
  await expect.poll(() => dates(a, it.id)).toEqual([null, d(16)]);

  const says = (text: string) => expect(a.getByRole("status").filter({ hasText: text })).toHaveCount(1);
  await a.keyboard.press("Space");
  await says(`${it.key} di ${formatWeekdayDayMonth(d(16))}.`);
  await a.keyboard.press("ArrowDown");
  await says(`${it.key} di ${formatWeekdayDayMonth(d(23))}.`);
  await a.keyboard.press("ArrowLeft");
  const to = addDays(d(16), 6);
  await says(`${it.key} di ${formatWeekdayDayMonth(to)}.`);
  await a.keyboard.press("Space");
  await expect(chipOn(a, to, "Papan")).toBeFocused();
  await expect.poll(() => dates(a, it.id)).toEqual([null, to]);
  // Right of Sunday is the tray.
  await a.keyboard.press("Space");
  await says(`${it.key} di ${formatWeekdayDayMonth(to)}.`);
  const said = a.getByRole("status").filter({ hasText: `${it.key} di ` });
  for (let i = 0; i < 7; i++) {
    const before = await said.innerText();
    if (before.includes("di baki Tanpa tenggat.")) break;
    await a.keyboard.press("ArrowRight");
    await expect(said).not.toHaveText(before); // the move is announced before the next press
  }
  await says(`${it.key} di baki Tanpa tenggat.`);
  await a.keyboard.press("Space");
  await expect(tray(a).getByRole("link", { name: /Papan ketik/ })).toBeVisible();
  await expect.poll(() => dates(a, it.id)).toEqual([null, null]);
  // And from the tray's own menu back to a day.
  await tray(a).getByRole("button", { name: `Menu ${it.key}` }).press("Enter");
  await a.getByRole("menuitem", { name: "Atur tenggat…" }).press("Enter");
  await a.getByRole("dialog", { name: `Atur tenggat ${it.key}` }).getByLabel("Tenggat").fill(d(5));
  await a.keyboard.press("Enter");
  await expect(chipOn(a, d(5), "Papan")).toBeFocused();
});

test("1024px: the tray is a non-modal side panel and its rows drag onto the grid", async ({ a, project }) => {
  await a.setViewportSize({ width: 1024, height: 1300 });
  const [one, two] = await seed(a, project, [{ title: "Tanpa tanggal" }, { title: "Bertanggal", due: d(10) }]);
  await open(a, project);
  const trigger = a.getByRole("button", { name: /^Tanpa tenggat/ });
  await expect(trigger).toHaveText("Tanpa tenggat (1)");
  await expect(tray(a)).toHaveCount(0);
  // Closed: the button itself takes a chip.
  await (await lift(a, chipOn(a, d(10), "Bertanggal"), trigger)).drop();
  await expect(trigger).toHaveText("Tanpa tenggat (2)");
  await expect.poll(() => dates(a, two.id)).toEqual([null, null]);

  await trigger.click();
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  const box = (await tray(a).boundingBox())!;
  const g = (await grid(a).boundingBox())!;
  expect(Math.round(box.width)).toBe(280);
  expect(g.x + g.width, "beside the grid, not over it").toBeLessThanOrEqual(box.x);
  await expectNoPageOverflow(a);
  await (await lift(a, tray(a).getByRole("link", { name: /Tanpa tanggal/ }), day(a, d(17)))).drop();
  await expect(chipOn(a, d(17), "Tanpa tanggal")).toBeVisible();
  await expect.poll(() => dates(a, one.id)).toEqual([null, d(17)]);
  // Not a modal: the grid stays in use, and Esc in the panel closes it.
  await day(a, d(3)).focus();
  expect(await focusedDay(a)).toBe(d(3));
  await tray(a).getByRole("textbox", { name: "Cari task tanpa tenggat" }).press("Escape");
  await expect(tray(a)).toHaveCount(0);
  await expect(trigger).toBeFocused();

  // A task without a due date is announced while the tray is closed.
  const input = a.getByRole("main").getByRole("combobox", { name: "Tambah task", exact: true });
  await input.fill("Baru saja");
  await input.press("Enter");
  await expect(a.getByText("Baru saja masuk ke Tanpa tenggat.")).toBeVisible();
  await expect(trigger).toHaveText("Tanpa tenggat (2)");
});

test("768px with the tray open: days still take a drop; nothing overflows; axe", async ({ a, project }) => {
  await a.setViewportSize({ width: 768, height: 1300 });
  await seed(a, project, [{ title: "Sempit" }, { title: "Ada", due: d(10) }]);
  await open(a, project);
  // The two-line chip is a handle, and its ⋯ is at least 24 px.
  const menu = day(a, d(10)).getByRole("button", { name: /^Menu / });
  await chipOn(a, d(10), "Ada").hover();
  await expect(menu).toHaveCSS("opacity", "1");
  const m = (await menu.boundingBox())!;
  expect(Math.min(m.width, m.height)).toBeGreaterThanOrEqual(24);
  await (await lift(a, chipOn(a, d(10), "Ada"), day(a, d(11)))).drop();
  await expect(chipOn(a, d(11), "Ada")).toBeVisible();

  await a.getByRole("button", { name: /^Tanpa tenggat/ }).click();
  await expectNoPageOverflow(a);
  expect((await day(a, d(17)).boundingBox())!.width).toBeGreaterThanOrEqual(24);
  await (await lift(a, tray(a).getByRole("link", { name: /Sempit/ }), day(a, d(17)))).drop();
  await expect(day(a, d(17))).toHaveAccessibleName(`${formatWeekdayDayMonth(d(17))}, 1 task`);
  for (const theme of ["light", "dark"]) {
    await a.evaluate((t) => (document.documentElement.dataset.theme = t), theme);
    expect(await axe(a, 'section[aria-label="Kalender"]'), theme).toEqual([]);
  }
});

test("dropping on a trailing day of the next month sets that date and keeps cal=", async ({ a, project }) => {
  await a.setViewportSize(TALL);
  const next = shiftMonth(MONTH, 1);
  // A month whose grid always ends in the next one, written in the URL.
  const last = monthGrid(next)[41];
  const [it] = await seed(a, project, [{ title: "Ke bulan depan", due: `${next}-20` }]);
  await open(a, project, `&cal=${next}`);
  await (await lift(a, chipOn(a, `${next}-20`, "Ke bulan depan"), day(a, last))).drop();
  await expect(chipOn(a, last, "Ke bulan depan")).toBeVisible();
  await expect.poll(() => dates(a, it.id)).toEqual([null, last]);
  expect(last.slice(0, 7)).not.toBe(next);
  expect(param(a, "cal")).toBe(next);
  await expect(title(a)).toHaveText(monthTitle(next));
});

test("a chip drags out of the day's popover; a task deleted under the pointer ends the drag", async ({ a, project }) => {
  await a.setViewportSize(TALL);
  const items = await seed(a, project, [1, 2, 3, 4].map((n) => ({ title: `Tugas ${n}`, due: d(10) })));
  await open(a, project);
  await a.getByRole("button", { name: /^\+1 lainnya pada/ }).click();
  const list = a.getByRole("dialog", { name: /^Task bertenggat/ });
  await (await lift(a, list.getByRole("link", { name: /Tugas 4/ }), day(a, d(17)))).drop();
  await expect(list).toHaveCount(0);
  await expect(chipOn(a, d(17), "Tugas 4")).toBeFocused();

  const sent = patches(a);
  const { drop } = await lift(a, chipOn(a, d(17), "Tugas 4"), day(a, d(24)));
  expect((await a.request.delete(`/api/items/${items[3].id}`, { headers: H })).status()).toBeLessThan(300);
  await expect(snack(a)).toContainText(`Pemindahan ${items[3].key} dibatalkan karena task ini baru saja berubah.`);
  await expect(a.locator(".cursor-grabbing.ring-accent")).toHaveCount(0);
  await drop();
  await a.waitForTimeout(200);
  expect(sent).toEqual([]);
});

test("touch at 1024 px: a tap lists the day with 44 px menus, a long press drags", async ({ browser, project }) => {
  const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState, viewport: { width: 1024, height: 1300 }, hasTouch: true, isMobile: true });
  const p = await ctx.newPage();
  const [it] = await seed(p, project, [{ title: "Sentuh", due: d(10) }]);
  await open(p, project);
  const box = (await day(p, d(10)).boundingBox())!;
  await p.touchscreen.tap(box.x + box.width / 2, box.y + box.height - 12);
  const list = p.getByRole("dialog", { name: /^Task bertenggat/ });
  const menu = list.getByRole("button", { name: `Menu ${it.key}` });
  const m = (await menu.boundingBox())!;
  expect(Math.min(m.width, m.height)).toBeGreaterThanOrEqual(44);
  await p.keyboard.press("Escape");
  await expect(list).toHaveCount(0);

  const cdp = await ctx.newCDPSession(p);
  const at = async (l: ReturnType<typeof day>) => {
    const b = (await l.boundingBox())!;
    return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
  };
  const from = await at(chipOn(p, d(10), "Sentuh"));
  const to = await at(day(p, d(17)));
  const touch = (type: "touchStart" | "touchMove" | "touchEnd", point?: { x: number; y: number }) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: point ? [point] : [] });
  await touch("touchStart", from);
  await expect(p.locator(".cursor-grabbing.ring-accent")).toBeVisible(); // the long press lifted the chip
  for (let i = 1; i <= 8; i++) await touch("touchMove", { x: from.x + ((to.x - from.x) * i) / 8, y: from.y + ((to.y - from.y) * i) / 8 });
  await touch("touchEnd");
  await expect(chipOn(p, d(17), "Sentuh")).toBeVisible();
  await expect.poll(() => dates(p, it.id)).toEqual([null, d(17)]);
  await ctx.close();
});
