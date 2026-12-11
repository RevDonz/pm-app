import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { SEARCH_DEBOUNCE_MS } from "../src/lib/palette";
import { ADMIN_STATE_FILE, ORIGIN, WIDE } from "./helpers";

// Ruling F34 (supersedes spec §8's "< 300 ms including a 100 ms debounce"): the
// F26 debounce (250 ms) stays; the gate is at most 200 ms from the search
// request leaving to the first server row on screen, and the total (last
// keystroke to first row, debounce included) is logged against 450 ms on the
// dev server.
test.describe.configure({ timeout: 120_000 });

const E2E_DATABASE_URL = "postgres://pm:pm@localhost:55432/pm_e2e?sslmode=disable";
const AFTER_REQUEST_BUDGET_MS = 200;
const TOTAL_TARGET_MS = 450;
// Keys, words, a two-word query and a comment-only word of the seed (api/internal/search/seed.go).
const QUERIES = ["PERF-4242", "pembayaran", "faktur bulanan", "rekonsiliasi", "sinkronkan gudang"];

test.beforeAll(async () => {
  // A beforeAll hook gets the project's timeout (30 s), not describe.configure's: the seed below may take up to
  // 100 s plus 60 s of ANALYZE (their own limits), so the hook gets that budget.
  test.setTimeout(180_000);
  // Idempotent on a retry (F11): the project key already seeded is reused.
  try {
    execFileSync("go", ["run", "./cmd/seedsearch", "-project-key", "PERF", "-items", "10000", "-comments", "30000"], {
      cwd: path.resolve(__dirname, "../../api"),
      env: { ...process.env, DATABASE_URL: E2E_DATABASE_URL },
      stdio: "pipe",
      timeout: 100_000,
    });
  } catch (err) {
    const out = String((err as { stderr?: Buffer }).stderr ?? err);
    if (!out.includes("already exists")) throw err;
  }
  // Fresh planner statistics, as after any real bulk load (autovacuum would get there a minute later).
  execFileSync("docker", ["compose", "-f", "compose.dev.yml", "exec", "-T", "postgres", "psql", "-U", "pm", "-d", "pm_e2e", "-qc", "ANALYZE"], {
    cwd: path.resolve(__dirname, "../.."),
    stdio: "pipe",
    timeout: 60_000,
  });
});

test("five queries: request to first server row < 200 ms, keystroke to first row <= 450 ms (F34)", async ({ browser }) => {
  const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: JSON.parse(readFileSync(ADMIN_STATE_FILE, "utf8")), viewport: WIDE });
  const page = await ctx.newPage();
  try {
    let searches = 0;
    page.on("request", (r) => {
      if (r.url().includes("/api/search?")) searches++;
    });
    // No project on screen: every task row comes from the server.
    await page.goto("/inbox");
    await page.evaluate(() => {
      const w = window as unknown as { __lastInput: number; __rowsAt: number[] };
      w.__rowsAt = [];
      document.addEventListener("input", () => (w.__lastInput = performance.now()), true);
      new MutationObserver(() => {
        if (document.querySelector('[data-palette] [role="option"][data-kind="task"]')) w.__rowsAt.push(performance.now());
      }).observe(document.body, { childList: true, subtree: true });
    });
    const box = page.locator("[data-palette]").getByRole("combobox");
    await expect(async () => {
      if ((await page.locator("[data-palette]").count()) === 0) await page.keyboard.press("Control+k");
      await expect(box).toBeFocused({ timeout: 1_000 });
    }).toPass({ timeout: 15_000 });

    // Warm-up (first compile of the route in dev, first connection): not measured.
    await box.pressSequentially("laporan", { delay: 30 });
    await expect(page.locator('[data-palette] [data-kind="task"]').first()).toBeVisible({ timeout: 30_000 });

    const timings: { q: string; ms: number; afterRequest: number }[] = [];
    for (const q of QUERIES) {
      await box.fill("");
      await expect(page.locator('[data-palette] [data-kind="task"]')).toHaveCount(0);
      await page.evaluate(() => ((window as unknown as { __rowsAt: number[] }).__rowsAt = []));
      const before = searches;
      await box.pressSequentially(q, { delay: 40 });
      await expect(page.locator('[data-palette] [data-kind="task"]').first()).toBeVisible({ timeout: 10_000 });
      const { ms, sent, server, detail } = await page.evaluate(() => {
        const w = window as unknown as { __lastInput: number; __rowsAt: number[] };
        const first = w.__rowsAt.find((t) => t >= w.__lastInput);
        const req = performance
          .getEntriesByType("resource")
          .filter((e) => e.name.includes("/api/search?"))
          .pop() as PerformanceResourceTiming | undefined;
        return {
          ms: first === undefined ? Number.NaN : first - w.__lastInput,
          sent: req ? Math.round(req.startTime - w.__lastInput) : -1,
          server: req ? Math.round(req.responseEnd - req.startTime) : -1,
          detail: req
            ? `stall=${Math.round(req.requestStart - req.startTime)} ttfb=${Math.round(req.responseStart - req.requestStart)} body=${Math.round(req.responseEnd - req.responseStart)} proto=${req.nextHopProtocol} conn=${Math.round(req.connectEnd - req.connectStart)}`
            : "",
        };
      });
      console.log(`"${q}": request sent at +${sent} ms, answered in ${server} ms, first row at +${Math.round(ms)} ms (${detail})`);
      // One request for the whole query: the rows are the server's answer to it, not to a prefix.
      expect(searches - before, `requests for "${q}"`).toBe(1);
      expect(sent, `"${q}": the request was observed`).toBeGreaterThanOrEqual(0);
      timings.push({ q, ms: Math.round(ms), afterRequest: Math.round(ms - sent) });
    }
    console.log(
      `palette timings (debounce ${SEARCH_DEBOUNCE_MS} ms): total keystroke->first row / request->first row:`,
      timings.map((t) => `${t.q}=${t.ms}/${t.afterRequest}`).join(", "),
    );
    test.info().annotations.push({ type: "timings", description: JSON.stringify(timings) });
    for (const t of timings) {
      expect(t.afterRequest, `"${t.q}" from the request to the first row`).toBeLessThan(AFTER_REQUEST_BUDGET_MS);
      expect(t.ms, `"${t.q}" total`).toBeLessThanOrEqual(TOTAL_TARGET_MS);
    }
  } finally {
    await ctx.close();
  }
});
