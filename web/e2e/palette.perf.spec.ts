import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { SEARCH_DEBOUNCE_MS } from "../src/lib/palette";
import { ADMIN_STATE_FILE, ORIGIN, WIDE } from "./helpers";

// Spec §8: Ctrl+K finds a task among 10,000 in under 300 ms, from the last
// keystroke to the first server row on screen, debounce included. That budget
// was written for the spec's 100 ms debounce (§5.11); ruling F26 raised the
// debounce to at least 250 ms (the api's 60 searches/min). So the part after
// the debounce keeps the spec's share, 300 - 100 = 200 ms (server + render),
// and the total is reported next to it. See task-36-report.md.
test.describe.configure({ timeout: 120_000 });

const E2E_DATABASE_URL = "postgres://pm:pm@localhost:55432/pm_e2e?sslmode=disable";
const SPEC_TOTAL_MS = 300;
const SPEC_DEBOUNCE_MS = 100;
const AFTER_DEBOUNCE_BUDGET_MS = SPEC_TOTAL_MS - SPEC_DEBOUNCE_MS;
// Keys, words, a two-word query and a comment-only word of the seed (api/internal/search/seed.go).
const QUERIES = ["PERF-4242", "pembayaran", "faktur bulanan", "rekonsiliasi", "sinkronkan gudang"];

test.beforeAll(async () => {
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

test("five queries: last keystroke to the first server row within the debounce + 200 ms", async ({ browser }) => {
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

    const timings: { q: string; ms: number }[] = [];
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
      timings.push({ q, ms: Math.round(ms) });
    }
    console.log(
      `palette timings, last keystroke to first server row (debounce ${SEARCH_DEBOUNCE_MS} ms included):`,
      timings.map((t) => `${t.q}=${t.ms}`).join(", "),
    );
    test.info().annotations.push({ type: "timings", description: JSON.stringify(timings) });
    for (const t of timings) expect(t.ms - SEARCH_DEBOUNCE_MS, `"${t.q}" after the debounce`).toBeLessThan(AFTER_DEBOUNCE_BUDGET_MS);
  } finally {
    await ctx.close();
  }
});
