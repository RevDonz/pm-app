import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { monthTitle, shiftMonth } from "../src/lib/calendar";
import { todayWIB } from "../src/lib/wib";
import { ADMIN_STATE_FILE, ORIGIN, snapshot } from "./helpers";

// Layout performance gates (plan 3a T16, spec §8, rulings R22 and R23) on the fase3-board seed: project LPB with
// 1 200 open tasks and 300 "memblokir" relations.
//
// Production gate: `make perf-board LAYOUT=spreadsheet|calendar|gantt|analytics` (scripts/perf-board.sh). Under
// `make e2e` (next dev, React's development build) the same steps run and only the structure is gated (rows,
// arrows): times of a development build on a shared host are logged, not judged (amends R23's × 3). On the shared dev host run it inside the E2E lock, like make e2e.
//
// The pages' own User Timing marks are the clocks: `pm:snapshot` (ProjectSync applied a snapshot),
// `pm:layout-ready:{layout}` (the layout committed its rows) and the `pm:gantt-arrows` measures. The other
// clocks start at the input event and stop when a MutationObserver sees the result. Every sample is gated.
test.describe.configure({ timeout: 300_000 });
// No trace: its screencast and DOM snapshots run in the page being timed. A failure keeps a screenshot, and every
// sample is in the log.
test.use({ trace: "off", screenshot: "only-on-failure" });

const PROD = !!process.env.E2E_PERF_PROD;
const ONLY = process.env.E2E_PERF_LAYOUT;
const LONG_TASK = 50;
const PREFIX = "LP";
const KEY = `${PREFIX}B`;
const DESKTOP = { width: 1440, height: 900 };
/** All six weeks of the month grid on screen, for the drag. */
const TALL = { width: 1440, height: 1300 };

// Under make e2e the seed stays in the shared pm_e2e: a public project the admin is a member of, with tasks
// assigned to them. No spec counts the admin's own tasks across projects.
const DB = PROD ? "pm_perf_board" : "pm_e2e";
const ROOT = path.resolve(__dirname, "../..");

test.beforeAll(async () => {
  test.setTimeout(240_000);
  try {
    execFileSync("go", ["run", "./cmd/seedsearch", "-preset", "fase3-board", "-project-key", PREFIX], {
      cwd: path.join(ROOT, "api"),
      env: { ...process.env, DATABASE_URL: `postgres://pm:pm@localhost:55432/${DB}?sslmode=disable` },
      stdio: "pipe",
      timeout: 150_000,
    });
  } catch (err) {
    const out = String((err as { stderr?: Buffer }).stderr ?? err);
    if (!out.includes("already exists")) throw err;
  }
  execFileSync("docker", ["compose", "-f", "compose.dev.yml", "exec", "-T", "postgres", "psql", "-U", "pm", "-d", DB, "-qc", "ANALYZE"], {
    cwd: ROOT,
    stdio: "pipe",
    timeout: 60_000,
  });
});

interface Perf {
  long: { start: number; dur: number }[];
  arrows: number[];
  /** Rows of the layout in the DOM at the moment it said it was ready. */
  rowsAtReady: number;
  t0: number;
  t1: number;
}
declare global {
  interface Window {
    __lp: Perf;
  }
}

const ROW = {
  spreadsheet: '[role="grid"] [data-item-id]',
  calendar: "[data-cal-day] [data-item-id]",
  gantt: "[data-gantt-row]",
} as const;
type Layout = keyof typeof ROW;

/** A signed-in page that records long tasks, arrow measures and what was on screen at pm:layout-ready. */
async function openPage(page: Page): Promise<void> {
  await page.addInitScript((rows) => {
    window.__lp = { long: [], arrows: [], rowsAtReady: 0, t0: 0, t1: 0 };
    new PerformanceObserver((l) => {
      for (const e of l.getEntries()) window.__lp.long.push({ start: e.startTime, dur: e.duration });
    }).observe({ type: "longtask", buffered: true });
    new PerformanceObserver((l) => {
      for (const e of l.getEntries()) if (e.name === "pm:gantt-arrows") window.__lp.arrows.push(e.duration);
    }).observe({ type: "measure", buffered: true });
    const mark = performance.mark.bind(performance);
    performance.mark = (name: string, options?: PerformanceMarkOptions) => {
      const layout = name.startsWith("pm:layout-ready:") ? name.slice("pm:layout-ready:".length) : "";
      if (layout) window.__lp.rowsAtReady = document.querySelectorAll((rows as Record<string, string>)[layout]).length;
      return mark(name, options);
    };
  }, ROW);
}

/** No task queued and a frame painted: a measured step starts on a quiet main thread. */
const idle = (page: Page) =>
  page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestIdleCallback(() => resolve(), { timeout: 1_000 }))));

const longest = (page: Page, since: number) =>
  page.evaluate((t) => Math.round(Math.max(0, ...window.__lp.long.filter((e) => e.start + e.dur > t).map((e) => e.dur))), since);
const now = (page: Page) => page.evaluate(() => performance.now());

/** Opens the layout from nothing and returns pm:snapshot → pm:layout-ready. */
async function load(page: Page, layout: Layout): Promise<{ ready: number; rows: number }> {
  await page.goto(`/p/${KEY}?view=${layout}`);
  await expect
    .poll(() => page.evaluate((l) => performance.getEntriesByName(`pm:layout-ready:${l}`).length, layout), { timeout: 60_000 })
    .toBeGreaterThan(0);
  const out = await page.evaluate((l) => {
    const at = performance.getEntriesByName(`pm:layout-ready:${l}`)[0].startTime;
    const snapshot = performance.getEntriesByName("pm:snapshot").at(-1)!.startTime;
    return { ready: Math.round(at - snapshot), rows: window.__lp.rowsAtReady };
  }, layout);
  await idle(page);
  // A second snapshot (a resync) after the mark would make this negative, and pass any budget.
  expect(out.ready, "pm:snapshot came before pm:layout-ready").toBeGreaterThanOrEqual(0);
  return out;
}

/**
 * The next `type` event starts the clock; the first DOM change after which `selector` matches (with `text` in it,
 * when given) stops it.
 */
async function arm(page: Page, type: "click" | "keydown" | "mouseup", selector: string, text?: string): Promise<void> {
  await page.evaluate(
    ([type, selector, text]) => {
      const p = window.__lp;
      p.t0 = p.t1 = 0;
      const done = () => {
        const found = [...document.querySelectorAll(selector as string)];
        return text ? found.some((el) => el.textContent?.includes(text)) : found.length > 0;
      };
      window.addEventListener(type as string, (e) => (p.t0 = e.timeStamp), { capture: true, once: true });
      const mo = new MutationObserver(() => {
        if (!p.t0 || !done()) return;
        p.t1 = performance.now();
        mo.disconnect();
      });
      mo.observe(document.body, { childList: true, characterData: true, attributes: true, subtree: true });
    },
    [type, selector, text ?? ""],
  );
}

async function elapsed(page: Page): Promise<number> {
  await expect.poll(() => page.evaluate(() => window.__lp.t1), { timeout: 15_000 }).toBeGreaterThan(0);
  return page.evaluate(() => Math.round(window.__lp.t1 - window.__lp.t0));
}

function log(name: string, result: object): void {
  const line = JSON.stringify({ build: PROD ? "production" : "dev", ...result });
  console.info(`layout perf ${name}: ${line}`);
  test.info().annotations.push({ type: "layout-perf", description: `${name} ${line}` });
}

/** Every sample within its budget; a development build only logs them. */
function gate(what: string, samples: number[], budget: number): void {
  expect(samples.length, what).toBeGreaterThan(0);
  if (!PROD) return;
  expect.soft(Math.max(...samples), `${what}: ${samples.join(", ")} ms, budget ${budget} ms`).toBeLessThanOrEqual(budget);
}

test.describe("layout gates", () => {
  test.use({ storageState: ADMIN_STATE_FILE, viewport: DESKTOP });

  test("Tabel, 1 200 rows: ready, 5 s of scrolling, at most 60 rows, a title edit", async ({ page }) => {
    test.skip(!!ONLY && ONLY !== "spreadsheet", "another layout's run");
    await openPage(page);
    const loads = [];
    for (let i = 0; i < 3; i++) loads.push(await load(page, "spreadsheet"));
    const grid = page.getByRole("grid", { name: "Tabel task" });
    await expect(grid).toHaveAttribute("aria-rowcount", /^(1[2-9]\d\d)$/);
    const dom = await grid.evaluate((g) => ({ nodes: g.getElementsByTagName("*").length, icons: g.querySelectorAll("svg, svg *").length }));

    const start = await now(page);
    // Top to bottom over 5 s, one step per frame; every frame counts the rows that are mounted.
    const scroll = await page.locator("[data-sheet-scroller]").evaluate(
      (box) =>
        new Promise<{ frames: number; maxRows: number; travelled: number }>((resolve) => {
          const end = box.scrollHeight - box.clientHeight;
          let from = 0;
          let frames = 0;
          let maxRows = 0;
          const step = (t: number) => {
            from ||= t;
            const f = Math.min(1, (t - from) / 5_000);
            maxRows = Math.max(maxRows, box.querySelectorAll('[role="row"]').length);
            box.scrollTop = end * f;
            frames++;
            if (f < 1) requestAnimationFrame(step);
            else requestAnimationFrame(() => resolve({ frames, maxRows: Math.max(maxRows, box.querySelectorAll('[role="row"]').length), travelled: box.scrollTop }));
          };
          requestAnimationFrame(step);
        }),
    );
    await idle(page);
    const scrollLong = await longest(page, start);

    await page.locator("[data-sheet-scroller]").evaluate((el) => (el.scrollTop = 0));
    const edits: number[] = [];
    for (let i = 0; i < 4; i++) {
      const cell = grid.locator(`[aria-rowindex="${i + 2}"] [data-sheet-cell="title"]`);
      await cell.focus();
      await page.keyboard.press("F2");
      const input = page.locator("[data-sheet-editor]").getByRole("textbox", { name: "Judul" });
      await expect(input).toBeFocused();
      const title = `Judul terukur ${i} ${Date.now()}`;
      await input.fill(title);
      await idle(page);
      await arm(page, "keydown", '[role="grid"] [data-sheet-cell="title"]', title);
      await input.press("Enter");
      edits.push(await elapsed(page));
      await expect(page.locator("[data-sheet-editor]")).toHaveCount(0);
    }

    log("spreadsheet", { loads, scroll, scrollLongestTask: scrollLong, edits, gridNodes: dom.nodes, gridIconNodes: dom.icons });
    for (const l of loads) expect(l.rows, "rows on screen at pm:layout-ready").toBeGreaterThan(0);
    gate("pm:snapshot → pm:layout-ready:spreadsheet", loads.map((l) => l.ready), 150);
    expect(scroll.travelled, "the scroll reached the end").toBeGreaterThan(40_000);
    gate("longest task while scrolling", [scrollLong], LONG_TASK);
    expect(scroll.maxRows, "[role=row] in the DOM").toBeLessThanOrEqual(60);
    gate("title edit → new text", edits, 50);
  });

  test.describe("Kalender", () => {
    test.use({ viewport: TALL });

    test("› to the next month, and a drop", async ({ page }) => {
      test.skip(!!ONLY && ONLY !== "calendar", "another layout's run");
      await openPage(page);
      const loads = [await load(page, "calendar")];
      const month = todayWIB().slice(0, 7);
      const title = page.locator("[data-month-nav]").getByRole("heading", { level: 2 });

      const months: number[] = [];
      for (let round = 0; round < 2; round++) {
        for (const step of [1, 2]) {
          const next = shiftMonth(month, step);
          await idle(page);
          // The 20th of that month is not in the grid before the step; its chips mean the new month is drawn.
          await arm(page, "click", `[data-cal-day="${next}-20"] [data-item-id]`);
          await page.getByRole("button", { name: "Bulan berikutnya" }).click();
          months.push(await elapsed(page));
          await expect(title).toHaveText(monthTitle(next));
        }
        await page.getByRole("button", { name: "Hari ini" }).click();
        await expect(title).toHaveText(monthTitle(month));
      }

      // A chip shows in a cell only when it is among that day's first three: take urgent tasks with the lowest
      // numbers (ruling R18 puts them first).
      const project = (await (await page.request.get("/api/projects")).json()) as unknown;
      const list = (Array.isArray(project) ? project : (project as { projects: unknown[] }).projects) as { id: string; key: string }[];
      const snap = await snapshot(page.request, list.find((p) => p.key === KEY)!.id);
      const items = snap.items as unknown as { id: string; key: string; priority: string; due_date: string | null }[];
      const number = (key: string) => Number(key.split("-")[1]);
      const urgent = items
        .filter((it) => it.priority === "urgent" && it.due_date?.startsWith(month))
        .sort((a, b) => number(a.key) - number(b.key));
      const drops: number[] = [];
      for (const it of urgent) {
        if (drops.length === 4) break;
        const chip = page.locator(`[data-cal-day="${it.due_date}"] [data-item-id="${it.id}"] a`);
        // A day where fewer than two urgent tasks come before it, so it is shown there too.
        const to = ["09", "10", "16", "17", "23", "24"]
          .map((d) => `${month}-${d}`)
          .find((d) => d !== it.due_date && urgent.filter((o) => o.due_date === d && number(o.key) < number(it.key)).length < 2);
        if (!to || !(await chip.isVisible())) continue;
        const from = (await chip.boundingBox())!;
        const target = (await page.locator(`[data-cal-day="${to}"]`).boundingBox())!;
        await page.mouse.move(from.x + 20, from.y + from.height / 2);
        await page.mouse.down();
        await page.mouse.move(from.x + 32, from.y + from.height / 2 + 12, { steps: 3 });
        await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2, { steps: 8 });
        await idle(page);
        await arm(page, "mouseup", `[data-cal-day="${to}"] [data-item-id="${it.id}"]`);
        const saved = page.waitForResponse((r) => r.request().method() === "PATCH" && r.url().endsWith(`/api/items/${it.id}`));
        await page.mouse.up();
        drops.push(await elapsed(page));
        expect((await saved).status()).toBe(200); // saved before the next drag
        it.due_date = to; // counted ahead of the next one dropped on that day
      }

      log("calendar", { loads, months, drops });
      for (const l of loads) expect(l.rows, "chips on screen at pm:layout-ready").toBeGreaterThan(0);
      gate("› → the new month's chips", months, 100);
      expect(drops.length, "drops measured").toBe(4);
      gate("drop → chip in the new day", drops, 50);
    });
  });

  test("Gantt, 1 200 rows and 300 relations: ready, a 2 s drag, the arrows", async ({ page }) => {
    test.skip(!!ONLY && ONLY !== "gantt", "another layout's run");
    await openPage(page);
    const loads = [];
    for (let i = 0; i < 3; i++) loads.push(await load(page, "gantt"));
    const box = page.locator("[data-gantt-scroller]");
    // The load the gate names: over 1 000 dated rows (the seed leaves some of the 1 200 undated) and 300 relations,
    // with arrows really drawn. Without them the arrow measure would time nothing.
    await expect(box.getByRole("grid")).toHaveAttribute("aria-rowcount", /^1[01]\d\d$/);
    const projects = (await (await page.request.get("/api/projects")).json()) as unknown;
    const list = (Array.isArray(projects) ? projects : (projects as { projects: unknown[] }).projects) as { id: string; key: string }[];
    const snap = (await snapshot(page.request, list.find((p) => p.key === KEY)!.id)) as unknown as { relations: unknown[] };
    expect(snap.relations.length, "relations in the seed").toBeGreaterThanOrEqual(300);

    // Down and sideways through the timeline, so the arrows are computed for many windows.
    await box.evaluate(
      (el) =>
        new Promise<void>((resolve) => {
          const [top, left] = [el.scrollTop, el.scrollLeft];
          let n = 0;
          const step = () => {
            if (++n > 120) {
              el.scrollTo(left, top);
              return requestAnimationFrame(() => resolve());
            }
            el.scrollTop = top + n * 100;
            el.scrollLeft = left + Math.round(Math.sin(n / 20) * 600);
            requestAnimationFrame(step);
          };
          step();
        }),
    );
    await idle(page);
    await expect.poll(() => box.locator("[data-arrow]").count(), { message: "arrows drawn" }).toBeGreaterThan(0);

    // A point on a bar in view, right of the left panel, clear of its ends and with room to drag 270 px to the
    // right without reaching the edge (where the timeline would scroll along).
    const bar = await box.evaluate((el) => {
      const r = el.getBoundingClientRect();
      const left = r.left + el.querySelector<HTMLElement>("[data-gantt-corner]")!.offsetWidth;
      for (const b of el.querySelectorAll<HTMLElement>('[data-gantt-bar][data-kind="range"]')) {
        const q = b.getBoundingClientRect();
        const x = Math.max(q.left, left) + 60;
        const y = q.top + q.height / 2;
        if (x < q.right - 20 && x + 320 < r.right && y > r.top + 120 && y < r.bottom - 60) return { x, y };
      }
      return null;
    });
    expect(bar, "a bar to drag").not.toBeNull();
    const start = await now(page);
    await page.evaluate(() => {
      const frames: number[] = ((window as unknown as { __frames: number[] }).__frames = []);
      const tick = (t: number) => {
        frames.push(t);
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
    await page.mouse.move(bar!.x, bar!.y);
    await page.mouse.down();
    const began = Date.now();
    let moves = 0;
    while (Date.now() - began < 2_000) {
      await page.mouse.move(bar!.x + 12 + Math.abs(((moves * 9) % 500) - 250), bar!.y);
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
      moves++;
    }
    await expect(box.locator('[data-dragging="move"]')).toHaveCount(1);
    await idle(page); // a long task of the last frame has reached the observer
    const dragLong = await longest(page, start);
    // Logged, not gated: the time between frames while the bar moved.
    const frames = await page.evaluate((since) => {
      const at = (window as unknown as { __frames: number[] }).__frames.filter((t) => t >= since);
      const gaps = at.slice(1).map((t, i) => t - at[i]).sort((a, b) => a - b);
      return { count: gaps.length, median: Math.round(gaps[gaps.length >> 1]), max: Math.round(gaps.at(-1)!) };
    }, start);
    // Nothing is saved: the next run finds the seed as it was.
    await page.keyboard.press("Escape");
    await page.mouse.up();
    const arrows = await page.evaluate(() => window.__lp.arrows.map((d) => Math.round(d * 10) / 10));

    log("gantt", { loads, moves, frameGapsMs: frames, dragLongestTask: dragLong, arrowMeasures: arrows.length, arrowsMax: Math.max(...arrows) });
    for (const l of loads) expect(l.rows, "rows on screen at pm:layout-ready").toBeGreaterThan(0);
    gate("pm:snapshot → pm:layout-ready:gantt", loads.map((l) => l.ready), 200);
    gate("longest task while dragging a bar", [dragLong], LONG_TASK);
    gate("pm:gantt-arrows", arrows, 10);
  });

  test("Analitik: from the Task tab to the cards and five charts", async ({ browser }) => {
    test.skip(!!ONLY && ONLY !== "analytics", "another layout's run");
    const samples: number[] = [];
    for (let i = 0; i < 3; i++) {
      // A new context each time: nothing of the report is cached.
      const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: JSON.parse(readFileSync(ADMIN_STATE_FILE, "utf8")), viewport: DESKTOP });
      try {
        const page = await ctx.newPage();
        await openPage(page);
        await page.goto(`/p/${KEY}`);
        const tab = page.getByRole("link", { name: "Analitik", exact: true }).and(page.locator(`[href^="/p/${KEY}/"]`));
        await expect(tab).toBeVisible();
        await expect(page.locator("main [data-item-id]").first()).toBeVisible({ timeout: 60_000 });
        await idle(page);
        // The fifth chart card is the last thing the report draws; the stat cards come with it.
        await page.evaluate(() => {
          const p = window.__lp;
          window.addEventListener("click", (e) => (p.t0 = e.timeStamp), { capture: true, once: true });
          const mo = new MutationObserver(() => {
            if (!p.t0 || document.querySelectorAll("main dl dd").length < 5 || document.querySelectorAll("main section > div > h3").length < 5) return;
            p.t1 = performance.now();
            mo.disconnect();
          });
          mo.observe(document.body, { childList: true, subtree: true });
        });
        await tab.click();
        samples.push(await elapsed(page));
      } finally {
        await ctx.close();
      }
    }
    log("analytics", { samples });
    gate("Task tab → Analitik rendered", samples, 1_000);
  });
});
