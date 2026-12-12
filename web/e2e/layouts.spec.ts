import { expect, test as base, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { ADMIN_STATE_FILE, createItem, createProject, live, ORIGIN, snapshot, statusNamed, type StorageState, type TestProject } from "./helpers";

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
        const res = await ctx.request.patch(`/api/items/${it.id}`, { headers: { Origin: ORIGIN }, data: { type: "bug" } });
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
  await expect(switcher(a).getByRole("link")).toHaveText(["Papan", "Daftar"]);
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
  await a.goto(`/p/${project.key}?view=gantt&type=bug`);
  await expect(switcher(a).getByRole("link", { name: "Papan" })).toHaveAttribute("aria-current", "page");
  await expect(a.getByRole("region", { name: /To Do/ }).first()).toBeVisible();
  await expect(count(a)).toHaveText("Menampilkan 2 dari 3 task");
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
  // Spec §5.1 "Toolbar per tata letak": Fase 2's rows stay — at most 2 lines at 1280 and 3 at 768 (where the
  // sidebar leaves ~490 px) — and [layout controls] [count] [switcher] share one line at the right edge.
  // A filter that shows chips at both widths (Tenggat is never inline), in Papan and in Daftar (its sort).
  const maxRows: Record<number, number> = { 768: 3, 1280: 2 };
  for (const width of [768, 1280]) {
    await a.setViewportSize({ width, height: 900 });
    for (const view of ["board", "list"]) {
      await a.goto(`/p/${project.key}?view=${view}&type=bug&due=overdue`);
      await expect(toolbar(a).getByRole("button", { name: "Hapus filter", exact: true })).toBeVisible();
      await expect(switcher(a)).toBeVisible();
      // Lines of the toolbar's wrapping row: its top-level items, grouped where they overlap vertically
      // (the chip list may wrap inside its own item; that is still one toolbar line).
      const rows = await toolbar(a).evaluate((el) => {
        const row = el.firstElementChild as HTMLElement;
        const boxes = [...row.children]
          .map((c) => c.getBoundingClientRect())
          .filter((r) => r.height > 0)
          .sort((x, y) => x.top - y.top);
        let lines = 0;
        let bottom = -Infinity;
        for (const r of boxes) {
          if (r.top >= bottom - 2) {
            lines++;
            bottom = r.bottom;
          } else bottom = Math.max(bottom, r.bottom);
        }
        return lines;
      });
      expect(rows, `${width}px ${view}: rows of the toolbar`).toBeLessThanOrEqual(maxRows[width]);
      const c = (await count(a).boundingBox())!;
      const s = (await switcher(a).boundingBox())!;
      expect(Math.abs(c.y + c.height / 2 - (s.y + s.height / 2)), `${width}px ${view}: count and switcher on one line`).toBeLessThan(8);
      expect(c.x + c.width).toBeLessThanOrEqual(s.x + 1);
    }
  }
});
