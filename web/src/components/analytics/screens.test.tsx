import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { REQUEST_DEBOUNCE_MS, type OverviewAnalytics, type ProjectAnalytics } from "@/lib/analytics";
import { AnalyticsScreen } from "./AnalyticsScreen";
import { OverviewScreen } from "./OverviewScreen";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The two pages from the api's answer to the numbers on screen.

const urlListeners = new Set<() => void>();
const replaceState = window.history.replaceState.bind(window.history);
vi.mock("next/navigation", () => ({
  usePathname: () => window.location.pathname,
  useSearchParams: () => new URLSearchParams(useSyncExternalStore((f) => (urlListeners.add(f), () => void urlListeners.delete(f)), () => window.location.search)),
}));
vi.mock("@/components/project/routeProject", () => ({ useRouteProject: () => ({ id: "p1", key: "BIL" }) }));
vi.mock("@/lib/user-context", () => ({ useUser: () => ({ id: "me" }) }));
vi.mock("@/lib/useMediaQuery", () => ({ useMediaQuery: (q: string) => q.includes("min-width") }));
const task = (id: string) => ({ id, key: "BIL-1", title: id, type: "task", priority: "none", status_id: "s1", assignee_ids: [], label_ids: [] });
const store = {
  project: { id: "p1" },
  status: "ready",
  fase2: false,
  items: new Map(["a", "b"].map((id) => [id, task(id)])),
  statuses: [{ id: "s1", category: "started", name: "Jalan", position: 1 }],
  members: [],
  labels: [],
  cycles: new Map(),
  modules: new Map(),
  views: new Map(),
};
vi.mock("@/lib/sync/useProject", () => ({ useProject: () => store }));

let host: HTMLDivElement;
let root: Root;
let calls: { url: string; answer: (body: unknown, status?: number) => Promise<void> }[];
beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: false, now: new Date("2026-12-12T03:42:00Z") });
  window.history.replaceState = (...args) => {
    replaceState(...args);
    urlListeners.forEach((f) => f());
  };
  calls = [];
  vi.stubGlobal("fetch", (url: string) =>
    new Promise<Response>((resolve) => {
      calls.push({
        url,
        answer: (body, status = 200) =>
          act(async () => {
            resolve(new Response(JSON.stringify(body), { status }));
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
  window.history.replaceState = replaceState;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const open = (path: string, screen: React.ReactElement) => {
  replaceState(null, "", path);
  return act(async () => root.render(<QueryClientProvider client={new QueryClient()}>{screen}</QueryClientProvider>));
};
const wait = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const button = (name: string, within: Element = host) => [...within.querySelectorAll("button")].find((b) => b.textContent!.split(":")[0].trim() === name);
const press = (name: string, within?: Element) => act(async () => button(name, within)!.click());
const texts = (els: Iterable<Element>) => [...els].map((e) => e.textContent);
/** The stat cards, each with its group's caption: ["Saat ini, di papan", "Terbuka", "1.101"]. */
const stats = () =>
  [...host.querySelectorAll("dl")].flatMap((dl) => [...dl.children].map((c) => [dl.parentElement!.querySelector("p")!.textContent, c.querySelector("dt")!.textContent, c.querySelector("dd")!.textContent]));
const card = (title: string) => [...host.querySelectorAll("section")].find((s) => s.querySelector("h3")?.textContent === title)!;
const bars = (title: string) => [...card(title).querySelectorAll("li:has([data-bar-value])")].map((li) => [li.firstElementChild!.textContent, li.querySelector("[data-bar-value]")!.textContent]);
/** Presses "Lihat sebagai tabel" and reads the table, its headers first. */
const table = async (title: string) => {
  await press("Lihat sebagai tabel", card(title));
  return [...card(title).querySelectorAll("tr")].map((tr) => texts(tr.children));
};

const EMPTY: ProjectAnalytics = {
  range: { from: "2026-09-14", to: "2026-12-12", bucket: "week" },
  generated_at: "2026-12-12T03:42:00Z",
  totals: { open: 0, overdue: 0, created: 0, done: 0, cancelled: 0 },
  by_category: [],
  by_status: [],
  by_assignee: [],
  by_label: [],
  created_vs_done: [{ start: "2026-12-07", created: 0, done: 0, cancelled: 0 }],
  velocity: { metric: "count", cycles: [], average_last_3: null },
  progress: { done: 0, total: 0, modules: [] },
};
const CYCLE = { id: "c1", name: "Siklus 12", start_date: "2026-11-15", end_date: "2026-11-28", committed: 8, completed: 6 };

/** 17 people, the last one with nothing open and 3 finished; "Tanpa penerima" has the most open and comes first, like the api sends it. */
const PEOPLE = [
  ...Array.from({ length: 16 }, (_, i) => ({ user_id: `u${i + 1}`, name: `Orang ${i + 1}`, open: 70 - i, open_points: 300 - i, done: 500 - i })),
  { user_id: "u17", name: "Orang 17", open: 0, open_points: 0, done: 3 },
];
// No two numbers alike: one shown in another's place cannot pass.
const FULL: ProjectAnalytics = {
  ...EMPTY,
  totals: { open: 1101, overdue: 1202, created: 1303, done: 1404, cancelled: 1505 },
  by_category: [
    { category: "started", count: 901 },
    { category: "review", count: 102 },
    { category: "done", count: 203 },
  ],
  by_assignee: [{ user_id: null, name: "Tanpa penerima", open: 166, open_points: 44, done: 25 }, ...PEOPLE],
  by_label: [
    { label_id: "l1", name: "backend", color: "#1760b8", open: 41 },
    { label_id: "l2", name: "frontend", color: "#b81760", open: 32 },
  ],
  created_vs_done: [
    { start: "2026-11-30", created: 701, done: 602, cancelled: 403 },
    { start: "2026-12-07", created: 702, done: 803, cancelled: 1104 },
  ],
  velocity: { metric: "points", cycles: [{ ...CYCLE, committed: 88, completed: 61 }], average_last_3: 57 },
};

test("AnalyticsScreen shows every number of the report in its own place", async () => {
  await open("/p/BIL/analytics", <AnalyticsScreen />);
  await calls[0].answer(FULL);

  expect(stats()).toEqual([
    ["Saat ini, di papan", "Terbuka", "1.101"],
    ["Saat ini, di papan", "Lewat tenggat", "1.202"],
    ["90 hari terakhir, termasuk arsip", "Dibuat", "1.303"],
    ["90 hari terakhir, termasuk arsip", "Selesai", "1.404"],
    ["90 hari terakhir, termasuk arsip", "Dibatalkan", "1.505"],
  ]);

  expect(card("Task per kategori").textContent).toContain("Saat ini: 1.206 task di papan. Terbanyak: Sedang dikerjakan (901).");
  expect(bars("Task per kategori")).toEqual([["Sedang dikerjakan", "901"], ["Review", "102"], ["Selesai", "203"]]);
  expect(await table("Task per kategori")).toEqual([["Kategori", "Task"], ["Sedang dikerjakan", "901"], ["Review", "102"], ["Selesai", "203"]]);

  // "Tanpa penerima" is not a person: not the most, not among the 15, last.
  const people = "Task terbuka per penerima tugas";
  expect(card(people).textContent).toContain("Saat ini: 1.101 task terbuka. Terbanyak: Orang 1 (70). Tanpa penerima: 166.");
  expect(bars(people)).toEqual([...PEOPLE.slice(0, 15).map((p) => [p.name, String(p.open)]), ["Lainnya (1)", "55"], ["Tanpa penerima", "166"]]);
  const fill = (el: Element) => el.querySelector("[data-bar]")!.getAttribute("style");
  const rows = [...card(people).querySelectorAll("li")];
  expect(fill(rows[0])).toContain("var(--chart-1)");
  expect(fill(rows.at(-1)!)).toContain("var(--cat-backlog)");
  expect(await table(people)).toEqual([
    ["Penerima tugas", "Terbuka", "Poin terbuka", "Selesai"],
    ...PEOPLE.map((p) => [p.name, p.open, p.open_points, p.done].map(String)),
    ["Tanpa penerima", "166", "44", "25"],
  ]);

  expect(card("Task terbuka per label").textContent).toContain("Saat ini: 1.101 task terbuka. Terbanyak: backend (41).");
  expect(bars("Task terbuka per label")).toEqual([["backend", "41"], ["frontend", "32"]]);
  expect(await table("Task terbuka per label")).toEqual([["Label", "Terbuka"], ["backend", "41"], ["frontend", "32"]]);

  expect(card("Dibuat vs selesai").textContent).toContain("90 hari terakhir: 1.403 dibuat, 1.405 selesai, 1.507 dibatalkan.");
  expect(await table("Dibuat vs selesai")).toEqual([
    ["Minggu", "Dibuat", "Selesai", "Dibatalkan"],
    ["30 Nov – 6 Des 2026", "701", "602", "403"],
    ["7–12 Des 2026", "702", "803", "1.104"],
  ]);

  expect(card("Velocity siklus").textContent).toContain("Siklus 12: direncanakan 88 poin, selesai 61 poin.");
  expect(await table("Velocity siklus")).toEqual([
    ["Siklus", "Direncanakan", "Selesai"],
    ["Siklus 12 (15–28 Nov 2026)", "88", "61"],
    ["Rata-rata 1 siklus terakhir", "–belum ada", "57"],
  ]);
});

test("OverviewScreen shows every number of the report in its own place; a row keeps the range", async () => {
  const report: OverviewAnalytics = {
    range: { from: "2026-11-13", to: "2026-12-12", bucket: "day" },
    generated_at: "2026-12-12T03:42:00Z",
    totals: { open: 1101, overdue: 1202, created: 1303, done: 1404, progress_done: 34, progress_total: 50 },
    projects: [
      { id: "p1", key: "BIL", name: "Billing", emoji: "💳", open: 901, overdue: 802, created: 703, done: 604, progress_done: 34, progress_total: 50 },
      { id: "p2", key: "WEB", name: "Web", emoji: "🌐", open: 200, overdue: 400, created: 600, done: 800, progress_done: 0, progress_total: 0 },
    ],
  };
  await open("/analytics?range=30", <OverviewScreen />);
  await calls[0].answer(report);
  expect(stats()).toEqual([
    ["Saat ini, di papan", "Terbuka", "1.101"],
    ["Saat ini, di papan", "Lewat tenggat", "1.202"],
    ["30 hari terakhir, termasuk arsip", "Dibuat", "1.303"],
    ["30 hari terakhir, termasuk arsip", "Selesai", "1.404"],
  ]);
  expect(host.textContent).toContain("Progres, Terbuka, dan Lewat tenggat: saat ini. Dibuat dan Selesai: 30 hari terakhir.");
  expect([...host.querySelectorAll("tr")].map((tr) => texts(tr.children))).toEqual([
    ["Proyek", "Progres", "Terbuka", "Lewat tenggat", "Dibuat", "Selesai"],
    ["💳BillingBIL", "68% · 34 dari 50 task", "901", "802", "703", "604"],
    ["🌐WebWEB", "Belum ada task", "200", "400", "600", "800"],
  ]);
  expect(host.querySelector('section[aria-labelledby="overall-progress"]')!.textContent).toContain("68% · 34 dari 50 task");
  expect([...host.querySelectorAll('[role="progressbar"]')].map((b) => b.getAttribute("aria-label"))).toEqual(["Progres semua proyek", "Progres Billing"]);
  const links = () => [...host.querySelectorAll("tbody a")].map((a) => a.getAttribute("href"));
  expect(links()).toEqual(["/p/BIL/analytics?range=30", "/p/WEB/analytics?range=30"]);

  await act(async () => window.history.replaceState(null, "", "/analytics?from=2026-01-05&to=2026-02-01"));
  expect(links()[0]).toBe("/p/BIL/analytics?from=2026-01-05&to=2026-02-01");
  await act(async () => window.history.replaceState(null, "", "/analytics"));
  expect(links()[0]).toBe("/p/BIL/analytics");

  // By share, the most first; a project without tasks is last.
  const sortBy = () => [...host.querySelectorAll("th button")].find((b) => b.textContent === "Progres")! as HTMLButtonElement;
  const names = () => [...host.querySelectorAll("tbody tr")].map((tr) => tr.getAttribute("data-project"));
  await act(async () => sortBy().click());
  expect(names()).toEqual(["BIL", "WEB"]);
  await act(async () => sortBy().click());
  expect(names()).toEqual(["WEB", "BIL"]);
});

test("clearing a filter that had no matches never says the project is empty, also when the next request fails", async () => {
  await open("/p/BIL/analytics?q=zzz", <AnalyticsScreen />);
  await calls[0].answer(EMPTY);
  expect(host.textContent).toContain("Tidak ada task yang cocok dengan filter.");
  await press("Hapus semua filter");
  expect(window.location.search).toBe("");
  // Until the next numbers are there, the screen still shows those of the filter.
  expect(host.textContent).toContain("Tidak ada task yang cocok dengan filter.");
  expect(host.textContent).not.toContain("Belum ada task untuk dianalisis.");
  await wait(REQUEST_DEBOUNCE_MS);
  await calls[1].answer({ error: { code: "rate_limited", message: "Terlalu banyak permintaan." } }, 429);
  expect(host.querySelector('[role="alert"]')!.textContent).toContain("Terlalu banyak permintaan. Data dari 10.42.");
  expect(host.textContent).not.toContain("Belum ada task untuk dianalisis.");
  await press("Coba lagi");
  await calls[2].answer(FULL);
  expect(stats()[0][2]).toBe("1.101");
});

test("a project whose only numbers are its velocity is not empty; under a filter without matches it says so", async () => {
  const onlyVelocity = { ...EMPTY, velocity: { metric: "count" as const, cycles: [CYCLE], average_last_3: 6 } };
  await open("/p/BIL/analytics", <AnalyticsScreen />);
  await calls[0].answer(onlyVelocity);
  expect(host.textContent).not.toContain("Belum ada task untuk dianalisis.");
  expect(card("Velocity siklus").textContent).toContain("Siklus 12: direncanakan 8 task, selesai 6 task.");
  // The charts about now speak of now, the one about the range of the range.
  expect(card("Task terbuka per penerima tugas").textContent).toContain("Tidak ada task terbuka.");
  expect(card("Task terbuka per label").textContent).toContain("Tidak ada task terbuka yang berlabel.");
  expect(card("Dibuat vs selesai").textContent).toContain("Belum ada data untuk rentang ini.");
  // Velocity ignores the filter (R10): it must not hide that nothing matched.
  await act(async () => window.history.replaceState(null, "", "/p/BIL/analytics?q=zzz"));
  await wait(REQUEST_DEBOUNCE_MS);
  await calls[1].answer(onlyVelocity);
  expect(host.textContent).toContain("Tidak ada task yang cocok dengan filter.");
});

test("a filter that matches only archived tasks: the cards about now blame the filter, not the board", async () => {
  const archivedOnly = { ...EMPTY, totals: { ...EMPTY.totals, created: 5 }, created_vs_done: [{ start: "2026-12-07", created: 5, done: 0, cancelled: 0 }] };
  const empties = () => ["Task per kategori", "Task terbuka per penerima tugas", "Task terbuka per label"].map((t) => card(t).textContent!.slice(t.length));
  await open("/p/BIL/analytics?q=zzz", <AnalyticsScreen />);
  await calls[0].answer(archivedOnly);
  const blameFilter = ["Tidak ada task di papan yang cocok dengan filter.", "Tidak ada task terbuka yang cocok dengan filter.", "Tidak ada task terbuka berlabel yang cocok dengan filter."];
  expect(empties()).toEqual(blameFilter);
  // Cleared: the texts stay those of the numbers on screen until the next ones are there.
  await press("Hapus filter");
  await wait(REQUEST_DEBOUNCE_MS);
  expect(empties()).toEqual(blameFilter);
  await calls[1].answer(archivedOnly);
  expect(empties()).toEqual(["Belum ada task di papan.", "Tidak ada task terbuka.", "Tidak ada task terbuka yang berlabel."]);
});

test("the people's card keeps its table when nobody has open tasks but someone finished some", async () => {
  const title = "Task terbuka per penerima tugas";
  await open("/p/BIL/analytics", <AnalyticsScreen />);
  await calls[0].answer({ ...EMPTY, totals: { ...EMPTY.totals, done: 3 }, by_assignee: [PEOPLE[16]] });
  expect(card(title).textContent).toContain("Tidak ada task terbuka.");
  expect(await table(title)).toEqual([["Penerima tugas", "Terbuka", "Poin terbuka", "Selesai"], ["Orang 17", "0", "0", "3"]]);
  expect(button("Lihat sebagai tabel", card("Task terbuka per label"))).toBeUndefined();
});

test("the progress card stays when the range or the filter leaves nothing else to show", async () => {
  await open("/p/BIL/analytics", <AnalyticsScreen />);
  // Only archived done tasks, finished long ago: an empty report, but not an empty project.
  await calls[0].answer({ ...EMPTY, progress: { done: 7, total: 7, modules: [] } });
  expect(host.textContent).toContain("Belum ada task untuk dianalisis.");
  expect(card("Progres").textContent).toContain("100% · 7 dari 7 task");
  await act(async () => window.history.replaceState(null, "", "/p/BIL/analytics?q=zzz"));
  await wait(REQUEST_DEBOUNCE_MS);
  await calls[1].answer({ ...EMPTY, progress: { done: 7, total: 7, modules: [] } });
  expect(host.textContent).toContain("Tidak ada task yang cocok dengan filter.");
  expect(card("Progres").textContent).toContain("100% · 7 dari 7 task");
});

test("pressing the bucket that is already on asks for nothing", async () => {
  await open("/p/BIL/analytics", <AnalyticsScreen />);
  await calls[0].answer(FULL);
  await press("Per minggu");
  await wait(REQUEST_DEBOUNCE_MS);
  expect(calls).toHaveLength(1);
  await press("Per hari");
  await wait(REQUEST_DEBOUNCE_MS);
  expect(calls.map((c) => new URL(c.url, "http://x").searchParams.get("bucket"))).toEqual([null, "day"]);
});
