import { expect, test as base, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { ENABLED_LAYOUTS, LAYOUT_META, LAYOUTS } from "../src/lib/layouts";
import { ADMIN_STATE_FILE, createItem, createProject, expectNoPageOverflow, live, ORIGIN, snapshot, statusNamed, type StorageState, type TestProject } from "./helpers";

// Layouts (spec §5.1, plan R15): the switcher, view= in the URL, saved views keep their layout, and the
// toolbar keeps its rows. T9/T11/T13 extend this file as Tabel, Kalender and Gantt land.

let adminState: StorageState;

const test = base.extend<{ project: TestProject; a: Page }>({
  project: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState });
    const project = await createProject(ctx.request, "L");
    const snap = await snapshot(ctx.request, project.id);
    for (const [title, type] of [
      ["Bug login", "bug"],
      ["Bug ekspor", "bug"],
      ["Fitur laporan", "task"],
    ] as const) {
      const it = await createItem(ctx.request, project.id, title, statusNamed(snap, "To Do").id);
      if (type === "bug") {
        // Long overdue: matches due=overdue, and gives Gantt a bar.
        const res = await ctx.request.patch(`/api/items/${it.id}`, { headers: { Origin: ORIGIN }, data: { type: "bug", due_date: "2026-01-05" } });
        expect(res.status(), await res.text()).toBe(200);
      }
    }
    await provide(project);
    await ctx.close();
  },
  a: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState, viewport: { width: 1440, height: 900 } });
    await provide(await ctx.newPage());
    await ctx.close();
  },
});

test.beforeAll(() => {
  adminState = JSON.parse(readFileSync(ADMIN_STATE_FILE, "utf8"));
});

const toolbar = (p: Page) => p.getByRole("search", { name: "Filter task" });
const switcher = (p: Page) => toolbar(p).getByRole("navigation", { name: "Tata letak" });
const count = (p: Page) => toolbar(p).getByTestId("filter-count");
const param = (p: Page, k: string) => new URL(p.url()).searchParams.get(k);

test("the switcher keeps the filter and writes view=", async ({ a, project }) => {
  await a.goto(`/p/${project.key}?type=bug`);
  await live(a);
  await expect(count(a)).toHaveText("Menampilkan 2 dari 3 task");
  // Pre-flight 3a F-3: the page offers only the layouts built so far (R15).
  await expect(switcher(a).getByRole("link")).toHaveText(ENABLED_LAYOUTS.map((l) => LAYOUT_META[l].label));
  await expect(switcher(a).getByRole("link", { name: "Papan" })).toHaveAttribute("aria-current", "page");

  await switcher(a).getByRole("link", { name: "Daftar" }).click();
  await expect.poll(() => param(a, "view")).toBe("list");
  expect(param(a, "type")).toBe("bug");
  await expect(switcher(a).getByRole("link", { name: "Daftar" })).toHaveAttribute("aria-current", "page");
  await expect(a.getByRole("table", { name: "Daftar task" })).toBeVisible();
  await expect(count(a)).toHaveText("Menampilkan 2 dari 3 task");

  await switcher(a).getByRole("link", { name: "Papan" }).click();
  await expect.poll(() => param(a, "view")).toBe("board");
  expect(param(a, "type")).toBe("bug");
  await expect(count(a)).toHaveText("Menampilkan 2 dari 3 task");

  // A layout that is not built yet shows the default one; the URL keeps what it asked for.
  const missing = LAYOUTS.find((l) => !(ENABLED_LAYOUTS as readonly string[]).includes(l));
  if (missing) {
    await a.goto(`/p/${project.key}?view=${missing}&type=bug`);
    await expect(switcher(a).getByRole("link", { name: "Papan" })).toHaveAttribute("aria-current", "page");
    await expect(a.getByRole("region", { name: /To Do/ }).first()).toBeVisible();
    await expect(count(a)).toHaveText("Menampilkan 2 dari 3 task");
  }
});

test("a saved view keeps its layout and reopening it restores it", async ({ a, project }) => {
  await a.goto(`/p/${project.key}?view=list&type=bug`);
  await live(a);
  await expect(a.getByRole("table", { name: "Daftar task" })).toBeVisible();

  // Save it from Daftar: the view stores the layout in use.
  await toolbar(a).getByRole("button", { name: /^Tampilan: / }).click();
  await a.getByRole("menuitem", { name: "Simpan tampilan…" }).click();
  const dialog = a.getByRole("dialog", { name: "Simpan tampilan" });
  await dialog.getByLabel("Nama").fill("Bug di daftar");
  const created = a.waitForResponse((r) => r.url().endsWith("/views") && r.request().method() === "POST");
  await dialog.getByRole("button", { name: "Simpan", exact: true }).click();
  const res = await created;
  expect(res.status()).toBe(201);
  const view = (await res.json()).view as { id: string; layout: string };
  expect(view.layout).toBe("list");
  await expect(dialog).toBeHidden();

  // Another layout is a change to the view ("Diubah").
  await switcher(a).getByRole("link", { name: "Papan" }).click();
  await expect.poll(() => param(a, "view")).toBe("board");
  await expect(toolbar(a).getByRole("button", { name: "Tampilan Bug di daftar diubah" })).toBeVisible();

  // Reopening it from another page restores its layout and filter.
  await a.goto(`/p/${project.key}`);
  await toolbar(a).getByRole("button", { name: /^Tampilan: / }).click();
  await a.getByRole("group", { name: "Tampilan saya" }).getByRole("menuitem", { name: "Bug di daftar", exact: true }).click();
  await expect.poll(() => param(a, "view")).toBe("list");
  expect(param(a, "sv")).toBe(view.id);
  expect(param(a, "type")).toBe("bug");
  await expect(switcher(a).getByRole("link", { name: "Daftar" })).toHaveAttribute("aria-current", "page");
  await expect(a.getByRole("table", { name: "Daftar task" })).toBeVisible();
  await expect(toolbar(a).getByRole("button", { name: /diubah$/ })).toHaveCount(0);
});

test("768 and 1280 px: the toolbar has no extra row", async ({ a, project }) => {
  // Spec §5.1 "Toolbar per tata letak", with all five layouts in the switcher (window.__pmOfferedLayouts,
  // lib/layouts.ts; `next dev` only): never a fourth line at 768–1279, two lines at 1280. Every line of
  // controls counts, also the ones the chips wrap onto inside their own list.
  test.skip(!!process.env.E2E_PROD_BUILD, "the five-layout override exists under next dev only");
  await a.addInitScript((all) => (window.__pmOfferedLayouts = all), [...LAYOUTS]);
  const maxRows: Record<number, number> = { 768: 3, 1024: 3, 1280: 2 };
  for (const width of [768, 1024, 1280]) {
    await a.setViewportSize({ width, height: 900 });
    for (const view of ["board", "list", "spreadsheet", "gantt"]) {
      await a.goto(`/p/${project.key}?view=${view}&type=bug&due=overdue${view === "board" ? "" : "&sort=-due"}`);
      await expect(toolbar(a).getByRole("button", { name: "Hapus filter", exact: true })).toBeVisible();
      await expect(switcher(a).getByRole("link")).toHaveCount(LAYOUTS.length);
      const rows = await toolbar(a).evaluate((el) => {
        // The most controls that do not overlap vertically, one under the other: each line the chips wrap onto
        // counts, and the right-hand group centred beside two lines of chips is not a line of its own.
        const boxes = [...el.querySelectorAll<HTMLElement>("a, button, input, select, [data-testid='filter-count']")]
          .filter((c) => c.offsetParent !== null)
          .map((c) => c.getBoundingClientRect())
          .sort((x, y) => x.bottom - y.bottom);
        let rows = 0;
        let bottom = -Infinity;
        for (const r of boxes) {
          if (r.top < bottom - 1) continue;
          rows++;
          bottom = r.bottom;
        }
        return rows;
      });
      console.log(`layouts: ${width}px ${view}: ${rows} toolbar rows with five layouts`);
      expect.soft(rows, `${width}px ${view}: rows of the toolbar`).toBeLessThanOrEqual(maxRows[width]);
      // [layout controls] [count] [switcher] share one line, inside the page.
      const c = (await count(a).boundingBox())!;
      const s = (await switcher(a).boundingBox())!;
      expect(Math.abs(c.y + c.height / 2 - (s.y + s.height / 2)), `${width}px ${view}: count and switcher on one line`).toBeLessThan(8);
      expect(c.x + c.width).toBeLessThanOrEqual(s.x + 1);
      await expectNoPageOverflow(a);
      if (view !== "gantt") continue;
      // Gantt adds nothing to the toolbar: "Hari ini" and Skala share the quick add's line above the timeline (§5.1).
      const add = (await a.locator("main [data-quick-add]").boundingBox())!;
      for (const control of [a.getByRole("button", { name: "Hari ini" }), a.getByRole("radiogroup", { name: "Skala" })]) {
        const b = (await control.boundingBox())!;
        expect(Math.abs(add.y + add.height / 2 - (b.y + b.height / 2)), `${width}px: Gantt controls on the quick add's line`).toBeLessThan(8);
        expect(b.x).toBeGreaterThanOrEqual(add.x + add.width);
      }
    }
  }
});
