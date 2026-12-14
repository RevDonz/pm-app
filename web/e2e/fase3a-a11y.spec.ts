import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { addDays, todayWIB } from "../src/lib/wib";
import { ADMIN_STATE_FILE, createItem, createProject, live, moveViaApi, ORIGIN, snapshot, statusNamed, type TestProject } from "./helpers";

// axe (WCAG 2.1 AA) on every Fase 3a screen at desktop and phone width (plan 3a T17): the Tabel grid, the
// Kalender grid and its phone agenda, the Gantt bars and both Analitik pages. The layouts' own specs cover
// their editors, popovers and the dark theme.

const H = { Origin: ORIGIN };
const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"];

let project: TestProject;

test.beforeAll(async ({ browser }) => {
  const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: JSON.parse(readFileSync(ADMIN_STATE_FILE, "utf8")) });
  try {
    project = await createProject(ctx.request, "X");
    const snap = await snapshot(ctx.request, project.id);
    const today = todayWIB();
    // Open, late, finished, cancelled and undated: each colour, mark and empty cell is on screen.
    for (const [title, status, data] of [
      ["Berjadwal", "To Do", { start_date: today, due_date: addDays(today, 4), priority: "urgent" }],
      ["Terlambat", "In Progress", { due_date: addDays(today, -2), type: "bug" }],
      ["Selesai", "Done", { start_date: addDays(today, -3), due_date: today }],
      ["Batal", "Dibatalkan", { start_date: today, due_date: addDays(today, 2) }],
      ["Tanpa tanggal", "Backlog", {}],
    ] as const) {
      const it = await createItem(ctx.request, project.id, title, statusNamed(snap, "To Do").id);
      if (Object.keys(data).length) expect((await ctx.request.patch(`/api/items/${it.id}`, { headers: H, data })).status()).toBe(200);
      if (status !== "To Do") await moveViaApi(ctx.request, it.id, statusNamed(snap, status).id);
    }
  } finally {
    await ctx.close();
  }
});

async function violations(page: Page): Promise<string[]> {
  const found = await new AxeBuilder({ page }).withTags(TAGS).include("main").analyze();
  return found.violations.flatMap((v) =>
    v.nodes
      // A day of the month is named by its date, not by the chips inside it (calendar.spec.ts).
      .filter((n) => !(v.id === "label-content-name-mismatch" && /^<div[^>]* data-cal-day=/.test(n.html)))
      .map((n) => `${v.id}: ${n.html.slice(0, 200)}`),
  );
}

for (const [width, height] of [
  [1440, 900],
  [390, 844],
] as const) {
  const phone = width < 768;

  test(`axe at ${width} px: Tabel, Kalender, Gantt and both Analitik pages`, async ({ browser }) => {
    const ctx = await browser.newContext({
      baseURL: ORIGIN,
      storageState: JSON.parse(readFileSync(ADMIN_STATE_FILE, "utf8")),
      viewport: { width, height },
      isMobile: phone,
      hasTouch: phone,
    });
    const page = await ctx.newPage();
    try {
      const screens = [
        { name: "Tabel", url: `/p/${project.key}?view=spreadsheet`, ready: page.getByRole("grid", { name: "Tabel task" }).getByRole("row").filter({ hasText: "Berjadwal" }) },
        {
          name: phone ? "Kalender (agenda)" : "Kalender",
          url: `/p/${project.key}?view=calendar`,
          ready: page.getByRole("link", { name: /Berjadwal/ }).first(),
        },
        { name: "Gantt", url: `/p/${project.key}?view=gantt`, ready: page.locator("[data-gantt-bar]").first() },
        { name: "Analitik", url: `/p/${project.key}/analytics`, ready: page.getByRole("region", { name: "Dibuat vs selesai" }) },
        { name: "Analitik semua proyek", url: "/analytics", ready: page.locator(`[data-project="${project.key}"]`) },
      ];
      for (const s of screens) {
        await page.goto(s.url);
        await live(page);
        await expect(s.ready, s.name).toBeVisible();
        expect.soft(await violations(page), `${s.name} at ${width} px`).toEqual([]);
      }
    } finally {
      await ctx.close();
    }
  });
}
