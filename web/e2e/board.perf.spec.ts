import { readFileSync } from "node:fs";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { CAPPED_COLUMN_PAGE, OPEN_COLUMN_PAGE } from "../src/lib/board";
import { formatNumber } from "../src/lib/number";
import { ADMIN_STATE_FILE, createProject, ORIGIN, snapshot, statusNamed, type TestProject } from "./helpers";

// Board scale (Fase 1.1 Reality Checker N1; controller ruling for T34): on a
// board with 720 cards in its open columns, ticking a filter and "Hapus
// filter" stay under 100 ms as the Reality Checker measured them (ruling F35):
// no long task over 100 ms after the press, and the interaction (Event
// Timing: the press to the next frame) under 100 ms, in a production build.
// The time until the count shows the new number is logged, not gated.
//
// Production gate: `make perf-board` from the repo root (scripts/perf-board.sh:
// builds web, starts the standalone server on 8782 and an api on 8781 against
// a throwaway database, runs this file with E2E_PERF_PROD=1, cleans up). On
// the shared dev host run it inside the E2E lock, like make e2e.
//
// Under `make e2e` (next dev, React's development build) the same steps run
// with a looser gate that still catches a return to mounting every card (1.1:
// 0.5–0.6 s in production; T34 dev: ≤ 112 ms). How many cards are mounted is
// gated in both: at most a page per column.
test.describe.configure({ timeout: 600_000 });

const PROD = !!process.env.E2E_PERF_PROD;
const BUDGET_MS = PROD ? 100 : 250;
const OPEN_PER_COLUMN = 180; // Backlog, To Do, In Progress, In Review: 720 open cards
const DONE = 120;
const OPEN_COLUMNS = ["Backlog", "To Do", "In Progress", "In Review"];
const DESKTOP = { width: 1280, height: 800 };
/** A page per open column, Done's latest 50, Dibatalkan and Menunggu Konfirmasi empty. */
const MAX_MOUNTED = OPEN_COLUMN_PAGE * OPEN_COLUMNS.length + CAPPED_COLUMN_PAGE;

/** Runs `jobs` with at most `n` in flight. */
async function pool<T>(jobs: (() => Promise<T>)[], n: number): Promise<T[]> {
  const out: T[] = new Array(jobs.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: n }, async () => {
      while (next < jobs.length) {
        const i = next++;
        out[i] = await jobs[i]();
      }
    }),
  );
  return out;
}

async function post(request: APIRequestContext, url: string, data: unknown): Promise<{ id: string }> {
  const res = await request.post(url, { headers: { Origin: ORIGIN }, data });
  expect(res.status(), await res.text()).toBeLessThan(300);
  return res.json();
}

let project: TestProject;
let mine = 0;
let total = 0;

test.beforeAll(async ({ browser }) => {
  // A beforeAll hook gets the project's timeout (30 s), not describe.configure's: 960 writes on a busy shared host
  // overran it (Task 38, run 2). The hook's own budget, logged so a slow seed shows before it fails.
  test.setTimeout(300_000);
  const seedStart = Date.now();
  const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: JSON.parse(readFileSync(ADMIN_STATE_FILE, "utf8")) });
  const request = ctx.request;
  try {
    project = await createProject(request, "PF");
    const me = await (await request.get("/api/me")).json();
    const meId: string = (me.user ?? me).id;
    const snap = await snapshot(request, project.id);
    const labels = await pool(
      ["Pembayaran", "Laporan", "Gudang"].map((name, i) => () => post(request, `/api/projects/${project.id}/labels`, { name, color: ["#3b82f6", "#16a34a", "#d97706"][i] })),
      3,
    );
    const types = ["task", "bug", "feature"] as const;
    const jobs: (() => Promise<{ id: string; done: boolean }>)[] = [];
    let n = 0;
    for (const col of [...OPEN_COLUMNS, "Done"]) {
      const count = col === "Done" ? DONE : OPEN_PER_COLUMN;
      // Done does not take new tasks: they start in To Do and move there.
      const statusId = statusNamed(snap, col === "Done" ? "To Do" : col).id;
      for (let i = 0; i < count; i++) {
        const k = n++;
        if (k % 3 === 0) mine++;
        jobs.push(async () => {
          const it = await post(request, `/api/projects/${project.id}/items`, {
            title: `Tugas skala ${k} untuk modul ${k % 7 === 0 ? "pembayaran" : "laporan bulanan"}`,
            type: types[k % 3],
            status_id: statusId,
            assignee_ids: k % 3 === 0 ? [meId] : [],
            label_ids: [labels[k % 3].id],
          });
          return { id: it.id, done: col === "Done" };
        });
      }
    }
    total = n;
    const created = await pool(jobs, 8);
    const done = statusNamed(snap, "Done").id;
    await pool(
      created.filter((c) => c.done).map((c) => () => post(request, `/api/items/${c.id}/move`, { status_id: done })),
      8,
    );
    console.info(`board perf: seeded ${total} tasks in ${Date.now() - seedStart} ms`);
  } finally {
    await ctx.close();
  }
});

interface Sample {
  /** The interaction: the longest Event Timing entry of the press (pointerdown, pointerup, click), input to next frame. */
  interaction: number;
  /** The longest task between the press and 300 ms after the count changed. */
  longest: number;
  /** Press to the frame after the count shows the new number. */
  result: number;
}

/** Arms the page: the next pointerdown starts the clock; the count reaching `text` (then a frame) stops it. */
async function arm(page: Page, text: string): Promise<void> {
  await page.evaluate((want) => {
    const w = window as unknown as { __perf: { t0: number; t1: number }; __lt: { start: number; dur: number }[]; __ev: { start: number; dur: number }[] };
    w.__perf = { t0: 0, t1: 0 };
    w.__lt = [];
    w.__ev = [];
    document.addEventListener("pointerdown", (e) => (w.__perf.t0 = e.timeStamp), { capture: true, once: true });
    const el = document.querySelector('[data-testid="filter-count"]')!;
    const mo = new MutationObserver(() => {
      if (el.textContent !== want) return;
      mo.disconnect();
      // The frame that shows it: after the next animation frame's paint.
      requestAnimationFrame(() => setTimeout(() => (w.__perf.t1 = performance.now()), 0));
    });
    mo.observe(el, { childList: true, characterData: true, subtree: true });
  }, text);
}

/**
 * Waits until the page is idle (no task queued, a frame painted): the next press starts on a quiet main thread,
 * so a long task of the step before it cannot overlap the measured one. A state wait in place of a fixed pause.
 */
async function idle(page: Page): Promise<void> {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestIdleCallback(() => resolve(), { timeout: 1_000 })),
      ),
  );
}

async function sample(page: Page, text: string): Promise<Sample> {
  await expect(page.getByTestId("filter-count")).toHaveText(text);
  await expect.poll(() => page.evaluate(() => (window as unknown as { __perf: { t1: number } }).__perf.t1)).toBeGreaterThan(0);
  await page.waitForTimeout(300); // a long task right after the frame still counts
  return page.evaluate(() => {
    const w = window as unknown as { __perf: { t0: number; t1: number }; __lt: { start: number; dur: number }[]; __ev: { start: number; dur: number }[] };
    const { t0, t1 } = w.__perf;
    const longest = Math.max(0, ...w.__lt.filter((t) => t.start + t.dur >= t0).map((t) => t.dur));
    const interaction = Math.max(0, ...w.__ev.filter((e) => e.start >= t0 - 1).map((e) => e.dur));
    return { interaction: Math.round(interaction), longest: Math.round(longest), result: Math.round(t1 - t0) };
  });
}

test(`720 open cards: ticking "Saya" and "Hapus filter" stay under the budget (${PROD ? "production" : "dev"} build)`, async ({ browser }) => {
  const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: JSON.parse(readFileSync(ADMIN_STATE_FILE, "utf8")), viewport: DESKTOP });
  const page = await ctx.newPage();
  try {
    await page.addInitScript(() => {
      const w = window as unknown as { __lt: { start: number; dur: number }[]; __load: { start: number; dur: number }[]; __ev: { start: number; dur: number }[] };
      w.__lt = [];
      w.__load = [];
      w.__ev = [];
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          w.__lt.push({ start: e.startTime, dur: e.duration });
          w.__load.push({ start: e.startTime, dur: e.duration });
        }
      }).observe({ type: "longtask", buffered: true });
      // Event Timing (what INP reads): input to the next frame, per event.
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) if (["pointerdown", "pointerup", "click"].includes(e.name)) w.__ev.push({ start: e.startTime, dur: e.duration });
      }).observe({ type: "event", durationThreshold: 16, buffered: true } as PerformanceObserverInit);
    });
    const start = Date.now();
    await page.goto(`/p/${project.key}`);
    const all = `Menampilkan ${formatNumber(total)} dari ${formatNumber(total)} task`;
    const narrowed = `Menampilkan ${formatNumber(mine)} dari ${formatNumber(total)} task`;
    await expect(page.getByTestId("filter-count")).toHaveText(all, { timeout: 60_000 });
    await expect(page.getByRole("region", { name: /To Do/ }).getByRole("link").first()).toBeVisible();
    const loadMs = Date.now() - start;
    await page.waitForTimeout(1_000);
    const load = await page.evaluate(() => (window as unknown as { __load: { dur: number }[] }).__load.map((t) => Math.round(t.dur)));
    const mounted = await page.locator("[data-item-id]").count();

    const search = page.getByRole("search", { name: "Filter task" });
    const apply: Sample[] = [];
    const clear: Sample[] = [];
    for (let round = 0; round < 4; round++) {
      await search.getByRole("button", { name: "Penerima tugas" }).click();
      const saya = page.getByRole("menuitemcheckbox", { name: "Saya" });
      await expect(saya).toBeVisible();
      await idle(page);
      await arm(page, narrowed);
      await saya.click();
      apply.push(await sample(page, narrowed));
      await page.keyboard.press("Escape");
      await expect(page.getByRole("menu")).toBeHidden();
      await idle(page);

      await arm(page, all);
      await search.getByRole("button", { name: "Hapus filter", exact: true }).click();
      clear.push(await sample(page, all));
      await idle(page);
    }
    const result = { build: PROD ? "production" : "dev", openCards: OPEN_PER_COLUMN * OPEN_COLUMNS.length, total, mine, mounted, loadMs, loadLongTasks: load, apply, clear };
    console.info(`board perf: ${JSON.stringify(result)}`);
    test.info().annotations.push({ type: "board-perf", description: JSON.stringify(result) });
    expect(mounted, "a page per column, no more").toBeLessThanOrEqual(MAX_MOUNTED);
    // Every round counts, the first one too.
    for (const s of [...apply, ...clear]) {
      expect(s.interaction, JSON.stringify(result)).toBeLessThan(BUDGET_MS);
      expect(s.longest, JSON.stringify(result)).toBeLessThan(BUDGET_MS);
    }
  } finally {
    await ctx.close();
  }
});

test("768–1023 px: the open columns' auto-reveal mounts nothing by itself (no cascade)", async ({ browser }) => {
  const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: JSON.parse(readFileSync(ADMIN_STATE_FILE, "utf8")), viewport: { width: 900, height: 800 } });
  const page = await ctx.newPage();
  try {
    await page.goto(`/p/${project.key}?view=board`);
    await expect(page.getByTestId("filter-count")).toHaveText(`Menampilkan ${formatNumber(total)} dari ${formatNumber(total)} task`, { timeout: 60_000 });
    await expect(page.getByRole("region", { name: /To Do/ }).getByRole("link").first()).toBeVisible();
    await page.waitForTimeout(1_500); // any IntersectionObserver round has run
    expect(await page.locator("[data-item-id]").count()).toBeLessThanOrEqual(MAX_MOUNTED);
    // The row scrolled sideways (other columns into view) still mounts nothing more.
    await page.locator('[data-testid^="column:"]').first().locator("..").evaluate((el) => el.scrollTo({ left: el.scrollWidth }));
    await page.waitForTimeout(1_000);
    expect(await page.locator("[data-item-id]").count()).toBeLessThanOrEqual(MAX_MOUNTED);
  } finally {
    await ctx.close();
  }
});

