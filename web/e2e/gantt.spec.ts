import AxeBuilder from "@axe-core/playwright";
import { expect, test as base, type Browser, type BrowserContextOptions, type Locator, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { barName, rangeText, workdaysAfter } from "../src/lib/gantt";
import type { Item } from "../src/lib/types";
import { addDays, formatWeekdayDayMonth, todayWIB, weekWIB } from "../src/lib/wib";
import { ADMIN_STATE_FILE, createItem, createMember, createProject, expectNoPageOverflow, live, ORIGIN, snapshot, statusNamed, type ApiItem, type E2EUser, type StorageState, type TestProject } from "./helpers";

// Gantt (spec §5.4, plan 3a T13, T14): the timeline with its bars, arrows and conflicts; dates and dependencies changed on it.

const H = { Origin: ORIGIN };
const VIEW_ONLY = "Di layar ini Gantt hanya untuk melihat. Ubah tanggal lewat panel task.";
const VIEW_ONLY_TOUCH = "Di layar sentuh, Gantt hanya untuk melihat. Ubah tanggal lewat panel task.";

let adminState: StorageState;
let budi: E2EUser;

const test = base.extend<{ project: TestProject; a: Page }>({
  project: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState });
    await provide(await createProject(ctx.request, "G"));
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

const today = todayWIB();
const day = (n: number) => addDays(today, n);
const bar = (p: Page, it: ApiItem) => p.locator(`[data-gantt-bar="${it.id}"]`);
const box = (p: Page) => p.locator("[data-gantt-scroller]");
const param = (p: Page, name: string) => new URL(p.url()).searchParams.get(name);
const unscheduled = (p: Page) => p.getByRole("button", { name: /^Belum dijadwalkan \(/ });

async function patch(p: Page, it: ApiItem, data: Record<string, unknown>) {
  const res = await p.request.patch(`/api/items/${it.id}`, { headers: H, data });
  expect(res.status(), await res.text()).toBe(200);
}
/** Tasks in To Do; `start` and `due` in days from today. */
async function seed(p: Page, project: TestProject, list: { title: string; start?: number; due?: number; parent?: number }[]) {
  const todo = statusNamed(await snapshot(p.request, project.id), "To Do").id;
  const out: ApiItem[] = [];
  for (const { title, start, due, parent } of list) {
    const it = await createItem(p.request, project.id, title, todo);
    await patch(p, it, {
      start_date: start === undefined ? null : day(start),
      due_date: due === undefined ? null : day(due),
      ...(parent === undefined ? {} : { parent_id: out[parent].id }),
    });
    out.push(it);
  }
  return out;
}
async function block(p: Page, a: ApiItem, b: ApiItem) {
  const res = await p.request.post(`/api/items/${a.id}/relations`, { headers: H, data: { kind: "blocks", item_id: b.id } });
  expect(res.status(), await res.text()).toBe(201);
}
async function open(p: Page, project: TestProject, query = "") {
  await p.goto(`/p/${project.key}?view=gantt${query}`);
  await live(p);
  await expect(p.locator("main [data-quick-add]")).toBeVisible();
}
async function asAdmin(browser: Browser, options: BrowserContextOptions) {
  const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState, ...options });
  return { ctx, page: await ctx.newPage() };
}
/** x of an element from the left edge of the visible timeline (right of the left panel). */
const fromEdge = (p: Page, selector: string) =>
  p.evaluate((s) => document.querySelector(s)!.getBoundingClientRect().left - document.querySelector("[data-gantt-corner]")!.getBoundingClientRect().right, selector);

test("bars for start+due, a milestone and a start-only task", async ({ a, project }) => {
  const [range, milestone, open1, undated, child] = await seed(a, project, [
    { title: "Ekspor PDF", start: 1, due: 8 },
    { title: "Rilis 2.0", due: 5 },
    { title: "Riset harga", start: 3 },
    { title: "Tanpa tanggal" },
    { title: "Tes ekspor", start: 6, due: 7, parent: 0 },
  ]);
  await open(a, project);
  await expect(bar(a, range)).toHaveAccessibleName(`${range.key} Ekspor PDF, ${rangeText(day(1), day(8))}, 8 hari`);
  await expect(bar(a, milestone)).toHaveAccessibleName(`${milestone.key} Rilis 2.0, tenggat ${formatWeekdayDayMonth(day(5))}`);
  await expect(bar(a, open1)).toHaveAccessibleName(barName({ key: open1.key, title: "Riset harga", start_date: day(3), due_date: null } as Item));
  await expect(bar(a, undated)).toHaveCount(0);
  for (const [it, kind] of [[range, "range"], [milestone, "milestone"], [open1, "start-only"]] as const) await expect(bar(a, it)).toHaveAttribute("data-kind", kind);
  // Minggu: 14 px a day; today's line is in the middle of its day, the bar starts with the next.
  expect((await bar(a, range).boundingBox())!.width).toBeCloseTo(8 * 14, 0);
  const line = (await a.locator("[data-gantt-today]").boundingBox())!;
  expect((await bar(a, range).boundingBox())!.x - (line.x + 1)).toBeCloseTo(7, 0);
  // The sub-task is right under its parent.
  await expect(a.getByRole("grid", { name: "Task terjadwal" }).getByRole("row")).toContainText([range.key, child.key, open1.key, milestone.key]);

  // The tooltip, then a click opens the task and Esc gives the focus back to the bar.
  await bar(a, open1).hover();
  await expect(a.getByRole("tooltip")).toContainText("Belum ada tenggat");
  await bar(a, range).click();
  await expect(a.getByRole("dialog").getByRole("heading", { name: range.key, exact: true })).toBeVisible();
  expect(param(a, "item")).toBe(range.key);
  await a.keyboard.press("Escape");
  await expect(bar(a, range)).toBeFocused();
  await expect(unscheduled(a)).toHaveText("Belum dijadwalkan (1)");
});

test("a blocked task that starts before its blocker's due shows 'Bentrok: mulai sebelum tenggat KEY'", async ({ browser, a, project }) => {
  const [first, clash, fine] = await seed(a, project, [
    { title: "Skema basis data", start: 0, due: 4 },
    { title: "Layar laporan", start: 4, due: 9 },
    { title: "Uji coba", start: 10, due: 12 },
  ]);
  await block(a, first, clash);
  await block(a, clash, fine);
  await open(a, project);
  await expect(bar(a, clash)).toContainText(`Bentrok: mulai sebelum tenggat ${first.key}`);
  await expect(bar(a, clash)).toHaveAccessibleName(`${clash.key} Layar laporan, ${rangeText(day(4), day(9))}, 6 hari, diblokir oleh ${first.key}, bentrok: mulai sebelum tenggat ${first.key}`);
  await expect(bar(a, fine)).not.toContainText("Bentrok");
  await expect(bar(a, fine)).toHaveAccessibleName(new RegExp(`diblokir oleh ${clash.key}$`));
  await expect(a.locator("path[data-arrow]")).toHaveCount(2);
  await expect(a.locator('path[data-conflict="true"]')).toHaveAttribute("data-arrow", `${first.id}>${clash.id}`);

  // Someone else moves it: the mark goes, live.
  const b = await browser.newContext({ baseURL: ORIGIN, storageState: budi.state });
  const res = await b.request.patch(`/api/items/${clash.id}`, { headers: H, data: { start_date: day(5) } });
  expect(res.status(), await res.text()).toBe(200);
  await b.close();
  await expect(bar(a, clash)).not.toContainText("Bentrok");
  await expect(a.locator('path[data-conflict="true"]')).toHaveCount(0);
  // With its blocker filtered out it still says what blocks it.
  await a.goto(`/p/${project.key}?view=gantt&q=Layar`);
  await expect(bar(a, clash)).toHaveAccessibleName(new RegExp(`diblokir oleh ${first.key}$`));
  await expect(a.locator("path[data-arrow]")).toHaveCount(0);
});

test("Skala writes gz=; Hari ini scrolls to the line", async ({ a, project }) => {
  const [old] = await seed(a, project, [
    { title: "Lama", start: -200, due: -150 },
    { title: "Sekarang", start: -2, due: 500 }, // long enough for today to fit at a quarter at Bulan too
  ]);
  await open(a, project);
  const visible = () => box(a).evaluate((el) => el.clientWidth - document.querySelector<HTMLElement>("[data-gantt-corner]")!.offsetWidth);
  const atToday = async () => Math.abs((await fromEdge(a, "[data-gantt-today]")) - (await visible()) / 4) < 4;
  await expect.poll(atToday).toBe(true);

  const scale = a.getByRole("radiogroup", { name: "Skala" });
  await expect(scale.getByRole("radio", { name: "Minggu" })).toBeChecked();
  const pick = async (label: string, gz: string) => {
    await scale.getByText(label, { exact: true }).click();
    await expect.poll(() => param(a, "gz")).toBe(gz);
    await expect(scale.getByRole("radio", { name: label })).toBeChecked();
  };
  // Today is in sight: it stays where it is through the scales.
  for (const [label, gz] of [["Hari", "day"], ["Bulan", "month"], ["Minggu", "week"]]) {
    await pick(label, gz);
    await expect.poll(atToday).toBe(true);
  }
  // Out of sight: the date in the middle stays.
  const left = () => box(a).evaluate((el) => el.scrollLeft);
  const half = (await visible()) / 2;
  await box(a).evaluate((el) => el.scrollTo({ left: 20 * 14 }));
  await pick("Hari", "day");
  const middle = (20 * 14 + half) / 14;
  await expect.poll(async () => Math.abs((await left()) - (middle * 32 - half))).toBeLessThan(2);
  await pick("Minggu", "week");
  await expect.poll(async () => Math.abs((await left()) - 20 * 14)).toBeLessThan(2);
  // A start ten days earlier, from elsewhere: the range grows to the left, the view does not move.
  const before = await fromEdge(a, "[data-gantt-today]");
  await patch(a, old, { start_date: day(-210) });
  await expect.poll(async () => Math.abs((await left()) - 30 * 14)).toBeLessThan(2);
  expect(Math.abs((await fromEdge(a, "[data-gantt-today]")) - before)).toBeLessThan(2);

  await a.getByRole("button", { name: "Hari ini" }).click();
  await expect.poll(atToday).toBe(true);
  expect(await a.locator("[data-gantt-today]").getAttribute("data-date")).toBe(today);

  await a.reload();
  await expect(scale.getByRole("radio", { name: "Minggu" })).toBeChecked();
  expect(param(a, "gz")).toBe("week");
});

test("at every scale a bar starts at its date's tick, rows follow the header and an arrow joins its bars' edges", async ({ a, project }) => {
  // A date with a tick at the scale: any day, a Monday, the first of a month.
  const monday = weekWIB().from;
  const month = `${today.slice(0, 8)}01`;
  const offset = (date: string) => Math.round((Date.parse(date) - Date.parse(today)) / 864e5);
  for (const [gz, start, px] of [["day", day(2), 32], ["week", addDays(monday, 7), 14], ["month", month, 4]] as const) {
    const [one, two] = await seed(a, project, [{ title: `Satu ${gz}`, start: offset(start), due: offset(start) + 20 }, { title: `Dua ${gz}`, start: offset(start) + 22, due: offset(start) + 40 }]);
    await block(a, one, two);
    await open(a, project, `&gz=${gz}&q=${gz}`);
    await expect(a.locator("path[data-arrow]")).toHaveCount(1);
    const m = await a.evaluate(
      ([oneId, twoId, start, today, px]) => {
        const rect = (s: string) => document.querySelector(s)!.getBoundingClientRect();
        const b1 = rect(`[data-gantt-bar="${oneId}"]`);
        const b2 = rect(`[data-gantt-bar="${twoId}"]`);
        const path = document.querySelector<SVGPathElement>("path[data-arrow]")!;
        const at = (n: number) => path.getPointAtLength(n).matrixTransform(path.getScreenCTM()!);
        const from = at(0);
        const to = at(path.getTotalLength());
        const rows = [...document.querySelectorAll("[data-gantt-row]")].map((r) => r.getBoundingClientRect());
        const day = document.querySelector(`[data-tick="${today}"]`)?.getBoundingClientRect();
        const line = rect("[data-gantt-today]");
        return {
          tick: rect(`[data-tick="${start}"]`).left - b1.left,
          from: [from.x - b1.right, from.y - (b1.top + b1.height / 2)],
          to: [to.x - b2.left, to.y - (b2.top + b2.height / 2)],
          rows: [rows[0].top - rect("[data-gantt-axis]").bottom, rows[1].top - rows[0].bottom],
          // The middle of today, also when its tick is a whole week or month (today a Monday, or the 1st).
          today: day ? line.left + line.width / 2 - (day.left + Number(px) / 2) : 0,
        };
      },
      [one.id, two.id, start, today, String(px)],
    );
    for (const [what, off] of Object.entries(m)) for (const px of [off].flat()) expect(Math.abs(px), `${gz}: ${what} ${JSON.stringify(m)}`).toBeLessThanOrEqual(1);
  }
});

test("opens at the first task of today, also up and down", async ({ a, project }) => {
  const old = Array.from({ length: 24 }, (_, i) => ({ title: `Lama ${i}`, start: -100, due: -90 }));
  const its = await seed(a, project, [...old, { title: "Berjalan", start: -2, due: 3 }]);
  await open(a, project);
  const now = its.at(-1)!;
  await expect(bar(a, now)).toBeInViewport();
  await box(a).evaluate((el) => el.scrollTo({ top: 0, left: 0 }));
  await expect(bar(a, now)).not.toBeInViewport();
  await a.getByRole("button", { name: "Hari ini" }).click();
  await expect(bar(a, now)).toBeInViewport();
});

test("390px: read-only info bar, keys-only panel, Skala select", async ({ browser, a, project }) => {
  const [it] = await seed(a, project, [{ title: "Ekspor PDF", start: 0, due: 6 }, { title: "Tanpa tanggal" }]);
  const { ctx, page } = await asAdmin(browser, { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  try {
    await open(page, project);
    await expect(page.getByText(VIEW_ONLY)).toBeVisible();
    expect((await page.locator("[data-gantt-corner]").boundingBox())!.width).toBe(120);
    const cell = page.locator(`[data-item-id="${it.id}"] [data-gantt-cell]`);
    await expect(cell.getByText(it.key, { exact: true })).toBeVisible();
    expect((await cell.getByText("Ekspor PDF").boundingBox())!.width).toBeLessThanOrEqual(1); // for screen readers only
    expect((await page.locator(`[data-item-id="${it.id}"]`).boundingBox())!.height).toBe(44);
    const select = page.getByRole("combobox", { name: "Skala" });
    expect((await select.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await expect(select.locator("option:checked")).toHaveText("Skala: Minggu");
    await select.selectOption({ label: "Skala: Hari" });
    await expect.poll(() => param(page, "gz")).toBe("day");
    await expectNoPageOverflow(page);
    for (const theme of ["light", "dark"]) {
      await page.locator("html").evaluate((el, t) => el.setAttribute("data-theme", t), theme);
      expect((await new AxeBuilder({ page }).include("main").analyze()).violations, theme).toEqual([]);
    }
    await bar(page, it).tap();
    await expect(page.getByRole("dialog").getByRole("heading", { name: it.key, exact: true })).toBeVisible();
  } finally {
    await ctx.close();
  }
});

test("touch at 1440 px (hasTouch) is read-only", async ({ browser, a, project }) => {
  const [it] = await seed(a, project, [{ title: "Ekspor PDF", start: 0, due: 6 }]);
  await open(a, project);
  await expect(bar(a, it)).toBeVisible();
  await expect(a.getByText("hanya untuk melihat")).toHaveCount(0);
  const { ctx, page } = await asAdmin(browser, { viewport: { width: 1440, height: 900 }, hasTouch: true });
  try {
    await open(page, project);
    await expect(page.getByText(VIEW_ONLY_TOUCH)).toBeVisible();
    // The wide layout all the same: titles and assignees in the panel, radios.
    expect((await page.locator("[data-gantt-corner]").boundingBox())!.width).toBe(320);
    await expect(page.getByRole("radiogroup", { name: "Skala" })).toBeVisible();
  } finally {
    await ctx.close();
  }
});

test("a view saved as Gantt reopens as Gantt", async ({ a, project }) => {
  await seed(a, project, [{ title: "Ekspor PDF", start: 0, due: 6 }]);
  await open(a, project, "&gz=month&q=Ekspor");
  const toolbar = a.getByRole("search", { name: "Filter task" });
  await toolbar.getByRole("button", { name: /^Tampilan: / }).click();
  await a.getByRole("menuitem", { name: "Simpan tampilan…" }).click();
  const dialog = a.getByRole("dialog", { name: "Simpan tampilan" });
  await dialog.getByLabel("Nama").fill("Jadwal ekspor");
  const created = a.waitForResponse((r) => r.url().endsWith("/views") && r.request().method() === "POST");
  await dialog.getByRole("button", { name: "Simpan", exact: true }).click();
  expect((await (await created).json()).view.layout).toBe("gantt");
  await a.goto(`/p/${project.key}`);
  await toolbar.getByRole("button", { name: /^Tampilan: / }).click();
  await a.getByRole("group", { name: "Tampilan saya" }).getByRole("menuitem", { name: "Jadwal ekspor", exact: true }).click();
  await expect.poll(() => param(a, "view")).toBe("gantt");
  await expect(a.getByRole("grid", { name: "Task terjadwal" })).toBeVisible();
  // The scale is not part of the view.
  await expect(a.getByRole("radio", { name: "Minggu" })).toBeChecked();
});

test("N opens the Gantt quick add; a new undated task lands in Belum dijadwalkan", async ({ a, project }) => {
  await seed(a, project, [{ title: "Ekspor PDF", start: 0, due: 6 }]);
  await open(a, project);
  await expect(unscheduled(a)).toHaveCount(0);
  await a.keyboard.press("n");
  const input = a.getByRole("combobox", { name: "Tambah task" });
  await expect(input).toBeFocused();
  await input.fill("Task baru dari Gantt");
  await input.press("Enter");
  await expect(unscheduled(a)).toHaveText("Belum dijadwalkan (1)");
  await expect(input).toBeFocused();
  await unscheduled(a).click();
  const row = a.locator("[data-gantt-unscheduled] li").filter({ hasText: "Task baru dari Gantt" });
  await expect(row.getByRole("link")).toBeVisible();
  await row.getByRole("link").click();
  await expect(a.getByRole("dialog").getByLabel("Judul")).toHaveValue("Task baru dari Gantt");
});

test("no dates yet: the empty state; archived: no quick add; one tab stop, ↑/↓ shows each bar; axe", async ({ a, project }) => {
  const [one] = await seed(a, project, [{ title: "Tanpa tanggal" }]);
  await open(a, project);
  await expect(a.getByText('Belum ada task yang punya tanggal. Isi tanggal mulai dan tenggat, atau pakai "Jadwalkan" di bawah.')).toBeVisible();
  await expect(unscheduled(a)).toHaveAttribute("aria-expanded", "true");
  const [far, near] = await seed(a, project, [{ title: "Jauh", start: -90, due: -80 }, { title: "Dekat", start: 0, due: 3 }]);
  await patch(a, one, { due_date: day(200) });
  await expect(bar(a, near)).toBeVisible();
  await a.getByRole("radio", { name: "Minggu" }).focus();
  await a.keyboard.press("Tab");
  await expect(a.getByRole("grid", { name: "Task terjadwal" }).locator("[data-gantt-bar]:focus")).toHaveCount(1);
  await a.keyboard.press("Home");
  for (const it of [far, near, one]) {
    if (it !== far) await a.keyboard.press("ArrowDown");
    await expect(bar(a, it)).toBeFocused();
    const b = (await bar(a, it).boundingBox())!;
    const corner = (await a.locator("[data-gantt-corner]").boundingBox())!;
    expect(b.x).toBeGreaterThanOrEqual(corner.x + corner.width - 1);
    expect(b.x).toBeLessThan(1440);
  }
  // One press leaves the grid again.
  await a.keyboard.press("Tab");
  expect(await a.evaluate(() => !!document.activeElement?.closest('[role="grid"]'))).toBe(false);
  for (const theme of ["light", "dark"]) {
    await a.locator("html").evaluate((el, t) => el.setAttribute("data-theme", t), theme);
    expect((await new AxeBuilder({ page: a }).include("main").analyze()).violations, theme).toEqual([]);
  }
  expect((await a.request.post(`/api/projects/${project.id}/archive`, { headers: H })).status()).toBe(200);
  try {
    await expect(a.locator("main [data-quick-add]")).toHaveCount(0);
    await expect(bar(a, near)).toBeVisible();
  } finally {
    // header.spec.ts runs later and counts the archived projects in the sidebar.
    expect((await a.request.post(`/api/projects/${project.id}/unarchive`, { headers: H })).status()).toBe(200);
  }
  await expect(a.locator("main [data-quick-add]")).toBeVisible();
});

// --- T14: changing dates and dependencies here (a wide screen with a mouse).

const liveText = (p: Page) => p.locator("[data-gantt-live]");
/** Drags with the mouse from the middle of `from` by `dx`, with steps as a hand makes them. */
async function dragBy(p: Page, from: Locator, dx: number, { release = true } = {}) {
  const b = (await from.boundingBox())!;
  const [x, y] = [b.x + b.width / 2, b.y + b.height / 2];
  await p.mouse.move(x, y);
  await p.mouse.down();
  await p.mouse.move(x + dx, y, { steps: 8 });
  if (release) await p.mouse.up();
}
const itemDates = async (p: Page, it: ApiItem) => {
  const full = (await (await p.request.get(`/api/items/${it.id}`)).json()) as { start_date?: string; due_date?: string; item?: { start_date?: string; due_date?: string } };
  const dto = full.item ?? full;
  return [dto.start_date ?? null, dto.due_date ?? null];
};

test("at Bulan (4 px a day) a click that slips a few px opens the task and writes nothing", async ({ a, project }) => {
  const [it] = await seed(a, project, [{ title: "Klik goyah", start: 0, due: 20 }]);
  await open(a, project, "&gz=month");
  const writes: string[] = [];
  a.on("request", (r) => void (r.method() === "PATCH" && writes.push(r.url())));
  await dragBy(a, bar(a, it), 6);
  await expect(a.getByRole("dialog").getByRole("heading", { name: it.key, exact: true })).toBeVisible();
  expect(writes).toEqual([]);
});

test("drag a bar body; both dates move; the other browser shows it within 1 s", async ({ browser, a, project }) => {
  const [it] = await seed(a, project, [{ title: "Ekspor PDF", start: 2, due: 6 }, { title: "Lain", start: 3, due: 5 }]);
  const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: budi.state, viewport: { width: 1440, height: 900 } });
  const b = await ctx.newPage();
  try {
    await open(b, project, "&gz=day");
    await open(a, project, "&gz=day");
    const patches: unknown[] = [];
    a.on("request", (r) => void (r.method() === "PATCH" && patches.push(r.postDataJSON())));
    await dragBy(a, bar(a, it), 3 * 32, { release: false });
    await expect(bar(a, it)).toContainText(`${rangeText(day(5), day(9))} · 5 hari`);
    expect(patches).toEqual([]);
    await a.mouse.up();
    await expect(bar(b, it)).toHaveAccessibleName(new RegExp(`, ${rangeText(day(5), day(9))}, 5 hari`), { timeout: 1000 });
    expect(patches).toEqual([{ start_date: day(5), due_date: day(9) }]);
    await expect(liveText(a)).toHaveText(`${it.key}: ${rangeText(day(5), day(9))}`);
    // The click that ends the drag opens nothing; the row moved down and is still there.
    await expect(a.getByRole("dialog")).toHaveCount(0);
    await expect(bar(a, it)).toBeInViewport();

    // Esc: nothing moves, nothing is sent.
    const before = (await bar(a, it).boundingBox())!.x;
    await dragBy(a, bar(a, it), 64, { release: false });
    await a.keyboard.press("Escape");
    expect((await bar(a, it).boundingBox())!.x).toBe(before);
    await a.mouse.up();

    // Budi changes it while it is being dragged: his dates stay.
    await dragBy(a, bar(a, it), 64, { release: false });
    const res = await b.request.patch(`/api/items/${it.id}`, { headers: H, data: { start_date: day(1), due_date: day(2) } });
    expect(res.status(), await res.text()).toBe(200);
    await expect(a.getByText(`${it.key} baru saja diubah orang lain. Perubahan jadwal Anda dibatalkan.`)).toBeVisible();
    await a.mouse.up();
    await expect(bar(a, it)).toHaveAccessibleName(new RegExp(`, ${rangeText(day(1), day(2))}, 2 hari`));
    expect(patches).toHaveLength(1);
    expect(await itemDates(a, it)).toEqual([day(1), day(2)]);
  } finally {
    await ctx.close();
  }
});

test("drag the right edge changes the due date; a bar dragged to the edge scrolls the timeline along", async ({ a, project }) => {
  const [it, open1] = await seed(a, project, [{ title: "Ekspor PDF", start: 1, due: 6 }, { title: "Riset", start: 2 }]);
  await open(a, project, "&gz=day");
  const edge = (i: ApiItem, side: "start" | "end") => bar(a, i).locator(`[data-drag="${side}"]`);
  const saved = () => a.waitForResponse((r) => r.request().method() === "PATCH" && r.status() === 200);
  let done = saved();
  await dragBy(a, edge(it, "end"), 2 * 32);
  await done;
  expect(await itemDates(a, it)).toEqual([day(1), day(8)]);
  done = saved();
  await dragBy(a, edge(it, "start"), -32);
  await done;
  expect(await itemDates(a, it)).toEqual([day(0), day(8)]);
  // Pulling the end of a start-only bar gives it a due date.
  done = saved();
  await dragBy(a, edge(open1, "end"), 2 * 32);
  await done;
  expect(await itemDates(a, open1)).toEqual([day(2), day(4)]);

  // To the right edge and hold: the timeline goes on, also past its own end (21 days after today here).
  const b = (await bar(a, it).boundingBox())!;
  const r = (await box(a).boundingBox())!;
  const left = await box(a).evaluate((el) => el.scrollLeft);
  await a.mouse.move(b.x + 40, b.y + b.height / 2);
  await a.mouse.down();
  await a.mouse.move(r.x + r.width - 6, b.y + b.height / 2, { steps: 10 });
  await expect.poll(() => box(a).evaluate((el) => el.scrollLeft), { timeout: 10_000 }).toBeGreaterThan(left + 1200);
  done = saved();
  await a.mouse.up();
  await done;
  const [start, due] = await itemDates(a, it);
  expect(start! > day(40), start!).toBe(true);
  expect((Date.parse(due!) - Date.parse(start!)) / 864e5).toBe(8);
  await expect(bar(a, it)).toBeInViewport();
});

test("[ and ] change the start date; ←/→ and Shift+←/→; the focus stays on the bar", async ({ a, project }) => {
  const [it, other] = await seed(a, project, [{ title: "Ekspor PDF", start: 2, due: 6 }, { title: "Lain", start: 4, due: 5 }]);
  await open(a, project, "&gz=day");
  await bar(a, it).focus();
  const press = async (keys: string[], to: [number, number]) => {
    const done = a.waitForResponse((r) => r.request().method() === "PATCH");
    for (const k of keys) await a.keyboard.press(k);
    expect((await done).request().postDataJSON()).toEqual({ start_date: day(to[0]), due_date: day(to[1]) });
    await expect(liveText(a)).toHaveText(`${it.key}: ${rangeText(day(to[0]), day(to[1]))}`);
    await expect(bar(a, it)).toBeFocused();
  };
  await press(["[", "["], [0, 6]);
  await press(["]"], [1, 6]);
  await press(["ArrowRight", "ArrowRight", "ArrowRight", "ArrowRight"], [5, 10]); // now below the other one
  await expect(a.getByRole("grid", { name: "Task terjadwal" }).getByRole("row")).toContainText([other.key, it.key]);
  await press(["Shift+ArrowLeft"], [5, 9]);
  // Enter opens the panel; Esc comes back to the bar, also after its row moved.
  await a.keyboard.press("Enter");
  const panel = a.getByRole("dialog");
  await expect(panel.getByRole("heading", { name: it.key, exact: true })).toBeVisible();
  await patch(a, it, { start_date: day(0), due_date: day(9) });
  await expect(bar(a, it)).toHaveAttribute("aria-label", new RegExp(`10 hari`));
  await a.keyboard.press("Escape");
  await expect(bar(a, it)).toBeFocused();
});

test("drag from A's handle to B creates 'blocks'; a cycle shows the relation_cycle message", async ({ a, project }) => {
  const [one, two] = await seed(a, project, [{ title: "Skema", start: 0, due: 3 }, { title: "Layar", start: 6, due: 9 }]);
  await open(a, project, "&gz=day");
  const link = async (from: ApiItem, to: ApiItem) => {
    await bar(a, from).hover();
    const dot = (await bar(a, from).locator('[data-drag="link"]').boundingBox())!;
    const b = (await bar(a, to).boundingBox())!;
    await a.mouse.move(dot.x + dot.width / 2, dot.y + dot.height / 2);
    await a.mouse.down();
    await a.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 8 });
    await expect(bar(a, to).locator("[data-link-over]")).toBeVisible();
    await a.mouse.up();
  };
  await link(one, two);
  await expect(liveText(a)).toHaveText(`${one.key} sekarang memblokir ${two.key}.`);
  await expect(a.locator(`path[data-arrow="${one.id}>${two.id}"]`)).toHaveCount(1);
  await expect(bar(a, two)).toHaveAccessibleName(new RegExp(`diblokir oleh ${one.key}`));
  const refused = a.waitForResponse((r) => r.url().endsWith("/relations"));
  await link(two, one);
  const { code, message } = (await (await refused).json()).error;
  expect(code).toBe("relation_cycle");
  await expect(a.locator("[data-snackbar]").getByText(message)).toBeVisible();
  await expect(a.locator("path[data-arrow]")).toHaveCount(1);
  await expect(a.getByRole("dialog")).toHaveCount(0);
});

test("Jadwalkan then Urungkan", async ({ a, project }) => {
  const [one, two] = await seed(a, project, [{ title: "Rapikan ikon" }, { title: "Tambah grafik" }]);
  await open(a, project);
  const button = (it: ApiItem, title: string) => a.getByRole("button", { name: `Jadwalkan ${it.key} ${title}` });
  await button(one, "Rapikan ikon").click();
  const due = workdaysAfter(today, 4);
  const snack = a.locator("[data-snackbar]");
  await expect(snack).toContainText(`${one.key} dijadwalkan ${rangeText(today, due)}.`);
  await expect(bar(a, one)).toBeInViewport();
  expect(await itemDates(a, one)).toEqual([today, due]);
  await expect(button(two, "Tambah grafik")).toBeFocused();
  await snack.getByRole("button", { name: "Urungkan" }).click();
  await expect(bar(a, one)).toHaveCount(0);
  await expect(button(one, "Rapikan ikon")).toBeVisible();
  expect(await itemDates(a, one)).toEqual([null, null]);

  // Someone changed the dates since: Urungkan leaves them.
  await button(one, "Rapikan ikon").click();
  await expect(snack).toContainText("dijadwalkan");
  await patch(a, one, { due_date: day(30) });
  await expect(bar(a, one)).toHaveAccessibleName(/31 hari/);
  await snack.getByRole("button", { name: "Urungkan" }).click();
  await expect(snack).toContainText(`Tanggal ${one.key} sudah diubah lagi, jadi tidak diurungkan.`);
  expect(await itemDates(a, one)).toEqual([today, day(30)]);
});
