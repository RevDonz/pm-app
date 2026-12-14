import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { REQUEST_DEBOUNCE_MS, useProjectAnalytics, type AnalyticsRange, type ProjectAnalytics } from "@/lib/analytics";
import { EMPTY_FILTER, type FilterSpecV1 } from "@/lib/filter";
import { ReportFrame, Updated } from "./states";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const RANGE: AnalyticsRange = { from: "2026-09-14", to: "2026-12-12", preset: "90" };
const report = (open: number) => ({ generated_at: "2026-12-12T03:42:00Z", totals: { open } }) as ProjectAnalytics;
const fail = (status: number, code: string, message: string) => new Response(JSON.stringify({ error: { code, message } }), { status });

let host: HTMLDivElement;
let root: Root;
/** Every request, answered by hand. */
let calls: { url: URL; answer: (r: Response | ProjectAnalytics) => Promise<void> }[];
let setQ: (q: string) => void;

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: false });
  calls = [];
  vi.stubGlobal("fetch", (path: string, init?: RequestInit) =>
    new Promise<Response>((resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      calls.push({
        url: new URL(path, "http://x"),
        answer: (r) => act(async () => {
          resolve(r instanceof Response ? r : new Response(JSON.stringify(r)));
          await vi.advanceTimersByTimeAsync(1);
        }),
      });
    }),
  );
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function Page() {
  const [q, set] = useState("");
  useEffect(() => {
    setQ = set;
  }, []);
  const spec: FilterSpecV1 = { v: 1, filters: { ...EMPTY_FILTER.filters, q } };
  const query = useProjectAnalytics("p1", RANGE, null, spec);
  return (
    <>
      <Updated query={query} />
      <ReportFrame query={query} skeleton={<p>SKELETON</p>}>
        {({ report: r }) => <p data-open="">{r.totals.open}</p>}
      </ReportFrame>
    </>
  );
}
const mount = () => act(async () => root.render(<QueryClientProvider client={new QueryClient()}><Page /></QueryClientProvider>));
const wait = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const filterTo = (q: string) => act(() => setQ(q));
const open = () => host.querySelector("[data-open]")?.textContent ?? null;
const alert = () => host.querySelector('[role="alert"]')?.textContent ?? null;
const retry = () => act(async () => [...host.querySelectorAll("button")].find((b) => b.textContent === "Coba lagi")!.click());

test("the first request goes out at once, a changed filter once it settled; an older answer never replaces a newer one", async () => {
  await mount();
  expect(host.textContent).toBe("SKELETON");
  expect(calls).toHaveLength(1);
  await calls[0].answer(report(10));
  expect(open()).toBe("10");
  expect(host.textContent).toContain("Diperbarui 10.42");

  filterTo("l");
  await wait(REQUEST_DEBOUNCE_MS - 100);
  filterTo("lo");
  await wait(REQUEST_DEBOUNCE_MS - 100);
  expect(calls).toHaveLength(1);
  expect(host.querySelector('[aria-busy="true"]')).not.toBeNull(); // the old numbers stay, marked as not yet these
  await wait(100);
  expect(calls).toHaveLength(2);
  filterTo("log");
  await wait(REQUEST_DEBOUNCE_MS);
  expect(calls.map((c) => JSON.parse(c.url.searchParams.get("filter") ?? "null")?.filters.q)).toEqual([undefined, "lo", "log"]);
  expect(open()).toBe("10");
  await calls[2].answer(report(3));
  expect(open()).toBe("3");
  await calls[1].answer(report(7));
  expect(open()).toBe("3");
  expect(host.querySelector('[aria-busy="true"]')).toBeNull();
});

test("a failed update keeps the numbers under a ribbon; 429 and 503 speak with the api's words", async () => {
  await mount();
  await calls[0].answer(report(10));
  filterTo("a");
  await wait(REQUEST_DEBOUNCE_MS);
  await calls[1].answer(fail(429, "rate_limited", "Terlalu banyak permintaan. Coba lagi sebentar lagi."));
  expect(calls).toHaveLength(2); // a 4xx is final
  expect(open()).toBe("10");
  expect(alert()).toBe("Terlalu banyak permintaan. Coba lagi sebentar lagi. Data dari 10.42.Coba lagi");
  await retry();
  await calls[2].answer(report(4));
  expect([open(), alert()]).toEqual(["4", null]);

  filterTo("ab");
  await wait(REQUEST_DEBOUNCE_MS);
  // 503: one more try by itself, then the ribbon.
  const busy = () => fail(503, "analytics_timeout", "Analitik terlalu lama dihitung. Persempit rentang atau filter.");
  await calls[3].answer(busy());
  await wait(1_000);
  await calls[4].answer(busy());
  expect(open()).toBe("4");
  expect(alert()).toContain("Analitik terlalu lama dihitung. Persempit rentang atau filter. Data dari 10.42.");
  filterTo("abc");
  await wait(REQUEST_DEBOUNCE_MS);
  await calls[5].answer(fail(500, "internal", "Terjadi kesalahan pada server"));
  await wait(1_000);
  await calls[6].answer(fail(500, "internal", "Terjadi kesalahan pada server"));
  expect(alert()).toBe("Gagal memperbarui. Data dari 10.42.Coba lagi");
});

test("422 speaks with the api's words; an answer that never comes is not asked for again by itself", async () => {
  await mount();
  await calls[0].answer(report(10));
  filterTo("a");
  await wait(REQUEST_DEBOUNCE_MS);
  await calls[1].answer(fail(422, "invalid_filter", "Filter tidak valid."));
  expect(alert()).toBe("Filter tidak valid. Data dari 10.42.Coba lagi");

  filterTo("ab");
  await wait(REQUEST_DEBOUNCE_MS);
  expect(calls).toHaveLength(3);
  await wait(20_001);
  expect(alert()).toBe("Gagal memperbarui. Data dari 10.42.Coba lagi");
  await wait(5_000);
  expect(calls).toHaveLength(3);
});

test("nothing loaded yet: LoadFailed with a retry; an api without the endpoint says so and offers none", async () => {
  await mount();
  await calls[0].answer(fail(429, "rate_limited", "Terlalu banyak permintaan. Coba lagi sebentar lagi."));
  expect(alert()).toBe("Analitik tidak bisa dimuat.Terlalu banyak permintaan. Coba lagi sebentar lagi.Coba lagi");
  await retry();
  await calls[1].answer(fail(404, "not_found", "Tidak ditemukan"));
  expect(host.textContent).toBe("Analitik belum tersedia di server ini.");
  expect(host.querySelector("button")).toBeNull();
});
